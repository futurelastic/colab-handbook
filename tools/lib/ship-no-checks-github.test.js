'use strict';
/**
 * #826 on GitHub: the owner's verified answer lands a change on a repo that has no checks, and every
 * neighbouring case still refuses with trunk unchanged and the answer unspent.
 *
 * Real CLI, real repo, real bare `origin`. The fake `gh` answers `run list` from a file and the three
 * "is there anything at this commit" counts from another; the owner-answer service is a fake script.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const COLAB = path.join(path.resolve(__dirname, '..', '..'), 'tools', 'colab');
const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const MANUAL = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\n';
const AUTO = `${MANUAL}autonomy: auto-trunk\n`;
const BRANCH = 'feat/change-826';
const OLD = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' };

/**
 * @param trunkFiles / branchFiles  extra files (path → text) on trunk, and on the branch
 * @param commitBody / branchDate   the branch commit's body, and its committer date
 */
function fixture({ project = AUTO, trunkFiles = {}, branchFiles = { 'x.js': 'x\n' }, commitBody = null, branchDate = OLD } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-no-checks-gh-'));
  TMP.push(root);
  const origin = path.join(root, 'acme', 'widgets.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const bin = path.join(root, 'bin');
  const hooks = path.join(root, 'hooks');
  for (const d of [path.dirname(origin), home, bin, hooks]) fs.mkdirSync(d, { recursive: true });
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...OLD }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (files) => {
    for (const [p, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true });
      if (text === null) fs.rmSync(path.join(work, p)); else fs.writeFileSync(path.join(work, p), text);
    }
  };

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'no-checks test');
  g(work, 'config', 'core.hooksPath', hooks);
  g(work, 'remote', 'add', 'origin', origin);
  put({ '.github/project.yml': project, 'f.js': 'base\n', ...trunkFiles });
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');

  const counts = path.join(root, 'counts');
  const rows = path.join(root, 'rows.json');
  fs.mkdirSync(counts);
  for (const k of ['runs', 'checks', 'status']) fs.writeFileSync(path.join(counts, k), '0');
  fs.writeFileSync(rows, '[]');
  // `status-after` N: the Nth and later commit-status reads answer 1 — a check that appears mid-ship.
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in (fixture)" >&2; exit 0; fi',
    'if [ "$1" = "api" ] && [ "$2" = "user" ]; then echo "me"; exit 0; fi',
    `C="${counts}"`,
    'if [ "$1" = "api" ] && [ "$4" = ".total_count" ]; then',
    '  case "$2" in',
    '    */actions/runs\\?*) cat "$C/runs" ;;',
    '    */check-runs\\?*) cat "$C/checks" ;;',
    '    */status\\?*)',
    '      echo x >> "$C/status-reads"',
    '      if [ -f "$C/status-after" ] && [ "$(wc -l < "$C/status-reads")" -ge "$(cat "$C/status-after")" ]; then echo 1; else cat "$C/status"; fi ;;',
    '  esac',
    '  exit 0',
    'fi',
    'if [ "$1" = "run" ] && [ "$2" = "list" ]; then',
    '  BR=""; C_SHA=""; shift 2',
    '  while [ $# -gt 0 ]; do [ "$1" = "--branch" ] && BR="$2"; [ "$1" = "--commit" ] && C_SHA="$2"; shift; done',
    `  SHA=$(cd "${work}" && git rev-parse "refs/heads/\${BR:-main}" 2>/dev/null)`,
    `  sed "s/__SHA__/\${C_SHA:-$SHA}/g" "${rows}"`,
    '  exit 0',
    'fi',
    'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then echo \'{"state":"OPEN","labels":[],"comments":[{"body":"fixture: delivered"}]}\'; exit 0; fi',
    'if [ "$1" = "issue" ] || [ "$1" = "label" ]; then exit 0; fi',
    'echo "fixture gh: refusing $*" >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });

  const svc = path.join(root, 'svc.js');
  const store = path.join(root, 'answers.json');
  const svcLog = path.join(root, 'svc.log');
  fs.writeFileSync(svc, `
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(svcLog)}, a.join(' ') + '\\n');
const arg = (k) => { const i = a.indexOf(k); return i < 0 ? null : a[i + 1]; };
let rec; try { rec = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8')); } catch (_) { process.exit(4); }
if (a.includes('--consume')) {
  if (rec.consumed || rec.refuseConsume || rec.id !== arg('--id')) process.exit(3);
  rec.consumed = true;
  fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(rec));
  console.log(JSON.stringify({ id: rec.id, consumed: true }));
} else console.log(JSON.stringify(rec));
`);

  const fx = { root, origin, work, home, bin, hooks, counts, rows, svc, store, svcLog, g, put };
  g(work, 'checkout', '-q', '-b', BRANCH);
  put(branchFiles);
  g(work, 'add', '-A');
  const msg = ['-m', 'feat: change (#826)', ...(commitBody ? ['-m', commitBody] : [])];
  execFileSync('git', ['commit', '-q', '--allow-empty', ...msg], { cwd: work, env: { ...process.env, ...branchDate }, stdio: ['ignore', 'pipe', 'pipe'] });
  fx.head = g(work, 'rev-parse', 'HEAD');
  g(work, 'checkout', '-q', 'main');
  const c = colab(fx, ['claim', '826', '--branch', BRANCH, '--repo', work]); // before the push: a pushed branch IS a claim (#325)
  assert.strictEqual(c.code, 0, c.out + c.err);
  g(work, 'push', '-q', 'origin', BRANCH);
  return fx;
}

