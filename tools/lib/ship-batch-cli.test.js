'use strict';
/**
 * End-to-end tests for `colab ship --batch` (#373) — the issue's five oracles, plus the edges.
 *
 * Real CLI, real repo, real bare `origin` — the fixture shape of ship-container-close.test.js. The
 * `gh` stub answers `run list --branch <b>` at origin's CURRENT sha for that branch: success, unless
 * `<root>/status/<b with / → _>` holds `<status> <conclusion> <attempt>`. A ship-batch ref's last
 * seen sha is remembered, so its runs still answer after the ref is deleted (as GitHub's do). Issues
 * read CLOSED once origin's `main` carries `Closes #N`, the way GitHub's auto-close behaves.
 *
 * Run: `node --test tools/lib/*.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { skipsWorkflows } = require('./verify-runs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const SESSION = 'https://claude.ai/code/session_ship_batch_S';
// `ci-docs-skip: off`: the members' `.txt` files stand in for code, and a docs-only change skips CI (#606).
const YML = (extra = 'ship-batch: 3\n') => `tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\nci-docs-skip: off\n${extra}`;
const CI_WIRED = "name: CI\non:\n  push:\n    branches: [main, 'ship-batch/**']\n  pull_request:\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n";
const CI_UNWIRED = 'name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n';
const MEMBERS = ['fix/a-11', 'fix/b-12', 'fix/c-13'];

function fixture({ yml = YML(), ci = CI_WIRED } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-ship-batch-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const ghLog = path.join(root, 'gh.log');
  const statusDir = path.join(root, 'status');
  const stampDir = path.join(root, 'stamps');
  const seenDir = path.join(root, 'seen');
  const extraDir = path.join(root, 'extra');
  const markerDir = path.join(root, 'marker');
  for (const d of [home, statusDir, stampDir, seenDir, extraDir, markerDir]) fs.mkdirSync(d);
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' });
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'ship batch test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), yml);
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'ci.yml'), ci);
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');

  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    `echo "$*" >> "${ghLog}"`,
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo "Logged in (fixture)" >&2; exit 0; fi',
    'if [ "$1" = "api" ] && [ "$2" = "user" ]; then echo "me"; exit 0; fi',
    'if [ "$1" = "repo" ] && [ "$2" = "view" ]; then echo PRIVATE; exit 0; fi',
    'if [ "$1" = "run" ] && [ "$2" = "view" ]; then echo 1; exit 0; fi',
    'if [ "$1" = "run" ] && [ "$2" = "rerun" ]; then exit 0; fi',
    'if [ "$1" = "run" ] && [ "$2" = "cancel" ]; then exit 0; fi',
    'if [ "$1" = "run" ] && [ "$2" = "list" ]; then',
    '  BR=""; shift 2',
    '  while [ $# -gt 0 ]; do if [ "$1" = "--branch" ]; then BR="$2"; fi; shift; done',
    // #830 F4: a marker lets the test move trunk (origin AND the local checkout) during a `ship-batch/*`
    // run-list call — the window between reading `base` and the merge in `shipBatchLand`.
    '  case "$BR" in ship-batch/*)',
    `    if [ -f "${markerDir}/move" ]; then rm -f "${markerDir}/move"; ( cd "${work}" && printf 'x\\n' > MID.js && git add -A && git commit -q -m 'feat: mid-command code commit' && git push -q origin main ); fi ;;`,
    '  esac',
    '  KEY=$(echo "$BR" | tr / _)',
    `  SHA=$(git -C "${origin}" rev-parse --verify -q "refs/heads/$BR")`,
    `  if [ -n "$SHA" ]; then echo "$SHA" > "${seenDir}/$KEY"; elif [ -f "${seenDir}/$KEY" ]; then SHA=$(cat "${seenDir}/$KEY"); fi`,
    '  if [ -z "$SHA" ]; then echo "[]"; exit 0; fi',
    '  ST=completed; CO=success; AT=1; UP=',
    `  if [ -f "${statusDir}/$KEY" ]; then read ST CO AT UP < "${statusDir}/$KEY"; fi`,
      // #581: an optional 4th field is the run's updatedAt (when it settled); absent → not emitted
      '  UPJ=""; if [ -n "$UP" ]; then UPJ=",\\"updatedAt\\":\\"$UP\\""; fi',
      // #833: the CI row's timestamps; `fx.setStamps` replaces them (a re-run of an old run)
      `  STAMPS='"createdAt":"2099-01-01T00:00:00Z"'; if [ -f "${stampDir}/$KEY" ]; then STAMPS=$(cat "${stampDir}/$KEY"); fi`,
      // #832: the CI row is omitted when its status is `none`, so a head can carry ONLY the extras
      // (the runs policy sets aside); extras are emitted regardless. `none` + no extras still reads [].
      '  ROWS=""',
      '  if [ "$ST" != "none" ]; then ROWS="{\\"headSha\\":\\"$SHA\\",\\"status\\":\\"$ST\\",\\"conclusion\\":\\"$CO\\",\\"attempt\\":$AT,\\"databaseId\\":9001,\\"workflowName\\":\\"CI\\",$STAMPS$UPJ}"; fi',
      // #794: extra run rows beside the CI row — a batch head with more than one workflow (fx.setExtra)
      `  if [ -f "${extraDir}/$KEY" ]; then E="$(cat "${extraDir}/$KEY")"; if [ -n "$ROWS" ]; then ROWS="$ROWS,$E"; else ROWS="$E"; fi; fi`,
      '  if [ -z "$ROWS" ]; then echo "[]"; exit 0; fi',
      '  echo "[$ROWS]"',
    '  exit 0',
    'fi',
    'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
    '  N="$3"',
    `  if git -C "${origin}" log main --format=%B 2>/dev/null | grep -q "Closes #$N\\b"; then`,
    '    echo \'{"state":"CLOSED","labels":[],"comments":[],"body":""}\'; exit 0',
    '  fi',
    '  echo \'{"state":"OPEN","labels":[],"comments":[],"body":""}\'; exit 0',
    'fi',
    'if [ "$1" = "issue" ]; then exit 0; fi',
    'if [ "$1" = "label" ]; then exit 0; fi',
    // #584: open PRs per head branch — `prs/<branch with / as _>.json`, absent = none open.
    'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
    '  HD=""; shift 2',
    '  while [ $# -gt 0 ]; do if [ "$1" = "--head" ]; then HD="$2"; fi; shift; done',
    `  F="${path.join(root, 'prs')}/$(echo "$HD" | tr / _).json"`,
    '  if [ -f "$F" ]; then cat "$F"; else echo "[]"; fi; exit 0',
    'fi',
    'if [ "$1" = "pr" ] && [ "$2" = "close" ]; then exit 0; fi',
    'echo "fixture gh: refusing $*" >&2',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });

  const fx = { root, origin, work, home, bin, ghLog, statusDir, g, markerDir };
  fx.originSha = (ref) => { try { return g(origin, 'rev-parse', '--verify', '-q', `refs/heads/${ref}`); } catch (_) { return ''; } };
  fx.batchRefs = () => g(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/ship-batch/').split('\n').filter(Boolean);
  fx.setStamps = (branch, stamps) => fs.writeFileSync(path.join(stampDir, branch.replace(/\//g, '_')), JSON.stringify(stamps).slice(1, -1));
  fx.setStatus = (branch, line) => fs.writeFileSync(path.join(statusDir, branch.replace(/\//g, '_')), `${line}\n`);
  // #794: extra run rows the `run list` stub appends beside its CI row — a batch head with a second
  // workflow (e.g. an ignored one) that a single status line cannot express. `rows` are objects in
  // the `gh run list --json` shape; the caller supplies each `headSha` (the ref sha).
  fx.setExtra = (branch, rows) => fs.writeFileSync(path.join(extraDir, branch.replace(/\//g, '_')),
    (Array.isArray(rows) ? rows : [rows]).map((r) => JSON.stringify(r)).join(','));
  return fx;
}

function colab(fx, args, env = {}) {
  const r = spawnSync('node', [COLAB, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, HOME: fx.home, COLAB_HOME: fx.home,
      COLAB_SESSION: SESSION, COLAB_SESSION_NAME: '', COLAB_HUMAN: '', ...env,
    },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
const ghLog = (fx) => (fs.existsSync(fx.ghLog) ? fs.readFileSync(fx.ghLog, 'utf8') : '');

/** A member: one commit on its own file, claimed on this machine, then pushed. */
function member(fx, branch, { file, content, body } = {}) {
  const num = branch.match(/-(\d+)$/)[1];
  fx.g(fx.work, 'checkout', '-q', '-b', branch, 'main');
  const target = path.join(fx.work, file || `${branch.replace(/\W/g, '_')}.txt`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content || `${branch}\n`);
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', `fix: ${branch}`, ...(body ? ['-m', body] : []));
  fx.g(fx.work, 'checkout', '-q', 'main');
  // claim BEFORE the push: a branch already on origin that this machine never claimed is refused (#325)
  const c = colab(fx, ['claim', num, '--branch', branch, '--repo', fx.work]);
  assert.strictEqual(c.code, 0, c.out + c.err);
  fx.g(fx.work, 'push', '-q', 'origin', branch);
}
const batch = (fx, list = MEMBERS, extra = [], env = {}) => colab(fx, ['ship', '--batch', list.join(','), '--repo', fx.work, ...extra], env);

