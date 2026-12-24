'use strict';
/**
 * Tests for #790 — the owner-answer door on `colab ship`.
 *
 * A valid owner answer passes; an expired, wrong-target, wrong-action, unverified or consumed one
 * does not; the answer is spent once; COLAB_HUMAN=1 still works. The service is a fake script named
 * by COLAB_OWNER_ANSWER_CMD, so what is proven is colab's side of the contract.
 *
 * Run: `node --test tools/lib/ship-owner-answer.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const oa = require('./ship-owner-answer');
const door = require('./ship-human-door');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');
const SESSION = 'https://claude.ai/code/session_owner_answer_S';
const NO_AUTONOMY = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\n';
const NOW = Date.parse('2026-12-16T12:00:00Z');
const T = 'acme/widgets#790';
const good = { verified: true, id: 'ans_1', action: 'ship', target: T, answeredBy: 'Ada', expiresAt: '2026-12-16T13:00:00Z', consumed: false };

// ---- the pure judge -------------------------------------------------------------------------------

test('#790: a verified, unexpired, unconsumed answer for this action and target passes', () => {
  const j = oa.judgeAnswer(good, { target: T, now: NOW });
  assert.deepStrictEqual([j.ok, j.id, j.answeredBy], [true, 'ans_1', 'Ada']);
});

for (const [name, patch, re] of [
  ['unverified', { verified: false }, /not verified/],
  ['expired', { expiresAt: '2026-12-16T11:59:59Z' }, /expired/],
  ['no expiry', { expiresAt: undefined }, /no readable expiry/],
  ['wrong target', { target: 'acme/widgets#791' }, /is for acme\/widgets#791/],
  ['another repo, same number', { target: 'acme/other#790' }, /is for acme\/other#790/],
  ['wrong action', { action: 'deploy' }, /action "deploy"/],
  ['consumed', { consumed: true }, /already used/],
  ['nobody named', { answeredBy: ' ' }, /names nobody/],
]) {
  test(`#790: a ${name} answer fails`, () => {
    const j = oa.judgeAnswer({ ...good, ...patch }, { target: T, now: NOW });
    assert.strictEqual(j.ok, false);
    assert.match(j.reason, re);
  });
}

test('#790: no target, no answer record → closed', () => {
  assert.strictEqual(oa.judgeAnswer(good, { target: null, now: NOW }).ok, false);
  assert.strictEqual(oa.judgeAnswer(null, { target: T, now: NOW }).ok, false);
});

test('#790: target is <slug>#<lowest carried issue>; remote urls and local paths yield a slug', () => {
  assert.strictEqual(oa.shipTarget('a/b', [9, 3, 5]), 'a/b#3');
  assert.strictEqual(oa.shipTarget('a/b', []), null);
  assert.strictEqual(oa.shipTarget(null, [1]), null);
  for (const [u, s] of [['https://github.com/a/b.git', 'a/b'], ['git@github.com:a/b.git', 'a/b'], ['ssh://git@host:22/a/b', 'a/b'], ['/tmp/x/a/b.git', 'a/b'], ['nonsense', null]]) {
    assert.strictEqual(oa.slugFromRemoteUrl(u), s, u);
  }
});

test('#790: verify — unset command, failing service, garbage output are all closed; success carries the target', () => {
  const run = (out, status = 0) => () => ({ status, stdout: out });
  assert.match(oa.verifyOwnerAnswer({ cmd: null, target: T, run: run('{}'), now: NOW }).reason, /COLAB_OWNER_ANSWER_CMD is not set/);
  assert.strictEqual(oa.verifyOwnerAnswer({ cmd: ['svc'], target: T, run: run('', 1), now: NOW }).ok, false);
  assert.strictEqual(oa.verifyOwnerAnswer({ cmd: ['svc'], target: T, run: run('not json'), now: NOW }).ok, false);
  assert.strictEqual(oa.verifyOwnerAnswer({ cmd: ['svc'], target: T, run: () => { throw new Error('boom'); }, now: NOW }).ok, false);
  let argv;
  const v = oa.verifyOwnerAnswer({ cmd: ['svc', 'answer', 'verify'], target: T, run: (a) => { argv = a; return { status: 0, stdout: JSON.stringify(good) }; }, now: NOW });
  assert.deepStrictEqual([v.ok, v.target], [true, T]);
  assert.deepStrictEqual(argv, ['svc', 'answer', 'verify', '--action', 'ship', '--target', T, '--json']);
});

test('#790: consume — needs the same id back, consumed', () => {
  const ok = (j) => () => ({ status: 0, stdout: JSON.stringify(j) });
  assert.strictEqual(oa.consumeOwnerAnswer({ cmd: ['s'], target: T, id: 'ans_1', run: ok({ id: 'ans_1', consumed: true }) }).ok, true);
  assert.strictEqual(oa.consumeOwnerAnswer({ cmd: ['s'], target: T, id: 'ans_1', run: ok({ id: 'ans_2', consumed: true }) }).ok, false);
  assert.strictEqual(oa.consumeOwnerAnswer({ cmd: ['s'], target: T, id: 'ans_1', run: ok({ id: 'ans_1', consumed: false }) }).ok, false);
  assert.strictEqual(oa.consumeOwnerAnswer({ cmd: ['s'], target: T, id: 'ans_1', run: () => ({ status: 3, stdout: '' }) }).ok, false);
});

// ---- the door verdict -----------------------------------------------------------------------------

test('#790: an owner answer opens the door for an agent shell with no terminal; COLAB_HUMAN=1 still wins first', () => {
  const ownerAnswer = { ok: true, id: 'ans_1', answeredBy: 'Ada', target: T };
  const v = door.humanDoorVerdict({ isTTY: false, colabHuman: false, answeredBy: null, agentShell: true, ownerAnswer });
  assert.deepStrictEqual([v.open, v.how, v.answerId], [true, 'owner-answer', 'ans_1']);
  const h = door.humanDoorVerdict({ isTTY: false, colabHuman: true, answeredBy: 'Bo', agentShell: false, ownerAnswer });
  assert.strictEqual(h.how, 'colab-human');
  const closed = door.humanDoorVerdict({ isTTY: false, colabHuman: false, answeredBy: null, agentShell: true, ownerAnswer: { ok: false, reason: 'x' } });
  assert.strictEqual(closed.open, false);
});

// ---- the CLI --------------------------------------------------------------------------------------

const TMP = [];
process.on('exit', () => { for (const dir of TMP) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} } });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-owner-answer-'));
  TMP.push(root);
  const origin = path.join(root, 'acme', 'widgets.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const ghLog = path.join(root, 'gh.log');
  fs.mkdirSync(path.dirname(origin), { recursive: true });
  fs.mkdirSync(home);
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'owner-answer test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), NO_AUTONOMY);
  fs.writeFileSync(path.join(work, 'f.js'), 'base\n');
  g(work, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'chore: fixture'], {
    cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' },
  });
  g(work, 'push', '-q', 'origin', 'main');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    `echo "$*" >> "${ghLog}"`,
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in (fixture)" >&2; exit 0; fi',
    'if [ "$1" = "api" ] && [ "$2" = "user" ]; then echo "me"; exit 0; fi',
    'if [ "$1" = "run" ] && [ "$2" = "list" ]; then',
    '  BR=""; shift 2',
    '  while [ $# -gt 0 ]; do if [ "$1" = "--branch" ]; then BR="$2"; fi; shift; done',
    `  SHA=$(cd "${work}" && git rev-parse "refs/heads/$BR" 2>/dev/null)`,
    `  if [ -z "$SHA" ]; then SHA=$(cd "${work}" && git rev-parse HEAD); fi`,
    '  echo "[{\\"headSha\\":\\"$SHA\\",\\"status\\":\\"completed\\",\\"conclusion\\":\\"success\\"}]"',
    '  exit 0',
    'fi',
    'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
    '  echo \'{"state":"OPEN","labels":[],"comments":[{"body":"fixture: delivered by hand"}]}\'; exit 0',
    'fi',
    'if [ "$1" = "issue" ]; then exit 0; fi',
    'if [ "$1" = "label" ]; then exit 0; fi',
    'echo "fixture gh: refusing $*" >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });
  // The fake owner-answer service: state in answers.json; --consume flips `consumed` once.
  const svc = path.join(root, 'svc.js');
  const store = path.join(root, 'answers.json');
  fs.writeFileSync(svc, `
const fs = require('fs');
const a = process.argv.slice(2);
const arg = (k) => { const i = a.indexOf(k); return i < 0 ? null : a[i + 1]; };
const all = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf8'));
const rec = all.find((r) => r.action === arg('--action'));  // deliberately lax on target: colab must judge it itself
if (!rec) process.exit(4);
if (a.includes('--consume')) {
  if (rec.consumed || rec.id !== arg('--id')) process.exit(3);
  rec.consumed = true;
  fs.writeFileSync(${JSON.stringify(store)}, JSON.stringify(all));
  console.log(JSON.stringify({ id: rec.id, consumed: true }));
} else {
  console.log(JSON.stringify(rec));
}
`);
  const answer = (rec) => fs.writeFileSync(store, JSON.stringify([rec]));
  return { root, work, home, bin, ghLog, g, svc, store, answer, target: "acme/widgets" };
}

function colab(fx, args, extraEnv = {}) {
  const r = spawnSync('node', [COLAB, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, HOME: fx.home, COLAB_HOME: fx.home,
      COLAB_SESSION: SESSION, COLAB_SESSION_NAME: '', COLAB_HUMAN: '', CLAUDECODE: '1', AI_AGENT: '',
      COLAB_OWNER_ANSWER_CMD: `node ${fx.svc}`,
      ...extraEnv,
    },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function branch(fx, name, num) {
  fx.g(fx.work, 'checkout', '-q', '-b', name);
  fs.writeFileSync(path.join(fx.work, `x${num}.js`), 'x\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', `feat: change (#${num})`);
  fx.g(fx.work, 'checkout', '-q', 'main');
  assert.strictEqual(colab(fx, ['claim', String(num), '--branch', name, '--repo', fx.work]).code, 0);
}

const mainLog = (fx) => fx.g(fx.work, 'log', '--format=%s', 'main');
const rec = (fx, num, patch = {}) => ({ verified: true, id: 'ans_1', action: 'ship', target: `${fx.target}#${num}`, answeredBy: 'Ada', expiresAt: new Date(Date.now() + 3600e3).toISOString(), consumed: false, ...patch });
const SHIP = (n) => ['ship', '--branch', `feat/change-${n}`, '--repo'];

test('#790: a valid owner answer ships through the agent shell, is spent once, and is named on the 🚢 comment', () => {
  const fx = fixture();
  branch(fx, 'feat/change-91', 91);
  fx.answer(rec(fx, 91));
  const r = colab(fx, [...SHIP(91), fx.work, '--owner-answer']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /autonomy granted\s+human door \(#525\): the owner's answer ans_1, given by Ada/);
  assert.match(mainLog(fx), /#91/);
  assert.strictEqual(JSON.parse(fs.readFileSync(fx.store, 'utf8'))[0].consumed, true);
  assert.match(fs.readFileSync(fx.ghLog, 'utf8'), /merged through the owner-answer door \(#790\).*ans_1.*consumed/);
});

test('#790: the same answer cannot ship a second change, nor the first again', () => {
  const fx = fixture();
  branch(fx, 'feat/change-92', 92);
  fx.answer(rec(fx, 92));
  assert.strictEqual(colab(fx, [...SHIP(92), fx.work, '--owner-answer']).code, 0);
  branch(fx, 'feat/change-93', 93);
  const r = colab(fx, [...SHIP(93), fx.work, '--owner-answer']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.doesNotMatch(mainLog(fx), /#93/);
});

for (const [name, patch, re] of [
  ['expired', { expiresAt: '2020-01-01T00:00:00Z' }, /expired/],
  ['consumed', { consumed: true }, /already used/],
  ['for another target', { target: 'someone/else#94' }, /is for someone\/else#94/],
]) {
  test(`#790: an ${name} owner answer refuses and merges nothing`, () => {
    const fx = fixture();
    branch(fx, 'feat/change-94', 94);
    fx.answer(rec(fx, 94, patch));
    const r = colab(fx, [...SHIP(94), fx.work, '--owner-answer']);
    assert.strictEqual(r.code, 1, r.out + r.err);
    assert.match(r.err, new RegExp(`owner-answer door \\(#790\\): .*${re.source}`));
    assert.doesNotMatch(mainLog(fx), /#94/);
  });
}

test('#790: without --owner-answer a valid answer is not read — the human door stays closed', () => {
  const fx = fixture();
  branch(fx, 'feat/change-95', 95);
  fx.answer(rec(fx, 95));
  const r = colab(fx, [...SHIP(95), fx.work]);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(JSON.parse(fs.readFileSync(fx.store, 'utf8'))[0].consumed, false);
});

test('#790: --owner-answer with no service configured refuses naming the variable', () => {
  const fx = fixture();
  branch(fx, 'feat/change-96', 96);
  const r = colab(fx, [...SHIP(96), fx.work, '--owner-answer'], { COLAB_OWNER_ANSWER_CMD: '' });
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /COLAB_OWNER_ANSWER_CMD is not set/);
});

test('#790: --dry reads the answer but does not spend it', () => {
  const fx = fixture();
  branch(fx, 'feat/change-97', 97);
  fx.answer(rec(fx, 97));
  const r = colab(fx, [...SHIP(97), fx.work, '--owner-answer', '--dry', '--json']);
  const j = JSON.parse(r.out);
  assert.strictEqual(j.autonomyGate.human.how, 'owner-answer');
  assert.strictEqual(JSON.parse(fs.readFileSync(fx.store, 'utf8'))[0].consumed, false);
});

test('#790: COLAB_HUMAN=1 + --answered-by still works with an owner service configured', () => {
  const fx = fixture();
  branch(fx, 'feat/change-98', 98);
  const r = colab(fx, [...SHIP(98), fx.work, '--answered-by', 'Ada'], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /COLAB_HUMAN=1, answered by Ada/);
});

// ---- #826: head binding and the no-checks acceptance ----------------------------------------------

const HEAD = 'a'.repeat(40);
const bound = { ...good, head: HEAD, branch: 'feat/x-790', accepts: ['no-checks'] };
const at = { target: T, now: NOW, head: HEAD, branch: 'feat/x-790' };

test('#826: an answer naming this head and branch passes; another, or none to compare, is refused', () => {
  assert.strictEqual(oa.judgeAnswer(bound, at).ok, true);
  assert.strictEqual(oa.judgeAnswer({ ...bound, head: HEAD.toUpperCase() }, at).ok, true);
  assert.match(oa.judgeAnswer({ ...bound, head: 'b'.repeat(40) }, at).reason, /is for head bbbb/);
  assert.match(oa.judgeAnswer({ ...bound, head: HEAD.slice(0, 7) }, at).reason, /is for head aaaaaaa,/);
  assert.match(oa.judgeAnswer({ ...bound, branch: 'feat/y-1' }, at).reason, /is for branch feat\/y-1/);
  assert.match(oa.judgeAnswer(bound, { target: T, now: NOW }).reason, /no branch head to compare/, '--direct');
  assert.strictEqual(oa.judgeAnswer(good, at).ok, true, 'a service that binds nothing still opens #790');
});

test('#826: the no-checks door needs head, branch, "no-checks" and a committable id and name', () => {
  const judge = (patch) => oa.judgeNoChecksAnswer(oa.judgeAnswer({ ...bound, ...patch }, at), { head: HEAD, branch: 'feat/x-790' });
  assert.strictEqual(judge({}).ok, true);
  for (const [patch, re] of [
    [{ head: undefined }, /names no head/], [{ branch: undefined }, /names no branch/],
    [{ accepts: undefined }, /accepted "no-checks"/], [{ accepts: 'no-checks' }, /accepted "no-checks"/], [{ accepts: ['ship'] }, /accepted "no-checks"/],
    [{ id: 'a b' }, /plain token/], [{ id: 'a\nCloses #1' }, /plain token/],
    [{ answeredBy: 'Ada\nCloses #1' }, /cannot go into a commit message/], [{ answeredBy: 'a'.repeat(81) }, /cannot go into/],
    [{ verified: false }, /not verified/],
  ]) {
    const j = judge(patch);
    assert.strictEqual(j.ok, false, JSON.stringify(patch));
    assert.match(j.reason, re);
  }
});

test('#826: verify names the head, and retries bare only when the service rejects the call', () => {
  const calls = [];
  const ok = { status: 0, stdout: JSON.stringify(bound) };
  const v = oa.verifyOwnerAnswer({ cmd: ['svc'], target: T, now: NOW, head: HEAD, branch: 'feat/x-790', needs: 'no-checks', run: (a) => { calls.push(a.join(' ')); return ok; } });
  assert.deepStrictEqual([v.ok, v.head, calls.length], [true, HEAD, 1]);
  assert.strictEqual(calls[0], `svc --action ship --target ${T} --head ${HEAD} --branch feat/x-790 --needs no-checks --json`);
  calls.length = 0;
  const old = oa.verifyOwnerAnswer({ cmd: ['svc'], target: T, now: NOW, head: HEAD, branch: 'feat/x-790',
    run: (a) => { calls.push(a.join(' ')); return a.includes('--head') ? { status: 2, stdout: '' } : { status: 0, stdout: JSON.stringify(good) }; } });
  assert.deepStrictEqual([old.ok, old.head, calls.length], [true, undefined, 2]);
});

test('#826: consume repeats head and branch only for a record that carried them', () => {
  let argv;
  const run = (a) => { argv = a; return { status: 0, stdout: JSON.stringify({ id: 'ans_1', consumed: true }) }; };
  oa.consumeOwnerAnswer({ cmd: ['s'], target: T, id: 'ans_1', run });
  assert.ok(!argv.includes('--head'), argv.join(' '));
  oa.consumeOwnerAnswer({ cmd: ['s'], target: T, id: 'ans_1', run, head: HEAD, branch: 'feat/x-790' });
  assert.deepStrictEqual(argv.slice(5, 9), ['--head', HEAD, '--branch', 'feat/x-790']);
});
