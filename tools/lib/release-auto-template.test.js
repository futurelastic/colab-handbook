'use strict';
/**
 * templates/release-auto.yml (#425): its shell steps, its recognition, and the CLI's self-exclusion.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * Like release-tag-template.test.js, the `run:` blocks are lifted out of the template TEXT and run
 * under bash — here against a stub `colab` that prints a canned verdict — so what the steps do with
 * a cut, a no-op, a refusal and a crash is checked, not just their schema (actionlint has that).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const stamp = require('./stamp.js');
const { pushTrigger, branchFilterMatches } = require('./verify-runs.js');
const { withoutOwnWorkflow } = require('./release-cut.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEXT = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'release-auto.yml'), 'utf8');
const AUDIT = path.join(REPO_ROOT, 'audit', 'audit.mjs');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });
function tmpdir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP.push(dir);
  return dir;
}

/** The dedented body of the `run: |` block belonging to the step named `name`. */
function stepScript(name, text = TEXT) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `step "${name}" not found`);
  const stepIndent = lines[at].indexOf('-');
  let runAt = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= stepIndent) break;
    if (/^\s*run: \|\s*$/.test(l)) { runAt = i; break; }
  }
  assert.ok(runAt >= 0, `step "${name}" has no run: | block`);
  const runIndent = lines[runAt].indexOf('run:');
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= runIndent) break;
    body.push(l);
  }
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.indexOf(l.trim())));
  return body.map((l) => l.slice(indent)).join('\n');
}

const HAS_JQ = spawnSync('jq', ['--version']).status === 0;
// #827: the absolute path to a real jq, so a jq-1.6 lookalike on PATH can defer to it for a document
// that is not empty. Resolved where the test file loads; empty when jq is not installed.
const REAL_JQ = HAS_JQ ? String(spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout || '').trim() : '';

/**
 * #827: a jq 1.6 lookalike. jq 1.6 exits 0 on an EMPTY file where a later jq exits 4, which is how a
 * crashed CLI's empty stdout passed a `! jq -e 'has(...)'` guard. Used to prove the guards now read an
 * empty file as "no verdict" whatever jq the runner ships (the local jq here is 1.8, which would hide it).
 */
function jq16StubBody() {
  return [
    'last="${!#}"',
    'if [ -f "$last" ] && [ ! -s "$last" ]; then exit 0; fi',
    `exec ${JSON.stringify(REAL_JQ)} "$@"`,
  ].join('\n');
}

/** The dedented value of the workflow-level `env:` block scalar `name: |` (#464's retry helper). */
function envBlock(name, text = TEXT) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l === `  ${name}: |`);
  assert.ok(at >= 0, `env ${name} not found`);
  const body = [];
  for (let i = at + 1; i < lines.length && (lines[i] === '' || lines[i].startsWith('    ')); i++) body.push(lines[i].slice(4));
  return body.join('\n').trimEnd() + '\n';
}
/** What every lifted step needs from the workflow's env: the helper, and no real backoff in a test. */
const RETRY_ENV = { RETRY_TRANSIENT: envBlock('RETRY_TRANSIENT'), RETRY_ATTEMPTS: '3', RETRY_DELAY: '0' };

/** Runs a lifted step with a stub colab printing `stdout` and exiting `exit`. */
function runWithStub(step, { stdout, exit }) {
  const dir = tmpdir('release-auto-');
  const stub = path.join(dir, 'colab');
  fs.writeFileSync(stub, `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${exit};\n`);
  const out = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', stepScript(step)], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, ...RETRY_ENV, COLAB: stub, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary },
  });
  const o = {};
  for (const line of fs.readFileSync(out, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) o[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return { status: r.status, output: o, stdout: r.stdout, summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '' };
}

const CUT = 'Cut a candidate (colab release cut --auto)';
const FIN = 'Finalize the newest clean candidate (colab release finalize --auto)';
const check = (condition, ok) => ({ condition, ok, detail: `${condition} detail` });

test('cut: a created candidate is handed to the publish step', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = runWithStub(CUT, { exit: 0, stdout: JSON.stringify({ ok: true, noop: false, created: true, tag: 'v1.3.0-rc.1', checks: [check('ci-green', true)] }) });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.output.tag, 'v1.3.0-rc.1');
  assert.match(r.summary, /✓ \*\*ci-green\*\*/);
});

test('cut: a refusal is a warning, the job stays green, nothing is published', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = runWithStub(CUT, { exit: 1, stdout: JSON.stringify({ ok: false, noop: false, created: false, tag: null, checks: [check('ci-green', true), check('version', false)] }) });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.output.tag, undefined);
  assert.match(r.stdout, /::warning::colab release cut refused: version — version detail/);
});

test('#545 cut: the refusal warning names each failing condition WITH its detail, passing ones omitted', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const schema = { condition: 'schema-additive', ok: false, detail: 'destructive schema change since v1: db/1.sql:3: `DROP TABLE` in the Up section' };
  const r = runWithStub(CUT, { exit: 1, stdout: JSON.stringify({ ok: false, noop: false, created: false, tag: null, checks: [check('ci-green', true), schema, check('version', false)] }) });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /::warning::colab release cut refused: schema-additive — destructive schema change since v1: db\/1\.sql:3: `DROP TABLE` in the Up section; version — version detail/);
  assert.doesNotMatch(r.stdout, /refused:.*ci-green/);
});

test('cut: a no-op is green and publishes nothing', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = runWithStub(CUT, { exit: 0, stdout: JSON.stringify({ ok: false, noop: true, created: false, tag: null, checks: [] }) });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.output.tag, undefined);
});

test('cut: no verdict at all (a crash) fails the job', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = runWithStub(CUT, { exit: 1, stdout: '' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stdout, /::error::colab release cut produced no verdict/);
});

test('finalize: a final tag is handed to the publish step; testing / held are not failures', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fin = runWithStub(FIN, { exit: 0, stdout: JSON.stringify({ state: 'finalized', tagged: true, finalTag: 'v1.3.0', checks: [check('test-period', true)] }) });
  assert.strictEqual(fin.status, 0);
  assert.strictEqual(fin.output.tag, 'v1.3.0');

  const testing = runWithStub(FIN, { exit: 0, stdout: JSON.stringify({ state: 'testing', tagged: false, finalTag: null, checks: [] }) });
  assert.strictEqual(testing.status, 0);
  assert.strictEqual(testing.output.tag, undefined);

  const held = runWithStub(FIN, { exit: 1, stdout: JSON.stringify({ state: 'held', tagged: false, finalTag: null, checks: [] }) });
  assert.strictEqual(held.status, 0);
  assert.match(held.stdout, /::warning::colab release finalize: held/);

  const crash = runWithStub(FIN, { exit: 1, stdout: 'not json' });
  assert.notStrictEqual(crash.status, 0);
});

test('the template publishes in its own run and never pushes commits', () => {
  assert.match(TEXT, /^\s+if ! retry_transient gh release create "\$TAG" --verify-tag/m);
  assert.match(TEXT, /\*-\*\) KIND=\(--prerelease --latest=false\)/, 'a candidate must be a pre-release, never Latest');
  const code = TEXT.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /\bgit\s+commit\b/);
  assert.doesNotMatch(code, /\bgit\s+push\b/);
  assert.doesNotMatch(code, /^\s+push:/m, 'a push trigger here would make the release workflow fire on its own tags');
});

/** Runs the publish step for `tags` against a stub `gh` whose view/create behaviour is given. */
function runPublish(tags, { viewExit, createExit, createErr = '' }) {
  const dir = tmpdir('release-auto-publish-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'gh.log');
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    `echo "$1 $2" >> ${JSON.stringify(log)}`,
    `if [ "$1 $2" = "release view" ]; then exit ${viewExit}; fi`,
    `if [ "$1 $2" = "release create" ]; then printf '%s\\n' ${JSON.stringify(createErr)} >&2; exit ${createExit}; fi`,
    'exit 1',
  ].join('\n'), { mode: 0o755 });
  const summary = path.join(dir, 'summary');
  const r = spawnSync('bash', ['-c', stepScript('Publish GitHub Release (same run) [publish]')], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, ...RETRY_ENV, PATH: `${bin}:${process.env.PATH}`, TAGS: tags, COLAB: '/nonexistent', RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('publish is idempotent: a Release that already exists is a skip, however it is discovered (#462)', () => {
  // Seen by the pre-check: no create at all.
  const seen = runPublish('v1.2.0-rc.3', { viewExit: 0, createExit: 0 });
  assert.strictEqual(seen.status, 0);
  assert.match(seen.stdout, /v1\.2\.0-rc\.3 already has a Release — skipping/);
  assert.deepStrictEqual(seen.calls, ['release view']);

  // The race #462 measured: the view lags the cut's own publish, the create answers 422.
  const raced = runPublish('v1.2.0-rc.3', { viewExit: 1, createExit: 1, createErr: 'HTTP 422: Validation Failed (https://api.github.com/repos/o/r/releases)\nRelease.tag_name already exists' });
  assert.strictEqual(raced.status, 0, raced.stderr);
  assert.match(raced.stdout, /already has a Release \(published while this step ran\) — skipping/);
  assert.deepStrictEqual(raced.calls, ['release view', 'release create']);

  // Any other create failure still fails the step — the skip is narrow.
  const broken = runPublish('v1.2.0-rc.3', { viewExit: 1, createExit: 1, createErr: 'HTTP 403: Resource not accessible by integration' });
  assert.notStrictEqual(broken.status, 0);
  assert.match(broken.stderr, /HTTP 403/);

  // A clean create publishes.
  const ok = runPublish('v1.2.0-rc.3', { viewExit: 1, createExit: 0 });
  assert.strictEqual(ok.status, 0);
  assert.match(ok.stdout, /Published v1\.2\.0-rc\.3/);
});

test('the fingerprints attribute a copy to release-auto, not release-tag', () => {
  const prov = stamp.workflowProvenance(TEXT, 'release-auto', new Set(['release-auto', 'release-tag']));
  assert.strictEqual(prov.origin, 'derived');
  assert.strictEqual(prov.template, 'release-auto');
  // Copied under another name, still attributed by its text.
  assert.strictEqual(stamp.workflowProvenance(TEXT, 'release', new Set(['release-auto', 'release-tag'])).template, 'release-auto');
});

test('withoutOwnWorkflow drops the calling workflow\'s rows inside Actions only', () => {
  const rows = [
    { workflowName: 'CI', status: 'completed', conclusion: 'success' },
    { workflowName: 'Release (auto)', status: 'in_progress', conclusion: null },
    { workflowName: 'Release (auto)', status: 'completed', conclusion: 'failure' },
  ];
  const inside = { GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'Release (auto)' };
  assert.deepStrictEqual(withoutOwnWorkflow(rows, inside).map((r) => r.workflowName), ['CI']);
  assert.strictEqual(withoutOwnWorkflow(rows, {}).length, 3, 'off Actions nothing is dropped');
  assert.strictEqual(withoutOwnWorkflow(rows, { GITHUB_WORKFLOW: 'Release (auto)' }).length, 3, 'GITHUB_WORKFLOW alone is not Actions');
  assert.strictEqual(withoutOwnWorkflow(null, inside), null, 'a failed read stays a failed read');
});

// ---- the audit recognises it ----------------------------------------------------------------------

function fixture(projectYml, files) {
  const dir = tmpdir('audit-release-auto-');
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'audit test');
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.github', 'project.yml'), projectYml);
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  return dir;
}

function warns(dir) {
  let stdout;
  try {
    stdout = execFileSync('node', [AUDIT, '--json', '--local', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    stdout = err.stdout || '';
  }
  return JSON.parse(stdout).results[0].findings.filter((f) => f.level === 'warn').map((f) => f.text);
}

const RELEASED = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nexposure: released\nstack: node\n';
const NONE = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nexposure: none\nstack: node\n';
const TAG_WORKFLOW = 'name: Release\non:\n  push:\n    tags:\n      - "v*.*.*"\njobs:\n  r:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n';
const BARE_CUT = 'name: Auto\non:\n  schedule:\n    - cron: "0 3 * * *"\njobs:\n  r:\n    runs-on: ubuntu-latest\n    steps:\n      - run: colab release cut --auto\n';

test('audit: the template as shipped draws no release-auto finding on a repo whose rung cuts candidates', () => {
  const dir = fixture(RELEASED, { '.github/workflows/release-auto.yml': TEXT, '.github/workflows/release.yml': TAG_WORKFLOW });
  const w = warns(dir).filter((t) => t.startsWith('release-auto.yml runs') || t.startsWith('release-auto.yml creates'));
  assert.deepStrictEqual(w, []);
});

test('audit: cut --auto where the rung leaves candidates off', () => {
  const dir = fixture(NONE, { '.github/workflows/release-auto.yml': TEXT });
  assert.ok(warns(dir).some((t) => /^release-auto\.yml runs `colab release cut --auto`, but the release rung leaves candidates off/.test(t)));
});

test('audit: tags without publishing while another workflow waits on the tag push', () => {
  const dir = fixture(RELEASED, { '.github/workflows/auto.yml': BARE_CUT, '.github/workflows/release.yml': TAG_WORKFLOW });
  assert.ok(warns(dir).some((t) => /^auto\.yml creates release tags but publishes nothing in its own run, while release\.yml fires on the tag push/.test(t)));
  // No tag-push workflow waiting → nothing silently missed, no finding.
  const alone = fixture(RELEASED, { '.github/workflows/auto.yml': BARE_CUT });
  assert.ok(!warns(alone).some((t) => /publishes nothing in its own run/.test(t)));
});

test('audit: a release workflow that commits', () => {
  const committing = BARE_CUT.replace('      - run: colab release cut --auto\n', '      - run: colab release cut --auto\n      - run: git commit -am bump && git push origin main\n');
  const dir = fixture(RELEASED, { '.github/workflows/auto.yml': committing });
  assert.ok(warns(dir).some((t) => /^auto\.yml runs `colab release … --auto` and also commits or pushes a non-tag ref/.test(t)));
});

// ---------------------------------------------------------------------------------------------
// The handbook's OWN copy (#428): .github/workflows/release-auto.yml. It runs this checkout's
// tools/colab instead of a pinned HANDBOOK_REF clone (ruling on #428). It also gated a red CI run
// in a step, so the run never concludes `skipped`. That second difference ended in #435, when the
// template adopted the same gate. The gate, cut, finalize and publish steps are the template's,
// verbatim.

const OWN = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release-auto.yml'), 'utf8');
const CI_NAME = /^name:\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'))[1];

// #435: measured on GitHub, a workflow_run-triggered run whose every job a job-level `if:`
// skipped concludes `skipped` at the run level, not `success`. summarizeRunsForCommit reads that
// as not-green, so a red-then-re-run-green trunk sha stayed blocked for `colab ship`. The template
// therefore gates in a step, exactly as the handbook's own copy does.
const GATE = 'Gate on the triggering CI run';

function runGate(env, text = TEXT) {
  const dir = tmpdir('release-auto-gate-');
  const out = path.join(dir, 'output');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', stepScript(GATE, text)], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') } });
  return { status: r.status, out: fs.readFileSync(out, 'utf8') };
}

test('template: the decide job has no job-level if or needs, and the release job\'s only gate is its verdict — so the run never concludes skipped (#435, #735)', () => {
  const decide = TEXT.slice(TEXT.indexOf('\n  decide:\n'), TEXT.indexOf('\n  release:\n'));
  assert.ok(decide.length > 0 && TEXT.indexOf('\n  decide:\n') < TEXT.indexOf('\n  release:\n'), 'decide job not found ahead of release');
  assert.doesNotMatch(decide, /^ {4}(if|needs):/m, 'a job-level if:/needs: on decide could skip every job, and the run would conclude skipped');
  const release = TEXT.slice(TEXT.indexOf('\n  release:\n'), TEXT.indexOf('\n  npm:'));
  assert.ok(release.length > 0, 'release job not found');
  assert.deepStrictEqual(release.match(/^ {4}(if|needs):.*$/gm), ['    needs: decide', "    if: needs.decide.outputs.work == 'true'"]);
  // The gate comes before anything that could tag, and the cut step is switched off by it.
  assert.ok(release.indexOf(`- name: ${GATE}`) >= 0, 'no gate step');
  assert.ok(release.indexOf(`- name: ${GATE}`) < release.indexOf(`- name: ${CUT}`), 'gate after cut');
  assert.match(release, /- name: Cut a candidate \(colab release cut --auto\)\n\s+id: cut\n\s+if: steps\.gate\.outputs\.cut == 'true' && /);
});

test('template: the gate step ends green either way — red switches the cut off, green or a non-workflow_run event leaves it on (#435)', () => {
  assert.deepStrictEqual(runGate({ EVENT: 'workflow_run', CONCLUSION: 'failure', HEAD_SHA: 'abc' }), { status: 0, out: 'cut=false\n' });
  assert.deepStrictEqual(runGate({ EVENT: 'workflow_run', CONCLUSION: 'cancelled', HEAD_SHA: 'abc' }), { status: 0, out: 'cut=false\n' });
  assert.deepStrictEqual(runGate({ EVENT: 'workflow_run', CONCLUSION: 'success', HEAD_SHA: 'abc' }), { status: 0, out: 'cut=true\n' });
  assert.deepStrictEqual(runGate({ EVENT: 'schedule', CONCLUSION: '', HEAD_SHA: '' }), { status: 0, out: 'cut=true\n' });
  assert.deepStrictEqual(runGate({ EVENT: 'workflow_dispatch', CONCLUSION: '', HEAD_SHA: '' }), { status: 0, out: 'cut=true\n' });
});

