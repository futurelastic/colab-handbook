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

const rule = require('./branch-prune.js');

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
const hostAt = argv.indexOf('--hostname');
if (argv[0] === 'api' && (hostAt < 0 ? process.env.GH_HOST || 'github.com' : argv[hostAt + 1]) !== 'github.com') fail('gh: asked the wrong host');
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
const listing = argv.find((a) => /branches\\?protected=true/.test(a));
if (argv[0] === 'api' && listing) {
  const page = Number(/[?&]page=(\\d+)/.exec(listing)[1]);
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

function colab(fx, args, env = {}, { cwd = fx.work, repo = ['--repo', fx.work] } = {}) {
  const full = { ...process.env, ...CLEAN_ENV, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: '', ...env };
  delete full.GH_REPO;
  if (!env.GH_HOST) delete full.GH_HOST;
  const r = spawnSync(process.execPath, [COLAB, 'branches', 'prune', ...args, ...repo], { cwd, encoding: 'utf8', env: full, timeout: 240_000 });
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

  // the backup covers EVERY remote branch, the kept ones included: the bundle, or the default branch
  const files = fs.readdirSync(fx.backup).sort();
  const bundle = path.join(fx.backup, files.find((f) => f.endsWith('.bundle')));
  const listFile = path.join(fx.backup, files.find((f) => f.endsWith('.refs.tsv')));
  const inBundle = g(fx.work, ['bundle', 'list-heads', bundle]).split('\n').filter((l) => / refs\/heads\//.test(l)).map((l) => l.replace(' refs/heads/', ' ')).sort();
  const rows = listRows(listFile);
  assert.deepStrictEqual(rows.map((r) => r.name).sort(), before.map((l) => l.split(' ')[0]).sort());
  assert.deepStrictEqual(rows.filter((r) => r.held === 'bundle').map((r) => r.name).sort(), inBundle.map((l) => l.split(' ')[1]).sort());
  assert.deepStrictEqual(rows.filter((r) => r.held === 'default').map((r) => r.name).sort(), ['feat/merged-1', 'main']);

  // a deleted branch comes back at the same commit, by the printed command, in a fresh clone
  const printed = done.out.split('\n').find((l) => l.trim().startsWith('git fetch ')).trim();
  const restored = /refs\/heads\/(\S+) &&/.exec(printed)[1];
  const fresh = cloneMain(fx);
  restore(fresh, printed);
  assert.strictEqual(shaOf(fx, restored), shas[restored]);
});

/**
 * A fresh clone of the default branch only, over `file://`: a clone of a local path copies every
 * object, so it would hold the branch commits without any backup.
 */
function cloneMain(fx, name = 'fresh', extra = []) {
  const dir = path.join(fx.root, name);
  g(fx.root, ['clone', '-q', '--single-branch', '--branch', 'main', ...extra, `file://${fx.origin}`, dir]);
  return dir;
}
const restore = (cwd, command) => execFileSync('sh', ['-c', command], { cwd, stdio: 'pipe', env: { ...process.env, ...CLEAN_ENV } });

/** The backup the run wrote: `{ bundle: path | undefined, listFile }`. */
function backupFiles(fx) {
  const files = fs.readdirSync(fx.backup);
  const at = (end) => { const f = files.find((x) => x.endsWith(end)); return f && path.join(fx.backup, f); };
  return { bundle: at('.bundle'), listFile: at('.refs.tsv') };
}
const listRows = (listFile) => fs.readFileSync(listFile, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  .map((l) => { const [sha, name, fate, held] = l.split('\t'); return { sha, name, fate, held }; });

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
  for (const dir of [path.join(fx.work, 'backups'), path.join(fx.work, '.github', 'backups'), path.join(link, 'backups'), path.join(fx.origin, 'backups'), path.join(fx.work, '.git', 'x')]) {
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

/* ---- #856: the bundle leaves out what the default branch holds ---- */

/** `feat/a-1` merged without a squash (wholly on main), `feat/b-2` squashed; main has moved past both. */
function oneEach() {
  const fx = fixture();
  pushBranch(fx, 'feat/a-1');
  g(fx.work, ['merge', '-q', '--ff-only', 'feat/a-1']);
  issues(fx, { 1: closed() });
  commit(fx, 'chore: main moves on', 35);
  g(fx.work, ['push', '-q', 'origin', 'main']);
  finished(fx, 'feat/b-2', [2]);
  return fx;
}
const printedCommand = (out) => out.split('\n').find((l) => /^ {2}git (fetch|push) /.test(l)).trim();

test('#856: the bundle holds only what main does not; each deleted branch restores in a fresh clone of main', () => {
  const fx = oneEach();
  const shas = { 'feat/a-1': shaOf(fx, 'feat/a-1'), 'feat/b-2': shaOf(fx, 'feat/b-2') };
  const main = shaOf(fx, 'main');
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
  assert.match(r.out, /all 3 branches: .*\.bundle \(1 in the bundle, 2 on main\)/);

  const { bundle, listFile } = backupFiles(fx);
  assert.strictEqual(fs.readFileSync(listFile, 'utf8').split('\n')[0], `# default branch main at ${main}`);
  assert.deepStrictEqual(listRows(listFile).map((x) => [x.name, x.fate, x.held]).sort(), [
    ['feat/a-1', 'delete', 'default'], ['feat/b-2', 'delete', 'bundle'], ['main', 'keep', 'default']]);
  assert.deepStrictEqual(g(fx.work, ['bundle', 'list-heads', bundle]).split('\n').map((l) => l.split(' ')[1]).filter((n) => n.startsWith('refs/')), ['refs/heads/feat/b-2']);

  // the first deleted branch is wholly on main, so the printed command is the push alone
  const printed = printedCommand(r.out);
  assert.match(printed, /^git push origin [0-9a-f]{40}:refs\/heads\/feat\/a-1$/);
  assert.match(r.out, new RegExp(`wholly on main \\(this one is feat/a-1\\), in a full clone that contains ${main}`));

  const fresh = cloneMain(fx);
  assert.throws(() => g(fresh, ['cat-file', '-e', shas['feat/b-2']]), 'the clone of main does not have the branch commits');
  restore(fresh, printed);
  restore(fresh, rule.restoreCommand(bundle, 'origin', 'feat/b-2', shas['feat/b-2']));
  assert.strictEqual(shaOf(fx, 'feat/a-1'), shas['feat/a-1']);
  assert.strictEqual(shaOf(fx, 'feat/b-2'), shas['feat/b-2']);
});

test('#856: the printed command of a branch that is in the bundle fetches from it', () => {
  const fx = twoFinished();
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(printedCommand(r.out), /^git fetch \S+\.bundle refs\/heads\/feat\/a-1 && git push origin [0-9a-f]{40}:refs\/heads\/feat\/a-1$/);
  assert.match(r.out, /Restore one branch from the bundle/);
});

test('#856: every branch on the default branch — no bundle, the run completes and the list restores', () => {
  const fx = fixture();
  pushBranch(fx, 'feat/a-1');
  g(fx.work, ['merge', '-q', '--ff-only', 'feat/a-1']);
  g(fx.work, ['push', '-q', 'origin', 'main']);
  issues(fx, { 1: closed() });
  const sha = shaOf(fx, 'feat/a-1');
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /backup verified — all 2 branches are on main, so there is no bundle/);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
  assert.strictEqual(backupFiles(fx).bundle, undefined);
  assert.deepStrictEqual(listRows(backupFiles(fx).listFile).map((x) => x.held), ['default', 'default']);
  restore(cloneMain(fx), printedCommand(r.out));
  assert.strictEqual(shaOf(fx, 'feat/a-1'), sha);
});

test('#856: a damaged bundle stops the run, also where `git bundle verify` passes it', () => {
  const fx = twoFinished();
  // one byte changed inside the pack: the header, which is all `verify` reads, stays whole
  shimGit(fx, `if (has('bundle', 'create')) { spawnSync(REAL, args, { stdio: 'inherit' }); const f = args[args.indexOf('create') + 1]; const b = fs.readFileSync(f); b[b.length - 30] ^= 0xff; fs.writeFileSync(f, b); process.exit(0); }`);
  stops(fx, /did not verify \(unpacking it/, 'a damaged pack');
  const { bundle } = backupFiles(fx);
  g(fx.work, ['bundle', 'verify', bundle]); // passes: the unpack is what found it
});

test('#856: the scratch repository is filled by a real fetch of the default branch, which may fail', () => {
  const fx = twoFinished();
  shimGit(fx, "if (args.includes('fetch') && args.includes('protocol.version=2')) { process.stderr.write('fatal: boom\\n'); process.exit(128); }");
  stops(fx, /reading main into the scratch repository: fatal: boom/, 'the fetch failed');
});

test('#856: after the default branch is rewritten, a fresh clone restores neither kind and pushes nothing', () => {
  const fx = oneEach();
  const shas = { 'feat/a-1': shaOf(fx, 'feat/a-1'), 'feat/b-2': shaOf(fx, 'feat/b-2') };
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const { bundle } = backupFiles(fx);
  const commands = [
    rule.restoreCommand(null, 'origin', 'feat/a-1', shas['feat/a-1']),
    rule.restoreCommand(bundle, 'origin', 'feat/b-2', shas['feat/b-2']),
  ];
  const rewritten = g(fx.work, ['commit-tree', 'HEAD^{tree}', '-m', 'chore: history rewritten']);
  g(fx.work, ['push', '-q', '--force', 'origin', `${rewritten}:refs/heads/main`]);
  const fresh = cloneMain(fx);
  for (const command of commands) assert.throws(() => restore(fresh, command), command);
  assert.deepStrictEqual(remoteNames(fx), ['main']);

  // a clone that still has the old commits can
  for (const command of commands) restore(fx.work, command);
  assert.deepStrictEqual(remoteNames(fx), ['feat/a-1', 'feat/b-2', 'main']);
});

test('#856: a shallow clone of the default branch restores neither kind and pushes nothing', () => {
  const fx = oneEach();
  const shas = { 'feat/a-1': shaOf(fx, 'feat/a-1'), 'feat/b-2': shaOf(fx, 'feat/b-2') };
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const { bundle } = backupFiles(fx);
  const shallow = cloneMain(fx, 'shallow', ['--depth', '1']);
  assert.strictEqual(g(shallow, ['rev-parse', '--is-shallow-repository']), 'true');
  for (const command of [
    rule.restoreCommand(null, 'origin', 'feat/a-1', shas['feat/a-1']),
    rule.restoreCommand(bundle, 'origin', 'feat/b-2', shas['feat/b-2']),
  ]) assert.throws(() => restore(shallow, command), command);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
});

/** A second history of the default branch, under new commit ids, already in the remote's object store. */
function rewrittenMain(fx) {
  const next = g(fx.work, ['commit-tree', 'HEAD^{tree}', '-m', 'feat: ship #1 #2, history rewritten'], 30);
  g(fx.work, ['push', '-q', 'origin', `${next}:refs/tmp/rewritten`]);
  return next;
}

test('#856: the default branch rewritten after the backup stops the run', () => {
  const fx = oneEach();
  const before = remoteNames(fx);
  const next = rewrittenMain(fx);
  shimGit(fx, `if (has('bundle', 'verify')) { const r = spawnSync(REAL, args, { stdio: 'inherit' }); execFileSync(REAL, ['-C', ${JSON.stringify(fx.origin)}, 'update-ref', 'refs/heads/main', '${next}']); process.exit(r.status); }`);
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.out, /! stopped: main no longer contains [0-9a-f]{40}, the commit the backup builds on/);
  assert.deepStrictEqual(remoteNames(fx), before);
});

test('#856: the default branch rewritten between two groups keeps the second group', () => {
  const fx = changedBetweenGroups(wait('14d'));
  const next = rewrittenMain(fx);
  fs.writeFileSync(path.join(fx.origin, 'hooks', 'post-receive'), `#!/bin/sh\ngit update-ref refs/heads/main ${next}\n`, { mode: 0o755 });
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(Object.keys(section(r.out, 'deleted')).length, 25, r.out);
  assert.match(r.out, /! stopped: main no longer contains /);
  assert.strictEqual(remoteNames(fx).length, 2, 'main and the one branch of the second group');
});

test('#856: an ordinary new commit on the default branch during the run stops nothing', () => {
  const fx = changedBetweenGroups(wait('14d'));
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
});

test('#856: a failed check of the backed-up commit stops the run and is not read as a rewrite', () => {
  const fx = twoFinished();
  const main = shaOf(fx, 'main');
  shimGit(fx, `if (args[args.indexOf('--is-ancestor') + 1] === '${main}' && has('merge-base', '--is-ancestor')) { process.stderr.write('fatal: boom\\n'); process.exit(128); }`);
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.out, /! stopped: whether main still contains [0-9a-f]{40} could not be read \(fatal: boom\)/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

/* ---- #855: the wait is the repo's setting ---- */

const DESCRIPTOR = '.github/project.yml';
const wait = (value) => `${PROJECT_YML}branches:\n  prune-after: ${value}\n`;

/** Commit `text` (null = remove the file) as the descriptor on main and push it. */
function pushDescriptor(fx, text) {
  if (text === null) g(fx.work, ['rm', '-q', DESCRIPTOR]);
  else {
    fs.writeFileSync(path.join(fx.work, DESCRIPTOR), text);
    g(fx.work, ['add', DESCRIPTOR]);
  }
  g(fx.work, ['commit', '-q', '-m', 'chore: descriptor'], 0);
  g(fx.work, ['push', '-q', 'origin', 'main']);
}

/** The commit that would make `text` main's descriptor, sent to the remote but not onto main. */
function stagedDescriptor(fx, text) {
  const before = g(fx.work, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(fx.work, DESCRIPTOR), text);
  g(fx.work, ['add', DESCRIPTOR]);
  g(fx.work, ['commit', '-q', '-m', 'chore: descriptor'], 0);
  const sha = g(fx.work, ['rev-parse', 'HEAD']);
  g(fx.work, ['push', '-q', 'origin', `${sha}:refs/staged/descriptor`]);
  g(fx.work, ['reset', '-q', '--hard', before]);
  return sha;
}

/** `feat/a-1` closed just over `days` ago, `feat/b-2` just under — two shipped branches. */
function eitherSide(days) {
  const fx = twoFinished();
  issues(fx, { 1: closed(days + 0.01), 2: closed(days - 0.01) });
  return fx;
}

function edge(fx, args, days, source) {
  const dry = colab(fx, args);
  assert.strictEqual(dry.code, 0, dry.out + dry.err);
  assert.ok(dry.out.includes(`wait ${days} day(s) (${source})`), dry.out);
  assert.deepStrictEqual(Object.keys(section(dry.out, 'finished — would delete')), ['feat/a-1'], dry.out);
  assert.match(section(dry.out, 'kept')['feat/b-2'], new RegExp(`under ${days}$`));
  const done = apply(fx, args);
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.deepStrictEqual(remoteNames(fx), ['feat/b-2', 'main']);
}

test('#855: with prune-after and no flag, just over the wait is finished and just under is kept', () => {
  const fx = eitherSide(3);
  pushDescriptor(fx, wait('3d'));
  edge(fx, [], 3, 'branches.prune-after on main');
});

test('#855: a repo that states nothing waits 14 days', () => {
  edge(eitherSide(14), [], 14, 'the default: main states no branches.prune-after');
});

test('#855: no project.yml on the default branch is also 14 days', () => {
  const fx = eitherSide(14);
  pushDescriptor(fx, null);
  fs.mkdirSync(path.join(fx.work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, DESCRIPTOR), wait('1d')); // the checkout states one; it is not asked
  edge(fx, [], 14, 'the default: main states no branches.prune-after');
});

test('#855: --days has the same edge, and 1 is accepted', () => {
  edge(eitherSide(5), ['--days', '5'], 5, '--days');
  edge(eitherSide(1), ['--days', '1'], 1, '--days');
});

test('#855: --days wins over the key, longer or shorter', () => {
  for (const [key, days, finished10] of [['3d', '30', false], ['30d', '3', true]]) {
    const fx = twoFinished();
    issues(fx, { 1: closed(10), 2: closed(10) });
    pushDescriptor(fx, wait(key));
    const r = colab(fx, ['--days', days]);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.ok(r.out.includes(`wait ${days} day(s) (--days)`), r.out);
    assert.strictEqual(Object.keys(section(r.out, 'finished — would delete')).length, finished10 ? 2 : 0, r.out);
  }
});

test('#855: the key is read from the remote default branch, not from the checkout', () => {
  const fx = twoFinished();
  issues(fx, { 1: closed(10), 2: closed(10) });
  pushDescriptor(fx, wait('30d'));
  fs.writeFileSync(path.join(fx.work, DESCRIPTOR), wait('1d'));
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(section(r.out, 'kept')['feat/a-1'], /under 30$/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#855: --days 0 and a key that cannot be read are refused, and nothing is deleted', () => {
  const fx = twoFinished();
  for (const days of ['0', 'abc', '7.5', '-14', '3d']) {
    const r = apply(fx, [`--days=${days}`]);
    assert.strictEqual(r.code, 1, `${days}: ${r.out}${r.err}`);
    assert.match(r.err, /--days must be a whole number of at least 1/, days);
  }
  assert.deepStrictEqual(forgeCalls(fx), [], '--days is judged before anything is read');
  for (const text of [wait('0d'), wait('3'), wait('3w'), wait(''), `${PROJECT_YML}branches:\n  prune_after: 30d\n`, `${PROJECT_YML}prune-after: 30d\n`,
    `${PROJECT_YML}branches.prune-after: 30d\n`, `${PROJECT_YML}release: {prune-after: 30d}\n`]) {
    pushDescriptor(fx, text);
    for (const r of [colab(fx, []), apply(fx)]) {
      assert.strictEqual(r.code, 1, `${text}: ${r.out}${r.err}`);
      assert.match(r.err, /on the remote's main, line \d+: .*nothing is deleted/, text);
    }
    assert.deepStrictEqual(remoteNames(fx), BOTH, text);
    assert.ok(!fs.existsSync(fx.backup), text);
  }
  // the flag states the wait, so a broken key does not block it
  const r = apply(fx, ['--days', '14']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
});

test('#858: the key written without a colon stops the run, names the line, and deletes nothing', () => {
  const fx = twoFinished();
  issues(fx, { 1: closed(20), 2: closed(20) }); // past the 14-day default, so reading "not set" would delete
  const at = `${PROJECT_YML}`.split('\n').length;
  for (const line of ['prune-after = 30d', 'branches.prune-after 30d']) {
    pushDescriptor(fx, `${PROJECT_YML}${line}\n`);
    for (const r of [colab(fx, []), apply(fx)]) {
      assert.strictEqual(r.code, 1, `${line}: ${r.out}${r.err}`);
      assert.match(r.err, new RegExp(`on the remote's main, line ${at}: prune-after is read only .*nothing is deleted`), line);
    }
    assert.deepStrictEqual(remoteNames(fx), BOTH, line);
    assert.ok(!fs.existsSync(fx.backup), line);
  }
});

test('#855: a read of the key that fails stops the run', () => {
  const fx = twoFinished();
  const count = path.join(fx.root, 'shows');
  // the first read of the descriptor is for the protected names, the second for the wait
  shimGit(fx, `if (args.includes('show') && args.some((a) => a.endsWith(':.github/project.yml'))) {
    fs.appendFileSync(${JSON.stringify(count)}, 'x');
    if (fs.readFileSync(${JSON.stringify(count)}, 'utf8').length === 2) { process.stderr.write('fatal: boom\\n'); process.exit(128); }
  }`);
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /reading \.github\/project\.yml failed \(fatal: boom\)/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#855: a failed look for the file is not "no file": the run stops', () => {
  const fx = twoFinished();
  issues(fx, { 1: closed(20), 2: closed(20) });
  pushDescriptor(fx, wait('30d'));
  const count = path.join(fx.root, 'lstrees');
  // the first look for the descriptor is for the protected names, the second for the wait
  shimGit(fx, `if (args.includes('ls-tree') && args.some((a) => a.endsWith('.github/project.yml'))) {
    fs.appendFileSync(${JSON.stringify(count)}, 'x');
    if (fs.readFileSync(${JSON.stringify(count)}, 'utf8').length % 2 === 0) { process.stderr.write('fatal: boom\\n'); process.exit(128); }
  }`);
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /reading \.github\/project\.yml failed \(fatal: boom\)/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#855: a wait raised before the re-read keeps the branch', () => {
  const fx = twoFinished();
  const sha = stagedDescriptor(fx, wait('60d'));
  gh(fx, { meanwhile: [['-C', fx.origin, 'update-ref', 'refs/heads/main', sha]] });
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(section(r.out, 'kept at the second read')['feat/a-1'], /under 60$/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

/** 26 finished branches (two groups), and `text` becomes main's descriptor when the first group is deleted. */
function changedBetweenGroups(text) {
  const fx = fixture();
  finished(fx, 'feat/a-1', [1]);
  const copies = Array.from({ length: 25 }, (_, i) => `feat/c${String(i).padStart(2, '0')}-1`);
  g(fx.work, ['push', '-q', 'origin', ...copies.map((b) => `feat/a-1:refs/heads/${b}`)]);
  const sha = stagedDescriptor(fx, text);
  fs.writeFileSync(path.join(fx.origin, 'hooks', 'post-receive'), `#!/bin/sh\ngit update-ref refs/heads/main ${sha}\n`, { mode: 0o755 });
  return fx;
}

test('#855: a wait raised between two groups keeps the second group', () => {
  const fx = changedBetweenGroups(wait('60d'));
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(Object.keys(section(r.out, 'deleted')).length, 25, r.out);
  assert.match(Object.values(section(r.out, 'kept at the second read'))[0], /under 60$/);
  assert.strictEqual(remoteNames(fx).length, 2, 'main and the one branch of the second group');
});

test('#855: a key broken between two groups stops the run there', () => {
  const fx = changedBetweenGroups(wait('soon'));
  const r = apply(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.out, /! stopped: the re-read before deleting failed: .*"soon"/);
  assert.strictEqual(remoteNames(fx).length, 2, r.out);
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

/* ---- holders: a holder that is not seen must never read as no holder ---- */

const home = (fx, name, data) => fs.writeFileSync(path.join(fx.home, name), typeof data === 'string' ? data : JSON.stringify(data));
const stateOf = (fx, part) => home(fx, 'state.json', { version: 1, claims: {}, worktrees: {}, ...part });
const registered = (fx, ...clones) => home(fx, 'config.json', { repos: [fx.work, ...clones] });
const git = (cwd, ...args) => g(cwd, args);

/** A dry run: why `branch` is kept, or that it would be deleted. */
function verdictOf(fx, branch = 'feat/a-1', env = {}, where) {
  const r = colab(fx, [], env, where);
  assert.strictEqual(r.code, 0, r.out + r.err);
  return section(r.out, 'finished — would delete')[branch] ? 'would delete' : section(r.out, 'kept')[branch];
}

/** `--apply` stops with `message` and leaves every branch. */
function stops(fx, message, what, args = []) {
  const r = apply(fx, args);
  assert.strictEqual(r.code, 1, `${what}: ${r.out}${r.err}`);
  assert.match(r.err, message, what);
  assert.deepStrictEqual(remoteNames(fx), BOTH, what);
}

/** Another clone of the fixture's repository, with `branch` checked out. */
function otherClone(fx, name = 'clone2', { url = URL, branch = 'feat/a-1', rewrite = true } = {}) {
  const dir = path.join(fx.root, name);
  git(fx.root, 'clone', '-q', fx.origin, dir);
  git(dir, 'remote', 'set-url', 'origin', url);
  if (rewrite) git(dir, 'config', `url.${fx.origin}.insteadOf`, url);
  git(dir, 'checkout', '-q', branch);
  return dir;
}

/** A repository that is NOT the fixture's, with a branch of the same name checked out. */
function strangerRepo(fx) {
  const dir = path.join(fx.root, 'stranger');
  git(fx.root, 'init', '-q', '-b', 'feat/a-1', dir);
  git(dir, 'remote', 'add', 'origin', 'https://github.com/acme/other.git');
  firstCommit(dir);
  return dir;
}
const firstCommit = (dir) => git(dir, '-c', 'user.email=s@example.invalid', '-c', 'user.name=stranger', 'commit', '-q', '--allow-empty', '-m', 'chore: its own first commit');

function linkedWorktree(fx, branch = 'feat/a-1') {
  const w = path.join(fx.root, 'wt');
  git(fx.work, 'worktree', 'add', '-q', w, branch);
  return w;
}
const stopAtFirst = (w, args) => execFileSync(REAL_GIT, ['-c', 'sequence.editor=sed -i.bak 1s/pick/edit/', 'rebase', '-i', ...args], { cwd: w, stdio: 'pipe', env: { ...process.env, ...CLEAN_ENV } });

test('#848: a flag given empty is refused before anything is read — never the flag left off', () => {
  const fx = twoFinished();
  for (const args of [['--keep-file', ''], ['--keep-file='], ['--keep-file', ' '], ['--backup='], ['--backup', ''], ['--days='], ['--days', '']]) {
    const r = colab(fx, ['--apply', ...(/--backup/.test(args[0]) ? [] : ['--backup', fx.backup]), ...args]);
    assert.strictEqual(r.code, 1, `${args}: ${r.out}${r.err}`);
    assert.match(r.err, /given an empty value — nothing was read or deleted/, String(args));
  }
  for (const repo of [['--repo='], ['--repo', '']]) {
    const r = colab(fx, ['--apply', '--backup', fx.backup], {}, { repo });
    assert.strictEqual(r.code, 1, `${repo}: ${r.out}${r.err}`);
    assert.match(r.err, /--repo was given an empty value/);
  }
  for (const flag of ['--apply=false', '--apply=', '--apply=0', '--help=x']) {
    const r = colab(fx, [flag, '--backup', fx.backup]);
    assert.strictEqual(r.code, 1, `${flag}: ${r.out}${r.err}`);
    assert.match(r.err, /takes no value/, flag);
  }
  assert.deepStrictEqual(remoteNames(fx), BOTH);
  assert.deepStrictEqual(forgeCalls(fx), []);
});

test('#848 point 2: every spelling git prints protects its branch; a line that matches nothing is named', () => {
  const fx = twoFinished();
  const keepFile = path.join(fx.root, 'keep.txt');
  fs.writeFileSync(keepFile, 'remotes/origin/feat/a-1\nrefs/remotes/origin/feat/b-2\nfeat/typo-9\n');
  const r = colab(fx, ['--keep-file', keepFile]);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const kept = section(r.out, 'kept');
  assert.match(kept['feat/a-1'], /keep file/);
  assert.match(kept['feat/b-2'], /keep file/);
  assert.match(r.out, /! keep file: 1 line\(s\) match no remote branch, so they hold nothing: feat\/typo-9 \(line 3\)$/m);
  for (const line of ['refs/remotes/upstream/feat/a-1', 'refs/tags/feat/a-1']) {
    fs.writeFileSync(keepFile, `${line}\n`);
    stops(fx, /line 1 is not a branch of origin/, line, ['--keep-file', keepFile]);
  }
});

test('#848 point 2: a worktree stopped mid-rebase or mid-bisect holds its branch', () => {
  const rebasing = twoFinished();
  const w = linkedWorktree(rebasing);
  stopAtFirst(w, ['HEAD~2']);
  assert.match(verdictOf(rebasing), /rebase or bisect is stopped/);
  fs.rmSync(w, { recursive: true, force: true }); // the directory gone, git's record of it not
  assert.match(verdictOf(rebasing), /rebase or bisect is stopped/);

  const applying = twoFinished();
  const a = linkedWorktree(applying);
  const clashing = git(a, 'diff', '--name-only', 'HEAD~2', 'HEAD').split('\n')[0];
  git(applying.work, 'checkout', '-q', '-b', 'clash', 'feat/a-1~2');
  fs.writeFileSync(path.join(applying.work, clashing), 'other\n');
  git(applying.work, 'add', clashing);
  git(applying.work, 'commit', '-q', '-m', 'wip: clash');
  git(applying.work, 'checkout', '-q', 'main');
  assert.throws(() => git(a, 'rebase', '--apply', 'clash'));
  assert.match(verdictOf(applying), /rebase or bisect is stopped/);

  const bisecting = twoFinished();
  const b = linkedWorktree(bisecting);
  git(b, 'bisect', 'start', 'HEAD', 'HEAD~2');
  assert.strictEqual(git(b, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'the bisect detached it');
  assert.match(verdictOf(bisecting), /rebase or bisect is stopped/);

  // bisect started from a detached HEAD: it records the commit, not a name
  const detached = twoFinished();
  git(detached.work, 'checkout', '-q', '--detach', 'feat/a-1');
  git(detached.work, 'bisect', 'start', 'HEAD', 'HEAD~2');
  assert.match(verdictOf(detached), /detached worktree/);
});

test('#848 point 2: a branch that a stopped `rebase --update-refs` will move is held', () => {
  const fx = twoFinished();
  git(fx.work, 'branch', 'stacked', 'feat/a-1');
  const w = linkedWorktree(fx, 'stacked');
  commit({ work: w }, 'wip: on top', 1);
  stopAtFirst(w, ['--update-refs', 'HEAD~3']);
  assert.match(verdictOf(fx), /rebase or bisect is stopped/);
});

test('#848 point 2: a detached worktree at its tip holds the branch', () => {
  const fx = twoFinished();
  git(fx.work, 'worktree', 'add', '-q', '--detach', path.join(fx.root, 'det'), 'feat/a-1');
  assert.match(verdictOf(fx), /detached worktree/);
});

test('#848 point 2: a worktree on a differently named branch that tracks it holds it', () => {
  const fx = twoFinished();
  git(fx.work, 'worktree', 'add', '-q', '--track', '-b', 'mine', path.join(fx.root, 'wt'), 'origin/feat/a-1');
  assert.match(verdictOf(fx), /as the upstream of mine/);
});

test('#848 point 2: another clone is read — named by config, repos.txt, state or the current directory', () => {
  const byConfig = twoFinished();
  registered(byConfig, otherClone(byConfig));
  assert.match(verdictOf(byConfig), /clone2/);

  const byReposTxt = twoFinished();
  home(byReposTxt, 'repos.txt', `# fleet\nacme/audit-only-slug\n${otherClone(byReposTxt)}  # second clone\n`);
  assert.match(verdictOf(byReposTxt), /clone2/);

  // known only through a record that names some other branch: the clone's own git list holds this one
  const byState = twoFinished();
  const c = otherClone(byState);
  stateOf(byState, { worktrees: { x: { name: 'x', repo: c, branch: 'feat/elsewhere', path: c } } });
  assert.match(verdictOf(byState), /clone2/);

  const byCwd = twoFinished();
  const d = otherClone(byCwd);
  assert.match(verdictOf(byCwd, 'feat/a-1', {}, { cwd: d }), /clone2/);
});

test('#848 point 2: the same repository under another spelling, or cloned from a clone, is still it', () => {
  const ssh = twoFinished();
  // no rewrite back to this fixture: only the address itself says it is the same repository
  registered(ssh, otherClone(ssh, 'clone2', { url: 'git@github-work:acme/fixture.git', rewrite: false }));
  assert.match(verdictOf(ssh), /clone2/);

  const nested = twoFinished();
  const dir = path.join(nested.root, 'nested');
  git(nested.root, 'clone', '-q', nested.work, dir);
  git(dir, 'checkout', '-q', 'feat/a-1');
  registered(nested, dir);
  assert.match(verdictOf(nested), /nested/);

  // and a different repository with a branch of the same name holds nothing
  const other = twoFinished();
  registered(other, strangerRepo(other));
  assert.strictEqual(verdictOf(other), 'would delete');
});

test('#848 point 2: a record whose repository cannot be told holds', () => {
  const gone = twoFinished();
  stateOf(gone, { claims: { [`${gone.root}/nowhere#1`]: { issue: 1 } } });
  assert.match(verdictOf(gone), /claimed on this machine/);

  // a path gone from INSIDE another repository is not that repository's — only its .worktrees/ is
  const inside = twoFinished();
  const stranger = strangerRepo(inside);
  stateOf(inside, { claims: {
    [`${stranger}/old-clone#1`]: { issue: 1 },
    [`${stranger}/.worktrees/gone#2`]: { issue: 2 },
  } });
  assert.match(verdictOf(inside), /claimed on this machine/);
  assert.strictEqual(verdictOf(inside, 'feat/b-2'), 'would delete');
});

test('#848 point 2: a branch named by a claim record or a place-claim is held', () => {
  const claim = twoFinished();
  stateOf(claim, { claims: { [`${claim.work}#99`]: { issue: 99, branch: 'feat/a-1' } } });
  assert.match(verdictOf(claim), /a claim record names it/);

  const place = twoFinished();
  stateOf(place, { places: { [place.work]: { path: place.work, branch: 'feat/a-1' } } });
  assert.match(verdictOf(place), /place-claim/);
});

test('#848 point 2: git variables left by a hook do not turn every clone into this one', () => {
  const fx = twoFinished();
  registered(fx, otherClone(fx));
  assert.match(verdictOf(fx, 'feat/a-1', { GIT_DIR: path.join(fx.work, '.git') }), /clone2/);
});

test('#848: the output says which clones were read, and names what it could not read', () => {
  const fx = twoFinished();
  registered(fx, path.join(fx.root, 'unmounted'));
  const r = colab(fx, []);
  assert.match(r.out, /read, in the 1 clone\(s\) of this repository that colab knows: /);
  assert.match(r.out, /A clone colab does not know is not read/);
  assert.match(r.out, /! registered, but no git repository there, so no worktree was read: .*unmounted/);
  assert.match(r.out, /! this machine has no colab state file/);
});

test('#848 point 4: state, config, registry or a clone that cannot be read stops the run', () => {
  const badState = twoFinished();
  home(badState, 'state.json', '{nope');
  stops(badState, /colab's own state could not be read/, 'state');

  for (const config of ['{nope', { repos: 'not-a-list' }]) {
    const fx = twoFinished();
    home(fx, 'config.json', config);
    const r = apply(fx);
    assert.strictEqual(r.code, 1, r.out + r.err);
    assert.deepStrictEqual(remoteNames(fx), BOTH);
  }

  const registry = twoFinished();
  fs.mkdirSync(path.join(registry.home, 'repos.txt'));
  stops(registry, /repos\.txt could not be read/, 'repos.txt');

  const broken = twoFinished();
  const dir = path.join(broken.root, 'broken');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /nowhere/at/all\n');
  registered(broken, dir);
  stops(broken, /a git repository that git cannot read/, 'broken clone');

  if (process.getuid && process.getuid() !== 0) {
    const locked = twoFinished();
    linkedWorktree(locked, 'main~0');
    const root = path.join(locked.work, '.git', 'worktrees');
    fs.chmodSync(root, 0o000);
    try { stops(locked, /nothing was deleted/, 'unreadable .git/worktrees'); } finally { fs.chmodSync(root, 0o755); }
  }
});

test('#848 point 4: a partial clone, or listed commits that are not here, stops the run', () => {
  const partial = twoFinished();
  git(partial.work, 'config', 'remote.origin.promisor', 'true');
  stops(partial, /partial clone/, 'partial');

  const ghost = twoFinished();
  shimGit(ghost, `if (has('ls-remote', '--symref')) { const r = spawnSync(REAL, args, { encoding: 'utf8' }); process.stdout.write(r.stdout + '${'d'.repeat(40)}\\trefs/heads/feat/ghost-9\\n'); process.exit(0); }`);
  stops(ghost, /commits this clone does not have/, 'ghost');
});

test('#848: a remote that pushes somewhere else than it fetches from stops the run', () => {
  const fx = twoFinished();
  const other = path.join(fx.root, 'other.git');
  git(fx.root, 'init', '-q', '--bare', other);
  git(fx.work, 'remote', 'set-url', '--push', 'origin', other);
  stops(fx, /one and the same URL/, 'push url');
});

test('#848 point 6: each descriptor line that protects a branch — default branch, trunk, owner', () => {
  const descriptor = (fx, text, branch = 'main') => {
    git(fx.work, 'checkout', '-q', ...(branch === 'main' ? ['main'] : ['-B', branch, 'main']));
    fs.writeFileSync(path.join(fx.work, '.github', 'project.yml'), text);
    git(fx.work, 'commit', '-q', '-am', 'chore: descriptor');
    git(fx.work, 'push', '-q', 'origin', branch);
    git(fx.work, 'checkout', '-q', 'main');
  };
  const lineBranch = () => { const fx = fixture(); finished(fx, 'feat/line-3', [3]); return fx; };
  assert.strictEqual(verdictOf(lineBranch(), 'feat/line-3'), 'would delete', 'deletable until a descriptor names it');

  // on the default branch only: the checkout's copy does not name it
  const onDefault = lineBranch();
  descriptor(onDefault, `${PROJECT_YML}owner:\n  branch: feat/line-3\n`);
  fs.writeFileSync(path.join(onDefault.work, '.github', 'project.yml'), PROJECT_YML);
  assert.match(verdictOf(onDefault, 'feat/line-3'), /the owner's branch/);

  // on the trunk's own copy only
  const onTrunk = lineBranch();
  descriptor(onTrunk, 'tier: A\ntrunk: dev\n');
  descriptor(onTrunk, 'tier: A\ntrunk: dev\nintegration:\n  - feat/line-3\n', 'dev');
  assert.match(verdictOf(onTrunk, 'feat/line-3'), /integration line/);

  const trunkName = lineBranch();
  descriptor(trunkName, 'tier: B\ntrunk: feat/line-3\n');
  assert.match(verdictOf(trunkName, 'feat/line-3'), /the trunk/);
});

test('#848: a GH_HOST set for another server does not move the reads there', () => {
  const fx = twoFinished();
  gh(fx, { prs: [{ headRefName: 'feat/a-1', baseRefName: 'main' }] });
  assert.match(verdictOf(fx, 'feat/a-1', { GH_HOST: 'ghe.example.invalid' }), /pull request comes from/);
});

test('#848: branch settings that cannot be read stop the run — an unread upstream is not "no upstream"', () => {
  const fx = twoFinished();
  shimGit(fx, "if (args.includes('^branch\\\\..*\\\\.merge$')) process.exit(3);");
  stops(fx, /branch settings of .* could not be read/, 'branch settings');
});

/* ---- #848 rework round 2: the default for a local fact is "holds" or "stop" ---- */

const OLD = { url: 'https://github.com/old-owner/fixture.git', rewrite: false };
const asRoot = !!(process.getuid && process.getuid() === 0);
/** Run `fn` with `p` made unreadable, restoring it whatever happens. */
function locked(p, fn) {
  const mode = fs.statSync(p).mode;
  fs.chmodSync(p, 0);
  try { fn(); } finally { fs.chmodSync(p, mode); }
}
const truncateBundle = `if (has('bundle', 'create')) { spawnSync(REAL, args, { stdio: 'inherit' }); const f = args[args.indexOf('create') + 1]; fs.truncateSync(f, fs.statSync(f).size - 40); process.exit(0); }`;
const elsewhereRecord = (dir) => ({ worktrees: { x: { name: 'x', repo: dir, branch: 'feat/zz-9', path: dir } } });

test('#848 finding 1: a known clone that may not be read stops the run — registered, or only recorded', { skip: asRoot }, () => {
  for (const [what, arrange] of [['registered', (fx, d) => registered(fx, d)], ['recorded', (fx, d) => stateOf(fx, elsewhereRecord(d))]]) {
    const fx = twoFinished();
    const d = otherClone(fx);
    arrange(fx, d);
    locked(d, () => stops(fx, /clone2.* could not be read .*EACCES/, what));
  }
});

test('#848 finding 1: a damaged .git inside another repository stops the run — git answers for the outer one', () => {
  const fx = twoFinished();
  const d = path.join(strangerRepo(fx), 'c');
  fs.renameSync(otherClone(fx), d);
  fs.rmSync(path.join(d, '.git', 'HEAD'));
  registered(fx, d);
  stops(fx, /stranger\/c is a git repository that git cannot read/, 'damaged .git');
});

test('#848 finding 2: a clone still on the address from before a rename holds its branch and its claim', () => {
  const fx = twoFinished();
  const d = otherClone(fx, 'old', OLD);
  registered(fx, d);
  assert.match(verdictOf(fx), /checked out or recorded as a worktree .*old/);
  stateOf(fx, { claims: { [`${d}#2`]: { issue: 2 } } });
  assert.match(verdictOf(fx, 'feat/b-2'), /#2 is claimed on this machine/);
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 finding 3: an exported object directory does not let a damaged bundle verify', () => {
  for (const name of ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_OBJECT_DIRECTORY']) {
    const fx = twoFinished();
    shimGit(fx, truncateBundle);
    const r = colab(fx, ['--apply', '--backup', fx.backup], { [name]: path.join(fx.work, '.git', 'objects') });
    assert.strictEqual(r.code, 1, `${name}: ${r.out}${r.err}`);
    assert.match(r.err, /did not verify .*nothing was deleted/, name);
    assert.deepStrictEqual(remoteNames(fx), BOTH, name);
  }
});

test('#848 finding 4: a record whose path is there but is not the top of a repository holds', () => {
  const plain = twoFinished();
  const d = path.join(plain.root, 'plain');
  fs.mkdirSync(d);
  stateOf(plain, { claims: { [`${d}#1`]: { issue: 1 } } });
  assert.match(verdictOf(plain), /#1 is claimed on this machine/);

  const inside = twoFinished();
  const sub = path.join(strangerRepo(inside), 'sub');
  fs.mkdirSync(sub);
  stateOf(inside, { claims: { [`${sub}#1`]: { issue: 1 } } });
  assert.match(verdictOf(inside), /#1 is claimed on this machine/);
});

test('#848 finding 4: a clone whose remotes are empty or cannot be read counts as this repository', () => {
  const none = twoFinished();
  const d = strangerRepo(none);
  git(d, 'remote', 'remove', 'origin');
  registered(none, d);
  assert.match(verdictOf(none), /stranger/);

  const unreadable = twoFinished();
  registered(unreadable, strangerRepo(unreadable));
  shimGit(unreadable, "if (has('remote', '-v') && process.cwd().endsWith('stranger')) process.exit(3);");
  assert.match(verdictOf(unreadable), /stranger/);

  // and this repository's own remotes: unread, every known clone is taken for it
  const ours = twoFinished();
  registered(ours, strangerRepo(ours));
  shimGit(ours, "if (has('remote', '-v') && process.cwd().endsWith('work')) process.exit(3);");
  assert.match(verdictOf(ours), /stranger/);
});

test('#848 rule A: state or config that holds no object, or records of the wrong shape, stops the run', () => {
  for (const text of ['null', '[]', '"x"', '']) {
    for (const file of ['state.json', 'config.json']) {
      const fx = twoFinished();
      home(fx, file, text === '' ? ' ' : text);
      stops(fx, /colab's (own state|config) could not be read/, `${file} ${JSON.stringify(text)}`);
    }
  }
  for (const part of [{ claims: null }, { worktrees: 'x' }, { solo: [] }, { places: { p: null } }, { worktrees: { x: { repo: '/a', branch: 1 } } }]) {
    const fx = twoFinished();
    stateOf(fx, part);
    stops(fx, /is not a set of records/, JSON.stringify(part));
  }
  const nameless = twoFinished();
  stateOf(nameless, { claims: { [`${nameless.work}#x`]: { issue: 'x' } } });
  stops(nameless, /names no issue/, 'a claim with no number');
});

test('#848 rule A: a claim record with no readable issue field is read from its key', () => {
  const fx = twoFinished();
  stateOf(fx, { claims: { [`${fx.work}#1`]: {} } });
  assert.match(verdictOf(fx), /#1 is claimed on this machine/);
});

test('#848 rule A: a worktree git leaves out or lists with nothing on it stops the run', { skip: asRoot }, () => {
  const admin = (fx) => path.join(fx.work, '.git', 'worktrees', 'wt');
  const noGitdir = twoFinished();
  linkedWorktree(noGitdir);
  fs.rmSync(path.join(admin(noGitdir), 'gitdir'));
  stops(noGitdir, /so one could not be read/, 'gitdir missing');

  const lockedGitdir = twoFinished();
  linkedWorktree(lockedGitdir);
  locked(path.join(admin(lockedGitdir), 'gitdir'), () => stops(lockedGitdir, /so one could not be read/, 'gitdir unreadable'));

  const badHead = twoFinished();
  linkedWorktree(badHead);
  fs.writeFileSync(path.join(admin(badHead), 'HEAD'), '');
  stops(badHead, /does not say what the worktree .* has checked out/, 'HEAD empty');

  const silent = twoFinished();
  shimGit(silent, "if (has('worktree', 'list')) process.exit(0);");
  stops(silent, /so one could not be read/, 'an empty worktree list');

  // a stray FILE beside the worktree records is not a record
  const stray = twoFinished();
  linkedWorktree(stray);
  fs.writeFileSync(path.join(stray.work, '.git', 'worktrees', '.DS_Store'), 'x');
  assert.match(verdictOf(stray), /checked out/);
});

test('#848 rule A: a rebase or bisect file that is empty, unreadable or unexpected stops the run', { skip: asRoot }, () => {
  for (const [file, text] of [['BISECT_START', ''], ['rebase-merge/head-name', 'nonsense\n'], ['rebase-merge/orig-head', 'nonsense\n'], ['rebase-apply/head-name', '\n']]) {
    const fx = twoFinished();
    const at = path.join(fx.work, '.git', file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
    stops(fx, new RegExp(`${path.basename(file)} could not be read`), file);
  }
  const fx = twoFinished();
  const at = path.join(fx.work, '.git', 'BISECT_START');
  fs.writeFileSync(at, 'feat/a-1\n');
  locked(at, () => stops(fx, /BISECT_START could not be read .*EACCES/, 'unreadable'));
});

test('#848 rule A: a detached HEAD being rebased still holds the tip it started from', () => {
  for (const backend of ['-i', '--apply']) {
    const fx = twoFinished();
    const w = path.join(fx.root, 'det');
    git(fx.work, 'worktree', 'add', '-q', '--detach', w, 'feat/a-1');
    if (backend === '-i') stopAtFirst(w, ['HEAD~2']);
    else {
      const clashing = git(w, 'diff', '--name-only', 'HEAD~2', 'HEAD').split('\n')[0];
      git(fx.work, 'checkout', '-q', '-b', 'clash', 'feat/a-1~2');
      fs.writeFileSync(path.join(fx.work, clashing), 'other\n');
      git(fx.work, 'add', clashing);
      git(fx.work, 'commit', '-q', '-m', 'wip: clash');
      git(fx.work, 'checkout', '-q', 'main');
      assert.throws(() => git(w, 'rebase', '--apply', 'clash'));
    }
    assert.match(verdictOf(fx), /a detached worktree on this machine is at its tip/, backend);
  }
});

test('#848 rule A: a .git that names nothing, or a bare directory git cannot read, stops the run', () => {
  for (const [what, make] of [
    ['a link to nothing', (d) => fs.symlinkSync(path.join(d, 'gone'), path.join(d, '.git'))],
    ['a file without gitdir', (d) => fs.writeFileSync(path.join(d, '.git'), 'junk\n')],
    ['HEAD, objects and refs', (d) => { for (const f of ['HEAD', 'objects', 'refs']) fs.writeFileSync(path.join(d, f), 'junk\n'); }],
  ]) {
    const fx = twoFinished();
    const d = path.join(fx.root, 'odd');
    fs.mkdirSync(d);
    make(d);
    registered(fx, d);
    stops(fx, /odd is a git repository that git cannot read/, what);
  }
});

test('#848 rule A: a bare clone with worktrees, a .git file, and a folder inside a clone are read, not refused', () => {
  for (const layout of ['project.git', path.join('project', '.git')]) {
    const fx = twoFinished();
    const bare = path.join(fx.root, layout);
    git(fx.root, 'clone', '-q', '--bare', fx.origin, bare);
    git(bare, 'worktree', 'add', '-q', path.join(fx.root, 'from-bare'), 'feat/a-1');
    registered(fx, layout === 'project.git' ? bare : path.dirname(bare));
    assert.match(verdictOf(fx), /from-bare/, layout);
  }
  const fromFile = twoFinished();
  const d = path.join(fromFile.root, 'separate');
  git(fromFile.root, 'clone', '-q', '--separate-git-dir', path.join(fromFile.root, 'separate.git'), fromFile.origin, d);
  git(d, 'checkout', '-q', 'feat/a-1');
  registered(fromFile, d);
  assert.match(verdictOf(fromFile), /separate/);

  const inner = twoFinished();
  registered(inner, path.join(otherClone(inner), '.github'));
  assert.match(verdictOf(inner), /clone2/);
});

test('#848 rule A: a path that may not be looked up is not "not there" — descriptor and backup directory', { skip: asRoot }, () => {
  const yml = twoFinished();
  locked(path.join(yml.work, '.github', 'project.yml'), () => stops(yml, /project\.yml could not be read .*EACCES/, 'descriptor'));

  const backup = twoFinished();
  const shut = path.join(backup.root, 'shut');
  fs.mkdirSync(shut);
  locked(shut, () => {
    const r = colab(backup, ['--apply', '--backup', path.join(shut, 'deeper', 'still')]);
    assert.strictEqual(r.code, 1, r.out + r.err);
    assert.match(r.err, /could not be read .*EACCES/);
  });
  assert.deepStrictEqual(remoteNames(backup), BOTH);
});

test('#848 rule B: only two histories with no first commit in common make another repository', () => {
  // unrelated by history: skipped (and the proof that the next three are not skipped by name alone)
  const unrelated = twoFinished();
  registered(unrelated, strangerRepo(unrelated));
  assert.strictEqual(verdictOf(unrelated), 'would delete');

  const mirror = twoFinished();
  registered(mirror, otherClone(mirror, 'mirror', { url: 'https://mirror.example.invalid/team/renamed.git', rewrite: false }));
  assert.match(verdictOf(mirror), /mirror/);

  // no commit at all: its history proves nothing
  const unborn = twoFinished();
  const e = path.join(unborn.root, 'empty');
  git(unborn.root, 'init', '-q', '-b', 'feat/a-1', e);
  git(e, 'remote', 'add', 'origin', 'https://github.com/acme/other.git');
  registered(unborn, e);
  assert.match(verdictOf(unborn), /empty/);

  // shallow: the commit it was cut at looks like a first commit this repository does not start from
  const cut = twoFinished();
  const s = path.join(cut.root, 'shallow-old');
  git(cut.root, 'clone', '-q', '--depth', '1', '--branch', 'feat/a-1', `file://${cut.origin}`, s);
  git(s, 'remote', 'set-url', 'origin', OLD.url);
  registered(cut, s);
  assert.match(verdictOf(cut), /shallow-old/);
});

test('#848 rule B: a history that cannot be read stops the run', () => {
  for (const [what, body] of [
    ['shallow question', "if (has('rev-parse', '--is-shallow-repository') && process.cwd().endsWith('stranger')) process.exit(3);"],
    ['first commits', "if (has('rev-list', '--max-parents=0') && process.cwd().endsWith('stranger')) process.exit(3);"],
  ]) {
    const fx = twoFinished();
    registered(fx, strangerRepo(fx));
    shimGit(fx, body);
    stops(fx, /reading the history of .*stranger failed/, what);
  }
});

test('#848 rule C: no git variable of the caller reaches a git call of this command', () => {
  const fx = twoFinished();
  const names = g(fx.work, ['rev-parse', '--local-env-vars']).split('\n');
  const caller = Object.fromEntries([...names, 'GIT_NAMESPACE'].map((n) => [n, `/nowhere/${n}`]));
  Object.assign(caller, { GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: "'colab.marker=x'" });
  const log = path.join(fx.root, 'env.log');
  shimGit(fx, `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: Object.fromEntries(${JSON.stringify(Object.keys(caller))}.filter((n) => n in process.env).map((n) => [n, process.env[n]])) }) + '\\n');`);
  const r = colab(fx, ['--apply', '--backup', fx.backup], caller);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => !c.args.includes('--local-env-vars'));
  assert.ok(calls.length > 20, `${calls.length} calls`);
  for (const c of calls) {
    for (const [n, v] of Object.entries(c.env)) assert.notStrictEqual(v, caller[n], `${n} reached git ${c.args.join(' ')}`);
  }
});

test('#848 rule C: a variable list git does not give stops the run before anything is read', () => {
  for (const then of ['process.exit(0)', 'process.exit(3)']) {
    const fx = twoFinished();
    shimGit(fx, `if (has('--local-env-vars')) ${then};`);
    stops(fx, /did not list its repository variables/, then);
    assert.deepStrictEqual(forgeCalls(fx), []);
  }
});

test('#848 rule C: a replace ref or a graft of this clone does not make a branch look merged', () => {
  for (const how of ['replace', 'graft']) {
    const fx = twoFinished();
    git(fx.work, 'checkout', '-q', 'feat/a-1');
    commit(fx, 'wip: never shipped', 1);
    git(fx.work, 'push', '-q', 'origin', 'feat/a-1');
    git(fx.work, 'checkout', '-q', 'main');
    const [base, parent, tip] = ['main', 'main^', 'feat/a-1'].map((x) => git(fx.work, 'rev-parse', x));
    if (how === 'replace') git(fx.work, 'replace', '--graft', base, parent, tip);
    else fs.writeFileSync(path.join(fx.work, '.git', 'info', 'grafts'), `${base} ${parent} ${tip}\n`);
    const r = colab(fx, []);
    assert.match(section(r.out, 'for a person')['feat/a-1'] || '(absent)', /as new as the ship or newer/, `${how}: ${r.out}`);
  }
});

test('#848 rule C: the verify repository comes from no template and must show it is empty', () => {
  const template = twoFinished();
  const dir = path.join(template.root, 'template', 'objects', 'info');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'alternates'), `${path.join(template.work, '.git', 'objects')}\n`);
  const done = colab(template, ['--apply', '--backup', template.backup], { GIT_TEMPLATE_DIR: path.join(template.root, 'template') });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.deepStrictEqual(remoteNames(template), ['main']);

  // by any other route: the repository already sees the commits, so the read-back would prove nothing
  const seen = twoFinished();
  shimGit(seen, `if (has('init', '--bare')) { spawnSync(REAL, args, { stdio: 'inherit' }); fs.writeFileSync(args[args.length - 1] + '/objects/info/alternates', ${JSON.stringify(`${path.join(seen.work, '.git', 'objects')}\n`)}); process.exit(0); }`);
  stops(seen, /already sees these commits/, 'alternates in the new repository');
});

test('#848 rule A: a folder with no repository at or above it is proven empty — named, and holds nothing', () => {
  const fx = twoFinished();
  const d = path.join(fx.root, 'hollow');
  fs.mkdirSync(d);
  registered(fx, d);
  const r = colab(fx, []);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /! registered, but no git repository there, so no worktree was read: .*hollow$/m);
  assert.ok(section(r.out, 'finished — would delete')['feat/a-1']);
});

test('#848 rule A: a record with no repository holds; a clone reached twice is read once', () => {
  const bare = twoFinished();
  stateOf(bare, { worktrees: { x: { branch: 'feat/a-1' } }, places: { p: { branch: 'feat/b-2' } } });
  assert.match(verdictOf(bare), /\(a worktree record\)/);
  assert.match(verdictOf(bare, 'feat/b-2'), /place-claim/);

  const twice = twoFinished();
  const d = otherClone(twice);
  registered(twice, d, path.join(d, '.github'));
  assert.match(colab(twice, []).out, /read, in the 2 clone\(s\)/);
});

test('#848: no descriptor on the default branch or in the checkout stops the run', () => {
  const fx = twoFinished();
  git(fx.work, 'rm', '-q', '.github/project.yml');
  git(fx.work, 'commit', '-q', '-m', 'chore: drop the descriptor');
  git(fx.work, 'push', '-q', 'origin', 'main');
  stops(fx, /has no \.github\/project\.yml/, 'no descriptor');
});

test('#848 point 3: a list of name and commit that was changed or removed after it was written fails the verify', () => {
  for (const [what, edit, message] of [
    ['removed', 'fs.rmSync(f)', /the list could not be read/],
    ['a line short', "fs.writeFileSync(f, fs.readFileSync(f, 'utf8').trimEnd().split('\\n').slice(0, -1).join('\\n'))", /the list names 2 of 3 branches/],
    ['another commit', "fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^[0-9a-f]{40}/m, '0'.repeat(40)))", /the list does not name/],
    ['another default commit', "fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/at [0-9a-f]{40}/, 'at ' + '0'.repeat(40)))", /the list does not name the commit of main/],
    ['no mark', "fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\\tbundle$/m, ''))", /the list does not say where feat\/a-1 is held/],
    ['in neither: marked as on the default branch', "fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\\tbundle$/m, '\\tdefault'))", /feat\/a-1 at [0-9a-f]{40} is listed as on main and is not there/],
  ]) {
    const fx = twoFinished();
    // the second scratch repository is the one that reads the backup back
    shimGit(fx, `if (has('init', '--bare') && fs.existsSync(${JSON.stringify(fx.backup)})) { const names = fs.readdirSync(${JSON.stringify(fx.backup)}).filter((n) => n.endsWith('.refs.tsv')); for (const n of names) { const f = ${JSON.stringify(`${fx.backup}/`)} + n; ${edit}; } }`);
    stops(fx, message, what);
  }
});

test('#848: the scratch repositories are removed, whether the backup verifies or not', () => {
  for (const body of ['', truncateBundle]) {
    const fx = twoFinished();
    const tmp = path.join(fx.root, 'tmp');
    fs.mkdirSync(tmp);
    if (body) shimGit(fx, body);
    colab(fx, ['--apply', '--backup', fx.backup], { TMPDIR: tmp });
    assert.ok(fs.existsSync(fx.backup), 'the run reached the backup');
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('colab-prune-')), []);
  }
});

test('#848 point 3: a failing `bundle verify`, or a failing unpack, each stops on its own', () => {
  for (const [what, body, message] of [
    ['verify', "if (has('bundle', 'verify')) process.exit(1);", /did not verify \(git bundle verify/],
    ['unpack', "if (args[0] === 'fetch' && args.some((a) => a.endsWith('.bundle'))) process.exit(1);", /did not verify \(unpacking it/],
  ]) {
    const fx = twoFinished();
    shimGit(fx, body);
    stops(fx, message, what);
  }
});

test('#848 point 3: the backup goes to the resolved directory; a path that loops is not "not there"', () => {
  const linked = twoFinished();
  fs.mkdirSync(linked.backup);
  const link = path.join(linked.root, 'to-backup');
  fs.symlinkSync(linked.backup, link);
  const done = colab(linked, ['--apply', '--backup', link]);
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.ok(done.out.includes(`all 3 branches: ${linked.backup}${path.sep}`), done.out);

  const fx = twoFinished();
  const loop = path.join(fx.root, 'loop');
  fs.symlinkSync(loop, loop);
  const r = colab(fx, ['--apply', '--backup', path.join(loop, 'x')]);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /could not be read .*ELOOP/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 point 3: a bundle that is already there is never written over', () => {
  const fx = twoFinished();
  const io = require('./branch-prune-io');
  const list = { defaultBranch: 'main', heads: new Map([['main', shaOf(fx, 'main')], ['feat/b-2', shaOf(fx, 'feat/b-2')]]) };
  const iso = Date.prototype.toISOString;
  Date.prototype.toISOString = () => '2026-01-01T00:00:00.000Z';
  try {
    const { bundle } = io.writeBackup(fx.work, fx.backup, list, new Set());
    const first = fs.statSync(bundle).mtimeMs;
    const other = { defaultBranch: 'main', heads: new Map([['main', shaOf(fx, 'main')], ['other', shaOf(fx, 'feat/a-1')]]) };
    assert.throws(() => io.writeBackup(fx.work, fx.backup, other, new Set()), /already exists — pass --backup with another directory/);
    assert.strictEqual(fs.statSync(bundle).mtimeMs, first, 'the first bundle was not touched');
  } finally { Date.prototype.toISOString = iso; }
});

test('#848: a --repo that is no readable git repository stops the run', () => {
  const fx = twoFinished();
  const r = colab(fx, [], {}, { repo: ['--repo', path.join(fx.root, 'nowhere')] });
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /is not a git repo that can be read/);
});

test('#848 rule A: the command\'s own fetch prunes no worktree record before it is read', () => {
  const fx = twoFinished();
  linkedWorktree(fx);
  const admin = path.join(fx.work, '.git', 'worktrees', 'wt');
  fs.rmSync(path.join(admin, 'gitdir'));
  // what recent git does by default after a fetch, forced so that any run of it is seen
  for (const [k, v] of [['maintenance.autoDetach', 'false'], ['gc.autoDetach', 'false'], ['maintenance.gc.enabled', 'false'],
    ['maintenance.worktree-prune.enabled', 'true'], ['maintenance.worktree-prune.auto', '-1']]) git(fx.work, 'config', k, v);
  stops(fx, /so one could not be read/, 'auto maintenance');
  assert.ok(fs.existsSync(admin), 'the record is still there');
});

/* ---- every path this command turns into a repository: it stops or holds, never skips ---- */

/** A bare clone with `feat/a-1` checked out in a linked worktree that colab has no record of. */
function bareWithWorktree(fx, name = 'project.git') {
  const bare = path.join(fx.root, name);
  git(fx.root, 'clone', '-q', '--bare', fx.origin, bare);
  git(bare, 'worktree', 'add', '-q', path.join(fx.root, 'from-bare'), 'feat/a-1');
  return bare;
}
const KNOWN_BY = [['registered', (fx, d) => registered(fx, d)], ['recorded', (fx, d) => stateOf(fx, elsewhereRecord(d))]];
const drop = (p) => fs.rmSync(p, { recursive: true, force: true });

test('#848 audit: a bare clone that lost any part of itself is still a repository, and stops the run', () => {
  const losses = [['HEAD'], ['refs'], ['objects'], ['HEAD', 'refs'], ['HEAD', 'objects'], ['HEAD', 'refs', 'objects']];
  for (const gone of losses) {
    for (const [what, arrange] of KNOWN_BY) {
      const fx = twoFinished();
      const bare = bareWithWorktree(fx);
      arrange(fx, bare);
      for (const f of gone) drop(path.join(bare, f));
      stops(fx, /project\.git is a git repository that git cannot read/, `${what}, without ${gone.join(' and ')}`);
    }
  }
});

/** A clone of another repository inside the checkout `work`, whose `.git` git cannot use. */
function innerClone(fx) {
  const c = path.join(fx.work, 'c');
  git(fx.root, 'init', '-q', '-b', 'main', c);
  firstCommit(c);
  git(c, 'remote', 'add', 'origin', 'https://github.com/acme/other.git');
  fs.mkdirSync(path.join(c, 'sub'));
  return c;
}

test('#848 audit: --repo and the current directory never fall through to the repository around them', () => {
  const link = (fx, c) => { const l = path.join(fx.root, 'link'); fs.symlinkSync(path.join(c, 'sub'), l); return l; };
  const forms = [
    ['--repo', (fx, c) => ({ repo: ['--repo', c], cwd: fx.root })],
    ['--repo, a folder in it', (fx, c) => ({ repo: ['--repo', path.join(c, 'sub')], cwd: fx.root })],
    ['--repo, a link into it', (fx, c) => ({ repo: ['--repo', link(fx, c)], cwd: fx.root })],
    ['--repo, `..` after a link', (fx, c) => ({ repo: ['--repo', `${link(fx, c)}${path.sep}..`], cwd: fx.root })],
    ['the current directory', (fx, c) => ({ repo: [], cwd: c })],
  ];
  for (const [what, where] of forms) {
    const fx = twoFinished();
    const c = innerClone(fx);
    fs.rmSync(path.join(c, '.git', 'HEAD'));
    const r = colab(fx, ['--apply', '--backup', fx.backup], {}, where(fx, c));
    assert.strictEqual(r.code, 1, `${what}: ${r.out}${r.err}`);
    assert.match(r.err, /work\/c is a git repository that git cannot read/, what);
    assert.deepStrictEqual(remoteNames(fx), BOTH, what);
  }
});

test('#848 audit: --repo on a .git that may not be read stops too', { skip: asRoot }, () => {
  const fx = twoFinished();
  const c = innerClone(fx);
  locked(path.join(c, '.git'), () => {
    const r = colab(fx, ['--apply', '--backup', fx.backup], {}, { repo: ['--repo', c], cwd: fx.root });
    assert.strictEqual(r.code, 1, r.out + r.err);
    assert.match(r.err, /could not be read .*EACCES|work\/c is a git repository that git cannot read/);
  });
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 audit: a registry entry that links into a damaged clone, or nowhere, is not skipped', () => {
  const into = twoFinished();
  const d = path.join(strangerRepo(into), 'c');
  fs.renameSync(otherClone(into), d);
  fs.mkdirSync(path.join(d, 'sub'));
  fs.rmSync(path.join(d, '.git', 'HEAD'));
  fs.symlinkSync(path.join(d, 'sub'), path.join(into.root, 'link'));
  registered(into, path.join(into.root, 'link'));
  stops(into, /stranger\/c is a git repository that git cannot read/, 'a link into a damaged clone');

  for (const [what, entry] of [['the link itself', 'gone-link'], ['a path under it', path.join('gone-link', 'clone')]]) {
    const fx = twoFinished();
    fs.symlinkSync(path.join(fx.root, 'unmounted'), path.join(fx.root, 'gone-link'));
    registered(fx, path.join(fx.root, entry));
    stops(fx, /gone-link could not be read \(it is a link that leads nowhere\)/, what);
  }

  const trace = twoFinished();
  const bare = bareWithWorktree(trace);
  drop(path.join(bare, 'HEAD'));
  fs.renameSync(path.join(bare, 'objects'), path.join(trace.root, 'objects-elsewhere'));
  fs.symlinkSync(path.join(trace.root, 'unmounted'), path.join(bare, 'objects'));
  drop(path.join(bare, 'config'));
  drop(path.join(bare, 'worktrees'));
  drop(path.join(bare, 'packed-refs'));
  registered(trace, bare);
  stops(trace, /project\.git is a git repository that git cannot read/, 'a part that is a link to nothing');
});

test('#848 audit: a registry entry that is not a full path stops the run — it means a different place from each directory', () => {
  for (const [what, arrange] of [
    ['config', (fx) => registered(fx, 'some/where/else')],
    ['repos.txt', (fx) => home(fx, 'repos.txt', './clone2\n')],
  ]) {
    const fx = twoFinished();
    arrange(fx);
    stops(fx, /is not a full path/, what);
  }
});

test('#848 audit: the backup is not written into a damaged repository, or through a link to nothing', () => {
  const fx = twoFinished();
  const bare = bareWithWorktree(fx, 'other.git');
  git(bare, 'worktree', 'remove', '--force', path.join(fx.root, 'from-bare'));
  drop(path.join(bare, 'HEAD'));
  const dir = path.join(bare, 'backups');
  const r = colab(fx, ['--apply', '--backup', dir]);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /is inside a git repository/);
  assert.ok(!fs.existsSync(dir));

  fs.symlinkSync(path.join(fx.root, 'unmounted'), path.join(fx.root, 'gone-link'));
  const l = colab(fx, ['--apply', '--backup', path.join(fx.root, 'gone-link')]);
  assert.strictEqual(l.code, 1, l.out + l.err);
  assert.match(l.err, /leads nowhere/);
  assert.deepStrictEqual(forgeCalls(fx), [], 'refused before anything was asked');
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 audit: a checkout that stops being a repository mid-run is not replaced by the one around it', () => {
  const fx = twoFinished();
  // the folder around the checkout is itself a clone of the same remote
  git(fx.root, 'init', '-q', '-b', 'main');
  git(fx.root, 'remote', 'add', 'origin', URL);
  git(fx.root, 'config', `url.${fx.origin}.insteadOf`, URL);
  const backup = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'colab-prune-backup-')));
  TMP.push(backup);
  shimGit(fx, `if (has('bundle', 'verify')) fs.rmSync(${JSON.stringify(path.join(fx.work, '.git'))}, { recursive: true, force: true });`);
  const r = colab(fx, ['--apply', '--backup', backup]);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.out, /! stopped: .*is no longer the repository this run started on/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848 audit: one name of a git directory, or a `config/` folder, does not make a repository', () => {
  const lone = twoFinished();
  const d = path.join(lone.root, 'hollow');
  fs.mkdirSync(path.join(d, 'refs'), { recursive: true });
  fs.mkdirSync(path.join(d, 'config'));
  registered(lone, d);
  const r = colab(lone, []);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /! registered, but no git repository there, so no worktree was read: .*hollow$/m);

  const inner = twoFinished();
  const clone = otherClone(inner);
  for (const f of ['src/objects', 'src/config']) fs.mkdirSync(path.join(clone, f), { recursive: true });
  registered(inner, path.join(clone, 'src'));
  assert.match(verdictOf(inner), /clone2/);
});

test('#848 audit: a clone whose settings point its checkout somewhere else stops the run', () => {
  const fx = twoFinished();
  const d = path.join(fx.root, 'separate');
  git(fx.root, 'clone', '-q', '--separate-git-dir', path.join(fx.root, 'separate.git'), fx.origin, d);
  git(d, 'config', 'core.worktree', otherClone(fx));
  const r = colab(fx, ['--apply', '--backup', fx.backup], {}, { repo: ['--repo', d], cwd: fx.root });
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /are not one repository by what is on disk/);
  assert.deepStrictEqual(remoteNames(fx), BOTH);
});

test('#848: the list of git variables is asked for with none of them set', () => {
  const fx = twoFinished();
  // stands in for git 2.39, which refuses the call itself over GIT_INTERNAL_SUPER_PREFIX
  shimGit(fx, `if (has('rev-parse', '--local-env-vars') && Object.keys(process.env).some((k) => k.startsWith('GIT_'))) process.exit(128);`);
  const r = colab(fx, [], { GIT_INTERNAL_SUPER_PREFIX: 'x/' });
  assert.strictEqual(r.code, 0, r.out + r.err);
});

const foldsCase = (() => { try { return fs.statSync(__filename.toUpperCase()).isFile(); } catch (_) { return false; } })();

test('#848: a clone registered in another letter case is read, not refused', { skip: !foldsCase }, () => {
  const fx = twoFinished();
  const d = otherClone(fx);
  registered(fx, path.join(path.dirname(d), path.basename(d).toUpperCase()));
  assert.match(verdictOf(fx), /clone2/);
});

/* ---- #851: names and paths are read the way the disk reads them ---- */

test('#851: a worktree whose branch is typed in another letter case still holds it', () => {
  // A disk that ignores case lets `git checkout feat/A-1` take feat/a-1, and git reports the typed name.
  const fx = twoFinished();
  git(linkedWorktree(fx), 'symbolic-ref', 'HEAD', 'refs/heads/feat/A-1');
  assert.match(verdictOf(fx), /checked out or recorded as a worktree/);
  const r = apply(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['feat/a-1', 'main']);

  // and its upstream, which git's branch settings spell as first written
  const tracking = twoFinished();
  const w = path.join(tracking.root, 'wt');
  git(tracking.work, 'worktree', 'add', '-q', '--track', '-b', 'mine', w, 'origin/feat/a-1');
  git(w, 'symbolic-ref', 'HEAD', 'refs/heads/Mine');
  assert.match(verdictOf(tracking), /as the upstream of mine/);
});

test('#851: a path with `..` after a link is read where the disk takes it, not as text', () => {
  // `link/../clone2` is root/deep/clone2 on disk, and root/clone2 as text.
  for (const [what, arrange] of [
    ['config.json', (fx, p) => registered(fx, p)],
    ['config.json, from ~', (fx) => registered(fx, '~/link/../clone2')],
    ['repos.txt', (fx, p) => home(fx, 'repos.txt', `${p}\n`)],
    ['a record', (fx, p) => stateOf(fx, { worktrees: { x: { name: 'x', repo: p, branch: 'feat/elsewhere', path: p } } })],
  ]) {
    const fx = twoFinished();
    const into = path.join(fx.root, 'deep', 'er');
    fs.mkdirSync(into, { recursive: true });
    otherClone(fx, path.join('deep', 'clone2'));
    fs.symlinkSync(into, path.join(fx.root, 'link'));
    arrange(fx, [fx.root, 'link', '..', 'clone2'].join(path.sep)); // `path.join` would collapse it
    assert.match(verdictOf(fx, 'feat/a-1', { HOME: fx.root }), /deep\/clone2/, what);
  }

  // nothing at the end of it: named, as any registered path that is gone
  const gone = twoFinished();
  fs.mkdirSync(path.join(gone.root, 'deep', 'er'), { recursive: true });
  fs.symlinkSync(path.join(gone.root, 'deep', 'er'), path.join(gone.root, 'link'));
  registered(gone, [gone.root, 'link', '..', 'unmounted'].join(path.sep));
  assert.match(colab(gone, []).out, /! registered, but no git repository there, so no worktree was read: .*unmounted/);
});

test('#851: a two-part relative line in repos.txt is named as not read, never skipped in silence', () => {
  const fx = twoFinished();
  home(fx, 'repos.txt', 'folder/clone\nacme/audit-only-slug  # for the audit\n');
  const r = colab(fx, []);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /^! repos\.txt line\(s\) of the form owner\/name .*, so no worktree was read for: folder\/clone, acme\/audit-only-slug — /m);
  assert.ok(section(r.out, 'finished — would delete')['feat/a-1']);

  home(fx, 'repos.txt', `${fx.work}\n`);
  assert.doesNotMatch(colab(fx, []).out, /owner\/name/);
});

test('#851: a plain folder that only looks like a git directory stops the run, and is told apart', () => {
  for (const parts of [['config', 'worktrees'], ['objects', 'refs']]) {
    const fx = twoFinished();
    const d = path.join(fx.root, 'plain');
    fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
    for (const name of parts) {
      if (name === 'config') fs.writeFileSync(path.join(d, name), '[section]\n');
      else fs.mkdirSync(path.join(d, name));
    }
    for (const entry of [d, path.join(d, 'sub')]) {
      registered(fx, entry);
      stops(fx, new RegExp(`plain is a git repository that git cannot read, or a folder that only looks like one: it holds \`${parts[0]}\` and \`${parts[1]}\`.*rename`), parts.join(' + '));
    }
    fs.renameSync(path.join(d, parts[0]), path.join(d, 'renamed'));
    assert.strictEqual(colab(fx, []).code, 0, 'the run goes on once a name is changed');
  }
});

// macOS shows the data volume twice: Node keeps this spelling of a path, and git answers without it.
const DATA = '/System/Volumes/Data';
const hasDataVolume = (() => { try { return fs.statSync(`${DATA}/private`).ino === fs.statSync('/private').ino; } catch (_) { return false; } })();

test('#851: a clone reached through /System/Volumes/Data is that clone, not an unreadable one', { skip: !hasDataVolume }, () => {
  for (const arrange of [
    (fx, d) => registered(fx, d),
    (fx, d) => stateOf(fx, { worktrees: { x: { name: 'x', repo: d, branch: 'feat/elsewhere', path: d } } }),
  ]) {
    const fx = twoFinished();
    arrange(fx, DATA + otherClone(fx));
    assert.match(verdictOf(fx), /clone2/);
  }
  // and the clone the run is started on
  const fx = twoFinished();
  const r = colab(fx, ['--apply', '--backup', fx.backup], {}, { cwd: DATA + fx.work, repo: [] });
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(remoteNames(fx), ['main']);
});
