'use strict';
/**
 * Subprocess/CLI tests for the cure rule (#281): its wiring into `colab ship`'s trunk-CI-green
 * precondition (both the prose table and `--dry --json`), alongside the pre-existing ci-grant
 * wiring (#105) which this feature must leave undisturbed.
 *
 * Real CLI, real repo, real bare `origin` on disk (no network) — same fixture/colab() shape as
 * tools/lib/ship-ci-grant.test.js, copied rather than extracted into a shared harness (extracting
 * one would touch a passing test file for a reason unrelated to it — same call #98's/#105's files
 * already made about their own fixtures).
 *
 * WHY THIS FILE CANNOT EXERCISE THE CURE RULE ACTUALLY FIRING END TO END. Identical reason to
 * ship-ci-grant.test.js's own banner: `shipCiCheck` only ever consults the cure rule when the RAW
 * verdict is HUMAN_GATED — a real `gh run list` that succeeded and reported a non-success
 * conclusion for a real commit. Against this fixture's local-bare `origin` (not a real GitHub
 * repository), `gh run list` always FAILS outright, so the raw verdict is always SELF_CLEARING
 * ("gh run list failed"), and neither door is ever consulted. That is not a coverage hole: the pure
 * resolution logic (containment, evidence, anti-stacking, workflow-file exclusion) is fully covered
 * without a live `gh` in tools/lib/ci-cure.test.js, on purpose. What THIS file proves is the WIRING:
 * a failed/absent/self-clearing case never reads as cured, `ciCure` stays additive and null on the
 * ordinary path, the pre-existing ciGrant/ship-dry-json contracts survive untouched, and the two
 * doors' JSON fields never both fire on the same row.
 *
 * #101/#100: a real `gh` binary is placed first on PATH so `isGhUsable()` reads true regardless of
 * whether THIS machine has `gh` authenticated — every actual `gh` subcommand still fails for real
 * against this fixture's local-bare origin. Same wiring `withFakeGh` in tools/lib/git.test.js uses.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

/** A clone with a real bare `origin` and a `main` trunk, private COLAB_HOME — copied from
 *  ship-ci-grant.test.js's fixture(), on purpose (see file banner). */
function fixture(projectYml) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-ci-cure-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  fs.mkdirSync(home);
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' });
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'colab ci-cure test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), projectYml);
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');

  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in to github.com (fixture)" >&2; exit 0; fi',
    'echo "fixture gh: refusing $*" >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });

  return { root, origin, work, home, bin, g };
}

