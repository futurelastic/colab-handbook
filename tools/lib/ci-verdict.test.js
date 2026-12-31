'use strict';
/**
 * Tests for tools/lib/ci-verdict.js — the shared "is this non-completed run merely slow, or
 * structurally WEDGED" verdict (#155). Pure, so no git/gh fixture is needed: the run shape is
 * handed in directly, exactly as `classifyCiRun` (tools/colab) constructs it after a real
 * `ghRunForSha`/`ghRunJobs` read.
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 */

const test = require('node:test');
const assert = require('node:assert');
const v = require('./ci-verdict.js');

test('a completed run is never wedged, whatever its conclusion — that state is handled elsewhere', () => {
  const r = v.wedgedVerdict({ status: 'completed', conclusion: 'failure', jobCount: 0, createdAt: '2020-01-01T00:00:00Z' });
  assert.strictEqual(r.wedged, false);
  assert.strictEqual(r.reason, null);
});

test('status "none" (no run at all) is never wedged — a different, already-HUMAN_GATED case', () => {
  const r = v.wedgedVerdict({ status: 'none', conclusion: null, jobCount: null, createdAt: null });
  assert.strictEqual(r.wedged, false);
});

test('an ORDINARY still-running run (non-empty jobs, fresh) is not wedged — SELF_CLEARING stays SELF_CLEARING', () => {
  const r = v.wedgedVerdict({
    status: 'queued', conclusion: null, jobCount: 2,
    createdAt: new Date(Date.now() - 5 * 60000).toISOString(), // 5 minutes old
  });
  assert.strictEqual(r.wedged, false);
});

test('#155 exactly: queued, ZERO jobs, unmoving for hours — wedged on the PRIMARY signal alone', () => {
  const r = v.wedgedVerdict({
    status: 'queued', conclusion: null, jobCount: 0,
    createdAt: new Date(Date.now() - 30 * 60000).toISOString(), // only 30 min old — age alone would not trigger
  });
  assert.strictEqual(r.wedged, true);
  assert.match(r.reason, /zero jobs/);
});

test('#171: zero jobs does NOT wedge on a run created moments ago — inside the age floor, jobs may simply not have materialized yet', () => {
  const r = v.wedgedVerdict({ status: 'in_progress', conclusion: null, jobCount: 0, createdAt: new Date().toISOString() });
  assert.strictEqual(r.wedged, false);
  assert.strictEqual(r.reason, null);
});

test('#171: zero jobs wedges once past the age floor', () => {
  const past = new Date(Date.now() - (v.ZERO_JOBS_AGE_FLOOR_MINUTES + 1) * 60000).toISOString();
  const r = v.wedgedVerdict({ status: 'in_progress', conclusion: null, jobCount: 0, createdAt: past });
  assert.strictEqual(r.wedged, true);
  assert.match(r.reason, /zero jobs/);
});

test('#171: zero jobs with no createdAt (age unknown) does not wedge — a missing signal never manufactures a positive', () => {
  const r1 = v.wedgedVerdict({ status: 'in_progress', conclusion: null, jobCount: 0, createdAt: null });
  assert.strictEqual(r1.wedged, false);
  const r2 = v.wedgedVerdict({ status: 'in_progress', conclusion: null, jobCount: 0, createdAt: 'not-a-date' });
  assert.strictEqual(r2.wedged, false);
});

test('the age backstop (signal A) catches a run whose jobs are non-empty but frozen — jobCount cannot see this', () => {
  const old = new Date(Date.now() - (v.WEDGE_AGE_HOURS + 1) * 3600000).toISOString();
  const r = v.wedgedVerdict({ status: 'in_progress', conclusion: null, jobCount: 3, createdAt: old });
  assert.strictEqual(r.wedged, true);
  assert.match(r.reason, /backstop/);
});

