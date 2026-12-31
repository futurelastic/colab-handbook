'use strict';
/**
 * tools/lib/ci-forgejo.js — the forge engine on a Forgejo (or Gitea) remote (#678, #681). The owner's
 * ruling on #678 was "landing only": on a Forgejo remote the CLI reads CI so `colab ship` can land
 * code, and writes nothing to the forge's issue tracker (claims, readiness, holds and
 * close-with-evidence stay frozen per #604/#608 — the adopter's own tracker layer owns them there).
 * #681 adds the release half: `colab release cut` / `release finalize` (human bar) / `promote` read CI
 * here and publish the release object here. So this module implements `tracker.FORGE_METHODS`:
 *   ciVerdict     — the CI verdict at a commit (below);
 *   runsAtRef     — the rows at a batch head (#742): the same status read, ignoring the ref;
 *   issueListAll  — a READ of every issue (switch markers, the release hold, an existing tracking
 *                   record), in the GitHub adapter's shape; nothing here writes an issue;
 *   issueView / commentView — (#740) READS of one issue (its comments and state: the executor's
 *                   claim a hand-off land checks) and of one comment by id (the hand-off itself);
 *   releaseView / releaseCreate — the release object for a tag (`/releases`).
 * Plus three reads that are NOT contract (forge-shaped, like the GitHub adapter's raw run lists):
 * `ciRunsAt` (the status rows at a commit), `ciRunsSince` (rows for every commit on a branch since a
 * day — finalize's trunk window) and `blockedBy` (an issue's dependencies — a tracking record's
 * regression edges). #765 adds two more READS for ship's red-trunk doors — `authorAssociation` (a
 * login's collaborator permission, as the trust class a grant reader checks) and `labelActors` (who
 * added a label, from the issue timeline) — plus the pure `jobFromRow`/`runsFromRows`, which turn status
 * rows into the job and run rows the cure rule and the release-only door read. Still no write: a CI
 * grant on a forge is posted in the forge's own UI and only READ here (#678's ruling).
 *
 * The CI read: the commit's COMBINED status, `GET {api}/repos/{owner}/{repo}/commits/{sha}/status`,
 * which already holds the newest status per context. Each status becomes one row in the shape
 * tools/lib/git.js summarizes for GitHub runs (`context` is the workflow name), and the verdict is
 * `git.summarizeRunsForCommit` over those rows — the same all-quantifier rule, so a forge cannot
 * read green where GitHub would read red:
 *   pending                       -> status in_progress (not finished: not green yet)
 *   success                       -> completed / success
 *   failure | error | warning | ? -> completed / <state> (only success counts — the allowlist rule)
 * No statuses at all -> `status: 'none'`.
 *
 * Paging (#839, #842): a server's maximum page size (`[api] MAX_RESPONSE_ITEMS`) may be below the
 * PAGE_LIMIT asked for, and some endpoints drop rows after they cut the page, so a short page proves
 * nothing. A paged list ends on an empty page — the workflow runs on `total_count`, which is a real total
 * there — and a list that cannot be read to its end is null. An issue's comments are not paged at all.
 *
 * Any failed read (HTTP error, timeout, bad JSON, a 404
 * for a commit the forge does not have) -> null, which every caller reads as "could not read",
 * never as "none". `databaseId` is always null: a forge status has no run whose jobs `gh run view`
 * could list, so nothing downstream ever reaches for gh with it.
 *
 * #681: a row also carries `event`, read from the context's trailing `(<event>)` — a Forgejo Actions
 * context is `<workflow> / <job> (<event>)`. Additive: the ship verdict never filters on it; release
 * cut's verifying-runs rule (tools/lib/verify-runs.js) does, so a dispatched or scheduled run at the
 * sha (the release workflow itself) is set aside exactly as on GitHub. Gotcha: a combined status
 * keeps only the NEWEST status per context, so a finished row's `createdAt` is when it finished —
 * there is no start time to read. finalize's cut-run check (#566) therefore finds no run "in
 * progress at the cut" on a forge and reports the candidate as cut by hand; that is the honest read.
 *
 * #776: a failed status is not always the last word. Forgejo 15.x has no API route to re-run a run, and a
 * `workflow_dispatch` run of the same workflow at the same sha posts NO commit status — so a flaky push
 * run left the sha RED for good even after a dispatch passed. `foldRunsIntoRows` therefore reads the
 * workflow RUNS at the sha (`GET /actions/runs?head_sha=`) and clears a failed row when the newest run of
 * the SAME workflow is green. It may only clear red, never create it, and any unreadable step leaves the
 * status verdict untouched (fail closed). One fold point (`rowsAt`), so `ciVerdict` (trunk-ci, the ship
 * trunk gate, ci-wait) and `ciRunsAt` (release cut's rows) cannot disagree — except on the EVENT that may
 * clear: the verdict accepts any, the release rows only a verifying event, so release cut's
 * dispatch-aside rule (tools/lib/verify-runs.js) keeps the parity it has on GitHub.
 *
 * The token: read from the environment variable the engine map names (default FORGEJO_TOKEN),
 * inside the child process that makes the request — never on an argument list, never logged. No
 * token is not an error for a read: a public repo's statuses read anonymously; a private one answers
 * 404/401, which is null. A write without a token answers 401/403, which is ok:false.
 *
 * Synchronous like the rest of the CLI: the request runs in a child `node` (global fetch, Node >= 18)
 * through spawnSync; a request body travels on the child's stdin. `withFetcher` is the test seam.
 */

const { spawnSync } = require('child_process');

const PAGE_LIMIT = 50; // Forgejo's default maximum page size
const MAX_PAGES = 10;
const TIMEOUT_MS = 30000;

let _fetcher = null; // test seam only — see withFetcher

// The child: send argv[2] (a method) to argv[1] with the token from the env var COLAB_FORGE_TOKEN_ENV
// names, and stdin as a JSON body when there is one; print {status, body} as JSON on stdout. Network
// failures print {status: 0, error}.
const CHILD = `
const [url, method] = process.argv.slice(1);
const name = process.env.COLAB_FORGE_TOKEN_ENV;
const token = name ? process.env[name] : '';
const headers = { accept: 'application/json' };
if (token) headers.authorization = 'token ' + token;
let input = '';
try { input = require('fs').readFileSync(0, 'utf8'); } catch (_) { input = ''; }
const init = { method: method || 'GET', headers, signal: AbortSignal.timeout(${TIMEOUT_MS - 2000}) };
if (input) { headers['content-type'] = 'application/json'; init.body = input; }
fetch(url, init)
  .then(async (r) => process.stdout.write(JSON.stringify({ status: r.status, body: await r.text() })))
  .catch((e) => process.stdout.write(JSON.stringify({ status: 0, error: String(e && e.message || e) })));
`;

/**
 * `method` `url` (JSON `body` when given) → `{ status, body }` (status 0 = the request never
 * completed). Never throws. The fetcher seam sees `(url, { tokenEnv, method, body })`.
 */
