'use strict';
/**
 * Tests for `colab release cut` (#338) — the measuring half, end to end.
 *
 * Real CLI, real repo with a real bare `origin` on disk (no network), private COLAB_HOME, and a `gh`
 * stub that answers `run list` / `issue list` from JSON files the test rewrites per step — the
 * ship-ci-run-count.test.js shape. The pure decision has its own unit tests (release-cut.test.js);
 * this file proves each refusal is reached through the real measurement, that a refusal creates
 * nothing on origin, and that the green path produces -rc.1 then -rc.2 on the same version.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const releaseCut = require('./release-cut');
const decisionRecord = require('./decision-record');
const labels = require('./labels');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const RELEASED_YML = 'trunk: main\nexposure: released\nproduction: null\ndeploy: none\nstack: node\n';

/**
 * A `released` repo on `main` with final tag v1.2.0 on its first commit, then one `fix:` commit
 * pushed — so the computed candidate is v1.2.1-rc.1. `files` land in the first commit.
 */
function fixture({ projectYml = RELEASED_YML, files = {}, lastFinal = 'v1.2.0' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-release-cut-'));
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
  g('config', 'user.name', 'release cut test');
  g('config', 'core.hooksPath', path.join(root, '.nohooks'));
  g('remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), projectYml);
  fs.writeFileSync(path.join(work, 'f.js'), 'base\n');
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(work, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(work, f), body);
  }
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  if (lastFinal) g('tag', '-a', lastFinal, '-m', lastFinal);
  g('push', '-q', 'origin', 'main', '--tags');

  const runsFile = path.join(root, 'runs.json');
  const issuesFile = path.join(root, 'issues.json');
  const releasesFile = path.join(root, 'releases.log');
  fs.writeFileSync(issuesFile, '[]');
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then exit 0; fi',
    `if [ "$1" = "run" ] && [ "$2" = "list" ]; then cat "${runsFile}"; exit 0; fi`,
    // #887: an opt-in REST answer for `gh api -i …` (HTTP head + body); absent, the call refuses with
    // no stdout, the old-gh shape every pre-existing case relies on.
    `if [ "$1" = "api" ] && [ "$2" = "-i" ] && [ -f "${root}/api-runs.json" ]; then printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n'; cat "${root}/api-runs.json"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "list" ]; then cat "${issuesFile}"; exit 0; fi`,
    // #869: a decision record read through `gh issue view <N> --json …`; a test writes issue-<N>.json.
    `if [ "$1" = "issue" ] && [ "$2" = "view" ]; then if [ -f "${root}/issue-view-$3.json" ]; then cat "${root}/issue-view-$3.json"; exit 0; fi; exit 1; fi`,
    // #443: `release cut` publishes the candidate's pre-release itself. view answers from the log of
    // what create was called with; create records its argv and the notes file it was handed.
    `if [ "$1" = "release" ] && [ "$2" = "view" ]; then grep -q "^create $3 " "${releasesFile}" 2>/dev/null && exit 0; exit 1; fi`,
    `if [ "$1" = "release" ] && [ "$2" = "create" ]; then [ -f "${root}/release-create-fails" ] && { echo "HTTP 403" >&2; exit 1; }; shift; echo "$*" >> "${releasesFile}"; while [ $# -gt 0 ]; do if [ "$1" = "--notes-file" ]; then cat "$2" > "${root}/notes-last.md"; fi; shift; done; exit 0; fi`,
    'echo "fixture gh: refusing $*" >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });

  const fx = { root, origin, work, home, bin, g, runsFile, issuesFile, releasesFile };
  commit(fx, 'fix.js', 'fix: a bug');
  return fx;
}

/** Commit `file`, push main, and mark the new head green (one successful `ci` run) unless told otherwise. */
function commit(fx, file, subject, content = `${subject}\n`, runs = [{}]) {
  fs.mkdirSync(path.join(fx.work, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(fx.work, file), content);
  fx.g('add', '-A');
  fx.g('commit', '-q', '-m', subject);
  fx.g('push', '-q', 'origin', 'main');
  setRuns(fx, runs);
}

function setRuns(fx, runs) {
  const sha = fx.g('rev-parse', 'HEAD');
  const rows = runs.map((r, i) => ({
    headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci',
    createdAt: new Date().toISOString(), databaseId: 100 + i, ...r,
  }));
  fs.writeFileSync(fx.runsFile, JSON.stringify(rows));
}

function cut(fx, args = []) {
  const r = spawnSync('node', [COLAB, 'release', 'cut', '--repo', fx.work, '--json', ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-release-cut-test' },
  });
  let body = null;
  try { body = JSON.parse(r.stdout); } catch (_) { /* a UserError prints no JSON */ }
  return { code: r.status, body, out: r.stdout || '', err: r.stderr || '' };
}

function originTags(fx) {
  const out = execFileSync('git', ['ls-remote', '--tags', fx.origin], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => l.split('\t')[1].replace(/^refs\/tags\//, '')).filter((t) => !t.endsWith('^{}')).sort();
}

/** Where a release channel branch (#445) points on origin, or null when it does not exist. */
function originBranch(fx, name) {
  const out = execFileSync('git', ['ls-remote', '--heads', fx.origin, `refs/heads/${name}`], { encoding: 'utf8' }).trim();
  return out ? out.split('\t')[0] : null;
}

/** Assert a refusal on `condition`, and that nothing reached origin. */
function assertRefused(fx, r, condition, pattern) {
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.ok(r.body, `no JSON: ${r.out}${r.err}`);
  assert.strictEqual(r.body.ok, false);
  assert.strictEqual(r.body.created, false);
  const check = r.body.checks.find((c) => c.condition === condition);
  assert.ok(check, `no ${condition} check in ${JSON.stringify(r.body.checks)}`);
  assert.strictEqual(check.ok, false, JSON.stringify(r.body.checks, null, 2));
  if (pattern) assert.match(check.detail, pattern);
  assert.deepStrictEqual(originTags(fx).filter((t) => t.includes('-rc.')), []);
}

// ---- green path -------------------------------------------------------------------------------

test('green path: -rc.1, then a new fix on main gives -rc.2 of the same version; the tag records its conditions', () => {
  const fx = fixture();

  const dry = cut(fx, ['--dry']);
  assert.strictEqual(dry.code, 0, dry.out + dry.err);
  assert.strictEqual(dry.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(dry.body.created, false);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], '--dry creates nothing');
  assert.match(dry.body.channel.detail, /^\[--dry\] would be: next created/);
  assert.strictEqual(originBranch(fx, 'next'), null, '--dry moves no channel');

  const first = cut(fx);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(first.body.created, true);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
  const rc1Sha = fx.g('rev-list', '-n', '1', 'v1.2.1-rc.1');
  assert.strictEqual(rc1Sha, fx.g('rev-parse', 'origin/main'));
  // #445: the cut moves the `next` channel to the candidate it pushed.
  assert.strictEqual(first.body.channel.action, 'create', JSON.stringify(first.body.channel));
  assert.strictEqual(originBranch(fx, 'next'), rc1Sha);
  const message = fx.g('for-each-ref', '--format=%(contents)', 'refs/tags/v1.2.1-rc.1');
  assert.match(message, /Bump: patch/);
  assert.match(message, /- ci-green: /);
  assert.match(message, /- switch-dependencies: /);

  // Same commit again: nothing new to test.
  const again = cut(fx);
  assert.strictEqual(again.code, 1);
  assert.strictEqual(again.body.checks.find((c) => c.condition === 'already-candidate').ok, false);

  commit(fx, 'fix2.js', 'fix: another bug');
  const second = cut(fx);
  assert.strictEqual(second.code, 0, second.out + second.err);
  assert.strictEqual(second.body.tag, 'v1.2.1-rc.2');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1', 'v1.2.1-rc.2']);
  assert.ok(!originTags(fx).includes('v1.2.1'), 'never a final tag');
  assert.strictEqual(second.body.channel.action, 'move', 'next fast-forwards to the newest candidate');
  assert.strictEqual(originBranch(fx, 'next'), fx.g('rev-list', '-n', '1', 'v1.2.1-rc.2'));
  assert.strictEqual(originBranch(fx, 'stable'), null, 'a cut never moves stable');
});

test('an override is honoured only with a reason, and the reason is recorded on the tag', () => {
  const fx = fixture();
  const noReason = spawnSync('node', [COLAB, 'release', 'cut', '--repo', fx.work, '--bump', 'minor'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home },
  });
  assert.strictEqual(noReason.status, 1);
  const r = cut(fx, ['--bump', 'minor', '--reason', 'the fix changes documented behaviour']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.3.0-rc.1');
  assert.deepStrictEqual(r.body.overridden, { from: 'patch', to: 'minor', reason: 'the fix changes documented behaviour' });
  assert.match(fx.g('for-each-ref', '--format=%(contents)', 'refs/tags/v1.3.0-rc.1'), /reason: the fix changes documented behaviour/);
});

test('pre-1.0: a breaking change is cut as a minor', () => {
  const fx = fixture({ lastFinal: 'v0.4.2' });
  commit(fx, 'api.js', 'feat!: reshape the api');
  const r = cut(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v0.5.0-rc.1');
});

// ---- refusals ---------------------------------------------------------------------------------

test('refuses: release: candidates: off', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}release:\n  candidates: off\n` });
  assertRefused(fx, cut(fx), 'release-policy', /candidates: off/);
});

test('refuses: a rung row with no automatic candidates (exposure: self)', () => {
  const fx = fixture({ projectYml: 'trunk: main\nexposure: self\nproduction: null\ndeploy: none\nstack: node\n' });
  assertRefused(fx, cut(fx), 'release-policy', /no tags are cut/);
});

test('refuses: a deploy workflow whose tag trigger matches a pre-release tag', () => {
  const fx = fixture({
    files: { '.github/workflows/deploy-site.yml': 'name: deploy\non:\n  push:\n    tags: ["v*.*.*"]\njobs: {}\n' },
  });
  assertRefused(fx, cut(fx), 'prerelease-trigger', /deploy-site\.yml.*v1\.2\.0-rc\.1/);
});

// #346: `deploy: tag` + the handbook's own release-tag template (fires on `v*.*.*` on purpose, deploys
// nothing) must not block a candidate; the same text under a deploy name still does.
const TAG_DEPLOY_YML = 'trunk: main\nexposure: released\nproduction: https://example.invalid\ndeploy: tag\nstack: node\n';
const RELEASE_TAG_TEMPLATE = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'release-tag.yml'), 'utf8');
const SAFE_DEPLOY = 'name: deploy\non:\n  push:\n    tags: ["v*.*.*", "!v*.*.*-*"]\njobs: {}\n';

test('deploy: tag + a copied release-tag.yml on v*.*.* — the prerelease-trigger check passes (#346)', () => {
  const fx = fixture({
    projectYml: TAG_DEPLOY_YML,
    files: { '.github/workflows/release.yml': RELEASE_TAG_TEMPLATE, '.github/workflows/deploy-prod.yml': SAFE_DEPLOY },
  });
  const r = cut(fx, ['--dry']);
  assert.ok(r.body, `no JSON: ${r.out}${r.err}`);
  const check = r.body.checks.find((c) => c.condition === 'prerelease-trigger');
  assert.ok(check, `no prerelease-trigger check in ${JSON.stringify(r.body.checks)}`);
  assert.strictEqual(check.ok, true, JSON.stringify(r.body.checks, null, 2));
});

test('refuses: deploy: tag + the release-tag template text in deploy-prod.yml (guardrail, #346)', () => {
  const fx = fixture({ projectYml: TAG_DEPLOY_YML, files: { '.github/workflows/deploy-prod.yml': RELEASE_TAG_TEMPLATE } });
  assertRefused(fx, cut(fx), 'prerelease-trigger', /deploy-prod\.yml.*v1\.2\.0-rc\.1/);
});

test('refuses: a breaking change on a >=1.0 repo', () => {
  const fx = fixture();
  commit(fx, 'api.js', 'feat!: drop the v1 api');
  assertRefused(fx, cut(fx), 'version', /2\.0\.0 is a human decision/);
});

test('refuses: --bump major', () => {
  const fx = fixture();
  assertRefused(fx, cut(fx, ['--bump', 'major', '--reason', 'time for 2.0']), 'version', /human decision/);
});

test('refuses: nothing user-facing since the last final tag', () => {
  const fx = fixture();
  // Re-point the final at the fix, so only a docs commit follows it.
  fx.g('tag', '-d', 'v1.2.0');
  fx.g('push', '-q', 'origin', ':refs/tags/v1.2.0');
  fx.g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  fx.g('push', '-q', 'origin', 'v1.2.0');
  commit(fx, 'README.md', 'docs: typo');
  assertRefused(fx, cut(fx), 'version', /nothing to cut/);
});

test('refuses: CI red on the commit', () => {
  const fx = fixture();
  setRuns(fx, [{ conclusion: 'failure' }]);
  assertRefused(fx, cut(fx), 'ci-green', /conclusion=failure/);
});

test('refuses: CI green on an older commit only — the candidate\'s own commit has no run', () => {
  const fx = fixture();
  const green = fs.readFileSync(fx.runsFile, 'utf8');
  commit(fx, 'fix2.js', 'fix: later');
  fs.writeFileSync(fx.runsFile, green); // runs still name the previous head
  assertRefused(fx, cut(fx), 'ci-green', /no run for/);
});

// ---- #622: --sha — a candidate at a qualified sha the trunk has already moved past --------------

/** Rows for every sha in `shas`, all green — the runs stub answers the same file for any commit. */
function greenAt(fx, shas) {
  fs.writeFileSync(fx.runsFile, JSON.stringify(shas.map((sha, i) => ({
    headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'ci', createdAt: new Date().toISOString(), databaseId: 200 + i,
  }))));
}

test('#622: qualified sha = head~1, head newer and not green — the candidate is cut AT the qualified sha, not refused', () => {
  const fx = fixture();
  const qualified = fx.g('rev-parse', 'HEAD');
  commit(fx, 'feat.js', 'feat: landed during the suite run', 'x\n', []);
  greenAt(fx, [qualified]); // only the qualified sha has a green run; the head has none yet
  const head = fx.g('rev-parse', 'HEAD');

  // Today's cut (no --sha) reads the head: no run there, refused — the bug #622 measured.
  assertRefused(fx, cut(fx, ['--dry']), 'ci-green');

  const r = cut(fx, ['--sha', qualified]);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.created, true);
  assert.strictEqual(r.body.sha, qualified);
  assert.strictEqual(r.body.head, head);
  // The bump reads what the tagged commit carries (a fix), not the head's feat.
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(fx.g('rev-list', '-n', '1', 'v1.2.1-rc.1'), qualified, 'tagged at the qualified sha');
  assert.notStrictEqual(qualified, head);
  const q = r.body.checks.find((c) => c.condition === 'qualified-sha');
  assert.ok(q && q.ok, JSON.stringify(r.body.checks));
  assert.strictEqual(originBranch(fx, 'next'), qualified);

  // --auto does the same, and a later green head then gets its own candidate on top.
  greenAt(fx, [qualified, head]);
  const atHead = cut(fx, ['--auto', '--sha', head]);
  assert.strictEqual(atHead.code, 0, atHead.out + atHead.err);
  assert.strictEqual(atHead.body.tag, 'v1.3.0-rc.1');
  assert.strictEqual(atHead.body.head, undefined, 'at the head: no head field, no qualified-sha row');
  assert.ok(!atHead.body.checks.some((c) => c.condition === 'qualified-sha'));
});

test('#622: a later commit already carries a candidate — --auto --sha on the older sha is a no-op, by hand a refusal', () => {
  const fx = fixture();
  const older = fx.g('rev-parse', 'HEAD');
  commit(fx, 'fix2.js', 'fix: another');
  const head = fx.g('rev-parse', 'HEAD');
  greenAt(fx, [older, head]);
  assert.strictEqual(cut(fx).body.tag, 'v1.2.1-rc.1'); // the head's run finished first

  const late = cut(fx, ['--auto', '--sha', older]); // the older sha's run finished second
  assert.strictEqual(late.code, 0, late.out + late.err);
  assert.strictEqual(late.body.noop, true);
  assert.strictEqual(late.body.created, false);
  const q = late.body.checks.find((c) => c.condition === 'qualified-sha');
  assert.ok(q && !q.ok && /v1\.2\.1-rc\.1 already names a commit after/.test(q.detail), JSON.stringify(late.body.checks));
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
  assert.strictEqual(originBranch(fx, 'next'), head, 'next never moves backwards');

  const byHand = cut(fx, ['--sha', older]);
  assert.strictEqual(byHand.code, 1);
  assert.strictEqual(byHand.body.noop, false);
});

test('#622: --sha off main is refused on-trunk; an unknown or malformed sha is a usage error', () => {
  const fx = fixture();
  const base = fx.g('rev-parse', 'HEAD');
  fx.g('checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(fx.work, 'side.js'), 'side\n');
  fx.g('add', '-A');
  fx.g('commit', '-q', '-m', 'fix: never landed');
  const side = fx.g('rev-parse', 'HEAD');
  fx.g('checkout', '-q', 'main');
  greenAt(fx, [base, side]);
  assertRefused(fx, cut(fx, ['--sha', side]), 'on-trunk', /not an ancestor of origin\/main/);

  const unknown = cut(fx, ['--sha', 'deadbeefdeadbeef']);
  assert.strictEqual(unknown.code, 1, unknown.out + unknown.err);
  assert.strictEqual(unknown.body, null, 'a usage error prints no verdict');
  assert.match(unknown.err, /is not a commit in this clone/);
  const bad = cut(fx, ['--sha', 'main~1']);
  assert.notStrictEqual(bad.code, 0);
  assert.match(bad.err, /--sha takes a commit sha/);
});

// ---- #624: which runs may veto a cut — the code-verifying runs, by the ship gate's rule ----------

/** #624's measured shape at `sha` (not named `CI`: on Actions withoutOwnWorkflow drops the runner's own workflow, #425): the queue-tested CI run, trunk's own "already tested" dedupe run, a nightly. */
function measuredRuns(sha, { nightly = { status: 'in_progress', conclusion: null }, ci = 'success' } = {}) {
  const t = (m) => new Date(Date.now() - m * 60000).toISOString();
  return [
    { headSha: sha, status: 'completed', conclusion: ci, workflowName: 'Tests', event: 'push', createdAt: t(1), databaseId: 302 }, // 29 s dedupe
    { headSha: sha, workflowName: 'Nightly', event: 'schedule', createdAt: t(0), databaseId: 303, ...nightly },
    { headSha: sha, status: 'completed', conclusion: 'success', workflowName: 'Tests', event: 'push', createdAt: t(25), databaseId: 301 }, // full run
  ];
}

function humanCut(fx, args = []) {
  const r = spawnSync('node', [COLAB, 'release', 'cut', '--repo', fx.work, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-release-cut-test' },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

test('#624: a qualified sha with CI green and a scheduled Nightly still in flight is cut — the nightly is set aside and named', () => {
  const fx = fixture();
  const qualified = fx.g('rev-parse', 'HEAD');
  commit(fx, 'feat.js', 'feat: landed after the queue', 'x\n', []);
  fs.writeFileSync(fx.runsFile, JSON.stringify(measuredRuns(qualified)));

  const r = cut(fx, ['--auto', '--sha', qualified]);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  for (const condition of ['ci-green', 'full-suite']) {
    const c = r.body.checks.find((x) => x.condition === condition);
    assert.ok(c.ok, `${condition}: ${c.detail}`);
    assert.match(c.detail, /set aside 1 run that does not verify the code.*Nightly \(in_progress, run 303; event: schedule\)/, condition);
  }
});

test('#624: a FAILED scheduled run does not veto either; a red push run still does', () => {
  const fx = fixture();
  const sha = fx.g('rev-parse', 'HEAD');
  fs.writeFileSync(fx.runsFile, JSON.stringify(measuredRuns(sha, { nightly: { status: 'completed', conclusion: 'failure' } })));
  assert.strictEqual(cut(fx, ['--dry']).body.ok, true);

  fs.writeFileSync(fx.runsFile, JSON.stringify(measuredRuns(sha, { ci: 'failure' }).slice(0, 2)));
  assertRefused(fx, cut(fx, ['--dry']), 'ci-green', /conclusion=failure/);
});

test('#624: ship-gate-workflows naming the nightly makes it a veto again — the override narrows, as on ship', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}ship-gate-workflows: [Tests, Nightly]\n` });
  const sha = fx.g('rev-parse', 'HEAD');
  fs.writeFileSync(fx.runsFile, JSON.stringify(measuredRuns(sha)));
  const r = cut(fx, ['--dry']);
  assertRefused(fx, r, 'ci-green');
  assertRefused(fx, r, 'full-suite', /Nightly \(in_progress\)/);

  // Done-when 3: the human output prints every refused condition's detail, not just its name.
  const h = humanCut(fx, ['--dry']);
  assert.strictEqual(h.code, 1, h.out + h.err);
  assert.match(h.out, /✗ full-suite\s+no successful run at main@\w+ for: Nightly \(in_progress\)/);
  assert.match(h.out, /✗ ci-green\s+\S/);
});

