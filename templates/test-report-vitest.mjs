// colab test report - vitest reporter. Format version 1.
//
// WHAT IT DOES. With COLAB_TEST_REPORT_DIR set, writes one JSON line per test file at the end of
// the run: v, runner, repo, run, attempt, job, file, result, duration_ms, setup_ms, retries,
// selection, reason. Unset or empty: nothing is written and no notice is printed. Lines are held
// in memory and written once (temp file in the same folder, then rename). A report never changes
// the job's result: every hook body and the final write are guarded; the first error turns the
// reporter off and prints one `::notice title=test-report::<reason>` line, never a path or message.
//
// TESTED ON: Vitest 3.2.7 and 5.1.2.
//
// WIRING. Copy this file into the repo (e.g. `.github/test-report/vitest.mjs`) and list it in
// `test.reporters` in `vitest.config.mjs` (or `--reporter`):
//
//   export default { test: { reporters: ['default', './.github/test-report/vitest.mjs'] } };
//
// A named reporter replaces Vitest's defaults, so keep `default` in the list (and
// `github-actions` if you want its annotations).
//
// `COLAB_TEST_REPORT_DIR` must be an absolute path to an existing writable folder; the reporter
// never creates it. A job inside `container:` does not see the variable.
//
// WHAT IS NOT MEASURED. `setup_ms` is the module's environment setup, prepare, collect and setup
// times (beforeAll/afterAll run as test time); `duration_ms` adds the tests' own durations. A
// retried test whose last attempt passed counts as `pass` with retries > 0. A project that fails
// to load reports both times as null. A cancelled or killed job leaves no report. The same file
// run under two projects is one line with times and retries added (null if either is unknown) and
// the worst result kept. This reporter is not timed on a real suite: the handbook has none for
// Vitest.

import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const RUNNER = 'vitest';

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
    finished: false,
  };
}

function fail(state, err) {
  if (state.fault === null) state.fault = errorCode(err);
  state.off = true;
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

function roundMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

function worst(a, b) {
  const rank = { fail: 3, pass: 2, skip: 1 };
  return (rank[b] || 0) > (rank[a] || 0) ? b : a;
}

function mergeInto(map, file, rec) {
  const prev = map.get(file);
  if (!prev) {
    map.set(file, rec);
    return;
  }
  const setup = prev.setup_ms !== null && rec.setup_ms !== null ? prev.setup_ms + rec.setup_ms : null;
  const duration = prev.duration_ms !== null && rec.duration_ms !== null ? prev.duration_ms + rec.duration_ms : null;
  const retries = prev.retries !== null && rec.retries !== null ? prev.retries + rec.retries : null;
  map.set(file, {
    result: worst(prev.result, rec.result),
    duration_ms: duration,
    setup_ms: setup,
    retries,
  });
}

function collectTasks(tasks, acc) {
  if (!Array.isArray(tasks)) return;
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    if (task.type === 'test' || task.type === 'custom') {
      acc.total += 1;
      const result = task.result && typeof task.result === 'object' ? task.result : {};
      const state = result.state;
      if (state === 'pass') acc.passed = true;
      else if (state === 'fail') acc.failed = true;
      if (typeof result.retryCount === 'number' && Number.isFinite(result.retryCount)) {
        acc.retries += result.retryCount;
      }
      if (typeof result.duration === 'number' && Number.isFinite(result.duration)) {
        acc.testMs += result.duration;
      }
    }
    if (Array.isArray(task.tasks)) collectTasks(task.tasks, acc);
  }
}

function recordModules(state, testModules) {
  if (!Array.isArray(testModules)) return;
  const records = new Map();
  for (const m of testModules) {
    if (!m || typeof m !== 'object') continue;
    const file = typeof m.moduleId === 'string' && m.moduleId !== ''
      ? m.moduleId
      : (m.task && typeof m.task.filepath === 'string' ? m.task.filepath : null);
    if (file === null) continue;
    const moduleFailed = typeof m.state === 'function' ? m.state() === 'failed' : false;
    const task = m.task && typeof m.task === 'object' ? m.task : {};
    const acc = { total: 0, passed: false, failed: false, retries: 0, testMs: 0 };
    collectTasks(Array.isArray(task.tasks) ? task.tasks : (Array.isArray(task.children) ? task.children : []), acc);

    const failed = moduleFailed || acc.failed;
    const result = failed ? 'fail' : acc.passed ? 'pass' : 'skip';

    const errors = typeof m.errors === 'function' ? m.errors() : [];
    const errorCount = Array.isArray(errors) ? errors.length : 0;
    let hasDiag = false;
    let setupRaw = 0;
    if (typeof m.diagnostic === 'function') {
      const diag = m.diagnostic();
      if (diag && typeof diag === 'object') {
        const keys = ['environmentSetupDuration', 'prepareDuration', 'collectDuration', 'setupDuration'];
        for (const k of keys) {
          if (typeof diag[k] === 'number' && Number.isFinite(diag[k])) {
            hasDiag = true;
            setupRaw += diag[k];
          }
        }
      }
    }
    if (acc.total === 0 && errorCount > 0) hasDiag = false;
    let setup = hasDiag ? roundMs(setupRaw) : null;
    let duration = hasDiag ? roundMs(setupRaw + acc.testMs) : null;
    if (setup !== null && duration !== null && duration < setup) duration = setup;

    mergeInto(records, file, { result, duration_ms: duration, setup_ms: setup, retries: acc.retries });
  }

  const rows = [];
  const root = workspaceRoot();
  const sel = readSelection();
  const ids = {
    repo: env('GITHUB_REPOSITORY'),
    run: env('GITHUB_RUN_ID'),
    attempt: attemptValue(),
    job: env('GITHUB_JOB'),
  };
  for (const [file, rec] of records) {
    const rel = relativeFile(file, root);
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
  };
}

export default class ColabTestReport {
  constructor() {
    try {
      this.state = createState();
    } catch (err) {
      this.state = fallbackState(err);
    }
  }

  onTestRunEnd(testModules) {
    const state = this.state;
    try {
      if (!state || !state.enabled || state.finished) return;
      state.finished = true;
      if (state.off) {
        const reason = state.fault !== null ? `internal-error ${state.fault}` : 'internal-error UNKNOWN';
        emitNotice(state, reason);
        return;
      }
      if (state.fault !== null) {
        emitNotice(state, `internal-error ${state.fault}`);
        return;
      }
      recordModules(state, testModules);
      if (state.fault !== null) {
        emitNotice(state, `internal-error ${state.fault}`);
      } else if (state.writeError !== null) {
        emitNotice(state, state.writeError);
      } else if (state.problem !== null) {
        emitNotice(state, state.problem);
      }
    } catch (err) {
      if (state && state.enabled) {
        if (state.fault === null) state.fault = errorCode(err);
        emitNotice(state, `internal-error ${state.fault}`);
      }
    }
  }
}
