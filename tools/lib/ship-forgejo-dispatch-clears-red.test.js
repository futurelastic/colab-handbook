'use strict';
/**
 * #776: on a Forgejo remote a green `workflow_dispatch` run of the same workflow at the trunk sha clears a
 * failed push status — the dispatch posts NO commit status, and Forgejo 15.x has no API to re-run a run, so
 * before this the sha stayed RED for good. Real CLI, real repo, real bare origin; the remote's url names a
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

/** The fake forge: `state.statuses[sha]`, `state.runs[sha]` (null = the runs read answers 500). GET only. */
function forge(t) {
  const state = { statuses: {}, runs: {}, seen: [], writes: [] };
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

function fixture(port) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-forgejo-776-'));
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
  g(work, 'config', 'user.name', 'colab forgejo 776 test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  const url = `https://${HOST}/acme/app.git`;
  g(work, 'remote', 'add', 'origin', url);
  g(work, 'config', `url.${origin}.insteadOf`, url);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n');
  fs.writeFileSync(path.join(work, 'src', 'a.js'), 'module.exports = 1;\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const trunkSha = g(work, 'rev-parse', 'HEAD');
  g(work, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(work, 'src', 'a.js'), 'module.exports = 2;\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', `fix: the thing (#${ISSUE})`);
  g(work, 'push', '-q', 'origin', BRANCH);
  const headSha = g(work, 'rev-parse', 'HEAD');
  g(work, 'checkout', '-q', 'main');
  const repo = fs.realpathSync(work);
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ claims: {
    [`${repo}#${ISSUE}`]: { repo, issue: ISSUE, branch: BRANCH, session: 'sess-776', claimedAt: '2026-12-08T04:00:00Z' } } }));
  return { work, home, bin, trunkSha, headSha };
}

function colab(fx, args) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-776', COLAB_SESSION_NAME: '', COLAB_TRUNK_CI_TTL: '0' };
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

/** Trunk: the push Build failed (run 5), Lint green; the branch head is green. `runs` is what the runs read answers. */
function setup(f, fx, runs) {
  f.state.statuses[fx.trunkSha] = [st(1, 'CI / Build (push)', 'failure', 5), st(2, 'CI / Lint (push)', 'success', 6)];
  f.state.runs[fx.trunkSha] = runs === null ? null : runs.map((r) => ({ ...r, commit_sha: fx.trunkSha }));
  // Green, but `CI / Build` never ran there: the cure rule (#281) cannot admit the branch past a red trunk,
  // so the trunk row alone decides whether ship --dry passes.
  f.state.statuses[fx.headSha] = [st(4, 'CI / Lint (push)', 'success', 10)];
}

test('#776 a green dispatch of the same workflow at the trunk sha: trunk-ci GREEN and ship --dry does not stop on the trunk gate', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  setup(f, fx, [run('', 5, 'ci.yml', 'push', 'failure'), run('', 6, 'lint.yml', 'push', 'success'), run('', 7, 'ci.yml', 'workflow_dispatch', 'success')]);
  const v = await trunkCi(fx);
  assert.strictEqual(v.verdict, 'GREEN', JSON.stringify(v));
  assert.strictEqual(v.ok, true);
  const row = await shipDry(fx);
  assert.strictEqual(row.ok, true, JSON.stringify(row));
  assert.deepStrictEqual(f.state.writes, [], 'nothing is written to a forge');
});

test('#776 a green run of a DIFFERENT workflow leaves trunk RED, and ship --dry stops on the trunk gate', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  setup(f, fx, [run('', 5, 'ci.yml', 'push', 'failure'), run('', 6, 'lint.yml', 'push', 'success'), run('', 7, 'other.yml', 'workflow_dispatch', 'success')]);
  assert.strictEqual((await trunkCi(fx)).verdict, 'RED');
  assert.strictEqual((await shipDry(fx)).ok, false);
});

test('#776 an unreadable runs read leaves trunk RED (fail closed)', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  setup(f, fx, null);
  assert.strictEqual((await trunkCi(fx)).verdict, 'RED');
  assert.strictEqual((await shipDry(fx)).ok, false);
});