test('just under the age backstop, with non-empty jobs, is NOT wedged — the threshold is a floor, not a suggestion', () => {
  const almost = new Date(Date.now() - (v.WEDGE_AGE_HOURS - 0.1) * 3600000).toISOString();
  const r = v.wedgedVerdict({ status: 'in_progress', conclusion: null, jobCount: 1, createdAt: almost });
  assert.strictEqual(r.wedged, false);
});

test('jobCount null (not measured) falls back to the age backstop alone — never misread as zero', () => {
  const fresh = v.wedgedVerdict({ status: 'queued', conclusion: null, jobCount: null, createdAt: new Date().toISOString() });
  assert.strictEqual(fresh.wedged, false);

  const old = new Date(Date.now() - (v.WEDGE_AGE_HOURS + 1) * 3600000).toISOString();
  const stale = v.wedgedVerdict({ status: 'queued', conclusion: null, jobCount: null, createdAt: old });
  assert.strictEqual(stale.wedged, true);
});

test('createdAt null/unparseable with jobCount non-zero — cannot age-check, so not wedged (no false positive from a missing signal)', () => {
  const r1 = v.wedgedVerdict({ status: 'queued', conclusion: null, jobCount: 2, createdAt: null });
  assert.strictEqual(r1.wedged, false);
  const r2 = v.wedgedVerdict({ status: 'queued', conclusion: null, jobCount: 2, createdAt: 'not-a-date' });
  assert.strictEqual(r2.wedged, false);
});

test('nowMs is injectable for deterministic tests, independent of Date.now()', () => {
  const created = '2026-01-01T00:00:00Z';
  const justUnder = Date.parse(created) + (v.WEDGE_AGE_HOURS - 0.5) * 3600000;
  const justOver = Date.parse(created) + (v.WEDGE_AGE_HOURS + 0.5) * 3600000;
  assert.strictEqual(v.wedgedVerdict({ status: 'queued', jobCount: 1, createdAt: created }, { nowMs: justUnder }).wedged, false);
  assert.strictEqual(v.wedgedVerdict({ status: 'queued', jobCount: 1, createdAt: created }, { nowMs: justOver }).wedged, true);
});

test('a null run is not wedged — degrade, never throw', () => {
  assert.deepStrictEqual(v.wedgedVerdict(null), { wedged: false, reason: null, shape: null });
});

// --- #650: every job completed, the forge never concluded the run -------------------------------

// The measured shape, in ghRunJobs's own field names: the gate succeeded, two suites were skipped by
// it — their check runs written ~6 minutes late, so started_at is LATER than completed_at — and the
// duration job succeeded. The run itself stays in_progress.
const T0 = Date.parse('2026-10-20T10:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const STUCK_JOBS = [
  { name: 'gate', status: 'completed', conclusion: 'success', startedAt: at(0), completedAt: at(1) },
  { name: 'suite (a)', status: 'completed', conclusion: 'skipped', startedAt: at(7), completedAt: at(6.5) },
  { name: 'suite (b)', status: 'completed', conclusion: 'skipped', startedAt: at(7), completedAt: at(6.5) },
  { name: 'duration', status: 'completed', conclusion: 'success', startedAt: at(1), completedAt: at(2) },
];
const stuckRun = (jobs = STUCK_JOBS) => ({ status: 'in_progress', conclusion: null, createdAt: at(-1), jobCount: jobs.length, jobs });

test('#650 the measured shape — every job completed, run in_progress — past the floor reads WEDGED, shape unconcluded', () => {
  const r = v.wedgedVerdict(stuckRun(), { nowMs: T0 + 40 * 60000 });
  assert.strictEqual(r.wedged, true);
  assert.strictEqual(r.shape, 'unconcluded');
  assert.deepStrictEqual(r.failed, []);
  assert.match(r.reason, /every job completed \(2 skipped, 2 success\)/);
  assert.match(r.reason, /forge never concluded/);
  // 40m after start, 33m after the newest timestamp (the skipped jobs' late started_at, not completed_at)
  assert.match(r.reason, / 33m ago/);
});

