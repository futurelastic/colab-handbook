'use strict';
/**
 * #878: the opt-in page limits block in templates/ci-node.yml.
 *
 * As shipped the block is commented out, so no adopter's checks change on an update. Switched on, it
 * holds two twins of one job name: the branch twin starts beside the call (`ci`) with no `needs:`, and
 * the trunk twin waits for `ci` only to skip when the gate says `tested`. One Lighthouse run per page
 * asserts accessibility, page weight and request count — never a performance score.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('./yaml.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(REPO_ROOT, 'templates', name), 'utf8');

/** The template's own adoption recipe: remove `  # ` between the page limits fences. */
function uncommentPageLimits(text) {
  let inside = false;
  return text.split('\n').map((l) => {
    if (/^  ##>>> page limits/.test(l)) { inside = true; return l; }
    if (/^  ##<<< page limits/.test(l)) { inside = false; return l; }
    return inside ? l.replace(/^  # ?/, '  ') : l;
  }).join('\n');
}

/** Evaluates a GitHub Actions `if:` expression for the inputs this block reads. */
function evalIf(expr, { ref, result = 'success', tested = 'false' }) {
  const body = expr.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
    .replace(/cancelled\(\)/g, 'false')
    .replace(/github\.ref/g, JSON.stringify(ref))
    .replace(/needs\.ci\.result/g, JSON.stringify(result))
    .replace(/needs\.ci\.outputs\.tested/g, JSON.stringify(tested));
  return Boolean(new Function(`return (${body})`)());
}

/** The text of one top-level job, from its key up to the next job or the end of the text. */
function jobText(adopted, id) {
  const lines = adopted.split('\n');
  const at = lines.findIndex((l) => l === `  ${id}:`);
  assert.notStrictEqual(at, -1, `job ${id} exists`);
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    if (/^  (?:[a-zA-Z0-9_-]+:|##<<<)/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(at, end).join('\n');
}

test('as shipped, the page limits block is commented out and changes no job (#878)', () => {
  const text = read('ci-node.yml');
  const doc = yaml.parse(text);
  assert.deepStrictEqual(Object.keys(doc.jobs), ['ci', 'changes']);
  assert.match(text, /^  ##>>> page limits /m);
  assert.match(text, /^  ##<<< page limits$/m);
  assert.doesNotMatch(text, /^  page-limits:/m);
});

test('switched on, the twins earn their names: branch beside the call, trunk skipped when tested (#878)', () => {
  const adopted = uncommentPageLimits(read('ci-node.yml'));
  const doc = yaml.parse(adopted);
  assert.ok(doc.jobs['page-limits'] && doc.jobs['page-limits-trunk'], 'both twins are jobs');
  const b = doc.jobs['page-limits'];
  const t = doc.jobs['page-limits-trunk'];

  // One display name, identical bodies below `if:` — the #734 twin contract.
  assert.strictEqual(b.name, 'Page limits');
  assert.strictEqual(t.name, 'Page limits');
  const body = (id) => jobText(adopted, id).split('\n').filter((l) => !/^    (needs|if):/.test(l)).slice(1).join('\n').replace(/\s+$/, '');
  assert.strictEqual(body('page-limits'), body('page-limits-trunk'));
  assert.ok(b.if !== t.if, 'each twin has its own condition');

  // The branch twin starts beside the call and never waits for the suite.
  assert.ok(!('needs' in b), 'a branch push starts beside ci');
  const branch = 'refs/heads/feat/page-limits-878';
  assert.strictEqual(evalIf(b.if, { ref: branch }), true);
  assert.strictEqual(evalIf(b.if, { ref: 'refs/heads/ship-batch/abc1234' }), true, 'ship-batch/** runs it too');
  for (const ref of ['refs/heads/main', 'refs/heads/dev']) assert.strictEqual(evalIf(b.if, { ref }), false, `${ref} is trunk`);

  // The trunk twin waits for ci only to read the gate's answer, and skips when tested.
  assert.strictEqual(t.needs, 'ci');
  for (const ref of ['refs/heads/main', 'refs/heads/dev']) {
    assert.strictEqual(evalIf(t.if, { ref, tested: 'true' }), false, 'trunk skips when the gate says tested');
    assert.strictEqual(evalIf(t.if, { ref, tested: 'false', result: 'success' }), true, 'trunk runs when the gate could not decide');
    assert.strictEqual(evalIf(t.if, { ref, tested: 'false', result: 'failure' }), false, 'never on a red call');
  }
  assert.strictEqual(evalIf(t.if, { ref: branch, tested: 'false' }), false, 'the branch twin owns non-trunk refs');
});

test('the page limits block states where a performance score belongs and computes only page properties (#878)', () => {
  const text = read('ci-node.yml');
  const block = text.slice(text.search(/^  ##>>> page limits /m), text.search(/^  ##<<< page limits$/m));
  assert.match(block, /NEVER a performance score/);
  assert.match(block, /scheduled workflow/);
  assert.match(block, /reads that machine's benchmark first/);
  assert.match(block, /never on a push/);
  assert.match(block, /--only-categories=accessibility,performance/);
  assert.match(block, /total-byte-weight/);
  assert.match(block, /network-requests/);
  assert.doesNotMatch(block, /categories\.performance/, 'the performance score is computed for its audits but never read');
  // The shared runtime is pinned to an inline node script that fails the step on any limit.
  assert.match(block, /MIN_ACCESSIBILITY/);
  assert.match(block, /MAX_BYTES/);
  assert.match(block, /MAX_REQUESTS/);
});

test('colab template ci-node: the copy parses with the block off and on (#878)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-page-limits-'));
  try {
    const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.github', 'project.yml'), 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\n');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","scripts":{"test":"node -e 0"}}');
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tools', 'colab'), 'template', 'ci-node', '--dest', '.github/workflows/ci.yml'],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const copy = fs.readFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'utf8');

    const off = yaml.parse(copy);
    assert.ok(off.jobs.ci && off.jobs.changes, 'a valid workflow with the block off');
    assert.ok(!off.jobs['page-limits'] && !off.jobs['page-limits-trunk'], 'the block is off as shipped');

    const on = yaml.parse(uncommentPageLimits(copy));
    assert.ok(on.jobs['page-limits'] && on.jobs['page-limits-trunk'], 'a valid workflow with the block on');
    assert.strictEqual(on.jobs['page-limits'].name, on.jobs['page-limits-trunk'].name);
    // The copy already names this repo's trunk (main) in both conditions.
    assert.match(copy, /^  #   if: \$\{\{ !cancelled\(\) && !\(github\.ref == 'refs\/heads\/main'\) \}\}$/m);
    assert.match(copy, /^  #   if: \$\{\{ !cancelled\(\) && \(github\.ref == 'refs\/heads\/main'\) && needs\.ci\.result == 'success' && needs\.ci\.outputs\.tested != 'true' \}\}$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- #884: a taken port fails the step; the server the step started is stopped either way ---

/** The `run:` script of one step (`- name: <name>`) — same shape as the other CI-template tests. */
function stepScript(text, name) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `step "${name}" not found`);
  const stepIndent = lines[at].indexOf('-');
  let runAt = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= stepIndent) break;
    if (/^\s*run: \|\s*$/.test(l)) { runAt = i; break; }
  }
  assert.ok(runAt >= 0, `step "${name}" has no run: | block`);
  const runIndent = lines[runAt].indexOf('run:');
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.indexOf(l.trim()) <= runIndent) break;
    body.push(l);
  }
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.indexOf(l.trim())));
  return body.map((l) => l.slice(indent)).join('\n');
}

const FAKE_NPX = `#!/bin/sh
if [ "$1" = "--yes" ] && [ "$2" = "serve" ]; then
  shift 2
  port=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "-l" ]; then port="$2"; shift 2; else shift; fi
  done
  echo "serve" >> "$FAKE_LOG"
  node "$FAKE_SERVE" "$port" &
  child=$!
  wait "$child"
  exit $?
fi
if [ "$1" = "--yes" ] && [ "$2" = "lighthouse" ]; then
  echo "lighthouse $3" >> "$FAKE_LOG"
  out=""
  for a in "$@"; do
    case "$a" in --output-path=*) out="\${a#--output-path=}" ;; esac
  done
  node -e '
    const fs = require("fs");
    fs.writeFileSync(process.argv[1], JSON.stringify({
      categories: { accessibility: { score: Number(process.env.FAKE_A11Y || "1") } },
      audits: {
        "total-byte-weight": { numericValue: Number(process.env.FAKE_BYTES || "100") },
        "network-requests": { details: { items: new Array(Number(process.env.FAKE_REQUESTS || "1")).fill({}) } }
      }
    }));
  ' "$out"
  exit 0
fi
exit 2
`;

// What `npx serve` does in the wild: it spawns the real server as a child and waits on it.
const FAKE_SERVE = `'use strict';
const net = require('net');
const srv = net.createServer((s) => {
  s.end('HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nok');
});
srv.on('error', () => process.exit(1));
srv.listen(Number(process.argv[2]), '127.0.0.1');
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = require('net').createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

/** Resolves true when nothing is listening on 127.0.0.1:port (reuseAddr so TIME_WAIT cannot mask). */
function portIsFree(port) {
  return new Promise((resolve) => {
    const s = require('net').createServer();
    s.once('error', () => resolve(false));
    s.listen({ port, host: '127.0.0.1', reuseAddr: true }, () => s.close(() => resolve(true)));
  });
}

function fakeRunEnv(root, port) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npx'), FAKE_NPX, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'fake-serve.js'), FAKE_SERVE);
  return {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_LOG: path.join(root, 'log.txt'),
    FAKE_SERVE: path.join(root, 'fake-serve.js'),
    RUNNER_TEMP: root,
    PAGES: '/\n',
    MAX_BYTES: '600000',
    MAX_REQUESTS: '40',
    MIN_ACCESSIBILITY: '0.95',
  };
}

function pageLimitsScript(port) {
  const adopted = uncommentPageLimits(read('ci-node.yml'));
  const script = stepScript(adopted, 'Page limits');
  assert.match(script, /4173/, 'the shipped port is 4173');
  return script.replace(/4173/g, String(port));
}

const runPageLimits = (script, env) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env, timeout: 60000 });

test('a port already in use fails the step naming the port, before any server or Lighthouse runs (#884)', async () => {
  const port = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-limits-busy-'));
  const blocker = require('net').createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(port, '127.0.0.1', resolve);
  });
  try {
    const env = fakeRunEnv(root, port);
    const script = pageLimitsScript(port);
    assert.doesNotMatch(script, /npx --yes serve -l /, 'no port-switching invocation: -l must be paired with --no-port-switching');
    assert.match(script, /--no-port-switching/);
    const r = runPageLimits(script, env);
    assert.notStrictEqual(r.status, 0, `expected failure, got 0:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout + r.stderr, new RegExp(`127\\.0\\.0\\.1:${port} is already in use`), 'the message names the port');
    const log = fs.existsSync(env.FAKE_LOG) ? fs.readFileSync(env.FAKE_LOG, 'utf8') : '';
    assert.doesNotMatch(log, /lighthouse/, 'no page was measured against the other server');
    assert.doesNotMatch(log, /^serve$/m, 'serve was never started');
    // The other server is untouched.
    assert.strictEqual(await portIsFree(port), false, 'the pre-existing server still owns the port');
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a passing run measures every page and leaves nothing listening on the port (#884)', async () => {
  const port = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-limits-pass-'));
  try {
    const env = fakeRunEnv(root, port);
    const r = runPageLimits(pageLimitsScript(port), env);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const log = fs.readFileSync(env.FAKE_LOG, 'utf8');
    assert.match(log, /^serve$/m);
    assert.match(log, /^lighthouse http:\/\/127\.0\.0\.1:\d+\/$/m);
    assert.match(r.stdout + r.stderr, new RegExp(`/: bytes=100 requests=1 accessibility=1`));
    assert.strictEqual(await portIsFree(port), true, 'the server this step started is stopped on success');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failing run (a limit exceeded) still stops the server the step started (#884)', async () => {
  const port = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-limits-fail-'));
  try {
    const env = { ...fakeRunEnv(root, port), MAX_BYTES: '1' };
    const r = runPageLimits(pageLimitsScript(port), env);
    assert.notStrictEqual(r.status, 0, 'a limit over the threshold fails the run');
    assert.match(r.stdout + r.stderr, /::error::\/: bytes 100 > 1/);
    assert.strictEqual(await portIsFree(port), true, 'the server this step started is stopped on failure');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
