'use strict';
/**
 * tools/lib/ship-batch.js — batch landing (#373): test up to N green candidates as ONE combined
 * head, then fast-forward trunk.
 *
 * Landing is serial by construction without this: every merge moves trunk, so the next candidate
 * pays a whole CI cycle for its post-sync re-run, and a queue of green work drains at one change
 * per trunk run. Every mature system that lands several changes per cycle tests the COMBINED state
 * before it becomes trunk (merge trains, merge queues, rollups) — none lands first and tests after.
 * So: trunk head + one squash commit per member, pushed to `ship-batch/<trunk-sha7>`, one combined
 * run, then a fast-forward only if trunk has not moved. Trunk only ever receives a state that
 * passed CI as a whole.
 *
 * Pure: facts in, decisions out — no git, no gh, no clock. `tools/colab`'s `cmdShipBatch` does the
 * I/O and asks this module every question whose answer is a rule. Same posture as ci-verdict.js.
 *
 * File-disjointness is a PRE-FILTER here (it lowers eviction odds), never the correctness gate:
 * semantic conflicts need no shared file. The combined run is the gate.
 */

const verifyRuns = require('./verify-runs');

// The SAFETY ceiling (#557): what any repo may declare, never what it gets. 3 until a red batch had
// a cheaper exit than N serial cycles; split-and-retry (nextStep's `split`) is that exit, so the
// ceiling is now 8 — the size from which bisection beats a serial fallback. A repo's own
// `ship-batch: <N>` is its ceiling; `ship-batch-steps` makes the size adapt below it.
const MAX_BATCH = 8;
const REF_PREFIX = 'ship-batch/';
// A concrete ref a `branches:` filter is tested against. Any 7-hex tail works: GitHub's filters see
// the literal ref name, and the question is only whether `ship-batch/**` (or a wider glob) admits it.
const PROBE_REF = `${REF_PREFIX}0000000`;
const TRAILER_KEY = 'Ship-Batch';

/**
 * `ship-batch:` from project.yml. Absent → 1 (serial, today's behaviour). An integer 1..MAX_BATCH → that
 * (a single-digit string reads the same). Anything else — 0, 4, 2.5, true, a word — FAILS CLOSED to
 * serial, with the reason: a malformed opt-in must never widen what ship does. The audit fails the
 * same values.
 */
function parseShipBatch(doc) {
  const has = !!doc && Object.prototype.hasOwnProperty.call(doc, 'ship-batch');
  if (!has || doc['ship-batch'] === null || doc['ship-batch'] === undefined) {
    return { n: 1, declared: false, valid: true, reason: 'ship-batch absent' };
  }
  const v = doc['ship-batch'];
  // A digit string is accepted too: the audit's flat reader keeps every scalar a string, and the two
  // readers must agree on what is valid — a value one accepts and the other refuses is drift.
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^[1-9][0-9]*$/.test(v.trim()) ? Number(v.trim()) : NaN);
  if (Number.isInteger(n) && n >= 1 && n <= MAX_BATCH) {
    return { n, declared: true, valid: true, reason: `ship-batch: ${n}` };
  }
  return { n: 1, declared: true, valid: false, reason: `ship-batch is ${JSON.stringify(v)}, expected an integer 1–${MAX_BATCH} (omit for serial)` };
}

const STEPS_KEY = 'ship-batch-steps';

/**
 * #557: `ship-batch-steps:` from project.yml — the sizes an ADAPTIVE batch walks through, smallest
 * first: grow one step after a green batch, shrink one after a red one. Written `2,4,8` (a YAML flow
 * list `[2, 4, 8]` reads the same). Strictly ascending whole numbers within 1..`ship-batch` — the
 * repo's own ceiling, which stays the largest a batch may ever be.
 *
 * Absent → `steps: null`: the size is fixed at `ship-batch`, today's behaviour exactly. The handbook
 * gives NO default steps — the repo chooses them from its own `colab batch-stats`. Anything malformed
 * FAILS CLOSED to `steps: null`, with the reason: the fixed size the repo already declared, never
 * wider. The audit and the CI templates' descriptor check fail the same values.
 */
function parseShipBatchSteps(doc) {
  const has = !!doc && Object.prototype.hasOwnProperty.call(doc, STEPS_KEY);
  if (!has || doc[STEPS_KEY] === null || doc[STEPS_KEY] === undefined) {
    return { steps: null, declared: false, valid: true, reason: `${STEPS_KEY} absent` };
  }
  const v = doc[STEPS_KEY];
  const n = parseShipBatch(doc).n;
  const bad = (why) => ({ steps: null, declared: true, valid: false, reason: `${STEPS_KEY} is ${JSON.stringify(v)}, ${why} (omit for a fixed size)` });
  let parts;
  if (Array.isArray(v)) parts = v.map((x) => String(x).trim());
  else if (typeof v === 'number') parts = [String(v)];
  else if (typeof v === 'string') parts = v.trim().replace(/^\[(.*)\]$/, '$1').split(',').map((x) => x.trim());
  else return bad('expected ascending whole numbers like 2,4,8');
  if (!parts.length || parts.some((x) => !/^[1-9][0-9]*$/.test(x))) return bad('expected ascending whole numbers like 2,4,8');
  const steps = parts.map(Number);
  if (steps.some((x, i) => i > 0 && x <= steps[i - 1])) return bad('expected strictly ascending sizes like 2,4,8');
  if (steps[steps.length - 1] > n) return bad(`expected every size within ship-batch: ${n}, the repo's own ceiling`);
  return { steps, declared: true, valid: true, reason: `${STEPS_KEY}: ${steps.join(',')}` };
}

/**
 * #557: the trailer every batch head carries where steps are declared — the size the build TARGETED
 * (not its fill), plus ` red` when the build is a split half of a red batch:
 *
 *   Ship-Batch-Size: <s>        built at step s
 *   Ship-Batch-Size: <s> red    a split half; its parent batch, built at step s, went red
 *
 * It reaches trunk with a landed batch, so the next build reads the lane's last outcome from trunk
 * alone — no batch state in ~/.colab, the same posture as memberTrailer.
 */
const SIZE_TRAILER_KEY = 'Ship-Batch-Size';

function sizeTrailer({ size, red = false }) {
  return `${SIZE_TRAILER_KEY}: ${size}${red ? ' red' : ''}`;
}

/** The LAST `Ship-Batch-Size:` trailer across commit messages → `{ size, red }`, else null. */
function parseSizeTrailer(messages) {
  let out = null;
  for (const msg of messages || []) {
    for (const line of String(msg || '').split('\n')) {
      const m = new RegExp(`^${SIZE_TRAILER_KEY}:\\s+([1-9][0-9]*)(\\s+red)?\\s*$`).exec(line.trim());
      if (m) out = { size: Number(m[1]), red: !!m[2] };
    }
  }
  return out;
}

/**
 * #557: the size the NEXT batch is built at.
 *   steps null (absent or malformed) → n, fixed — today's behaviour
 *   no trailer on trunk yet          → the smallest step: a lane starts small and earns its width
 *   last landed batch green          → the smallest step ABOVE its size (the largest step if none)
 *   last landed batch a red's half   → the largest step BELOW its parent's size (the smallest if none)
 * Never above n: parseShipBatchSteps already refuses a step above it.
 */
function adaptiveSize({ n, steps, last }) {
  if (!Array.isArray(steps) || !steps.length) return n;
  if (!last || !Number.isFinite(last.size)) return steps[0];
  if (last.red) {
    const below = steps.filter((s) => s < last.size);
    return below.length ? below[below.length - 1] : steps[0];
  }
  const above = steps.filter((s) => s > last.size);
  return above.length ? above[0] : steps[steps.length - 1];
}

/**
 * #557: split a red batch — the members (batch order) that form the FIRST half, tested next on the
 * same base; the rest wait for the next batch. Sequential halves keep one batch per base, so the lane
 * hold, the foreign-batch rule and the rebuild rule all hold unchanged; worst case for one culprit is
 * about 2·log2(k)+1 cycles against 1+k for the serial fallback it replaces.
 */
