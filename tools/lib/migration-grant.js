'use strict';
/**
 * The migration-grant marker (#98) — a per-issue, human-only, branch-bound, expiring exemption
 * to `colab ship`'s no-new-migrations precondition (`newMigrations()` in tools/colab).
 *
 * WHY A GRANT EXISTS AT ALL. The no-new-migrations gate is right by default: a schema change
 * merged into trunk is pulled by every other worktree next, and where dev data is shared a bad
 * one costs everyone at once. But it makes one legitimate class of work permanently un-shippable
 * without a person — an issue whose entire deliverable IS a schema change. Under a scheduled
 * driver such an issue parks forever, every tick. This module is the narrow yes: a human reviewed
 * THIS branch's migration and said so, for THIS issue, until THIS issue closes.
 *
 * TWO MARKERS, TWO DIFFERENT JOBS — read together, never one alone:
 *   - a LABEL (`migration-granted`, tools/lib/labels.js) — makes an outstanding grant a cheap
 *     `gh issue list --label` query (requirement 7), and — the load-bearing half — applying a
 *     label on GitHub requires triage/write permission on the repo, so a drive-by commenter on a
 *     public repo cannot manufacture a grant merely by posting a well-formed comment.
 *   - a COMMENT (this module's GRANT_MARK/REVOKE_MARK) — carries what a label cannot: the BRANCH
 *     the grant is bound to (label names cap at 50 chars; this repo's branch names run longer),
 *     who granted it, and when. The comment is the authority; the label is the gate.
 *
 * Both are required for a grant to read as live (evaluateIssue, below) — a label with no live
 * comment is exactly the state a rolled-back/failed write leaves, and must refuse, not "grant".
 *
 * PURE BY CONSTRUCTION, same posture as readiness.js / landed.js / shipguard.js: signals in,
 * verdict out. No git, no network, no `gh`. `tools/colab` has no test harness of its own (see the
 * comment at its `branchCommits` — the reason logic worth pinning lives in tools/lib/*.js instead),
 * so every decision here that is worth getting right on purpose lives in a file `node --test` can
 * reach directly.
 *
 * WHO IS ALLOWED TO WRITE THE COMMENT is a DIFFERENT question from who is allowed to APPLY the
 * label, and this module answers only the second by requiring TRUSTED_ASSOCIATIONS on read —
 * closing the "drive-by comment on a public repo" hole the label already narrows but does not, by
 * itself, close. A repo collaborator can still be a machine account — an agent under its own login
 * reports `MEMBER` exactly like the operator — and the repo states that policy with `trust-humans`
 * in project.yml (#407, tools/lib/trust-humans.js): when set, only a listed login's grant is human,
 * and the label's latest applier must be listed too. The human-only property on the WRITE path (nobody but a person
 * may run `colab migration-grant`) is enforced in tools/colab via COLAB_HUMAN=1 — the identical
 * bar `cmdPromote` already holds a production promotion to. This module has no opinion on how the
 * comment got posted; it only judges whether what's on the tracker, right now, is a live grant
 * this branch and this issue may rely on.
 */

// The wire format — both marks, both regexes, and the encode/decode pairs — lives in
// codec/grants.js (#498, epic #496). Re-exported below under the names this module always had.
// Mark design (distinct leading emoji, so neither regex can match the other mark's body) is
// documented there; the grant-revoke-mark-collision test still pins it here.
const crypto = require('crypto');
const codec = require('./codec/grants');
const GRANT_MARK = codec.MIGRATION_GRANT_MARK;
const REVOKE_MARK = codec.MIGRATION_REVOKE_MARK;
const GRANT_RE = codec.MIGRATION_GRANT_RE;
const REVOKE_RE = codec.MIGRATION_REVOKE_RE;

/** The exact grant-comment body (codec `encodeMigrationGrant`, canonical tail). */
function grantCommentBody(branch, host, iso) {
  return codec.encodeMigrationGrant({ branch, host, at: iso });
}

/** The exact revoke-comment body (codec `encodeMigrationRevoke`). `branch` is the branch named in
 *  the record for the audit trail — revocation itself is NOT branch-scoped (see evaluateIssue doc). */
function revokeCommentBody(branch, host, iso) {
  return codec.encodeMigrationRevoke({ branch, host, at: iso });
}

/**
 * Every GRANT_MARK comment not cancelled by a LATER REVOKE_MARK — whoever posted the revoke.
 *
 * Deliberately NOT author-scoped, unlike liveClaimComments() in tools/colab: a claim is a
 * per-identity assertion racing other identities, so cancellation there is scoped to "the same
 * author can undo their own claim." A grant has no race to settle — it is a standing authorization
 * a human is meant to be able to pull the instant it looks wrong, from any trusted account, on any
 * machine. Scoping revocation by author would let a grant outlive a revoke posted from the other
 * maintainer's login or the other machine, which is exactly backwards for a safety gate.
 *
 * Sort is by `createdAt` (GitHub's own timestamp, sub-second, authoritative — never comment order
 * in the array, which is not guaranteed). A grant AFTER the latest revoke is live again: grant,
 * revoke, grant is "currently granted," not "permanently revoked."
 *
 * Returns [{branch, host, at, login, authorAssociation}], oldest-first — a live grant is the LAST
 * entry a caller cares about, but the whole ordered list is returned so a caller (e.g. `--list`)
 * can show history, not just the current verdict.
 */
function liveGrants(comments) {
  const list = Array.isArray(comments) ? comments : [];
  const sorted = [...list].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));

  let lastRevokeAt = null;
  for (const c of sorted) {
    const body = String(c.body || '').trim();
    if (REVOKE_RE.test(body)) {
      if (lastRevokeAt === null || c.createdAt > lastRevokeAt) lastRevokeAt = c.createdAt;
    }
  }

  const live = [];
  for (const c of sorted) {
    const body = String(c.body || '').trim();
    const m = body.match(GRANT_RE);
    if (!m) continue;
    const at = c.createdAt;
    const cancelled = lastRevokeAt !== null && lastRevokeAt > at;
    if (cancelled) continue;
    live.push({
      branch: m[1],
      host: m[2],
      at,
      login: (c.author && c.author.login) || '',
      authorAssociation: c.authorAssociation || '',
    });
  }
  return live;
}