test('#373 oracle 1: three green disjoint members → one combined run, one fast-forward, three squashes', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');

  const r1 = batch(fx);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  assert.match(r1.out, /BATCH-PENDING ship-batch\//);
  assert.strictEqual(fx.originSha('main'), T, 'nothing lands before the combined run is green');
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  const head = fx.originSha(ref);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '3');

  // a re-run while the combined run is still going only waits
  const rWait = batch(fx);
  assert.strictEqual(rWait.code, 3, rWait.out + rWait.err);
  assert.strictEqual(fx.originSha('main'), T);

  fx.setStatus(ref, 'completed success 1');
  const r2 = batch(fx);
  assert.strictEqual(r2.code, 0, r2.out + r2.err);
  assert.strictEqual(fx.originSha('main'), head, 'trunk is the tested batch head — one fast-forward');
  assert.deepStrictEqual(fx.batchRefs(), [], 'the batch ref is deleted once it lands');
  assert.strictEqual(fx.g(fx.work, 'rev-parse', 'main'), head, 'the trunk checkout follows');
  const shas = fx.g(fx.origin, 'rev-list', '--reverse', `${T}..main`).split('\n');
  assert.strictEqual(shas.length, 3);
  shas.forEach((sha, i) => {
    const parents = fx.g(fx.origin, 'rev-list', '--parents', '-n', '1', sha).split(' ');
    assert.strictEqual(parents.length, 2, 'every batch commit is a single-parent squash');
    const body = fx.g(fx.origin, 'log', '-1', '--format=%B', sha);
    const n = [11, 12, 13][i];
    assert.deepStrictEqual(body.match(/Closes #\d+/g), [`Closes #${n}`], body);
    assert.match(body, new RegExp(`^Ship-Batch: ${ref} ${MEMBERS[i]}@`, 'm'));
  });
  const log = ghLog(fx);
  for (const n of [11, 12, 13]) {
    assert.match(log, new RegExp(`issue comment ${n} --body 🚢 Shipped to main by colab ship — [0-9a-f]{7} · landed in a batch of 3 — combined run 9001 at ${ref}`));
  }
  assert.match(r2.out, /✓ Shipped batch → main/);
});

test('#373 oracle 2: a red batch of ONE lands nothing; one re-run, then serial; serial still lands', () => {
  // #557: a batch of two or more splits instead (below); a batch of one cannot, so this is its path.
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);

  fx.setStatus(ref, 'completed failure 1');
  const r2 = batch(fx, ['fix/a-11']);
  assert.strictEqual(r2.code, 4, r2.out + r2.err);
  assert.strictEqual(fx.originSha('main'), T);
  assert.match(r2.out, /gh run rerun 9001 --failed/);
  assert.match(r2.out, /→ SERIAL: colab ship --branch fix\/a-11$/m);
  assert.doesNotMatch(r2.out, /--split/);
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'the ref is kept so the one re-run is possible');

  fx.setStatus(ref, 'completed failure 2');
  const r3 = batch(fx, ['fix/a-11']);
  assert.strictEqual(r3.code, 4, r3.out + r3.err);
  assert.strictEqual(fx.originSha('main'), T);
  assert.deepStrictEqual(fx.batchRefs(), [], 'red after its one re-run → the ref goes');
  assert.match(r3.out, /→ SERIAL:/);

  // the serial path is today's path, untouched — with ship-batch: 3 declared, one branch, one squash
  const s = colab(fx, ['ship', '--branch', 'fix/a-11', '--repo', fx.work]);
  assert.strictEqual(s.code, 0, s.out + s.err);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..main`), '1');

  // the culprit, red at its OWN head, is named when a new batch is asked for
  fx.setStatus('fix/b-12', 'completed failure 1');
  // … and the survivor still goes through the batch path, as a batch of one (#562)
  const r4 = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(r4.code, 3, r4.out + r4.err);
  assert.match(r4.out, /fix\/b-12\s+red at its own head/);
  assert.match(r4.out, /BATCH-PENDING ship-batch\/[0-9a-f]{7}@[0-9a-f]{7} — .*\(fix\/c-13\)|pushed ship-batch\/[0-9a-f]{7} = [0-9a-f]{7} \+ 1 commit\(s\) @ [0-9a-f]{7} \(fix\/c-13\)/);
});

const carriedBy = (fx, T, ref) => fx.g(fx.origin, 'log', '--format=%s', `${T}..${ref}`);

test('#557 oracle: a red batch of three splits, never goes serial — first-attempt red asks for --split, a re-run red splits by itself', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);

  // first attempt red: the caller classifies — no serial line, the --split command instead
  fx.setStatus(ref, 'completed failure 1');
  const r1 = batch(fx);
  assert.strictEqual(r1.code, 4, r1.out + r1.err);
  assert.doesNotMatch(r1.out, /→ SERIAL/);
  assert.match(r1.out, /gh run rerun 9001 --failed/);
  assert.match(r1.out, /red:finding → colab ship --batch fix\/a-11,fix\/b-12,fix\/c-13 --split/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);

  // red:finding → --split: the same ref now carries the first half (a, b); c is held
  const r2 = batch(fx, MEMBERS, ['--split']);
  assert.strictEqual(r2.code, 3, r2.out + r2.err);
  assert.match(r2.out, /splitting \(#557\): testing fix\/a-11, fix\/b-12 on the same base; held for the next batch: fix\/c-13/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  const half = carriedBy(fx, T, ref);
  assert.match(half, /a-11/); assert.match(half, /b-12/); assert.doesNotMatch(half, /c-13/);
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', ref), /^Ship-Batch-Size: 3 red$/m, 'the split half records the red parent size');
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');

  // the half goes red after its re-run → it splits again by itself, no --split needed
  fx.setStatus(ref, 'completed failure 2');
  const r3 = batch(fx);
  assert.strictEqual(r3.code, 3, r3.out + r3.err);
  assert.match(r3.out, /after its one re-run/);
  assert.match(r3.out, /testing fix\/a-11 on the same base; held for the next batch: fix\/b-12/);
  const quarter = carriedBy(fx, T, ref);
  assert.match(quarter, /a-11/); assert.doesNotMatch(quarter, /b-12|c-13/);
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', ref), /^Ship-Batch-Size: 3 red$/m, 'the parent size is inherited, not halved');

  // that member alone is green → it lands; the trailer reaches trunk
  fx.setStatus(ref, 'completed success 1');
  const r4 = batch(fx);
  assert.strictEqual(r4.code, 0, r4.out + r4.err);
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', 'main'), /^Ship-Batch-Size: 3 red$/m);
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', 'main'), /Closes #11/);

  // the held members re-enter the ordinary flow on the new trunk
  const r5 = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(r5.code, 3, r5.out + r5.err);
  assert.match(r5.out, /BATCH-PENDING/);
});

test('#557: a red batch of ONE under --split cannot split — it is declined to serial, ref deleted', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
  fx.setStatus(ref, 'completed failure 1');
  const r = batch(fx, ['fix/a-11'], ['--split']);
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /→ SERIAL: colab ship --branch fix\/a-11$/m);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#557: --split on a batch that is not red is ignored, said aloud; --split without --batch refuses', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(ref, 'in_progress null 1');
  const r = batch(fx, MEMBERS, ['--split']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /--split ignored: .* is not red \(pending\)/);
  assert.match(r.out, /BATCH-PENDING/);
  const s = colab(fx, ['ship', '--branch', 'fix/a-11', '--split', '--repo', fx.work]);
  assert.strictEqual(s.code, 1, s.out + s.err);
  assert.match(s.err, /--split applies to a red combined run of --batch only/);
});

test('#557: --dry on a split builds the half locally and pushes nothing', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  const sha = fx.originSha(ref);
  fx.setStatus(ref, 'completed failure 2');
  const r = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /→ READY: would push .* \+ 2 squash commit\(s\): fix\/a-11, fix\/b-12/);
  assert.strictEqual(fx.originSha(ref), sha, 'the red batch is untouched');
});

const STEPS_YML = (steps) => YML(`ship-batch: 3\nship-batch-steps: ${steps}\n`);

test('#557 adaptive: no sized batch on trunk → the smallest step; a green landing grows it one step', () => {
  const fx = fixture({ yml: STEPS_YML('1,3') });
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  const r1 = batch(fx);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  assert.match(r1.out, /step 1 of 1,3 — no sized batch on trunk yet/);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${ref}`), '1', 'built at the smallest step');
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', ref), /^Ship-Batch-Size: 1$/m);
  fx.setStatus(ref, 'completed success 1');
  assert.strictEqual(batch(fx).code, 0);

  const T2 = fx.originSha('main');
  const r2 = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(r2.code, 3, r2.out + r2.err);
  assert.match(r2.out, /step 3 of 1,3 — the last landed batch was green at 1/);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T2}..ship-batch/${T2.slice(0, 7)}`), '2', 'grown: both remaining members fit');
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', `ship-batch/${T2.slice(0, 7)}`), /^Ship-Batch-Size: 3$/m);
});

test('#557 adaptive: after a split of a red batch lands, the next batch shrinks one step', () => {
  const fx = fixture({ yml: STEPS_YML('2,3') });
  for (const b of MEMBERS) member(fx, b);
  // seed trunk with a green sized landing at 2, so the next batch is built at 3
  const T0 = fx.originSha('main');
  const r0 = batch(fx, ['fix/a-11', 'fix/b-12']);
  assert.strictEqual(r0.code, 3, r0.out + r0.err);
  fx.setStatus(`ship-batch/${T0.slice(0, 7)}`, 'completed success 1');
  assert.strictEqual(batch(fx, ['fix/a-11', 'fix/b-12']).code, 0);
  member(fx, 'fix/d-14');
  member(fx, 'fix/e-15');
  const list = ['fix/c-13', 'fix/d-14', 'fix/e-15'];
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  const r1 = batch(fx, list);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  assert.match(r1.out, /step 3 of 2,3 — the last landed batch was green at 2/);
  fx.setStatus(ref, 'completed failure 2');
  assert.strictEqual(batch(fx, list).code, 3, 'red after the re-run → split');
  fx.setStatus(ref, 'completed success 1');
  assert.strictEqual(batch(fx, list).code, 0, 'the first half lands');
  const r3 = batch(fx, ['fix/e-15']);
  assert.strictEqual(r3.code, 3, r3.out + r3.err);
  assert.match(r3.out, /step 2 of 2,3 — the last landed batch was a split of a red one at 3/);
});

test('#557: malformed ship-batch-steps fails closed to the fixed ship-batch size, with a warning', () => {
  const fx = fixture({ yml: STEPS_YML('3,1') });
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.err + r.out, /ship-batch-steps is "3,1", expected strictly ascending .* ignored: every batch is up to ship-batch: 3/);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..ship-batch/${T.slice(0, 7)}`), '3');
  assert.doesNotMatch(fx.g(fx.origin, 'log', '-1', '--format=%B', `ship-batch/${T.slice(0, 7)}`), /Ship-Batch-Size/, 'no steps → no size trailer');
});

test('#391: a declined batch at the base does not block a --batch of the survivors', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  const declinedSha = fx.originSha(ref);

  fx.setStatus(ref, 'completed failure 1');
  const r2 = batch(fx);
  assert.strictEqual(r2.code, 4, r2.out + r2.err);
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'declined on its first attempt — the ref is kept for the one re-run');

  // the two clean members, as a new batch at the SAME base: not "in flight", a fresh build
  const r3 = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(r3.code, 3, r3.out + r3.err);
  assert.doesNotMatch(r3.out, /in flight/);
  assert.match(r3.out, /was declined/);
  assert.match(r3.out, /BATCH-PENDING/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  assert.notStrictEqual(fx.originSha(ref), declinedSha, 'the ref now holds the rebuilt batch');
  const carried = fx.g(fx.origin, 'log', '--format=%s', `${T}..${ref}`);
  assert.match(carried, /b-12/);
  assert.match(carried, /c-13/);
  assert.doesNotMatch(carried, /a-11/);
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');
});

test('#391: a pending or green batch with other members still refuses as in flight', () => {
  for (const status of ['in_progress none 1', 'completed success 1']) {
    const fx = fixture();
    for (const b of MEMBERS) member(fx, b);
    const T = fx.originSha('main');
    const ref = `ship-batch/${T.slice(0, 7)}`;
    assert.strictEqual(batch(fx).code, 3);
    const sha = fx.originSha(ref);
    fx.setStatus(ref, status);
    const r = batch(fx, ['fix/b-12', 'fix/c-13']);
    assert.strictEqual(r.code, 3, r.out + r.err);
    assert.match(r.out, /another batch is in flight at this base/);
    assert.strictEqual(fx.originSha(ref), sha, `${status}: the in-flight batch is left alone`);
  }
});

/** #656: trunk's head an hour old, so "no run for <trunk>@<sha>" is past the 10m grace — the measured NONE, red. */
function ageTrunk(fx) {
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() - 3600_000).toISOString();
  try {
    fs.writeFileSync(path.join(fx.work, 'aged.txt'), 'aged\n');
    fx.g(fx.work, 'add', '-A');
    fx.g(fx.work, 'commit', '-q', '-m', 'chore: an hour-old trunk head');
    fx.g(fx.work, 'push', '-q', 'origin', 'main');
  } finally { delete process.env.GIT_COMMITTER_DATE; }
}

test('#656: a batch that goes SERIAL on trunk CI deletes the ref it staged — a later --batch of a subset is not "in flight"', () => {
  const fx = fixture();
  ageTrunk(fx);
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  const pair = ['fix/a-11', 'fix/b-12'];
  const r1 = batch(fx, pair);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  assert.match(r1.out, /BATCH-PENDING/);
  fx.setStatus(ref, 'completed success 1');

  // the next call cannot read trunk's run (the measured NONE) → SERIAL, still failing closed
  fx.setStatus('main', 'none');
  const r2 = batch(fx, pair);
  assert.strictEqual(r2.code, 4, r2.out + r2.err);
  assert.match(r2.out, /trunk CI not green/);
  assert.match(r2.out, /→ SERIAL: colab ship --branch fix\/a-11 · colab ship --branch fix\/b-12$/m);
  assert.match(r2.out, new RegExp(`${ref} carries fix/a-11, fix/b-12 — every one going serial now.*deleting it \\(#656\\)`));
  assert.deepStrictEqual(fx.batchRefs(), [], 'the ref no caller will land is gone');
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');

  // trunk reads green again: a batch of one member at the SAME base builds, it does not pause on the old pair
  fx.setStatus('main', 'completed success 1');
  const r3 = batch(fx, ['fix/a-11']);
  assert.strictEqual(r3.code, 3, r3.out + r3.err);
  assert.doesNotMatch(r3.out, /in flight/);
  assert.match(r3.out, /BATCH-PENDING/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  assert.strictEqual(fx.g(fx.origin, 'log', '--format=%s', `${T}..${ref}`), 'fix: fix/a-11');
});

test('#656: going SERIAL leaves a batch that also carries another caller\'s member, and cancels the run of one it deletes', () => {
  // a pending ref carrying a member this call does not name is someone else's in flight (#581)
  {
    const fx = fixture();
    ageTrunk(fx);
    for (const b of MEMBERS) member(fx, b);
    const T = fx.originSha('main');
    const ref = `ship-batch/${T.slice(0, 7)}`;
    assert.strictEqual(batch(fx, ['fix/a-11', 'fix/b-12']).code, 3);
    const sha = fx.originSha(ref);
    fx.setStatus(ref, 'in_progress null 1');
    fx.setStatus('main', 'none');
    const r = batch(fx, ['fix/a-11']);
    assert.strictEqual(r.code, 4, r.out + r.err);
    assert.doesNotMatch(r.out, /#656/);
    assert.strictEqual(fx.originSha(ref), sha, 'the other caller\'s batch is left alone');
    assert.doesNotMatch(ghLog(fx), /run cancel/);
  }
  // the call's own pending batch: deleted, and its in-flight run cancelled; --dry deletes nothing
  {
    const fx = fixture();
    ageTrunk(fx);
    for (const b of MEMBERS) member(fx, b);
    const T = fx.originSha('main');
    const ref = `ship-batch/${T.slice(0, 7)}`;
    assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
    fx.setStatus(ref, 'in_progress null 1');
    fx.setStatus('main', 'none');
    const dry = batch(fx, ['fix/a-11', 'fix/b-12'], ['--dry']);
    assert.strictEqual(dry.code, 4, dry.out + dry.err);
    assert.match(dry.out, /would delete it \[DRY RUN\]/);
    assert.match(dry.out, /\[dry\] would cancel run 9001/);
    assert.deepStrictEqual(fx.batchRefs(), [ref], '--dry deletes nothing');
    const r = batch(fx, ['fix/a-11', 'fix/b-12']);
    assert.strictEqual(r.code, 4, r.out + r.err);
    assert.deepStrictEqual(fx.batchRefs(), []);
    assert.match(ghLog(fx), /run cancel 9001/);
  }
});

test('#373 oracle 3: trunk moves during the combined run → no fast-forward; the batch is rebuilt', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(`ship-batch/${T.slice(0, 7)}`, 'completed success 1');

  fs.writeFileSync(path.join(fx.work, 'moved.txt'), 'M\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: trunk moved');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
  const M = fx.originSha('main');

  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /trunk moved.*rebuilding/);
  assert.strictEqual(fx.originSha('main'), M, 'no fast-forward onto a trunk that moved');
  assert.deepStrictEqual(fx.batchRefs(), [`ship-batch/${M.slice(0, 7)}`]);
});