test("own copy: triggers on ci.yml's own workflow name, on main", () => {
  const m = /workflow_run:\s*\n(?:\s*#.*\n)*\s*workflows:\s*\[([^\]]*)\]/.exec(OWN);
  assert.ok(m, 'no workflow_run.workflows list');
  const names = m[1].split(',').map((x) => x.trim().replace(/^["']|["']$/g, ''));
  assert.ok(names.includes(CI_NAME), `workflows ${JSON.stringify(names)} does not name ci.yml's "${CI_NAME}"`);
  assert.match(OWN, /branches: \[main\]/);
});

test("own copy: runs this checkout's tools/colab — no pinned ref, no clone", () => {
  assert.doesNotMatch(OWN, /^\s*HANDBOOK_REF:/m);
  assert.doesNotMatch(OWN, /git clone/);
  assert.match(OWN, /COLAB=\$GITHUB_WORKSPACE\/tools\/colab/);
  // main on every real run; the dispatched ref only on a #474 dry run.
  assert.match(OWN, /ref: \$\{\{ env\.DRY_RUN == 'true' && github\.sha \|\| 'main' \}\}\n/);
  assert.match(OWN, /fetch-depth: 0/);
});

test('own copy: gate, cut, finalize and publish are the template\'s steps verbatim', () => {
  for (const step of [GATE, CUT, FIN, 'Publish GitHub Release (same run) [publish]']) {
    assert.strictEqual(stepScript(step, OWN), stepScript(step), `step "${step}" drifted from the template`);
  }
});

test('own copy: the retry helper and every npm-job step are the template\'s verbatim (#464)', () => {
  assert.strictEqual(envBlock('RETRY_TRANSIENT', OWN), envBlock('RETRY_TRANSIENT'));
  assert.match(OWN, /^ {2}RETRY_ATTEMPTS: "4"/m);
  for (const step of ['Refuse a private repository, and any npm token', 'npm new enough for trusted publishing (>= 11.5.1)', 'Record the npm outcome']) {
    assert.strictEqual(stepScript(step, OWN), stepScript(step), `step "${step}" drifted from the template`);
  }
});

test('own copy: no job-level if — a red CI run is gated in a step, so the run never concludes skipped', () => {
  // Only the `release` job: the npm jobs (#434) are skipped by a job-level `if:` on purpose — the
  // run still concludes success through `release`, so no skipped row can keep a sha red.
  assert.doesNotMatch(OWN.slice(0, OWN.indexOf('\n  npm:')), /^ {4}if:/m);
  assert.match(OWN, /if: steps\.gate\.outputs\.cut == 'true'/);
  const gate = stepScript('Gate on the triggering CI run', OWN);
  const run = (env) => {
    const dir = tmpdir('release-auto-gate-');
    const out = path.join(dir, 'output');
    fs.writeFileSync(out, '');
    const r = spawnSync('bash', ['-c', gate], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') } });
    return { status: r.status, out: fs.readFileSync(out, 'utf8') };
  };
  assert.deepStrictEqual(run({ EVENT: 'workflow_run', CONCLUSION: 'failure', HEAD_SHA: 'abc' }), { status: 0, out: 'cut=false\n' });
  assert.deepStrictEqual(run({ EVENT: 'workflow_run', CONCLUSION: 'success', HEAD_SHA: 'abc' }), { status: 0, out: 'cut=true\n' });
  assert.deepStrictEqual(run({ EVENT: 'schedule', CONCLUSION: '', HEAD_SHA: '' }), { status: 0, out: 'cut=true\n' });
});

test("own copy: the npm target and publish steps are the template's, and the job runs on a GitHub-hosted runner (#434)", () => {
  assert.strictEqual(stepScript('Read the npm target (colab release npm) [publish]', OWN), stepScript('Read the npm target (colab release npm) [publish]'));
  assert.strictEqual(stepScript('Publish each tag (npm publish --provenance)', OWN), stepScript('Publish each tag (npm publish --provenance)'));
  assert.match(OWN, /\n  npm:\n[\s\S]*?runs-on: ubuntu-latest[\s\S]*?id-token: write/);
  assert.doesNotMatch(OWN.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), /^\s*(NODE_AUTH_TOKEN|NPM_TOKEN):|\$\{\{\s*secrets\./m);
});

test('own copy: the self-audit reads it as a release-auto workflow with nothing to warn about', () => {
  const r = spawnSync('node', [AUDIT, '--local', REPO_ROOT], { encoding: 'utf8' });
  // Not the visibility advisory: it names the npm job's lines whenever the audit cannot read the
  // repository's visibility (no gh auth on a runner) — environment, not a finding about the workflow.
  const text = (r.stdout + r.stderr).split('\n').filter((l) => !/repository visibility could not be read/.test(l)).join('\n');
  assert.doesNotMatch(text, /release-auto\.yml/);
});

// ---------------------------------------------------------------------------------------------
// The npm job (#433): opt-in, GitHub-hosted, trusted publishing only, rc -> next, final -> latest,
// never moves git, refuses a private repo, gates the tarball, records the outcome on the Release.
// Its run blocks are lifted and run against stub `npm` / `gh` / `colab` on PATH.

const NPM_TARGET = 'Read the npm target (colab release npm) [publish]';
const REFUSE = 'Refuse a private repository, and any npm token';
const PUBLISH_NPM = 'Publish each tag (npm publish --provenance)';
const RECORD = 'Record the npm outcome';

/** Runs a lifted template step with shell stubs on PATH. `stubs` maps a command to a shell body. */
function runStep(step, { env = {}, stubs = {}, cwd } = {}) {
  const dir = tmpdir('release-auto-npm-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const [cmd, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(bin, cmd), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  const out = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', stepScript(step)], {
    cwd: cwd || dir,
    encoding: 'utf8',
    env: { ...process.env, ...RETRY_ENV, NODE_AUTH_TOKEN: '', NPM_TOKEN: '', ...env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, LOG: path.join(dir, 'log') },
  });
  const o = {};
  for (const line of fs.readFileSync(out, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) o[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const log = path.join(dir, 'log');
  return { status: r.status, output: o, stdout: r.stdout, stderr: r.stderr, dir, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

function colabStub(dir, stdout) {
  const stub = path.join(dir, 'colab-stub.js');
  fs.writeFileSync(stub, `process.stdout.write(${JSON.stringify(stdout)});\n`);
  return stub;
}

// #622: the cut step passes the sha its triggering CI run tested — not main's head.
function cutShaFixture() {
  const repo = tmpdir('release-auto-sha-');
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.invalid');
  g('config', 'user.name', 't');
  for (const n of ['1', '2']) { fs.writeFileSync(path.join(repo, 'f'), n); g('add', '-A'); g('commit', '-q', '-m', `fix: ${n}`); }
  const stub = path.join(tmpdir('release-auto-sha-stub-'), 'colab.js');
  fs.writeFileSync(stub, [
    "const fs = require('fs'); const { execFileSync } = require('child_process');",
    'const a = process.argv.slice(2);',
    "if (a.includes('--help')) { if (process.env.HAS_SHA === '1') process.stdout.write('colab release cut [--repo <path>] [--sha <sha>] [--auto]\\n'); return; }",
    "const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();",
    "fs.appendFileSync(process.env.LOG, JSON.stringify({ argv: a, head }) + '\\n');",
    "process.stdout.write(JSON.stringify({ ok: false, noop: true, created: false, tag: null, checks: [] }));",
  ].join('\n'));
  return { repo, g, stub, qualified: g('rev-parse', 'HEAD~1'), head: g('rev-parse', 'HEAD') };
}
const cutCalls = (r) => r.log.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('#622 cut: a workflow_run passes --sha <the run\'s head_sha>, cut with the checkout at it, then restored', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fx = cutShaFixture();
  const r = runStep(CUT, { cwd: fx.repo, env: { COLAB: fx.stub, HAS_SHA: '1', EVENT: 'workflow_run', RUN_SHA: fx.qualified } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const [call] = cutCalls(r);
  assert.deepStrictEqual(call.argv.slice(0, 5), ['release', 'cut', '--auto', '--sha', fx.qualified]);
  assert.strictEqual(call.head, fx.qualified, 'a release.guard-run reads the working tree — it must be at the sha');
  assert.strictEqual(fx.g('symbolic-ref', '--short', 'HEAD'), 'main', 'the checkout is restored for the steps after the cut');
  assert.strictEqual(fx.g('rev-parse', 'HEAD'), fx.head);
});

test('#622 cut: the schedule, a dispatch, and a CLI without --sha all cut main\'s head', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fx = cutShaFixture();
  for (const env of [
    { HAS_SHA: '1', EVENT: 'schedule', RUN_SHA: '' },
    { HAS_SHA: '1', EVENT: 'workflow_dispatch', RUN_SHA: '' },
    { HAS_SHA: '0', EVENT: 'workflow_run', RUN_SHA: fx.qualified }, // HANDBOOK_REF older than #622
  ]) {
    const r = runStep(CUT, { cwd: fx.repo, env: { COLAB: fx.stub, ...env } });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const [call] = cutCalls(r);
    assert.ok(!call.argv.includes('--sha'), `${JSON.stringify(env)}: ${call.argv.join(' ')}`);
    assert.strictEqual(call.head, fx.head);
  }
});

test('npm target: a publishing verdict hands tags, directory, gate and package to the npm job', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const d = tmpdir('npm-target-');
  const COLAB = colabStub(d, JSON.stringify({ publish: true, dir: '.', gate: 'node scripts/check-pack-allowlist.mjs', package: '@o/p', why: 'x', findings: [] }));
  const r = runStep(NPM_TARGET, { env: { COLAB, TAGS: 'v1.3.0-rc.1 ' } });
  assert.strictEqual(r.status, 0);
  assert.deepStrictEqual(r.output, { publish: 'true', tags: 'v1.3.0-rc.1', dir: '.', gate: 'node scripts/check-pack-allowlist.mjs', package: '@o/p' });
});

test('npm target: not declared, declared-but-broken, or an old CLI — no publish, and the release stays green', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const d = tmpdir('npm-target-');
  const off = runStep(NPM_TARGET, { env: { COLAB: colabStub(d, JSON.stringify({ publish: false, findings: [] })), TAGS: 'v1.3.0' } });
  assert.deepStrictEqual([off.status, off.output], [0, { publish: 'false' }]);
  assert.doesNotMatch(off.stdout, /::warning::/);

  const broken = runStep(NPM_TARGET, { env: { COLAB: colabStub(tmpdir('n-'), JSON.stringify({ publish: false, findings: ['release.npm: ./package.json has no name'] })), TAGS: 'v1.3.0' } });
  assert.deepStrictEqual([broken.status, broken.output], [0, { publish: 'false' }]);
  assert.match(broken.stdout, /::warning::not publishing to npm: release\.npm: \.\/package\.json has no name/);

  const old = runStep(NPM_TARGET, { env: { COLAB: colabStub(tmpdir('n-'), 'Usage: colab release <issue>'), TAGS: 'v1.3.0' } });
  assert.deepStrictEqual([old.status, old.output], [0, { publish: 'false' }]);
  assert.match(old.stdout, /::warning::colab release npm gave no verdict/);
});

// #612: a final a person tagged (`final: human`) is never tagged by a run, so the npm job — which
// publishes what the run tagged — never saw it. The daily run / a dispatch sweeps for it.
const NPM_VERDICT = JSON.stringify({ publish: true, dir: '.', gate: 'true', package: '@o/p', why: 'x', findings: [] });
// curl stub: $NPM_LATEST is npm's `latest` version, or 404 / 503 for that registry answer.
const CURL_STUB = 'echo "curl $*" >> "$LOG"; case "$NPM_LATEST" in (404|503) echo "curl: (22) The requested URL returned error: $NPM_LATEST" >&2; exit 22 ;; esac; echo "{\\"name\\":\\"@o/p\\",\\"version\\":\\"$NPM_LATEST\\"}"';
const VIS_STUB = 'echo "gh $*" >> "$LOG"; [ "${PRIV:-false}" = unreadable ] && exit 1; echo "${PRIV:-false}"';
function sweep({ latest, tags = ' ', sweepOn = 'true', priv = 'false', repo = packageRepo() } = {}) {
  return runStep(NPM_TARGET, {
    cwd: repo, stubs: { curl: CURL_STUB, gh: VIS_STUB },
    env: { COLAB: colabStub(tmpdir('n-'), NPM_VERDICT), TAGS: tags, SWEEP: sweepOn, REPO: 'o/p', NPM_LATEST: latest, PRIV: priv },
  });
}

test('#612 npm target: a hand-tagged final npm latest lacks is handed to the npm job on the daily run', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const older = sweep({ latest: '1.2.0' });
  assert.strictEqual(older.status, 0, older.stderr);
  assert.deepStrictEqual(older.output, { publish: 'true', tags: 'v1.3.0', dir: '.', gate: 'true', package: '@o/p' });
  assert.match(older.log, /curl -fsSL https:\/\/registry\.npmjs\.org\/@o%2Fp\/latest/, 'a scoped name is encoded for the registry');
  assert.match(older.stdout, /v1\.3\.0 is final on main but npm latest is 1\.2\.0/);

  const never = sweep({ latest: '404' });
  assert.deepStrictEqual([never.status, never.output.publish, never.output.tags], [0, 'true', 'v1.3.0'], 'a package with no npm latest yet');

  const withCandidate = sweep({ latest: '1.2.0', tags: 'v1.4.0-rc.1 ' });
  assert.strictEqual(withCandidate.output.tags, 'v1.4.0-rc.1 v1.3.0', 'what this run tagged still goes, the swept final beside it');
});

test('#612 npm target: already latest, older than latest, or tagged by this same run — nothing is added', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const same = sweep({ latest: '1.3.0' });
  assert.deepStrictEqual([same.status, same.output], [0, { publish: 'false' }]);
  assert.doesNotMatch(same.stdout, /::warning::/);

  const newer = sweep({ latest: '1.10.0' });
  assert.deepStrictEqual([newer.status, newer.output], [0, { publish: 'false' }], 'latest never moves backwards (1.10.0 > 1.3.0, by version not by string)');
  assert.match(newer.stdout, /npm latest @o\/p@1\.10\.0 is newer than v1\.3\.0/);

  const sameRun = sweep({ latest: '1.2.0', tags: ' v1.3.0' });
  assert.strictEqual(sameRun.output.tags, 'v1.3.0', 'a final this run tagged is not listed twice');
  assert.doesNotMatch(sameRun.log, /curl/);
});

test('#612 npm target: only a final reachable from main counts — never a candidate, never a tag off main', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const repo = packageRepo();
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('tag', 'v1.9.0-rc.1');
  g('checkout', '-q', '-b', 'side');
  g('commit', '-q', '--allow-empty', '-m', 'feat: off main');
  g('tag', 'v2.0.0');
  g('checkout', '-q', 'main');
  const r = sweep({ latest: '1.2.0', repo });
  assert.strictEqual(r.output.tags, 'v1.3.0');
});

test('#612 npm target: a private or unreadable repo, or an unreadable registry, adds nothing and stays green', { skip: !HAS_JQ && 'jq not installed' }, () => {
  for (const priv of ['true', 'unreadable']) {
    const r = sweep({ latest: '1.2.0', priv });
    assert.deepStrictEqual([r.status, r.output], [0, { publish: 'false' }], priv);
    assert.doesNotMatch(r.log, /curl/, `${priv}: the registry is not asked`);
  }
  const down = sweep({ latest: '503' });
  assert.deepStrictEqual([down.status, down.output], [0, { publish: 'false' }]);
  assert.strictEqual((down.log.match(/^curl /gm) || []).length, 3, 'a transient registry error is retried (#464)');
  assert.match(down.stdout, /::warning::npm sweep: could not read npm latest for @o\/p .*the next daily run retries/);
});

test('#612 npm target: off the sweep (a CI-triggered run, the hourly retry) nothing is swept', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = sweep({ latest: '1.2.0', sweepOn: 'false' });
  assert.deepStrictEqual([r.status, r.output], [0, { publish: 'false' }]);
  assert.strictEqual(r.log, '', 'neither GitHub nor the registry is asked');
});

test('#612 wiring: the sweep runs on the daily schedule and a dispatch — never on the hourly retry — in template and own copy', () => {
  const ifAndEnv = (text) => {
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l.trim() === `- name: ${NPM_TARGET}`);
    return lines.slice(at + 1, at + 9).join('\n');
  };
  const tpl = ifAndEnv(TEXT);
  const sweepTpl = "(github.event_name == 'schedule' && env.RETRY_RUN != 'true') || github.event_name == 'workflow_dispatch'";
  assert.ok(tpl.includes(`steps.finalize.outputs.tag != '' || ${sweepTpl}`), 'template if: runs the step on the daily run / a dispatch with nothing tagged');
  assert.ok(tpl.includes(`SWEEP: \${{ ${sweepTpl} }}`), 'template SWEEP');
  const own = ifAndEnv(OWN);
  const sweepOwn = "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'";
  assert.ok(own.includes(`steps.finalize.outputs.tag != '' || ${sweepOwn}`), 'own copy if:');
  assert.ok(own.includes(`SWEEP: \${{ ${sweepOwn} }}`), 'own copy SWEEP (it has no hourly retry run)');
  for (const t of [tpl, own]) assert.match(t, /REPO: \$\{\{ github\.repository \}\}/);
});

// #669: a final a person tagged — early (`--early`, #627) or on `final: human` — is tagged by the CLI,
// never by a run, so build + downloads jobs gated on this run's tag never saw it and a later run read
// `already-final`. The release job now names the final its downloads jobs get (`downloads-tag`), and
// on the daily run / a dispatch sweeps the newest final on main the site's latest.json lacks.
const DL_TARGET = 'Read the downloads target [publish]';
// curl stub: $SITE_LATEST is the version the site's latest.json names, 404 / 503 for that answer,
// or `blank` for a latest.json without a version.
const SITE_STUB = 'echo "curl $*" >> "$LOG"; case "$SITE_LATEST" in (404|503) echo "curl: (22) The requested URL returned error: $SITE_LATEST" >&2; exit 22 ;; (blank) echo "{}"; exit 0 ;; esac; echo "{\\"version\\":\\"$SITE_LATEST\\",\\"files\\":{}}"';
function downloadsRepo({ block = 'downloads:\n  app: myapp   # the folder on the site\n  files: [myapp-{v}.tgz]\n' } = {}) {
  const dir = tmpdir('dl-repo-');
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'dl test');
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  fs.mkdirSync(path.join(dir, '.github'));
  fs.writeFileSync(path.join(dir, '.github', 'project.yml'), `tier: B\ntrunk: main\n${block}release:\n  final: human\n`);
  g('add', '-A');
  g('commit', '-q', '-m', 'feat: x');
  g('tag', 'v1.2.0');
  g('commit', '-q', '--allow-empty', '-m', 'feat: y');
  g('tag', 'v1.3.0-rc.1');
  g('tag', 'v1.3.0'); // the early human final: the CLI tagged it, no run did
  return dir;
}
function dlSweep({ latest, tags = ' ', sweepOn = 'true', url = 'https://dl.example.invalid/', repo = downloadsRepo() } = {}) {
  return runStep(DL_TARGET, { cwd: repo, stubs: { curl: SITE_STUB }, env: { TAGS: tags, SWEEP: sweepOn, DOWNLOADS_URL: url, SITE_LATEST: latest } });
}

test('#669 downloads target: an early human final the site lacks is handed to the build and downloads jobs, with its Release', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const older = dlSweep({ latest: '1.2.0' });
  assert.strictEqual(older.status, 0, older.stderr);
  assert.deepStrictEqual(older.output, { tag: 'v1.3.0', swept: 'v1.3.0' }, 'swept = the Release step creates its missing Release');
  assert.match(older.log, /^curl -fsSL https:\/\/dl\.example\.invalid\/myapp\/latest\.json$/m, 'the site root + /<app>, one slash');
  assert.match(older.stdout, /v1\.3\.0 is final on main but the site names 1\.2\.0/);

  const never = dlSweep({ latest: '404' });
  assert.deepStrictEqual([never.status, never.output], [0, { tag: 'v1.3.0', swept: 'v1.3.0' }], 'an app the site has never published');
});

