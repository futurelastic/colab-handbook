'use strict';
/**
 * CLI-level tests for `colab adopt` (#199, both commits landed) — drives the real `colab`
 * binary against a real git repo, the same fixture shape as `tools/lib/place-cli.test.js`.
 * Pure-logic cases (EXPOSURE_SHAPE, gateVerdict, renderDescriptor, axisMissing) live in
 * `tools/lib/adopt.test.js` against a scripted io; this file exists because wiring bugs — a flag
 * not reaching the gate, a write happening when it should have refused — live at the CLI
 * boundary, not in the pure module.
 *
 * Every test here runs with a NON-TTY child process (`spawnSync`'s default stdio, or — for the
 * one test asserting "does not wait on stdin" — `colabWithOpenStdin()`, whose stdin is a pipe
 * held open so a blocking read is observable; #311), which is
 * exactly the "no TTY" half of every gate this file exercises — the interactive prompt path
 * (`node:readline` at a real terminal) cannot be driven from `node --test` without a pty and is
 * therefore not covered here; see `tools/lib/adopt.test.js`'s `QUESTIONS`/`axisMissing` tests for
 * what IS covered of that path without a real terminal.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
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

/**
 * A real repo with a bare `origin` (so `colab adopt` can detect trunk via origin/HEAD) and an
 * optional `.github/project.yml`. `branch` lets a fixture stand up a `dev` trunk for the
 * `exposure: live`/`released` shape tests.
 */
