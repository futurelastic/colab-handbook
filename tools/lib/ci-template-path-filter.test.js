'use strict';
/**
 * The light lane's path filter (#808, #886): a `changes` job in each light caller template asks the
 * selection-base action for a base per heavy job class (browser, e2e), then matches its own globs
 * against the changed paths of that base. The jobs it gates run on a branch push only when their
 * flag is set, and on trunk always.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * Like the other template tests, the step's `run:` block is lifted out of the template TEXT and run
 * under bash; the integrated tests at the bottom run the real action script and the real filter
 * step together against a fake `gh`, so a red-then-docs and a green-then-docs push are executed.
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
const SCRIPT = path.join(REPO_ROOT, '.github', 'actions', 'selection-base', 'base.sh');
const BASH = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';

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

/** The `id`, `uses` and `with:` values of the composite-action step named `name`. */
function actionStep(text, name) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `action step "${name}" not found`);
  const indent = lines[at].indexOf('-');
  const out = {};
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= indent) break;
    const m = l.match(/^\s+(id|uses|jobs|run-all|selector-paths): (.*)$/);
    if (m) out[m[1]] = m[2].replace(/\s+#.*$/, '');
  }
  return out;
}

/** Runs the filter step with the selection-base outputs it would receive. */
function runFilter(name, { kind = 'merge-base', files = ['docs/guide.md'], decoy = null } = {}) {
  const text = read(name);
  const { env, script } = step(text, 'Filter paths against the selection base');
  const kinds = typeof kind === 'string' ? { browser: kind, e2e: kind } : kind;
  const lists = files === null ? { browser: null, e2e: null } : (Array.isArray(files) ? { browser: files, e2e: files } : files);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-filter-'));
  TMP.push(dir);
  if (decoy) { fs.mkdirSync(path.join(dir, path.dirname(decoy)), { recursive: true }); fs.writeFileSync(path.join(dir, decoy), ''); }
  const out = path.join(dir, 'out');
  fs.writeFileSync(out, '');
  const listPath = (label, arr) => {
    if (arr === null) return path.join(dir, `${label}-missing`);
    const f = path.join(dir, `${label}-files`);
    fs.writeFileSync(f, arr.join('\n') + (arr.length ? '\n' : ''));
    return f;
  };
  const r = spawnSync(BASH, ['-c', script], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: path.join(dir, 'sum'),
      BROWSER_PATHS: env.BROWSER_PATHS, E2E_PATHS: env.E2E_PATHS,
      BROWSER_KIND: kinds.browser, E2E_KIND: kinds.e2e,
      BROWSER_FILES: listPath('browser', lists.browser),
      E2E_FILES: listPath('e2e', lists.e2e),
    },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const outputs = Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  return { outputs, stdout: r.stdout, env, script };
}