test('#669 downloads target: a complete version sends nothing — the site at that version, or newer', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const same = dlSweep({ latest: '1.3.0' });
  assert.deepStrictEqual([same.status, same.output], [0, {}], 'a re-run for a complete version hands nothing on');
  assert.doesNotMatch(same.stdout, /::warning::/);

  const newer = dlSweep({ latest: '1.10.0' });
  assert.deepStrictEqual([newer.status, newer.output], [0, {}], 'by version, not by string (1.10.0 > 1.3.0)');
  assert.match(newer.stdout, /the site names 1\.10\.0, newer than v1\.3\.0/);
});

test('#669 downloads target: a final this run tagged goes to the downloads jobs without reading the site, and is not re-created', { skip: !HAS_JQ && 'jq not installed' }, () => {
  for (const sweepOn of ['true', 'false']) {
    const r = dlSweep({ latest: '1.2.0', tags: 'v1.4.0-rc.1 v1.3.0', sweepOn });
    assert.deepStrictEqual([r.status, r.output], [0, { tag: 'v1.3.0' }], `${sweepOn}: no swept — the Release step already has it`);
    assert.strictEqual(r.log, '', 'the site is not asked');
  }
  const candidateOnly = dlSweep({ latest: '1.3.0', tags: 'v1.4.0-rc.1 ', sweepOn: 'false' });
  assert.deepStrictEqual([candidateOnly.status, candidateOnly.output], [0, {}], 'a candidate never reaches the downloads jobs');
});

test('#669 downloads target: only a final reachable from main counts — never a candidate, never a tag off main', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const repo = downloadsRepo();
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('tag', 'v1.9.0-rc.1');
  g('checkout', '-q', '-b', 'side');
  g('commit', '-q', '--allow-empty', '-m', 'feat: off main');
  g('tag', 'v2.0.0');
  g('checkout', '-q', 'main');
  const r = dlSweep({ latest: '1.2.0', repo });
  assert.deepStrictEqual(r.output, { tag: 'v1.3.0', swept: 'v1.3.0' });
});

test('#669 downloads target: no downloads block, no DOWNLOADS_URL, an unreadable site, or off the sweep — nothing, and green', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const none = dlSweep({ latest: '1.2.0', repo: downloadsRepo({ block: 'production: null\n' }) });
  assert.deepStrictEqual([none.status, none.output, none.log], [0, {}, ''], 'a repo without downloads: is not touched');
  assert.doesNotMatch(none.stdout, /::warning::/);

  const ownTagNoBlock = dlSweep({ latest: '1.2.0', tags: ' v1.3.0', repo: downloadsRepo({ block: '' }) });
  assert.deepStrictEqual(ownTagNoBlock.output, {}, 'no downloads: — not even this run\'s own final');

  const bad = dlSweep({ latest: '1.2.0', repo: downloadsRepo({ block: 'downloads:\n  app: My_App\n' }) });
  assert.deepStrictEqual([bad.status, bad.output, bad.log], [0, {}, '']);
  assert.match(bad.stdout, /::warning::downloads\.app 'My_App' is not a valid app slug/);

  const noUrl = dlSweep({ latest: '1.2.0', url: '' });
  assert.deepStrictEqual([noUrl.status, noUrl.output, noUrl.log], [0, {}, '']);
  assert.match(noUrl.stdout, /::warning::downloads sweep: the DOWNLOADS_URL variable is not set/);

  const down = dlSweep({ latest: '503' });
  assert.deepStrictEqual([down.status, down.output], [0, {}]);
  assert.strictEqual((down.log.match(/^curl /gm) || []).length, 3, 'a transient site error is retried (#464)');
  assert.match(down.stdout, /::warning::downloads sweep: could not read .*myapp\/latest\.json from this runner .*the next daily run retries/);

  const blank = dlSweep({ latest: 'blank' });
  assert.deepStrictEqual([blank.status, blank.output], [0, {}]);
  assert.match(blank.stdout, /::warning::downloads sweep: .* names no version/);

  const off = dlSweep({ latest: '1.2.0', sweepOn: 'false' });
  assert.deepStrictEqual([off.status, off.output, off.log], [0, {}, ''], 'a CI-triggered run / the hourly retry sweeps nothing');
});

test('#669 wiring: downloads-tag is a job output; the sweep runs on the daily run and a dispatch; a swept final gets its Release', () => {
  const lines = TEXT.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${DL_TARGET}`);
  const head = lines.slice(at + 1, at + 8).join('\n');
  const sweepTpl = "(github.event_name == 'schedule' && env.RETRY_RUN != 'true') || github.event_name == 'workflow_dispatch'";
  assert.match(head, /id: downloads-target/);
  assert.ok(head.includes(`if: env.DRY_RUN != 'true' && (steps.cut.outputs.tag != '' || steps.finalize.outputs.tag != '' || ${sweepTpl})`), head);
  assert.ok(head.includes(`SWEEP: \${{ ${sweepTpl} }}`), 'SWEEP never on the hourly retry');
  assert.match(head, /DOWNLOADS_URL: \$\{\{ vars\.DOWNLOADS_URL \}\}/);
  assert.match(TEXT, /^ {6}downloads-tag: \$\{\{ steps\.downloads-target\.outputs\.tag \}\}$/m);
  const rel = lines.findIndex((l) => l.trim() === '- name: Publish GitHub Release (same run) [publish]');
  assert.ok(at < rel, 'the target is read before the Release step that consumes swept');
  const relHead = lines.slice(rel + 1, rel + 4).join('\n');
  assert.match(relHead, /steps\.downloads-target\.outputs\.swept != ''/);
  assert.match(relHead, /TAGS: \$\{\{ steps\.cut\.outputs\.tag \}\} \$\{\{ steps\.finalize\.outputs\.tag \}\} \$\{\{ steps\.downloads-target\.outputs\.swept \}\}/);
});

// #714: a site that requires sign-in for every file answers 401 to the sweep's bare read, and that used to be the
// daily transient warning — a final a person tagged then never shipped, and nothing went red. The stub answers 401
// unless curl was given a header file holding the right credential (`-H @file`, never the value on the command line).
const AUTH_SITE_STUB = [
  'echo "curl $*" >> "$LOG"; hdr=""; prev=""',
  'for a in "$@"; do [ "$prev" = "-H" ] && case "$a" in (@*) hdr="${a#@}" ;; esac; prev="$a"; done',
  'if [ -n "$hdr" ] && grep -qx "Authorization: Bearer good" "$hdr"; then echo "{\\"version\\":\\"1.2.0\\",\\"files\\":{}}"; exit 0; fi',
  'echo "curl: (22) The requested URL returned error: ${SITE_REFUSE:-401}" >&2; exit 22',
].join('\n');
const GH_STATUS_STUB = 'echo "gh $*" >> "$LOG"';
function dlAuthSweep({ headers, refuse } = {}) {
  const env = { TAGS: ' ', SWEEP: 'true', DOWNLOADS_URL: 'https://dl.example.invalid', GITHUB_REPOSITORY: 'o/app', GITHUB_SERVER_URL: 'https://github.com' };
  if (headers !== undefined) env.DOWNLOADS_READ_HEADERS = headers;
  if (refuse) env.SITE_REFUSE = refuse;
  return runStep(DL_TARGET, { cwd: downloadsRepo(), stubs: { curl: AUTH_SITE_STUB, gh: GH_STATUS_STUB }, env });
}

test('#714 downloads sweep: on a sign-in site, DOWNLOADS_READ_HEADERS is sent from a file and a human-tagged final is handed on', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = dlAuthSweep({ headers: '\r\nAuthorization: Bearer good\r\n\n' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.output, { tag: 'v1.3.0', swept: 'v1.3.0' });
  assert.match(r.log, /^curl -fsSL -H @\S+downloads-read-headers https:\/\/dl\.example\.invalid\/myapp\/latest\.json$/m);
  assert.doesNotMatch(r.log + r.stdout + r.stderr, /Bearer good/, 'the credential is never on a command line or in the log');
  assert.ok(!fs.existsSync(path.join(r.dir, 'downloads-read-headers')), 'the header file is removed when the step ends');
  assert.doesNotMatch(r.log, /^gh /m, 'no failing status on a read that worked');
});

test('#714 downloads sweep: a 401/403 is a visible refusal naming the final and the status — never the daily warning', { skip: !HAS_JQ && 'jq not installed' }, () => {
  for (const [label, opts, why] of [
    ['no credential', {}, /no DOWNLOADS_READ_HEADERS secret is set/],
    ['a refused credential', { headers: 'Authorization: Bearer stale', refuse: '403' }, /refused the DOWNLOADS_READ_HEADERS credential/],
  ]) {
    const r = dlAuthSweep(opts);
    const code = opts.refuse || '401';
    assert.strictEqual(r.status, 0, `${label}: exit 0 — a red run would refuse the ship that fixes it (#467)`);
    assert.deepStrictEqual(r.output, {}, `${label}: nothing handed on`);
    assert.match(r.stdout, new RegExp(`::error title=Downloads not shipped::downloads sweep: \\S+myapp/latest\\.json answered ${code}, so v1\\.3\\.0 is final on main but its files never ship`), label);
    assert.match(r.stdout, why, label);
    assert.doesNotMatch(r.stdout, /::warning::downloads sweep: could not read/, `${label}: not the transient warning`);
    assert.strictEqual((r.log.match(/^curl /gm) || []).length, 1, `${label}: a refusal is not retried as transient`);
    assert.match(r.log, new RegExp(`^gh api --silent -X POST repos/o/app/statuses/[0-9a-f]{40} -f state=failure -f context=downloads/myapp -f description=v1\\.3\\.0 not on the site: latest\\.json answered ${code}$`, 'm'), label);
    assert.match(fs.readFileSync(path.join(r.dir, 'summary'), 'utf8'), /Downloads not shipped — v1\.3\.0/, label);
    assert.doesNotMatch(r.stdout, /Bearer/, `${label}: the credential is never printed`);
  }
  const forge = runStep(DL_TARGET, { cwd: downloadsRepo(), stubs: { curl: AUTH_SITE_STUB, gh: GH_STATUS_STUB }, env: { TAGS: ' ', SWEEP: 'true', DOWNLOADS_URL: 'https://dl.example.invalid', GITHUB_REPOSITORY: 'o/app', GITHUB_SERVER_URL: 'https://forge.example.invalid' } });
  assert.match(forge.stdout, /::error title=Downloads not shipped::/);
  assert.doesNotMatch(forge.log, /^gh /m, 'on a forge, whose CI is commit statuses (#681), no failing status is posted');
});

test('#714 downloads sweep: a DOWNLOADS_READ_HEADERS line that is not a header hands nothing on, without echoing it', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = dlAuthSweep({ headers: 'Authorization: Bearer good\nsecret-token-no-name' });
  assert.deepStrictEqual([r.status, r.output, r.log], [0, {}, ''], 'the site is not asked');
  assert.match(r.stdout, /::error title=Downloads not shipped::the DOWNLOADS_READ_HEADERS secret has a line that is not a 'Name: value' header/);
  assert.doesNotMatch(r.stdout + r.stderr, /secret-token-no-name|Bearer good/);
});

