'use strict';
/**
 * Unit tests for tools/lib/release-finalize.js (#339) — the pure decision behind
 * `colab release finalize`. The measuring half is release-finalize-cli.test.js.
 *
 * Run: `node --test tools/lib/*.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const rf = require('./release-finalize.js');
const releasePolicy = require('./release-policy.js');

const DAY = 86400000;
const T0 = '2026-09-01T00:00:00.000Z';
const at = (days) => new Date(Date.parse(T0) + days * DAY).toISOString();

const AUTO = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: null, deploy: 'none' });
const HUMAN = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: 'https://x.invalid', deploy: 'tag' });

function rcTag(name, extra = {}) {
  return { name, annotated: true, sha: 'a'.repeat(40), date: T0, subject: `${name} — release candidate (colab release cut)`, onMain: true, ...extra };
}

// ---- candidate selection ------------------------------------------------------------------------

test('selectCandidate: the highest open version wins, then the highest N', () => {
  const s = rf.selectCandidate([
    { name: 'v1.2.0', annotated: true, sha: 'b', date: T0, subject: 'v1.2.0', onMain: true },
    rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.3'), rcTag('v1.3.0-rc.1'), rcTag('v1.3.0-rc.2'),
  ]);
  assert.strictEqual(s.kind, 'candidate');
  assert.strictEqual(s.candidate.tag, 'v1.3.0-rc.2');
  assert.deepStrictEqual(s.superseded, ['v1.2.1']);
});

test('selectCandidate: a candidate whose version is already final is not open', () => {
  const s = rf.selectCandidate([rcTag('v1.2.1-rc.1'), { name: 'v1.2.1', annotated: true, sha: 'a', date: T0, subject: 'v1.2.1', onMain: true }]);
  assert.strictEqual(s.kind, 'already-final');
  assert.strictEqual(s.version, 'v1.2.1');
  assert.strictEqual(rf.selectCandidate([]).kind, 'none');
});

test('selectCandidate: a lightweight, hand-annotated or off-main candidate is refused', () => {
  assert.match(rf.selectCandidate([rcTag('v1.2.1-rc.1', { annotated: false, subject: '' })]).detail, /not made by `colab release cut`/);
  assert.match(rf.selectCandidate([rcTag('v1.2.1-rc.1', { subject: 'my own rc' })]).detail, /not made by `colab release cut`/);
  const off = rf.selectCandidate([rcTag('v1.2.1-rc.1', { onMain: false })]);
  assert.strictEqual(off.kind, 'refused');
  assert.match(off.detail, /not on origin\/main/);
});

test('#548 selectCandidate: --tag may name an older open candidate — marked older, newer ones named and left open', () => {
  const tags = [rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2'), rcTag('v1.3.0-rc.1')];
  const newest = rf.selectCandidate(tags, 'v1.3.0-rc.1');
  assert.strictEqual(newest.kind, 'candidate');
  assert.ok(!newest.older);
  const old = rf.selectCandidate(tags, 'v1.2.1-rc.1');
  assert.strictEqual(old.kind, 'candidate');
  assert.strictEqual(old.older, true);
  assert.strictEqual(old.newest, 'v1.3.0-rc.1');
  assert.deepStrictEqual([old.candidate.tag, old.candidate.version, old.candidate.n], ['v1.2.1-rc.1', 'v1.2.1', 1]);
  assert.deepStrictEqual(old.superseded, [], 'nothing below v1.2.1 is open; v1.3.0 is newer and stays open');
  assert.match(old.detail, /older candidate, judged on its own clock \(newer, still open: v1\.2\.1-rc\.2, v1\.3\.0-rc\.1\)/);
  assert.strictEqual(rf.selectCandidate([rcTag('v1.2.0-rc.1'), ...tags], 'v1.2.1-rc.2').superseded.join(), 'v1.2.0');
  // an older pin is still held to the cut contract
  assert.match(rf.selectCandidate([rcTag('v1.2.1-rc.1', { onMain: false }), rcTag('v1.2.1-rc.2')], 'v1.2.1-rc.1').detail, /not on origin\/main/);
  assert.strictEqual(rf.selectCandidate(tags, 'v9.9.9-rc.1').kind, 'refused');
  assert.strictEqual(rf.selectCandidate(tags, 'v1.2.1').kind, 'refused');
});

// ---- tracking issue contract ---------------------------------------------------------------------

test('tracking issue: the body starts with the version marker and names the veto; markers round-trip', () => {
  const body = rf.trackingBody({ version: 'v1.2.1', row: 'released-no-production', final: 'auto', testPeriodDays: 3 });
  assert.strictEqual(body.split('\n')[0], '<!-- colab:release version=v1.2.1 -->');
  assert.strictEqual(rf.parseReleaseMarker(body), 'v1.2.1');
  assert.match(body, /release-hold/);
  assert.match(body, /colab blocked/);
  assert.strictEqual(rf.parseReleaseMarker('release: v1.2.1'), null, 'the title alone never counts');
  assert.strictEqual(rf.trackingTitle('v1.2.1'), 'release: v1.2.1');
  const fields = { state: 'finalized', tag: 'v1.2.1' };
  assert.ok(rf.hasEvent([{ body: `${rf.eventMarker(fields)}\ntext` }], fields));
  assert.ok(!rf.hasEvent([{ body: rf.eventMarker({ candidate: 'v1.2.1-rc.1' }) }], fields));
});

// ---- period -------------------------------------------------------------------------------------

test('periodVerdict: starts at the later of the cut and the tracking issue, ends exactly N days on', () => {
  const late = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: at(1), testPeriodDays: 3, now: at(3.5) });
  assert.strictEqual(late.start, at(1), 'a late tracking issue never shortens the window');
  assert.strictEqual(late.endsAt, at(4));
  assert.strictEqual(late.elapsed, false);
  assert.strictEqual(rf.periodVerdict({ cutAt: T0, trackingCreatedAt: at(1), testPeriodDays: 3, now: at(4) }).elapsed, true, 'the boundary itself counts as elapsed');
  const early = rf.periodVerdict({ cutAt: at(1), trackingCreatedAt: T0, testPeriodDays: 3, now: at(3) });
  assert.strictEqual(early.start, at(1));
  const none = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: null, testPeriodDays: 3, now: at(5) });
  assert.strictEqual(none.start, at(5), 'no tracking issue yet: it would open now, so the period starts now');
});

// ---- trunk green --------------------------------------------------------------------------------

const run = (o) => ({ headSha: 'c'.repeat(40), status: 'completed', conclusion: 'success', workflowName: 'ci', event: 'push', createdAt: at(1), ...o });
const TG = { periodStart: at(0.5), suiteWorkflows: ['ci'], truncated: false };

test('trunkGreenVerdict: a red run in the window is permanent; before the window it does not count', () => {
  const red = rf.trunkGreenVerdict([run({ conclusion: 'failure' })], TG);
  assert.deepStrictEqual([red.ok, red.permanent], [false, true]);
  assert.strictEqual(rf.trunkGreenVerdict([run({ conclusion: 'failure', createdAt: at(0.1) })], TG).ok, true);
});

test('trunkGreenVerdict: cancelled is fine only with a later success; in flight is pending', () => {
  assert.strictEqual(rf.trunkGreenVerdict([run({ conclusion: 'cancelled' }), run({ createdAt: at(1.1) })], TG).ok, true);
  const alone = rf.trunkGreenVerdict([run({ conclusion: 'cancelled' })], TG);
  assert.deepStrictEqual([alone.ok, alone.permanent, alone.pending], [false, false, false]);
  const later = rf.trunkGreenVerdict([run({ conclusion: 'cancelled' }), run({ status: 'in_progress', conclusion: '', createdAt: at(1.1) })], TG);
  assert.deepStrictEqual([later.ok, later.pending], [false, true]);
  const flying = rf.trunkGreenVerdict([run({ status: 'queued', conclusion: '' })], TG);
  assert.deepStrictEqual([flying.ok, flying.permanent, flying.pending], [false, false, true]);
});

test('trunkGreenVerdict: a foreign workflow or a pull_request run cannot veto; unread or truncated fails closed', () => {
  assert.strictEqual(rf.trunkGreenVerdict([run({ conclusion: 'failure', workflowName: 'nightly-scan' })], TG).ok, true);
  assert.strictEqual(rf.trunkGreenVerdict([run({ conclusion: 'failure', event: 'pull_request' })], TG).ok, true);
  assert.strictEqual(rf.trunkGreenVerdict(null, TG).ok, false);
  assert.strictEqual(rf.trunkGreenVerdict([], { ...TG, truncated: true }).ok, false);
  assert.strictEqual(rf.trunkGreenVerdict([], TG).ok, true, 'no run in the window is clean');
});

test('#437 windowBranches: main alone on trunk: main; trunk: dev reads dev AND main', () => {
  assert.deepStrictEqual(rf.windowBranches('main'), ['main']);
  assert.deepStrictEqual(rf.windowBranches(undefined), ['main'], 'no trunk: declared reads main, as before');
  assert.deepStrictEqual(rf.windowBranches('dev'), ['dev', 'main']);
  assert.deepStrictEqual(rf.windowBranches('develop'), ['develop', 'main'], 'any trunk: spelling, not a fixed one');
});

test('#437 mergeWindowRuns: tags each row with its branch, dedups by databaseId, fails closed on any unread branch', () => {
  const m = rf.mergeWindowRuns([
    { branch: 'dev', read: { runs: [run({ databaseId: 1 }), run({ databaseId: 2 })], truncated: false } },
    { branch: 'main', read: { runs: [run({ databaseId: 2 }), run({ databaseId: 3 })], truncated: false } },
  ]);
  assert.deepStrictEqual(m.runs.map((r) => [r.databaseId, r.branch]), [[1, 'dev'], [2, 'dev'], [3, 'main']]);
  assert.strictEqual(m.truncated, false);
  assert.strictEqual(rf.mergeWindowRuns([{ branch: 'dev', read: null }, { branch: 'main', read: { runs: [], truncated: false } }]), null, 'a window missing one branch is not clean');
  assert.strictEqual(rf.mergeWindowRuns([{ branch: 'dev', read: { runs: [], truncated: true } }, { branch: 'main', read: { runs: [], truncated: false } }]).truncated, true);
  assert.strictEqual(rf.mergeWindowRuns([]), null);
});

test('#437 trunkGreenVerdict over dev + main: a red dev run vetoes; a later run on another branch never settles a cancellation', () => {
  const B = { ...TG, branches: ['dev', 'main'] };
  const red = rf.trunkGreenVerdict([run({ branch: 'main' }), run({ branch: 'dev', conclusion: 'failure' })], B);
  assert.deepStrictEqual([red.ok, red.permanent], [false, true]);
  assert.match(red.detail, /failure on dev/);
  const cross = rf.trunkGreenVerdict([run({ branch: 'dev', conclusion: 'cancelled' }), run({ branch: 'main', createdAt: at(1.1) })], B);
  assert.strictEqual(cross.ok, false, 'main\'s later success tested other code than the cancelled dev run');
  assert.match(cross.detail, /cancelled on dev/);
  const same = rf.trunkGreenVerdict([run({ branch: 'dev', conclusion: 'cancelled' }), run({ branch: 'dev', createdAt: at(1.1) })], B);
  assert.strictEqual(same.ok, true);
  assert.match(same.detail, /on dev \+ main/);
  assert.match(rf.trunkGreenVerdict(null, B).detail, /on dev \+ main failed/);
});

// ---- regressions --------------------------------------------------------------------------------

test('regressionVerdict: open refuses; closed after the start needs a new candidate; closed before is fine', () => {
  const start = { periodStart: at(1) };
  const open = rf.regressionVerdict([{ number: 7, state: 'open' }], start);
  assert.deepStrictEqual([open.ok, open.permanent], [false, false]);
  const after = rf.regressionVerdict([{ number: 7, state: 'closed', closedAt: at(2) }], start);
  assert.deepStrictEqual([after.ok, after.permanent], [false, true]);
  assert.strictEqual(rf.regressionVerdict([{ number: 7, state: 'closed', closedAt: at(0.5) }], start).ok, true);
  assert.strictEqual(rf.regressionVerdict([], start).ok, true);
  assert.strictEqual(rf.regressionVerdict(null, start).ok, false);
});

// ---- decide -------------------------------------------------------------------------------------

const OK = { ok: true, detail: 'ok' };
function facts(over = {}) {
  const selection = rf.selectCandidate([rcTag('v1.2.1-rc.1')]);
  return {
    policy: AUTO,
    selection,
    tracking: { number: 12, createdAt: T0, held: false },
    supersededHeld: [],
    period: rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(4) }),
    trunk: { ok: true, permanent: false, pending: false, detail: 'green' },
    regressions: { ok: true, permanent: false, detail: 'none' },
    ci: OK, suite: OK, cutRun: OK, schema: OK, switches: OK,
    manifests: [], ancestry: { ok: true, shallow: false }, tags: ['v1.2.0', 'v1.2.1-rc.1'],
    human: { bar: false, answeredBy: null },
    ...over,
  };
}

test('decide: every state and condition name is in the frozen vocabulary', () => {
  const v = rf.decide(facts());
  assert.ok(rf.STATES.includes(v.state));
  for (const c of v.checks) assert.ok(rf.CONDITIONS.includes(c.condition), c.condition);
});

test('decide, auto row: clean period -> finalized; before its end -> testing; pending trunk -> testing', () => {
  const v = rf.decide(facts());
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(v.finalTag, 'v1.2.1');
  assert.strictEqual(rf.decide(facts({ period: rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(2) }) })).state, 'testing');
  assert.strictEqual(rf.decide(facts({ trunk: { ok: false, permanent: false, pending: true, detail: 'in flight' } })).state, 'testing');
});

test('decide: release-hold wins over everything after the candidate — on the current or a superseded issue', () => {
  assert.strictEqual(rf.decide(facts({ tracking: { number: 12, createdAt: T0, held: true } })).state, 'held');
  const sup = rf.decide(facts({ supersededHeld: [9] }));
  assert.strictEqual(sup.state, 'held');
  assert.match(sup.checks.find((c) => c.condition === 'release-hold').detail, /#9/);
  assert.strictEqual(rf.decide(facts({ tracking: { number: 12, createdAt: T0, held: true }, regressions: { ok: false, permanent: true, detail: 'x' } })).state, 'held');
});

test('decide: a regression fixed after the start, or a red trunk on the auto row, needs a new candidate', () => {
  assert.strictEqual(rf.decide(facts({ regressions: { ok: false, permanent: true, detail: 'x' } })).state, 'needs-new-candidate');
  assert.strictEqual(rf.decide(facts({ trunk: { ok: false, permanent: true, pending: false, detail: 'red' } })).state, 'needs-new-candidate');
  assert.strictEqual(rf.decide(facts({ regressions: { ok: false, permanent: false, detail: 'open' } })).state, 'refused');
  assert.strictEqual(rf.decide(facts({ ci: { ok: false, detail: 'red' } })).state, 'refused');
  assert.strictEqual(rf.decide(facts({ schema: { ok: false, detail: 'drop' } })).state, 'refused');
});

// ---- #770: the grant that cleared schema-additive for the candidate clears it for the final -------

const DESTRUCTIVE = { ok: false, destructive: true, detail: 'destructive schema change since v1.2.0 — a release carrying one is a human\'s to cut: db/down.sql:3: `DROP CONSTRAINT`' };
const schemaRow = (v) => v.checks.find((c) => c.condition === 'schema-additive');

test('#770 decide: a measured destructive finding with the version\'s migration grant clears, and the row names whose decision', () => {
  const v = rf.decide(facts({ schema: DESTRUCTIVE, schemaGrant: { ok: true, issue: 12, version: 'v1.2.1' } }));
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(schemaRow(v).ok, true);
  assert.match(schemaRow(v).detail, /`DROP CONSTRAINT` — cleared by a person's decision: the migration grant on the tracking issue #12 for v1\.2\.1/);
  // The final tag message records it, like the cut's does.
  const msg = rf.tagMessage(v, { candidate: { version: 'v1.2.1', tag: 'v1.2.1-rc.1', sha: 'abc' }, period: null, actor: 'x' });
  assert.match(msg, /schema-additive: ok — .*cleared by a person's decision: the migration grant on the tracking issue #12 for v1\.2\.1/);
});

test('#770 decide: no grant, a grant for another version, or a failed grant read still refuses — and the row names the one command', () => {
  for (const schemaGrant of [undefined, null, { ok: false, version: 'v1.2.1', reason: 'no open tracking issue for v1.2.1 yet to carry a grant' }, { ok: true, issue: 12, version: 'v1.3.0' }]) {
    const v = rf.decide(facts({ schema: DESTRUCTIVE, schemaGrant }));
    assert.strictEqual(v.state, 'refused', JSON.stringify(schemaGrant));
    assert.strictEqual(schemaRow(v).ok, false);
    assert.match(schemaRow(v).detail, /`DROP CONSTRAINT` — a person lets it through with the migration grant on v1\.2\.1's tracking issue: COLAB_HUMAN=1 colab migration-grant 12 --branch v1\.2\.1/);
  }
});

test('#770 decide: the grant clears only a MEASURED destructive finding — an unread tree or a plain failure stays refused', () => {
  const grant = { ok: true, issue: 12, version: 'v1.2.1' };
  for (const schema of [
    { ok: false, unread: true, destructive: true, detail: 'the migration files could not be read' },
    { ok: false, detail: 'migrations: none contradicts a Laravel migrations directory' },
  ]) {
    const v = rf.decide(facts({ schema, schemaGrant: grant }));
    assert.strictEqual(v.state, 'refused');
    assert.strictEqual(schemaRow(v).ok, false);
    assert.strictEqual(schemaRow(v).detail, schema.detail, 'the row is untouched');
  }
  // A clean schema is not rewritten by a grant that happens to be present.
  assert.strictEqual(schemaRow(rf.decide(facts({ schemaGrant: grant }))).detail, 'ok');
});

test('#670: decide — a not-checked schema verdict refuses nothing, and its row carries checked: false', () => {
  const v = rf.decide(facts({ schema: { ok: true, checked: false, detail: 'not checked — nothing read' } }));
  assert.strictEqual(v.state, 'finalized');
  const row = v.checks.find((c) => c.condition === 'schema-additive');
  assert.strictEqual(row.checked, false);
  assert.ok(!('checked' in rf.decide(facts()).checks.find((c) => c.condition === 'schema-additive')));
});

test('decide, human row: no bar -> candidate-ready with the pinned handoff; bar -> finalized; the period is informational', () => {
  const early = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(1) });
  const ready = rf.decide(facts({ policy: HUMAN, period: early, trunk: { ok: false, permanent: true, pending: false, detail: 'red' } }));
  assert.strictEqual(ready.state, 'candidate-ready');
  assert.strictEqual(ready.finalTag, null);
  assert.match(ready.handoff, /--tag v1\.2\.1-rc\.1/);
  assert.match(ready.handoff, /--answered-by/);
  assert.strictEqual(ready.checks.find((c) => c.condition === 'test-period').required, false);
  const done = rf.decide(facts({ policy: HUMAN, period: early, human: { bar: true, answeredBy: 'Ops' } }));
  assert.strictEqual(done.state, 'finalized');
  assert.strictEqual(rf.decide(facts({ policy: HUMAN, human: { bar: true, answeredBy: 'Ops' }, tracking: { number: 12, createdAt: T0, held: true } })).state, 'held', 'the bar never overrides a hold');
});

test('#549 decide, human row with test-period 0d: no period — the bar finalizes at once, an agent run is candidate-ready', () => {
  const ZERO = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: 'https://x.invalid', deploy: 'tag', release: { 'test-period': '0d' } });
  assert.deepStrictEqual(ZERO.findings, []);
  const period = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 0, now: T0 });
  assert.strictEqual(period.elapsed, true);
  assert.strictEqual(period.days, 0);
  assert.match(period.detail, /no test period/);
  const ready = rf.decide(facts({ policy: ZERO, period }));
  assert.strictEqual(ready.state, 'candidate-ready');
  const tp = ready.checks.find((c) => c.condition === 'test-period');
  assert.strictEqual(tp.required, false);
  assert.strictEqual(tp.ok, true);
  const done = rf.decide(facts({ policy: ZERO, period, human: { bar: true, answeredBy: 'Ops' } }));
  assert.strictEqual(done.state, 'finalized');
  const msg = rf.tagMessage(done, { candidate: { version: 'v1.2.1', tag: 'v1.2.1-rc.1', sha: 'a'.repeat(40) }, period, actor: 'Ops' });
  assert.match(msg, /Test period: none \(release\.test-period: 0d/);
  assert.strictEqual(rf.decide(facts({ policy: ZERO, period, human: { bar: true, answeredBy: 'Ops' }, tracking: { number: 12, createdAt: T0, held: true } })).state, 'held', 'no period never lifts a hold');
});

test('#548 decide, human row, older --tag: its own clean clock without the bar; a regression or red in its window -> no final', () => {
  const selection = { ...rf.selectCandidate([rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2', { date: at(3.5) })], 'v1.2.1-rc.1'), leftOut: 4 };
  const bar = { bar: true, answeredBy: 'Ops' };
  const elapsed = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(4) });
  const young = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(2) });
  const older = (over) => rf.decide(facts({ policy: HUMAN, selection, period: elapsed, ...over }));

  // older eligible without the bar
  const ready = older();
  assert.strictEqual(ready.state, 'candidate-ready');
  assert.match(ready.handoff, /--tag v1\.2\.1-rc\.1 /, 'the handoff names the older candidate, not the newest');
  const tp = ready.checks.find((c) => c.condition === 'test-period');
  assert.strictEqual(tp.required, true, 'without the bar an older pin is held to its own period, on a human row too');
  assert.match(tp.detail, /#548/);
  assert.strictEqual(ready.checks.find((c) => c.condition === 'trunk-green').required, true);
  const cand = ready.checks.find((c) => c.condition === 'candidate');
  assert.match(cand.detail, /newer, still open: v1\.2\.1-rc\.2/);
  assert.match(cand.detail, /leaves out 4 commits on main since it was cut/);
  // without the bar an unfinished period is not handed over
  assert.strictEqual(older({ period: young }).state, 'testing');
  const done = older({ human: bar });
  assert.strictEqual(done.state, 'finalized');
  assert.strictEqual(done.finalTag, 'v1.2.1');

  // older with a regression or a hold
  assert.strictEqual(older({ human: bar, regressions: { ok: false, permanent: false, detail: 'open #7' } }).state, 'refused');
  assert.strictEqual(older({ human: bar, regressions: { ok: false, permanent: true, detail: 'fixed after start' } }).state, 'needs-new-candidate');
  // red inside its own window
  assert.strictEqual(older({ human: bar, trunk: { ok: false, permanent: true, pending: false, detail: 'red' } }).state, 'needs-new-candidate');
  // a hold still wins
  assert.strictEqual(older({ human: bar, supersededHeld: [9] }).state, 'held');

  // the newest pin on the same row keeps #549's rule: the period is informational
  const newest = rf.selectCandidate([rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2')], 'v1.2.1-rc.2');
  assert.strictEqual(rf.decide(facts({ policy: HUMAN, selection: newest, period: young, human: bar })).state, 'finalized');
});

test('#866 decide, human row, older --tag before its period ends: the human bar finalizes it; period reported, trunk-green required', () => {
  const selection = { ...rf.selectCandidate([rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2')], 'v1.2.1-rc.1'), leftOut: 3 };
  const bar = { bar: true, answeredBy: 'Ops' };
  const young = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(1.25) });
  const f = (over) => rf.decide(facts({ policy: HUMAN, selection, period: young, human: bar, ...over }));

  const done = f();
  assert.strictEqual(done.state, 'finalized');
  assert.strictEqual(done.finalTag, 'v1.2.1');
  const tp = done.checks.find((c) => c.condition === 'test-period');
  assert.deepStrictEqual([tp.ok, tp.required], [false, false]);
  assert.match(tp.detail, /reported, not required:.*#866/);
  const tg = done.checks.find((c) => c.condition === 'trunk-green');
  assert.deepStrictEqual([tg.ok, tg.required], [true, true]);
  const cand = done.checks.find((c) => c.condition === 'candidate');
  assert.match(cand.detail, /newer, still open: v1\.2\.1-rc\.2/);
  assert.match(cand.detail, /leaves out 3 commits on main since it was cut/);

  // everything else stays required
  assert.strictEqual(f({ regressions: { ok: false, permanent: false, detail: 'open #7' } }).state, 'refused');
  assert.strictEqual(f({ regressions: { ok: false, permanent: true, detail: 'fixed after start' } }).state, 'needs-new-candidate');
  assert.strictEqual(f({ supersededHeld: [9] }).state, 'held');
  assert.strictEqual(f({ schema: { ok: false, detail: 'drop column' } }).state, 'refused');
  assert.strictEqual(f({ ci: { ok: false, detail: 'red' } }).state, 'refused');
  assert.strictEqual(f({ heavy: { ok: false, pending: true, detail: 'in flight' } }).state, 'testing');

  // trunk-green stays required over the elapsed part of its window, up to this final
  assert.strictEqual(f({ trunk: { ok: false, permanent: false, pending: true, detail: 'in flight' } }).state, 'testing');
  assert.strictEqual(f({ trunk: { ok: false, permanent: true, pending: false, detail: 'red' } }).state, 'needs-new-candidate');
  assert.strictEqual(f({ trunk: { ok: false, permanent: false, pending: false, detail: 'unread' } }).state, 'refused');
  // without the bar it is not finalized
  assert.strictEqual(rf.decide(facts({ policy: HUMAN, selection, period: young })).state, 'testing');
});

test('#548 decide, auto row, older --tag: same rule as the newest — its own clean period finalizes', () => {
  const selection = rf.selectCandidate([rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2', { date: at(3.5) })], 'v1.2.1-rc.1');
  assert.strictEqual(rf.decide(facts({ selection })).state, 'finalized');
  const young = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(2) });
  assert.strictEqual(rf.decide(facts({ selection, period: young })).state, 'testing');
  assert.strictEqual(rf.decide(facts({ selection, period: young, human: { bar: true, answeredBy: 'Ops' } })).state, 'testing', 'the human bar does not shorten the period on an automatic-final row');
});

test('decide: rows with nothing to finalize refuse; no candidate and already-final are their own states', () => {
  for (const cfg of [{ exposure: 'self' }, { exposure: 'live', deploy: 'push-main' }, { tier: 'B' }]) {
    assert.strictEqual(rf.decide(facts({ policy: releasePolicy.evaluateRelease({ trunk: 'main', ...cfg }) })).state, 'refused', JSON.stringify(cfg));
  }
  assert.strictEqual(rf.decide(facts({ selection: rf.selectCandidate([]) })).state, 'no-candidate');
  assert.strictEqual(rf.decide(facts({ selection: { kind: 'already-final', version: 'v1.2.1', detail: 'x' } })).state, 'already-final');
  assert.strictEqual(rf.decide(facts({ selection: rf.selectCandidate([rcTag('v1.2.1-rc.1', { onMain: false })]) })).state, 'refused');
  assert.strictEqual(rf.decide(facts({ tracking: { error: 'two open' } })).state, 'refused');
});

test('handoff and tag message', () => {
  assert.strictEqual(rf.handoffCommand('v1.2.1-rc.2'), 'COLAB_HUMAN=1 colab release finalize --tag v1.2.1-rc.2 --answered-by "<your name>"');
  const f = facts();
  const v = rf.decide(f);
  const msg = rf.tagMessage(v, { candidate: f.selection.candidate, period: f.period, actor: 'automatic' });
  assert.match(msg.split('\n')[0], /^v1\.2\.1 — release \(colab release finalize\)$/);
  assert.match(msg, /Candidate: v1\.2\.1-rc\.1/);
  assert.match(msg, /- trunk-green: ok/);
});

// ---- --auto: newest clean candidate, each on its own clock (#423) -------------------------------

/**
 * A repo cutting one candidate a day: rc.1 at day 0, rc.2 at day 1, … rc.K at day K-1, all v1.3.0
 * (the version only moves on a feat). Judges each the way the CLI's --auto walk does: its own
 * period from its own cut, trunk read over its own window, then pickNewestClean.
 */