test('#373 oracle 4: ship-batch absent → --batch declines and pushes nothing', () => {
  const fx = fixture({ yml: YML('') });
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  const r = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /not enabled in project\.yml \(ship-batch absent\)/);
  assert.match(r.out, /→ SERIAL: colab ship --branch fix\/a-11 · colab ship --branch fix\/b-12/);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#373 oracle 5: no workflow fires on ship-batch/** → an explicit refusal, then serial', () => {
  const fx = fixture({ ci: CI_UNWIRED });
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  const r = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /✗ ship-batch: no workflow in \.github\/workflows fires on a push to ship-batch\/\*\*[^\n]*\n→ SERIAL:/);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#373: a member that conflicts with the members already in drops to the next batch', () => {
  const fx = fixture();
  member(fx, 'fix/a-11', { file: 'shared.txt', content: 'a\n' });
  member(fx, 'fix/b-12');
  member(fx, 'fix/c-13', { file: 'shared.txt', content: 'c\n' });
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /✗ fix\/c-13: conflicts with the members already in \(shared\.txt\)/);
  const T = fx.originSha('main');
  const head = fx.originSha(`ship-batch/${T.slice(0, 7)}`);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '2');
  // #554: the drop is recorded on the batch head — once, on the head only, with its class
  const headMsg = fx.g(fx.origin, 'log', '-1', '--format=%B', head);
  const sha = fx.originSha('fix/c-13');
  assert.match(headMsg, new RegExp(`^Ship-Batch-Dropped: ship-batch/${T.slice(0, 7)} fix/c-13@${sha.slice(0, 12)} conflict$`, 'm'));
  assert.match(headMsg, /^Ship-Batch: ship-batch\/\w+ fix\/b-12@/m, 'the member trailer is kept, in the same block');
  assert.doesNotMatch(fx.g(fx.origin, 'log', '-1', '--format=%B', `${head}~1`), /Ship-Batch-Dropped/);
});

/** #387: a pre-ship hook that regenerates `allow.txt` on whatever head it is handed, and stages it. */
function preShipHook(fx) {
  const dir = path.join(fx.work, '.colab', 'hooks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pre-ship'), '#!/bin/sh\nset -e\ncd "$1"\nls fix_*.txt 2>/dev/null | sort > allow.txt || true\necho regenerated >> allow.txt\ngit add allow.txt\n', { mode: 0o755 });
  // committed on trunk, as a repo carries it — `member()` stages everything, so an untracked hook
  // would ride away on the first member's branch
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: pre-ship hook');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
}

test('#387: an overlap confined to a declared generated: file is regenerated, not a reason to drop', () => {
  const fx = fixture({ yml: YML('ship-batch: 3\ngenerated: [allow.txt]\n') });
  preShipHook(fx);
  member(fx, 'fix/a-11', { file: 'allow.txt', content: 'a\n' });
  member(fx, 'fix/b-12');
  member(fx, 'fix/c-13', { file: 'allow.txt', content: 'c\n' });
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.doesNotMatch(r.out, /✗ fix\/c-13/);
  assert.match(r.out, /↻ fix\/c-13: combined despite a generated-file overlap — allow\.txt regenerated by \.colab\/hooks\/pre-ship/);
  const T = fx.originSha('main');
  const head = fx.originSha(`ship-batch/${T.slice(0, 7)}`);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '3', 'all three members are in the batch');
  const allow = fx.g(fx.origin, 'show', `${head}:allow.txt`);
  assert.doesNotMatch(allow, /[<>=]{7}/, 'no conflict markers reach the combined head');
  assert.match(allow, /regenerated/);
});

test('#387: a generated-only overlap with no pre-ship hook still drops — nothing can regenerate it', () => {
  const fx = fixture({ yml: YML('ship-batch: 3\ngenerated: [allow.txt]\n') });
  member(fx, 'fix/a-11', { file: 'allow.txt', content: 'a\n' });
  member(fx, 'fix/b-12');
  member(fx, 'fix/c-13', { file: 'allow.txt', content: 'c\n' });
  const r = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /✗ fix\/c-13: conflicts with the members already in only in generated file\(s\) \(allow\.txt\), but there is no \.colab\/hooks\/pre-ship/);
  assert.match(r.out, /READY: would push .* 2 squash commit\(s\): fix\/a-11, fix\/b-12/);
});

test('#387: a hook present does not rescue an overlap outside generated:', () => {
  const fx = fixture({ yml: YML('ship-batch: 3\ngenerated: [allow.txt]\n') });
  preShipHook(fx);
  member(fx, 'fix/a-11', { file: 'shared.txt', content: 'a\n' });
  member(fx, 'fix/b-12');
  member(fx, 'fix/c-13', { file: 'shared.txt', content: 'c\n' });
  const r = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /✗ fix\/c-13: conflicts with the members already in \(shared\.txt\) — next batch/);
  assert.doesNotMatch(r.out, /running hook pre-ship/);
});

test('#562 oracle: a lone ready member lands through a ship-batch run — one member, a green combined run, trunk fast-forwards', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');

  const r1 = batch(fx, ['fix/a-11']);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  assert.doesNotMatch(r1.out, /SERIAL/, 'one member is a batch, never a decline');
  assert.match(r1.out, /pushed ship-batch\/[0-9a-f]{7} = [0-9a-f]{7} \+ 1 commit\(s\)/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  assert.strictEqual(fx.originSha('main'), T, 'nothing lands before the combined run is green');
  const head = fx.originSha(ref);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '1');

  fx.setStatus(ref, 'completed success 1');
  const r2 = batch(fx, ['fix/a-11']);
  assert.strictEqual(r2.code, 0, r2.out + r2.err);
  assert.strictEqual(fx.originSha('main'), head, 'trunk fast-forwards to the tested batch head');
  assert.deepStrictEqual(fx.batchRefs(), []);
  const body = fx.g(fx.origin, 'log', '-1', '--format=%B', head);
  assert.deepStrictEqual(body.match(/Closes #\d+/g), ['Closes #11'], body);
  assert.match(body, new RegExp(`^Ship-Batch: ${ref} fix/a-11@`, 'm'));
  assert.match(ghLog(fx), new RegExp(`issue comment 11 --body 🚢 Shipped to main by colab ship — [0-9a-f]{7} · landed in a batch of 1 — combined run 9001 at ${ref}`));
});

test('#562: of two named, only one qualifies → it lands alone through the batch path; the other is named', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  member(fx, 'fix/b-12');
  fx.setStatus('fix/b-12', 'in_progress null 1');
  const r = batch(fx, ['fix/a-11', 'fix/b-12']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /fix\/b-12\s+its own head CI has not finished/);
  assert.match(r.out, /\+ 1 commit\(s\) @ [0-9a-f]{7} \(fix\/a-11\)/);
  assert.strictEqual(fx.batchRefs().length, 1);
});

test('#562: no member qualifies → still declined to serial, nothing pushed', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  fx.setStatus('fix/a-11', 'in_progress null 1');
  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /no member can join/);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#562: past its ship-batch-wait window a lone member builds as a batch of one, not serial', () => {
  const fx = fixture({ yml: YML('ship-batch: 3\nship-batch-wait: 1m\n') });
  // ready an hour ago: no run row carries updatedAt here, so readiness reads the head commit's date
  process.env.GIT_COMMITTER_DATE = new Date(Date.now() - 3600_000).toISOString();
  try { member(fx, 'fix/a-11'); } finally { delete process.env.GIT_COMMITTER_DATE; }
  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.doesNotMatch(r.out, /PARTNER-WAIT|SERIAL/, r.out);
  assert.match(r.out, /building a batch of one/);
  assert.strictEqual(fx.batchRefs().length, 1);
});

test('#373: a red trunk declines the batch — the doors apply per member, never to a batch', () => {
  const fx = fixture();
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  fx.setStatus('main', 'completed failure 1');
  const r = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /a batch never passes the cure\/grant doors; each member meets them on its own/);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

/** #833: a batch in flight, then trunk's run is re-run — `stamps` is what its row then carries. */
function rerunTrunk(status, stamps) {
  const fx = fixture();
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  const ref = `ship-batch/${fx.originSha('main').slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  fx.setStatus('main', `${status} null 2`);
  fx.setStamps('main', stamps);
  return { fx, ref, r: batch(fx, MEMBERS.slice(0, 2)) };
}
const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();

for (const status of ['queued', 'in_progress']) {
  test(`#833: a ${status} re-run of a 13h-old trunk run is waited on — exit 3, the batch ref is kept`, () => {
    const { fx, ref, r } = rerunTrunk(status, { createdAt: hoursAgo(13), startedAt: hoursAgo(1 / 60) });
    assert.strictEqual(r.code, 3, r.out + r.err);
    assert.match(r.out, /trunk CI is still running/);
    assert.doesNotMatch(r.out, /WEDGED/);
    assert.deepStrictEqual(fx.batchRefs(), [ref]);
  });
}

test('#833: a trunk attempt older than the backstop, or a row with no startedAt, still reads WEDGED', () => {
  for (const stamps of [{ createdAt: hoursAgo(20), startedAt: hoursAgo(13) }, { createdAt: hoursAgo(13) }]) {
    const { fx, r } = rerunTrunk('queued', stamps);
    assert.strictEqual(r.code, 4, r.out + r.err);
    assert.match(r.out, /WEDGED \(status=queued for 13\.0h/);
    assert.deepStrictEqual(fx.batchRefs(), []);
  }
});

test('#373: --dry builds the plan locally and pushes nothing', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const r = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /→ READY: would push ship-batch\/[0-9a-f]{7} = [0-9a-f]{7} \+ 3 squash commit/);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#373: a landed batch head counts as trunk-green while trunk\'s own run is still in flight', () => {
  const fx = fixture();
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  const T = fx.originSha('main');
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 0);
  member(fx, 'fix/d-14');
  fx.setStatus('main', 'in_progress null 1');
  const r = colab(fx, ['ship', '--dry', '--json', '--branch', 'fix/d-14', '--repo', fx.work]);
  const body = JSON.parse(r.out);
  const ci = body.checks.find((c) => c.name === 'trunk CI green');
  assert.strictEqual(ci.ok, true, JSON.stringify(ci));
  assert.match(ci.detail, new RegExp(`ship-batch/${T.slice(0, 7)}@[0-9a-f]{7}: all success — same workflows as a trunk push`));
});

test('#373: the batch-ref run stands in for trunk only when the same workflows fire on both', () => {
  const fx = fixture({ ci: CI_WIRED });
  // a second workflow that fires on main but NOT on ship-batch/** — the batch never ran it
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'deploy.yml'), CI_UNWIRED);
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'ci: second workflow');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 0);
  member(fx, 'fix/d-14');
  fx.setStatus('main', 'in_progress null 1');
  const body = JSON.parse(colab(fx, ['ship', '--dry', '--json', '--branch', 'fix/d-14', '--repo', fx.work]).out);
  const ci = body.checks.find((c) => c.name === 'trunk CI green');
  assert.strictEqual(ci.ok, false);
  assert.match(ci.detail, /still running/);
});