test('#714 wiring: the sweep reads the optional secret, and the release job may post the failing status', () => {
  const lines = TEXT.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${DL_TARGET}`);
  assert.match(lines.slice(at + 1, at + 12).join('\n'), /DOWNLOADS_READ_HEADERS: \$\{\{ secrets\.DOWNLOADS_READ_HEADERS \}\}/);
  assert.match(TEXT, /^ {6}statuses: write # /m);
});

test('npm job: a private repository, an unreadable visibility, or a token in the environment is refused', () => {
  const gh = (v) => (v === null ? 'exit 1' : `echo ${v}`);
  assert.strictEqual(runStep(REFUSE, { stubs: { gh: gh('false') }, env: { REPO: 'o/p' } }).status, 0);
  const priv = runStep(REFUSE, { stubs: { gh: gh('true') }, env: { REPO: 'o/p' } });
  assert.notStrictEqual(priv.status, 0);
  assert.match(priv.stdout, /::error::o\/p is private.*never publishes to public npm/);
  assert.notStrictEqual(runStep(REFUSE, { stubs: { gh: gh(null) }, env: { REPO: 'o/p' } }).status, 0, 'unknown visibility fails closed');
  for (const t of ['NODE_AUTH_TOKEN', 'NPM_TOKEN']) {
    const r = runStep(REFUSE, { stubs: { gh: gh('false') }, env: { REPO: 'o/p', [t]: 'npm_xxx' } });
    assert.notStrictEqual(r.status, 0, t);
    assert.match(r.stdout, /trusted publishing \(OIDC\) only and never with a token/);
  }
});

/** A package repo with a candidate and its final tagged, the way release-auto leaves it. */
function packageRepo() {
  const dir = tmpdir('npm-pkg-');
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'npm test');
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "@o/p" }\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'feat: x');
  g('tag', 'v1.3.0-rc.1');
  g('tag', 'v1.3.0');
  return dir;
}

// npm stub: logs every call; `npm view` says "not published" unless $PUBLISHED names the version.
// `npm pkg set version=X` really stamps package.json, so the gate can be shown to see the stamped version.
const NPM_STUB = 'echo "npm $*" >> "$LOG"; if [ "$1" = pkg ]; then node -e \'const j=require(process.cwd()+"/package.json");j.version=process.argv[1].split("=")[1];require("fs").writeFileSync("package.json",JSON.stringify(j))\' "$3"; exit 0; fi; if [ "$1" = view ]; then case " ${PUBLISHED:-} " in *" ${2##*@} "*) echo "${2##*@}"; exit 0 ;; esac; exit 1; fi; exit 0';

test('npm job: a candidate goes to next and a final to latest, with provenance, gate after the version stamp, git untouched', () => {
  const repo = packageRepo();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });
  const r = runStep(PUBLISH_NPM, {
    cwd: repo, stubs: { npm: NPM_STUB },
    env: { TAGS: 'v1.3.0-rc.1 v1.3.0', PKG_DIR: '.', PACKAGE: '@o/p', GATE: 'echo "gate $(node -p "require(\'./package.json\').version")" >> "$LOG"' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const calls = r.log.trim().split('\n');
  assert.deepStrictEqual(calls, [
    'npm view @o/p@1.3.0-rc.1 version',
    'npm pkg set version=1.3.0-rc.1',
    'gate 1.3.0-rc.1',
    'npm publish --tag next --provenance --access public --ignore-scripts',
    'npm view @o/p@1.3.0 version',
    'npm pkg set version=1.3.0',
    'gate 1.3.0',
    'npm publish --tag latest --provenance --access public --ignore-scripts',
  ]);
  assert.strictEqual(execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').sort().join(','),
    'refs/heads/main,refs/tags/v1.3.0,refs/tags/v1.3.0-rc.1', 'no ref created or moved');
  assert.strictEqual(execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: repo, encoding: 'utf8' }), head);
});

test('npm job: a version already on npm is skipped, so a re-run never double-publishes', () => {
  const repo = packageRepo();
  const r = runStep(PUBLISH_NPM, { cwd: repo, stubs: { npm: NPM_STUB }, env: { TAGS: 'v1.3.0-rc.1', PKG_DIR: '.', PACKAGE: '@o/p', GATE: 'true', PUBLISHED: '1.3.0-rc.1' } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.doesNotMatch(r.log, /npm publish/);
  assert.match(r.stdout, /@o\/p@1\.3\.0-rc\.1 is already on npm — skipping/);
});

test('npm job: a failing gate stops the publish and fails the job', () => {
  const repo = packageRepo();
  const r = runStep(PUBLISH_NPM, { cwd: repo, stubs: { npm: NPM_STUB }, env: { TAGS: 'v1.3.0-rc.1', PKG_DIR: '.', PACKAGE: '@o/p', GATE: 'exit 1' } });
  assert.notStrictEqual(r.status, 0);
  assert.doesNotMatch(r.log, /npm publish/);
});

test('npm-record: published, or tagged-not-published with the re-run hint — replacing its own earlier line', () => {
  const ghStub = 'if [ "$1 $2" = "release view" ]; then cat "$BODY_FILE"; exit 0; fi; if [ "$1 $2" = "release edit" ]; then for a; do [ -n "${next:-}" ] && cp "$a" "$LOG.notes" && exit 0; [ "$a" = --notes-file ] && next=1; done; fi; exit 1';
  const body = path.join(tmpdir('rec-'), 'body');
  fs.writeFileSync(body, '## v1.3.0-rc.1\n\nnotes\n');
  const base = { TAGS: 'v1.3.0-rc.1', REPO: 'o/p', PACKAGE: '@o/p', RUN_URL: 'https://example.invalid/run/1', BODY_FILE: body };

  const failed = runStep(RECORD, { stubs: { gh: ghStub }, env: { ...base, RESULT: 'failure' } });
  assert.strictEqual(failed.status, 0, failed.stderr);
  const failedNotes = fs.readFileSync(path.join(failed.dir, 'log.notes'), 'utf8');
  assert.match(failedNotes, /^## v1\.3\.0-rc\.1\n\nnotes\n/);
  assert.match(failedNotes, /\*\*npm: tagged, not published\*\* \(`@o\/p@1\.3\.0-rc\.1`, job failure\)\. Re-run the failed `npm` job of https:\/\/example\.invalid\/run\/1/);

  fs.writeFileSync(body, failedNotes);
  const ok = runStep(RECORD, { stubs: { gh: ghStub }, env: { ...base, RESULT: 'success' } });
  const okNotes = fs.readFileSync(path.join(ok.dir, 'log.notes'), 'utf8');
  assert.match(okNotes, /npm: published `@o\/p@1\.3\.0-rc\.1` \(dist-tag `next`\)\./);
  assert.doesNotMatch(okNotes, /not published/, 'the re-run replaces the earlier line');
  assert.strictEqual((okNotes.match(/<!-- colab:npm -->/g) || []).length, 1);
});

test('npm job: GitHub-hosted, OIDC only, opt-in, and no token anywhere in the template', () => {
  const lines = TEXT.split('\n');
  const job = (name) => {
    const at = lines.indexOf(`  ${name}:`);
    assert.ok(at >= 0, `job ${name} not found`);
    const end = lines.findIndex((l, i) => i > at && /^ {2}[a-z][\w-]*:\s*$/.test(l));
    return lines.slice(at, end < 0 ? undefined : end).join('\n');
  };
  const npm = job('npm');
  assert.match(npm, /^ {4}runs-on: ubuntu-latest\b/m, 'npm trusted publishing does not support self-hosted runners');
  assert.match(npm, /^ {4}if: needs\.release\.outputs\.npm == 'true'$/m, 'opt-in');
  assert.match(npm, /id-token: write/);
  assert.doesNotMatch(job('release'), /id-token/, 'the OIDC grant lives on the npm job alone');
  assert.doesNotMatch(job('npm-record'), /id-token/);
  const code = lines.filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#.*$/, '')).join('\n');
  // #714: the one stored secret the template reads is the downloads site's READ credential, on the sweep step
  // alone — never a registry token, and never in either npm job.
  const reads = code.match(/.*secrets\..*/g) || [];
  assert.deepStrictEqual(reads.map((l) => l.trim()), ['DOWNLOADS_READ_HEADERS: ${{ secrets.DOWNLOADS_READ_HEADERS }}'], 'no stored secret is read — no token fallback');
  for (const j of ['npm', 'npm-record']) assert.doesNotMatch(job(j), /secrets\./, `${j}: no stored secret`);
  assert.doesNotMatch(code, /registry-url/, 'setup-node registry-url writes an .npmrc expecting a token');
});

// ---- #446: deploy-tag-fast — the final is deployed in this run ------------------------------------

const DEPLOY_STEP = 'Deploy the final (EDIT)';
const HEALTH_STEP = 'Verify the health endpoint reports the final';

test('#446 cut step: a fast-route final writes final= and health-url=; a candidate writes neither', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fin = runWithStub(CUT, { stdout: JSON.stringify({ ok: true, created: true, tag: 'v1.2.1', final: true, deploy: { healthUrl: 'https://app.example/health', rollback: 'auto' }, checks: [] }), exit: 0 });
  assert.strictEqual(fin.status, 0);
  assert.strictEqual(fin.output.tag, 'v1.2.1');
  assert.strictEqual(fin.output.final, 'v1.2.1');
  assert.strictEqual(fin.output['health-url'], 'https://app.example/health');
  const cand = runWithStub(CUT, { stdout: JSON.stringify({ ok: true, created: true, tag: 'v1.2.1-rc.1', final: false, deploy: null, checks: [] }), exit: 0 });
  assert.strictEqual(cand.output.tag, 'v1.2.1-rc.1');
  assert.strictEqual(cand.output.final, undefined);
  // An older CLI prints no `final` key at all — still a candidate.
  const old = runWithStub(CUT, { stdout: JSON.stringify({ ok: true, created: true, tag: 'v1.2.1-rc.1', checks: [] }), exit: 0 });
  assert.strictEqual(old.output.final, undefined);
});

test('#590 cut step: a library-fast final is published (tag=) but never handed to the deploy job', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const lib = runWithStub(CUT, { stdout: JSON.stringify({ ok: true, created: true, tag: 'v1.2.1', final: true, route: 'library-fast', deploy: null, checks: [] }), exit: 0 });
  assert.strictEqual(lib.status, 0);
  assert.strictEqual(lib.output.tag, 'v1.2.1');
  assert.strictEqual(lib.output.final, undefined);
  assert.strictEqual(lib.output['health-url'], undefined);
});

test('#446 template: the deploy job needs release, runs only on a fast final, reads no secret, checks out the tag', () => {
  const job = TEXT.slice(TEXT.indexOf('\n  deploy:\n'));
  assert.ok(job.length > 1, 'no deploy job');
  assert.match(job, /^ {4}needs: release$/m);
  assert.match(job, /^ {4}if: needs\.release\.outputs\.deploy-tag != ''$/m);
  assert.match(job, /contents: read/);
  assert.doesNotMatch(job, /secrets\./);
  assert.match(job, /ref: refs\/tags\/\$\{\{ needs\.release\.outputs\.deploy-tag \}\}/);
  assert.match(TEXT, /deploy-tag: \$\{\{ steps\.cut\.outputs\.final \}\}/);
  assert.match(TEXT, /health-url: \$\{\{ steps\.cut\.outputs\.health-url \}\}/);
  // The own copy is public-tool: it carries the cut step's change but no deploy job.
  assert.doesNotMatch(OWN, /\n {2}deploy:\n/);
});

test('#446 deploy step: unedited, it fails loudly — a final is never reported deployed when nothing deployed it', () => {
  const r = runStep(DEPLOY_STEP, { env: { TAG: 'v1.2.1' } });
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /never edited — v1\.2\.1 is tagged and published but NOT deployed/);
});

test('#446 health step: passes once the endpoint reports the version, fails at the timeout', () => {
  const ok = runStep(HEALTH_STEP, { env: { TAG: 'v1.2.1', HEALTH_URL: 'https://app.example/health', HEALTH_TIMEOUT_SECONDS: '0' }, stubs: { curl: 'echo \'{"version":"1.2.1"}\'' } });
  assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /reports 1\.2\.1/);
  const stale = runStep(HEALTH_STEP, { env: { TAG: 'v1.2.1', HEALTH_URL: 'https://app.example/health', HEALTH_TIMEOUT_SECONDS: '0' }, stubs: { curl: 'echo \'{"version":"1.2.0"}\'' } });
  assert.strictEqual(stale.status, 1);
  assert.match(stale.stdout, /did not report 1\.2\.1 within 0s/);
  const down = runStep(HEALTH_STEP, { env: { TAG: 'v1.2.1', HEALTH_URL: 'https://app.example/health', HEALTH_TIMEOUT_SECONDS: '0' }, stubs: { curl: 'exit 7' } });
  assert.strictEqual(down.status, 1);
});

test('#459 health step: boundary-aware, accepting and rejecting exactly the bodies reportsVersion does', async () => {
  const { reportsVersion } = await import(require('url').pathToFileURL(path.join(REPO_ROOT, 'templates', 'deploy-container-run.mjs')).href);
  const bodies = [
    ['{"version":"1.2.1"}', true],
    ['running v1.2.1.', true],
    ['1.2.1', true],
    ['{"status":"ok"}\n{"version":"1.2.1"}\n', true],
    ['version 1.2.1.\nnext', true],
    ['{"version":"1.2.10"}', false],
    ['{"version":"11.2.1"}', false],
    ['{"version":"1.2.1.4"}', false],
    ['{"version":"1.2.0"}', false],
    ['{"version":"1x2y1"}', false],
    ['{"version":"0.1.2.1"}', false],
  ];
  for (const [body, want] of bodies) {
    assert.strictEqual(reportsVersion(body, '1.2.1'), want, `reportsVersion on ${JSON.stringify(body)}`);
    const file = path.join(tmpdir('release-auto-health-'), 'body');
    fs.writeFileSync(file, body);
    const r = runStep(HEALTH_STEP, { env: { TAG: 'v1.2.1', HEALTH_URL: 'https://app.example/health', HEALTH_TIMEOUT_SECONDS: '0' }, stubs: { curl: `cat '${file}'` } });
    assert.strictEqual(r.status, want ? 0 : 1, `health step on ${JSON.stringify(body)}: ${r.stdout}${r.stderr}`);
  }
});

// ---- #464: every step is safe to re-run, and a transient upstream error is retried ----------------
// A stub that fails its first `FAIL_TIMES` calls with `FAIL_MSG` on stderr, then runs `then`. The
// call count lives in a file, so it survives the separate processes the retry loop spawns.
const flaky = (then) => `n=$(cat "$LOG.n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$LOG.n"; echo "$(basename "$0") $*" >> "$LOG"; if [ "$n" -le "\${FAIL_TIMES:-0}" ]; then echo "$FAIL_MSG" >&2; exit 1; fi; ${then}`;
const calls = (r) => r.log.trim().split('\n').filter(Boolean);
const HTTP503 = 'HTTP 503: No server is currently available to service your request. Sorry about that. (https://api.github.com/repos/o/p)';

test('#464 retry_transient: retries a transient error, stops at once on any other, and a persistent one fails with its message', () => {
  const run = (env) => {
    const dir = tmpdir('release-auto-retry-');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'probe'), `#!/bin/bash\n${flaky('echo payload')}\n`, { mode: 0o755 });
    const r = spawnSync('bash', ['-c', 'set -uo pipefail\neval "$RETRY_TRANSIENT"\nOUT="$(retry_transient probe arg)"; rc=$?\necho "out=[$OUT] rc=$rc"'], {
      encoding: 'utf8', env: { ...process.env, ...RETRY_ENV, ...env, PATH: `${bin}:${process.env.PATH}`, LOG: path.join(dir, 'log') },
    });
    const log = fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8') : '';
    return { ...r, log };
  };
  for (const msg of [HTTP503, 'HTTP 502: Bad Gateway', 'HTTP 429: secondary rate limit', 'npm error code E503', 'fatal: unable to access: The requested URL returned error: 504', 'read tcp: i/o timeout', 'npm error code ECONNRESET']) {
    const r = run({ FAIL_TIMES: '2', FAIL_MSG: msg });
    assert.match(r.stdout, /out=\[payload\] rc=0/, `${msg}: ${r.stdout}${r.stderr}`);
    assert.strictEqual(calls(r).length, 3, msg);
    assert.match(r.stderr, /::warning::probe: transient error \(attempt 1\/3\)/);
    assert.doesNotMatch(r.stdout, /warning/, 'the retry notice never lands in captured stdout');
  }
  const persistent = run({ FAIL_TIMES: '9', FAIL_MSG: HTTP503 });
  assert.match(persistent.stdout, /out=\[\] rc=1/);
  assert.strictEqual(calls(persistent).length, 3, 'RETRY_ATTEMPTS bounds the tries');
  assert.match(persistent.stderr, /HTTP 503: No server is currently available/, 'the last error reaches the log');
  const real = run({ FAIL_TIMES: '9', FAIL_MSG: 'HTTP 404: Not Found' });
  assert.match(real.stdout, /rc=1/);
  assert.strictEqual(calls(real).length, 1, 'a non-transient error is not retried');
});

test('#464 every workflow-level network call goes through retry_transient', () => {
  const code = TEXT.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  for (const call of [
    /retry_transient fetch_cli/, /retry_transient node "\$COLAB" promote --auto/, /retry_transient gh workflow run/,
    /retry_transient node "\$COLAB" release cut --auto/, /retry_transient node "\$COLAB" release finalize --auto/,
    /retry_transient gh release create/, /retry_transient gh api "repos\/\$REPO"/, /retry_transient npm install --global/,
    /retry_transient npm view/, /retry_transient npm publish/, /retry_transient curl -fsSL "https:\/\/registry\.npmjs\.org\//, /retry_transient gh release view "\$TAG" --repo/, /retry_transient gh release edit/,
  ]) assert.match(code, call);
  // Each step that calls it defines it first.
  const lines = TEXT.split('\n');
  for (const name of [...TEXT.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1])) {
    const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
    if (!/^ {8}run: \|/m.test(lines.slice(at + 1, at + 8).join('\n'))) continue;
    let body;
    try { body = stepScript(name); } catch (_) { continue; }
    if (/retry_transient/.test(body)) assert.ok(body.indexOf('eval "$RETRY_TRANSIENT"') < body.indexOf('retry_transient'), `step "${name}" calls the helper before defining it`);
  }
});

test('#464 fetch the CLI: a clone that died half-way is cleaned up and retried', () => {
  const r = runStep('Fetch the colab CLI', {
    stubs: { git: `if [ "$1" = clone ]; then ${flaky('mkdir -p "${@: -1}/tools"; echo cli > "${@: -1}/tools/colab"; exit 0')}; fi; exit 0` },
    env: { HANDBOOK_REF: 'stable', HANDBOOK_REPO: 'https://example.invalid/h.git', GITHUB_ENV: '/dev/null', FAIL_TIMES: '1', FAIL_MSG: 'error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(calls(r).filter((c) => c.startsWith('git clone')).length, 2);
  assert.ok(fs.existsSync(path.join(r.dir, 'colab-handbook', 'tools', 'colab')));
});

test('#464 cut / finalize: a CLI that died on a transient error is re-run; a re-run after success is a no-op', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const lift = (step, verdict) => {
    const dir = tmpdir('release-auto-flaky-cli-');
    const stub = path.join(dir, 'colab');
    // Dies with gh's 503 on its first call — no JSON — then prints `verdict`.
    fs.writeFileSync(stub, `const fs=require('fs');const f=${JSON.stringify(path.join(dir, 'n'))};const n=(fs.existsSync(f)?+fs.readFileSync(f,'utf8'):0)+1;fs.writeFileSync(f,String(n));
if(n<=+(process.env.FAIL_TIMES||0)){process.stderr.write(${JSON.stringify(HTTP503)}+'\\n');process.exitCode=1;}else{process.stdout.write(${JSON.stringify(JSON.stringify(verdict))});}\n`);
    const out = path.join(dir, 'output');
    fs.writeFileSync(out, '');
    return (failTimes) => {
      fs.rmSync(path.join(dir, 'n'), { force: true });
      const r = spawnSync('bash', ['-c', stepScript(step)], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...RETRY_ENV, FAIL_TIMES: String(failTimes), COLAB: stub, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'summary') } });
      return { status: r.status, stderr: r.stderr, out: fs.readFileSync(out, 'utf8'), summary: fs.existsSync(path.join(dir, 'summary')) ? fs.readFileSync(path.join(dir, 'summary'), 'utf8') : '', tries: +fs.readFileSync(path.join(dir, 'n'), 'utf8') };
    };
  };
  const cut = lift(CUT, { ok: true, created: true, tag: 'v1.2.0-rc.1', checks: [] });
  const healed = cut(1);
  assert.strictEqual(healed.status, 0, healed.stderr);
  assert.strictEqual(healed.tries, 2);
  assert.match(healed.out, /tag=v1\.2\.0-rc\.1/);
  const dead = cut(9);
  assert.strictEqual(dead.status, 1, 'a persistent transient error still fails');
  assert.strictEqual(dead.tries, 3);
  assert.match(dead.stderr, /HTTP 503/);
  assert.match(dead.summary, /produced no verdict \(exit 1\)/, 'the failure is named in the step summary');

  // Re-run after success: the CLI reads a head already carrying the candidate as a no-op (#443).
  const again = lift(CUT, { ok: true, created: false, noop: true, checks: [check('already-candidate', true)] })(0);
  assert.strictEqual(again.status, 0);
  assert.doesNotMatch(again.out, /tag=/);

  const fin = lift(FIN, { state: 'finalized', tagged: true, finalTag: 'v1.2.0', checks: [] })(1);
  assert.strictEqual(fin.status, 0, fin.stderr);
  assert.match(fin.out, /tag=v1\.2\.0/);
  const finAgain = lift(FIN, { state: 'already-final', tagged: false, checks: [] })(0);
  assert.strictEqual(finAgain.status, 0);
  assert.doesNotMatch(finAgain.out, /tag=/);
});