function dailyWalk({ days, now, redAt = null, regressions = [], held = false }) {
  const tags = [{ name: 'v1.2.0', annotated: true, sha: 'f'.repeat(40), date: at(-10), subject: 'v1.2.0', onMain: true }];
  for (let d = 0; d < days; d++) tags.push(rcTag(`v1.3.0-rc.${d + 1}`, { date: at(d), sha: String(d).repeat(40).slice(0, 40) }));
  const runs = [];
  for (let d = 0; d <= now; d += 0.25) runs.push({ workflowName: 'ci', status: 'completed', conclusion: redAt !== null && Math.abs(d - redAt) < 0.01 ? 'failure' : 'success', createdAt: at(d), headSha: 'x', event: 'push' });
  const evals = [];
  for (const c of rf.openCandidates(tags)) {
    const period = rf.periodVerdict({ cutAt: c.cutAt, trackingCreatedAt: T0, testPeriodDays: 3, now: at(now) });
    if (!period.elapsed && evals.length) continue;
    const trunk = rf.trunkGreenVerdict(runs, { periodStart: period.start, periodEnd: period.endsAt, suiteWorkflows: ['ci'] });
    const verdict = rf.decide(facts({
      selection: { kind: 'candidate', candidate: c, superseded: [], detail: c.tag },
      tracking: { number: 12, createdAt: T0, held }, period, trunk,
      regressions: rf.regressionVerdict(regressions, { periodStart: period.start }), tags: tags.map((t) => t.name),
    }));
    evals.push({ candidate: c, verdict });
  }
  return rf.pickNewestClean(evals);
}