function fixture(projectYml, { branch = 'main' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-cli-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  execFileSync('git', ['init', '-q', '--bare', '-b', branch, origin], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', branch, work], { encoding: 'utf8' });
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'adopt cli test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  if (projectYml !== undefined) {
    fs.mkdirSync(path.join(work, '.github'), { recursive: true });
    fs.writeFileSync(path.join(work, '.github', 'project.yml'), projectYml);
  } else {
    fs.writeFileSync(path.join(work, 'README.md'), '# fixture\n');
  }
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', branch);
  g(work, 'remote', 'set-head', 'origin', branch); // so origin/HEAD resolves without a real remote round-trip

  return { root, origin, work, g };
}

/**
 * Like `fixture()`, but with NO origin remote at all — first-time adoption's own shape
 * (`git init`, adopt, add a remote later), which is `detectTrunk()`'s null-returning case and
 * `colab adopt`'s primary use case for the trunk fallback.
 */
function noOriginFixture(projectYml, { branch = 'main', detach = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-cli-noorigin-'));
  TMP.push(root);
  const work = path.join(root, 'work');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  execFileSync('git', ['init', '-q', '-b', branch, work], { encoding: 'utf8' });
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'adopt cli test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  if (projectYml !== undefined) {
    fs.mkdirSync(path.join(work, '.github'), { recursive: true });
    fs.writeFileSync(path.join(work, '.github', 'project.yml'), projectYml);
  } else {
    fs.writeFileSync(path.join(work, 'README.md'), '# fixture\n');
  }
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  if (detach) g(work, 'checkout', '-q', '--detach', 'HEAD');

  return { root, work, g };
}

function colab(fx, args, envOverrides = {}) {
  const r = spawnSync('node', [COLAB, ...args], {
    encoding: 'utf8',
    env: { ...process.env, COLAB_HOME: fx.root, COLAB_HUMAN: undefined, ...envOverrides },
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

/**
 * `verify.ok`, modulo ONE release-state finding (#417). On a fresh repo adopt now writes the
 * thin-shell CLAUDE.md, stamped with the handbook's latest release tag. Whenever the handbook's
 * own checkout carries a template change committed after that tag, the audit reports the copy
 * as "template changed since" — true of every copy stamped at that tag, decided by when the
 * handbook was last tagged, not by anything adopt did. Every other fail still fails the test.
 */
function assertVerifyOk(verify) {
  assert.ok(verify && verify.ran, 'verify should have run');
  const fails = verify.findings.filter((f) => f.level === 'fail' && !/^CLAUDE block copied @ (\S+) — template changed since \(\1\)/.test(f.text));
  assert.deepStrictEqual(fails, [], JSON.stringify(verify.findings));
}

/** A full, self-consistent descriptor — override/delete individual keys to build a fixture
 * missing exactly what a test wants missing. `undefined` deletes a key from the base. */
function fullYml(overrides = {}) {
  const base = {
    trunk: 'main', production: null, deploy: 'none', stack: 'docs',
    writes: 'serial', room: 'solo', exposure: 'self', channels: '[none]',
  };
  const merged = { ...base, ...overrides };
  return `${Object.entries(merged)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')}\n`;
}

// --------------------------------------------------------------- already-complete descriptor

test('complete descriptor: reports every row answered, exit 0, writes nothing (no flags needed)', () => {
  const fx = fixture(fullYml());
  const before = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /tier\s+detected\s+B/); // no literal tier key in fullYml() — derived B, never written
  assert.match(r.out, /room\s+answered\s+solo/);
  assert.match(r.out, /exposure\s+answered\s+self/);
  assert.match(r.out, /writes\s+answered\s+serial/);
  assert.match(r.out, /channels\s+answered/);
  const after = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.strictEqual(after, before, 'a complete descriptor must not be touched');
});

test('colab adopt --json on a complete descriptor: same fields as before, no `written` key', () => {
  const fx = fixture(fullYml());
  const r = colab(fx, ['adopt', '--repo', fx.work, '--json', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.repo, fs.realpathSync(fx.work));
  assert.strictEqual(parsed.rows.exposure.state, 'answered');
  assert.strictEqual(parsed.verify, null); // --no-verify
  assert.strictEqual(parsed.written, undefined);
});

test('#880: colab adopt prints the missing heavy lane and the serial-batch proposal as step-6 lines', () => {
  const fx = fixture(fullYml({ autonomy: 'auto-trunk' }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /6\. Fast CI: no heavy lane detected/);
  assert.match(r.out, /colab template ci-<stack>-heavy/);
  assert.match(r.out, /6\. Fast CI: `autonomy: auto-trunk` is granted but `ship-batch` is absent/);
  assert.match(r.out, /propose `ship-batch: 4`/);

  // Both present: neither line.
  const ready = fixture(fullYml({ autonomy: 'auto-trunk', 'ship-batch': 4 }));
  fs.mkdirSync(path.join(ready.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(ready.work, '.github', 'workflows', 'ci-heavy.yml'), 'name: CI (heavy)\n');
  ready.g(ready.work, 'add', '-A');
  ready.g(ready.work, 'commit', '-q', '-m', 'chore: heavy lane');
  const readyOut = colab(ready, ['adopt', '--repo', ready.work, '--no-verify']);
  assert.strictEqual(readyOut.code, 0, readyOut.err);
  assert.doesNotMatch(readyOut.out, /6\. Fast CI:/);

  // No auto-trunk: no batch line (the heavy line still prints).
  const manual = fixture(fullYml());
  const manualOut = colab(manual, ['adopt', '--repo', manual.work, '--no-verify']);
  assert.strictEqual(manualOut.code, 0, manualOut.err);
  assert.match(manualOut.out, /no heavy lane detected/);
  assert.doesNotMatch(manualOut.out, /propose `ship-batch: 4`/);
});

// --------------------------------------------------------------- oracle item 10 — refuse fast, no TTY, no flags

/**
 * Like `colab()`, but stdin is a pipe held OPEN for the child's whole life — never written to,
 * never ended. Under `spawnSync` stdin reaches EOF at once, so a child that (wrongly) read it
 * would see end-of-input and move on: that helper cannot observe a block on stdin. Here the
 * same read has nothing to return and never ends, so "did it wait for input?" becomes an
 * observable fact: the child either exits by itself, or is still sitting there when the
 * ceiling fires and gets killed (`killed: true`).
 *
 * The ceiling is deliberately generous (#311). It is not a speed budget — the old 1000ms one
 * went red at 1092ms on a loaded machine while the property held. A genuine block never
 * returns, so any finite ceiling catches it; a large one costs nothing on the passing path.
 */
function colabWithOpenStdin(fx, args, { ceilingMs = 30_000, envOverrides = {} } = {}) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const child = spawn('node', [COLAB, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, COLAB_HOME: fx.root, COLAB_HUMAN: undefined, ...envOverrides },
    });
    let out = ''; let err = ''; let killed = false;
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, ceilingMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({ code, signal, killed, out, err });
    });
  });
}

// #311: this used to assert `elapsed < 1000ms`, a timing proxy for the real property — "refuses
// instead of waiting on a TTY read" — and flaked at 1092ms under ~16 concurrent sessions. It now
// asserts the property itself: with stdin held open, the process ends on its own.
// #533: channels is optional and no longer asked by default — the stdin property is now proven on
// a FORCED row (--axis channels), which is the remaining way an optional row gets asked.
test('incomplete descriptor, no flags, no TTY: refuses without waiting on stdin, names the exact missing rows, writes nothing', async () => {
  const fx = fixture(fullYml({ channels: undefined }));
  const r = await colabWithOpenStdin(fx, ['adopt', '--repo', fx.work, '--no-verify', '--axis', 'channels']);
  assert.strictEqual(r.killed, false, `still running at the ceiling with stdin open — it is waiting for input it will never get\nstderr so far:\n${r.err}`);
  assert.strictEqual(r.signal, null, `exited by signal ${r.signal}, not on its own`);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.err, /channels/);
  assert.match(r.err, /--channels/);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.ok(!/channels:/.test(raw), 'must not have written channels on refusal');
});

// --------------------------------------------------------------- #533 — ask only what changes a gate