test('#464 publish Release: a 5xx on create is retried; a create the API applied before its 5xx reads as the skip', () => {
  const PUB = 'Publish GitHub Release (same run) [publish]';
  // Fails once with 503, then succeeds.
  const healed = runStep(PUB, { stubs: { gh: `if [ "$1 $2" = "release view" ]; then exit 1; fi; ${flaky('exit 0')}` }, env: { TAGS: 'v1.2.0-rc.1', COLAB: '/nonexistent', FAIL_TIMES: '1', FAIL_MSG: HTTP503 } });
  assert.strictEqual(healed.status, 0, healed.stderr);
  assert.match(healed.stdout, /Published v1\.2\.0-rc\.1/);
  assert.strictEqual(calls(healed).length, 2);
  // Applied, then answered 503: the retry is refused as "already exists" — the #462 skip.
  const applied = runStep(PUB, { stubs: { gh: `if [ "$1 $2" = "release view" ]; then exit 1; fi; ${flaky('echo "HTTP 422: Validation Failed\nRelease.tag_name already exists" >&2; exit 1')}` }, env: { TAGS: 'v1.2.0-rc.1', COLAB: '/nonexistent', FAIL_TIMES: '1', FAIL_MSG: HTTP503 } });
  assert.strictEqual(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /already has a Release \(published while this step ran\) — skipping/);
  // Persistent: fails, with the message.
  const dead = runStep(PUB, { stubs: { gh: `if [ "$1 $2" = "release view" ]; then exit 1; fi; ${flaky('exit 0')}` }, env: { TAGS: 'v1.2.0-rc.1', COLAB: '/nonexistent', FAIL_TIMES: '9', FAIL_MSG: HTTP503 } });
  assert.notStrictEqual(dead.status, 0);
  assert.match(dead.stderr, /HTTP 503/);
});

test('#464 npm job: the visibility read is retried; a persistent error still refuses, naming the error', () => {
  const ghVis = flaky('echo false');
  const healed = runStep(REFUSE, { stubs: { gh: ghVis }, env: { REPO: 'o/p', FAIL_TIMES: '2', FAIL_MSG: HTTP503 } });
  assert.strictEqual(healed.status, 0, healed.stdout + healed.stderr);
  assert.strictEqual(calls(healed).length, 3);
  const dead = runStep(REFUSE, { stubs: { gh: ghVis }, env: { REPO: 'o/p', FAIL_TIMES: '9', FAIL_MSG: HTTP503 } });
  assert.strictEqual(dead.status, 1);
  assert.match(dead.stdout, /could not be read: unknown — HTTP 503: No server is currently available/);
  const forbidden = runStep(REFUSE, { stubs: { gh: ghVis }, env: { REPO: 'o/p', FAIL_TIMES: '9', FAIL_MSG: 'HTTP 403: Resource not accessible by integration' } });
  assert.strictEqual(forbidden.status, 1);
  assert.strictEqual(calls(forbidden).length, 1, 'a 403 is not transient — refused at once');
});

test('#464 npm publish: a transient view is retried, and a publish the registry already holds is the skip', () => {
  const repo = packageRepo();
  // npm view answers 503 once, then "already published": retried, skipped, never published.
  const viewFlaky = `if [ "$1" = view ]; then ${flaky('echo "${2##*@}"; exit 0')}; fi; echo "npm $*" >> "$LOG"; exit 0`;
  const healed = runStep(PUBLISH_NPM, { cwd: repo, stubs: { npm: viewFlaky }, env: { TAGS: 'v1.3.0-rc.1', PKG_DIR: '.', PACKAGE: '@o/p', GATE: 'true', FAIL_TIMES: '1', FAIL_MSG: 'npm error code E503' } });
  assert.strictEqual(healed.status, 0, healed.stderr);
  assert.doesNotMatch(healed.log, /npm publish/);
  assert.match(healed.stdout, /already on npm — skipping/);

  // The view misses it (or the publish was applied before a 5xx): the republish refusal is the skip.
  const npmConflict = `if [ "$1" = publish ]; then echo "npm $*" >> "$LOG"; echo "npm error code E403\nnpm error 403 You cannot publish over the previously published versions: 1.3.0-rc.1." >&2; exit 1; fi; ${NPM_STUB}`;
  const raced = runStep(PUBLISH_NPM, { cwd: packageRepo(), stubs: { npm: npmConflict }, env: { TAGS: 'v1.3.0-rc.1', PKG_DIR: '.', PACKAGE: '@o/p', GATE: 'true' } });
  assert.strictEqual(raced.status, 0, raced.stderr);
  assert.match(raced.stdout, /already on npm \(published while this step ran\) — skipping/);

  // Any other publish failure still fails.
  const npmBroken = `if [ "$1" = publish ]; then echo "npm error code E401" >&2; exit 1; fi; ${NPM_STUB}`;
  const broken = runStep(PUBLISH_NPM, { cwd: packageRepo(), stubs: { npm: npmBroken }, env: { TAGS: 'v1.3.0-rc.1', PKG_DIR: '.', PACKAGE: '@o/p', GATE: 'true' } });
  assert.notStrictEqual(broken.status, 0);
  assert.match(broken.stderr, /E401/);
});

test('#464 npm-record: a missing Release is a skip, a transient read is retried, a persistent one fails', () => {
  const body = path.join(tmpdir('rec464-'), 'body');
  fs.writeFileSync(body, '## v1.3.0-rc.1\n');
  const base = { TAGS: 'v1.3.0-rc.1', REPO: 'o/p', PACKAGE: '@o/p', RUN_URL: 'https://example.invalid/run/1', BODY_FILE: body, RESULT: 'success' };
  const gh = `if [ "$1 $2" = "release view" ]; then ${flaky('cat "$BODY_FILE"; exit 0')}; fi; exit 0`;
  const healed = runStep(RECORD, { stubs: { gh }, env: { ...base, FAIL_TIMES: '1', FAIL_MSG: HTTP503 } });
  assert.strictEqual(healed.status, 0, healed.stderr);
  assert.match(healed.stdout, /npm: published/);
  const missing = runStep(RECORD, { stubs: { gh }, env: { ...base, FAIL_TIMES: '9', FAIL_MSG: 'release not found' } });
  assert.strictEqual(missing.status, 0);
  assert.match(missing.stdout, /has no Release — nothing to record on/);
  const dead = runStep(RECORD, { stubs: { gh }, env: { ...base, FAIL_TIMES: '9', FAIL_MSG: HTTP503 } });
  assert.notStrictEqual(dead.status, 0, 'a read that kept failing is not "no Release"');
  assert.match(dead.stderr, /HTTP 503/);
});

// ---- #467 / #468: a stall is visible without opening the run log; no final says why ------------

test('#467 / #784 cut: a standing refusal is an error annotation and a summary banner — and fails the run', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = runWithStub(CUT, { exit: 1, stdout: JSON.stringify({ ok: false, noop: false, standing: ['version'], created: false, tag: null, checks: [check('ci-green', true), check('version', false), check('full-suite', false)] }) });
  assert.notStrictEqual(r.status, 0, 'a standing refusal must not conclude green and sit unnoticed');
  assert.strictEqual(r.output.tag, undefined);
  assert.match(r.stdout, /::error title=Release stalled::colab release cut refused on a condition that does not clear by itself: version — version detail$/m);
  assert.doesNotMatch(r.stdout, /full-suite — /, 'only the standing conditions are named in the annotation');
  assert.doesNotMatch(r.stdout, /::warning::colab release cut refused/);
  assert.match(r.summary, /#### ⚠ Release stalled/);
  assert.match(r.summary, /refused on \*\*version\*\*/);
});

test('#784 cut: a prerelease-trigger standing refusal fails the run and names the refusing workflow', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const bad = { condition: 'prerelease-trigger', ok: false, detail: 'a deploy would fire on a candidate tag: deploy-site.yml lines 1-8: tag trigger v*.*.* matches v1.2.0-rc.1' };
  const r = runWithStub(CUT, { exit: 1, stdout: JSON.stringify({ ok: false, noop: false, standing: ['prerelease-trigger'], created: false, tag: null, checks: [check('ci-green', true), bad] }) });
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(r.output.tag, undefined);
  assert.match(r.stdout, /::error title=Release stalled::.*prerelease-trigger — a deploy would fire on a candidate tag: deploy-site\.yml/);
  assert.match(r.summary, /refused on \*\*prerelease-trigger\*\*/);
});

test('#467 cut: a transient refusal (empty standing, or an older CLI with none) stays a warning', { skip: !HAS_JQ && 'jq not installed' }, () => {
  for (const standing of [[], undefined]) {
    const r = runWithStub(CUT, { exit: 1, stdout: JSON.stringify({ ok: false, noop: false, ...(standing ? { standing } : {}), created: false, tag: null, checks: [check('ci-green', false)] }) });
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /::warning::colab release cut refused: ci-green/);
    assert.doesNotMatch(r.stdout, /Release stalled/);
    assert.doesNotMatch(r.summary, /Release stalled/);
  }
});

test('#468 finalize: the summary says why no final, and lists the other open candidates — at most ten', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const skipped = (n) => Array.from({ length: n }, (_, i) => ({ tag: `v1.3.0-rc.${n - i}`, state: 'testing', detail: `test-period: ${i}h left`, endsAt: '2026-10-06T00:00:00Z' }));
  const three = runWithStub(FIN, { exit: 0, stdout: JSON.stringify({ state: 'testing', tagged: false, finalTag: null, checks: [], why: { line: 'no candidate\'s own test period has elapsed clean — v1.3.0-rc.1 is first', next: null }, skipped: skipped(3) }) });
  assert.strictEqual(three.status, 0);
  assert.match(three.summary, /\*\*Why no final:\*\* no candidate's own test period has elapsed clean — v1\.3\.0-rc\.1 is first/);
  assert.strictEqual((three.summary.match(/^- v1\.3\.0-rc\.\d+: testing — test-period: /gm) || []).length, 3);
  assert.doesNotMatch(three.summary, /more$/m);
  assert.match(three.stdout, /Finalize: testing — no candidate's own test period/);

  const many = runWithStub(FIN, { exit: 0, stdout: JSON.stringify({ state: 'testing', tagged: false, finalTag: null, checks: [], why: { line: 'x', next: null }, skipped: skipped(15) }) });
  assert.strictEqual((many.summary.match(/^- v1\.3\.0-rc\.\d+: /gm) || []).length, 10);
  assert.match(many.summary, /^- … 5 more$/m);

  const stuck = runWithStub(FIN, { exit: 1, stdout: JSON.stringify({ state: 'needs-new-candidate', tagged: false, finalTag: null, checks: [], why: { line: 'v1.3.0-rc.4: needs-new-candidate — trunk-green: red', next: null }, skipped: [] }) });
  assert.strictEqual(stuck.status, 0);
  assert.match(stuck.stdout, /::warning::colab release finalize: needs-new-candidate — v1\.3\.0-rc\.4: needs-new-candidate — trunk-green: red/);
});

test('#468 finalize: an older CLI with no why and no skipped prints exactly what it did before', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const r = runWithStub(FIN, { exit: 0, stdout: JSON.stringify({ state: 'testing', tagged: false, finalTag: null, checks: [check('test-period', false)] }) });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /^Finalize: testing$/m);
  assert.doesNotMatch(r.summary, /Why no final|Other open candidates/);
});

// --- #474: the dry run on a fix branch ------------------------------------------------------

const { DRY_RUN_STEP, PUBLISH_STEP_MARKER, DRY_RUN_CONDITIONAL_STEPS } = require('./ci-cure.js');
const PROMOTE = 'Promote unattended (colab promote --auto)';

/** Like runWithStub, but records the stub colab's argv and every `gh` call, with DRY_RUN set. */
function runDry(step, { stdout, exit = 0, dry }) {
  const dir = tmpdir('release-auto-dry-');
  const log = path.join(dir, 'calls.log');
  const stub = path.join(dir, 'colab');
  fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(log)}, 'colab ' + process.argv.slice(2).join(' ') + '\\n');
process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${exit};\n`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "gh $*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  const out = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', stepScript(step)], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, ...RETRY_ENV, PATH: `${bin}:${process.env.PATH}`, COLAB: stub, RUNNER_TEMP: dir,
      GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, CI_WORKFLOW: 'CI', DRY_RUN: dry ? 'true' : 'false' },
  });
  const o = {};
  for (const line of fs.readFileSync(out, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) o[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { status: r.status, output: o, calls, summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '' };
}

test('#474 dry run: the dispatch input, the forced-dry rule and a concurrency group of its own are declared', () => {
  for (const [label, text] of [['template', TEXT], ['own copy', OWN]]) {
    assert.match(text, /workflow_dispatch:\n[\s\S]*?inputs:\n\s+dry_run:\n[\s\S]*?type: boolean\n\s+default: false/, label);
    assert.match(text, /DRY_RUN: \$\{\{ github\.event_name == 'workflow_dispatch' && \(inputs\.dry_run \|\| github\.ref_name != 'main'\) \}\}/, label);
    assert.match(text, /group: release-auto\$\{\{ github\.event_name == 'workflow_dispatch' && \(inputs\.dry_run \|\| github\.ref_name != 'main'\) && format\('-dry-\{0\}', github\.ref_name\) \|\| /, label);
    assert.match(text, /persist-credentials: \$\{\{ env\.DRY_RUN != 'true' \}\}/, label);
    assert.ok(text.includes(`- name: ${DRY_RUN_STEP}\n        if: env.DRY_RUN == 'true'\n`), `${label}: the sentinel step, byte-identical to ci-cure's DRY_RUN_STEP`);
  }
});

test('#474 dry run: every release-job step a dry run turns off is a [publish] step, and nothing else is', () => {
  for (const [label, text] of [['template', TEXT], ['own copy', OWN]]) {
    const job = text.slice(text.indexOf('\n  release:\n'), text.search(/\n {2}npm:\n/));
    const steps = job.split(/\n {6}- /).slice(1);
    const off = steps.filter((st) => /\n {8}if: env\.DRY_RUN != 'true'/.test(st)).map((st) => st.match(/^name: (.*)/)[1]);
    // #669: the downloads target is the template's alone — this repo publishes no downloads.
    const downloads = label === 'template' ? [`Read the downloads target ${PUBLISH_STEP_MARKER}`] : [];
    assert.deepStrictEqual(off.sort(), [`Publish GitHub Release (same run) ${PUBLISH_STEP_MARKER}`, ...downloads, `Read the npm target (colab release npm) ${PUBLISH_STEP_MARKER}`].sort(), label);
    const marked = steps.map((st) => (st.match(/^name: (.*)/) || [])[1]).filter((n) => n && n.endsWith(PUBLISH_STEP_MARKER));
    assert.deepStrictEqual(marked.sort(), off.sort(), `${label}: a [publish] name with no DRY_RUN guard would be a skipped step D3 admits for no reason`);
  }
});

test('#474 dry run: cut and finalize pass --dry and hand no tag on; an ordinary run passes no --dry', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const cutOut = JSON.stringify({ ok: true, noop: false, created: true, tag: 'v1.3.0-rc.1', final: true, checks: [] });
  const dry = runDry(CUT, { stdout: cutOut, dry: true });
  assert.strictEqual(dry.status, 0);
  assert.match(dry.calls[0], /^colab release cut --auto --dry --json$/);
  assert.deepStrictEqual(dry.output, {}, 'no tag=/final= on a dry run, even when the verdict claims created');
  assert.match(dry.summary, /Dry run — would cut: v1\.3\.0-rc\.1/);
  const real = runDry(CUT, { stdout: cutOut, dry: false });
  assert.match(real.calls[0], /^colab release cut --auto --json$/);
  assert.strictEqual(real.output.tag, 'v1.3.0-rc.1');

  const finOut = JSON.stringify({ state: 'finalized', tagged: true, finalTag: 'v1.3.0', checks: [] });
  const fdry = runDry(FIN, { stdout: finOut, dry: true });
  assert.strictEqual(fdry.status, 0);
  assert.match(fdry.calls[0], /^colab release finalize --auto --dry --json$/);
  assert.strictEqual(fdry.output.tag, undefined);
  assert.strictEqual(runDry(FIN, { stdout: finOut, dry: false }).output.tag, 'v1.3.0');
});