test('--auto: with a candidate cut every day, a final still lands every test period', () => {
  // day 3: rc.1 (cut day 0) has had its full 3 days; rc.2..rc.4 are younger. Before #423 the newest
  // (rc.4) was the only one judged, and it is always < 3 days old — no final, ever.
  const p = dailyWalk({ days: 4, now: 3.1 });
  assert.strictEqual(p.verdict.state, 'finalized');
  assert.strictEqual(p.candidate.tag, 'v1.3.0-rc.1');
  // day 6: rc.4 (cut day 3) is the newest one whose own period elapsed — newer ones do not restart it.
  const later = dailyWalk({ days: 7, now: 6.1 });
  assert.strictEqual(later.candidate.tag, 'v1.3.0-rc.4');
  assert.strictEqual(later.verdict.state, 'finalized');
  // day 2: nobody's period elapsed yet — the newest is reported testing.
  assert.strictEqual(dailyWalk({ days: 3, now: 2 }).verdict.state, 'testing');
});

test('--auto: a red trunk run inside a candidate\'s own window disqualifies it, not older or newer ones outside it', () => {
  // red at day 3.5: rc.4 (window day 3..6) saw it; rc.3 (window day 2..5) saw it; rc.1 (0..3) did not.
  const p = dailyWalk({ days: 7, now: 6.1, redAt: 3.5 });
  assert.notStrictEqual(p.candidate.tag, 'v1.3.0-rc.4');
  assert.strictEqual(p.verdict.state, 'finalized');
  assert.strictEqual(p.candidate.tag, 'v1.3.0-rc.1');
});

test('--auto: the hold and the regression rules are unchanged', () => {
  assert.strictEqual(dailyWalk({ days: 4, now: 3.1, held: true }).verdict.state, 'held');
  const open = dailyWalk({ days: 4, now: 3.1, regressions: [{ number: 7, state: 'open' }] });
  assert.notStrictEqual(open.verdict.state, 'finalized');
  // fixed at day 1.5: rc.1/rc.2 periods began before the fix (not in them) — rc.3 (cut day 2) carries it.
  const fixed = dailyWalk({ days: 6, now: 5.1, regressions: [{ number: 7, state: 'closed', closedAt: at(1.5) }] });
  assert.strictEqual(fixed.candidate.tag, 'v1.3.0-rc.3');
  assert.strictEqual(fixed.verdict.state, 'finalized');
});

test('openCandidates: newest first; a hand-made or off-main one is listed with its refusal', () => {
  const c = rf.openCandidates([rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2', { onMain: false }), rcTag('v1.3.0-rc.1', { subject: 'mine' }), { name: 'v1.2.0', annotated: true, sha: 'b', date: T0, subject: 'x', onMain: true }]);
  assert.deepStrictEqual(c.map((x) => x.tag), ['v1.3.0-rc.1', 'v1.2.1-rc.2', 'v1.2.1-rc.1']);
  assert.match(c[0].refused, /not made by/);
  assert.match(c[1].refused, /not on origin\/main/);
  assert.strictEqual(c[2].refused, null);
});

test('trunkGreenVerdict: periodEnd bounds the window', () => {
  const runs = [{ workflowName: 'ci', status: 'completed', conclusion: 'failure', createdAt: at(5), headSha: 'x', event: 'push' }];
  assert.strictEqual(rf.trunkGreenVerdict(runs, { periodStart: at(0), suiteWorkflows: ['ci'] }).ok, false);
  assert.strictEqual(rf.trunkGreenVerdict(runs, { periodStart: at(0), periodEnd: at(3), suiteWorkflows: ['ci'] }).ok, true);
});

// ---- pre-tag checks before a final (#424) -------------------------------------------------------

test('decide: each pre-tag check refuses a final under its own name', () => {
  const name = (v) => v.checks.filter((c) => c.required && !c.ok).map((c) => c.condition);
  // #484: AUTO (public-tool) defaults to version-source: tag, so a refusing manifest is declared
  const pinned = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: null, deploy: 'none', release: { 'version-source': 'manifest' } });
  const man = rf.decide(facts({ policy: pinned, manifests: [{ file: 'VERSION', version: '1.2.0' }] }));
  assert.strictEqual(man.state, 'refused');
  assert.deepStrictEqual(name(man), ['manifest-version']);
  const shallow = rf.decide(facts({ ancestry: { ok: false, shallow: true } }));
  assert.deepStrictEqual(name(shallow), ['on-trunk']);
  const back = rf.decide(facts({ tags: ['v1.2.0', 'v1.4.0', 'v1.2.1-rc.1'] }));
  assert.strictEqual(back.state, 'refused');
  assert.deepStrictEqual(name(back), ['outranks-final']);
});

test('#484: under the default, a lagging manifest does not refuse a final — cut and finalize agree', () => {
  const blocked = (v) => v.checks.filter((c) => c.required && !c.ok).map((c) => c.condition);
  for (const policy of [AUTO, HUMAN]) {
    assert.strictEqual(policy.effective.versionSource, 'tag');
    const v = rf.decide(facts({ policy, manifests: [{ file: 'VERSION', version: '1.2.0' }] }));
    assert.ok(!blocked(v).includes('manifest-version'), `${policy.effective.route}: ${JSON.stringify(blocked(v))}`);
  }
});

// ---- announcing the final (#426) ----------------------------------------------------------------

test('carriedIssues: every GitHub closing keyword, deduplicated and sorted, tracking issues excluded', () => {
  const msgs = [
    'fix: a bug (#40)\n\nCloses #12',
    'feat: thing\n\nFixes: #3\nresolved #12\nRefs #77',
    'chore: release record\n\nCloses #100',
    '',
  ];
  assert.deepStrictEqual(rf.carriedIssues(msgs, { exclude: [100] }), [3, 12]);
  assert.deepStrictEqual(rf.carriedIssues(['docs: mentions #5 and (#6)']), [], 'a bare reference is not carried — only what trunk closed');
});

test('previousFinal: the highest final strictly below the version, never a candidate', () => {
  const tags = ['v1.1.0', 'v1.2.0', 'v1.2.1-rc.1', 'v1.3.0', 'v1.2.1'];
  assert.strictEqual(rf.previousFinal(tags, 'v1.3.0'), 'v1.2.1');
  assert.strictEqual(rf.previousFinal(tags, 'v1.1.0'), null);
});

