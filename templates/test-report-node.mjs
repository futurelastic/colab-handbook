// colab test report - node:test reporter. Format version 1.
//
// WHAT IT DOES. With COLAB_TEST_REPORT_DIR set, writes one JSON line per test file at the end of
// the run: v, runner, repo, run, attempt, job, file, result, duration_ms, setup_ms, retries,
// selection, reason. Unset or empty: nothing is written and no notice is printed. Lines are held
// in memory and written once (temp file in the same folder, then rename). A report never changes
// the job's result: every hook body and the final write are guarded; the first error turns the
// reporter off and prints one `::notice title=test-report::<reason>` line, never a path or message.
//
// TESTED ON: Node 22.23.5 and 24.24.0.
//
// WIRING. Every `--test-reporter` needs its own `--test-reporter-destination`; a reporter that
// writes no text still needs a destination. Copy this file into the repo (e.g.
// `.github/test-report/node.mjs`) and name it beside a text reporter:
//
//   node --test \
//     --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./.github/test-report/node.mjs --test-reporter-destination=stdout
//
// `COLAB_TEST_REPORT_DIR` must be an absolute path to an existing writable folder; the reporter
// never creates it. A job inside `container:` does not see the variable.
//
// WHAT IS NOT MEASURED. node:test on Node 22 and 24 has no in-run retry (retries is null).
// `setup_ms` is the file-level time minus the file summary's time (load time; a before() hook
// counts as test time); it is null without a summary. Under `--test-isolation=none` (Node 24) or
// `--experimental-test-isolation=none` (Node 22) there are no per-file events: no lines are written
// and one notice (`no-isolation`) is printed. A cancelled or killed job leaves no report.

import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const RUNNER = 'node';

function env(name) {
  const v = process.env[name];
  return v === undefined || v === '' ? null : v;
}

function attemptValue() {
  const raw = env('GITHUB_RUN_ATTEMPT');
  return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
}

function cleanPart(value) {
  const s = String(value).replace(/[^A-Za-z0-9._-]/g, '_');
  return s === '' ? '_' : s;
}

function errorCode(err) {
  const raw = err && typeof err.code === 'string' && err.code ? err.code : 'UNKNOWN';
  const code = raw.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40);
  return code === '' ? 'UNKNOWN' : code;
}

function createState() {
  const dir = process.env.COLAB_TEST_REPORT_DIR;
  return {
    enabled: typeof dir === 'string' && dir.length > 0,
    dir: dir || null,
    off: false,
    fault: null,
    writeError: null,
    problem: null,
    fileComplete: new Map(),
    summaries: new Map(),
    activity: new Set(),
    sawFileComplete: false,
    noIsolation: false,
    finished: false,
  };
}

function fail(state, err) {
  if (state.fault === null) state.fault = errorCode(err);
  state.off = true;
}

function guard(state, fn) {
  if (state.off) return undefined;
  try {
    return fn();
  } catch (err) {
    fail(state, err);
    return undefined;
  }
}

function workspaceRoot() {
  const base = env('GITHUB_WORKSPACE') || process.cwd();
  try {
    return realpathSync(base);
  } catch {
    return path.resolve(base);
  }
}

function relativeFile(abs, root) {
  let real;
  try {
    real = realpathSync(abs);
  } catch {
    real = path.resolve(abs);
  }
  const rel = path.relative(root, real);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function readSelection() {
  let text = null;
  let unreadable = false;
  const outPath = env('GITHUB_OUTPUT');
  if (outPath !== null) {
    try {
      text = readFileSync(outPath, 'utf8');
    } catch {
      unreadable = true;
    }
  }
  let any = false;
  let other = false;
  if (text !== null) {
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      const m = /^selected=(.*)$/.exec(line);
      if (m) {
        any = true;
        if (m[1] !== 'false') other = true;
      }
    }
  }
  if (any && other) return { selection: 'selected', reason: 'marked' };
  if (any) return { selection: 'full', reason: 'reported' };
  if (!unreadable && env('COLAB_SELECT_BASE') !== null) return { selection: 'selected', reason: 'base-no-report' };
  return { selection: 'full', reason: 'no-report' };
}

function dirProblem(dir) {
  if (!path.isAbsolute(dir)) return 'folder-relative';
  let st;
  try {
    st = statSync(dir);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT') return 'folder-missing ENOENT';
    if (code === 'ENOTDIR') return 'folder-not-dir ENOTDIR';
    return `internal-error ${code}`;
  }
  if (!st.isDirectory()) return 'folder-not-dir ENOTDIR';
  if ((st.mode & 0o222) === 0) return 'folder-not-writable EACCES';
  return null;
}

function emitNotice(state, reason) {
  try {
    process.stdout.write(`\n::notice title=test-report::${reason}\n`);
  } catch {
    /* never throw from a notice */
  }
}

function buildRecords(state) {
  if (state.noIsolation) {
    if (state.problem === null) state.problem = 'no-isolation';
    return [];
  }
  const records = [];
  for (const [file, complete] of state.fileComplete) {
    const summary = state.summaries.get(file);
    const dur = typeof complete.duration === 'number' && Number.isFinite(complete.duration) ? complete.duration : null;
    let duration = dur === null ? null : Math.round(dur);
    let setup = null;
    let result;
    if (summary) {
      const sdur = typeof summary.duration === 'number' && Number.isFinite(summary.duration) ? summary.duration : null;
      if (dur !== null && sdur !== null) setup = Math.round(Math.max(0, dur - sdur));
      const counts = summary.counts;
      const failed = complete.passed === false || summary.success === false || (counts && counts.failed > 0);
      if (failed) result = 'fail';
      else if (!counts || !(counts.passed > 0)) result = 'skip';
      else result = 'pass';
    } else if (complete.passed === false) {
      result = 'fail';
    } else if (!state.activity.has(file)) {
      result = 'skip';
    } else {
      result = 'pass';
    }
    if (duration !== null && setup !== null && duration < setup) duration = setup;
    records.push({ file, result, duration_ms: duration, setup_ms: setup, retries: null });
  }
  return records;
}

