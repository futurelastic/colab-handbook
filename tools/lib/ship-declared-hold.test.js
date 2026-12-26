'use strict';
/**
 * #847: `colab ship` refuses to close an issue that wears a label the repo declares under `holds:`.
 *
 * Measured before the fix: `hold:manual` went on an issue after its branch was finished, with a
 * `Hold:` line saying the branch must not merge, and `colab ship --dry` still read READY.
 *
 * The pure verdict first (lib/ship-declared-hold.js), then the real CLI against a real repo and a
 * bare `origin`; `gh` is a node stub answering from a state file each test writes (the
 * ship-open-decision.test.js stub, copied rather than shared, as the other ship tests do).
 * Run: `node --test tools/lib/ship-declared-hold.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { SHIP_HOLD_ROW: ROW, SHIP_HOLD_WARN_ROW: WARN_ROW, LINE_MAX, shipHoldVerdict } = require('./ship-declared-hold.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COLAB = path.join(REPO_ROOT, 'tools', 'colab');
const SESSION = 'https://claude.ai/code/session_ship_declared_hold_S';
const YML = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\n';
const HOLDS = 'holds: [hold:manual]\n';
const HOLD_LINE = 'Hold: hold:manual — owner: coordinator — wake: ruling';

// ── the pure verdict ───────────────────────────────────────────────────────────────────────────

const info = (labels, bodies = []) => ({ url: 'https://example.invalid/issues/1', labels: labels.map((name) => ({ name })), comments: bodies.map((body) => ({ body })) });
const judge = (read, declaredHolds = ['hold:manual']) => shipHoldVerdict({ reads: [{ issue: 1, closing: true, ...read }], declaredHolds });

test('#847 verdict: the newest Hold: line for the label is quoted, bounded and free of control bytes', () => {
  const v = judge({ info: info(['hold:manual'], [`${HOLD_LINE}\nBecause: old`, `Hold: hold:manual — owner: b — wake: #9 \u001b[2J${'x'.repeat(500)}`]) });
  assert.deepStrictEqual([v.ok, v.class], [false, 'human-gated']);
  assert.match(v.holds[0].line, /^Hold: hold:manual — owner: b — wake: #9 /);
  assert.ok(!v.detail.includes('\u001b'), 'no escape byte reaches the terminal');
  assert.ok(v.holds[0].line.length <= LINE_MAX + 1);
  assert.match(v.detail, /clears only when the label is taken off #1/);
});

test('#847 verdict: a declared label with no Hold: line still refuses; an undeclared label with none says nothing', () => {
  const v = judge({ info: info(['hold:manual']) });
  assert.strictEqual(v.ok, false);
  assert.match(v.detail, /no `Hold:` line/);
  const other = judge({ info: info(['hold:other']) });
  assert.deepStrictEqual([other.ok, other.warnings], [true, []]);
});

test('#847 verdict: unread refuses a closing issue while a hold is declared, and only warns otherwise', () => {
  assert.deepStrictEqual([judge({ info: null }).ok, judge({ info: null }).class], [false, 'self-clearing']);
  const none = judge({ info: null }, []);
  assert.strictEqual(none.ok, true);
  assert.match(none.warnings[0], /#1 could not be read/);
  assert.strictEqual(judge({ info: null, closing: false }).ok, true, 'a --refs issue never refuses');
});

test('#847 verdict: an issue already closed is not one the merge would close', () => {
  const closed = { ...info(['hold:manual'], [HOLD_LINE]), state: 'CLOSED' };
  assert.deepStrictEqual([judge({ info: closed }).ok, judge({ info: closed }).warnings], [true, []]);
});

test('#847 verdict: needs-decision keeps its own row — no "does not stop this merge" about it', () => {
  const v = judge({ info: info(['needs-decision'], ['Hold: needs-decision — owner: a — wake: ruling']) });
  assert.deepStrictEqual(v.warnings, []);
});

// ── the real CLI ───────────────────────────────────────────────────────────────────────────────

const TMP = [];
process.on('exit', () => { for (const dir of TMP) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} } });

const GH_STUB = (state, log, origin) => `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const ORIGIN = ${JSON.stringify(origin)};
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const out = (x) => { process.stdout.write(typeof x === 'string' ? x + '\\n' : JSON.stringify(x) + '\\n'); process.exit(0); };
if (a[0] === '--version') out('gh version 0.0.0 (fixture)');
if (a[0] === 'auth') process.exit(0);
if (a[0] === 'api' && a[1] === 'user') out('me');
if (a[0] === 'run' && a[1] === 'list') {
  const i = a.indexOf('--branch'), c = a.indexOf('--commit');
  let sha = c >= 0 ? a[c + 1] : null;
  if (!sha) { try { sha = execFileSync('git', ['rev-parse', 'refs/heads/' + a[i + 1]], { cwd: ORIGIN, encoding: 'utf8' }).trim(); } catch (_) { out('[]'); } }
  out([{ headSha: sha, status: 'completed', conclusion: 'success', databaseId: 7, workflowName: 'CI', event: 'push',
    createdAt: '2026-11-09T00:00:00Z', updatedAt: '2026-11-09T00:01:00Z', attempt: 1 }]);
}
if (a[0] === 'issue' && a[1] === 'view') {
  const i = (st.issues || {})[a[2]];
  if (i === 'fail') { process.stderr.write('fixture: read failed\\n'); process.exit(1); }
  const x = i || {};
  out({ number: Number(a[2]), state: x.state || 'OPEN', url: 'https://github.com/o/r/issues/' + a[2], parent: x.parent ? { number: x.parent, url: 'https://github.com/o/r/issues/' + x.parent } : null, subIssuesSummary: x.sub || null, labels: (x.labels || []).map((name) => ({ name })),
    comments: (x.comments || ['fixture']).map((body) => ({ body, createdAt: '2026-11-09T10:00:00Z', author: { login: 'x' }, authorAssociation: 'NONE' })), body: x.body || '' });
}
if (a[0] === 'issue' || a[0] === 'label') process.exit(0);
process.stderr.write('fixture gh: refusing ' + a.join(' ') + '\\n');
process.exit(1);
`;

/** A repo whose descriptor is YML + `extra`, with a bare origin. */
function fixture(extra = HOLDS) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-ship-declared-hold-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const ghLog = path.join(root, 'gh.log');
  const state = path.join(root, 'gh-state.json');
  fs.mkdirSync(home);
  fs.writeFileSync(state, '{}');
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g(work, 'config', 'user.email', 'test@example.invalid');
  g(work, 'config', 'user.name', 'declared hold test');
  g(work, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
  g(work, 'remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), YML + extra);
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push]\njobs: {}\n');
  fs.writeFileSync(path.join(work, 'f.js'), 'base\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'chore: fixture');
  g(work, 'push', '-q', 'origin', 'main');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH_STUB(state, ghLog, origin), { mode: 0o755 });
  const setIssues = (issues) => fs.writeFileSync(state, JSON.stringify({ issues }));
  const ghCalls = () => fs.readFileSync(ghLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { root, work, origin, home, bin, g, setIssues, ghCalls };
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

/** A code branch off main carrying `nums` (all claimed), pushed; main checked out. */
function branch(fx, name, nums, message = null) {
  fx.g(fx.work, 'branch', name);
  assert.strictEqual(colab(fx, ['claim', ...nums.map(String), '--branch', name, '--repo', fx.work]).code, 0);
  fx.g(fx.work, 'checkout', '-q', name);
  fs.writeFileSync(path.join(fx.work, `g${nums[0]}.js`), `module.exports = ${nums[0]};\n`);
  fx.g(fx.work, 'add', '-A');
  fx.g(fx.work, 'commit', '-q', '-m', message || `fix: change (${nums.map((n) => '#' + n).join(' ')})`);
  fx.g(fx.work, 'push', '-q', 'origin', name);
  fx.g(fx.work, 'checkout', '-q', 'main');
}

function dry(fx, name, extra = [], env = {}) {
  const r = colab(fx, ['ship', '--branch', name, '--repo', fx.work, '--dry', '--json', ...extra], env);
  let j;
  try { j = JSON.parse(r.out); } catch (_) { assert.fail(`not JSON (exit ${r.code}): ${r.out}\n${r.err}`); }
  return { j, code: r.code, row: j.checks.find((c) => c.name === ROW), warn: j.checks.find((c) => c.name === WARN_ROW), failing: j.checks.filter((c) => !c.ok) };
}

const ship = (fx, name, extra = [], env = {}) => colab(fx, ['ship', '--branch', name, '--repo', fx.work, ...extra], env);
const head = (fx) => fx.g(fx.origin, 'rev-parse', 'main');
const held = { labels: ['hold:manual'], comments: [`${HOLD_LINE}\nBecause: the words were withdrawn`] };

test('#847 declared and present: dry json, dry prose and the real run refuse, naming issue, label and Hold: line', () => {
  const fx = fixture();
  branch(fx, 'fix/held-81', [81]);
  fx.setIssues({ 81: held });
  const d = dry(fx, 'fix/held-81');
  assert.deepStrictEqual([d.row.ok, d.row.class], [false, 'human-gated'], JSON.stringify(d.row));
  assert.deepStrictEqual(d.failing.map((c) => c.name), [ROW], 'the hold is the only failing row');
  assert.match(d.row.detail, /#81 .*`hold:manual`.*wake: ruling.*label is taken off/);
  assert.deepStrictEqual(d.row.holds.map((h) => [h.issue, h.label, h.line]), [[81, 'hold:manual', HOLD_LINE]]);

  const prose = ship(fx, 'fix/held-81', ['--dry']);
  assert.strictEqual(prose.code, 1, prose.out + prose.err);
  assert.match(prose.out, /NOT READY/);
  assert.match(prose.out, /✗ .*no declared hold.*hold:manual/);

  const before = head(fx);
  const real = ship(fx, 'fix/held-81');
  assert.strictEqual(real.code, 1, real.out + real.err);
  assert.strictEqual(head(fx), before, 'nothing landed');
});

test('#847 declared and absent: the label off, it answers READY and lands', () => {
  const fx = fixture();
  branch(fx, 'fix/free-82', [82]);
  fx.setIssues({ 82: { labels: [], comments: [HOLD_LINE] } });
  const d = dry(fx, 'fix/free-82');
  assert.deepStrictEqual([d.j.ok, d.row.ok, d.warn], [true, true, undefined], JSON.stringify(d.failing));
  const before = head(fx);
  const real = ship(fx, 'fix/free-82');
  assert.strictEqual(real.code, 0, real.out + real.err);
  assert.notStrictEqual(head(fx), before);
});

test('#847 not declared: a Hold: line for a label still worn warns and does not refuse', () => {
  const fx = fixture('');
  branch(fx, 'fix/undeclared-83', [83]);
  fx.setIssues({ 83: held });
  const d = dry(fx, 'fix/undeclared-83');
  assert.deepStrictEqual([d.j.ok, d.row], [true, undefined], 'no gate row where nothing is declared');
  assert.match(d.warn.detail, /#83 wears `hold:manual`.*does not declare/);
  const prose = ship(fx, 'fix/undeclared-83', ['--dry']);
  assert.strictEqual(prose.code, 0, prose.out + prose.err);
  assert.match(prose.out + prose.err, /#83 wears `hold:manual`/);
});

test('#847 declared on a --refs issue: warning only, and the #385 reminder stays quiet for it', () => {
  const fx = fixture();
  branch(fx, 'fix/refs-84', [84]);
  fx.setIssues({ 84: { ...held, body: '- [ ] a proof only a person runs' } });
  const d = dry(fx, 'fix/refs-84', ['--refs', '84']);
  assert.deepStrictEqual([d.j.ok, d.row.ok], [true, true], JSON.stringify(d.failing));
  assert.match(d.warn.detail, /#84 is only referenced and wears the declared hold `hold:manual`/);
  assert.deepStrictEqual(d.j.refsBrakeFindings, [], 'a declared hold is still the brake #385 asks for');
  const real = ship(fx, 'fix/refs-84', ['--refs', '84']);
  assert.strictEqual(real.code, 0, real.out + real.err);
});

test('#847 labels unreadable: refused, self-clearing', () => {
  const fx = fixture();
  branch(fx, 'fix/unread-85', [85]);
  fx.setIssues({ 85: 'fail' });
  const d = dry(fx, 'fix/unread-85');
  assert.deepStrictEqual([d.row.ok, d.row.class], [false, 'self-clearing'], JSON.stringify(d.row));
  const before = head(fx);
  assert.strictEqual(ship(fx, 'fix/unread-85').code, 1);
  assert.strictEqual(head(fx), before);
});

test('#847 the human door does not pass the row', () => {
  const fx = fixture();
  branch(fx, 'fix/door-86', [86]);
  fx.setIssues({ 86: held });
  const human = { COLAB_HUMAN: '1' };
  const d = dry(fx, 'fix/door-86', ['--answered-by', 'Ada'], human);
  assert.strictEqual(d.row.ok, false);
  const before = head(fx);
  const real = ship(fx, 'fix/door-86', ['--answered-by', 'Ada'], human);
  assert.strictEqual(real.code, 1, real.out + real.err);
  assert.strictEqual(head(fx), before);
});

test('#847 a closing keyword in a commit reaches a held issue the branch does not carry', () => {
  const fx = fixture();
  branch(fx, 'fix/keyword-87', [87], 'fix: change (#87)\n\nfixes #88 too');
  fx.setIssues({ 88: held });
  const d = dry(fx, 'fix/keyword-87');
  assert.strictEqual(d.row.ok, false);
  assert.match(d.row.detail, /#88/);
});

test('#847 --direct: a declared hold refuses the close', () => {
  const fx = fixture();
  assert.strictEqual(colab(fx, ['claim', '89', '--repo', fx.work, '--session', SESSION]).code, 0);
  fx.setIssues({ 89: { ...held, comments: [...held.comments, 'evidence: done at abc'] } });
  const r = colab(fx, ['ship', '--direct', '--dry', '--json', '--repo', fx.work]);
  const j = JSON.parse(r.out);
  assert.deepStrictEqual(j.checks.filter((c) => !c.ok).map((c) => c.name), [ROW], r.out);
  const real = colab(fx, ['ship', '--direct', '--repo', fx.work]);
  assert.strictEqual(real.code, 1, real.out + real.err);
  assert.ok(!fx.ghCalls().some((a) => a[0] === 'issue' && a[1] === 'close'), 'nothing closed');
});

test('#847 an epic wearing a declared hold is not closed after its last child ships', () => {
  const run = (labels) => {
    const fx = fixture();
    branch(fx, 'fix/child-94', [94]);
    fx.setIssues({ 94: { state: 'CLOSED', parent: 95 }, 95: { labels: ['epic', ...labels], sub: { total: 1, completed: 1 } } });
    const r = ship(fx, 'fix/child-94');
    assert.strictEqual(r.code, 0, r.out + r.err);
    return { r, closed: fx.ghCalls().some((a) => a[0] === 'issue' && a[1] === 'close' && a[2] === '95') };
  };
  assert.strictEqual(run([]).closed, true, 'the control: without the label ship closes the epic');
  const h = run(['hold:manual']);
  assert.strictEqual(h.closed, false);
  assert.match(h.r.err, /container #95 wears the declared hold hold:manual — left OPEN/);
});

test('#847 --batch: a held member is left out, named with its issue and label', () => {
  const fx = fixture(`${HOLDS}ship-batch: 2\nship-batch-wait: 0\n`);
  branch(fx, 'fix/held-90', [90]);
  branch(fx, 'fix/free-91', [91]);
  fx.setIssues({ 90: held });
  const r = colab(fx, ['ship', '--batch', 'fix/held-90,fix/free-91', '--repo', fx.work, '--dry']);
  assert.match(r.out, /fix\/held-90 .*#90 .*hold:manual/, r.out + r.err);
  assert.match(r.out, /✓ +fix\/free-91/, r.out + r.err);
});

test('#847 --batch: a hold set after the batch was staged stops the landing and discards the batch', () => {
  const fx = fixture(`${HOLDS}ship-batch: 2\nship-batch-wait: 0\n`);
  branch(fx, 'fix/a-92', [92]);
  branch(fx, 'fix/b-93', [93]);
  const args = ['ship', '--batch', 'fix/a-92,fix/b-93', '--repo', fx.work];
  const built = colab(fx, args);
  const refs = () => fx.g(fx.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/ship-batch/');
  assert.notStrictEqual(refs(), '', `a batch is staged: ${built.out}${built.err}`);
  fx.setIssues({ 93: held });
  const before = head(fx);
  const dryLand = colab(fx, [...args, '--dry']);
  assert.strictEqual(dryLand.code, 1, dryLand.out + dryLand.err);
  assert.notStrictEqual(refs(), '', '--dry deletes nothing');
  const land = colab(fx, args);
  assert.strictEqual(land.code, 3, land.out + land.err);
  assert.match(land.out, /#93 .*hold:manual/);
  assert.strictEqual(head(fx), before, 'nothing landed');
  assert.strictEqual(refs(), '', 'the held batch is discarded');
});