/** Association values GitHub reports (`gh issue view --json comments`'s `authorAssociation`) that
 *  this module treats as trustworthy enough to write a permission a scheduled driver will rely on.
 *  This closes a DIFFERENT hole than COLAB_HUMAN (tools/colab): that gates WHO MAY WRITE the
 *  comment (a human, via the CLI); this gates WHOSE COMMENT ship WILL HONOR ON READ — closing the
 *  gap a public repo has by default, where anyone can post a perfectly-formed comment by hand. */
const { TRUSTED_ASSOCIATIONS, authorIsHuman, labelApplierIsHuman } = require('./trust-humans.js');

/**
 * One issue's verdict for a branch about to ship. `record` is exactly what
 * `git.ghIssueView(repo, num, ['state', 'labels', 'comments'])` returns, or `null` when that read
 * FAILED — never treat `null` as "no grant"; that conflates "could not confirm" with "confirmed
 * absent," and the caller (tools/colab) must fail closed on the former exactly as hard as the latter.
 *
 * `labelName` is passed in rather than imported from labels.js, keeping this module free of any
 * dependency beyond its own two regexes — the caller (tools/colab) already has labels.js loaded
 * and is the one place that should know the label's name.
 *
 * Order of checks is deliberate: cheapest/most-fundamental failures first, and each has a distinct,
 * actionable reason string — an operator or a scheduled driver's park-and-say-once log reads this
 * directly, so vague reasons cost a person re-deriving what to do.
 *
 * `opts` (#407) — OPTIONAL `{ trust, labelActors }`. `trust` is trust-humans.js parseTrustHumans()
 * of the TARGET's project.yml; absent/undeclared keeps the association check byte-identical. When
 * declared, the grant's author must be a listed login, and `labelActors(issue)` — the logins of
 * every `labeled` event for the label, or null on a failed read — must end in a listed login too.
 */
function evaluateIssue(record, branch, issueNum, labelName, opts) {
  const trust = opts && opts.trust;
  const issue = issueNum;
  if (!record) {
    return { issue, ok: false, grant: null,
      reason: `#${issue} could not be read from the tracker — a failed read is never a grant` };
  }
  if (record.state !== 'OPEN') {
    return { issue, ok: false, grant: null,
      reason: `#${issue} is ${record.state || 'not open'} — a grant expires when its issue closes` };
  }
  const labelNames = (record.labels || []).map((l) => (l && typeof l === 'object' ? l.name : l));
  if (!labelNames.includes(labelName)) {
    return { issue, ok: false, grant: null,
      reason: `#${issue} does not carry the \`${labelName}\` label` };
  }
  const grants = liveGrants(record.comments);
  if (grants.length === 0) {
    return { issue, ok: false, grant: null,
      reason: `#${issue} carries the label but has no live grant comment (revoked, or never posted)` };
  }
  const g = grants[grants.length - 1]; // most recent live grant
  if (g.branch !== branch) {
    return { issue, ok: false, grant: g,
      reason: `#${issue}'s grant is bound to branch "${g.branch}", not "${branch}"` };
  }
  const who = authorIsHuman(g, trust);
  if (!who.ok) {
    return { issue, ok: false, grant: g,
      reason: trust && trust.declared
        ? `#${issue}'s grant is not a human's: ${who.reason}`
        : `#${issue}'s grant was posted by ${who.reason}` };
  }
  if (trust && trust.declared) {
    // #407 Wanted 2 — read only here: key declared, and every cheaper check already passed.
    let actors = null;
    try { actors = opts && typeof opts.labelActors === 'function' ? opts.labelActors(issue) : null; } catch (_) { actors = null; }
    const lab = labelApplierIsHuman(actors, trust, labelName);
    if (!lab.ok) return { issue, ok: false, grant: g, reason: `#${issue}: ${lab.reason}` };
  }
  return { issue, ok: true, grant: g, reason: '' };
}

/**
 * #726 — which carried issues must hold a migration grant. `handoffRefs` is the set the hand-off door
 * itself classified as CLOSED before the hand-off (shipHandoff's `refIssues`, read from the tracker
 * in tools/colab applyShipHandoff, #647): history, on which no grant can exist (it expires at close),
 * so they are dropped from the grant set and reported. It is NEVER `--refs`: a caller-supplied flag
 * must not narrow a safety gate. Every other issue stays in; when the exclusion would leave none the
 * set is `exhausted` and the caller refuses — a gate never passes on an empty grant set.
 * → { needGrant, dropped, exhausted }
 */
function narrowShipSet(issues, handoffRefs) {
  const list = Array.isArray(issues) ? issues : [];
  const out = new Set(handoffRefs || []);
  const dropped = list.filter((n) => out.has(n));
  const needGrant = list.filter((n) => !out.has(n));
  return { needGrant, dropped, exhausted: dropped.length > 0 && needGrant.length === 0 };
}

