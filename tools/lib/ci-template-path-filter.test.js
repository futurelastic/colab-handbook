'use strict';
/**
 * The light lane's path filter (#808): a `changes` job in each light caller template compares a branch
 * push with its merge base with trunk and sets one flag per heavy job class (browser, e2e). The jobs it
 * gates run on a branch push only when their flag is set, and on trunk always.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * Like the other template tests, the step's `run:` block is lifted out of the template TEXT and run
 * under bash against a fake `gh` (the compare API's file list), so what a docs-only, a backend-only
 * and a frontend change do — and a trunk push, an unreadable diff — is executed, not just parsed.
 * That the skipped job reads neutral to the dedupe gate is pinned in ci-template-tree-green.test.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('./yaml.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEMPLATES = ['ci-node.yml', 'ci-laravel.yml', 'ci-python.yml', 'ci-call.yml'];
const read = (name) => fs.readFileSync(path.join(REPO_ROOT, 'templates', name), 'utf8');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

/** The `env:` scalars of the step, and the dedented `run: |` body of the step named `name`. */
function step(text, name) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `step "${name}" not found`);
  const indent = lines[at].indexOf('-');
  const env = {};
  let runAt = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= indent) break;
    if (/^\s*run: \|\s*$/.test(l)) { runAt = i; break; }
  }
  assert.ok(runAt >= 0, 'no run: | block');
  // env scalars (single line) and block scalars (`KEY: |`), between the step head and `run:`.
  for (let i = at + 1; i < runAt; i++) {
    const m = lines[i].match(/^ {10}([A-Z0-9_]+): (.*)$/);
    if (!m) continue;
    if (m[2].trim() === '|') {
      const body = [];
      for (let j = i + 1; j < runAt && (lines[j] === '' || lines[j].startsWith(' '.repeat(12))); j++) body.push(lines[j].slice(12));
      env[m[1]] = body.join('\n');
    } else env[m[1]] = m[2].replace(/\s+#.*$/, '');
  }
  const runIndent = lines[runAt].indexOf('run:');
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= runIndent) break;
    body.push(l);
  }
  const min = Math.min(...body.filter((l) => l.trim()).map((l) => l.indexOf(l.trim())));
  return { env, script: body.map((l) => l.slice(min)).join('\n') };
}

/** Runs the step: `diff` is the compare API's stdout (one path per line) or null for an unreadable diff. */
function runFilter(name, { diff, isTrunk = false, decoy = null } = {}) {
  const text = read(name);
  const { env, script } = step(text, 'Compare with trunk');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-filter-'));
  TMP.push(dir);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'gh.log');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$*" >> ${log}\n${diff === null ? 'exit 1' : `cat <<'EOF'\n${diff}\nEOF`}\n`, { mode: 0o755 });
  if (decoy) { fs.mkdirSync(path.join(dir, path.dirname(decoy)), { recursive: true }); fs.writeFileSync(path.join(dir, decoy), ''); }
  const out = path.join(dir, 'out');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'sum'), GH_TOKEN: 'x', REPO: 'o/r', SHA: 'a'.repeat(40), IS_TRUNK: String(isTrunk), TRUNK: env.TRUNK, BROWSER_PATHS: env.BROWSER_PATHS, E2E_PATHS: env.E2E_PATHS },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const outputs = Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  return { outputs, calls, stdout: r.stdout };
}

