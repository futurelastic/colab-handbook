'use strict';
/**
 * #817: the run→workflow lookup behind `ship-gate-workflows` / `ship-ignore-workflows` (#806). The
 * MATCHER lives in tools/lib/verify-runs.js: a declared name is matched against the workflow's OWN
 * `name:`, never the run's title. verify-runs.test.js covers that matcher against a hand-built
 * `policy.workflowNameOf`. The LOOKUP that produces that name in production — tools/colab's
 * `workflowOwnNameResolver`, wired in as `verifyingPolicy`'s `workflowNameOf` — had no test: with it
 * replaced by an always-null function, every trunk-ci test still passed, and a red `CI` run beside a
 * green run of another workflow titled `CI` read GREEN (measured on trunk 694019b1).
 *
 * Real CLI, real repo, real bare `origin`, fake `gh` answering `actions/runs?head_sha=` — the same
 * fixture shape as trunk-ci-unfiltered-fallback.test.js. Each REST row carries a `path` (so the
 * resolver reads the workflow FILE AT THE SHA with `git show`) and no `workflow_id` (so a title-only
 * match would collapse two workflows that share a title). The runs are titled by a `run-name:` that
 * does NOT equal its workflow's `name:` — exactly the shape #804/#806 exist for.
 *
 * This file fails when `workflowNameOf: workflowOwnNameResolver(repoAbs)` is replaced by
 * `() => null` (verified by hand against this fixture): the two collision cases below are the ones
 * that turn on the lookup.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const COLAB = path.resolve(__dirname, '..', 'colab');
const COMMITTED = '2026-01-01T00:00:00Z';

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

// A workflow whose `name:` (`CI`) differs from its runs' `run-name:` (`CI · main`): a title-only
// match miss the gate, which is the whole point of the lookup.
const CI_YML = [
  'name: CI',
  'run-name: CI \u00b7 ${{ github.ref_name }}',
  'on:',
  '  push:',
  '    branches: [main]',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: true',
  '',
].join('\n');

// A second workflow, `name: Surface`, whose runs are titled exactly `CI` — the title collision.
const SURFACE_YML = [
  'name: Surface',
  'run-name: CI',
  'on:',
  '  push:',
  '    branches: [main]',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: true',
  '',
].join('\n');

// A push-triggered deploy lane, `name: Deploy`, runs titled `Deploy · main` — the ship-ignore case.
const DEPLOY_YML = [
  'name: Deploy',
  'run-name: Deploy \u00b7 ${{ github.ref_name }}',
  'on:',
  '  push:',
  '    branches: [main]',
  'jobs:',
  '  deploy:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: true',
  '',
].join('\n');

function fixture(policyLines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-trunk-ci-817-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  // dated in the past: outside #413's empty-read grace, so a genuinely empty read classes NONE, not PENDING
  const dated = { ...process.env, GIT_AUTHOR_DATE: COMMITTED, GIT_COMMITTER_DATE: COMMITTED };
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: dated, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 't@example.invalid');
  g(work, 'config', 'user.name', 't');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'),
    ['tier: B', 'trunk: main', 'production: null', 'deploy: none', 'stack: node', ...policyLines, ''].join('\n'));
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'ci.yml'), CI_YML);
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'surface.yml'), SURFACE_YML);
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'deploy.yml'), DEPLOY_YML);
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const sha = g(work, 'rev-parse', 'HEAD').trim();

  const body = path.join(root, 'body.json');
  const log = path.join(root, 'calls.log');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    `echo "$*" >> "${log}"`,
    'case "$*" in',
    `  "api -i repos/{owner}/{repo}/actions/runs?head_sha="*) printf 'HTTP/2.0 200 OK\\r\\nEtag: "e"\\r\\n\\r\\n'; cat "${body}"; exit 0 ;;`,
    'esac',
    'echo "fixture gh: refusing $*" >&2; exit 1',
  ].join('\n') + '\n', { mode: 0o755 });

  // total_count == the row count, so the #771 saturated-page supplement is never asked for.
  const setRuns = (raw) => fs.writeFileSync(body, JSON.stringify({ total_count: raw.length, workflow_runs: raw }));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, COLAB_HOME: path.join(root, 'home'), COLAB_TRUNK_CI_TTL: '0' };
  return { root, work, sha, setRuns, env };
}

const EARLY = '2026-01-01T00:05:00Z';
const LATE = '2026-01-01T00:06:00Z';
// A REST workflow-run object: `path` lets the resolver read the workflow file at the sha;
// `workflow_id` is deliberately absent, so grouping falls back to the run TITLE when the lookup fails.
const restRun = (sha, { name, path: p, conclusion, id, created = EARLY, status = 'completed' }) => ({
  id, head_sha: sha, head_branch: 'main', status, conclusion, name, event: 'push', created_at: created, path: p,
});

function trunkCi(fx) {
  const r = spawnSync('node', [COLAB, 'trunk-ci', '--repo', fx.work, '--json', '--fresh'], { encoding: 'utf8', env: fx.env });
  return { code: r.status, body: JSON.parse(r.stdout) };
}

test('#817 gate [CI]: a CI run titled `CI · main` — GREEN on success (own name, not the title)', () => {
  const fx = fixture(['ship-gate-workflows: [CI]']);
  fx.setRuns([restRun(fx.sha, { name: 'CI \u00b7 main', path: '.github/workflows/ci.yml', conclusion: 'success', id: 7 })]);
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'GREEN', JSON.stringify(t.body));
  assert.strictEqual(t.body.sha, fx.sha);
});

test('#817 gate [CI]: the same run — RED on failure', () => {
  const fx = fixture(['ship-gate-workflows: [CI]']);
  fx.setRuns([restRun(fx.sha, { name: 'CI \u00b7 main', path: '.github/workflows/ci.yml', conclusion: 'failure', id: 7 })]);
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'RED', JSON.stringify(t.body));
});

test('#817 gate [CI]: a red CI run beside a green OTHER workflow titled `CI` — RED (the lookup separates them)', () => {
  const fx = fixture(['ship-gate-workflows: [CI]']);
  fx.setRuns([
    restRun(fx.sha, { name: 'CI \u00b7 main', path: '.github/workflows/ci.yml', conclusion: 'failure', id: 7 }),
    restRun(fx.sha, { name: 'CI', path: '.github/workflows/surface.yml', conclusion: 'success', id: 8, created: LATE }),
  ]);
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'RED', JSON.stringify(t.body));
  // The green Surface run is set aside by its OWN name, `Surface` — a title-only match would have
  // counted it (title `CI`) and read GREEN.
  assert.deepStrictEqual((t.body.setAside || []).map((x) => x.why), ['not in ship-gate-workflows'], JSON.stringify(t.body));
  assert.match(JSON.stringify(t.body), /not in ship-gate-workflows/);
});

test('#817 ignore [Deploy]: a red run titled `Deploy · main` beside a green `CI` — GREEN (own name ignored)', () => {
  const fx = fixture(['ship-ignore-workflows: [Deploy]']);
  fx.setRuns([
    restRun(fx.sha, { name: 'Deploy \u00b7 main', path: '.github/workflows/deploy.yml', conclusion: 'failure', id: 7 }),
    restRun(fx.sha, { name: 'CI \u00b7 main', path: '.github/workflows/ci.yml', conclusion: 'success', id: 8, created: LATE }),
  ]);
  const t = trunkCi(fx);
  assert.strictEqual(t.body.verdict, 'GREEN', JSON.stringify(t.body));
  // The red Deploy run is set aside by its OWN name, `Deploy`; its title (`Deploy · main`) is not
  // the declared name, so the lookup is what set it aside.
  assert.deepStrictEqual((t.body.setAside || []).map((x) => x.why), ['ship-ignore-workflows'], JSON.stringify(t.body));
  assert.match(JSON.stringify(t.body), /ship-ignore-workflows/);
});