function colab(fx, args, extraEnv = {}) {
  const r = spawnSync('node', [COLAB, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-ci-cure-test', COLAB_SESSION_NAME: '', ...extraEnv },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const PROJECT_YML_AUTO_TRUNK = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n';

function addCommitBranch(fx, branch, file = 'g.txt') {
  fx.g(fx.work, 'checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(fx.work, file), 'x\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'feat: x');
  fx.g(fx.work, 'checkout', '-q', 'main');
}

// --- ship --dry --json: ciCure is additive, null on the ordinary/self-clearing path -----------

test('ship --dry --json: the "trunk CI green" row is SELF_CLEARING against this fixture (gh run list always fails), and neither ciGrant nor ciCure is ever consulted', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  addCommitBranch(fx, 'feat/clean-1');

  const r = colab(fx, ['ship', '--branch', 'feat/clean-1', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const ci = body.checks.find((c) => c.name === 'trunk CI green');
  assert.strictEqual(ci.ok, false);
  assert.strictEqual(ci.class, 'self-clearing');
  assert.strictEqual(body.ciGrant, null);
  assert.strictEqual(body.ciCure, null);
});

test('ship --dry --json: ciCure is present in the payload (additive) and does not disturb any other precondition row or ciGrant', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  addCommitBranch(fx, 'feat/clean-2');

  const r = colab(fx, ['ship', '--branch', 'feat/clean-2', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const names = body.checks.map((c) => c.name);
  for (const n of ['branch resolves', 'not an integration line', 'declared base', 'autonomy granted',
    'no new migrations', 'trunk checkout ready', 'no hand-merge conflict', 'trunk CI green']) {
    assert.ok(names.includes(n), `missing check "${n}" in ${JSON.stringify(names)}`);
  }
  assert.ok('ciCure' in body, 'ciCure must be present in the JSON payload, additive');
  assert.ok('ciGrant' in body, 'ciGrant must still be present — #281 does not remove #105');
  assert.strictEqual(body.migrationGrant, null); // untouched by this feature
});

// --- prose path: unaffected, never claims an override that was never consulted ------------------

test('ship (real path, prose table): the "trunk CI green" row prints ✗ with the self-clearing detail, unaffected by cure-rule wiring', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  addCommitBranch(fx, 'feat/clean-3');
  colab(fx, ['claim', '55', '--branch', 'feat/clean-3', '--repo', fx.work]);

  const r = colab(fx, ['ship', '--branch', 'feat/clean-3', '--repo', fx.work, '--dry']);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.out, /✗\s+trunk CI green/);
  assert.doesNotMatch(r.out, /PRECONDITION OVERRIDDEN/); // never claims a cure or a grant that was never consulted
});

test('regression: the JSON and prose paths still agree on the CI row (both read not-ok) on the identical fixture, cure rule included', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  addCommitBranch(fx, 'feat/clean-4');
  colab(fx, ['claim', '55', '--branch', 'feat/clean-4', '--repo', fx.work]);

  const jr = colab(fx, ['ship', '--branch', 'feat/clean-4', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(jr.out);
  const ci = body.checks.find((c) => c.name === 'trunk CI green');

  const pr = colab(fx, ['ship', '--branch', 'feat/clean-4', '--repo', fx.work, '--dry']);
  assert.strictEqual(ci.ok, false);
  assert.match(pr.out, /✗\s+trunk CI green/);
});

// --- computeAntiStacking's widened trailer scan does not break ci-grant CREATE's own refusal ---

test('ci-grant CREATE still refuses on this fixture exactly as before #281 (computeAntiStacking extraction is a pure refactor)', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  addCommitBranch(fx, 'feat/x-1');
  const r = colab(fx, ['ci-grant', '1', '--branch', 'feat/x-1', '--repo', fx.work], { COLAB_HUMAN: '1' });
  assert.notStrictEqual(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out, /Granted/);
  assert.match(r.err, /could not read #1 from the tracker — refusing to write a grant blind/);
});

// --- #321: the workflow carve-out leaves every wiring contract above intact -------------------
//
// Same limit as this file's banner: the carve-out cannot FIRE here either, because the raw verdict
// against a local-bare `origin` is always SELF_CLEARING and neither door is consulted. Its
// judgement is unit-tested without a live `gh` in tools/lib/ci-cure.test.js, on purpose. What these
// prove is that adding it disturbed nothing on the paths this fixture CAN reach.

test('#321: a branch that TOUCHES .github/workflows/** still reads not-ok here, and ciCure stays null — the carve-out is not a way around a self-clearing CI read', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  fx.g(fx.work, 'checkout', '-q', '-b', 'fix/ci-repair-9');
  fs.mkdirSync(path.join(fx.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'ci.yml'), 'name: ci\non: push\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'fix: pin jobs to a networked runner pool');
  fx.g(fx.work, 'push', '-q', '-u', 'origin', 'fix/ci-repair-9');
  fx.g(fx.work, 'checkout', '-q', 'main');
  colab(fx, ['claim', '9', '--branch', 'fix/ci-repair-9', '--repo', fx.work]);

  const r = colab(fx, ['ship', '--branch', 'fix/ci-repair-9', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const ci = body.checks.find((c) => c.name === 'trunk CI green');
  assert.strictEqual(ci.ok, false);
  assert.strictEqual(body.ciCure, null, 'a self-clearing CI read must consult neither door, workflow touch or not');
  assert.strictEqual(body.ciGrant, null);
});

test('#297: shipCiCure reads job evidence on every cure past containment + 2a, and hands the verdict both diff signals', () => {
  // Read as source, not behaviour: the fixture can never reach the cure rule (see the banner), so
  // the honest oracle for the wiring is lexical. #321 gated the job-level read on a workflow touch;
  // #297 made condition 2b read it on EVERY cure, so the gate moved to containment + a green run —
  // still never paid by a branch that cannot cure, and never by a green-trunk ship (this whole
  // function is only reached on the red-trunk path).
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function shipCiCure('), src.indexOf('function shipCureJobEvidence('));
  assert.ok(fn.length > 0, 'shipCiCure/shipCureJobEvidence not found — this assertion needs updating, not deleting');
  assert.doesNotMatch(fn, /ghRunJobs|ghRunsForCommit/, 'job-level reads must not sit in shipCiCure itself');
  assert.doesNotMatch(fn, /workflowsTouched \? shipCureJobEvidence\(/, '2b needs job evidence on the ordinary path too');
  assert.match(fn, /\(containsRedSha && evidence && evidence\.ok\)\s*\? shipCureJobEvidence\(/, 'the job-level read is gated on containment + 2a');
  assert.match(fn, /cureDiff\.cureDiffSignals\(/, 'the diff is read through cure-diff (--no-renames, fail-closed)');
  assert.doesNotMatch(fn, /'--name-only'/, 'the rename-blind --name-only read is gone');
  assert.match(fn, /manifestScriptsTouched: diff\.manifestScriptsTouched/, 'condition 5 is fed to the verdict');
});

test('#589: shipCiCure resolves containment and the diff through the ref ship lands, not the bare branch name', () => {
  // Source-level for the banner's reason; the behaviour is proven against real git in cure-diff.test.js.
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function shipCiCure('), src.indexOf('function shipCureJobEvidence('));
  assert.match(fn, /cureDiff\.cureContainment\(git, repoAbs, redSha, branch\)/);
  assert.doesNotMatch(fn, /'--is-ancestor', redSha, branch\]/, 'the bare-name ancestry read is gone');
  assert.match(fn, /cureDiff\.cureDiffSignals\(git, repoAbs, trunk, branchRef\)/);
  assert.match(fn, /containmentReason: containment\.reason/);
  // The CI read keeps the name — ghRunForSha resolves the remote head itself. #765: through the
  // branchEvidenceRun seam, whose GitHub branch is that same call (a forge reads its commit status).
  assert.match(fn, /branchEvidenceRun\(repoAbs, branch\)/);
  const seam = src.slice(src.indexOf('function branchEvidenceRun('), src.indexOf('\n}\n', src.indexOf('function branchEvidenceRun(')));
  assert.match(seam, /if \(!fc\) return git\.ghRunForSha\(repoAbs, branch\);/);
});

test('#297: shipCureJobEvidence reads EVERY run at the branch head and tags each job with its workflow', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  // "Both sides" = the cure path's pair: shipCureJobEvidence (branch) + trunkRedRunJobs (trunk). The
  // slice ends where the reviewer-grant readers (#730) begin — they tag their jobs the same way, and
  // counting them here would make this a count of the file's readers, not of the cure path's two.
  const fn = src.slice(src.indexOf('function shipCureJobEvidence('), src.indexOf('function trunkReviewerRedJobs('));
  // #765: through the ciRunsAt seam — GitHub's branch of it is git.ghRunsForCommit, unchanged.
  assert.match(fn, /ciRunsAt\(repoAbs, branch, evRun\.sha\)/);
  const seam = src.slice(src.indexOf('function ciRunsAt('), src.indexOf('\n}\n', src.indexOf('function ciRunsAt(')));
  assert.match(seam, /if \(!fc\) return git\.ghRunsForCommit\(repoAbs, ref, sha, limit\);/);
  assert.equal((fn.match(/jobs\.map\(\(j\) => \(\{ \.\.\.j, workflowName: r\.workflowName/g) || []).length, 2, 'both sides tag their jobs');
});

test('#321: the CI-Cure trailer keeps its anchored `CI-Cure:` prefix — computeAntiStacking greps on it', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  // The carve-out appends a suffix; the prefix is what the scan at `--grep=^CI-Cure:` matches, so
  // the two must stay in this relationship, not in wording lockstep.
  assert.match(src, /return `CI-Cure: branch \$\{branch\}/);
  assert.match(src, /--grep=\^CI-Cure:/);
});

test('#321: ciCurePayload reports WHICH door fired — `via` on every cure row, `carveOut` only when the widened one did', () => {
  // Source-level, and honestly so: `ciCurePayload` is a plain function inside `tools/colab` (not a
  // requireable module) and the fixture can never produce a cure verdict for it to shape, so there
  // is no behavioural path to it from here. Asserting the source is a weaker check than a call —
  // it is also the only one available, and it still catches the regression that matters: `via`
  // silently dropping out of the payload a reader uses to tell an ordinary cure from a carve-out.
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function ciCurePayload('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  assert.match(body, /via: c\.carveOut \? 'workflow-carve-out' : 'ordinary'/);
  assert.match(body, /redDurationMs: j\.redMs/);
  assert.match(body, /branchDurationMs: j\.branchMs/);
  assert.match(body, /: null,/, 'carveOut must be null, not absent, on the ordinary path');
  assert.match(body, /provenJobs: c\.provenJobs \|\| null/, '#297: the 2b-proven jobs ride the payload');
});

test('#475/#476: the CI-Cure trailer and the payload name a manifest admission', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function ciCureTrailerLine('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  // eslint-disable-next-line no-new-func
  const trailer = new Function('shortSha', `${body}; return ciCureTrailerLine;`)((s) => String(s).slice(0, 7));
  const v = { ok: true, redSha: 'a'.repeat(40), evidenceSha: 'b'.repeat(40) };
  assert.equal(trailer(v, 'fix/x-1', 'main'), 'CI-Cure: branch fix/x-1 over-red main@aaaaaaa evidence bbbbbbb');
  assert.equal(trailer({ ...v, admitted: { scripts: [{}], pins: [{}] } }, 'fix/x-1', 'main'),
    'CI-Cure: branch fix/x-1 over-red main@aaaaaaa evidence bbbbbbb admitted add-only-scripts,pin-only-requirements');
  const pay = src.slice(src.indexOf('function ciCurePayload('));
  assert.match(pay.slice(0, pay.indexOf('\n}\n')), /admitted: c\.admitted \|\| null/);
});

test('#477: the CI-Cure trailer and the payload name a progress admission; the prior red set is measured only when stacked', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function ciCureTrailerLine('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  // eslint-disable-next-line no-new-func
  const trailer = new Function('shortSha', `${body}; return ciCureTrailerLine;`)((s) => String(s).slice(0, 7));
  const v = { ok: true, redSha: 'a'.repeat(40), evidenceSha: 'b'.repeat(40), progress: { healed: ['unit', 'lint'], still: ['browser'] } };
  const line = trailer(v, 'fix/x-1', 'main');
  assert.equal(line, 'CI-Cure: branch fix/x-1 over-red main@aaaaaaa evidence bbbbbbb after-progress healed unit,lint');
  // The next cure on this red reads its prior red sha back off this very line.
  assert.equal(require('./ci-cure.js').priorRedShaFromMessage(`fix: x\n\n${line}`), 'aaaaaaa');
  const pay = src.slice(src.indexOf('function ciCurePayload('));
  assert.match(pay.slice(0, pay.indexOf('\n}\n')), /progress: c\.progress \?/);
  const cure = src.slice(src.indexOf('function shipCiCure('), src.indexOf('function shipCureJobEvidence('));
  assert.match(cure, /jobEvidence && stacking && stacking\.stacked \? priorExemptionRedJobs\(/);
  assert.match(cure, /priorRedJobs,/);
});

// --- #474: dry-run evidence wiring ---------------------------------------------------------------

test('#474: shipCiCure only MEASURES the dry-run plan; the one dispatch sits on the real path, after the --dry return', () => {
  // Source-level for the same reason as the #321 tests above: the fixture never reaches the cure rule.
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const cure = src.slice(src.indexOf('function shipCiCure('), src.indexOf('function shipCureJobEvidence('));
  assert.match(cure, /dryRunCapable: capable\.map\(\(w\) => workflowCapability\(w, jobEvidence \? jobEvidence\.branchRuns : null\)\)/,
    'the capable set is handed to the pure verdict, bridged to a workflow id (#804)');
  assert.doesNotMatch(cure, /shipDispatchDryRuns\(|ghWorkflowDispatch\(/, 'measurement runs up to three times per ship — it must never dispatch');
  const calls = src.match(/(?<!function )shipDispatchDryRuns\(/g) || [];
  assert.strictEqual(calls.length, 1, 'exactly one dispatch site');
  const ship = src.slice(src.indexOf('function cmdShip('));
  const at = ship.indexOf('shipDispatchDryRuns(repoAbs, sess');
  assert.ok(at > 0, 'the dispatch site is inside cmdShip');
  assert.ok(ship.lastIndexOf('if (opts.dry) {', at) > 0 && ship.indexOf('return dryOk ? 0 : 1;') < at, 'the dispatch comes after the --dry branch returned');
  const dryJson = src.slice(src.indexOf('function cmdShipDryJson('), src.indexOf('function cmdShipDryJson(') + 20000);
  assert.doesNotMatch(dryJson.slice(0, dryJson.indexOf('\n}\n')), /shipDispatchDryRuns|ghWorkflowDispatch/, '--dry --json never dispatches');
});

test('#474: ciCurePayload carries dryRun and dryRunWanted, null when absent', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function ciCurePayload('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  assert.match(body, /dryRun: c\.dryRun \? \{ jobs: c\.dryRun\.jobs\.slice\(\) \} : null/);
  assert.match(body, /dryRunWanted: c\.dryRunDispatch \? .* : null/);
});

test('#474: a dispatch is gated on a static read of the BRANCH copy — name, dry_run input and sentinel step', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function dryRunCapableWorkflows('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  assert.match(body, /ciCure\.DRY_RUN_STEP/);
  assert.match(body, /workflowDispatchInputs\(r\.stdout\)\.includes\(DRY_RUN_INPUT\)/);
  assert.match(body, /workflowNameOf\(r\.stdout\)/);
});

test('#474: ship --dry --json on the self-clearing fixture reports no dry-run fields and never calls `gh workflow run`', () => {
  const fx = fixture(PROJECT_YML_AUTO_TRUNK);
  addCommitBranch(fx, 'feat/dry-474');
  const r = colab(fx, ['ship', '--branch', 'feat/dry-474', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  assert.strictEqual(body.ciCure, null);
  assert.doesNotMatch(r.err, /refusing workflow run/);
});

// --- #510: dispatch evidence wiring ---------------------------------------------------------------

test('#510: shipCureJobEvidence tags workflowId/event/headSha, passes branchSha, returns the run rows', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function shipCureJobEvidence('), src.indexOf('function ciCurePayload('));
  assert.match(fn, /workflowId: r\.workflowId \?\? null,\s*event: r\.event \|\| null, headSha: r\.headSha \|\| null/);
  assert.match(fn, /shapeJobEvidence\(\{ redRunJobs, branchRunJobs, branchSha: evRun\.sha \}\)/);
  assert.match(fn, /branchRuns: branchRuns\.map/);
  // The trunk side carries the workflow id too — W1 compares the two.
  const red = src.slice(src.indexOf('function trunkRedRunJobs('), src.indexOf('function trunkReviewerRedJobs('));
  assert.match(red, /workflowId: r\.workflowId \?\? null/);
});

test('#804: workflowCapability bridges a static {name,file} to a run row workflow id by workflowPath', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function workflowCapability('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  const cap = new Function(`${body}; return workflowCapability;`)();
  const entry = { name: 'CI', file: 'ci.yml' };
  assert.deepStrictEqual(cap(entry, [{ workflowPath: '.github/workflows/ci.yml', workflowId: 1001 }]), { name: 'CI', workflowId: 1001 });
  assert.deepStrictEqual(cap(entry, [{ workflowPath: 'ci.yml', workflowId: 1001 }]), { name: 'CI', workflowId: 1001 }, 'an exact path still names the file');
  assert.deepStrictEqual(cap({ name: 'CI', file: 'ci.yml' }, [{ workflowPath: '.github/workflows/other.yml', workflowId: 2002 }]), { name: 'CI' }, 'never borrow another file\'s id');
  assert.deepStrictEqual(cap(entry, [{ workflowName: 'CI', workflowId: 1001, workflowPath: null }]), { name: 'CI' },
    'the gh run list fallback carries no path — fail closed to the name test');
  assert.deepStrictEqual(cap({ name: 'CI', file: 'ci.yml' }, [{ workflowPath: '.github/workflows/ci.yml' }]), { name: 'CI' }, 'no id on the row — no id to bridge');
  assert.deepStrictEqual(cap(entry, null), { name: 'CI' });
});

// #804 rework: both real dispatch paths load their code out of `tools/colab` (a script, not a module) so
// the guard can be exercised behaviourally: same workflow, different run TITLE must suppress the second
// dispatch, another workflow's run must not.
function loadDispatchFns() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const at = src.indexOf("const DRY_RUN_INPUT = 'dry_run';");
  const end = src.indexOf('\n}\n', src.indexOf('function shipDispatchDryRuns(')) + 3;
  return new Function('git', 'warn', 'ciCure',
    `${src.slice(at, end)}\nreturn { shipDispatchCure, shipDispatchDryRuns };`);
}

test('#804: a queued run of the SAME workflow under another title blocks both dispatch paths', () => {
  const make = loadDispatchFns();
  const ciCure = require('./ci-cure.js');
  const sha = 'a'.repeat(40);
  const plan = [{ workflow: 'Release', file: 'release.yml', command: 'gh workflow run release.yml --ref fix/x' }];
  const row = (over) => ({
    databaseId: 9, workflowName: 'Release · fix/x', workflowId: 1001,
    workflowPath: '.github/workflows/release.yml', status: 'queued', conclusion: null,
    headSha: sha, event: 'workflow_dispatch', ...over,
  });
  for (const fn of ['shipDispatchDryRuns', 'shipDispatchCure']) {
    let dispatched = 0;
    const git = {
      git: () => ({ ok: true, stdout: sha + '\n' }),
      ghRunsForCommit: () => [row()],
      ghWorkflowDispatch: () => { dispatched++; return { ok: true }; },
    };
    const msgs = [];
    make(git, (m) => msgs.push(m), ciCure)[fn]('/repo', 'fix/x', plan);
    assert.strictEqual(dispatched, 0, `${fn}: a run-name title difference must not read as "no run yet"`);
    assert.ok(msgs.some((m) => /already exists/.test(m)), `${fn}: says why it did not dispatch`);
  }
});

test("#804: another workflow's run at the head blocks nothing", () => {
  const make = loadDispatchFns();
  const ciCure = require('./ci-cure.js');
  const sha = 'b'.repeat(40);
  const plan = [{ workflow: 'Release', file: 'release.yml', command: 'gh workflow run release.yml --ref fix/x' }];
  const other = {
    databaseId: 10, workflowName: 'Other · fix/x', workflowId: 2002,
    workflowPath: '.github/workflows/other.yml', status: 'queued', conclusion: null,
    headSha: sha, event: 'workflow_dispatch',
  };
  for (const fn of ['shipDispatchDryRuns', 'shipDispatchCure']) {
    let dispatched = 0;
    const git = {
      git: () => ({ ok: true, stdout: sha + '\n' }),
      ghRunsForCommit: () => [other],
      ghWorkflowDispatch: () => { dispatched++; return { ok: true }; },
    };
    make(git, () => {}, ciCure)[fn]('/repo', 'fix/x', plan);
    assert.strictEqual(dispatched, 1, `${fn}: a different workflow's run must not suppress this dispatch`);
  }
});

test('#510: shipCiCure only MEASURES the dispatch plan; the one dispatch sits on the real path, after the --dry return', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const cure = src.slice(src.indexOf('function shipCiCure('), src.indexOf('function shipCureJobEvidence('));
  assert.match(cure, /dispatchable: dispatchable\.map\(\(w\) => workflowCapability\(w, jobEvidence \? jobEvidence\.branchRuns : null\)\), branchRuns:/,
    'the dispatchable set is handed to the pure verdict, bridged to a workflow id (#804)');
  assert.doesNotMatch(cure, /shipDispatchCure\(|ghWorkflowDispatch\(/, 'measurement must never dispatch');
  const calls = src.match(/(?<!function )shipDispatchCure\(/g) || [];
  assert.strictEqual(calls.length, 1, 'exactly one dispatch site');
  const ship = src.slice(src.indexOf('function cmdShip('));
  const at = ship.indexOf('shipDispatchCure(repoAbs, sess');
  assert.ok(at > 0, 'the dispatch site is inside cmdShip');
  assert.ok(ship.indexOf('return dryOk ? 0 : 1;') < at, 'the dispatch comes after the --dry branch returned');
  const dryJson = src.slice(src.indexOf('function cmdShipDryJson('), src.indexOf('function cmdShipDryJson(') + 20000);
  assert.doesNotMatch(dryJson.slice(0, dryJson.indexOf('\n}\n')), /shipDispatchCure|ghWorkflowDispatch/, '--dry --json never dispatches');
});

test('#510: a plain dispatch is gated on a static read of the BRANCH copy — name, workflow_dispatch, and NOT dry-run capable', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function dispatchableWorkflows('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  assert.match(body, /workflowNameOf\(r\.stdout\)/);
  assert.match(body, /parseWorkflowOn\(r\.stdout\)\.events\.has\('workflow_dispatch'\)/);
  assert.match(body, /r\.stdout\.includes\(ciCure\.DRY_RUN_STEP\)\) continue/, 'a dry-run-capable file keeps the #474 path');
  const disp = src.slice(src.indexOf('function shipDispatchCure('));
  const dbody = disp.slice(0, disp.indexOf('\n}\n') + 3);
  assert.match(dbody, /r\.event === 'workflow_dispatch'/, 'only an existing DISPATCH run suppresses a second dispatch');
  assert.match(dbody, /colab ci-wait --sha/, 'tells the caller how to wait — ship never does');
});

test('#510: ciCurePayload carries dispatch and dispatchWanted; the trailer names the door', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8');
  const fn = src.slice(src.indexOf('function ciCurePayload('));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  assert.match(body, /dispatch: c\.dispatch \? \{ jobs: c\.dispatch\.jobs\.slice\(\) \} : null/);
  assert.match(body, /dispatchWanted: c\.dispatchCure \? .* : null/);
  const tr = src.slice(src.indexOf('function ciCureTrailerLine('));
  assert.match(tr.slice(0, tr.indexOf('\n}\n')), / via dispatch jobs /);
});