test('#533: optional rows missing (room/writes/channels), gating rows answered: no prompt, nothing written, one line names --axis', () => {
  const fx = fixture(fullYml({ channels: undefined, room: undefined, writes: undefined }));
  const before = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /not asked \(optional, legal absent\): room, writes, channels — answer later with `colab adopt --axis room,writes,channels`/);
  assert.strictEqual(fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8'), before);
});

test('#533: an optional row\'s own flag still answers it without --axis', () => {
  const fx = fixture(fullYml({ room: undefined }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--room', 'team', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8'), /room: team/);
});

test('#533: --deploy none implies production: null — the production row is not left missing', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--deploy', 'none', '--exposure', 'none', '--stack', 'docs', '--answered-by', 'tester', '--no-verify'], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /^production: null$/m);
  assert.match(raw, /^deploy: none$/m);
  assert.ok(!/^(room|writes|channels):/m.test(raw), `optional rows must stay absent:\n${raw}`);
});

// --------------------------------------------------------------- #522 — a single trunk, any spelling

test('#522: an existing "master"-default, no-production repo adopts as exposure: none without renaming anything', () => {
  const fx = fixture(undefined, { branch: 'master' });
  fx.g(fx.work, 'branch', 'feat/old-thing'); // an old feature branch is not a second long-lived line
  const r = colab(fx, ['adopt', '--repo', fx.work, '--production', 'none', '--deploy', 'none', '--exposure', 'none', '--stack', 'docs', '--answered-by', 'tester', '--json'], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /^exposure: none$/m);
  assert.match(raw, /^trunk: master$/m);
  const j = JSON.parse(r.out);
  assert.ok(!j.verify.findings.some((f) => f.level === 'fail' && /single trunk|requires trunk/.test(f.text || '')), JSON.stringify(j.verify.findings));
});

test('#522: a "main" branch beside a "master" trunk is still refused (exit 5), nothing written', () => {
  const fx = fixture(undefined, { branch: 'master' });
  fx.g(fx.work, 'branch', 'main');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--production', 'none', '--deploy', 'none', '--exposure', 'none', '--stack', 'docs', '--answered-by', 'tester', '--no-verify'], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 5, r.err);
  assert.match(r.err, /a "main" branch exists beside it/);
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false);
});

test('#522: a human-gated refusal leads with the ONE runnable command, answers filled in', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--deploy', 'none', '--exposure', 'self', '--stack', 'docs', '--no-verify']);
  assert.strictEqual(r.code, 3, r.err);
  const first = r.err.split('\n').find(Boolean);
  assert.match(first, /COLAB_HUMAN=1 colab adopt .*--production none --deploy none --exposure self --stack docs --answered-by "<your name>"/);
});

test('#522: no flags, no TTY on a fresh repo — the first line is the human command, only the gating rows', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.notStrictEqual(r.code, 0);
  const lines = r.err.split('\n').filter(Boolean);
  assert.match(lines[0], /a human finishes this adoption/);
  assert.match(lines[1], /COLAB_HUMAN=1 colab adopt --production .* --deploy .* --exposure /);
  assert.ok(!/--room|--writes|--channels/.test(lines[1]), lines[1]);
});

test('a fresh repo with no .github/project.yml at all, no flags, no TTY: refuses, file still does not exist', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.notStrictEqual(r.code, 0);
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false);
});

// --------------------------------------------------------------- oracle item 8 — append-only, asks only what's missing

test('descriptor missing only channels: --channels alone writes exactly that row, git diff shows only appended lines', () => {
  const fx = fixture(fullYml({ channels: undefined }));
  fx.g(fx.work, 'add', '-A'); fx.g(fx.work, 'commit', '-q', '-m', 'chore: pin baseline', '--allow-empty');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--channels', 'workflow', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  const diff = fx.g(fx.work, 'diff', '--unified=0', '--', '.github/project.yml');
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const removed = diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  assert.strictEqual(removed.length, 0, `no line should be removed/changed:\n${diff}`);
  assert.ok(added.some((l) => l.includes('channels: [workflow]')), diff);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /room: solo/); // untouched
});

// --------------------------------------------------------------- oracle item 3/4 — the human gate, first declaration

test('fresh fixture + full flags + COLAB_HUMAN=1: exit 0, written, audit reports ok:true, no tier: key', () => {
  const fx = fixture(undefined);
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--json',
    '--production', 'none', '--deploy', 'none', '--stack', 'docs',
    '--room', 'solo', '--writes', 'serial', '--channels', 'none',
    '--exposure', 'self', '--answered-by', 'Test Human',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed.cfg, 'tier'), false);
  assert.ok(parsed.verify && parsed.verify.ran, 'verify should have run (audit/ is available in this checkout)');
  assertVerifyOk(parsed.verify);
});

