'use strict';
/**
 * #872: on a Forgejo remote `colab migration-grant` checks the same local/forge facts and PRINTS
 * the comment body + applying steps, writing nothing to the forge. Fixtures are hand-written from
 * the Forgejo 15.0.6 replies measured live on #861 (2026-12-31, task list key `workflow_runs`);
 * the `colab migration-grant` command and `colab ship --dry` were not run live there.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn, spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');
const HOST = 'git.forge.test';
const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const PROJECT_YML = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\n';
const LABEL = 'migration-granted';

function fakeForge(t, {
  labels = [LABEL], issueState = 'open', comments = [], timeline = [], statuses = {},
  runs = [], tasks = [], permissions = {}, issueBody = '',
} = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const base = '/api/v1/repos/acme/app';
    if (req.method !== 'GET') return json(404, {});
    if (req.url === `${base}/issues/90`) {
      return json(200, { number: 90, title: 'grant', body: issueBody, state: issueState, labels: labels.map((name) => ({ name })), assignees: [], created_at: '2026-12-01T00:00:00Z', html_url: 'https://forge.test/acme/app/issues/90' });
    }
    if (req.url === `${base}/issues/90/comments`) return json(200, comments);
    if (req.url.startsWith(`${base}/issues/90/timeline?`)) {
      const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
      return json(200, page === 1 ? timeline : []);
    }
    if (req.url.startsWith(`${base}/labels?`)) {
      const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
      return json(200, page === 1 ? labels.map((name) => ({ name })) : []);
    }
    if (req.url.startsWith('/api/v1/orgs/acme/labels')) return json(404, {});
    const perm = /^\/api\/v1\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(req.url);
    if (perm) {
      const who = decodeURIComponent(perm[1]);
      const p = permissions[who];
      if (!p) return json(404, {});
      if (p.status) return json(p.status, {});
      return json(200, { permission: p });
    }
    const stMatch = /^\/api\/v1\/repos\/acme\/app\/commits\/([0-9a-f]{40})\/status\?/.exec(req.url);
    if (stMatch) {
      const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
      const list = statuses[stMatch[1]] || [];
      const slice = list.slice((page - 1) * 50, page * 50);
      return json(200, slice.length ? { state: 'x', sha: stMatch[1], total_count: slice.length, statuses: slice } : { state: '', sha: '', total_count: 0, statuses: null });
    }
    if (req.url.startsWith(`${base}/actions/runs?`)) {
      const sha = /[?&]head_sha=([0-9a-f]{40})/.exec(req.url)[1];
      const list = runs.filter((r) => !r.head_sha || r.head_sha === sha);
      return json(200, { total_count: list.length, workflow_runs: list });
    }
    if (req.url.startsWith(`${base}/actions/tasks?`)) {
      const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
      return json(200, page === 1 ? { total_count: tasks.length, workflow_runs: tasks } : { total_count: 0, workflow_runs: [] });
    }
    return json(404, {});
  });
  t.after(() => new Promise((r) => server.close(r)));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, seen, statuses, runs, tasks, comments })));
}

function fixture(port, { branch = 'feat/forge-x', projectYml = PROJECT_YML, migration = false, workflowOnTrunk = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-migration-grant-forgejo-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ forges: { [HOST]: { engine: 'forgejo', api: `http://127.0.0.1:${port}/api/v1` } } }));
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "fixture gh: refusing $*" >&2\nexit 1\n', { mode: 0o755 });
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'colab migration-grant forgejo test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  const url = `https://${HOST}/acme/app.git`;
  g(work, 'remote', 'add', 'origin', url);
  g(work, 'config', `url.${origin}.insteadOf`, url);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), projectYml);
  if (workflowOnTrunk) {
    fs.mkdirSync(path.join(work, '.forgejo', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(work, '.forgejo', 'workflows', 'ci.yml'), [
      'name: CI', 'on:', '  push:', 'jobs:',
      '  migrations:', '    name: Migration round-trip (sqlite)', '    runs-on: ubuntu-latest',
      '    steps:', '      - run: echo ok', '',
    ].join('\n'));
  }
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n');
  g(work, 'add', '-A'); g(work, 'commit', '-q', '-m', 'chore: fixture'); g(work, 'push', '-q', 'origin', 'main');
  g(work, 'checkout', '-q', '-b', branch);
  const issue = Number((/(\d+)$/.exec(branch) || [])[1] || 90);
  const cl = spawnSync('node', [COLAB, 'claim', String(issue), '--branch', branch, '--repo', work], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COLAB_HOME: home, COLAB_HUMAN: '1', COLAB_SESSION: 'sess-872', COLAB_SESSION_NAME: '' },
  });
  if (cl.status !== 0) throw new Error(`claim failed: ${cl.stdout} ${cl.stderr}`);
  fs.writeFileSync(path.join(work, 'g.js'), 'module.exports = 1;\n');
  if (migration) {
    fs.mkdirSync(path.join(work, 'database', 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(work, 'database', 'migrations', '001_init.js'), 'exports.up = () => {};\n');
  }
  g(work, 'add', '-A'); g(work, 'commit', '-q', '-m', 'feat: x'); g(work, 'push', '-q', 'origin', branch);
  const headSha = g(work, 'rev-parse', 'HEAD');
  const trunkSha = g(work, 'rev-parse', 'main');
  g(work, 'checkout', '-q', 'main');
  return { work, home, bin, headSha, trunkSha, issue };
}

function colab(fx, args) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_HUMAN: '1', FORGEJO_TOKEN: 'fixture-token', COLAB_SESSION: 'sess-872', COLAB_SESSION_NAME: '' };
    const p = spawn('node', [COLAB, ...args], { env });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('#872 forge mint prints the grant comment body and applying steps, writing nothing', async (t) => {
  const srv = await fakeForge(t);
  const fx = fixture(srv.port);
  const r = await colab(fx, ['migration-grant', '90', '--branch', 'feat/forge-x', '--repo', fx.work]);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stdout, /feat\/forge-x/);
  assert.match(r.stdout, /Migration grant/);
  assert.match(r.stderr, /post the comment above/i);
  assert.match(r.stderr, /add the `migration-granted` label/i);
  assert.match(r.stderr, /nothing was written to the forge/i);
  assert.ok(srv.seen.length > 0);
  assert.ok(srv.seen.every((x) => x.method === 'GET'), JSON.stringify(srv.seen.filter((x) => x.method !== 'GET')));
});

test('#872 forge revoke prints label removal first and the receipt, writing nothing', async (t) => {
  const srv = await fakeForge(t);
  const fx = fixture(srv.port);
  const r = await colab(fx, ['migration-grant', '90', '--revoke', '--repo', fx.work]);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.match(r.stderr, /step 1: remove the `migration-granted` label/i);
  assert.match(r.stderr, /step 2: post this revoke receipt comment/i);
  assert.match(r.stdout, /20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d/);
  assert.match(r.stderr, /nothing was written to the forge/i);
  assert.ok(srv.seen.length > 0 && srv.seen.every((x) => x.method === 'GET'));
});

test('#872 forge mint refuses a closed issue, a missing label and a release-version binding', async (t) => {
  const closed = await fakeForge(t, { issueState: 'closed' });
  const fx1 = fixture(closed.port);
  const r1 = await colab(fx1, ['migration-grant', '90', '--branch', 'feat/forge-x', '--repo', fx1.work]);
  assert.notStrictEqual(r1.code, 0);
  assert.match(r1.stderr, /#90 is CLOSED/);

  const noLabel = await fakeForge(t, { labels: [] });
  const fx2 = fixture(noLabel.port);
  const r2 = await colab(fx2, ['migration-grant', '90', '--branch', 'feat/forge-x', '--repo', fx2.work]);
  assert.notStrictEqual(r2.code, 0);
  assert.match(r2.stderr, /no `migration-granted` label/i);

  const srv = await fakeForge(t);
  const fx3 = fixture(srv.port);
  const r3 = await colab(fx3, ['migration-grant', '90', '--branch', 'v1.2.3', '--repo', fx3.work]);
  assert.notStrictEqual(r3.code, 0);
  assert.match(r3.stderr, /release-version migration grants are not supported on a forge remote/i);
});

// --- #872 acceptance: `colab ship` honours a forge grant, refuses every gap ----------------------

const mg = require('./migration-grant');
const GRANT_AT = '2026-12-01T01:00:00Z';
const stRow = (context, status, description = '', target = null) => ({ context, status, description, target_url: target, created_at: GRANT_AT, updated_at: GRANT_AT });
const grantComment = (branch, login, at = GRANT_AT) => ({ user: { login }, body: mg.grantCommentBody(branch, 'build-box', at), created_at: at });
const labelEvent = (login) => ({ type: 'label', label: { name: LABEL }, body: '1', user: { login } });

async function shipMigRow(fx, args = []) {
  const r = await colab(fx, ['ship', '--branch', 'feat/forge-90', '--repo', fx.work, '--dry', '--json', ...args]);
  let body;
  try { body = JSON.parse(r.stdout); } catch (_) { assert.fail(`not JSON (exit ${r.code}): ${r.stdout}\n${r.stderr}`); }
  const row = body.checks.find((c) => /no new migrations/.test(c.name));
  return { r, body, row };
}


function forgeRoundtrip(srv, fx, { status = 'success', task = 'success', description = '' } = {}) {
  const api = `http://127.0.0.1:${srv.port}/api/v1/repos/acme/app`;
  srv.statuses[fx.headSha] = [stRow('CI / Migration round-trip (sqlite) (push)', status, description, `http://127.0.0.1:${srv.port}/acme/app/actions/runs/1`)];
  srv.runs.push({ id: 9001, index_in_repo: 1, head_sha: fx.headSha, workflow_id: '.forgejo/workflows/ci.yml@refs/heads/feat/forge-90', workflow_name: 'CI', status: 'success', created: '2026-12-01T00:00:00Z' });
  srv.tasks.push({ name: 'Migration round-trip (sqlite)', status: task, head_sha: fx.headSha, run_number: 1, created_at: '2026-12-01T00:01:00Z' });
  return api;
}

const REVIEW_RECORD = (head) => ({
  v: '1', role: 'migration-reviewer', reviewer: 'rev', head,
  verdict: 'approve', checklist: 'pass', 'checklist-items': '7/7',
  escalation: 'destructive-ddl', 'escalation-result': 'clear', 'ci-roundtrip': 'pass',
});

const reviewerMint = (fx) => colab(fx, ['migration-grant', '90', '--branch', 'feat/forge-90', '--role', 'migration-reviewer',
  '--reviewer', 'rev', '--verdict', 'approve', '--checklist', 'pass', '--escalation', 'destructive-ddl',
  '--escalation-result', 'clear', '--ci-roundtrip', 'pass', '--head', fx.headSha, '--repo', fx.work]);

function commitWorkflowChange(fx, apply) {
  const g = (...a) => execFileSync('git', a, { cwd: fx.work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g('checkout', '-q', 'feat/forge-90');
  apply(g, fx.work);
  g('add', '-A'); g('commit', '-q', '-m', 'chore: workflow edit'); g('push', '-q', 'origin', 'feat/forge-90');
  fx.headSha = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
}

async function reviewerWorkflowCase(t, label, apply) {
  const srv = await fakeForge(t, { permissions: { rev: 'write' } });
  const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}migration-grant: reviewer\n`, workflowOnTrunk: true });
  commitWorkflowChange(fx, apply);
  forgeRoundtrip(srv, fx);
  srv.statuses[fx.trunkSha] = [stRow('CI / smoke (push)', 'success')];
  const mint = await reviewerMint(fx);
  assert.notStrictEqual(mint.code, 0, `${label} mint: ${mint.stdout}`);
  assert.match(mint.stderr, /branch edits .*workflows.*round-trip it can rewrite does not grade it/i, `${label} mint: ${mint.stderr}`);
  assert.strictEqual(mint.stdout, '', label);
  const body = mg.reviewGrantCommentBody('feat/forge-90', 'build-box', GRANT_AT, REVIEW_RECORD(fx.headSha));
  srv.comments.push({ user: { login: 'rev' }, body, created_at: GRANT_AT });
  const ship = await shipMigRow(fx);
  assert.strictEqual(ship.row.ok, false, `${label} ship: ${JSON.stringify(ship.row)}`);
  assert.match(ship.row.detail, /branch edits .*workflows.*round-trip it can rewrite does not grade it/i, `${label} ship: ${ship.row.detail}`);
}

test('#872 ship --dry honours a human forge grant and refuses an untrusted author / 403 / unlisted label login / mixed-offset revoke', async (t) => {
  // valid human grant
  const srv = await fakeForge(t, {
    comments: [grantComment('feat/forge-90', 'alice')],
    permissions: { alice: 'write' },
  });
  const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true });
  srv.statuses[fx.trunkSha] = [stRow('CI / smoke (push)', 'success')];
  srv.statuses[fx.headSha] = [stRow('CI / smoke (push)', 'success')];
  const ok = await shipMigRow(fx);
  assert.ok(ok.row, JSON.stringify(ok.body.checks.map((c) => c.name)));
  assert.strictEqual(ok.row.ok, true, JSON.stringify(ok.row));
  assert.match(ok.row.detail, /exempted by a human grant on #90/);
  assert.ok(srv.seen.every((x) => x.method === 'GET'));

  // untrusted author (association NONE)
  const srv2 = await fakeForge(t, {
    comments: [grantComment('feat/forge-90', 'mallory')],
    permissions: { mallory: 'read' },
  });
  const fx2 = fixture(srv2.port, { branch: 'feat/forge-90', migration: true });
  const bad = await shipMigRow(fx2);
  assert.strictEqual(bad.row.ok, false, JSON.stringify(bad.row));
  assert.match(bad.row.detail, /posted by mallory|not trusted|not a human/i);

  // permission read 403
  const srv3 = await fakeForge(t, {
    comments: [grantComment('feat/forge-90', 'alice')],
    permissions: { alice: { status: 403 } },
  });
  const fx3 = fixture(srv3.port, { branch: 'feat/forge-90', migration: true });
  const p403 = await shipMigRow(fx3);
  assert.strictEqual(p403.row.ok, false, JSON.stringify(p403.row));
  assert.match(p403.row.detail, /permission read answers 403 unless the token belongs to a repository or site admin, or to the author.*repository owner/i);

  // declared trust-humans, label added by an unlisted login
  const srv4 = await fakeForge(t, {
    comments: [grantComment('feat/forge-90', 'alice')],
    timeline: [labelEvent('mallory')],
    permissions: { alice: 'write', mallory: 'write' },
  });
  const fx4 = fixture(srv4.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}trust-humans: [alice]\n` });
  const unlisted = await shipMigRow(fx4);
  assert.strictEqual(unlisted.row.ok, false, JSON.stringify(unlisted.row));
  assert.match(unlisted.row.detail, /mallory|label/i);

  // revoked, with mixed offsets: Forgejo sends +02:00 on the grant and Z on the revoke
  const grantAt = '2026-12-01T01:00:00+02:00'; // 2026-11-30T23:00:00Z
  const revokeAt = '2026-12-01T00:30:00Z'; // later in real time, earlier as a raw string
  const srv5 = await fakeForge(t, {
    comments: [
      grantComment('feat/forge-90', 'alice', grantAt),
      { user: { login: 'alice' }, body: mg.revokeCommentBody('feat/forge-90', 'build-box', revokeAt), created_at: revokeAt },
    ],
    permissions: { alice: 'write' },
  });
  const fx5 = fixture(srv5.port, { branch: 'feat/forge-90', migration: true });
  const rev = await shipMigRow(fx5);
  assert.strictEqual(rev.row.ok, false, JSON.stringify(rev.row));
  assert.match(rev.row.detail, /revoked|no live grant/i);
});

test('#872 ship --dry honours a valid reviewer grant on a forge', async (t) => {
  const srv = await fakeForge(t, {
    comments: [{
      user: { login: 'rev' },
      body: mg.reviewGrantCommentBody('feat/forge-90', 'build-box', GRANT_AT, REVIEW_RECORD('PLACEHOLDER')),
      created_at: GRANT_AT,
    }],
    permissions: { rev: 'write' },
  });
  const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}migration-grant: reviewer\n`, workflowOnTrunk: true });
  // head is only known after the fixture; rebuild the comment body with the real head
  const body = mg.reviewGrantCommentBody('feat/forge-90', 'build-box', GRANT_AT, REVIEW_RECORD(fx.headSha));
  srv.comments.length = 0;
  srv.comments.push({ user: { login: 'rev' }, body, created_at: GRANT_AT });
  forgeRoundtrip(srv, fx);
  srv.statuses[fx.trunkSha] = [stRow('CI / smoke (push)', 'success')];
  const r = await shipMigRow(fx);
  assert.strictEqual(r.row.ok, true, JSON.stringify(r.row));
  assert.match(r.row.detail, /exempted by a reviewer grant on #90/);
});

test('#872 ship --dry refuses a valid reviewer grant when the round-trip task did not run cleanly', async (t) => {
  const srv = await fakeForge(t, { permissions: { rev: 'write' } });
  const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}migration-grant: reviewer\n`, workflowOnTrunk: true });
  forgeRoundtrip(srv, fx, { task: 'failure' });
  srv.statuses[fx.trunkSha] = [stRow('CI / smoke (push)', 'success')];
  srv.comments.push({
    user: { login: 'rev' },
    body: mg.reviewGrantCommentBody('feat/forge-90', 'build-box', GRANT_AT, REVIEW_RECORD(fx.headSha)),
    created_at: GRANT_AT,
  });
  const r = await shipMigRow(fx);
  assert.strictEqual(r.row.ok, false, JSON.stringify(r.row));
  assert.match(r.row.detail, /round-trip|Migration round-trip|failed|did not/i);
});

test('#872 forge reviewer mint refuses when the round-trip task is skipped or failed', async (t) => {
  for (const task of ['skipped', 'failure']) {
    const srv = await fakeForge(t);
    const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}migration-grant: reviewer\n`, workflowOnTrunk: true });
    forgeRoundtrip(srv, fx, { task });
    const r = await colab(fx, ['migration-grant', '90', '--branch', 'feat/forge-90', '--role', 'migration-reviewer',
      '--reviewer', 'rev', '--verdict', 'approve', '--checklist', 'pass', '--escalation', 'destructive-ddl',
      '--escalation-result', 'clear', '--ci-roundtrip', 'pass', '--head', fx.headSha, '--repo', fx.work]);
    assert.notStrictEqual(r.code, 0, `${task}: ${r.stdout}`);
    assert.match(r.stderr, /round-trip|Migration round-trip|no proven|skipped|failed/i, task);
    assert.strictEqual(r.stdout, '', task);
  }
});

test('#872 ship --dry refuses a reviewer grant after the migration content changes', async (t) => {
  const srv = await fakeForge(t, { permissions: { rev: 'write' } });
  const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}migration-grant: reviewer\n`, workflowOnTrunk: true });
  forgeRoundtrip(srv, fx);
  srv.statuses[fx.trunkSha] = [stRow('CI / smoke (push)', 'success')];
  const mint = await colab(fx, ['migration-grant', '90', '--branch', 'feat/forge-90', '--role', 'migration-reviewer',
    '--reviewer', 'rev', '--verdict', 'approve', '--checklist', 'pass', '--escalation', 'destructive-ddl',
    '--escalation-result', 'clear', '--ci-roundtrip', 'pass', '--head', fx.headSha, '--repo', fx.work]);
  assert.strictEqual(mint.code, 0, mint.stdout + mint.stderr);
  srv.comments.push({ user: { login: 'rev' }, body: mint.stdout.trim(), created_at: GRANT_AT });
  const before = await shipMigRow(fx);
  assert.strictEqual(before.row.ok, true, JSON.stringify(before.row));

  // change the migration file after the grant was minted
  const g = (...a) => execFileSync('git', a, { cwd: fx.work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g('checkout', '-q', 'feat/forge-90');
  fs.writeFileSync(path.join(fx.work, 'database', 'migrations', '001_init.js'), 'exports.up = () => { /* changed */ };\n');
  g('add', '-A'); g('commit', '-q', '-m', 'feat: change migration'); g('push', '-q', 'origin', 'feat/forge-90');
  g('checkout', '-q', 'main');
  const after = await shipMigRow(fx);
  assert.strictEqual(after.row.ok, false, JSON.stringify(after.row));
  assert.match(after.row.detail, /migration|content|head|changed|differs/i);
});