test('#650 inside the floor it is still an ordinary run finishing up — not wedged', () => {
  const nowMs = Date.parse(at(7)) + (v.UNCONCLUDED_FLOOR_MINUTES - 1) * 60000;
  assert.deepStrictEqual(v.wedgedVerdict(stuckRun(), { nowMs }), { wedged: false, reason: null, shape: null });
});

test('#650 checked before the age backstop — an hours-old stuck run names the forge, not "status=in_progress for Nh"', () => {
  const r = v.wedgedVerdict(stuckRun(), { nowMs: T0 + 8 * 3600000 });
  assert.strictEqual(r.shape, 'unconcluded');
});

test('#650 one job still running is #155\'s frozen-job shape, not this one — only the age backstop can fire', () => {
  const jobs = STUCK_JOBS.map((j, i) => (i === 3 ? { ...j, status: 'in_progress', conclusion: null, completedAt: null } : j));
  assert.strictEqual(v.wedgedVerdict(stuckRun(jobs), { nowMs: T0 + 40 * 60000 }).wedged, false);
  assert.strictEqual(v.wedgedVerdict(stuckRun(jobs), { nowMs: T0 + 7 * 3600000 }).shape, 'age');
});

test('#650 a missing signal never manufactures the shape: jobs unread, or a job with no timestamp', () => {
  const late = { nowMs: T0 + 40 * 60000 };
  assert.strictEqual(v.wedgedVerdict({ ...stuckRun(), jobs: null }, late).wedged, false);
  assert.strictEqual(v.wedgedVerdict({ ...stuckRun(), jobs: undefined }, late).wedged, false);
  const blind = STUCK_JOBS.map((j, i) => (i === 0 ? { ...j, startedAt: null, completedAt: 'not-a-date' } : j));
  assert.strictEqual(v.wedgedVerdict(stuckRun(blind), late).wedged, false);
});

test('#650 zero jobs stays #155\'s zero-jobs shape', () => {
  const r = v.wedgedVerdict({ status: 'queued', createdAt: at(0), jobCount: 0, jobs: [] }, { nowMs: T0 + 40 * 60000 });
  assert.strictEqual(r.shape, 'zero-jobs');
});

test('#650 a job that concluded red is named — the run is red in substance', () => {
  const jobs = STUCK_JOBS.map((j, i) => (i === 0 ? { ...j, conclusion: 'failure' } : j));
  const r = v.wedgedVerdict(stuckRun(jobs), { nowMs: T0 + 40 * 60000 });
  assert.strictEqual(r.shape, 'unconcluded');
  assert.deepStrictEqual(r.failed, ['gate (failure)']);
  assert.match(v.wedgeExit(r), /red in substance — gate \(failure\)/);
});

test('#650 wedgeExit: the forge-stuck shape names what works and what the forge refuses; #155\'s shapes keep their words', () => {
  const e = v.wedgeExit(v.wedgedVerdict(stuckRun(), { nowMs: T0 + 40 * 60000 }));
  assert.match(e, /colab trunk-ci --fresh/);
  assert.match(e, /colab ci-grant <issue> --branch <branch>/);
  assert.match(e, /409 "not in progress"/);
  assert.match(e, /403 "already running"/);
  assert.match(e, /workflow_dispatch at this sha/);
  assert.doesNotMatch(e, /a human must look, not retry/);
  assert.strictEqual(v.wedgeExit({ wedged: true, shape: 'zero-jobs' }), 'a human must look, not retry');
  assert.strictEqual(v.wedgeExit({ wedged: true, shape: 'age' }), 'a human must look, not retry');
});

// --- #705: a pending run queued behind its own concurrency group is waiting, not wedged --------