function httpRequest(method, url, tokenEnv, body = null) {
  const payload = body === null || body === undefined ? '' : JSON.stringify(body);
  if (_fetcher) return _fetcher(url, { tokenEnv, method, ...(payload ? { body: payload } : {}) });
  const r = spawnSync(process.execPath, ['-e', CHILD, url, method], {
    encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, input: payload,
    env: { ...process.env, COLAB_FORGE_TOKEN_ENV: tokenEnv || '' },
  });
  if (r.error || r.status !== 0) return { status: 0, body: '' };
  try { const o = JSON.parse(r.stdout || '{}'); return { status: Number(o.status) || 0, body: o.body || '' }; } catch (_) { return { status: 0, body: '' }; }
}

/** GET `url` → `{ status, body }`. Never throws. */
function httpGet(url, tokenEnv) {
  return httpRequest('GET', url, tokenEnv);
}

/** Run `fn` with every HTTP request answered by `fetcher(url, { tokenEnv, method, body })` → `{status, body}`. */
function withFetcher(fetcher, fn) {
  const prev = _fetcher;
  _fetcher = fetcher;
  try { return fn(); } finally { _fetcher = prev; }
}

/** One commit status → one run row in tools/lib/git.js's shape. Pure. */
function statusRow(sha, st) {
  const state = String((st && st.status) || (st && st.state) || '').toLowerCase();
  const done = state !== 'pending' && state !== '';
  const ev = /\(([a-z_]+)\)\s*$/.exec(String((st && st.context) || ''));
  return {
    headSha: sha,
    workflowName: (st && st.context) || null,
    status: done ? 'completed' : 'in_progress',
    conclusion: done ? state : '',
    createdAt: (st && (st.updated_at || st.created_at)) || null,
    updatedAt: (st && (st.updated_at || st.created_at)) || null,
    databaseId: null,
    url: (st && st.target_url) || null,
    ...(ev ? { event: ev[1] } : {}), // #681: `<workflow> / <job> (<event>)`
  };
}

/**
 * #765: one status row → one JOB row, in the shape `gh run view --json jobs` rows take once the CLI has
 * tagged them with their run's `workflowName` (tools/lib/ci-cure.js `shapeJobEvidence` reads it). A forge
 * has no job API, but a Forgejo Actions context already names one job: `<workflow> / <job> (<event>)`.
 * The event comes off the end. The rest splits on the FIRST ` / `, so a job name that itself holds a
 * slash survives. A context with no ` / ` (an external CI's status) is its own workflow and job.
 * `steps` and the timestamps are null ON PURPOSE: a status carries neither, and every rule that needs
 * them (the #321 carve-out, the manifest step proofs) refuses on null — unmeasured, never passed. Pure.
 */
function jobFromRow(row) {
  const ctx = String((row && row.workflowName) || '');
  const ev = /\s*\(([a-z_]+)\)\s*$/.exec(ctx);
  const bare = ev ? ctx.slice(0, ev.index) : ctx;
  const cut = bare.indexOf(' / ');
  const workflowName = cut > 0 ? bare.slice(0, cut).trim() : bare.trim();
  const name = cut > 0 ? bare.slice(cut + 3).trim() : bare.trim();
  return {
    name,
    workflowName,
    workflowId: null,
    event: (row && row.event) || (ev ? ev[1] : null),
    headSha: (row && row.headSha) || null,
    status: row && row.status,
    conclusion: (row && row.conclusion) || '',
    startedAt: null,
    completedAt: null,
    steps: null,
  };
}

/** Conclusions that executed nothing: a run made only of these neither passed nor failed. */
const NEUTRAL_JOB = new Set(['skipped', 'cancelled', 'neutral']);

/**
 * #765: the status rows at one sha → RUN rows, one per workflow, each carrying its `jobs` inline (the
 * jobFromRow rows). The run shape is the one `git.ghRunsForCommit` returns, so the cure rule, the
 * reviewer red set and the release-only door read a forge the way they read GitHub:
 *   - status `in_progress` while any job is pending, else `completed`;
 *   - conclusion `success` when every job succeeded; the first neutral one (skipped/cancelled) when
 *     every job is neutral; else the first red job's conclusion — a run is green only if all of it is;
 *   - `databaseId` is a SYNTHETIC key `status:<workflow>` (a status has no run id). It is not a number,
 *     so nothing can mistake it for a GitHub run id, and the CLI reads the jobs off `jobs`, never by id.
 * Push and pull_request contexts of one workflow are ONE run here, as GitHub's newest-run-per-workflow
 * makes them one head; the jobs keep their own `event`, and the cure rule's index already treats two
 * instances of one job at one sha (a passing and a failing one refuse). `[]` for no rows; null for null. Pure.
 */
function runsFromRows(rows) {
  if (rows === null || rows === undefined) return null;
  if (!Array.isArray(rows)) return null;
  const by = new Map();
  for (const r of rows) {
    const j = jobFromRow(r);
    const key = j.workflowName;
    if (!by.has(key)) by.set(key, { headSha: j.headSha, events: [], jobs: [] });
    const run = by.get(key);
    run.jobs.push(j);
    if (j.event && !run.events.includes(j.event)) run.events.push(j.event);
  }
  const out = [];
  for (const [workflowName, run] of by) {
    const pending = run.jobs.some((j) => j.status !== 'completed');
    const red = run.jobs.find((j) => j.status === 'completed' && j.conclusion !== 'success' && !NEUTRAL_JOB.has(j.conclusion));
    const anyOk = run.jobs.some((j) => j.conclusion === 'success');
    // No red, nothing pending: success when any job passed (a skipped job beside it is how GitHub
    // concludes a run too), else every job was neutral and the run is that neutral conclusion.
    const conclusion = pending ? '' : red ? red.conclusion : anyOk ? 'success' : run.jobs[0].conclusion;
    out.push({
      workflowName,
      workflowId: null,
      databaseId: `status:${workflowName}`,
      headSha: run.headSha,
      event: run.events.length === 1 ? run.events[0] : null,
      status: pending ? 'in_progress' : 'completed',
      conclusion,
      jobs: run.jobs,
    });
  }
  return out;
}

/**
 * #765: a Forgejo collaborator permission → the GitHub `authorAssociation` class the grant readers
 * trust (tools/lib/trust-humans.js TRUSTED_ASSOCIATIONS). The repo owner (or `owner` permission) is
 * OWNER; `admin`/`write` is COLLABORATOR — stricter than GitHub, whose COLLABORATOR covers any invited
 * level, and the label half of a grant needs write anyway; `read`/`none` is NONE. Unknown or unread is
 * '' — not a trusted class, so a grant from it refuses. Pure.
 */
function associationFrom(login, ownerLogin, permission) {
  if (login && ownerLogin && String(login).toLowerCase() === String(ownerLogin).toLowerCase()) return 'OWNER';
  const p = String(permission || '').toLowerCase();
  if (p === 'owner') return 'OWNER';
  if (p === 'admin' || p === 'write') return 'COLLABORATOR';
  if (p === 'read' || p === 'none') return 'NONE';
  return '';
}

/**
 * #765: who ADDED `label` to an issue, oldest first, from Forgejo's issue timeline — the shape
 * `git.ghIssueLabelActors` returns. A `label` timeline entry with body `1` is an add; anything else (a
 * removal) is not an applier. Pure; null when the pages are not a list.
 */