function splitHalves(members) {
  const list = Array.isArray(members) ? members : [];
  const cut = Math.ceil(list.length / 2);
  return { first: list.slice(0, cut), held: list.slice(cut) };
}

const WAIT_KEY = 'ship-batch-wait';
const WAIT_UNITS = { s: 1, m: 60, h: 3600 };

/**
 * #555: `ship-batch-wait:` from project.yml — how long a LONE ready candidate waits for a partner
 * before it lands alone (as a batch of one, #562). A whole number plus a unit: `90s`, `6m`, `1h`. The unit is required, so a
 * bare `6` (seconds? minutes?) is refused, never guessed. `0s`/`0m` is valid and means no wait.
 *
 * Absent → `sec: 0`, today's behaviour exactly. The handbook gives NO default value and NO ceiling
 * (owner, 2026-10-07: "Should not set any hard code number") — the repo chooses, from its own
 * history. Anything malformed FAILS CLOSED to no wait, with the reason: a bad value must never delay
 * a landing. The audit and the CI templates' descriptor check fail the same values.
 */
function parseShipBatchWait(doc) {
  const has = !!doc && Object.prototype.hasOwnProperty.call(doc, WAIT_KEY);
  if (!has || doc[WAIT_KEY] === null || doc[WAIT_KEY] === undefined) {
    return { sec: 0, declared: false, valid: true, reason: `${WAIT_KEY} absent` };
  }
  const v = doc[WAIT_KEY];
  const m = typeof v === 'string' ? /^(\d+)([smh])$/.exec(v.trim()) : null;
  if (m) {
    const sec = Number(m[1]) * WAIT_UNITS[m[2]];
    if (Number.isSafeInteger(sec)) return { sec, declared: true, valid: true, reason: `${WAIT_KEY}: ${v.trim()}` };
  }
  return { sec: 0, declared: true, valid: false, reason: `${WAIT_KEY} is ${JSON.stringify(v)}, expected a whole number with a unit — 90s, 6m, 1h (omit for no wait)` };
}

/**
 * #555: does a batch call with ONE eligible member wait for a partner, or build now? (Past the window
 * it lands alone — through the batch path, as a batch of one, #562 — never serially.)
 * Facts in (all already read by the caller, after it has ruled out a pending trunk run and a batch
 * already in flight — the lane is otherwise idle by then):
 *   n             parseShipBatch(doc).n
 *   waitSec       parseShipBatchWait(doc).sec (0 = absent, zero, or malformed)
 *   eligibleCount members that passed their own gates
 *   readySinceMs  when the lone member became ready — its head CI's last update, else its head
 *                 commit's date; null = unreadable
 *   nowMs         the clock
 * Out: `{ wait: true, leftSec }` or `{ wait: false, reason }`. The window is counted from the member's
 * own ready time, not from this call, so the command stays stateless and re-entrant: every call
 * re-derives how much is left, on any machine, and the window can never restart.
 */
function partnerWait({ n, waitSec, eligibleCount, readySinceMs, nowMs }) {
  if (!(n > 1)) return { wait: false, reason: 'not-enabled' };
  if (!(waitSec > 0)) return { wait: false, reason: 'no-window' };
  if (eligibleCount !== 1) return { wait: false, reason: eligibleCount > 1 ? 'has-partner' : 'none-ready' };
  if (!Number.isFinite(readySinceMs) || !Number.isFinite(nowMs)) return { wait: false, reason: 'ready-time-unread' };
  const leftSec = Math.ceil(waitSec - Math.max(0, nowMs - readySinceMs) / 1000);
  if (leftSec <= 0) return { wait: false, reason: 'window-elapsed' };
  return { wait: true, leftSec };
}

/**
 * When did a member become ready? The newest `updatedAt` among its finished head runs (a run's last
 * update is its completion), else — no run, because none can arrive — its head commit's date.
 * Null when neither reads; the caller then does not wait.
 */
function readySince(rows, commitIso) {
  const done = (Array.isArray(rows) ? rows : []).filter((r) => r && r.status === 'completed')
    .map((r) => Date.parse(r.updatedAt || '')).filter(Number.isFinite);
  if (done.length) return Math.max(...done);
  const c = Date.parse(commitIso || '');
  return Number.isFinite(c) ? c : null;
}

function batchRefName(baseSha) {
  return `${REF_PREFIX}${String(baseSha || '').slice(0, 7)}`;
}

/**
 * #742: every write to a batch ref is LEASED on the value the caller read. The ref is the turn: two
 * landers at one base used to push it with `--force`, the second silently replacing the first, and
 * both then believed they held the turn. Now
 *   - a build pushes create-only (`expect` empty: the ref must not exist on the remote);
 *   - a split replaces its own ref only while the remote still holds the head it read (`expect` sha);
 *   - a delete removes only the head it read, so a ref another lander rebuilt in between survives.
 * git checks the lease against the advertised value and the remote re-checks the old value on update,
 * so of two concurrent pushes exactly one wins. A refusal is classified by re-reading the remote,
 * never by git's wording (a racer seen late is `remote rejected`, not `stale info`).
 */
