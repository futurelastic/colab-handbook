'use strict';
/**
 * Tests for the audit's CLAUDE.md size checks (audit/audit.mjs) — issue #64.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * code-wrap's A2 rule ("CLAUDE.md is a router, not an archive") was prose-only, and its
 * own worst-case citation is framed in LINES. That framing missed the failure that
 * actually occurred in the wild: a repo audited clean at 197 lines carried 112,382 bytes
 * because a single "pointer" line had grown into a full paraphrase of the doc it was
 * meant to point at (68,350 bytes, 60.8% of the file). These tests pin two independent
 * checks — a whole-file byte ceiling, and a per-line ceiling relative to the file's own
 * median line — and confirm both fire as WARN (advisory), never FAIL: the thresholds are
 * explicitly a starting point for calibration, not a settled gate.
 *
 * The fixtures are real git repos with a real CLAUDE.md on disk: byte length and physical
 * line length are exactly the two things a mock cannot stand in for.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AUDIT = path.join(REPO_ROOT, 'audit', 'audit.mjs');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

/**
 * A tier B repo on `main`, with the given CLAUDE.md content. Deliberately minimal
 * project.yml so every other audit rule stays silent and a finding in the result is
 * unambiguously the one under test.
 */
function fixture(claudeMd, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-claude-size-'));
  TMP.push(dir);
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'audit test');
  // A global `core.hooksPath` (this handbook installs one) must not run the repo's real hooks
  // inside a fixture that is not a real project — see tools/lib/orphan-worktree.test.js:107 (#108).
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.github', 'project.yml'),
    'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\n',
  );
  if (claudeMd !== null) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), claudeMd);
  for (const [rel, body] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  return dir;
}

