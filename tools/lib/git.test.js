'use strict';
/**
 * Tests for tools/lib/git.js — `worktreeListDetailed` (#67), `resolveWorktreePathForBranch` and
 * `gitFailureLine` (#286/#287), the dirty-tree readings (#86), `ghRunForSha` (#92), and
 * `ghRunForCommit` (#293).
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * `worktreeListDetailed` is the ground-truth read `colab worktrees` reconciles its own records
 * against (tools/colab: `unrecordedWorktrees`). Getting the porcelain parse wrong in either
 * direction is exactly the failure #67 is about — a real worktree the parse drops is invisible
 * again, just one function lower — so this is built against real git, like landed.test.js, rather
 * than against a hand-written porcelain fixture that could quietly stop matching git's actual
 * output.
 *
 * `ghRunForSha` is the CI verdict `colab ship`'s gate reads, judged by the branch's CURRENT remote
 * head sha rather than by "the newest run" (#92). `git ls-remote` runs for real against a bare `origin` on disk (no network). `gh run list` is
 * network-bound and cannot run for real in a test, so a fake `gh` is placed first on PATH,
 * printing canned JSON from a file the test writes before each call. The property under test is
 * "given these {headSha,status,conclusion} rows, does ghRunForSha read the right one" — not gh's
 * own behaviour, which is out of scope here.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const git = require('./git.js');
const { worktreeListDetailed, dirtyTracked, dirtyUntracked, dirtyAny } = git;

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

// realpath, not just mkdtemp: on macOS `/tmp` is a symlink to `/private/tmp`, so git (which
// resolves paths for real) and a bare os.tmpdir() string disagree on what "the same path" is
// unless both sides are normalised the same way.
function tmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP.push(dir);
  return dir;
}

function repo() {
  const dir = tmp('git-test-');
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'git test');
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  g('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'README'), 'base\n');
  g('add', '-A'); g('commit', '-q', '-m', 'chore: base');
  return { dir, g };
}

test('main checkout only: one entry, branch main, not detached', () => {
  const r = repo();
  const rows = worktreeListDetailed(r.dir);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(path.resolve(rows[0].path), path.resolve(r.dir));
  assert.strictEqual(rows[0].branch, 'main');
  assert.strictEqual(rows[0].detached, false);
  assert.strictEqual(rows[0].bare, false);
});

test('a linked worktree is a second entry with its OWN path and branch', () => {
  const r = repo();
  const wtDir = tmp('git-test-wt-');
  fs.rmdirSync(wtDir); // `git worktree add` refuses an existing empty dir on some git versions; start clean
  r.g('worktree', 'add', '-b', 'feat/thing', wtDir);

  const rows = worktreeListDetailed(r.dir);
  assert.strictEqual(rows.length, 2);
  const linked = rows.find((w) => path.resolve(w.path) !== path.resolve(r.dir));
  assert.ok(linked, 'linked worktree missing from the parse');
  assert.strictEqual(path.resolve(linked.path), path.resolve(wtDir));
  assert.strictEqual(linked.branch, 'feat/thing');
  assert.strictEqual(linked.detached, false);
});

test('a detached worktree reports branch: null, detached: true — never a guessed branch name', () => {
  const r = repo();
  const sha = r.g('rev-parse', 'HEAD').trim();
  const wtDir = tmp('git-test-wt-');
  fs.rmdirSync(wtDir);
  r.g('worktree', 'add', '--detach', wtDir, sha);

  const rows = worktreeListDetailed(r.dir);
  const linked = rows.find((w) => path.resolve(w.path) !== path.resolve(r.dir));
  assert.ok(linked);
  assert.strictEqual(linked.branch, null);
  assert.strictEqual(linked.detached, true);
});

test('a non-repo path returns [] rather than throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-test-notrepo-'));
  TMP.push(dir);
  assert.deepStrictEqual(worktreeListDetailed(dir), []);
});

// --- resolveWorktreePathForBranch (#286) ---------------------------------------
//
// `colab ship`'s B0 used to trust a session's own `wtPath` record, which can be null or stale
// while a live worktree of that branch still exists on disk — and then mint a SECOND checkout of
// the same branch, which git refuses ("already checked out at …"). This is the ground-truth read
// that replaces it: built on `worktreeListDetailed` (already tested above against real git), not
// a fresh porcelain parse.

test('#286: a branch checked out in a linked worktree resolves to that worktree\'s path', () => {
  const r = repo();
  const wtDir = tmp('git-test-wt-');
  fs.rmdirSync(wtDir);
  r.g('worktree', 'add', '-b', 'feat/thing', wtDir);

  const found = git.resolveWorktreePathForBranch(r.dir, 'feat/thing');
  assert.strictEqual(path.resolve(found), path.resolve(wtDir));
});

test('#286: a branch not checked out anywhere resolves to null — the only safe case for an ephemeral checkout', () => {
  const r = repo();
  r.g('branch', 'feat/never-checked-out');
  assert.strictEqual(git.resolveWorktreePathForBranch(r.dir, 'feat/never-checked-out'), null);
});

test('#286: the main checkout itself resolves for its own current branch', () => {
  const r = repo();
  assert.strictEqual(path.resolve(git.resolveWorktreePathForBranch(r.dir, 'main')), path.resolve(r.dir));
});

// --- gitFailureLine (#287) ------------------------------------------------------
//
// `stderr.split('\n')[0]` on a failed `git worktree add` keeps git's generic progress line
// ("Preparing worktree (checking out '<branch>')") and discards the `fatal:` line beneath it —
// the only line naming what actually went wrong, including (on a checkout collision) the path of
// the worktree already holding the branch.

test('#287: prefers the fatal: line over a leading progress line', () => {
  const stderr = "Preparing worktree (checking out 'feat/x')\nfatal: 'feat/x' is already checked out at '/repo/wt1'";
  assert.strictEqual(git.gitFailureLine(stderr), "fatal: 'feat/x' is already checked out at '/repo/wt1'");
});

test('#287: falls back to the last non-empty line when there is no fatal: line', () => {
  const stderr = 'Preparing worktree (new branch \'x\')\nhint: something else\n';
  assert.strictEqual(git.gitFailureLine(stderr), "hint: something else");
});

test('#287: a single-line stderr returns that line', () => {
  assert.strictEqual(git.gitFailureLine('fatal: not a git repository'), 'fatal: not a git repository');
});

test('#287: empty/undefined stderr does not throw', () => {
  assert.strictEqual(git.gitFailureLine(''), '');
  assert.strictEqual(git.gitFailureLine(undefined), '');
});

// --- dirty readings (#86) -----------------------------------------------------
//
// The regression these pin is a DATA-LOSS one, so they are written against real git rather than a
// porcelain fixture: the bug was a disagreement about what `git status` actually emits, and a
// hand-written fixture would have agreed with the buggy reading.

test('#86 REGRESSION: a never-added file is invisible to dirtyTracked but caught by dirtyUntracked', () => {
  const r = repo();
  // The exact shape of a session's first hour: new module + new test, neither staged. There is no
  // copy in the index, in a commit, or on a remote — a teardown here destroys them outright.
  fs.writeFileSync(path.join(r.dir, 'checklist.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(r.dir, 'checklist.test.js'), '// tests\n');

  assert.strictEqual(dirtyTracked(r.dir), '', 'tracked reading must stay clean — this is the blind spot');
  const untracked = dirtyUntracked(r.dir);
  assert.match(untracked, /checklist\.js/);
  assert.match(untracked, /checklist\.test\.js/);
  assert.strictEqual(untracked.split('\n').length, 2);
});

test('#86: dirtyAny is the union — tracked edits AND untracked files', () => {
  const r = repo();
  fs.writeFileSync(path.join(r.dir, 'README'), 'base\nedited\n');
  fs.writeFileSync(path.join(r.dir, 'brand-new.js'), 'x\n');

  assert.match(dirtyTracked(r.dir), /README/);
  assert.match(dirtyUntracked(r.dir), /brand-new\.js/);
  assert.strictEqual(dirtyAny(r.dir).split('\n').length, 2);
});

test('#86: IGNORED files stay excluded — build output must not block a teardown', () => {
  const r = repo();
  fs.writeFileSync(path.join(r.dir, '.gitignore'), 'node_modules/\n.env\ndist/\n');
  r.g('add', '-A'); r.g('commit', '-q', '-m', 'chore: ignore');
  fs.mkdirSync(path.join(r.dir, 'node_modules'));
  fs.writeFileSync(path.join(r.dir, 'node_modules', 'pkg.js'), 'x\n');
  fs.writeFileSync(path.join(r.dir, '.env'), 'SECRET=1\n');

  // A worktree post-create hook legitimately produces these. Counting them would make every
  // worktree permanently un-removable without --force, which is how a safety gate gets disabled.
  assert.strictEqual(dirtyUntracked(r.dir), '');
  assert.strictEqual(dirtyAny(r.dir), '');
});

test('#86: -uall names the FILES in a new directory, not the collapsed directory', () => {
  const r = repo();
  fs.mkdirSync(path.join(r.dir, 'newmod'));
  fs.writeFileSync(path.join(r.dir, 'newmod', 'a.js'), 'a\n');
  fs.writeFileSync(path.join(r.dir, 'newmod', 'b.js'), 'b\n');

  // Default porcelain would emit a single `?? newmod/`. The gate is about to delete these, and a
  // directory name does not tell a human which of their new sources is at stake.
  const untracked = dirtyUntracked(r.dir);
  assert.match(untracked, /newmod\/a\.js/);
  assert.match(untracked, /newmod\/b\.js/);
});

test('#86: a clean tree reads clean on all three', () => {
  const r = repo();
  assert.strictEqual(dirtyTracked(r.dir), '');
  assert.strictEqual(dirtyUntracked(r.dir), '');
  assert.strictEqual(dirtyAny(r.dir), '');
});

test('#86: a path git cannot read degrades to clean, so a husk stays removable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-test-notrepo-'));
  TMP.push(dir);
  fs.writeFileSync(path.join(dir, 'orphan.txt'), 'x\n');
  // Deliberate, not fail-open-by-accident: `git status` failing where the directory exists means a
  // worktree that is no longer a worktree (#62's husk), and refusing there would strand it forever.
  assert.strictEqual(dirtyAny(dir), '');
});

// --- ghRunForSha (#92) ---------------------------------------------------------

/**
 * A repo with a real bare `origin`, one commit pushed to `main`. Returns the repo's work dir, its
 * HEAD sha, and `withFakeGh(runs, fn)` which points PATH at a `gh` stub returning `runs` as
 * `gh run list --json headSha,status,conclusion` would, for the duration of `fn`.
 */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-ghrun-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' });
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'ghrun test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(work, 'f.txt'), 'x\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const sha = g(work, 'rev-parse', 'HEAD').trim();

  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const runsFile = path.join(root, 'runs.json');
  // #321: the stub now DISPATCHES on the subcommand, because `ghRunJobs` calls `gh run view` and
  // must be able to answer differently from `gh run list`. Everything that is not `run view` still
  // gets runs.json verbatim, so every pre-existing case below is unaffected.
  const jobsFile = path.join(root, 'jobs.json');
  fs.writeFileSync(jobsFile, JSON.stringify({ jobs: [] }));
  // #887: when a test writes a REST answer here, `api -i …` answers it verbatim (HTTP head + body);
  // otherwise `api -i` falls through to runs.json, which has no HTTP status line — the old-gh shape
  // every pre-existing case relies on.
  const restFile = path.join(root, 'rest.txt');
  fs.writeFileSync(path.join(bin, 'gh'),
    `#!/bin/sh\nif [ "$1" = "run" ] && [ "$2" = "view" ]; then cat "${jobsFile}"; exit 0; fi\nif [ "$1" = "api" ] && [ "$2" = "-i" ] && [ -f "${restFile}" ]; then cat "${restFile}"; exit 0; fi\ncat "${runsFile}"\n`,
    { mode: 0o755 });
  // a `gh` that always fails, for the "gh run list failed" case
  const failBin = path.join(root, 'bin-fail');
  fs.mkdirSync(failBin);
  fs.writeFileSync(path.join(failBin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  function withFakeGh(runs, binDir, fn) {
    if (runs !== null) fs.writeFileSync(runsFile, JSON.stringify(runs));
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath}`;
    try { return fn(); } finally { process.env.PATH = prevPath; }
  }

  /** #321: `gh run view --json jobs` answers `body` (written verbatim, so an unparseable body can
   *  be tested too); `gh run list` still answers `runs`. */
  function withFakeGhJobs(runs, body, fn) {
    fs.writeFileSync(jobsFile, typeof body === 'string' ? body : JSON.stringify(body));
    return withFakeGh(runs, bin, fn);
  }

  /** #887: `gh api -i …` answers `restText` verbatim (HTTP head + body); `gh run list` answers `runs`. */
  function withRestAnswer(restText, runs, fn) {
    fs.writeFileSync(restFile, restText);
    if (runs !== null) fs.writeFileSync(runsFile, JSON.stringify(runs));
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath}`;
    try { return fn(); } finally {
      process.env.PATH = prevPath;
      try { fs.unlinkSync(restFile); } catch (_) {}
    }
  }

  return {
    work, sha,
    withFakeGh: (runs, fn) => withFakeGh(runs, bin, fn),
    withRestAnswer,
    withFailingGh: (fn) => withFakeGh([], failBin, fn),
    withFakeGhJobs,
  };
}