const bareRef = (ref) => String(ref || '').replace(/^refs\/heads\//, '');
const leaseArg = (ref, expect) => `--force-with-lease=refs/heads/${bareRef(ref)}:${expect || ''}`;

/** `git push` argv putting `head` on batch `ref`, leased on `expect` ('' or null = create-only). Pure. */
function batchPushArgs({ remote, head, ref, expect = null }) {
  return ['push', leaseArg(ref, expect), remote, `${head}:refs/heads/${bareRef(ref)}`];
}

/** `git push` argv deleting batch `ref` only while it still points at `expect` (a sha). Pure. */
function batchDeleteArgs({ remote, ref, expect }) {
  if (!expect) throw new Error('batchDeleteArgs: a delete is leased on the sha that was read — none given');
  return ['push', leaseArg(ref, expect), remote, '--delete', bareRef(ref)];
}

/**
 * #742: a leased push of batch `ref` was refused. Did another lander take the turn? `remoteSha` is the
 * ref on the remote re-read after the refusal ('' when absent), `head` what we pushed.
 *   'turn-lost'  the ref now holds someone else's head — wait for it (exit 3), never an error;
 *   'refused'    anything else (no access, a hook, a network failure) — today's refusal.
 */
function pushRefusal({ remoteSha, head }) {
  const r = String(remoteSha || '').trim();
  return r && r !== String(head || '').trim() ? 'turn-lost' : 'refused';
}

/** `ship-batch/<hex7>` (with or without `refs/heads/`) → `{ ref, base7 }`, else null. */
function parseBatchRef(ref) {
  const m = /^(?:refs\/heads\/)?(ship-batch\/([0-9a-f]{7}))$/.exec(String(ref || ''));
  return m ? { ref: m[1], base7: m[2] } : null;
}

/**
 * The trailer each batch commit carries. It is what lets a LATER `colab ship --batch` call rebuild
 * the member list from the ref alone — no batch state is kept in ~/.colab. It names a branch (already
 * pushed, so already public) and a sha, never a host.
 */
function memberTrailer({ ref, branch, sha }) {
  return `${TRAILER_KEY}: ${ref} ${branch}@${sha}`;
}

/**
 * #864: the issues the `--batch` call ASKED this member to reference (`<branch>#refs=…`), on its own
 * line beside memberTrailer so an older CLI still reads the member. The commit's own `Refs #N` lines
 * cannot answer it — a tracking label writes those too — and a later call must compare what was
 * asked before it lands a staged commit.
 */
const REFS_TRAILER_KEY = 'Ship-Batch-Refs';

function refsTrailer({ ref, branch, refs }) {
  return `${REFS_TRAILER_KEY}: ${ref} ${branch} ${refs.join('+')}`;
}

/** Two asked-refs lists name the same issues (absent = none). */
function sameRefs(a, b) {
  const key = (list) => [...new Set((list || []).map(Number))].sort((x, y) => x - y).join('+');
  return key(a) === key(b);
}

/**
 * Every `Ship-Batch:` trailer across commit messages, in order → [{ ref, branch, sha[, refs] }] —
 * `refs` only where the same message carries that member's `Ship-Batch-Refs:` line (#864).
 */
function parseMemberTrailers(messages) {
  const out = [];
  for (const msg of messages || []) {
    const lines = String(msg || '').split('\n').map((l) => l.trim());
    const asked = new Map();
    for (const line of lines) {
      const r = new RegExp(`^${REFS_TRAILER_KEY}:\\s+(\\S+)\\s+(\\S+)\\s+(\\d+(?:\\+\\d+)*)$`).exec(line);
      if (r) asked.set(`${r[1]} ${r[2]}`, r[3].split('+').map(Number));
    }
    for (const line of lines) {
      const m = new RegExp(`^${TRAILER_KEY}:\\s+(\\S+)\\s+(\\S+)@([0-9a-f]{7,40})\\s*$`).exec(line);
      if (!m) continue;
      const refs = asked.get(`${m[1]} ${m[2]}`);
      out.push({ ref: m[1], branch: m[2], sha: m[3], ...(refs ? { refs } : {}) });
    }
  }
  return out;
}

/**
 * #554: a member dropped at build used to leave no trace in git — only a `✗ <member>: …` line on
 * one terminal — so eviction rate could not be measured. The batch head now records each drop:
 *
 *   Ship-Batch-Dropped: <ref> <branch>@<sha> <class>
 *
 * appended to the LAST built member's message (the head commit), so it reaches trunk with a landed
 * batch and rides the head commit's message of a combined run that went red. `class` is one token
 * from DROP_CLASSES; the human reason stays on the terminal. A branch (already pushed, so already
 * public) and a sha, never a host — the same rule as memberTrailer.
 */
const DROP_TRAILER_KEY = 'Ship-Batch-Dropped';
const DROP_CLASSES = ['conflict', 'generated-no-hook', 'hook-failed', 'hook-markers', 'squash-failed', 'empty', 'message', 'commit-failed'];

function droppedTrailer({ ref, branch, sha, cls }) {
  const c = DROP_CLASSES.includes(cls) ? cls : 'other';
  return `${DROP_TRAILER_KEY}: ${ref} ${branch}@${String(sha || '').slice(0, 12)} ${c}`;
}

/** Every `Ship-Batch-Dropped:` trailer across commit messages → [{ ref, branch, sha, cls }]. */
function parseDroppedTrailers(messages) {
  const out = [];
  for (const msg of messages || []) {
    for (const line of String(msg || '').split('\n')) {
      const m = new RegExp(`^${DROP_TRAILER_KEY}:\\s+(\\S+)\\s+(\\S+)@([0-9a-f]{7,40})\\s+([a-z-]+)\\s*$`).exec(line.trim());
      if (m) out.push({ ref: m[1], branch: m[2], sha: m[3], cls: m[4] });
    }
  }
  return out;
}

/**
 * `msg` with `lines` appended to its final trailer block — never as a new paragraph, which would
 * split the block and hide the earlier trailers from `git interpret-trailers`. Lines already
 * present are not repeated (a rebuild re-composes the same message).
 */
function appendTrailers(msg, lines) {
  const body = String(msg || '').replace(/\s+$/, '');
  const add = (lines || []).filter((l) => l && !body.split('\n').includes(l));
  return add.length ? `${body}\n${add.join('\n')}\n` : `${body}\n`;
}

/**
 * A member's OWN head CI, read as a joining class (§4 Branch CI):
 *   green               every run at its head finished, all success
 *   none-cannot-arrive  no run, and no workflow fires on a push to that branch — nothing to wait for;
 *                       the combined run is the first CI the change sees, and it gates
 *   none-pending        no run yet, but one could still arrive → not joinable yet
 *   pending             a run is still in flight → not joinable yet
 *   red                 a run finished not-green → never joins; it goes back to its implementer
 * `summary` is git.summarizeRunsForCommit's shape (null = the read failed → pending, never green).
 *
 * #832: the CALLER must pass a summary already narrowed by the verifying policy
 * (`{ verifying: verifyingPolicy(repoAbs, branch) }`) — a run policy sets aside
 * (ship-ignore-workflows, or a workflow outside ship-gate-workflows) is not a red and must not
 * decide this class. `tools/colab`'s member selection reads it that way, the same as a single ship.
 */
function branchCiClass(summary, canArrive) {
  if (!summary) return 'pending';
  if (summary.status === 'none') return canArrive ? 'none-pending' : 'none-cannot-arrive';
  if (summary.status !== 'completed') return 'pending';
  return summary.conclusion === 'success' ? 'green' : 'red';
}

/**
 * Can this member join a batch? `report` is its own `colab ship --dry --json` body (the SAME gates
 * every serial ship meets — not a copy of them). Anything that makes the member special goes
 * serial, where the special path already lives:
 *   - evidence-close / pr-pending (the #350 pause) — not a squash;
 *   - a target that is not trunk (an integration line);
 *   - the docs-only autonomy door (#345) — it is judged per branch, re-measured after B0's sync;
 *   - a migration, ci-grant or ci-cure — each is a per-member human door, never a batch one;
 *   - an adopted branch.
 *
 * #875: a member editing .github/workflows/** does not change what grades a batch of ONE — the
 * combined head is trunk plus its one squash, the same content and workflows a serial sync gives —
 * so its own green head is enough to join (`ok: true, aloneOnly: true`). It is never a member of a
 * batch of several (selectMembers holds it out, naming it alone), and `chained` is refused: a
 * child built `--onto` it would be graded by workflows that have not reached trunk.
 *
 * #883: a refusal also says whether it is a **serial class** (`{ok: false, why}`: migration, core
 * path, docs-only door, adopted branch, grant/cure, another base, a hand-merge conflict with trunk —
 * the merge instruction is the right next step) or **not yet** (`{ok: false, why, notYet: true,
 * next}`: own run in flight, red at its own head, own preconditions failing such as trunk CI still
 * running — wait or fix what `next` names, then `colab ship --batch`). Only `staleBaseDetail` reads
 * `notYet`; who may join a batch, the verdict, its class and the exit code are unchanged.
 */
function memberEligibility(report, ciClass, { trunk, touchesWorkflows = false, chained = false } = {}) {
  const no = (why) => ({ ok: false, why });
  const notYet = (why, next) => ({ ok: false, why, notYet: true, next });
  if (!report) return notYet('its own ship precondition read failed', 're-run ship when its preconditions can be read');
  // Any migration refuses, granted or not, whichever role granted it (#401) — the grant is a
  // per-member door judged against ONE head, never a batch. Checked before `!report.ok` because an
  // ungranted migration fails the preconditions row, and the migration class is the one to name.
  if (report.migrationGrant) return no('it carries migrations (granted or not) — a per-member door, never a batch');
  if (!report.ok) {
    const failed = (report.checks || []).filter((c) => !c.ok).map((c) => c.name);
    const why = `its own ship preconditions fail (${failed.join(', ') || 'see colab ship --dry'})`;
    // #883: a conflict with trunk is a reason to merge trunk in (CONVENTIONS.md §4), not a wait.
    if (failed.includes('no hand-merge conflict')) return no(why);
    return notYet(why, 'fix what its preconditions name');
  }
  if (report.mode !== 'squash') return no(`completion path is ${report.mode}, not a squash`);
  if (report.target !== trunk) return no(`its base is "${report.target}", not ${trunk}`);
  if (!report.autonomyGate || report.autonomyGate.via !== 'auto-trunk') {
    return no('it lands through the docs-only door (#345), which is judged per branch');
  }
  if (report.ciGrant || report.ciCure) return no('trunk CI passes for it only through a grant/cure door — per member, never a batch');
  if (report.coreReview && (report.coreReview.verdict === 'pending' || report.coreReview.verdict === 'approved')) {
    return no('it touches a core path under review (#350)');
  }
  if ((report.checks || []).some((c) => /Colab-Adopted|adopted explicitly/.test(String(c.detail || '')))) {
    return no('it is an adopted branch');
  }
  if (touchesWorkflows && chained) {
    return no('it edits .github/workflows/** — it lands alone only, never on a chain (--onto) (#875)');
  }
  if (ciClass === 'green' || ciClass === 'none-cannot-arrive') {
    return touchesWorkflows
      ? { ok: true, aloneOnly: true, why: `own head CI: ${ciClass} — edits .github/workflows/** — lands alone only` }
      : { ok: true, why: `own head CI: ${ciClass}` };
  }
  if (ciClass === 'red') return notYet('red at its own head — it goes back to its implementer', 'fix the red at its own head first');
  return notYet(`its own head CI has not finished (${ciClass}) — not joinable yet`, 'wait for its own head CI run to finish');
}

/**
 * Pick up to `n` from eligible candidates `[{ branch, files: [] }]`, in the order given. File-disjoint
 * candidates are taken first; the rest fill any remaining slot in order. Only a pre-sort: a member
 * sharing a file is still admitted when a slot is free — the build's merge and the combined run decide.
 *
 * `opts.isGenerated(path)` (#387): a path the repo regenerates rather than authors is not an overlap —
 * the build regenerates it on the combined head, exactly as B0 does for one branch — so sharing only
 * such paths leaves two candidates disjoint.
 *
 * #875: a candidate marked `aloneOnly` (its branch edits .github/workflows/**) is a batch of ONE on
 * its own, never one of several — its workflow edit would grade the others before trunk sees it. So
 * when it is the only candidate it is selected; beside any other candidate it is held out in
 * `aloneHeld`, leaving the rest to build. `overflow` is still only the rest over the cap.
 */
function selectMembers(candidates, n, opts = {}) {
  const isGenerated = typeof opts.isGenerated === 'function' ? opts.isGenerated : () => false;
  const all = Array.isArray(candidates) ? candidates : [];
  const alone = all.filter((c) => c && c.aloneOnly);
  if (all.length === 1 && alone.length === 1) return { selected: [alone[0]], overflow: [], aloneHeld: [] };
  const list = all.filter((c) => !(c && c.aloneOnly));
  const selected = [];
  const used = new Set();
  const seen = new Set();
  for (const c of list) {
    if (selected.length >= n) break;
    const files = (c.files || []).filter((f) => !isGenerated(f));
    if (files.some((f) => used.has(f))) continue;
    selected.push(c); seen.add(c.branch);
    for (const f of files) used.add(f);
  }
  for (const c of list) {
    if (selected.length >= n) break;
    if (seen.has(c.branch)) continue;
    selected.push(c); seen.add(c.branch);
  }
  const overflow = list.filter((c) => !seen.has(c.branch));
  return { selected, overflow, aloneHeld: alone };
}

/**
 * Is the combined run wired at all? `fires` = the workflow files that fire on a push to PROBE_REF
 * (workflow-triggers.js answers that). None → the combined run can never arrive, and ship must say
 * so and go serial — never wait forever.
 */
function wiring(fires) {
  const list = Array.isArray(fires) ? fires : [];
  return { wired: list.length > 0, fires: list };
}

/**
 * #875: no check lost to a workflow edit. `trunkFires` and `headFires` are the workflow files that
 * fire on a push to a `ship-batch/**` ref at trunk's tip and at the combined head (`workflowsFiringAt`
 * answers both). A file that fires at trunk's tip must still fire at the combined head — an edit that
 * deletes it or its trigger removes a check the branch would otherwise pass. `added` names the files
 * only the edit brings (those must have a run of their own; the caller reads their workflow names).
 * Pure: sets in, decision out.
 */
function workflowEditGate({ trunkFires, headFires } = {}) {
  const trunk = [...new Set((Array.isArray(trunkFires) ? trunkFires : []).map(String))].sort();
  const head = new Set((Array.isArray(headFires) ? headFires : []).map(String));
  const missing = trunk.filter((f) => !head.has(f));
  const added = [...head].filter((f) => !trunk.includes(f)).sort();
  return { ok: missing.length === 0, missing, added };
}

/**
 * The combined run's verdict from every run row at the batch head (`{status, conclusion, attempt,
 * databaseId, workflowName}`). Same all-runs rule as summarizeRunsForCommit: any finished not-green
 * row (cancelled aside) makes it red; a named workflow with only cancelled rows makes it red (#629); any unfinished row keeps it pending; green needs every row finished and at
 * least one success. `attempt` is the highest run attempt seen — how many times it was re-run.
 * Unlike summarizeRunsForCommit it does NOT reduce to the newest run per workflow (#461): a batch
 * ref is built fresh and re-run in place (same run, higher `attempt`), so it carries no superseded
 * attempts of a workflow for that reduction to set aside.
 *
 * #692: `opts.verifying` (the verify-runs.js policy, `{gate, ignore}`) applies #688's rule here too:
 * a named workflow whose every row is `skipped` executed nothing, so it is set aside beside a row
 * that can verify the code, unless `ship-gate-workflows` names it. Measured shape (#688): a
 * workflow with every job gated on an unset repository variable fires on the batch push, concludes
 * skipped, and read every batch red. Without `opts.verifying` nothing is set aside — a skip reads
 * red, as before; batchGreenCoversTrunk asks that strict reading on purpose.
 *
 * #794/#801: a run that does not verify the code (#503) decides nothing here — a *queued* one would
 * otherwise read the combined run "in flight" for hours and hold the #581 trunk lane, and a failure
 * in one would decline the batch, while ci-wait already sets it aside. #794 dropped only
 * `ship-ignore-workflows` rows; #801 judges the SAME run set ci-wait does, so `splitVerifying` drops
 * every #503 set-aside too (a workflow outside `ship-gate-workflows`, a non-verifying trigger such as
 * `workflow_dispatch`/`workflow_run`) and, with the #567 resolver, counts a dispatch that stands in
 * for a lost push. When only non-verifying rows are left there is no verifying run yet: read `none`
 * (wait within the grace, then abandoned), never green and never a hold that cannot clear itself.
 */
function combinedVerdict(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : null;
  if (list === null) return { state: 'pending', attempt: 1, runIds: [], why: 'the run list could not be read' };
  const runIds = list.map((r) => r.databaseId).filter((x) => x !== null && x !== undefined);
  const attempt = list.reduce((m, r) => Math.max(m, Number(r.attempt) || 1), 1);
  if (list.length === 0) return { state: 'none', attempt, runIds, why: 'no run at the batch head yet' };
  const policy = opts && opts.verifying ? opts.verifying : null;
  // #801: the run set ci-wait judges — counted rows only, each set-aside named in the detail.
  const split = policy ? verifyRuns.splitVerifying(list, policy) : null;
  const verifying = split ? split.counted : list;
  const setAside = split ? split.setAside : [];
  const ignored = setAside.filter((r) => r.setAsideWhy === verifyRuns.IGNORE_KEY);
  const notVerifying = setAside.filter((r) => r.setAsideWhy !== verifyRuns.IGNORE_KEY);
  const { judged, skippedOnly } = policy ? setAsideSkippedWorkflows(verifying, policy) : { judged: verifying, skippedOnly: [] };
  const note = verifyRuns.skippedOnlyNote(skippedOnly) + ignoredNote(ignored) + setAsideRowsNote(notVerifying)
    + (split ? verifyRuns.dispatchCountedNote(split.dispatchCounted) : '');
  if (!judged.length) return { state: 'none', attempt, runIds, why: `no run that verifies the code at the batch head yet${note}` };
  const bad = judged.find((r) => r.status === 'completed' && r.conclusion !== 'success' && r.conclusion !== 'cancelled');
  if (bad) {
    const gated = bad.conclusion === 'skipped' && bad.workflowName && policy && Array.isArray(policy.gate) && policy.gate.includes(bad.workflowName);
    return { state: 'red', attempt, runIds, why: gated
      ? `workflow "${bad.workflowName}" finished skipped — ${verifyRuns.GATE_KEY} names it, so it must run here (#692)`
      : `a run finished ${bad.conclusion}` };
  }
  if (judged.some((r) => r.status !== 'completed')) return { state: 'pending', attempt, runIds, why: `a run is still in flight${note}` };
  // #629 (the batch-ref twin of #628): a NAMED workflow whose rows here are all cancelled verified
  // nothing, and another workflow's success must not carry the verdict for it — measured shape: the
  // test workflow hung and was cancelled, a lint workflow passed, and the batch read green. A
  // batch ref is re-run in place (same run, higher attempt), so a cancelled row is never a
  // superseded straggler beside a newer run of its workflow; a same-workflow success still clears
  // it. Unnamed rows (batch-stats.js projections, older fixtures) stay neutral, as in #628.
  const succeeded = new Set(judged.filter((r) => r.conclusion === 'success' && r.workflowName).map((r) => r.workflowName));
  const cancelledOnly = judged.find((r) => r.workflowName && r.conclusion === 'cancelled' && !succeeded.has(r.workflowName));
  if (cancelledOnly) {
    const id = cancelledOnly.databaseId !== null && cancelledOnly.databaseId !== undefined ? ` (run ${cancelledOnly.databaseId})` : '';
    return { state: 'red', attempt, runIds, why: `workflow "${cancelledOnly.workflowName}" never finished here — its only run${id} was cancelled, so it verified nothing; re-run it` };
  }
  // #875: a workflow only the edit adds must have run too. `opts.expected` is the added workflows'
  // `{ name, apiName?, id? }` (expectedWorkflowsAt's shape); a run row stands for a name the same way
  // git.missingExpected matches it. A row carrying neither a name nor an id cannot name a workflow,
  // so its presence calls nothing missing (the #723 rule). A red already won above; a missing run
  // holds the would-be green as pending, self-clearing once the run appears.
  const expected = (Array.isArray(opts.expected) ? opts.expected : [])
    .map((e) => (typeof e === 'string' ? { name: e } : e)).filter((e) => e && e.name);
  if (expected.length) {
    const named = judged.some((r) => r && !r.workflowName && (r.workflowId === undefined || r.workflowId === null));
    const stands = (x, e) => !!x && ((e.id != null && x.workflowId != null && Number(x.workflowId) === Number(e.id))
      || x.workflowName === e.name || (!!e.apiName && x.workflowName === e.apiName));
    const missing = named ? [] : expected.filter((e) => !judged.some((x) => stands(x, e)));
    if (missing.length) {
      return { state: 'pending', attempt, runIds,
        why: `no run of the workflow(s) only this edit adds: ${missing.map((e) => e.name).join(', ')} — it fires on this push and must run before the batch is green (#875)${note}` };
    }
  }
  if (judged.some((r) => r.conclusion === 'success')) return { state: 'green', attempt, runIds, why: `${judged.length} run(s): all success${note}` };
  return { state: 'red', attempt, runIds, why: skippedOnly.length ? `every run that ran was cancelled${note}` : 'every run was cancelled' };
}

/**
 * #692: #688's rule (git.js setAsideWhollySkipped) for the rows at one batch head. A NAMED workflow
 * whose every row is a finished `skipped` is set aside — returned as `skippedOnly` — when:
 *   - `ship-gate-workflows` does not name it. A named gate workflow that skipped reads red: the
 *     owner said exactly these must count. (git.js sets nothing aside once the list is declared,
 *     because its rows were already narrowed to the list; batch rows are not, so the test is per
 *     name.)
 *   - another row can verify the code (a verifying trigger, or no `event` field). All-skipped
 *     stays red (#514): nothing verified the batch.
 * Unnamed rows are never set aside (#92). A workflow with any row that is not a finished skip is
 * left whole, so its skipped row still reads red beside it, as before #692.
 */
function setAsideSkippedWorkflows(list, policy) {
  const gate = policy && Array.isArray(policy.gate) ? policy.gate : null;
  const isSkipped = (r) => !!r && r.status === 'completed' && r.conclusion === 'skipped';
  const names = new Set(list.filter((r) => r && r.workflowName).map((r) => r.workflowName));
  const wholly = new Set([...names].filter((n) => (!gate || !gate.includes(n))
    && list.every((r) => !r || r.workflowName !== n || isSkipped(r))));
  const unchanged = { judged: list, skippedOnly: [] };
  if (!wholly.size) return unchanged;
  const rest = list.filter((r) => !r || !wholly.has(r.workflowName));
  if (!rest.some((r) => !isSkipped(r) && verifyRuns.setAsideReason(r, null) === null)) return unchanged;
  return { judged: rest, skippedOnly: list.filter((r) => r && wholly.has(r.workflowName)) };
}

/**
 * #794: the verdict-detail suffix naming the rows combinedVerdict dropped because verify-runs.js marks
 * their workflow `ship-ignore-workflows` — the same set-aside ci-wait reports (#503), named so a reader
 * sees why a queued run did not hold the batch. '' when none were dropped.
 */
function ignoredNote(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return '';
  const names = list.map((x) => `${x.workflowName || 'unnamed'}${x.databaseId !== null && x.databaseId !== undefined ? ` (run ${x.databaseId})` : ''}`);
  return ` — ${list.length} run(s) not read, ${verifyRuns.IGNORE_KEY} names their workflow (#503): ${names.join(', ')}`;
}

/**
 * #801: the verdict-detail suffix naming the rows combinedVerdict dropped because verify-runs.js sets
 * them aside for a reason OTHER than `ship-ignore-workflows` — a workflow outside `ship-gate-workflows`
 * (`not in ship-gate-workflows`), or a trigger that does not verify the code (`event: workflow_dispatch`,
 * a post-CI release lane). The same set-aside ci-wait reports (#503), named so a reader sees why a slow
 * or failed run did not hold or decline the batch. '' when none were dropped.
 */
function setAsideRowsNote(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return '';
  const names = list.map((x) => `${x.workflowName || 'unnamed'} (${x.setAsideWhy || 'not verifying'}${x.databaseId !== null && x.databaseId !== undefined ? `, run ${x.databaseId}` : ''})`);
  return ` — ${list.length} run(s) not read, they do not verify the code (#503): ${names.join(', ')}`;
}

/**
 * The one decision per `colab ship --batch` call. The command is RE-ENTRANT: it reads remote state,
 * takes one step, and exits — the caller waits (bounded, code-ship B1a) and calls again.
 *   serial(reason)       land nothing; hand the members back as a serial list (exit 4) — never for
 *                        a lone ready member: one member is a valid batch (#562)
 *   wait-trunk           trunk's own run is still in flight (exit 3)
 *   rebuild              a batch ref exists on a base trunk has moved past, or its members/heads are
 *                        no longer the ones asked for → delete it, then build afresh
 *   build                build + push the batch ref (exit 3)
 *   wait-run             the combined run is pending or has not appeared (exit 3)
 *   red-rerun-or-split   combined run red on its FIRST attempt, k > 1 members — the caller classifies
 *                        it (§4): a red:infra is re-run once, a red:finding re-runs this command with
 *                        `--split` (exit 4, ref kept) (#557)
 *   split                red after the one re-run, or `--split` on a first-attempt red, k > 1 → rebuild
 *                        the same ref with the first half of its members (splitHalves); the rest wait
 *                        for the next batch (exit 3) (#557)
 *   red-rerun-or-serial  a red batch of ONE on its first attempt: re-run once, or that member goes
 *                        serial — it cannot split (exit 4, ref kept)
 *   red-serial           a batch of one red after the re-run (or `--split`) — land nothing, serial
 *                        (exit 4, ref deleted); that member returns to its implementer
 *   land                 green → fast-forward trunk if it has not moved
 *
 * #830: an `existing` whose ref was KEPT at an older base (`existing.kept`) skips the "is trunk's tip
 * still my base" check — by construction it is not; it was kept precisely because trunk moved past it
 * having gained only documentation. Everything below that (members, verdict) is unchanged; its land
 * step merges the tested head onto the new tip instead of fast-forwarding.
 */
function nextStep({ enabled, wired, trunkCi, eligibleCount = 0, existing = null, trunkNow = null, verdict = null, split = false }) {
  if (!enabled) return { step: 'serial', reason: 'not-enabled' };
  if (!wired) return { step: 'serial', reason: 'unwired' };
  if (trunkCi === 'red') return { step: 'serial', reason: 'trunk-red' };
  if (trunkCi === 'pending') return { step: 'wait-trunk' };
  if (existing) {
    if (!existing.kept && (!trunkNow || !String(trunkNow).startsWith(existing.base7))) return { step: 'rebuild', reason: 'trunk-moved' };
    if (!existing.matches) return { step: 'rebuild', reason: 'members-changed' };
    if (!verdict || verdict.state === 'pending' || verdict.state === 'none') return { step: 'wait-run' };
    if (verdict.state === 'red') {
      // #557: a red batch of k > 1 splits instead of going serial. After its one re-run, it splits by
      // itself; on the first attempt the caller has classified it (red:finding → `--split`).
      const k = Array.isArray(existing.members) ? existing.members.length : 1;
      if (verdict.attempt >= 2 || split) return k > 1 ? { step: 'split' } : { step: 'red-serial' };
      return k > 1 ? { step: 'red-rerun-or-split' } : { step: 'red-rerun-or-serial' };
    }
    return { step: 'land' };
  }
  // #562: a batch of ONE is a batch — a lone ready member still lands through the combined run, so
  // the setups a repo runs only on ship-batch/** and trunk gate it before trunk moves.
  if (eligibleCount < 1) return { step: 'serial', reason: 'none-ready' };
  return { step: 'build' };
}

/**
 * #830: the batch ref was built on an older base and trunk has since moved. Until now the ref was
 * deleted and rebuilt every time — even when trunk gained nothing but documentation, throwing away a
 * green combined run and paying another full CI cycle to re-test the same code. The new rule KEEPS the
 * tested batch when ALL of:
 *   - every path trunk gained is documentation (`docsOnly.docsOnly`) — a code path, a `ci-docs-skip`
 *     path, or a diff that could not be read rebuilds, exactly as before;
 *   - the combined run is green — a run still in flight (or one that never appeared) is not yet a
 *     verdict, so the caller WAITS (keeping the ref) instead of deleting it while its run may land;
 *   - the batch merges cleanly onto the new trunk tip (`mergeClean`) — a docs path the batch also
 *     changed conflicts, and a conflict rebuilds;
 *   - the merged tree differs from the tested tree only in those gained docs paths (`treeMatches`).
 * Facts in, decision out: `{ step: 'keep' | 'wait' | 'rebuild', reason }`. `reason` is a stable token
 * (`trunk-moved`, `trunk-moved-conflict`, `trunk-moved-tree`, `trunk-moved-run-pending`,
 * `trunk-moved-no-run`) the caller turns into prose. On `keep` the caller names the gained paths.
 *
 * #742/#830: a batch whose combined run NEVER APPEARED (`state: 'none'`) is in flight only for the
 * same grace `foreignBatchStep` gives it, counted from when it was built (`builtAtMs`, the head's
 * commit time; `nowMs` the clock). Past the grace it is abandoned and REBUILDS exactly as before —
 * without this bound a run that never fired would pause every later `--batch` at this base forever.
 * Inside the grace, or with a build time that could not be read, it WAITS (only a provably abandoned
 * ref is deleted) — and the caller must word that wait as "no run yet", never "still in flight".
 */
function trunkMovedStep({ docsOnly, verdict, mergeClean = false, treeMatches = false, builtAtMs = null, nowMs = null, graceSec = LANE_GRACE_SEC } = {}) {
  if (!docsOnly || !docsOnly.docsOnly) return { step: 'rebuild', reason: 'trunk-moved' };
  const v = verdict || { state: 'pending' };
  if (v.state === 'none') {
    if (Number.isFinite(builtAtMs) && Number.isFinite(nowMs) && (nowMs - builtAtMs) >= graceSec * 1000) {
      return { step: 'rebuild', reason: 'trunk-moved' };
    }
    return { step: 'wait', reason: 'trunk-moved-no-run' };
  }
  if (v.state === 'pending') return { step: 'wait', reason: 'trunk-moved-run-pending' };
  if (v.state !== 'green') return { step: 'rebuild', reason: 'trunk-moved' };
  if (!mergeClean) return { step: 'rebuild', reason: 'trunk-moved-conflict' };
  if (!treeMatches) return { step: 'rebuild', reason: 'trunk-moved-tree' };
  return { step: 'keep' };
}

/**
 * #830: is the test-merge's own diff (the batch head laid onto the new trunk tip) confined to paths
 * trunk gained? `diffPaths` is `git diff --name-only <testedHead>` inside the merged worktree — every
 * path the landing tree has that the tested tree did not. `gained` is the doc paths trunk gained since
 * the base. Every diff path must be one of them, so the tested run stands for the landing state; an
 * empty diff is trivially confined (the merge added nothing the run had not already seen). Pure.
 */
function onlyGainedDocs(diffPaths, gainedPaths) {
  const gained = new Set((Array.isArray(gainedPaths) ? gainedPaths : []).map(String));
  return (Array.isArray(diffPaths) ? diffPaths : []).every((p) => gained.has(String(p)));
}

/**
 * #391: a batch ref sits at the current base carrying a member set OTHER than the one now asked
 * for. Is it still in flight, or already declined? Only a pending/green (or not-yet-run) batch is in
 * flight and may make the new request wait; a red one — first attempt or after its re-run — has
 * been declined (`red-rerun-or-serial` keeps its ref so the one re-run stays possible), and keeping
 * it would block every later batch at this base until trunk moved.
 *
 * #659: a GREEN one is in flight only for the grace the serial doors give it (laneHold): its lander
 * lands it on its next call, so a green ref still at trunk's tip `graceSec` after its run settled has
 * lost its lander (died after green, before the fast-forward) and would pause every batch at this
 * base until trunk moved for some other reason — while the serial doors already release it. So:
 *   clear  red → `reason: 'red'`; green, settled ≥ graceSec ago → `reason: 'abandoned'`
 *          → delete the ref, then build the requested batch
 *   wait   anything else → exit 3: pending, none, green within the grace — and green whose settle
 *          time could not be read. That last one deliberately differs from laneHold, which releases
 *          it: deleting another caller's green run is not undoable, so the batch door clears only a
 *          provably abandoned ref (#391's pinned case, kept on purpose — recorded on #659).
 * #742: a batch whose combined run NEVER STARTED (no run at its head) is in flight only for the same
 * grace, counted from when it was built: a workflow that should have fired and did not (a runner
 * outage, a disabled workflow, a lander that died between push and run) would otherwise pause every
 * batch at this base until trunk moved — laneHold already releases it on the serial doors.
 *   clear  no run, built ≥ graceSec ago → `reason: 'never-started'`
 *   wait   no run inside the grace, or no run and a build time that could not be read (as for green:
 *          only a provably abandoned ref is deleted).
 * `settledAtMs` is settledAt() of the ref's runs; `builtAtMs` the batch head's commit time (the build
 * commits it); `nowMs` the clock.
 */
function foreignBatchStep(verdict, { settledAtMs = null, builtAtMs = null, nowMs = null, graceSec = LANE_GRACE_SEC } = {}) {
  if (verdict && verdict.state === 'red') return { step: 'clear', reason: 'red', why: verdict.why };
  if (verdict && verdict.state === 'none' && Number.isFinite(builtAtMs) && Number.isFinite(nowMs)) {
    const mins = Math.max(0, Math.round((nowMs - builtAtMs) / 60000));
    if ((nowMs - builtAtMs) >= graceSec * 1000) {
      return { step: 'clear', reason: 'never-started', why: `no combined run ${mins}m after it was built (grace ${graceSec}s) — treated as abandoned` };
    }
    return { step: 'wait', why: `built ${mins}m ago, its combined run has not appeared yet; past ${Math.round(graceSec / 60)}m with no run it is cleared` };
  }
  if (verdict && verdict.state === 'green' && Number.isFinite(settledAtMs) && Number.isFinite(nowMs)) {
    const mins = Math.max(0, Math.round((nowMs - settledAtMs) / 60000));
    if ((nowMs - settledAtMs) >= graceSec * 1000) {
      return { step: 'clear', reason: 'abandoned', why: `combined run green ${mins}m ago and still not landed (grace ${graceSec}s) — treated as abandoned` };
    }
    return { step: 'wait', why: `combined run green ${mins}m ago — its lander lands it on its next call; past ${Math.round(graceSec / 60)}m unlanded it is cleared` };
  }
  return { step: 'wait' };
}

/**
 * #656: a `--batch` call that goes SERIAL before it reaches the existing-batch step (trunk CI not
 * green) is giving up on its members — they go to `colab ship --branch`, one at a time. A ref it
 * staged on an earlier call is then landed by nobody: no caller names that set again, and the ref
 * still reads "in flight" to the next `--batch` at the same base (foreignBatchStep waits on a green
 * ref for LANE_GRACE_SEC since #659 — forever before it) and to the serial doors (laneHold).
 * Measured: one repo paused 14 h on such a ref.
 *
 * Which refs this call abandons: those whose carried members are ALL named by this call. A ref that
 * also carries a member this call does not name belongs, at least in part, to another caller — it
 * stays, exactly as #581 keeps it. A ref whose members could not be read (empty list) stays too:
 * never deleted on a guess.
 *
 * In:  refs `[{ ref, members: [branch…] }]` (the batch refs rooted at trunk's tip, each with the
 *      members its own Ship-Batch: trailers carry), members (the branches this call names).
 * Out: the refs to delete, in input order.
 */
function givenUpRefs({ refs, members } = {}) {
  const named = new Set(Array.isArray(members) ? members : []);
  return (Array.isArray(refs) ? refs : [])
    .filter((r) => r && r.ref && Array.isArray(r.members) && r.members.length && r.members.every((b) => named.has(b)))
    .map((r) => r.ref);
}

/**
 * Does a green run on the batch ref count as trunk-green for the SAME sha (trunk fast-forwarded to
 * the batch head, so the sha is identical)? Only when the same workflows ran there — a workflow that
 * fires on a trunk push but not on `ship-batch/**` never graded that sha, and its absence is not a
 * pass. So all of:
 *   - no trunk run at the sha has finished not-green (a real trunk red always wins);
 *   - the batch rows are green (combinedVerdict);
 *   - the workflow FILES firing on a trunk push and on a `ship-batch/**` push are the same set;
 *   - there are at least as many batch rows as trunk-firing workflows.
 * Anything else → false, and trunk waits for its own run exactly as today.
 *
 * #692: the batch rows are read WITHOUT the skipped-workflow rule (combinedVerdict with no policy).
 * A workflow gated on the trunk ref is `skipped` on every batch ref, so a skip here would vouch for
 * a trunk run that will execute; the stand-in needs every batch row to have run and passed.
 */
function batchGreenCoversTrunk({ trunkRows, batchRows, trunkFires, batchFires }) {
  const t = Array.isArray(trunkRows) ? trunkRows : [];
  if (t.some((r) => r.status === 'completed' && r.conclusion !== 'success' && r.conclusion !== 'cancelled')) return false;
  if (combinedVerdict(batchRows).state !== 'green') return false;
  const a = [...new Set(trunkFires || [])].sort();
  const b = [...new Set(batchFires || [])].sort();
  if (!a.length || a.length !== b.length || a.some((x, i) => x !== b[i])) return false;
  return (batchRows || []).length >= a.length;
}

/**
 * #581: the lane reservation. A batch ref at trunk's CURRENT tip whose combined run is in flight (or
 * green and not yet landed) holds the trunk lane: a serial `colab ship` into trunk that landed now
 * would move trunk under it, and the batch's next call would throw the green run away and rebuild —
 * measured five builds in two hours on one repo, every member ready the whole time. The ref itself
 * is the reservation: it already sits on the remote every lander reads, it names its base, and its
 * runs say whether it is alive. No second record to write, expire or keep in sync.
 *
 * Facts in, per batch ref on the remote (`batches`):
 *   ref, base7       parseBatchRef
 *   verdict          combinedVerdict of the runs at its head
 *   builtAtMs        the batch head's commit time (the build commits it), null = unread
 *   settledAtMs      the newest `updatedAt` of its runs once green, null = unread
 * plus `trunkNow` (the remote trunk sha), `nowMs`, and `graceSec`.
 *
 * Out: `{ held: true, ref, why }` for the first batch that holds the lane, else `{ held: false,
 * released: [{ ref, why }] }` naming each batch at this base that does NOT hold it, and why.
 *   - a batch on an older base holds nothing: trunk already moved past it, it rebuilds anyway;
 *   - red (first attempt or after its re-run) → declined, holds nothing;
 *   - pending, or a run list that could not be read → held (fail closed: a pause clears itself);
 *   - no run yet → held for `graceSec` after it was built, then released (its run never came);
 *   - green → held for `graceSec` after it went green — its lander lands it on its next call —
 *     then released: a green batch nobody lands is abandoned, and must not hold the lane forever.
 * An unread time (built/settled) is released, never held: a hold has to be provably alive.
 */
const LANE_GRACE_SEC = 900;

function laneHold({ batches, trunkNow, nowMs, graceSec = LANE_GRACE_SEC } = {}) {
  const now = String(trunkNow || '');
  const released = [];
  if (!now) return { held: false, released };
  const fresh = (atMs) => Number.isFinite(atMs) && Number.isFinite(nowMs) && (nowMs - atMs) < graceSec * 1000;
  const mins = (atMs) => `${Math.max(0, Math.round((nowMs - atMs) / 60000))}m ago`;
  for (const b of (Array.isArray(batches) ? batches : [])) {
    // #605: a chained batch (`rooted`, from batchChains) is part of the one holder its root is —
    // built on another batch's head, so it reaches trunk only through that chain. Without the flag,
    // only a batch built on trunk's tip counts, exactly as before.
    if (!b || !b.base7 || !(b.rooted === undefined ? now.startsWith(b.base7) : b.rooted)) continue;
    const v = b.verdict || { state: 'pending', why: 'the run list could not be read' };
    if (v.state === 'red') { released.push({ ref: b.ref, why: `declined — ${v.why}` }); continue; }
    if (v.state === 'pending') return { held: true, ref: b.ref, why: `combined run in flight (${v.why})` };
    if (v.state === 'none') {
      if (fresh(b.builtAtMs)) return { held: true, ref: b.ref, why: `built ${mins(b.builtAtMs)}, its combined run has not appeared yet` };
      released.push({ ref: b.ref, why: Number.isFinite(b.builtAtMs)
        ? `no combined run ${mins(b.builtAtMs)} after it was built (grace ${graceSec}s) — treated as abandoned`
        : 'no combined run, and its build time could not be read — not provably alive' });
      continue;
    }
    if (fresh(b.settledAtMs)) return { held: true, ref: b.ref, why: `combined run green ${mins(b.settledAtMs)} — its lander lands it on its next call` };
    released.push({ ref: b.ref, why: Number.isFinite(b.settledAtMs)
      ? `combined run green ${mins(b.settledAtMs)} and still not landed (grace ${graceSec}s) — treated as abandoned`
      : 'combined run green, but when it went green could not be read — not provably alive' });
  }
  return { held: false, released };
}

/**
 * #605: speculative chains. A batch built with `--onto <ship-batch ref>` sits on that ref's HEAD, and
 * its name already says so: `ship-batch/<parent-head-sha7>`. So the whole chain is read from
 * `ls-remote` alone — a ref's parent is the ref whose head sha starts with its base7, and a ref is
 * ROOTED when following parents ends at a ref built on trunk's tip. No chain state is kept anywhere.
 *
 * In:  refs `[{ ref, base7, sha }]` (every ship-batch/* on the remote), `trunkNow`.
 * Out: Map ref → `{ ref, base7, sha, parentRef, rootRef, rootSha, depth, rooted, why }`:
 *   - parentRef  null for a batch built on trunk's tip, else the ref it was built on (null too
 *                when that ref is gone — then `rooted` is false);
 *   - rootSha    trunk's tip when rooted, else null;
 *   - depth      1 at trunk's tip, 2 for its child, …;
 *   - why        for an unrooted ref, the reason it is (the sweep deletes it, and says this).
 * A chain deeper than MAX_CHAIN_DEPTH is not rooted: every link pins trunk for one more combined run,
 * and a wrong guess low in the chain throws away every run above it.
 */
const MAX_CHAIN_DEPTH = 3;

function batchChains({ refs, trunkNow } = {}) {
  const now = String(trunkNow || '');
  const all = (Array.isArray(refs) ? refs : []).filter((r) => r && r.ref && r.base7 && r.sha);
  const parentOf = (r) => all.find((p) => p !== r && String(p.sha).startsWith(r.base7)) || null;
  const out = new Map();
  for (const r of all) {
    const atTip = !!now && now.startsWith(r.base7);
    const parent = atTip ? null : parentOf(r);
    let cur = r, depth = 1, why = null, root = null;
    const seen = new Set([r.ref]);
    while (true) {
      if (now && now.startsWith(cur.base7)) { root = cur; break; }
      const p = parentOf(cur);
      if (!p) {
        why = cur === r ? `its base ${r.base7} is neither trunk's tip nor the head of another batch ref — trunk moved, or its parent was rebuilt or deleted`
          : `its chain breaks at ${cur.ref}, whose base ${cur.base7} is neither trunk's tip nor another batch's head`;
        break;
      }
      if (seen.has(p.ref)) { why = `its chain loops at ${p.ref}`; break; }
      seen.add(p.ref);
      cur = p;
      depth += 1;
      if (depth > MAX_CHAIN_DEPTH) { why = `its chain is deeper than ${MAX_CHAIN_DEPTH}`; break; }
    }
    out.set(r.ref, {
      ref: r.ref, base7: r.base7, sha: r.sha, parentRef: parent ? parent.ref : null,
      rootRef: root ? root.ref : null, rootSha: root ? now : null, depth, rooted: !!root, why,
    });
  }
  return out;
}

/**
 * #605: what a chained batch (built `--onto` a parent) does when it is ready to land but its parent
 * has not landed yet — trunk's tip is not its base. Facts: the parent's chain entry (null = gone)
 * and the parent's combined verdict.
 *   wait     the parent is rooted and its run is in flight, not yet run, or green → exit 3
 *   decline  the parent is gone, unrooted, or red → nothing of this chain can land in order: delete
 *            this batch and decline it (exit 4)
 */
function chainedLandStep({ parent, parentVerdict } = {}) {
  if (!parent) return { step: 'decline', why: 'its parent batch is gone — discarded, or rebuilt on another head' };
  if (!parent.rooted) return { step: 'decline', why: `its parent ${parent.ref} is no longer rooted at trunk's tip (${parent.why})` };
  const v = parentVerdict || { state: 'pending', why: 'the run list could not be read' };
  if (v.state === 'red') return { step: 'decline', why: `its parent ${parent.ref} is red (${v.why}) — it will not land at the sha this batch was built on` };
  return { step: 'wait', why: `its parent ${parent.ref} has not landed yet (${v.state === 'green' ? 'green, waiting for its lander' : (v.why || v.state)})` };
}

/** #581: when a batch's combined run settled — the newest `updatedAt` among its finished rows, else null. */
function settledAt(rows) {
  const t = (Array.isArray(rows) ? rows : []).filter((r) => r && r.status === 'completed')
    .map((r) => Date.parse(r.updatedAt || '')).filter(Number.isFinite);
  return t.length ? Math.max(...t) : null;
}

/**
 * #415: branches the command line names that a staged batch does not carry, in command-line order.
 * `staged` is parseMemberTrailers' `[{ branch }]`. Not a refusal on its own: a branch over the cap or
 * dropped at build is EXPECTED to be missing on resume — the caller must say so, never stay silent.
 */
function notStaged(requested, staged) {
  const have = new Set((staged || []).map((m) => m && m.branch).filter(Boolean));
  return [...new Set(requested || [])].filter((b) => b && !have.has(b));
}

/** The clause each member's 🚢 evidence comment gains: which combined run graded it. */
function evidenceSuffix({ n, ref, headSha, runIds, keptFrom = null, gained = null }) {
  const runs = (runIds || []).length ? (runIds || []).join(', ') : '(id unread)';
  const base = ` · landed in a batch of ${n} — combined run ${runs} at ${ref}@${String(headSha || '').slice(0, 7)} (#373)`;
  // #830: trunk moved after the run, but gained only documentation — say so, and name which commit was
  // tested versus which paths came after it, so the kept (not rebuilt) landing is auditable.
  if (!keptFrom) return base;
  const paths = (gained || []).length ? ` (${(gained || []).join(', ')})` : '';
  return `${base}; trunk moved to ${String(keptFrom).slice(0, 7)} after it gained only docs${paths} — kept, not rebuilt (#830)`;
}

/**
 * The line every declined batch ends on — the members, handed back one at a time. `refs`
 * ({ [branch]: [N…] }, #864) keeps each member's --refs on its command: copied without it, the
 * serial ship would close the issue the batch was asked to keep open.
 */
function serialLine(branches, refs = {}) {
  const list = (branches || []).filter(Boolean);
  const cmd = (b) => `colab ship --branch ${b}${refs[b] && refs[b].length ? ` --refs ${refs[b].join(',')}` : ''}`;
  return `→ SERIAL: ${list.map(cmd).join(' · ') || '(no members)'}`;
}

/**
 * #509: WHY the land step's fast-forward push failed — asked before anything is reported. The push
 * is the atomic "trunk has not moved" check, but a failed push is not proof trunk moved: a local
 * `pre-push` hook can refuse it, and a remote can reject it for reasons of its own (protection, a
 * pre-receive hook). Reporting those as "trunk moved — run again" sent an unattended caller into a
 * retry loop against a deterministic refusal, under the exit code a scheduler reads as a pause.
 *
 * Facts in: the push's stderr, the remote trunk sha re-read AFTER the failure (null = could not
 * read), and `base` — the trunk sha the batch was built on. Decision out:
 *
 *   trunk-moved      the remote trunk is no longer `base` — the existing pause-and-rebuild (exit 3)
 *   unreachable      the remote could not be re-read — nothing is provable; a pause (exit 3), with
 *                    the push's own output, never the "trunk moved" claim
 *   remote-rejected  trunk did not move and the remote refused the update ("[remote rejected]") —
 *                    deterministic until a human acts: exit 1, no "run again"
 *   push-refused     trunk did not move and the remote said nothing — the push never reached it,
 *                    which is what a refusing local `pre-push` hook looks like: exit 1, no "run again"
 *
 * `lines` is the push's stderr trimmed to its first `max` non-empty lines, minus git's generic
 * "failed to push some refs" trailer — the hook's or the remote's own words are the diagnosis.
 */
function landPushFailure({ stderr, remoteNow, base, max = 8 } = {}) {
  const all = String(stderr || '').split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const telling = all.filter((l) => !/^error: failed to push some refs to /.test(l));
  const lines = (telling.length ? telling : all).slice(0, max);
  const now = remoteNow ? String(remoteNow).trim() : '';
  if (!now) return { kind: 'unreachable', exit: 3, lines };
  if (!base || now !== String(base).trim()) return { kind: 'trunk-moved', exit: 3, lines };
  if (all.some((l) => /\[remote rejected\]/.test(l))) return { kind: 'remote-rejected', exit: 1, lines };
  return { kind: 'push-refused', exit: 1, lines };
}

module.exports = {
  MAX_BATCH, REF_PREFIX, PROBE_REF, TRAILER_KEY, WAIT_KEY, STEPS_KEY, SIZE_TRAILER_KEY, DROP_TRAILER_KEY, DROP_CLASSES,
  parseShipBatch, parseShipBatchWait, parseShipBatchSteps, sizeTrailer, parseSizeTrailer, adaptiveSize, splitHalves, partnerWait, readySince, batchRefName, parseBatchRef, memberTrailer, parseMemberTrailers,
  droppedTrailer, parseDroppedTrailers, appendTrailers,
  branchCiClass, memberEligibility, selectMembers, wiring, workflowEditGate, combinedVerdict, nextStep, trunkMovedStep, onlyGainedDocs, foreignBatchStep, givenUpRefs,
  batchPushArgs, batchDeleteArgs, pushRefusal,
  batchGreenCoversTrunk, evidenceSuffix, serialLine, notStaged, landPushFailure, refsTrailer, sameRefs,
  LANE_GRACE_SEC, laneHold, settledAt, MAX_CHAIN_DEPTH, batchChains, chainedLandStep,
};