test('releasedComment: carries the per-version event marker hasEvent finds', () => {
  const body = rf.releasedComment('v1.3.0', 'abcdef1234567');
  assert.match(body, /Released in \*\*v1\.3\.0\*\* \(`abcdef1`\)/);
  assert.ok(rf.hasEvent([{ body }], rf.releasedEvent('v1.3.0')));
  assert.ok(!rf.hasEvent([{ body }], rf.releasedEvent('v1.3.1')));
});

// ---- #441: an operator-granted automatic final on deploy-tag -------------------------------------

const GRANTED = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: 'https://x.invalid', deploy: 'tag', release: { final: 'auto', 'final-grant': 77 } });
const GRANT_OK = { ok: true, ruledBy: 'Operator', detail: 'release.final-grant #77: decision recorded, ruled by Operator' };
const NO_MIGRATION = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: true });

test('#441 (a): deploy-tag with no grant -> a human final, as today', () => {
  const v = rf.decide(facts({ policy: HUMAN }));
  assert.strictEqual(v.state, 'candidate-ready');
  assert.strictEqual(v.grant, null);
  assert.ok(!v.checks.some((c) => c.condition === 'final-grant'));
});

test('#441 (b): a valid grant -> an automatic final, and the tag message names whose choice it was', () => {
  assert.deepStrictEqual(GRANTED.findings, []);
  const f = facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: NO_MIGRATION });
  const v = rf.decide(f);
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(v.finalTag, 'v1.2.1');
  assert.deepStrictEqual(v.grant, { issue: 77, ruledBy: 'Operator' });
  for (const c of v.checks) assert.ok(rf.CONDITIONS.includes(c.condition), c.condition);
  const msg = rf.tagMessage(v, { candidate: f.selection.candidate, period: f.period, actor: 'automatic' });
  assert.match(msg, /Automatic final granted by: release\.final-grant -> decision #77, ruled by Operator/);
  // the auto conditions still apply: before the period ends it is testing, a hold still holds
  assert.strictEqual(rf.decide({ ...f, period: rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(1) }) }).state, 'testing');
  assert.strictEqual(rf.decide({ ...f, tracking: { number: 12, createdAt: T0, held: true } }).state, 'held');
});

test('#441 (c): a valid grant + an ungranted migration -> no automatic final; the human command is handed over', () => {
  const migrations = rf.migrationGrantVerdict({ paths: ['database/migrations/2026_10_02_add_x.php'], grant: { issue: 12, ok: false, reason: '#12 does not carry the `migration-granted` label' }, since: 'v1.2.0' });
  assert.strictEqual(migrations.ok, false);
  const v = rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations }));
  assert.strictEqual(v.state, 'candidate-ready');
  assert.strictEqual(v.finalTag, null);
  assert.strictEqual(v.grant, null);
  assert.match(v.handoff, /COLAB_HUMAN=1 colab release finalize --tag v1\.2\.1-rc\.1/);
  const m = v.checks.find((c) => c.condition === 'migration-grant');
  assert.strictEqual(m.ok, false);
  assert.match(m.detail, /add_x\.php.*falls back to a human act/);
  // granted on the tracking issue -> automatic again
  const granted = rf.migrationGrantVerdict({ paths: ['database/migrations/2026_10_02_add_x.php'], grant: { issue: 12, ok: true }, since: 'v1.2.0' });
  assert.strictEqual(rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: granted })).state, 'finalized');
  // unread migrations never count as none
  assert.strictEqual(rf.migrationGrantVerdict({ paths: null }).ok, false);
});

// ---- #671: an empty migration list proves "none changed" only where a migration could be seen ------

test('#671 (a): no layout + no paths -> ok:false, and the detail names `migrations:` and the human way out', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: false });
  assert.strictEqual(v.ok, false);
  assert.ok(!v.unread, 'a measured absence of any layout is a finding, not an unread read');
  assert.match(v.detail, /`migrations:`/);
  assert.match(v.detail, /no migration was read since v1\.2\.0/);
  assert.match(v.detail, /the final is a human act/);
  assert.doesNotMatch(v.detail, /no migration file changed/, 'nothing read never reads as nothing changed');
  // through decide(): the granted automatic final is taken away, the human command handed over
  const d = rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: v }));
  assert.strictEqual(d.state, 'candidate-ready');
  assert.strictEqual(d.finalTag, null);
  assert.strictEqual(d.grant, null);
  assert.match(d.handoff, /COLAB_HUMAN=1 colab release finalize --tag v1\.2\.1-rc\.1/);
  const m = d.checks.find((c) => c.condition === 'migration-grant');
  assert.strictEqual(m.ok, false);
  assert.match(m.detail, /`migrations:`.*falls back to a human act/);
});

test('#671 (b): a layout (declared or default) + no paths -> ok:true, as before', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: true });
  assert.strictEqual(v.ok, true);
  assert.match(v.detail, /no migration file changed since v1\.2\.0/);
  assert.strictEqual(rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: v })).state, 'finalized');
});

test('#671 (c): layout unread (null) or never passed -> ok:false, unread:true', () => {
  for (const layout of [null, undefined]) {
    const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout });
    assert.strictEqual(v.ok, false, String(layout));
    assert.strictEqual(v.unread, true, String(layout));
    assert.match(v.detail, /could not be read for a migration layout/);
    assert.match(v.detail, /`migrations:`/);
  }
  // a non-empty list is evidence on its own: the layout is not consulted
  const seen = rf.migrationGrantVerdict({ paths: ['backend/migrations/1.sql'], grant: { issue: 12, ok: true }, since: 'v1.2.0', layout: null });
  assert.strictEqual(seen.ok, true);
});

// ---- #672: `migrations: none` — "nothing to read", not "cannot see" ------------------------------

test('#672: none + no layout + no paths -> ok:true naming the reason; the granted final is taken', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: false, none: { reason: 'no database', dirs: [] } });
  assert.strictEqual(v.ok, true);
  assert.match(v.detail, /no schema migrations to read since v1\.2\.0: the repo declares `migrations: none` \(no database\)/);
  assert.strictEqual(rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: v })).state, 'finalized');
});

test('#672 S1.migrations.11: none + a default layout -> refused, migrations changed or not (the #671 rule stays)', () => {
  const none = { reason: 'no database', dirs: ['database/migrations/'] };
  for (const paths of [[], ['database/migrations/2026_x.php']]) {
    const v = rf.migrationGrantVerdict({ paths, grant: { issue: 12, ok: true }, since: 'v1.2.0', layout: true, none });
    assert.strictEqual(v.ok, false, paths.join());
    assert.match(v.detail, /database\/migrations\/ exists at the commit/);
  }
});

test('#672: none + an unread tree -> still unread and refused; no none -> #671 unchanged', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: null, none: { reason: 'no database' } });
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.unread, true);
  const blind = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: false, none: null });
  assert.strictEqual(blind.ok, false);
  assert.match(blind.detail, /none: <why>/, 'the way out now names the none declaration');
});

test('#441: a grant that no longer resolves (reopened, unread) falls back to a human final; the human bar still works', () => {
  const reopened = { ok: false, ruledBy: null, detail: 'release.final-grant #77 does not grant an automatic final: its decision was reopened' };
  const v = rf.decide(facts({ policy: GRANTED, finalGrant: reopened, migrations: NO_MIGRATION }));
  assert.strictEqual(v.state, 'candidate-ready');
  assert.match(v.checks.find((c) => c.condition === 'final-grant').detail, /reopened — the final falls back to a human act/);
  assert.strictEqual(rf.decide(facts({ policy: GRANTED, migrations: NO_MIGRATION })).state, 'candidate-ready', 'unresolved = no grant');
  const human = rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: NO_MIGRATION, human: { bar: true, answeredBy: 'Ops' } }));
  assert.strictEqual(human.state, 'finalized');
  assert.strictEqual(human.grant, null, 'a human-bar final is the human\'s, not the grant\'s');
});

// ---- #446: deploy-tag-fast has no candidate to finalize --------------------------------------------

test('#446 deploy-tag-fast: finalize reports no-candidate and never finalizes a leftover -rc', () => {
  const fast = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: 'https://x.invalid', deploy: 'tag',
    release: { route: 'deploy-tag-fast', 'final-grant': 77, 'health-url': 'https://x.invalid/health', rollback: 'auto' } });
  assert.deepStrictEqual(fast.findings, []);
  const v = rf.decide(facts({ policy: fast, finalGrant: GRANT_OK, migrations: NO_MIGRATION }));
  assert.strictEqual(v.state, 'no-candidate');
  assert.strictEqual(v.finalTag, null);
  assert.match(v.checks.find((c) => c.condition === 'candidate').detail, /deploy-tag-fast cuts its finals/);
});

// ---- #468: why no final -------------------------------------------------------------------------

test('#468 trunkGreenVerdict carries redAt; windowHasRed reads the same half-open window', () => {
  const red = rf.trunkGreenVerdict([run({ conclusion: 'failure', createdAt: at(1) })], TG);
  assert.deepStrictEqual(red.redAt, [at(1)]);
  const period = { start: at(0), endsAt: at(1) };
  assert.strictEqual(rf.windowHasRed(period, [at(0.5)]), at(0.5));
  assert.strictEqual(rf.windowHasRed(period, [at(0)]), at(0), 'the start is inside');
  assert.strictEqual(rf.windowHasRed(period, [at(1)]), null, 'endsAt is outside, as in trunkGreenVerdict');
  assert.strictEqual(rf.windowHasRed(period, []), null);
});

test('#468 pickNewestClean: every skipped candidate says why, and when its own period ends', () => {
  const p = dailyWalk({ days: 4, now: 2 }); // nothing has elapsed yet
  assert.strictEqual(p.verdict.state, 'testing');
  // dailyWalk judges only the newest when none elapsed — so evaluate several by hand.
  const evals = ['v1.3.0-rc.3', 'v1.3.0-rc.2'].map((tag, i) => ({
    candidate: { tag },
    verdict: { state: i ? 'needs-new-candidate' : 'testing', checks: [
      { condition: 'test-period', ok: !!i, required: true, detail: '3d test period … (20h left)' },
      { condition: 'trunk-green', ok: !i, required: true, detail: 'trunk went red at X' },
    ] },
    period: { start: at(i), endsAt: at(3 + i) },
  }));
  const pick = rf.pickNewestClean(evals);
  assert.deepStrictEqual(pick.skipped, [{ tag: 'v1.3.0-rc.2', state: 'needs-new-candidate', detail: 'trunk-green: trunk went red at X', endsAt: at(4) }]);
});