// #208: the split's current vocabulary is a legal --writes flag value too, not just the
// legacy alias exercised above.
test('#208: --writes serial-direct (current vocabulary, not the legacy alias): exit 0, written, audit reports ok:true', () => {
  const fx = fixture(undefined);
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--json',
    '--production', 'none', '--deploy', 'none', '--stack', 'docs',
    '--room', 'solo', '--writes', 'serial-direct', '--channels', 'none',
    '--exposure', 'self', '--answered-by', 'Test Human',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.cfg.writes, 'serial-direct');
  assert.ok(parsed.verify && parsed.verify.ran, 'verify should have run (audit/ is available in this checkout)');
  assertVerifyOk(parsed.verify);
});

test('same fresh fixture, same flags, WITHOUT COLAB_HUMAN=1: non-zero, class human-gated, file does not exist', () => {
  const fx = fixture(undefined);
  const r = colab(fx, [
    'adopt', '--repo', fx.work,
    '--production', 'none', '--deploy', 'none', '--stack', 'docs',
    '--room', 'solo', '--writes', 'serial', '--channels', 'none',
    '--exposure', 'self', '--answered-by', 'Test Human',
  ]);
  assert.notStrictEqual(r.code, 0);
  assert.strictEqual(r.code, 3, r.err); // GATE_CLASS.HUMAN_GATED
  assert.match(r.err, /requires a human/);
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false);
});

// --------------------------------------------------------------- oracle item 5 — the shape asymmetry

test('--exposure live on a B-shaped fixture (trunk main, no production): refuses, exit 5, writes nothing', () => {
  const fx = fixture(fullYml({ exposure: undefined }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--exposure', 'live', '--no-verify']);
  assert.strictEqual(r.code, 5, r.err);
  assert.match(r.err, /trunk/);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.ok(!/exposure:/.test(raw));
});

test('--exposure live on dev + deploy workflow + production: writes, with NO human bar at all', () => {
  const fx = fixture(fullYml({ exposure: undefined, production: 'https://example.com', deploy: 'push-main' }), { branch: 'dev' });
  fs.mkdirSync(path.join(fx.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'deploy-prod.yml'), 'on:\n  push:\n    branches: [dev]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps: []\n');
  fx.g(fx.work, 'add', '-A'); fx.g(fx.work, 'commit', '-q', '-m', 'chore: add deploy workflow');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--exposure', 'live', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /exposure: live/);
});

// --------------------------------------------------------------- oracle item 6 — the falsifier

test('a version-shaped tag + --exposure none: exit 4 naming the tag; adding --reason writes, reason text in the file', () => {
  const fx = fixture(fullYml({ exposure: undefined }));
  execFileSync('git', ['tag', 'v1.2.0'], { cwd: fx.work, encoding: 'utf8' });
  const refused = colab(fx, ['adopt', '--repo', fx.work, '--exposure', 'none', '--no-verify'], { COLAB_HUMAN: '1' });
  assert.strictEqual(refused.code, 4, refused.err);
  assert.match(refused.err, /v1\.2\.0/);
  assert.ok(!/exposure:/.test(fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8')));

  const ok = colab(fx, [
    'adopt', '--repo', fx.work, '--exposure', 'none', '--no-verify',
    '--answered-by', 'Test Human', '--reason', 'evidence is stale, tag predates a full rewrite',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(ok.code, 0, ok.err);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /exposure: none/);
  assert.match(raw, /evidence is stale, tag predates a full rewrite/);
});

// --------------------------------------------------------------- oracle item 7 — direction check, not falsifier

test('declared released + --exposure self: refuses without --reason, even with COLAB_HUMAN=1 (direction check, not falsifier)', () => {
  const fx = fixture(fullYml({ exposure: 'released', production: 'https://example.com', deploy: 'tag' }), { branch: 'dev' });
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--axis', 'exposure', '--exposure', 'self',
    '--answered-by', 'Test Human', '--no-verify',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 3, r.err);
  assert.match(r.err, /reason/i);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.strictEqual((raw.match(/exposure:/g) || []).length, 1, 'must not have appended a second exposure line');
});

// --------------------------------------------------------------- oracle item 11 — contradiction() is unconditional

test('declared tier: A + --exposure live: refuses via contradiction() even with the lowering bar fully cleared', () => {
  // Shape must clear FIRST (trunk dev, production set, deploy push-main, a deploy workflow) so
  // this exercises axis-authority.contradiction() specifically, not the shape check.
  const fx = fixture(fullYml({ exposure: undefined, tier: 'A', production: 'https://example.com', deploy: 'push-main' }), { branch: 'dev' });
  fs.mkdirSync(path.join(fx.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'deploy-prod.yml'), 'on:\n  push:\n    branches: [dev]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps: []\n');
  fx.g(fx.work, 'add', '-A'); fx.g(fx.work, 'commit', '-q', '-m', 'chore: add deploy workflow');
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--exposure', 'live',
    '--answered-by', 'Test Human', '--reason', 'clearing every other bar on purpose', '--no-verify',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 4, r.err);
  assert.match(r.err, /disagree/);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.ok(!/exposure:/.test(raw));
});

// --------------------------------------------------------------- the tier fallback

test('exposure left unanswered this run, no tier declared: falls back to a derived tier, with its own provenance comment', () => {
  const fx = fixture(fullYml({ exposure: undefined, room: undefined }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--room', 'team', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /^tier: B$/m);
  assert.match(raw, /exposure unanswered/);
});

// --------------------------------------------------------------- regression: adopt must never write a
// --------------------------------------------------------------- descriptor the audit then rejects

test('DEFECT 1 regression: a manifest-less repo (a README and nothing else) refuses without --stack — never writes a file the audit would then fail', () => {
  const fx = fixture(undefined); // no project.yml, no manifest — this handbook's own shape
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--room', 'solo', '--writes', 'serial', '--channels', 'artifact',
    '--production', 'none', '--deploy', 'none', '--exposure', 'released', '--no-verify',
  ]);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.err, /stack/);
  assert.match(r.err, /--stack/);
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false);
});

test('DEFECT 1 regression: the same manifest-less repo + --stack writes, and the real audit reports ok:true', () => {
  const fx = fixture(undefined);
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--room', 'solo', '--writes', 'serial', '--channels', 'artifact',
    '--production', 'none', '--deploy', 'none', '--exposure', 'released', '--stack', 'docs', '--json',
  ]);
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.cfg.stack, 'docs');
  assert.ok(parsed.verify && parsed.verify.ran);
  assertVerifyOk(parsed.verify);
});