function writeReport(state, records) {
  if (state.off) {
    if (state.fault === null) state.fault = 'UNKNOWN';
    return;
  }
  const root = workspaceRoot();
  const sel = readSelection();
  const ids = {
    repo: env('GITHUB_REPOSITORY'),
    run: env('GITHUB_RUN_ID'),
    attempt: attemptValue(),
    job: env('GITHUB_JOB'),
  };
  const rows = [];
  for (const rec of records) {
    const rel = relativeFile(rec.file, root);
    if (rel === null) {
      if (state.problem === null) state.problem = 'outside-workspace';
      continue;
    }
    const line = JSON.stringify({
      v: 1,
      runner: RUNNER,
      repo: ids.repo,
      run: ids.run,
      attempt: ids.attempt,
      job: ids.job,
      file: rel,
      result: rec.result,
      duration_ms: rec.duration_ms,
      setup_ms: rec.setup_ms,
      retries: rec.retries,
      selection: sel.selection,
      reason: sel.reason,
    });
    rows.push([rel, line]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const problem = dirProblem(state.dir);
  if (problem !== null) {
    state.writeError = problem;
    return;
  }
  if (rows.length === 0) return;

  const name = [
    cleanPart(ids.run === null ? 'null' : ids.run),
    cleanPart(ids.attempt === null ? 'null' : ids.attempt),
    cleanPart(ids.job === null ? 'null' : ids.job),
    RUNNER,
    cleanPart(process.pid),
    randomBytes(6).toString('hex'),
  ].join('-') + '.jsonl';
  const finalPath = path.join(state.dir, name);
  const tempPath = path.join(state.dir, `.${name}.tmp`);
  try {
    writeFileSync(tempPath, rows.map((r) => r[1]).join('\n') + '\n', 'utf8');
    renameSync(tempPath, finalPath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      /* temp file may not exist */
    }
    state.writeError = `write-failed ${errorCode(err)}`;
  }
}

function finalize(state) {
  if (!state.enabled || state.finished) return;
  state.finished = true;
  try {
    if (state.fault !== null) {
      emitNotice(state, `internal-error ${state.fault}`);
      return;
    }
    if (state.off) {
      emitNotice(state, 'internal-error UNKNOWN');
      return;
    }
    const records = buildRecords(state);
    writeReport(state, records);
    if (state.fault !== null) {
      emitNotice(state, `internal-error ${state.fault}`);
    } else if (state.writeError !== null) {
      emitNotice(state, state.writeError);
    } else if (state.problem !== null) {
      emitNotice(state, state.problem);
    }
  } catch (err) {
    if (state.fault === null) state.fault = errorCode(err);
    emitNotice(state, `internal-error ${state.fault}`);
  }
}

function resolveAbs(value) {
  return typeof value === 'string' && value !== '' ? path.resolve(value) : null;
}

function handleEvent(state, event) {
  if (!event || typeof event !== 'object') return;
  const type = event.type;
  const d = event.data;
  if (!d || typeof d !== 'object') return;
  const file = resolveAbs(d.file);

  if (type === 'test:complete' || type === 'test:start' || type === 'test:pass' || type === 'test:fail') {
    if (file === null) return;
    const isFileLevel = typeof d.name === 'string' && d.name !== '' && path.resolve(d.name) === path.resolve(d.file);
    if (isFileLevel) {
      if (type !== 'test:complete') return;
      const details = d.details && typeof d.details === 'object' ? d.details : {};
      const duration = typeof details.duration_ms === 'number' ? details.duration_ms : null;
      state.fileComplete.set(file, { duration, passed: details.passed !== false });
      state.sawFileComplete = true;
      return;
    }
    state.activity.add(file);
    return;
  }

  if (type === 'test:summary') {
    if (file !== null) {
      const counts = d.counts && typeof d.counts === 'object' ? d.counts : null;
      state.summaries.set(file, {
        duration: typeof d.duration_ms === 'number' ? d.duration_ms : null,
        success: d.success !== false,
        counts,
      });
      return;
    }
    if (state.activity.size > 0 && !state.sawFileComplete) state.noIsolation = true;
  }
}

function fallbackState(err) {
  const dir = process.env.COLAB_TEST_REPORT_DIR;
  return {
    enabled: typeof dir === 'string' && dir.length > 0,
    dir: dir || null,
    off: true,
    fault: errorCode(err),
    writeError: null,
    problem: null,
    finished: false,
    fileComplete: new Map(),
    summaries: new Map(),
    activity: new Set(),
    sawFileComplete: false,
    noIsolation: false,
  };
}

export default async function* colabTestReport(source) {
  let state;
  try {
    state = createState();
  } catch (err) {
    state = fallbackState(err);
  }
  if (!state.enabled) {
    for await (const _ of source) {
      /* drain nothing */
    }
    return;
  }
  try {
    for await (const event of source) {
      if (!state.off) {
        guard(state, () => handleEvent(state, event));
      }
    }
  } catch (err) {
    fail(state, err);
  }
  try {
    finalize(state);
  } catch (err) {
    fail(state, err);
    emitNotice(state, `internal-error ${state.fault}`);
  }
}