test('#468 whyNoFinal: all testing names the earliest end; a stuck state names its check; a final explains nothing', () => {
  const checks = [{ condition: 'test-period', ok: false, required: true, detail: 'ends later (40h left)' }];
  const testing = rf.whyNoFinal({
    state: 'testing', candidate: { tag: 'v1.3.0-rc.5' }, checks, period: { endsAt: at(5) },
    skipped: [{ tag: 'v1.3.0-rc.4', state: 'testing', endsAt: at(4.5) }, { tag: 'v1.3.0-rc.1', state: 'testing', endsAt: at(3) }],
    now: at(2),
  });
  assert.deepStrictEqual(testing.next, { tag: 'v1.3.0-rc.1', endsAt: at(3), hoursLeft: 24 });
  assert.match(testing.line, /^no candidate's own test period has elapsed clean — v1\.3\.0-rc\.1 is first, its own test period ends .* \(24h left\)$/);

  const mixed = rf.whyNoFinal({
    state: 'testing', candidate: { tag: 'v1.3.0-rc.5' }, checks, period: { endsAt: at(5) },
    skipped: [{ tag: 'v1.3.0-rc.2', state: 'needs-new-candidate', endsAt: at(4) }], now: at(2),
  });
  assert.match(mixed.line, /v1\.3\.0-rc\.5 is still testing \(test-period: ends later \(40h left\)\); v1\.3\.0-rc\.5 is first.*; older candidates: 1 needs-new-candidate$/);

  const stuck = rf.whyNoFinal({
    state: 'needs-new-candidate', candidate: { tag: 'v1.3.0-rc.5' },
    checks: [{ condition: 'trunk-green', ok: false, required: true, detail: 'trunk went red during the test period: ci failure' }],
    skipped: [], now: at(2),
  });
  assert.strictEqual(stuck.next, null);
  assert.strictEqual(stuck.line, 'v1.3.0-rc.5: needs-new-candidate — trunk-green: trunk went red during the test period: ci failure');

  assert.strictEqual(rf.whyNoFinal({ state: 'finalized', now: at(2) }), null);
  assert.strictEqual(rf.whyNoFinal({ state: 'already-final', now: at(2) }), null);
  assert.match(rf.whyNoFinal({ state: 'no-candidate', checks: [{ condition: 'candidate', ok: false, detail: 'no rc tag' }], now: at(2) }).line, /^no open candidate to finalize — candidate: no rc tag$/);
});

// ---- #566: the run that cut the candidate --------------------------------------------------------

const CUT = '2026-10-07T10:00:00.000Z';
const off = (min) => new Date(Date.parse(CUT) + min * 60000).toISOString();
const cutRow = (over) => ({ headSha: 'a'.repeat(40), status: 'completed', conclusion: 'success', workflowName: 'Release (auto)', event: 'workflow_run', ...over });

test('#566 cutRunVerdict: the cutter cancelled, an older green run at the same sha that cut nothing -> not ok, names the run', () => {
  const rows = [
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(20), conclusion: 'cancelled' }), // cut at CUT, then its publish was cancelled
    cutRow({ databaseId: 901, createdAt: off(-60), updatedAt: off(-50), conclusion: 'success' }), // earlier run, "nothing to cut"
    cutRow({ databaseId: 800, createdAt: off(-90), updatedAt: off(-70), workflowName: 'CI' }),
  ];
  const v = rf.cutRunVerdict(rows, { tag: 'v1.2.1-rc.3', cutAt: CUT });
  assert.strictEqual(v.ok, false);
  assert.deepStrictEqual(v.runs, [902]);
  assert.match(v.detail, /Release \(auto\) run 902 concluded cancelled/);
  assert.match(v.detail, /v1\.2\.1-rc\.3's artifacts may not exist/);
  assert.match(v.detail, /gh run rerun 902 --failed/);
  assert.doesNotMatch(v.detail, /901/);
});

test('#566 cutRunVerdict: a green cutter is ok; failed or still-running cutters are not', () => {
  const ok = rf.cutRunVerdict([cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30) }), cutRow({ databaseId: 800, createdAt: off(-90), updatedAt: off(-70), workflowName: 'CI' })], { tag: 't', cutAt: CUT });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.runs, [902]);
  assert.strictEqual(rf.cutRunVerdict([cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30), conclusion: 'failure' })], { tag: 't', cutAt: CUT }).ok, false);
  const live = rf.cutRunVerdict([cutRow({ databaseId: 902, createdAt: off(-3), status: 'in_progress', conclusion: null })], { tag: 't', cutAt: CUT });
  assert.strictEqual(live.ok, false);
  assert.match(live.detail, /is still in_progress/);
  assert.match(live.detail, /Wait for it to finish/);
});

test('#566 cutRunVerdict: no run around the cut (cut by hand) is ok; an unread list or cut time is not', () => {
  const v = rf.cutRunVerdict([cutRow({ databaseId: 1, createdAt: off(-60), updatedAt: off(-50) }), cutRow({ databaseId: 2, createdAt: off(10), updatedAt: off(20), conclusion: 'cancelled' })], { tag: 't', cutAt: CUT });
  assert.strictEqual(v.ok, true);
  assert.match(v.detail, /cut by hand/);
  assert.strictEqual(rf.cutRunVerdict([], { tag: 't', cutAt: CUT }).ok, true);
  assert.strictEqual(rf.cutRunVerdict(null, { tag: 't', cutAt: CUT }).ok, false);
  assert.strictEqual(rf.cutRunVerdict([], { tag: 't', cutAt: null }).ok, false);
  // A completed row with no updatedAt cannot be placed around the cut — never a refusal on its own.
  assert.strictEqual(rf.cutRunVerdict([cutRow({ databaseId: 3, createdAt: off(-3), conclusion: 'cancelled' })], { tag: 't', cutAt: CUT }).ok, true);
});

test('#566 cutRunVerdict: the calling run is not its own cutter; a cancelled run with zero jobs never ran', () => {
  const rows = [cutRow({ databaseId: 902, createdAt: off(-3), status: 'in_progress', conclusion: null })];
  assert.strictEqual(rf.cutRunVerdict(rows, { tag: 't', cutAt: CUT, ownRunId: '902' }).ok, true);
  assert.strictEqual(rf.cutRunVerdict(rows, { tag: 't', cutAt: CUT, ownRunId: 903 }).ok, false);
  // A pending run cancelled out of the concurrency group overlapping the cut, beside the green cutter.
  const displaced = [cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30) }), cutRow({ databaseId: 903, createdAt: off(-1), updatedAt: off(2), conclusion: 'cancelled' })];
  assert.strictEqual(rf.cutRunVerdict(displaced, { tag: 't', cutAt: CUT, jobCount: (id) => (id === 903 ? 0 : 3) }).ok, true);
  assert.strictEqual(rf.cutRunVerdict(displaced, { tag: 't', cutAt: CUT, jobCount: () => null }).ok, false, 'an unread job count keeps the row');
  assert.strictEqual(rf.cutRunVerdict(displaced, { tag: 't', cutAt: CUT }).ok, false);
});

// ---- #749: a post-cut workflow skipped by its own repo-variable gate ------------------------------

const job = (name, conclusion, status = 'completed') => ({ name, status, conclusion });

test('#749 cutRunVerdict: a post-cut run concluded skipped with every job skipped is neutral, named once', () => {
  const rows = [
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(20) }), // the release run, green
    cutRow({ databaseId: 910, createdAt: off(1), updatedAt: off(1), conclusion: 'skipped', workflowName: 'Smoke (lane)' }), // gated off
  ];
  const jobsOf = (id) => (id === 910 ? [job('smoke-a', 'skipped'), job('smoke-b', 'skipped')] : [job('cut', 'success')]);
  const v = rf.cutRunVerdict(rows, { tag: 'v1.2.1-rc.4', cutAt: CUT, jobsOf });
  assert.strictEqual(v.ok, true);
  assert.deepStrictEqual(v.runs, [902]);
  assert.match(v.detail, /concluded success/);
  assert.strictEqual(v.detail.match(/Smoke \(lane\) run 910 skipped by its own gate — not a publisher at this candidate/g).length, 1);
  // Only the gated-off run around the cut (a hand cut with a smoke trailing it) is still ok.
  const alone = rf.cutRunVerdict([rows[1]], { tag: 't', cutAt: CUT, jobsOf });
  assert.strictEqual(alone.ok, true);
  assert.deepStrictEqual(alone.runs, []);
  assert.match(alone.detail, /skipped by its own gate/);
  // A run skipped with no jobs at all started nothing either.
  assert.strictEqual(rf.cutRunVerdict([rows[1]], { tag: 't', cutAt: CUT, jobsOf: () => [] }).ok, true);
});

test('#749 cutRunVerdict: a skipped run whose jobs are unread, or where a job ran, still refuses — without a re-run hint', () => {
  const smoke = cutRow({ databaseId: 910, createdAt: off(1), updatedAt: off(1), conclusion: 'skipped', workflowName: 'Smoke (lane)' });
  for (const [why, opts] of [['no reader', {}], ['unread jobs', { jobsOf: () => null }], ['a job ran', { jobsOf: () => [job('build', 'success'), job('publish', 'skipped')] }]]) {
    const v = rf.cutRunVerdict([smoke], { tag: 't', cutAt: CUT, ...opts });
    assert.strictEqual(v.ok, false, why);
    assert.match(v.detail, /Smoke \(lane\) run 910 concluded skipped/, why);
    assert.doesNotMatch(v.detail, /gh run rerun/, why);
    assert.doesNotMatch(v.detail, /skipped by its own gate/, why);
    assert.match(v.detail, /A re-run cannot change Smoke \(lane\) run 910/, why);
  }
});

test('#749 cutRunVerdict: the #566 case still refuses — the publish job cancelled or skipped after another job ran', () => {
  const cancelled = cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(20), conclusion: 'cancelled' });
  const jobsOf = () => [job('build', 'success'), job('publish', 'cancelled')];
  const v = rf.cutRunVerdict([cancelled], { tag: 't', cutAt: CUT, jobsOf, jobCount: () => 2 });
  assert.strictEqual(v.ok, false);
  assert.match(v.detail, /gh run rerun 902 --failed/, 'a cancelled run can conclude differently — the re-run hint stays');
  // A failed cutter beside a gated-off smoke: refuses on the cutter, names the smoke as neutral, offers the re-run.
  const mixed = rf.cutRunVerdict([
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(20), conclusion: 'failure' }),
    cutRow({ databaseId: 910, createdAt: off(1), updatedAt: off(1), conclusion: 'skipped', workflowName: 'Smoke (lane)' }),
  ], { tag: 't', cutAt: CUT, jobsOf: (id) => (id === 910 ? [job('smoke', 'skipped')] : [job('build', 'success'), job('publish', 'failure')]) });
  assert.strictEqual(mixed.ok, false);
  assert.deepStrictEqual(mixed.runs, [902]);
  assert.match(mixed.detail, /run 902 concluded failure/);
  assert.match(mixed.detail, /Smoke \(lane\) run 910 skipped by its own gate/);
  assert.match(mixed.detail, /gh run rerun 902 --failed/);
  assert.doesNotMatch(mixed.detail, /gh run rerun 910/);
});

test('#566 decide: a candidate whose cutting run was cancelled is refused on the human row; a green one stays candidate-ready', () => {
  const rows = [
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(20), conclusion: 'cancelled' }),
    cutRow({ databaseId: 901, createdAt: off(-60), updatedAt: off(-50) }),
  ];
  const bad = rf.decide(facts({ policy: HUMAN, cutRun: rf.cutRunVerdict(rows, { tag: 'v1.2.1-rc.1', cutAt: CUT }) }));
  assert.strictEqual(bad.state, 'refused');
  const c = bad.checks.find((x) => x.condition === 'cut-run');
  assert.strictEqual(c.ok, false);
  assert.strictEqual(c.required, true);
  assert.match(c.detail, /run 902 concluded cancelled/);
  const good = rf.decide(facts({ policy: HUMAN, cutRun: rf.cutRunVerdict([cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30) })], { tag: 'v1.2.1-rc.1', cutAt: CUT }) }));
  assert.strictEqual(good.state, 'candidate-ready');
  assert.strictEqual(rf.decide(facts({ cutRun: undefined })).state, 'refused', 'an unmeasured cut-run never passes');
});

// ---- #819: an ignored workflow's run at the cut that cut nothing ---------------------------------

const IGNORE_POLICY = { gate: null, ignore: ['Smoke (lane)'] };

test('#819 cutRunVerdict: the recorded cutter vouches; an ignored run at the cut is set aside, named once', () => {
  const rows = [
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30), headBranch: 'main' }), // the cutter, recorded by the tag
    cutRow({ databaseId: 905, createdAt: off(1), updatedAt: off(2), conclusion: 'failure', workflowName: 'Smoke (lane)', headBranch: 'main' }), // the ignored sibling, cut nothing
  ];
  const v = rf.cutRunVerdict(rows, { tag: 'v1.2.1-rc.5', cutAt: CUT, policy: IGNORE_POLICY, cutRunId: '902' });
  assert.strictEqual(v.ok, true);
  assert.deepStrictEqual(v.runs, [902]);
  assert.strictEqual(v.detail.match(/Smoke \(lane\) run 905 set aside \(ship-ignore-workflows\): not the run that cut v1\.2\.1-rc\.5/g).length, 1);
});

