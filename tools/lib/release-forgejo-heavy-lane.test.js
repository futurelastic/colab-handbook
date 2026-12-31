'use strict';
/**
 * #783: the heavy lane on a Forgejo remote. `release finalize`'s `heavy-lane` row read the workflow only
 * from `.github/workflows/` and its runs only through `gh run list`, so on a forge it printed "no heavy
 * run yet — start it: gh workflow run …" even while a dispatched heavy run had finished at the
 * candidate's sha. Now the workflow is looked for under `.forgejo/workflows/` first, then
 * `.github/workflows/`; its runs are read through the forge's `actions/runs?head_sha=` (a dispatched run
 * posts no commit status); and the start hint is the forge's own dispatch call.
 *
 * Ruling A on #783 keeps #776's rule for the release rows: a dispatch run still never clears a red
 * `ci-green` / `full-suite` row — pinned here too, so the two cannot drift back together.
 *
 * Real CLI, real repo, real bare origin; the remote's url names a forge host the machine config maps to a
 * local HTTP server (the shape of release-forgejo.test.js). `gh` refuses everything.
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
const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const PROJECT_YML = [
  'tier: B', 'trunk: main', 'production: null', 'deploy: none', 'stack: node', 'exposure: released',
  'release:', '  candidates: auto', '  test-period: 0d', '  final: human', '',
].join('\n');

const HEAVY_YML = [
  'name: CI Heavy', 'on:', '  workflow_dispatch:', '    inputs:', '      ref:', '        type: string',
  'jobs:', '  heavy:', '    runs-on: ubuntu-latest', '    steps:', '      - run: echo heavy', '',
].join('\n');

/** The fake forge: statuses and workflow runs by sha; any write is recorded and refused. */
function forge(t) {
  const state = { statuses: {}, runs: {}, writes: [], seen: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      state.seen.push(`${req.method} ${req.url}`);
      const send = (code, json) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      const base = '/api/v1/repos/acme/app';
      let m;
      if (req.method === 'GET' && (m = new RegExp(`^${base}/commits/([0-9a-f]{40})/status\\?`).exec(req.url))) {
        const list = state.statuses[m[1]] || [];
        // #839: paged as Forgejo pages it — total_count is the page's length; past the end is the empty struct.
        const page = Number(/[?&]page=(\d+)/.exec(req.url)[1]);
        const slice = list.slice((page - 1) * 50, page * 50);
        return send(200, slice.length ? { state: 'x', sha: m[1], total_count: slice.length, statuses: slice } : { state: '', sha: '', total_count: 0, statuses: null });
      }
      if (req.method === 'GET' && (m = new RegExp(`^${base}/actions/runs\\?head_sha=([0-9a-f]{40})&`).exec(req.url))) {
        const list = state.runs[m[1]];
        return list === null || list === undefined ? send(500, {}) : send(200, { total_count: list.length, workflow_runs: list });
      }
      if (req.method === 'GET' && req.url.startsWith(`${base}/issues?`)) return send(200, []);
      if (req.method === 'GET' && new RegExp(`^${base}/issues/(\\d+)/dependencies`).test(req.url)) return send(200, []);
      if (req.method === 'GET' && new RegExp(`^${base}/releases/tags/`).test(req.url)) return send(404, { message: 'Not Found' });
      if (req.method === 'POST' && req.url === `${base}/releases`) {
        const j = JSON.parse(body || '{}');
        return send(201, { id: 1, tag_name: j.tag_name, prerelease: j.prerelease, html_url: `https://${HOST}/acme/app/releases/tag/${j.tag_name}` });
      }
      if (req.method !== 'GET') state.writes.push(`${req.method} ${req.url}`);
      return send(404, { message: 'Not Found' });
    });
  });
  t.after(() => new Promise((r) => server.close(r)));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, ...state, state })));
}

