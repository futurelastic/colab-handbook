'use strict';
/**
 * #781: on a Forgejo remote the ship trunk-CI row gives `ship-ignore-workflows` the meaning it has on
 * GitHub, and does not count a failed TAG-push run as trunk's verdict. Before this a release workflow that runs only on tag
 * pushes (its status lands on the trunk commit the tag points at) turned trunk red for every branch. Real CLI, real repo, real bare origin; the remote's url names a
 * forge host the machine config maps to a local HTTP server that answers the combined status AND the
 * `actions/runs?head_sha=` read (the shape of ship-forgejo-red-trunk.test.js). `gh` refuses everything.
 * `colab trunk-ci` and `colab ship --dry` read the same verdict, so they must agree.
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
const ISSUE = 7;
const BRANCH = `fix/thing-${ISSUE}`;
const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

/** The fake forge: `state.statuses[sha]`, `state.runs[sha]` (null = the runs read answers 500), and
 * `state.statusReads[sha]` = how many status reads of that sha answer before it starts to 500. GET only. */
function forge(t) {
  const state = { statuses: {}, runs: {}, statusReads: {}, seen: [], writes: [] };
  const server = http.createServer((req, res) => {
    state.seen.push(`${req.method} ${req.url}`);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'GET') { state.writes.push(`${req.method} ${req.url}`); json(405, {}); return; }
    const base = '/api/v1/repos/acme/app';
    let m;
    if ((m = new RegExp(`^${base}/commits/([0-9a-f]{40})/status\\?`).exec(req.url))) {
      const list = state.statuses[m[1]] || [];
      // #839: paged as Forgejo pages it — total_count is the page's length; past the end is the empty struct.
      const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
      // one read of a sha starts at page 1 (#839: it asks on until the empty page)
      if (page === 1 && m[1] in state.statusReads && state.statusReads[m[1]]-- <= 0) { json(500, {}); return; }
      const slice = list.slice((page - 1) * 50, page * 50);
      json(200, slice.length ? { state: 'x', sha: m[1], total_count: slice.length, statuses: slice } : { state: '', sha: '', total_count: 0, statuses: null });
    } else if ((m = new RegExp(`^${base}/actions/runs\\?head_sha=([0-9a-f]{40})&`).exec(req.url))) {
      const list = state.runs[m[1]];
      if (list === null || list === undefined) json(500, {}); else json(200, { total_count: list.length, workflow_runs: list });
    } else json(404, {});
  });
  t.after(() => new Promise((r) => server.close(r)));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ ...state, port: server.address().port, state })));
}

const st = (id, context, status, runN) => ({ id, context, status, target_url: `https://${HOST}/acme/app/actions/runs/${runN}/jobs/0`, created_at: '2026-12-08T05:00:00Z', updated_at: '2026-12-08T05:00:00Z' });
const run = (sha, index, workflow, event, status) => ({ id: 5000 + index, index_in_repo: index, workflow_id: workflow, event, status, commit_sha: sha, html_url: `https://${HOST}/acme/app/actions/runs/${index}` });

function fixture(port, extraYml = '', changed = path.join('src', 'a.js')) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-forgejo-781-'));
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
  g(work, 'config', 'user.name', 'colab forgejo 781 test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  const url = `https://${HOST}/acme/app.git`;
  g(work, 'remote', 'add', 'origin', url);
  g(work, 'config', `url.${origin}.insteadOf`, url);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n' + extraYml);
  fs.writeFileSync(path.join(work, 'src', 'a.js'), 'module.exports = 1;\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  g(work, 'tag', 'v1.2.3');
  g(work, 'push', '-q', 'origin', 'v1.2.3');
  const trunkSha = g(work, 'rev-parse', 'HEAD');
  g(work, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(work, changed), 'module.exports = 2;\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', `fix: the thing (#${ISSUE})`);
  g(work, 'push', '-q', 'origin', BRANCH);
  const headSha = g(work, 'rev-parse', 'HEAD');
  g(work, 'checkout', '-q', 'main');
  const repo = fs.realpathSync(work);
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ claims: {
    [`${repo}#${ISSUE}`]: { repo, issue: ISSUE, branch: BRANCH, session: 'sess-781', claimedAt: '2026-12-08T04:00:00Z' } } }));
  return { work, home, bin, trunkSha, headSha };
}

function colab(fx, args) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-781', COLAB_SESSION_NAME: '', COLAB_TRUNK_CI_TTL: '0' };
    delete env.FORGEJO_TOKEN; delete env.COLAB_HUMAN;
    const p = spawn('node', [COLAB, ...args], { env });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function trunkCi(fx) {
  const r = await colab(fx, ['trunk-ci', '--repo', fx.work, '--fresh', '--json']);
  try { return JSON.parse(r.stdout); } catch (_) { assert.fail(`not JSON (exit ${r.code}): ${r.stdout}\n${r.stderr}`); }
}
async function shipDry(fx) {
  const r = await colab(fx, ['ship', '--branch', BRANCH, '--repo', fx.work, '--dry', '--json']);
  let body;
  try { body = JSON.parse(r.stdout); } catch (_) { assert.fail(`not JSON (exit ${r.code}): ${r.stdout}\n${r.stderr}`); }
  return body.checks.find((c) => c.name === 'trunk CI green');
}