test('#841: a batch member whose commits carry skip directives lands with none — the combined run can start', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  fx.g(fx.work, 'checkout', '-q', MEMBERS[0]);
  fs.appendFileSync(path.join(fx.work, 'wip.txt'), 'wip\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'wip: not finished (#11) [skip ci]');
  // a new file (not a follow-up, #621) and weight `feat`: the chosen commit, whose body is carried
  fs.writeFileSync(path.join(fx.work, 'done.txt'), 'done\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'feat: the finished thing (#11)', '-m', 'Saved earlier. [ci skip]', '-m', 'skip-checks: true');
  fx.g(fx.work, 'checkout', '-q', 'main');
  fx.g(fx.work, 'push', '-q', 'origin', MEMBERS[0]);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');

  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  const shas = fx.g(fx.origin, 'rev-list', '--reverse', `${T}..${ref}`).split('\n');
  assert.strictEqual(shas.length, 3);
  for (const sha of shas) {
    const msg = fx.g(fx.origin, 'log', '-1', '--format=%B', sha);
    assert.strictEqual(skipsWorkflows(msg), false, msg);
  }
  const first = fx.g(fx.origin, 'log', '-1', '--format=%B', shas[0]);
  assert.match(first, /^feat: the finished thing \(#11\)$/m, first);
  assert.match(first, /^- wip: not finished \(#11\)$/m, first);
  assert.match(first, /^- fix: fix\/a-11$/m, first);
  assert.match(first, /^Saved earlier\.$/m, first);
});

test('#841: ship refuses a --message carrying a skip directive — real, --dry and --dry --json', () => {
  const fx = fixture();
  member(fx, MEMBERS[0]);
  const T = fx.originSha('main');
  for (const message of ['fix: a [skip ci]', 'fix: a\n\nskip-checks: true']) {
    for (const extra of [[], ['--dry'], ['--dry', '--json']]) {
      const r = colab(fx, ['ship', '--branch', MEMBERS[0], '--repo', fx.work, '--message', message, ...extra]);
      assert.notStrictEqual(r.code, 0, `${message} ${extra.join(' ')}: ${r.out}`);
      assert.match(r.err, /--message carries a skip directive/, r.out + r.err);
    }
  }
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');
});

test('#373: --batch refuses flags that belong to one branch', () => {
  const fx = fixture();
  const r = colab(fx, ['ship', '--batch', 'a,b', '--branch', 'x', '--repo', fx.work]);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.err, /--batch does not combine with --branch/);
});

/** Everything a land would touch, read off disk: trunk on origin + in the checkout, batch refs, colab state. */
function snapshot(fx) {
  const st = path.join(fx.home, 'state.json');
  return {
    originMain: fx.originSha('main'), workMain: fx.g(fx.work, 'rev-parse', 'main'), refs: fx.batchRefs(),
    state: fs.existsSync(st) ? fs.readFileSync(st, 'utf8') : '',
    worktrees: fx.g(fx.work, 'worktree', 'list', '--porcelain'),
  };
}
const writesIn = (log) => log.split('\n').filter((l) => /^issue (comment|edit|close)|^label /.test(l));

test('#415: --dry on a staged batch whose combined run is green lands nothing and writes nothing', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(ref, 'completed success 1');
  const before = snapshot(fx);
  const logBefore = writesIn(ghLog(fx)).length;

  const r = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /\[DRY RUN\]/);
  assert.match(r.out, new RegExp(`→ READY: would fast-forward main ${T.slice(0, 7)} → ${fx.originSha(ref).slice(0, 7)} — ${ref.replace('/', '\\/')}, combined run 9001`));
  assert.match(r.out, /would land 3 member\(s\), one squash each: fix\/a-11, fix\/b-12, fix\/c-13/);
  assert.doesNotMatch(r.out, /Shipped batch|pushed\./);
  assert.deepStrictEqual(snapshot(fx), before, 'trunk, batch ref, claims and worktrees are untouched');
  assert.strictEqual(writesIn(ghLog(fx)).length, logBefore, 'no issue comment, edit or label write');

  // the same command without --dry still lands it — the dry run changed nothing it depends on
  const staged = fx.originSha(ref);
  const real = batch(fx);
  assert.strictEqual(real.code, 0, real.out + real.err);
  assert.strictEqual(fx.originSha('main'), staged, 'trunk is the staged batch head');
});

test('#415: --dry never deletes a batch ref — trunk-moved and red-after-rerun paths only say they would', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  // a batch of ONE: a red one after its re-run is deleted (#557: two or more split instead)
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);

  fx.setStatus(ref, 'completed failure 2');
  const red = batch(fx, ['fix/a-11'], ['--dry']);
  assert.strictEqual(red.code, 4, red.out + red.err);
  assert.match(red.out, /\[dry\] would delete origin\/ship-batch\//);
  assert.match(red.out, /would be deleted \[DRY RUN\]/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);

  fs.writeFileSync(path.join(fx.work, 'moved.txt'), 'M\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: trunk moved');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
  const moved = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(moved.code, 0, moved.out + moved.err);
  assert.match(moved.out, /trunk moved since/);
  assert.match(moved.out, /\[dry\] would delete origin\/ship-batch\//);
  assert.match(moved.out, /→ READY: would push/);
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'the stale ref is still there — dry deleted nothing');
});

test('#415: a member list that differs from the staged batch is named, never silently replaced', () => {
  const fx = fixture();
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  fx.setStatus(ref, 'completed success 1');
  member(fx, 'fix/c-13');

  const dry = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(dry.code, 0, dry.out + dry.err);
  assert.match(dry.out, new RegExp(`${ref.replace('/', '\\/')} was staged with fix\\/a-11, fix\\/b-12; this command named fix\\/a-11, fix\\/b-12, fix\\/c-13`));
  assert.match(dry.out, /NOT in the staged batch, so it does not land with it: fix\/c-13/);
  assert.strictEqual(fx.originSha('main'), T);

  const r = batch(fx, MEMBERS);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /NOT in the staged batch, so it does not land with it: fix\/c-13/);
  assert.match(r.out, /✓ Shipped batch → main .*: fix\/a-11, fix\/b-12$/m);
  assert.doesNotMatch(fx.g(fx.origin, 'log', '--format=%B', `${T}..main`), /c-13/, 'the unstaged member did not land');
});

/** #436: a pre-ship hook that exits 0 after `git add`ing allow.txt WITHOUT resolving it. */
function lyingPreShipHook(fx) {
  const dir = path.join(fx.work, '.colab', 'hooks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pre-ship'), '#!/bin/sh\nset -e\ncd "$1"\ngit add allow.txt\n', { mode: 0o755 });
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: pre-ship hook');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
}

test('#436: batch — a pre-ship hook that exits 0 but leaves conflict markers staged drops the member', () => {
  const fx = fixture({ yml: YML('ship-batch: 3\ngenerated: [allow.txt]\n') });
  lyingPreShipHook(fx);
  member(fx, 'fix/a-11', { file: 'allow.txt', content: 'a\n' });
  member(fx, 'fix/b-12');
  member(fx, 'fix/c-13', { file: 'allow.txt', content: 'c\n' });
  const r = batch(fx, MEMBERS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /✗ fix\/c-13: \.colab\/hooks\/pre-ship exited 0 but left conflict markers staged in allow\.txt:1,\d+ on the combined head — treated as a failing hook, next batch/);
  assert.doesNotMatch(r.out, /↻ fix\/c-13/);
  assert.match(r.out, /READY: would push .* 2 squash commit\(s\): fix\/a-11, fix\/b-12/);
});

test('#436: serial B0 — a pre-ship hook that exits 0 but leaves conflict markers is a failing hook; nothing pushed', () => {
  const fx = fixture({ yml: YML('generated: [allow.txt]\n') });
  lyingPreShipHook(fx);
  member(fx, 'fix/a-11', { file: 'allow.txt', content: 'a\n' });
  fs.writeFileSync(path.join(fx.work, 'allow.txt'), 'trunk\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: trunk regenerates allow.txt');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
  const T = fx.originSha('main');
  const B = fx.originSha('fix/a-11');
  // no branch run → #395's stale-base row passes (Branch CI `none`), the only way B0 meets a conflict
  fx.setStatus('fix/a-11', 'none');

  const r = colab(fx, ['ship', '--branch', 'fix/a-11', '--repo', fx.work]);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.out + r.err, /✗ B0: pre-ship hook exited 0 but left conflict markers staged in allow\.txt:1,\d+ — treated as a failing hook\. Nothing pushed\./);
  assert.strictEqual(fx.originSha('main'), T, 'trunk untouched');
  assert.strictEqual(fx.originSha('fix/a-11'), B, 'the branch was not pushed with the markers');
});

// ---- #509: a failed land push is classified before it is reported --------------------------------

/** Stage a green batch at trunk T; returns { T, ref, head }. */
function stagedGreen(fx) {
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(ref, 'completed success 1');
  return { T, ref, head: fx.originSha(ref) };
}
/** A pre-push hook in the fixture's hooksPath (installed AFTER staging, so only the land push sees it). */
function prePush(fx, body) {
  const dir = path.join(fx.root, '.nohooks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pre-push'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

test('#509: a pre-push hook refusal with an unchanged remote is reported as a refusal, with the hook output — not "trunk moved"', () => {
  const fx = fixture();
  const { T, ref } = stagedGreen(fx);
  prePush(fx, 'echo "ERR_MODULE_NOT_FOUND: cannot find package left-pad" >&2\necho "boot check: run the installer first" >&2\nexit 1');

  const r = batch(fx);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.doesNotMatch(r.out + r.err, /trunk moved/);
  assert.doesNotMatch(r.out, /Run this command again: it sees the moved trunk/);
  assert.match(r.out, /refused before it reached the remote \(a local pre-push hook\?\) — origin\/main did NOT move/);
  assert.match(r.out, /│ ERR_MODULE_NOT_FOUND: cannot find package left-pad/);
  assert.match(r.out, /│ boot check: run the installer first/);
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');
  assert.strictEqual(fx.g(fx.work, 'rev-parse', 'main'), T, 'the trunk checkout is rolled back');
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'the staged batch is kept for the retry after the fix');
});

test('#509: the remote trunk really advanced during the land push → the "trunk moved, rebuild" path, unchanged', () => {
  const fx = fixture();
  const { T } = stagedGreen(fx);
  // a racer commit on top of T, parked on origin under another name; the hook moves origin/main to it
  fx.g(fx.work, 'checkout', '-q', '-b', 'racer', T);
  fs.writeFileSync(path.join(fx.work, 'racer.txt'), 'R\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: racer');
  fx.g(fx.work, 'checkout', '-q', 'main');
  fx.g(fx.work, 'push', '-q', 'origin', 'racer');
  const R = fx.originSha('racer');
  prePush(fx, `git --git-dir="${fx.origin}" update-ref refs/heads/main ${R}\nexit 0`);

  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /⏸ ship-batch: trunk moved during land \(origin\/main [0-9a-f]{7} → [0-9a-f]{7}\)/);
  assert.match(r.out, /Run this command again: it sees the moved trunk and rebuilds the batch on it/);
  assert.strictEqual(fx.originSha('main'), R, 'the racer, not the batch');
  assert.notStrictEqual(R, T);
});