test('#736: a red on a declared release-only check still refuses the cut — the declaration is read by ship\'s per-branch door only', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}release-only-checks:\n  Install smoke: [packaging/]\n` });
  setRuns(fx, [{ workflowName: 'ci' }, { workflowName: 'Install smoke', conclusion: 'failure' }]);
  const r = cut(fx, ['--dry']);
  assertRefused(fx, r, 'ci-green', /conclusion=failure/);
  // The same runs, the key absent: the cut reads them identically.
  const plain = fixture();
  setRuns(plain, [{ workflowName: 'ci' }, { workflowName: 'Install smoke', conclusion: 'failure' }]);
  assertRefused(plain, cut(plain, ['--dry']), 'ci-green', /conclusion=failure/);
});

test('refuses: the full suite — a workflow whose only run was cancelled', () => {
  const fx = fixture();
  setRuns(fx, [{ workflowName: 'lint' }, { workflowName: 'test-suite', conclusion: 'cancelled' }]);
  const r = cut(fx);
  assertRefused(fx, r, 'full-suite', /test-suite \(cancelled\)/);
  // #628 closed the gap this line used to pin (ship's check alone read this green): ci-green now
  // refuses too, naming the cancelled-only workflow.
  assertRefused(fx, r, 'ci-green', /test-suite/);
});

test('refuses: a destructive schema change since the last final tag', () => {
  const fx = fixture();
  commit(fx, 'database/migrations/2026_09_14_drop_legacy.php', 'feat: retire the legacy column',
    "<?php\nreturn new class extends Migration {\n  public function up(): void { Schema::table('users', fn ($t) => $t->dropColumn('legacy')); }\n};\n");
  assertRefused(fx, cut(fx), 'schema-additive', /dropColumn/);
});

test('refuses: a finished switch whose dependency is still switched', () => {
  const fx = fixture();
  fs.writeFileSync(fx.issuesFile, JSON.stringify([
    { number: 1, state: 'OPEN', stateReason: null, body: '<!-- colab:switch name=bulk-import -->' },
    { number: 2, state: 'OPEN', stateReason: null, body: '<!-- colab:switch name=bulk-export needs=bulk-import -->' },
    { number: 3, state: 'CLOSED', stateReason: 'COMPLETED', body: '<!-- colab:switch name=bulk-import role=add -->' },
    { number: 4, state: 'CLOSED', stateReason: 'COMPLETED', body: '<!-- colab:switch name=bulk-export role=add -->' },
    { number: 5, state: 'CLOSED', stateReason: 'COMPLETED', body: '<!-- colab:switch name=bulk-export role=remove -->' },
  ]));
  assertRefused(fx, cut(fx), 'switch-dependencies', /bulk-export.*needs "bulk-import"/);
});

test('refuses: no final tag yet — the first version is a human decision', () => {
  const fx = fixture({ lastFinal: null });
  assertRefused(fx, cut(fx), 'version', /first version/);
});

/**
 * #617: make `fx` a fork — an `upstream` remote carrying its own final line (`tags`, on the fixture's
 * first commit), fetched into the clone and never pushed to origin. A fresh CI checkout of origin sees
 * none of these tags; the cut must not either.
 */
function forkWithUpstreamTags(fx, tags) {
  const upstream = path.join(fx.root, 'upstream.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', upstream]);
  const first = fx.g('rev-list', '--max-parents=0', 'HEAD');
  fx.g('remote', 'add', 'upstream', upstream);
  fx.g('push', '-q', 'upstream', `${first}:refs/heads/main`);
  const scratch = path.join(fx.root, 'upstream-work');
  execFileSync('git', ['clone', '-q', upstream, scratch]);
  const u = (...args) => execFileSync('git', args, { cwd: scratch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  u('config', 'user.email', 'test@example.invalid'); u('config', 'user.name', 'upstream');
  for (const t of tags) u('tag', '-a', t, '-m', t);
  u('push', '-q', 'origin', '--tags');
  fx.g('fetch', '-q', 'upstream', '--tags');
  for (const t of tags) assert.ok(fx.g('tag', '--list', t), `fixture: ${t} not fetched into the clone`);
}

test('#617: a fork holding upstream\'s tags locally — no final on origin still refuses the first version, as CI does', () => {
  const fx = fixture({ lastFinal: null });
  forkWithUpstreamTags(fx, ['v1.7.1', 'v1.12.1']);
  const r = cut(fx, ['--auto', '--dry']);
  assertRefused(fx, r, 'version', /first version/);
  assert.strictEqual(r.body.lastFinal, null, JSON.stringify(r.body));
  assert.deepStrictEqual(originTags(fx), []);
});

test('#617: a fork with its own final on origin computes from it, never from a higher upstream tag', () => {
  const fx = fixture();
  forkWithUpstreamTags(fx, ['v1.12.1']);
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.lastFinal, 'v1.2.0');
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
});

// ---- #827: a private repository refuses the dry-run fetch; a dry run still prints its verdict -------

/**
 * #827: model a private repository the dry-run checkout cannot authenticate to — `persist-credentials:
 * false` leaves no credential, so `git fetch`/`ls-remote` are refused. The full checkout has ALREADY
 * fetched origin's refs and tags, so a `--dry` read falls back to them. Fetch once (the checkout's own
 * fetch created `refs/remotes/origin/main` and origin's tags), then point origin at a path that is not
 * a repository, so every later fetch fails locally with no credential (the same refusal the issue saw).
 */
function privateOrigin(fx) {
  fx.g('fetch', '-q', '--tags', 'origin');
  fx.g('remote', 'set-url', 'origin', path.join(fx.root, 'no-such-origin.git'));
  const probe = spawnSync('git', ['fetch', '--tags', 'origin', 'main'], { cwd: fx.work, encoding: 'utf8' });
  assert.notStrictEqual(probe.status, 0, 'fixture: origin should now be unreachable');
}

test('#827: --dry on a private repo (fetch refused) prints the verdict the checkout already holds, and pushes nothing', () => {
  const fx = fixture();
  privateOrigin(fx);
  const r = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.lastFinal, 'v1.2.0', JSON.stringify(r.body));
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(r.body.created, false, 'a dry run creates nothing');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], 'a dry run still cannot push');
});

test('#827: a real cut (no --dry) on a private repo still refuses — only a dry run reads the local refs', () => {
  const fx = fixture();
  privateOrigin(fx);
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.strictEqual(r.body, null, `a UserError prints no JSON: ${r.out}`);
  assert.match(r.err, /git fetch --tags origin main failed/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], 'nothing reached origin');
});

// ---- --auto (#422) and the pre-tag checks (#424) ----------------------------------------------

test('--auto: a fix cuts a patch candidate and writes every signal into the tag', () => {
  const fx = fixture();
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.ok(r.body.signals.some((l) => /^exports: no export removed/.test(l)), JSON.stringify(r.body.signals));
  const message = fx.g('for-each-ref', '--format=%(contents)', 'refs/tags/v1.2.1-rc.1');
  assert.match(message, /Signals \(every input the bump read\):/);
  assert.match(message, /- guard: none declared/);
  assert.match(message, /- cadence: /);
  assert.match(message, /- manifest-version: /);
});

test('--auto: refuses --bump, and a docs-only range cuts nothing', () => {
  const fx = fixture();
  assert.strictEqual(cut(fx, ['--auto', '--bump', 'minor', '--reason', 'x']).code, 1);
  fx.g('tag', '-d', 'v1.2.0');
  fx.g('push', '-q', 'origin', ':refs/tags/v1.2.0');
  fx.g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  fx.g('push', '-q', 'origin', 'v1.2.0');
  commit(fx, 'README.md', 'docs: typo');
  const r = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.noop, true);
  assert.strictEqual(r.body.docsOnly, true);
  assert.strictEqual(r.body.tag, null);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
  assert.match(r.body.checks.find((c) => c.condition === 'version').detail, /documentation-only range/);
});

test('#867 --auto: a docs-only range since the last final cuts nothing; one later code commit cuts one release with the docs in its notes', () => {
  const fx = fixture();
  // Re-point the final at the fixture's fix, so ONLY documentation follows it.
  fx.g('tag', '-d', 'v1.2.0');
  fx.g('push', '-q', 'origin', ':refs/tags/v1.2.0');
  fx.g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  fx.g('push', '-q', 'origin', 'v1.2.0');
  commit(fx, 'README.md', 'docs: typo');
  commit(fx, 'docs/guide.md', 'docs: guide');

  const none = cut(fx, ['--auto']);
  assert.strictEqual(none.code, 0, none.out + none.err);
  assert.ok(none.body, `no JSON: ${none.out}${none.err}`);
  assert.strictEqual(none.body.ok, false);
  assert.strictEqual(none.body.noop, true);
  assert.strictEqual(none.body.docsOnly, true);
  assert.strictEqual(none.body.tag, null);
  assert.strictEqual(none.body.version, null);
  assert.match(check(none, 'version').detail, /documentation-only range/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], 'nothing is cut or tagged');

  commit(fx, 'fix2.js', 'fix: later code');
  const one = cut(fx, ['--auto']);
  assert.strictEqual(one.code, 0, one.out + one.err);
  assert.strictEqual(one.body.ok, true, JSON.stringify(one.body.checks, null, 2));
  assert.strictEqual(one.body.docsOnly, undefined);
  assert.strictEqual(one.body.tag, 'v1.2.1-rc.1');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1'], 'one release, and no candidate from the docs-only range');
  const notes = fs.readFileSync(path.join(fx.root, 'notes-last.md'), 'utf8');
  assert.match(notes, /- docs: typo/);
  assert.match(notes, /- docs: guide/);
  assert.match(notes, /- fix: later code/);
});

test('#867: a manual cut on a docs-only range still works, with an explicit bump and reason', () => {
  const fx = fixture();
  fx.g('tag', '-d', 'v1.2.0');
  fx.g('push', '-q', 'origin', ':refs/tags/v1.2.0');
  fx.g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  fx.g('push', '-q', 'origin', 'v1.2.0');
  commit(fx, 'README.md', 'docs: typo');
  const r = cut(fx, ['--bump', 'patch', '--reason', 'documentation release']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
});

test('#867: a `ci-docs-skip` path in the range is not documentation-only — the next cut proceeds', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}ci-docs-skip: [docs/api]\n` });
  fx.g('tag', '-d', 'v1.2.0');
  fx.g('push', '-q', 'origin', ':refs/tags/v1.2.0');
  fx.g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  fx.g('push', '-q', 'origin', 'v1.2.0');
  commit(fx, 'docs/api/schema.md', 'docs: generated api docs');
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(r.body.docsOnly, undefined);
});

