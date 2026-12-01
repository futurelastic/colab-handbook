'use strict';
/**
 * #771: a quiet trunk with an hourly `schedule` workflow (the template's release-auto.yml) piles up
 * hundreds of runs at ONE unchanged sha. Newest-first windows (REST `per_page=100`, `gh run list -L 50`)
 * then hold nothing but schedule rows, the push CI run — the OLDEST at the sha — is on a page never
 * read, and `colab trunk-ci` read NONE ("CI is not wired") for a green trunk. A read that overflowed now
 * asks for the verifying events by name. Real CLI, real repo, real bare `origin`; the fake `gh` answers
 * from files and logs every call.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const COLAB = path.resolve(__dirname, '..', 'colab');
const GIT_JS = path.resolve(__dirname, 'git.js');
const COMMITTED = '2026-01-01T00:00:00Z';
const SCHEDULED = '2026-01-20T00:00:00Z';

function fixture({ restWorks = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-trunk-ci-771-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const dated = { ...process.env, GIT_AUTHOR_DATE: COMMITTED, GIT_COMMITTER_DATE: COMMITTED };
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: dated, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 't@example.invalid');
  g(work, 'config', 'user.name', 't');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github'));
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const sha = g(work, 'rev-parse', 'HEAD').trim();

  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const log = path.join(root, 'calls.log');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const head = "printf 'HTTP/2.0 200 OK\\r\\nEtag: \"e\"\\r\\n\\r\\n'";
  const lines = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    `echo "$*" >> "${log}"`,
    'case "$*" in',
  ];
  if (restWorks) {
    // per-event reads first: `event=push` holds the push run, the others nothing
    lines.push(`  "api -i repos/{owner}/{repo}/actions/runs?head_sha="*"&event=push&"*) ${head}; cat "${data}/rest-push.json"; exit 0 ;;`);
    lines.push(`  "api -i repos/{owner}/{repo}/actions/runs?head_sha="*"&event="*) ${head}; echo '{"total_count":0,"workflow_runs":[]}'; exit 0 ;;`);
    lines.push(`  "api -i repos/{owner}/{repo}/actions/runs?head_sha="*) ${head}; cat "${data}/rest-plain.json"; exit 0 ;;`);
  } else {
    lines.push('  "api -i repos/{owner}/{repo}/actions/runs?"*) echo "gh: HTTP 500" >&2; exit 1 ;;');
  }
  lines.push(
    '  "api repos/{owner}/{repo}/commits/"*) echo "[]"; exit 0 ;;',
    `  "run list --commit"*"--event push"*) cat "${data}/list-push.json"; exit 0 ;;`,
    `  "run list --commit"*"--event"*) echo "[]"; exit 0 ;;`,
    `  "run list --commit"*) cat "${data}/list-plain.json"; exit 0 ;;`,
    `  "run list"*) cat "${data}/list-branch.json"; exit 0 ;;`,
    'esac',
    'echo "fixture gh: refusing $*" >&2; exit 1',
  );
  fs.writeFileSync(path.join(bin, 'gh'), lines.join('\n') + '\n', { mode: 0o755 });
  const put = (name, v) => fs.writeFileSync(path.join(data, name), JSON.stringify(v));
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, COLAB_HOME: path.join(root, 'home'), COLAB_TRUNK_CI_TTL: '0' };
  return { root, work, sha, put, calls, env, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const rest = (sha, id, event, name, conclusion = 'success', created = SCHEDULED) => ({
  id, head_sha: sha, head_branch: 'main', status: 'completed', conclusion, name, event, created_at: created, updated_at: created,
});
const row = (sha, id, event, name, conclusion = 'success', created = SCHEDULED) => ({
  headSha: sha, databaseId: id, event, workflowName: name, status: 'completed', conclusion, createdAt: created, updatedAt: created,
});
const crowd = (n, make) => Array.from({ length: n }, (_, i) => make(5000 + i));

function trunkCi(fx) {
  const r = spawnSync('node', [COLAB, 'trunk-ci', '--repo', fx.work, '--json', '--fresh'], { encoding: 'utf8', env: fx.env });
  return { code: r.status, body: JSON.parse(r.stdout), stderr: r.stderr };
}

test('#771 REST read: >100 schedule rows at the sha, one green push run → GREEN via the per-event read', () => {
  const fx = fixture();
  fx.put('rest-plain.json', { total_count: 1008, workflow_runs: crowd(100, (id) => rest(fx.sha, id, 'schedule', 'Release (auto)')) });
  fx.put('rest-push.json', { total_count: 1, workflow_runs: [rest(fx.sha, 7, 'push', 'CI', 'success', COMMITTED)] });
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'GREEN', JSON.stringify(t.body));
  assert.ok(fx.calls().some((c) => /&event=push&/.test(c)), fx.calls().join('\n'));
  fx.done();
});

test('#771 REST read: a RED push run found behind the crowd still reads RED (fails the right way)', () => {
  const fx = fixture();
  fx.put('rest-plain.json', { total_count: 1008, workflow_runs: crowd(100, (id) => rest(fx.sha, id, 'schedule', 'Release (auto)')) });
  fx.put('rest-push.json', { total_count: 1, workflow_runs: [rest(fx.sha, 7, 'push', 'CI', 'failure', COMMITTED)] });
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'RED', JSON.stringify(t.body));
  fx.done();
});

test('#771 REST read: a read that did NOT overflow makes no per-event calls', () => {
  const fx = fixture();
  fx.put('rest-plain.json', { total_count: 2, workflow_runs: [rest(fx.sha, 7, 'push', 'CI', 'success', COMMITTED), rest(fx.sha, 8, 'schedule', 'Release (auto)')] });
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'GREEN', JSON.stringify(t.body));
  assert.deepStrictEqual(fx.calls().filter((c) => /&event=/.test(c)), []);
  fx.done();
});

test('#771 by-commit read: REST unavailable, `run list --commit -L 50` full of schedule rows → GREEN via --event push', () => {
  const fx = fixture({ restWorks: false });
  fx.put('list-branch.json', crowd(10, (id) => row(fx.sha, id, 'schedule', 'Release (auto)')));
  fx.put('list-plain.json', crowd(50, (id) => row(fx.sha, id, 'schedule', 'Release (auto)')));
  fx.put('list-push.json', [row(fx.sha, 7, 'push', 'CI', 'success', COMMITTED)]);
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'GREEN', JSON.stringify(t.body));
  assert.ok(fx.calls().some((c) => /run list --commit .*--event push/.test(c)), fx.calls().join('\n'));
  fx.done();
});

test('#771 ghRunsAtCommit: a window that is not full makes no per-event calls', () => {
  const fx = fixture({ restWorks: false });
  fx.put('list-plain.json', [row(fx.sha, 7, 'push', 'CI', 'success', COMMITTED)]);
  const r = spawnSync('node', ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(GIT_JS)}).ghRunsAtCommit(process.argv[1], process.argv[2])))`, fx.work, fx.sha], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout).map((x) => x.databaseId), [7]);
  assert.deepStrictEqual(fx.calls().filter((c) => /--event/.test(c)), []);
  fx.done();
});