const REL = 'Release (Forgejo) / Build and attach the installable bundles (push)';

/** Trunk: CI green, the tag-only release workflow red (run 7, prettyref `ref`); the branch head is green. */
function setup(f, fx, ref) {
  f.state.statuses[fx.trunkSha] = [st(1, 'CI / Build (push)', 'success', 5), st(2, REL, 'failure', 7)];
  f.state.runs[fx.trunkSha] = [run(fx.trunkSha, 5, 'ci.yml', 'push', 'success'), { ...run(fx.trunkSha, 7, 'release.yml', 'push', 'failure'), prettyref: ref }];
  f.state.statuses[fx.headSha] = [st(4, 'CI / Build (push)', 'success', 10)];
}

test('#781 a red context of a workflow in ship-ignore-workflows: trunk-ci GREEN, ship --dry passes and names what it set aside', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port, 'ship-ignore-workflows: ["Release (Forgejo)"]\n');
  setup(f, fx, 'main'); // even read as a branch run, the name rule sets it aside
  const v = await trunkCi(fx);
  assert.strictEqual(v.verdict, 'GREEN', JSON.stringify(v));
  const row = await shipDry(fx);
  assert.strictEqual(row.ok, true, JSON.stringify(row));
  assert.match(JSON.stringify(row), /ship-ignore-workflows/);
  assert.match(JSON.stringify(row), /Release \(Forgejo\)/);
  assert.deepStrictEqual(f.state.writes, []);
});

test('#781 a failed tag-push run of a non-ignored workflow is not trunk\'s verdict — ship --dry passes and names it', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  setup(f, fx, 'v1.2.3'); // a tag of the remote
  assert.strictEqual((await trunkCi(fx)).verdict, 'GREEN');
  const row = await shipDry(fx);
  assert.strictEqual(row.ok, true, JSON.stringify(row));
  assert.match(JSON.stringify(row), /tag-push run of v1\.2\.3/);
});

test('#781 the same failure on a BRANCH-push run (no ignore) still stops ship --dry on the trunk gate', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  setup(f, fx, 'main');
  assert.strictEqual((await trunkCi(fx)).verdict, 'RED');
  assert.strictEqual((await shipDry(fx)).ok, false);
});

// #834: the docs-only branch row reads the branch head through the same policy the trunk row does.
async function docsOnlyRow(t, { yml = '', head }) {
  const f = await forge(t);
  const fx = fixture(f.port, yml, 'README.md');
  f.state.statuses[fx.trunkSha] = [st(1, 'CI / Build (push)', 'success', 5)];
  f.state.statuses[fx.headSha] = head;
  f.state.runs[fx.headSha] = [run(fx.headSha, 10, 'ci.yml', 'push', 'success'), run(fx.headSha, 11, 'release.yml', 'push', 'failure')];
  const r = await colab(fx, ['ship', '--branch', BRANCH, '--repo', fx.work, '--dry', '--json']);
  return JSON.parse(r.stdout).checks.find((c) => c.name === 'branch CI (docs-only, #606)');
}
const IGNORE_REL = 'ship-ignore-workflows: ["Release (Forgejo)"]\n';

test('#834 forge: a docs-only branch with a red IGNORED context is ready, beside a green CI and alone', async (t) => {
  for (const head of [[st(4, 'CI / Build (push)', 'success', 10), st(5, REL, 'failure', 11)], [st(5, REL, 'failure', 11)]]) {
    const row = await docsOnlyRow(t, { yml: IGNORE_REL, head });
    assert.strictEqual(row.ok, true, JSON.stringify(row));
  }
});

test('#834 forge: a red counted context still refuses a docs-only branch', async (t) => {
  const row = await docsOnlyRow(t, { yml: IGNORE_REL, head: [st(4, 'CI / Build (push)', 'failure', 10), st(5, REL, 'failure', 11)] });
  assert.strictEqual(row.ok, false, JSON.stringify(row));
  assert.match(row.detail, /never overridden/);
});

// #838: the branch-head row (#682) of a CODE branch reads the head through the same policy.
async function codeHeadRow(t, { yml, head, statusReads }) {
  const f = await forge(t);
  const fx = fixture(f.port, yml);
  f.state.statuses[fx.trunkSha] = [st(1, 'CI / Build (push)', 'success', 5)];
  f.state.statuses[fx.headSha] = head;
  f.state.runs[fx.headSha] = [run(fx.headSha, 10, 'ci.yml', 'push', 'success'), run(fx.headSha, 11, 'release.yml', 'push', 'failure')];
  if (statusReads !== undefined) f.state.statusReads[fx.headSha] = statusReads;
  const r = await colab(fx, ['ship', '--branch', BRANCH, '--repo', fx.work, '--dry', '--json']);
  return JSON.parse(r.stdout).checks.find((c) => c.name === 'branch CI green at its head (#682)');
}
const SET_ASIDE = { 'ship-ignore-workflows': IGNORE_REL, 'ship-gate-workflows': 'ship-gate-workflows: ["CI"]\n' };
const GREEN = st(4, 'CI / Build (push)', 'success', 10);
const RED_REL = st(5, REL, 'failure', 11);

