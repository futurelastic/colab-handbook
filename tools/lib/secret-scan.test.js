'use strict';
/**
 * Unit tests for lib/secret-scan.js (#606) — the secret check `colab ship` runs on a docs-only
 * change. The CLI wiring is tested end to end in ship-docs-only-ci.test.js.
 *
 * Every credential-shaped fixture is assembled at run time, so no scanner reading this file (the
 * repo's own gitleaks job included) finds one in it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('./secret-scan');

const j = (...p) => p.join('');
const L = (text, file = 'README.md', line = 1) => ({ file, line, text });
const rules = (text, terms) => s.scanLines([L(text)], terms).map((f) => f.rule);

test('each generic credential shape is found', () => {
  assert.deepEqual(rules(j('-----BEGIN ', 'OPENSSH PRIVATE KEY-----')), ['private key']);
  assert.deepEqual(rules(j('-----BEGIN ', 'PRIVATE KEY-----')), ['private key']);
  assert.deepEqual(rules(j('id ', 'AKIA', 'ABCDEFGHIJKLMNOP', ' x')), ['AWS access key']);
  assert.deepEqual(rules(j('ghp', '_', 'a'.repeat(36))), ['GitHub token']);
  assert.deepEqual(rules(j('xox', 'b-', '1234567890-abc')), ['Slack token']);
  assert.deepEqual(rules(j('AI', 'za', 'B'.repeat(35))), ['Google API key']);
  assert.deepEqual(rules(j('sk', '_live_', 'a1'.repeat(12))), ['Stripe live key']);
  assert.deepEqual(rules(j('sk-', 'ant-', 'x'.repeat(24))), ['LLM API key']);
  assert.deepEqual(rules(j('password', '=hunter22x')), ['credential assignment']);
  assert.deepEqual(rules(j('api_key: "', 'q8w7e6r5t4', '"')), ['credential assignment']);
});

test('documented placeholders and prose are not findings', () => {
  for (const t of ['password: changeme', 'API_KEY=YOUR_API_KEY', 'password=$PASSWORD', 'token: ${{ secrets.TOKEN }}',
    'secret=<your-secret>', 'Set the password in the settings page.', j('AKIA', 'SHORT'), 'see docs/api/README.md']) {
    assert.deepEqual(rules(t), [], t);
  }
});

test('#802: a minified object literal is not a credential, every match on the line is judged', () => {
  // The false hit: an unquoted value used to run past the comma into the next properties.
  assert.deepEqual(rules('password:!0,range:!0,search:!0,tel:!0,text:!0,time:!0,url:!0,week:!0'), []);
  // A member-access expression is not a credential.
  assert.deepEqual(rules('secret:e.a1,token:t.b2,foo'), []);
  // A real quoted credential is still judged whole.
  assert.deepEqual(rules('password: "hunter2abc9"'), ['credential assignment']);
  // A real unquoted credential is still a finding.
  assert.deepEqual(rules('API_KEY=sk9abcdefgh'), ['credential assignment']);
  // The first match is a placeholder; a real credential later on the same line still reports.
  assert.deepEqual(rules('password: changeme_x, secret: hunter22x9'), ['credential assignment']);
  // A real quoted credential after a rejected expression on the same line.
  assert.deepEqual(rules('password:!0,secret:"hunter2abc9"'), ['credential assignment']);
});

test('#802 rework: a real value is not lost to the value grammar, placeholders and prose still are', () => {
  const rows = [
    // Real credentials trunk reported that a too-narrow value class dropped.
    ['{"password": "hunter2abc9"}', true],
    ["'api_key': 'sk9abcdefgh'", true],
    ['password=`hunter2abc9`', true],
    ['password="hunter2abc9', true],        // the closing quote is not on the line
    [j('password=', 'hunter2-abc9'), true],
    ['password: hunter2!abc9', true],
    [j('secret=', 'ab12.cd34.ef56gh'), true],
    [j('DB_PASSWORD=', 'p4ss/w0rd+x9=='), true],
    // A quoted value is judged whole, a comma inside it included.
    ['password: "ab,cd,12,x"', true],
    // Placeholders and prose in quotes are still not findings.
    ['API_KEY: "${{ secrets.api_key_2 }}"', false],
    ['password: "<your-password-1>"', false],
    ['password: "must be at least 8 characters"', false],
  ];
  for (const [line, want] of rows) {
    assert.deepEqual(rules(line), want ? ['credential assignment'] : [], line);
  }
});

test('forbidden terms: the identity-vocabulary format', () => {
  const { terms, problems } = s.parseTerms('# comment\n\n  Host-Alpha-01  \nre:proj-[0-9]+\n');
  assert.deepEqual(problems, []);
  assert.deepEqual(terms.map((t) => t.line), [3, 4]);
  assert.deepEqual(rules('ssh host-alpha-01.example', terms), [`forbidden term, line 3 of ${s.TERMS_PATH}`]);
  assert.deepEqual(rules('ticket PROJ-42', terms), [`forbidden term, line 4 of ${s.TERMS_PATH}`]);
  assert.deepEqual(rules('nothing here', terms), []);
  assert.match(s.parseTerms('ab\n').problems[0], /line 1 is shorter than 3 characters/);
  assert.match(s.parseTerms('re:(\n').problems[0], /line 1 is not a valid regular expression/);
});

test('addedLines: new-file line numbers, file headers only outside a hunk', () => {
  const patch = [
    'diff --git a/a.md b/a.md', '--- a/a.md', '+++ b/a.md', '@@ -3,0 +4,2 @@', '+one', '+++ two',
    'diff --git a/gone.md b/gone.md', '--- a/gone.md', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
    'diff --git a/b.md b/b.md', '--- /dev/null', '+++ b/b.md', '@@ -0,0 +1 @@', '+three', '',
  ].join('\n');
  assert.deepEqual(s.addedLines(patch), [
    { file: 'a.md', line: 4, text: 'one' }, { file: 'a.md', line: 5, text: '++ two' }, { file: 'b.md', line: 1, text: 'three' },
  ]);
});

// ---- against real git: a diff over spawnSync's 1 MiB default buffer (#758) ------------------------

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const git = require('./git');

function bigDocsRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-scan-'));
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'secret-scan test');
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  fs.writeFileSync(path.join(dir, 'README.md'), 'r\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'b');
  // ~2 MiB of clean added lines — a design branch's frozen frames stylesheet, in shape.
  const css = Array.from({ length: 40000 }, (_, i) => `.frame-${i} { color: var(--ink); margin: 0 auto; }`).join('\n');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'frames.md'), css + '\n');
  g('add', '-A'); g('commit', '-q', '-m', 'frames');
  const bytes = execFileSync('git', ['diff', 'main...b'], { cwd: dir, maxBuffer: 1 << 28 }).length;
  return { dir, bytes, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('scanBranch: a clean diff over 1 MiB is read and scanned, not refused (#758)', () => {
  const r = bigDocsRepo();
  try {
    assert.ok(r.bytes > 1024 * 1024, `fixture diff is ${r.bytes} bytes, must pass the 1 MiB default`);
    const v = s.scanBranch(git, r.dir, 'main', 'b');
    assert.equal(v.ok, true, v.reason);
    assert.deepEqual(v.findings, []);
    assert.match(v.reason, /^40000 added line\(s\) in 1 file\(s\) clean/);
  } finally { r.cleanup(); }
});

test('scanBranch: a read that still fails names the spawn error, not a bare "could not read" (#758)', () => {
  const r = bigDocsRepo();
  try {
    // The same git module, held to a 64 KiB buffer whatever the caller asks for: the read must fail,
    // and the reason must carry git.js's spawn-error line (#585) through to the ship row.
    const small = { ...git, git: (args, cwd, opts = {}) => git.git(args, cwd, { ...opts, maxBuffer: 64 * 1024 }) };
    const v = s.scanBranch(small, r.dir, 'main', 'b');
    assert.equal(v.ok, false);
    assert.deepEqual(v.findings, []);
    assert.match(v.reason, /^could not read the diff main\.\.\.b: ENOBUFS: output passed the 64 KiB read buffer/);
  } finally { r.cleanup(); }
});