// ---- #581: a batch in flight holds the trunk lane — a serial ship waits instead of discarding it ----
const isoAgo = (min) => new Date(Date.now() - min * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const laneRow = (fx, branch) => {
  const body = JSON.parse(colab(fx, ['ship', '--dry', '--json', '--branch', branch, '--repo', fx.work]).out);
  return { body, row: body.checks.find((c) => c.name === 'no batch in flight (#581)') };
};

test('#581 oracle: a serial ship pauses while a batch run is in flight or freshly green — trunk does not move under it', () => {
  const fx = fixture();
  for (const b of MEMBERS.slice(0, 2)) member(fx, b);
  member(fx, 'fix/d-14');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  const staged = fx.originSha(ref);

  for (const status of ['in_progress null 1', `completed success 1 ${isoAgo(2)}`]) {
    fx.setStatus(ref, status);
    const s = colab(fx, ['ship', '--branch', 'fix/d-14', '--repo', fx.work]);
    assert.strictEqual(s.code, 3, `${status}: ${s.out}${s.err}`);
    assert.match(s.out, new RegExp(`BATCH-IN-FLIGHT ${ref} — `));
    assert.match(s.out, /no batch in flight \(#581\)/, 'the table row names it');
    assert.strictEqual(fx.originSha('main'), T, `${status}: trunk did not move`);
    assert.strictEqual(fx.originSha(ref), staged, `${status}: the batch is untouched`);
    assert.strictEqual(fx.originSha('fix/d-14') !== '', true);

    const { body, row } = laneRow(fx, 'fix/d-14');
    assert.strictEqual(body.ok, false, 'a coordinator reading --dry --json is told to wait');
    assert.strictEqual(row.ok, false);
    assert.strictEqual(row.class, 'self-clearing');
    assert.strictEqual(row.batchRef, ref);
  }

  // the batch lands on its next call — no rebuild, no extra CI cycle
  const land = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(land.code, 0, land.out + land.err);
  assert.doesNotMatch(land.out, /rebuilding/);
  assert.strictEqual(fx.originSha('main'), staged, 'trunk fast-forwarded to the green batch head');
  const after = laneRow(fx, 'fix/d-14').row;
  assert.strictEqual(after.ok, true, JSON.stringify(after));
  assert.match(after.detail, /no batch in flight at main@/);
});

test('#581: a just-built batch with no run yet holds; an abandoned or declined one does not', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  member(fx, 'fix/d-14');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);

  fx.setStatus(ref, 'none');
  assert.strictEqual(laneRow(fx, 'fix/d-14').row.ok, false, 'built seconds ago, its run has not appeared yet');

  fx.setStatus(ref, `completed success 1 ${isoAgo(20)}`);
  const stale = laneRow(fx, 'fix/d-14').row;
  assert.strictEqual(stale.ok, true, 'green 20m ago and never landed — abandoned, it holds nothing');
  assert.match(stale.detail, /still not landed .*abandoned/);

  fx.setStatus(ref, 'completed failure 1');
  const red = laneRow(fx, 'fix/d-14').row;
  assert.strictEqual(red.ok, true);
  assert.match(red.detail, /declined/);
});

// #794: a workflow named in ship-ignore-workflows does not verify the code (#503) — its run, even a
// queued one, must not read the batch "in flight" and hold the #581 trunk lane for hours.
const IGNORE_YML = YML('ship-batch: 3\nship-ignore-workflows: [Deploy]\n');
const ignoredRow = (headSha) => ({ headSha, status: 'in_progress', conclusion: null, attempt: 1, databaseId: 9100, workflowName: 'Deploy', createdAt: '2099-01-01T00:00:00Z' });

test('#794: an ignored workflow\'s queued run does not hold the #581 trunk lane on the serial doors', () => {
  const fx = fixture({ yml: IGNORE_YML });
  member(fx, 'fix/a-11');
  member(fx, 'fix/d-14');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
  // The batch head carries CI (green 20m ago, abandoned) AND an ignored workflow still queued.
  fx.setStatus(ref, `completed success 1 ${isoAgo(20)}`);
  fx.setExtra(ref, ignoredRow(fx.originSha(ref)));

  const { row } = laneRow(fx, 'fix/d-14');
  assert.strictEqual(row.ok, true, JSON.stringify(row));
  assert.match(row.detail, /still not landed .*abandoned/);
  assert.doesNotMatch(row.detail, /in flight/);

  // the serial door moves trunk — the ignored queued run held nothing
  const s = colab(fx, ['ship', '--branch', 'fix/d-14', '--repo', fx.work]);
  assert.strictEqual(s.code, 0, s.out + s.err);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..main`), '1');
});

test('#794: an ignored workflow\'s queued run does not keep the --batch door from landing its batch', () => {
  const fx = fixture({ yml: IGNORE_YML });
  member(fx, 'fix/a-11');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
  // CI green AND an ignored workflow queued: without the fix that queued row reads the run pending.
  const head = fx.originSha(ref);
  fx.setStatus(ref, 'completed success 1');
  fx.setExtra(ref, ignoredRow(head));

  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(fx.originSha('main'), head, 'trunk fast-forwarded to the batch head');
  assert.deepStrictEqual(fx.batchRefs(), [], 'the batch ref is deleted once it lands');
});

// #801: the batch verdict reads the same run set ci-wait counts (#503), not just #794's ignore list —
// a run OUTSIDE ship-gate-workflows, or a non-push trigger with no gate list, must not read the batch
// "in flight" and hold the #581 lane, nor keep the --batch door from landing it.
const GATE_YML = YML('ship-batch: 3\nship-gate-workflows: [CI]\n');
const extraRow = (headSha, o) => ({ headSha, attempt: 1, createdAt: '2099-01-01T00:00:00Z', ...o });

test('#801: a queued or failed run outside ship-gate-workflows holds nothing and does not keep the --batch door', () => {
  const fx = fixture({ yml: GATE_YML });
  member(fx, 'fix/a-11');
  member(fx, 'fix/d-14');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
  const head = fx.originSha(ref);
  // CI green 20m ago (abandoned) AND a non-gate workflow: queued first (issue row 1)…
  fx.setStatus(ref, `completed success 1 ${isoAgo(20)}`);
  fx.setExtra(ref, extraRow(head, { status: 'in_progress', conclusion: null, databaseId: 9200, workflowName: 'Lint', event: 'push' }));
  const queued = laneRow(fx, 'fix/d-14').row;
  assert.strictEqual(queued.ok, true, JSON.stringify(queued));
  assert.doesNotMatch(queued.detail, /in flight/);
  assert.match(queued.detail, /abandoned/);

  // …then finished failure (issue row 2): still not declined, still does not hold.
  fx.setExtra(ref, extraRow(head, { status: 'completed', conclusion: 'failure', databaseId: 9200, workflowName: 'Lint', event: 'push' }));
  const failed = laneRow(fx, 'fix/d-14').row;
  assert.strictEqual(failed.ok, true, JSON.stringify(failed));
  assert.doesNotMatch(failed.detail, /declined/);
  assert.match(failed.detail, /abandoned/);

  // the --batch door lands the green batch despite the failed non-gate run
  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(fx.originSha('main'), head, 'trunk fast-forwarded to the batch head');
});

test('#801: with no gate list declared, a non-push trigger does not read the batch in flight', () => {
  const fx = fixture(); // no ship-gate-workflows
  member(fx, 'fix/a-11');
  member(fx, 'fix/d-14');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
  const head = fx.originSha(ref);
  fx.setStatus(ref, `completed success 1 ${isoAgo(20)}`);
  fx.setExtra(ref, extraRow(head, { status: 'in_progress', conclusion: null, databaseId: 9300, workflowName: 'Nightly', event: 'workflow_dispatch' }));

  const row = laneRow(fx, 'fix/d-14').row;
  assert.strictEqual(row.ok, true, JSON.stringify(row));
  assert.doesNotMatch(row.detail, /in flight/);
  assert.match(row.detail, /abandoned/);

  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(fx.originSha('main'), head, 'trunk fast-forwarded to the batch head');
});

// #832: the member's OWN head is graded on the rows the verifying policy COUNTS — a run policy sets
// aside (its workflow named in ship-ignore-workflows, or left out of ship-gate-workflows) must not
// decline the member as "red at its own head" while a single ship of the same branch/head is READY.
// Driven through the member-selection door itself (`--dry --json` → `batch.members[]`), not prose.
// A workflow that fires on a push to ANY branch: without it a `fix/*` head whose every run is set
// aside has `canArrive` false (`none-cannot-arrive`, joinable) — the point here is `none-pending`
// (the head's only workflow showed nothing a policy counts, and a run could still arrive).
const CI_ALL_PUSH = 'name: CI\non:\n  push:\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n';

/** #832: one member whose head carries `counted` (the default CI row via setStatus; null suppresses
 *  it) beside `aside` (an extra run row the policy sets aside). Returns its `batch.members[0]` row. */
function memberHead(fx, branch, { counted = 'completed success 1', aside } = {}) {
  fx.setStatus(branch, counted === null ? 'none' : counted);
  if (aside) fx.setExtra(branch, extraRow(fx.originSha(branch), aside));
  const r = batch(fx, [branch], ['--dry', '--json']);
  return { code: r.code, member: JSON.parse(r.out).batch.members[0], out: r.out, err: r.err };
}

// `aside` run rows for the three states the issue names, all filed by the SAME workflow (its name is
// the argument — 'Deploy' is named in ship-ignore-workflows, 'Lint' is outside ship-gate-workflows).
const asideRuns = (workflowName) => ({
  failed: { status: 'completed', conclusion: 'failure', databaseId: 9101, workflowName },
  cancelled: { status: 'completed', conclusion: 'cancelled', databaseId: 9101, workflowName },
  queued: { status: 'in_progress', conclusion: null, databaseId: 9101, workflowName },
});

test('#832: an IGNORED workflow\'s failed/cancelled/queued run never decides the member — beside green it joins, beside red it declines, alone it is not joinable', () => {
  const yml = YML('ship-batch: 3\nship-ignore-workflows: [Deploy]\n');
  for (const [what, aside] of Object.entries(asideRuns('Deploy'))) {
    // beside a GREEN counted run: the ignored run is set aside, the member joins
    let fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11');
    let { code, member: m, out, err } = memberHead(fx, 'fix/a-11', { counted: 'completed success 1', aside });
    assert.strictEqual(code, 0, `${what}/green: ${out}${err}`);
    assert.strictEqual(m.eligible, true, `${what}/green: ${JSON.stringify(m)}`);
    assert.strictEqual(m.inBatch, true);
    assert.match(m.why, /own head CI: green/);

    // beside a RED counted run: the counted run decides — the member is declined at its own head
    fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11');
    ({ code, member: m, out, err } = memberHead(fx, 'fix/a-11', { counted: 'completed failure 1', aside }));
    assert.strictEqual(code, 4, `${what}/red: ${out}${err}`);
    assert.strictEqual(m.eligible, false, `${what}/red: ${JSON.stringify(m)}`);
    assert.match(m.why, /red at its own head/);

    // ALONE (no counted run at all): the set-aside run is not a green and not a red — not joinable yet
    fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11');
    ({ code, member: m, out, err } = memberHead(fx, 'fix/a-11', { counted: null, aside }));
    assert.strictEqual(code, 4, `${what}/alone: ${out}${err}`);
    assert.strictEqual(m.eligible, false, `${what}/alone: ${JSON.stringify(m)}`);
    assert.match(m.why, /none-pending/);
    assert.match(m.why, /not joinable yet/);
  }
});

test('#832: a workflow OUTSIDE ship-gate-workflows is the same — failed/cancelled/queued never decides the member', () => {
  const yml = YML('ship-batch: 3\nship-gate-workflows: [CI]\n');
  for (const [what, aside] of Object.entries(asideRuns('Lint'))) {
    let fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11');
    let { code, member: m, out, err } = memberHead(fx, 'fix/a-11', { counted: 'completed success 1', aside });
    assert.strictEqual(code, 0, `${what}/green: ${out}${err}`);
    assert.strictEqual(m.eligible, true, `${what}/green: ${JSON.stringify(m)}`);
    assert.strictEqual(m.inBatch, true);

    fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11');
    ({ code, member: m, out, err } = memberHead(fx, 'fix/a-11', { counted: 'completed failure 1', aside }));
    assert.strictEqual(code, 4, `${what}/red: ${out}${err}`);
    assert.match(m.why, /red at its own head/);

    fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11');
    ({ code, member: m, out, err } = memberHead(fx, 'fix/a-11', { counted: null, aside }));
    assert.strictEqual(code, 4, `${what}/alone: ${out}${err}`);
    assert.match(m.why, /none-pending/);
  }
});

test('#659: a green foreign batch past the lane grace is cleared and the requested batch built; inside it, still in flight', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  const staleSha = fx.originSha(ref);

  // green 5m ago: its lander may still land it — the door holds, exactly as the serial doors do
  fx.setStatus(ref, `completed success 1 ${isoAgo(5)}`);
  const held = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(held.code, 3, held.out + held.err);
  assert.match(held.out, /another batch is in flight at this base .*green 5m ago/);
  assert.strictEqual(fx.originSha(ref), staleSha, 'inside the grace the green batch is left alone');

  // green 20m ago and still at trunk's tip: its lander died after green — cleared and rebuilt
  fx.setStatus(ref, `completed success 1 ${isoAgo(20)}`);
  const r = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.doesNotMatch(r.out, /in flight at this base/);
  assert.match(r.out, /was abandoned — its combined run green 20m ago and still not landed/);
  assert.match(r.out, /BATCH-PENDING/);
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  assert.notStrictEqual(fx.originSha(ref), staleSha, 'the ref now holds the requested batch');
  const carried = fx.g(fx.origin, 'log', '--format=%s', `${T}..${ref}`);
  assert.match(carried, /b-12/);
  assert.match(carried, /c-13/);
  assert.doesNotMatch(carried, /a-11/);
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');
});

test('#742 oracle: two landers at one base — the one whose create-only push loses waits on the winner, never replaces it', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  member(fx, 'fix/b-12');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  // The rival: another lander's real batch of fix/b-12 at this base, taken off the remote again so
  // it can land between this lander's read of the remote and its own push — the pre-push hook runs
  // after the refs were advertised, so this push still believes the ref is absent.
  assert.strictEqual(batch(fx, ['fix/b-12']).code, 3);
  const rival = fx.originSha(ref);
  fx.g(fx.origin, 'update-ref', '-d', `refs/heads/${ref}`);
  fx.setStatus(ref, 'in_progress x 1');
  prePush(fx, `git --git-dir="${fx.origin}" rev-parse --verify -q refs/heads/${ref} >/dev/null || git --git-dir="${fx.origin}" update-ref refs/heads/${ref} ${rival}`);
  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /another lander took the turn at this base/);
  assert.doesNotMatch(r.out, /BATCH-PENDING/);
  assert.strictEqual(fx.originSha(ref), rival, "the winner's ref is untouched — no lander replaces another's");
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');
  // the next call reads the winner's batch and waits on it as in flight
  fs.unlinkSync(path.join(fx.root, '.nohooks', 'pre-push'));
  const again = batch(fx, ['fix/a-11']);
  assert.strictEqual(again.code, 3, again.out + again.err);
  assert.match(again.out, /another batch is in flight at this base/);
  assert.strictEqual(fx.originSha(ref), rival);
});

test('#742: a foreign batch whose combined run never started is cleared past the grace from its build; inside it, waited on', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  // built 20 minutes ago (the build commits the head, so its commit time is the build time)
  const old = new Date(Date.now() - 20 * 60000).toISOString();
  assert.strictEqual(batch(fx, MEMBERS, [], { GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old }).code, 3);
  const staleSha = fx.originSha(ref);
  fx.setStatus(ref, 'none');
  const r = batch(fx, ['fix/b-12', 'fix/c-13']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.doesNotMatch(r.out, /in flight at this base/);
  assert.match(r.out, /was abandoned — no combined run 20m after it was built .*abandoned/);
  assert.match(r.out, /BATCH-PENDING/);
  assert.notStrictEqual(fx.originSha(ref), staleSha, 'the ref now holds the requested batch');
  const carried = fx.g(fx.origin, 'log', '--format=%s', `${T}..${ref}`);
  assert.match(carried, /b-12/);
  assert.doesNotMatch(carried, /a-11/);
  assert.strictEqual(fx.originSha('main'), T, 'nothing landed');

  // a run-less batch built moments ago is in flight: the other lander waits
  const fresh = batch(fx, ['fix/a-11']);
  assert.strictEqual(fresh.code, 3, fresh.out + fresh.err);
  assert.match(fresh.out, /another batch is in flight at this base .*its combined run has not appeared yet/);
  assert.match(fx.g(fx.origin, 'log', '--format=%s', `${T}..${ref}`), /b-12/, 'left alone inside the grace');
});

test('#581: inert where ship-batch is not enabled — no row, and no batch ref is even read', () => {
  const fx = fixture({ yml: YML('') });
  member(fx, 'fix/d-14');
  const { row } = laneRow(fx, 'fix/d-14');
  assert.strictEqual(row, undefined);
  assert.doesNotMatch(ghLog(fx), /--branch ship-batch\//);
});

test('#584: a batch member with an open CI PR — the PR is closed once the batch lands; a non-member PR is untouched', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  const prDir = path.join(fx.root, 'prs');
  fs.mkdirSync(prDir, { recursive: true });
  const tip = fx.g(fx.work, 'rev-parse', 'fix/a-11');
  fs.writeFileSync(path.join(prDir, 'fix_a-11.json'), JSON.stringify([{ number: 601, url: 'u', headRefOid: tip, headRefName: 'fix/a-11' }]));
  fs.writeFileSync(path.join(prDir, 'fix_other-99.json'), JSON.stringify([{ number: 602, url: 'u', headRefOid: tip, headRefName: 'fix/other-99' }]));
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx, ['fix/a-11']).code, 3);
  fx.setStatus(ref, 'completed success 1');
  const r = batch(fx, ['fix/a-11']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const log = ghLog(fx);
  const close = log.split('\n').find((l) => l.startsWith('pr close 601 '));
  assert.ok(close, log);
  assert.match(close, /#11/);
  assert.doesNotMatch(log, /pr close 602/);
});