for (const [key, yml] of Object.entries(SET_ASIDE)) {
  test(`#838 forge: a red context set aside by ${key} does not refuse a code branch beside a green CI`, async (t) => {
    const row = await codeHeadRow(t, { yml, head: [GREEN, RED_REL] });
    assert.strictEqual(row.ok, true, JSON.stringify(row));
    assert.strictEqual(row.verdict, 'green');
  });

  // Every context set aside: what the row then says is not decided (today: no row) — only that it does not refuse.
  test(`#838 forge: a red context set aside by ${key}, alone at the head, does not refuse a code branch`, async (t) => {
    const row = await codeHeadRow(t, { yml, head: [RED_REL] });
    assert.ok(!row || row.ok, JSON.stringify(row));
  });

  test(`#838 forge: a red counted context still refuses a code branch (${key})`, async (t) => {
    const row = await codeHeadRow(t, { yml, head: [st(4, 'CI / Build (push)', 'failure', 10), RED_REL] });
    assert.strictEqual(row.ok, false, JSON.stringify(row));
    assert.strictEqual(row.verdict, 'red');
    assert.match(row.detail, /CI \/ Build/);
    assert.doesNotMatch(row.detail, /Release \(Forgejo\)/);
  });
}

test('#838 forge: a running counted context still holds a code branch beside a red ignored one', async (t) => {
  const row = await codeHeadRow(t, { yml: IGNORE_REL, head: [st(4, 'CI / Build (push)', 'pending', 10), RED_REL] });
  assert.strictEqual(row.ok, false, JSON.stringify(row));
  assert.strictEqual(row.verdict, 'pending');
});

test('#838 forge: when the filtered read fails, the unfiltered one still refuses — never a lifted refusal', async (t) => {
  const row = await codeHeadRow(t, { yml: IGNORE_REL, head: [GREEN, RED_REL], statusReads: 1 });
  assert.strictEqual(row.ok, false, JSON.stringify(row));
  assert.match(row.detail, /Release \(Forgejo\)/);
});

// #840: `colab ci-wait --sha` reads the head through the same policy as the ship rows.
async function ciWaitHead(t, { yml, head }) {
  const f = await forge(t);
  const fx = fixture(f.port, yml);
  f.state.statuses[fx.headSha] = head;
  f.state.runs[fx.headSha] = [run(fx.headSha, 10, 'ci.yml', 'push', 'success'), run(fx.headSha, 11, 'release.yml', 'push', 'failure')];
  const r = await colab(fx, ['ci-wait', '--sha', fx.headSha, '--branch', BRANCH, '--repo', fx.work, '--timeout', '1s', '--json']);
  let body;
  try { body = JSON.parse(r.stdout); } catch (_) { assert.fail(`not JSON (exit ${r.code}): ${r.stdout}\n${r.stderr}`); }
  assert.deepStrictEqual(f.state.writes, []);
  return { code: r.code, ...body };
}
const aside = (body) => (body.setAside || []).map((x) => x.workflowName);

for (const [key, yml] of Object.entries(SET_ASIDE)) {
  test(`#840 forge: ci-wait is green with a red context set aside by ${key} beside a green counted one`, async (t) => {
    const w = await ciWaitHead(t, { yml, head: [GREEN, RED_REL] });
    assert.strictEqual(w.code, 0, JSON.stringify(w));
    assert.strictEqual(w.outcome, 'GREEN');
    assert.deepStrictEqual(aside(w), [REL]);
  });

  test(`#840 forge: ci-wait is red on a red counted context and names only it (${key})`, async (t) => {
    const w = await ciWaitHead(t, { yml, head: [st(4, 'CI / Build (push)', 'failure', 10), RED_REL] });
    assert.strictEqual(w.code, 1, JSON.stringify(w));
    assert.strictEqual(w.outcome, 'RED');
    assert.deepStrictEqual(w.notGreen.map((x) => x.name), ['CI / Build (push)']);
  });

  // Every context set aside: nothing verified the code, so the wait stays pending and ends TIMEOUT.
  for (const status of ['failure', 'success']) {
    test(`#840 forge: ci-wait never reads green when every context is set aside by ${key} (${status})`, async (t) => {
      const w = await ciWaitHead(t, { yml, head: [st(5, REL, status, 11)] });
      assert.strictEqual(w.code, 3, JSON.stringify(w));
      assert.strictEqual(w.outcome, 'TIMEOUT');
      assert.deepStrictEqual(aside(w), [REL]);
    });
  }
}