test('#867 --auto: a candidate then documentation only cuts nothing; a later code commit cuts the next candidate with the docs in its notes', () => {
  const fx = fixture();
  const first = cut(fx, ['--auto']);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.2.1-rc.1');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);

  commit(fx, 'README.md', 'docs: after candidate');
  const none = cut(fx, ['--auto']);
  assert.strictEqual(none.code, 0, none.out + none.err);
  assert.ok(none.body, `no JSON: ${none.out}${none.err}`);
  assert.strictEqual(none.body.ok, false);
  assert.strictEqual(none.body.noop, true);
  assert.strictEqual(none.body.docsOnly, true);
  assert.strictEqual(none.body.docsOnlyBase, 'v1.2.1-rc.1');
  assert.strictEqual(none.body.tag, null);
  assert.strictEqual(none.body.version, null);
  assert.match(check(none, 'version').detail, /since v1\.2\.1-rc\.1/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1'], 'nothing is cut or tagged');

  commit(fx, 'fix3.js', 'fix: later code');
  const second = cut(fx, ['--auto']);
  assert.strictEqual(second.code, 0, second.out + second.err);
  assert.strictEqual(second.body.ok, true, JSON.stringify(second.body.checks, null, 2));
  assert.strictEqual(second.body.tag, 'v1.2.1-rc.2');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1', 'v1.2.1-rc.2'], 'exactly one next candidate');
  assert.strictEqual(second.body.bump, 'patch', 'version and bump stay measured from the last final');
  const notes = fs.readFileSync(path.join(fx.root, 'notes-last.md'), 'utf8');
  assert.match(notes, /- docs: after candidate/);
  assert.match(notes, /- fix: later code/);
});

test('#867 --auto: a candidate then a `ci-docs-skip` path still cuts the next candidate', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}ci-docs-skip: [docs/api]\n` });
  const first = cut(fx, ['--auto']);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.2.1-rc.1');
  commit(fx, 'docs/api/schema.md', 'docs: generated api docs');
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.2');
  assert.strictEqual(r.body.docsOnly, undefined);
});

test('#867: a manual cut after a candidate and documentation only still works, next candidate', () => {
  const fx = fixture();
  const first = cut(fx, ['--auto']);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.2.1-rc.1');
  commit(fx, 'README.md', 'docs: after candidate');
  const r = cut(fx, ['--bump', 'patch', '--reason', 'documentation release']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.2');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1', 'v1.2.1-rc.2']);
});

test('--auto: a breaking guard result on >=1.0 is a major only with MIGRATION.md\'s measured cost', () => {
  const guard = 'release:\n  guard-run: echo \'{"breaking": true, "findings": ["config key renamed"]}\'\n';
  const fx = fixture({ projectYml: RELEASED_YML + guard });
  const refused = cut(fx, ['--auto']);
  assertRefused(fx, refused, 'version', /v2\.0\.0 is a major .*refused: no MIGRATION\.md/);
  commit(fx, 'MIGRATION.md', 'docs: migration notes', '# Migrations\n\n## v2.0.0\n\nRename `a` to `b`.\n\nMeasured cost: 4 call sites across 2 adopters.\n');
  const ok = cut(fx, ['--auto']);
  assert.strictEqual(ok.code, 0, ok.out + ok.err);
  assert.strictEqual(ok.body.tag, 'v2.0.0-rc.1');
  const message = fx.g('for-each-ref', '--format=%(contents)', 'refs/tags/v2.0.0-rc.1');
  assert.match(message, /guard guard-run .*: BREAKING — config key renamed/);
  assert.match(message, /Measured cost: 4 call sites/);
});

test('--auto: a guard that fails to run refuses — an unread guard is not a clean one', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}release:\n  guard-run: exit 3\n` });
  assertRefused(fx, cut(fx, ['--auto']), 'version', /fail closed: guard guard-run \(exit 3\) exited 3/);
});