test('a cancelled sibling of a passing run on the SAME sha still reads green (#92, the deadlock case)', () => {
  const fx = fixture();
  // gh returns newest-first: the cancelled duplicate is row 0, the passing original is row 1 —
  // exactly the shape measured on the issue (two runs racing on one push, cancel-in-progress kills one).
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'cancelled' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'success', sha: fx.sha, createdAt: null, databaseId: null, runCount: 2 });
});

test('a stale run on an OLD sha does not count as green for the current head', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  // runCount is 0 here (not 1): the one row in the fixture is for a DIFFERENT sha, so `forSha`
  // (filtered to the current head) is empty — runCount counts siblings AT this sha, not gh's raw
  // row count.
  assert.deepStrictEqual(result, { status: 'none', conclusion: null, sha: fx.sha, createdAt: null, databaseId: null, runCount: 0 });
});

test('a failed sibling of a passing run on the SAME sha reads red, not green (#146/#162)', () => {
  const fx = fixture();
  // Two workflows on one push: the cheap one passed, the test suite failed. `find` used to
  // short-circuit on the first success in the array and never look at the failure sitting right
  // next to it — any-green where the gate's contract requires all-green.
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'completed', conclusion: 'failure' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'failure', sha: fx.sha, createdAt: null, databaseId: null, runCount: 2 });
});

test('a failed sibling wins regardless of array order — success listed first still reads red', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'failure' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'failure', sha: fx.sha, createdAt: null, databaseId: null, runCount: 2 });
});

test('a timed_out sibling of a passing run on the SAME sha reads red, not green (#165)', () => {
  const fx = fixture();
  // #146 closed any-green for `failure` specifically; #165 is the same shape one conclusion value
  // over — a `timed_out` sibling must be caught by the same all-green contract.
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'completed', conclusion: 'timed_out' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'timed_out', sha: fx.sha, createdAt: null, databaseId: null, runCount: 2 });
});

test('an action_required sibling of a passing run on the SAME sha reads red, not green (#165)', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'action_required' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'action_required', sha: fx.sha, createdAt: null, databaseId: null, runCount: 2 });
});

// --- #307: an UNFINISHED sibling blocks green exactly as a failed one does -------------------
// The allowlist above quantifies over `conclusion`; these quantify over `status`. A sibling that has
// not finished has not passed, so a fast workflow completing green must not answer for a slow one
// that is still running — the measured shape was build+lint green, tests still in_progress, and the
// gate reading "3 runs: all success".

test('#307: an in_progress sibling of a passing run reads NOT green — the masking order', () => {
  const fx = fixture();
  // gh returns newest-first; the passing fast workflow is row 0, so a first-completed-success pick
  // finds it immediately and never looks at the row below it.
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'in_progress', conclusion: null },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'in_progress');
  assert.notStrictEqual(result.conclusion, 'success');
  assert.strictEqual(result.runCount, 2);
});

test('#307: order-independent — the unfinished sibling listed first reads the same', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'in_progress', conclusion: null },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'in_progress');
  assert.strictEqual(result.runCount, 2);
});

test('#307: a QUEUED sibling blocks too — not-completed is the test, not the specific status word', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'queued', conclusion: null },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'queued');
  assert.strictEqual(result.runCount, 2);
});

test('#307: the observed 3-workflow shape — build+lint green, tests in flight — is not green', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'in_progress', conclusion: null },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'in_progress');
  assert.strictEqual(result.runCount, 3);
});

test('#307: the blocked verdict carries the UNFINISHED row\'s createdAt/databaseId, not the passing one\'s', () => {
  const fx = fixture();
  // ci-verdict.js judges slow-vs-WEDGED from exactly these two fields; handing back the finished
  // row's would age-check a run that already finished and could never wedge.
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success', createdAt: '2026-09-04T00:00:00Z', databaseId: 111 },
    { headSha: fx.sha, status: 'in_progress', conclusion: null, createdAt: '2026-09-04T01:00:00Z', databaseId: 222 },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.databaseId, 222);
  assert.strictEqual(result.createdAt, '2026-09-04T01:00:00Z');
});

test('#307 REGRESSION: all siblings finished, one cancelled — still green (#92\'s deadlock fix survives)', () => {
  const fx = fixture();
  // The new quantifier is over `status`, so `cancelled` — which is COMPLETED — must keep reading as
  // not-bad. Blocking here would re-open the deadlock #92 was filed to close.
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'cancelled' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'success', sha: fx.sha, createdAt: null, databaseId: null, runCount: 2 });
});

test('#307: a failed sibling still outranks an unfinished one — red beats retry-later', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'in_progress', conclusion: null },
    { headSha: fx.sha, status: 'completed', conclusion: 'failure' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'completed');
  assert.strictEqual(result.conclusion, 'failure');
});

test('#307: every sibling finished and green is still green — the ordinary ship case', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.conclusion, 'success');
  assert.strictEqual(result.runCount, 2);
});

test('#307: ghRunForCommit blocks on an unfinished sibling too — one rule, both entry points', () => {
  const fx = fixture();
  const runs = [
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'in_progress', conclusion: null },
  ];
  const viaSha = fx.withFakeGh(runs, () => git.ghRunForSha(fx.work, 'main'));
  const viaCommit = fx.withFakeGh(runs, () => git.ghRunForCommit(fx.work, 'main', fx.sha));
  assert.deepStrictEqual(viaCommit, viaSha);
  assert.strictEqual(viaCommit.status, 'in_progress');
});

test('the sha has runs but none succeeded — surfaces the most informative one, not a false none', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'failure' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'failure', sha: fx.sha, createdAt: null, databaseId: null, runCount: 1 });
});

test('a run still in flight for the sha is preferred over a finished-but-not-successful one', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'in_progress', conclusion: null },
    { headSha: fx.sha, status: 'completed', conclusion: 'cancelled' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'in_progress');
  assert.strictEqual(result.sha, fx.sha);
  assert.strictEqual(result.runCount, 2);
});

// --- runCount (#176) — the sample size a caller reports alongside its verdict ----------------

test('runCount is 1 for a single run at the sha — the ordinary, un-duplicated case', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.runCount, 1);
});

test('runCount counts every sibling workflow at the sha, not just the one whose conclusion is picked', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.runCount, 3);
});

test('a branch absent on origin returns null rather than a misleading verdict', () => {
  const fx = fixture();
  const result = fx.withFakeGh([{ headSha: fx.sha, status: 'completed', conclusion: 'success' }],
    () => git.ghRunForSha(fx.work, 'no-such-branch'));
  assert.strictEqual(result, null);
});

test('gh failing returns null, distinct from "no runs for this sha"', () => {
  const fx = fixture();
  const result = fx.withFailingGh(() => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result, null);
});

// --- #451: runs from workflows the repo does not own (`event: dynamic`) are not trunk's CI ------