test('#872 forge reviewer mint records a ci-run URL and refuses an unknown run, another head\'s run, or a run without the round-trip job', async (t) => {
  const srv = await fakeForge(t, { permissions: { rev: 'write' } });
  const fx = fixture(srv.port, { branch: 'feat/forge-90', migration: true, projectYml: `${PROJECT_YML}migration-grant: reviewer\n`, workflowOnTrunk: true });
  forgeRoundtrip(srv, fx);
  srv.runs.push({ id: 9002, index_in_repo: 2, head_sha: fx.trunkSha, workflow_id: '.forgejo/workflows/ci.yml@refs/heads/main', workflow_name: 'CI', status: 'success', created: '2026-12-01T00:00:00Z' });
  srv.runs.push({ id: 9003, index_in_repo: 3, head_sha: fx.headSha, workflow_id: '.forgejo/workflows/ci.yml@refs/heads/feat/forge-90', workflow_name: 'CI', status: 'success', created: '2026-12-01T00:00:00Z' });
  const mint = (ciRun) => colab(fx, ['migration-grant', '90', '--branch', 'feat/forge-90', '--role', 'migration-reviewer',
    '--reviewer', 'rev', '--verdict', 'approve', '--checklist', 'pass', '--escalation', 'destructive-ddl',
    '--escalation-result', 'clear', '--ci-roundtrip', 'pass', '--head', fx.headSha, '--ci-run', ciRun, '--repo', fx.work]);
  const seenBefore = srv.seen.length;

  const good = await mint(`http://127.0.0.1:${srv.port}/acme/app/actions/runs/1/jobs/7`);
  assert.strictEqual(good.code, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /ci-run: http:\/\/127\.0\.0\.1:\d+\/acme\/app\/actions\/runs\/1/);
  const bare = await mint('1');
  assert.strictEqual(bare.code, 0, bare.stdout + bare.stderr);
  assert.ok(srv.seen.slice(seenBefore).every((x) => x.method === 'GET'));

  const otherSha = await mint('2');
  assert.notStrictEqual(otherSha.code, 0);
  assert.match(otherSha.stderr, /not a run at|does not name a run id/i);
  assert.strictEqual(otherSha.stdout, '');

  const noJob = await mint('3');
  assert.notStrictEqual(noJob.code, 0);
  assert.match(noJob.stderr, /no "Migration round-trip" job/i);
  assert.strictEqual(noJob.stdout, '');

  const unknown = await mint('999');
  assert.notStrictEqual(unknown.code, 0);
  assert.match(unknown.stderr, /not a run at/i);

  const badUrl = await mint('https://example.test/not-a-run');
  assert.notStrictEqual(badUrl.code, 0);
  assert.match(badUrl.stderr, /does not name a run id/i);
});