const Q0 = Date.parse('2026-11-10T07:00:00Z');
const qAt = (min) => new Date(Q0 + min * 60000).toISOString();
// The measured shape: the trunk run is `pending`, zero jobs, 15 minutes old; the previous trunk run of
// the same workflow (older sha) is `in_progress` with jobs running.
const QUEUED = { status: 'pending', conclusion: null, databaseId: 200, createdAt: qAt(0), jobCount: 0, jobs: [] };
const HOLDER = { databaseId: 199, status: 'in_progress', createdAt: qAt(-20), headSha: 'a'.repeat(40) };
const qNow = { nowMs: Q0 + 15 * 60000 };

test('#705 concurrencyBlocker: an older in-progress run of the workflow on the ref is the blocker', () => {
  assert.deepStrictEqual(v.concurrencyBlocker(QUEUED, [HOLDER]), { databaseId: 199, createdAt: HOLDER.createdAt, headSha: HOLDER.headSha });
});

test('#705 concurrencyBlocker: nothing older in progress → null (the run itself, a newer run, an unread list)', () => {
  assert.strictEqual(v.concurrencyBlocker(QUEUED, []), null);
  assert.strictEqual(v.concurrencyBlocker(QUEUED, null), null, 'an unread list never manufactures a blocker');
  assert.strictEqual(v.concurrencyBlocker(QUEUED, [{ ...QUEUED, status: 'in_progress' }]), null, 'never its own row');
  assert.strictEqual(v.concurrencyBlocker(QUEUED, [{ ...HOLDER, databaseId: 201, createdAt: qAt(5) }]), null, 'a newer run does not hold it');
  assert.strictEqual(v.concurrencyBlocker(QUEUED, [{ ...HOLDER, status: 'queued' }]), null, 'only an in-progress run holds the group');
});

test('#705 concurrencyBlocker: only a pending run is ever held by its group — a queued zero-jobs run is the runner wait', () => {
  assert.strictEqual(v.concurrencyBlocker({ ...QUEUED, status: 'queued' }, [HOLDER]), null);
});

test('#705 concurrencyBlocker: unordered by time, the lower run id is the older; no order at all → no blocker', () => {
  const r = { ...QUEUED, createdAt: null };
  assert.strictEqual(v.concurrencyBlocker(r, [{ ...HOLDER, createdAt: null }]).databaseId, 199);
  assert.strictEqual(v.concurrencyBlocker({ ...r, databaseId: null }, [{ ...HOLDER, createdAt: null }]), null);
});

test('#705 the issue\'s shape: pending, zero jobs, 15 min, an older run in progress → NOT wedged, names the run it waits on', () => {
  const r = v.wedgedVerdict({ ...QUEUED, queuedBehind: v.concurrencyBlocker(QUEUED, [HOLDER]) }, qNow);
  assert.strictEqual(r.wedged, false);
  assert.strictEqual(r.shape, null);
  assert.strictEqual(r.queuedBehind.databaseId, 199);
});

test('#705 the same run with no older run in progress is still #155\'s zero-jobs wedge', () => {
  const r = v.wedgedVerdict({ ...QUEUED, queuedBehind: v.concurrencyBlocker(QUEUED, []) }, qNow);
  assert.strictEqual(r.wedged, true);
  assert.strictEqual(r.shape, 'zero-jobs');
  assert.strictEqual(v.wedgeExit(r), 'a human must look, not retry');
});

test('#705 a queued (not pending) zero-jobs run handed a blocker still wedges — the queue signal is pending-only', () => {
  const r = v.wedgedVerdict({ ...QUEUED, status: 'queued', queuedBehind: { databaseId: 199 } }, qNow);
  assert.strictEqual(r.shape, 'zero-jobs');
});