test('#819 cutRunVerdict: no record, or a record naming the row, never sets an ignored run aside', () => {
  const cancelled = [cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(20), conclusion: 'cancelled', workflowName: 'Release (auto)', headBranch: 'main' })];
  const policy = { gate: null, ignore: ['Release (auto)'] };
  // The release workflow is itself in the ignore list, but the tag records ITS run as the cutter — #566 stays.
  const named = rf.cutRunVerdict(cancelled, { tag: 't', cutAt: CUT, policy, cutRunId: '902' });
  assert.strictEqual(named.ok, false);
  assert.match(named.detail, /Release \(auto\) run 902 concluded cancelled/);
  // No record: refuse when unsure, and say the tag records no cutting run.
  const unknown = rf.cutRunVerdict(cancelled, { tag: 't', cutAt: CUT, policy, cutRunId: null });
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.detail, /records no cutting run/);
  // A hand cut records `none` and settles an ignored bystander against the green cutter.
  const hand = rf.cutRunVerdict([
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30), headBranch: 'main' }),
    cutRow({ databaseId: 905, createdAt: off(1), updatedAt: off(2), conclusion: 'failure', workflowName: 'Smoke (lane)', headBranch: 'main' }),
  ], { tag: 't', cutAt: CUT, policy: IGNORE_POLICY, cutRunId: 'none' });
  assert.strictEqual(hand.ok, true);
  assert.deepStrictEqual(hand.runs, [902]);
});

test('#819 cutRunVerdict: a run on the candidate\'s own tag is never set aside; a workflow not ignored is never set aside', () => {
  // Fired by the candidate's own tag push — publishing THIS candidate, so no config sets it aside.
  const onTag = rf.cutRunVerdict([
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30), headBranch: 'main' }),
    cutRow({ databaseId: 905, createdAt: off(1), updatedAt: off(2), conclusion: 'failure', workflowName: 'Smoke (lane)', headBranch: 'v1.2.1-rc.5' }),
  ], { tag: 'v1.2.1-rc.5', cutAt: CUT, policy: IGNORE_POLICY, cutRunId: '902' });
  assert.strictEqual(onTag.ok, false);
  assert.match(onTag.detail, /Smoke \(lane\) run 905 concluded failure/);
  // A failed run of a workflow NOT in the ignore list is a cutter even when another run is recorded.
  const notIgnored = rf.cutRunVerdict([
    cutRow({ databaseId: 902, createdAt: off(-3), updatedAt: off(30), headBranch: 'main' }),
    cutRow({ databaseId: 903, createdAt: off(1), updatedAt: off(3), conclusion: 'failure', workflowName: 'CI', headBranch: 'main' }),
  ], { tag: 't', cutAt: CUT, policy: IGNORE_POLICY, cutRunId: '902' });
  assert.strictEqual(notIgnored.ok, false);
});

test('#819 cutRunVerdict: the recorded run is counted even outside the cut window; a missing one is named', () => {
  const far = rf.cutRunVerdict([
    cutRow({ databaseId: 902, createdAt: off(-500), updatedAt: off(-500), conclusion: 'failure', headBranch: 'main' }), // the recorded cutter, long before the window
    cutRow({ databaseId: 903, createdAt: off(-3), updatedAt: off(30), headBranch: 'main' }),
  ], { tag: 't', cutAt: CUT, cutRunId: '902' });
  assert.strictEqual(far.ok, false);
  assert.deepStrictEqual(far.runs, [902, 903], 'the recorded cutter is counted despite the clock, beside the in-window run');
  // A recorded run absent from the rows is said so, rather than inventing or ignoring a cutter.
  const missing = rf.cutRunVerdict([
    cutRow({ databaseId: 905, createdAt: off(1), updatedAt: off(2), conclusion: 'failure', workflowName: 'Smoke (lane)', headBranch: 'main' }),
  ], { tag: 't', cutAt: CUT, policy: IGNORE_POLICY, cutRunId: '902' });
  assert.strictEqual(missing.ok, true);
  assert.match(missing.detail, /run 902, which the tag records as the cutter, was not found/);
});

test('#819 parseCutRun reads the header paragraph only: a digit, `none`, absent, and a later paragraph', () => {
  const header = (line) => `v1.2.1-rc.5 — release candidate (colab release cut)\n\nCommit: ${'a'.repeat(40)}\nSince: v1.2.0\n${line ? `${line}\n` : ''}Bump: patch\n`;
  assert.strictEqual(rf.parseCutRun(header('Cut-Run: 902')), '902');
  assert.strictEqual(rf.parseCutRun(header('Cut-Run: none')), 'none');
  assert.strictEqual(rf.parseCutRun(header('')), null);
  // A `Cut-Run:` line in a LATER paragraph (a migration section, a `--reason`) is never read.
  assert.strictEqual(rf.parseCutRun('v — release candidate (colab release cut)\n\nCommit: s\nSince: v1.0.0\nBump: patch\n\nMigration:\n\nCut-Run: 777\n'), null);
  // The `Bump:` line ends the header: a multi-line `--reason` after it cannot open a paragraph with a line.
  assert.strictEqual(rf.parseCutRun('v — release candidate (colab release cut)\n\nCommit: s\nSince: v1.0.0\nBump: patch (overridden — reason: pok\nCut-Run: 777)\n'), null);
  assert.strictEqual(rf.parseCutRun(''), null);
  assert.strictEqual(rf.parseCutRun(null), null);
});

// ---- #565: a failed staging deploy is a report on a human final, a gate on an automatic one ------

const releaseCut = require('./release-cut.js');
const JOBS_DEPLOY_RED = [
  { name: 'Cut, finalize, publish', status: 'completed', conclusion: 'success' },
  { name: 'Publish the image', status: 'completed', conclusion: 'success' },
  { name: 'Deploy to staging', status: 'completed', conclusion: 'failure' },
];

/** The candidate's facts as the finalize CLI measures them: strict verdicts, plus the #565 re-read. */
function measured565(jobs) {
  const rows = [
    cutRow({ databaseId: 801, workflowName: 'CI', event: 'push', createdAt: off(-20), updatedAt: off(-10) }),
    cutRow({ databaseId: 902, conclusion: 'failure', createdAt: off(-3), updatedAt: off(30) }),
  ];
  const at = 'v1.2.1-rc.1@aaaaaaa';
  const opts = { tag: 'v1.2.1-rc.1', cutAt: CUT };
  const ci = (rs) => (rs.every((r) => r.conclusion === 'success') ? { ok: true, detail: 'all success' } : { ok: false, detail: 'conclusion=failure' });
  const d = rf.deployOnlyFailures(rows, (id) => (id === 902 ? jobs : null));
  return {
    d,
    facts: {
      ci: ci(rows), suite: releaseCut.fullSuiteVerdict(rows, at), cutRun: rf.cutRunVerdict(rows, opts),
      deployReport: d.failures.length ? { failures: d.failures, ci: ci(d.rows), suite: releaseCut.fullSuiteVerdict(d.rows, at), cutRun: rf.cutRunVerdict(d.rows, opts) } : null,
    },
  };
}

test('#565 deployOnlyFailures: only a run whose every failed job deploys is re-read as passed', () => {
  const { d } = measured565(JOBS_DEPLOY_RED);
  assert.deepStrictEqual(d.failures, [{ workflowName: 'Release (auto)', databaseId: 902, jobs: ['Deploy to staging (failure)'] }]);
  assert.strictEqual(d.rows.find((r) => r.databaseId === 902).conclusion, 'success');
  // a build/test/publish job failing keeps the run a failure, even beside a failed deploy
  const image = JOBS_DEPLOY_RED.map((j) => (j.name === 'Publish the image' ? { ...j, conclusion: 'cancelled' } : j));
  assert.deepStrictEqual(measured565(image).d.failures, []);
  // unread jobs are never "deploy only"
  assert.deepStrictEqual(rf.deployOnlyFailures([cutRow({ databaseId: 9, conclusion: 'failure' })], () => null).failures, []);
  assert.strictEqual(rf.isDeployJob('deploy (staging)'), true);
  assert.strictEqual(rf.isDeployJob('Build and test'), false);
});

test('#565 decide: human final + failed staging deploy -> candidate-ready, the failure named; automatic final still refuses', () => {
  const { facts: m } = measured565(JOBS_DEPLOY_RED);
  const human = rf.decide(facts({ policy: HUMAN, ...m }));
  assert.strictEqual(human.state, 'candidate-ready');
  const report = human.checks.find((c) => c.condition === 'deploy-report');
  assert.deepStrictEqual([report.ok, report.required], [false, false]);
  assert.match(report.detail, /Deploy to staging \(failure\)/);
  assert.match(report.detail, /a report, not a gate/);
  for (const c of ['ci-green', 'full-suite', 'cut-run']) assert.strictEqual(human.checks.find((x) => x.condition === c).ok, true, c);
  for (const c of human.checks) assert.ok(rf.CONDITIONS.includes(c.condition), c.condition);

  const auto = rf.decide(facts({ policy: AUTO, ...m }));
  assert.strictEqual(auto.state, 'refused');
  assert.match(auto.checks.find((c) => c.condition === 'deploy-report').detail, /treats it as blocking/);
  assert.strictEqual(auto.checks.find((c) => c.condition === 'cut-run').ok, false);

  // without the re-read (a non-deploy job failed), the human final is refused as before
  const image = JOBS_DEPLOY_RED.map((j) => (j.name === 'Publish the image' ? { ...j, conclusion: 'failure' } : j));
  const strict = rf.decide(facts({ policy: HUMAN, ...measured565(image).facts }));
  assert.strictEqual(strict.state, 'refused');
  assert.strictEqual(strict.checks.some((c) => c.condition === 'deploy-report'), false);
});

test('#610 decide: the heavy lane at the candidate — green finalizes, red refuses, pending keeps testing, absent fact adds no row', () => {
  const ip = require('./integration-profile.js');
  const heavy = (state) => ip.releaseHeavyCondition({ present: true, file: 'ci-heavy.yml', verdict: { state, why: state }, at: 'v1.2.1-rc.1@ccccccc', ref: 'v1.2.1-rc.1' });
  assert.strictEqual(rf.decide(facts()).checks.some((c) => c.condition === 'heavy-lane'), false);
  assert.strictEqual(rf.decide(facts({ heavy: heavy('green') })).state, 'finalized');
  const red = rf.decide(facts({ heavy: heavy('red') }));
  assert.strictEqual(red.state, 'refused');
  assert.match(red.checks.find((c) => c.condition === 'heavy-lane').detail, /heavy lane red at v1\.2\.1-rc\.1@ccccccc/);
  for (const s of ['none', 'pending', 'unread']) assert.strictEqual(rf.decide(facts({ heavy: heavy(s) })).state, 'testing', s);
  assert.match(rf.decide(facts({ heavy: heavy('none') })).checks.find((c) => c.condition === 'heavy-lane').detail, /gh workflow run ci-heavy\.yml --ref v1\.2\.1-rc\.1 -f ref=v1\.2\.1-rc\.1/);
  // The human bar does not walk past it: a final needs the heavy lane green at this exact sha.
  assert.strictEqual(rf.decide(facts({ policy: HUMAN, human: { bar: true, answeredBy: 'Ops' }, heavy: heavy('pending') })).state, 'testing');
  assert.strictEqual(rf.decide(facts({ policy: HUMAN, human: { bar: true, answeredBy: 'Ops' }, heavy: heavy('red') })).state, 'refused');
  // No heavy lane in the repo: nothing to gate.
  const none = ip.releaseHeavyCondition({ present: false, file: 'ci-heavy.yml', verdict: null, at: 'x', ref: 'x' });
  assert.strictEqual(rf.decide(facts({ heavy: none })).state, 'finalized');
  for (const c of rf.decide(facts({ heavy: heavy('red') })).checks) assert.ok(rf.CONDITIONS.includes(c.condition), c.condition);
});