test('#474 dry run: promote passes --dry and never dispatches CI, even on a promoted verdict', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const out = JSON.stringify({ ok: true, promoted: true, noop: false, sha: 'abc', reason: null, checks: [] });
  const dry = runDry(PROMOTE, { stdout: out, dry: true });
  assert.strictEqual(dry.status, 0);
  assert.deepStrictEqual(dry.calls, ['colab promote --auto --dry --json']);
  assert.strictEqual(dry.output.promoted, undefined);
  const real = runDry(PROMOTE, { stdout: out, dry: false });
  assert.ok(real.calls.some((c) => /^gh workflow run CI --ref main$/.test(c)), real.calls.join('\n'));
  assert.strictEqual(real.output.promoted, 'true');
});

// #694: #547 added a step a dry run skips, nothing went red, and D3 then refused every dry run of the
// template. So every conditional step of the release job has to be classified here.
test('#694 every conditional release-job step is a [publish] step, one every dry run skips, or runs on a dispatch', () => {
  const job = TEXT.slice(TEXT.indexOf('\n  release:\n'), TEXT.search(/\n {2}npm:\n/));
  const conditional = job.split(/\n {6}- /).slice(1)
    .filter((st) => /\n {8}if: /.test(st)).map((st) => st.match(/^name: (.*)/)[1])
    .filter((n) => !n.endsWith(PUBLISH_STEP_MARKER) && !DRY_RUN_CONDITIONAL_STEPS.includes(n));
  assert.deepStrictEqual(conditional.sort(), [
    DRY_RUN_STEP,
    'Promote unattended (colab promote --auto)',
    'Cut a candidate (colab release cut --auto)',
    'Heavy lane green at the candidate?',
    'Finalize the newest clean candidate (colab release finalize --auto)',
  ].sort(), 'a new conditional step: decide how a dry run reads it (ci-cure D3), then classify it here');
});

test('#694 the steps D3 admits by name exist byte for byte, under the conditions that make every dry run skip them', () => {
  assert.deepStrictEqual([...DRY_RUN_CONDITIONAL_STEPS], [
    'Retry a refused cut once the CLI moved (#547)', 'Start the heavy lane at the new candidate']);
  const [retry, heavy] = DRY_RUN_CONDITIONAL_STEPS;
  assert.ok(TEXT.includes(`- name: ${retry}\n        id: retry\n        if: env.RETRY_RUN == 'true'\n`), 'runs only on a retry run');
  assert.match(TEXT, /RETRY_RUN: \$\{\{ github\.event_name == 'schedule' && github\.event\.schedule == '47 \* \* \* \*' \}\}/, 'a dispatch is never a retry run');
  assert.ok(TEXT.includes(`- name: ${heavy}\n        if: steps.cut.outputs.tag != ''\n`), 'needs a tag, and a dry run hands none on');
});

// #480: a HANDBOOK_REF the handbook does not carry falls back — newest final tag, else `next` — with a
// warning, instead of failing the run (and with it, `colab trunk-ci` at the adopter's trunk).
function handbookUpstream({ branches = [], tags = [] }) {
  const dir = tmpdir('release-auto-upstream-');
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  const commit = (label) => {
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tools', 'colab'), `${label}\n`);
    g('add', '-A'); g('commit', '-q', '-m', label);
  };
  commit('main');
  for (const b of branches) { g('checkout', '-q', '-b', b, 'main'); commit(b); }
  for (const t of tags) { g('checkout', '-q', 'main'); commit(t); g('tag', '-a', '-m', t, t); }
  g('checkout', '-q', 'main');
  return dir;
}
function fetchCli(repo, ref) {
  const dir = tmpdir('release-auto-fetch-');
  execFileSync('git', ['init', '-q'], { cwd: dir }); // the runner's checkout: the step sets the tag identity in it
  const summary = path.join(dir, 'summary');
  const env = path.join(dir, 'env');
  const r = spawnSync('bash', ['-c', stepScript('Fetch the colab CLI')], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, ...RETRY_ENV, HANDBOOK_REF: ref, HANDBOOK_REPO: `file://${repo}`, RUNNER_TEMP: dir, GITHUB_ENV: env, GITHUB_STEP_SUMMARY: summary, GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig') },
  });
  const cli = path.join(dir, 'colab-handbook', 'tools', 'colab');
  return {
    status: r.status, stderr: r.stderr, stdout: r.stdout,
    got: fs.existsSync(cli) ? fs.readFileSync(cli, 'utf8').trim() : null,
    summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '',
  };
}

test('#480 fetch the CLI: a ref that exists is used as written, with no warning', () => {
  const repo = handbookUpstream({ branches: ['stable', 'next'], tags: ['v1.2.0', 'v1.3.0-rc.1'] });
  for (const [ref, want] of [['stable', 'stable'], ['next', 'next'], ['v1.2.0', 'v1.2.0'], ['v1.3.0-rc.1', 'v1.3.0-rc.1']]) {
    const r = fetchCli(repo, ref);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.got, want, ref);
    assert.doesNotMatch(r.stdout, /::warning::/, ref);
    assert.strictEqual(r.summary, '', ref);
  }
});

test('#480 fetch the CLI: a missing ref falls back to the newest FINAL tag — never a candidate — with a warning', () => {
  const repo = handbookUpstream({ branches: ['next'], tags: ['v1.12.0', 'v1.12.9', 'v1.12.10', 'v1.13.0-rc.2'] });
  const r = fetchCli(repo, 'stable');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.got, 'v1.12.10', 'sorted as versions: v1.12.10 > v1.12.9, and an rc tag is not a final');
  assert.match(r.stdout, /::warning::HANDBOOK_REF "stable" is not a branch or tag .* using "v1\.12\.10"/);
  assert.match(r.summary, /`stable` does not exist upstream — fetched `v1\.12\.10`/);
});

test('#480 fetch the CLI: a missing ref with no final tag yet falls back to next, with a warning', () => {
  const repo = handbookUpstream({ branches: ['next'], tags: ['v1.12.0-rc.9'] });
  const r = fetchCli(repo, 'stable');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.got, 'next');
  assert.match(r.stdout, /::warning::HANDBOOK_REF "stable" .* using "next"/);
});

test('#480/#427 fetch the CLI: a final older than MIN_FINAL is never a fallback — it rejects --auto', () => {
  // Today's upstream shape: finals up to v1.11.0 (no `--auto`), the channel era only as candidates.
  const repo = handbookUpstream({ branches: ['next'], tags: ['v1.9.0', 'v1.10.0', 'v1.11.0', 'v1.12.0-rc.9'] });
  const r = fetchCli(repo, 'stable');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.got, 'next');
  // MIN_FINAL names a final whose CLI carries what the template calls: pin it to the first one that does.
  const min = /MIN_FINAL="(v\d+\.\d+\.\d+)"/.exec(stepScript('Fetch the colab CLI'));
  assert.ok(min, 'MIN_FINAL not declared');
  assert.strictEqual(min[1], 'v1.12.0');
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'tools', 'colab'), 'utf8'), /--auto/);
});

test('#480 fetch the CLI: a name that only prefixes or contains a real ref is still missing', () => {
  const repo = handbookUpstream({ branches: ['next', 'stable-old'], tags: ['v1.12.0'] });
  const r = fetchCli(repo, 'stable');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.got, 'v1.12.0');
  assert.match(r.stdout, /::warning::/);
});

test('#480 fetch the CLI: an upstream that cannot be listed fails the step — it never guesses a fallback', () => {
  const r = fetchCli(path.join(os.tmpdir(), 'no-such-handbook-480.git'), 'stable');
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(r.got, null);
});

test('#480 the template\'s ref listing goes through retry_transient, before the clone', () => {
  const body = stepScript('Fetch the colab CLI');
  assert.match(body, /retry_transient git ls-remote --heads --tags "\$HANDBOOK_REPO"/);
  assert.ok(body.indexOf('git ls-remote') < body.indexOf('retry_transient fetch_cli'));
});

// ---- #547: a cut refused by a CLI defect is re-tried within the hour once the fix reaches the channel ----
// The retry step is lifted and run against a real main checkout and a real fetched-CLI clone (both
// git repos whose tag and commit DATES are set), with `gh run list` stubbed on PATH.
const RETRY_STEP = 'Retry a refused cut once the CLI moved (#547)';
const HOURLY = /^ {4}- cron: "([^"]+)"$/gm;

const gitIn = (cwd, args, epoch) => execFileSync('git', args, {
  cwd, encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    ...(epoch ? { GIT_COMMITTER_DATE: `@${epoch} +0000`, GIT_AUTHOR_DATE: `@${epoch} +0000` } : {}) },
});
const minutesAgo = (m) => Math.floor(Date.now() / 1000) - m * 60;

/**
 * Runs the retry step. `cli` = { commitAgo, tagAgo } in minutes (tagAgo omitted: no tag at the CLI's
 * commit, e.g. a plain branch ref); `headTag` tags main's head; `runs` is what `gh run list` prints,
 * or null for a list that fails.
 */
function runRetry({ cli, headTag = null, lightweight = false, runs = [], runId = '900', ref }) {
  const dir = tmpdir('release-auto-547-');
  const main = path.join(dir, 'main');
  const origin = path.join(dir, 'origin.git');
  const hb = path.join(dir, 'colab-handbook');
  for (const d of [main, hb]) { fs.mkdirSync(d); gitIn(d, ['init', '-q']); }
  gitIn(main, ['commit', '-q', '--allow-empty', '-m', 'feat: x']);
  if (headTag) gitIn(main, lightweight ? ['tag', headTag] : ['tag', '-a', headTag, '-m', headTag]);
  // #735: the decide job's checkout carries no tags — the step reads them from origin, as on a runner.
  gitIn(dir, ['clone', '-q', '--bare', main, origin]);
  gitIn(main, ['remote', 'add', 'origin', origin]);
  for (const t of gitIn(main, ['tag', '--list']).split('\n').filter(Boolean)) gitIn(main, ['tag', '-d', t]);
  gitIn(hb, ['commit', '-q', '--allow-empty', '-m', 'fix: the false positive'], minutesAgo(cli.commitAgo));
  if (cli.tagAgo !== undefined) gitIn(hb, ['tag', '-a', 'v1.13.0-rc.21', '-m', 'rc'], minutesAgo(cli.tagAgo));
  const hbBranch = gitIn(hb, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'gh.log');
  fs.writeFileSync(path.join(bin, 'gh'), runs === null
    ? `#!/bin/bash\necho "gh $*" >> "${log}"; echo "HTTP 403: Resource not accessible by integration" >&2; exit 1\n`
    : `#!/bin/bash\necho "gh $*" >> "${log}"; cat <<'JSON'\n${JSON.stringify(runs)}\nJSON\n`, { mode: 0o755 });
  const out = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', stepScript(RETRY_STEP)], {
    cwd: main, encoding: 'utf8',
    // #735: the step fetches HANDBOOK_REF itself (a file:// URL, so --depth and the tag auto-follow behave
    // as over the network); the release job's CLI checkout is not there yet.
    env: { ...process.env, ...RETRY_ENV, PATH: `${bin}:${process.env.PATH}`, HANDBOOK_REPO: `file://${hb}`, HANDBOOK_REF: ref || hbBranch,
      RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, GITHUB_WORKFLOW: 'Release (auto)', GITHUB_RUN_ID: runId, RETRY_WINDOW_MINUTES: '130' },
  });
  const retry = (/^retry=(\w+)$/m.exec(fs.readFileSync(out, 'utf8')) || [])[1];
  return { status: r.status, stderr: r.stderr, retry, summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '', gh: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('#547 refused -> fixed -> retried: a refusal tags nothing, the CLI moves, the hourly run re-tries and cuts', { skip: !HAS_JQ && 'jq not installed' }, () => {
  // T+0: the cut is refused by a CLI defect — nothing tagged, the run stays green.
  const refused = runWithStub(CUT, { exit: 1, stdout: JSON.stringify({ ok: false, noop: false, created: false, tag: null, checks: [{ condition: 'schema-additive', ok: false, detail: 'a false positive' }] }) });
  assert.strictEqual(refused.status, 0);
  assert.strictEqual(refused.output.tag, undefined);
  // The fix reaches the channel 18 min ago (its release tag's date); main's head is still untagged.
  const r = runRetry({ cli: { commitAgo: 40, tagAgo: 18 }, runs: [{ databaseId: 1, conclusion: 'success', createdAt: '2026-10-07T00:00:00Z' }] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.retry, 'true');
  assert.match(r.summary, /reached HANDBOOK_REF 18 min ago/);
  assert.strictEqual(r.gh, '', 'a recent move decides alone — no run listing needed');
  // The cut it lets through now passes with the fixed CLI.
  const cut = runWithStub(CUT, { exit: 0, stdout: JSON.stringify({ ok: true, noop: false, created: true, tag: 'v2.0.0-rc.1', checks: [{ condition: 'schema-additive', ok: true, detail: 'additive' }] }) });
  assert.strictEqual(cut.output.tag, 'v2.0.0-rc.1');
});

test('#547 the move is the release tag\'s date, not the commit\'s: an old commit tagged onto the channel just now retries', () => {
  assert.strictEqual(runRetry({ cli: { commitAgo: 600, tagAgo: 10 } }).retry, 'true');
  // No tag at the CLI's commit (a plain branch ref): the commit date is the move.
  assert.strictEqual(runRetry({ cli: { commitAgo: 30 } }).retry, 'true');
  assert.strictEqual(runRetry({ cli: { commitAgo: 300 } }).retry, 'false');
});

test('#547 nothing to retry: a CLI that has not moved within the window, or a head that already carries a tag', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const stale = runRetry({ cli: { commitAgo: 400, tagAgo: 300 }, runs: [{ databaseId: 1, conclusion: 'success', createdAt: '2026-10-07T00:00:00Z' }] });
  assert.strictEqual(stale.status, 0, stale.stderr);
  assert.strictEqual(stale.retry, 'false');
  assert.match(stale.summary, /nothing to retry; the daily run cuts as usual/);
  const tagged = runRetry({ cli: { commitAgo: 20, tagAgo: 5 }, headTag: 'v2.0.0-rc.1' });
  assert.strictEqual(tagged.retry, 'false');
  assert.match(tagged.summary, /already carries v2\.0\.0-rc\.1/);
  assert.strictEqual(tagged.gh, '');
  // #735: read from origin's list, a lightweight tag (no peeled ^{} line) counts the same.
  const light = runRetry({ cli: { commitAgo: 20, tagAgo: 5 }, headTag: 'v2.0.0-rc.2', lightweight: true });
  assert.strictEqual(light.retry, 'false');
  assert.match(light.summary, /already carries v2\.0\.0-rc\.2 /);
});

test('#735 retry: a HANDBOOK_REF that cannot be fetched cannot rule a move out — the release job re-tries the cut', () => {
  const r = runRetry({ cli: { commitAgo: 400, tagAgo: 300 }, ref: 'no-such-channel' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.retry, 'true');
  assert.match(r.summary, /could not fetch HANDBOOK_REF "no-such-channel"/);
  assert.strictEqual(r.gh, '', 'decided before the run listing');
});

test('#547 a run the hourly run displaced from the shared concurrency group gets its cut done', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const old = { cli: { commitAgo: 400, tagAgo: 300 } };
  const displaced = runRetry({ ...old, runId: '900', runs: [
    { databaseId: 900, conclusion: '', createdAt: '2026-10-07T03:47:00Z' }, // this run — ignored
    { databaseId: 899, conclusion: 'cancelled', createdAt: '2026-10-07T03:40:00Z' },
    { databaseId: 850, conclusion: 'success', createdAt: '2026-10-07T03:17:00Z' },
  ] });
  assert.strictEqual(displaced.retry, 'true');
  assert.match(displaced.summary, /was cancelled/);
  assert.match(displaced.gh, /run list --workflow Release \(auto\) --commit [0-9a-f]{40} /);
  // Once a later run at the head finished, the old cancellation earns nothing more.
  const handled = runRetry({ ...old, runs: [
    { databaseId: 899, conclusion: 'cancelled', createdAt: '2026-10-07T03:40:00Z' },
    { databaseId: 870, conclusion: 'success', createdAt: '2026-10-07T03:47:00Z' },
  ] });
  assert.strictEqual(handled.retry, 'false');
  // A list that cannot be read re-tries rather than guessing; the step still ends green.
  const unreadable = runRetry({ ...old, runs: null });
  assert.strictEqual(unreadable.status, 0, unreadable.stderr);
  assert.strictEqual(unreadable.retry, 'true');
});

test('#547 wiring: the hourly run is recognised, cuts only through the retry step, and never promotes or finalizes', () => {
  const crons = [...TEXT.matchAll(HOURLY)].map((m) => m[1]);
  assert.ok(crons.includes('17 3 * * *'), 'the daily cron is still there');
  // #735: workflow-level, so the decide job and the release job read the one string.
  const retryRun = /^ {2}RETRY_RUN: \$\{\{ github\.event_name == 'schedule' && github\.event\.schedule == '([^']+)' \}\}$/m.exec(TEXT);
  assert.ok(retryRun, 'RETRY_RUN not declared in the workflow env');
  assert.strictEqual(TEXT.match(/^\s+RETRY_RUN:/gm).length, 1, 'one RETRY_RUN, one copy of the cron string');
  assert.ok(crons.includes(retryRun[1]), `RETRY_RUN names "${retryRun[1]}", which is not a cron of on.schedule (${crons.join(' | ')})`);
  assert.notStrictEqual(retryRun[1], '17 3 * * *', 'the retry cron must not be the daily one');
  assert.match(TEXT, /^ {6}RETRY_WINDOW_MINUTES: "\d+"/m);
  const ifOf = (name) => {
    const lines = TEXT.split('\n');
    const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
    return lines.slice(at + 1, at + 4).find((l) => /^\s+if: /.test(l)) || '';
  };
  for (const name of ['Promote unattended (colab promote --auto)', FIN]) {
    assert.match(ifOf(name), /\(github\.event_name == 'schedule' && env\.RETRY_RUN != 'true'\) \|\| github\.event_name == 'workflow_dispatch'/, name);
  }
  // #735: the retry step lives in the decide job; the cut reads its verdict through the job output.
  assert.match(ifOf(CUT), /&& \(env\.RETRY_RUN != 'true' \|\| needs\.decide\.outputs\.retry == 'true'\)$/);
  assert.match(ifOf(RETRY_STEP), /if: env\.RETRY_RUN == 'true'$/);
  const decide = TEXT.slice(TEXT.indexOf('\n  decide:\n'), TEXT.indexOf('\n  release:\n'));
  assert.ok(decide.includes(`- name: ${RETRY_STEP}\n`), 'the retry step is a step of the decide job');
  assert.strictEqual(TEXT.split(`- name: ${RETRY_STEP}\n`).length, 2, 'exactly one retry step');
  assert.match(decide, /^ {6}retry: \$\{\{ steps\.retry\.outputs\.retry \}\}$/m);
  assert.ok(decide.indexOf(`- name: ${RETRY_STEP}`) < decide.indexOf('- name: Decide whether this run has work'), 'the retry verdict exists before the work verdict reads it');
  assert.match(stepScript(RETRY_STEP), /retry_transient gh run list/);
  assert.match(stepScript(RETRY_STEP), /retry_transient fetch_ref/);
});

// ---- #735: a run with nothing to do ends in the decide job -----------------------------------------
const WORK_STEP = 'Decide whether this run has work';

/**
 * Runs the decide job's work step against an origin whose tags are `tags` ({ name: sha-key }), with the
 * checkout's origin pointing at it. `sha` picks the commit the event names: 'head', 'old' or a literal.
 */
function runWork({ event, conclusion = '', sha = 'head', retryRun = 'false', retry = '', tags = {}, noOrigin = false, upstream = 'CI', upstreamEvent = 'push' }) {
  const dir = tmpdir('release-auto-735-');
  const main = path.join(dir, 'main');
  const origin = path.join(dir, 'origin.git');
  fs.mkdirSync(main);
  gitIn(main, ['init', '-q']);
  gitIn(main, ['commit', '-q', '--allow-empty', '-m', 'feat: old']);
  const old = gitIn(main, ['rev-parse', 'HEAD']).trim();
  gitIn(main, ['commit', '-q', '--allow-empty', '-m', 'feat: head']);
  const head = gitIn(main, ['rev-parse', 'HEAD']).trim();
  const shas = { head, old };
  for (const [name, at] of Object.entries(tags)) gitIn(main, ['tag', '-a', name, '-m', name, shas[at]]);
  gitIn(dir, ['clone', '-q', '--bare', main, origin]);
  gitIn(main, ['remote', 'add', 'origin', noOrigin ? path.join(dir, 'gone.git') : origin]);
  const out = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', stepScript(WORK_STEP)], {
    cwd: main, encoding: 'utf8',
    env: { ...process.env, ...RETRY_ENV, RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary,
      EVENT: event, CONCLUSION: conclusion, RUN_SHA: shas[sha] !== undefined ? shas[sha] : sha, RETRY_RUN: retryRun, RETRY: retry, UPSTREAM: upstream, UPSTREAM_EVENT: upstreamEvent },
  });
  const work = (/^work=(\w+)$/m.exec(fs.readFileSync(out, 'utf8')) || [])[1];
  return { status: r.status, stderr: r.stderr, work, summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '' };
}