// ---- #605: --onto builds a batch on an in-flight batch's head — a speculative chain that lands in order ----
const onto = (fx, list, parentRef, extra = []) => batch(fx, list, ['--onto', parentRef, ...extra]);

/** A root batch P of a,b at trunk's tip and a chained batch C of c on P's head — both pushed, runs set by the caller. */
function chain(fx, { pStatus = 'in_progress null 1', cStatus = 'in_progress null 1' } = {}) {
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const P = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(P, pStatus);
  const rp = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(rp.code, 3, rp.out + rp.err);
  const pHead = fx.originSha(P);
  const C = `ship-batch/${pHead.slice(0, 7)}`;
  fx.setStatus(C, cStatus);
  const rc = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(rc.code, 3, rc.out + rc.err);
  assert.match(rc.out, new RegExp(`onto ${P}@${pHead.slice(0, 7)} \\(depth 2, lands after it\\)`));
  assert.match(rc.out, new RegExp(`pushed ${C} = ${pHead.slice(0, 7)} \\+ 1 commit\\(s\\).*chained onto ${P}`));
  return { T, P, pHead, C, cHead: fx.originSha(C) };
}

test('#605 oracle: a two-deep chain, both green, lands parent then child — the child is never rebuilt or re-run', () => {
  const fx = fixture();
  const { T, P, pHead, C, cHead } = chain(fx);
  assert.deepStrictEqual(fx.batchRefs().sort(), [P, C].sort());
  assert.strictEqual(fx.g(fx.origin, 'rev-parse', `${cHead}^`), pHead, 'the child sits on the parent head');
  assert.match(fx.g(fx.origin, 'log', '-1', '--format=%B', cHead), new RegExp(`^Ship-Batch: ${C} fix/c-13@`, 'm'));

  // the parent's own call does not sweep its rooted child
  const pWait = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(pWait.code, 3, pWait.out + pWait.err);
  assert.deepStrictEqual(fx.batchRefs().sort(), [P, C].sort(), 'a chained ref rooted at trunk tip is kept');

  fx.setStatus(P, 'completed success 1');
  fx.setStatus(C, 'completed success 1');
  // the child is green first — it waits for its parent, it never lands out of order
  const early = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(early.code, 3, early.out + early.err);
  assert.match(early.out, new RegExp(`BATCH-CHAINED ${C}@`));
  assert.strictEqual(fx.originSha('main'), T, 'trunk does not move for a child whose parent has not landed');

  const pLand = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(pLand.code, 0, pLand.out + pLand.err);
  assert.strictEqual(fx.originSha('main'), pHead);
  assert.deepStrictEqual(fx.batchRefs(), [C], 'the parent ref is gone once it lands; the child is now the root');

  const cLand = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(cLand.code, 0, cLand.out + cLand.err);
  assert.doesNotMatch(cLand.out, /rebuilding|BATCH-PENDING/, 'no second build, no second run');
  assert.strictEqual(fx.originSha('main'), cHead, 'trunk fast-forwarded to the child head that was tested');
  assert.deepStrictEqual(fx.batchRefs(), []);
  assert.doesNotMatch(ghLog(fx), /run cancel/);
});

test('#605: the child lands the same way when its lander drops --onto after the parent landed', () => {
  const fx = fixture();
  const { pHead, cHead } = chain(fx, { pStatus: 'completed success 1', cStatus: 'completed success 1' });
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 0);
  assert.strictEqual(fx.originSha('main'), pHead);
  const r = batch(fx, ['fix/c-13']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(fx.originSha('main'), cHead);
});

test('#605: parent red → the child is deleted and declined; the parent stays for its own re-run or split', () => {
  const fx = fixture();
  const { T, P, C } = chain(fx);
  fx.setStatus(P, 'completed failure 1');
  const r = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, new RegExp(`${P} is red .*${C} built on it cannot land in order`));
  assert.match(r.out, /→ SERIAL: colab ship --branch fix\/c-13/);
  assert.deepStrictEqual(fx.batchRefs(), [P], 'only the child is deleted');
  assert.strictEqual(fx.originSha('main'), T);
});

test('#605: trunk moved by a serial door → the whole chain is deleted, the child\'s live run cancelled', () => {
  const fx = fixture();
  member(fx, 'fix/d-14');
  const { P, C } = chain(fx, { pStatus: `completed success 1 ${isoAgo(20)}`, cStatus: `completed success 1 ${isoAgo(20)}` });
  // both abandoned past the grace → the lane is free, and a serial ship moves trunk
  const s = colab(fx, ['ship', '--branch', 'fix/d-14', '--repo', fx.work]);
  assert.strictEqual(s.code, 0, s.out + s.err);
  const moved = fx.originSha('main');
  fx.setStatus(C, 'in_progress null 1');
  const r = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, new RegExp(`trunk moved since ${P} was built`));
  assert.match(r.out, new RegExp(`${C} is not rooted at main's tip`));
  assert.match(ghLog(fx), /run cancel 9001/, 'the orphaned child\'s in-flight run is cancelled');
  assert.deepStrictEqual(fx.batchRefs(), [], 'the whole chain is gone');
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
});

test('#605: --onto is refused for a ref with no run, a malformed ref, or without --batch; a missing ref declines', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const P = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(P, 'none');
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);

  const noRun = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(noRun.code, 1, noRun.out + noRun.err);
  assert.match(noRun.err, /no combined run in flight or green/);
  assert.deepStrictEqual(fx.batchRefs(), [P], 'nothing pushed');

  const bad = onto(fx, ['fix/c-13'], 'feat/x');
  assert.strictEqual(bad.code, 1);
  assert.match(bad.err, /not a batch ref/);
  const alone = colab(fx, ['ship', '--branch', 'fix/c-13', '--onto', P, '--repo', fx.work]);
  assert.strictEqual(alone.code, 1);
  assert.match(alone.err, /--onto applies to --batch only/);

  const missing = onto(fx, ['fix/c-13'], 'ship-batch/0abcdef');
  assert.strictEqual(missing.code, 4, missing.out + missing.err);
  assert.match(missing.out, /no such batch ref/);
  assert.deepStrictEqual(fx.batchRefs(), [P]);
});

test('#605: a member already in the parent does not join the child; a chain deeper than 3 is refused', () => {
  const fx = fixture();
  member(fx, 'fix/d-14');
  member(fx, 'fix/e-15');
  const { C } = chain(fx);
  const dup = onto(fx, ['fix/a-11', 'fix/d-14'], C);
  assert.strictEqual(dup.code, 3, dup.out + dup.err);
  assert.match(dup.out, /fix\/a-11 +already in ship-batch\//);
  const D = `ship-batch/${fx.originSha(C).slice(0, 7)}`;
  const dHead = fx.originSha(D);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${fx.originSha(C)}..${dHead}`), '1', 'only fix/d-14 joined');
  fx.setStatus(D, 'in_progress null 1');
  const deep = onto(fx, ['fix/e-15'], D);
  assert.strictEqual(deep.code, 1, deep.out + deep.err);
  assert.match(deep.err, /at most 3 batches/);
});

test('#605: a serial land pauses while any batch of a chain rooted at trunk\'s tip is in flight', () => {
  const fx = fixture();
  member(fx, 'fix/d-14');
  const { T, C } = chain(fx, { pStatus: `completed success 1 ${isoAgo(20)}`, cStatus: 'in_progress null 1' });
  const s = colab(fx, ['ship', '--branch', 'fix/d-14', '--repo', fx.work]);
  assert.strictEqual(s.code, 3, s.out + s.err);
  assert.match(s.out, new RegExp(`BATCH-IN-FLIGHT ${C} — `), 'the chained child holds the lane though its root is abandoned');
  assert.strictEqual(fx.originSha('main'), T);
  const { row } = laneRow(fx, 'fix/d-14');
  assert.strictEqual(row.ok, false);
  assert.strictEqual(row.class, 'self-clearing');
  assert.strictEqual(row.batchRef, C);
});

test('#605: --dry --json carries ref, parentRef, rootSha and member rows; prose stays off stdout', () => {
  const fx = fixture();
  for (const b of MEMBERS) member(fx, b);
  const T = fx.originSha('main');
  const P = `ship-batch/${T.slice(0, 7)}`;
  const root = batch(fx, MEMBERS.slice(0, 2), ['--dry', '--json']);
  assert.strictEqual(root.code, 0, root.out + root.err);
  const rb = JSON.parse(root.out).batch;
  assert.strictEqual(rb.ref, P);
  assert.strictEqual(rb.parentRef, null);
  assert.strictEqual(rb.rootSha, T);
  assert.strictEqual(rb.step, 'build');
  assert.strictEqual(rb.exit, 0);
  assert.deepStrictEqual(rb.members.map((m) => [m.branch, m.inBatch]), [['fix/a-11', true], ['fix/b-12', true]]);
  assert.deepStrictEqual(fx.batchRefs(), [], '--dry pushed nothing');

  fx.setStatus(P, 'in_progress null 1');
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  const pHead = fx.originSha(P);
  const child = onto(fx, ['fix/c-13'], P, ['--dry', '--json']);
  assert.strictEqual(child.code, 0, child.out + child.err);
  const cb = JSON.parse(child.out).batch;
  assert.strictEqual(cb.ref, `ship-batch/${pHead.slice(0, 7)}`);
  assert.strictEqual(cb.parentRef, P);
  assert.strictEqual(cb.rootSha, T);
  assert.strictEqual(cb.base, pHead);
  assert.strictEqual(cb.depth, 2);
  assert.deepStrictEqual(cb.members.map((m) => [m.branch, m.eligible, m.inBatch]), [['fix/c-13', true, true]]);

  const refused = onto(fx, ['fix/c-13'], 'ship-batch/0abcdef', ['--dry', '--json']);
  assert.strictEqual(refused.code, 4);
  assert.strictEqual(JSON.parse(refused.out).batch.step, 'chained-decline');
  const noDry = batch(fx, ['fix/c-13'], ['--json']);
  assert.strictEqual(noDry.code, 1, '--json still needs --dry');
});

test('#605: colab ship --help documents --onto beside "One batch per base"', () => {
  const fx = fixture();
  const h = colab(fx, ['ship', '--help']).out;
  const at = h.indexOf('One batch per base');
  assert.ok(at > 0);
  assert.match(h.slice(at, at + 2500), /--onto ship-batch\/<sha7>/);
});

// ---- #830: keep a tested batch when trunk gained ONLY docs since its base ----
// The keep rule is OFF when `ci-docs-skip: off` (the fixture default). These fixtures leave it at its
// default (on), so a docs-only gain can be kept — and their members write CODE (.js), not docs, so each
// still lands through auto-trunk with a real combined run.
const YML_KEEP = (extra = 'ship-batch: 3\n') => `tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n${extra}`;
const codeMember = (fx, b) => member(fx, b, { file: `${b.replace(/\W/g, '_')}.js`, content: `// ${b}\n` });
/** Move trunk by a docs-only commit (the fixture's `work` checkout is on `main`), returning the new tip. */
function trunkGainsDocs(fx, file = 'NOTES.md', body = 'notes\n') {
  fs.writeFileSync(path.join(fx.work, file), body);
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', `docs: ${file}`);
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
  return fx.originSha('main');
}
/** A member that writes several files in one commit (to make its change not-docs-only while touching a doc). */
function memberWith(fx, branch, files) {
  const num = branch.match(/-(\d+)$/)[1];
  fx.g(fx.work, 'checkout', '-q', '-b', branch, 'main');
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(fx.work, f), c);
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', `fix: ${branch}`);
  fx.g(fx.work, 'checkout', '-q', 'main');
  const cl = colab(fx, ['claim', num, '--branch', branch, '--repo', fx.work]);
  assert.strictEqual(cl.code, 0, cl.out + cl.err);
  fx.g(fx.work, 'push', '-q', 'origin', branch);
}

test('#830: trunk gains ONLY docs after the batch → kept and merged, not rebuilt', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx).code, 3);
  const tested = fx.originSha(ref);
  fx.setStatus(ref, 'completed success 1');

  const moved = trunkGainsDocs(fx);
  assert.notStrictEqual(moved, T);
  const r = batch(fx);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /trunk gained only docs/);
  assert.match(r.out, /merged — kept, trunk had gained only docs/);
  const parents = fx.g(fx.origin, 'rev-list', '--parents', '-n', '1', 'main').split(' ');
  assert.strictEqual(parents.length, 3, 'a merge commit, not a fast-forward');
  assert.ok(parents.includes(tested), 'the tested head is a parent of the landing');
  assert.ok(parents.includes(moved), 'the moved trunk tip is a parent of the landing');
  assert.deepStrictEqual(fx.batchRefs(), [], 'the ref is deleted once it lands');
  // the evidence names the tested commit AND the docs trunk gained after it
  assert.match(ghLog(fx), /kept, not rebuilt \(#830\)/);
  assert.match(ghLog(fx), /gained only docs \(NOTES\.md\)/);
});