test('#451: only dynamic (Dependabot) runs at the sha, all red — reads none, and names what it dropped', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'failure', event: 'dynamic', workflowName: 'Dependabot Updates', databaseId: 11 },
    { headSha: fx.sha, status: 'completed', conclusion: 'failure', event: 'dynamic', workflowName: 'Dependabot Updates', databaseId: 12 },
  ], () => git.ghRunForCommit(fx.work, 'main', fx.sha));
  assert.strictEqual(result.status, 'none');
  assert.strictEqual(result.runCount, 0);
  assert.deepStrictEqual(result.excluded.map((x) => [x.workflowName, x.conclusion, x.databaseId]),
    [['Dependabot Updates', 'failure', 11], ['Dependabot Updates', 'failure', 12]]);
});

test('#451: a dynamic red beside a repo-owned success reads green — the dropped row is not a sibling', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'failure', event: 'dynamic', workflowName: 'Dependabot Updates' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success', event: 'push', workflowName: 'ci' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.conclusion, 'success');
  assert.strictEqual(result.runCount, 1);
  assert.strictEqual(result.excluded.length, 1);
});

test('#451: a repo-owned red still blocks exactly as before, whatever the dynamic rows say', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success', event: 'dynamic', workflowName: 'Dependabot Updates' },
    { headSha: fx.sha, status: 'completed', conclusion: 'failure', event: 'push', workflowName: 'ci' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.status, 'completed');
  assert.strictEqual(result.conclusion, 'failure');
});

test('#451: an in-flight dynamic run does not hold a repo-owned green back (#307 counts repo runs only)', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'in_progress', conclusion: null, event: 'dynamic', workflowName: 'Dependabot Updates' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success', event: 'push', workflowName: 'ci' },
  ], () => git.ghRunForSha(fx.work, 'main'));
  assert.strictEqual(result.conclusion, 'success');
});

test('#451: no dynamic row — the shape is unchanged, no `excluded` key appears', () => {
  const r = git.summarizeRunsForCommit([{ headSha: 'a', status: 'completed', conclusion: 'success', event: 'push' }], 'a');
  assert.ok(!('excluded' in r));
  const missingEvent = git.summarizeRunsForCommit([{ headSha: 'a', status: 'completed', conclusion: 'failure' }], 'a');
  assert.strictEqual(missingEvent.conclusion, 'failure', 'a row with no event field is never dropped');
  assert.strictEqual(git.summarizeRunsForCommit(null, 'a'), null);
});

// --- #461: each workflow is judged by its NEWEST run at the sha -------------------------------
// Measured shape: a workflow_run-triggered release workflow fired once per CI attempt at one trunk
// sha — two `skipped` runs for the two red attempts, then a `success` for the green third. The
// stale skipped rows held the sha not-green forever.

const S461 = 'a';
function wf(name, conclusion, createdAt, databaseId, status = 'completed') {
  return { headSha: S461, status, conclusion, createdAt, databaseId, workflowName: name, event: 'workflow_run' };
}

test('#461: same workflow skipped, skipped, then success at one sha reads green', () => {
  const rows = [ // gh newest-first
    wf('release', 'success', '2026-10-03T12:00:00Z', 30),
    wf('ci', 'success', '2026-10-03T11:50:00Z', 29),
    wf('release', 'skipped', '2026-10-03T11:00:00Z', 20),
    wf('release', 'skipped', '2026-10-03T10:00:00Z', 10),
  ];
  const r = git.summarizeRunsForCommit(rows, S461);
  assert.strictEqual(r.status, 'completed');
  assert.strictEqual(r.conclusion, 'success');
  assert.strictEqual(r.runCount, 2, 'runCount counts the judged heads, not the superseded attempts');
  assert.deepStrictEqual(r.superseded.map((x) => x.databaseId), [20, 10]);
});

test('#461: order-independent — the superseded rows listed first still lose to the newer success', () => {
  const r = git.summarizeRunsForCommit([
    wf('release', 'skipped', '2026-10-03T10:00:00Z', 10),
    wf('release', 'success', '2026-10-03T12:00:00Z', 30),
  ], S461);
  assert.strictEqual(r.conclusion, 'success');
  assert.strictEqual(r.databaseId, 30);
});

test('#461: a DIFFERENT workflow failing beside a success still reads not-green', () => {
  const r = git.summarizeRunsForCommit([
    wf('release', 'success', '2026-10-03T12:00:00Z', 30),
    wf('ci', 'failure', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.conclusion, 'failure');
  assert.ok(!('superseded' in r), 'nothing superseded across workflows');
});

// --- #804: a run's `workflowName` is its title, so a workflow is grouped by id when the row has one ---

test('#804: one workflow whose runs differ only by title (run-name names the ref) is ONE group at one sha', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('release (fix/x)', 'success', '2026-10-03T12:00:00Z', 30), workflowId: 77 },
    { ...wf('release (fix/x)', 'skipped', '2026-10-03T10:00:00Z', 20), workflowId: 77 },
    { ...wf('ci', 'success', '2026-10-03T11:50:00Z', 29), workflowId: 78 },
  ], S461);
  assert.strictEqual(r.conclusion, 'success');
  assert.strictEqual(r.runCount, 2);
  assert.deepStrictEqual(r.superseded.map((x) => x.databaseId), [20]);
});

test('#804: equal titles with DIFFERENT workflow ids are still two workflows — never reduced', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('release', 'success', '2026-10-03T12:00:00Z', 30), workflowId: 77 },
    { ...wf('release', 'failure', '2026-10-03T10:00:00Z', 10), workflowId: 78 },
  ], S461);
  assert.strictEqual(r.conclusion, 'failure');
  assert.ok(!('superseded' in r));
});

// --- #806: a declared gate/ignore name matches the workflow, not the run title (run-name) ---
// Measured: with `ship-gate-workflows: [CI]`, a completed `CI · main` run at the sha read `none` for
// both success and failure, because setAsideReason compared the run's TITLE against the declared name.

const POLICY806 = {
  gate: ['CI'],
  ignore: [],
  workflowNameOf: (row) => ({ '.github/workflows/ci.yml': 'CI', '.github/workflows/other.yml': 'Other' }[row.workflowPath] ?? null),
};
const ci806 = (conclusion) => ({
  headSha: S461, status: 'completed', conclusion, databaseId: 5,
  workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push',
});

test('#806: a `CI · main` run of the gated workflow reads success / failure, not none', () => {
  const ok = git.summarizeRunsForCommit([ci806('success')], S461, { verifying: POLICY806 });
  assert.strictEqual(ok.status, 'completed');
  assert.strictEqual(ok.conclusion, 'success');
  const bad = git.summarizeRunsForCommit([ci806('failure')], S461, { verifying: POLICY806 });
  assert.strictEqual(bad.conclusion, 'failure');
  // Without the resolver the title is compared — the pre-#806 reading, and the defect: no run at all.
  const before = git.summarizeRunsForCommit([ci806('success')], S461, { verifying: { gate: ['CI'], ignore: [] } });
  assert.strictEqual(before.status, 'none');
  assert.deepStrictEqual(before.setAside.map((x) => x.why), ['not in ship-gate-workflows']);
});

test('#806: a run whose TITLE is the declared name but whose workflow is another does not count', () => {
  const r = git.summarizeRunsForCommit([
    { ...ci806('success'), workflowName: 'CI', workflowPath: '.github/workflows/other.yml', workflowId: 6 },
  ], S461, { verifying: POLICY806 });
  assert.strictEqual(r.status, 'none');
});

test('#461: a NEWER failure of the same workflow vetoes an older success — newest wins both ways', () => {
  const r = git.summarizeRunsForCommit([
    wf('ci', 'failure', '2026-10-03T12:00:00Z', 30),
    wf('ci', 'success', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.conclusion, 'failure');
});

test('#461 + #307: a newer run of the same workflow still in flight blocks green', () => {
  const r = git.summarizeRunsForCommit([
    wf('ci', null, '2026-10-03T12:00:00Z', 30, 'in_progress'),
    wf('ci', 'success', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.status, 'in_progress');
});

test('#461 + #92: a NEWER cancelled run of the same workflow never supersedes its success', () => {
  const r = git.summarizeRunsForCommit([
    wf('ci', 'cancelled', '2026-10-03T12:00:00Z', 30),
    wf('ci', 'success', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.conclusion, 'success');
});

test('#514: push failure + a NEWER skipped run of the same workflow reads red — skipped never supersedes a run that ran', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('ci', 'skipped', '2026-10-03T12:00:00Z', 30), event: 'pull_request' },
    { ...wf('ci', 'failure', '2026-10-03T10:00:00Z', 10), event: 'push' },
  ], S461);
  assert.strictEqual(r.conclusion, 'failure');
  assert.strictEqual(r.databaseId, 10);
});

test('#514: push success + a NEWER skipped run of the same workflow reads green', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('ci', 'skipped', '2026-10-03T12:00:00Z', 30), event: 'pull_request' },
    { ...wf('ci', 'success', '2026-10-03T10:00:00Z', 10), event: 'push' },
  ], S461);
  assert.strictEqual(r.status, 'completed');
  assert.strictEqual(r.conclusion, 'success');
  assert.deepStrictEqual(r.superseded.map((x) => x.databaseId), [30]);
});