test('DEFECT 2 regression: a repo with NO origin remote at all falls back to the current branch as trunk, writes, audit ok:true', () => {
  const fx = noOriginFixture(undefined);
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--room', 'solo', '--writes', 'serial', '--channels', 'none',
    '--production', 'none', '--deploy', 'none', '--exposure', 'self', '--stack', 'docs', '--json',
    '--answered-by', 'Test Human',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.cfg.trunk, 'main');
  assert.strictEqual(parsed.detected.trunk.source, 'current-branch-fallback');
  assert.ok(parsed.verify && parsed.verify.ran);
  assertVerifyOk(parsed.verify);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /trunk: main/);
  assert.match(raw, /no origin remote yet/);
});

test('DEFECT 2 regression: the text report says the trunk was inferred, not read from a remote', () => {
  const fx = noOriginFixture(fullYml({ trunk: undefined }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  // Nothing left to ask (fullYml() already declares everything but trunk, and trunk is never a
  // §9 row) — this is the "already complete" report path, still exercising the fallback.
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /detected trunk: main \(current branch — no origin remote\)/);
});

test('DEFECT 2 regression: a detached HEAD with no origin cannot be honestly resolved — refuses rather than guessing', () => {
  const fx = noOriginFixture(undefined, { detach: true });
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--room', 'solo', '--writes', 'serial', '--channels', 'none',
    '--production', 'none', '--deploy', 'none', '--exposure', 'self', '--stack', 'docs', '--no-verify',
  ]);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.err, /trunk could not be determined/);
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false);
});

// --------------------------------------------------------------- #258 — writes into the
// --------------------------------------------------------------- caller's OWN working tree,
// --------------------------------------------------------------- never the main checkout