test('#830: trunk gains a CODE path → the batch is rebuilt, as before', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(ref, 'completed success 1');

  fs.writeFileSync(path.join(fx.work, 'app.js'), 'x\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'feat: app');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
  const moved = fx.originSha('main');
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /trunk moved since .* rebuilding/);
  assert.match(r.out, /BATCH-PENDING/);
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
  assert.deepStrictEqual(fx.batchRefs(), [`ship-batch/${moved.slice(0, 7)}`], 'rebuilt at the new tip');
});

test('#830: trunk gains a ci-docs-skip path → rebuilt (the suite reads it)', () => {
  const fx = fixture({ yml: YML_KEEP('ship-batch: 3\nci-docs-skip: [SPEC.md]\n') });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(ref, 'completed success 1');

  const moved = trunkGainsDocs(fx, 'SPEC.md', 'spec\n');
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /trunk moved since .* rebuilding/);
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
});

test('#830: trunk gains a docs path the batch also changes → the conflict rebuilds', () => {
  const fx = fixture({ yml: YML_KEEP() });
  memberWith(fx, 'fix/a-11', { 'a.js': '// a\n', 'README.md': 'member\n' });
  member(fx, 'fix/b-12', { file: 'b.js', content: '// b\n' });
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx, ['fix/a-11', 'fix/b-12']).code, 3);
  fx.setStatus(ref, 'completed success 1');

  const moved = trunkGainsDocs(fx, 'README.md', 'trunk\n');
  const r = batch(fx, ['fix/a-11', 'fix/b-12']);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /conflict\(s\)/);
  assert.match(r.out, /rebuilding/);
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
});

test('#830: a kept batch whose combined run is still in flight WAITS — the ref is not deleted', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx).code, 3);
  const tested = fx.originSha(ref);

  trunkGainsDocs(fx);
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /still in flight — keeping it and waiting/);
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'the ref is kept while its run is in flight');
  assert.strictEqual(fx.originSha(ref), tested, 'the ref is untouched');
  assert.doesNotMatch(ghLog(fx), /run cancel/);
});

test('#830: a chain ROOT is kept too — the child waits on it, neither is deleted', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const P = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(P, 'in_progress null 1');
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  const pHead = fx.originSha(P);
  const C = `ship-batch/${pHead.slice(0, 7)}`;
  fx.setStatus(C, 'in_progress null 1');
  assert.strictEqual(onto(fx, ['fix/c-13'], P).code, 3);
  fx.setStatus(P, 'completed success 1');
  fx.setStatus(C, 'completed success 1');

  const moved = trunkGainsDocs(fx);
  const r = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /trunk gained only docs/);
  assert.match(r.out, new RegExp(`BATCH-CHAINED ${C}@`));
  assert.match(r.out, /is chained on .* which is kept/);
  assert.deepStrictEqual(fx.batchRefs().sort(), [P, C].sort(), 'both the kept root and its child stay');
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');

  // #830 finding 3: the root's lander lands it by MERGE; then the child's OWN --onto call must find
  // its kept ref and resume it — not decline with "no such batch ref on origin".
  const landRoot = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(landRoot.code, 0, landRoot.out + landRoot.err);
  assert.deepStrictEqual(fx.batchRefs(), [C], 'the root landed; the child stays for its own call');
  const landChild = onto(fx, ['fix/c-13'], P);
  assert.strictEqual(landChild.code, 0, landChild.out + landChild.err);
  assert.match(landChild.out, /merged — kept/);
  assert.deepStrictEqual(fx.batchRefs(), [], 'the child landed on its existing run — no rebuild, no second run');
});

test('#830/#742: a keep candidate whose combined run NEVER appeared is cleared past the grace → rebuilt', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  // built 20 minutes ago (the build commits the head, so its commit time is the build time)
  const old = new Date(Date.now() - 20 * 60000).toISOString();
  assert.strictEqual(batch(fx, MEMBERS, [], { GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old }).code, 3);
  fx.setStatus(ref, 'none');
  const moved = trunkGainsDocs(fx);
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /trunk moved since .* rebuilding/);
  assert.doesNotMatch(r.out, /still in flight/);
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
  assert.deepStrictEqual(fx.batchRefs(), [`ship-batch/${moved.slice(0, 7)}`], 'rebuilt at the new tip');
});

test('#830: a keep candidate with no run yet, INSIDE the grace, waits — and is not called "in flight"', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  assert.strictEqual(batch(fx).code, 3);
  const tested = fx.originSha(ref);
  fx.setStatus(ref, 'none');
  const moved = trunkGainsDocs(fx);
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /no combined run has appeared/);
  assert.doesNotMatch(r.out, /still in flight/);
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'kept while its (absent) run is inside the grace');
  assert.strictEqual(fx.originSha(ref), tested, 'untouched');
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
});

test('#830 finding 2: a root that WAITS keeps its chained child — neither deleted, no run cancelled', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const P = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(P, 'in_progress null 1');
  assert.strictEqual(batch(fx, MEMBERS.slice(0, 2)).code, 3);
  const pHead = fx.originSha(P);
  const C = `ship-batch/${pHead.slice(0, 7)}`;
  fx.setStatus(C, 'in_progress null 1');
  assert.strictEqual(onto(fx, ['fix/c-13'], P).code, 3);

  const moved = trunkGainsDocs(fx);
  const r = batch(fx, MEMBERS.slice(0, 2));
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /still in flight — keeping it and waiting/);
  assert.match(r.out, /is chained on .* which is kept and waiting/);
  assert.deepStrictEqual(fx.batchRefs().sort(), [P, C].sort(), 'both refs stay');
  assert.doesNotMatch(ghLog(fx), /run cancel/);
  assert.strictEqual(fx.originSha('main'), moved, 'nothing landed');
});

test('#830 finding 4: a code commit reaching trunk between the read and the merge → nothing lands', () => {
  const fx = fixture({ yml: YML_KEEP() });
  for (const b of MEMBERS) codeMember(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx).code, 3);
  fx.setStatus(ref, 'completed success 1');

  trunkGainsDocs(fx); // a docs-only gain → the batch is a keep candidate
  fs.writeFileSync(path.join(fx.markerDir, 'move'), ''); // the next ship-batch run-list call moves trunk
  const r = batch(fx);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /moved to .* after the batch was tested/);
  assert.match(r.out, /Re-run this command once/);
  assert.doesNotMatch(r.out, /merged — kept/);
  // the code commit the stub pushed IS trunk's tip, but the tested batch was never merged onto it
  assert.strictEqual(fx.g(fx.origin, 'log', '-1', '--format=%s', 'main'), 'feat: mid-command code commit');
  assert.deepStrictEqual(fx.batchRefs(), [ref], 'the batch ref stays — nothing landed');
});

// #834: a DOCS-ONLY member is also judged by the report's docs-only row, which must read the same
// counted rows the member class does. `failed` is the case that declined it; `cancelled` is the
// issue's own wording (the row never refused a cancel, and must go on not refusing one).
test('#834: a docs-only member whose ignored run failed or was cancelled at its head joins the batch', () => {
  const yml = YML('ship-batch: 3\nship-ignore-workflows: [Deploy]\n').replace('ci-docs-skip: off\n', '');
  for (const what of ['failed', 'cancelled']) {
    const fx = fixture({ yml, ci: CI_ALL_PUSH });
    member(fx, 'fix/a-11', { file: 'guide.md' });
    const { code, member: m, out, err } = memberHead(fx, 'fix/a-11', { aside: asideRuns('Deploy')[what] });
    const single = JSON.parse(colab(fx, ['ship', '--branch', 'fix/a-11', '--repo', fx.work, '--dry', '--json']).out);
    assert.ok(single.checks.some((c) => c.name === 'branch CI (docs-only, #606)'), 'the fixture member must be docs-only');
    assert.strictEqual(code, 0, `${what}: ${out}${err}`);
    assert.strictEqual(m.eligible, true, `${what}: ${JSON.stringify(m)}`);
    assert.strictEqual(m.inBatch, true);
  }
});

// =================================================================================================
// #864 — a member names the issues it only references: `<branch>#refs=12+13`
// =================================================================================================

const liveClaims = (fx) => Object.keys(JSON.parse(fs.readFileSync(path.join(fx.home, 'state.json'), 'utf8')).claims || {});
const messages = (fx, range) => fx.g(fx.origin, 'log', '--format=%B%x00', range).split('\0').map((b) => b.trim()).filter(Boolean);
const AB = ['fix/a-11', 'fix/b-12'];
const AB_REFS = ['fix/a-11#refs=11', 'fix/b-12'];

