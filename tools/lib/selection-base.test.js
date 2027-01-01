'use strict';
/**
 * selection-base (#886): the commit a path selection compares with, computed once per job.
 *
 * `.github/actions/selection-base/base.sh` is run through the composite action's env mapping
 * against a fake `gh` (fixtures are real GitHub API JSON shapes; the script's own jq runs through
 * the `jq` binary). Every unreadable or unknown case runs everything; every rejection falls back
 * to the merge base with trunk. Each test pins one guard — remove the guard and it fails.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, '.github/actions/selection-base/base.sh');
const ACTION_YML = path.join(REPO_ROOT, '.github/actions/selection-base/action.yml');
const BASH = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

const SHA = 'b'.repeat(40);
const A = 'a'.repeat(40);
const MB = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const RUN_ID = '1000';
const CAND = '900';

const FAKE_GH = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dir = process.env.SB_FIXTURES;
const log = process.env.SB_LOG;
const args = process.argv.slice(2);
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\n');
let url = '';
let jq = null;
let method = 'GET';
const fields = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === 'api') continue;
  if (a === '-X' || a === '--method') { method = args[++i]; continue; }
  if (a === '-f' || a === '--raw-field' || a === '--field') { const kv = args[++i] || ''; const at = kv.indexOf('='); fields[kv.slice(0, at)] = kv.slice(at + 1); continue; }
  if (a === '-H' || a === '--header') { i++; continue; }
  if (a === '--jq' || a === '-q') { jq = args[++i]; continue; }
  if (a.startsWith('-')) continue;
  url = a;
}
const die = (m) => { process.stderr.write('fake gh: ' + m + '\n'); process.exit(1); };
if (!dir) die('SB_FIXTURES missing');
const parts = url.split('?');
const pathPart = parts[0];
let file = null;
let raw = false;
let m;
if (/\/contents\/\.github\/project\.yml$/.test(pathPart)) {
  file = path.join(dir, 'project.yml');
  raw = true;
} else if ((m = pathPart.match(/\/actions\/runs\/(\d+)\/jobs$/))) {
  file = path.join(dir, 'jobs-' + m[1] + '.json');
} else if ((m = pathPart.match(/\/actions\/runs\/(\d+)$/))) {
  file = path.join(dir, 'run-' + m[1] + '.json');
} else if (/\/actions\/workflows\/[^/]+\/runs$/.test(pathPart)) {
  file = path.join(dir, 'runs.json');
} else if ((m = pathPart.match(/\/compare\/(.+)$/))) {
  const spec = decodeURIComponent(m[1]);
  const at = spec.indexOf('...');
  if (at < 0) die('bad compare url: ' + url);
  const safe = (s) => s.replace(/[^A-Za-z0-9._-]/g, '_');
  file = path.join(dir, 'compare-' + safe(spec.slice(0, at)) + '_' + safe(spec.slice(at + 3)) + '.json');
} else {
  die('unmatched url: ' + url);
}
if (!fs.existsSync(file)) die('no fixture for ' + url + ' at ' + file);
const body = fs.readFileSync(file, 'utf8');
if (raw || !jq) { process.stdout.write(body); process.exit(0); }
const r = spawnSync('jq', ['-r', jq], { input: body, encoding: 'utf8', env: process.env });
if (r.stderr) process.stderr.write(r.stderr);
if (r.stdout) process.stdout.write(r.stdout);
process.exit(r.status === null ? 1 : r.status);`;

const greenRun = (over = {}) => ({
  id: Number(CAND), head_sha: A, run_started_at: '2027-01-01T10:00:00Z',
  head_repository: { full_name: 'o/r' }, html_url: 'https://example.test/900', ...over,
});
const greenJobs = (jobs) => ({
  total_count: (jobs || [{ name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T10:00:05Z' }]).length,
  jobs: jobs || [{ name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T10:00:05Z' }],
});
const cmp = ({ status = 'ahead', behind_by = 0, mb = MB, files = ['docs/readme.md'] } = {}) => ({
  status, behind_by, merge_base_commit: { sha: mb },
  files: files.map((f) => (typeof f === 'string' ? { filename: f } : f)),
});
const cmpKey = (base, head) => `compare-${base.replace(/[^A-Za-z0-9._-]/g, '_')}_${head.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;

function which(cmd) {
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, cmd);
    try { if (fs.accessSync(p, fs.constants.X_OK) === undefined) return p; } catch (_) {}
  }
  return null;
}

/**
 * Build a fixture and run base.sh once.
 * opts.project: string | null (null = unreadable)
 * opts.run: object | null (null = unreadable workflow id read)
 * opts.runs: array | null (null = unreadable run listing)
 * opts.jobs: { [id]: object | null } (null = unreadable job listing); defaults to CAND green
 * opts.compares: { '<base>...<head>': object | null } (null = unreadable compare); defaults below
 * opts.env: env overrides; opts.noGh: run with PATH holding no gh.
 */