test('#872 mint and ship refuse a branch editing any workflow folder, a file moved out, and a non-ASCII workflow name', async (t) => {
  const writeWorkflow = (rel) => (g, work) => {
    fs.mkdirSync(path.join(work, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), 'name: Extra\non:\n  push:\njobs:\n  x:\n    runs-on: x\n    steps:\n      - run: true\n');
  };
  const cases = [
    ['github workflow edit', writeWorkflow('.github/workflows/edited.yml')],
    ['forgejo workflow edit', writeWorkflow('.forgejo/workflows/edited.yml')],
    ['gitea workflow edit', writeWorkflow('.gitea/workflows/edited.yml')],
    ['workflow moved out of its folder', (g) => g('mv', '.forgejo/workflows/ci.yml', 'moved-ci.yml')],
    ['non-ASCII workflow name', writeWorkflow('.github/workflows/café.yml')],
  ];
  for (const [label, apply] of cases) await reviewerWorkflowCase(t, label, apply);
});

test('#872 help and docs describe the forge path only where it applies', () => {
  const { spawnSync } = require('child_process');
  const root = path.resolve(__dirname, '..', '..');
  const run = (args) => spawnSync('node', [path.join(root, 'tools', 'colab'), ...args], { encoding: 'utf8' });
  const mgHelp = run(['migration-grant', '--help']);
  assert.match(mgHelp.stdout, /FORGE \(Forgejo\/Gitea\)/);
  assert.match(mgHelp.stdout, /never writes/);
  assert.match(mgHelp.stdout, /Release-version grants and --list are not supported/);
  const ciHelp = run(['ci-grant', '--help']);
  assert.ok(!/FORGE \(Forgejo\/Gitea\)/.test(ciHelp.stdout), ciHelp.stdout);
  assert.ok(!/migration-granted/.test(ciHelp.stdout));
  const grantsDoc = fs.readFileSync(path.join(root, 'tools', 'docs', 'grants.md'), 'utf8');
  assert.match(grantsDoc, /Forgejo/);
  assert.match(grantsDoc, /actions\/tasks|runner task/i);
  assert.match(grantsDoc, /exact grant comment body is alone on\s*stdout/);
  assert.match(grantsDoc, /writes nothing to the forge/);
  const readme = fs.readFileSync(path.join(root, 'tools', 'README.md'), 'utf8');
  assert.match(readme, /Forgejo/);
  assert.match(readme, /migration-granted/);
});