test('--auto: a removed package.json export is breaking', () => {
  const fx = fixture({ lastFinal: 'v0.3.0', files: { 'package.json': '{"name":"p","exports":{".":"./i.js","./old":"./o.js"}}' } });
  commit(fx, 'package.json', 'fix: tidy exports', '{"name":"p","exports":{".":"./i.js"}}');
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v0.4.0-rc.1', 'pre-1.0: breaking -> minor');
  assert.ok(r.body.signals.some((l) => /removed export\(s\): package\.json exports \.\/old/.test(l)));
});

test('#443 --auto: rapid-app has no cap — a second green head gets its own candidate', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}release:\n  route: rapid-app\n` });
  const first = cut(fx, ['--auto']);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.2.1-rc.1');
  commit(fx, 'fix2.js', 'fix: another');
  const second = cut(fx, ['--auto']);
  assert.strictEqual(second.code, 0, second.out + second.err);
  assert.strictEqual(second.body.tag, 'v1.2.1-rc.2');
  assert.match(second.body.checks.find((c) => c.condition === 'cadence').detail, /no candidates-per-day cap/);
  // a re-run on the same head (the daily schedule) is a no-op, not a refusal
  const again = cut(fx, ['--auto']);
  assert.strictEqual(again.code, 0, again.out + again.err);
  assert.strictEqual(again.body.noop, true);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1', 'v1.2.1-rc.2']);
});

test('--auto: inside a declared candidates-per-day window the run is a no-op (exit 0, nothing cut)', () => {
  const fx = fixture({ projectYml: `${RELEASED_YML}release:\n  route: rapid-app\n  candidates-per-day: 1\n` });
  const first = cut(fx, ['--auto']);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.2.1-rc.1');
  commit(fx, 'fix2.js', 'fix: another');
  const second = cut(fx, ['--auto']);
  assert.strictEqual(second.code, 0, second.out + second.err);
  assert.strictEqual(second.body.noop, true);
  assert.strictEqual(second.body.created, false);
  assert.match(second.body.checks.find((c) => c.condition === 'cadence').detail, /caps at 1 a day; the first run from .* cuts main's head/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
});

test('refuses (#424): a manifest version that disagrees with the tag', () => {
  // #484: public-tool defaults to version-source: tag; `manifest` declared keeps the refusal
  const fx = fixture({ projectYml: `${RELEASED_YML}release:\n  version-source: manifest\n`, files: { 'package.json': '{"name":"p","version":"1.2.0"}' } });
  assertRefused(fx, cut(fx), 'manifest-version', /package\.json says 1\.2\.0/);
  commit(fx, 'package.json', 'chore: bump to 1.2.1', '{"name":"p","version":"1.2.1"}');
  const ok = cut(fx);
  assert.strictEqual(ok.code, 0, ok.out + ok.err);
});

test('#484: an automatic route with a lagging package.json and no version-source still cuts — the manifest is named derivable', () => {
  // the measured stall: a final v1.2.0, the manifest never bumped since, nothing declared
  const fx = fixture({ files: { 'package.json': '{"name":"p","version":"1.2.0"}' } });
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.match(r.body.checks.find((c) => c.condition === 'manifest-version').detail, /derivable \(release\.version-source: tag.*\): package\.json/);
  const message = fx.g('for-each-ref', '--format=%(contents)', 'refs/tags/v1.2.1-rc.1');
  assert.match(message, /Derivable manifests \(release\.version-source: tag — the default on a route that tags automatically, #484; not checked against the tag\): package\.json/);
  // the second cut is not refused either — the stall was every candidate after a final, not just the first
  commit(fx, 'src/a.js', 'fix: another', 'x\n');
  const again = cut(fx, ['--auto']);
  assert.strictEqual(again.code, 0, again.out + again.err);
  assert.strictEqual(again.body.tag, 'v1.2.1-rc.2');
});

test('#438: version-source: tag — a VERSION that differs is derivable, the candidate is cut and the tag names it; manifest refuses as before', () => {
  const fromTag = fixture({ projectYml: `${RELEASED_YML}release:\n  version-source: tag\n`, files: { VERSION: '0.0.0-dev\n' } });
  const r = cut(fromTag);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.match(r.body.checks.find((c) => c.condition === 'manifest-version').detail, /derivable \(release\.version-source: tag.*\): VERSION/);
  const message = fromTag.g('for-each-ref', '--format=%(contents)', 'refs/tags/v1.2.1-rc.1');
  assert.match(message, /Derivable manifests \(release\.version-source: tag, not checked against the tag\): VERSION/);

  const fromManifest = fixture({ projectYml: `${RELEASED_YML}release:\n  version-source: manifest\n`, files: { VERSION: '0.0.0-dev\n' } });
  assertRefused(fromManifest, cut(fromManifest), 'manifest-version', /VERSION says 0\.0\.0-dev.*version-source: tag/);
});

test('refuses (#424): a version that does not outrank the highest final', () => {
  const fx = fixture();
  // A higher final exists off main (a hotfix line); the computed v1.2.1 would move "latest" backwards.
  fx.g('checkout', '-q', '-b', 'hotfix', 'v1.2.0');
  fs.writeFileSync(path.join(fx.work, 'h.js'), 'h\n');
  fx.g('add', '-A'); fx.g('commit', '-q', '-m', 'fix: hotfix');
  fx.g('tag', '-a', 'v1.5.0', '-m', 'v1.5.0');
  fx.g('push', '-q', 'origin', 'v1.5.0');
  fx.g('checkout', '-q', 'main');
  assertRefused(fx, cut(fx), 'outranks-final', /does not outrank the latest final v1\.5\.0/);
});

test('refuses (#424): a shallow checkout cannot answer on-trunk', () => {
  const fx = fixture();
  const shallow = path.join(fx.root, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${fx.origin}`, shallow]);
  const r = spawnSync('node', [COLAB, 'release', 'cut', '--repo', shallow, '--json', '--dry'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home },
  });
  const body = JSON.parse(r.stdout);
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  const check = body.checks.find((c) => c.condition === 'on-trunk');
  assert.ok(check, JSON.stringify(body.checks));
  assert.match(check.detail, /shallow checkout cannot answer/);
});

// ---- trunk: dev + deploy: tag — cut on the promotion (#429) ------------------------------------

const DEV_TAG_YML = 'trunk: dev\nexposure: released\nproduction: https://example.invalid\ndeploy: tag\nstack: node\n';

/**
 * A `trunk: dev` + `deploy: tag` repo: fixture()'s main (v1.2.0 + a fix), then `dev` cut from it and
 * pushed. The working tree is left on dev; devCommit() lands work there, promote() merges it to main.
 */
function devFixture(opts = {}) {
  const fx = fixture({ projectYml: DEV_TAG_YML, ...opts });
  fx.g('checkout', '-q', '-b', 'dev');
  fx.g('push', '-q', 'origin', 'dev');
  return fx;
}

function devCommit(fx, file, message, content = `${message}\n`) {
  fs.mkdirSync(path.join(fx.work, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(fx.work, file), content);
  fx.g('add', '-A');
  fx.g('commit', '-q', '-m', message);
  fx.g('push', '-q', 'origin', 'dev');
}

/** The human promotion: `--no-ff` dev -> main, pushed; CI green on the merge (the run that triggers the workflow). */
function promote(fx, subject = 'release: dev → main — 2026-01-01 (promotion via colab promote)') {
  fx.g('checkout', '-q', 'main');
  fx.g('merge', '-q', '--no-ff', 'dev', '-m', subject);
  fx.g('push', '-q', 'origin', 'main');
  setRuns(fx, [{}]);
  fx.g('checkout', '-q', 'dev');
}

const check = (r, condition) => (r.body && r.body.checks || []).find((c) => c.condition === condition);

test('trunk: dev --auto (#429): the promotion is cut; the bump reads promoted dev commits, not the merge subject', () => {
  const fx = devFixture();
  devCommit(fx, 'a.js', 'fix: on dev');
  promote(fx);
  devCommit(fx, 'b.js', 'feat: still only on dev');
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.trunk, 'dev');
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1', 'the unpromoted feat is not read');
  assert.strictEqual(fx.g('rev-list', '-n', '1', 'v1.2.1-rc.1'), fx.g('rev-parse', 'origin/main'), 'cut on the promotion merge, not dev');
  assert.ok(r.body.signals.some((l) => /^commits: 2 since the last final \(2 fix\)/.test(l)), JSON.stringify(r.body.signals));
  assert.strictEqual(check(r, 'promotion').ok, true);
  assert.match(check(r, 'promotion').detail, /promotes dev@/);
});

test('trunk: dev --auto (#429): a promoted feat cuts a minor', () => {
  const fx = devFixture();
  devCommit(fx, 'a.js', 'feat: a feature');
  promote(fx, "Merge branch 'dev'");
  const r = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.3.0-rc.1');
});

test('trunk: dev --auto (#429): a direct push to main is a no-op — and a human can still cut it by hand', () => {
  const fx = devFixture();
  devCommit(fx, 'a.js', 'fix: on dev');
  promote(fx);
  fx.g('checkout', '-q', 'main');
  commit(fx, 'hot.js', 'fix: hotfix straight on main');
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.noop, true);
  assert.strictEqual(r.body.created, false);
  assert.strictEqual(check(r, 'promotion').ok, false);
  assert.match(check(r, 'promotion').detail, /not a promotion of dev \(a direct commit\)/);
  assert.deepStrictEqual(originTags(fx).filter((t) => t.includes('-rc.')), []);
  const byHand = cut(fx);
  assert.strictEqual(byHand.code, 0, byHand.out + byHand.err);
  assert.strictEqual(byHand.body.created, true);
  assert.ok(!check(byHand, 'promotion'), 'no promotion check without --auto');
});

test('trunk: dev (#429): manifest-version reads main\'s promotion commit, not dev', () => {
  const fx = devFixture({ files: { VERSION: '1.2.0\n' } });
  devCommit(fx, 'VERSION', 'fix: ship 1.2.1', '1.2.1\n');
  promote(fx);
  devCommit(fx, 'VERSION', 'chore: start 1.9.9 on dev', '1.9.9\n');
  const r = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(check(r, 'manifest-version').ok, true, JSON.stringify(r.body.checks));
});