/**
 * The ship set's verdict (#98 requirement 5) — every issue the branch carries, not just the
 * subset that would close (`closeIssues`). A migration cannot be mechanically attributed to one
 * member of a group branch, so if ANY claimed issue lacks a valid grant, the whole set fails —
 * one granted issue must never smuggle an unreviewed migration in for its siblings.
 *
 * NON-VACUITY, on purpose: `[].every(...)` is `true` in JavaScript, and a branch carrying a
 * migration with ZERO claimed issues must NOT read as granted by default — there is no issue for
 * a human to have reviewed against. Refuses explicitly rather than falling through an empty loop.
 *
 * `records` maps issue number → the `ghIssueView` result for that issue, or `null` on a failed
 * read (the caller's job, not this function's — see tools/colab's shipMigrationGate).
 *
 * `ctx` (#401) — OPTIONAL, and absent means exactly the pre-#401 behaviour (human grants only,
 * byte-identical output). Given, it is `{ policy, headSha, contentId, roundtrip }` and the ONE rule every
 * ship path shares (`--dry`, `--dry --json`, a real/auto-trunk ship, and batch — which reads
 * through `--dry --json`) — so no path can accept a grant another refuses. Per issue:
 *   1. a live human grant passes, unchanged — it wins where both roles exist;
 *   2. otherwise a reviewer grant passes only when ALL of: P policy is `reviewer` · M a valid,
 *      passing, trusted, branch-bound reviewer marker + record · HEAD the grant binds the shipped
 *      head — the record's head equals `headSha`, or (#508) the record's migration content id
 *      equals `contentId`, the id at `headSha` · R `roundtrip()` says the live CI round-trip passed
 *      on the SHIPPED head (never the reviewed one).
 * R is a THUNK, called at most once per set and only once some issue has cleared P, M and HEAD —
 * so a no-migration, human-granted or already-failing ship pays for no CI read. A thunk returning
 * anything but `{ ok: true }` (including `null`, a failed read) fails R closed.
 * `ctx.trust` / `ctx.labelActors` (#407) are evaluateIssue's opts — they decide only what a HUMAN
 * grant is; a reviewer grant is judged by P · M · HEAD · R alone, never by the human list.
 * Every `missing` entry then names the condition that failed in `failed`
 * (`issue` | `human` | `policy` | `marker` | `head` | `roundtrip`), and its reason says so.
 */
function evaluateShipSet(issues, records, branch, labelName, ctx) {
  const list = Array.isArray(issues) ? issues : [];
  if (list.length === 0) {
    return { ok: false, granted: [],
      missing: [{ issue: null, reason: 'no claimed issue on this branch could carry a grant' }] };
  }
  if (!ctx) return evaluateHumanOnly(list, records, branch, labelName);
  const policy = ctx.policy === 'reviewer' ? 'reviewer' : 'human';
  const granted = [];
  const missing = [];
  const pending = []; // cleared P+M+HEAD, awaiting R
  for (const n of list) {
    const rec = records ? records[n] : null;
    const h = evaluateIssue(rec, branch, n, labelName, { trust: ctx.trust, labelActors: ctx.labelActors });
    if (h.ok) {
      granted.push({ issue: n, role: 'human', branch: h.grant.branch, by: h.grant.login, at: h.grant.at });
      continue;
    }
    // Failures no grant of any role can get past: the issue itself cannot carry one.
    if (!rec || rec.state !== 'OPEN' || !labelNamesOf(rec).includes(labelName)) {
      missing.push({ issue: n, failed: 'issue', reason: h.reason });
      continue;
    }
    const hasReviewer = liveGrantRecords(rec.comments).some((g) => g.role !== 'human');
    if (!hasReviewer) {
      missing.push({ issue: n, failed: 'human',
        reason: policy === 'reviewer' ? `${h.reason}, and no live reviewer grant either` : h.reason });
      continue;
    }
    const r = evaluateReviewerGrant(rec, { branch, headSha: ctx.headSha, contentId: ctx.contentId, issueNum: n, labelName, policy, policyReason: ctx.policyReason || null });
    if (!r.ok) {
      const failed = !r.checks.policy ? 'policy' : !r.checks.marker ? 'marker' : 'head';
      missing.push({ issue: n, failed, reason: `reviewer grant [${SHIP_CONDITION_TAG[failed]}]: ${r.reason}` });
      continue;
    }
    pending.push({ n, g: r.grant, via: r.via });
  }
  if (pending.length > 0) {
    let rt = null;
    try { rt = typeof ctx.roundtrip === 'function' ? ctx.roundtrip() : null; } catch (_) { rt = null; }
    const ok = !!rt && rt.ok === true;
    const why = rt && rt.reason ? rt.reason : 'the CI round-trip could not be read — an unread result is never a pass';
    for (const { n, g, via } of pending) {
      if (ok) {
        granted.push({ issue: n, role: 'reviewer', reviewer: g.reviewer, head: g.head, via,
          migrations: (g.record && g.record.migrations) || null, branch: g.branch, by: g.login, at: g.at });
      } else {
        missing.push({ issue: n, failed: 'roundtrip',
          reason: `reviewer grant [${SHIP_CONDITION_TAG.roundtrip}]: #${n}: ${why}` });
      }
    }
  }
  const order = new Map(list.map((n, i) => [n, i]));
  granted.sort((a, b) => order.get(a.issue) - order.get(b.issue));
  missing.sort((a, b) => order.get(a.issue) - order.get(b.issue));
  return { ok: missing.length === 0, granted, missing };
}

/** The pre-#401 verdict, kept verbatim so a caller passing no ctx sees no change at all. */
function evaluateHumanOnly(list, records, branch, labelName) {
  const granted = [];
  const missing = [];
  for (const n of list) {
    const v = evaluateIssue(records ? records[n] : null, branch, n, labelName);
    if (v.ok) granted.push({ issue: n, branch: v.grant.branch, by: v.grant.login, at: v.grant.at });
    else missing.push({ issue: n, reason: v.reason });
  }
  return { ok: missing.length === 0, granted, missing };
}

function labelNamesOf(record) {
  return ((record && record.labels) || []).map((l) => (l && typeof l === 'object' ? l.name : l));
}

/** The condition names a refusal is prefixed with — P · M · HEAD · R in the issue's own words. */
const SHIP_CONDITION_TAG = Object.freeze({ policy: 'P policy', marker: 'M record', head: 'HEAD', roundtrip: 'R round-trip' });

