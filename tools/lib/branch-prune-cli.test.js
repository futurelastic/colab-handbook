'use strict';
/**
 * #848 — end to end: `colab branches prune` against a real bare remote (reached through
 * `url.<path>.insteadOf`, so the configured URL still names a GitHub repository), a private
 * COLAB_HOME and a stateful fake `gh`. A PATH shim around the real git injects the failures and the
 * races that cannot be produced from outside.
 *
 * Every branch in the fixture is deletable EXCEPT for the one fact it is named after, so removing
 * that check turns its assertion red.
 *
 * Run: `node --test tools/lib/branch-prune-cli.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const COLAB = path.resolve(__dirname, '..', 'colab');
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const URL = 'https://github.com/acme/fixture.git';

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const DAY = 86_400_000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();
const CLEAN_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

const PROJECT_YML = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nintegration:\n  - next-20\nreleaseBranch: deployed-21\n';

function g(cwd, args, when) {
  const dates = when === undefined ? {} : { GIT_COMMITTER_DATE: daysAgo(when), GIT_AUTHOR_DATE: daysAgo(when) };
  return execFileSync(REAL_GIT, args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...CLEAN_ENV, ...dates } }).trim();
}

const closed = (n = 30, over = {}) => ({ state: 'CLOSED', stateReason: 'COMPLETED', closedAt: daysAgo(n), labels: [], ...over });

/** The fake gh. Its whole world is `gh.json`; every call is appended to `gh.log`. */
function writeFakeGh(bin, root) {
  const script = path.join(bin, 'gh-fake.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('fs'); const { execFileSync } = require('child_process');
const STATE = ${JSON.stringify(path.join(root, 'gh.json'))};
const LOG = ${JSON.stringify(path.join(root, 'gh.log'))};
const argv = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const save = () => fs.writeFileSync(STATE, JSON.stringify(s));
const say = (o) => process.stdout.write(JSON.stringify(o));
const fail = (why) => { process.stderr.write(why + '\\n'); process.exit(1); };
if (argv[0] === '--version') { console.log('gh version 0.0.0'); process.exit(0); }
const flags = {};
argv.forEach((a, i) => { if (a === '-f') { const v = argv[i + 1]; const at = v.indexOf('='); flags[v.slice(0, at)] = v.slice(at + 1); } });
const issueQuery = (flags.query || '').includes('issueOrPullRequest');
const kind = issueQuery ? 'issues' : (flags.query || '').includes('pullRequests') ? 'prs' : 'protected';
fs.appendFileSync(LOG, kind + '\\n');
if (issueQuery) { s.reads = (s.reads || 0) + 1; save(); }
const later = s.reads > (s.readsPerRun || 1) ? (s.later || {}) : {};
const issues = { ...s.issues, ...(later.issues || {}) };
const prs = later.prs || s.prs || [];
if ((later.fail || s.fail) === kind) fail('gh: boom ' + kind);
if (kind === 'issues') {
  const repo = {}; const errors = [];
  for (const m of flags.query.matchAll(/i(\\d+): issueOrPullRequest/g)) {
    const n = Number(m[1]); const i = issues[n] === undefined ? s.fallback : issues[n];
    if (i && i.unanswered) continue;
    if (!i) { repo['i' + n] = null; errors.push({ type: 'NOT_FOUND', path: ['repository', 'i' + n], message: 'Could not resolve ' + n }); continue; }
    if (i.pr) { repo['i' + n] = { __typename: 'PullRequest' }; continue; }
    repo['i' + n] = { __typename: 'Issue', state: i.state, stateReason: i.stateReason, closedAt: i.closedAt, labels: { totalCount: i.labels.length, nodes: i.labels.map((name) => ({ name })) } };
  }
  say({ data: { repository: repo }, ...(errors.length ? { errors } : {}) });
  process.exit(errors.length ? 1 : 0);
}
if (kind === 'prs') {
  say({ data: { repository: { pullRequests: { totalCount: prs.length + (s.prShort || 0), pageInfo: { hasNextPage: false, endCursor: null }, nodes: prs } } } });
  process.exit(0);
}
if (argv[0] === 'api' && /branches\\?protected=true/.test(argv[1])) {
  const page = Number(/[?&]page=(\\d+)/.exec(argv[1])[1]);
  const rows = page === 1 ? (s.protected || []).map((name) => ({ name })) : [];
  say(rows);
  // The first read ends here: whatever the test wants to happen "meanwhile" happens now.
  if (!rows.length && s.meanwhile) { for (const a of s.meanwhile) execFileSync(${JSON.stringify(REAL_GIT)}, a); delete s.meanwhile; save(); }
  process.exit(0);
}
fail('fake gh: unscripted ' + JSON.stringify(argv));
`);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
}

/** A `git` on PATH that does `body` (JS, with `args`) before handing over to the real git. */
function shimGit(fx, body) {
  const script = path.join(fx.bin, 'git-shim.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('fs'); const { spawnSync, execFileSync } = require('child_process');
const REAL = ${JSON.stringify(REAL_GIT)};
let args = process.argv.slice(2);
const has = (...w) => w.every((x) => args.includes(x));
${body}
const r = spawnSync(REAL, args, { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`);
  fs.writeFileSync(path.join(fx.bin, 'git'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'colab-prune-test-')));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const backup = path.join(root, 'backup');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  g(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  g(root, ['init', '-q', '-b', 'main', work]);
  g(work, ['config', 'user.email', 'test@example.invalid']);
  g(work, ['config', 'user.name', 'prune test']);
  g(work, ['config', 'core.hooksPath', path.join(root, '.nohooks')]);
  g(work, ['remote', 'add', 'origin', URL]);
  g(work, ['config', `url.${origin}.insteadOf`, URL]);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), PROJECT_YML);
  g(work, ['add', '-A']);
  g(work, ['commit', '-q', '-m', 'chore: fixture'], 60);
  g(work, ['push', '-q', 'origin', 'main']);
  writeFakeGh(bin, root);
  const fx = { root, origin, work, home, bin, backup };
  gh(fx, { issues: {}, prs: [] });
  return fx;
}