test('#705 the wait is bounded: queued behind a run past the age backstop → WEDGED (age), naming the holder', () => {
  const r = v.wedgedVerdict({ ...QUEUED, queuedBehind: { databaseId: 199 } }, { nowMs: Q0 + 7 * 3600000 });
  assert.strictEqual(r.wedged, true);
  assert.strictEqual(r.shape, 'age');
  assert.match(r.reason, /queued behind run 199/);
  const m = v.wedgedVerdict({ ...QUEUED, queuedBehind: { databaseId: 199 } }, { nowMs: Q0 + 40 * 60000, wedgeAgeSec: 30 * 60 });
  assert.strictEqual(m.shape, 'age', 'the repo-measured backstop (#559) bounds it too');
});

// --- #837: the queue is ordered by each run's CURRENT attempt, as the age is (#833) -----------

// The measured shape: run 100 first ran 13h ago and was re-run 5 minutes ago; it waits behind run
// 200, which started before the re-run but was created after run 100 was.
const N0 = Date.parse('2026-12-24T12:00:00Z');
const before = (min) => new Date(N0 - min * 60000).toISOString();
const nNow = { nowMs: N0 };
const RERUN = { status: 'pending', conclusion: null, databaseId: 100, createdAt: before(780), startedAt: before(5), jobCount: 0, jobs: [] };
const AHEAD = { databaseId: 200, status: 'in_progress', createdAt: before(8), startedAt: before(8), headSha: 'c'.repeat(40) };

test('#837 a re-run queued behind a run created after its first attempt: that run is the blocker, not wedged', () => {
  const b = v.concurrencyBlocker(RERUN, [AHEAD]);
  assert.strictEqual(b && b.databaseId, 200);
  const r = v.wedgedVerdict({ ...RERUN, queuedBehind: b }, nNow);
  assert.deepStrictEqual([r.wedged, r.shape, r.queuedBehind.databaseId], [false, null, 200]);
});

test('#837 a run that started after the pending attempt is not a blocker — new, or itself a later re-run', () => {
  const later = { ...AHEAD, createdAt: before(3), startedAt: before(3) };
  assert.strictEqual(v.concurrencyBlocker(RERUN, [later]), null);
  const laterRerun = { ...AHEAD, databaseId: 50, createdAt: before(900), startedAt: before(1) };
  assert.strictEqual(v.concurrencyBlocker(RERUN, [laterRerun]), null);
});

test('#837 several runs ahead: the one whose attempt started last is named', () => {
  const rerunAhead = { ...AHEAD, databaseId: 50, createdAt: before(900), startedAt: before(6) };
  assert.strictEqual(v.concurrencyBlocker(RERUN, [AHEAD, rerunAhead]).databaseId, 50);
});

test('#837 no usable startedAt — ordered by createdAt, as before (absent, null, unparseable, gh\'s zero time)', () => {
  for (const startedAt of [undefined, null, '', 'not-a-date', '0001-01-01T00:00:00Z']) {
    const run = { ...RERUN, startedAt };
    assert.strictEqual(v.concurrencyBlocker(run, [{ ...AHEAD, startedAt }]), null, `newer by createdAt, startedAt=${startedAt}`);
    const older = { ...AHEAD, createdAt: before(800), startedAt };
    assert.strictEqual(v.concurrencyBlocker(run, [older]).databaseId, 200, `older by createdAt, startedAt=${startedAt}`);
  }
});

// --- #413: emptyReadVerdict — the grace window for "no run yet" -------------------------------

test('#413 emptyReadVerdict: a sha committed minutes ago is fresh (a run may not exist yet)', () => {
  const now = Date.parse('2026-09-30T12:00:00Z');
  const r = v.emptyReadVerdict(now - 3 * 60000, { nowMs: now });
  assert.strictEqual(r.fresh, true);
  assert.strictEqual(Math.round(r.minutes), 3);
});

test('#413 emptyReadVerdict: past the grace window an empty read is not fresh', () => {
  const now = Date.parse('2026-09-30T12:00:00Z');
  assert.strictEqual(v.emptyReadVerdict(now - (v.EMPTY_READ_GRACE_MINUTES + 1) * 60000, { nowMs: now }).fresh, false);
});

