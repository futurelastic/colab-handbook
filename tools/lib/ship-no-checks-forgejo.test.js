'use strict';
/**
 * #826 on a Forgejo remote: the owner's verified answer lands a change on a repo that has no checks;
 * workflow files with no runner, a status of any kind, or a definition the branch deletes do not.
 *
 * Real CLI, real repo, real bare origin. The fake forge answers the combined-status endpoint in the
 * shape Forgejo 15 really sends for a commit with no status: `statuses: null`, `total_count: 0`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

const COLAB = path.join(path.resolve(__dirname, '..', '..'), 'tools', 'colab');
const HOST = 'git.forge.test';
const BRANCH = 'feat/change-826';
const SESSION = 'https://example.invalid/session/826';
const OLD = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' };
const AUTO = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n';

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

/** `statuses[sha]` is that commit's status list; a sha with none answers as Forgejo does. */
function forge(t) {
  const statuses = {};
  const server = http.createServer((req, res) => {
    const m = /^\/api\/v1\/repos\/acme\/widgets\/commits\/([0-9a-f]{40})\/status\?/.exec(req.url);
    if (!m) { res.writeHead(404); res.end('{}'); return; }
    // #839: paged as Forgejo pages it — total_count is the page's length; past the end is the empty struct.
    const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
    const list = statuses[m[1]] && statuses[m[1]].slice((page - 1) * 50, page * 50);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(list && list.length
      ? { state: list[0].status, sha: m[1], total_count: list.length, statuses: list }
      : { state: '', sha: '', total_count: 0, statuses: null, repository: null, commit_url: '', url: '' }));
  });
  t.after(() => new Promise((r) => server.close(r)));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, statuses })));
}

const st = (status) => [{ id: 1, context: 'CI / smoke (push)', status, target_url: null, created_at: '2026-11-06T05:00:00Z', updated_at: '2026-11-06T05:00:00Z' }];

function run(fx, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, HOME: fx.home, COLAB_HOME: fx.home,
      COLAB_SESSION: SESSION, COLAB_SESSION_NAME: '', COLAB_HUMAN: '', CLAUDECODE: '1', AI_AGENT: '',
      COLAB_OWNER_ANSWER_CMD: `node ${fx.svc}`, ...extraEnv };
    delete env.FORGEJO_TOKEN;
    const p = spawn('node', [COLAB, ...args], { env });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