function runCase(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-base-'));
  TMP.push(dir);
  const fx = path.join(dir, 'fixtures');
  const runner = path.join(dir, 'runner');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(fx); fs.mkdirSync(runner); fs.mkdirSync(bin);
  const out = path.join(dir, 'out');
  const summary = path.join(dir, 'summary');
  const log = path.join(dir, 'gh.log');
  fs.writeFileSync(out, ''); fs.writeFileSync(summary, '');

  const project = opts.project === undefined ? 'tier: B\ntrunk: dev\n' : opts.project;
  if (project !== null) fs.writeFileSync(path.join(fx, 'project.yml'), project);
  const runJson = opts.run === undefined ? { workflow_id: 77 } : opts.run;
  if (runJson !== null) fs.writeFileSync(path.join(fx, `run-${RUN_ID}.json`), JSON.stringify(runJson));
  const runsJson = opts.runs === undefined ? { total_count: 1, workflow_runs: [greenRun()] } : opts.runs;
  if (runsJson !== null) fs.writeFileSync(path.join(fx, 'runs.json'), JSON.stringify(runsJson));
  const jobs = opts.jobs === undefined ? { [CAND]: greenJobs() } : opts.jobs;
  for (const [id, j] of Object.entries(jobs)) if (j !== null) fs.writeFileSync(path.join(fx, `jobs-${id}.json`), JSON.stringify(j));
  const compares = {
    [`dev...${SHA}`]: cmp({ files: ['src/app.js', 'server/a.js'] }),
    [`${A}...${SHA}`]: cmp({ mb: A, files: ['docs/readme.md'] }),
    [`dev...${A}`]: cmp({ mb: MB, files: [] }),
    ...(opts.compares || {}),
  };
  for (const [key, c] of Object.entries(compares)) {
    if (c === null) continue;
    const [base, head] = key.split('...');
    fs.writeFileSync(path.join(fx, cmpKey(base, head)), JSON.stringify(c));
  }

  let env = {
    PATH: `${bin}:${process.env.PATH}`,
    SB_FIXTURES: fx, SB_LOG: log,
    GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch', GITHUB_REF: 'refs/heads/feature/x',
    GITHUB_REF_NAME: 'feature/x', GITHUB_SHA: SHA, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: RUN_ID,
    RUNNER_TEMP: runner, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary, GH_TOKEN: 'x',
    COLAB_BASE_JOBS: 'Browser tests', COLAB_BASE_RUN_ALL: 'false', COLAB_BASE_SELECTOR_PATHS: '',
    ...(opts.env || {}),
  };
  if (opts.noGh) {
    const rbin = path.join(dir, 'rbin');
    fs.mkdirSync(rbin);
    for (const cmd of ['mktemp', 'rm', 'tr', 'cat']) {
      const p = which(cmd);
      assert.ok(p, `missing ${cmd}`);
      fs.symlinkSync(p, path.join(rbin, cmd));
    }
    env.PATH = rbin;
  } else {
    fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}\n${FAKE_GH}\n`, { mode: 0o755 });
  }

  const r = spawnSync(BASH, [SCRIPT], { cwd: dir, encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, `base.sh must always exit 0: ${r.stderr}\n${r.stdout}`);
  const outputs = {};
  for (const line of fs.readFileSync(out, 'utf8').split('\n')) {
    if (!line) continue;
    const at = line.indexOf('=');
    outputs[line.slice(0, at)] = line.slice(at + 1);
  }
  const filesPath = outputs['files-path'] || '';
  const files = filesPath && fs.existsSync(filesPath) ? fs.readFileSync(filesPath, 'utf8').split('\n').filter(Boolean) : [];
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return {
    status: r.status, stdout: r.stdout, stderr: r.stderr, outputs, files, calls,
    summary: fs.readFileSync(summary, 'utf8'), runner, filesPath,
  };
}

const apiCalls = (r) => r.calls.filter((a) => a[0] === 'api');

test('base.sh holds no ${{ (ci-light.yml carries the same text in an env: block), and the action maps its inputs', () => {
  const sh = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(!sh.includes('${{'), 'base.sh must not contain a GitHub expression');
  const action = fs.readFileSync(ACTION_YML, 'utf8');
  assert.match(action, /^runs:\n {2}using: composite$/m);
  assert.match(action, /^ {6}id: base$/m);
  assert.match(action, /^ {8}COLAB_BASE_JOBS: \$\{\{ inputs\.jobs \}\}$/m);
  assert.match(action, /^ {8}COLAB_BASE_RUN_ALL: \$\{\{ inputs\.run-all \}\}$/m);
  assert.match(action, /^ {8}COLAB_BASE_SELECTOR_PATHS: \$\{\{ inputs\.selector-paths \}\}$/m);
  assert.match(action, /run: bash "\$GITHUB_ACTION_PATH\/base\.sh"/);
  for (const k of ['kind', 'base', 'files-path', 'reason']) {
    assert.ok(action.includes(`value: \${{ steps.base.outputs.${k} }}`), `output ${k}`);
  }
  for (const k of ['jobs', 'run-all', 'selector-paths']) assert.match(action, new RegExp(`^  ${k}:$`, 'm'));
});

test('green then a small change compares with the green commit and lists the changed paths', () => {
  const r = runCase();
  assert.strictEqual(r.outputs.kind, 'green');
  assert.strictEqual(r.outputs.base, A);
  assert.deepStrictEqual(r.files, ['docs/readme.md']);
  assert.ok(r.filesPath.startsWith(r.runner + path.sep), 'files-path is under RUNNER_TEMP');
  assert.match(r.outputs.reason, new RegExp(CAND));
  assert.match(r.summary, new RegExp(`kind: \`green\``));
  assert.match(r.summary, new RegExp(`base: \`${A}\``));
  assert.match(r.summary, new RegExp(`run: \`${CAND}\``));
  assert.match(r.summary, /- why: /);
  // The listing query is a GET with the branch as an encoded field, excluding this run.
  const listing = r.calls.find((a) => a.some((x) => /\/actions\/workflows\/[^/]+\/runs$/.test(x)));
  assert.ok(listing, 'run listing called');
  assert.ok(listing.includes('-X') && listing.includes('GET'), 'listing must be -X GET');
  assert.ok(listing.includes('branch=feature/x'), `branch passed as -f: ${listing.join(' ')}`);
  assert.ok(listing.includes('event=push'), 'event filtered to push');
  assert.ok(listing.includes('per_page=10'), 'newest 10 runs');
});

