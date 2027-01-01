// colab test report - jest reporter. Format version 1.
//
// WHAT IT DOES. With COLAB_TEST_REPORT_DIR set, writes one JSON line per test file at the end of
// the run: v, runner, repo, run, attempt, job, file, result, duration_ms, setup_ms, retries,
// selection, reason. Unset or empty: nothing is written and no notice is printed. Lines are held
// in memory and written once (temp file in the same folder, then rename). A report never changes
// the job's result: every hook body and the final write are guarded; the first error turns the
// reporter off and prints one `::notice title=test-report::<reason>` line, never a path or message.
//
// TESTED ON: Jest 29.7.0 and 30.5.2.
//
// WIRING. Copy this file into the repo (e.g. `.github/test-report/jest.mjs`; `.mjs` loads as an
// ES module in Jest 29 and 30) and list its path in `reporters` in `jest.config.js` (or
// `--reporters`):
//
//   module.exports = { reporters: ['default', '<rootDir>/.github/test-report/jest.mjs'] };
//
// `COLAB_TEST_REPORT_DIR` must be an absolute path to an existing writable folder; the reporter
// never creates it. A job inside `container:` does not see the variable.
//
// WHAT IS NOT MEASURED. Jest 29 does not report environment and setup-file times: `setup_ms` is
// null. Jest 30's `setup_ms` is its environment load and setup-file/after-env times; `duration_ms`
// is the file's whole run. A file that fails to load reports both times as null. A test retried
// to a pass counts as `pass` with retries > 0. A cancelled or killed job leaves no report. This
// reporter is not timed on a real suite: the handbook has none for Jest.

import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const RUNNER = 'jest';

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
    merged: new Map(),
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

function fileRecord(testResult) {
  const perf = testResult.perfStats && typeof testResult.perfStats === 'object' ? testResult.perfStats : null;
  const results = Array.isArray(testResult.testResults) ? testResult.testResults : [];
  const isJest30 = perf !== null && 'setupFilesStart' in perf;

  let duration = null;
  let setup = null;
  if (perf !== null) {
    if (isJest30) {
      const fields = [
        perf.end, perf.start, perf.loadTestEnvironmentStart, perf.loadTestEnvironmentEnd,
        perf.setupFilesStart, perf.setupFilesEnd, perf.setupAfterEnvStart, perf.setupAfterEnvEnd,
      ].filter((v) => typeof v === 'number');
      const allZero = fields.length > 0 && fields.every((v) => v === 0);
      if (!allZero) {
        const durRaw = perf.end - perf.loadTestEnvironmentStart;
        if (typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw > 0) duration = roundMs(durRaw);
        const setupRaw = (perf.loadTestEnvironmentEnd - perf.loadTestEnvironmentStart)
          + (perf.setupFilesEnd - perf.setupFilesStart)
          + (perf.setupAfterEnvEnd - perf.setupAfterEnvStart);
        if (typeof setupRaw === 'number' && Number.isFinite(setupRaw) && setupRaw >= 0) setup = roundMs(setupRaw);
      }
    } else {
      const durRaw = perf.end - perf.start;
      if (typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw > 0) duration = roundMs(durRaw);
    }
  }
  if (duration !== null && setup !== null && setup > duration) setup = duration;

  let retries = 0;
  let anyFailedStatus = false;
  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    if (typeof r.invocations === 'number' && Number.isFinite(r.invocations)) {
      retries += Math.max(0, r.invocations - 1);
    }
    if (r.status === 'failed') anyFailedStatus = true;
  }

  const failureMessage = typeof testResult.failureMessage === 'string' ? testResult.failureMessage : '';
  const failed = (typeof testResult.numFailingTests === 'number' && testResult.numFailingTests > 0)
    || Boolean(testResult.testExecError)
    || failureMessage.length > 0
    || anyFailedStatus;
  const passing = typeof testResult.numPassingTests === 'number' ? testResult.numPassingTests : 0;
  const result = failed ? 'fail' : passing > 0 ? 'pass' : 'skip';

  return { result, duration_ms: duration, setup_ms: setup, retries };
}

function recordResult(state, testResult) {
  if (!testResult || typeof testResult !== 'object') return;
  const file = typeof testResult.testFilePath === 'string' && testResult.testFilePath !== ''
    ? testResult.testFilePath
    : null;
  if (file === null) return;
  mergeInto(state.merged, file, fileRecord(testResult));
}

function writeRecords(state) {
  const rows = [];
  const root = workspaceRoot();
  const sel = readSelection();
  const ids = {
    repo: env('GITHUB_REPOSITORY'),
    run: env('GITHUB_RUN_ID'),
    attempt: attemptValue(),
    job: env('GITHUB_JOB'),
  };
  for (const [file, rec] of state.merged) {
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
    merged: new Map(),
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

  onTestResult(_test, testResult) {
    const state = this.state;
    try {
      if (!state || !state.enabled || state.off) return;
      recordResult(state, testResult);
    } catch (err) {
      if (state && state.enabled) fail(state, err);
    }
  }

  onRunComplete() {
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
      writeRecords(state);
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