test('#258: colab adopt --repo <linked worktree> writes project.yml into the worktree, never the main checkout', () => {
  const fx = fixture(undefined);
  const wtPath = path.join(fx.root, 'wt');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/thing-1', wtPath, 'main'], { cwd: fx.work, encoding: 'utf8' });
  const r = colab(fx, [
    'adopt', '--repo', wtPath, '--room', 'solo', '--writes', 'serial', '--channels', 'none',
    '--production', 'none', '--deploy', 'none', '--exposure', 'self', '--stack', 'docs', '--no-verify',
    '--answered-by', 'Test Human',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(fs.existsSync(path.join(wtPath, '.github', 'project.yml')), true, 'must write into the worktree it was run against');
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false, 'must NOT write into the main checkout');
});

test('#258: colab adopt run from inside a linked worktree (no --repo, cwd resolution) writes into the worktree, never the main checkout', () => {
  const fx = fixture(undefined);
  const wtPath = path.join(fx.root, 'wt');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/thing-2', wtPath, 'main'], { cwd: fx.work, encoding: 'utf8' });
  const r = spawnSync('node', [COLAB,
    'adopt', '--room', 'solo', '--writes', 'serial', '--channels', 'none',
    '--production', 'none', '--deploy', 'none', '--exposure', 'self', '--stack', 'docs', '--no-verify',
    '--answered-by', 'Test Human',
  ], { cwd: wtPath, encoding: 'utf8', env: { ...process.env, COLAB_HOME: fx.root, COLAB_HUMAN: '1' } });
  assert.strictEqual(r.status, 0, r.stderr || '');
  assert.strictEqual(fs.existsSync(path.join(wtPath, '.github', 'project.yml')), true, 'must write into the worktree cwd was inside');
  assert.strictEqual(fs.existsSync(path.join(fx.work, '.github', 'project.yml')), false, 'must NOT write into the main checkout');
});

// --------------------------------------------------------------- #283 — the free/direct/isolated
// --------------------------------------------------------------- vocabulary and the wizard's
// --------------------------------------------------------------- declaration-time gate on `direct`

test('#283: --writes free writes a literal `writes: free` line with provenance, git diff shows only appended lines, audit ok:true', () => {
  const fx = fixture(fullYml({ writes: undefined }));
  fx.g(fx.work, 'add', '-A'); fx.g(fx.work, 'commit', '-q', '-m', 'chore: pin baseline', '--allow-empty');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--writes', 'free', '--json']);
  assert.strictEqual(r.code, 0, r.err);
  const diff = fx.g(fx.work, 'diff', '--unified=0', '--', '.github/project.yml');
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const removed = diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  assert.strictEqual(removed.length, 0, `no line should be removed/changed:\n${diff}`);
  assert.ok(added.some((l) => l.includes('writes: free')), diff);
  const raw = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(raw, /^writes: free$/m);
  const parsed = JSON.parse(r.out);
  assert.ok(parsed.verify && parsed.verify.ran);
  assertVerifyOk(parsed.verify);
});

test('#283: --writes serial (legacy spelling) is still writable as-is, audit ok:true', () => {
  const fx = fixture(fullYml({ writes: undefined }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--writes', 'serial', '--json']);
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.cfg.writes, 'serial');
  assert.ok(parsed.verify && parsed.verify.ran);
  assertVerifyOk(parsed.verify);
});

test('#283: --writes direct on an exposure: none repo, with COLAB_HUMAN + --answered-by: exit 0, written, audit ok:true', () => {
  const fx = fixture(fullYml({ writes: undefined, exposure: 'none' }));
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--writes', 'direct', '--answered-by', 'Test Human', '--json',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.cfg.writes, 'direct');
  assert.ok(parsed.verify && parsed.verify.ran);
  assertVerifyOk(parsed.verify);
});

test('#283: --writes direct with no COLAB_HUMAN and no TTY: exit 3, nothing written', () => {
  const fx = fixture(fullYml({ writes: undefined, exposure: 'none' }));
  const before = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--writes', 'direct', '--no-verify']);
  assert.strictEqual(r.code, 3, r.err);
  assert.match(r.err, /requires a human/);
  const after = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.strictEqual(after, before, 'nothing should have been written on refusal');
});

test('#283: --writes direct on a fixture already declaring exposure: released: exit 5, nothing written', () => {
  const fx = fixture(fullYml({ writes: undefined, exposure: 'released', production: 'https://example.com', deploy: 'tag' }), { branch: 'dev' });
  const before = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--writes', 'direct', '--answered-by', 'Test Human', '--no-verify',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 5, r.err);
  assert.match(r.err, /direct/);
  const after = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.strictEqual(after, before);
});

test('#283: --exposure released against an already-declared writes: direct: exit 5, nothing written (the symmetric case)', () => {
  const fx = fixture(fullYml({ writes: 'direct', exposure: undefined, production: undefined, deploy: undefined }), { branch: 'dev' });
  fs.mkdirSync(path.join(fx.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'deploy-prod.yml'), 'on:\n  push:\n    branches: [dev]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps: []\n');
  fx.g(fx.work, 'add', '-A'); fx.g(fx.work, 'commit', '-q', '-m', 'chore: add deploy workflow');
  const before = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--exposure', 'released',
    '--production', 'https://example.com', '--deploy', 'tag',
    '--answered-by', 'Test Human', '--no-verify',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 5, r.err);
  assert.match(r.err, /direct/);
  const after = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.strictEqual(after, before);
});

test('#283: writes genuinely absent (never answered) still reports coherently — writesResolved free, trunkDirect not vetoed, writesMethod gone', () => {
  const fx = fixture(undefined);
  const r = colab(fx, [
    'adopt', '--repo', fx.work, '--json', '--no-verify',
    '--room', 'solo', '--channels', 'none', '--production', 'none', '--deploy', 'none', '--exposure', 'self',
    '--stack', 'docs', '--answered-by', 'Test Human',
  ], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed.cfg, 'writes'), false, 'writes must stay genuinely unanswered, never defaulted in the file');
  assert.strictEqual(parsed.consequences.writesResolved, 'free');
  assert.doesNotMatch(parsed.consequences.trunkDirect, /vetoed/);
  assert.strictEqual('writesMethod' in parsed.consequences, false);
});