test('a rename contributes both names to the files list', () => {
  const r = runCase({
    compares: {
      [`${A}...${SHA}`]: cmp({ mb: A, files: [{ filename: 'docs/new.md', previous_filename: 'src/old.js' }] }),
    },
  });
  assert.strictEqual(r.outputs.kind, 'green');
  assert.deepStrictEqual(r.files, ['docs/new.md', 'src/old.js']);
});

for (const [label, opts] of [
  ['red', { jobs: { [CAND]: greenJobs([{ name: 'Browser tests', conclusion: 'failure', started_at: '2027-01-01T10:00:05Z' }]) } }],
  ['skipped', { jobs: { [CAND]: greenJobs([{ name: 'Browser tests', conclusion: 'skipped', started_at: '2027-01-01T10:00:05Z' }]) } }],
  ['carried over (started before the run)', { jobs: { [CAND]: greenJobs([{ name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T09:59:59Z' }]) } }],
  ['unreadable run_started_at', {
    runs: { total_count: 1, workflow_runs: [greenRun({ run_started_at: '' })] },
  }],
  ['unreadable job started_at', { jobs: { [CAND]: greenJobs([{ name: 'Browser tests', conclusion: 'success', started_at: '' }]) } }],
  ['rebased (diverged)', { compares: { [`${A}...${SHA}`]: cmp({ status: 'diverged', behind_by: 2, mb: A }) } }],
  ['behind', { compares: { [`${A}...${SHA}`]: cmp({ behind_by: 1, mb: A }) } }],
  ['trunk merged in (merge base moved)', { compares: { [`dev...${A}`]: cmp({ mb: OTHER, files: [] }) } }],
  ['unreadable run list', { runs: null }],
  ['unreadable job list', { jobs: { [CAND]: null } }],
  ['300 files since the green commit', {
    compares: { [`${A}...${SHA}`]: cmp({ mb: A, files: Array.from({ length: 300 }, (_, i) => `docs/f${i}.md`) }) },
  }],
  ['lockfile at depth', { compares: { [`${A}...${SHA}`]: cmp({ mb: A, files: ['apps/web/package.json'] }) } }],
  ['workflow change', { compares: { [`${A}...${SHA}`]: cmp({ mb: A, files: ['.github/workflows/ci.yml'] }) } }],
  ['selector change', {
    env: { COLAB_BASE_SELECTOR_PATHS: 'tools/lib/*.js' },
    compares: { [`${A}...${SHA}`]: cmp({ mb: A, files: ['tools/lib/a/b.js'] }) },
  }],
  ['one shard of two with the same name failed', {
    jobs: { [CAND]: greenJobs([
      { name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T10:00:05Z' },
      { name: 'Browser tests', conclusion: 'failure', started_at: '2027-01-01T10:00:05Z' },
    ]) },
  }],
  ['one of two given names never green', {
    env: { COLAB_BASE_JOBS: 'Browser tests\nE2E tests' },
  }],
  ['ship-batch ref', { env: { GITHUB_REF_NAME: 'ship-batch/2027-01', GITHUB_REF: 'refs/heads/ship-batch/2027-01' } }],
  ['empty jobs', { env: { COLAB_BASE_JOBS: '  \n' } }],
]) {
  test(`falls back to the merge base: ${label}`, () => {
    const r = runCase(opts);
    assert.strictEqual(r.outputs.kind, 'merge-base');
    assert.strictEqual(r.outputs.base, MB);
    assert.deepStrictEqual(r.files, ['src/app.js', 'server/a.js']);
    assert.ok(r.filesPath.startsWith(r.runner + path.sep));
    assert.match(r.summary, /kind: `merge-base`/);
    assert.match(r.summary, new RegExp(`base: \`${MB}\``));
  });
}

test('a selector control: an unrelated file change still keeps the green base', () => {
  const r = runCase({
    env: { COLAB_BASE_SELECTOR_PATHS: 'tools/lib/*.js' },
    compares: { [`${A}...${SHA}`]: cmp({ mb: A, files: ['src/app.js'] }) },
  });
  assert.strictEqual(r.outputs.kind, 'green');
  assert.strictEqual(r.outputs.base, A);
});

test('a job list cut at 100 does not qualify — the search passes over it', () => {
  const older = { total_count: 1, workflow_runs: [greenRun({ id: 899, head_sha: A })] };
  const r = runCase({
    runs: older,
    jobs: {
      899: { total_count: 101, jobs: Array.from({ length: 100 }, () => ({ name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T10:00:05Z' })) },
    },
  });
  assert.strictEqual(r.outputs.kind, 'merge-base');
});

test('a newer non-qualifying run is passed over for the older green run on the branch', () => {
  const r = runCase({
    runs: { total_count: 2, workflow_runs: [greenRun({ id: 901, head_sha: A }), greenRun()] },
    jobs: {
      901: greenJobs([{ name: 'Browser tests', conclusion: 'failure', started_at: '2027-01-01T10:00:05Z' }]),
      900: greenJobs(),
    },
  });
  assert.strictEqual(r.outputs.kind, 'green');
  assert.strictEqual(r.outputs.base, A);
  assert.match(r.summary, /run: `900`/);
});

test('two named jobs both passing qualify; both shards of one name passing qualify', () => {
  const r = runCase({
    env: { COLAB_BASE_JOBS: 'Browser tests\nE2E tests' },
    jobs: {
      [CAND]: greenJobs([
        { name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T10:00:05Z' },
        { name: 'Browser tests', conclusion: 'success', started_at: '2027-01-01T10:00:06Z' },
        { name: 'E2E tests', conclusion: 'success', started_at: '2027-01-01T10:00:07Z' },
      ]),
    },
  });
  assert.strictEqual(r.outputs.kind, 'green');
  assert.strictEqual(r.outputs.base, A);
});

test('an identical candidate gives kind green with an empty files list', () => {
  const r = runCase({
    runs: { total_count: 1, workflow_runs: [greenRun({ head_sha: SHA })] },
    compares: {
      [`dev...${SHA}`]: cmp({ mb: MB, files: ['docs/a.md'] }),
      [`${SHA}...${SHA}`]: cmp({ status: 'identical', behind_by: 0, mb: SHA, files: [] }),
    },
  });
  assert.strictEqual(r.outputs.kind, 'green');
  assert.strictEqual(r.outputs.base, SHA);
  assert.deepStrictEqual(r.files, []);
  assert.ok(r.filesPath.startsWith(r.runner + path.sep), 'empty list still has a files-path');
});

test('299 files since the green commit keeps green; a 299-path merge-base diff is still handed over', () => {
  const green = runCase({
    compares: { [`${A}...${SHA}`]: cmp({ mb: A, files: Array.from({ length: 299 }, (_, i) => `docs/f${i}.md`) }) },
  });
  assert.strictEqual(green.outputs.kind, 'green');
  assert.strictEqual(green.files.length, 299);
  const base = runCase({
    jobs: { [CAND]: greenJobs([{ name: 'Browser tests', conclusion: 'failure', started_at: '2027-01-01T10:00:05Z' }]) },
    compares: { [`dev...${SHA}`]: cmp({ mb: MB, files: Array.from({ length: 299 }, (_, i) => `src/f${i}.js`) }) },
  });
  assert.strictEqual(base.outputs.kind, 'merge-base');
  assert.strictEqual(base.files.length, 299);
});

for (const [label, opts] of [
  ['run-all is set', { env: { COLAB_BASE_RUN_ALL: 'true' } }],
  ['push to trunk (dev) without run-all', { env: { GITHUB_REF_NAME: 'dev', GITHUB_REF: 'refs/heads/dev' } }],
  ['push to main where trunk is dev', { env: { GITHUB_REF_NAME: 'main', GITHUB_REF: 'refs/heads/main' } }],
  ['tag push', { env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF: 'refs/tags/v1.0.0', GITHUB_REF_NAME: 'v1.0.0' } }],
  ['workflow_dispatch', { env: { GITHUB_EVENT_NAME: 'workflow_dispatch' } }],
  ['schedule', { env: { GITHUB_EVENT_NAME: 'schedule' } }],
  ['no gh', { noGh: true }],
  ['project.yml unreadable', { project: null }],
  ['project.yml with no trunk:', { project: 'tier: B\nstack: node\n' }],
  ['unreadable merge base', { compares: { [`dev...${SHA}`]: null } }],
  ['empty merge-base file list', { compares: { [`dev...${SHA}`]: cmp({ mb: MB, files: [] }) } }],
  ['300 files on the merge-base diff', {
    compares: { [`dev...${SHA}`]: cmp({ mb: MB, files: Array.from({ length: 300 }, (_, i) => `src/f${i}.js`) }) },
  }],
]) {
  test(`runs everything: ${label}`, () => {
    const r = runCase(opts);
    assert.strictEqual(r.outputs.kind, 'all');
    assert.strictEqual(r.outputs.base, '');
    assert.strictEqual(r.outputs['files-path'], '');
    assert.strictEqual(r.filesPath, '');
    assert.match(r.summary, /kind: `all`/);
    assert.match(r.summary, /- why: /);
  });
}

test('a push to trunk without run-all is all even though the ref has green runs', () => {
  const r = runCase({ env: { GITHUB_REF_NAME: 'dev', GITHUB_REF: 'refs/heads/dev', COLAB_BASE_RUN_ALL: 'false' } });
  assert.strictEqual(r.outputs.kind, 'all');
  assert.ok(apiCalls(r).every((a) => a.some((x) => x.includes('/contents/.github/project.yml'))), 'only project.yml is read before the ref check');
});

test('trunk dev merged into a branch of a main + dev repo gives the merge base, never the green commit', () => {
  const r = runCase({
    project: 'trunk: dev\n',
    env: { GITHUB_REF_NAME: 'feature/x', GITHUB_REF: 'refs/heads/feature/x' },
    compares: { [`dev...${A}`]: cmp({ mb: OTHER, files: [] }) },
  });
  assert.strictEqual(r.outputs.kind, 'merge-base');
  assert.strictEqual(r.outputs.base, MB);
});

test('a pull_request event compares with the merge base, never a green push run', () => {
  const r = runCase({ env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge', GITHUB_REF_NAME: '1/merge' } });
  assert.strictEqual(r.outputs.kind, 'merge-base');
  assert.strictEqual(r.outputs.base, MB);
});

test('every API refusal still exits 0 and names its reason', () => {
  for (const opts of [
    { run: null },
    { runs: null },
    { jobs: { [CAND]: null } },
    { compares: { [`${A}...${SHA}`]: null } },
    { compares: { [`dev...${A}`]: null } },
  ]) {
    const r = runCase(opts);
    assert.strictEqual(r.status, 0);
    assert.ok(['merge-base', 'all'].includes(r.outputs.kind), `kind ${r.outputs.kind}`);
    assert.ok(r.outputs.reason.length > 0);
    assert.match(r.stdout, /::notice title=selection-base::/);
  }
});

test('the summary names the base and the reason on a merge-base result', () => {
  const r = runCase({ jobs: { [CAND]: greenJobs([{ name: 'Browser tests', conclusion: 'failure', started_at: '2027-01-01T10:00:05Z' }]) } });
  assert.strictEqual(r.outputs.kind, 'merge-base');
  assert.match(r.summary, new RegExp(`base: \`${MB}\``));
  assert.match(r.summary, /- why: /);
  assert.match(r.outputs.reason, /merge base/);
});