function gh(fx, patch) {
  const file = path.join(fx.root, 'gh.json');
  const now = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  fs.writeFileSync(file, JSON.stringify({ ...now, ...patch }));
}
function issues(fx, more) {
  const now = JSON.parse(fs.readFileSync(path.join(fx.root, 'gh.json'), 'utf8'));
  gh(fx, { issues: { ...now.issues, ...more } });
}

let file = 0;
function commit(fx, message, when) {
  const name = `f${file++}.txt`;
  fs.writeFileSync(path.join(fx.work, name), `${name}\n`);
  g(fx.work, ['add', name]);
  g(fx.work, ['commit', '-q', '-m', message], when);
}

/** A branch off main with two commits, `when` days old, pushed. */
function pushBranch(fx, branch, when = 40) {
  g(fx.work, ['checkout', '-q', '-b', branch, 'main']);
  commit(fx, `wip: one of ${branch.replace(/\d/g, '')}`, when);
  commit(fx, 'wip: two', when);
  g(fx.work, ['push', '-q', 'origin', branch]);
  g(fx.work, ['checkout', '-q', 'main']);
}

/** Squash-ship `branch` into main, naming `nums`, `when` days ago; the branch stays on the remote. */
function squashShip(fx, branch, nums, when = 30) {
  g(fx.work, ['merge', '-q', '--squash', branch]);
  g(fx.work, ['commit', '-q', '-m', `feat: ship ${nums.map((n) => `#${n}`).join(' ')}`], when);
  g(fx.work, ['push', '-q', 'origin', 'main']);
}

/** A finished branch: pushed, shipped, its issues closed as completed 30 days ago. */
function finished(fx, branch, nums) {
  pushBranch(fx, branch);
  squashShip(fx, branch, nums);
  issues(fx, Object.fromEntries(nums.map((n) => [n, closed()])));
}

function colab(fx, args, env = {}) {
  const full = { ...process.env, ...CLEAN_ENV, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: '', ...env };
  delete full.GH_REPO;
  delete full.GH_HOST;
  const r = spawnSync(process.execPath, [COLAB, 'branches', 'prune', ...args, '--repo', fx.work], { cwd: fx.work, encoding: 'utf8', env: full, timeout: 240_000 });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
const apply = (fx, extra = []) => colab(fx, ['--apply', '--backup', fx.backup, ...extra]);

const remoteHeads = (fx) => g(fx.origin, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/']).split('\n').sort();
const remoteNames = (fx) => remoteHeads(fx).map((l) => l.split(' ')[0]);
const shaOf = (fx, branch) => g(fx.origin, ['rev-parse', `refs/heads/${branch}`]);
const forgeCalls = (fx) => { try { return fs.readFileSync(path.join(fx.root, 'gh.log'), 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };

/** The lines under one `title (n):` heading, as `{ name → why }`. */
function section(out, title) {
  const lines = out.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`${title} (`));
  assert.ok(at >= 0, `no "${title}" section in:\n${out}`);
  const rows = {};
  for (let i = at + 1; i < lines.length && lines[i].startsWith('  '); i++) {
    const [name, , why] = lines[i].trim().split('  ');
    rows[name] = why;
  }
  return rows;
}

const DELETABLE = ['feat/merged-1', 'feat/squashed-2', 'feat/group-3-4'];
const FOR_PERSON = {
  'feat/open-5': /#5 is open/,
  'feat/reopened-6': /#6 was reopened/,
  'feat/dropped-7': /#7 was closed as NOT_PLANNED/,
  'feat/unnamed-9': /no commit on main names #9/,
  'feat/later-10': /as new as the ship or newer/,
  'feat/follow-24': /as new as the ship or newer/,
  'feat/pair-25-26': /as new as the ship or newer/,
};
const KEPT = {
  'feat/young-8': /shipped 13 day\(s\) ago, under 14/,
  'chore/no-number': /no issue number/,
  'release/line-22': /release\/\*.*always kept/,
  'ship-batch/abc-22': /ship-batch\/\*.*always kept/,
  'dependabot/npm/thing-22': /dependabot\/\*.*always kept/,
  production: /always kept/,
  'next-20': /integration line/,
  'deployed-21': /release branch/,
  main: /default branch/,
  'claim/13': /claim\/\*.*always kept/,
  'feat/claimed-13': /claim lock refs\/heads\/claim\/13/,
  'feat/legacy-14': /claim ref refs\/claims\/feat\/legacy-14/,
  'feat/label-15': /in-progress label/,
  'feat/local-16': /#16 is claimed on this machine/,
  'feat/worktree-17': /worktree on this machine/,
  'feat/recorded-31': /worktree on this machine/,
  'feat/listed-18': /named in the keep file/,
  'feat/protected-19': /marks it protected/,
  'feat/prfrom-11': /pull request comes from/,
  'feat/printo-12': /pull request goes into/,
  'feat/missing-27': /#27 does not exist/,
  'feat/ispr-28': /#28 is a pull request/,
  'feat/unanswered-29': /does not include #29/,
  'feat/noreason-30': /#30 records no close reason/,
};

/** One branch of every kind the issue and the ruling name. */
function everyKind() {
  const fx = fixture();
  // merged without squash: the branch is an ancestor of main
  pushBranch(fx, 'feat/merged-1');
  g(fx.work, ['merge', '-q', '--ff-only', 'feat/merged-1']);
  g(fx.work, ['push', '-q', 'origin', 'main']);
  issues(fx, { 1: closed() });
  finished(fx, 'feat/squashed-2', [2]);
  finished(fx, 'feat/group-3-4', [3, 4]);
  for (const [b, n] of [['feat/open-5', 5], ['feat/reopened-6', 6], ['feat/dropped-7', 7], ['feat/young-8', 8]]) finished(fx, b, [n]);
  issues(fx, {
    5: { state: 'OPEN', stateReason: null, closedAt: null, labels: [] },
    6: { state: 'OPEN', stateReason: 'REOPENED', closedAt: null, labels: [] },
    7: closed(30, { stateReason: 'NOT_PLANNED' }),
    8: closed(13),
  });

  pushBranch(fx, 'feat/unnamed-9');
  issues(fx, { 9: closed() });

  // point 1: a commit added after the ship, not on main
  finished(fx, 'feat/later-10', [10]);
  g(fx.work, ['checkout', '-q', 'feat/later-10']);
  commit(fx, 'wip: after the ship', 2);
  g(fx.work, ['push', '-q', 'origin', 'feat/later-10']);
  g(fx.work, ['checkout', '-q', 'main']);

  // point 1: the same, plus a later "follow-up to #24" on main — newer than the unshipped commit
  finished(fx, 'feat/follow-24', [24]);
  g(fx.work, ['checkout', '-q', 'feat/follow-24']);
  commit(fx, 'wip: after the ship', 20);
  g(fx.work, ['push', '-q', 'origin', 'feat/follow-24']);
  g(fx.work, ['checkout', '-q', 'main']);
  commit(fx, 'docs: follow-up to #24', 1);
  g(fx.work, ['push', '-q', 'origin', 'main']);

  // point 1: grouped, newer than only ONE issue's ship
  pushBranch(fx, 'feat/pair-25-26', 25);
  commit(fx, 'fix: half (#25)', 35);
  commit(fx, 'fix: other half (#26)', 20);
  g(fx.work, ['push', '-q', 'origin', 'main']);
  issues(fx, { 25: closed(35), 26: closed(20) });

  for (const [b, n] of [['feat/claimed-13', 13], ['feat/legacy-14', 14], ['feat/label-15', 15], ['feat/local-16', 16], ['feat/worktree-17', 17],
    ['feat/listed-18', 18], ['feat/protected-19', 19], ['feat/prfrom-11', 11], ['feat/printo-12', 12], ['feat/missing-27', 27],
    ['feat/ispr-28', 28], ['feat/unanswered-29', 29], ['feat/noreason-30', 30], ['feat/recorded-31', 31], ['release/line-22', 22]]) finished(fx, b, [n]);
  issues(fx, { 15: closed(30, { labels: ['in-progress'] }), 31: closed(), 27: null, 28: { pr: true }, 29: { unanswered: true }, 30: closed(30, { stateReason: null }), 20: closed(), 21: closed(), 22: closed() });
  const at = 'feat/squashed-2';
  for (const b of ['chore/no-number', 'ship-batch/abc-22', 'dependabot/npm/thing-22', 'production', 'next-20', 'deployed-21']) {
    g(fx.work, ['push', '-q', 'origin', `${at}:refs/heads/${b}`]);
  }
  g(fx.work, ['push', '-q', 'origin', `${at}:refs/heads/claim/13`, `${at}:refs/claims/feat/legacy-14`]);
  fs.writeFileSync(path.join(fx.home, 'state.json'), JSON.stringify({
    version: 1,
    claims: { [`${fx.work}#16`]: { issue: 16, repo: fx.work } },
    // colab's own record of a worktree whose directory git no longer lists
    worktrees: { gone: { name: 'gone', repo: fx.work, branch: 'feat/recorded-31', path: path.join(fx.root, 'gone') } },
  }));
  g(fx.work, ['worktree', 'add', '-q', path.join(fx.root, 'wt17'), 'feat/worktree-17']);
  gh(fx, { protected: ['feat/protected-19'], prs: [{ headRefName: 'feat/prfrom-11', baseRefName: 'main' }, { headRefName: 'elsewhere', baseRefName: 'feat/printo-12' }] });
  fx.keepFile = path.join(fx.root, 'keep.txt');
  fs.writeFileSync(fx.keepFile, 'feat/listed-18\n');
  return fx;
}

test('#848: a dry run names every kind and deletes nothing; --apply then deletes only the finished ones', () => {
  const fx = everyKind();
  const before = remoteHeads(fx);

  const dry = colab(fx, ['--keep-file', fx.keepFile]);
  assert.strictEqual(dry.code, 0, dry.out + dry.err);
  assert.deepStrictEqual(Object.keys(section(dry.out, 'finished — would delete')).sort(), [...DELETABLE].sort(), dry.out);
  const person = section(dry.out, 'for a person');
  const kept = section(dry.out, 'kept');
  for (const [name, why] of Object.entries(FOR_PERSON)) assert.match(person[name] || '(absent)', why, name);
  for (const [name, why] of Object.entries(KEPT)) assert.match(kept[name] || '(absent)', why, name);
  assert.match(dry.out, /Only this machine's worktrees were read/);
  assert.deepStrictEqual(remoteHeads(fx), before, 'a dry run changes nothing on the remote');
  assert.ok(!fs.existsSync(fx.backup), 'a dry run writes no backup');

  const shas = Object.fromEntries(DELETABLE.map((b) => [b, shaOf(fx, b)]));
  const done = apply(fx, ['--keep-file', fx.keepFile]);
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.deepStrictEqual(Object.keys(section(done.out, 'deleted')).sort(), [...DELETABLE].sort(), done.out);
  assert.deepStrictEqual(remoteHeads(fx), before.filter((l) => !DELETABLE.includes(l.split(' ')[0])), 'only the finished ones are gone');

  // the backup holds EVERY remote branch, the kept ones included
  const files = fs.readdirSync(fx.backup).sort();
  const bundle = path.join(fx.backup, files.find((f) => f.endsWith('.bundle')));
  const listFile = path.join(fx.backup, files.find((f) => f.endsWith('.refs.tsv')));
  const inBundle = g(fx.work, ['bundle', 'list-heads', bundle]).split('\n').filter((l) => / refs\/heads\//.test(l)).map((l) => l.replace(' refs/heads/', ' ')).sort();
  assert.deepStrictEqual(inBundle.map((l) => l.split(' ')[1]).sort(), before.map((l) => l.split(' ')[0]).sort());
  assert.strictEqual(fs.readFileSync(listFile, 'utf8').trim().split('\n').length, before.length);

  // a deleted branch comes back at the same commit, by the printed command, in a fresh clone
  const printed = done.out.split('\n').find((l) => l.trim().startsWith('git fetch ')).trim();
  const restored = /refs\/heads\/(\S+) &&/.exec(printed)[1];
  const fresh = path.join(fx.root, 'fresh');
  g(fx.root, ['clone', '-q', fx.origin, fresh]);
  execFileSync('sh', ['-c', printed], { cwd: fresh, stdio: 'pipe', env: { ...process.env, ...CLEAN_ENV } });
  assert.strictEqual(shaOf(fx, restored), shas[restored]);
});

/** Two finished branches, the common base of the failure tests. */
function twoFinished() {
  const fx = fixture();
  finished(fx, 'feat/a-1', [1]);
  finished(fx, 'feat/b-2', [2]);
  return fx;
}
const BOTH = ['feat/a-1', 'feat/b-2', 'main'];

/** Advance `branch` on the remote by one commit, from a shim or the fake gh. */
function moveArgs(fx, branch) {
  const tree = g(fx.origin, ['rev-parse', 'refs/heads/main^{tree}']);
  g(fx.origin, ['config', 'user.email', 'o@example.invalid']);
  g(fx.origin, ['config', 'user.name', 'other machine']);
  const next = g(fx.origin, ['commit-tree', tree, '-p', `refs/heads/${branch}`, '-m', 'wip: pushed meanwhile']);
  return { next, args: ['-C', fx.origin, 'update-ref', `refs/heads/${branch}`, next] };
}

test('#848: a branch that gains a commit between the re-read and the delete is kept by the lease; the rest goes', () => {
  const fx = twoFinished();
  const { next, args } = moveArgs(fx, 'feat/a-1');
  shimGit(fx, `if (has('push')) execFileSync(REAL, ${JSON.stringify(args)});`);
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(shaOf(fx, 'feat/a-1'), next);
  assert.deepStrictEqual(remoteNames(fx), ['feat/a-1', 'main']);
  assert.match(section(r.out, 'NOT deleted — still on the remote, or unconfirmed')['feat/a-1'], /gained a commit/);
});

test('#848: a branch that moved between the first read and the re-read is kept', () => {
  const fx = twoFinished();
  const { args } = moveArgs(fx, 'feat/a-1');
  gh(fx, { meanwhile: [args] });
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['feat/a-1', 'main']);
  assert.match(section(r.out, 'kept at the second read')['feat/a-1'], /moved since the backup/);
});

test('#848 point 5: an issue reopened, a pull request opened or a claim taken after the backup keeps that branch', () => {
  for (const [what, arrange, why] of [
    ['reopened', (fx) => gh(fx, { later: { issues: { 1: { state: 'OPEN', stateReason: 'REOPENED', closedAt: null, labels: [] } } } }), /#1 was reopened/],
    ['pull request', (fx) => gh(fx, { later: { prs: [{ headRefName: 'feat/a-1', baseRefName: 'main' }] } }), /pull request comes from/],
    ['claim lock', (fx) => gh(fx, { meanwhile: [['-C', fx.origin, 'update-ref', 'refs/heads/claim/1', 'refs/heads/main']] }), /claim lock/],
  ]) {
    const fx = twoFinished();
    arrange(fx);
    const r = apply(fx);
    assert.strictEqual(r.code, 0, `${what}: ${r.out}${r.err}`);
    assert.ok(remoteNames(fx).includes('feat/a-1'), `${what}: kept`);
    assert.ok(!remoteNames(fx).includes('feat/b-2'), `${what}: the other one is deleted`);
    assert.match(section(r.out, 'kept at the second read')['feat/a-1'], why, what);
  }
});

test('#848 point 1: only a CONTENT answer counts — the two-signal fallback of an old git does not', () => {
  const fx = twoFinished();
  commit(fx, 'fix: the third (#3)', 30);
  g(fx.work, ['push', '-q', 'origin', 'main']);
  // an empty commit after the ship: no diff against main, so the two-signal rule says `landed`
  g(fx.work, ['checkout', '-q', '-b', 'feat/empty-3', 'main']);
  g(fx.work, ['commit', '-q', '--allow-empty', '-m', 'wip: a note only'], 1);
  g(fx.work, ['push', '-q', 'origin', 'feat/empty-3']);
  g(fx.work, ['checkout', '-q', 'main']);
  issues(fx, { 3: closed() });
  shimGit(fx, "if (has('merge-tree')) process.exit(129);");
  assert.match(section(colab(fx, []).out, 'for a person')['feat/empty-3'] || '(absent)', /as new as the ship or newer/);
});

test('#848 point 5: a failed re-read deletes nothing and exits 1', () => {
  const fx = twoFinished();
  gh(fx, { later: { fail: 'prs' } });
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.out, /stopped: the re-read before deleting failed/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 point 4: a failed or short forge read keeps every branch, writes no backup and exits 1', () => {
  for (const [what, patch] of [
    ['issues', { fail: 'issues' }],
    ['pull requests', { fail: 'prs' }],
    ['short pull request list', { prShort: 1 }],
    ['protected branches', { fail: 'protected' }],
  ]) {
    const fx = twoFinished();
    gh(fx, patch);
    const r = apply(fx);
    assert.strictEqual(r.code, 1, `${what}: ${r.out}${r.err}`);
    assert.match(r.out, /Nothing was deleted: a forge read failed/, what);
    assert.deepStrictEqual(remoteNames(fx), BOTH, what);
    assert.ok(!fs.existsSync(fx.backup), `${what}: no backup`);
  }
});

test('#848 point 4: a failed remote read or worktree read deletes nothing', () => {
  for (const [what, body] of [
    ['ls-remote', "if (has('ls-remote')) { process.stderr.write('fatal: boom\\n'); process.exit(128); }"],
    ['fetch', "if (has('fetch', 'origin')) { process.stderr.write('fatal: boom\\n'); process.exit(128); }"],
    ['worktree list', "if (has('worktree', 'list')) { process.stderr.write('fatal: boom\\n'); process.exit(128); }"],
  ]) {
    const fx = twoFinished();
    shimGit(fx, body);
    const r = apply(fx);
    assert.strictEqual(r.code, 1, `${what}: ${r.out}${r.err}`);
    assert.match(r.err, /nothing was deleted/, what);
    assert.deepStrictEqual(remoteNames(fx), BOTH, what);
  }
});

test('#848: no bundle, or one that does not verify, and nothing is deleted', () => {
  for (const [what, body, message] of [
    ['not written', "if (has('bundle', 'create')) { process.stderr.write('fatal: disk full\\n'); process.exit(1); }", /writing the backup bundle failed/],
    ['truncated', `if (has('bundle', 'create')) { spawnSync(REAL, args, { stdio: 'inherit' }); const f = args[args.indexOf('create') + 1]; fs.truncateSync(f, fs.statSync(f).size - 40); process.exit(0); }`, /did not verify/],
    ['a branch missing from it', "if (has('bundle', 'create')) execFileSync(REAL, ['update-ref', '-d', 'refs/heads/feat/a-1']);", /does not hold feat\/a-1/],
    ['a branch at another commit', "if (has('bundle', 'create')) execFileSync(REAL, ['update-ref', 'refs/heads/feat/a-1', 'refs/heads/main']);", /does not hold feat\/a-1/],
  ]) {
    const fx = twoFinished();
    shimGit(fx, body);
    const r = apply(fx);
    assert.strictEqual(r.code, 1, `${what}: ${r.out}${r.err}`);
    assert.match(r.err, message, what);
    assert.match(r.err, /nothing was deleted/, what);
    assert.deepStrictEqual(remoteNames(fx), BOTH, what);
  }
});

test('#848 point 3: the backup path must be outside every git checkout, and --apply needs one', () => {
  const fx = twoFinished();
  const link = path.join(fx.root, 'link');
  fs.symlinkSync(fx.work, link);
  for (const dir of [path.join(fx.work, 'backups'), path.join(link, 'backups'), path.join(fx.origin, 'backups'), path.join(fx.work, '.git', 'x')]) {
    const r = colab(fx, ['--apply', '--backup', dir]);
    assert.strictEqual(r.code, 1, `${dir}: ${r.out}${r.err}`);
    assert.match(r.err, /inside a git repository/, dir);
    assert.ok(!fs.existsSync(dir), dir);
  }
  const none = colab(fx, ['--apply']);
  assert.strictEqual(none.code, 1);
  assert.match(none.err, /pass --backup/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 point 2: a missing, unreadable or empty keep file stops the run', () => {
  const fx = twoFinished();
  const empty = path.join(fx.root, 'empty.txt');
  fs.writeFileSync(empty, '\n');
  for (const file of [path.join(fx.root, 'nope.txt'), fx.root, empty]) {
    const r = apply(fx, ['--keep-file', file]);
    assert.strictEqual(r.code, 1, `${file}: ${r.out}${r.err}`);
    assert.match(r.err, /keep file .* nothing is deleted/, file);
    assert.deepStrictEqual(remoteNames(fx), BOTH, file);
  }
});

test('#848 point 7: --days below 7 is refused, not raised; 7 is accepted and 13 days is too young by default', () => {
  const fx = fixture();
  finished(fx, 'feat/a-1', [1]);
  issues(fx, { 1: closed(13) });
  for (const days of ['6', '0', 'abc', '7.5', '-14']) {
    const r = apply(fx, [`--days=${days}`]);
    assert.strictEqual(r.code, 1, `${days}: ${r.out}${r.err}`);
    assert.match(r.err, /--days must be a whole number of at least 7/, days);
  }
  assert.match(section(colab(fx, []).out, 'kept')['feat/a-1'], /13 day/);
  assert.ok(section(colab(fx, ['--days', '7']).out, 'finished — would delete')['feat/a-1']);
  assert.deepStrictEqual(remoteNames(fx), ['feat/a-1', 'main']);
});

test('#848 point 7: a delete the server refuses is reported from the read-back; the others go; exit 1', () => {
  const fx = twoFinished();
  const hooks = path.join(fx.root, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'update'), '#!/bin/sh\n[ "$1" = refs/heads/feat/a-1 ] && { echo "no" >&2; exit 1; }\nexit 0\n', { mode: 0o755 });
  g(fx.origin, ['config', 'core.hooksPath', hooks]);
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['feat/a-1', 'main']);
  assert.match(section(r.out, 'deleted')['feat/b-2'], /shipped/);
  assert.match(section(r.out, 'NOT deleted — still on the remote, or unconfirmed')['feat/a-1'], /refused the delete/);
});

test('#848 point 7: a read-back that fails, or answers with no branch at all, is "not known" — never "deleted"', () => {
  for (const [what, then] of [['fails', 'process.exit(128)'], ['empty', 'process.exit(0)']]) {
    const fx = twoFinished();
    shimGit(fx, `if (has('ls-remote', '--heads')) ${then};`);
    const r = apply(fx);
    assert.strictEqual(r.code, 1, `${what}: ${r.out}${r.err}`);
    assert.match(r.out, /stopped: the remote could not be read back/, what);
    assert.match(r.out, /^deleted \(0\)$/m, what);
  }
});

test('#848: a shallow clone, a remote with no default branch, or an unreadable descriptor stops the run', () => {
  const shallow = twoFinished();
  const clone = path.join(shallow.root, 'shallow');
  g(shallow.root, ['clone', '-q', '--depth', '1', `file://${shallow.origin}`, clone]);
  const r1 = colab({ ...shallow, work: clone }, []);
  assert.strictEqual(r1.code, 1, r1.out + r1.err);
  assert.match(r1.err, /shallow clone/);

  const headless = twoFinished();
  g(headless.origin, ['symbolic-ref', 'HEAD', 'refs/heads/gone']);
  const r2 = apply(headless);
  assert.strictEqual(r2.code, 1, r2.out + r2.err);
  assert.match(r2.err, /which branch is its default/);
  assert.deepStrictEqual(remoteNames(headless), BOTH);

  for (const yml of ['}{ not a descriptor\n', 'trunk: main\ntier: B\nintegration: next\n', 'trunk: main\ntier: B\nintegration:\n- next-20\n']) {
    const bad = twoFinished();
    fs.writeFileSync(path.join(bad.work, '.github', 'project.yml'), yml);
    const r3 = apply(bad);
    assert.strictEqual(r3.code, 1, `${yml}: ${r3.out}${r3.err}`);
    assert.match(r3.err, /protected branches are not known/, yml);
    assert.deepStrictEqual(remoteNames(bad), BOTH, yml);
  }
});

test('#848 point 4: a Forgejo remote records no close reason — everything is listed, nothing is asked or deleted', () => {
  const fx = twoFinished();
  g(fx.work, ['config', 'remote.origin.url', 'https://forge.example.invalid/acme/fixture.git']);
  g(fx.work, ['config', `url.${fx.origin}.insteadOf`, 'https://forge.example.invalid/acme/fixture.git']);
  fs.writeFileSync(path.join(fx.home, 'config.json'), JSON.stringify({ forges: { 'forge.example.invalid': { engine: 'forgejo' } } }));
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(section(r.out, 'kept')['feat/a-1'], /forgejo forge records no close reason/);
  assert.deepStrictEqual(forgeCalls(fx), []);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848: a dry run over 400 branches takes fewer than 20 forge calls', () => {
  const fx = fixture();
  const sha = g(fx.origin, ['rev-parse', 'refs/heads/main']);
  const lines = Array.from({ length: 400 }, (_, i) => `create refs/heads/feat/bulk-${i + 1} ${sha}\n`).join('');
  execFileSync(REAL_GIT, ['update-ref', '--stdin'], { cwd: fx.origin, input: lines });
  gh(fx, { fallback: closed() });
  const r = colab(fx, []);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(Object.keys(section(r.out, 'finished — would delete')).length, 400);
  assert.ok(forgeCalls(fx).length < 20, `${forgeCalls(fx).length} calls`);
  assert.match(r.out, new RegExp(`forge calls: ${forgeCalls(fx).length}\\n`));
});