for (const name of TEMPLATES) {
  const frontend = { 'ci-node.yml': 'src/App.tsx', 'ci-laravel.yml': 'resources/js/app.tsx', 'ci-python.yml': 'static/app.js', 'ci-call.yml': 'src/App.tsx' }[name];
  const backend = { 'ci-node.yml': 'server/routes.js', 'ci-laravel.yml': 'app/Models/User.php', 'ci-python.yml': 'src/service.py', 'ci-call.yml': 'server/routes.js' }[name];

  test(`${name}: the changes job always runs, reads actions+contents, and hands out one flag per class`, () => {
    const text = read(name);
    const job = yaml.parse(text).jobs.changes;
    assert.ok(job, 'a changes job');
    assert.ok(!('if' in job), 'never skipped: a run whose every job skipped concludes `skipped`, which ship reads as not-green');
    assert.deepStrictEqual(job.permissions, { actions: 'read', contents: 'read' });
    assert.deepStrictEqual(Object.keys(job.outputs).sort(), ['browser', 'e2e']);
    assert.ok(job['timeout-minutes'] > 0);
    assert.ok(!/uses: .*changed-files|dorny|paths-filter/.test(text), 'no third-party action');
    // #886: the literal trunk expression sits in job-level env — `colab template` swaps it, the base steps read it.
    assert.ok(text.includes("      IS_TRUNK: ${{ github.ref == 'refs/heads/main' || github.ref == 'refs/heads/dev' }}"), 'IS_TRUNK literal kept at job level');
    // The jobs it gates are named in trunk-only-jobs, so a skip does not cost the dedupe gate's reuse (#511).
    assert.match(text, /# trunk-only-jobs: Deploy, Browser tests, E2E tests/);
    assert.match(text, /needs\.changes\.outputs\.browser == 'true'/);
    assert.match(text, /needs\.changes\.outputs\.e2e == 'true'/);
  });

  test(`${name}: two selection-base calls, one per class, with the adopter's job names and IS_TRUNK`, () => {
    const text = read(name);
    const b = actionStep(text, 'Browser tests selection base');
    const e = actionStep(text, 'E2E tests selection base');
    assert.deepStrictEqual(b, { id: 'browser-base', uses: 'futurelastic/colab-handbook/.github/actions/selection-base@HANDBOOK_TAG', jobs: 'Browser tests', 'run-all': '${{ env.IS_TRUNK }}' });
    assert.deepStrictEqual(e, { id: 'e2e-base', uses: 'futurelastic/colab-handbook/.github/actions/selection-base@HANDBOOK_TAG', jobs: 'E2E tests', 'run-all': '${{ env.IS_TRUNK }}' });
    const f = step(text, 'Filter paths against the selection base');
    assert.deepStrictEqual(Object.keys(f.env).sort(), ['BROWSER_FILES', 'BROWSER_KIND', 'BROWSER_PATHS', 'E2E_FILES', 'E2E_KIND', 'E2E_PATHS']);
    assert.strictEqual(f.env.BROWSER_KIND, '${{ steps.browser-base.outputs.kind }}');
    assert.strictEqual(f.env.BROWSER_FILES, '${{ steps.browser-base.outputs.files-path }}');
    assert.strictEqual(f.env.E2E_KIND, '${{ steps.e2e-base.outputs.kind }}');
    assert.strictEqual(f.env.E2E_FILES, '${{ steps.e2e-base.outputs.files-path }}');
    assert.doesNotMatch(f.script, /\bgh\b|compare\/|TRUNK|TRUNK:/, 'the filter makes no API call and has no TRUNK env');
  });

  test(`${name}: a docs-only branch push skips the browser and e2e jobs`, () => {
    const r = runFilter(name, { files: ['docs/guide.md', 'README.md', '.github/workflows/ci-heavy.yml'] });
    assert.deepStrictEqual(r.outputs, { browser: 'false', e2e: 'false' });
  });

  test(`${name}: a backend-only branch push skips the browser job`, () => {
    const r = runFilter(name, { files: [backend] });
    assert.strictEqual(r.outputs.browser, 'false');
  });

  test(`${name}: a frontend change runs the browser job`, () => {
    const r = runFilter(name, { files: [`${frontend}`, 'docs/a.md'] });
    assert.strictEqual(r.outputs.browser, 'true');
  });

  test(`${name}: a change to this workflow itself runs every class`, () => {
    assert.deepStrictEqual(runFilter(name, { files: ['.github/workflows/ci.yml'] }).outputs, { browser: 'true', e2e: 'true' });
  });

  test(`${name}: a trunk push returns selection-base all and runs everything`, () => {
    const r = runFilter(name, { kind: 'all', files: [] });
    assert.deepStrictEqual(r.outputs, { browser: 'true', e2e: 'true' });
  });

  test(`${name}: fail open — an unknown kind or an unreadable file list sets its own flag true`, () => {
    const unknown = runFilter(name, { kind: 'weird', files: ['docs/a.md'] });
    assert.deepStrictEqual(unknown.outputs, { browser: 'true', e2e: 'true' });
    assert.match(unknown.stdout, /::notice title=path-filter::/);
    const unreadableBrowser = runFilter(name, { kind: { browser: 'green', e2e: 'merge-base' }, files: { browser: null, e2e: ['docs/a.md'] } });
    assert.deepStrictEqual(unreadableBrowser.outputs, { browser: 'true', e2e: 'false' });
    assert.match(unreadableBrowser.stdout, /::notice title=path-filter::browser:/);
    const unreadableE2e = runFilter(name, { kind: { browser: 'merge-base', e2e: 'green' }, files: { browser: ['docs/a.md'], e2e: null } });
    assert.deepStrictEqual(unreadableE2e.outputs, { browser: 'false', e2e: 'true' });
    assert.match(unreadableE2e.stdout, /::notice title=path-filter::e2e:/);
  });

  test(`${name}: a glob in the list is a pattern, never expanded against the runner's files`, () => {
    // A decoy next to the changed file: were `src/*` expanded in the runner's cwd it would become `src/decoy` and miss.
    const r = runFilter(name, { files: [frontend], decoy: path.join(path.dirname(frontend), 'decoy') });
    assert.strictEqual(r.outputs.browser, 'true');
  });
}

test('the filter step is identical in the four callers except for its globs', () => {
  const strip = (n) => step(read(n), 'Filter paths against the selection base').script;
  for (const n of TEMPLATES.slice(1)) assert.strictEqual(strip(n), strip(TEMPLATES[0]));
});

const FAKE_GH = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dir = process.env.SB_FIXTURES;
const args = process.argv.slice(2);
let url = '';
let jq = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === 'api') continue;
  if (a === '-X' || a === '--method') { i++; continue; }
  if (a === '-f' || a === '--raw-field' || a === '--field') { i++; continue; }
  if (a === '-H' || a === '--header') { i++; continue; }
  if (a === '--jq' || a === '-q') { jq = args[++i]; continue; }
  if (a.startsWith('-')) continue;
  url = a;
}
const die = (m) => { process.stderr.write('fake gh: ' + m + '\n'); process.exit(1); };
const pathPart = url.split('?')[0];
let file = null, raw = false, m;
if (/\/contents\/\.github\/project\.yml$/.test(pathPart)) { file = path.join(dir, 'project.yml'); raw = true; }
else if ((m = pathPart.match(/\/actions\/runs\/(\d+)\/jobs$/))) file = path.join(dir, 'jobs-' + m[1] + '.json');
else if ((m = pathPart.match(/\/actions\/runs\/(\d+)$/))) file = path.join(dir, 'run-' + m[1] + '.json');
else if (/\/actions\/workflows\/[^/]+\/runs$/.test(pathPart)) file = path.join(dir, 'runs.json');
else if ((m = pathPart.match(/\/compare\/(.+)$/))) {
  const spec = decodeURIComponent(m[1]);
  const at = spec.indexOf('...');
  if (at < 0) die('bad compare url: ' + url);
  const safe = (s) => s.replace(/[^A-Za-z0-9._-]/g, '_');
  file = path.join(dir, 'compare-' + safe(spec.slice(0, at)) + '_' + safe(spec.slice(at + 3)) + '.json');
} else die('unmatched url: ' + url);
if (!fs.existsSync(file)) die('no fixture for ' + url + ' at ' + file);
const body = fs.readFileSync(file, 'utf8');
if (raw || !jq) { process.stdout.write(body); process.exit(0); }
const r = spawnSync('jq', ['-r', jq], { input: body, encoding: 'utf8', env: process.env });
if (r.stderr) process.stderr.write(r.stderr);
if (r.stdout) process.stdout.write(r.stdout);
process.exit(r.status === null ? 1 : r.status);`;

/**
 * Oracle 10 through the real template steps: run the real selection-base script with the template's
 * own `jobs:`/`run-all:` values, then the real filter step with the outputs it produced.
 * `green` says whether push 1 had both heavy jobs green; push 2 changed only `headFiles`.
 */
function runThroughTemplate(name, { green, headFiles }) {
  const A = 'a'.repeat(40);
  const SHA = 'b'.repeat(40);
  const MB = 'c'.repeat(40);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-filter-integ-'));
  TMP.push(dir);
  const fx = path.join(dir, 'fixtures');
  const runner = path.join(dir, 'runner');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(fx); fs.mkdirSync(runner); fs.mkdirSync(bin);
  const write = (f, v) => fs.writeFileSync(path.join(fx, f), JSON.stringify(v));
  fs.writeFileSync(path.join(fx, 'project.yml'), 'tier: B\ntrunk: dev\n');
  write('run-1000.json', { workflow_id: 77 });
  write('runs.json', { total_count: 1, workflow_runs: [{ id: 900, head_sha: A, run_started_at: '2027-01-01T10:00:00Z', head_repository: { full_name: 'o/r' }, html_url: 'https://example.test/900' }] });
  write('jobs-900.json', {
    total_count: 2,
    jobs: [
      { name: 'Browser tests', conclusion: green ? 'success' : 'failure', started_at: '2027-01-01T10:00:05Z' },
      { name: 'E2E tests', conclusion: green ? 'success' : 'failure', started_at: '2027-01-01T10:00:05Z' },
    ],
  });
  const cmp = (mb, files) => ({ status: 'ahead', behind_by: 0, merge_base_commit: { sha: mb }, files: files.map((filename) => ({ filename })) });
  const frontend = { 'ci-node.yml': 'src/App.tsx', 'ci-laravel.yml': 'resources/js/app.tsx', 'ci-python.yml': 'static/app.js', 'ci-call.yml': 'src/App.tsx' }[name];
  write('compare-dev_' + SHA + '.json', cmp(MB, [frontend, 'docs/guide.md']));
  write('compare-dev_' + A + '.json', cmp(MB, []));
  write('compare-' + A + '_' + SHA + '.json', cmp(A, headFiles));
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}\n${FAKE_GH}\n`, { mode: 0o755 });

  const text = read(name);
  const fstep = step(text, 'Filter paths against the selection base');
  const runBase = (stepName) => {
    const call = actionStep(text, stepName);
    const out = path.join(dir, `out-${call.id}`);
    fs.writeFileSync(out, '');
    const r = spawnSync(BASH, [SCRIPT], {
      cwd: dir, encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`, SB_FIXTURES: fx,
        GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch', GITHUB_REF: 'refs/heads/feature/x',
        GITHUB_REF_NAME: 'feature/x', GITHUB_SHA: SHA, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1000',
        RUNNER_TEMP: runner, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'sum'), GH_TOKEN: 'x',
        COLAB_BASE_JOBS: call.jobs, COLAB_BASE_RUN_ALL: 'false', COLAB_BASE_SELECTOR_PATHS: '',
      },
    });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    return Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
  };
  const b = runBase('Browser tests selection base');
  const e = runBase('E2E tests selection base');
  const out = path.join(dir, 'filter-out');
  fs.writeFileSync(out, '');
  const r = spawnSync(BASH, ['-c', fstep.script], {
    cwd: dir, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, 'filter-sum'),
      BROWSER_PATHS: fstep.env.BROWSER_PATHS, E2E_PATHS: fstep.env.E2E_PATHS,
      BROWSER_KIND: b.kind, BROWSER_FILES: b['files-path'] || '',
      E2E_KIND: e.kind, E2E_FILES: e['files-path'] || '',
    },
  });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  const outputs = Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  return { outputs, browserKind: b.kind, browserBase: b.base, e2eKind: e.kind };
}

test('#886 oracle 10: browser red then docs-only → browser runs; browser green then docs-only → browser skips', () => {
  for (const name of TEMPLATES) {
    const red = runThroughTemplate(name, { green: false, headFiles: ['docs/guide.md'] });
    assert.strictEqual(red.browserKind, 'merge-base', `${name}: no green run → merge base`);
    assert.strictEqual(red.outputs.browser, 'true', `${name}: browser red at push 1, docs-only push 2 still runs browser`);
    const green = runThroughTemplate(name, { green: true, headFiles: ['docs/guide.md'] });
    assert.strictEqual(green.browserKind, 'green', `${name}: green run at push 1 is the base`);
    assert.strictEqual(green.outputs.browser, 'false', `${name}: docs-only since green skips browser`);
    assert.strictEqual(green.outputs.e2e, 'false', `${name}: docs-only since green skips e2e`);
  }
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
  const r = runFilter('ci-node.yml', { files: ['functions/api.js'] });
  assert.deepStrictEqual(r.outputs, { browser: 'true', e2e: 'true' });
});