test('#864: a member with a referenced issue — one combined run, both land, it stays open and unclaimed', () => {
  const fx = fixture();
  for (const b of AB) member(fx, b);
  const T = fx.originSha('main');

  const r1 = batch(fx, AB_REFS);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  assert.strictEqual(fx.batchRefs().length, 1, 'one combined run');
  const head = fx.originSha(fx.batchRefs()[0]);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '2');

  // a later call with the same list lands the staged batch — no rebuild
  const r2 = batch(fx, AB_REFS);
  assert.strictEqual(r2.code, 0, r2.out + r2.err);
  assert.strictEqual(fx.originSha('main'), head, 'the staged head landed, not a new one');

  const [b12, a11] = messages(fx, `${T}..main`);
  assert.match(a11, /^Refs #11$/m);
  assert.doesNotMatch(a11, /Closes #11/);
  assert.match(b12, /^Closes #12$/m);
  const log = ghLog(fx);
  assert.match(log, /issue comment 11 --body 🔖 Referenced by colab ship \(kept open[^\n]*combined run 9001/);
  assert.match(log, /issue comment 12 --body 🚢 Shipped to main/);
  assert.deepStrictEqual(liveClaims(fx), [], 'both claims released');
});

test('#864: a call with a different refs for a member does not land the old commit', () => {
  for (const [first, second, want, not] of [
    [AB_REFS, AB, /^Closes #11$/m, /Refs #11/],
    [AB, AB_REFS, /^Refs #11$/m, /Closes #11/],
  ]) {
    const fx = fixture();
    for (const b of AB) member(fx, b);
    const T = fx.originSha('main');
    assert.strictEqual(batch(fx, first).code, 3);
    const ref = fx.batchRefs()[0];
    const old = fx.originSha(ref);

    const r = batch(fx, second);
    assert.strictEqual(r.code, 3, r.out + r.err);
    assert.strictEqual(fx.originSha('main'), T, 'nothing landed');
    assert.notStrictEqual(fx.originSha(ref), old, 'rebuilt');
    assert.match(r.out, /different #refs/);
    const a11 = messages(fx, `${T}..${fx.originSha(ref)}`)[1];
    assert.match(a11, want);
    assert.doesNotMatch(a11, not);
  }
});

test('#864: a referenced issue the member does not carry refuses that member only', () => {
  const fx = fixture();
  for (const b of AB) member(fx, b);
  const r = batch(fx, ['fix/a-11#refs=12+99', 'fix/b-12'], ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /fix\/a-11\s+#refs names #12 #99, which this branch does not carry/);
  assert.match(r.out, /→ READY: would push ship-batch\/\S+ = \S+ \+ 1 squash commit\(s\): fix\/b-12/);
});

test('#864: a commit body that closes a referenced issue refuses that member only', () => {
  const fx = fixture();
  member(fx, 'fix/a-11', { body: 'Closes #11' });
  member(fx, 'fix/b-12');
  const r = batch(fx, AB_REFS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /fix\/a-11\s+its own ship preconditions fail \(no inherited closing keyword against --refs\) — "Closes #11"/);
  assert.match(r.out, /\+ 1 squash commit\(s\): fix\/b-12/);
});

test('#864: another member\'s commit closing a referenced issue drops that other member', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  member(fx, 'fix/b-12', { body: 'This also fixes #11.' });
  const r = batch(fx, AB_REFS, ['--dry']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  assert.match(r.out, /✗ fix\/b-12: its message would close #11, which another member keeps open with #refs/);
  assert.match(r.out, /\+ 1 squash commit\(s\): fix\/a-11/);
});

test('#864: the printed serial and split commands keep the refs, so copying them never closes the issue', () => {
  const fx = fixture();
  for (const b of AB) member(fx, b);
  assert.strictEqual(batch(fx, ['fix/a-11#refs=11']).code, 3);
  const ref = fx.batchRefs()[0];
  fx.setStatus(ref, 'completed failure 1');
  const one = batch(fx, ['fix/a-11#refs=11']);
  assert.strictEqual(one.code, 4, one.out + one.err);
  assert.match(one.out, /→ SERIAL: colab ship --branch fix\/a-11 --refs 11$/m);

  fx.setStatus(ref, 'completed failure 2');
  batch(fx, ['fix/a-11#refs=11']); // the ref goes
  fx.setStatus(ref, 'in_progress null 1');
  assert.strictEqual(batch(fx, AB_REFS).code, 3);
  fx.setStatus(ref, 'completed failure 1');
  const two = batch(fx, AB_REFS);
  assert.strictEqual(two.code, 4, two.out + two.err);
  assert.match(two.out, /colab ship --batch fix\/a-11#refs=11,fix\/b-12 --split/);
});

test('#864: a global --refs with --batch names the member form; a mistyped one is refused whole', () => {
  const fx = fixture();
  const g1 = colab(fx, ['ship', '--batch', 'fix/a-11', '--refs', '11', '--repo', fx.work]);
  assert.notStrictEqual(g1.code, 0);
  assert.match(g1.err, /--batch does not combine with --refs[^\n]*<branch>#refs=/);
  const g2 = batch(fx, ['fix/a-11#refs=11', '12']); // `--batch a#refs=11,12`
  assert.notStrictEqual(g2.code, 0);
  assert.match(g2.err, /joined with \+/);
});

test('#864: colab ship --help describes the member form', () => {
  const fx = fixture();
  const r = colab(fx, ['ship', '--help']);
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /<branch>#refs=12\+13/);
});

// =================================================================================================
// #875 — a branch editing .github/workflows/** lands alone, with no check lost
// =================================================================================================

function deleteMember(fx, branch, file) {
  const num = branch.match(/-(\d+)$/)[1];
  fx.g(fx.work, 'checkout', '-q', '-b', branch, 'main');
  fs.rmSync(path.join(fx.work, file));
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', `fix: ${branch}`);
  fx.g(fx.work, 'checkout', '-q', 'main');
  const c = colab(fx, ['claim', num, '--branch', branch, '--repo', fx.work]);
  assert.strictEqual(c.code, 0, c.out + c.err);
  fx.g(fx.work, 'push', '-q', 'origin', branch);
}

function addTrunkFile(fx, file, content) {
  fs.mkdirSync(path.dirname(path.join(fx.work, file)), { recursive: true });
  fs.writeFileSync(path.join(fx.work, file), content);
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', `chore: add ${file}`);
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
}

test('#875: a workflow-editing branch behind trunk lands as a batch of one, one combined run, no merge into it', () => {
  const fx = fixture();
  const wf = 'fix/wf-31';
  member(fx, wf, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# edited\n` });
  const W = fx.originSha(wf);
  addTrunkFile(fx, 'trunk.txt', 'trunk moved\n');
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');

  const r = batch(fx, [wf]);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /BATCH-PENDING/);
  assert.strictEqual(fx.originSha('main'), T, 'nothing lands before the combined run is green');
  assert.deepStrictEqual(fx.batchRefs(), [ref]);
  const head = fx.originSha(ref);
  assert.strictEqual(fx.g(fx.origin, 'rev-parse', `${head}^`), T, 'one commit on trunk: no merge commit');
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '1');
  assert.strictEqual(fx.originSha(wf), W, 'trunk was not merged into the branch');
  assert.throws(() => fx.g(fx.origin, 'merge-base', '--is-ancestor', T, wf), 'the branch stays behind trunk');

  // #875 point 4: a staged member row carries the real aloneOnly value in --dry --json
  const jr = batch(fx, [wf], ['--dry', '--json']);
  const J = JSON.parse(jr.out).batch;
  assert.strictEqual(J.members.length, 1);
  assert.strictEqual(J.members[0].aloneOnly, true);
  assert.strictEqual(J.members[0].inBatch, true);

  fx.setStatus(ref, 'completed success 1');
  const r2 = batch(fx, [wf]);
  assert.strictEqual(r2.code, 0, r2.out + r2.err);
  assert.match(ghLog(fx), new RegExp(`landed in a batch of 1 — combined run 9001 at ${ref}`));
  assert.strictEqual(fx.originSha('main'), head, 'trunk fast-forwards to the single-member combined head');
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#875: a workflow-editing branch in a list of two is left out with "name it alone", the other builds', () => {
  const fx = fixture();
  const wf = 'fix/wf-32';
  const b = 'fix/b-33';
  member(fx, wf, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# edited\n` });
  member(fx, b);
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');

  const r = batch(fx, [wf, b]);
  assert.strictEqual(r.code, 3, r.out + r.err);
  assert.match(r.out, /name it alone: colab ship --batch fix\/wf-32/);
  const head = fx.originSha(ref);
  assert.strictEqual(fx.g(fx.origin, 'rev-list', '--count', `${T}..${head}`), '1', 'only the ordinary member built');
  const msg = fx.g(fx.origin, 'log', '-1', '--format=%B', head);
  assert.match(msg, /^Ship-Batch: ship-batch\/\w+ fix\/b-33@/m);
  assert.doesNotMatch(msg, /fix\/wf-32@/);
});

test('#875: a list of two workflow-editing branches declines with "name it alone" and builds nothing', () => {
  const fx = fixture();
  const wf = 'fix/wf-34';
  const wf2 = 'fix/wf-35';
  member(fx, wf, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# one\n` });
  member(fx, wf2, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# two\n` });
  const r = batch(fx, [wf, wf2]);
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /✗ ship-batch: .*name it alone: colab ship --batch fix\/wf-34 · colab ship --batch fix\/wf-35/);
  assert.deepStrictEqual(fx.batchRefs(), []);
});

test('#875: an edit removing the ship-batch/** trigger, or deleting a workflow firing on trunk, declines with nothing pushed', () => {
  for (const kind of ['trigger', 'delete']) {
    const fx = fixture();
    let branch;
    if (kind === 'trigger') {
      branch = 'fix/wf-36';
      member(fx, branch, { file: '.github/workflows/ci.yml', content: CI_UNWIRED });
    } else {
      addTrunkFile(fx, '.github/workflows/deploy.yml', "name: Deploy\non:\n  push:\n    branches: [main, 'ship-batch/**']\njobs:\n  d:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n");
      branch = 'fix/wf-37';
      deleteMember(fx, branch, '.github/workflows/deploy.yml');
    }
    const T = fx.originSha('main');
    for (const extra of [['--dry'], []]) {
      const r = batch(fx, [branch], extra);
      assert.strictEqual(r.code, 4, `${kind}${extra.join('')}: ${r.out}${r.err}`);
      assert.match(r.out, kind === 'trigger' ? /removes ci\.yml from a push to ship-batch\/\*\*/ : /removes deploy\.yml from a push to ship-batch\/\*\*/);
      assert.match(r.out, /nothing pushed/);
      assert.deepStrictEqual(fx.batchRefs(), [], `${kind}: nothing pushed`);
      assert.strictEqual(fx.originSha('main'), T, `${kind}: trunk untouched`);
    }
  }
});

test('#875: a red combined run of a workflow-editing batch of one lands nothing', () => {
  const fx = fixture();
  const wf = 'fix/wf-38';
  member(fx, wf, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# edited\n` });
  const T = fx.originSha('main');
  const ref = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(ref, 'in_progress null 1');
  const r1 = batch(fx, [wf]);
  assert.strictEqual(r1.code, 3, r1.out + r1.err);
  const head = fx.originSha(ref);
  fx.setStatus(ref, 'completed failure 1');
  const r = batch(fx, [wf]);
  assert.strictEqual(r.code, 4, r.out + r.err);
  assert.match(r.out, /Nothing landed/);
  assert.strictEqual(fx.originSha('main'), T, 'trunk does not move on a red combined run');
  assert.strictEqual(fx.originSha(ref), head, 'the ref is kept for its one re-run, not landed');
});

test('#875: --dry --json exposes aloneOnly on every member row', () => {
  const fx = fixture();
  const wf = 'fix/wf-39';
  const b = 'fix/b-40';
  member(fx, wf, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# edited\n` });
  member(fx, b);
  const r = batch(fx, [wf, b], ['--dry', '--json']);
  assert.strictEqual(r.code, 0, r.out + r.err);
  const { batch: J } = JSON.parse(r.out);
  const wfRow = J.members.find((m) => m.branch === wf);
  const bRow = J.members.find((m) => m.branch === b);
  assert.strictEqual(wfRow.aloneOnly, true);
  assert.strictEqual(wfRow.inBatch, false);
  assert.match(wfRow.why, /name it alone: colab ship --batch fix\/wf-39/);
  assert.strictEqual(bRow.aloneOnly, false);
  assert.strictEqual(bRow.inBatch, true);
});

test('#875: --onto refuses a parent batch that edits .github/workflows/**', () => {
  const fx = fixture();
  const wf = 'fix/wf-41';
  const b = 'fix/b-42';
  member(fx, wf, { file: '.github/workflows/ci.yml', content: `${CI_WIRED}# edited\n` });
  const T = fx.originSha('main');
  const P = `ship-batch/${T.slice(0, 7)}`;
  fx.setStatus(P, 'in_progress null 1');
  const built = batch(fx, [wf]);
  assert.strictEqual(built.code, 3, built.out + built.err);
  member(fx, b);
  const r = onto(fx, [b], P);
  assert.strictEqual(r.code, 1, r.out + r.err);
  assert.match(r.err, /edits \.github\/workflows\/\*\* — a child batch built on it/);
  assert.match(r.err, /build on main instead \(drop --onto\)/);
  assert.deepStrictEqual(fx.batchRefs(), [P], 'nothing pushed');
});

// --- #876: a waiting branch is not told to merge trunk in when a batch would take it ------------

const staleRow = (body) => body.checks.find((c) => /branch run contains current base/.test(c.name));
const moveTrunk = (fx) => {
  fs.writeFileSync(path.join(fx.work, 'landed-elsewhere.txt'), 'x\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'feat: another branch landed');
  fx.g(fx.work, 'push', '-q', 'origin', 'main');
};

test('#876: ship-batch: 3 — a green branch behind trunk is told to run --batch, never to merge', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  moveTrunk(fx);

  const r = colab(fx, ['ship', '--branch', 'fix/a-11', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const s = staleRow(body);
  assert.ok(s, JSON.stringify(body.checks.map((c) => c.name)));
  assert.strictEqual(s.ok, false);
  assert.strictEqual(s.verdict, 'stale-base');
  assert.strictEqual(s.class, 'self-clearing', 'verdict and class are unchanged');
  assert.match(s.detail, /colab ship --batch fix\/a-11/);
  assert.doesNotMatch(s.detail, /Sync main into the branch|merge main|\(B0\)/i, s.detail);
  assert.match(s.detail, /1 commit\(s\) now on main/);
  assert.strictEqual(body.ok, false);

  // The prose path (and the real ship that reads it) carries the same instruction.
  const p = colab(fx, ['ship', '--branch', 'fix/a-11', '--repo', fx.work, '--dry']);
  assert.match(p.out, /colab ship --batch fix\/a-11/);
});

test('#876/#883: a serial-only branch (migrations) keeps today\'s B0 instruction and names the class', () => {
  const fx = fixture();
  member(fx, 'fix/mig-12', { file: 'prisma/migrations/001_init/migration.sql', content: 'SELECT 1;\n' });
  moveTrunk(fx);

  const r = colab(fx, ['ship', '--branch', 'fix/mig-12', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const s = staleRow(body);
  assert.ok(s, JSON.stringify(body.checks.map((c) => c.name)));
  assert.strictEqual(s.verdict, 'stale-base');
  assert.match(s.detail, /it carries migrations \(granted or not\)/);
  assert.match(s.detail, /Sync main into the branch \(B0\)/);
  assert.match(s.detail, /A batch does not take it \(.+\)/);
  assert.doesNotMatch(s.detail, /colab ship --batch fix\/mig-12/);
});

test('#883: ship-batch: 3 — a branch behind trunk whose own run is in progress waits, then --batch, never merges', () => {
  const fx = fixture();
  member(fx, 'fix/wait-13');
  moveTrunk(fx);
  fx.setStatus('fix/wait-13', 'in_progress null 1');

  const r = colab(fx, ['ship', '--branch', 'fix/wait-13', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const s = staleRow(body);
  assert.ok(s, JSON.stringify(body.checks.map((c) => c.name)));
  assert.strictEqual(s.ok, false);
  assert.strictEqual(s.verdict, 'stale-base');
  assert.strictEqual(s.class, 'self-clearing', 'verdict and class are unchanged');
  assert.match(s.detail, /Not yet — its own head CI has not finished \(pending\)/);
  assert.match(s.detail, /wait for its own head CI run to finish, then run `colab ship --batch fix\/wait-13`/);
  assert.doesNotMatch(s.detail, /Sync main into the branch|merge main|\(B0\)/i, s.detail);
  assert.doesNotMatch(s.detail, /A batch does not take it/);

  // The prose path carries the same instruction.
  const p = colab(fx, ['ship', '--branch', 'fix/wait-13', '--repo', fx.work, '--dry']);
  assert.match(p.out, /wait for its own head CI run to finish, then run `colab ship --batch fix\/wait-13`/);
});

test('#883: a branch behind trunk that is red at its own head is told to fix the red first, then --batch', () => {
  const fx = fixture();
  member(fx, 'fix/red-14');
  moveTrunk(fx);
  fx.setStatus('fix/red-14', 'completed failure 1');

  const r = colab(fx, ['ship', '--branch', 'fix/red-14', '--repo', fx.work, '--dry', '--json']);
  const body = JSON.parse(r.out);
  const s = staleRow(body);
  assert.ok(s, JSON.stringify(body.checks.map((c) => c.name)));
  assert.strictEqual(s.verdict, 'stale-base');
  assert.match(s.detail, /red at its own head — it goes back to its implementer/);
  assert.match(s.detail, /fix the red at its own head first, then run `colab ship --batch fix\/red-14`/);
  assert.doesNotMatch(s.detail, /Sync main into the branch|merge main|\(B0\)/i, s.detail);
});

test('#876: a real serial ship of a head without trunk\'s tip still refuses (#395 is not weakened)', () => {
  const fx = fixture();
  member(fx, 'fix/a-11');
  moveTrunk(fx);
  const T = fx.originSha('main');

  const r = colab(fx, ['ship', '--branch', 'fix/a-11', '--repo', fx.work]);
  assert.notStrictEqual(r.code, 0, r.out + r.err);
  assert.strictEqual(fx.originSha('main'), T, 'nothing pushed to trunk');
  // It still names the command that would land it through a batch.
  assert.match(r.out + r.err, /colab ship --batch fix\/a-11/);
});