const ago = (min) => new Date(Date.now() - min * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const st = (id, context, status, runN) => ({ id, context, status, target_url: runN ? `https://${HOST}/acme/app/actions/runs/${runN}/jobs/0` : null, created_at: ago(60), updated_at: ago(60) });
const run = (sha, index, workflow, event, status, extra = {}) => ({ id: 7000 + index, index_in_repo: index, workflow_id: workflow, event, status, commit_sha: sha, html_url: `https://${HOST}/acme/app/actions/runs/${index}`, created: ago(30), ...extra });

/** `heavyDir`: where the heavy workflow is committed ('.forgejo/workflows' | '.github/workflows' | null for none). */
function fixture(port, { heavyDir = '.forgejo/workflows' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-forgejo-783-'));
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
  g(work, 'config', 'user.name', 'colab forgejo 783 test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  const url = `https://${HOST}/acme/app.git`;
  g(work, 'remote', 'add', 'origin', url);
  g(work, 'config', `url.${origin}.insteadOf`, url);
  fs.mkdirSync(path.join(work, '.github'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), PROJECT_YML);
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
  fs.writeFileSync(path.join(work, 'g.js'), 'module.exports = 1;\n');
  if (heavyDir) {
    fs.mkdirSync(path.join(work, heavyDir), { recursive: true });
    fs.writeFileSync(path.join(work, heavyDir, 'ci-heavy.yml'), HEAVY_YML);
  }
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'feat: a feature since the last final');
  g(work, 'push', '-q', 'origin', 'main', '--follow-tags');
  return { work, home, bin, headSha: g(work, 'rev-parse', 'HEAD') };
}

function colab(fx, args, env = {}) {
  return new Promise((resolve) => {
    const e = { ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, COLAB_HOME: fx.home, COLAB_SESSION: 'sess-783', COLAB_SESSION_NAME: '', FORGEJO_TOKEN: 'fixture-token', ...env };
    for (const k of ['COLAB_HUMAN', 'GITHUB_ACTIONS', 'GITHUB_WORKFLOW', 'FORGEJO_ACTIONS', 'GITEA_ACTIONS']) if (!(k in env)) delete e[k];
    const p = spawn('node', [COLAB, ...args], { env: e });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function json(r) {
  try { return JSON.parse(r.stdout); } catch (_) { return assert.fail(`not JSON (exit ${r.code}):\n${r.stdout}\n${r.stderr}`); }
}

/** Cut the candidate (green light lane), then read `release finalize --dry` — the heavy-lane row. */
async function heavyRow(f, fx, { statuses, runs }) {
  f.statuses[fx.headSha] = statuses || [st(1, 'CI / test (push)', 'success', 1)];
  f.runs[fx.headSha] = runs;
  const cut = json(await colab(fx, ['release', 'cut', '--repo', fx.work, '--json']));
  assert.strictEqual(cut.tag, 'v1.1.0-rc.1', JSON.stringify(cut));
  const r = await colab(fx, ['release', 'finalize', '--repo', fx.work, '--tag', 'v1.1.0-rc.1', '--answered-by', 'tester', '--dry', '--json'], { COLAB_HUMAN: '1' });
  const body = json(r);
  const row = (body.checks || []).find((c) => c.condition === 'heavy-lane');
  assert.ok(row, `no heavy-lane row: ${JSON.stringify(body.checks)}\n${r.stderr}`);
  assert.doesNotMatch(r.stdout + r.stderr, /fixture gh/, 'gh must not be called on a forge');
  return { row, body };
}

test('#783 finalize on a forge: a green heavy run dispatched at the candidate sha passes the heavy-lane row', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  const { row } = await heavyRow(f, fx, { runs: [run(fx.headSha, 3, 'ci-heavy.yml', 'workflow_dispatch', 'success')] });
  assert.strictEqual(row.ok, true, row.detail);
  assert.match(row.detail, /heavy lane green/);
});

test('#783 finalize on a forge: a red heavy run blocks, a running one is pending', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  const red = await heavyRow(f, fx, { runs: [run(fx.headSha, 3, 'ci-heavy.yml', 'workflow_dispatch', 'failure')] });
  assert.strictEqual(red.row.ok, false);
  assert.match(red.row.detail, /heavy lane red/);
  f.runs[fx.headSha] = [run(fx.headSha, 4, 'ci-heavy.yml', 'workflow_dispatch', 'running')];
  const r = await colab(fx, ['release', 'finalize', '--repo', fx.work, '--tag', 'v1.1.0-rc.1', '--answered-by', 'tester', '--dry', '--json'], { COLAB_HUMAN: '1' });
  const row = json(r).checks.find((c) => c.condition === 'heavy-lane');
  assert.match(row.detail, /still running/);
});

test('#783 finalize on a forge: no heavy run yet names the forge dispatch, not `gh workflow run`', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  // Another workflow's run at the sha is not the heavy lane's.
  const { row } = await heavyRow(f, fx, { runs: [run(fx.headSha, 1, 'ci.yml', 'push', 'success')] });
  assert.strictEqual(row.ok, false);
  assert.match(row.detail, /no heavy run at v1\.1\.0-rc\.1@/);
  assert.match(row.detail, /\/api\/v1\/repos\/acme\/app\/actions\/workflows\/ci-heavy\.yml\/dispatches/);
  assert.match(row.detail, /\$FORGEJO_TOKEN/);
  assert.doesNotMatch(row.detail, /gh workflow run|fixture-token/);
  assert.deepStrictEqual(f.writes, [], 'finalize --dry dispatches nothing');
});

test('#783 finalize on a forge: the heavy workflow is also found under .github/workflows', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port, { heavyDir: '.github/workflows' });
  const { row } = await heavyRow(f, fx, { runs: [run(fx.headSha, 3, 'ci-heavy.yml', 'workflow_dispatch', 'success')] });
  assert.strictEqual(row.ok, true, row.detail);
});

test('#783 finalize on a forge: no heavy workflow at the sha names both folders it looked in', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port, { heavyDir: null });
  const { row } = await heavyRow(f, fx, { runs: [] });
  assert.strictEqual(row.ok, true);
  assert.match(row.detail, /\.forgejo\/workflows\/ci-heavy\.yml \(or \.github\/workflows\/ci-heavy\.yml\)/);
});

test('#783 finalize on a forge: an unreadable runs list is pending — never "no heavy run"', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  const { row } = await heavyRow(f, fx, { runs: null });
  assert.strictEqual(row.ok, false);
  assert.match(row.detail, /cannot read the heavy lane/);
});

test('#783 ruling A: a green dispatch run still does not clear a failed push status on the release rows (#776)', async (t) => {
  const f = await forge(t);
  const fx = fixture(f.port);
  f.statuses[fx.headSha] = [st(1, 'CI / Build (push)', 'failure', 1)];
  f.runs[fx.headSha] = [run(fx.headSha, 1, 'ci.yml', 'push', 'failure'), run(fx.headSha, 2, 'ci.yml', 'workflow_dispatch', 'success')];
  const r = await colab(fx, ['release', 'cut', '--repo', fx.work, '--json']);
  const body = json(r);
  assert.strictEqual(r.code, 1, r.stdout + r.stderr);
  assert.strictEqual(body.ok, false);
  assert.deepStrictEqual(f.writes, []);
});