async function fixture(port, { trunkFiles = {}, branchFiles = { 'x.js': 'x\n' } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-no-checks-fj-'));
  TMP.push(root);
  const origin = path.join(root, 'acme', 'widgets.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const bin = path.join(root, 'bin');
  for (const d of [path.dirname(origin), home, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ forges: { [HOST]: { engine: 'forgejo', api: `http://127.0.0.1:${port}/api/v1` } } }));
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "fixture gh: refusing $*" >&2\nexit 1\n', { mode: 0o755 });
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
  g(work, 'config', 'user.name', 'no-checks forge test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  const url = `https://${HOST}/acme/widgets.git`;
  g(work, 'remote', 'add', 'origin', url);
  g(work, 'config', `url.${origin}.insteadOf`, url);
  put({ '.github/project.yml': AUTO, 'f.js': 'base\n', ...trunkFiles });
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const trunkSha = g(work, 'rev-parse', 'HEAD');

  const svc = path.join(root, 'svc.js');
  const store = path.join(root, 'answers.json');
  fs.writeFileSync(svc, `
const fs = require('fs');
const a = process.argv.slice(2);
const arg = (k) => { const i = a.indexOf(k); return i < 0 ? null : a[i + 1]; };
let rec; try { rec = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8')); } catch (_) { process.exit(4); }
if (a.includes('--consume')) {
  if (rec.consumed || rec.id !== arg('--id')) process.exit(3);
  rec.consumed = true;
  fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(rec));
  console.log(JSON.stringify({ id: rec.id, consumed: true }));
} else console.log(JSON.stringify(rec));
`);

  const fx = { work, origin, home, bin, svc, store, g, trunkSha };
  g(work, 'checkout', '-q', '-b', BRANCH);
  put(branchFiles);
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'feat: change (#826)');
  fx.head = g(work, 'rev-parse', 'HEAD');
  g(work, 'checkout', '-q', 'main');
  const c = await run(fx, ['claim', '826', '--branch', BRANCH, '--repo', work]); // before the push: a pushed branch IS a claim
  assert.strictEqual(c.code, 0, c.out + c.err);
  g(work, 'push', '-q', 'origin', BRANCH);
  return fx;
}

const answer = (fx) => fs.writeFileSync(fx.store, JSON.stringify({
  verified: true, id: 'ans_1', action: 'ship', target: 'acme/widgets#826', answeredBy: 'Ada',
  expiresAt: new Date(Date.now() + 3600e3).toISOString(), consumed: false,
  head: fx.head, branch: BRANCH, accepts: ['no-checks'],
}));
const stored = (fx) => JSON.parse(fs.readFileSync(fx.store, 'utf8'));
const patch = (fx, fields) => fs.writeFileSync(fx.store, JSON.stringify({ ...stored(fx), ...fields }));
const trunk = (fx) => execFileSync('git', ['rev-parse', 'main'], { cwd: fx.origin, encoding: 'utf8' }).trim();
const ship = (fx, extra = ['--owner-answer']) => run(fx, ['ship', '--branch', BRANCH, '--repo', fx.work, ...extra]);

async function refused(fx, { extra, why } = {}) {
  const before = trunk(fx);
  const r = await ship(fx, extra);
  assert.notStrictEqual(r.code, 0, `expected a refusal:\n${r.out}\n${r.err}`);
  if (why) assert.match(r.out + r.err, why);
  assert.strictEqual(trunk(fx), before, 'remote trunk moved');
  if (fs.existsSync(fx.store)) assert.strictEqual(stored(fx).consumed, false, 'the answer was spent');
}

async function lands(fx) {
  const r = await ship(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const message = execFileSync('git', ['log', '-1', '--format=%B', 'main'], { cwd: fx.origin, encoding: 'utf8' });
  assert.match(message, new RegExp(`^CI-Owner-Answer: no-checks head ${fx.head} answer ans_1 by Ada$`, 'm'));
  assert.strictEqual(stored(fx).consumed, true);
}

test('#826 Forgejo: no checks and a verified answer lands; without one it does not', async (t) => {
  const f = await forge(t);
  const fx = await fixture(f.port);
  await refused(fx, { extra: [], why: /no commit status|no run|status/ });
  await refused(fx, { why: /found no answer/ });
  answer(fx);
  await lands(fx);
});

test('#826 Forgejo: a docs-only change that needs the answer spends it', async (t) => {
  const f = await forge(t);
  const fx = await fixture(f.port, { branchFiles: { 'notes.md': 'notes\n' } });
  answer(fx);
  await lands(fx);
});

for (const [name, opts, set, why] of [
  ['an agent\'s own request (not verified)', {}, (f, fx) => patch(fx, { verified: false }), /not verified/],
  ['an answer for another head', {}, (f, fx) => patch(fx, { head: 'b'.repeat(40) }), /is for head bbbb/],
  ['a red status', {}, (f, fx) => { f.statuses[fx.head] = st('failure'); }, /commit statuses exist/],
  ['a pending status', {}, (f, fx) => { f.statuses[fx.head] = st('pending'); }, /commit statuses exist/],
  ['a red trunk', {}, (f, fx) => { f.statuses[fx.trunkSha] = st('failure'); }, /failure/],
  ['workflow files whose runs never start (no runner), no status at all', { trunkFiles: { '.forgejo/workflows/ci.yml': 'on: push\n' } }, () => {}, /register a runner/],
  ['workflow files with a permanently pending status', { trunkFiles: { '.forgejo/workflows/ci.yml': 'on: push\n' } }, (f, fx) => { f.statuses[fx.head] = st('pending'); }, /register a runner/],
]) {
  test(`#826 Forgejo: ${name} is refused, answer or not`, async (t) => {
    const f = await forge(t);
    const fx = await fixture(f.port, opts);
    answer(fx);
    set(f, fx);
    await refused(fx, { why });
  });
}

// The stale-base row, not the new door: with trunk GREEN the door is never asked, and reading
// `statuses: null` as `none` must not let an unreported check through (review finding, round 2).
for (const [name, opts] of [
  ['the branch deletes trunk\'s only workflow', { trunkFiles: { '.forgejo/workflows/ci.yml': 'on: push\n' }, branchFiles: { '.forgejo/workflows/ci.yml': null, 'x.js': 'x\n' } }],
  ['CI is defined for another system and has reported nothing', { trunkFiles: { '.woodpecker.yml': 'steps: []\n' } }],
  ['a workflow exists and nothing has reported at the head', { trunkFiles: { '.forgejo/workflows/ci.yml': 'on: push\n' } }],
]) {
  test(`#826 Forgejo, green trunk: ${name} — refused with and without an answer`, async (t) => {
    const f = await forge(t);
    const fx = await fixture(f.port, opts);
    f.statuses[fx.trunkSha] = st('success');
    await refused(fx, { extra: [], why: /an unreported check never passes/ });
    answer(fx);
    await refused(fx, { why: /an unreported check never passes/ });
  });
}

test('#826 Forgejo, green trunk, no CI file anywhere: a head with no status still lands as before', async (t) => {
  const f = await forge(t);
  const fx = await fixture(f.port);
  f.statuses[fx.trunkSha] = st('success');
  const r = await ship(fx, []);
  assert.strictEqual(r.code, 0, r.out + r.err);
});