/**
 * The CI round-trip job (#399's `templates/ci-laravel.yml`, and #494's opt-in block in
 * `templates/ci-node.yml`) is found by NAME PREFIX: its matrix legs are named
 * `Migration round-trip (<engine>)`. Nothing in project.yml names it today (#401
 * risk 1) — a repo that renames the job, or has no such job, cannot pass R, and ships a migration
 * on a human grant exactly as before. STABLE: renaming the template's job breaks this reader.
 */
const ROUNDTRIP_JOB_PREFIX = 'Migration round-trip';

/**
 * #494 — which workflows carry a live job whose `name:` starts with ROUNDTRIP_JOB_PREFIX. A
 * commented line never counts (ci-node ships its job as a commented opt-in block). `readFile(rel)`
 * returns the text or null; `workflows` are file names under .github/workflows. Text-level on
 * purpose — the same reading R does by job name at ship time, without a YAML parser.
 */
function roundtripJobWorkflows({ readFile, workflows, folder = '.github/workflows' }) {
  const re = new RegExp(`^\\s+name:\\s*['"]?${ROUNDTRIP_JOB_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm');
  const dir = String(folder || '.github/workflows').replace(/\/+$/, '');
  return (workflows || []).filter((wf) => {
    const text = readFile(`${dir}/${wf}`);
    return typeof text === 'string' && re.test(text);
  });
}

/**
 * R — did the live CI round-trip pass on the shipped HEAD? Pure: `jobs` is every job of every run
 * at that sha (git.ghRunJobs rows, flattened), or null when any read failed. Passes only when:
 *   - the branch does not edit `.github/workflows/**` (`workflowsTouched`) — a branch that can
 *     rewrite the job that grades it is not graded by it (the same refusal ci-cure makes);
 *   - at least one job named `ROUNDTRIP_JOB_PREFIX…` exists at the sha;
 *   - every distinct leg name has an instance that completed `success` with at least one step that
 *     actually ran (an all-skipped leg proves nothing). A leg that only failed, is still running,
 *     or only skipped fails R and is named. Duplicate instances (a push run and a PR run, or a
 *     cancelled straggler) are fine as long as one instance of the leg genuinely passed.
 * Returns { ok, reason, legs }.
 */
function roundtripVerdict(jobs, opts) {
  const o = opts || {};
  const sha = o.headSha ? String(o.headSha).slice(0, 7) : 'this HEAD';
  if (o.workflowsTouched) {
    return { ok: false, legs: [], reason: `this branch edits .github/workflows/ — a round-trip it can rewrite does not grade it; ship it on a human grant` };
  }
  if (!Array.isArray(jobs)) {
    return { ok: false, legs: [], reason: `the CI jobs at ${sha} could not be read — an unread result is never a pass` };
  }
  const byLeg = new Map();
  for (const j of jobs) {
    if (!j || typeof j.name !== 'string' || !j.name.startsWith(ROUNDTRIP_JOB_PREFIX)) continue;
    if (!byLeg.has(j.name)) byLeg.set(j.name, []);
    byLeg.get(j.name).push(j);
  }
  if (byLeg.size === 0) {
    return { ok: false, legs: [], reason: `no "${ROUNDTRIP_JOB_PREFIX}" job ran at ${sha}` };
  }
  const legs = [];
  const bad = [];
  for (const [name, inst] of byLeg) {
    const passed = inst.some((j) => j.status === 'completed' && j.conclusion === 'success'
      && (Array.isArray(j.steps) ? j.steps.some(stepRanOk) : j.ran === true));
    legs.push({ name, ok: passed });
    if (!passed) {
      const seen = inst.map((j) => (j.status === 'completed'
        ? (j.conclusion === 'success' ? 'success with no step run' : j.conclusion || 'no conclusion')
        : j.status || 'unknown')).join(', ');
      bad.push(`"${name}" did not pass (${seen})`);
    }
  }
  if (bad.length) return { ok: false, legs, reason: `the CI round-trip at ${sha} failed: ${bad.join('; ')}` };
  return { ok: true, legs, reason: '' };
}

/**
 * #457 — the MINT-time half of R. `colab ship` re-reads the round-trip at the head (roundtripVerdict
 * above, through shipMigrationCtx), so a false `ci-roundtrip: pass` never opened the gate — but the
 * grant record itself could still assert a fact its cited run does not contain, and the issue then
 * sat looking "granted" until a ship pass measured it. This applies the same verdict when the record
 * is WRITTEN, so a record that says `pass` is refused unless CI agrees at `rec.head`.
 *
 * Pure: `runs` is every run at the head — `[{ databaseId, workflowName, jobs }]`, `jobs` being
 * git.ghRunJobs rows — or null when the run list could not be read (a run with `jobs: null` is an
 * unread run). Checks, in order:
 *   - the run list and every run's jobs were read (an unread result is never a pass);
 *   - roundtripVerdict over all their jobs is ok — the exact rule ship applies, workflows guard
 *     included, so a record mint can never accept what ship would refuse;
 *   - `ci-run`, when given, resolves to a run id (bare digits, or a `/runs/<id>` URL), names one of
 *     those runs, and that run itself carries a round-trip job — a record must not cite a run that
 *     does not contain the evidence it is cited for, even when a sibling run does.
 * A record whose `ci-roundtrip` is not `pass` is not this function's to judge (it never mints).
 * Returns { ok, reason, verdict }.
 */
function mintRoundtripCheck(rec, runs, opts) {
  const o = opts || {};
  const r = rec || {};
  if (r['ci-roundtrip'] !== 'pass') return { ok: true, reason: '', verdict: null };
  const sha = r.head ? String(r.head).slice(0, 7) : 'the head';
  const no = (reason, verdict = null) => ({ ok: false, reason, verdict });
  let jobs = null;
  if (Array.isArray(runs) && runs.every((x) => x && Array.isArray(x.jobs))) {
    jobs = [];
    for (const x of runs) for (const j of x.jobs) jobs.push({ ...j, workflowName: x.workflowName || null });
  }
  const verdict = roundtripVerdict(jobs, { headSha: r.head, workflowsTouched: !!o.workflowsTouched });
  if (!verdict.ok) {
    const hint = verdict.reason.startsWith('no "') ? ` — this repo's CI must run the template's migrations job before a reviewer grant can record a pass` : '';
    return no(`the record says ci-roundtrip: pass, but ${verdict.reason}${hint}`, verdict);
  }
  if (r['ci-run'] !== undefined && r['ci-run'] !== null && String(r['ci-run']) !== '') {
    const id = parseRunId(r['ci-run']);
    if (id === null) return no(`ci-run "${r['ci-run']}" does not name a run id (digits, or a URL ending /runs/<id>) — a cited run nobody can look up proves nothing`, verdict);
    const cited = runs.find((x) => String(x.databaseId) === id);
    if (!cited) return no(`ci-run ${id} is not a run at ${sha} — the record must cite the run that graded the head it binds`, verdict);
    if (!cited.jobs.some((j) => j && typeof j.name === 'string' && j.name.startsWith(ROUNDTRIP_JOB_PREFIX))) {
      return no(`ci-run ${id} has no "${ROUNDTRIP_JOB_PREFIX}" job — cite the run that carries the round-trip`, verdict);
    }
  }
  return { ok: true, reason: '', verdict };
}

/** A run id from a `ci-run` value — bare digits, or the `/runs/<id>` segment of a run URL — or null. */
function parseRunId(v) {
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/\/runs\/(\d+)(?:[/?#]|$)/);
  return m ? m[1] : null;
}

/** A step that reached a terminal conclusion other than skipped/cancelled — ci-cure.js stepRan. */
function stepRanOk(s) {
  return !!s && s.status === 'completed' && s.conclusion !== 'skipped' && s.conclusion !== 'cancelled';
}

// ============================================================================================
// ROLE-TAGGED GRANTS (#397) and the repo policy that says whether a reviewer may grant (#398).
//
// WHAT THIS ADDS, AND WHAT IT DELIBERATELY DOES NOT. A human grant (above) is a label plus a
// comment, and the comment says nothing about WHO decided: one minted through a dashboard is
// byte-identical to one any trusted account could post. The reviewer role gives that decision a
// shape — a declared reviewer identity, and a REVIEW RECORD (verdict, checklist result, which
// escalation condition was checked, the CI round-trip result, the reviewed HEAD) — so a later
// reader can check the review rather than trust the comment.
//
// HOW SHIP READS IT (#401). liveGrants()/evaluateIssue() above read ONLY the human marker, and the
// reviewer marker is built so GRANT_RE can never match it (different leading emoji — the same
// collision discipline as grant vs revoke). evaluateShipSet() above honours a reviewer grant only
// when given a ctx, and then only with all four of P (policy) · M (this block's record) · HEAD ·
// R (live CI round-trip) — evaluateReviewerGrant() below is its P/M/HEAD half.
//
// THE REVIEWER IDENTITY IS DECLARED, NOT ATTESTED. The only anti-forgery properties are the same
// two the human grant has — the label needs write/triage permission, and TRUSTED_ASSOCIATIONS on
// read. A reader must not treat `reviewer:` as proof of who reviewed; it is who the grant SAYS
// reviewed. Likewise `ci-roundtrip:` is the reviewer's report — a gate should re-verify CI for
// `head` itself rather than rely on the recorded value.
// ============================================================================================

// The reviewer grant's wire format — mark, regex, fence, field table — lives in codec/grants.js
// (#498). GRANT_RE (the human marker, the one today's ship gate reads) never matches it: distinct
// leading emoji, on purpose.
const REVIEW_GRANT_MARK = codec.REVIEW_GRANT_MARK;
const REVIEWER_ROLE = codec.REVIEWER_ROLE;
const GRANT_ROLES = Object.freeze(['human', REVIEWER_ROLE]);
const REVIEW_GRANT_RE = codec.REVIEW_GRANT_RE;
const REVIEW_RECORD_FENCE = codec.REVIEW_RECORD_FENCE;
const REVIEW_RECORD_VERSION = codec.REVIEW_RECORD_VERSION;
const SHA40_RE = /^[0-9a-f]{40}$/;
/** Every key a v1 record may carry, and what each accepts (codec/grants.js). */
const REVIEW_RECORD_FIELDS = codec.REVIEW_RECORD_FIELDS;
const REVIEW_RECORD_KEYS = new Set(REVIEW_RECORD_FIELDS.map((f) => f.key));

/**
 * Validate a record object (key → string) — from a parsed comment or from CLI flags, the SAME
 * function for both, so the mint path and the read path can never disagree about what is valid.
 * `marker` (optional) is the parsed first line; when given, `head` and `reviewer` must agree with
 * it — a record reviewing one sha under a marker naming another is not a review of anything.
 *
 * Returns { valid, passing, problems }. VALID = well-formed. PASSING = valid AND the review said
 * yes on every axis (approve · checklist pass · escalation clear · CI round-trip pass). The two are
 * separate because a well-formed failing review is a real, recordable outcome — just never a grant.
 */
function validateReviewRecord(rec, marker) {
  const problems = [];
  const r = rec && typeof rec === 'object' ? rec : {};
  for (const k of Object.keys(r)) {
    if (!REVIEW_RECORD_KEYS.has(k)) problems.push(`unknown key "${k}" — a v${REVIEW_RECORD_VERSION} review record has no such field`);
  }
  for (const f of REVIEW_RECORD_FIELDS) {
    const has = Object.prototype.hasOwnProperty.call(r, f.key) && r[f.key] !== undefined && r[f.key] !== null && String(r[f.key]) !== '';
    if (!has) {
      if (f.required) problems.push(`missing "${f.key}"`);
      continue;
    }
    const v = String(r[f.key]);
    if (f.values && !f.values.includes(v)) problems.push(`"${f.key}" is ${JSON.stringify(v)}, expected ${f.values.join(' | ')}`);
    if (f.re && !f.re.test(v)) problems.push(`"${f.key}" is ${JSON.stringify(v)}, expected ${f.hint}`);
  }
  if (r['checklist-items'] && /^\d+\/\d+$/.test(r['checklist-items'])) {
    const [a, b] = String(r['checklist-items']).split('/').map(Number);
    if (b === 0 || a > b) problems.push(`"checklist-items" is ${r['checklist-items']} — N must be ≤ M and M > 0`);
  }
  if (marker) {
    if (r.head && marker.head !== r.head) problems.push(`record head ${String(r.head).slice(0, 7)} differs from the marker's head ${String(marker.head).slice(0, 7)}`);
    if (r.reviewer && marker.reviewer !== r.reviewer) problems.push(`record reviewer "${r.reviewer}" differs from the marker's reviewer "${marker.reviewer}"`);
    if (marker.role !== REVIEWER_ROLE) problems.push(`marker role is "${marker.role}", expected "${REVIEWER_ROLE}"`);
    if (!SHA40_RE.test(String(marker.head || ''))) problems.push(`marker head "${marker.head}" is not a full 40-hex sha`);
  }
  const valid = problems.length === 0;
  const passing = valid && r.verdict === 'approve' && r.checklist === 'pass'
    && r['escalation-result'] === 'clear' && r['ci-roundtrip'] === 'pass';
  return { valid, passing, problems };
}

/** #457 — the checklist the migration-review skill walks has this many items, so a record's
 *  `checklist-items` is `<passed>/10`. Kept in step with skills/migration-review/SKILL.md (a test
 *  reads the skill and pins it). */
const REVIEW_CHECKLIST_ITEMS = 10;

/**
 * #457 — record checks that apply only when a grant is MINTED, never when one is read. They are
 * kept out of validateReviewRecord on purpose: that function is also ship's read path, and a
 * grant recorded under an older, shorter checklist must not change meaning after the fact (ship
 * re-verifies everything that matters — HEAD and the live round-trip — on its own). A new record,
 * though, must be counted against the checklist that exists today:
 *   - `checklist-items`, when given, has denominator REVIEW_CHECKLIST_ITEMS;
 *   - `checklist: pass` with `checklist-items` N/M needs N = M — a pass with an item failing is a
 *     contradiction, the same way a grant carrying a failing review is.
 * Returns a list of problems ([] = fine).
 */
function mintRecordProblems(rec) {
  const r = rec || {};
  const problems = [];
  const items = r['checklist-items'];
  if (items === undefined || items === null || !/^\d+\/\d+$/.test(String(items))) return problems;
  const [a, b] = String(items).split('/').map(Number);
  if (b !== REVIEW_CHECKLIST_ITEMS) {
    problems.push(`"checklist-items" is ${items} — the migration-review checklist has ${REVIEW_CHECKLIST_ITEMS} items, so the record is <passed>/${REVIEW_CHECKLIST_ITEMS}`);
  }
  if (r.checklist === 'pass' && a !== b) {
    problems.push(`"checklist" is pass but "checklist-items" is ${items} — a pass means every item passed`);
  }
  return problems;
}

/** Why a VALID record is not passing, as one line — or '' when it passes. */
function reviewRecordFailure(rec) {
  const why = [];
  if (rec.verdict !== 'approve') why.push(`verdict ${rec.verdict}`);
  if (rec.checklist !== 'pass') why.push(`checklist ${rec.checklist}`);
  if (rec['escalation-result'] !== 'clear') why.push(`escalation ${rec.escalation} ${rec['escalation-result']}`);
  if (rec['ci-roundtrip'] !== 'pass') why.push(`CI round-trip ${rec['ci-roundtrip']}`);
  return why.join(', ');
}

/**
 * The exact reviewer-grant comment body: marker line, blank line, fenced record. Keep in lockstep
 * with REVIEW_GRANT_RE and parseReviewRecord. `rec` must carry at least role/reviewer/head; the
 * caller (tools/colab) validates it with validateReviewRecord BEFORE calling this.
 */
function reviewGrantCommentBody(branch, host, iso, rec) {
  // Only the v1 fields are written — an unknown key on `rec` never reaches the comment.
  const record = {};
  for (const f of REVIEW_RECORD_FIELDS) if (Object.prototype.hasOwnProperty.call(rec, f.key)) record[f.key] = rec[f.key];
  return codec.encodeReviewGrant({ role: rec.role, reviewer: rec.reviewer, branch, head: rec.head, host, at: iso, record });
}

/**
 * Parse a reviewer-grant comment body → { marker, record, problems } or null when the first line
 * is not a reviewer-grant marker at all. The codec (`decodeReviewGrant`) reads the syntax; this adds
 * validateReviewRecord's findings. A marker with no record block, or a block with a malformed line,
 * returns problems — never a record silently missing fields.
 */
function parseReviewGrant(body) {
  const d = codec.decodeReviewGrant(body);
  if (!d) return null;
  const marker = { role: d.role, reviewer: d.reviewer, branch: d.branch, head: d.head, host: d.host, at: d.at };
  if (!d.record) return { marker, record: null, problems: d.problems };
  const v = validateReviewRecord(d.record, marker);
  return { marker, record: d.record, problems: [...d.problems, ...v.problems] };
}

/**
 * Every live grant of EVERY role — the human ones liveGrants() returns, plus reviewer grants —
 * after the same revoke rule (a revoke cancels every earlier grant, whichever role, whoever posted
 * it). Oldest-first. Reviewer entries carry { role, reviewer, head, record, problems, valid,
 * passing }; human entries carry role 'human'. For listing and for evaluateReviewerGrant — the
 * ship gate's evaluateIssue deliberately keeps reading liveGrants() (human only).
 */
function liveGrantRecords(comments) {
  const list = Array.isArray(comments) ? comments : [];
  const sorted = [...list].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  let lastRevokeAt = null;
  for (const c of sorted) {
    if (REVOKE_RE.test(String(c.body || '').trim())) {
      if (lastRevokeAt === null || c.createdAt > lastRevokeAt) lastRevokeAt = c.createdAt;
    }
  }
  const out = [];
  for (const c of sorted) {
    const at = c.createdAt;
    if (lastRevokeAt !== null && lastRevokeAt > at) continue;
    const body = String(c.body || '').trim();
    const base = { at, login: (c.author && c.author.login) || '', authorAssociation: c.authorAssociation || '' };
    const h = body.match(GRANT_RE);
    if (h) { out.push({ role: 'human', branch: h[1], host: h[2], ...base }); continue; }
    const r = parseReviewGrant(body);
    if (r) {
      const v = r.record ? validateReviewRecord(r.record, r.marker) : { valid: false, passing: false };
      out.push({
        role: r.marker.role, reviewer: r.marker.reviewer, branch: r.marker.branch, head: r.marker.head,
        host: r.marker.host, ...base, record: r.record, problems: r.problems,
        valid: r.problems.length === 0 && v.valid, passing: r.problems.length === 0 && v.passing,
      });
    }
  }
  return out;
}

/**
 * #508 — the CONTENT ID of a branch's migration files: what a reviewer actually reviewed. Pure:
 * `entries` is `[{ path, blob }]`, one per migration path the branch changes against its base
 * (tools/colab newMigrations — the same rule the gate fires on), `blob` the git blob id of that
 * path at the head, or null when the head deletes it. The id is a sha256 over the SORTED
 * `path<TAB>blob` lines, so it is independent of listing order and of everything outside those
 * files: a merge-of-trunk sync, or any commit that leaves every migration byte-identical, keeps
 * it; editing, adding, removing or renaming a migration changes it. Returns null for an empty or
 * unreadable set — there is nothing to bind, and null never equals a recorded id.
 */
function migrationContentId(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const lines = [];
  for (const e of entries) {
    if (!e || typeof e.path !== 'string' || e.path === '') return null;
    const blob = e.blob == null ? '-' : String(e.blob).toLowerCase();
    if (blob !== '-' && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(blob)) return null;
    lines.push(`${e.path}\t${blob}\n`);
  }
  lines.sort();
  return crypto.createHash('sha256').update(lines.join('')).digest('hex');
}

/**
 * #508 — `git ls-tree -z <sha> -- <paths…>` output → migrationContentId's entries, one per path in
 * `paths` (a path the tree lacks is a deletion: blob null). Pure, so the parse is testable without
 * the CLI; tools/colab migrationContentAt runs the git half.
 */
function migrationEntriesFromLsTree(stdout, paths) {
  const blobs = new Map();
  for (const rec of String(stdout || '').split('\0')) {
    const m = rec.match(/^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/);
    if (m) blobs.set(m[2], m[1]);
  }
  return (paths || []).map((p) => ({ path: p, blob: blobs.get(p) || null }));
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * The binding of a grant to what the branch now is. A human grant is branch-bound, not HEAD-bound
 * (unchanged since #98) → unbound, ok. A reviewer grant needs `branchHeadSha` to be a full 40-hex
 * sha (R reads CI there; "could not confirm the HEAD" is never read as a match, never a prefix
 * match), and then binds one of two ways:
 *   - its record names `migrations` (#508) → CONTENT-bound: ok when the head IS the reviewed head,
 *     or when `contentId` — migrationContentId at the head — equals the recorded id. A sync that
 *     only merges trunk in keeps the grant; any change to a migration file voids it.
 *   - no `migrations` (a record minted before #508) → HEAD-bound, exactly as before: only the
 *     reviewed commit itself.
 * Returns { bound, ok, via: 'head' | 'content' | null, reason }.
 */
function grantHeadBinding(grant, branchHeadSha, contentId) {
  if (!grant || grant.role === 'human' || grant.role === undefined) return { bound: false, ok: true, via: null, reason: '' };
  const want = String(grant.head || '').toLowerCase();
  const have = String(branchHeadSha || '').toLowerCase();
  if (!SHA40_RE.test(have)) {
    return { bound: true, ok: false, via: null, reason: `cannot confirm the branch HEAD (${have ? `"${have}" is not a full sha` : 'no sha given'}) — a reviewer grant is judged at one commit` };
  }
  if (want === have) return { bound: true, ok: true, via: 'head', reason: '' };
  const recorded = grant.record && grant.record.migrations ? String(grant.record.migrations).toLowerCase() : '';
  if (!recorded) {
    return { bound: true, ok: false, via: null, reason: `reviewer grant is bound to ${want.slice(0, 7)}, branch is at ${have.slice(0, 7)} — a new commit voids it (the record names no migration content id, so it binds the HEAD alone)` };
  }
  const now = String(contentId || '').toLowerCase();
  if (!SHA256_RE.test(now)) {
    return { bound: true, ok: false, via: null, reason: `reviewer grant covers migration content ${recorded.slice(0, 12)}, and the content at ${have.slice(0, 7)} could not be read — an unread id is never a match` };
  }
  if (now !== recorded) {
    return { bound: true, ok: false, via: null, reason: `reviewer grant covers migration content ${recorded.slice(0, 12)} (reviewed at ${want.slice(0, 7)}), the branch at ${have.slice(0, 7)} carries ${now.slice(0, 12)} — a migration file changed since the review, which voids it` };
  }
  return { bound: true, ok: true, via: 'content', reason: '' };
}

/** `migration-grant:` values, in project.yml (#398). Absent = human, today's behaviour. */
const GRANT_POLICIES = Object.freeze(['human', 'reviewer']);

/**
 * `migration-grant:` from a parsed project.yml → { policy, declared, valid, reason }. A flat key,
 * NOT nested under `migrations:` (which stays a list of path prefixes — three readers depend on
 * that shape, and a map there would fail every descriptor not yet migrated). An invalid value is
 * read as `human` — the stricter reading, same posture as parseShipBatch — and `valid: false` so
 * the audit fails it.
 */
function parseGrantPolicy(doc) {
  const has = !!doc && Object.prototype.hasOwnProperty.call(doc, 'migration-grant');
  const raw = has ? doc['migration-grant'] : undefined;
  if (!has || raw === null || raw === undefined) {
    return { policy: 'human', declared: false, valid: true, reason: 'migration-grant absent — human grants only' };
  }
  const v = typeof raw === 'string' ? raw.trim() : raw;
  if (typeof v === 'string' && GRANT_POLICIES.includes(v)) {
    return { policy: v, declared: true, valid: true, reason: `migration-grant: ${v}` };
  }
  return { policy: 'human', declared: true, valid: false,
    reason: `migration-grant is ${JSON.stringify(raw)}, expected ${GRANT_POLICIES.join(' | ')} (omit for human)` };
}

/**
 * The reviewer-grant verdict for one issue — P, M and HEAD of the ship rule; evaluateShipSet()
 * (#401) calls it and adds R. `ctx` = { branch, headSha, contentId, issueNum, labelName, policy } where
 * `contentId` (#508) is migrationContentId at `headSha` (grantHeadBinding), and
 * `policy` is the resolved policy (repo key > machine-level > human, #598) and `policyReason` its
 * source sentence when the machine level is in play. Checks, cheapest/most-fundamental first, each with its
 * own reason: read failed · not open · no label · policy not `reviewer` · no live reviewer grant ·
 * branch mismatch · untrusted author · record invalid · record not passing · HEAD binding.
 * The CI round-trip is checked here only as RECORDED; re-verifying it against live CI for `head`
 * is the gate's job. Returns { ok, grant, reason, checks: { policy, marker, head } }.
 */
function evaluateReviewerGrant(record, ctx) {
  const c = ctx || {};
  const issue = c.issueNum;
  const checks = { policy: false, marker: false, head: false };
  const no = (reason, grant = null) => ({ issue, ok: false, grant, reason, checks });
  if (!record) return no(`#${issue} could not be read from the tracker — a failed read is never a grant`);
  if (record.state !== 'OPEN') return no(`#${issue} is ${record.state || 'not open'} — a grant expires when its issue closes`);
  const labelNames = (record.labels || []).map((l) => (l && typeof l === 'object' ? l.name : l));
  if (!labelNames.includes(c.labelName)) return no(`#${issue} does not carry the \`${c.labelName}\` label`);
  // #598: `policyReason` is set only where the machine level is in play (a machine value, a repo
  // opt-out, an unusable machine record) — it names the source. Otherwise the text is the pre-#596 one.
  if (c.policy !== 'reviewer') {
    return no(c.policyReason
      ? `${c.policyReason} — a reviewer grant is honoured only where the policy resolves to reviewer`
      : `this repo's migration-grant policy is "${c.policy || 'human'}" — a reviewer grant is honoured only under migration-grant: reviewer`);
  }
  checks.policy = true;
  const reviewer = liveGrantRecords(record.comments).filter((g) => g.role !== 'human');
  if (reviewer.length === 0) return no(`#${issue} has no live reviewer grant (revoked, or never posted)`);
  const g = reviewer[reviewer.length - 1];
  if (g.branch !== c.branch) return no(`#${issue}'s reviewer grant is bound to branch "${g.branch}", not "${c.branch}"`, g);
  if (!TRUSTED_ASSOCIATIONS.has(g.authorAssociation)) {
    return no(`#${issue}'s reviewer grant was posted by ${g.login || '(unknown)'} (${g.authorAssociation || 'unknown association'}) — not a repo owner/member/collaborator`, g);
  }
  if (!g.valid) return no(`#${issue}'s reviewer grant has an invalid review record: ${(g.problems || []).join('; ') || 'unreadable'}`, g);
  if (!g.passing) return no(`#${issue}'s review record does not pass: ${reviewRecordFailure(g.record)}`, g);
  checks.marker = true;
  const hb = grantHeadBinding(g, c.headSha, c.contentId);
  if (!hb.ok) return no(`#${issue}: ${hb.reason}`, g);
  checks.head = true;
  return { issue, ok: true, grant: g, via: hb.via, reason: '', checks };
}

module.exports = {
  GRANT_MARK, REVOKE_MARK, GRANT_RE, REVOKE_RE,
  grantCommentBody, revokeCommentBody,
  liveGrants, TRUSTED_ASSOCIATIONS,
  evaluateIssue, evaluateShipSet, narrowShipSet,
  // #397 — role-tagged grants
  REVIEW_GRANT_MARK, REVIEW_GRANT_RE, REVIEWER_ROLE, GRANT_ROLES,
  REVIEW_RECORD_FENCE, REVIEW_RECORD_FIELDS,
  validateReviewRecord, reviewRecordFailure, reviewGrantCommentBody, parseReviewGrant,
  liveGrantRecords, grantHeadBinding, evaluateReviewerGrant,
  // #508 — bind to the reviewed migration content, not the HEAD
  migrationContentId, migrationEntriesFromLsTree,
  // #398 — repo policy
  GRANT_POLICIES, parseGrantPolicy,
  // #401 — ship honours a reviewer grant
  ROUNDTRIP_JOB_PREFIX, roundtripVerdict, SHIP_CONDITION_TAG,
  // #494 — the audit's check that R is reachable at all
  roundtripJobWorkflows,
  // #457 — the mint-time checks
  REVIEW_CHECKLIST_ITEMS, mintRecordProblems, mintRoundtripCheck, parseRunId,
};