test('#283: writes: serial-gated (legacy spelling) never re-asked; --json reports writesResolved free, source legacy', () => {
  const fx = fixture(fullYml({ writes: 'serial-gated' }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--json', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.strictEqual(parsed.rows.writes.state, 'answered');
  assert.strictEqual(parsed.rows.writes.value, 'serial-gated');
  assert.strictEqual(parsed.consequences.writesResolved, 'free');
  assert.strictEqual(parsed.consequences.writesSource, 'legacy');
});

test('#283: writes: serial-gated in the TEXT report shows "writes  answered  serial-gated", never re-asked', () => {
  const fx = fixture(fullYml({ writes: 'serial-gated' }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /writes\s+answered\s+serial-gated/);
});

// --------------------------------------------------------------- --help / root help

test('colab adopt --help documents the command; root help lists it', () => {
  const help = colab({ root: os.tmpdir() }, ['adopt', '--help']);
  assert.strictEqual(help.code, 0, help.err);
  assert.match(help.out, /THE HUMAN GATE/);
  assert.match(help.out, /append-only/i);

  const root = colab({ root: os.tmpdir() }, ['--help']);
  assert.strictEqual(root.code, 0, root.err);
  assert.match(root.out, /\n\s*adopt \[--repo/);
});

// --------------------------------------------------------------- #417 — the thin-shell CLAUDE.md

const FRESH_FLAGS = [
  '--production', 'none', '--deploy', 'none', '--stack', 'docs',
  '--room', 'solo', '--writes', 'serial', '--channels', 'none',
  '--exposure', 'self', '--answered-by', 'Test Human',
];

test('#417: fresh repo + full flags: writes the CLAUDE.md shell and an AGENTS.md stub; audit ok:true', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--json', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const parsed = JSON.parse(r.out);
  assert.deepStrictEqual(parsed.shell, { claude: 'written', agents: 'written' });
  const claude = fs.readFileSync(path.join(fx.work, 'CLAUDE.md'), 'utf8');
  assert.strictEqual(claude.split('\n')[0], '@AGENTS.md');
  assert.match(claude, /<!-- colab-handbook @ v\d+\.\d+\.\d+ -->/);
  assert.match(claude, /\*\*Trunk:\*\* `main`/);
  assert.match(claude, /\*\*Tier:\*\* `B`/);
  assert.doesNotMatch(claude, /<version>|<dev\|main>|<A\|B\|C>|Paste this/);
  assert.ok(fs.existsSync(path.join(fx.work, 'AGENTS.md')));
  assertVerifyOk(parsed.verify);
  assert.ok(!parsed.verify.findings.some((f) => /Conventions block|tool block|advisory ceiling/.test(f.text || f)), JSON.stringify(parsed.verify.findings));
});

test('#417: fresh repo with an existing AGENTS.md: AGENTS.md left byte-identical, shell written', () => {
  const fx = fixture(undefined);
  const mine = '# My agent rules\n\nRun `make test`.\n';
  fs.writeFileSync(path.join(fx.work, 'AGENTS.md'), mine);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--json', '--no-verify', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(JSON.parse(r.out).shell, { claude: 'written', agents: 'exists' });
  assert.strictEqual(fs.readFileSync(path.join(fx.work, 'AGENTS.md'), 'utf8'), mine);
});

test('#417: an existing CLAUDE.md is left byte-identical and no AGENTS.md is created', () => {
  const fx = fixture(undefined);
  const mine = '# CLAUDE.md\n\nHand-written.\n';
  fs.writeFileSync(path.join(fx.work, 'CLAUDE.md'), mine);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--json', '--no-verify', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(JSON.parse(r.out).shell.claude, 'exists');
  assert.strictEqual(fs.readFileSync(path.join(fx.work, 'CLAUDE.md'), 'utf8'), mine);
  assert.strictEqual(fs.existsSync(path.join(fx.work, 'AGENTS.md')), false);
});

test('#417: a repo that already had a descriptor gets no shell, even with no CLAUDE.md', () => {
  const fx = fixture(fullYml({ channels: undefined }));
  const r = colab(fx, ['adopt', '--repo', fx.work, '--channels', 'workflow', '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(fs.existsSync(path.join(fx.work, 'CLAUDE.md')), false);
  assert.strictEqual(fs.existsSync(path.join(fx.work, 'AGENTS.md')), false);
});

test('#417: a refusal writes neither file', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify', ...FRESH_FLAGS]); // no COLAB_HUMAN
  assert.notStrictEqual(r.code, 0);
  assert.strictEqual(fs.existsSync(path.join(fx.work, 'CLAUDE.md')), false);
  assert.strictEqual(fs.existsSync(path.join(fx.work, 'AGENTS.md')), false);
});

// --------------------------------------------------------------- #449: a fork of an upstream

/** A fixture shaped like a fork: an `upstream` remote (a second bare repo), an upstream-shipped
 * CLAUDE.md + AGENTS.md + agent workflow, and SQL migrations in a non-default layout. */
function forkFixture({ claude = true, agents = true } = {}) {
  const fx = fixture(undefined);
  const up = path.join(fx.root, 'upstream.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', up], { encoding: 'utf8' });
  fx.g(fx.work, 'config', 'core.hooksPath', path.join(fx.root, '.nohooks')); // fixture() set it already; restated so the commit below is visibly neutralised (fixture-hooks-lint)
  fx.g(fx.work, 'remote', 'add', 'upstream', up);
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(fx.work, rel)), { recursive: true }); fs.writeFileSync(path.join(fx.work, rel), text); };
  if (claude) w('CLAUDE.md', '# Upstream project\n\nUpstream prose the fork must not rewrite.\n');
  if (agents) w('AGENTS.md', '# Upstream agents\n');
  w('.claude/skills/spec-flow/SKILL.md', '---\nname: spec-flow\n---\n');
  w('.claude/commands/fix.md', 'fix\n');
  w('modules/billing/sql/001_init.sql', 'create table t (id int);\n');
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', 'chore: upstream files');
  return fx;
}