function audit(dir) {
  let stdout;
  try {
    stdout = execFileSync('node', [AUDIT, '--json', '--local', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    stdout = err.stdout || '';
  }
  const r = JSON.parse(stdout).results[0];
  return {
    ok: r.ok,
    fails: r.findings.filter((f) => f.level === 'fail').map((f) => f.text),
    warns: r.findings.filter((f) => f.level === 'warn').map((f) => f.text),
  };
}

const hasText = (list, rx) => list.some((t) => rx.test(t));

// --- no instruction file at all: not this check's business -----------------

test('a repo with neither CLAUDE.md nor AGENTS.md gets no size finding', () => {
  const r = audit(fixture(null));
  assert.ok(!hasText(r.fails.concat(r.warns), /CLAUDE\.md/), r.fails.concat(r.warns).join(' | '));
});

// --- the whole-file byte ceiling ---------------------------------------------

test('a small, ordinary CLAUDE.md is clean', () => {
  const body = '# CLAUDE.md\n\nSome router text.\n\n| doc | what |\n|---|---|\n| docs/a.md | thing a |\n| docs/b.md | thing b |\n';
  const r = audit(fixture(body));
  assert.deepStrictEqual(r.fails, []);
  assert.ok(!hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
});

test('a CLAUDE.md over the byte ceiling warns, even with modest line lengths', () => {
  // Many short-ish lines, none individually huge, but the FILE clears the ceiling.
  const line = '- `docs/topic.md` — a router line describing where the depth actually lives.\n';
  const body = '# CLAUDE.md\n\n' + line.repeat(700); // ~700 * 79 bytes ≈ 55 KB
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /CLAUDE\.md is \d+ bytes.*advisory ceiling \(#64\)/), r.warns.join(' | '));
  assert.ok(r.ok, `byte ceiling must stay advisory (warn), got fails: ${r.fails.join(' | ')}`);
});

test('the byte-ceiling finding names #64 and code-wrap A2', () => {
  const body = 'x'.repeat(CLAUDE_MD_TOO_BIG_BYTES());
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /pointer, not a copy/), r.warns.join(' | '));
});

function CLAUDE_MD_TOO_BIG_BYTES() {
  return 41 * 1024; // well over the 8 KB advisory ceiling
}

// --- #800: a repo whose only instruction file is AGENTS.md is measured too ---

const AGENTS_LINE = '- `docs/topic.md` — a router line describing where the depth actually lives.\n';

test('#800: a 9 KB AGENTS.md-only repo warns, naming AGENTS.md', () => {
  const agents = '# AGENTS.md\n\n' + AGENTS_LINE.repeat(120); // ~9 KB, no single outlier line
  assert.ok(Buffer.byteLength(agents, 'utf8') > 8 * 1024, 'fixture must clear 8 KB');
  const r = audit(fixture(null, { 'AGENTS.md': agents }));
  assert.ok(hasText(r.warns, /AGENTS\.md is \d+ bytes.*advisory ceiling \(#64\)/), r.warns.join(' | '));
  assert.ok(!hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
  assert.deepStrictEqual(r.fails, []);
});

test('#800: a 7 KB AGENTS.md-only repo is clean', () => {
  const agents = '# AGENTS.md\n\n' + AGENTS_LINE.repeat(90); // ~7 KB, under the 8 KB ceiling
  assert.ok(Buffer.byteLength(agents, 'utf8') < 8 * 1024, 'fixture must stay under 8 KB');
  const r = audit(fixture(null, { 'AGENTS.md': agents }));
  assert.ok(!hasText(r.warns, /advisory ceiling/), r.warns.join(' | '));
  assert.deepStrictEqual(r.fails, []);
});

// --- the per-line ceiling: the actual "pointer became a copy" signature -----

test('one monster line — large relative to the median AND past the absolute floor — warns', () => {
  const short = '- `docs/topic-a.md` — short pointer line.\n';
  // One line far past both the multiple (>6x median) and the absolute floor (>2048 bytes).
  const monster = '| docs/gotchas.md | ' + 'lorem ipsum reproduced inline '.repeat(120) + ' |\n';
  const body = '# CLAUDE.md\n\n' + short.repeat(20) + monster;
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /single line of \d+ bytes.*median line/), r.warns.join(' | '));
  assert.ok(hasText(r.warns, /pointer became a copy/), r.warns.join(' | '));
  assert.ok(r.ok, `line ceiling must stay advisory (warn), got fails: ${r.fails.join(' | ')}`);
});

test('a long line that stays under the absolute floor does not warn, even at a big multiple', () => {
  // median ~10 bytes, one line at ~500 bytes is 50x the median but well under the 2048 floor.
  const short = 'ab\n';
  const longish = 'c'.repeat(500) + '\n';
  const body = short.repeat(20) + longish;
  const r = audit(fixture(body));
  assert.ok(!hasText(r.warns, /pointer became a copy/), r.warns.join(' | '));
});

test('a uniformly long file (every line similarly sized) does not trip the line check', () => {
  // All lines close to the same length -> no line clears 6x the median, however big the file gets.
  const line = 'x'.repeat(300) + '\n';
  const body = line.repeat(150); // ~45 KB total, clears the byte ceiling, no single outlier line
  const r = audit(fixture(body));
  assert.ok(!hasText(r.warns, /pointer became a copy/), r.warns.join(' | '));
  // The byte ceiling is independent and legitimately still fires here.
  assert.ok(hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
});

test('both findings can fire together and neither is ever a fail', () => {
  const short = '- pointer\n';
  const monster = 'y'.repeat(5000) + '\n';
  const body = short.repeat(20) + monster.repeat(10); // over both ceilings
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
  assert.ok(hasText(r.warns, /pointer became a copy/), r.warns.join(' | '));
  assert.deepStrictEqual(r.fails, []);
  assert.ok(r.ok);
});

// --- #117: colab:derived spans are subtracted before comparing to the ceiling ----

function derivedSpan(id, innerLine, count) {
  return `<!-- colab:derived:start id=${id} -->\n` + (innerLine + '\n').repeat(count) + `<!-- colab:derived:end -->\n`;
}

test('authored content alone under the ceiling does not warn, even with a huge derived span pushing total bytes over it', () => {
  const authored = '# CLAUDE.md\n\nSome router text.\n\n| doc | what |\n|---|---|\n| docs/a.md | thing a |\n';
  // The derived span alone clears the ceiling; authored content is tiny.
  const derived = derivedSpan('toc', '| docs/x.md | a generated index row |', 700); // ~40 * 700 ≈ 28 KB, push a bit more
  const bigDerived = derivedSpan('toc', '| docs/x.md | a generated index row pushing past eight kilobytes total |', 700);
  const body = authored + bigDerived;
  const r = audit(fixture(body));
  assert.ok(!hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
  assert.ok(r.ok, `fails: ${r.fails.join(' | ')}`);
});

test('authored content alone over the ceiling still warns, and the finding names the derived split', () => {
  const line = '- `docs/topic.md` — a router line describing where the depth actually lives.\n';
  const authored = '# CLAUDE.md\n\n' + line.repeat(700); // ~55 KB authored, over the ceiling on its own
  const derived = derivedSpan('toc', '| docs/x.md | row |', 50);
  const body = authored + derived;
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /CLAUDE\.md is \d+ bytes.*advisory ceiling \(#64\)/), r.warns.join(' | '));
  assert.ok(hasText(r.warns, /bytes are marked colab:derived and excluded/), r.warns.join(' | '));
  assert.ok(r.ok, `must stay advisory, got fails: ${r.fails.join(' | ')}`);
});

test('a monster line inside a derived span does not trip the per-line "pointer became a copy" check', () => {
  const short = '- `docs/topic-a.md` — short pointer line.\n';
  const monsterInsideDerived = derivedSpan('toc', 'x'.repeat(5000), 1);
  const body = '# CLAUDE.md\n\n' + short.repeat(20) + monsterInsideDerived;
  const r = audit(fixture(body));
  assert.ok(!hasText(r.warns, /pointer became a copy/), r.warns.join(' | '));
});

test('an unterminated colab:derived:start fails open — the span counts as authored and a malformed-marker warning fires', () => {
  const body = '# CLAUDE.md\n\nSome text.\n\n<!-- colab:derived:start id=toc -->\n' + 'x'.repeat(CLAUDE_MD_TOO_BIG_BYTES()) + '\n';
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /malformed colab:derived marker.*never closed/), r.warns.join(' | '));
  assert.ok(hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
});

test('a stray colab:derived:end with no matching start is reported and the content stays authored', () => {
  const body = '# CLAUDE.md\n\nSome text.\n<!-- colab:derived:end -->\nmore text.\n';
  const r = audit(fixture(body));
  assert.ok(hasText(r.warns, /malformed colab:derived marker.*no matching start/), r.warns.join(' | '));
  assert.ok(!hasText(r.warns, /CLAUDE\.md is \d+ bytes/), r.warns.join(' | '));
});

// --- #417: a thin-shell CLAUDE.md is measured with everything it @-imports -------

const BIG_AGENTS = '# AGENTS.md\n\n' + '- `docs/topic.md` — a router line describing where the depth actually lives.\n'.repeat(1300); // ~100 KB

test('a thin shell importing a 100 KB AGENTS.md warns, naming both files (#417)', () => {
  const r = audit(fixture('@AGENTS.md\n\n## Conventions\n', { 'AGENTS.md': BIG_AGENTS }));
  assert.ok(hasText(r.warns, /CLAUDE\.md plus its @-imports \(AGENTS\.md\) is \d+ bytes.*advisory ceiling \(#64\)/), r.warns.join(' | '));
  assert.deepStrictEqual(r.fails, []);
});

test('an @import inside a code span is not followed (#417)', () => {
  const r = audit(fixture('Write `@AGENTS.md` on the first line.\n', { 'AGENTS.md': BIG_AGENTS }));
  assert.ok(!hasText(r.warns, /advisory ceiling/), r.warns.join(' | '));
});

test('an import escaping the repo is not counted (#417)', () => {
  const r = audit(fixture('@../AGENTS.md\n@~/AGENTS.md\n'));
  assert.ok(!hasText(r.warns, /advisory ceiling/), r.warns.join(' | '));
});

test('a monster line in an imported file is reported against that file (#417)', () => {
  const agents = '# AGENTS.md\n\n' + 'short line\n'.repeat(20) + 'x'.repeat(5000) + '\n';
  const r = audit(fixture('@AGENTS.md\n', { 'AGENTS.md': agents }));
  assert.ok(hasText(r.warns, /^AGENTS\.md has a single line of 5000 bytes/), r.warns.join(' | '));
});

test('a derived span inside an imported file is excluded per file (#417)', () => {
  const agents = '# AGENTS.md\n<!-- colab:derived:start id=toc -->\n' + 'y'.repeat(80) .concat('\n').repeat(700) + '<!-- colab:derived:end -->\n';
  const r = audit(fixture('@AGENTS.md\n', { 'AGENTS.md': agents }));
  assert.ok(!hasText(r.warns, /advisory ceiling/), r.warns.join(' | '));
});

// --- #419: CLAUDE.md holds only the import, blank lines and tool blocks -----------

const CONV_BLOCK = '## Conventions\n\n<!-- colab-handbook @ v1.11.0 -->\n\n' +
  'This repo follows the [colab-handbook](https://example.invalid/CONVENTIONS.md) conventions.\n\n' +
  '- **Tier:** `B` — no production target.\n- **Trunk:** `main`.\n';
const AGENTS_STUB = { 'AGENTS.md': '# AGENTS.md\n\nRepo prose lives here.\n' };
const prose = (r) => r.warns.filter((t) => t.startsWith('prose-in-claude-md:'));
const noAgents = (r) => r.warns.filter((t) => t.startsWith('no-agents-md:'));

test('a bare @AGENTS.md stub passes (#419)', () => {
  const r = audit(fixture('@AGENTS.md\n', AGENTS_STUB));
  assert.deepStrictEqual(prose(r), [], r.warns.join(' | '));
  assert.deepStrictEqual(noAgents(r), [], r.warns.join(' | '));
});

test('a stub plus the Conventions block passes, repo bullets inside the block included (#419)', () => {
  const r = audit(fixture('@AGENTS.md\n\n' + CONV_BLOCK + '- **Deploy:** a repo-specific bullet\n  that wraps.\n', AGENTS_STUB));
  assert.deepStrictEqual(prose(r), [], r.warns.join(' | '));
  assert.ok(!hasText(r.fails, /#419/), r.fails.join(' | '));
});

test('a stub plus paired tool blocks (BEGIN/END and <name>:start/end) passes (#419)', () => {
  const body = '<!-- ui-kit:start (managed by a package — edit elsewhere) -->\n## UI\nrules\n<!-- ui-kit:end -->\n' +
    '@AGENTS.md\n\n<!-- BEGIN:framework-rules -->\nframework text\n<!-- END:framework-rules -->\n';
  const r = audit(fixture(body, AGENTS_STUB));
  assert.deepStrictEqual(prose(r), [], r.warns.join(' | '));
});

test('a stub plus prose warns, naming the prose line range only (#419)', () => {
  const body = '@AGENTS.md\n\n' + CONV_BLOCK + '\n## Content\nRead docs/a.md first.\n\nThen docs/b.md.\n';
  // lines: 1 import · 3-10 block · 11 blank · 12-15 prose
  const r = audit(fixture(body, AGENTS_STUB));
  assert.strictEqual(prose(r).length, 1, r.warns.join(' | '));
  assert.match(prose(r)[0], /CLAUDE\.md lines 12-15 carry repo prose next to its @AGENTS\.md import/);
  assert.ok(!hasText(r.fails, /#419/), r.fails.join(' | '));
});

test('a legacy prose-only CLAUDE.md warns prose-in-claude-md AND no-agents-md, never fails (#419)', () => {
  const r = audit(fixture('# CLAUDE.md\n\nSome router text.\n\n- docs/a.md — thing a\n'));
  assert.strictEqual(prose(r).length, 1, r.warns.join(' | '));
  assert.match(prose(r)[0], /lines 1-5 carry repo prose and it has no @AGENTS\.md import/);
  assert.strictEqual(noAgents(r).length, 1, r.warns.join(' | '));
  assert.ok(!hasText(r.fails, /#419/), r.fails.join(' | '));
});

test('a repo with no instruction file at all gets neither finding (#419)', () => {
  const r = audit(fixture(null));
  assert.deepStrictEqual(prose(r).concat(noAgents(r)), [], r.warns.join(' | '));
});

test('byte-identical CLAUDE.md and AGENTS.md are one file — no prose finding (#419)', () => {
  const body = '# Rules\n\nProse.\n';
  const r = audit(fixture(body, { 'AGENTS.md': body }));
  assert.deepStrictEqual(prose(r).concat(noAgents(r)), [], r.warns.join(' | '));
});