test('#660 the heavy-lane hint passes -f ref= only where the workflow declares a `ref` dispatch input', () => {
  const ip = require('./integration-profile.js');
  const hint = (inputs) => rf.decide(facts({ heavy: ip.releaseHeavyCondition({ present: true, file: 'ci-heavy.yml', verdict: { state: 'none', why: 'none' }, at: 'v1.2.1-rc.1@ccccccc', ref: 'v1.2.1-rc.1', inputs }) }))
    .checks.find((c) => c.condition === 'heavy-lane').detail;
  // A repo's own copy whose only input is a boolean: --ref alone — `-f ref=` would be an HTTP 422.
  for (const inputs of [['force'], []]) {
    const d = hint(inputs);
    assert.match(d, /start it: gh workflow run ci-heavy\.yml --ref v1\.2\.1-rc\.1$/, JSON.stringify(inputs));
    assert.doesNotMatch(d, /-f ref=/, JSON.stringify(inputs));
  }
  // The template's shape (a `ref` input, among others) keeps it.
  assert.match(hint(['force', 'ref']), /gh workflow run ci-heavy\.yml --ref v1\.2\.1-rc\.1 -f ref=v1\.2\.1-rc\.1$/);
  // The dispatched input may differ from --ref (a sha on a branch); only declared inputs are passed.
  assert.strictEqual(ip.heavyStartCommand({ file: 'h.yml', ref: 'dev', input: 'abc', inputs: ['ref'] }), 'gh workflow run h.yml --ref dev -f ref=abc');
  assert.strictEqual(ip.heavyStartCommand({ file: 'h.yml', ref: 'dev', input: 'abc', inputs: ['force'] }), 'gh workflow run h.yml --ref dev');
});

// ---- #627: an early human final on an automatic-final route ----------------------------------------

const YOUNG = () => rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(1.25) });
const EARLY_BAR = { bar: true, answeredBy: 'Ops', early: true };

test('#627 decide, auto row: the human bar + --early finalizes before the period ends; test-period reported, trunk-green required', () => {
  const v = rf.decide(facts({ period: YOUNG(), human: EARLY_BAR, now: at(1.25) }));
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(v.finalTag, 'v1.2.1');
  assert.strictEqual(v.grant, null);
  assert.deepStrictEqual(v.early, { answeredBy: 'Ops', elapsedHours: 30, periodHours: 72, at: at(1.25) });
  const tp = v.checks.find((c) => c.condition === 'test-period');
  assert.deepStrictEqual([tp.ok, tp.required], [false, false]);
  assert.match(tp.detail, /reported, not required: an early human final/);
  assert.strictEqual(v.checks.find((c) => c.condition === 'trunk-green').required, true);
  const ef = v.checks.find((c) => c.condition === 'early-final');
  assert.strictEqual(ef.ok, true);
  assert.match(ef.detail, /answered by Ops: 30h of the 72h test period elapsed/);
  assert.strictEqual(v.checks.find((c) => c.condition === 'human').ok, true);
  for (const c of v.checks) assert.ok(rf.CONDITIONS.includes(c.condition), c.condition);
  const msg = rf.tagMessage(v, { candidate: { version: 'v1.2.1', tag: 'v1.2.1-rc.1', sha: 'a'.repeat(40) }, period: YOUNG(), actor: 'Ops (human bar: COLAB_HUMAN=1, --early)' });
  assert.match(msg, /^Early final: answered by Ops after 30h of the 72h test period/m);
});

test('#627 decide, auto row: without --early the bar still waits the period (unchanged)', () => {
  const v = rf.decide(facts({ period: YOUNG(), human: { bar: true, answeredBy: 'Ops' }, now: at(1.25) }));
  assert.strictEqual(v.state, 'testing');
  assert.ok(!v.checks.some((c) => c.condition === 'early-final'));
  assert.strictEqual(v.early, undefined);
});

test('#627 decide: --early never lowers anything else — trunk red/pending, holds, regressions and failed checks still stop it', () => {
  const f = (over) => rf.decide(facts({ period: YOUNG(), human: EARLY_BAR, now: at(1.25), ...over }));
  assert.strictEqual(f({ trunk: { ok: false, permanent: true, pending: false, detail: 'red' } }).state, 'needs-new-candidate');
  assert.strictEqual(f({ trunk: { ok: false, permanent: false, pending: true, detail: 'in flight' } }).state, 'testing');
  assert.strictEqual(f({ trunk: { ok: false, permanent: false, pending: false, detail: 'unread' } }).state, 'refused');
  assert.strictEqual(f({ tracking: { number: 12, createdAt: T0, held: true } }).state, 'held');
  assert.strictEqual(f({ regressions: { ok: false, permanent: false, detail: 'open' } }).state, 'refused');
  assert.strictEqual(f({ schema: { ok: false, detail: 'drop' } }).state, 'refused');
  assert.strictEqual(f({ ancestry: { ok: false, shallow: false } }).state, 'refused');
});

test('#627 decide: --early is refused without the bar, off an automatic row, on a granted row, and on an older candidate', () => {
  const noBar = rf.decide(facts({ period: YOUNG(), human: { bar: false, answeredBy: null, early: true }, now: at(1.25) }));
  assert.strictEqual(noBar.state, 'refused');
  assert.match(noBar.checks.find((c) => c.condition === 'early-final').detail, /needs the human bar/);
  const human = rf.decide(facts({ policy: HUMAN, period: YOUNG(), human: EARLY_BAR, now: at(1.25) }));
  assert.strictEqual(human.state, 'refused');
  assert.match(human.checks.find((c) => c.condition === 'early-final').detail, /already a human act/);
  const granted = rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: NO_MIGRATION, period: YOUNG(), human: EARLY_BAR, now: at(1.25) }));
  assert.strictEqual(granted.state, 'refused');
  assert.match(granted.checks.find((c) => c.condition === 'early-final').detail, /operator's grant/);
  const older = rf.selectCandidate([rcTag('v1.2.1-rc.1'), rcTag('v1.2.1-rc.2')], 'v1.2.1-rc.1');
  assert.strictEqual(older.older, true);
  const o = rf.decide(facts({ selection: older, period: YOUNG(), human: EARLY_BAR, now: at(1.25) }));
  assert.strictEqual(o.state, 'refused');
  assert.match(o.checks.find((c) => c.condition === 'early-final').detail, /newest open candidate/);
});

test('#627 decide: --early once the period has elapsed is an ordinary human final — no early record', () => {
  const v = rf.decide(facts({ human: EARLY_BAR, now: at(4) }));
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(v.early, undefined);
  assert.match(v.checks.find((c) => c.condition === 'early-final').detail, /already elapsed/);
});

test('#627 releasedComment: the early line rides along; without it the comment is byte-identical', () => {
  assert.strictEqual(rf.releasedComment('v1.2.1', 'a'.repeat(40)), '<!-- colab:release-event released=v1.2.1 -->\nReleased in **v1.2.1** (`aaaaaaa`).');
  const e = rf.releasedComment('v1.2.1', 'a'.repeat(40), { answeredBy: 'Ops', elapsedHours: 30, periodHours: 72, at: at(1.25) });
  assert.strictEqual(e, '<!-- colab:release-event released=v1.2.1 -->\nReleased in **v1.2.1** (`aaaaaaa`).\nEarly final: answered by Ops after 30h of the 72h test period.');
  assert.strictEqual(rf.hasEvent([{ body: e }], rf.releasedEvent('v1.2.1')), true);
});

// ---- #673: a schema applied inline is declarable as a FILE, and its grant clears it ------------

test('#673: the no-layout refusal names the file form and the one grant command', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: false });
  assert.strictEqual(v.ok, false);
  assert.match(v.detail, /`migrations: \[server\/db\.ts\]`/, 'an inline schema file is named as declarable');
  assert.match(v.detail, /COLAB_HUMAN=1 colab migration-grant <tracking issue> --branch <version>/);
});

test('#673: a changed declared schema file is a migration — refused ungranted, cleared by the grant', () => {
  const paths = ['server/db.ts'];
  const ungranted = rf.migrationGrantVerdict({ paths, grant: { issue: 12, ok: false, reason: 'no grant' }, since: 'v1.2.0', layout: true });
  assert.strictEqual(ungranted.ok, false);
  assert.match(ungranted.detail, /1 migration file\(s\) since v1\.2\.0 \(server\/db\.ts\)/);
  assert.match(ungranted.detail, /colab migration-grant <tracking issue> --branch <version>/);
  const granted = rf.migrationGrantVerdict({ paths, grant: { issue: 12, ok: true }, since: 'v1.2.0', layout: true });
  assert.strictEqual(granted.ok, true);
  assert.strictEqual(rf.decide(facts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: granted })).state, 'finalized');
});

// ---- #676: a declared path that does not exist at the candidate is not a layout -----------------

test('#676: every declared path missing and no default layout -> refused, naming the path, never an unread', () => {
  // measureCandidateConditions sets layout false here: no present declared path, no default directory
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: false, missing: ['db/migratons/'] });
  assert.strictEqual(v.ok, false);
  assert.ok(!v.unread, 'a measured absence is a finding, as #671');
  assert.match(v.detail, /^no migration was read since v1\.2\.0: the declared `migrations:` path db\/migratons\/ does not exist at the candidate/);
  assert.match(v.detail, /a misspelled or stale entry is not a layout/);
  assert.strictEqual((v.detail.match(/db\/migratons\//g) || []).length, 1, 'named once');
  assert.strictEqual('missingNamed' in v, false, 'the internal marker never leaks');
  const two = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: false, missing: ['a/', 'b.ts'] });
  assert.match(two.detail, /paths a\/, b\.ts do not exist/);
});

test('#676: a declared path that exists and nothing changed still passes, as before', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: true, missing: [] });
  assert.deepStrictEqual(v, { ok: true, detail: 'no migration file changed since v1.2.0' });
});

test('#676: mixed present and missing -> the present one is read, the missing one reported, the verdict unchanged', () => {
  const clean = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: true, missing: ['db/migratons/'] });
  assert.strictEqual(clean.ok, true);
  assert.match(clean.detail, /^no migration file changed since v1\.2\.0 — declared `migrations:` path db\/migratons\/ does not exist at the candidate/);
  const ungranted = rf.migrationGrantVerdict({ paths: ['db/migrations/2.sql'], grant: null, since: 'v1.2.0', layout: true, missing: ['db/migratons/'] });
  assert.strictEqual(ungranted.ok, false);
  assert.match(ungranted.detail, /1 migration file\(s\) since v1\.2\.0 \(db\/migrations\/2\.sql\)/);
  assert.match(ungranted.detail, /db\/migratons\/ does not exist/);
  const granted = rf.migrationGrantVerdict({ paths: ['db/migrations/2.sql'], grant: { issue: 12, ok: true }, since: 'v1.2.0', layout: true, missing: ['db/migratons/'] });
  assert.strictEqual(granted.ok, true);
  assert.match(granted.detail, /db\/migratons\/ does not exist/);
});

test('#676: an unlistable tree with a declaration is unread (layout null), and the missing list is empty there', () => {
  const v = rf.migrationGrantVerdict({ paths: [], grant: null, since: 'v1.2.0', layout: null, missing: [] });
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.unread, true);
});

// ---- #869: v1.0.0 always waits for a person -----------------------------------------------------

const LIB = releasePolicy.evaluateRelease({ trunk: 'main', exposure: 'released', production: null, deploy: 'none', release: { route: 'library-fast' } });
const FS_FACT = (state, extra = {}) => ({ version: 'v1.0.0', state, ...extra });
const fsSelection = () => rf.selectCandidate([rcTag('v1.0.0-rc.1')]);
const fsFacts = (over = {}) => facts({
  policy: AUTO, selection: fsSelection(), tags: ['v1.0.0-rc.1'], firstStable: null,
  versionDecision: { issue: 7, ruledBy: 'Boss' }, ...over,
});