function labelAddersFrom(entries, label) {
  if (!Array.isArray(entries)) return null;
  return entries
    .filter((e) => e && String(e.type || '') === 'label' && e.label && e.label.name === label && String(e.body || '') === '1')
    .map((e) => (e.user && e.user.login) || '')
    .filter(Boolean);
}

/** A run's number as a status `target_url` names it: `.../actions/runs/<N>[/jobs/<M>]`, or null. Pure. */
function runNumberFromUrl(url) {
  const m = /\/actions\/runs\/(\d+)(?:\/|\?|#|$)/.exec(String(url || ''));
  return m ? Number(m[1]) : null;
}

/** A run's order key: `index_in_repo` (what the URL carries), else `id`; null when neither is a number. Pure. */
function runKey(r) {
  if (r && Number.isFinite(Number(r.index_in_repo)) && r.index_in_repo !== null && r.index_in_repo !== '') return Number(r.index_in_repo);
  if (r && Number.isFinite(Number(r.id)) && r.id !== null && r.id !== '') return Number(r.id);
  return null;
}

/**
 * #818: a run's REAL trigger, which is not always `event`. Forgejo reports a scheduled (nightly) run
 * as `event: "push"` with `trigger_event: "schedule"` — `event` is the workflow's own trigger
 * declaration, while `trigger_event` is what actually fired it (the cron), so a nightly would
 * masquerade as a push everywhere `event` is read. Report `trigger_event` when the forge gives one
 * (a non-empty string), else `event`; null when neither is a string. A run the forge reports the old
 * way (no `trigger_event`) reads exactly as before. Pure.
 */
function runTrigger(r) {
  const te = r && r.trigger_event;
  if (typeof te === 'string' && te) return te;
  return (r && typeof r.event === 'string' && r.event) || null;
}

/**
 * #776: clear failed status rows that a later green run of the same workflow supersedes. `rows` are
 * statusRow rows at `sha`; `runs` the Forgejo `workflow_runs` at that sha (null = the read failed).
 *   - Only a COMPLETED, non-success row can be cleared; pending, success and unreadable rows pass through.
 *   - A row's own run is the one its `target_url` names; its workflow is that run's `workflow_id` (the
 *     file). A row whose run cannot be found stays as it was.
 *   - The row clears when the NEWEST run of that workflow (among `events`, when given) at `sha` is
 *     `success` and is newer than the row's own run. A newer run that failed, was cancelled or is still
 *     going keeps it red — newest per workflow, as GitHub folds it.
 * A cleared row keeps its context and event, reads `completed`/`success`, and carries `clearedBy`.
 * Never adds a row, never turns green into red. Pure; the same `rows` array back when nothing clears.
 *
 * #821: the row's `event` is corrected to its own run's REAL trigger (`runTrigger`) whenever the two
 * differ. A status context's trailing `(<event>)` is the workflow's trigger DECLARATION, not what fired
 * this run: Forgejo labels a scheduled nightly's status `(push)`, so every rule that matches on
 * `schedule` (verify-runs.js `setAsideReason`, release-cut.js `DOWNSTREAM_EVENTS`) missed it and a red
 * nightly read as a red push. `readAt` reads the runs only when a row failed, so a green or pending
 * nightly still passes through unchanged; a row whose run is not found keeps today's event.
 */
function foldRunsIntoRows(rows, runs, { sha = null, events = null } = {}) {
  if (!Array.isArray(rows) || !Array.isArray(runs)) return rows;
  const want = sha ? String(sha).toLowerCase() : null;
  const atSha = runs.filter((r) => r && typeof r === 'object' && (!want || !r.commit_sha || String(r.commit_sha).toLowerCase() === want));
  let changed = false;
  const out = rows.map((row) => {
    if (!row) return row;
    const n = runNumberFromUrl(row.url);
    const own = n === null ? null : (atSha.find((r) => Number(r.index_in_repo) === n) || atSha.find((r) => (r.index_in_repo === undefined || r.index_in_repo === null) && Number(r.id) === n));
    // #821: report the run's real trigger in place of the context's declared one. A row with no event
    // of its own (an external CI's status) is left alone — it counts today and still counts.
    let corrected = row;
    if (own && typeof row.event === 'string' && row.event) {
      const trigger = runTrigger(own);
      if (typeof trigger === 'string' && trigger && trigger !== row.event) {
        corrected = { ...row, event: trigger };
        changed = true;
      }
    }
    if (corrected.status !== 'completed' || corrected.conclusion === 'success') return corrected;
    const wf = own && own.workflow_id ? String(own.workflow_id) : '';
    const ownKey = own ? runKey(own) : null;
    if (!wf || ownKey === null) return corrected;
    let newest = null;
    for (const r of atSha) {
      if (String(r.workflow_id || '') !== wf) continue;
      if (Array.isArray(events) && !events.includes(String(runTrigger(r) || ''))) continue;
      const k = runKey(r);
      if (k !== null && (newest === null || k > newest.k)) newest = { k, r };
    }
    if (!newest || newest.k <= ownKey || String(newest.r.status || '').toLowerCase() !== 'success') return corrected;
    changed = true;
    return { ...corrected, status: 'completed', conclusion: 'success',
      clearedBy: { runId: newest.r.id === undefined ? null : newest.r.id, event: runTrigger(newest.r), url: newest.r.html_url || null, was: corrected.conclusion || null } };
  });
  return changed ? out : rows;
}

/**
 * #781: what the ship trunk-CI row sets aside on a forge, mirroring what verify-runs.js does for GitHub runs.
 * `rows` are statusRows at `sha`; `runs` the workflow runs at it (null = unread); `policy` is
 * `verifyRuns.parsePolicy`'s `{gate, ignore}`. Two rules, in this order:
 *   1. NAME: a row whose workflow (the context's part before ` / `, the workflow's `name:`) is in
 *      `ship-ignore-workflows`, or outside `ship-gate-workflows` when that list is declared, is set aside.
 *      Only the name rules — the forge verdict never filtered on event (see the header), and still does not.
 *   2. TAG: a FAILED row whose own run is positively a tag-push run is not trunk's verdict — the tag only
 *      points at the commit — and is set aside, unless another run of the same workflow at the sha is not
 *      a tag run (that status may have been overwritten by the tag run: unknowable, so it stays counted).
 *      `refKindOf(run)` answers 'tag' | 'branch' | null. A failed row whose run's ref cannot be told stays
 *      counted (red fails closed) and rides along in `unreadRef`, so the detail can say why.
 * Returns `{ counted, setAside, unreadRef }`; each set-aside row carries `setAsideWhy`. Pure.
 */
function setAsideForTrunk(rows, runs, { policy = null, sha = null, refKindOf = () => null } = {}) {
  if (!Array.isArray(rows)) return { counted: rows, setAside: [], unreadRef: [] };
  const verifyRuns = require('./verify-runs');
  const want = sha ? String(sha).toLowerCase() : null;
  const atSha = Array.isArray(runs)
    ? runs.filter((r) => r && typeof r === 'object' && (!want || !r.commit_sha || String(r.commit_sha).toLowerCase() === want))
    : [];
  const counted = [];
  const setAside = [];
  const unreadRef = [];
  for (const row of rows) {
    const why = policy ? verifyRuns.setAsideReason({ workflowName: jobFromRow(row).workflowName }, { gate: policy.gate || null, ignore: policy.ignore || [] }) : null;
    if (why) { setAside.push({ ...row, setAsideWhy: why }); continue; }
    if (row && row.status === 'completed' && row.conclusion !== 'success' && !NEUTRAL_JOB.has(row.conclusion)) {
      const n = runNumberFromUrl(row.url);
      const own = n === null ? null : (atSha.find((r) => Number(r.index_in_repo) === n) || atSha.find((r) => (r.index_in_repo === undefined || r.index_in_repo === null) && Number(r.id) === n));
      if (own) {
        const kind = refKindOf(own);
        if (kind === 'tag') {
          const wf = String(own.workflow_id || '');
          const others = atSha.filter((r) => r !== own && String(r.workflow_id || '') === wf && refKindOf(r) !== 'tag');
          if (!others.length) { setAside.push({ ...row, setAsideWhy: `tag-push run${own.prettyref ? ` of ${own.prettyref}` : ''} — a tag points at this commit, it is not the branch's verdict` }); continue; }
        } else if (kind === null) {
          unreadRef.push(row.workflowName || 'unnamed');
        }
      }
    }
    counted.push(row);
  }
  return { counted, setAside, unreadRef };
}

/**
 * #783: a Forgejo workflow RUN's file name — `workflow_id` is the file (`ci-heavy.yml`); tolerate a
 * directory prefix or an `@ref` suffix some versions add. '' when it names nothing. Pure.
 */
function runWorkflowFile(run) {
  const w = String((run && run.workflow_id) || '').split('@')[0];
  return w.split('/').pop() || '';
}

/**
 * #783: the heavy lane's runs at `sha` in the GitHub run-row shape `integrationProfile.heavyVerdict` reads
 * (`{status, conclusion, createdAt, updatedAt, databaseId, workflowName, event, url, headSha}`), from the
 * Forgejo `workflow_runs` list. A heavy run is found by its workflow FILE (`file`, bare name): a
 * `workflow_dispatch` run posts no commit status, so the status rows the CI verdict reads can never show
 * it. Forgejo's run `status` carries the outcome: success / failure / cancelled / skipped are finished,
 * anything else (running, waiting, blocked …) is in flight. `runs` null (unread) → null, never "none".
 * #818: `event` carries the run's REAL trigger (`runTrigger` — `trigger_event` when the forge gives
 * one, else `event`), so a nightly reads `schedule` and `withoutScheduledRows` can drop it; before
 * this a nightly read `push` and vouched for a release. `workflowName` is the file, which is how the
 * caller's `name:` filter is bypassed on a forge. Pure.
 */
function heavyRowsFromRuns(runs, file, { sha = null } = {}) {
  if (!Array.isArray(runs)) return null;
  const want = sha ? String(sha).toLowerCase() : null;
  const base = String(file || '').split('/').pop();
  const out = [];
  for (const r of runs) {
    if (!r || typeof r !== 'object') continue;
    if (want && r.commit_sha && String(r.commit_sha).toLowerCase() !== want) continue;
    if (runWorkflowFile(r) !== base) continue;
    const st = String(r.status || '').toLowerCase();
    const done = st === 'success' || st === 'failure' || st === 'cancelled' || st === 'skipped';
    out.push({
      workflowName: base,
      headSha: r.commit_sha || want,
      event: runTrigger(r),
      status: done ? 'completed' : 'in_progress',
      conclusion: done ? st : '',
      createdAt: r.created || r.started || null,
      updatedAt: r.updated || r.stopped || r.created || null,
      databaseId: r.index_in_repo !== undefined && r.index_in_repo !== null ? r.index_in_repo : (r.id === undefined ? null : r.id),
      url: r.html_url || null,
    });
  }
  return out;
}

/**
 * #826: Forgejo (v15, `GetCombinedCommitStatusByRef`) answers a commit that has NO status with an
 * empty struct — `{"total_count": 0, "statuses": null, …}` — which is `none`, not an unread commit.
 * Exactly that shape; a missing list with any other count stays unread.
 */
const isEmptyStatus = (p) => !!p && p.statuses === null && p.total_count === 0;

/** The status rows for `sha` from a sequence of combined-status pages, or null when any page failed. Pure. */
function rowsFromPages(sha, pages) {
  const rows = [];
  for (const p of pages) {
    if (isEmptyStatus(p)) continue;
    if (!p || !Array.isArray(p.statuses)) return null;
    for (const st of p.statuses) rows.push(statusRow(sha, st));
  }
  return rows;
}

/** One issue from Forgejo's issue API → the GitHub adapter's issue shape (`gh issue list --json`). Pure. */
function issueShape(i) {
  return {
    number: i.number,
    title: i.title == null ? null : String(i.title),
    body: i.body == null ? '' : String(i.body),
    state: String(i.state || '').toLowerCase() === 'closed' ? 'CLOSED' : 'OPEN',
    stateReason: null, // Forgejo records no close reason
    labels: Array.isArray(i.labels) ? i.labels.map((l) => ({ name: typeof l === 'string' ? l : (l && l.name) })) : [],
    assignees: Array.isArray(i.assignees) ? i.assignees.map((u) => ({ login: u && u.login })) : [],
    createdAt: i.created_at || null,
    closedAt: i.closed_at || null,
    url: i.html_url || null,
  };
}

/** One comment from Forgejo's comment API → the GitHub adapter's comment shape (`gh issue view --json comments`). Pure. */
function commentShape(c) {
  return {
    author: { login: (c && c.user && c.user.login) || '' },
    body: c && c.body != null ? String(c.body) : '',
    createdAt: (c && c.created_at) || null,
    url: (c && c.html_url) || null,
  };
}

function pick(o, fields) {
  if (!Array.isArray(fields) || !fields.length) return o;
  const out = {};
  for (const f of fields) if (Object.prototype.hasOwnProperty.call(o, f)) out[f] = o[f];
  return out;
}

const result = (ok, extra = {}) => ({ ok, code: ok ? 0 : 1, stdout: '', stderr: '', ...extra });

function create(repoAbs, eng) {
  const base = `${eng.api}/repos/${encodeURIComponent(eng.owner)}/${encodeURIComponent(eng.repo)}`;
  const fullOf = (sha) => (/^[0-9a-f]{40}$/i.test(String(sha || '')) ? String(sha).toLowerCase() : require('./git').fullSha(repoAbs, sha));

  /**
   * #776: the workflow runs at a full sha (`workflow_runs`), or null when the read failed — a bad status,
   * not JSON, no list, or more runs than we page through: never a partial list read as complete.
   */
  const runsAt = (full) => {
    const all = [];
    for (let page = 1; ; page++) {
      const r = httpGet(`${base}/actions/runs?head_sha=${full}&page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let j;
      try { j = JSON.parse(r.body); } catch (_) { return null; }
      if (!j || typeof j !== 'object' || !Array.isArray(j.workflow_runs)) return null;
      all.push(...j.workflow_runs);
      // #842: `total_count` is the total at this sha here. Without one, only an empty page ends the list.
      const counted = typeof j.total_count === 'number';
      if (counted && all.length >= j.total_count) return all;
      if (!j.workflow_runs.length) return counted ? null : all; // ran out below the total: rows are missing
      if (page > MAX_PAGES) return null;
    }
  };

  /**
   * #842: every row of a paged list, or null — a failed or unparseable page, or more than MAX_PAGES pages.
   * Only an empty page ends it: `[]`, or past page 1 the `null` Forgejo's issue timeline answers there.
   */
  const everyRow = (url) => {
    const all = [];
    for (let page = 1; ; page++) {
      const r = httpGet(`${url}?page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let list;
      try { list = JSON.parse(r.body); } catch (_) { return null; }
      if (list === null && page > 1) return all;
      if (!Array.isArray(list)) return null;
      if (!list.length) return all;
      if (page > MAX_PAGES) return null;
      all.push(...list);
    }
  };

  /**
   * The status rows at a full sha, or null when any page failed. `events` (#776) is the allow-list of run
   * events that may clear a failed row (null = any); the runs are read only when a row failed.
   */
  const readAt = (full, { events = null } = {}) => {
    const pages = [];
    // #839: only a page with no statuses ends the list. `total_count` is the length of THIS page
    // (Forgejo's ToCombinedStatus), and a short page proves nothing: a server whose maximum page size
    // is below PAGE_LIMIT returns a short first page too.
    for (let page = 1; ; page++) {
      const r = httpGet(`${base}/commits/${full}/status?page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let j;
      try { j = JSON.parse(r.body); } catch (_) { return null; }
      if (!j || typeof j !== 'object') return null;
      pages.push(j); // the last one too: rowsFromPages refuses a missing list that is not the empty shape
      if (!Array.isArray(j.statuses) || !j.statuses.length) break;
      if (page > MAX_PAGES) return null; // more statuses than we read: never a partial verdict
    }
    const rows = rowsFromPages(full, pages);
    if (!rows) return null;
    if (!rows.some((x) => x.status === 'completed' && x.conclusion !== 'success')) return { rows, runs: null };
    const runs = runsAt(full);
    return { rows: foldRunsIntoRows(rows, runs, { sha: full, events }), runs };
  };
  const rowsAt = (full, o) => { const r = readAt(full, o); return r ? r.rows : null; };

  /** #826: how many commit statuses sit at a full sha (0 = none at all), or null when unread. */
  const statusCountAt = (sha) => {
    const full = fullOf(sha);
    if (!full) return null;
    const r = httpGet(`${base}/commits/${full}/status?page=1&limit=${PAGE_LIMIT}`, eng.tokenEnv);
    if (r.status !== 200) return null;
    let j;
    try { j = JSON.parse(r.body); } catch (_) { return null; }
    if (!j || typeof j !== 'object' || typeof j.total_count !== 'number') return null;
    if (isEmptyStatus(j) || (Array.isArray(j.statuses) && !j.statuses.length && j.total_count === 0)) return 0;
    return Array.isArray(j.statuses) && j.statuses.length ? j.statuses.length : null;
  };

  /** #781: 'tag' | 'branch' | null for one workflow run — from its full ref, else its short `prettyref` against the remote's refs. */
  let _refs; // lazily: { tags:Set, heads:Set } | null
  const remoteRefs = () => {
    if (_refs !== undefined) return _refs;
    _refs = null;
    try {
      const g = require('./git');
      const ls = g.git(['ls-remote', '--tags', '--heads', g.remoteFor(repoAbs) || 'origin'], repoAbs);
      if (ls.ok) {
        const tags = new Set(); const heads = new Set();
        for (const line of ls.stdout.split('\n')) {
          const ref = (line.split('\t')[1] || '').trim();
          if (ref.startsWith('refs/tags/') && !ref.endsWith('^{}')) tags.add(ref.slice(10));
          else if (ref.startsWith('refs/heads/')) heads.add(ref.slice(11));
        }
        _refs = { tags, heads };
      }
    } catch (_) { _refs = null; }
    return _refs;
  };
  const refKindOf = (run) => {
    if (!run) return null;
    const full = String(run.ref || run.head_ref || '');
    if (full.startsWith('refs/tags/')) return 'tag';
    if (full.startsWith('refs/heads/') || full.startsWith('refs/pull/')) return 'branch';
    if (String(runTrigger(run) || '') === 'pull_request') return 'branch';
    const pr = run.prettyref ? String(run.prettyref) : '';
    if (!pr) return null;
    const refs = remoteRefs();
    if (!refs) return null;
    const t = refs.tags.has(pr); const h = refs.heads.has(pr);
    return t && !h ? 'tag' : h && !t ? 'branch' : null;
  };
  /**
   * #872: the round-trip runs at a head, proved by runner task rows (never by a status alone).
   * Reads runs at the sha, raw combined statuses (unfolded — a later green run clears nothing here),
   * and `/actions/tasks` newest-first (the list inside its `workflow_runs` reply field; any reply
   * without that list is unread) until a row is older than the earliest run's createdAt. A task
   * is attributed only by head_sha + run_number; per run and job name the newest task wins. A leg
   * exists only when a status names it and points at a run at this head (a dispatch run posts no
   * status, so it can satisfy a leg but never define one). A leg's job block is checked for `uses:`
   * — a reusable-call placeholder task has no runner. Returns `[{ databaseId, workflowName, jobs }]`
   * or null when any read fails, a run has no index_in_repo or is unfinished, or tasks exceed the cap.
   */
  const roundtripRunsAt = (sha, { prefix = 'Migration round-trip' } = {}) => {
    const full = fullOf(sha);
    if (!full) return null;
    const runs = runsAt(full);
    if (!runs) return null;
    if (!runs.length) return [];
    const byIndex = new Map();
    for (const r of runs) {
      const n = r && r.index_in_repo !== undefined && r.index_in_repo !== null && r.index_in_repo !== '' ? Number(r.index_in_repo) : NaN;
      if (!Number.isFinite(n)) return null;
      if (!FINISHED_RUN.has(String(r.status || '').toLowerCase())) return null;
      byIndex.set(n, r);
    }
    // Raw statuses, every page, no folding: a status proves a leg or vetoes it, never execution.
    const statusPages = [];
    for (let page = 1; ; page++) {
      const r = httpGet(`${base}/commits/${full}/status?page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let j; try { j = JSON.parse(r.body); } catch (_) { return null; }
      if (!j || typeof j !== 'object') return null;
      statusPages.push(j);
      if (!Array.isArray(j.statuses) || !j.statuses.length) break;
      if (page > MAX_PAGES) return null;
    }
    if (!rowsFromPages(full, statusPages)) return null;
    const statusByRunLeg = new Map(); // runIndex -> leg -> [{state, description}]
    const legs = new Map(); // leg -> true (defined by a status at a run at this head)
    for (const p of statusPages) {
      if (isEmptyStatus(p)) continue;
      for (const st of p.statuses || []) {
        const n = runNumberFromUrl(st && st.target_url);
        if (n === null || !byIndex.has(n)) continue; // a status naming no run at this head defines nothing
        const leg = roundtripLegFromContext(st && st.context, prefix);
        if (!leg) continue;
        legs.set(leg, true);
        if (!statusByRunLeg.has(n)) statusByRunLeg.set(n, new Map());
        const m = statusByRunLeg.get(n);
        if (!m.has(leg)) m.set(leg, []);
        m.get(leg).push({ state: String((st && (st.status || st.state)) || '').toLowerCase(), description: String((st && st.description) || '') });
      }
    }
    if (!legs.size) return runs.map((r) => ({ databaseId: Number(r.index_in_repo), workflowName: r.workflow_name || runWorkflowFile(r) || null, jobs: [] }));
    // Tasks: newest first; stop at the first row older than the earliest run's createdAt.
    let cutoff = null;
    for (const r of runs) {
      const t = Date.parse(r.created || r.started || '');
      if (!Number.isNaN(t) && (cutoff === null || t < cutoff)) cutoff = t;
    }
    const tasks = [];
    let stopped = false;
    for (let page = 1; page <= 40; page++) {
      const r = httpGet(`${base}/actions/tasks?page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let j; try { j = JSON.parse(r.body); } catch (_) { return null; }
      if (j === null && page > 1) { stopped = true; break; }
      const list = j && typeof j === 'object' && !Array.isArray(j) && Array.isArray(j.workflow_runs) ? j.workflow_runs : null;
      if (!Array.isArray(list)) return null;
      if (!list.length) { stopped = true; break; }
      for (const tk of list) {
        const t = Date.parse((tk && tk.created_at) || '');
        if (Number.isNaN(t)) return null;
        if (cutoff !== null && t < cutoff) { stopped = true; break; }
        tasks.push({ tk, t });
      }
      if (stopped) break;
    }
    if (!stopped) return null; // the cap was reached with rows still unread
    // Attribute tasks by head_sha + run_number, keeping the newest per run and job name.
    const taskByRunLeg = new Map();
    const order = new Map();
    tasks.forEach((x, i) => order.set(x, i));
    tasks.sort((a, b) => a.t - b.t || order.get(b) - order.get(a));
    for (const { tk } of tasks) {
      if (!tk || String(tk.head_sha || '').toLowerCase() !== full) continue;
      const n = Number(tk.run_number);
      if (!Number.isFinite(n) || !byIndex.has(n)) continue;
      const name = String(tk.name || '');
      for (const leg of legs.keys()) {
        if (name !== leg && !name.endsWith(` / ${leg}`)) continue;
        if (!taskByRunLeg.has(n)) taskByRunLeg.set(n, new Map());
        taskByRunLeg.get(n).set(leg, tk);
      }
    }
    // Call guard: read each run's workflow file at this head and refuse a reusable-call job.
    const guardCache = new Map();
    const workflowText = (r) => {
      if (!guardCache.has(r)) {
        const file = runWorkflowFile(r);
        let found = null;
        if (file) {
          for (const dir of ['.forgejo/workflows', '.gitea/workflows', '.github/workflows']) {
            const show = require('./git').git(['show', `${full}:${dir}/${file}`], repoAbs);
            if (show.ok) { found = show.stdout; break; }
          }
        }
        guardCache.set(r, found);
      }
      return guardCache.get(r);
    };
    const out = [];
    for (const r of runs) {
      const n = Number(r.index_in_repo);
      const jobs = [];
      for (const leg of legs.keys()) {
        const statuses = (statusByRunLeg.get(n) && statusByRunLeg.get(n).get(leg)) || [];
        const task = taskByRunLeg.get(n) && taskByRunLeg.get(n).get(leg);
        if (!statuses.length && !task) continue;
        const guard = roundtripJobGuard(workflowText(r), leg, prefix);
        if (!guard.found || guard.uses) {
          // A reusable-workflow call's task is a placeholder and cannot prove execution.
          jobs.push({ name: leg, workflowName: r.workflow_name || runWorkflowFile(r) || null, workflowId: null,
            event: null, headSha: full, status: 'completed', conclusion: 'unproven',
            startedAt: null, completedAt: null, steps: null });
          continue;
        }
        const taskState = task ? String(task.status || '').toLowerCase() : '';
        const runState = String(r.status || '').toLowerCase();
        const statusSkipped = statuses.some((x) => /has been skipped/i.test(x.description));
        const statusAllSuccess = statuses.length > 0 && statuses.every((x) => x.state === 'success' && !/has been skipped/i.test(x.description));
        const proven = taskState === 'success'
          && ((statuses.length > 0 && statusAllSuccess) || (statuses.length === 0 && runState === 'success'));
        const baseJob = { name: leg, workflowName: r.workflow_name || runWorkflowFile(r) || null, workflowId: null,
          event: null, headSha: full, startedAt: null, completedAt: null, steps: null };
        if (proven) {
          jobs.push({ ...baseJob, status: 'completed', conclusion: 'success', ran: true });
          continue;
        }
        let status = 'completed';
        let conclusion = 'unproven';
        const taskPending = taskState && !FINISHED_RUN.has(taskState);
        if (taskPending) { status = 'in_progress'; conclusion = ''; }
        else if (taskState === 'skipped' || statusSkipped) conclusion = 'skipped';
        else if (taskState === 'failure' || statuses.some((x) => x.state === 'failure' || x.state === 'error')) conclusion = 'failure';
        else if (taskState === 'cancelled' || taskState === 'neutral') conclusion = taskState;
        else if (statuses.some((x) => x.state === 'pending')) { status = 'in_progress'; conclusion = ''; }
        else if (taskState === 'success' && runState !== 'success' && !statuses.length) conclusion = runState === 'failure' ? 'failure' : 'unproven';
        jobs.push({ ...baseJob, status, conclusion });
      }
      out.push({ databaseId: n, workflowName: r.workflow_name || runWorkflowFile(r) || null, jobs });
    }
    return out;
  };

  // #776: release cut's rows (and the cure doors, finalize's window) clear only on a verifying-event run.
  const VERIFY = require('./verify-runs').VERIFYING_EVENTS;

  return {
    kind: 'forgejo',
    repo: repoAbs,
    engine: eng,
    statusCountAt,

    /**
     * The CI verdict at `sha` (tracker contract, #678). `branch` is accepted and ignored: a commit
     * status belongs to the commit, whatever ref carries it. `rowsFilter` (#681) narrows the rows
     * before the verdict — ci-wait inside the release workflow drops that workflow's own contexts.
     */
    ciVerdict: (sha, { rowsFilter = null, policy = null } = {}) => {
      const full = fullOf(sha);
      if (!full) return null;
      const read = readAt(full);
      if (read === null) return null;
      let rows = read.rows;
      if (typeof rowsFilter === 'function') rows = rowsFilter(rows);
      // #781: with a `policy` (verify-runs.js parsePolicy — the ship trunk-CI row passes it) the rows get
      // the GitHub rule's two set-asides before the verdict: ship-ignore/gate-workflows by workflow name,
      // and a failed tag-push run (a tag is not the branch's verdict). Without one, nothing changes.
      let aside = [];
      let unreadRef = [];
      if (policy) {
        const split = setAsideForTrunk(rows, read.runs, { policy, sha: full, refKindOf });
        rows = split.counted; aside = split.setAside; unreadRef = split.unreadRef;
      }
      const summary = require('./git').summarizeRunsForCommit(rows, full);
      // #682: additive — the contexts that keep this sha from green, so a refusal can name them.
      // #688: a context the verdict set aside as skipped is not one of them.
      const skipped = new Set((summary.skippedOnly || []).map((x) => x.workflowName));
      const ng = notGreen(rows).filter((x) => !skipped.has(x.name)).map((x) => (unreadRef.includes(x.name) ? { ...x, refUnread: true } : x));
      const cleared = rows.filter((x) => x.clearedBy).map((x) => ({ name: x.workflowName || 'unnamed', ...x.clearedBy }));
      let out = ng.length ? { ...summary, notGreen: ng } : summary;
      if (aside.length) {
        out = { ...out, setAside: aside.map((x) => ({ workflowName: x.workflowName || null, status: x.status || null, conclusion: x.conclusion || null, databaseId: null, why: x.setAsideWhy })) };
      }
      return cleared.length ? { ...out, cleared } : out; // #776: additive — what a later green run cleared
    },

    /**
     * #742, tracker contract: the runs on batch `ref` at `sha`. A commit status belongs to the commit,
     * so the ref is accepted and ignored (a batch head is a commit no other ref carries). No `attempt`:
     * a re-run replaces the context's newest status, and nothing counts how often — the batch reads 1.
     */
    runsAtRef: (ref, sha) => {
      const full = fullOf(sha);
      return full ? rowsAt(full) : null;
    },

    /**
     * #783, not contract: the runs of ONE workflow file at `sha` (heavyRowsFromRuns' shape), or null when
     * the runs read failed. A dispatched heavy run posts no commit status, so this reads the runs list.
     */
    heavyRunsAt: (sha, file) => {
      const full = fullOf(sha);
      return full ? heavyRowsFromRuns(runsAt(full), file, { sha: full }) : null;
    },

    /** #872, not contract: the round-trip runs at `sha`, proved by runner task rows (roundtripRunsAt). */
    roundtripRunsAt: (sha, opts = {}) => roundtripRunsAt(sha, opts),

    /** #872, not contract: every label name this repo can apply (repository labels plus org labels). */
    labelNames: () => {
      const repoLabels = everyRow(`${base}/labels`);
      if (!repoLabels) return null;
      const names = new Set();
      for (const l of repoLabels) if (l && typeof l.name === 'string') names.add(l.name);
      const orgUrl = `${eng.api}/orgs/${encodeURIComponent(eng.owner)}/labels`;
      for (let page = 1; ; page++) {
        const r = httpGet(`${orgUrl}?page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
        if (r.status === 404 && page === 1) break; // not an organisation / no org labels
        if (r.status !== 200) return null;
        let list; try { list = JSON.parse(r.body); } catch (_) { return null; }
        if (list === null && page > 1) break;
        if (!Array.isArray(list)) return null;
        if (!list.length) break;
        if (page > MAX_PAGES) return null;
        for (const l of list) if (l && typeof l.name === 'string') names.add(l.name);
      }
      return [...names];
    },


    /**
     * #681, not contract: the status rows at `sha` (statusRow's shape), or null when the read failed.
     * #776: a failed row is cleared only by a green run of a verifying event (see the header).
     */
    ciRunsAt: (sha) => {
      const full = fullOf(sha);
      return full ? rowsAt(full, { events: VERIFY }) : null;
    },

    /**
     * #681, not contract: the rows of every commit on `<remote>/<branch>` committed on or after
     * `sinceDay` (YYYY-MM-DD) — `git.ghRunsSince`'s `{ runs, truncated }`, each row carrying `branch`.
     * The commits come from git (the caller fetched); a forge has no run list to filter by date. null
     * when git or any status read failed. `truncated` when more than `limit` commits fall in the window.
     */
    ciRunsSince: (branch, sinceDay, { remote = null, limit = 100 } = {}) => {
      const g = require('./git');
      const rem = remote || g.remoteFor(repoAbs);
      const log = g.git(['log', `--since=${sinceDay}T00:00:00Z`, '--format=%H', `refs/remotes/${rem}/${branch}`], repoAbs);
      if (!log.ok) return null;
      const shas = log.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
      const runs = [];
      for (const sha of shas.slice(0, limit)) {
        const rows = rowsAt(sha.toLowerCase(), { events: VERIFY });
        if (rows === null) return null;
        for (const r of rows) runs.push({ ...r, branch });
      }
      return { runs, truncated: shas.length > limit };
    },

    /**
     * Every issue, open and closed, newest first (tracker contract). Pull requests are not issues here:
     * `type=issues`. `data` null when any page failed — never a partial list read as complete.
     */
    issueListAll: ({ limit = 1000, fields = null } = {}) => {
      const out = [];
      for (let page = 1; out.length < limit; page++) {
        // #842: the server's page size is unknown, so the page count follows from `limit`, not PAGE_LIMIT:
        // one issue a page still gets there. Only pages that add none can pass this.
        if (page > limit + 1) return result(false, { stderr: `GET issues: still not at the end after ${limit + 1} pages`, data: null });
        const r = httpGet(`${base}/issues?state=all&type=issues&page=${page}&limit=${PAGE_LIMIT}`, eng.tokenEnv);
        if (r.status !== 200) return result(false, { stderr: `GET issues page ${page}: HTTP ${r.status || 'no reply'}`, data: null });
        let j;
        try { j = JSON.parse(r.body); } catch (_) { return result(false, { stderr: `GET issues page ${page}: not JSON`, data: null }); }
        if (!Array.isArray(j)) return result(false, { stderr: `GET issues page ${page}: not a list`, data: null });
        if (!j.length) break; // #842: only an empty page ends the list
        for (const i of j) if (i && !i.pull_request) out.push(issueShape(i));
      }
      out.sort((x, y) => y.number - x.number);
      return result(true, { data: out.slice(0, limit).map((i) => pick(i, fields)) });
    },

    /**
     * One issue (tracker contract, #740): the GitHub adapter's shape, narrowed to `fields`; null when it
     * could not be read (absent, any failed read). `comments` costs a second read, so it is made only when
     * asked for. That endpoint is not paged (#842): no `page`/`limit`, every comment in one answer.
     */
    issueView: (num, fields = null) => {
      const r = httpGet(`${base}/issues/${Number(num)}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let i;
      try { i = JSON.parse(r.body); } catch (_) { return null; }
      if (!i || typeof i !== 'object' || Array.isArray(i)) return null;
      const out = issueShape(i);
      if (Array.isArray(fields) && fields.includes('comments')) {
        const c = httpGet(`${base}/issues/${Number(num)}/comments`, eng.tokenEnv);
        if (c.status !== 200) return null;
        let list;
        try { list = JSON.parse(c.body); } catch (_) { return null; }
        if (!Array.isArray(list)) return null;
        out.comments = list.map(commentShape);
      }
      return pick(out, fields);
    },

    /** One issue comment by id (tracker contract, #740): `{ body, login, createdAt, htmlUrl }`, null when unread. */
    commentView: (id) => {
      if (!/^\d+$/.test(String(id || ''))) return null;
      const r = httpGet(`${base}/issues/comments/${String(id)}`, eng.tokenEnv);
      if (r.status !== 200) return null;
      let c;
      try { c = JSON.parse(r.body); } catch (_) { return null; }
      if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
      return { body: c.body == null ? '' : String(c.body), login: (c.user && c.user.login) || '', createdAt: c.created_at || '', htmlUrl: c.html_url || '' };
    },

    /**
     * #765, not contract: the GitHub-style `authorAssociation` of `login` on this repo, from the
     * collaborator-permission read (associationFrom). '' when it could not be read — untrusted.
     */
    authorAssociation: (login) => {
      if (!login) return '';
      if (String(login).toLowerCase() === String(eng.owner || '').toLowerCase()) return 'OWNER';
      const r = httpGet(`${base}/collaborators/${encodeURIComponent(login)}/permission`, eng.tokenEnv);
      if (r.status === 404) return 'NONE'; // not a collaborator at all
      if (r.status !== 200) return '';
      try { return associationFrom(login, eng.owner, (JSON.parse(r.body) || {}).permission); } catch (_) { return ''; }
    },

    /**
     * #765, not contract: who added `label` to issue `num` (labelAddersFrom over the issue timeline),
     * or null when any page could not be read — never a partial list read as complete.
     */
    labelActors: (num, label) => labelAddersFrom(everyRow(`${base}/issues/${Number(num)}/timeline`), label),

    /** #681, not contract: the issues blocking issue `num` — `[{ number, state, closedAt }]`, null when unread. */
    blockedBy: (num) => {
      const list = everyRow(`${base}/issues/${Number(num)}/dependencies`);
      if (!list) return null;
      try {
        return list.map((i) => ({ number: i.number, state: String(i.state || '').toLowerCase(), closedAt: i.closed_at || null }));
      } catch (_) { return null; }
    },

    /** The release for `tag` (tracker contract): ok when it exists, ok:false (data) when not or unread. */
    releaseView: (tag) => {
      const r = httpGet(`${base}/releases/tags/${encodeURIComponent(tag)}`, eng.tokenEnv);
      if (r.status === 200) return result(true, { stdout: JSON.stringify({ tagName: tag }) });
      return result(false, { code: r.status || 1, stderr: r.status === 404 ? 'release not found' : `HTTP ${r.status || 'no reply'}` });
    },

    /**
     * Publish the release for an EXISTING tag (tracker contract): a pre-release unless `final`. The
     * notes are the file's text. A tag that already has a release answers 409 — ok:false, as data.
     */
    releaseCreate: (tag, { notesFile = null, final = false } = {}) => {
      let notes = '';
      if (notesFile) { try { notes = require('fs').readFileSync(notesFile, 'utf8'); } catch (_) { notes = ''; } }
      const r = httpRequest('POST', `${base}/releases`, eng.tokenEnv, { tag_name: tag, name: tag, body: notes, draft: false, prerelease: !final });
      if (r.status === 200 || r.status === 201) {
        let url = '';
        try { url = (JSON.parse(r.body) || {}).html_url || ''; } catch (_) { url = ''; }
        return result(true, { stdout: url || `${String(eng.api).replace(/\/api\/v1$/, '')}/${eng.owner}/${eng.repo}/releases/tag/${tag}` });
      }
      const why = r.status === 409 ? `a release with tag ${tag} already exists` : r.status === 401 || r.status === 403 ? `HTTP ${r.status} — the token in ${eng.tokenEnv} cannot write releases` : `HTTP ${r.status || 'no reply'}`;
      return result(false, { code: r.status || 1, stderr: why });
    },
  };
}

/**
 * #872: the round-trip job name a status context names, or null. A Forgejo Actions context is
 * `<workflow> / <job> (<event>)`; a workflow name may itself hold ` / `, so find the marker before
 * the job prefix rather than splitting at the first slash. Pure.
 */
function roundtripLegFromContext(context, prefix) {
  const ev = /\s*\(([a-z_]+)\)\s*$/.exec(String(context || ''));
  const bare = ev ? String(context).slice(0, ev.index) : String(context || '');
  const mark = ` / ${prefix}`;
  const at = bare.indexOf(mark);
  if (at < 0) return null;
  const leg = bare.slice(at + mark.length - prefix.length).trim();
  return leg || null;
}

/**
 * #872: inspect the workflow job block named `leg` at a head. Returns `{found, uses}`; found false
 * when the file does not parse into a job with that `name:`. A reusable-workflow call (`uses:` on
 * the job) cannot be proved by a task row — Forgejo creates a placeholder task without a runner for
 * that outer job — so it refuses. Pure over the file text.
 */
function roundtripJobGuard(text, leg, prefix) {
  const lines = String(text || '').split(/\r?\n/);
  const indentOf = (l) => (l.match(/^(\s*)/) || ['', ''])[1].length;
  const unquote = (v) => String(v || '').trim().replace(/^['"]|['"]$/g, '').trim();
  const want = String(leg || '');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s+)name:\s*(.+?)\s*(?:#.*)?$/.exec(lines[i]);
    if (!m) continue;
    const nameIndent = m[1].length;
    if (nameIndent < 2) continue; // top-level `name:` is the workflow's name, not a job's
    const raw = unquote(m[2]);
    if (!raw.startsWith(prefix)) continue;
    let j = i - 1;
    while (j >= 0 && (lines[j].trim() === '' || indentOf(lines[j]) >= nameIndent)) j--;
    if (j < 0) continue;
    const jobIndent = indentOf(lines[j]);
    if (jobIndent >= nameIndent) continue;
    let k = i + 1;
    while (k < lines.length && (lines[k].trim() === '' || indentOf(lines[k]) > jobIndent)) k++;
    // Only a job-level `uses:` (a reusable-workflow call) counts — a step's `- uses:` is deeper.
    const uses = lines.slice(j, k).some((l) => indentOf(l) === nameIndent && /^\s+uses:\s*[^\s#]/.test(l));
    const pattern = new RegExp(`^${raw.split(/\$\{\{[^}]*\}\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`, 'i');
    blocks.push({ raw, literal: !raw.includes('${{'), uses, matches: pattern.test(want) });
  }
  const exact = blocks.filter((b) => b.literal && b.raw === want);
  if (exact.length) return { found: true, uses: exact.some((b) => b.uses) };
  const shaped = blocks.filter((b) => !b.literal && b.matches);
  if (shaped.length) return { found: true, uses: shaped.some((b) => b.uses) };
  return { found: false, uses: false };
}

const FINISHED_RUN = new Set(['success', 'failure', 'cancelled', 'skipped']);

/**
 * #682: every context that is not `success` — still pending, or finished red — in the compact
 * `{name, status, conclusion}` shape a verdict detail names them by. Pure; [] when all are green.
 */
function notGreen(rows) {
  return (rows || []).filter((x) => !(x.status === 'completed' && x.conclusion === 'success'))
    .map((x) => ({ name: x.workflowName || 'unnamed', status: x.status, conclusion: x.conclusion || null }));
}

module.exports = { create, withFetcher, statusRow, rowsFromPages, foldRunsIntoRows, heavyRowsFromRuns, runWorkflowFile, setAsideForTrunk, runNumberFromUrl, notGreen, issueShape, commentShape, jobFromRow, runsFromRows,
  runTrigger, associationFrom, labelAddersFrom, roundtripLegFromContext, roundtripJobGuard, PAGE_LIMIT };
