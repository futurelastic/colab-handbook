'use strict';
/**
 * Unit tests for tools/lib/ship-batch.js (#373) — every exported rule, no I/O.
 * Run: `node --test tools/lib/*.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const sb = require('./ship-batch');

test('parseShipBatch: absent and 1 are serial; 2 up to MAX_BATCH (8, #557) are batches', () => {
  assert.deepStrictEqual(sb.parseShipBatch({}), { n: 1, declared: false, valid: true, reason: 'ship-batch absent' });
  assert.strictEqual(sb.parseShipBatch(null).n, 1);
  assert.strictEqual(sb.parseShipBatch({ 'ship-batch': 1 }).n, 1);
  assert.strictEqual(sb.parseShipBatch({ 'ship-batch': 2 }).n, 2);
  assert.strictEqual(sb.parseShipBatch({ 'ship-batch': 3 }).n, 3);
  assert.strictEqual(sb.parseShipBatch({ 'ship-batch': '2' }).n, 2, 'the audit reads every scalar as a string — both readers agree');
  assert.strictEqual(sb.MAX_BATCH, 8);
  assert.strictEqual(sb.parseShipBatch({ 'ship-batch': 8 }).n, 8);
  assert.strictEqual(sb.parseShipBatch({ 'ship-batch': '5' }).n, 5);
});

test('parseShipBatch: every malformed value fails CLOSED to serial, with the reason', () => {
  for (const v of [0, 9, '9', '10', '03', 2.5, '2.5', true, 'two', -1]) {
    const r = sb.parseShipBatch({ 'ship-batch': v });
    assert.strictEqual(r.n, 1, JSON.stringify(v));
    assert.strictEqual(r.valid, false);
    assert.match(r.reason, /^ship-batch is .*, expected an integer 1–8/);
  }
});

test('batch ref naming round-trips, and nothing else parses as one', () => {
  assert.strictEqual(sb.batchRefName('abcdef0123456789'), 'ship-batch/abcdef0');
  assert.deepStrictEqual(sb.parseBatchRef('refs/heads/ship-batch/abcdef0'), { ref: 'ship-batch/abcdef0', base7: 'abcdef0' });
  assert.deepStrictEqual(sb.parseBatchRef('ship-batch/abcdef0'), { ref: 'ship-batch/abcdef0', base7: 'abcdef0' });
  assert.strictEqual(sb.parseBatchRef('ship-batch/xyz'), null);
  assert.strictEqual(sb.parseBatchRef('feat/ship-batch/abcdef0'), null);
});

test('member trailers round-trip, in order, across messages', () => {
  const t1 = sb.memberTrailer({ ref: 'ship-batch/abcdef0', branch: 'fix/a-11', sha: '1111111aaaa' });
  assert.strictEqual(t1, 'Ship-Batch: ship-batch/abcdef0 fix/a-11@1111111aaaa');
  const msgs = [`fix: a\n\nCloses #11\n\n${t1}`, 'fix: b\n\nShip-Batch: ship-batch/abcdef0 fix/b-12@2222222\n', 'no trailer'];
  assert.deepStrictEqual(sb.parseMemberTrailers(msgs), [
    { ref: 'ship-batch/abcdef0', branch: 'fix/a-11', sha: '1111111aaaa' },
    { ref: 'ship-batch/abcdef0', branch: 'fix/b-12', sha: '2222222' },
  ]);
});

test('#864 the asked refs ride the member commit on their own line and are read back with the member', () => {
  const ref = 'ship-batch/abcdef0';
  const line = sb.refsTrailer({ ref, branch: 'fix/a-11', refs: [12, 13] });
  assert.strictEqual(line, 'Ship-Batch-Refs: ship-batch/abcdef0 fix/a-11 12+13');
  const member = sb.memberTrailer({ ref, branch: 'fix/a-11', sha: '1111111' });
  assert.deepStrictEqual(sb.parseMemberTrailers([`fix: a\n\nRefs #12, Refs #13\n\n${line}\n${member}`]),
    [{ ref, branch: 'fix/a-11', sha: '1111111', refs: [12, 13] }]);
  assert.strictEqual(sb.sameRefs([13, 12], [12, 13]), true);
  assert.strictEqual(sb.sameRefs(undefined, []), true);
  assert.strictEqual(sb.sameRefs([12], undefined), false);
  assert.strictEqual(sb.serialLine(['fix/a-11', 'fix/b-12'], { 'fix/a-11': [12, 13] }),
    '→ SERIAL: colab ship --branch fix/a-11 --refs 12,13 · colab ship --branch fix/b-12');
});

test('branchCiClass reads a member head as a joining class', () => {
  assert.strictEqual(sb.branchCiClass({ status: 'completed', conclusion: 'success' }, true), 'green');
  assert.strictEqual(sb.branchCiClass({ status: 'completed', conclusion: 'failure' }, true), 'red');
  assert.strictEqual(sb.branchCiClass({ status: 'in_progress' }, true), 'pending');
  assert.strictEqual(sb.branchCiClass({ status: 'none' }, true), 'none-pending');
  assert.strictEqual(sb.branchCiClass({ status: 'none' }, false), 'none-cannot-arrive');
  assert.strictEqual(sb.branchCiClass(null, true), 'pending', 'a failed read is never green');
});

const okReport = (over = {}) => ({
  ok: true, mode: 'squash', target: 'main', autonomyGate: { via: 'auto-trunk' },
  migrationGrant: null, ciGrant: null, ciCure: null, coreReview: { verdict: 'inert' }, checks: [], ...over,
});

test('memberEligibility admits an ordinary green member', () => {
  assert.deepStrictEqual(sb.memberEligibility(okReport(), 'green', { trunk: 'main' }), { ok: true, why: 'own head CI: green' });
  assert.strictEqual(sb.memberEligibility(okReport(), 'none-cannot-arrive', { trunk: 'main' }).ok, true);
});

test('memberEligibility sends every special member serial, naming why', () => {
  const cases = [
    [null, 'green', /read failed/],
    [okReport({ ok: false, checks: [{ name: 'trunk CI green', ok: false }] }), 'green', /trunk CI green/],
    [okReport({ mode: 'evidence-close' }), 'green', /evidence-close/],
    [okReport({ mode: 'pr-pending' }), 'green', /pr-pending/],
    [okReport({ target: 'next' }), 'green', /base is "next"/],
    [okReport({ autonomyGate: { via: 'docs-only' } }), 'green', /docs-only/],
    [okReport({ migrationGrant: { ok: true } }), 'green', /migrations/],
    // #401: a reviewer-granted member (P+M+HEAD+R all held) is still never a batch member.
    [okReport({ migrationGrant: { policy: 'reviewer', granted: [{ issue: 1, role: 'reviewer' }], missing: [] } }), 'green', /migrations \(granted or not\)/],
    [okReport({ ciGrant: { ok: true } }), 'green', /grant\/cure/],
    [okReport({ ciCure: { ok: true } }), 'green', /grant\/cure/],
    [okReport({ coreReview: { verdict: 'approved' } }), 'green', /core path/],
    [okReport({ checks: [{ ok: true, detail: 'adopted explicitly (--adopt)' }] }), 'green', /adopted/],
    [okReport(), 'red', /red at its own head/],
    [okReport(), 'pending', /not joinable yet/],
    [okReport(), 'none-pending', /not joinable yet/],
  ];
  for (const [report, cls, rx] of cases) {
    const r = sb.memberEligibility(report, cls, { trunk: 'main' });
    assert.strictEqual(r.ok, false, String(rx));
    assert.match(r.why, rx);
  }
  const wf = sb.memberEligibility(okReport(), 'green', { trunk: 'main', touchesWorkflows: true });
  assert.deepStrictEqual(wf, { ok: true, aloneOnly: true, why: 'own head CI: green — edits .github/workflows/** — lands alone only' });
  const wfChain = sb.memberEligibility(okReport(), 'green', { trunk: 'main', touchesWorkflows: true, chained: true });
  assert.strictEqual(wfChain.ok, false);
  assert.match(wfChain.why, /never on a chain/);
});

test('#883 memberEligibility says serial class vs not yet, and what a not-yet branch waits for', () => {
  // Serial classes: no `notYet`, so the stale-base line keeps the merge instruction and the class.
  const serial = [
    [okReport({ migrationGrant: { ok: false, files: ['prisma/migrations/001/migration.sql'] } }), /migrations/],
    [okReport({ migrationGrant: { ok: true } }), /migrations/],
    [okReport({ ok: false, checks: [{ name: 'no hand-merge conflict', ok: false }] }), /hand-merge conflict/],
    [okReport({ mode: 'evidence-close' }), /evidence-close/],
    [okReport({ target: 'next' }), /base is "next"/],
    [okReport({ autonomyGate: { via: 'docs-only' } }), /docs-only/],
    [okReport({ ciGrant: { ok: true } }), /grant\/cure/],
    [okReport({ ciCure: { ok: true } }), /grant\/cure/],
    [okReport({ coreReview: { verdict: 'approved' } }), /core path/],
    [okReport({ checks: [{ ok: true, detail: 'adopted explicitly (--adopt)' }] }), /adopted/],
  ];
  for (const [report, rx] of serial) {
    const r = sb.memberEligibility(report, 'green', { trunk: 'main' });
    assert.strictEqual(r.ok, false, String(rx));
    assert.match(r.why, rx);
    assert.notStrictEqual(r.notYet, true, `serial must not be notYet: ${r.why}`);
    assert.strictEqual(r.next, undefined, `serial has no next: ${r.why}`);
  }
  // Not yet: `notYet` + `next` tell the stale-base line what to wait for or fix before `--batch`.
  const notYet = [
    [null, 'green', /read failed/, /re-run/],
    [okReport({ ok: false, checks: [{ name: 'trunk CI green', ok: false }] }), 'green', /trunk CI green/, /fix what its preconditions name/],
    [okReport(), 'red', /red at its own head/, /fix the red at its own head first/],
    [okReport(), 'pending', /not joinable yet/, /wait for its own head CI run to finish/],
    [okReport(), 'none-pending', /not joinable yet/, /wait for its own head CI run to finish/],
  ];
  for (const [report, cls, whyRx, nextRx] of notYet) {
    const r = sb.memberEligibility(report, cls, { trunk: 'main' });
    assert.strictEqual(r.ok, false, String(whyRx));
    assert.strictEqual(r.notYet, true, String(whyRx));
    assert.match(r.why, whyRx);
    assert.match(r.next, nextRx);
  }
  // A migration branch whose report failed the migrations gate names the migration class, not generic.
  const ungranted = sb.memberEligibility(
    okReport({ ok: false, migrationGrant: { files: ['database/migrations/001.sql'], missing: [{ issue: 1 }] }, checks: [{ name: 'no new migrations', ok: false }] }),
    'green', { trunk: 'main' });
  assert.match(ungranted.why, /carries migrations \(granted or not\)/);
  assert.notStrictEqual(ungranted.notYet, true);
});

test('selectMembers takes file-disjoint members first, fills from the rest, caps at n', () => {
  const a = { branch: 'a', files: ['x'] };
  const b = { branch: 'b', files: ['x', 'y'] };
  const c = { branch: 'c', files: ['z'] };
  const d = { branch: 'd', files: ['w'] };
  let r = sb.selectMembers([a, b, c], 2);
  assert.deepStrictEqual(r.selected.map((m) => m.branch), ['a', 'c']);
  assert.deepStrictEqual(r.overflow.map((m) => m.branch), ['b']);
  r = sb.selectMembers([a, b, c], 3);
  assert.deepStrictEqual(r.selected.map((m) => m.branch), ['a', 'c', 'b'], 'overlap is a pre-sort, never a veto');
  r = sb.selectMembers([a, c, d], 2);
  assert.deepStrictEqual(r.overflow.map((m) => m.branch), ['d']);
});

test('selectMembers (#387): sharing only generated paths leaves candidates disjoint', () => {
  const a = { branch: 'a', files: ['a.txt', 'allow.json'] };
  const b = { branch: 'b', files: ['b.txt', 'allow.json'] };
  const c = { branch: 'c', files: ['c.txt'] };
  let r = sb.selectMembers([a, b, c], 2);
  assert.deepStrictEqual(r.selected.map((x) => x.branch), ['a', 'c'], 'without the predicate the allowlist is an overlap');
  r = sb.selectMembers([a, b, c], 2, { isGenerated: (f) => f === 'allow.json' });
  assert.deepStrictEqual(r.selected.map((x) => x.branch), ['a', 'b']);
});

test('#875: selectMembers holds an aloneOnly member out beside others, and selects it alone when sole', () => {
  const wf = { branch: 'wf', files: ['.github/workflows/ci.yml'], aloneOnly: true };
  const b = { branch: 'b', files: ['b.txt'] };
  const c = { branch: 'c', files: ['c.txt'] };
  assert.deepStrictEqual(sb.selectMembers([wf], 3), { selected: [wf], overflow: [], aloneHeld: [] });
  let r = sb.selectMembers([wf, b], 3);
  assert.deepStrictEqual(r.selected.map((x) => x.branch), ['b']);
  assert.deepStrictEqual(r.aloneHeld.map((x) => x.branch), ['wf']);
  assert.deepStrictEqual(r.overflow, []);
  r = sb.selectMembers([b, wf, c], 1);
  assert.deepStrictEqual(r.selected.map((x) => x.branch), ['b']);
  assert.deepStrictEqual(r.aloneHeld.map((x) => x.branch), ['wf']);
  assert.deepStrictEqual(r.overflow.map((x) => x.branch), ['c']);
  r = sb.selectMembers([wf, { ...b, aloneOnly: true }], 3);
  assert.deepStrictEqual(r.selected, []);
  assert.deepStrictEqual(r.aloneHeld.map((x) => x.branch), ['wf', 'b']);
});

test('#875: workflowEditGate names removed and added workflow triggers', () => {
  assert.deepStrictEqual(
    sb.workflowEditGate({ trunkFires: ['ci.yml', 'deploy.yml'], headFires: ['ci.yml', 'new.yml'] }),
    { ok: false, missing: ['deploy.yml'], added: ['new.yml'] });
  assert.deepStrictEqual(
    sb.workflowEditGate({ trunkFires: ['ci.yml'], headFires: ['ci.yml'] }),
    { ok: true, missing: [], added: [] });
});

test('wiring: no workflow firing on ship-batch/** means the run can never arrive', () => {
  assert.deepStrictEqual(sb.wiring([]), { wired: false, fires: [] });
  assert.deepStrictEqual(sb.wiring(['ci.yml']), { wired: true, fires: ['ci.yml'] });
});

test('combinedVerdict applies the all-runs rule and reports the attempt', () => {
  const ok = { status: 'completed', conclusion: 'success', databaseId: 1 };
  assert.strictEqual(sb.combinedVerdict(null).state, 'pending');
  assert.strictEqual(sb.combinedVerdict([]).state, 'none');
  assert.strictEqual(sb.combinedVerdict([ok, { status: 'in_progress', databaseId: 2 }]).state, 'pending');
  assert.strictEqual(sb.combinedVerdict([ok, { status: 'completed', conclusion: 'failure', databaseId: 2 }]).state, 'red');
  // unnamed cancelled row beside a success stays neutral (#629 mirrors #628's unnamed carve-out)
  assert.strictEqual(sb.combinedVerdict([ok, { status: 'completed', conclusion: 'cancelled' }]).state, 'green');
  assert.strictEqual(sb.combinedVerdict([{ status: 'completed', conclusion: 'cancelled' }]).state, 'red');
  const g = sb.combinedVerdict([ok, { ...ok, databaseId: 2, attempt: 2 }]);
  assert.deepStrictEqual([g.state, g.attempt, g.runIds], ['green', 2, [1, 2]]);
});

test('#875: combinedVerdict holds an added workflow pending until it runs, then reads green', () => {
  const ok = { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI' };
  const expected = [{ name: 'New Check' }];
  const pending = sb.combinedVerdict([ok], { expected });
  assert.strictEqual(pending.state, 'pending');
  assert.match(pending.why, /no run of the workflow\(s\) only this edit adds: New Check/);
  assert.strictEqual(sb.combinedVerdict([ok, { ...ok, databaseId: 2, workflowName: 'New Check' }], { expected }).state, 'green');
  assert.strictEqual(sb.combinedVerdict([ok, { ...ok, databaseId: 2, workflowId: 77 }], { expected: [{ name: 'New Check', id: 77 }] }).state, 'green');
  assert.strictEqual(sb.combinedVerdict([ok, { ...ok, databaseId: 2, workflowName: 'new-check-api.yml' }], { expected: [{ name: 'New Check', apiName: 'new-check-api.yml' }] }).state, 'green');
  assert.strictEqual(sb.combinedVerdict([{ ...ok, workflowName: null }], { expected }).state, 'green', 'an unnamed row calls nothing missing (#723)');
});

test('#629: a named workflow whose only run was cancelled keeps the batch head from green', () => {
  const lint = { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'lint' };
  const testsCancelled = { status: 'completed', conclusion: 'cancelled', databaseId: 2, workflowName: 'CI' };
  const v = sb.combinedVerdict([lint, testsCancelled]);
  assert.strictEqual(v.state, 'red');
  assert.match(v.why, /"CI"/);
  assert.match(v.why, /run 2/);
  // a success of the SAME workflow clears it
  assert.strictEqual(sb.combinedVerdict([lint, testsCancelled, { ...testsCancelled, conclusion: 'success', databaseId: 3 }]).state, 'green');
  // a cancelled row still in a pending batch reads pending, never red early
  assert.strictEqual(sb.combinedVerdict([lint, testsCancelled, { status: 'in_progress', databaseId: 4, workflowName: 'e2e' }]).state, 'pending');
  // a real failure still wins its own why
  assert.match(sb.combinedVerdict([testsCancelled, { ...lint, conclusion: 'failure' }]).why, /finished failure/);
  // a named cancelled row beside an unnamed success is still not green
  assert.strictEqual(sb.combinedVerdict([{ status: 'completed', conclusion: 'success' }, testsCancelled]).state, 'red');
});

test('#692: a wholly skipped workflow does not decide the batch, unless ship-gate-workflows names it', () => {
  const policy = { gate: null, ignore: [] };
  const ci = { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI' };
  const gated = { status: 'completed', conclusion: 'skipped', databaseId: 2, workflowName: 'Gated' };
  // Without a policy the old strict reading holds: a skip is red.
  assert.strictEqual(sb.combinedVerdict([ci, gated]).state, 'red');
  // With one, the skipped workflow is set aside and named, and CI decides.
  const g = sb.combinedVerdict([ci, gated], { verifying: policy });
  assert.strictEqual(g.state, 'green');
  assert.match(g.why, /1 run\(s\): all success/);
  assert.match(g.why, /not judged.*Gated \(run 2\)/);
  assert.deepStrictEqual(g.runIds, [1, 2], 'runIds still name every row');
  // Named in ship-gate-workflows: the owner said it must run, so its skip is red, and the why says so.
  const r = sb.combinedVerdict([ci, gated], { verifying: { gate: ['CI', 'Gated'], ignore: [] } });
  assert.strictEqual(r.state, 'red');
  assert.match(r.why, /"Gated" finished skipped.*ship-gate-workflows names it/);
  // A gate list that does not name it still sets it aside.
  assert.strictEqual(sb.combinedVerdict([ci, gated], { verifying: { gate: ['CI'], ignore: [] } }).state, 'green');
  // Only skipped rows: nothing verified the batch, still red.
  assert.strictEqual(sb.combinedVerdict([gated, { ...gated, databaseId: 3, workflowName: 'Other' }], { verifying: policy }).state, 'red');
  // CI still in flight beside the skip: pending, never red early.
  assert.strictEqual(sb.combinedVerdict([{ ...ci, status: 'in_progress', conclusion: null }, gated], { verifying: policy }).state, 'pending');
  // A real failure beside the skip still reads red with its own why.
  assert.match(sb.combinedVerdict([{ ...ci, conclusion: 'failure' }, gated], { verifying: policy }).why, /finished failure/);
  // An unnamed skipped row is never set aside (#92).
  assert.strictEqual(sb.combinedVerdict([ci, { status: 'completed', conclusion: 'skipped', databaseId: 4 }], { verifying: policy }).state, 'red');
  // A workflow with a skipped row AND a run that ran is not wholly skipped: the skip still reads red.
  assert.strictEqual(sb.combinedVerdict([ci, { ...ci, databaseId: 5, conclusion: 'skipped' }], { verifying: policy }).state, 'red');
  // A row that cannot verify the code (a workflow_run release) does not carry a skipped CI.
  const release = { status: 'completed', conclusion: 'success', databaseId: 6, workflowName: 'Release', event: 'workflow_run' };
  assert.strictEqual(sb.combinedVerdict([release, { ...gated, workflowName: 'CI' }], { verifying: policy }).state, 'red');
  // Set aside beside only cancelled rows: red, and the why does not claim every run was cancelled.
  const v = sb.combinedVerdict([{ status: 'completed', conclusion: 'cancelled', databaseId: 7 }, gated], { verifying: policy });
  assert.strictEqual(v.state, 'red');
  assert.match(v.why, /every run that ran was cancelled.*Gated/);
});

test('#794: a workflow named in ship-ignore-workflows never decides the batch — a queued run does not read it in flight', () => {
  const policy = { gate: null, ignore: ['Deploy'] };
  const ci = { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI' };
  const deploy = { status: 'in_progress', conclusion: null, databaseId: 2, workflowName: 'Deploy' };
  // A queued ignored run beside a green CI: green, never pending — the #581 lane is not held.
  const g = sb.combinedVerdict([ci, deploy], { verifying: policy });
  assert.strictEqual(g.state, 'green');
  assert.match(g.why, /1 run\(s\): all success/);
  assert.match(g.why, /ship-ignore-workflows names their workflow.*Deploy \(run 2\)/);
  assert.deepStrictEqual(g.runIds, [1, 2], 'runIds still name every row');
  // Without the policy the old strict reading holds: the queued row is a real run and reads pending.
  assert.strictEqual(sb.combinedVerdict([ci, deploy]).state, 'pending');
});

test('#794: an ignored row decides nothing — a finished failure is dropped, a verifying run still decides', () => {
  const policy = { gate: null, ignore: ['Deploy'] };
  const ci = { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI' };
  // A finished ignored FAILURE does not turn the batch red; the verifying run is the verdict.
  assert.strictEqual(sb.combinedVerdict([ci, { status: 'completed', conclusion: 'failure', databaseId: 2, workflowName: 'Deploy' }], { verifying: policy }).state, 'green');
  // An ignored queued run beside a still-in-flight verifying run: pending — the verifying run decides.
  assert.strictEqual(sb.combinedVerdict([{ ...ci, status: 'in_progress', conclusion: null }, { status: 'in_progress', databaseId: 2, workflowName: 'Deploy' }], { verifying: policy }).state, 'pending');
  // A real failure of a VERIFYING workflow still reads red, as before.
  assert.match(sb.combinedVerdict([{ ...ci, conclusion: 'failure' }, { status: 'in_progress', databaseId: 2, workflowName: 'Deploy' }], { verifying: policy }).why, /finished failure/);
});

test('#794: only ignored rows left → none (wait within the grace), never green and never an unclosable hold', () => {
  const policy = { gate: null, ignore: ['Deploy'] };
  const deploy = { status: 'in_progress', conclusion: null, databaseId: 2, workflowName: 'Deploy' };
  const v = sb.combinedVerdict([deploy], { verifying: policy });
  assert.strictEqual(v.state, 'none');
  assert.match(v.why, /no run that verifies the code at the batch head yet/);
  assert.match(v.why, /ship-ignore-workflows names their workflow.*Deploy \(run 2\)/);
  assert.deepStrictEqual(v.runIds, [2]);
});

test('#801: the batch verdict judges the run set ci-wait does — a run outside ship-gate-workflows or a non-push trigger never holds or declines it', () => {
  // The measured table (issue #801): a green CI push run beside one run of a second workflow.
  const ci = { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI', event: 'push' };
  const gated = { gate: ['CI'], ignore: [] };
  // Row 1: the second run is queued and push-triggered, but not named in ship-gate-workflows.
  const queued = { status: 'in_progress', conclusion: null, databaseId: 2, workflowName: 'Lint', event: 'push' };
  const r1 = sb.combinedVerdict([ci, queued], { verifying: gated });
  assert.strictEqual(r1.state, 'green', 'a queued non-gate run does not read the batch in flight');
  assert.match(r1.why, /1 run\(s\): all success/);
  assert.match(r1.why, /not read.*Lint \(not in ship-gate-workflows, run 2\)/);
  // Row 2: the second run FINISHED failure — it must not decline the batch.
  const failed = { ...queued, status: 'completed', conclusion: 'failure' };
  const r2 = sb.combinedVerdict([ci, failed], { verifying: gated });
  assert.strictEqual(r2.state, 'green', 'a failure outside the gate list does not decline the batch');
  assert.match(r2.why, /not read.*Lint \(not in ship-gate-workflows, run 2\)/);
  // Row 3: no gate list declared; the second run is a non-verifying trigger (workflow_dispatch).
  const dispatch = { status: 'in_progress', conclusion: null, databaseId: 2, workflowName: 'Nightly', event: 'workflow_dispatch' };
  const r3 = sb.combinedVerdict([ci, dispatch], { verifying: { gate: null, ignore: [] } });
  assert.strictEqual(r3.state, 'green', 'a non-push trigger does not read the batch in flight');
  assert.match(r3.why, /not read.*Nightly \(event: workflow_dispatch, run 2\)/);
  // runIds still name every row, counted or set aside.
  assert.deepStrictEqual(r1.runIds, [1, 2]);

  // The cases to keep.
  // #794: an ignored workflow's failure stays set aside, named with its own wording.
  const ig = sb.combinedVerdict([ci, { ...failed, workflowName: 'Deploy' }], { verifying: { gate: null, ignore: ['Deploy'] } });
  assert.strictEqual(ig.state, 'green');
  assert.match(ig.why, /ship-ignore-workflows names their workflow.*Deploy \(run 2\)/);
  // #692: a workflow named in ship-gate-workflows that finishes skipped still reads red.
  assert.strictEqual(sb.combinedVerdict([ci, { status: 'completed', conclusion: 'skipped', databaseId: 3, workflowName: 'Gated', event: 'push' }], { verifying: { gate: ['CI', 'Gated'], ignore: [] } }).state, 'red');
  // #567: a dispatch of a push-verifying workflow with no push sibling still counts (the resolver).
  const lostPush = { status: 'completed', conclusion: 'success', databaseId: 5, workflowName: 'CI', event: 'workflow_dispatch', headSha: 'abc' };
  const only = sb.combinedVerdict([lostPush], { verifying: { gate: null, ignore: [], dispatchVerifies: () => ['CI'] } });
  assert.strictEqual(only.state, 'green');
  assert.match(only.why, /counted 1 workflow_dispatch run .*lost push event, #567\): CI \(run 5\)/);
  // …and the rescue stays narrow without the resolver: the same dispatch is set aside → none.
  assert.strictEqual(sb.combinedVerdict([lostPush], { verifying: { gate: null, ignore: [] } }).state, 'none');
  // batchGreenCoversTrunk passes no policy: a non-verifying event row is NOT set aside (strict reading).
  assert.strictEqual(sb.batchGreenCoversTrunk({ trunkRows: [], batchRows: [ci, dispatch], trunkFires: ['ci.yml', 'nightly.yml'], batchFires: ['ci.yml', 'nightly.yml'] }),
    false, 'no policy → the queued dispatch row is judged, strict as before');
});

test('nextStep: the declined, waiting and building states', () => {
  const base = { enabled: true, wired: true, trunkCi: 'green', eligibleCount: 3, trunkNow: 'abcdef0999' };
  assert.deepStrictEqual(sb.nextStep({ ...base, enabled: false }), { step: 'serial', reason: 'not-enabled' });
  assert.deepStrictEqual(sb.nextStep({ ...base, wired: false }), { step: 'serial', reason: 'unwired' });
  assert.deepStrictEqual(sb.nextStep({ ...base, trunkCi: 'red' }), { step: 'serial', reason: 'trunk-red' });
  assert.deepStrictEqual(sb.nextStep({ ...base, trunkCi: 'pending' }), { step: 'wait-trunk' });
  // #562: one ready member is a batch of one — it builds; only none ready goes serial.
  assert.deepStrictEqual(sb.nextStep({ ...base, eligibleCount: 1 }), { step: 'build' });
  assert.deepStrictEqual(sb.nextStep({ ...base, eligibleCount: 0 }), { step: 'serial', reason: 'none-ready' });
  assert.deepStrictEqual(sb.nextStep(base), { step: 'build' });
});

test('nextStep: an existing batch — trunk moved, members changed, pending, red once, red twice, green', () => {
  const base = { enabled: true, wired: true, trunkCi: 'green', trunkNow: 'abcdef0999' };
  const ex = { base7: 'abcdef0', matches: true };
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: { ...ex, base7: '1234567' } }), { step: 'rebuild', reason: 'trunk-moved' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: { ...ex, matches: false } }), { step: 'rebuild', reason: 'members-changed' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'pending' } }), { step: 'wait-run' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'none' } }), { step: 'wait-run' });
  // a batch of ONE (no members list reads as one) cannot split: today's red path, unchanged
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'red', attempt: 1 } }), { step: 'red-rerun-or-serial' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'red', attempt: 2 } }), { step: 'red-serial' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: { ...ex, members: [{}] }, verdict: { state: 'red', attempt: 1 }, split: true }), { step: 'red-serial' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'green' } }), { step: 'land' });
  // the race: trunk moved between building and landing → never land
  assert.deepStrictEqual(sb.nextStep({ ...base, trunkNow: 'fffffff000', existing: ex, verdict: { state: 'green' } }).step, 'rebuild');
});

test('nextStep (#557): a red batch of k > 1 splits instead of going serial', () => {
  const base = { enabled: true, wired: true, trunkCi: 'green', trunkNow: 'abcdef0999' };
  const ex = { base7: 'abcdef0', matches: true, members: [{ branch: 'a' }, { branch: 'b' }, { branch: 'c' }] };
  // first attempt: the caller classifies — infra re-runs, finding passes --split
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'red', attempt: 1 } }), { step: 'red-rerun-or-split' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'red', attempt: 1 }, split: true }), { step: 'split' });
  // after its one re-run it splits by itself — no classification left to make
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'red', attempt: 2 } }), { step: 'split' });
  // --split never touches a batch that is not red
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'green' }, split: true }), { step: 'land' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: ex, verdict: { state: 'pending' }, split: true }), { step: 'wait-run' });
});

test('#830 trunkMovedStep: keep only when docs-only, green, a clean merge, and a tested tree', () => {
  const docs = { docsOnly: true, paths: ['README.md'] };
  const green = { state: 'green' };
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: green, mergeClean: true, treeMatches: true }), { step: 'keep' });
  // a code path, a ci-docs-skip path, or an unreadable diff rebuilds, exactly as before — the default
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: { docsOnly: false }, verdict: green, mergeClean: true, treeMatches: true }), { step: 'rebuild', reason: 'trunk-moved' });
  assert.deepStrictEqual(sb.trunkMovedStep({}), { step: 'rebuild', reason: 'trunk-moved' });
  // a run still in flight is not yet a verdict: wait (keep the ref), never delete it mid-run
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: { state: 'pending' }, mergeClean: true, treeMatches: true }), { step: 'wait', reason: 'trunk-moved-run-pending' });
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs }), { step: 'wait', reason: 'trunk-moved-run-pending' });
  // #742/#830: a run that NEVER APPEARED waits only inside the grace — a distinct reason (the caller
  // must not call it "in flight"), and an unreadable build time keeps waiting (never a silent rebuild)
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: { state: 'none' } }), { step: 'wait', reason: 'trunk-moved-no-run' });
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: { state: 'none' }, builtAtMs: 1000, nowMs: 1000 + 899 * 1000 }), { step: 'wait', reason: 'trunk-moved-no-run' });
  // past the grace (or exactly at it) the abandoned ref rebuilds, exactly as before #830
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: { state: 'none' }, builtAtMs: 1000, nowMs: 1000 + 900 * 1000 }), { step: 'rebuild', reason: 'trunk-moved' });
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: { state: 'none' }, builtAtMs: 1000, nowMs: 1000 + 5000 * 1000 }), { step: 'rebuild', reason: 'trunk-moved' });
  // red, a conflict, or a merge that adds an untested path all rebuild
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: { state: 'red' }, mergeClean: true, treeMatches: true }), { step: 'rebuild', reason: 'trunk-moved' });
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: green, mergeClean: false }), { step: 'rebuild', reason: 'trunk-moved-conflict' });
  assert.deepStrictEqual(sb.trunkMovedStep({ docsOnly: docs, verdict: green, mergeClean: true, treeMatches: false }), { step: 'rebuild', reason: 'trunk-moved-tree' });
});

test('#830 onlyGainedDocs: every path the merge adds must be one trunk gained; an empty diff is confined', () => {
  assert.strictEqual(sb.onlyGainedDocs(['README.md', 'docs/x.md'], ['README.md', 'docs/x.md']), true);
  assert.strictEqual(sb.onlyGainedDocs(['docs/x.md'], ['README.md', 'docs/x.md']), true);
  assert.strictEqual(sb.onlyGainedDocs([], ['README.md']), true);
  assert.strictEqual(sb.onlyGainedDocs(null, ['README.md']), true);
  assert.strictEqual(sb.onlyGainedDocs(['src/a.js'], ['README.md']), false);
  assert.strictEqual(sb.onlyGainedDocs(['README.md', 'src/a.js'], ['README.md']), false);
});

test('#830 nextStep: a KEPT batch skips the base check and lands on the moved trunk', () => {
  const base = { enabled: true, wired: true, trunkCi: 'green', trunkNow: 'fffffff000' };
  const kept = { base7: 'abcdef0', matches: true, kept: true };
  // its base7 is the OLD base, so trunkNow does not start with it — a normal batch would rebuild
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: { ...kept, kept: false }, verdict: { state: 'green' } }), { step: 'rebuild', reason: 'trunk-moved' });
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: kept, verdict: { state: 'green' } }), { step: 'land' });
  // members changed still rebuilds, even kept
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: { ...kept, matches: false }, verdict: { state: 'green' } }), { step: 'rebuild', reason: 'members-changed' });
  // a kept batch whose run has not settled still waits
  assert.deepStrictEqual(sb.nextStep({ ...base, existing: kept, verdict: { state: 'pending' } }), { step: 'wait-run' });
});

test('splitHalves (#557): the first ceil(k/2) in batch order are tested next; the rest are held', () => {
  assert.deepStrictEqual(sb.splitHalves(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']), { first: ['a', 'b', 'c', 'd'], held: ['e', 'f', 'g', 'h'] });
  assert.deepStrictEqual(sb.splitHalves(['a', 'b', 'c']), { first: ['a', 'b'], held: ['c'] });
  assert.deepStrictEqual(sb.splitHalves(['a', 'b']), { first: ['a'], held: ['b'] });
  assert.deepStrictEqual(sb.splitHalves(['a']), { first: ['a'], held: [] });
  assert.deepStrictEqual(sb.splitHalves(null), { first: [], held: [] });
});

test('parseShipBatchSteps (#557): ascending sizes within ship-batch; absent is a fixed size', () => {
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 8 }), { steps: null, declared: false, valid: true, reason: 'ship-batch-steps absent' });
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 8, 'ship-batch-steps': '2,4,8' }).steps, [2, 4, 8]);
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 8, 'ship-batch-steps': ' 2, 4 ,8 ' }).steps, [2, 4, 8]);
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 8, 'ship-batch-steps': '[2, 4, 8]' }).steps, [2, 4, 8], 'the flat reader hands the flow list over as a string');
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 8, 'ship-batch-steps': [2, 4, 8] }).steps, [2, 4, 8]);
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 6, 'ship-batch-steps': '1,3,6' }).steps, [1, 3, 6]);
  assert.deepStrictEqual(sb.parseShipBatchSteps({ 'ship-batch': 3, 'ship-batch-steps': 2 }).steps, [2]);
  assert.strictEqual(sb.parseShipBatchSteps({ 'ship-batch': 8, 'ship-batch-steps': null }).declared, false);
});

test('parseShipBatchSteps (#557): every malformed value fails CLOSED to the fixed size, with the reason', () => {
  for (const v of ['4,2', '2,2,4', '0,2', '2,,4', '2;4', 'two', '', '2.5,4', true, [2, 'x'], {}]) {
    const r = sb.parseShipBatchSteps({ 'ship-batch': 8, 'ship-batch-steps': v });
    assert.strictEqual(r.steps, null, JSON.stringify(v));
    assert.strictEqual(r.valid, false, JSON.stringify(v));
    assert.match(r.reason, /^ship-batch-steps is /);
  }
  // a step above the repo's own ceiling — including the ceiling of a repo that is not batching
  assert.match(sb.parseShipBatchSteps({ 'ship-batch': 4, 'ship-batch-steps': '2,4,8' }).reason, /within ship-batch: 4/);
  assert.strictEqual(sb.parseShipBatchSteps({ 'ship-batch-steps': '2,4' }).valid, false);
});

test('size trailer (#557) round-trips; the LAST one wins; member trailers never read as one', () => {
  assert.strictEqual(sb.sizeTrailer({ size: 4 }), 'Ship-Batch-Size: 4');
  assert.strictEqual(sb.sizeTrailer({ size: 8, red: true }), 'Ship-Batch-Size: 8 red');
  assert.deepStrictEqual(sb.parseSizeTrailer(['fix: a\n\nShip-Batch-Size: 4\n', 'fix: b\n\nShip-Batch-Size: 8 red\n']), { size: 8, red: true });
  assert.strictEqual(sb.parseSizeTrailer(['fix: a\n\nShip-Batch: ship-batch/abcdef0 fix/a-1@1111111\n']), null);
  assert.strictEqual(sb.parseSizeTrailer([]), null);
  assert.deepStrictEqual(sb.parseMemberTrailers(['x\n\nShip-Batch-Size: 4\n']), []);
});

test('adaptiveSize (#557): grow after green, shrink after red, start small, fixed without steps', () => {
  const steps = [2, 4, 8];
  assert.strictEqual(sb.adaptiveSize({ n: 3, steps: null, last: { size: 2 } }), 3, 'no steps → the fixed ceiling, today');
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: null }), 2, 'nothing on trunk yet → the smallest step');
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 2, red: false } }), 4);
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 4, red: false } }), 8);
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 8, red: false } }), 8, 'never past the largest step');
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 8, red: true } }), 4);
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 2, red: true } }), 2, 'never below the smallest step');
  // a size that is not a step any more (the steps changed) still moves the right way
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 3, red: false } }), 4);
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 3, red: true } }), 2);
  assert.strictEqual(sb.adaptiveSize({ n: 8, steps, last: { size: 6, red: true } }), 4);
});

test('givenUpRefs (#656): a ref is abandoned only when this call names EVERY member it carries', () => {
  const refs = [
    { ref: 'ship-batch/aaaaaaa', members: ['fix/a-1', 'fix/b-2'] },
    { ref: 'ship-batch/bbbbbbb', members: ['fix/a-1', 'fix/c-3'] },
    { ref: 'ship-batch/ccccccc', members: [] },
  ];
  assert.deepStrictEqual(sb.givenUpRefs({ refs, members: ['fix/a-1', 'fix/b-2'] }), ['ship-batch/aaaaaaa']);
  assert.deepStrictEqual(sb.givenUpRefs({ refs, members: ['fix/b-2', 'fix/a-1', 'fix/c-3'] }), ['ship-batch/aaaaaaa', 'ship-batch/bbbbbbb']);
  assert.deepStrictEqual(sb.givenUpRefs({ refs, members: ['fix/a-1'] }), [], 'a ref also carrying another caller\'s member stays');
  assert.deepStrictEqual(sb.givenUpRefs({ refs: [refs[2]], members: ['fix/a-1'] }), [], 'unreadable members are never a reason to delete');
  assert.deepStrictEqual(sb.givenUpRefs({}), []);
  assert.deepStrictEqual(sb.givenUpRefs({ refs: null, members: null }), []);
});

test('foreignBatchStep (#391): only a red batch is declined and cleared; everything else waits', () => {
  assert.strictEqual(sb.foreignBatchStep({ state: 'red', attempt: 1, why: 'x' }).step, 'clear');
  assert.strictEqual(sb.foreignBatchStep({ state: 'red', attempt: 2, why: 'x' }).step, 'clear');
  for (const state of ['pending', 'none', 'green']) assert.strictEqual(sb.foreignBatchStep({ state }).step, 'wait');
  assert.strictEqual(sb.foreignBatchStep(null).step, 'wait');
  assert.strictEqual(sb.foreignBatchStep(sb.combinedVerdict(null)).step, 'wait', 'an unreadable run list never clears');
});

test('foreignBatchStep (#659): a green batch past the lane grace is abandoned and cleared; inside it, it waits', () => {
  const now = Date.parse('2026-10-24T12:00:00Z');
  const green = { state: 'green' };
  const ago = (s) => now - s * 1000;
  const old = sb.foreignBatchStep(green, { settledAtMs: ago(sb.LANE_GRACE_SEC + 60), nowMs: now });
  assert.strictEqual(old.step, 'clear');
  assert.strictEqual(old.reason, 'abandoned');
  assert.match(old.why, /16m ago and still not landed .*abandoned/);
  assert.strictEqual(sb.foreignBatchStep(green, { settledAtMs: ago(sb.LANE_GRACE_SEC), nowMs: now }).step, 'clear', 'the grace boundary itself releases, as laneHold does');
  const fresh = sb.foreignBatchStep(green, { settledAtMs: ago(sb.LANE_GRACE_SEC - 1), nowMs: now });
  assert.strictEqual(fresh.step, 'wait');
  assert.match(fresh.why, /its lander lands it/);
  assert.strictEqual(sb.foreignBatchStep(green, { settledAtMs: ago(120), nowMs: now, graceSec: 60 }).step, 'clear', 'graceSec is honoured');
  // an unreadable settle time (or clock) never clears a green batch — #391's case, kept deliberately
  assert.strictEqual(sb.foreignBatchStep(green, { settledAtMs: null, nowMs: now }).step, 'wait');
  assert.strictEqual(sb.foreignBatchStep(green, { settledAtMs: ago(9999), nowMs: null }).step, 'wait');
  // only green is aged by its settle time: pending/none stay in flight however old it is (none ages by builtAtMs, #742)
  for (const state of ['pending', 'none']) assert.strictEqual(sb.foreignBatchStep({ state }, { settledAtMs: ago(9999), nowMs: now }).step, 'wait');
  const red = sb.foreignBatchStep({ state: 'red', why: 'x' }, { settledAtMs: ago(1), nowMs: now });
  assert.deepStrictEqual([red.step, red.reason], ['clear', 'red']);
  // the lane door agrees on both sides of the grace for the same facts
  const lane = (settledAtMs) => sb.laneHold({ batches: [{ ref: 'ship-batch/aaaaaaa', base7: 'aaaaaaa', verdict: green, settledAtMs }], trunkNow: 'aaaaaaa1', nowMs: now }).held;
  assert.strictEqual(lane(ago(sb.LANE_GRACE_SEC + 60)), false);
  assert.strictEqual(lane(ago(60)), true);
});

test('batchGreenCoversTrunk: only green, same workflows, enough rows, and no real trunk red', () => {
  const g = (id) => ({ status: 'completed', conclusion: 'success', databaseId: id });
  const args = { trunkRows: [{ status: 'in_progress' }], batchRows: [g(1)], trunkFires: ['ci.yml'], batchFires: ['ci.yml'] };
  assert.strictEqual(sb.batchGreenCoversTrunk(args), true);
  assert.strictEqual(sb.batchGreenCoversTrunk({ ...args, trunkRows: [] }), true);
  assert.strictEqual(sb.batchGreenCoversTrunk({ ...args, trunkRows: [{ status: 'completed', conclusion: 'failure' }] }), false);
  assert.strictEqual(sb.batchGreenCoversTrunk({ ...args, batchRows: [{ status: 'in_progress' }] }), false);
  assert.strictEqual(sb.batchGreenCoversTrunk({ ...args, trunkFires: ['ci.yml', 'deploy.yml'] }), false);
  assert.strictEqual(sb.batchGreenCoversTrunk({ ...args, trunkFires: ['a.yml', 'b.yml'], batchFires: ['a.yml', 'b.yml'] }), false, 'one row cannot stand for two workflows');
  assert.strictEqual(sb.batchGreenCoversTrunk({ ...args, trunkFires: [], batchFires: [] }), false);
  // #692: a skip never vouches for trunk — a workflow gated on the trunk ref skips on every batch ref.
  const skipped = { status: 'completed', conclusion: 'skipped', databaseId: 9, workflowName: 'Deploy' };
  const two = { ...args, batchRows: [{ ...g(1), workflowName: 'CI' }, skipped], trunkFires: ['ci.yml', 'deploy.yml'], batchFires: ['ci.yml', 'deploy.yml'] };
  assert.strictEqual(sb.batchGreenCoversTrunk(two), false);
});

test('evidenceSuffix and serialLine', () => {
  assert.strictEqual(sb.evidenceSuffix({ n: 3, ref: 'ship-batch/abcdef0', headSha: '1234567890', runIds: [9001] }),
    ' · landed in a batch of 3 — combined run 9001 at ship-batch/abcdef0@1234567 (#373)');
  // #830: a kept batch names the moved trunk tip and the docs paths, and says it was kept, not rebuilt
  assert.strictEqual(sb.evidenceSuffix({ n: 2, ref: 'ship-batch/abcdef0', headSha: '1234567890', runIds: [9001], keptFrom: 'feedface99', gained: ['README.md', 'docs/x.md'] }),
    ' · landed in a batch of 2 — combined run 9001 at ship-batch/abcdef0@1234567 (#373); trunk moved to feedfac after it gained only docs (README.md, docs/x.md) — kept, not rebuilt (#830)');
  assert.strictEqual(sb.serialLine(['fix/a-11', 'fix/b-12']), '→ SERIAL: colab ship --branch fix/a-11 · colab ship --branch fix/b-12');
});

test('#415 notStaged: requested branches the staged batch does not carry, in request order', () => {
  const staged = [{ branch: 'fix/a-11' }, { branch: 'fix/b-12' }];
  assert.deepStrictEqual(sb.notStaged(['fix/a-11', 'fix/b-12', 'fix/c-13'], staged), ['fix/c-13']);
  assert.deepStrictEqual(sb.notStaged(['fix/b-12', 'fix/a-11'], staged), []);
  assert.deepStrictEqual(sb.notStaged(['fix/c-13', 'fix/c-13'], []), ['fix/c-13']);
  assert.deepStrictEqual(sb.notStaged(null, staged), []);
});

test('#509 landPushFailure: re-read remote decides "moved"; stderr decides refusal vs rejection', () => {
  const hook = 'ERR_MODULE_NOT_FOUND x\nerror: failed to push some refs to \'/o.git\'\n';
  const T = 'a'.repeat(40);
  const M = 'b'.repeat(40);
  assert.deepStrictEqual(sb.landPushFailure({ stderr: hook, remoteNow: T, base: T }),
    { kind: 'push-refused', exit: 1, lines: ['ERR_MODULE_NOT_FOUND x'] });
  const rej = ' ! [remote rejected] main -> main (protected branch hook declined)\nerror: failed to push some refs to \'o\'';
  assert.strictEqual(sb.landPushFailure({ stderr: rej, remoteNow: T, base: T }).kind, 'remote-rejected');
  const nff = ' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to \'o\'';
  assert.deepStrictEqual(sb.landPushFailure({ stderr: nff, remoteNow: M, base: T }).exit, 3);
  assert.strictEqual(sb.landPushFailure({ stderr: nff, remoteNow: M, base: T }).kind, 'trunk-moved');
  assert.strictEqual(sb.landPushFailure({ stderr: 'fatal: unable to access', remoteNow: null, base: T }).kind, 'unreachable');
  // only git's generic trailer → it is kept rather than echoing nothing
  assert.deepStrictEqual(sb.landPushFailure({ stderr: 'error: failed to push some refs to \'o\'', remoteNow: T, base: T }).lines,
    ['error: failed to push some refs to \'o\'']);
  assert.strictEqual(sb.landPushFailure({ stderr: Array(20).fill('x').join('\n'), remoteNow: T, base: T }).lines.length, 8);
});

// ---- #555: ship-batch-wait ------------------------------------------------------------------------

test('parseShipBatchWait: absent/null is no wait — today exactly', () => {
  assert.deepStrictEqual(sb.parseShipBatchWait({}), { sec: 0, declared: false, valid: true, reason: 'ship-batch-wait absent' });
  assert.strictEqual(sb.parseShipBatchWait(null).sec, 0);
  assert.strictEqual(sb.parseShipBatchWait({ 'ship-batch-wait': null }).declared, false);
});

test('parseShipBatchWait: a whole number with a unit, no ceiling', () => {
  assert.strictEqual(sb.parseShipBatchWait({ 'ship-batch-wait': '90s' }).sec, 90);
  assert.strictEqual(sb.parseShipBatchWait({ 'ship-batch-wait': '6m' }).sec, 360);
  assert.strictEqual(sb.parseShipBatchWait({ 'ship-batch-wait': ' 1h ' }).sec, 3600);
  assert.strictEqual(sb.parseShipBatchWait({ 'ship-batch-wait': '48h' }).sec, 172800, 'the repo chooses — no handbook ceiling');
  const zero = sb.parseShipBatchWait({ 'ship-batch-wait': '0m' });
  assert.strictEqual(zero.valid, true); assert.strictEqual(zero.sec, 0);
});

test('parseShipBatchWait: malformed fails CLOSED to no wait, with the reason', () => {
  for (const v of [6, '6', 0, '6 m', '6min', '1.5m', '-1m', 'm', true, 'soon', '']) {
    const r = sb.parseShipBatchWait({ 'ship-batch-wait': v });
    assert.strictEqual(r.sec, 0, JSON.stringify(v));
    assert.strictEqual(r.valid, false, JSON.stringify(v));
    assert.match(r.reason, /^ship-batch-wait is .*, expected a whole number with a unit/);
  }
});

test('partnerWait: waits only for ONE eligible member, with a window, inside it', () => {
  const base = { n: 3, waitSec: 360, eligibleCount: 1, readySinceMs: 1_000_000, nowMs: 1_000_000 + 60_000 };
  assert.deepStrictEqual(sb.partnerWait(base), { wait: true, leftSec: 300 });
  assert.deepStrictEqual(sb.partnerWait({ ...base, n: 1 }), { wait: false, reason: 'not-enabled' }, 'serial repo never waits');
  assert.deepStrictEqual(sb.partnerWait({ ...base, waitSec: 0 }), { wait: false, reason: 'no-window' }, 'absent field never waits');
  assert.deepStrictEqual(sb.partnerWait({ ...base, eligibleCount: 2 }), { wait: false, reason: 'has-partner' });
  assert.deepStrictEqual(sb.partnerWait({ ...base, eligibleCount: 0 }), { wait: false, reason: 'none-ready' });
  assert.deepStrictEqual(sb.partnerWait({ ...base, readySinceMs: null }), { wait: false, reason: 'ready-time-unread' });
  assert.deepStrictEqual(sb.partnerWait({ ...base, nowMs: base.readySinceMs + 360_000 }), { wait: false, reason: 'window-elapsed' });
  assert.deepStrictEqual(sb.partnerWait({ ...base, nowMs: base.readySinceMs - 5_000 }), { wait: true, leftSec: 360 }, 'clock skew never extends the window');
});

test('readySince: newest finished run, else the head commit, else null', () => {
  const rows = [
    { status: 'completed', updatedAt: '2026-10-07T10:00:00Z' },
    { status: 'completed', updatedAt: '2026-10-07T10:05:00Z' },
    { status: 'in_progress', updatedAt: '2026-10-07T11:00:00Z' },
  ];
  assert.strictEqual(sb.readySince(rows, '2026-10-07T09:00:00Z'), Date.parse('2026-10-07T10:05:00Z'));
  assert.strictEqual(sb.readySince([], '2026-10-07T09:00:00Z'), Date.parse('2026-10-07T09:00:00Z'));
  assert.strictEqual(sb.readySince(null, null), null);
  assert.strictEqual(sb.readySince([{ status: 'completed' }], 'garbage'), null);
});

// ---- #581: the lane reservation — an in-flight batch at trunk's tip holds the lane ----
const TRUNK = 'abcdef0123456789';
const NOW = Date.parse('2026-10-09T10:00:00Z');
const ago = (min) => NOW - min * 60000;
const batch = (o) => ({ ref: 'ship-batch/abcdef0', base7: 'abcdef0', ...o });

test('laneHold: a pending combined run at trunk tip holds the lane', () => {
  const r = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: { state: 'pending', why: 'a run is still in flight' }, builtAtMs: ago(60) })] });
  assert.strictEqual(r.held, true);
  assert.strictEqual(r.ref, 'ship-batch/abcdef0');
  assert.match(r.why, /in flight/);
});

test('laneHold: an unreadable run list holds (fails closed — a pause clears itself)', () => {
  const r = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: sb.combinedVerdict(null) })] });
  assert.strictEqual(r.held, true);
  assert.strictEqual(sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({})] }).held, true, 'a missing verdict reads as unreadable');
});

test('laneHold: a batch on an older base holds nothing — trunk already moved past it', () => {
  const r = sb.laneHold({ trunkNow: '1234567aaaa', nowMs: NOW, batches: [batch({ verdict: { state: 'pending', why: 'x' } })] });
  assert.deepStrictEqual(r, { held: false, released: [] });
});

test('laneHold: a red batch is declined and holds nothing', () => {
  const r = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: { state: 'red', why: 'a run finished failure' } })] });
  assert.strictEqual(r.held, false);
  assert.match(r.released[0].why, /^declined — a run finished failure/);
});

test('laneHold: no run yet holds within the grace after the build, releases after it', () => {
  const none = { state: 'none', why: 'no run at the batch head yet' };
  assert.strictEqual(sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: none, builtAtMs: ago(2) })] }).held, true);
  const stale = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: none, builtAtMs: ago(16) })] });
  assert.strictEqual(stale.held, false);
  assert.match(stale.released[0].why, /no combined run 16m ago.*abandoned/);
  const unread = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: none, builtAtMs: null })] });
  assert.strictEqual(unread.held, false, 'an unread build time is not provably alive');
});

test('laneHold: green holds within the grace after it went green — then it is abandoned', () => {
  const green = { state: 'green', why: '2 run(s): all success' };
  const fresh = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: green, builtAtMs: ago(40), settledAtMs: ago(3) })] });
  assert.strictEqual(fresh.held, true);
  assert.match(fresh.why, /green 3m ago — its lander lands it/);
  const old = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: green, settledAtMs: ago(15) })] });
  assert.strictEqual(old.held, false, 'exactly the grace has elapsed');
  assert.match(old.released[0].why, /still not landed .*abandoned/);
  assert.strictEqual(sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: green, settledAtMs: null })] }).held, false);
});

test('#794: an ignored workflow\'s queued run does not hold the #581 lane — a green verifying run still does', () => {
  const policy = { gate: null, ignore: ['Deploy'] };
  const rows = (ciMin) => [
    { status: 'completed', conclusion: 'success', databaseId: 1, workflowName: 'CI', updatedAt: new Date(ago(ciMin)).toISOString() },
    { status: 'in_progress', conclusion: null, databaseId: 2, workflowName: 'Deploy' },
  ];
  // CI green 20m ago, Deploy queued (an ignored workflow): green-and-abandoned → released, NOT held.
  const stale = rows(20);
  const sv = sb.combinedVerdict(stale, { verifying: policy });
  assert.strictEqual(sv.state, 'green', 'the queued ignored run never reads the batch in flight');
  const r = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: sv, settledAtMs: sb.settledAt(stale), builtAtMs: ago(40) })] });
  assert.strictEqual(r.held, false, 'the ignored queued run does not keep the lane');
  assert.match(r.released[0].why, /still not landed .*abandoned/);
  assert.doesNotMatch(r.released[0].why, /in flight/);
  // CI green 3m ago, Deploy queued: held — its lander lands it within the grace, exactly as before #794.
  const fresh = rows(3);
  const fv = sb.combinedVerdict(fresh, { verifying: policy });
  const held = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [batch({ verdict: fv, settledAtMs: sb.settledAt(fresh), builtAtMs: ago(40) })] });
  assert.strictEqual(held.held, true);
  assert.match(held.why, /green 3m ago — its lander lands it/);
});

test('laneHold: graceSec is honoured, and no trunk means nothing is held', () => {
  const green = { state: 'green', why: 'ok' };
  assert.strictEqual(sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, graceSec: 60, batches: [batch({ verdict: green, settledAtMs: ago(2) })] }).held, false);
  assert.strictEqual(sb.laneHold({ trunkNow: '', nowMs: NOW, batches: [batch({ verdict: { state: 'pending' } })] }).held, false);
  assert.strictEqual(sb.laneHold({}).held, false);
});

test('laneHold: a declined batch does not hide a live one at the same base', () => {
  const r = sb.laneHold({ trunkNow: TRUNK, nowMs: NOW, batches: [
    batch({ verdict: { state: 'red', why: 'r' } }),
    batch({ ref: 'ship-batch/abcdef0', verdict: { state: 'pending', why: 'p' } }),
  ] });
  assert.strictEqual(r.held, true);
});

test('settledAt: newest updatedAt among finished rows, null when none', () => {
  assert.strictEqual(sb.settledAt([
    { status: 'completed', updatedAt: '2026-10-09T09:00:00Z' },
    { status: 'completed', updatedAt: '2026-10-09T09:05:00Z' },
    { status: 'in_progress', updatedAt: '2026-10-09T09:10:00Z' },
  ]), Date.parse('2026-10-09T09:05:00Z'));
  assert.strictEqual(sb.settledAt([]), null);
  assert.strictEqual(sb.settledAt(null), null);
});

// ---- #605: speculative chains, read from ls-remote alone ----
const T5 = 'aaaaaaa1111111111111111111111111111111111';
const P5 = 'bbbbbbb2222222222222222222222222222222222';
const C5 = 'ccccccc3333333333333333333333333333333333';
const D5 = 'ddddddd4444444444444444444444444444444444';
const r5 = (base, sha) => ({ ref: `ship-batch/${base.slice(0, 7)}`, base7: base.slice(0, 7), sha });

test('batchChains: a root and its children are rooted, with parentRef, rootSha and depth', () => {
  const m = sb.batchChains({ trunkNow: T5, refs: [r5(T5, P5), r5(P5, C5), r5(C5, D5)] });
  assert.deepStrictEqual([...m.values()].map((c) => [c.ref, c.parentRef, c.rootSha, c.depth, c.rooted]), [
    ['ship-batch/aaaaaaa', null, T5, 1, true],
    ['ship-batch/bbbbbbb', 'ship-batch/aaaaaaa', T5, 2, true],
    ['ship-batch/ccccccc', 'ship-batch/bbbbbbb', T5, 3, true],
  ]);
  assert.strictEqual(m.get('ship-batch/ccccccc').rootRef, 'ship-batch/aaaaaaa');
});

test('batchChains: trunk moved → every link is unrooted; a parent gone or rebuilt orphans its child', () => {
  const moved = sb.batchChains({ trunkNow: 'eeeeeee', refs: [r5(T5, P5), r5(P5, C5)] });
  assert.deepStrictEqual([...moved.values()].map((c) => c.rooted), [false, false]);
  assert.match(moved.get('ship-batch/bbbbbbb').why, /chain breaks at ship-batch\/aaaaaaa/);
  // the parent was rebuilt: its head is no longer the child's base
  const rebuilt = sb.batchChains({ trunkNow: T5, refs: [r5(T5, 'fffffff0'), r5(P5, C5)] });
  assert.strictEqual(rebuilt.get('ship-batch/aaaaaaa').rooted, true);
  assert.strictEqual(rebuilt.get('ship-batch/bbbbbbb').rooted, false);
  assert.strictEqual(rebuilt.get('ship-batch/bbbbbbb').parentRef, null);
  assert.match(rebuilt.get('ship-batch/bbbbbbb').why, /neither trunk's tip nor the head of another batch ref/);
});

test('batchChains: once the parent landed, its child is a root; deeper than MAX_CHAIN_DEPTH is unrooted', () => {
  const landed = sb.batchChains({ trunkNow: P5, refs: [r5(P5, C5)] });
  assert.deepStrictEqual([landed.get('ship-batch/bbbbbbb').rooted, landed.get('ship-batch/bbbbbbb').depth], [true, 1]);
  assert.strictEqual(sb.MAX_CHAIN_DEPTH, 3);
  const E5 = '1234567999';
  const deep = sb.batchChains({ trunkNow: T5, refs: [r5(T5, P5), r5(P5, C5), r5(C5, D5), r5(D5, E5)] });
  assert.strictEqual(deep.get('ship-batch/ddddddd').rooted, false);
  assert.match(deep.get('ship-batch/ddddddd').why, /deeper than 3/);
  assert.strictEqual(sb.batchChains({}).size, 0);
});

test('chainedLandStep: wait while the parent is in flight or green; decline when it is gone, unrooted or red', () => {
  const parent = { ref: 'ship-batch/aaaaaaa', rooted: true };
  assert.strictEqual(sb.chainedLandStep({ parent, parentVerdict: { state: 'pending', why: 'running' } }).step, 'wait');
  assert.strictEqual(sb.chainedLandStep({ parent, parentVerdict: { state: 'green' } }).step, 'wait');
  assert.strictEqual(sb.chainedLandStep({ parent }).step, 'wait', 'an unread verdict waits — a pause clears itself');
  assert.strictEqual(sb.chainedLandStep({ parent, parentVerdict: { state: 'red', why: 'x' } }).step, 'decline');
  assert.strictEqual(sb.chainedLandStep({ parent: null }).step, 'decline');
  assert.strictEqual(sb.chainedLandStep({ parent: { ...parent, rooted: false, why: 'gone' } }).step, 'decline');
});

test('laneHold: a rooted chained batch holds the lane even though its base is not trunk\'s tip', () => {
  const now = Date.parse('2099-01-01T00:00:00Z');
  const held = sb.laneHold({ trunkNow: T5, nowMs: now, batches: [
    { ref: 'ship-batch/aaaaaaa', base7: 'aaaaaaa', rooted: true, verdict: { state: 'green' }, settledAtMs: now - 20 * 60000 },
    { ref: 'ship-batch/bbbbbbb', base7: 'bbbbbbb', rooted: true, verdict: { state: 'pending', why: 'running' } },
  ] });
  assert.deepStrictEqual([held.held, held.ref], [true, 'ship-batch/bbbbbbb']);
  const orphan = sb.laneHold({ trunkNow: T5, nowMs: now, batches: [
    { ref: 'ship-batch/bbbbbbb', base7: 'bbbbbbb', rooted: false, verdict: { state: 'pending', why: 'running' } },
  ] });
  assert.strictEqual(orphan.held, false);
});

test('foreignBatchStep (#742): a batch whose combined run never started is cleared past the grace from its build', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const none = sb.combinedVerdict([]);
  assert.strictEqual(none.state, 'none');
  const ago = (s) => now - s * 1000;
  const old = sb.foreignBatchStep(none, { builtAtMs: ago(sb.LANE_GRACE_SEC + 60), nowMs: now });
  assert.strictEqual(old.step, 'clear');
  assert.strictEqual(old.reason, 'never-started');
  assert.match(old.why, /no combined run 16m after it was built .*abandoned/);
  assert.strictEqual(sb.foreignBatchStep(none, { builtAtMs: ago(sb.LANE_GRACE_SEC), nowMs: now }).step, 'clear', 'the boundary releases, as laneHold does');
  const fresh = sb.foreignBatchStep(none, { builtAtMs: ago(sb.LANE_GRACE_SEC - 1), nowMs: now });
  assert.strictEqual(fresh.step, 'wait');
  assert.match(fresh.why, /has not appeared yet/);
  assert.strictEqual(sb.foreignBatchStep(none, { builtAtMs: ago(120), nowMs: now, graceSec: 60 }).step, 'clear', 'graceSec is honoured');
  // an unreadable build time (or clock) never clears: only a provably abandoned ref is deleted
  assert.strictEqual(sb.foreignBatchStep(none, { builtAtMs: null, nowMs: now }).step, 'wait');
  assert.strictEqual(sb.foreignBatchStep(none, { builtAtMs: ago(9999), nowMs: null }).step, 'wait');
  // the build time ages only a run-less batch: a pending one stays in flight, an unreadable list too
  assert.strictEqual(sb.foreignBatchStep({ state: 'pending' }, { builtAtMs: ago(9999), nowMs: now }).step, 'wait');
  assert.strictEqual(sb.foreignBatchStep(sb.combinedVerdict(null), { builtAtMs: ago(9999), nowMs: now }).step, 'wait');
});

test('batchPushArgs / batchDeleteArgs (#742): every batch-ref write is leased on what was read', () => {
  assert.deepStrictEqual(sb.batchPushArgs({ remote: 'origin', head: 'abc', ref: 'ship-batch/1234567' }),
    ['push', '--force-with-lease=refs/heads/ship-batch/1234567:', 'origin', 'abc:refs/heads/ship-batch/1234567'], 'no expect = create-only');
  assert.deepStrictEqual(sb.batchPushArgs({ remote: 'origin', head: 'abc', ref: 'refs/heads/ship-batch/1234567', expect: 'def' }),
    ['push', '--force-with-lease=refs/heads/ship-batch/1234567:def', 'origin', 'abc:refs/heads/ship-batch/1234567']);
  assert.deepStrictEqual(sb.batchDeleteArgs({ remote: 'o', ref: 'ship-batch/1234567', expect: 'def' }),
    ['push', '--force-with-lease=refs/heads/ship-batch/1234567:def', 'o', '--delete', 'ship-batch/1234567']);
  assert.throws(() => sb.batchDeleteArgs({ remote: 'o', ref: 'ship-batch/1234567' }), /leased on the sha/);
  assert.ok(!sb.batchPushArgs({ remote: 'o', head: 'a', ref: 'ship-batch/1234567' }).includes('--force'), 'never a bare --force');
});

test('pushRefusal (#742): a refused push is a lost turn only when the ref now holds another head', () => {
  assert.strictEqual(sb.pushRefusal({ remoteSha: 'bbb', head: 'aaa' }), 'turn-lost');
  assert.strictEqual(sb.pushRefusal({ remoteSha: '', head: 'aaa' }), 'refused', 'absent: the refusal was something else');
  assert.strictEqual(sb.pushRefusal({ remoteSha: 'aaa\n', head: 'aaa' }), 'refused', 'our own head: not a lost turn');
  assert.strictEqual(sb.pushRefusal({ remoteSha: null, head: 'aaa' }), 'refused');
});

test('batchPushArgs (#742): two landers pushing the same batch ref at once — exactly one gets the turn', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync, spawn } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-batch-turn-'));
  try {
    const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const origin = path.join(root, 'o.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    const clone = (name) => {
      const d = path.join(root, name);
      execFileSync('git', ['init', '-q', '-b', 'main', d]);
      g(d, 'config', 'user.email', 't@example.invalid'); g(d, 'config', 'user.name', name);
      g(d, 'config', 'core.hooksPath', path.join(root, '.nohooks'));
      g(d, 'remote', 'add', 'origin', origin);
      return d;
    };
    const a = clone('a');
    g(a, 'commit', '-q', '--allow-empty', '-m', 'base');
    g(a, 'push', '-q', 'origin', 'main');
    const b = clone('b');
    g(b, 'fetch', '-q', 'origin');
    g(b, 'reset', '-q', '--hard', 'origin/main');
    const ref = sb.batchRefName(g(a, 'rev-parse', 'HEAD'));
    g(a, 'commit', '-q', '--allow-empty', '-m', 'lander A');
    g(b, 'commit', '-q', '--allow-empty', '-m', 'lander B');
    const heads = { a: g(a, 'rev-parse', 'HEAD'), b: g(b, 'rev-parse', 'HEAD') };
    const push = (cwd, head) => new Promise((resolve) => {
      const p = spawn('git', sb.batchPushArgs({ remote: 'origin', head, ref }), { cwd, stdio: 'ignore' });
      p.on('close', (code) => resolve(code));
    });
    const codes = await Promise.all([push(a, heads.a), push(b, heads.b)]);
    assert.strictEqual(codes.filter((c) => c === 0).length, 1, `exactly one push wins (exit codes ${codes})`);
    const onRemote = execFileSync('git', ['rev-parse', `refs/heads/${ref}`], { cwd: origin, encoding: 'utf8' }).trim();
    const winner = codes[0] === 0 ? 'a' : 'b';
    const loser = winner === 'a' ? 'b' : 'a';
    assert.strictEqual(onRemote, heads[winner], 'the remote holds the winner\'s head, untouched by the loser');
    assert.strictEqual(sb.pushRefusal({ remoteSha: onRemote, head: heads[loser] }), 'turn-lost', 'the loser reads it as a lost turn');
    // the winner may replace its own ref (a split) while it still holds the head it read …
    g(a, 'commit', '-q', '--allow-empty', '-m', 'split');
    const split = g(a, 'rev-parse', 'HEAD');
    const stale = heads[loser];
    assert.throws(() => g(a, ...sb.batchPushArgs({ remote: 'origin', head: split, ref, expect: stale })), 'a lease on a head the remote does not hold is refused');
    assert.throws(() => g(a, ...sb.batchDeleteArgs({ remote: 'origin', ref, expect: stale })), 'so is a delete');
    g(a, ...sb.batchDeleteArgs({ remote: 'origin', ref, expect: onRemote }));
    assert.throws(() => execFileSync('git', ['rev-parse', '--verify', '-q', `refs/heads/${ref}`], { cwd: origin, stdio: 'ignore' }), 'deleted under the right lease');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