test('#514: every run of a workflow skipped — still not green', () => {
  const r = git.summarizeRunsForCommit([
    wf('ci', 'skipped', '2026-10-03T12:00:00Z', 30),
    wf('ci', 'skipped', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.notStrictEqual(r.conclusion, 'success');
});

test('#461: every run of a workflow cancelled — still not green, as before', () => {
  const r = git.summarizeRunsForCommit([
    wf('ci', 'cancelled', '2026-10-03T12:00:00Z', 30),
    wf('ci', 'cancelled', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.notStrictEqual(r.conclusion, 'success');
});

test('#628: one workflow\'s only run cancelled beside another workflow\'s success — NOT green, and it names the workflow', () => {
  const r = git.summarizeRunsForCommit([
    wf('instruction-files', 'success', '2026-10-03T12:00:00Z', 30),
    wf('CI', 'cancelled', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.status, 'completed');
  assert.strictEqual(r.conclusion, 'cancelled');
  assert.deepStrictEqual(r.cancelledOnly, { workflowName: 'CI', databaseId: 10 });
  assert.strictEqual(r.runCount, 2);
});

test('#628: cancelled-only workflow beside a skipped attempt of itself and a sibling success — still not green', () => {
  const r = git.summarizeRunsForCommit([
    wf('lint', 'success', '2026-10-03T12:00:00Z', 40),
    wf('CI', 'cancelled', '2026-10-03T11:00:00Z', 20),
    wf('CI', 'skipped', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.notStrictEqual(r.conclusion, 'success');
});

test('#628 keeps #92: same workflow success + a NEWER cancelled, beside another workflow\'s success — green', () => {
  const r = git.summarizeRunsForCommit([
    wf('CI', 'cancelled', '2026-10-03T12:00:00Z', 30),
    wf('lint', 'success', '2026-10-03T11:00:00Z', 20),
    wf('CI', 'success', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.conclusion, 'success');
  assert.ok(!('cancelledOnly' in r));
});

test('#628: every workflow cancelled — not green', () => {
  const r = git.summarizeRunsForCommit([
    wf('CI', 'cancelled', '2026-10-03T12:00:00Z', 30),
    wf('lint', 'cancelled', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.notStrictEqual(r.conclusion, 'success');
  assert.strictEqual(r.status, 'completed');
});

test('#628: an UNNAMED cancelled row stays neutral (#92/#307 fixtures carry no workflowName)', () => {
  const r = git.summarizeRunsForCommit([
    { headSha: S461, status: 'completed', conclusion: 'cancelled' },
    { headSha: S461, status: 'completed', conclusion: 'success' },
  ], S461);
  assert.strictEqual(r.conclusion, 'success');
});

test('#461: no createdAt — databaseId orders; neither — gh newest-first order decides', () => {
  const byId = git.summarizeRunsForCommit([
    { headSha: S461, status: 'completed', conclusion: 'skipped', databaseId: 10, workflowName: 'release' },
    { headSha: S461, status: 'completed', conclusion: 'success', databaseId: 30, workflowName: 'release' },
  ], S461);
  assert.strictEqual(byId.conclusion, 'success');
  const byOrder = git.summarizeRunsForCommit([
    { headSha: S461, status: 'completed', conclusion: 'success', workflowName: 'release' },
    { headSha: S461, status: 'completed', conclusion: 'skipped', workflowName: 'release' },
  ], S461);
  assert.strictEqual(byOrder.conclusion, 'success');
});

test('#461: rows with no workflowName are never collapsed — the pre-#461 verdict is unchanged', () => {
  const r = git.summarizeRunsForCommit([
    { headSha: S461, status: 'completed', conclusion: 'success', createdAt: '2026-10-03T12:00:00Z' },
    { headSha: S461, status: 'completed', conclusion: 'skipped', createdAt: '2026-10-03T10:00:00Z' },
  ], S461);
  assert.strictEqual(r.conclusion, 'skipped');
  assert.strictEqual(r.runCount, 2);
  assert.ok(!('superseded' in r));
});

test('#461 + #451: a dynamic row is excluded before the per-workflow reduction', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('Dependabot Updates', 'failure', '2026-10-03T12:00:00Z', 40), event: 'dynamic' },
    wf('release', 'success', '2026-10-03T12:00:00Z', 30),
    wf('release', 'skipped', '2026-10-03T10:00:00Z', 10),
  ], S461);
  assert.strictEqual(r.conclusion, 'success');
  assert.strictEqual(r.excluded.length, 1);
  assert.strictEqual(r.superseded.length, 1);
});

// --- #688: a workflow whose every run was skipped does not decide the sha ------------------------
// Measured shape: every job of a workflow gated on an unset repository variable, firing on a trunk
// push. It concludes `skipped`, and the sha read not-green beside a green CI — every later ship refused.

const gated = (over = {}) => ({ ...wf('Windows install', 'skipped', '2026-10-03T12:00:00Z', 30), event: 'push', ...over });
const ci = (conclusion, over = {}) => ({ ...wf('CI', conclusion, '2026-10-03T10:00:00Z', 10), event: 'push', ...over });
const POLICY = { gate: null, ignore: [] };

for (const [label, opts] of [['no policy', {}], ['the verifying policy', { verifying: POLICY }]]) {
  test(`#688: a wholly skipped workflow beside a green CI reads green, and is named — ${label}`, () => {
    const r = git.summarizeRunsForCommit([gated(), ci('success')], S461, opts);
    assert.strictEqual(r.status, 'completed');
    assert.strictEqual(r.conclusion, 'success');
    assert.strictEqual(r.databaseId, 10);
    assert.strictEqual(r.runCount, 1, 'runCount counts what was judged');
    assert.deepStrictEqual(r.skippedOnly.map((x) => x.workflowName), ['Windows install']);
    assert.ok(!('allSkipped' in r));
  });
}

test('#688: beside a failure it names the failure, wherever the rows sort', () => {
  for (const rows of [[gated(), ci('failure')], [ci('failure'), gated()]]) {
    const r = git.summarizeRunsForCommit(rows, S461);
    assert.strictEqual(r.conclusion, 'failure');
    assert.strictEqual(r.databaseId, 10);
  }
});

test('#688: beside a CI still running it reads pending, never red', () => {
  const r = git.summarizeRunsForCommit([gated(), ci(null, { status: 'in_progress' })], S461);
  assert.strictEqual(r.status, 'in_progress');
  assert.strictEqual(r.conclusion, null);
});

test('#688: beside a CI whose only run was cancelled it stays #628\'s refusal, naming CI', () => {
  const r = git.summarizeRunsForCommit([gated(), ci('cancelled')], S461);
  assert.strictEqual(r.conclusion, 'cancelled');
  assert.deepStrictEqual(r.cancelledOnly, { workflowName: 'CI', databaseId: 10 });
});

test('#688: only skipped workflows at the sha — not green, nothing verified it, flagged allSkipped', () => {
  const r = git.summarizeRunsForCommit([gated(), gated({ workflowName: 'macOS install', databaseId: 31 })], S461, { verifying: POLICY });
  assert.strictEqual(r.conclusion, 'skipped');
  assert.strictEqual(r.allSkipped, true);
  assert.strictEqual(r.runCount, 2);
  assert.ok(!('skippedOnly' in r));
});

test('#688: skipped over a cancelled attempt of itself ran something — never set aside', () => {
  const r = git.summarizeRunsForCommit([
    gated(), gated({ conclusion: 'cancelled', createdAt: '2026-10-03T11:00:00Z', databaseId: 29 }), ci('success'),
  ], S461);
  assert.notStrictEqual(r.conclusion, 'success');
  assert.ok(!('skippedOnly' in r));
});

test('#688: a workflow named in ship-gate-workflows must run — a skip there stays not-green', () => {
  const r = git.summarizeRunsForCommit([gated(), ci('success')], S461, { verifying: { gate: ['CI', 'Windows install'], ignore: [] } });
  assert.strictEqual(r.conclusion, 'skipped');
  assert.ok(!('skippedOnly' in r));
});

test('#688: with no policy a workflow_run success verifies nothing, so a skipped CI still decides', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('Release', 'success', '2026-10-03T12:00:00Z', 40) },
    { ...wf('CI', 'skipped', '2026-10-03T10:00:00Z', 10), event: 'push' },
  ], S461);
  assert.strictEqual(r.conclusion, 'skipped');
  assert.ok(!('skippedOnly' in r));
});

test('#688: the verifying policy sets the release run aside first, so it cannot carry a skipped CI either', () => {
  const r = git.summarizeRunsForCommit([
    { ...wf('Release', 'success', '2026-10-03T12:00:00Z', 40) },
    { ...wf('CI', 'skipped', '2026-10-03T10:00:00Z', 10), event: 'push' },
  ], S461, { verifying: POLICY });
  assert.strictEqual(r.conclusion, 'skipped');
  assert.strictEqual(r.allSkipped, true);
});

test('#688: a row with no workflowName is never set aside (#92), and a row with no event can verify', () => {
  const unnamed = git.summarizeRunsForCommit([
    { headSha: S461, status: 'completed', conclusion: 'skipped' }, ci('success'),
  ], S461);
  assert.strictEqual(unnamed.conclusion, 'skipped');
  const noEvent = git.summarizeRunsForCommit([
    gated(), { headSha: S461, status: 'completed', conclusion: 'success', workflowName: 'CI' },
  ], S461);
  assert.strictEqual(noEvent.conclusion, 'success');
});

// --- ghRunForCommit (#293) — the same verdict, for a sha that is NOT necessarily the branch's
// current remote head (the merge-base a feature branch was cut from, almost always trunk history).

test('#293: verdict for an explicit historical sha, not the branch\'s current head', () => {
  const fx = fixture();
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'failure' },
  ], () => git.ghRunForCommit(fx.work, 'main', fx.sha));
  assert.deepStrictEqual(result, { status: 'completed', conclusion: 'failure', sha: fx.sha, createdAt: null, databaseId: null, runCount: 1 });
});

test('#293: ghRunForSha and ghRunForCommit agree at the SAME sha — same allowlist, same picks', () => {
  const fx = fixture();
  const runs = [
    { headSha: fx.sha, status: 'completed', conclusion: 'cancelled' },
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ];
  const viaSha = fx.withFakeGh(runs, () => git.ghRunForSha(fx.work, 'main'));
  const viaCommit = fx.withFakeGh(runs, () => git.ghRunForCommit(fx.work, 'main', fx.sha));
  assert.deepStrictEqual(viaCommit, viaSha);
});

test('#293: no sha given returns null — this function never resolves one itself', () => {
  const fx = fixture();
  const result = fx.withFakeGh([{ headSha: fx.sha, status: 'completed', conclusion: 'success' }],
    () => git.ghRunForCommit(fx.work, 'main', null));
  assert.strictEqual(result, null);
});

test('#293: a sha with no matching run reports status: none, runCount: 0', () => {
  const fx = fixture();
  const otherSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  const result = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'success' },
  ], () => git.ghRunForCommit(fx.work, 'main', otherSha));
  assert.deepStrictEqual(result, { status: 'none', conclusion: null, sha: otherSha, createdAt: null, databaseId: null, runCount: 0 });
});

test('#293: gh failing returns null for ghRunForCommit too', () => {
  const fx = fixture();
  const result = fx.withFailingGh(() => git.ghRunForCommit(fx.work, 'main', fx.sha));
  assert.strictEqual(result, null);
});

// --- GraphQL rate-limit → REST fallback (#164) -----------------------------
//
// `colab ship`'s post-merge writes (release the tracker claim, post the release comment, post the
// ship comment) all go through `gh issue edit`/`gh issue comment`, which is GraphQL under the
// hood — so a GraphQL-only quota exhaustion took out all three at once even though REST `core`
// still had budget (verified by hand on the same token, in the same minute, per the issue). The
// fix is a same-transport-first, REST-on-rate-limit-only fallback: `isGraphqlRateLimit` reads the
// `GraphQL:`-prefixed stderr line `gh` itself produces on that specific failure, and
// `ghIssueComment`/`ghIssueRelease` retry over `gh api` only when that reads true — never on a
// generic failure (network down, bad issue number, ...), where retrying a different transport
// would just be masking a real error as if it were a quota problem.
//
// A dispatching fake `gh` (not the fixed-JSON one above) is needed here because these functions
// make MULTIPLE distinct calls in sequence (GraphQL attempt, then a REST attempt per sub-write) —
// the fixture's single-response stub can't represent that. `FAKE_GH_BEHAVIOR` selects the canned
// outcome per call shape; `FAKE_GH_CALLS` (one JSON array of argv per line) is asserted against so
// a test can tell WHICH transport actually got called, not just the final return value.

function ghFallbackFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-ghfallback-'));
  TMP.push(root);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const callsFile = path.join(root, 'calls.jsonl');
  fs.writeFileSync(callsFile, '');

  const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (process.env.FAKE_GH_CALLS) fs.appendFileSync(process.env.FAKE_GH_CALLS, JSON.stringify(args) + '\\n');
const behavior = process.env.FAKE_GH_BEHAVIOR || 'ok';
function fail(msg) { process.stderr.write(msg + '\\n'); process.exit(1); }
function ok(out) { if (out) process.stdout.write(out); process.exit(0); }
const isGraphqlOp = (args[0] === 'issue' && (args[1] === 'comment' || args[1] === 'edit'));
const isApi = args[0] === 'api';
if (isGraphqlOp) {
  if (behavior === 'graphql-rate-limit-then-rest-ok' || behavior === 'graphql-rate-limit-both-fail') {
    return fail('GraphQL: API rate limit exceeded for installation ID 123. (' + (args[1] === 'comment' ? 'addComment' : 'updateIssue') + ')');
  }
  if (behavior === 'generic-fail') return fail('HTTP 404: Not Found');
  // #824: gh's GraphQL not-found text, naming the number in the argv (args[2] is the issue).
  if (behavior === 'missing-issue') return fail('GraphQL: Could not resolve to an issue or pull request with the number of ' + (args[2] || '') + '. (repository.issue)');
  if (behavior === 'missing-other-issue') return fail('GraphQL: Could not resolve to an issue or pull request with the number of 999. (repository.issue)');
  if (behavior === 'missing-repo') return fail('GraphQL: Could not resolve to a Repository with the name "nope/nope". (repository)');
  return ok();
}
if (isApi && args.includes('user')) return ok('octofake\\n');
// #363 claim-holder lookups — both REST reads. FAKE_GH_ASSIGNEES / FAKE_GH_LABELERS are
// comma lists (labelers oldest first, as the events endpoint returns them); FAKE_GH_LOOKUP_FAIL
// makes both reads fail, to prove the release still happens without them.
const readPath = args.find((a) => String(a).startsWith('repos/{owner}/{repo}/issues/') && !String(a).includes('/labels') && !String(a).endsWith('/assignees') && !String(a).endsWith('/comments'));
if (isApi && readPath && !args.includes('-X')) {
  if (process.env.FAKE_GH_LOOKUP_FAIL) return fail('HTTP 502: Bad Gateway');
  const list = (v) => String(v || '').split(',').filter(Boolean).map((l) => l + '\\n').join('');
  return ok(readPath.endsWith('/events') ? list(process.env.FAKE_GH_LABELERS) : list(process.env.FAKE_GH_ASSIGNEES));
}
if (isApi) {
  if (behavior === 'graphql-rate-limit-both-fail') return fail('HTTP 403: API rate limit exceeded (rest)');
  return ok();
}
fail('fake gh: unhandled invocation ' + JSON.stringify(args));
`;
  fs.writeFileSync(path.join(bin, 'gh'), script, { mode: 0o755 });

  function withBehavior(behavior, fn, extraEnv = {}) {
    fs.writeFileSync(callsFile, '');
    const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_BEHAVIOR: behavior, FAKE_GH_CALLS: callsFile,
      FAKE_GH_ASSIGNEES: undefined, FAKE_GH_LABELERS: undefined, FAKE_GH_LOOKUP_FAIL: undefined, ...extraEnv };
    const prev = {};
    for (const [k, v] of Object.entries(env)) {
      prev[k] = process.env[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { return fn(); }
    finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }

  function calls() {
    return fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  return { repo: root, withBehavior, calls };
}

test('isGraphqlRateLimit: true only for a GraphQL-prefixed rate-limit line', () => {
  assert.strictEqual(git.isGraphqlRateLimit('GraphQL: API rate limit exceeded for installation ID 123. (addComment)'), true);
  assert.strictEqual(git.isGraphqlRateLimit('HTTP 403: API rate limit exceeded (rest)'), false, 'a REST rate limit is not a GraphQL one');
  assert.strictEqual(git.isGraphqlRateLimit('GraphQL: Something else went wrong. (addComment)'), false, 'GraphQL failure that is not a rate limit');
  assert.strictEqual(git.isGraphqlRateLimit(''), false);
  assert.strictEqual(git.isGraphqlRateLimit(undefined), false);
});

test('ghIssueComment: GraphQL succeeds → posts once, never touches REST', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueComment(fx.repo, 164, 'hello'));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fx.calls().length, 1);
  assert.deepStrictEqual(fx.calls()[0].slice(0, 2), ['issue', 'comment']);
});

test('ghIssueComment: GraphQL rate-limited → falls back to REST and succeeds', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('graphql-rate-limit-then-rest-ok', () => git.ghIssueComment(fx.repo, 164, 'hello'));
  assert.strictEqual(r.ok, true, r.stderr);
  const calls = fx.calls();
  assert.strictEqual(calls.length, 2, 'GraphQL attempt then one REST retry');
  assert.deepStrictEqual(calls[0].slice(0, 2), ['issue', 'comment']);
  assert.strictEqual(calls[1][0], 'api');
  assert.ok(calls[1].some((a) => String(a).includes('/issues/164/comments')), 'hit the REST comments endpoint');
});

test('ghIssueComment: a non-rate-limit GraphQL failure is NOT retried over REST', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('generic-fail', () => git.ghIssueComment(fx.repo, 164, 'hello'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fx.calls().length, 1, 'no REST fallback attempted for an unrelated error');
});

const editCalls = (calls) => calls.filter((c) => c[0] === 'issue' && c[1] === 'edit');
const removedAssignees = (edit) => String(edit[edit.indexOf('--remove-assignee') + 1]).split(',');

test('ghIssueRelease: GraphQL succeeds → one write, both label+assignee in it', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 164));
  assert.strictEqual(r.ok, true);
  const edits = editCalls(fx.calls());
  assert.strictEqual(edits.length, 1, 'one GraphQL write');
  assert.ok(edits[0].includes('--remove-label') && edits[0].includes('--remove-assignee'));
  assert.ok(fx.calls().every((c) => c[0] !== 'api' || !c.includes('-X')), 'no REST write on the happy path');
});

// --- #363: release removes the assignee who HOLDS the claim, read from the issue ------------
//
// The two incidents behind it: an issue claimed (label + assignee) under one account and released
// under another. The old release dropped `@me` only, so the label went and the claimer stayed
// assigned — a half-claim, "neither free nor taken", which nobody starts. The caller here is the
// fake's `octofake`; the claim is taken as `alice`.

test('#363 ghIssueRelease: claim by one login, release by another → unassigns the claimer too, and says so', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 297),
    { FAKE_GH_ASSIGNEES: 'alice', FAKE_GH_LABELERS: 'alice' });
  assert.strictEqual(r.ok, true, r.stderr);
  const edits = editCalls(fx.calls());
  assert.strictEqual(edits.length, 1);
  assert.deepStrictEqual(removedAssignees(edits[0]).sort(), ['@me', 'alice']);
  assert.deepStrictEqual(r.others, ['alice'], 'the caller learns it removed someone else');
  assert.strictEqual(r.caller, 'octofake');
});

test('#363 ghIssueRelease: the LATEST in-progress labeler is the claimer, not the first', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 301),
    { FAKE_GH_ASSIGNEES: 'bob', FAKE_GH_LABELERS: 'alice,bob' });
  assert.deepStrictEqual(removedAssignees(editCalls(fx.calls())[0]).sort(), ['@me', 'bob']);
  assert.deepStrictEqual(r.others, ['bob']);
});

test('#363 ghIssueRelease: claimed and released by the same login → @me only, nothing to report', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 1),
    { FAKE_GH_ASSIGNEES: 'octofake', FAKE_GH_LABELERS: 'octofake' });
  assert.deepStrictEqual(removedAssignees(editCalls(fx.calls())[0]), ['@me']);
  assert.deepStrictEqual(r.others, []);
  assert.strictEqual(r.note, '');
});

test('#363 ghIssueRelease: an assignee who is NOT the claimer is left alone', () => {
  // An owner assigned for responsibility, not as a claim — the claimer (octofake) is the caller.
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 2),
    { FAKE_GH_ASSIGNEES: 'owner,octofake', FAKE_GH_LABELERS: 'octofake' });
  assert.deepStrictEqual(removedAssignees(editCalls(fx.calls())[0]), ['@me']);
  assert.deepStrictEqual(r.others, []);
});

test('#363 ghIssueRelease: a claimer no longer assigned is not unassigned again', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 3),
    { FAKE_GH_ASSIGNEES: '', FAKE_GH_LABELERS: 'alice' });
  assert.deepStrictEqual(removedAssignees(editCalls(fx.calls())[0]), ['@me']);
  assert.deepStrictEqual(r.others, []);
});

test('#363 ghIssueRelease: selfOnly (the yield path) never looks the claimer up — the winner keeps their assignee', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 4, { selfOnly: true }),
    { FAKE_GH_ASSIGNEES: 'winner', FAKE_GH_LABELERS: 'winner' });
  assert.deepStrictEqual(removedAssignees(editCalls(fx.calls())[0]), ['@me']);
  assert.ok(!fx.calls().some((c) => c.some((a) => /\/events$/.test(String(a)))), 'no events read');
  assert.deepStrictEqual(r.others, []);
});

test('#363 ghIssueRelease: lookup fails → still releases (@me), and the note says a half-claim may remain', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('ok', () => git.ghIssueRelease(fx.repo, 5), { FAKE_GH_LOOKUP_FAIL: '1' });
  assert.strictEqual(r.ok, true, r.stderr);
  assert.deepStrictEqual(removedAssignees(editCalls(fx.calls())[0]), ['@me']);
  assert.match(r.note, /could not read who holds the claim/);
});

test('#363 ghIssueRelease: GraphQL rate-limited → the REST assignee delete names the claimer too', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('graphql-rate-limit-then-rest-ok', () => git.ghIssueRelease(fx.repo, 6),
    { FAKE_GH_ASSIGNEES: 'alice', FAKE_GH_LABELERS: 'alice' });
  assert.strictEqual(r.ok, true, r.stderr);
  const del = fx.calls().find((c) => c[0] === 'api' && c.includes('DELETE') && c.some((a) => String(a).endsWith('/assignees')));
  assert.ok(del, 'REST assignee delete issued');
  assert.ok(del.includes('assignees[]=octofake') && del.includes('assignees[]=alice'), JSON.stringify(del));
  assert.deepStrictEqual(r.others, ['alice']);
});

test('ghIssueRelease: GraphQL rate-limited → REST label delete + REST assignee delete both succeed', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('graphql-rate-limit-then-rest-ok', () => git.ghIssueRelease(fx.repo, 164));
  assert.strictEqual(r.ok, true, r.stderr);
  const calls = fx.calls();
  // GraphQL attempt, then the two REST deletes. The login is resolved (`gh api user`, cached per
  // process) BEFORE the write since #363, so it is asserted by what the delete names, not by a call.
  const edit = calls.findIndex((c) => c[0] === 'issue' && c[1] === 'edit');
  assert.ok(edit >= 0, 'GraphQL attempted first');
  const apiCalls = calls.slice(edit + 1).filter((c) => c[0] === 'api');
  assert.ok(apiCalls.some((c) => c.includes('assignees[]=octofake')), 'removed the caller by login over REST');
  assert.ok(apiCalls.some((c) => c.some((a) => String(a).includes('/labels/in-progress'))), 'deleted the label over REST');
  assert.ok(apiCalls.some((c) => c.some((a) => String(a).includes('/assignees'))), 'removed the assignee over REST');
});

test('ghIssueRelease: rate-limited on GraphQL AND REST → fails, reporting both sub-writes', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('graphql-rate-limit-both-fail', () => git.ghIssueRelease(fx.repo, 164));
  assert.strictEqual(r.ok, false);
  assert.match(r.stderr, /label removal/);
  assert.match(r.stderr, /assignee removal/);
});

test('ghIssueRelease: a non-rate-limit GraphQL failure is NOT retried over REST', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('generic-fail', () => git.ghIssueRelease(fx.repo, 164));
  assert.strictEqual(r.ok, false);
  assert.ok(!r.missing, 'a generic 404 is not a missing issue (#824)');
  assert.ok(!fx.calls().some((c) => c[0] === 'api' && c.includes('-X')), 'no REST fallback attempted for an unrelated error');
});

// --- #824: "no such issue" is a completed release, not a failure to retry ------------------------

test('#824 isIssueMissing: only the tracker saying THIS number does not exist', () => {
  assert.strictEqual(git.isIssueMissing('GraphQL: Could not resolve to an issue or pull request with the number of 99. (repository.issue)', 99), true);
  assert.strictEqual(git.isIssueMissing('GraphQL: Could not resolve to an issue or pull request with the number of 99. (repository.issue)', '99'), true, 'the number may arrive as a string');
  assert.strictEqual(git.isIssueMissing('GraphQL: Could not resolve to an issue or pull request with the number of 99. (repository.issue)', 100), false, 'a resolve failure for a DIFFERENT number is a different issue');
  assert.strictEqual(git.isIssueMissing('GraphQL: Could not resolve to a Repository with the name "nope/nope". (repository)', 99), false, 'a missing repository is not a missing issue');
  assert.strictEqual(git.isIssueMissing('HTTP 404: Not Found', 99), false, 'a generic 404 names no number');
  assert.strictEqual(git.isIssueMissing('GraphQL: API rate limit exceeded. (updateIssue)', 99), false);
  assert.strictEqual(git.isIssueMissing('', 99), false);
  assert.strictEqual(git.isIssueMissing(undefined, 99), false);
});

test('#824 ghIssueRelease: the tracker says the issue does not exist → success with `missing`, no retry', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('missing-issue', () => git.ghIssueRelease(fx.repo, 99));
  assert.strictEqual(r.ok, true, 'a gone issue is a completed release, not a failure');
  assert.strictEqual(r.missing, true);
  assert.deepStrictEqual(r.others, []);
  assert.strictEqual(r.note, '');
  assert.strictEqual(r.caller, 'octofake');
  assert.ok(!fx.calls().some((c) => c[0] === 'api' && c.includes('-X')), 'no REST write is attempted');
});

test('#824 ghIssueRelease: a resolve failure for a DIFFERENT number is a real failure, not `missing`', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('missing-other-issue', () => git.ghIssueRelease(fx.repo, 99));
  assert.strictEqual(r.ok, false);
  assert.ok(!r.missing);
  assert.match(r.stderr, /Could not resolve to an issue/);
});

test('#824 ghIssueRelease: a missing REPOSITORY is a real failure, not `missing`', () => {
  const fx = ghFallbackFixture();
  const r = fx.withBehavior('missing-repo', () => git.ghIssueRelease(fx.repo, 99));
  assert.strictEqual(r.ok, false);
  assert.ok(!r.missing);
});

// --- ghRunsForCommit + ghRunJobs (#321) ------------------------------------------------------

test('#321 ghRunsForCommit: returns EVERY row at the sha, not the single row ghRunForCommit picks', () => {
  const fx = fixture();
  const rows = fx.withFakeGh([
    { headSha: fx.sha, status: 'completed', conclusion: 'failure', databaseId: 1 },
    { headSha: fx.sha, status: 'completed', conclusion: 'success', databaseId: 2 },
    { headSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', status: 'completed', conclusion: 'failure', databaseId: 3 },
  ], () => git.ghRunsForCommit(fx.work, 'main', fx.sha));
  // The point of the split: ghRunForCommit would return ONE verdict row here, and a red job sitting
  // in the workflow it did not pick would be invisible to the #321 carve-out.
  assert.deepStrictEqual(rows.map((r) => r.databaseId), [1, 2]);
});

test('#321 ghRunsForCommit: no rows at the sha is an EMPTY array, a failed read is null — never confused', () => {
  const fx = fixture();
  const none = fx.withFakeGh([
    { headSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', status: 'completed', conclusion: 'success' },
  ], () => git.ghRunsForCommit(fx.work, 'main', fx.sha));
  assert.deepStrictEqual(none, []);
  assert.strictEqual(fx.withFailingGh(() => git.ghRunsForCommit(fx.work, 'main', fx.sha)), null);
  assert.strictEqual(git.ghRunsForCommit(fx.work, 'main', ''), null);
});

test('#321 ghRunJobs: returns per-job name/status/conclusion/timestamps and the STEP list', () => {
  const fx = fixture();
  const jobs = fx.withFakeGhJobs([], {
    jobs: [{
      name: 'browser', status: 'completed', conclusion: 'failure',
      startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:36Z',
      steps: [{ name: 'Wait for MySQL', status: 'completed', conclusion: 'failure' }],
    }],
  }, () => git.ghRunJobs(fx.work, 4242));
  assert.deepStrictEqual(jobs, [{
    name: 'browser', status: 'completed', conclusion: 'failure',
    startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:36Z',
    steps: [{ name: 'Wait for MySQL', status: 'completed', conclusion: 'failure' }],
  }]);
});

test('#321 ghRunJobs: a job with no steps array degrades to steps:null — unmeasurable, never an empty list', () => {
  const fx = fixture();
  const jobs = fx.withFakeGhJobs([], { jobs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] },
    () => git.ghRunJobs(fx.work, 1));
  assert.strictEqual(jobs[0].steps, null);
  assert.strictEqual(jobs[0].startedAt, null);
});

test('#321 ghRunJobs: null on a gh failure, an unparseable body, a shape with no jobs array, or no run id', () => {
  const fx = fixture();
  assert.strictEqual(fx.withFailingGh(() => git.ghRunJobs(fx.work, 1)), null);
  assert.strictEqual(fx.withFakeGhJobs([], 'not json at all', () => git.ghRunJobs(fx.work, 1)), null);
  assert.strictEqual(fx.withFakeGhJobs([], { jobs: 'nope' }, () => git.ghRunJobs(fx.work, 1)), null);
  assert.strictEqual(git.ghRunJobs(fx.work, null), null);
  assert.strictEqual(git.ghRunJobs(fx.work, undefined), null);
});

// ---------------------------------------------------------------------------------------------
// #343 — branchRefs.localFromRemote: the reflog's creation entry, per creation path (real git)
// ---------------------------------------------------------------------------------------------

function dwimFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-git-dwim-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const g = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
  g('config', 'core.hooksPath', path.join(root, '.nohooks'));
  g('remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(work, 'f'), 'a\n');
  g('add', 'f'); g('commit', '-q', '-m', 'init'); g('push', '-q', 'origin', 'main');
  // every name below exists ONLY on origin until its creation path runs
  for (const b of ['co', 'sw', 'wt', 'track', 'cbo', 'pushed-here']) {
    if (b === 'pushed-here') continue;
    g('branch', '-q', b); g('push', '-q', 'origin', b); g('branch', '-q', '-D', b);
  }
  g('fetch', '-q', 'origin');
  return { root, work, g };
}

test('#343: every git path that makes the local ref FROM origin/<b> reads localFromRemote; a locally-made branch does not', () => {
  const { root, work, g } = dwimFixture();
  try {
    g('checkout', '-q', 'co'); g('checkout', '-q', 'main');                 // DWIM checkout
    g('switch', '-q', 'sw'); g('switch', '-q', 'main');                     // DWIM switch
    g('worktree', 'add', '-q', path.join(root, 'wt1'), 'wt');               // DWIM worktree add
    g('branch', '-q', '--track', 'track', 'origin/track');                  // explicit --track
    g('checkout', '-q', '-b', 'cbo', 'origin/cbo');                         // checkout -b <b> origin/<b>
    fs.writeFileSync(path.join(work, 'f'), 'b\n'); g('commit', '-q', '-am', 'local work on top');
    g('checkout', '-q', 'main');
    g('checkout', '-q', '-b', 'local'); g('checkout', '-q', 'main');         // checkout -b (HEAD)
    g('checkout', '-q', '-b', 'off-main', 'origin/main'); g('checkout', '-q', 'main'); // other name off origin
    g('checkout', '-q', '-b', 'pushed-here'); g('push', '-q', '-u', 'origin', 'pushed-here'); g('checkout', '-q', 'main');

    for (const b of ['co', 'sw', 'wt', 'track', 'cbo']) {
      const r = git.branchRefs(work, b);
      assert.ok(r.localSha && r.remoteSha, `${b}: both refs resolve`);
      assert.strictEqual(r.localFromRemote, true, `${b}: created from origin/${b}`);
    }
    for (const b of ['local', 'off-main', 'pushed-here']) {
      assert.strictEqual(git.branchRefs(work, b).localFromRemote, false, `${b}: made here`);
    }
    const remoteOnly = git.branchRefs(work, 'nope');
    assert.deepStrictEqual(remoteOnly, { localSha: null, remoteSha: null, localFromRemote: false });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('#343: no reflog (core.logAllRefUpdates=false) degrades to the pre-#343 reading — local', () => {
  const { root, work, g } = dwimFixture();
  try {
    g('config', 'core.logAllRefUpdates', 'false');
    g('checkout', '-q', 'co'); g('checkout', '-q', 'main');
    const r = git.branchRefs(work, 'co');
    assert.ok(r.localSha);
    assert.strictEqual(r.localFromRemote, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #301 — which remote. One resolver; `origin` repos keep their exact path; ambiguity is refused.
// ---------------------------------------------------------------------------

/** A work repo with one bare remote per name in `remotes` (each seeded with `main`), plus config. */
function remotesFixture(remotes, config = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-git-remote-'));
  const work = path.join(root, 'work');
  const g = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
  g('config', 'core.hooksPath', path.join(root, '.nohooks'));
  fs.writeFileSync(path.join(work, 'f'), 'a\n');
  g('add', 'f'); g('commit', '-q', '-m', 'init');
  for (const name of remotes) {
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    g('remote', 'add', name, bare);
    g('push', '-q', name, 'main');
  }
  for (const [k, v] of Object.entries(config)) g('config', k, v);
  git._resetRemoteCache();
  return { root, work, g };
}

const RESOLUTION_CASES = [
  // [remotes, config, expected name, expected source]
  [['origin'], {}, 'origin', 'origin'],
  [['upstream'], {}, 'upstream', 'single'],
  [['origin', 'upstream'], { 'remote.pushDefault': 'upstream' }, 'origin', 'origin'], // origin outranks pushDefault
  [['a', 'b'], { 'remote.pushDefault': 'b' }, 'b', 'pushDefault'],
  [['a', 'b'], { 'colab.remote': 'b' }, 'b', 'config'],
  [['origin', 'b'], { 'colab.remote': 'b' }, 'b', 'config'],                         // the override wins over origin
  [[], {}, null, 'none'],
];

for (const [remotes, config, name, source] of RESOLUTION_CASES) {
  test(`#301: remotes [${remotes.join(',')}] + ${JSON.stringify(config)} resolve to ${name} (${source})`, () => {
    const { root, work } = remotesFixture(remotes, config);
    try {
      const info = git.remoteInfo(work);
      assert.strictEqual(info.name, name);
      assert.strictEqual(info.source, source);
      assert.strictEqual(git.remoteName(work), name);
      assert.strictEqual(git.remoteFor(work), name || 'origin'); // no remote → the literal, so git fails exactly as before
      assert.strictEqual(git.claimRemote(work), name);
      assert.strictEqual(git.remoteProblem(info), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('#301: two remotes, neither origin nor pushDefault — remoteName refuses loudly, naming both and the fix; remoteInfo does not throw', () => {
  const { root, work } = remotesFixture(['a', 'b']);
  try {
    const info = git.remoteInfo(work);
    assert.strictEqual(info.name, null);
    assert.strictEqual(info.source, 'ambiguous');
    assert.deepStrictEqual(info.remotes, ['a', 'b']);
    for (const fn of [git.remoteName, git.remoteFor, git.claimRemote]) {
      assert.throws(() => fn(work), (e) => /\ba\b/.test(e.message) && /\bb\b/.test(e.message) && /git config colab\.remote/.test(e.message));
    }
    // read-only helpers never throw — they degrade exactly as a remote-less repo does
    assert.strictEqual(git.remoteUrl(work), null);
    assert.strictEqual(git.branchExists(work, 'nope'), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('#301: colab.remote naming a remote that does not exist is refused, never a fall-through to origin', () => {
  const { root, work } = remotesFixture(['origin'], { 'colab.remote': 'nope' });
  try {
    assert.strictEqual(git.remoteInfo(work).source, 'config-missing');
    assert.throws(() => git.remoteName(work), /colab\.remote names "nope".*no such remote/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('#301: in a repo whose only remote is `upstream`, the branch helpers read refs/remotes/upstream/*', () => {
  const { root, work, g } = remotesFixture(['upstream']);
  try {
    g('branch', '-q', 'feat/x-1'); g('push', '-q', 'upstream', 'feat/x-1'); g('branch', '-q', '-D', 'feat/x-1');
    g('fetch', '-q', 'upstream');
    g('remote', 'set-head', 'upstream', 'main');
    const up = g('rev-parse', 'refs/remotes/upstream/feat/x-1');
    assert.strictEqual(git.branchExists(work, 'feat/x-1'), true);
    assert.deepStrictEqual(git.branchRefs(work, 'feat/x-1'), { localSha: null, remoteSha: up, localFromRemote: false });
    assert.deepStrictEqual(git.existingBranchRef(work, 'feat/x-1'), { ref: 'refs/remotes/upstream/feat/x-1', sha: up.slice(0, 7) });
    assert.strictEqual(git.detectTrunk(work), 'main');
    assert.strictEqual(git.remoteUrl(work), path.join(root, 'upstream.git'));
    g('checkout', '-q', 'feat/x-1'); g('checkout', '-q', 'main'); // DWIM from upstream/<b>
    assert.strictEqual(git.branchRefs(work, 'feat/x-1').localFromRemote, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('#550: parseRemoteHeads lists claim refs as branches, and a real branch of the same name wins', () => {
  const { parseRemoteHeads, claimRef } = require('./git');
  const out = [
    'aaaaaaa1111111111111111111111111111111111\trefs/heads/main',
    'bbbbbbb2222222222222222222222222222222222\trefs/claims/feat/x-9',
    'ccccccc3333333333333333333333333333333333\trefs/claims/feat/y-10',
    'ddddddd4444444444444444444444444444444444\trefs/heads/feat/y-10',
    'eeeeeee5555555555555555555555555555555555\trefs/pull/3/head',
  ].join('\n');
  const heads = parseRemoteHeads(out);
  assert.deepStrictEqual(heads.find((h) => h.branch === 'feat/x-9'), { branch: 'feat/x-9', sha: 'bbbbbbb', claimRef: true });
  assert.deepStrictEqual(heads.find((h) => h.branch === 'feat/y-10'), { branch: 'feat/y-10', sha: 'ddddddd' });
  assert.strictEqual(heads.length, 3);
  assert.strictEqual(claimRef('feat/x-9'), 'refs/claims/feat/x-9');
});

test('#741: claim locks are read apart from heads — refs/heads/claim/<N> is never a branch, claim/<non-number> is nothing', () => {
  const { parseRemoteHeads, parseClaimLocks, claimLockRef } = require('./git');
  const out = [
    'aaaaaaa1111111111111111111111111111111111\trefs/heads/main',
    'bbbbbbb2222222222222222222222222222222222\trefs/heads/claim/741',
    'ccccccc3333333333333333333333333333333333\trefs/heads/claim/_triage',
    'ddddddd4444444444444444444444444444444444\trefs/heads/feat/x-741',
    'eeeeeee5555555555555555555555555555555555\trefs/claims/feat/y-9',
  ].join('\n');
  assert.deepStrictEqual(parseRemoteHeads(out).map((h) => h.branch).sort(), ['feat/x-741', 'feat/y-9', 'main']);
  assert.deepStrictEqual(parseClaimLocks(out), [{ issue: 741, sha: 'bbbbbbb', fullSha: 'bbbbbbb2222222222222222222222222222222222' }]);
  assert.strictEqual(claimLockRef(741), 'refs/heads/claim/741');
});

test('#741: the lock message carries its holder and [skip ci]; another writer\'s format reads too', () => {
  const { claimLockMessage, parseClaimLockMessage } = require('./git');
  const msg = claimLockMessage({ nums: [115, 114], branch: 'feat/x-115-114', machine: 'box-a', machineId: 'm:1', session: 's1', claimedAt: '2026-11-14T00:00:00Z' });
  assert.match(msg, /^claim: #115 #114\n\n/);
  assert.match(msg, /^\[skip ci\]$/m);
  const tr = parseClaimLockMessage(msg);
  assert.strictEqual(tr.colab, true);
  assert.strictEqual(tr.branch, 'feat/x-115-114');
  assert.strictEqual(tr.machine, 'box-a');
  assert.strictEqual(tr.session, 's1');
  const other = parseClaimLockMessage('tree 0\nauthor orchestrator-claim <claim@orchestrator.invalid> 1 +0900\n\nclaim: #741\n\nMachine: box-b\nIntent: 24355\nClaim-Id: 33fb\n[skip ci]\n');
  assert.deepStrictEqual([other.colab, other.machine, other.intent, other.claimId, other.author], [false, 'box-b', '24355', '33fb', 'orchestrator-claim']);
  assert.strictEqual(claimLockMessage({ nums: [1], branch: 'a\nb', claimedAt: 'x' }).includes('Branch: a b'), true, 'a value never breaks a line');
});

test('#746: the lock subject\'s issues are parsed — from a bare message and from a cat-file commit body', () => {
  const { claimLockMessage, parseClaimLockMessage } = require('./git');
  assert.deepStrictEqual(parseClaimLockMessage(claimLockMessage({ nums: [115, 114], claimedAt: 'x' })).issues, [115, 114]);
  const body = 'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor orchestrator-claim <claim@orchestrator.invalid> 1 +0900\ncommitter orchestrator-claim <claim@orchestrator.invalid> 1 +0900\n\nclaim: #746\n\nMachine: box-b\n[skip ci]\n';
  assert.deepStrictEqual(parseClaimLockMessage(body).issues, [746]);
  assert.deepStrictEqual(parseClaimLockMessage('chore: not a lock\n\nclaim: #9\n').issues, [], 'only the subject counts');
  assert.deepStrictEqual(parseClaimLockMessage('claim: _triage\n').issues, []);
});

test('#741: takeClaimLocks is create-only and atomic; releaseClaimLock leaves a lock someone else re-took', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-lock-'));
  try {
    const origin = path.join(root, 'o.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const clone = (n) => {
      const d = path.join(root, n);
      execFileSync('git', ['init', '-q', '-b', 'main', d]);
      execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: d });
      return d;
    };
    const a = clone('a'), b = clone('b');
    const ca = git.makeClaimLockCommit(a, git.claimLockMessage({ nums: [5], claimedAt: 'x' }));
    const cb = git.makeClaimLockCommit(b, git.claimLockMessage({ nums: [4, 5], claimedAt: 'y' }));
    assert.ok(ca.ok && cb.ok, ca.stderr || cb.stderr);
    assert.strictEqual(execFileSync('git', ['cat-file', '-p', ca.sha], { cwd: a, encoding: 'utf8' }).includes('parent '), false, 'parentless');
    assert.strictEqual(git.takeClaimLocks(a, 'origin', [5], ca.sha).ok, true);
    const lost = git.takeClaimLocks(b, 'origin', [4, 5], cb.sha);
    assert.strictEqual(lost.ok, false, 'claim/5 exists — B loses');
    const ls = () => execFileSync('git', ['ls-remote', origin, 'refs/heads/claim/*'], { encoding: 'utf8' });
    assert.doesNotMatch(ls(), /claim\/4/, 'atomic: claim/4 was not taken either');
    assert.strictEqual(git.takeClaimLocks(b, 'origin', [4], cb.sha).ok, true);
    // A forced takeover leases on the holder it saw; B now holds 5, and A's release must not touch it.
    assert.strictEqual(git.takeClaimLocks(b, 'origin', [5], cb.sha, { expect: { 5: ca.sha } }).ok, true);
    const r = git.releaseClaimLock(a, 'origin', 5, ca.sha);
    assert.deepStrictEqual([r.ok, r.moved], [true, true]);
    assert.match(ls(), /claim\/5/);
    assert.strictEqual(git.releaseClaimLock(b, 'origin', 5, cb.sha).ok, true);
    assert.doesNotMatch(ls(), /claim\/5/);
    assert.deepStrictEqual(git.releaseClaimLock(b, 'origin', 5, cb.sha), { ok: true, absent: true });
    const read = git.readClaimLock(a, 'origin', 4, null);
    assert.strictEqual(read.ok, true, read.stderr);
    assert.strictEqual(read.trailers.colab, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('#585: a spawn error with no stderr becomes the detail — ENOBUFS names its buffer', () => {
  const r = git.run(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], { maxBuffer: 1024 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'ENOBUFS');
  assert.strictEqual(r.stderr, 'ENOBUFS: output passed the 1 KiB read buffer and the child was killed');
  const missing = git.run('colab-no-such-binary-585', []);
  assert.strictEqual(missing.ok, false);
  assert.match(missing.stderr, /^ENOENT: /);
  assert.strictEqual(git.spawnErrorLine(null), '');
});

test('#691: summarizeRunsForCommit (opts.finishedRed) lists every judged run that finished red as finishedRed — skipped, cancelled and superseded rows excluded', () => {
  const row = (workflowName, status, conclusion, createdAt = '2026-11-09T00:00:00Z') => ({ headSha: 'f691', workflowName, status, conclusion, event: 'push', createdAt });
  const r = git.summarizeRunsForCommit([
    row('Preview', 'completed', 'skipped'),
    row('CI', 'completed', 'failure'),
    row('Lint', 'completed', 'cancelled'),
    row('Scan', 'completed', 'success', '2026-11-09T00:05:00Z'),
    row('Scan', 'completed', 'failure', '2026-11-09T00:01:00Z'), // superseded by the newer success
    row('E2E', 'in_progress', null),
  ], 'f691', { finishedRed: true });
  assert.deepStrictEqual((r.finishedRed || []).map((x) => [x.workflowName, x.conclusion]), [['CI', 'failure']]);
  const green = git.summarizeRunsForCommit([row('CI', 'completed', 'success')], 'f691', { finishedRed: true });
  assert.strictEqual(green.finishedRed, undefined, 'absent when nothing finished red');
  const notAsked = git.summarizeRunsForCommit([row('CI', 'completed', 'failure')], 'f691');
  assert.strictEqual(notAsked.finishedRed, undefined, 'opt-in — a reader that never asked sees no new field');
});

// --- #887: the run read's buffer, failure kinds, and the full fallback window --------------------

test('#887: ghRunsForCommit reads a REST answer above 1 MiB — 87 runs, the green push run the oldest', () => {
  const fx = fixture();
  const pad = 'x'.repeat(14000);
  const at = (i) => new Date(Date.UTC(2027, 0, 1, 1, i)).toISOString();
  const skipped = Array.from({ length: 86 }, (_, i) => ({
    id: 500 + i, name: 'label-sync', status: 'completed', conclusion: 'skipped', event: 'issues',
    head_sha: fx.sha, head_branch: 'main', workflow_id: 9, run_attempt: 1,
    created_at: at(i), updated_at: at(i), run_started_at: at(i), note: pad,
  }));
  const green = {
    id: 100, name: 'CI', status: 'completed', conclusion: 'success', event: 'push',
    head_sha: fx.sha, head_branch: 'main', workflow_id: 7, run_attempt: 1,
    created_at: at(0), updated_at: at(0), run_started_at: at(0),
  };
  // newest first: the green push run is the OLDEST row, as on the measured commit
  const body = JSON.stringify({ total_count: 87, workflow_runs: [...skipped, green] });
  assert.ok(Buffer.byteLength(body) > 1024 * 1024, `stub answer is ${Buffer.byteLength(body)} bytes, needs > 1 MiB`);
  // the branch fallback would only see one skipped row — proof the 87 came through the REST read
  const fallback = [{ headSha: fx.sha, status: 'completed', conclusion: 'skipped', workflowName: 'label-sync', event: 'issues' }];
  const rows = fx.withRestAnswer(`HTTP/2.0 200 OK\r\nEtag: "e"\r\n\r\n${body}`, fallback,
    () => git.ghRunsForCommit(fx.work, 'main', fx.sha));
  assert.ok(Array.isArray(rows), `expected the 87 rows, got ${rows}`);
  assert.strictEqual(rows.length, 87);
  const push = rows.find((r) => r.event === 'push');
  assert.ok(push, 'the green push run must be among the rows');
  assert.strictEqual(push.conclusion, 'success');
  assert.strictEqual(push.workflowName, 'CI');
});

test('#887: a REST read that fails with a real HTTP status is unread (null), never an old-gh fallback to `run list`', () => {
  const fx = fixture();
  const green = [{ headSha: fx.sha, status: 'completed', conclusion: 'success', workflowName: 'CI', event: 'push' }];
  for (const answer of [
    'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"total_count":87,"workflow_runs":[{"head_sha":',
    'HTTP/2.0 500 Internal Server Error\r\nContent-Type: application/json\r\n\r\n{"message":"boom"}',
  ]) {
    const rows = fx.withRestAnswer(answer, green, () => git.ghRunsForCommit(fx.work, 'main', fx.sha));
    assert.strictEqual(rows, null, `a failed REST read must be null, not a fallback read: ${JSON.stringify(answer)}`);
  }
});

test('#887: a fallback window that comes back FULL without a verifying run is unread (null)', () => {
  const fx = fixture();
  const iso = '2027-01-01T00:00:00Z';
  const skipped = Array.from({ length: 10 }, (_, i) => ({
    headSha: fx.sha, status: 'completed', conclusion: 'skipped', workflowName: 'label-sync', event: 'issues',
    createdAt: iso, databaseId: 300 + i,
  }));
  // no rest answer: `api -i` gets runs.json (no HTTP status line — an old gh), so the branch window is read
  const unread = fx.withFakeGh(skipped, () => git.ghRunsForCommit(fx.work, 'main', fx.sha));
  assert.strictEqual(unread, null, 'a full window of issues rows cannot prove there is no verifying run');
  const withPush = [...skipped.slice(0, 9), {
    headSha: fx.sha, status: 'completed', conclusion: 'success', workflowName: 'CI', event: 'push',
    createdAt: iso, databaseId: 999,
  }];
  const rows = fx.withFakeGh(withPush, () => git.ghRunsForCommit(fx.work, 'main', fx.sha));
  assert.ok(Array.isArray(rows), 'a verifying run in the full window is a readable answer');
  assert.strictEqual(rows.length, 10);
  assert.ok(rows.some((r) => r.event === 'push' && r.conclusion === 'success'));
});