test('#449: a fork (upstream remote) gets the append-only step 5, its agent workflow named, a migrations line', () => {
  const fx = forkFixture();
  const before = fs.readFileSync(path.join(fx.work, 'CLAUDE.md'), 'utf8');
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /fork of an upstream: yes — remote "upstream"/);
  assert.match(r.out, /5\. Fork of an upstream \(remote "upstream"\): do NOT make CLAUDE\.md the thin shell/);
  assert.doesNotMatch(r.out, /5\. Make CLAUDE\.md the thin shell/);
  assert.match(r.out, /5\. Upstream ships its own agent workflow \(\.claude\/skills\/spec-flow, \.claude\/commands\/fix\.md\)/);
  assert.match(r.out, /2\. Declare `migrations:` .*modules\/billing\/sql\//);
  assert.strictEqual(fs.readFileSync(path.join(fx.work, 'CLAUDE.md'), 'utf8'), before, 'upstream CLAUDE.md untouched');
});

test('#449: --no-fork on the same repo gives back the ordinary thin-shell step 5', () => {
  const fx = forkFixture();
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify', '--no-fork', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /5\. Make CLAUDE\.md the thin shell/);
  assert.doesNotMatch(r.out, /fork of an upstream: yes/);
});

test('#449: --fork asserts a fork with no upstream remote; --fork with --no-fork refuses', () => {
  const fx = fixture(undefined);
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify', '--fork', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /5\. Fork of an upstream \(--fork\)/);
  const both = colab(fx, ['adopt', '--repo', fx.work, '--no-verify', '--fork', '--no-fork']);
  assert.notStrictEqual(both.code, 0);
  assert.match(both.err + both.out, /contradict/);
});

test('#449: a fork with no CLAUDE.md and no AGENTS.md gets the block alone — no @AGENTS.md, no stub', () => {
  const fx = forkFixture({ claude: false, agents: false });
  const r = colab(fx, ['adopt', '--repo', fx.work, '--json', '--no-verify', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(JSON.parse(r.out).shell, { claude: 'written', agents: null, fork: true });
  const claude = fs.readFileSync(path.join(fx.work, 'CLAUDE.md'), 'utf8');
  assert.ok(!claude.includes('@AGENTS.md'));
  assert.match(claude, /<!-- colab-handbook @ v\d+\.\d+\.\d+ -->/);
  assert.strictEqual(fs.existsSync(path.join(fx.work, 'AGENTS.md')), false);
});

test('#602: adopt on a detected fork records `instruction-files: upstream`; --no-fork does not', () => {
  const fx = forkFixture();
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r.code, 0, r.err);
  const yml = fs.readFileSync(path.join(fx.work, '.github', 'project.yml'), 'utf8');
  assert.match(yml, /^instruction-files: upstream$/m);
  assert.match(yml, /# instruction-files: detected — a fork \(remote "upstream"/);
  assert.match(r.out, /keep `instruction-files: upstream` in \.github\/project\.yml/);
  const nf = forkFixture();
  const r2 = colab(nf, ['adopt', '--repo', nf.work, '--no-verify', '--no-fork', ...FRESH_FLAGS], { COLAB_HUMAN: '1' });
  assert.strictEqual(r2.code, 0, r2.err);
  assert.doesNotMatch(fs.readFileSync(path.join(nf.work, '.github', 'project.yml'), 'utf8'), /instruction-files/);
});

test('#449: a non-fork repo with no extra migrations still gets the step-2 reminder, "none detected"', () => {
  const fx = fixture(fullYml());
  const r = colab(fx, ['adopt', '--repo', fx.work, '--no-verify']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /2\. Declare `migrations:` .*\(none detected\)/);
});