test('#869 firstStableFactOf: absent/undefined applies to no version; null is live for v1.0.0 only', () => {
  assert.strictEqual(rf.firstStableFactOf('v1.0.0', undefined), null);
  assert.strictEqual(rf.firstStableFactOf('v1.2.0', FS_FACT('withdrawn')), null);
  assert.strictEqual(rf.firstStableFactOf('v1.2.0', null), null);
  assert.deepStrictEqual(rf.firstStableFactOf('v1.0.0', null), { state: 'live' });
  assert.deepStrictEqual(rf.firstStableFactOf('v1.0.0', FS_FACT('withdrawn', { reason: 'x' })), { version: 'v1.0.0', state: 'withdrawn', reason: 'x' });
  const daily = rf.decide(facts());
  assert.ok(!('versionDecision' in daily), 'a non-v1.0.0 verdict is unchanged');
  assert.ok(!daily.checks.some((c) => c.condition === 'first-stable'));
});

test('#869 a live v1.0.0 candidate on an automatic route stops at candidate-ready with the human row, after a clean period', () => {
  const v = rf.decide(fsFacts());
  assert.strictEqual(v.state, 'candidate-ready');
  assert.strictEqual(v.finalTag, null);
  assert.match(v.handoff, /COLAB_HUMAN=1 colab release finalize --tag v1\.0\.0-rc\.1 --answered-by/);
  const fs = v.checks.find((c) => c.condition === 'first-stable');
  assert.strictEqual(fs.ok, true);
  assert.strictEqual(fs.required, true);
  assert.match(fs.detail, /live — the owner's recorded decision sets v1\.0\.0 \(release\.first-stable #7, ruled by Boss\)/);
  const human = v.checks.find((c) => c.condition === 'human');
  assert.strictEqual(human.ok, false);
  assert.strictEqual(human.required, true);
  assert.strictEqual(v.checks.find((c) => c.condition === 'test-period').required, true, 'the period stays required');
  assert.strictEqual(v.checks.find((c) => c.condition === 'trunk-green').required, true);
  assert.deepStrictEqual(v.versionDecision, { issue: 7, ruledBy: 'Boss' });
  assert.match(rf.stateDetail(v), /human: the final tag is a human act/);
  // before the period ends it is still testing, not handed over
  const young = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(1) });
  assert.strictEqual(rf.decide(fsFacts({ period: young })).state, 'testing');
  // the human bar finalizes it
  const done = rf.decide(fsFacts({ human: { bar: true, answeredBy: 'Ops' } }));
  assert.strictEqual(done.state, 'finalized');
  assert.strictEqual(done.finalTag, 'v1.0.0');
  assert.deepStrictEqual(done.versionDecision, { issue: 7, ruledBy: 'Boss' });
  const msg = rf.tagMessage(done, { candidate: { version: 'v1.0.0', tag: 'v1.0.0-rc.1', sha: 'abc' }, period: null, actor: 'Ops' });
  assert.match(msg, /^Version decided by: release\.first-stable -> decision #7, ruled by Boss$/m);
});

test('#869 a live final-grant on deploy-tag still stops the v1.0.0 candidate at candidate-ready', () => {
  const v = rf.decide(fsFacts({ policy: GRANTED, finalGrant: GRANT_OK, migrations: NO_MIGRATION }));
  assert.strictEqual(v.state, 'candidate-ready');
  assert.strictEqual(v.finalTag, null);
  assert.strictEqual(v.grant, null);
  assert.match(v.handoff, /COLAB_HUMAN=1 colab release finalize --tag v1\.0\.0-rc\.1 --answered-by/);
  assert.strictEqual(v.checks.find((c) => c.condition === 'final-grant').ok, true);
  assert.strictEqual(v.checks.find((c) => c.condition === 'migration-grant').ok, true);
  assert.strictEqual(v.checks.find((c) => c.condition === 'human').ok, false);
  assert.deepStrictEqual(v.versionDecision, { issue: 7, ruledBy: 'Boss' });
});

test('#869 a withdrawn or unread first-stable decision refuses the v1.0.0 candidate on its own row', () => {
  for (const [state, reason, re] of [
    ['withdrawn', 'release.first-stable is not declared', /first-stable decision is not live — release\.first-stable is not declared/],
    ['unread', 'the issue could not be read', /first-stable decision could not be read — the issue could not be read/],
  ]) {
    const v = rf.decide(fsFacts({ firstStable: FS_FACT(state, { reason }) }));
    assert.strictEqual(v.state, 'refused', state);
    assert.strictEqual(v.finalTag, null);
    const row = v.checks.find((c) => c.condition === 'first-stable');
    assert.strictEqual(row.ok, false, state);
    assert.strictEqual(row.required, true);
    assert.match(row.detail, re);
    assert.ok(!v.handoff, `no hand-off while the decision is ${state}`);
  }
});

test('#869 a v2.0.0 candidate on an automatic route still finalizes by itself', () => {
  const selection = rf.selectCandidate([rcTag('v2.0.0-rc.1')]);
  const v = rf.decide(facts({
    selection, tags: ['v1.0.0', 'v2.0.0-rc.1'],
    firstStable: FS_FACT('withdrawn', { reason: 'key absent' }),
  }));
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(v.finalTag, 'v2.0.0');
  assert.ok(!v.checks.some((c) => c.condition === 'first-stable'));
  assert.ok(!v.checks.some((c) => c.condition === 'human'));
  assert.ok(!('versionDecision' in v));
});

test('#869 testPeriodDaysFor: a v1.0.0 candidate gets TEST_PERIOD_DAYS where the route has none; trackingBody says a human act', () => {
  assert.strictEqual(rf.TEST_PERIOD_DAYS, 3);
  assert.strictEqual(rf.testPeriodDaysFor('v1.0.0', null), 3);
  assert.strictEqual(rf.testPeriodDaysFor('v1.0.0', undefined), 3);
  assert.strictEqual(rf.testPeriodDaysFor('v1.0.0', 5), 5);
  assert.strictEqual(rf.testPeriodDaysFor('v1.2.1', null), null);
  assert.strictEqual(rf.testPeriodDaysFor('v1.2.1', 3), 3);
  const body = rf.trackingBody({ version: 'v1.0.0', row: 'released-no-production', final: 'auto', testPeriodDays: null });
  assert.match(body, /a human act after a clean 3-day test period — v1\.0\.0 is never tagged by --auto/);
  assert.doesNotMatch(body, /automatic after a clean/);
  const cut = rf.trackingBody({ version: 'v1.0.0', row: 'released-no-production', final: 'auto', testPeriodDays: null, openedBy: 'colab release cut' });
  assert.match(cut, /a human act after a clean 3-day test period/);
  const older = rf.trackingBody({ version: 'v1.2.1', row: 'released-no-production', final: 'auto', testPeriodDays: 3 });
  assert.match(older, /automatic after a clean 3-day test period/);
  // library-fast's release-policy row states the 3d period for the first-stable candidate, and the verdict does too
  const v = rf.decide(fsFacts({ policy: LIB, period: rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: rf.testPeriodDaysFor('v1.0.0', LIB.effective.testPeriodDays), now: at(4) }) }));
  assert.match(v.checks[0].detail, /test period 3d — v1\.0\.0 is a first-stable candidate/);
  assert.strictEqual(v.state, 'candidate-ready');
});

test('#869 openCandidates marks withdrawn/unread v1.0.0 candidates refused; selectCandidate leaves withdrawn out, keeps unread selectable', () => {
  const tags = [rcTag('v1.0.0-rc.1'), rcTag('v0.9.1-rc.1')];
  const withdrawn = FS_FACT('withdrawn', { reason: 'key absent' });
  const unread = FS_FACT('unread', { reason: 'gh failed' });
  const oW = rf.openCandidates(tags, 'origin', withdrawn);
  assert.match(oW.find((x) => x.tag === 'v1.0.0-rc.1').refused, /v1\.0\.0, whose first-stable decision is not live — key absent/);
  assert.strictEqual(oW.find((x) => x.tag === 'v0.9.1-rc.1').refused, null);
  const oU = rf.openCandidates(tags, 'origin', unread);
  assert.match(oU.find((x) => x.tag === 'v1.0.0-rc.1').refused, /first-stable decision could not be read — gh failed/);
  const oL = rf.openCandidates(tags, 'origin', null);
  assert.strictEqual(oL.find((x) => x.tag === 'v1.0.0-rc.1').refused, null);
  assert.strictEqual(rf.openCandidates(tags, 'origin', undefined).find((x) => x.tag === 'v1.0.0-rc.1').refused, null, 'no fact: unchanged');

  const sW = rf.selectCandidate(tags, null, 'origin', withdrawn);
  assert.strictEqual(sW.kind, 'candidate');
  assert.strictEqual(sW.candidate.tag, 'v0.9.1-rc.1');
  assert.deepStrictEqual(sW.superseded, []);
  const pinW = rf.selectCandidate(tags, 'v1.0.0-rc.1', 'origin', withdrawn);
  assert.strictEqual(pinW.kind, 'refused');
  assert.match(pinW.detail, /first-stable decision is not live/);
  const only = rf.selectCandidate([rcTag('v1.0.0-rc.1')], null, 'origin', withdrawn);
  assert.strictEqual(only.kind, 'refused');
  assert.match(only.detail, /not live/);
  // unread stays selectable (a hand run reports the failed read on the first-stable row, not as a refusal)
  assert.strictEqual(rf.selectCandidate([rcTag('v1.0.0-rc.1')], null, 'origin', unread).candidate.tag, 'v1.0.0-rc.1');
  assert.strictEqual(rf.selectCandidate([rcTag('v1.0.0-rc.1')], 'v1.0.0-rc.1', 'origin', unread).candidate.tag, 'v1.0.0-rc.1');
});

test('#869 pickNewestClean hands over a candidate-ready v1.0.0 before falling back to a newer testing candidate', () => {
  const evals = [
    { candidate: { tag: 'v1.3.0-rc.2' }, verdict: { state: 'testing', checks: [{ condition: 'test-period', ok: false, detail: 'pending' }] }, period: { endsAt: at(5) } },
    { candidate: { tag: 'v1.0.0-rc.1' }, verdict: { state: 'candidate-ready', checks: [{ condition: 'human', ok: false, detail: 'a human act' }] }, period: { endsAt: at(4) } },
  ];
  const pick = rf.pickNewestClean(evals);
  assert.strictEqual(pick.candidate.tag, 'v1.0.0-rc.1');
  assert.deepStrictEqual(pick.skipped.map((s) => [s.tag, s.state]), [['v1.3.0-rc.2', 'testing']]);
  // held still wins over candidate-ready, finalized over candidate-ready
  assert.strictEqual(rf.pickNewestClean([{ candidate: { tag: 'a' }, verdict: { state: 'held' }, period: null }, ...evals]).candidate.tag, 'a');
  assert.strictEqual(rf.pickNewestClean([{ candidate: { tag: 'b' }, verdict: { state: 'finalized' }, period: null }, ...evals]).candidate.tag, 'b');
});

test('#869 --early keeps its meaning for a v1.0.0 candidate under the human bar', () => {
  const young = rf.periodVerdict({ cutAt: T0, trackingCreatedAt: T0, testPeriodDays: 3, now: at(1) });
  const v = rf.decide(fsFacts({ period: young, now: at(1), human: { bar: true, answeredBy: 'Boss', early: true } }));
  assert.strictEqual(v.state, 'finalized');
  assert.strictEqual(v.finalTag, 'v1.0.0');
  assert.strictEqual(v.checks.find((c) => c.condition === 'early-final').ok, true);
  assert.strictEqual(v.checks.find((c) => c.condition === 'test-period').required, false);
  assert.ok(v.early && v.early.answeredBy === 'Boss');
  const msg = rf.tagMessage(v, { candidate: { version: 'v1.0.0', tag: 'v1.0.0-rc.1', sha: 'abc' }, period: { ...young, days: 3 }, actor: 'Boss' });
  assert.match(msg, /^Early final: answered by Boss after 24h of the 72h test period/m);
  // an agent run alone cannot carry the bar
  const noBar = rf.decide(fsFacts({ period: young, now: at(1), human: { bar: false, early: true } }));
  assert.strictEqual(noBar.checks.find((c) => c.condition === 'early-final').ok, false);
  assert.notStrictEqual(noBar.state, 'finalized');
});