for (const name of TEMPLATES) {
  const frontend = { 'ci-node.yml': 'src/App.tsx', 'ci-laravel.yml': 'resources/js/app.tsx', 'ci-python.yml': 'static/app.js', 'ci-call.yml': 'src/App.tsx' }[name];
  const backend = { 'ci-node.yml': 'server/routes.js', 'ci-laravel.yml': 'app/Models/User.php', 'ci-python.yml': 'src/service.py', 'ci-call.yml': 'server/routes.js' }[name];

  test(`${name}: the changes job always runs, reads only contents, and hands out one flag per class`, () => {
    const text = read(name);
    const job = yaml.parse(text).jobs.changes;
    assert.ok(job, 'a changes job');
    assert.ok(!('if' in job), 'never skipped: a run whose every job skipped concludes `skipped`, which ship reads as not-green');
    assert.deepStrictEqual(job.permissions, { contents: 'read' });
    assert.deepStrictEqual(Object.keys(job.outputs).sort(), ['browser', 'e2e']);
    assert.ok(job['timeout-minutes'] > 0);
    assert.ok(!/uses: .*changed-files|dorny|paths-filter/.test(text), 'no third-party action');
    // The jobs it gates are named in trunk-only-jobs, so a skip does not cost the dedupe gate's reuse (#511).
    assert.match(text, /# trunk-only-jobs: Deploy, Browser tests, E2E tests/);
    assert.match(text, /needs\.changes\.outputs\.browser == 'true'/);
    assert.match(text, /needs\.changes\.outputs\.e2e == 'true'/);
  });

  test(`${name}: a docs-only branch push skips the browser and e2e jobs`, () => {
    const r = runFilter(name, { diff: 'docs/guide.md\nREADME.md\n.github/workflows/ci-heavy.yml' });
    assert.deepStrictEqual(r.outputs, { browser: 'false', e2e: 'false' });
    assert.match(r.calls[0], /^api repos\/o\/r\/compare\/dev\.\.\.a{40}\?per_page=1 /);
    assert.match(r.calls[0], /previous_filename/, 'a rename out of a browser path counts');
  });

  test(`${name}: a backend-only branch push skips the browser job`, () => {
    const r = runFilter(name, { diff: backend });
    assert.strictEqual(r.outputs.browser, 'false');
  });

  test(`${name}: a frontend change runs the browser job`, () => {
    const r = runFilter(name, { diff: `${frontend}\ndocs/a.md` });
    assert.strictEqual(r.outputs.browser, 'true');
  });

  test(`${name}: a change to this workflow itself runs every class`, () => {
    assert.deepStrictEqual(runFilter(name, { diff: '.github/workflows/ci.yml' }).outputs, { browser: 'true', e2e: 'true' });
  });

  test(`${name}: a trunk push runs everything and never asks for a diff`, () => {
    const r = runFilter(name, { diff: 'docs/a.md', isTrunk: true });
    assert.deepStrictEqual(r.outputs, { browser: 'true', e2e: 'true' });
    assert.strictEqual(r.calls.length, 0);
  });

  test(`${name}: fail open — a diff that cannot be read, or fills the API's 300-file cap, runs everything`, () => {
    const docs = (n) => Array.from({ length: n }, (_, i) => `docs/f${i}.md`).join('\n');
    for (const diff of [null, docs(300), docs(1000)]) {
      const r = runFilter(name, { diff });
      assert.deepStrictEqual(r.outputs, { browser: 'true', e2e: 'true' });
      assert.match(r.stdout, /::notice title=path-filter::/);
    }
    // One short of the cap is a whole diff: docs only ⇒ nothing browser-shaped to run.
    assert.deepStrictEqual(runFilter(name, { diff: docs(299) }).outputs, { browser: 'false', e2e: 'false' });
  });

  test(`${name}: one compare call with no --paginate — the files are on page 1, pages only walk commits`, () => {
    const r = runFilter(name, { diff: 'docs/a.md' });
    assert.strictEqual(r.calls.length, 1);
    assert.doesNotMatch(r.calls[0], /--paginate/);
    assert.match(r.calls[0], /^api repos\/o\/r\/compare\/dev\.\.\.a{40}\?per_page=1 /);
  });

  test(`${name}: a glob in the list is a pattern, never expanded against the runner's files`, () => {
    // A decoy next to the changed file: were `src/*` expanded in the runner's cwd it would become `src/decoy` and miss.
    const r = runFilter(name, { diff: frontend, decoy: path.join(path.dirname(frontend), 'decoy') });
    assert.strictEqual(r.outputs.browser, 'true');
  });
}

test('the filter step is identical in the four callers except for its globs', () => {
  const strip = (n) => step(read(n), 'Compare with trunk').script;
  for (const n of TEMPLATES.slice(1)) assert.strictEqual(strip(n), strip(TEMPLATES[0]));
});

test('#880: every light template\'s browser/e2e examples do not wait for the suite, and are declared trunk-only', () => {
  for (const name of TEMPLATES) {
    const lines = read(name).split('\n');
    const at = lines.indexOf('  # browser:');
    assert.ok(at >= 0, `${name}: browser example missing`);
    let e2eAt = -1;
    for (let i = at + 1; i < lines.length; i++) {
      if (lines[i] === '  # e2e:') { e2eAt = i; break; }
      if (!/^ {2}#/.test(lines[i])) break;
    }
    assert.ok(e2eAt > at, `${name}: e2e example missing`);
    const uncomment = (from, to) => lines.slice(from, to).map((l) => l.replace(/^ {2}# ?/, '  '));
    const browser = yaml.parse(`jobs:\n${uncomment(at, e2eAt).join('\n')}`).jobs.browser;
    assert.strictEqual(browser.needs, 'changes', `${name}: browser example must need only changes`);
    assert.match(browser.if, /needs\.changes\.outputs\.browser == 'true'/);
    assert.ok(!/needs\.ci\b/.test(browser.if), `${name}: browser example must not wait on ci`);
    const e2e = uncomment(e2eAt, e2eAt + 4).join('\n');
    assert.match(e2e, /^    needs: changes$/m, `${name}: e2e example must need only changes`);
    assert.match(e2e, /needs\.changes\.outputs\.e2e == 'true'/);
    assert.ok(!/needs\.ci\b/.test(e2e), `${name}: e2e example must not wait on ci`);
    const decl = lines.join('\n').match(/^\s+# trunk-only-jobs: (.*)$/m);
    assert.ok(decl, `${name}: trunk-only-jobs declaration missing`);
    const names = decl[1].split(',').map((x) => x.trim());
    assert.ok(names.includes('Browser tests') && names.includes('E2E tests'), `${name}: filtered examples must be named in trunk-only-jobs so the gate reuses a skipped run`);
  }
});

test('ci-node: real-browser tests go behind changes; the edge-worker folder and its warning are in the globs (#878)', () => {
  const text = read('ci-node.yml');
  assert.match(text, /# Real-browser tests go in the `browser` job behind `changes` \(below\), never in `full:`[\s\S]*\n      full:/);
  assert.match(text, /# An edge worker can change the HTML a page serves/);
  assert.match(text, /# worker often check pages, so choose globs by what a test visits, not by the folder/);
  const r = runFilter('ci-node.yml', { diff: 'functions/api.js' });
  assert.deepStrictEqual(r.outputs, { browser: 'true', e2e: 'true' });
});
