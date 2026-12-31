'use strict';
/**
 * Tests for `colab release finalize` (#339) — the measuring and writing half, end to end.
 *
 * Real CLI, real repo with a real bare `origin` on disk (no network), private COLAB_HOME. Candidates
 * are cut by the REAL `colab release cut` (so the annotated-tag contract finalize reads is the one cut
 * writes), back-dated through GIT_COMMITTER_DATE. `gh` is a small node stub holding tracker state in
 * a JSON file — issues, comments, labels, blocked_by edges and two run lists (by commit, and trunk
 * since a date) — so a test can assert what finalize opened, posted and closed, not only what it said.
 *
 * Run: `node --test tools/lib/*.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const releaseFinalize = require('./release-finalize');
const migrationGrant = require('./migration-grant');
const labels = require('./labels');
const decisionRecord = require('./decision-record');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');
const DAY = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const AUTO_YML = 'trunk: main\nexposure: released\nproduction: null\ndeploy: none\nstack: node\n';
const HUMAN_YML = 'trunk: main\nexposure: released\nproduction: https://example.invalid\ndeploy: tag\nstack: node\n';

const GH_STUB = `#!/usr/bin/env node
const fs = require('fs');
const file = process.env.GH_STUB_STATE;
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
const a = process.argv.slice(2);
const save = () => fs.writeFileSync(file, JSON.stringify(st, null, 2));
const out = (v) => { process.stdout.write(typeof v === 'string' ? v + '\\n' : JSON.stringify(v)); process.exit(0); };
const flag = (n) => { const i = a.indexOf(n); return i === -1 ? null : a[i + 1]; };
st.calls.push(a.join(' ')); save();
if (a[0] === '--version') out('gh version 0.0.0 (fixture)');
if (a[0] === 'auth' && a[1] === 'status') process.exit(0);
if (a[0] === 'run' && a[1] === 'list') out(a.includes('--created') ? ((st.runsSinceByBranch || {})[flag('--branch')] || st.runsSince) : st.runsAtCommit);
if (a[0] === 'run' && a[1] === 'view' && st.jobs && st.jobs[a[2]]) out(a.includes('-q') ? String(st.jobs[a[2]].length) : { jobs: st.jobs[a[2]] });
if (a[0] === 'issue' && a[1] === 'list') out(st.issues);
if (a[0] === 'issue' && a[1] === 'create') {
  const number = st.next++;
  st.issues.push({ number, title: flag('--title'), body: flag('--body'), state: 'OPEN', stateReason: null, labels: [], createdAt: new Date().toISOString(), url: 'https://github.com/o/r/issues/' + number, comments: [] });
  save(); out('https://github.com/o/r/issues/' + number);
}
const issue = () => st.issues.find((i) => i.number === Number(a[2]));
if (a[0] === 'issue' && a[1] === 'view') out(issue());
if (a[0] === 'issue' && a[1] === 'comment') { issue().comments.push({ body: flag('--body') }); save(); out(''); }
if (a[0] === 'issue' && a[1] === 'close') { issue().state = 'CLOSED'; save(); out(''); }
const m = a[0] === 'api' ? /issues\\/([0-9]+)\\/dependencies\\/blocked_by$/.exec(a[1] || '') : null;
if (m) out(st.edges[m[1]] || []);
// #803: the Release page finalize publishes itself. view answers from the release log; create
// records the tag (and whether it was marked latest), and can be told to fail or to race.
if (a[0] === 'release' && a[1] === 'view') {
  if ((st.releases || {})[a[2]]) out({ tagName: a[2] });
  process.stderr.write('release not found\\n'); process.exit(1);
}
if (a[0] === 'release' && a[1] === 'create') {
  if (st.releaseCreateFails) { process.stderr.write(st.releaseCreateFails + '\\n'); process.exit(1); }
  if (st.releaseCreateRaced) { process.stderr.write('HTTP 422: Validation Failed (Release.tag_name already exists)\\n'); process.exit(1); }
  st.releases = st.releases || {};
  st.releases[a[2]] = { latest: a.includes('--latest'), prerelease: a.includes('--prerelease') };
  save(); out('');
}
process.stderr.write('fixture gh: refusing ' + a.join(' ') + '\\n');
process.exit(1);
`;

function fixture(projectYml = AUTO_YML, lastFinal = 'v1.2.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-release-finalize-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  const g = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'release finalize test');
  g('config', 'core.hooksPath', path.join(root, '.nohooks'));
  g('remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), projectYml);
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  g('tag', '-a', lastFinal, '-m', lastFinal);
  g('push', '-q', 'origin', 'main', '--tags');

  const stateFile = path.join(root, 'gh-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ next: 100, issues: [], edges: {}, runsAtCommit: [], runsSince: [], calls: [], releases: {} }));
  fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  const fx = { root, origin, work, home, bin, g, stateFile };
  commit(fx, 'fix.txt', 'fix: a bug');
  return fx;
}

const readState = (fx) => JSON.parse(fs.readFileSync(fx.stateFile, 'utf8'));
const writeState = (fx, fn) => { const s = readState(fx); fn(s); fs.writeFileSync(fx.stateFile, JSON.stringify(s, null, 2)); };

/** Commit + push, and mark the new head green in the by-commit run list. */
function commit(fx, file, subject) {
  fs.writeFileSync(path.join(fx.work, file), `${subject}\n`);
  fx.g('add', '-A');
  fx.g('commit', '-q', '-m', subject);
  fx.g('push', '-q', 'origin', 'main');
  const sha = fx.g('rev-parse', 'HEAD');
  writeState(fx, (s) => {
    s.runsAtCommit.push({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 1 });
  });
  return sha;
}

function colab(fx, args, { env = {}, json = true } = {}) {
  const r = spawnSync('node', [COLAB, 'release', ...args, '--repo', fx.work, ...(json ? ['--json'] : [])], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-release-finalize-test', GH_STUB_STATE: fx.stateFile, COLAB_HUMAN: '', ...env },
  });
  let body = null;
  try { body = JSON.parse(r.stdout); } catch (_) { /* a UserError prints no JSON */ }
  return { code: r.status, body, out: r.stdout || '', err: r.stderr || '' };
}

function cutCandidate(fx, daysAgo) {
  const r = colab(fx, ['cut'], { env: daysAgo ? { GIT_COMMITTER_DATE: ago(daysAgo) } : {} });
  assert.strictEqual(r.code, 0, r.out + r.err);
  return r.body.tag;
}

const finalize = (fx, args = [], opts) => colab(fx, ['finalize', ...args], opts);

/** Where a release channel branch (#445) points on origin, or null when it does not exist. */
function originBranch(fx, name) {
  const out = execFileSync('git', ['ls-remote', '--heads', fx.origin, `refs/heads/${name}`], { encoding: 'utf8' }).trim();
  return out ? out.split('\t')[0] : null;
}