test('#735 done-when: a CI-fired run at a sha that already carries its tag starts no release job', () => {
  for (const tag of ['v2.0.0-rc.3', 'v2.0.0']) {
    const r = runWork({ event: 'workflow_run', conclusion: 'success', tags: { [tag]: 'head' } });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.work, 'false', tag);
    assert.match(r.summary, new RegExp(`already carries ${tag.replace(/\./g, '\\.')} — a cut there is a no-op`));
  }
  // The release job's only gate is this verdict, and npm, npm-record and deploy all need the release job.
  const release = TEXT.slice(TEXT.indexOf('\n  release:\n'), TEXT.indexOf('\n  npm:'));
  assert.match(release, /^ {4}if: needs\.decide\.outputs\.work == 'true'$/m);
  assert.match(TEXT.slice(TEXT.indexOf('\n  decide:\n'), TEXT.indexOf('\n  release:\n')), /^ {6}work: \$\{\{ steps\.work\.outputs\.work \}\}$/m);
  for (const job of ['npm', 'npm-record', 'deploy']) {
    const body = TEXT.slice(TEXT.indexOf(`\n  ${job}:\n`));
    assert.match(body, /^ {4}needs: (release|\[release, npm\])$/m, job);
  }
});

test('#735 done-when: an hourly run on a tagged head starts no release job', () => {
  const r = runWork({ event: 'schedule', retryRun: 'true', retry: 'false' });
  assert.strictEqual(r.work, 'false');
  assert.match(r.summary, /nothing to retry/);
  assert.strictEqual(runWork({ event: 'schedule', retryRun: 'true', retry: 'true' }).work, 'true');
  // The retry step itself, on a tagged head: retry=false — the verdict the line above turns into work=false.
  assert.strictEqual(runRetry({ cli: { commitAgo: 20, tagAgo: 5 }, headTag: 'v2.0.0-rc.1' }).retry, 'false');
});

test('#735 a red CI run is no work; an untagged sha, a non-release tag, or a tag on another commit is work', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', '']) {
    const r = runWork({ event: 'workflow_run', conclusion });
    assert.strictEqual(r.work, 'false', conclusion);
    assert.match(r.summary, /nothing to cut/);
  }
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success' }).work, 'true');
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success', tags: { 'v2.0.0-rc.1': 'old' } }).work, 'true', 'a tag at an older commit');
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success', sha: 'old', tags: { 'v2.0.0-rc.1': 'head' } }).work, 'true', 'the head carries one, the CI-tested sha does not — the CLI rules (#622)');
  for (const name of ['v2', 'v2.0.0-beta.1', 'v2.0.0-rc.0', 'release-2.0.0', 'v2.0.0-rc.1-hotfix']) {
    assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success', tags: { [name]: 'head' } }).work, 'true', name);
  }
});

test('#735 anything the decide job cannot read is work: an unreadable tag list, an unnamed sha, an unknown event', () => {
  const gone = runWork({ event: 'workflow_run', conclusion: 'success', tags: { 'v2.0.0-rc.1': 'head' }, noOrigin: true });
  assert.strictEqual(gone.status, 0, gone.stderr);
  assert.strictEqual(gone.work, 'true');
  assert.match(gone.summary, /could not list the tags/);
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success', sha: '' }).work, 'true');
  assert.strictEqual(runWork({ event: 'repository_dispatch' }).work, 'true');
});

test('#735 a dispatch (dry or not) and the daily run always run the release job', () => {
  const dispatch = runWork({ event: 'workflow_dispatch', tags: { 'v2.0.0-rc.1': 'head' } });
  assert.strictEqual(dispatch.work, 'true');
  assert.match(dispatch.summary, /a dry run proves a fix only by running it \(#474\)/);
  const daily = runWork({ event: 'schedule', retryRun: 'false', tags: { 'v2.0.0': 'head' } });
  assert.strictEqual(daily.work, 'true');
  assert.match(daily.summary, /the daily run/);
});

test('#735 wiring: the decide job is a one-commit checkout with no toolchain, the CLI never fetched in full', () => {
  const decide = TEXT.slice(TEXT.indexOf('\n  decide:\n'), TEXT.indexOf('\n  release:\n'));
  assert.match(decide, /fetch-depth: 1\n\s+sparse-checkout: \.github\n/);
  assert.doesNotMatch(decide, /setup-node|fetch-depth: 0|tools\/colab|node "\$COLAB"/);
  assert.match(decide, /^ {6}contents: read\b/m);
  assert.doesNotMatch(decide, /: write\b/, 'the decide job writes nothing');
  assert.match(decide, /- name: Decide whether this run has work\n {8}id: work\n {8}env:/, 'the work step has no if: — it runs on every event, dispatch included');
});

// ---- #785: the heavy lane's completion re-runs the release ------------------------------------------

test('#785 trigger: workflow_run lists the heavy workflow beside CI, and HEAVY_WORKFLOW names the same one', () => {
  const m = /workflow_run:\s*\n(?:\s*#.*\n)*\s*workflows:\s*\[([^\]]*)\]/.exec(TEXT);
  assert.ok(m, 'no workflow_run.workflows list');
  const names = m[1].split(',').map((x) => x.trim().replace(/^["']|["']$/g, ''));
  assert.deepStrictEqual(names.slice(0, 2), ['CI', 'CI (heavy)']); // the rest is the #835 completeness test's
  const heavyName = /^name: (.+)$/m.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'templates', 'ci-node-heavy.yml'), 'utf8'))[1].trim();
  assert.strictEqual(heavyName, 'CI (heavy)', 'the name the trigger waits on is the heavy template\'s own');
  assert.match(TEXT, /^ {2}HEAVY_WORKFLOW: "CI \(heavy\)"$/m);
  assert.match(TEXT, /branches: \[main\]/);
});

test('#785 decide: a dispatched heavy run that went green starts the release job; its nightly schedule run, or a red one, does not', () => {
  const dispatched = runWork({ event: 'workflow_run', conclusion: 'success', upstream: 'CI (heavy)', upstreamEvent: 'workflow_dispatch' });
  assert.strictEqual(dispatched.status, 0, dispatched.stderr);
  assert.strictEqual(dispatched.work, 'true');
  const nightly = runWork({ event: 'workflow_run', conclusion: 'success', upstream: 'CI (heavy)', upstreamEvent: 'schedule' });
  assert.strictEqual(nightly.work, 'false');
  assert.match(nightly.summary, /only a dispatched heavy run re-runs the release/);
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'failure', upstream: 'CI (heavy)', upstreamEvent: 'workflow_dispatch' }).work, 'false');
  // CI itself is unchanged, whatever event started it (a promotion dispatches it, #440).
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success', upstream: 'CI', upstreamEvent: 'workflow_dispatch' }).work, 'true');
  // A sha that already carries its tag is still a no-op for the heavy run too.
  assert.strictEqual(runWork({ event: 'workflow_run', conclusion: 'success', upstream: 'CI (heavy)', upstreamEvent: 'workflow_dispatch', tags: { 'v2.0.0': 'head' } }).work, 'false');
});

const VERDICT = { ok: false, noop: true, created: false, tag: null, standing: [], final: false,
  checks: [{ condition: 'heavy-lane', ok: false, detail: 'no heavy run at main@abc1234 yet — start it: gh workflow run ci-heavy.yml --ref main' }] };

test('#785 cut: prose ahead of the verdict (an older CLI) is read past; the verdict behind it decides, not "no verdict"', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fx = cutShaFixture();
  const prose = '  ↻ dispatched ci-heavy.yml on main at abc1234 (#610) — wait with `gh run watch`.\n';
  fs.writeFileSync(fx.stub, [
    "const a = process.argv.slice(2);",
    "if (a.includes('--help')) return;",
    `process.stdout.write(${JSON.stringify(prose + JSON.stringify(VERDICT, null, 2) + '\n')});`,
  ].join('\n'));
  const r = runStep(CUT, { cwd: fx.repo, env: { COLAB: fx.stub, EVENT: 'workflow_dispatch', RUN_SHA: '' } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /produced no verdict/);
  assert.match(r.stdout, /::notice::colab release cut wrote prose ahead of its verdict/);
});

test('#785 cut: a final route waiting on its heavy lane is a notice that says the run re-fires — not a warning, not an error', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fx = cutShaFixture();
  fs.writeFileSync(fx.stub, ["const a = process.argv.slice(2);", "if (a.includes('--help')) return;", `process.stdout.write(${JSON.stringify(JSON.stringify(VERDICT, null, 2) + '\n')});`].join('\n'));
  const r = runStep(CUT, { cwd: fx.repo, env: { COLAB: fx.stub, EVENT: 'workflow_dispatch', RUN_SHA: '' } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::notice title=Waiting on the heavy lane::no heavy run at main@abc1234 yet/);
  assert.match(r.stdout, /runs again when the heavy run completes/);
  assert.doesNotMatch(r.stdout, /::(warning|error)/);
});

test('#785 cut: output that holds no verdict anywhere still fails the step', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const fx = cutShaFixture();
  fs.writeFileSync(fx.stub, ["const a = process.argv.slice(2);", "if (a.includes('--help')) return;", "process.stdout.write('boom\\n');"].join('\n'));
  const r = runStep(CUT, { cwd: fx.repo, env: { COLAB: fx.stub, EVENT: 'workflow_dispatch', RUN_SHA: '' } });
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /::error::colab release cut produced no verdict/);
});

// ---- #827: an empty output is no verdict, even under jq 1.6 ----------------------------------------

/** A `colab` that crashed: nothing on stdout, exit 1 (what a refused `git fetch` left in the log, #827). */
function emptyColab(dir) {
  const p = path.join(dir, 'colab-empty.js');
  fs.writeFileSync(p, 'process.stdout.write(""); process.exitCode = 1;\n');
  return p;
}

test('#827 the jq 1.6 stub is faithful: it exits 0 on an empty file and defers to real jq otherwise', { skip: !HAS_JQ && 'jq not installed' }, () => {
  assert.ok(REAL_JQ, 'jq must be installed for this test');
  const dir = tmpdir('release-auto-jq16-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'jq'), `#!/bin/bash\n${jq16StubBody()}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const run = (file) => spawnSync('bash', ['-c', `jq -e 'has("ok")' "$1" > /dev/null 2>&1; echo $?`, '_', file], { env, encoding: 'utf8' }).stdout.trim();
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '');
  assert.strictEqual(run(empty), '0', 'the OLD guard (`! jq -e ...` on empty) would have seen a verdict — this is the bug');
  const full = path.join(dir, 'full.json');
  fs.writeFileSync(full, '{}\n');
  assert.strictEqual(run(full), '1', 'a real document still defers to jq ({} has no "ok")');
});

test('#827 cut: an empty output fails the step under a jq 1.6 (it exits 0 on empty) — no verdict', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const dir = tmpdir('release-auto-jq16-');
  const r = runStep(CUT, { stubs: { jq: jq16StubBody() }, env: { COLAB: emptyColab(dir), EVENT: 'workflow_dispatch', RUN_SHA: '' } });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::colab release cut produced no verdict/);
});

test('#827 finalize: an empty output fails the step under a jq 1.6 — no verdict', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const dir = tmpdir('release-auto-jq16-');
  const r = runStep(FIN, { stubs: { jq: jq16StubBody() }, env: { COLAB: emptyColab(dir) } });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::colab release finalize produced no verdict/);
});

test('#827 npm target: an empty output is a warning (publish=false), never a red run, under a jq 1.6', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const dir = tmpdir('release-auto-jq16-');
  const r = runStep(NPM_TARGET, { stubs: { jq: jq16StubBody() }, env: { COLAB: emptyColab(dir) } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning::colab release npm gave no verdict/);
  assert.strictEqual(r.output.publish, 'false');
});

// ---- #835: the last push workflow to finish is the run that cuts -----------------------------------

