'use strict';
/**
 * #503: only runs that VERIFY the code count toward a sha's CI verdict. The measured case: CI green at
 * trunk's head, then `Release (auto)` (workflow_run-triggered, ~20–30 min: cut a candidate, publish,
 * deploy to staging) still in progress at the same sha — ship read the sha as "still running" and four
 * green, graded candidates waited behind the release lane.
 *
 * Unit half: tools/lib/verify-runs.js + git.summarizeRunsForCommit's opt-in. CLI half: the real
 * `colab trunk-ci` / `colab ship --dry` on a fixture repo, fake `gh` answering `run list` — the same
 * shape as trunk-ci-verb.test.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const vr = require('./verify-runs');
const git = require('./git');

const SHA = 'a'.repeat(40);
const r = (workflowName, event, conclusion, id, status = 'completed') =>
  ({ headSha: SHA, status, conclusion, createdAt: `2026-10-05T15:1${id % 10}:00Z`, databaseId: id, workflowName, event });

// ---- unit: the policy --------------------------------------------------------------------------

test('#503 default: push / pull_request / merge_group count; workflow_run, schedule, dispatch, release are set aside', () => {
  const p = vr.parsePolicy({});
  for (const ev of ['push', 'pull_request', 'pull_request_target', 'merge_group']) assert.strictEqual(vr.setAsideReason(r('CI', ev), p), null, ev);
  for (const ev of ['workflow_run', 'schedule', 'workflow_dispatch', 'release', 'deployment', 'repository_dispatch']) {
    assert.strictEqual(vr.setAsideReason(r('X', ev), p), `event: ${ev}`, ev);
  }
});

test('#503 a row with no event field is counted — absence never excludes', () => {
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI' }, vr.parsePolicy({})), null);
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI', event: null }, vr.parsePolicy({})), null);
});

test('#503 ship-gate-workflows: exactly the named workflows count, whatever their trigger', () => {
  const p = vr.parsePolicy({ 'ship-gate-workflows': ['CI', 'Nightly'] });
  assert.strictEqual(vr.setAsideReason(r('Nightly', 'schedule'), p), null);
  assert.strictEqual(vr.setAsideReason(r('CI', 'push'), p), null);
  assert.strictEqual(vr.setAsideReason(r('Lint', 'push'), p), 'not in ship-gate-workflows');
});

test('#503 ship-ignore-workflows sets a push-triggered workflow aside, and wins over the gate list', () => {
  const p = vr.parsePolicy({ 'ship-ignore-workflows': ['Deploy'] });
  assert.strictEqual(vr.setAsideReason(r('Deploy', 'push'), p), 'ship-ignore-workflows');
  assert.strictEqual(vr.setAsideReason(r('CI', 'push'), p), null);
  const both = vr.parsePolicy({ 'ship-gate-workflows': ['CI', 'Deploy'], 'ship-ignore-workflows': 'Deploy' });
  assert.strictEqual(vr.setAsideReason(r('Deploy', 'push'), both), 'ship-ignore-workflows');
});

test('#503 an invalid key is a problem and is ignored by the reader (default rule applies)', () => {
  for (const bad of [[], 'x'.length, [''], [3], {}]) {
    const p = vr.parsePolicy({ 'ship-gate-workflows': bad });
    assert.strictEqual(p.valid, false, JSON.stringify(bad));
    assert.strictEqual(p.gate, null);
    assert.ok(p.problems[0].includes('ship-gate-workflows'));
  }
  const p = vr.parsePolicy({ 'ship-gate-workflows': [], 'ship-ignore-workflows': ['Deploy'] });
  assert.strictEqual(vr.setAsideReason(r('Release', 'workflow_run'), p), 'event: workflow_run');
});

// ---- #806: a declared name matches the workflow's own `name:`, not the run's title --------------

// The caller's resolver (`policy.workflowNameOf`): a row's workflow resolved by its file path — the
// shape tools/colab's verifyingPolicy supplies (a `gh run list` row, with no path, resolves by id).
const byPath = (map) => (row) => (row && row.workflowPath && Object.prototype.hasOwnProperty.call(map, row.workflowPath) ? map[row.workflowPath] : null);

test('#806 a titled run of a GATED workflow is counted; a different workflow whose title matches is not', () => {
  const p = { ...vr.parsePolicy({ 'ship-gate-workflows': ['CI'] }), workflowNameOf: byPath({ '.github/workflows/ci.yml': 'CI', '.github/workflows/other.yml': 'Other' }) };
  // The workflow IS CI (its file is ci.yml) — its run is titled `CI · main`, and it counts.
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push' }, p), null);
  // A DIFFERENT workflow whose run title happens to equal the declared name must not count: the row's
  // own `name:` is `Other`, whatever the run is titled.
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI', workflowPath: '.github/workflows/other.yml', workflowId: 6, event: 'push' }, p), 'not in ship-gate-workflows');
  const s = git.summarizeRunsForCommit([
    { headSha: SHA, status: 'completed', conclusion: 'success', databaseId: 5, workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push' },
  ], SHA, { verifying: p });
  assert.strictEqual(s.status, 'completed');
  assert.strictEqual(s.conclusion, 'success');
  assert.strictEqual(s.setAside, undefined);
});

test('#806 a titled run of an IGNORED workflow is set aside', () => {
  const p = { ...vr.parsePolicy({ 'ship-ignore-workflows': ['Deploy'] }), workflowNameOf: byPath({ '.github/workflows/deploy.yml': 'Deploy' }) };
  assert.strictEqual(vr.setAsideReason({ workflowName: 'Deploy · main', workflowPath: '.github/workflows/deploy.yml', workflowId: 7, event: 'push' }, p), 'ship-ignore-workflows');
});

test('#806 ownWorkflowName resolves by id or path; the title is kept when it cannot', () => {
  const p = { workflowNameOf: (row) => (row.workflowId === 5 ? 'CI' : null) };
  assert.strictEqual(vr.ownWorkflowName({ workflowName: 'CI · main', workflowId: 5 }, p), 'CI');
  assert.strictEqual(vr.ownWorkflowName({ workflowName: 'CI · main' }, p), 'CI · main', 'no id, no path → the title, and the resolver is not consulted');
  assert.strictEqual(vr.ownWorkflowName({ workflowName: 'CI · main', workflowPath: '.github/workflows/x.yml' }, p), 'CI · main', 'a resolver that cannot answer → the title');
  assert.strictEqual(vr.ownWorkflowName({ workflowName: 'CI · main', workflowId: 5 }, null), 'CI · main', 'no resolver (the pre-#806 policy shape) → the title');
});

test('#806 a row with no workflow id or path keeps today\'s name comparison', () => {
  let calls = 0;
  const p = { ...vr.parsePolicy({ 'ship-gate-workflows': ['CI'] }), workflowNameOf: () => { calls++; return 'CI'; } };
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI', event: 'push' }, p), null);
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI · main', event: 'push' }, p), 'not in ship-gate-workflows');
  assert.strictEqual(calls, 0, 'the title decides when the row identifies no workflow');
  // Without the resolver at all, the title is compared — the pre-#806 reading, on every row.
  const bare = vr.parsePolicy({ 'ship-gate-workflows': ['CI'] });
  assert.strictEqual(vr.setAsideReason({ workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push' }, bare), 'not in ship-gate-workflows');
});

test('#806 a resolver that returns null or throws falls back to the title — exactly the pre-#806 comparison', () => {
  for (const fn of [() => null, () => { throw new Error('x'); }]) {
    const p = { ...vr.parsePolicy({ 'ship-gate-workflows': ['CI'] }), workflowNameOf: fn };
    assert.strictEqual(vr.setAsideReason({ workflowName: 'CI', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push' }, p), null);
    // NOT a safe no-op: a run whose title differs from its workflow's own `name:` IS set aside —
    // the false reading #806 exists to fix, so a production lookup must not silently answer null.
    assert.strictEqual(vr.setAsideReason({ workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push' }, p), 'not in ship-gate-workflows');
  }
});

test('#806 the lost-push rescue matches a titled dispatch run of the push-verifying workflow', () => {
  const p = { ...vr.parsePolicy({}), dispatchVerifies: () => ['CI'], workflowNameOf: byPath({ '.github/workflows/ci.yml': 'CI' }) };
  const s = vr.splitVerifying([
    { headSha: SHA, status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'workflow_dispatch' },
  ], p);
  assert.strictEqual(s.counted.length, 1);
  assert.strictEqual(s.setAside.length, 0);
  assert.strictEqual(s.dispatchCounted[0].databaseId, 1);
  // A titled PUSH run of the SAME workflow is seen as the sibling, so the dispatch is not rescued.
  const s2 = vr.splitVerifying([
    { headSha: SHA, status: 'completed', conclusion: 'failure', databaseId: 1, workflowName: 'CI · main', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'push' },
    { headSha: SHA, status: 'completed', conclusion: 'success', databaseId: 2, workflowName: 'CI · feat', workflowPath: '.github/workflows/ci.yml', workflowId: 5, event: 'workflow_dispatch' },
  ], p);
  assert.deepStrictEqual(s2.counted.map((x) => x.databaseId), [1]);
  assert.strictEqual(s2.setAside[0].setAsideWhy, 'event: workflow_dispatch');
});

// ---- unit: the summarizer opt-in ---------------------------------------------------------------

test('#503 the measured case: CI green + Release (auto) in progress → green with the policy, in_progress without', () => {
  const rows = [r('Release (auto)', 'workflow_run', null, 2, 'in_progress'), r('CI', 'push', 'success', 1)];
  const before = git.summarizeRunsForCommit(rows, SHA);
  assert.strictEqual(before.status, 'in_progress', 'without the opt-in nothing changes');
  assert.strictEqual(before.setAside, undefined);
  const after = git.summarizeRunsForCommit(rows, SHA, { verifying: vr.parsePolicy({}) });
  assert.strictEqual(after.status, 'completed');
  assert.strictEqual(after.conclusion, 'success');
  assert.strictEqual(after.runCount, 1);
  assert.deepStrictEqual(after.setAside, [{ workflowName: 'Release (auto)', status: 'in_progress', conclusion: null, databaseId: 2, why: 'event: workflow_run' }]);
});

test('#503 a failed release run does not turn the sha red', () => {
  const rows = [r('Release (auto)', 'workflow_run', 'failure', 2), r('CI', 'push', 'success', 1)];
  const s = git.summarizeRunsForCommit(rows, SHA, { verifying: vr.parsePolicy({}) });
  assert.strictEqual(s.conclusion, 'success');
});

test('#503 a red verifying run is still red, whatever is set aside beside it', () => {
  const rows = [r('Release (auto)', 'schedule', 'success', 2), r('CI', 'push', 'failure', 1)];
  const s = git.summarizeRunsForCommit(rows, SHA, { verifying: vr.parsePolicy({}) });
  assert.strictEqual(s.conclusion, 'failure');
});

test('#503 only post-CI runs at the sha → none (the verifying run has not appeared), never green', () => {
  const s = git.summarizeRunsForCommit([r('Release (auto)', 'workflow_run', 'success', 2)], SHA, { verifying: vr.parsePolicy({}) });
  assert.strictEqual(s.status, 'none');
  assert.strictEqual(s.setAside.length, 1);
});

test('#503 setAsideNote names each run and why; empty when nothing was set aside', () => {
  assert.strictEqual(vr.setAsideNote(undefined), '');
  assert.strictEqual(vr.setAsideNote([]), '');
  const n = vr.setAsideNote([{ workflowName: 'Release (auto)', status: 'in_progress', conclusion: null, databaseId: 9, why: 'event: workflow_run' }]);
  assert.match(n, /set aside 1 run that does not verify the code/);
  assert.match(n, /Release \(auto\) \(in_progress, run 9; event: workflow_run\)/);
});

// ---- unit: the lost-push rescue (#567) ---------------------------------------------------------

const CI_YML = 'name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          npm test\n';
const RELEASE_YML = 'name: Release (auto)\non:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\n  workflow_dispatch:\n';

test('#567 workflowTriggers: push/PR-triggered workflows verify; release lanes and tags-only pushes do not', () => {
  assert.deepStrictEqual(vr.workflowTriggers(CI_YML), { name: 'CI', verifiesBranches: true });
  assert.deepStrictEqual(vr.workflowTriggers(RELEASE_YML), { name: 'Release (auto)', verifiesBranches: false });
  assert.deepStrictEqual(vr.workflowTriggers('on: [push, workflow_dispatch]\n'), { name: null, verifiesBranches: true });
  assert.deepStrictEqual(vr.workflowTriggers("name: 'Lint' # c\non: pull_request\n"), { name: 'Lint', verifiesBranches: true });
  assert.deepStrictEqual(vr.workflowTriggers('name: CI\n"on":\n  - push\n  - workflow_dispatch\n'), { name: 'CI', verifiesBranches: true });
  assert.deepStrictEqual(vr.workflowTriggers('name: Tag\non:\n  push:\n    tags: ["v*"]\n  workflow_dispatch:\n'), { name: 'Tag', verifiesBranches: false });
  assert.deepStrictEqual(vr.workflowTriggers('name: Mixed\non:\n  push:\n    tags: ["v*"]\n    branches: [main]\n'), { name: 'Mixed', verifiesBranches: true });
  assert.deepStrictEqual(vr.workflowTriggers('name: Nightly\non:\n  schedule:\n    - cron: "0 0 * * *"\n'), { name: 'Nightly', verifiesBranches: false });
  assert.strictEqual(vr.workflowTriggers('name: no triggers\n'), null);
});

// ---- #769: a push trigger verifies only on a branch its filter matches ---------------------------

const UPLOAD_YML = "name: Upload\non:\n  workflow_run:\n    workflows: [\"CI\"]\n    types: [completed]\n    branches: [main]\n  push:\n    branches: ['**', '!main']\n    paths: ['.github/workflows/upload.yml', 'scripts/upload.sh']\n  workflow_dispatch:\n";
const UPLOAD_IGNORE_YML = 'name: Upload\non:\n  push:\n    branches-ignore: [main]\n  workflow_dispatch:\n';

test('#769 workflowTriggers(text, trunk): a push whose branch filter excludes trunk does not verify there', () => {
  assert.deepStrictEqual(vr.workflowTriggers(UPLOAD_YML, 'main'), { name: 'Upload', verifiesBranches: false });
  assert.deepStrictEqual(vr.workflowTriggers(UPLOAD_IGNORE_YML, 'main'), { name: 'Upload', verifiesBranches: false });
  // The same text read for a feature branch (or with no branch at all) still verifies.
  assert.strictEqual(vr.workflowTriggers(UPLOAD_YML, 'feat/x-1').verifiesBranches, true);
  assert.strictEqual(vr.workflowTriggers(UPLOAD_YML).verifiesBranches, true, 'no branch given → the #567 reading');
  // The #567 cases keep counting: branches [main], a bare push, a pull_request, a merge_group.
  assert.strictEqual(vr.workflowTriggers(CI_YML, 'main').verifiesBranches, true);
  assert.strictEqual(vr.workflowTriggers('name: B\non: [push, workflow_dispatch]\n', 'main').verifiesBranches, true);
  assert.strictEqual(vr.workflowTriggers('name: P\non: pull_request\n', 'main').verifiesBranches, true);
  assert.strictEqual(vr.workflowTriggers('name: M\non:\n  merge_group:\n  push:\n    branches: [dev]\n', 'main').verifiesBranches, true);
  // A push that excludes trunk beside a pull_request trigger still verifies through the PR.
  assert.strictEqual(vr.workflowTriggers('name: P\non:\n  pull_request:\n  push:\n    branches-ignore: [main]\n', 'main').verifiesBranches, true);
  // A filter it cannot read keeps the old reading (counted), never a silent exclusion.
  assert.strictEqual(vr.workflowTriggers('name: U\non:\n  push:\n    branches: [\'a[\']\n', 'main').verifiesBranches, true);
  assert.strictEqual(vr.workflowTriggers('name: F\non:\n  push: { branches: [dev] }\n', 'main').verifiesBranches, true);
  // A trunk name that is not `main` is matched the same way.
  assert.strictEqual(vr.workflowTriggers('name: D\non:\n  push:\n    branches: [dev]\n', 'dev').verifiesBranches, true);
  assert.strictEqual(vr.workflowTriggers('name: D\non:\n  push:\n    branches: [dev]\n', 'main').verifiesBranches, false);
});

test('#567 a dispatch of the push-verifying workflow counts when that workflow has no push run at the sha', () => {
  const p = { ...vr.parsePolicy({}), dispatchVerifies: () => ['CI'] };
  const s = vr.splitVerifying([r('CI', 'workflow_dispatch', 'success', 1)], p);
  assert.strictEqual(s.counted.length, 1);
  assert.strictEqual(s.setAside.length, 0);
  assert.strictEqual(s.dispatchCounted[0].databaseId, 1);
  const sum = git.summarizeRunsForCommit([r('CI', 'workflow_dispatch', 'success', 1)], SHA, { verifying: p });
  assert.strictEqual(sum.status, 'completed');
  assert.strictEqual(sum.conclusion, 'success');
  assert.strictEqual(sum.setAside, undefined);
  assert.deepStrictEqual(sum.dispatchCounted, [{ workflowName: 'CI', status: 'completed', conclusion: 'success', databaseId: 1 }]);
  assert.match(vr.dispatchCountedNote(sum.dispatchCounted), /counted 1 workflow_dispatch run .*lost push event, #567\): CI \(run 1\)/);
});

test('#567 the rescue stays narrow: push sibling present, non-verifying workflow, no resolver, unreadable tree', () => {
  // A push run of the same workflow exists → it is the verdict; the dispatch stays set aside.
  let calls = 0;
  const p = { ...vr.parsePolicy({}), dispatchVerifies: () => { calls++; return ['CI']; } };
  const s1 = vr.splitVerifying([r('CI', 'push', 'failure', 1), r('CI', 'workflow_dispatch', 'success', 2)], p);
  assert.deepStrictEqual(s1.counted.map((x) => x.databaseId), [1]);
  assert.strictEqual(s1.setAside[0].setAsideWhy, 'event: workflow_dispatch');
  assert.strictEqual(calls, 0, 'resolver not consulted when no candidate needs it');
  // A dispatch of a workflow that is not push-verifying (a release lane) stays set aside.
  const s2 = vr.splitVerifying([r('Release (auto)', 'workflow_dispatch', 'success', 3)], p);
  assert.strictEqual(s2.counted.length, 0);
  assert.strictEqual(s2.setAside[0].setAsideWhy, 'event: workflow_dispatch');
  // No resolver (the pre-#567 policy shape) → unchanged behaviour.
  const s3 = vr.splitVerifying([r('CI', 'workflow_dispatch', 'success', 4)], vr.parsePolicy({}));
  assert.strictEqual(s3.counted.length, 0);
  // Resolver returns null or throws → fail closed.
  for (const bad of [() => null, () => { throw new Error('x'); }]) {
    const s4 = vr.splitVerifying([r('CI', 'workflow_dispatch', 'success', 5)], { ...vr.parsePolicy({}), dispatchVerifies: bad });
    assert.strictEqual(s4.counted.length, 0);
  }
  // ship-ignore-workflows still wins: an ignored workflow is never rescued.
  const s5 = vr.splitVerifying([r('CI', 'workflow_dispatch', 'success', 6)], { ...vr.parsePolicy({ 'ship-ignore-workflows': ['CI'] }), dispatchVerifies: () => ['CI'] });
  assert.strictEqual(s5.counted.length, 0);
  assert.strictEqual(s5.setAside[0].setAsideWhy, 'ship-ignore-workflows');
  // A red dispatch is counted as red — the rescue measures, it does not forgive.
  const sum = git.summarizeRunsForCommit([r('CI', 'workflow_dispatch', 'failure', 7)], SHA, { verifying: p });
  assert.strictEqual(sum.conclusion, 'failure');
});

// ---- CLI: trunk-ci and ship --dry read the same policy -----------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');
const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });
const BASE_YML = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n';

function fixture(extraYml = '', files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-verify-runs-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  fs.mkdirSync(home);
  const when = new Date(Date.now() - 60 * 60000).toISOString();
  const env = { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when };
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' });
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'colab verify-runs test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), BASE_YML + extraYml);
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), body);
  }
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const sha = g(work, 'rev-parse', 'HEAD').trim();
  g(work, 'checkout', '-q', '-b', 'feat/x-1');
  fs.writeFileSync(path.join(work, 'g.txt'), 'x\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'feat: x');
  g(work, 'checkout', '-q', 'main');
  const rowsFile = path.join(root, 'rows.json');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in to github.com (fixture)" >&2; exit 0; fi',
    `if [ "$1" = "run" ] && [ "$2" = "list" ]; then cat "${rowsFile}"; exit 0; fi`,
    'echo "fixture gh: refusing $*" >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });
  const runEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, COLAB_HOME: home, COLAB_SESSION: 'sess-503', COLAB_SESSION_NAME: '', COLAB_TRUNK_CI_TTL: '0' };
  return { work, sha, runEnv, setRows: (rows) => fs.writeFileSync(rowsFile, JSON.stringify(rows)) };
}

function trunkCi(fx) {
  const res = spawnSync('node', [COLAB, 'trunk-ci', '--repo', fx.work, '--json'], { encoding: 'utf8', env: fx.runEnv });
  return JSON.parse(res.stdout);
}
function shipRow(fx) {
  const res = spawnSync('node', [COLAB, 'ship', '--branch', 'feat/x-1', '--repo', fx.work, '--dry', '--json'], { encoding: 'utf8', env: fx.runEnv });
  return JSON.parse(res.stdout).checks.find((c) => c.name === 'trunk CI green');
}
const row = (sha, workflowName, event, conclusion, id, status = 'completed') =>
  ({ headSha: sha, status, conclusion, createdAt: `2026-10-05T15:1${id % 10}:00Z`, databaseId: id, workflowName, event });

test('#503 CLI: CI green + Release (auto) in progress → trunk-ci GREEN, ship row ok, both name the set-aside run', () => {
  const fx = fixture();
  fx.setRows([row(fx.sha, 'Release (auto)', 'workflow_run', null, 2, 'in_progress'), row(fx.sha, 'CI', 'push', 'success', 1)]);
  const t = trunkCi(fx);
  assert.strictEqual(t.verdict, 'GREEN', JSON.stringify(t));
  assert.match(t.detail, /set aside 1 run .*Release \(auto\).*event: workflow_run/);
  assert.strictEqual(t.setAside[0].workflowName, 'Release (auto)');
  const s = shipRow(fx);
  assert.strictEqual(s.ok, true, JSON.stringify(s));
  assert.strictEqual(s.detail, t.detail, 'one function, one detail');
});

test('#503 CLI: ship-gate-workflows makes a dispatch-triggered workflow count again', () => {
  const fx = fixture('ship-gate-workflows: [CI, Release (auto)]\n');
  fx.setRows([row(fx.sha, 'Release (auto)', 'workflow_run', 'failure', 2), row(fx.sha, 'CI', 'push', 'success', 1)]);
  assert.strictEqual(trunkCi(fx).verdict, 'RED');
});

test('#503 CLI: ship-ignore-workflows sets a push-triggered deploy aside', () => {
  const fx = fixture('ship-ignore-workflows: [Deploy]\n');
  fx.setRows([row(fx.sha, 'Deploy', 'push', null, 2, 'in_progress'), row(fx.sha, 'CI', 'push', 'success', 1)]);
  const t = trunkCi(fx);
  assert.strictEqual(t.verdict, 'GREEN', JSON.stringify(t));
  assert.match(t.detail, /Deploy \(in_progress, run 2; ship-ignore-workflows\)/);
});

test('#567 CLI: lost push — only a dispatch of CI at trunk\'s sha → trunk-ci GREEN and ship row ok, naming the rescue', () => {
  const fx = fixture('', { '.github/workflows/ci.yml': CI_YML, '.github/workflows/release.yml': RELEASE_YML });
  fx.setRows([row(fx.sha, 'CI', 'workflow_dispatch', 'success', 1)]);
  const t = trunkCi(fx);
  assert.strictEqual(t.verdict, 'GREEN', JSON.stringify(t));
  assert.match(t.detail, /lost push event, #567\): CI \(run 1\)/);
  assert.strictEqual(t.dispatchCounted[0].workflowName, 'CI');
  const s = shipRow(fx);
  assert.strictEqual(s.ok, true, JSON.stringify(s));
});

test('#567 CLI: a dispatch of the release lane alone still reads NONE — the rescue is per workflow definition', () => {
  const fx = fixture('', { '.github/workflows/ci.yml': CI_YML, '.github/workflows/release.yml': RELEASE_YML });
  fx.setRows([row(fx.sha, 'Release (auto)', 'workflow_dispatch', 'success', 2)]);
  const t = trunkCi(fx);
  assert.notStrictEqual(t.verdict, 'GREEN', JSON.stringify(t));
  assert.match(t.detail, /Release \(auto\) \(success, run 2; event: workflow_dispatch\)/);
});

test('#769 CLI: a red manual dispatch of a post-CI upload lane (push excludes trunk) is set aside — trunk-ci GREEN', () => {
  const fx = fixture('', { '.github/workflows/ci.yml': CI_YML, '.github/workflows/upload.yml': UPLOAD_YML });
  fx.setRows([row(fx.sha, 'CI', 'push', 'success', 1), row(fx.sha, 'Upload', 'workflow_dispatch', 'failure', 2)]);
  const t = trunkCi(fx);
  assert.strictEqual(t.verdict, 'GREEN', JSON.stringify(t));
  assert.match(t.detail, /set aside 1 run that does not verify the code \(post-CI release\/deploy lane, #503\): Upload \(failure, run 2; event: workflow_dispatch\)/);
  assert.ok(!t.dispatchCounted || t.dispatchCounted.length === 0, 'the dispatch was not rescued');
  assert.strictEqual(shipRow(fx).ok, true);
});

test('#769 CLI: the same lane with branches-ignore: [main] is set aside too, and a lone red dispatch never reads RED', () => {
  const fx = fixture('', { '.github/workflows/ci.yml': CI_YML, '.github/workflows/upload.yml': UPLOAD_IGNORE_YML });
  fx.setRows([row(fx.sha, 'CI', 'push', 'success', 1), row(fx.sha, 'Upload', 'workflow_dispatch', 'failure', 2)]);
  assert.strictEqual(trunkCi(fx).verdict, 'GREEN');
  fx.setRows([row(fx.sha, 'Upload', 'workflow_dispatch', 'failure', 2)]);
  assert.notStrictEqual(trunkCi(fx).verdict, 'RED');
});

test('#769 CLI: a red dispatch of a lane whose push DOES fire on trunk (branches: [main]) still counts RED', () => {
  const fx = fixture('', { '.github/workflows/ci.yml': CI_YML });
  fx.setRows([row(fx.sha, 'CI', 'workflow_dispatch', 'failure', 1)]);
  assert.strictEqual(trunkCi(fx).verdict, 'RED');
});

// ---- #723: the expected set — a workflow that should have fired at a branch head ----------------

test('#723 pushTrigger: the push filters, tags-only, paths and workflow_dispatch are read', () => {
  const t = vr.pushTrigger('name: CI\non:\n  push:\n    branches: [main, "feat/**"]\n    paths-ignore:\n      - docs/**\n  workflow_dispatch:\n');
  assert.deepStrictEqual(t, { name: 'CI', push: true, readable: true, branches: ['main', 'feat/**'], branchesIgnore: null, tagsOnly: false, paths: true, dispatch: true });
  assert.deepStrictEqual(vr.pushTrigger('on: [push]\n'), { name: null, push: true, readable: true, branches: null, branchesIgnore: null, tagsOnly: false, paths: false, dispatch: false });
  assert.strictEqual(vr.pushTrigger('name: PR\non: pull_request\n').push, false);
  assert.strictEqual(vr.pushTrigger('on:\n  push:\n    tags: ["v*"]\n').tagsOnly, true);
  assert.deepStrictEqual(vr.pushTrigger('on:\n  push:\n    branches-ignore:\n      - main\n').branchesIgnore, ['main']);
  assert.strictEqual(vr.pushTrigger('on:\n  push: { branches: [main] }\n').readable, false, 'a flow map is not followed');
  assert.strictEqual(vr.pushTrigger('on:\n  push:\n    types: [x]\n').readable, false, 'an unknown key is not followed');
  assert.strictEqual(vr.pushTrigger('jobs: {}\n'), null);
});

test('#723 branchFilterMatches: GitHub globs — * stops at /, ** does not, ! negates in order, -ignore excludes', () => {
  assert.strictEqual(vr.branchFilterMatches('feat/x-1', { branches: ['feat/**'] }), true);
  assert.strictEqual(vr.branchFilterMatches('feat/a/b', { branches: ['feat/*'] }), false);
  assert.strictEqual(vr.branchFilterMatches('fix/x-1', { branches: ['main', 'feat/**'] }), false);
  assert.strictEqual(vr.branchFilterMatches('feat/a', { branches: ['feat/*', '!feat/a'] }), false);
  assert.strictEqual(vr.branchFilterMatches('feat/a', { branches: ['!feat/a', 'feat/*'] }), true, 'the last match decides');
  assert.strictEqual(vr.branchFilterMatches('rel.1', { branches: ['rel.1'] }), true);
  assert.strictEqual(vr.branchFilterMatches('relx1', { branches: ['rel.1'] }), false, 'a dot is literal');
  assert.strictEqual(vr.branchFilterMatches('main', { branchesIgnore: ['main'] }), false);
  assert.strictEqual(vr.branchFilterMatches('feat/x', { branchesIgnore: ['main'] }), true);
  assert.strictEqual(vr.branchFilterMatches('x', { branches: ['[unclosed'] }), null);
  assert.strictEqual(vr.branchFilterMatches('x', {}), true);
});

test('#723 expectedWorkflows: push-fired definitions only; every doubt reads not expected', () => {
  const d = (file, text) => ({ path: `.github/workflows/${file}`, text });
  const defs = [
    d('ci.yml', 'name: CI\non:\n  push:\n    branches: ["feat/**", "fix/**"]\n'),
    d('instr.yml', 'name: instruction-files\non: [push]\n'),
    d('docs.yml', 'name: Docs\non:\n  push:\n    paths: [docs/**]\n'),
    d('tag.yml', 'name: Tag\non:\n  push:\n    tags: ["v*"]\n'),
    d('deploy.yml', 'name: Deploy\non:\n  push:\n    branches: [main]\n'),
    d('pr.yml', 'name: PR\non: pull_request\n'),
    d('odd.yml', 'name: Odd\non:\n  push: { branches: [x] }\n'),
    d('lint.yml', 'on:\n  push:\n  workflow_dispatch:\n'),
  ];
  const names = (x) => x.expected.map((e) => e.name);
  assert.deepStrictEqual(names(vr.expectedWorkflows({ defs, branch: 'feat/a-1' })), ['CI', 'instruction-files', '.github/workflows/lint.yml']);
  assert.deepStrictEqual(vr.expectedWorkflows({ defs, branch: 'feat/a-1' }).expected[2], { name: '.github/workflows/lint.yml', path: '.github/workflows/lint.yml', dispatch: true });
  assert.deepStrictEqual(names(vr.expectedWorkflows({ defs, branch: 'main' })), ['instruction-files', 'Deploy', '.github/workflows/lint.yml']);
  // ship-gate-workflows narrows to the declared set; ship-ignore-workflows drops.
  assert.deepStrictEqual(names(vr.expectedWorkflows({ defs, branch: 'feat/a-1', policy: vr.parsePolicy({ 'ship-gate-workflows': ['CI'] }) })), ['CI']);
  assert.deepStrictEqual(names(vr.expectedWorkflows({ defs, branch: 'feat/a-1', policy: vr.parsePolicy({ 'ship-ignore-workflows': ['instruction-files'] }) })), ['CI', '.github/workflows/lint.yml']);
  // A disabled workflow never gets a run; an unread state map takes every workflow as active.
  const states = new Map([['.github/workflows/ci.yml', 'disabled_manually'], ['.github/workflows/instr.yml', 'active']]);
  assert.deepStrictEqual(names(vr.expectedWorkflows({ defs, branch: 'feat/a-1', states })), ['instruction-files', '.github/workflows/lint.yml']);
  // A skip directive in the head commit means GitHub creates no push run at all.
  for (const m of ['fix: x [skip ci]', 'docs: y\n\n[CI SKIP]', 'chore: z\n\nskip-checks: true\n']) {
    const r = vr.expectedWorkflows({ defs, branch: 'feat/a-1', headMessage: m });
    assert.deepStrictEqual([r.expected.length, r.skipDirective], [0, true], m);
  }
});

test('#723 summarizeRunsForCommit: two workflows, a run of one at the head and none of the other — `missing` names it', () => {
  const expected = [{ name: 'CI', path: '.github/workflows/ci.yml', dispatch: false }, { name: 'instruction-files', path: '.github/workflows/instr.yml', dispatch: false }];
  const rows = [r('instruction-files', 'push', 'success', 1)];
  const s = git.summarizeRunsForCommit(rows, SHA, { verifying: vr.parsePolicy({}), expected });
  assert.deepStrictEqual([s.status, s.conclusion], ['completed', 'success'], 'the runs that exist still summarize as they do');
  assert.deepStrictEqual(s.missing, [expected[0]]);
  // Without the opt-in nothing changes: no field, the same verdict.
  assert.strictEqual(git.summarizeRunsForCommit(rows, SHA, { verifying: vr.parsePolicy({}) }).missing, undefined);
  // Both ran → nothing missing. A set-aside run of CI (a release-lane event) does not stand in for it.
  assert.strictEqual(git.summarizeRunsForCommit([...rows, r('CI', 'push', 'success', 2)], SHA, { verifying: vr.parsePolicy({}), expected }).missing, undefined);
  assert.deepStrictEqual(git.summarizeRunsForCommit([...rows, r('CI', 'schedule', 'success', 2)], SHA, { verifying: vr.parsePolicy({}), expected }).missing.map((x) => x.name), ['CI']);
  assert.match(vr.missingNote(s.missing, 'feat/a-1'), /no run of CI at this sha.*draft PR \(`gh pr create --draft --head feat\/a-1`\)/);
  assert.match(vr.missingHint([{ name: 'CI', path: '.github/workflows/ci.yml', dispatch: true }], 'feat/a-1'), /`gh workflow run ci\.yml --ref feat\/a-1`/);
});

test('#723 missing: matched by workflow id or the API name too; an unidentifiable row means nothing is called missing', () => {
  const d = [{ path: '.github/workflows/ci.yml', text: 'on: [push]\n' }];
  const states = new Map([['.github/workflows/ci.yml', { state: 'active', id: 42, name: 'CI' }]]);
  const { expected } = vr.expectedWorkflows({ defs: d, branch: 'feat/a-1', states });
  assert.deepStrictEqual(expected, [{ name: '.github/workflows/ci.yml', path: '.github/workflows/ci.yml', dispatch: false, id: 42, apiName: 'CI' }]);
  const sum = (rows) => git.summarizeRunsForCommit(rows, SHA, { verifying: vr.parsePolicy({}), expected });
  assert.strictEqual(sum([r('CI', 'push', 'success', 1)]).missing, undefined, 'the API name matches');
  assert.strictEqual(sum([{ ...r('Renamed', 'push', 'success', 1), workflowId: 42 }]).missing, undefined, 'the workflow id matches');
  assert.strictEqual(sum([{ headSha: SHA, status: 'completed', conclusion: 'success' }]).missing, undefined, 'a row with no name and no id could be it');
  assert.deepStrictEqual(sum([r('instruction-files', 'push', 'success', 1)]).missing.map((x) => x.id), [42]);
  assert.strictEqual(vr.expectedWorkflows({ defs: d, branch: 'feat/a-1', states: new Map([['.github/workflows/ci.yml', { state: 'disabled_manually', id: 42 }]]) }).expected.length, 0);
});