function originTags(fx) {
  const out = execFileSync('git', ['ls-remote', '--tags', fx.origin], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => l.split('\t')[1].replace(/^refs\/tags\//, '')).filter((t) => !t.endsWith('^{}')).sort();
}

const tracking = (fx) => readState(fx).issues.filter((i) => /<!-- colab:release version=/.test(i.body));
function ageTracking(fx, days) { writeState(fx, (s) => { for (const i of s.issues) i.createdAt = ago(days); }); }

// ---- the automatic-final row ------------------------------------------------------------------

test('auto row: --dry writes nothing; a run opens ONE tracking issue and tests; a clean period tags the final and closes it', () => {
  const fx = fixture();
  const rc = cutCandidate(fx, 5);
  assert.strictEqual(rc, 'v1.2.1-rc.1');
  const rcSha = fx.g('rev-parse', `${rc}^{commit}`);

  const dry = finalize(fx, ['--dry']);
  assert.strictEqual(dry.code, 1, dry.out + dry.err);
  assert.strictEqual(dry.body.state, 'testing', 'the issue would open now, so the period starts now');
  assert.deepStrictEqual(tracking(fx), [], '--dry opens nothing');

  const first = finalize(fx);
  assert.strictEqual(first.body.state, 'testing', first.out + first.err);
  assert.strictEqual(first.body.tracking.created, true);
  const again = finalize(fx);
  assert.strictEqual(again.body.tracking.created, false);
  let issues = tracking(fx);
  assert.strictEqual(issues.length, 1, 'a re-run never opens a second tracking issue');
  assert.strictEqual(issues[0].title, 'release: v1.2.1');
  assert.strictEqual(issues[0].body.split('\n')[0], '<!-- colab:release version=v1.2.1 -->');
  assert.strictEqual(issues[0].comments.filter((c) => c.body.includes('candidate=v1.2.1-rc.1')).length, 1, 'the candidate event is posted once');

  ageTracking(fx, 4);
  const done = finalize(fx);
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.strictEqual(done.body.tagged, true);
  assert.ok(originTags(fx).includes('v1.2.1'));
  fx.g('fetch', '-q', '--tags', 'origin');
  assert.strictEqual(fx.g('cat-file', '-t', 'v1.2.1'), 'tag', 'the final is annotated');
  assert.strictEqual(fx.g('rev-parse', 'v1.2.1^{commit}'), rcSha, 'the final names the candidate commit');
  // #445: the final moves the `stable` channel to its commit.
  assert.strictEqual(done.body.channel.action, 'create', JSON.stringify(done.body.channel));
  assert.strictEqual(originBranch(fx, 'stable'), rcSha);
  issues = tracking(fx);
  assert.strictEqual(issues[0].state, 'CLOSED');

  const after = finalize(fx);
  assert.strictEqual(after.body.state, 'already-final');
  assert.strictEqual(tracking(fx).length, 1);
  assert.strictEqual(after.body.channel.action, 'noop', 'stable is already there');

  // A run that died between the tag push and the channel move: already-final repairs stable.
  execFileSync('git', ['push', '-q', 'origin', '--delete', 'stable'], { cwd: fx.work, env: { ...process.env, COLAB_HUMAN: '1' } });
  const repaired = finalize(fx);
  assert.strictEqual(repaired.body.state, 'already-final');
  assert.strictEqual(repaired.body.channel.action, 'create');
  assert.strictEqual(originBranch(fx, 'stable'), rcSha);
});

test('#575: an issue that only MENTIONS the marker is never adopted — finalize opens the real record, and --json names its title', () => {
  const fx = fixture();
  cutCandidate(fx, 5);
  const mention = 'The tracking lookup should match a body that starts <!-- colab:release version=v1.2.1 --> only.';
  writeState(fx, (s) => {
    // Closed and about releases — the exact shape #575 measured being adopted, then refused as "closed".
    s.issues.push({ number: 7, title: 'fix(release): lookup matches mentions', body: mention, state: 'CLOSED', stateReason: 'COMPLETED', labels: [], createdAt: ago(10), url: 'https://github.com/o/r/issues/7', comments: [] });
    // Open too, so it would also have counted as a second "open tracking issue".
    s.issues.push({ number: 8, title: 'docs: release rung', body: `Intro.\n\n<!-- colab:release version=v1.2.1 -->`, state: 'OPEN', stateReason: null, labels: [], createdAt: ago(10), url: 'https://github.com/o/r/issues/8', comments: [] });
  });

  const dry = finalize(fx, ['--dry']);
  assert.strictEqual(dry.body.state, 'testing', dry.out + dry.err);
  const check = dry.body.checks.find((c) => c.condition === 'tracking-issue');
  assert.ok(check && check.ok, JSON.stringify(dry.body.checks));
  assert.match(check.detail, /^none yet/, 'neither mention is the record');
  assert.strictEqual(dry.body.tracking.number, null);

  const first = finalize(fx);
  assert.strictEqual(first.body.state, 'testing', first.out + first.err);
  assert.strictEqual(first.body.tracking.created, true);
  assert.ok(first.body.tracking.number >= 100, 'a NEW issue, not #7 or #8');
  assert.strictEqual(first.body.tracking.title, 'release: v1.2.1');
  const st = readState(fx);
  assert.strictEqual(st.issues.find((i) => i.number === 7).state, 'CLOSED', 'the mention is left alone');
  assert.deepStrictEqual(st.issues.find((i) => i.number === 8).comments, [], 'nothing is posted on a mention');

  const again = finalize(fx);
  assert.strictEqual(again.body.tracking.number, first.body.tracking.number, 'the record is found again');
  assert.strictEqual(again.body.tracking.title, 'release: v1.2.1', 'the matched issue\'s own title');
  assert.match(again.body.checks.find((c) => c.condition === 'tracking-issue').detail, /"release: v1\.2\.1"/);
});

test('#426: the final tells every issue it carries "Released in vX.Y.Z" — once, and a resume finishes it', () => {
  const fx = fixture();
  writeState(fx, (s) => {
    for (const n of [7, 8]) s.issues.push({ number: n, title: `bug ${n}`, body: '', state: 'CLOSED', stateReason: 'COMPLETED', labels: [], createdAt: ago(10), url: 'https://github.com/o/r/issues/' + n, comments: [] });
  });
  commit(fx, 'a.txt', 'fix: first bug\n\nCloses #7');
  commit(fx, 'b.txt', 'fix: second bug\n\nFixes: #8\nCloses #9');
  cutCandidate(fx, 5);
  assert.strictEqual(finalize(fx).body.state, 'testing');
  ageTracking(fx, 4);
  writeState(fx, (s) => { for (const n of [7, 8]) s.issues.find((i) => i.number === n).createdAt = ago(10); });

  const done = finalize(fx);
  assert.strictEqual(done.body.state, 'finalized', done.out + done.err);
  assert.deepStrictEqual(done.body.announced.issues, [7, 8, 9]);
  assert.deepStrictEqual(done.body.announced.posted, [7, 8]);
  assert.deepStrictEqual(done.body.announced.skipped, [9], 'an issue the tracker cannot read is reported, not fatal');
  const said = (n) => readState(fx).issues.find((i) => i.number === n).comments.filter((c) => c.body.includes('<!-- colab:release-event released=v1.2.1 -->'));
  assert.strictEqual(said(7).length, 1);
  assert.match(said(8)[0].body, /Released in \*\*v1\.2\.1\*\*/);
  assert.strictEqual(tracking(fx)[0].comments.filter((c) => /Released in/.test(c.body)).length, 0, 'the tracking record is not something the release carries');

  // Resume: reopen the record as if the run had died after the tag push — nothing is posted twice.
  writeState(fx, (s) => { for (const i of s.issues) if (/colab:release version=/.test(i.body)) i.state = 'OPEN'; });
  const resumed = finalize(fx);
  assert.strictEqual(resumed.body.state, 'already-final');
  assert.deepStrictEqual(resumed.body.announced.posted, []);
  assert.strictEqual(said(7).length, 1);
  assert.strictEqual(said(8).length, 1);
});

test('auto row: release-hold stops the final — no tag reaches origin, the label stays', () => {
  const fx = fixture();
  cutCandidate(fx, 5);
  finalize(fx);
  ageTracking(fx, 4);
  writeState(fx, (s) => { s.issues[0].labels = [{ name: 'release-hold' }]; });
  const r = finalize(fx);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.body.state, 'held');
  assert.ok(!originTags(fx).includes('v1.2.1'));
  assert.deepStrictEqual(readState(fx).issues[0].labels, [{ name: 'release-hold' }]);
  assert.ok(!readState(fx).calls.some((c) => /label/.test(c) && /edit/.test(c)), 'nothing touched the labels');
});

test('auto row: trunk red during the period, or a regression fixed after it began, owes a new candidate; rc.2 restarts the period', () => {
  const fx = fixture();
  const rc1 = cutCandidate(fx, 5);
  finalize(fx);
  ageTracking(fx, 4);
  const rc1Sha = fx.g('rev-parse', `${rc1}^{commit}`);

  writeState(fx, (s) => { s.runsSince = [{ headSha: 'd'.repeat(40), status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push', createdAt: ago(1) }]; });
  const red = finalize(fx);
  assert.strictEqual(red.body.state, 'needs-new-candidate', red.out + red.err);

  writeState(fx, (s) => { s.runsSince = []; s.edges[s.issues[0].number] = [{ number: 7, state: 'closed', closed_at: ago(1) }]; });
  writeState(fx, (s) => { s.runsAtCommit = [{ headSha: rc1Sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: ago(5) }]; });
  const reg = finalize(fx);
  assert.strictEqual(reg.body.state, 'needs-new-candidate', reg.out + reg.err);
  assert.match(reg.body.checks.find((c) => c.condition === 'regressions').detail, /#7/);
  assert.ok(!originTags(fx).includes('v1.2.1'));

  commit(fx, 'fix2.txt', 'fix: the regression');
  const rc2 = cutCandidate(fx);
  assert.strictEqual(rc2, 'v1.2.1-rc.2');
  const next = finalize(fx);
  assert.strictEqual(next.body.state, 'testing', next.out + next.err);
  assert.strictEqual(next.body.candidate.tag, 'v1.2.1-rc.2');
  const issues = tracking(fx);
  assert.strictEqual(issues.length, 1, 'rc.2 reuses the version\'s tracking issue');
  assert.ok(issues[0].comments.some((c) => c.body.includes('candidate=v1.2.1-rc.2')));
});

test('a hand-made candidate is refused', () => {
  const fx = fixture();
  fx.g('tag', 'v1.2.1-rc.1');
  fx.g('push', '-q', 'origin', 'v1.2.1-rc.1');
  const r = finalize(fx);
  assert.strictEqual(r.body.state, 'refused');
  assert.match(r.body.checks.find((c) => c.condition === 'candidate').detail, /not made by `colab release cut`/);
  assert.deepStrictEqual(tracking(fx), []);
});

// ---- the human-final row ----------------------------------------------------------------------

test('human row: an agent run stops at candidate-ready with the handoff; the human bar with --tag tags the final', () => {
  const fx = fixture(HUMAN_YML);
  const rc = cutCandidate(fx, 1);
  const ready = finalize(fx);
  assert.strictEqual(ready.code, 0, ready.out + ready.err);
  assert.strictEqual(ready.body.state, 'candidate-ready');
  assert.strictEqual(ready.body.tagged, false);
  assert.match(ready.body.handoff, new RegExp(`--tag ${rc.replace(/\./g, '\\.')}`));
  assert.ok(!originTags(fx).includes('v1.2.1'));
  assert.ok(tracking(fx)[0].comments.some((c) => c.body.includes(ready.body.handoff)), 'the handoff is posted on the tracking issue');

  const noTag = finalize(fx, ['--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(noTag.code, 1);
  assert.match(noTag.err, /needs --tag/);

  const flagOnly = finalize(fx, ['--tag', rc, '--answered-by', 'Ops']);
  assert.strictEqual(flagOnly.body.state, 'candidate-ready', '--answered-by without COLAB_HUMAN=1 is not the bar');

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(originTags(fx).includes('v1.2.1'));
  fx.g('fetch', '-q', '--tags', 'origin');
  assert.match(fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1'), /Finalized by: Ops/);
});

// ---- #770: the migration grant that cleared schema-additive for the candidate clears it for the final ----

const DROP_LEGACY = "<?php\nreturn new class extends Migration {\n  public function up(): void { Schema::table('users', fn ($t) => $t->dropColumn('legacy')); }\n};\n";

test('#770 human row: the version\'s migration grant that let release cut through also clears schema-additive at finalize — and nothing else does', () => {
  const fx = fixture(HUMAN_YML);
  fs.mkdirSync(path.join(fx.work, 'database', 'migrations'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, 'database', 'migrations', '2026_09_14_drop_legacy.php'), DROP_LEGACY);
  fx.g('add', '-A'); fx.g('commit', '-q', '-m', 'fix: retire the legacy column'); fx.g('push', '-q', 'origin', 'main');
  writeState(fx, (st) => { st.runsAtCommit = [{ headSha: fx.g('rev-parse', 'HEAD'), status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 1 }]; });

  // The version's tracking record, as `release cut` opens it, carrying a person's grant bound to v1.2.1.
  const grantComment = (branch) => ({ body: migrationGrant.grantCommentBody(branch, 'op-host', '2026-10-05T00:00:00Z'), createdAt: '2026-10-05T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'op' } });
  const seed = (grantBranch, { label = true } = {}) => writeState(fx, (st) => {
    st.issues = [{ number: 50, title: 'release: v1.2.1', body: releaseFinalize.trackingBody({ version: 'v1.2.1', row: 'public-tool', final: 'human', testPeriodDays: 3, openedBy: 'colab release cut' }), state: 'OPEN', stateReason: null,
      labels: label ? [{ name: labels.MIGRATION_GRANT_LABEL }] : [], createdAt: ago(1), url: 'https://github.com/o/r/issues/50', comments: grantBranch ? [grantComment(grantBranch)] : [] }];
  });

  // Without a grant the cut itself refuses, and names the one command.
  seed(null, { label: false });
  const refusedCut = colab(fx, ['cut']);
  assert.notStrictEqual(refusedCut.code, 0);
  assert.strictEqual(refusedCut.body.checks.find((c) => c.condition === 'schema-additive').ok, false);

  seed('v1.2.1');
  const rc = cutCandidate(fx, 1);
  assert.strictEqual(rc, 'v1.2.1-rc.1');
  const bar = ['--tag', rc, '--answered-by', 'Ops', '--dry'];
  const human = { env: { COLAB_HUMAN: '1' } };

  const cleared = finalize(fx, bar, human);
  assert.strictEqual(cleared.code, 0, cleared.out + cleared.err);
  assert.strictEqual(cleared.body.state, 'finalized', JSON.stringify(cleared.body.checks, null, 2));
  assert.match(cleared.body.checks.find((c) => c.condition === 'schema-additive').detail, /cleared by a person's decision: the migration grant on the tracking issue #50 for v1\.2\.1/);

  // A grant bound to another version, no live grant, or no grant label: still refused, as today.
  for (const [why, apply] of [['another version', () => seed('v1.3.0')], ['no grant comment', () => seed(null)], ['no grant label', () => seed('v1.2.1', { label: false })]]) {
    apply();
    const r = finalize(fx, bar, human);
    assert.strictEqual(r.body.state, 'refused', why);
    const row = r.body.checks.find((c) => c.condition === 'schema-additive');
    assert.strictEqual(row.ok, false, why);
    assert.match(row.detail, /`dropColumn`|dropColumn/);
    assert.match(row.detail, /COLAB_HUMAN=1 colab migration-grant 50 --branch v1\.2\.1/, why);
  }

  // Granted again: the real final is tagged, and its message records whose decision cleared it.
  seed('v1.2.1');
  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops'], human);
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(originTags(fx).includes('v1.2.1'));
  fx.g('fetch', '-q', '--tags', 'origin');
  assert.match(fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1'), /schema-additive: ok — .*cleared by a person's decision: the migration grant on the tracking issue #50 for v1\.2\.1/);
});

test('#566 human row: the run that cut the candidate was cancelled — an older green run at the same commit that cut nothing does not vouch for it', () => {
  const fx = fixture(HUMAN_YML);
  const rc = cutCandidate(fx, 1);
  const sha = fx.g('rev-parse', 'HEAD');
  const cutMs = Date.parse(fx.g('tag', '-l', '--format=%(taggerdate:iso-strict)', rc));
  const at = (min) => new Date(cutMs + min * 60000).toISOString();
  const row = (over) => ({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'Release (auto)', event: 'workflow_run', ...over });
  writeState(fx, (s) => {
    s.runsAtCommit = [
      row({ databaseId: 902, createdAt: at(-3), updatedAt: at(25), conclusion: 'cancelled' }), // cut rc, then its publish was cancelled
      row({ databaseId: 901, createdAt: at(-60), updatedAt: at(-55) }), // "nothing to cut" — green
      row({ databaseId: 1, createdAt: at(-90), updatedAt: at(-70), workflowName: 'ci', event: 'push' }),
    ];
  });
  const refused = finalize(fx, ['--dry']);
  assert.strictEqual(refused.body.state, 'refused', refused.out + refused.err);
  const c = refused.body.checks.find((x) => x.condition === 'cut-run');
  assert.strictEqual(c.ok, false);
  assert.match(c.detail, /Release \(auto\) run 902 concluded cancelled/);
  assert.ok(refused.body.checks.find((x) => x.condition === 'full-suite').ok, 'full-suite alone still sets the cancelled run aside (#461) — the cut-run check is what refuses');
  assert.ok(!refused.body.handoff, 'no finalize command is handed over');

  writeState(fx, (s) => { s.runsAtCommit[0].conclusion = 'success'; });
  const ready = finalize(fx, ['--dry']);
  assert.strictEqual(ready.body.state, 'candidate-ready', ready.out + ready.err);
  assert.ok(ready.body.checks.find((x) => x.condition === 'cut-run').ok);
});

test('#819 human row: the tag records the cutting run, so an ignored workflow\'s failed run at the cut does not refuse it', () => {
  const fx = fixture(HUMAN_YML + 'ship-ignore-workflows:\n  - Smoke (lane)\n');
  const cut = colab(fx, ['cut'], { env: { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '902', GITHUB_WORKFLOW: 'Release (auto)' } });
  assert.strictEqual(cut.code, 0, cut.out + cut.err);
  const rc = cut.body.tag;
  assert.match(fx.g('tag', '-l', '--format=%(contents)', rc), /^Cut-Run: 902$/m, 'the cut records the run that pushed the tag');
  const sha = fx.g('rev-parse', `${rc}^{commit}`);
  const cutMs = Date.parse(fx.g('tag', '-l', '--format=%(taggerdate:iso-strict)', rc));
  const at = (min) => new Date(cutMs + min * 60000).toISOString();
  const row = (over) => ({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'Release (auto)', event: 'workflow_run', headBranch: 'main', ...over });
  writeState(fx, (s) => {
    s.runsAtCommit = [
      row({ databaseId: 902, createdAt: at(-3), updatedAt: at(25) }), // cut the candidate, green — the run the tag records
      row({ databaseId: 905, createdAt: at(1), updatedAt: at(2), conclusion: 'failure', workflowName: 'Smoke (lane)' }), // ship-ignore-workflows, cut nothing
      row({ databaseId: 1, createdAt: at(-90), updatedAt: at(-70), workflowName: 'ci', event: 'push' }),
    ];
  });
  // A run id is passed, and the calling workflow named, so CI's own env can never decide this test.
  const env = { GITHUB_ACTIONS: '', GITHUB_RUN_ID: '', GITHUB_WORKFLOW: '' };
  const clean = finalize(fx, ['--dry'], { env });
  assert.strictEqual(clean.body.state, 'candidate-ready', clean.out + clean.err);
  const c = clean.body.checks.find((x) => x.condition === 'cut-run');
  assert.strictEqual(c.ok, true, c.detail);
  assert.match(c.detail, /Smoke \(lane\) run 905 set aside \(ship-ignore-workflows\): not the run that cut/);

  // The tag's run cancelled: #566 stays — its publish may not exist, whatever the ignore list says.
  writeState(fx, (s) => { s.runsAtCommit[0].conclusion = 'cancelled'; });
  const refused = finalize(fx, ['--dry'], { env });
  assert.strictEqual(refused.body.state, 'refused');
  const c2 = refused.body.checks.find((x) => x.condition === 'cut-run');
  assert.strictEqual(c2.ok, false);
  assert.match(c2.detail, /Release \(auto\) run 902 concluded cancelled/);
});

test('#772 a scheduled nightly at the candidate sha does not outrank the candidate\'s own green heavy dispatch (heavy-lane, ci-green, full-suite)', () => {
  const fx = fixture(HUMAN_YML);
  fs.mkdirSync(path.join(fx.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'ci-heavy.yml'), 'name: ci-heavy\non:\n  workflow_dispatch:\n  schedule:\n    - cron: "0 17 * * *"\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n');
  fx.g('add', '-A');
  fx.g('commit', '-q', '-m', 'chore: heavy lane');
  fx.g('push', '-q', 'origin', 'main');
  const head = fx.g('rev-parse', 'HEAD');
  writeState(fx, (s) => { s.runsAtCommit = [{ headSha: head, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 1 }]; });
  const rc = cutCandidate(fx, 1);
  const sha = fx.g('rev-parse', `${rc}^{commit}`);
  const cutMs = Date.parse(fx.g('tag', '-l', '--format=%(taggerdate:iso-strict)', rc));
  const at = (min) => new Date(cutMs + min * 60000).toISOString();
  const row = (over) => ({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', ...over });
  const heavy = (over) => row({ workflowName: 'ci-heavy', ...over });
  writeState(fx, (s) => {
    s.runsAtCommit = [
      row({ databaseId: 1, createdAt: at(-90), updatedAt: at(-70) }),
      heavy({ databaseId: 2, createdAt: at(10), updatedAt: at(30), event: 'workflow_dispatch' }), // the candidate's own run — green
      heavy({ databaseId: 3, createdAt: at(21 * 60), updatedAt: at(21 * 60 + 40), event: 'schedule', conclusion: 'failure' }), // the nightly, newer and red
    ];
  });
  const ready = finalize(fx, ['--dry']);
  const check = (r, c) => r.body.checks.find((x) => x.condition === c);
  assert.strictEqual(check(ready, 'heavy-lane').ok, true, ready.out + ready.err);
  assert.match(check(ready, 'heavy-lane').detail, /heavy lane green/);
  assert.strictEqual(check(ready, 'ci-green').ok, true, check(ready, 'ci-green').detail);
  assert.strictEqual(check(ready, 'full-suite').ok, true, check(ready, 'full-suite').detail);

  // Nothing vouches but the nightly: it reads none (the start command), not the nightly's verdict.
  writeState(fx, (s) => { s.runsAtCommit = s.runsAtCommit.filter((r) => r.databaseId !== 2); });
  const lone = finalize(fx, ['--dry']);
  assert.strictEqual(check(lone, 'heavy-lane').ok, false);
  assert.match(check(lone, 'heavy-lane').detail, /no heavy run at .* yet — start it: gh workflow run ci-heavy\.yml/);

  // A red candidate dispatch is still red — only the nightly is set aside.
  writeState(fx, (s) => { s.runsAtCommit.push(heavy({ databaseId: 2, createdAt: at(10), updatedAt: at(30), event: 'workflow_dispatch', conclusion: 'failure' })); });
  const red = finalize(fx, ['--dry']);
  assert.strictEqual(check(red, 'heavy-lane').ok, false);
  assert.match(check(red, 'heavy-lane').detail, /heavy lane red/);
});

test('#565 a failed staging deploy: candidate-ready on the human row with the failure named; refused on the automatic row', () => {
  for (const [yml, want] of [[HUMAN_YML, 'candidate-ready'], [AUTO_YML, 'refused']]) {
    const fx = fixture(yml);
    const rc = cutCandidate(fx, yml === AUTO_YML ? 4 : 1);
    const sha = fx.g('rev-parse', 'HEAD');
    const cutMs = Date.parse(fx.g('tag', '-l', '--format=%(taggerdate:iso-strict)', rc));
    const at = (min) => new Date(cutMs + min * 60000).toISOString();
    writeState(fx, (s) => {
      s.runsAtCommit = [
        { headSha: sha, status: 'completed', conclusion: 'failure', workflowName: 'Release (auto)', event: 'workflow_run', databaseId: 902, createdAt: at(-3), updatedAt: at(30) },
        { headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', databaseId: 1, createdAt: at(-90), updatedAt: at(-70) },
      ];
      s.jobs = { 902: [
        { name: 'Cut, finalize, publish', status: 'completed', conclusion: 'success' },
        { name: 'Publish the image', status: 'completed', conclusion: 'success' },
        { name: 'Deploy to staging', status: 'completed', conclusion: 'failure' },
      ] };
    });
    const r = finalize(fx, ['--dry']);
    assert.strictEqual(r.body.state, want, `${yml}\n${r.out}${r.err}`);
    const report = r.body.checks.find((c) => c.condition === 'deploy-report');
    assert.ok(report, 'the deploy failure is named in the checks');
    assert.strictEqual(report.required, false);
    assert.match(report.detail, /Release \(auto\) run 902: Deploy to staging \(failure\)/);
    if (want === 'candidate-ready') assert.ok(r.body.handoff, 'the human is handed the finalize command');
    else assert.strictEqual(r.body.checks.find((c) => c.condition === 'cut-run').ok, false, 'an automatic final keeps the deploy as a gate');
  }
});

test('#549 human row, test-period 0d: a candidate cut minutes ago finalizes on the human bar; --auto posts candidate-ready at once', () => {
  const fx = fixture(HUMAN_YML + 'release:\n  test-period: 0d\n');
  const rc = cutCandidate(fx, 0);
  const ready = finalize(fx, ['--auto']);
  assert.strictEqual(ready.code, 0, ready.out + ready.err);
  assert.strictEqual(ready.body.state, 'candidate-ready');
  assert.strictEqual(ready.body.testPeriodDays, 0);
  assert.ok(!originTags(fx).includes('v1.2.1'), '--auto never tags a human final');
  const comments = tracking(fx)[0].comments.map((c) => c.body);
  assert.ok(comments.some((b) => new RegExp(`${rc.replace(/\./g, '\\.')} is ready`).test(b)), 'candidate-ready is posted on the first run, not after 3 days');
  assert.ok(comments.some((b) => /no test period on this repo/.test(b)), 'the picked-up comment names no period, not a zero-length window');

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.strictEqual(done.body.checks.find((c) => c.condition === 'test-period').required, false);
  assert.ok(originTags(fx).includes('v1.2.1'));
  fx.g('fetch', '-q', '--tags', 'origin');
  assert.match(fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1'), /Test period: none/);
});

/** #548: keep every listed commit green in the by-commit run list (commit() keeps only the newest). */
function greenAt(fx, shas) {
  writeState(fx, (s) => { s.runsAtCommit = shas.map((sha, i) => ({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 80 + i })); });
}

test('#548 human row: --tag on an OLDER candidate whose own period elapsed clean finalizes it while newer ones keep testing — and stays open for the next version', () => {
  const fx = fixture(HUMAN_YML);
  const oldSha = fx.g('rev-parse', 'HEAD');
  const old = cutCandidate(fx, 6); // v1.2.1-rc.1
  finalize(fx); // opens release: v1.2.1 — the older version's record, as a daily run would have
  ageTracking(fx, 7);
  greenAt(fx, [oldSha, commit(fx, 'feat.txt', 'feat: a newer feature')]);
  const newer = cutCandidate(fx); // v1.3.0-rc.1, minutes old
  assert.deepStrictEqual([old, newer], ['v1.2.1-rc.1', 'v1.3.0-rc.1']);
  finalize(fx); // opens release: v1.3.0
  // The newer candidate is red: trunk failed half a day ago — after the older one's window closed.
  writeState(fx, (s) => { s.runsSince = [{ headSha: 'c'.repeat(40), status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push', createdAt: ago(0.5), databaseId: 70 }]; });

  const ready = finalize(fx, ['--tag', old, '--dry']);
  assert.strictEqual(ready.body.state, 'candidate-ready', JSON.stringify(ready.body.checks, null, 2));
  assert.strictEqual(ready.body.candidate.tag, old);
  assert.match(ready.body.handoff, /--tag v1\.2\.1-rc\.1 /);
  assert.strictEqual(ready.body.checks.find((c) => c.condition === 'trunk-green').ok, true, 'the red run is outside its own window');

  const done = finalize(fx, ['--tag', old, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(originTags(fx).includes('v1.2.1'));
  assert.strictEqual(fx.g('rev-parse', 'v1.2.1^{commit}'), fx.g('rev-parse', `${old}^{commit}`));
  fx.g('fetch', '-q', '--tags', 'origin');
  assert.match(fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1'), /Candidate: v1\.2\.1-rc\.1\n[\s\S]*an older candidate, judged on its own clock \(newer, still open: v1\.3\.0-rc\.1\)/);
  const byVersion = Object.fromEntries(tracking(fx).map((i) => [/version=(\S+)/.exec(i.body)[1], i]));
  assert.strictEqual(byVersion['v1.2.1'].state, 'CLOSED');
  assert.strictEqual(byVersion['v1.3.0'].state, 'OPEN', 'the newer version is not superseded by an older final');
  assert.ok(!byVersion['v1.3.0'].comments.some((c) => /Superseded/.test(c.body)));
});

test('#866 human row: --tag on an older candidate before its period ends finalizes under the human bar; without the bar it is not finalized', () => {
  const fx = fixture(HUMAN_YML);
  const oldSha = fx.g('rev-parse', 'HEAD');
  const old = cutCandidate(fx, 1); // v1.2.1-rc.1, one day into its 3d period
  finalize(fx); // opens release: v1.2.1
  greenAt(fx, [oldSha, commit(fx, 'feat.txt', 'feat: a newer feature')]);
  const newer = cutCandidate(fx); // v1.3.0-rc.1, minutes old
  assert.deepStrictEqual([old, newer], ['v1.2.1-rc.1', 'v1.3.0-rc.1']);
  finalize(fx); // opens release: v1.3.0

  const noBar = finalize(fx, ['--tag', old]);
  assert.strictEqual(noBar.code, 1);
  assert.strictEqual(noBar.body.state, 'testing');
  assert.ok(!originTags(fx).includes('v1.2.1'), 'without the bar an older candidate is not finalized');
  const noBarTp = noBar.body.checks.find((c) => c.condition === 'test-period');
  assert.strictEqual(noBarTp.required, true);
  const noBarCand = noBar.body.checks.find((c) => c.condition === 'candidate');
  assert.match(noBarCand.detail, /newer, still open: v1\.3\.0-rc\.1/);
  assert.match(noBarCand.detail, /leaves out 1 commit on main since it was cut/);

  const dry = finalize(fx, ['--tag', old, '--answered-by', 'Ops', '--dry'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(dry.code, 0, dry.out + dry.err);
  assert.strictEqual(dry.body.state, 'finalized', JSON.stringify(dry.body.checks, null, 2));
  assert.strictEqual(dry.body.tagged, false);
  assert.strictEqual(dry.body.candidate.tag, old);
  const tp = dry.body.checks.find((c) => c.condition === 'test-period');
  assert.deepStrictEqual([tp.ok, tp.required], [false, false]);
  assert.match(tp.detail, /reported, not required:.*#866/);
  assert.strictEqual(dry.body.checks.find((c) => c.condition === 'trunk-green').required, true);
  assert.match(dry.body.checks.find((c) => c.condition === 'candidate').detail, /leaves out 1 commit on main since it was cut/);

  const done = finalize(fx, ['--tag', old, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(originTags(fx).includes('v1.2.1'));
  assert.strictEqual(fx.g('rev-parse', 'v1.2.1^{commit}'), fx.g('rev-parse', `${old}^{commit}`));
  fx.g('fetch', '-q', '--tags', 'origin');
  const msg = fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1');
  assert.match(msg, /older candidate, judged on its own clock \(newer, still open: v1\.3\.0-rc\.1\) — leaves out 1 commit on main since it was cut/);
  assert.match(msg, /- test-period: informational/);
  const byVersion = Object.fromEntries(tracking(fx).map((i) => [/version=(\S+)/.exec(i.body)[1], i]));
  assert.strictEqual(byVersion['v1.2.1'].state, 'CLOSED');
  assert.strictEqual(byVersion['v1.3.0'].state, 'OPEN', 'the newer version is not superseded by an older final');
});

test('#866 human row: an older candidate before its period ends still stops on a red trunk inside its window', () => {
  const fx = fixture(HUMAN_YML);
  const oldSha = fx.g('rev-parse', 'HEAD');
  const old = cutCandidate(fx, 2);
  greenAt(fx, [oldSha, commit(fx, 'more.txt', 'fix: another')]);
  cutCandidate(fx);
  finalize(fx);
  ageTracking(fx, 7); // the older candidate's own period runs 2d ago -> tomorrow (unfinished)
  writeState(fx, (s) => { s.runsSince = [{ headSha: 'd'.repeat(40), status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push', createdAt: ago(1), databaseId: 71 }]; });
  const red = finalize(fx, ['--tag', old, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(red.code, 1);
  assert.strictEqual(red.body.state, 'needs-new-candidate', JSON.stringify(red.body.checks, null, 2));
  assert.strictEqual(red.body.checks.find((c) => c.condition === 'trunk-green').required, true);
  assert.ok(!originTags(fx).includes('v1.2.1'));
});

test('#549 an automatic-final row cannot declare test-period 0d — finalize refuses on the invalid block', () => {
  const fx = fixture(AUTO_YML + 'release:\n  test-period: 0d\n');
  const r = finalize(fx, ['--dry']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(JSON.stringify(r.body || r.err), /test-period: 0d widens/);
});

// ---- --auto (#423) ------------------------------------------------------------------------------

/** One fix commit + one candidate per entry of `daysAgo`; every candidate's commit stays green. */
function dailyCandidates(fx, daysAgo) {
  const rows = [];
  const tags = [];
  daysAgo.forEach((d, i) => {
    if (i > 0) commit(fx, `fix-${i}.txt`, `fix: daily ${i}`);
    const sha = fx.g('rev-parse', 'HEAD');
    rows.push({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 10 + i });
    writeState(fx, (s) => { s.runsAtCommit = rows; });
    tags.push(cutCandidate(fx, d));
  });
  return tags;
}

test('--auto: a candidate cut every day still finalizes — the newest one clean on its own clock', () => {
  const fx = fixture();
  const tags = dailyCandidates(fx, [6, 5, 4, 2, 1, 0.01]);
  assert.deepStrictEqual(tags, ['v1.2.1-rc.1', 'v1.2.1-rc.2', 'v1.2.1-rc.3', 'v1.2.1-rc.4', 'v1.2.1-rc.5', 'v1.2.1-rc.6']);

  // Without --auto the newest (rc.6, minutes old) is the only one judged: testing, forever.
  const plain = finalize(fx, ['--dry']);
  assert.strictEqual(plain.body.state, 'testing');

  const first = finalize(fx, ['--auto']); // opens the tracking issue — its creation places every clock
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(tracking(fx).length, 1);
  ageTracking(fx, 7);

  const r = finalize(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.state, 'finalized', JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.candidate.tag, 'v1.2.1-rc.3', 'cut 4 days ago: the newest whose own 3d period elapsed');
  assert.ok(originTags(fx).includes('v1.2.1'));
  assert.strictEqual(fx.g('rev-parse', 'v1.2.1^{commit}'), fx.g('rev-parse', 'v1.2.1-rc.3^{commit}'));
  assert.deepStrictEqual(r.body.skipped.map((x) => x.tag), ['v1.2.1-rc.6', 'v1.2.1-rc.5', 'v1.2.1-rc.4']);
  const t = tracking(fx)[0];
  assert.strictEqual(t.state, 'CLOSED');
  assert.ok(t.comments.some((c) => /does not restart an older one's clock/.test(c.body)));
});

test('--auto: release-hold still vetoes, whichever candidate would have been clean', () => {
  const fx = fixture();
  dailyCandidates(fx, [6, 0.01]);
  finalize(fx, ['--auto']);
  ageTracking(fx, 7);
  writeState(fx, (s) => { for (const i of s.issues) i.labels = [{ name: 'release-hold' }]; });
  const r = finalize(fx, ['--auto']);
  assert.strictEqual(r.body.state, 'held');
  assert.ok(!originTags(fx).includes('v1.2.1'));
});

test('--auto on a deploy-tag route never tags — it hands over the one click, number pre-filled', () => {
  const fx = fixture(HUMAN_YML);
  dailyCandidates(fx, [6]);
  finalize(fx, ['--auto']);
  ageTracking(fx, 7);
  const r = finalize(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.state, 'candidate-ready');
  assert.match(r.body.handoff, /--tag v1\.2\.1-rc\.1/);
  assert.ok(!originTags(fx).includes('v1.2.1'));
  assert.ok(tracking(fx)[0].comments.some((c) => /v1\.2\.1-rc\.1 is ready/.test(c.body)));
});

test('--auto never combines with the human bar', () => {
  const fx = fixture();
  const r = finalize(fx, ['--auto', '--tag', 'v1.2.1-rc.1', '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /never carries the human bar/);
});

test('#424: a manifest that disagrees with the version refuses at the cut, before any final can exist', () => {
  // #484: this route defaults to version-source: tag; `manifest` is declared so the check refuses
  const fx = fixture(AUTO_YML + 'release:\n  version-source: manifest\n');
  dailyCandidates(fx, [6]);
  // A VERSION file that disagrees with the computed version: the cut refuses under the same named
  // check finalize runs (release-finalize.test.js covers the final's side of it).
  fs.writeFileSync(path.join(fx.work, 'VERSION'), '9.9.9\n');
  fx.g('add', '-A'); fx.g('commit', '-q', '-m', 'fix: version file'); fx.g('push', '-q', 'origin', 'main');
  writeState(fx, (s) => { s.runsAtCommit = [{ headSha: fx.g('rev-parse', 'HEAD'), status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 99 }]; });
  const cutR = colab(fx, ['cut'], { env: { GIT_COMMITTER_DATE: ago(5) } });
  assert.strictEqual(cutR.code, 1, 'the cut itself refuses on the same check');
  assert.strictEqual(cutR.body.checks.find((c) => c.condition === 'manifest-version').ok, false);
});

// ---- trunk: dev + deploy: tag — the trunk-green window reads dev too (#437) ---------------------

const DEV_TAG_YML = 'trunk: dev\nexposure: released\nproduction: https://example.invalid\ndeploy: tag\nstack: node\n';

test('#437 trunk: dev: the trunk-green window reads dev AND main — a red dev run during the period is reported', () => {
  const fx = fixture(DEV_TAG_YML);
  cutCandidate(fx, 5);
  finalize(fx);
  ageTracking(fx, 4);
  writeState(fx, (s) => {
    s.runsSinceByBranch = {
      main: [{ headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: ago(3), databaseId: 50 }],
      dev: [{ headSha: 'b'.repeat(40), status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push', createdAt: ago(2), databaseId: 51 }],
    };
    s.calls = [];
  });
  const r = finalize(fx, ['--dry']);
  const tg = r.body.checks.find((c) => c.condition === 'trunk-green');
  assert.strictEqual(tg.ok, false, r.out + r.err);
  assert.match(tg.detail, /ci failure on dev at bbbbbbb/);
  assert.strictEqual(r.body.state, 'candidate-ready', 'a human-final row still hands over the click — the claim it carries is now an honest one');
  const listed = readState(fx).calls.filter((c) => /^run list --branch \S+ --created/.test(c)).map((c) => c.split(' ')[3]);
  assert.deepStrictEqual(listed.sort(), ['dev', 'main']);

  writeState(fx, (s) => { s.runsSinceByBranch.dev[0].conclusion = 'success'; });
  const ok = finalize(fx, ['--dry']).body.checks.find((c) => c.condition === 'trunk-green');
  assert.strictEqual(ok.ok, true);
  assert.match(ok.detail, /2 run\(s\) on dev \+ main/);
});

test('#437 trunk: main still reads main alone', () => {
  const fx = fixture();
  cutCandidate(fx, 5);
  writeState(fx, (s) => { s.calls = []; });
  finalize(fx, ['--dry']);
  const listed = readState(fx).calls.filter((c) => /^run list --branch \S+ --created/.test(c)).map((c) => c.split(' ')[3]);
  assert.deepStrictEqual(listed, ['main']);
});

// ---- #468: a run that makes no final says why, and the walk survives a busy repo -----------------

test('#468 --auto: a run with every candidate still testing names the one that finals first, and why each other is waiting', () => {
  const fx = fixture();
  dailyCandidates(fx, [0.5, 0.4, 0.3]);
  const r = finalize(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.state, 'testing');
  assert.ok(r.body.why && r.body.why.next, JSON.stringify(r.body.why));
  assert.strictEqual(r.body.why.next.tag, 'v1.2.1-rc.1', 'every clock starts at the tracking issue: the tie goes to the oldest');
  assert.match(r.body.why.line, /no candidate's own test period has elapsed clean — v1\.2\.1-rc\.1 is first/);
  assert.deepStrictEqual(r.body.next, r.body.why.next);
  for (const x of r.body.skipped) {
    assert.match(x.detail || '', /^test-period: /, JSON.stringify(x));
    assert.ok(x.endsAt, JSON.stringify(x));
  }
});

test('#468 --auto: one red run inside many candidates\' windows does not exhaust the walk — the older clean one still finalizes', () => {
  const fx = fixture();
  // rc.1 cut 20 days ago (its window closed long before the red run); rc.2…rc.12 cut ~10 days ago,
  // every one of their 3-day windows holding the same red run 8.5 days ago.
  const days = [20, ...Array.from({ length: 11 }, (_, i) => 10 - i * 0.05)];
  const tags = dailyCandidates(fx, days);
  assert.strictEqual(tags.length, 12);
  finalize(fx, ['--auto']); // opens the tracking issue
  ageTracking(fx, 30);
  writeState(fx, (s) => { s.runsSince = [{ headSha: 'd'.repeat(40), status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push', createdAt: ago(8.5) }]; });

  const r = finalize(fx, ['--auto', '--dry']);
  assert.strictEqual(r.body.state, 'finalized', `${r.out}${r.err}`);
  assert.strictEqual(r.body.candidate.tag, 'v1.2.1-rc.1');
  assert.strictEqual(r.body.why, null);
  const nnc = r.body.skipped.filter((x) => x.state === 'needs-new-candidate');
  assert.strictEqual(nnc.length, 11, JSON.stringify(r.body.skipped, null, 2));
  for (const x of nnc) assert.match(x.detail, /^trunk-green: /);
  // At most one of them paid for a full judge: the rest were skipped on the red run already seen.
  assert.ok(nnc.filter((x) => /seen judging a newer candidate/.test(x.detail)).length >= 10);
});

test('#627 auto row: a human early final tags before the period ends and records it; the bar alone, or --early alone, does not', () => {
  const fx = fixture();
  writeState(fx, (s) => { s.issues.push({ number: 7, title: 'bug 7', body: '', state: 'CLOSED', stateReason: 'COMPLETED', labels: [], createdAt: ago(10), url: 'https://github.com/o/r/issues/7', comments: [] }); });
  commit(fx, 'a.txt', 'fix: a bug\n\nCloses #7');
  const rc = cutCandidate(fx, 1);
  const rcSha = fx.g('rev-parse', `${rc}^{commit}`);
  assert.strictEqual(finalize(fx).body.state, 'testing');
  ageTracking(fx, 1);

  // --early is a human's act alone: refused before anything is read without the whole bar.
  for (const [args, env] of [[['--tag', rc, '--answered-by', 'Ops', '--early'], {}], [['--tag', rc, '--early'], { COLAB_HUMAN: '1' }], [['--early'], { COLAB_HUMAN: '1' }]]) {
    const r = finalize(fx, args, { env });
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /--early finalizes before the test period elapses only as a human act/, args.join(' '));
  }
  const auto = finalize(fx, ['--auto', '--early'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(auto.code, 1);
  assert.match(auto.err, /never carries the human bar/);

  // The bar without --early still waits the full period (unchanged).
  const bar = finalize(fx, ['--tag', rc, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(bar.body.state, 'testing', bar.out + bar.err);
  assert.ok(!originTags(fx).includes('v1.2.1'));

  const dry = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early', '--dry'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(dry.body.state, 'finalized', dry.out + dry.err);
  assert.strictEqual(dry.body.tagged, false);
  assert.ok(!originTags(fx).includes('v1.2.1'), '--dry tags nothing');

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.strictEqual(done.body.tagged, true);
  assert.strictEqual(done.body.early.answeredBy, 'Ops');
  assert.strictEqual(done.body.early.periodHours, 72);
  assert.ok(done.body.early.elapsedHours >= 23 && done.body.early.elapsedHours <= 25, String(done.body.early.elapsedHours));
  const tp = done.body.checks.find((c) => c.condition === 'test-period');
  assert.deepStrictEqual([tp.ok, tp.required], [false, false]);
  assert.strictEqual(done.body.checks.find((c) => c.condition === 'trunk-green').required, true);
  assert.ok(originTags(fx).includes('v1.2.1'));
  fx.g('fetch', '-q', '--tags', 'origin');
  assert.strictEqual(fx.g('rev-parse', 'v1.2.1^{commit}'), rcSha);
  const msg = fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1');
  assert.match(msg, /^Early final: answered by Ops after \d+h of the 72h test period/m);
  assert.match(msg, /^Finalized by: Ops \(human bar: COLAB_HUMAN=1, --early\)/m);
  const rec = tracking(fx)[0];
  assert.strictEqual(rec.state, 'CLOSED');
  assert.ok(rec.comments.some((c) => /tagged final/.test(c.body) && /Early final: answered by Ops/.test(c.body)));
  const said = readState(fx).issues.find((i) => i.number === 7).comments.filter((c) => c.body.includes('<!-- colab:release-event released=v1.2.1 -->'));
  assert.strictEqual(said.length, 1);
  assert.match(said[0].body, /\nEarly final: answered by Ops after \d+h of the 72h test period\.$/);
});

test('#627 human row: --early is refused — the final is already a human act there', () => {
  const fx = fixture(HUMAN_YML);
  const rc = cutCandidate(fx, 1);
  const r = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(r.body.state, 'refused', r.out + r.err);
  assert.match(r.body.checks.find((c) => c.condition === 'early-final').detail, /already a human act/);
  assert.ok(!originTags(fx).includes('v1.2.1'));
});

// ---- #803: the final's GitHub Release page, published by the run that tags it ------------------
//
// A person's final (early, or a human-final row) has no run to publish its Release, and
// release-auto.yml's sweep exits at "No downloads: block" before it looks for one — so the CLI
// publishes it itself, on GitHub too, marked latest.

test('#803 auto row: a person\'s early final publishes its GitHub Release itself, marked latest', () => {
  const fx = fixture();
  const rc = cutCandidate(fx, 1);
  assert.strictEqual(finalize(fx).body.state, 'testing');
  ageTracking(fx, 1);

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(done.body.published && done.body.published.ok, JSON.stringify(done.body.published));
  assert.match(done.body.published.detail, /published the GitHub release v1\.2\.1/);
  const created = readState(fx).calls.filter((c) => /^release create v1\.2\.1 /.test(c));
  assert.strictEqual(created.length, 1, 'the final tag gets its own Release, never the candidate\'s');
  assert.match(created[0], / --latest( |$)/, 'marked latest');
  assert.match(created[0], / --generate-notes( |$)/, 'notes generated like an automatic final (#813)');
  assert.ok(!/--prerelease/.test(created[0]), 'a final is not a pre-release');
  assert.deepStrictEqual(readState(fx).releases['v1.2.1'], { latest: true, prerelease: false });
});

test('#803 human-final row: the human bar\'s final publishes its Release too', () => {
  const fx = fixture(HUMAN_YML);
  const rc = cutCandidate(fx, 1);
  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(done.body.published && done.body.published.ok, JSON.stringify(done.body.published));
  assert.deepStrictEqual(readState(fx).releases['v1.2.1'], { latest: true, prerelease: false });
  // #813: the human-final page is generated like an automatic final's — grouped summary from the
  // notes file plus GitHub's own generated notes, never a bare page.
  const created = readState(fx).calls.filter((c) => /^release create v1\.2\.1 /.test(c));
  assert.strictEqual(created.length, 1);
  assert.match(created[0], / --generate-notes( |$)/, 'the human-final page carries generated notes');
});

test('#803: an existing Release is left as it is — no second create, no overwrite', () => {
  const fx = fixture();
  const rc = cutCandidate(fx, 1);
  assert.strictEqual(finalize(fx).body.state, 'testing');
  ageTracking(fx, 1);
  // A tag-push workflow (release-tag.yml) got there first.
  writeState(fx, (s) => { s.releases['v1.2.1'] = { latest: true, prerelease: false, by: 'release-tag.yml' }; });

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(done.body.published && done.body.published.ok, JSON.stringify(done.body.published));
  assert.match(done.body.published.detail, /already has a GitHub Release — left as it is/);
  assert.ok(!readState(fx).calls.some((c) => /^release create v1\.2\.1 /.test(c)), 'the existing page is never re-created');
});

test('#803: a create that races a second publisher ("already exists") is the skip case, not a failure', () => {
  const fx = fixture();
  const rc = cutCandidate(fx, 1);
  assert.strictEqual(finalize(fx).body.state, 'testing');
  ageTracking(fx, 1);
  // The view above said "not found"; release-tag.yml created the page before our create landed.
  writeState(fx, (s) => { s.releaseCreateRaced = true; });

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized');
  assert.ok(done.body.published && done.body.published.ok, JSON.stringify(done.body.published));
  assert.match(done.body.published.detail, /already has a GitHub Release — left as it is/);
});

test('#803: a failed publish never undoes the final — it exits finalized with the by-hand warning', () => {
  const fx = fixture();
  const rc = cutCandidate(fx, 1);
  assert.strictEqual(finalize(fx).body.state, 'testing');
  ageTracking(fx, 1);
  writeState(fx, (s) => { s.releaseCreateFails = 'HTTP 403'; });

  const done = finalize(fx, ['--tag', rc, '--answered-by', 'Ops', '--early'], { env: { COLAB_HUMAN: '1' }, json: false });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.ok(originTags(fx).includes('v1.2.1'), 'the final tag stands');
  assert.match(done.out, /state: finalized/);
  assert.match(done.err, /! release NOT published: gh release create v1\.2\.1 failed \(HTTP 403\)/);
  assert.match(done.err, /publish it by hand: gh release create v1\.2\.1 --verify-tag --latest --generate-notes/);
});

// ---- #827: a private repository refuses the dry-run fetch; a dry finalize still reads the checkout --

/**
 * #827: break `origin` the way a private repo's credential-less dry-run checkout is broken, AFTER the
 * candidate is cut, so the clone holds `refs/remotes/origin/main` and origin's tags (as a full checkout
 * does) but the CLI's own `git fetch` is now refused. See release-cut-cli.test.js for the same model.
 */
function unreachableOrigin(fx) {
  fx.g('fetch', '-q', '--tags', 'origin');
  fx.g('remote', 'set-url', 'origin', path.join(fx.root, 'no-such-origin.git'));
  assert.notStrictEqual(spawnSync('git', ['fetch', '--tags', 'origin', 'main'], { cwd: fx.work, encoding: 'utf8' }).status, 0, 'fixture: origin should now be unreachable');
}

test('#827: finalize --dry on a private repo (fetch refused) still judges the candidate, and writes nothing', () => {
  const fx = fixture();
  assert.strictEqual(cutCandidate(fx, 5), 'v1.2.1-rc.1');
  unreachableOrigin(fx);

  const dry = finalize(fx, ['--dry']);
  assert.strictEqual(dry.code, 1, dry.out + dry.err);
  assert.ok(dry.body, `no verdict: ${dry.out}${dry.err}`);
  assert.strictEqual(dry.body.state, 'testing', dry.out + dry.err);
  assert.deepStrictEqual(tracking(fx), [], '--dry opens nothing');
});

test('#827: a real finalize (no --dry) on a private repo still refuses — only a dry run reads the local refs', () => {
  const fx = fixture();
  assert.strictEqual(cutCandidate(fx, 5), 'v1.2.1-rc.1');
  unreachableOrigin(fx);

  const r = finalize(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(r.body, null, `a UserError prints no JSON: ${r.out}`);
  assert.match(r.err, /git fetch --tags origin main failed/);
  assert.deepStrictEqual(tracking(fx), [], 'a refused finalize writes nothing');
});

// ---- #868: the --tag help describes both older-candidate cases (#548/#866) -----------------------

test('#868: release finalize --help describes both older --tag cases, names #866, and drops "on every row"', () => {
  const r = spawnSync(process.execPath, [COLAB, 'release', 'finalize', '--help'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const m = /^  --tag <rc>[\s\S]*?(?=^  --answered-by)/m.exec(r.stdout);
  assert.ok(m, 'the --tag entry is in the help text');
  const tag = m[0];
  assert.doesNotMatch(tag, /on every row/);
  assert.match(tag, /#866/);
  assert.match(tag, /automatic-final row/);
  assert.match(tag, /without\s+the human bar/);
  assert.match(tag, /reported, not\s+required/);
  assert.match(tag, /trunk-green stays\s+required up to the final/);
  assert.match(tag, /verdict names the newer open candidates/);
  assert.match(tag, /commits on main the final leaves out/);
});

// ---- #869: the first stable version is decided by a recorded human decision ---------------------

const FS_AUTO_YML = AUTO_YML + 'release:\n  first-stable: 7\n';
const DECISION_MARK = 'First stable version: v1.0.0';
const DEC_AT = '2026-10-02T00:00:00Z';

function decisionAuthor(login = 'boss', association = 'OWNER') {
  return { login, authorAssociation: association, author: { login } };
}

function decisionIssue(comments, state = 'CLOSED', number = 7) {
  return {
    number, title: 'Decide v1.0.0', body: '', state, stateReason: state === 'CLOSED' ? 'COMPLETED' : null,
    labels: [{ name: 'decision-recorded' }], createdAt: ago(10), updatedAt: ago(10),
    url: `https://github.com/o/r/issues/${number}`, comments,
  };
}

function seedDecision(fx, { reopened = false, body = DECISION_MARK, why = 'the API is stable' } = {}) {
  const comments = [{
    body: decisionRecord.decisionCommentBody('Boss', '-', 'box', DEC_AT, `${body}\n\n${why}`),
    createdAt: DEC_AT, ...decisionAuthor(),
  }];
  if (reopened) {
    const reopenAt = '2026-10-03T00:00:00Z';
    comments.push({
      body: decisionRecord.reopenCommentBody('Boss', 'box', reopenAt, 'not yet'),
      createdAt: reopenAt, ...decisionAuthor(),
    });
  }
  writeState(fx, (s) => {
    s.issues = s.issues.filter((i) => i.number !== 7);
    s.issues.push(decisionIssue(comments, reopened ? 'OPEN' : 'CLOSED'));
  });
}

function addFirstStableKey(fx) {
  fs.writeFileSync(path.join(fx.work, '.github', 'project.yml'), FS_AUTO_YML);
  fx.g('add', '-A');
  fx.g('commit', '-q', '-m', 'chore: declare release.first-stable');
  fx.g('push', '-q', 'origin', 'main');
  const sha = fx.g('rev-parse', 'HEAD');
  writeState(fx, (s) => {
    s.runsAtCommit.push({ headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: new Date().toISOString(), databaseId: 1 });
  });
  return sha;
}

function addWithdrawnStableCandidates(fx, count = 10) {
  for (let n = 1; n <= count; n += 1) {
    fx.g('tag', '-a', `v1.0.0-rc.${n}`, 'HEAD', '-m', `v1.0.0-rc.${n} at ${fx.g('rev-parse', '--short', 'HEAD')} (colab release cut)`);
  }
  fx.g('push', '-q', 'origin', '--tags');
}

function tagMessageAt(fx, tag) {
  fx.g('fetch', '-q', '--tags', 'origin');
  return fx.g('tag', '-l', '--format=%(contents)', tag);
}

test('#869 oracle 22: --auto cuts rc.1 then rc.2 by hand, hands each over once, and the printed command tags v1.0.0 naming the decision and who answered', () => {
  const fx = fixture(FS_AUTO_YML, 'v0.4.2');
  seedDecision(fx);

  const rc1 = cutCandidate(fx, 5);
  assert.strictEqual(rc1, 'v1.0.0-rc.1');
  const opened = finalize(fx);
  assert.strictEqual(opened.code, 1, opened.out + opened.err);
  assert.strictEqual(opened.body.state, 'testing', opened.out + opened.err);
  ageTracking(fx, 4);

  const ready1 = finalize(fx, ['--auto']);
  assert.strictEqual(ready1.code, 0, ready1.out + ready1.err);
  assert.strictEqual(ready1.body.state, 'candidate-ready', ready1.out + ready1.err);
  assert.strictEqual(ready1.body.candidate.tag, 'v1.0.0-rc.1');
  assert.deepStrictEqual(ready1.body.versionDecision, { issue: 7, ruledBy: 'Boss' });
  assert.match(ready1.body.handoff, /COLAB_HUMAN=1/);
  assert.match(ready1.body.handoff, /--tag v1\.0\.0-rc\.1 --answered-by/);

  const again1 = finalize(fx, ['--auto']);
  assert.strictEqual(again1.body.state, 'candidate-ready', again1.out + again1.err);
  assert.ok(!originTags(fx).includes('v1.0.0'), '--auto never tags the final');
  const oneComment = (tag) => tracking(fx)[0].comments.filter((c) => c.body.includes(tag) && c.body.includes('is ready')).length;
  assert.strictEqual(oneComment('v1.0.0-rc.1'), 1, 'one hand-off comment for rc.1 across two runs');

  commit(fx, 'fix2.txt', 'fix: second');
  const rc2 = cutCandidate(fx, 5);
  assert.strictEqual(rc2, 'v1.0.0-rc.2');

  const ready2 = finalize(fx, ['--auto']);
  assert.strictEqual(ready2.code, 0, ready2.out + ready2.err);
  assert.strictEqual(ready2.body.state, 'candidate-ready', ready2.out + ready2.err);
  assert.strictEqual(ready2.body.candidate.tag, 'v1.0.0-rc.2');
  assert.match(ready2.body.handoff, /--tag v1\.0\.0-rc\.2 --answered-by/);
  assert.ok(!originTags(fx).includes('v1.0.0'), 'still no final tag');
  assert.strictEqual(oneComment('v1.0.0-rc.1'), 1, 'rc.1 keeps its one hand-off comment');
  assert.strictEqual(oneComment('v1.0.0-rc.2'), 1, 'one hand-off comment for rc.2');

  const done = finalize(fx, ['--tag', 'v1.0.0-rc.2', '--answered-by', 'Boss'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized', done.out + done.err);
  assert.strictEqual(done.body.tagged, true);
  assert.ok(originTags(fx).includes('v1.0.0'));
  const msg = tagMessageAt(fx, 'v1.0.0');
  assert.match(msg, /Version decided by: release\.first-stable -> decision #7, ruled by Boss/);
  assert.match(msg, /answered by Boss/);
});

test('#869 oracle 23: a v1.0.0 candidate gets a 3-day test period on library-fast, never auto-final', () => {
  const LIB_FS_YML = 'trunk: main\nexposure: released\nproduction: null\ndeploy: none\nstack: node\nrelease:\n  route: library-fast\n  first-stable: 7\n';
  const fx = fixture(LIB_FS_YML, 'v0.4.2');
  seedDecision(fx);
  const rc = cutCandidate(fx, 5);
  assert.strictEqual(rc, 'v1.0.0-rc.1');
  const opened = finalize(fx);
  assert.strictEqual(opened.code, 1, opened.out + opened.err);
  const periodCheck = opened.body.checks.find((c) => c.condition === 'test-period');
  assert.match(periodCheck.detail, /3d test period/, opened.out + opened.err);
  const issue = tracking(fx)[0];
  assert.match(issue.body, /clean 3-day test period/);
  assert.match(issue.body, /human act/);
  ageTracking(fx, 4);
  const ready = finalize(fx, ['--auto']);
  assert.strictEqual(ready.code, 0, ready.out + ready.err);
  assert.strictEqual(ready.body.state, 'candidate-ready', ready.out + ready.err);
  assert.ok(!originTags(fx).includes('v1.0.0'), 'library-fast --auto never tags v1.0.0');
});

test('#869 oracle 24: an open 0.x candidate still finalizes after the decision lands', () => {
  const fx = fixture(AUTO_YML, 'v0.4.2');
  const rc = cutCandidate(fx, 5);
  assert.strictEqual(rc, 'v0.4.3-rc.1');
  const opened = finalize(fx);
  assert.strictEqual(opened.code, 1, opened.out + opened.err);
  assert.strictEqual(opened.body.state, 'testing', opened.out + opened.err);
  ageTracking(fx, 4);

  addFirstStableKey(fx);
  seedDecision(fx);

  const done = finalize(fx, ['--auto']);
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized', done.out + done.err);
  assert.strictEqual(done.body.tagged, true);
  assert.strictEqual(done.body.candidate.tag, 'v0.4.3-rc.1');
  assert.ok(originTags(fx).includes('v0.4.3'));
  assert.doesNotMatch(tagMessageAt(fx, 'v0.4.3'), /Version decided by:/, 'the decision is about v1.0.0 only');
});

test('#869 oracle 25: a reopened decision with only v1.0.0 candidates open is refused, opening no tracker and posting no comment', () => {
  const fx = fixture(FS_AUTO_YML, 'v0.4.2');
  seedDecision(fx);
  assert.strictEqual(cutCandidate(fx, 5), 'v1.0.0-rc.1');
  seedDecision(fx, { reopened: true });

  const r = finalize(fx, ['--auto']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(r.body.state, 'refused', r.out + r.err);
  assert.match(r.body.detail || r.out, /reopen/i);
  assert.deepStrictEqual(tracking(fx), [], 'no tracking issue is opened');
  const issue = readState(fx).issues.find((i) => i.number === 7);
  assert.strictEqual(issue.comments.length, 2, 'only the decision and reopen comments exist — no comment was posted');
  assert.ok(!originTags(fx).includes('v1.0.0'));
});

for (const mode of ['deleted', 'reopened']) {
  test(`#869 oracle 26 (${mode}): ten withdrawn v1.0.0 candidates do not stop --auto finalizing a clean 0.x candidate`, () => {
    const fx = fixture(AUTO_YML, 'v0.4.2');
    if (mode === 'reopened') seedDecision(fx, { reopened: true });
    const rc = cutCandidate(fx, 5);
    assert.strictEqual(rc, 'v0.4.3-rc.1');
    const opened = finalize(fx);
    assert.strictEqual(opened.code, 1, opened.out + opened.err);
    assert.strictEqual(opened.body.state, 'testing', opened.out + opened.err);
    ageTracking(fx, 4);
    if (mode === 'reopened') addFirstStableKey(fx);
    addWithdrawnStableCandidates(fx, 10);

    const done = finalize(fx, ['--auto']);
    assert.strictEqual(done.code, 0, done.out + done.err);
    assert.strictEqual(done.body.state, 'finalized', done.out + done.err);
    assert.strictEqual(done.body.candidate.tag, 'v0.4.3-rc.1');
    assert.ok(originTags(fx).includes('v0.4.3'));
    const skipped = done.body.skipped || [];
    assert.strictEqual(skipped.length, 10, JSON.stringify(skipped));
    for (const s of skipped) {
      assert.match(s.tag, /^v1\.0\.0-rc\.\d+$/);
      assert.strictEqual(s.state, 'refused');
      assert.match(s.detail || '', /withdrawn|reopen|not live/i);
    }
  });
}

test('#869 oracle 27: a red trunk after v1.0.0-rc.1\'s period still hands over (candidate-ready), and the human command still tags v1.0.0', () => {
  const fx = fixture(FS_AUTO_YML, 'v0.4.2');
  seedDecision(fx);
  const rc = cutCandidate(fx, 5);
  assert.strictEqual(rc, 'v1.0.0-rc.1');
  const opened = finalize(fx);
  assert.strictEqual(opened.code, 1, opened.out + opened.err);
  ageTracking(fx, 4);
  const head = fx.g('rev-parse', 'origin/main');
  writeState(fx, (s) => {
    s.runsSince = [{
      headSha: head, status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push',
      createdAt: new Date().toISOString(), databaseId: 2, branch: 'main',
    }];
  });

  const ready = finalize(fx, ['--auto']);
  assert.strictEqual(ready.code, 0, ready.out + ready.err);
  assert.strictEqual(ready.body.state, 'candidate-ready', ready.out + ready.err);
  assert.strictEqual(ready.body.candidate.tag, 'v1.0.0-rc.1');
  assert.match(ready.body.handoff, /--tag v1\.0\.0-rc\.1 --answered-by/);
  assert.ok(!originTags(fx).includes('v1.0.0'));

  const done = finalize(fx, ['--tag', 'v1.0.0-rc.1', '--answered-by', 'Boss'], { env: { COLAB_HUMAN: '1' } });
  assert.strictEqual(done.code, 0, done.out + done.err);
  assert.strictEqual(done.body.state, 'finalized', done.out + done.err);
  assert.strictEqual(done.body.tagged, true);
  assert.ok(originTags(fx).includes('v1.0.0'));
});

test('#869 oracle 27b: a red trunk run INSIDE v1.0.0-rc.1\'s period still reads needs-new-candidate', () => {
  const fx = fixture(FS_AUTO_YML, 'v0.4.2');
  seedDecision(fx);
  assert.strictEqual(cutCandidate(fx, 5), 'v1.0.0-rc.1');
  const opened = finalize(fx);
  assert.strictEqual(opened.code, 1, opened.out + opened.err);
  ageTracking(fx, 4);
  const head = fx.g('rev-parse', 'origin/main');
  writeState(fx, (s) => {
    s.runsSince = [{
      headSha: head, status: 'completed', conclusion: 'failure', workflowName: 'ci', event: 'push',
      createdAt: ago(2), databaseId: 3, branch: 'main',
    }];
  });

  const r = finalize(fx, ['--auto']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(r.body.state, 'needs-new-candidate', r.out + r.err);
  assert.ok(!originTags(fx).includes('v1.0.0'));
});