const triggerList = (text) => /workflow_run:\s*\n(?:\s*#.*\n)*\s*workflows:\s*\[([^\]]*)\]/.exec(text)[1]
  .split(',').map((x) => x.trim().replace(/^["']|["']$/g, ''));

/** The `name:`s of the workflows in `dir` that a push to main runs — each one counts for the cut. */
function pushWorkflowNames(dir) {
  const names = new Set();
  for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    const trigger = pushTrigger(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!trigger || !trigger.push || trigger.tagsOnly) continue;
    assert.ok(trigger.readable, `${f}: its push filters cannot be read, so it cannot be ruled in or out`);
    if (branchFilterMatches('main', trigger) !== true) continue;
    assert.ok(trigger.name, `${f}: a push workflow needs a name: for the release to wait on`);
    names.add(trigger.name);
  }
  return [...names].sort();
}

for (const [label, dir, text] of [
  ['template', path.join(REPO_ROOT, 'templates'), TEXT],
  ['own copy', path.join(REPO_ROOT, '.github', 'workflows'), OWN],
]) {
  test(`#835 ${label}: every workflow a push to main runs is in the trigger list`, () => {
    const names = pushWorkflowNames(dir);
    assert.ok(names.includes('CI'), `the reader found no CI among ${JSON.stringify(names)}`);
    const listed = triggerList(text);
    assert.deepStrictEqual(names.filter((n) => !listed.includes(n)), [], `missing from ${JSON.stringify(listed)}`);
  });
}

test('#835 CI completes first, instruction-files second: the first run is refused, the second cuts, a third is no work', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const listed = triggerList(TEXT);
  assert.ok(listed.includes('CI') && listed.includes('instruction-files'), 'both completions start a release run');

  const root = tmpdir('release-auto-835-');
  const work = path.join(root, 'work');
  const origin = path.join(root, 'origin.git');
  const bin = path.join(root, 'bin');
  for (const d of [work, bin, path.join(root, 'home')]) fs.mkdirSync(d);
  const g = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'release auto 835');
  g('config', 'core.hooksPath', path.join(root, '.nohooks'));
  g('remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'));
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), 'trunk: main\nexposure: released\nproduction: null\ndeploy: none\nstack: node\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  g('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
  g('commit', '-q', '--allow-empty', '-m', 'fix: a bug');
  g('push', '-q', 'origin', 'main', '--tags');
  const sha = g('rev-parse', 'HEAD');

  // `gh` answers the CLI's run and issue lists, and accepts the pre-release it publishes.
  const runsFile = path.join(root, 'runs.json');
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'case "$1 $2" in',
    `  "run list") cat "${runsFile}" ;;`,
    '  "issue list") echo "[]" ;;',
    '  "release view") exit 1 ;;',
    '  "release create"|"auth status"|"--version ") ;;',
    '  *) echo "stub gh: refusing $*" >&2; exit 1 ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  const runs = (instructionFiles) => fs.writeFileSync(runsFile, JSON.stringify([
    { workflowName: 'CI', status: 'completed', conclusion: 'success', databaseId: 1 },
    { workflowName: 'instruction-files', ...instructionFiles, databaseId: 2 },
  ].map((r) => ({ headSha: sha, event: 'push', createdAt: new Date().toISOString(), ...r }))));

  // One release run for one upstream completion: the decide step, then the release job's gate and cut.
  const releaseRun = (upstream) => {
    const env = { EVENT: 'workflow_run', CONCLUSION: 'success', RUN_SHA: sha, HEAD_SHA: sha, UPSTREAM: upstream, UPSTREAM_EVENT: 'push' };
    const decide = runStep(WORK_STEP, { cwd: work, env });
    assert.strictEqual(decide.status, 0, decide.stderr);
    if (decide.output.work !== 'true') return { work: false };
    assert.strictEqual(runStep(GATE, { cwd: work, env }).output.cut, 'true');
    const cut = runStep(CUT, {
      cwd: work,
      env: { ...env, COLAB: path.join(REPO_ROOT, 'tools', 'colab'), COLAB_HOME: path.join(root, 'home'), COLAB_SESSION: 'sess-835',
        GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'Release (auto)' },
      stubs: { gh: `exec ${JSON.stringify(path.join(bin, 'gh'))} "$@"` },
    });
    assert.strictEqual(cut.status, 0, cut.stdout + cut.stderr);
    return { work: true, ...cut };
  };

  runs({ status: 'in_progress', conclusion: null });
  const first = releaseRun('CI');
  assert.strictEqual(first.output.tag, undefined, first.stdout);
  assert.match(first.stdout, /::warning::colab release cut refused: ci-green — .*full-suite — .*instruction-files \(in_progress\)/);

  runs({ status: 'completed', conclusion: 'success' });
  const second = releaseRun('instruction-files');
  assert.strictEqual(second.output.tag, 'v1.2.1-rc.1', second.stdout + second.stderr);

  assert.deepStrictEqual(releaseRun('docs-lint'), { work: false }, 'the sha carries its candidate now');
});

test('#835 a pull request run is no work and switches the cut off — a fork\'s pull request from its own main reaches here', () => {
  for (const upstreamEvent of ['pull_request', 'pull_request_target']) {
    const work = runWork({ event: 'workflow_run', conclusion: 'success', upstream: 'docs-lint', upstreamEvent });
    assert.strictEqual(work.work, 'false', upstreamEvent);
    assert.match(work.summary, /a pull request run is not a landing/);
    for (const text of [TEXT, OWN]) {
      assert.deepStrictEqual(runGate({ EVENT: 'workflow_run', CONCLUSION: 'success', UPSTREAM_EVENT: upstreamEvent }, text), { status: 0, out: 'cut=false\n' });
    }
  }
  for (const upstreamEvent of ['push', 'workflow_dispatch']) {
    assert.deepStrictEqual(runGate({ EVENT: 'workflow_run', CONCLUSION: 'success', UPSTREAM_EVENT: upstreamEvent }), { status: 0, out: 'cut=true\n' });
  }
});

test('#835 concurrency: a run that can never cut does not take the pending place of one that can', () => {
  for (const [label, text] of [['template', TEXT], ['own copy', OWN]]) {
    // The expression is JavaScript too once `format` and `startsWith` exist: GitHub's && / || return operands.
    const expr = /^ {2}group: release-auto\$\{\{ (.+) \}\}$/m.exec(text)[1];
    const evaluate = new Function('github', 'inputs', 'format', 'startsWith', `return ${expr};`);
    const group = (eventName, run = {}, { ref = 'main', dry = false } = {}) => evaluate(
      { event_name: eventName, ref_name: ref, run_id: 7, event: { workflow_run: run } }, { dry_run: dry },
      (s, v) => s.replace('{0}', v), (s, prefix) => String(s).startsWith(prefix));
    // Every run that may cut shares one group, so two never race for a candidate number.
    for (const event of ['push', 'workflow_dispatch']) assert.strictEqual(group('workflow_run', { conclusion: 'success', event }), '', `${label} ${event}`);
    assert.strictEqual(group('schedule'), '', label);
    assert.strictEqual(group('workflow_dispatch'), '', label);
    for (const conclusion of ['failure', 'cancelled', 'skipped']) assert.strictEqual(group('workflow_run', { conclusion, event: 'push' }), '-idle-7', `${label} ${conclusion}`);
    assert.strictEqual(group('workflow_run', { conclusion: 'success', event: 'pull_request' }), '-idle-7', label);
    assert.strictEqual(group('workflow_dispatch', {}, { dry: true }), '-dry-main', label);
    assert.strictEqual(group('workflow_dispatch', {}, { ref: 'fix/x' }), '-dry-fix/x', label);
  }
});

// ---- #849: a head release.final-spacing holds back is waited for ------------------------------------

const SEND = 'Start the wait for the final spacing (#849)';
const SLEEP = 'Sleep until the spacing ends, then cut again';
const DECIDE_WORK = 'Decide whether this run has work';

/**
 * A workflow expression, evaluated. The operators these use (`&&`, `||`, `==`, `!=`) mean the same in
 * JavaScript on the values they see here; `format` and `startsWith` are handed in.
 */
function evalExpr(expr, ctx) {
  const scope = {
    github: {}, inputs: {}, env: {}, steps: {}, needs: {}, ...ctx,
    format: (s, a) => s.replace('{0}', a),
    startsWith: (a, b) => String(a === undefined ? '' : a).startsWith(b),
  };
  return new Function(...Object.keys(scope), `return (${expr});`)(...Object.values(scope));
}
/** The `if:` of the step (or job line) that follows `anchor`. */
function ifAfter(anchor, text = TEXT) {
  const at = text.indexOf(anchor);
  assert.ok(at >= 0, `${anchor} not found`);
  return /^\s+if: (.+)$/m.exec(text.slice(at))[1];
}

/** Lifted steps sharing one runner temp dir, one clock (`date`, `sleep`) and one call log. */
function spacingRunner({ now = 1800000000, colab = '', gh = 'exit 0' } = {}) {
  const dir = tmpdir('release-auto-wait-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const clock = path.join(dir, 'clock');
  const log = path.join(dir, 'log');
  fs.writeFileSync(clock, `${now}\n`);
  fs.writeFileSync(log, '');
  const stubs = {
    gh: `echo "gh $*" >> "$LOG"; ${gh}`,
    date: '/bin/cat "$CLOCK"',
    sleep: 'echo "sleep $1" >> "$LOG"; echo $(( $(/bin/cat "$CLOCK") + $1 )) > "$CLOCK"',
  };
  for (const [name, body] of Object.entries(stubs)) fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const stub = path.join(dir, 'colab.js');
  fs.writeFileSync(stub, colab);
  return {
    dir,
    log: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    verdict: (body) => fs.writeFileSync(path.join(dir, 'cut.json'), JSON.stringify(body)),
    run(step, env = {}) {
      const out = path.join(dir, 'output');
      fs.writeFileSync(out, '');
      const r = spawnSync('bash', ['-c', stepScript(step)], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, ...RETRY_ENV, PATH: `${bin}:${process.env.PATH}`, CLOCK: clock, LOG: log, COLAB: stub, RUNNER_TEMP: dir,
          GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_REPOSITORY: 'o/r', DRY_RUN: 'false', SPACING_WAIT_MAX_MINUTES: '330', ...env },
      });
      const o = {};
      for (const line of fs.readFileSync(out, 'utf8').split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) o[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return { status: r.status, output: o, stdout: r.stdout, stderr: r.stderr };
    },
  };
}
const WAIT_CALL = (until) => `gh api --silent -X POST repos/o/r/dispatches -f event_type=release-wait -F client_payload[until]=${until}`;
const RECUT_CALL = 'gh api --silent -X POST repos/o/r/dispatches -f event_type=release-recut';

test('#849 a green head inside the spacing is cut once the spacing ends — no schedule, no new merge', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const now = 1800000000;
  const end = now + 420;
  const colab = `const fs = require('fs'); const a = process.argv.slice(2);
fs.appendFileSync(process.env.LOG, 'colab ' + a.join(' ') + '\\n');
const held = Number(fs.readFileSync(process.env.CLOCK, 'utf8')) < ${end};
process.stdout.write(JSON.stringify(held
  ? { ok: false, noop: true, created: false, tag: null, heldUntil: new Date(${end} * 1000).toISOString(), checks: [] }
  : { ok: true, noop: false, created: true, tag: 'v1.2.1', final: true, heldUntil: null, deploy: { healthUrl: 'https://app.example/health', rollback: 'auto' }, checks: [] }));`;
  const r = spacingRunner({ now, colab });

  // The merge's own CI run: held, so it starts the wait.
  assert.strictEqual(r.run(CUT, { EVENT: 'workflow_run', RUN_SHA: '' }).output.tag, undefined);
  assert.strictEqual(r.run(SEND).status, 0);
  assert.ok(r.log().includes(WAIT_CALL(end)), r.log().join('\n'));

  // The `release-wait` run: no release job, the wait job sleeps past the end and asks for the cut.
  assert.strictEqual(r.run(DECIDE_WORK, { EVENT: 'repository_dispatch', ACTION: 'release-wait' }).output.work, 'false');
  const slept = r.run(SLEEP, { UNTIL: String(end) });
  assert.strictEqual(slept.status, 0, slept.stderr);
  assert.deepStrictEqual(r.log().slice(-2), ['sleep 450', RECUT_CALL]);

  // The `release-recut` run: an ordinary cut of main's head.
  assert.strictEqual(r.run(DECIDE_WORK, { EVENT: 'repository_dispatch', ACTION: 'release-recut' }).output.work, 'true');
  const cutRun = r.run(CUT, { EVENT: 'repository_dispatch', RUN_SHA: '' });
  assert.deepStrictEqual([cutRun.output.tag, cutRun.output.final], ['v1.2.1', 'v1.2.1']);
  assert.strictEqual(r.log().filter((l) => l.startsWith('colab ')).pop(), 'colab release cut --auto --json', 'no --sha: main\'s head as it is now');
  const calls = r.log().length;
  r.run(SEND);
  assert.strictEqual(r.log().length, calls, 'nothing held, nothing sent');
});

test('#849 the wait is started only for a heldUntil: older CLI, no verdict, dry run and "0" send nothing', { skip: !HAS_JQ && 'jq not installed' }, () => {
  const until = '2027-01-15T08:00:00.000Z';
  for (const [label, verdict, env] of [
    ['no cut.json (the cut step did not run)', null, {}],
    ['an older CLI names no field', { ok: false, noop: true }, {}],
    ['not held', { heldUntil: null }, {}],
    ['dry run', { heldUntil: until }, { DRY_RUN: 'true' }],
    ['waiting off', { heldUntil: until }, { SPACING_WAIT_MAX_MINUTES: '0' }],
    ['unreadable time', { heldUntil: 'soon' }, {}],
  ]) {
    const r = spacingRunner();
    if (verdict) r.verdict(verdict);
    const out = r.run(SEND, env);
    assert.strictEqual(out.status, 0, `${label}: ${out.stderr}`);
    assert.deepStrictEqual(r.log(), [], label);
  }
  const refused = spacingRunner({ gh: 'echo "HTTP 403: Resource not accessible by integration" >&2; exit 1' });
  refused.verdict({ heldUntil: until });
  const out = refused.run(SEND);
  assert.strictEqual(out.status, 0, 'a refused dispatch never fails the release run');
  assert.match(out.stdout, /::warning::could not start the wait/);
});

test('#849 the wait sleeps to the end, never under a minute, never past its cap', () => {
  const now = 1800000000;
  for (const [label, until, env, seconds] of [
    ['an ordinary wait, 30 s past the end', now + 420, {}, 450],
    ['the end already passed (clock skew)', now - 500, {}, 60],
    ['a day-long spacing: one hop of the cap', now + 86400, {}, 330 * 60],
    ['a cap edited above the job timeout', now + 86400, { SPACING_WAIT_MAX_MINUTES: '600' }, 340 * 60],
  ]) {
    const r = spacingRunner({ now });
    const out = r.run(SLEEP, { UNTIL: String(until), ...env });
    assert.strictEqual(out.status, 0, `${label}: ${out.stderr}`);
    assert.deepStrictEqual(r.log(), [`sleep ${seconds}`, RECUT_CALL], label);
  }
  const bad = spacingRunner();
  const out = bad.run(SLEEP, { UNTIL: 'a[$(id)]' });
  assert.deepStrictEqual([out.status, bad.log()], [0, []], 'a payload that is not a number is never evaluated');
});

test('#849 concurrency: the newer wait replaces the older; a run that cuts shares the old group and is never cancelled', () => {
  const group = /^ {2}group: release-auto\$\{\{ (.+) \}\}$/m.exec(TEXT)[1];
  const cancel = /^ {2}cancel-in-progress: \$\{\{ (.+) \}\}$/m.exec(TEXT)[1];
  const read = (github, inputs = {}) => [evalExpr(group, { github, inputs }), evalExpr(cancel, { github, inputs })];
  const dispatch = (action) => ({ event_name: 'repository_dispatch', ref_name: 'main', event: { action } });
  assert.deepStrictEqual(read(dispatch('release-wait')), ['-wait', true]);
  assert.deepStrictEqual(read(dispatch('release-recut')), ['', false]);
  assert.deepStrictEqual(read({ event_name: 'schedule', ref_name: 'main', event: {} }), ['', false]);
  assert.deepStrictEqual(read({ event_name: 'workflow_dispatch', ref_name: 'main', event: {} }, { dry_run: false }), ['', false]);
  assert.deepStrictEqual(read({ event_name: 'workflow_run', ref_name: 'main', event: { action: 'completed', workflow_run: { conclusion: 'success', event: 'push' } } }), ['', false]);
  assert.deepStrictEqual(read({ event_name: 'workflow_dispatch', ref_name: 'fix-x', event: {} }), ['-dry-fix-x', false]);
});

test('#849 wiring: the recut run cuts and does nothing else; only a release-wait run sleeps', () => {
  assert.match(TEXT, /^ {2}repository_dispatch:\n {4}types: \[release-wait, release-recut\]\n/m);
  assert.match(TEXT, /^ {2}SPACING_WAIT_MAX_MINUTES: "330"$/m);
  // The two event facts the lifted steps are handed by hand above.
  assert.match(TEXT, /^ {10}ACTION: \$\{\{ github\.event\.action \}\}$/m);
  assert.match(TEXT, /^ {6}UNTIL: \$\{\{ github\.event\.client_payload\.until \}\}$/m);
  const recut = {
    github: { event_name: 'repository_dispatch', event: { action: 'release-recut' } },
    env: { RETRY_RUN: 'false', DRY_RUN: 'false' },
    steps: { gate: { outputs: { cut: 'true' } }, promote: { outputs: {} }, heavy: { outputs: {} } },
    needs: { decide: { outputs: { retry: '' } } },
  };
  assert.strictEqual(evalExpr(ifAfter(`- name: ${CUT}`), recut), true, 'the cut step runs on release-recut');
  for (const step of ['Promote unattended (colab promote --auto)', 'Heavy lane green at the candidate?', FIN]) {
    assert.strictEqual(evalExpr(ifAfter(`- name: ${step}`), recut), false, `${step} stays off`);
  }
  assert.doesNotMatch(TEXT.slice(TEXT.indexOf(`- name: ${SEND}`), TEXT.indexOf('run: |', TEXT.indexOf(`- name: ${SEND}`))), /\bif:/, 'no if: — ci-cure reads conditional steps by name (#694)');
  const job = TEXT.slice(TEXT.indexOf('\n  wait:\n'));
  assert.strictEqual(evalExpr(ifAfter('\n  wait:\n'), recut), false);
  assert.strictEqual(evalExpr(ifAfter('\n  wait:\n'), { github: { event_name: 'repository_dispatch', event: { action: 'release-wait' } } }), true);
  assert.doesNotMatch(job, /^ {4}needs:|actions\/checkout|secrets\./m);
  assert.match(job, /^ {4}timeout-minutes: 350 /m);
  assert.match(job, /contents: write/);
  // The own copy is public-tool: no final spacing, so no wait.
  assert.doesNotMatch(OWN, /repository_dispatch:|release-wait/);
  assert.doesNotMatch(TEXT, /a cron more frequent than daily/, 'the hourly run never cut a held head');
  assert.match(TEXT, /GitHub starts scheduled runs late and drops many under load/);
});