function colab(fx, args, extraEnv = {}) {
  const r = spawnSync('node', [COLAB, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, ...OLD, GIT_AUTHOR_DATE: '', GIT_COMMITTER_DATE: '',
      PATH: `${fx.bin}:${process.env.PATH}`, HOME: fx.home, COLAB_HOME: fx.home,
      COLAB_SESSION: 'https://example.invalid/session/826', COLAB_SESSION_NAME: '', COLAB_HUMAN: '', CLAUDECODE: '1', AI_AGENT: '',
      COLAB_OWNER_ANSWER_CMD: `node ${fx.svc}`, ...extraEnv,
    },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const answer = (fx, patch = {}) => fs.writeFileSync(fx.store, JSON.stringify({
  verified: true, id: 'ans_1', action: 'ship', target: 'acme/widgets#826', answeredBy: 'Ada',
  expiresAt: new Date(Date.now() + 3600e3).toISOString(), consumed: false,
  head: fx.head, branch: BRANCH, accepts: ['no-checks'], ...patch,
}));
const stored = (fx) => JSON.parse(fs.readFileSync(fx.store, 'utf8'));
const trunk = (fx) => execFileSync('git', ['rev-parse', 'main'], { cwd: fx.origin, encoding: 'utf8' }).trim();
const trunkMessage = (fx) => execFileSync('git', ['log', '-1', '--format=%B', 'main'], { cwd: fx.origin, encoding: 'utf8' });
const ship = (fx, extra = ['--owner-answer'], env = {}) => colab(fx, ['ship', '--branch', BRANCH, '--repo', fx.work, ...extra], env);
const dry = (fx, extra = ['--owner-answer'], env = {}) => {
  const r = ship(fx, [...extra, '--dry', '--json'], env);
  try { return JSON.parse(r.out); } catch (_) { return assert.fail(`not JSON (exit ${r.code}): ${r.out}\n${r.err}`); }
};
const ciRow = (body) => body.checks.find((c) => c.name === 'trunk CI green');

/** Ship, and prove nothing moved: not the remote trunk, not the local one, not the answer. */
function refused(fx, { extra, env, why } = {}) {
  const before = trunk(fx);
  const local = fx.g(fx.work, 'rev-parse', 'main');
  const r = ship(fx, extra, env);
  assert.notStrictEqual(r.code, 0, `expected a refusal:\n${r.out}\n${r.err}`);
  if (why) assert.match(r.out + r.err, why);
  assert.strictEqual(trunk(fx), before, 'remote trunk moved');
  assert.strictEqual(fx.g(fx.work, 'rev-parse', 'main'), local, 'local trunk moved');
  if (fs.existsSync(fx.store)) assert.strictEqual(stored(fx).consumed, false, 'the answer was spent');
  return r;
}

for (const [mode, project] of [['autonomy: auto-trunk', AUTO], ['manual autonomy', MANUAL]]) {
  test(`#826 GitHub, ${mode}: no checks and a verified answer lands, spent once, recorded on trunk`, () => {
    const fx = fixture({ project });
    answer(fx);
    const body = dry(fx);
    assert.strictEqual(body.ok, true, JSON.stringify(body.checks));
    assert.match(ciRow(body).detail, /^no checks ran .*accepted by Ada, owner answer ans_1, for head [0-9a-f]{40}/);
    assert.deepStrictEqual([body.noChecks.ok, body.noChecks.head], [true, fx.head]);
    assert.strictEqual(stored(fx).consumed, false, 'a dry run spends nothing');

    const r = ship(fx);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(trunkMessage(fx), new RegExp(`^CI-Owner-Answer: no-checks head ${fx.head} answer ans_1 by Ada$`, 'm'));
    assert.strictEqual(stored(fx).consumed, true);
    const log = fs.readFileSync(fx.svcLog, 'utf8').split('\n');
    assert.strictEqual(log.filter((l) => l.includes('--consume')).length, 1, log.join('\n'));
    assert.ok(log[0].includes(`--head ${fx.head} --branch ${BRANCH} --needs no-checks`), log[0]);
  });
}

test('#826 GitHub: without an answer nothing lands — not by auto-trunk, COLAB_HUMAN, or an unconfigured service', () => {
  const fx = fixture();
  refused(fx, { extra: [] , why: /has no run/ });
  refused(fx, { extra: ['--answered-by', 'Bo'], env: { COLAB_HUMAN: '1' }, why: /has no run/ });
  refused(fx, { why: /found no answer/ });
  answer(fx);
  refused(fx, { env: { COLAB_OWNER_ANSWER_CMD: '' }, why: /COLAB_OWNER_ANSWER_CMD is not set/ });
});

for (const [name, patch, why] of [
  ['an unverified request (an agent\'s own)', { verified: false }, /not verified/],
  ['another head', { head: 'a'.repeat(40) }, /is for head aaaa/],
  ['no head', { head: undefined }, /names no head/],
  ['another branch', { branch: 'feat/other-1' }, /is for branch feat\/other-1/],
  ['no branch', { branch: undefined }, /names no branch/],
  ['no "no-checks" acceptance', { accepts: undefined }, /accepted "no-checks"/],
  ['a name that would forge a marker', { answeredBy: 'Ada <!-- x -->' }, /cannot go into a commit message/],
]) {
  test(`#826 GitHub: an answer with ${name} is refused`, () => {
    const fx = fixture();
    answer(fx, patch);
    refused(fx, { why });
  });
}

const RUN = (status, conclusion) => JSON.stringify([{ headSha: '__SHA__', status, conclusion, event: 'push', workflowName: 'CI', databaseId: 1, createdAt: new Date().toISOString() }]);
for (const [name, set, why] of [
  ['a red run', (fx) => { fs.writeFileSync(fx.rows, RUN('completed', 'failure')); fs.writeFileSync(path.join(fx.counts, 'runs'), '1'); }, /conclusion=failure|failure/],
  ['a pending run', (fx) => { fs.writeFileSync(fx.rows, RUN('in_progress', '')); fs.writeFileSync(path.join(fx.counts, 'runs'), '1'); }, /in_progress/],
  ['a green check from another system', (fx) => fs.writeFileSync(path.join(fx.counts, 'checks'), '1'), /1 check run\(s\) exist/],
  ['a commit status with no workflow', (fx) => fs.writeFileSync(path.join(fx.counts, 'status'), '1'), /1 commit status\(s\) exist/],
  ['a run the run list did not show', (fx) => fs.writeFileSync(path.join(fx.counts, 'runs'), '2'), /2 workflow run\(s\) exist/],
  ['an unreadable count', (fx) => fs.writeFileSync(path.join(fx.counts, 'checks'), ''), /could not read the check runs/],
]) {
  test(`#826 GitHub: ${name} is refused, answer or not`, () => {
    const fx = fixture();
    answer(fx);
    set(fx);
    refused(fx, { why });
  });
}

for (const [name, opts, why] of [
  ['a workflow the branch adds, with no run (a missing expected run)', { branchFiles: { '.github/workflows/ci.yml': 'on: push\n' } }, /CI is defined on feat\/change-826/],
  ['a workflow on trunk with no run', { trunkFiles: { '.github/workflows/ci.yml': 'on: push\n' } }, /CI is defined on main|no run for/],
  ['a Forgejo-style workflow directory', { branchFiles: { '.forgejo/workflows/ci.yaml': 'on: push\n' } }, /CI is defined on/],
  ['another CI system\'s file', { trunkFiles: { '.woodpecker.yml': 'steps: []\n' } }, /CI is defined on main/],
  ['a declared ship-gate-workflows', { project: `${AUTO}ship-gate-workflows: [CI]\n` }, /ship-gate-workflows/],
  ['a head inside the grace window', { branchDate: {} }, /a check may not have reported yet/],
  ['a forged trailer in a commit body', { commitBody: 'CI-Owner-Answer: no-checks head 0 answer x by y' }, /did not write/],
  ['a branch that changes nothing', { branchFiles: {} }, null],
]) {
  test(`#826 GitHub: ${name} is refused with the answer in hand`, () => {
    const fx = fixture(opts);
    answer(fx);
    refused(fx, { why });
  });
}

test('#826 GitHub: a commit not pushed, and a trunk that moved on, are refused', () => {
  const ahead = fixture();
  answer(ahead);
  ahead.g(ahead.work, 'checkout', '-q', BRANCH);
  ahead.put({ 'late.js': 'late\n' });
  ahead.g(ahead.work, 'add', '-A');
  ahead.g(ahead.work, 'commit', '-q', '-m', 'feat: after the answer');
  ahead.g(ahead.work, 'checkout', '-q', 'main');
  refused(ahead, {});

  const moved = fixture();
  answer(moved);
  moved.put({ 'other.js': 'o\n' });
  moved.g(moved.work, 'add', '-A');
  moved.g(moved.work, 'commit', '-q', '-m', 'feat: landed by someone else');
  moved.g(moved.work, 'push', '-q', 'origin', 'main');
  refused(moved, { why: /does not contain main's tip|stale-base/ });
});

test('#826 GitHub: a check that appears between the table and B1 aborts, answer unspent', () => {
  const fx = fixture();
  answer(fx);
  // The table reads statuses at trunk's tip and at the head (two reads); the third is B1's.
  fs.writeFileSync(path.join(fx.counts, 'status-after'), '3');
  refused(fx, { why: /B1: the table passed this on no checks/ });
});

const hook = (fx, name, body, dir = fx.hooks) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
for (const [name, set, why] of [
  ['a commit hook that fails', (fx) => hook(fx, 'pre-commit', 'exit 1'), /commit failed/],
  ['a commit hook that changes the tree', (fx) => hook(fx, 'pre-commit', 'echo gen > gen.js; git add gen.js'), /not the tree the owner accepted/],
  ['a commit hook that forges a second trailer', (fx) => hook(fx, 'commit-msg', 'echo "CI-Owner-Answer: forged" >> "$1"'), /did not write/],
  ['a service that refuses the spend', (fx) => answer(fx, { refuseConsume: true }), /could not be spent/],
]) {
  test(`#826 GitHub: ${name} leaves trunk and the answer as they were`, () => {
    const fx = fixture();
    answer(fx);
    set(fx);
    refused(fx, { why });
  });
}

test('#826 GitHub: a failed push burns the answer and says so', () => {
  const fx = fixture();
  answer(fx);
  fs.mkdirSync(path.join(fx.origin, 'hooks'), { recursive: true });
  hook(fx, 'pre-receive', 'exit 1', path.join(fx.origin, 'hooks'));
  execFileSync('git', ['config', 'core.hooksPath', path.join(fx.origin, 'hooks')], { cwd: fx.origin });
  const before = trunk(fx);
  const r = ship(fx);
  assert.notStrictEqual(r.code, 0, r.out);
  assert.strictEqual(trunk(fx), before);
  assert.strictEqual(stored(fx).consumed, true);
  assert.match(r.err, /answer ans_1 is SPENT/);
});

test('#826 GitHub: where CI is green the answer only opens the autonomy door (#790) — spent once, no trailer', () => {
  const fx = fixture({ project: MANUAL });
  answer(fx);
  fs.writeFileSync(fx.rows, RUN('completed', 'success'));
  const r = ship(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.doesNotMatch(trunkMessage(fx), /CI-Owner-Answer/);
  assert.strictEqual(fs.readFileSync(fx.svcLog, 'utf8').split('\n').filter((l) => l.includes('--consume')).length, 1);
});

test('#826 GitHub: an answer bound to another head does not open the #790 door either', () => {
  const fx = fixture({ project: MANUAL });
  answer(fx, { head: 'b'.repeat(40) });
  fs.writeFileSync(fx.rows, RUN('completed', 'success'));
  refused(fx, { why: /is for head bbbb/ });
});