test('trunk: dev --auto (#429): a switch-removal child counts only once its Closes #N was promoted', () => {
  const fx = devFixture();
  fs.writeFileSync(fx.issuesFile, JSON.stringify([
    { number: 6, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-01-01T00:00:00Z', body: '<!-- colab:switch name=nav role=add -->' },
    { number: 7, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2099-01-01T00:00:00Z', body: '<!-- colab:switch name=nav role=remove -->' },
  ]));
  devCommit(fx, 'a.js', 'fix: on dev');
  promote(fx);
  devCommit(fx, 'nav.js', 'chore: drop the nav switch\n\nCloses #7');
  const before = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(before.code, 0, before.out + before.err);
  assert.strictEqual(before.body.tag, 'v1.2.1-rc.1', 'closed on dev, not promoted — not a minor yet');
  promote(fx);
  const after = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(after.code, 0, after.out + after.err);
  assert.strictEqual(after.body.tag, 'v1.3.0-rc.1');
});

test('trunk: main --auto (#429): no promotion check, no trunk key — the shape is unchanged', () => {
  const fx = fixture();
  const r = cut(fx, ['--auto', '--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.ok(!check(r, 'promotion'));
  assert.ok(!('trunk' in r.body));
});

// ---- #443: a manual cut publishes its pre-release ----------------------------------------------

test('#443: a manual release cut publishes a GitHub pre-release — notes are the summary plus the tag message', () => {
  const fx = fixture();
  const dry = cut(fx, ['--dry']);
  assert.strictEqual(dry.body.published, null, '--dry publishes nothing');
  assert.ok(!fs.existsSync(fx.releasesFile));

  const r = cut(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.deepStrictEqual(r.body.published, { ok: true, detail: 'published the GitHub pre-release v1.2.1-rc.1' });
  const log = fs.readFileSync(fx.releasesFile, 'utf8');
  assert.match(log, /^create v1\.2\.1-rc\.1 --verify-tag --title v1\.2\.1-rc\.1 --notes-file \S+ --prerelease --latest=false$/m);
  const notes = fs.readFileSync(path.join(fx.root, 'notes-last.md'), 'utf8');
  assert.match(notes, /## Release summary/);
  assert.match(notes, /- fix: a bug/);
  assert.match(notes, /### Candidate record/);
  assert.match(notes, /v1\.2\.1-rc\.1 — release candidate \(colab release cut\)/);
});

test('#443: a failed publish is reported, never undoes the cut', () => {
  const fx = fixture();
  fs.writeFileSync(path.join(fx.root, 'release-create-fails'), '');
  const r = cut(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.created, true);
  assert.strictEqual(r.body.published.ok, false);
  assert.match(r.body.published.detail, /pre-release NOT published: gh release create v1\.2\.1-rc\.1 failed \(HTTP 403\)/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
});

// ---- #446: deploy-tag-fast — a final on every green head, end to end ----------------------------

// #671: `migrations:` declared, so the migration-grant gate can see a migration at all — without a
// declared or default layout an empty migration list is "nothing read", and the gate fails closed.
const FAST_YML_NO_LAYOUT = 'trunk: main\nexposure: released\nproduction: https://app.example\ndeploy: tag\nstack: node\n' +
  'release:\n  route: deploy-tag-fast\n  final-grant: 7\n  health-url: https://app.example/health\n  rollback: auto\n';
const FAST_YML = FAST_YML_NO_LAYOUT.replace('stack: node\n', 'stack: node\nmigrations: [db/migrations/]\n');
const GRANT_RECORD = {
  state: 'CLOSED', labels: [{ name: 'decision-recorded' }],
  comments: [{ body: '⚖ Decision recorded — ruled-by `Operator` · answers `A` · host `box` · 2026-10-02T00:00:00Z', createdAt: '2026-10-02T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'op' } }],
};

/** A fast-route fixture: the gh stub also answers `issue view` from view-<N>.json and logs create/comment/close. */
function fastFixture(opts = {}) {
  // #676: a declared path is a layout only where it exists — the declared db/migrations/ holds a file.
  const yml = opts.projectYml || FAST_YML;
  const layoutFiles = /db\/migrations\//.test(yml) ? { 'db/migrations/0001_init.sql': 'CREATE TABLE t (id int);\n' } : {};
  const fx = fixture({ projectYml: FAST_YML, ...opts, files: { ...layoutFiles, ...(opts.files || {}) } });
  const ghPath = path.join(fx.bin, 'gh');
  const log = path.join(fx.root, 'gh-writes.log');
  const extra = [
    `if [ "$1" = "issue" ] && [ "$2" = "view" ]; then [ -f "${fx.root}/view-$3.json" ] && { cat "${fx.root}/view-$3.json"; exit 0; }; echo '{"comments":[]}'; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "create" ]; then echo "create $*" >> "${log}"; echo "https://github.invalid/o/r/issues/90"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "comment" ]; then echo "comment $3 $5" >> "${log}"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "close" ]; then echo "close $3" >> "${log}"; exit 0; fi`,
  ];
  const lines = fs.readFileSync(ghPath, 'utf8').split('\n');
  lines.splice(3, 0, ...extra);
  fs.writeFileSync(ghPath, lines.join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(fx.root, 'view-7.json'), JSON.stringify(GRANT_RECORD));
  // The fixture's only final is a moment old — backdate it past the 1h spacing.
  fx.g('tag', '-d', 'v1.2.0');
  execFileSync('git', ['-C', fx.work, 'tag', '-a', 'v1.2.0', 'HEAD~1', '-m', 'v1.2.0'], { env: { ...process.env, GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
  fx.g('push', '-q', '-f', 'origin', 'refs/tags/v1.2.0');
  fx.writes = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return fx;
}

test('#446 deploy-tag-fast --auto: a green head is tagged final v1.2.1 — no -rc, a full Release, stable moved, deploy facts in --json', () => {
  const fx = fastFixture();
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  assert.strictEqual(r.body.final, true);
  assert.deepStrictEqual(r.body.deploy, { healthUrl: 'https://app.example/health', rollback: 'auto' });
  assert.deepStrictEqual(r.body.grant, { issue: 7, ruledBy: 'Operator' });
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
  const created = fs.readFileSync(fx.releasesFile, 'utf8');
  assert.match(created, /^create v1\.2\.1 .*--latest/m);
  assert.doesNotMatch(created, /--prerelease/);
  assert.strictEqual(originBranch(fx, 'stable'), fx.g('rev-parse', 'HEAD'));
  assert.strictEqual(originBranch(fx, 'next'), null);
  const msg = fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1');
  assert.match(msg, /deploy-tag-fast/);
  assert.match(msg, /decision #7, ruled by Operator/);
  // Re-run on the same head: the route holding, not a second final.
  const again = cut(fx, ['--auto']);
  assert.strictEqual(again.code, 0, again.out + again.err);
  assert.strictEqual(again.body.noop, true);
});

test('#671 deploy-tag-fast: no migration layout declared or present -> the grant gate fails closed, nothing is tagged', () => {
  const fx = fastFixture({ projectYml: FAST_YML_NO_LAYOUT });
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant', /no migration was read since v1\.2\.0: no `migrations:` declared/);
  assert.strictEqual(r.body.handoff, null, 'an empty list has nothing to grant');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

// #672: a repo with no schema migrations declares `migrations: none` with its reason.
const FAST_YML_NONE = FAST_YML_NO_LAYOUT.replace('stack: node\n', 'stack: node\nmigrations:\n  none: every record lives behind another service\'s API\n');

test('#672 deploy-tag-fast --auto: `migrations: none` with a reason and no layout releases — the final is tagged', () => {
  const fx = fastFixture({ projectYml: FAST_YML_NONE });
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  const m = r.body.checks.find((c) => c.condition === 'migration-grant');
  assert.match(m.detail, /declares `migrations: none` \(every record lives behind another service's API\)/);
  const s = r.body.checks.find((c) => c.condition === 'schema-additive');
  assert.match(s.detail, /not checked — the repo declares `migrations: none`/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});

test('#672 deploy-tag-fast: `migrations: none` without a reason declares nothing — still fails closed', () => {
  const fx = fastFixture({ projectYml: FAST_YML_NO_LAYOUT.replace('stack: node\n', 'stack: node\nmigrations: none\n') });
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant', /no migration was read since v1\.2\.0/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

test('#672 S1.migrations.11 deploy-tag-fast: `migrations: none` beside a Laravel migrations directory is refused on the cut', () => {
  const fx = fastFixture({ projectYml: FAST_YML_NONE, files: { 'database/migrations/2026_01_01_000000_init.php': '<?php\n' } });
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant', /database\/migrations\/ exists at the commit/);
  assert.match(r.body.checks.find((c) => c.condition === 'schema-additive').detail, /never waved through/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

// #676: a declared path counts as a layout only where it exists at the candidate.
const FAST_YML_MISSING = FAST_YML_NO_LAYOUT.replace('stack: node\n', 'stack: node\nmigrations: [db/migratons/]\n');
const FAST_YML_MIXED = FAST_YML_NO_LAYOUT.replace('stack: node\n', 'stack: node\nmigrations: [db/migrations/, db/migratons/]\n');

test('#676 deploy-tag-fast: a declared path that does not exist, and no migrations directory -> refused naming the path, nothing tagged', () => {
  const fx = fastFixture({ projectYml: FAST_YML_MISSING });
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant', /no migration was read since v1\.2\.0: the declared `migrations:` path db\/migratons\/ does not exist at the candidate/);
  assert.strictEqual(r.body.handoff, null, 'an empty list has nothing to grant');
  assert.match(r.body.checks.find((c) => c.condition === 'schema-additive').detail, /^not checked — the declared `migrations:` path db\/migratons\/ does not exist/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

test('#676 deploy-tag-fast --auto: mixed present and missing paths read the present one, report the missing one, and release', () => {
  const fx = fastFixture({ projectYml: FAST_YML_MIXED });
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  const m = r.body.checks.find((c) => c.condition === 'migration-grant');
  assert.match(m.detail, /^no migration file changed since v1\.2\.0 — declared `migrations:` path db\/migratons\/ does not exist at the candidate/);
  const s = r.body.checks.find((c) => c.condition === 'schema-additive');
  assert.match(s.detail, /\+ declared db\/migrations\/ \(/);
  assert.match(s.detail, /db\/migratons\/ does not exist/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});

test('#676 deploy-tag-fast: mixed paths still read the present one — an ungranted migration under it refuses', () => {
  const fx = fastFixture({ projectYml: FAST_YML_MIXED });
  commit(fx, 'db/migrations/0002_add_x.sql', 'fix: add a column', 'ALTER TABLE t ADD COLUMN x int;\n');
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant', /1 migration file\(s\) since v1\.2\.0 \(db\/migrations\/0002_add_x\.sql\)/);
  assert.match(r.body.checks.find((c) => c.condition === 'migration-grant').detail, /db\/migratons\/ does not exist/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

test('#446 deploy-tag-fast without --auto refuses — finals come only from the workflow', () => {
  const fx = fastFixture();
  const r = cut(fx);
  assertRefused(fx, r, 'release-policy', /only from the release workflow/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

test('#446 deploy-tag-fast: a reopened grant refuses and tags nothing', () => {
  const fx = fastFixture();
  fs.writeFileSync(path.join(fx.root, 'view-7.json'), JSON.stringify({ ...GRANT_RECORD, comments: [...GRANT_RECORD.comments, { body: '↩ Decision reopened — ruled-by `Operator` · host `box` · 2026-10-03T00:00:00Z', createdAt: '2026-10-03T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'op' } }] }));
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'final-grant');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

test('#446 deploy-tag-fast: an open release-hold refuses', () => {
  const fx = fastFixture();
  fs.writeFileSync(fx.issuesFile, JSON.stringify([{ number: 12, state: 'OPEN', body: '', title: 'x', labels: [{ name: 'release-hold' }] }]));
  assertRefused(fx, cut(fx, ['--auto']), 'release-hold', /#12/);
});

test('#446 deploy-tag-fast: a migration opens the tracking issue and posts one hand-off; nothing is tagged', () => {
  const fx = fastFixture();
  commit(fx, 'database/migrations/2026_10_01_000000_add_x.php', 'fix: add a column',
    "<?php\nreturn new class { public function up() { Schema::table('t', fn ($t) => $t->string('x')->nullable()); } };\n");
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant');
  assert.strictEqual(r.body.handoff, 'COLAB_HUMAN=1 colab migration-grant 90 --branch v1.2.1');
  assert.match(fx.writes(), /^create issue create --title release: v1\.2\.1/m);
  assert.match(fx.writes(), /^comment 90 /m);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

/**
 * #677: the fixture's gh also answers `label list` and records `issue edit` and each comment's full
 * body (comment-<N>.txt), so `colab migration-grant` can run against it — the release side reads the
 * tracker through the same stub, so the grant it posts is the grant the next cut reads.
 */
function grantableFastFixture() {
  const fx = fastFixture();
  const ghPath = path.join(fx.bin, 'gh');
  const log = path.join(fx.root, 'gh-writes.log');
  const lines = fs.readFileSync(ghPath, 'utf8').split('\n');
  lines.splice(3, 0,
    `if [ "$1" = "label" ] && [ "$2" = "list" ]; then echo "${labels.MIGRATION_GRANT_LABEL}"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "edit" ]; then echo "edit $*" >> "${log}"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "comment" ]; then printf '%s' "$5" > "${fx.root}/comment-$3.txt"; echo "comment $3 $5" >> "${log}"; exit 0; fi`);
  fs.writeFileSync(ghPath, lines.join('\n'), { mode: 0o755 });
  return fx;
}

/** Run a printed `COLAB_HUMAN=1 colab …` line exactly as a human would, from inside the repo. */
function runPrinted(fx, line) {
  const m = /^COLAB_HUMAN=1 colab (.+)$/.exec(line);
  assert.ok(m, `not a COLAB_HUMAN=1 colab command: ${line}`);
  const r = spawnSync('node', [COLAB, ...m[1].split(' ')], {
    cwd: fx.work, encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-release-cut-test', COLAB_HUMAN: '1' },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

test('#677 deploy-tag-fast: the printed hand-off grants on the first try with no ref of that name, and the next run tags it', () => {
  const fx = grantableFastFixture();
  commit(fx, 'database/migrations/2026_10_01_000000_add_x.php', 'fix: add a column',
    "<?php\nreturn new class { public function up() { Schema::table('t', fn ($t) => $t->string('x')->nullable()); } };\n");
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'migration-grant');
  // The tracking issue the cut opened, as the tracker now returns it (body = the real producer's).
  const trackingBody = releaseCut.handoffTrackingBody('v1.2.1');
  const tracking = { number: 90, state: 'OPEN', title: 'release: v1.2.1', body: trackingBody, labels: [] };
  fs.writeFileSync(fx.issuesFile, JSON.stringify([tracking]));
  fs.writeFileSync(path.join(fx.root, 'view-90.json'), JSON.stringify({ ...tracking, comments: [] }));
  assert.strictEqual(fx.g('for-each-ref', 'refs/heads', 'refs/remotes', '--format=%(refname:short)').split('\n').includes('v1.2.1'), false);

  const g = runPrinted(fx, r.body.handoff);
  assert.strictEqual(g.code, 0, g.out + g.err);
  assert.match(g.out, /Granted #90 .* release v1\.2\.1/);
  assert.match(fx.writes(), new RegExp(`^edit issue edit 90 --add-label ${labels.MIGRATION_GRANT_LABEL}`, 'm'));
  const posted = fs.readFileSync(path.join(fx.root, 'comment-90.txt'), 'utf8');
  assert.match(posted, /branch `v1\.2\.1`/);

  // The tracker now carries the grant: the label and the comment colab just posted.
  fs.writeFileSync(path.join(fx.root, 'view-90.json'), JSON.stringify({
    ...tracking, labels: [{ name: labels.MIGRATION_GRANT_LABEL }],
    comments: [{ body: posted, createdAt: '2026-10-05T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'op' } }],
  }));
  const again = cut(fx, ['--auto']);
  assert.strictEqual(again.code, 0, again.out + again.err);
  assert.strictEqual(again.body.ok, true, JSON.stringify(again.body.checks, null, 2));
  assert.strictEqual(again.body.tag, 'v1.2.1');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});

test('#677: a version the tracking issue does not track is refused before anything is written', () => {
  const fx = grantableFastFixture();
  const tracking = { number: 90, state: 'OPEN', title: 'release: v1.2.1', body: releaseCut.handoffTrackingBody('v1.2.1'), labels: [], comments: [] };
  fs.writeFileSync(path.join(fx.root, 'view-90.json'), JSON.stringify(tracking));
  const typo = runPrinted(fx, 'COLAB_HUMAN=1 colab migration-grant 90 --branch v1.2.2');
  assert.strictEqual(typo.code, 1, typo.out + typo.err);
  assert.match(typo.err, /#90 tracks v1\.2\.1, not v1\.2\.2/);
  // An issue with no tracking marker grants no version either.
  fs.writeFileSync(path.join(fx.root, 'view-91.json'), JSON.stringify({ ...tracking, number: 91, body: 'feat: something' }));
  const unmarked = runPrinted(fx, 'COLAB_HUMAN=1 colab migration-grant 91 --branch v1.2.1');
  assert.strictEqual(unmarked.code, 1, unmarked.out + unmarked.err);
  assert.match(unmarked.err, /#91 carries no release tracking marker/);
  assert.strictEqual(fx.writes().match(/^(edit|comment) /m), null, fx.writes());
});

test('#446 deploy-tag-fast: inside final-spacing the run is a no-op (exit 0, nothing tagged)', () => {
  const fx = fastFixture();
  // The fixture's last final is dated 2026-01-01; a ten-year spacing keeps any test date inside it.
  commit(fx, '.github/project.yml', 'fix: spacing', FAST_YML + '  final-spacing: 3650d\n');
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.noop, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.checks.find((c) => c.condition === 'spacing').ok, false);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);
});

// ---- #849: a head the spacing holds back names the moment it may be cut ----------------------------

/** Re-date the fixture's only final: `minutes` ago, so a 1h spacing has 60 - minutes left (or none). */
function ageFinal(fx, minutes) {
  const at = fx.g('rev-parse', 'v1.2.0^{commit}');
  const date = new Date(Date.now() - minutes * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
  fx.g('tag', '-d', 'v1.2.0');
  execFileSync('git', ['-C', fx.work, 'tag', '-a', 'v1.2.0', at, '-m', 'v1.2.0'], { env: { ...process.env, GIT_COMMITTER_DATE: date } });
  fx.g('push', '-q', '-f', 'origin', 'refs/tags/v1.2.0');
  return new Date(Date.parse(date) + 3600000).toISOString();
}

test('#849 two merges inside one spacing lead to one final, on the newest head, at the moment heldUntil names', () => {
  const fx = fastFixture();
  const until = ageFinal(fx, 53);
  const first = cut(fx, ['--auto']);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.noop, true, JSON.stringify(first.body.checks, null, 2));
  assert.strictEqual(first.body.heldUntil, until);

  commit(fx, 'b.js', 'fix: another bug');
  const second = cut(fx, ['--auto']);
  assert.strictEqual(second.body.heldUntil, until, 'the second merge waits for the same moment');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], 'nothing is tagged inside the spacing');

  ageFinal(fx, 61); // the spacing ends
  const after = cut(fx, ['--auto']);
  assert.strictEqual(after.code, 0, after.out + after.err);
  assert.strictEqual(after.body.tag, 'v1.2.1', JSON.stringify(after.body.checks, null, 2));
  assert.strictEqual(after.body.heldUntil, null);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
  assert.strictEqual(fx.g('rev-parse', 'v1.2.1^{commit}'), fx.g('rev-parse', 'HEAD'), 'the newest head, not the one that was first held');
  const again = cut(fx, ['--auto']);
  assert.deepStrictEqual([again.body.noop, again.body.heldUntil], [true, null], 'a late second wait starts no third');
});

test('#849 the brakes are read at the cut: a release-hold or a reopened grant added during the wait refuses', () => {
  const HOLD = JSON.stringify([{ number: 12, state: 'OPEN', body: '', title: 'x', labels: [{ name: 'release-hold' }] }]);
  const REOPENED = JSON.stringify({ ...GRANT_RECORD, comments: [...GRANT_RECORD.comments, { body: '↩ Decision reopened — ruled-by `Operator` · host `box` · 2026-10-03T00:00:00Z', createdAt: '2026-10-03T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'op' } }] });
  for (const [condition, pull] of [
    ['release-hold', (fx) => fs.writeFileSync(fx.issuesFile, HOLD)],
    ['final-grant', (fx) => fs.writeFileSync(path.join(fx.root, 'view-7.json'), REOPENED)],
  ]) {
    const fx = fastFixture();
    ageFinal(fx, 53);
    assert.ok(cut(fx, ['--auto']).body.heldUntil, `${condition}: the wait begins`);
    pull(fx);
    // Still inside the spacing, with the brake: nothing to wait for.
    assert.strictEqual(cut(fx, ['--auto']).body.heldUntil, null, `${condition}: a brake beside the spacing starts no wait`);
    ageFinal(fx, 61);
    const r = cut(fx, ['--auto']);
    assertRefused(fx, r, condition);
    assert.strictEqual(r.body.heldUntil, null);
    assert.deepStrictEqual(originTags(fx), ['v1.2.0'], `${condition}: nothing tagged`);
  }
});

// ---- #590: library-fast — the cut is the final, nothing deploys ----------------------------------

const LIB_YML = 'trunk: main\nexposure: released\nproduction: null\ndeploy: none\nstack: node\n' +
  'release:\n  route: library-fast\n  version-source: manifest\n';
const PKG = (v) => `${JSON.stringify({ name: 'lib', version: v }, null, 2)}\n`;

test('#590 library-fast --auto: a merge that bumps package.json is tagged final — no -rc, a full Release, stable moved, deploy: null', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'package.json': PKG('1.2.0') } });
  // The fixture's fix commit left package.json at the last final: nothing to release yet.
  const idle = cut(fx, ['--auto']);
  assert.strictEqual(idle.code, 0, idle.out + idle.err);
  assert.strictEqual(idle.body.noop, true, JSON.stringify(idle.body.checks, null, 2));
  assert.strictEqual(idle.body.checks.find((c) => c.condition === 'release-policy').ok, true);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);

  commit(fx, 'package.json', 'chore: release 1.2.1', PKG('1.2.1'));
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  assert.strictEqual(r.body.final, true);
  assert.strictEqual(r.body.route, 'library-fast');
  assert.strictEqual(r.body.deploy, null);
  assert.strictEqual(r.body.grant, null);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
  const created = fs.readFileSync(fx.releasesFile, 'utf8');
  assert.match(created, /^create v1\.2\.1 .*--latest/m);
  assert.doesNotMatch(created, /--prerelease/);
  assert.strictEqual(originBranch(fx, 'stable'), fx.g('rev-parse', 'HEAD'));
  assert.strictEqual(originBranch(fx, 'next'), null);
  assert.match(fx.g('tag', '-l', '--format=%(contents)', 'v1.2.1'), /library-fast — a library released per merge/);
  // Re-run on the same head: the route holding, not a second final.
  const again = cut(fx, ['--auto']);
  assert.strictEqual(again.code, 0, again.out + again.err);
  assert.strictEqual(again.body.noop, true);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});

test('#867 library-fast --auto: a docs-only range cuts nothing; the manifest bump then cuts one final with the docs in its notes', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'package.json': PKG('1.2.0') } });
  // Re-point the final at the fixture's fix, so ONLY documentation follows it.
  fx.g('tag', '-d', 'v1.2.0');
  fx.g('push', '-q', 'origin', ':refs/tags/v1.2.0');
  fx.g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  fx.g('push', '-q', 'origin', 'v1.2.0');
  commit(fx, 'README.md', 'docs: typo');

  const none = cut(fx, ['--auto']);
  assert.strictEqual(none.code, 0, none.out + none.err);
  assert.strictEqual(none.body.ok, false);
  assert.strictEqual(none.body.noop, true);
  assert.strictEqual(none.body.docsOnly, true);
  assert.strictEqual(none.body.tag, null);
  assert.strictEqual(none.body.version, null);
  assert.match(check(none, 'version').detail, /documentation-only range/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0']);

  commit(fx, 'package.json', 'chore: release 1.2.1', PKG('1.2.1'));
  const one = cut(fx, ['--auto']);
  assert.strictEqual(one.code, 0, one.out + one.err);
  assert.strictEqual(one.body.ok, true, JSON.stringify(one.body.checks, null, 2));
  assert.strictEqual(one.body.tag, 'v1.2.1');
  assert.strictEqual(one.body.final, true);
  assert.strictEqual(one.body.docsOnly, undefined);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
  const notes = fs.readFileSync(path.join(fx.root, 'notes-last.md'), 'utf8');
  assert.match(notes, /- docs: typo/);
  assert.match(notes, /- chore: release 1\.2\.1/);
});

test('#590 library-fast by hand (no --auto) tags the same final', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'package.json': PKG('1.2.0') } });
  commit(fx, 'package.json', 'feat: release 1.3.0', PKG('1.3.0'));
  const r = cut(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.3.0');
  assert.strictEqual(r.body.final, true);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.3.0']);
});

test('#590 library-fast with no final yet (the issue\'s measured case): release-policy passes, version stalls', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'package.json': PKG('0.1.0') }, lastFinal: null });
  const r = cut(fx, ['--dry']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  const policy = r.body.checks.find((c) => c.condition === 'release-policy');
  assert.strictEqual(policy.ok, true, policy.detail);
  assert.match(policy.detail, /route library-fast/);
  assert.deepStrictEqual(r.body.standing, ['version']);
  assert.deepStrictEqual(originTags(fx), []);
});

// ---- #620: a Cargo workspace root's [workspace.package] version is the manifest version ----------

const WS_CARGO = (v) => `[workspace]\nmembers = ["crates/a"]\nresolver = "2"\n\n[workspace.package]\nversion = "${v}"\nedition = "2021"\n`;

test('#620 library-fast: a workspace manifest at 0.11.0 over last final v0.2.0 tags v0.11.0, not a bump derived from tags', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'Cargo.toml': WS_CARGO('0.2.0') }, lastFinal: 'v0.2.0' });
  commit(fx, 'Cargo.toml', 'feat: release 0.11.0', WS_CARGO('0.11.0'));
  const r = cut(fx, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v0.11.0', JSON.stringify(r.body.checks, null, 2));
  const mv = r.body.checks.find((c) => c.condition === 'manifest-version');
  assert.strictEqual(mv.ok, true, mv.detail);
  assert.match(mv.detail, /Cargo\.toml 0\.11\.0/);
  assert.deepStrictEqual(originTags(fx), ['v0.2.0'], '--dry tags nothing');
});

test('#620 library-fast: a workspace version below the last final is refused, never tagged', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'Cargo.toml': WS_CARGO('0.2.0') }, lastFinal: 'v0.2.0' });
  commit(fx, 'Cargo.toml', 'fix: wrong version', WS_CARGO('0.1.9'));
  const r = cut(fx, ['--dry']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.body.checks.find((c) => c.condition === 'version').detail, /below the last final v0\.2\.0/);
  assert.deepStrictEqual(originTags(fx), ['v0.2.0']);
});

// ---- #733: a destructive schema change has a human path on a candidate route ---------------------

/**
 * A candidate-route repo whose gh also answers the tracker writes and `colab migration-grant`'s reads:
 * view-<N>.json, create (always #90), comment (body kept in comment-<N>.txt), close, label list, edit.
 */
function grantableCandidateFixture() {
  const fx = fixture();
  const ghPath = path.join(fx.bin, 'gh');
  const log = path.join(fx.root, 'gh-writes.log');
  const lines = fs.readFileSync(ghPath, 'utf8').split('\n');
  lines.splice(3, 0,
    `if [ "$1" = "issue" ] && [ "$2" = "view" ]; then [ -f "${fx.root}/view-$3.json" ] && { cat "${fx.root}/view-$3.json"; exit 0; }; echo '{"comments":[]}'; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "create" ]; then echo "create $*" >> "${log}"; echo "https://github.invalid/o/r/issues/90"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "comment" ]; then printf '%s' "$5" > "${fx.root}/comment-$3.txt"; echo "comment $3 $5" >> "${log}"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "close" ]; then echo "close $3" >> "${log}"; exit 0; fi`,
    `if [ "$1" = "issue" ] && [ "$2" = "edit" ]; then echo "edit $*" >> "${log}"; exit 0; fi`,
    `if [ "$1" = "label" ] && [ "$2" = "list" ]; then echo "${labels.MIGRATION_GRANT_LABEL}"; exit 0; fi`);
  fs.writeFileSync(ghPath, lines.join('\n'), { mode: 0o755 });
  fx.writes = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return fx;
}

const DROP_LEGACY = "<?php\nreturn new class extends Migration {\n  public function up(): void { Schema::table('users', fn ($t) => $t->dropColumn('legacy')); }\n};\n";

test('#733 candidate route, by hand: a refused destructive cut opens the tracking record and hands off the grant; the printed grant lets the next cut through, bound to its version', () => {
  const fx = grantableCandidateFixture();
  commit(fx, 'database/migrations/2026_09_14_drop_legacy.php', 'fix: retire the legacy column', DROP_LEGACY);
  const hand = ['--bump', 'patch', '--reason', 'hand cut after review'];

  // --dry reads, writes nothing, and still names the command (no tracking issue yet → placeholder).
  const dry = cut(fx, [...hand, '--dry']);
  assertRefused(fx, dry, 'schema-additive', /dropColumn.*a person lets it through with the migration grant on v1\.2\.1's tracking issue: COLAB_HUMAN=1 colab migration-grant <tracking issue> --branch v1\.2\.1/);
  assert.strictEqual(fx.writes(), '');

  // Without a grant: refused, standing, one tracking record opened for v1.2.1 and one hand-off posted.
  const r = cut(fx, hand);
  assertRefused(fx, r, 'schema-additive', /dropColumn/);
  assert.ok(r.body.standing.includes('schema-additive'));
  assert.strictEqual(r.body.handoff, 'COLAB_HUMAN=1 colab migration-grant 90 --branch v1.2.1');
  assert.match(fx.writes(), /^create issue create --title release: v1\.2\.1 --body <!-- colab:release version=v1\.2\.1 -->/m);
  assert.match(fx.writes(), /opened by `colab release cut`/);
  assert.match(fs.readFileSync(path.join(fx.root, 'comment-90.txt'), 'utf8'), /destructive schema change[\s\S]*COLAB_HUMAN=1 colab migration-grant 90 --branch v1\.2\.1/);

  // The tracker now returns that record; a re-run finds it instead of opening a second one.
  const releaseFinalize = require('./release-finalize');
  const tracking = { number: 90, state: 'OPEN', title: 'release: v1.2.1', labels: [],
    body: releaseFinalize.trackingBody({ version: 'v1.2.1', row: 'public-tool', final: 'auto', testPeriodDays: 3, openedBy: 'colab release cut' }) };
  fs.writeFileSync(fx.issuesFile, JSON.stringify([tracking]));
  fs.writeFileSync(path.join(fx.root, 'view-90.json'), JSON.stringify({ ...tracking, comments: [] }));
  const before = fx.writes().match(/^create /gm).length;
  assertRefused(fx, cut(fx, hand), 'schema-additive', /migration-grant 90 --branch v1\.2\.1/);
  assert.strictEqual(fx.writes().match(/^create /gm).length, before, 'a second run opens no second record');

  // A human runs the printed line, exactly as printed.
  const g = runPrinted(fx, r.body.handoff);
  assert.strictEqual(g.code, 0, g.out + g.err);
  assert.match(g.out, /Granted #90 .* release v1\.2\.1/);
  const posted = fs.readFileSync(path.join(fx.root, 'comment-90.txt'), 'utf8');
  fs.writeFileSync(path.join(fx.root, 'view-90.json'), JSON.stringify({
    ...tracking, labels: [{ name: labels.MIGRATION_GRANT_LABEL }],
    comments: [{ body: posted, createdAt: '2026-10-05T00:00:00Z', authorAssociation: 'OWNER', author: { login: 'op' } }],
  }));

  // A different version is not what the grant names: --bump minor computes v1.3.0, and refuses.
  const minor = cut(fx, ['--bump', 'minor', '--reason', 'hand cut', '--dry']);
  assertRefused(fx, minor, 'schema-additive', /--branch v1\.3\.0/);

  // The granted version cuts: a candidate, its row naming whose decision cleared it.
  const again = cut(fx, hand);
  assert.strictEqual(again.code, 0, again.out + again.err);
  assert.strictEqual(again.body.ok, true, JSON.stringify(again.body.checks, null, 2));
  assert.strictEqual(again.body.tag, 'v1.2.1-rc.1');
  assert.strictEqual(again.body.handoff, null);
  assert.match(again.body.checks.find((c) => c.condition === 'schema-additive').detail, /cleared by a person's decision: the migration grant on the tracking issue #90 for v1\.2\.1/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1-rc.1']);
  assert.doesNotMatch(fx.writes(), /^close /m, 'a candidate route keeps the record open for release finalize');
});

// ---- #785: --json is one document — the heavy-lane dispatch line never precedes it -----------------

test('#785 deploy-tag-fast --auto: the cut that dispatches the heavy lane writes the verdict alone on stdout; the dispatch line goes to stderr', () => {
  const heavyYml = 'name: CI (heavy)\non:\n  workflow_dispatch:\n    inputs:\n      ref:\n        type: string\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n';
  const fx = fastFixture({ files: { '.github/workflows/ci-heavy.yml': heavyYml } });
  const dispatched = path.join(fx.root, 'dispatched.log');
  const ghPath = path.join(fx.bin, 'gh');
  const lines = fs.readFileSync(ghPath, 'utf8').split('\n');
  lines.splice(3, 0, `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then echo "$*" >> "${dispatched}"; exit 0; fi`);
  fs.writeFileSync(ghPath, lines.join('\n'), { mode: 0o755 });
  const r = cut(fx, ['--auto']);
  assert.ok(fs.existsSync(dispatched), `the heavy lane was not dispatched: ${r.out}${r.err}`);
  assert.match(fs.readFileSync(dispatched, 'utf8'), /workflow run ci-heavy\.yml --ref main/);
  // The whole of stdout parses as the verdict — no prose ahead of it (the crash was `jq` reading this file).
  assert.doesNotThrow(() => JSON.parse(r.out), r.out);
  assert.ok(r.body && 'ok' in r.body, r.out);
  assert.match(r.err, /↻ dispatched ci-heavy\.yml on main at [0-9a-f]+/);
  assert.doesNotMatch(r.out, /dispatched/);
  // A final route waiting on its heavy lane is the route holding: a no-op, exit 0, the row says why.
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.noop, true);
  const row = r.body.checks.find((c) => c.condition === 'heavy-lane');
  assert.ok(row && row.ok === false, JSON.stringify(r.body.checks));
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], 'nothing is tagged before the heavy lane is green');
});

test('#785 a --json run that fails before a verdict keeps stdout free of prose too (the UserError goes to stderr)', () => {
  const fx = fixture();
  const r = cut(fx, ['--sha', 'not-a-sha']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out, '');
  assert.match(r.err, /--sha takes a commit sha/);
});

// ---- #845: on deploy-tag-fast a scheduled nightly never outranks the release's own heavy run -------

const HEAVY_WF_YML = 'name: CI (heavy)\non:\n  workflow_dispatch:\n    inputs:\n      ref:\n        type: string\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n';

/**
 * A deploy-tag-fast fixture with a heavy lane at the head, and a `gh workflow run` stub that records a
 * dispatch. `rows` are the heavy workflow's runs at the head, each carrying the trigger in `event`.
 */
function fastHeavyFixture(rows) {
  const fx = fastFixture({ files: { '.github/workflows/ci-heavy.yml': HEAVY_WF_YML } });
  const dispatched = path.join(fx.root, 'dispatched.log');
  const ghPath = path.join(fx.bin, 'gh');
  const lines = fs.readFileSync(ghPath, 'utf8').split('\n');
  lines.splice(3, 0, `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then echo "$*" >> "${dispatched}"; exit 0; fi`);
  fs.writeFileSync(ghPath, lines.join('\n'), { mode: 0o755 });
  // The light lane's green run (ci-green / full-suite) stays; only the heavy workflow's rows vary.
  setRuns(fx, [{ workflowName: 'ci', createdAt: '2026-12-26T09:50:00Z' }, ...rows]);
  fx.dispatched = dispatched;
  return fx;
}

const HEAVY_DISPATCH_GREEN = { workflowName: 'CI (heavy)', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', createdAt: '2026-12-26T09:56:00Z' };

test('#845 deploy-tag-fast --auto: a green dispatch with a newer unfinished nightly at the same sha tags the final', () => {
  const fx = fastHeavyFixture([
    HEAVY_DISPATCH_GREEN,
    { workflowName: 'CI (heavy)', event: 'schedule', status: 'in_progress', conclusion: null, createdAt: '2026-12-26T09:58:00Z' },
  ]);
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  const row = r.body.checks.find((c) => c.condition === 'heavy-lane');
  assert.match(row.detail, /heavy lane green at main@/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});

test('#845 deploy-tag-fast --auto: a green dispatch with a newer RED nightly at the same sha still tags the final', () => {
  const fx = fastHeavyFixture([
    HEAVY_DISPATCH_GREEN,
    { workflowName: 'CI (heavy)', event: 'schedule', status: 'completed', conclusion: 'failure', createdAt: '2026-12-26T09:58:00Z' },
  ]);
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});

test('#845 deploy-tag-fast --auto: a lone nightly reads none and --auto starts a heavy run (the start command is printed)', () => {
  const fx = fastHeavyFixture([
    { workflowName: 'CI (heavy)', event: 'schedule', status: 'completed', conclusion: 'success', createdAt: '2026-12-26T09:58:00Z' },
  ]);
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.noop, true);
  const row = r.body.checks.find((c) => c.condition === 'heavy-lane');
  assert.ok(row && row.ok === false, JSON.stringify(r.body.checks));
  assert.match(row.detail, /no heavy run at main@[0-9a-f]+ yet — start it: gh workflow run ci-heavy\.yml --ref main/);
  assert.ok(fs.existsSync(fx.dispatched), `the heavy lane was not dispatched: ${r.out}${r.err}`);
  assert.match(fs.readFileSync(fx.dispatched, 'utf8'), /workflow run ci-heavy\.yml --ref main/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0'], 'a lone nightly does not tag the final');
});

test('#845 library-fast --auto shares the read: a green dispatch with a newer unfinished nightly still tags the final', () => {
  const fx = fixture({ projectYml: LIB_YML, files: { 'package.json': PKG('1.2.0'), '.github/workflows/ci-heavy.yml': HEAVY_WF_YML } });
  commit(fx, 'package.json', 'chore: release 1.2.1', PKG('1.2.1'));
  setRuns(fx, [
    { workflowName: 'ci', createdAt: '2026-12-26T09:50:00Z' },
    HEAVY_DISPATCH_GREEN,
    { workflowName: 'CI (heavy)', event: 'schedule', status: 'in_progress', conclusion: null, createdAt: '2026-12-26T09:58:00Z' },
  ]);
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.tag, 'v1.2.1');
  assert.match(r.body.checks.find((c) => c.condition === 'heavy-lane').detail, /heavy lane green at main@/);
  assert.deepStrictEqual(originTags(fx), ['v1.2.0', 'v1.2.1']);
});


// ---- #869: the first stable version, cut through the real CLI -----------------------------------

const FS_YML = RELEASED_YML + 'release:\n  first-stable: 7\n';
const LIB_FS_YML = LIB_YML + '  first-stable: 7\n';

/** The issue view `gh` returns for #7: a recorded decision whose body names v1.0.0. */
function firstStableIssue(fx, body = 'First stable version: v1.0.0\n\nWhy: the API is settled.', extra = []) {
  const at = '2026-10-02T00:00:00Z';
  const rec = {
    state: 'CLOSED', labels: [{ name: 'decision-recorded' }],
    comments: [
      { body: decisionRecord.decisionCommentBody('Boss', '-', 'box', at, body), createdAt: at, authorAssociation: 'OWNER', author: { login: 'boss' } },
      ...extra,
    ],
  };
  fs.writeFileSync(path.join(fx.root, 'issue-view-7.json'), JSON.stringify(rec));
}

test('#869: --auto and a hand cut both make v1.0.0-rc.1, then -rc.2; the release page names the decision issue', () => {
  const auto = fixture({ projectYml: FS_YML, lastFinal: 'v0.4.2' });
  firstStableIssue(auto);
  const a = cut(auto, ['--auto']);
  assert.strictEqual(a.code, 0, a.out + a.err);
  assert.strictEqual(a.body.tag, 'v1.0.0-rc.1', JSON.stringify(a.body.checks, null, 2));
  assert.strictEqual(a.body.final, false);
  assert.deepStrictEqual(a.body.versionDecision, { issue: 7, ruledBy: 'Boss' });
  assert.ok(a.body.created);
  assert.deepStrictEqual(originTags(auto), ['v0.4.2', 'v1.0.0-rc.1']);
  const notes = fs.readFileSync(path.join(auto.root, 'notes-last.md'), 'utf8');
  assert.match(notes, /Version decided by: release\.first-stable -> decision #7, ruled by Boss/);
  assert.match(fs.readFileSync(auto.releasesFile, 'utf8'), /^create v1\.0\.0-rc\.1 .*--prerelease/m);
  commit(auto, 'fix.js', 'fix: after rc.1');
  const a2 = cut(auto, ['--auto']);
  assert.strictEqual(a2.code, 0, a2.out + a2.err);
  assert.strictEqual(a2.body.tag, 'v1.0.0-rc.2');
  assert.deepStrictEqual(originTags(auto).filter((t) => t.startsWith('v1.0.0-rc.')), ['v1.0.0-rc.1', 'v1.0.0-rc.2']);

  const hand = fixture({ projectYml: FS_YML, lastFinal: 'v0.4.2' });
  firstStableIssue(hand);
  const h = cut(hand);
  assert.strictEqual(h.code, 0, h.out + h.err);
  assert.strictEqual(h.body.tag, 'v1.0.0-rc.1', JSON.stringify(h.body.checks, null, 2));
  assert.strictEqual(h.body.final, false);
  assert.deepStrictEqual(h.body.versionDecision, { issue: 7, ruledBy: 'Boss' });
  assert.match(fs.readFileSync(path.join(hand.root, 'notes-last.md'), 'utf8'), /decision #7, ruled by Boss/);
});

test('#869: gh issue view failing under --auto refuses, exit 1, no tag on origin', () => {
  const fx = fixture({ projectYml: FS_YML, lastFinal: 'v0.4.2' });
  const r = cut(fx, ['--auto']);
  assertRefused(fx, r, 'version', /v0\.4\.2 -> v1\.0\.0 refused: .*could not be read/);
  assert.deepStrictEqual(originTags(fx), ['v0.4.2']);
});

test('#869: a decision reopened after rc.1 gives no rc.2 and no 0.x tag', () => {
  const fx = fixture({ projectYml: FS_YML, lastFinal: 'v0.4.2' });
  firstStableIssue(fx);
  const first = cut(fx, []);
  assert.strictEqual(first.code, 0, first.out + first.err);
  assert.strictEqual(first.body.tag, 'v1.0.0-rc.1');
  const later = '2026-10-03T00:00:00Z';
  firstStableIssue(fx, 'First stable version: v1.0.0', [
    { body: decisionRecord.reopenCommentBody('Boss', 'box', later, 'not settled yet'), createdAt: later, authorAssociation: 'OWNER', author: { login: 'boss' } },
  ]);
  commit(fx, 'fix.js', 'fix: after rc.1');
  const r = cut(fx, ['--dry']);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(check(r, 'version').detail, /v0\.4\.2 -> v1\.0\.0 refused: .*reopened/);
  assert.deepStrictEqual(originTags(fx).filter((t) => /^v1\.0\.|^v0\.4\.3/.test(t)), ['v1.0.0-rc.1'], 'no rc.2 and no 0.x tag');
});

test('#869 library-fast: a live decision cuts v1.0.0-rc.1 as a pre-release candidate, stable not moved, nothing announced', () => {
  const fx = fixture({ projectYml: LIB_FS_YML, files: { 'package.json': PKG('0.4.2') }, lastFinal: 'v0.4.2' });
  firstStableIssue(fx);
  commit(fx, 'package.json', 'feat: release 1.0.0', PKG('1.0.0'));
  const r = cut(fx, ['--auto']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(r.body.tag, 'v1.0.0-rc.1', JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(r.body.final, false);
  assert.deepStrictEqual(r.body.versionDecision, { issue: 7, ruledBy: 'Boss' });
  const created = fs.readFileSync(fx.releasesFile, 'utf8');
  assert.match(created, /^create v1\.0\.0-rc\.1 .*--prerelease --latest=false/m);
  assert.strictEqual(r.body.announced, null, 'nothing announced');
  assert.strictEqual(originBranch(fx, 'stable'), null, 'stable is not moved by a candidate');
  assert.deepStrictEqual(originTags(fx), ['v0.4.2', 'v1.0.0-rc.1']);
  assert.ok(!fs.existsSync(path.join(fx.root, 'gh-writes.log')), 'no tracker announcement');
  const notes = fs.readFileSync(path.join(fx.root, 'notes-last.md'), 'utf8');
  assert.match(notes, /Version decided by: release\.first-stable -> decision #7, ruled by Boss/);
  assert.match(notes, /Migration: none needed — no breaking change found since v0\.4\.2/);
});

// ---- #887: a run read above 1 MiB, and an unread result that says so --------------------------

test('#887: a REST answer above 1 MiB (87 runs, the green push run oldest) passes ci-green', () => {
  const fx = fixture();
  const sha = fx.g('rev-parse', 'HEAD');
  const iso = '2027-01-01T01:00:00Z';
  const pad = 'x'.repeat(14000);
  const skipped = Array.from({ length: 86 }, (_, i) => ({
    id: 500 + i, name: 'label-sync', status: 'completed', conclusion: 'skipped', event: 'issues',
    head_sha: sha, head_branch: 'main', workflow_id: 9, run_attempt: 1,
    created_at: iso, updated_at: iso, run_started_at: iso, note: pad,
  }));
  const green = {
    id: 100, name: 'ci', status: 'completed', conclusion: 'success', event: 'push',
    head_sha: sha, head_branch: 'main', workflow_id: 7, run_attempt: 1,
    created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T00:10:00Z', run_started_at: '2027-01-01T00:00:00Z',
  };
  const body = JSON.stringify({ total_count: 87, workflow_runs: [...skipped, green] });
  assert.ok(Buffer.byteLength(body) > 1024 * 1024, `stub answer is ${Buffer.byteLength(body)} bytes, needs > 1 MiB`);
  fs.writeFileSync(path.join(fx.root, 'api-runs.json'), body);
  const r = cut(fx, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.ok(r.body, `no JSON: ${r.out}${r.err}`);
  assert.strictEqual(check(r, 'ci-green').ok, true, JSON.stringify(r.body.checks, null, 2));
  assert.strictEqual(check(r, 'full-suite').ok, true, JSON.stringify(r.body.checks, null, 2));
});

test('#887: a full fallback window of skipped runs with no verifying run reads "could not be read", not "CI is not wired for this ref"', () => {
  const fx = fixture();
  const sha = fx.g('rev-parse', 'HEAD');
  const iso = '2027-01-01T02:00:00Z';
  // 10 rows = the fallback window's limit: full, every row a skipped `issues` run, nothing verifying
  const rows = Array.from({ length: 10 }, (_, i) => ({
    headSha: sha, status: 'completed', conclusion: 'skipped', workflowName: 'label-sync', event: 'issues',
    createdAt: iso, databaseId: 400 + i,
  }));
  fs.writeFileSync(fx.runsFile, JSON.stringify(rows));
  const r = spawnSync('node', [COLAB, 'trunk-ci', '--repo', fx.work, '--fresh', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-release-cut-test' },
  });
  let body = null;
  try { body = JSON.parse(r.stdout); } catch (_) { /* asserted below */ }
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.ok(body, `no JSON: ${r.stdout}${r.stderr}`);
  assert.strictEqual(body.verdict, 'UNREADABLE');
  assert.match(body.detail, /could not be read/);
  assert.doesNotMatch(body.detail, /CI is not wired for this ref/);
});