test('#413 emptyReadVerdict: unknown age never manufactures a grace', () => {
  assert.deepStrictEqual(v.emptyReadVerdict(null), { fresh: false, minutes: null });
  assert.deepStrictEqual(v.emptyReadVerdict(NaN), { fresh: false, minutes: null });
});

// --- #833: a re-run keeps createdAt from the first attempt; the age is the current attempt's ---

const R0 = Date.parse('2026-12-24T12:00:00Z');
const ago = (min) => new Date(R0 - min * 60000).toISOString();
const judge = (run) => v.wedgedVerdict(run, { nowMs: R0 });

for (const status of ['queued', 'in_progress']) {
  test(`#833: ${status}, created 13h ago, started 1 minute ago — not wedged, whatever the job read says`, () => {
    for (const jobCount of [null, 0, 3]) {
      assert.strictEqual(judge({ status, createdAt: ago(13 * 60), startedAt: ago(1), jobCount }).wedged, false, `jobCount=${jobCount}`);
    }
  });
  test(`#833: ${status}, startedAt older than the backstop — wedged, as before`, () => {
    const r = judge({ status, createdAt: ago(20 * 60), startedAt: ago(7 * 60), jobCount: 3 });
    assert.deepStrictEqual([r.wedged, r.shape], [true, 'age']);
    assert.match(r.reason, /for 7\.0h/, 'the age named is the current attempt\'s');
  });
}

test('#833: no usable startedAt — aged from createdAt, as before (absent, null, unparseable, gh\'s zero time)', () => {
  for (const startedAt of [undefined, null, '', 'not-a-date', '0001-01-01T00:00:00Z']) {
    const old = judge({ status: 'queued', createdAt: ago(13 * 60), startedAt, jobCount: 3 });
    assert.deepStrictEqual([old.wedged, old.shape], [true, 'age'], `startedAt=${startedAt}`);
    assert.strictEqual(judge({ status: 'queued', createdAt: ago(1), startedAt, jobCount: 0 }).wedged, false, `startedAt=${startedAt}`);
  }
});

test('#833: startedAt alone ages the run; gh\'s zero time with no createdAt is no age at all', () => {
  assert.strictEqual(judge({ status: 'queued', createdAt: null, startedAt: ago(7 * 60), jobCount: 3 }).wedged, true);
  assert.strictEqual(judge({ status: 'queued', createdAt: null, startedAt: '0001-01-01T00:00:00Z', jobCount: 3 }).wedged, false);
});

test('#833: the zero-jobs floor counts from the re-run, then still fires', () => {
  const r = judge({ status: 'queued', createdAt: ago(13 * 60), startedAt: ago(3), jobCount: 0 });
  assert.deepStrictEqual([r.wedged, r.shape], [true, 'zero-jobs']);
});

test('#833: a re-run queued behind its concurrency group is bounded by its own age', () => {
  const queuedBehind = { databaseId: 199 };
  const run = { status: 'pending', createdAt: ago(13 * 60), startedAt: ago(1), jobCount: 0, queuedBehind };
  assert.deepStrictEqual(judge(run), { wedged: false, reason: null, shape: null, queuedBehind });
  assert.strictEqual(judge({ ...run, startedAt: ago(7 * 60) }).shape, 'age');
});

test('#833: the previous attempt\'s finished jobs do not make a fresh re-run read unconcluded', () => {
  const done = { name: 'a', status: 'completed', conclusion: 'success', startedAt: ago(13 * 60), completedAt: ago(13 * 60 - 1) };
  const run = { status: 'queued', createdAt: ago(13 * 60), jobCount: 1, jobs: [done] };
  assert.strictEqual(judge({ ...run, startedAt: ago(1) }).wedged, false);
  assert.strictEqual(judge({ ...run, startedAt: ago(20) }).shape, 'unconcluded', 'past the floor since the re-run, it is still named');
  assert.strictEqual(judge(run).shape, 'unconcluded', 'no startedAt: as before');
});
