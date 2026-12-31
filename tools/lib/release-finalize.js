'use strict';
/**
 * tools/lib/release-finalize.js — the decision behind `colab release finalize` (#339).
 *
 * `colab release cut` (#338, release-cut.js) makes a CANDIDATE, `vX.Y.Z-rc.N`. This module decides
 * what happens to that candidate next under CONVENTIONS.md §6's release rung: keep testing, stop on
 * a human veto, ask for a new candidate, hand a human the one command, or tag the final.
 *
 * PURE BY CONSTRUCTION, the release-cut.js posture: no git, no network, no `gh`, no clock (`now` is
 * passed in). The CLI in tools/colab is the measuring half.
 *
 * WHERE PER-CANDIDATE STATE LIVES (the contract a downstream dashboard's release view reads — change
 * it and every consumer breaks, so it is frozen here and documented in tools/README.md, *Release finalize*):
 *
 *   - the candidates are the annotated `vX.Y.Z-rc.N` tags on origin that `colab release cut` made
 *     (first line of the tag message ends `(colab release cut)`); nothing else stores them;
 *   - ONE tracking issue per VERSION, never per candidate: title `release: vX.Y.Z`, body's first
 *     line `<!-- colab:release version=vX.Y.Z -->`. Per version because the veto lives on it — a
 *     `release-hold` on rc.1's issue must still hold rc.2, and no command may move or remove it;
 *   - the veto is the `release-hold` label on that issue (a held, still-open issue of a SUPERSEDED
 *     version blocks too — a human's hold is never outlived by a newer version number);
 *   - a regression against the candidate is a `blocked_by` edge on that issue
 *     (`colab blocked <tracking> --by <regression>`): open -> not finalizable; closed AFTER the test
 *     period started -> the fix is not in this candidate, so a new candidate is owed;
 *   - the test period starts at max(candidate tag's taggerdate, tracking issue's createdAt), so an
 *     issue opened late can never shorten the window a human had to veto in;
 *   - events are comments on the issue carrying `<!-- colab:release-event k=v … -->` markers.
 *
 * Nothing else is stored: trunk-green-throughout is re-measured from GitHub's run list on every run —
 * over `main` and, where project.yml's `trunk:` is another branch, that branch too (#437, windowBranches).
 *
 * `--auto` (#423) changes WHICH candidate a run judges, nothing else: instead of always the newest
 * one (whose clock a daily cut keeps restarting, so on a repo cutting a candidate every day no
 * candidate ever finished a test period), it walks the open candidates newest-first and finalizes
 * the newest one whose OWN test period has elapsed clean — each candidate on its own clock, a newer
 * candidate never restarting an older one's (openCandidates + pickNewestClean). Trunk-green is then
 * read over that candidate's own window [start, endsAt], so a red run after its window closed is
 * about newer code, not it. The release-hold veto and the regression blocked_by rule are unchanged.
 * On a route whose final is a human act (`deploy-tag`) --auto never tags: it stops at
 * candidate-ready and posts the one command, number pre-filled.
 *
 * `--tag` (#548) may name ANY open candidate, not only the newest, so a human can release what
 * finished testing without trunk freezing for a whole period. An older one is held to the same rule
 * --auto applies to it — its own test period and its own trunk window are required — EXCEPT (#866)
 * on a route whose final is a person's act, where the human bar's yes counts for the candidate it
 * names before that test period ends: the period is reported, not required, while trunk-green stays
 * required over its window up to the final, and the candidate detail names the newer open candidates
 * and how many commits on main the final leaves out (selectCandidate marks it `older`; decide() reads
 * that). Newer candidates stay open, and a version's record closes as superseded only once a final
 * ABOVE it is tagged.
 *
 * Before ANY final, the three #424 pre-tag checks (release-tag.js preTagChecks) are required:
 * manifest-version, on-trunk, outranks-final.
 *
 * ANNOUNCING THE FINAL ON THE ISSUES IT CARRIES (#426). For a repo others install, merged is not
 * delivered: the reporter of a fixed bug needs to know which VERSION has the fix. Once a final is
 * tagged, every issue the version carries gets one comment, `Released in vX.Y.Z`. "Carries" is read
 * from git, not from the tracker: every commit in (previous final, the final's commit] whose message
 * holds a GitHub closing keyword (`Closes #N`, `Fixes #N`, … — the vocabulary GitHub itself honours,
 * the same one lib/squash.js CLOSING_KEYWORD_RE scans) — i.e. exactly the issues trunk closed. Each
 * comment carries `<!-- colab:release-event released=vX.Y.Z -->`, so a re-run (or the `already-final`
 * resume after a run died between the tag push and the comments) posts nothing twice. With no
 * previous final there is no lower bound; the first version announces nothing rather than every
 * issue the repo ever closed.
 */

const releaseTag = require('./release-tag');
const migrationPaths = require('./migration-paths');
const verifyRuns = require('./verify-runs'); // #819: ownWorkflowName, to honour ship-ignore-workflows here

// The tracking marker and the event marker are wire format: codec/release.js (#498, epic #496),
// re-exported below under the names this module always had. VERSION_RE is the codec's, so a
// marker's version and a tag's version are judged by one pattern.
const releaseCodec = require('./codec/release');
const { VERSION_RE } = releaseCodec;
const CANDIDATE_RE = /^(v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-rc\.([1-9][0-9]*)$/;
const CUT_SUBJECT_SUFFIX = '(colab release cut)';
const HOLD_LABEL = 'release-hold';
// #869: the one version whose step a recorded decision may take, and the period a v1.0.0 candidate
// gets on a route that has none of its own (library-fast).
const FIRST_STABLE_VERSION = 'v1.0.0';
const TEST_PERIOD_DAYS = 3;

const STATES = Object.freeze([
  'no-candidate', 'already-final', 'testing', 'held', 'needs-new-candidate', 'refused', 'candidate-ready', 'finalized',
]);

const CONDITIONS = Object.freeze([
  'release-policy', 'candidate', 'tracking-issue', 'release-hold', 'regressions', 'test-period', 'trunk-green',
  'ci-green', 'full-suite', 'heavy-lane', 'cut-run', 'deploy-report', 'schema-additive', 'switch-dependencies',
  ...releaseTag.PRE_TAG_CONDITIONS, 'final-grant', 'migration-grant', 'early-final', 'first-stable', 'human',
]);

// A completed run with one of these conclusions does not make trunk red.
const NOT_RED = new Set(['success', 'skipped', 'neutral']);

function parseVersion(v) {
  const m = VERSION_RE.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** `vX.Y.Z-rc.N` -> { version, n }, or null. */
function parseCandidate(tag) {
  const m = CANDIDATE_RE.exec(String(tag || ''));
  return m ? { version: m[1], n: Number(m[2]) } : null;
}

// ---- #869: the first-stable decision fact ------------------------------------------------------

function isFirstStableVersion(version) { return version === FIRST_STABLE_VERSION; }

/**
 * #869: the test period a candidate of `version` runs for. A route with no period of its own
 * (library-fast: null) gives a v1.0.0 candidate TEST_PERIOD_DAYS, so it is tested like any other.
 */
function testPeriodDaysFor(version, testPeriodDays) {
  if (version === FIRST_STABLE_VERSION && (testPeriodDays === null || testPeriodDays === undefined)) return TEST_PERIOD_DAYS;
  return testPeriodDays;
}

/**
 * #869: the fact the CLI builds once before selecting (plan part 5):
 *   undefined  no fact supplied — the caller predates #869 (or the version is not v1.0.0): unchanged
 *   null       live — the owner's recorded decision stands
 *   { version: 'v1.0.0', state: 'live' | 'withdrawn' | 'unread', reason?, issue?, ruledBy? }
 * Returns null when the fact does not apply to this version.
 */
function firstStableFactOf(version, fact) {
  if (version !== FIRST_STABLE_VERSION) return null;
  if (fact === undefined) return null;
  if (fact === null) return { state: 'live' };
  return fact;
}

/** #869: why a v1.0.0 candidate cannot be taken (withdrawn or unread). */
function firstStableRefusal(tag, fact) {
  const f = fact || {};
  const reason = f.reason || 'no live first-stable decision';
  if (f.state === 'unread') return `${tag} is for ${FIRST_STABLE_VERSION} and its first-stable decision could not be read — ${reason}`;
  return `${tag} is for ${FIRST_STABLE_VERSION}, whose first-stable decision is not live — ${reason}`;
}

// ---- the tracking issue -------------------------------------------------------------------------

/** The version a tracking issue's body declares, or null. Only the marker counts, never the title. */
const parseReleaseMarker = releaseCodec.decodeTrackingMarker;
const releaseMarker = releaseCodec.encodeTrackingMarker;
/** `<!-- colab:release-event k=v … -->`, keys in the order given. */
const eventMarker = releaseCodec.encodeReleaseEvent;

/** True when some comment body already carries exactly this event marker — a re-run posts nothing twice. */
function hasEvent(comments, fields) {
  const marker = eventMarker(fields);
  return (comments || []).some((c) => String((c && c.body) || '').includes(marker));
}

function trackingTitle(version) { return `release: ${version}`; }

/** The body, written once at creation. The candidate is deliberately not in it — the tags record that. */
function trackingBody({ version, row, final, testPeriodDays, openedBy = 'colab release finalize' }) {
  // #733: `colab release cut` opens the same record when it refuses a destructive schema change, so the
  // migration grant has an issue to sit on before the first candidate exists; finalize then reuses it.
  // #869: a v1.0.0 candidate is always a human act — the decision sets the version, never the final.
  const days = testPeriodDaysFor(version, testPeriodDays);
  const finalText = version === FIRST_STABLE_VERSION && (final === 'auto' || final === undefined)
    ? `a human act after a clean ${days}-day test period — ${FIRST_STABLE_VERSION} is never tagged by --auto`
    : final === 'auto' ? `automatic after a clean ${days}-day test period` : 'a human act';
  return [
    releaseMarker(version),
    '',
    `Release tracking record for **${version}** — opened by \`${openedBy}\` (CONVENTIONS.md §6, *The release rung*). A record, not a unit of work: never claimed, never started.`,
    '',
    `- Rung row: \`${row}\` — the final tag is **${finalText}**.`,
    `- **Veto:** add the \`${HOLD_LABEL}\` label. While it is present no final is tagged for this version; only a human removes it.`,
    `- **Regression against a candidate:** \`colab blocked <this issue> --by <regression issue>\`. An open one stops the final; one closed after the test period started means a new candidate is owed, and the test period restarts on it.`,
    '- Candidates are the `' + version + '-rc.N` tags; each one is announced below as it is picked up.',
  ].join('\n') + '\n';
}

// ---- which candidate ----------------------------------------------------------------------------

/**
 * `tags` is [{ name, annotated, sha, date, subject, onMain }] for every tag in the repo.
 * `pin` is `--tag`, or null. Returns one of:
 *   { kind: 'none', detail }
 *   { kind: 'already-final', version, detail }
 *   { kind: 'refused', detail }
 *   { kind: 'candidate', candidate: { tag, version, n, sha, cutAt }, superseded: [version], detail }
 *   { kind: 'candidate', older: true, newest: <tag>, … }   #548: `pin` names an open candidate that
 *     is not the newest — decide() then requires its own test period and trunk window, as --auto does
 */
function selectCandidate(tags, pin, remote = 'origin', firstStable) {
  const all = tags || [];
  const finals = new Set(all.filter((t) => parseVersion(t.name)).map((t) => t.name));
  const rcs = all.map((t) => ({ t, p: parseCandidate(t.name) })).filter((x) => x.p);

  if (pin) {
    const p = parseCandidate(pin);
    if (!p) return { kind: 'refused', detail: `--tag ${pin} is not a candidate tag (vX.Y.Z-rc.N)` };
    if (!all.some((t) => t.name === pin)) return { kind: 'refused', detail: `--tag ${pin} does not exist on ${remote}` };
    if (finals.has(p.version)) return { kind: 'already-final', version: p.version, detail: `${p.version} is already a final tag` };
  }

  const openAll = rcs.filter((x) => !finals.has(x.p.version));
  // #869: a withdrawn first-stable decision leaves its v1.0.0 candidates out of the open set — they
  // are not counted as superseded, an older 0.x pin stays newest, and a pin naming one is refused.
  const factFor = (x) => firstStableFactOf(x.p.version, firstStable);
  const withdrawn = openAll.filter((x) => { const fs = factFor(x); return !!(fs && fs.state === 'withdrawn'); });
  const open = openAll.filter((x) => { const fs = factFor(x); return !(fs && fs.state === 'withdrawn'); });
  if (pin) {
    const hit = withdrawn.find((x) => x.t.name === pin);
    if (hit) return { kind: 'refused', detail: firstStableRefusal(pin, factFor(hit)) };
  }
  if (!open.length) {
    if (pin) return { kind: 'refused', detail: `--tag ${pin} is not an open candidate` };
    if (withdrawn.length) {
      const w = withdrawn[withdrawn.length - 1];
      return { kind: 'refused', detail: firstStableRefusal(w.t.name, factFor(w)) };
    }
    const done = rcs.map((x) => x.p.version).sort(compareVersions);
    return done.length
      ? { kind: 'already-final', version: done[done.length - 1], detail: `every candidate's version is already final (newest: ${done[done.length - 1]})` }
      : { kind: 'none', detail: 'no candidate tag (vX.Y.Z-rc.N) whose version is not final yet' };
  }
  open.sort((a, b) => compareVersions(a.p.version, b.p.version) || a.p.n - b.p.n);
  const newest = open[open.length - 1];
  const superseded = [...new Set(open.map((x) => x.p.version).filter((v) => v !== newest.p.version))];

  // #548: --tag may name an OLDER open candidate. It is then judged on its own clock, exactly as
  // --auto judges it (decide() makes test-period and trunk-green over its own window required), so a
  // human can release what finished testing while trunk keeps merging; the newer candidates stay open.
  const chosen = pin ? open.find((x) => x.t.name === pin) : newest;
  if (!chosen) return { kind: 'refused', detail: `--tag ${pin} is not an open candidate` };
  const older = chosen !== newest;
  const t = chosen.t;
  if (!t.annotated || !String(t.subject || '').endsWith(CUT_SUBJECT_SUFFIX)) {
    return { kind: 'refused', detail: `${t.name} was not made by \`colab release cut\` (not an annotated tag whose message ends "${CUT_SUBJECT_SUFFIX}") — a candidate cut by hand is never finalized (CONVENTIONS.md §6)` };
  }
  if (!t.onMain) return { kind: 'refused', detail: `${t.name} (${String(t.sha).slice(0, 7)}) is not on ${remote}/main — candidates are cut from main` };
  if (!t.date || Number.isNaN(Date.parse(t.date))) return { kind: 'refused', detail: `${t.name} has no readable tagger date — the test period cannot be placed` };

  if (older) {
    // Only versions BELOW the pinned one are superseded by it; a newer version's candidates stay open.
    const below = [...new Set(open.map((x) => x.p.version).filter((v) => compareVersions(v, chosen.p.version) < 0))];
    const newer = open.filter((x) => compareVersions(x.p.version, chosen.p.version) > 0 || (x.p.version === chosen.p.version && x.p.n > chosen.p.n)).map((x) => x.t.name);
    return {
      kind: 'candidate',
      older: true,
      newest: newest.t.name,
      candidate: { tag: t.name, version: chosen.p.version, n: chosen.p.n, sha: t.sha, cutAt: new Date(t.date).toISOString() },
      superseded: below,
      detail: `${t.name} at ${String(t.sha).slice(0, 7)}, cut ${new Date(t.date).toISOString()} — an older candidate, judged on its own clock (newer, still open: ${newer.join(', ')})${below.length ? `; supersedes ${below.join(', ')}` : ''}`,
    };
  }
  return {
    kind: 'candidate',
    candidate: { tag: t.name, version: newest.p.version, n: newest.p.n, sha: t.sha, cutAt: new Date(t.date).toISOString() },
    superseded,
    detail: `${t.name} at ${String(t.sha).slice(0, 7)}, cut ${new Date(t.date).toISOString()}${superseded.length ? ` (supersedes ${superseded.join(', ')})` : ''}`,
  };
}

/**
 * --auto (#423): every OPEN candidate, newest first — the walk pickNewestClean takes. Each entry is
 * { tag, version, n, sha, cutAt, refused } where `refused` is null or why this one candidate can never
 * be finalized (hand-made, off main, no tagger date) — it is skipped, never finalized, and reported.
 */
function openCandidates(tags, remote = 'origin', firstStable) {
  const all = tags || [];
  const finals = new Set(all.filter((t) => parseVersion(t.name)).map((t) => t.name));
  const open = all.map((t) => ({ t, p: parseCandidate(t.name) })).filter((x) => x.p && !finals.has(x.p.version));
  open.sort((a, b) => compareVersions(b.p.version, a.p.version) || b.p.n - a.p.n);
  return open.map(({ t, p }) => {
    let refused = null;
    const fs = firstStableFactOf(p.version, firstStable);
    if (fs && fs.state !== 'live') refused = firstStableRefusal(t.name, fs);
    else if (!t.annotated || !String(t.subject || '').endsWith(CUT_SUBJECT_SUFFIX)) refused = `${t.name} was not made by \`colab release cut\` — a candidate cut by hand is never finalized`;
    else if (!t.onMain) refused = `${t.name} (${String(t.sha).slice(0, 7)}) is not on ${remote}/main`;
    else if (!t.date || Number.isNaN(Date.parse(t.date))) refused = `${t.name} has no readable tagger date — its test period cannot be placed`;
    return { tag: t.name, version: p.version, n: p.n, sha: t.sha, cutAt: refused ? null : new Date(t.date).toISOString(), refused };
  });
}

/**
 * #468: the one check that explains a verdict's state, as `<condition>: <detail>` — or null when the
 * state needs no explaining (finalized, already-final). What a reader of a run needs is WHY this
 * candidate did not finalize, not the whole checklist again.
 */
function stateDetail(verdict) {
  const v = verdict || {};
  const checks = v.checks || [];
  const failing = (name) => checks.find((c) => c.condition === name && !c.ok);
  const fmt = (c) => (c ? `${c.condition}: ${c.detail}` : null);
  switch (v.state) {
    case 'finalized': case 'already-final': return null;
    case 'held': return fmt(failing('release-hold'));
    case 'needs-new-candidate': return fmt(failing('regressions') || failing('trunk-green'));
    case 'testing': return fmt(failing('test-period') || failing('trunk-green'));
    case 'candidate-ready': return fmt(failing('human'));
    default: return fmt(checks.find((c) => c.required !== false && !c.ok) || checks.find((c) => !c.ok));
  }
}

/**
 * --auto (#423): `evaluations` is [{ candidate, verdict, period? }] NEWEST FIRST, one decide() per
 * candidate judged. Returns { candidate, verdict, skipped: [{ tag, state, detail, endsAt }] }:
 *   - any `held` verdict wins outright — a human veto is never walked around;
 *   - else the first `finalized` (the newest candidate clean on its own clock);
 *   - else the newest candidate's verdict (testing, refused …), with the older ones listed as skipped.
 * #468: each skipped entry says why (stateDetail) and when its own period ends, so a run that
 * finalizes nothing can say which candidate finals first — the fallback to the newest candidate
 * otherwise reads exactly like "only the newest candidate is considered".
 */
function pickNewestClean(evaluations) {
  const ev = evaluations || [];
  if (!ev.length) return { candidate: null, verdict: null, skipped: [] };
  const held = ev.find((e) => e.verdict.state === 'held');
  // #869: a candidate waiting for a human's go (candidate-ready, e.g. a v1.0.0 candidate after its
  // period) is handed over before falling back to a newer candidate still testing on a busy trunk.
  const pick = held
    || ev.find((e) => e.verdict.state === 'finalized')
    || ev.find((e) => e.verdict.state === 'candidate-ready')
    || ev[0];
  return {
    candidate: pick.candidate,
    verdict: pick.verdict,
    skipped: ev.filter((e) => e !== pick).map((e) => ({
      tag: e.candidate.tag, state: e.verdict.state, detail: stateDetail(e.verdict), endsAt: e.period ? e.period.endsAt : null,
    })),
  };
}

/**
 * #468: is any red trunk run (`redAts`, ISO createdAt times from trunkGreenVerdict's `redAt`) inside
 * this candidate's own window [start, endsAt)? The window is half-open exactly as trunkGreenVerdict
 * reads it. True means the candidate would read `needs-new-candidate` — IF the red run's workflow is
 * among the ones that vetted it; that is only known after a full judge, so a true here may be wrong
 * in the safe direction only: a final delayed, never one made.
 */
function windowHasRed(period, redAts) {
  if (!period) return null;
  const startMs = Date.parse(period.start);
  const endMs = Date.parse(period.endsAt);
  return (redAts || []).find((t) => { const ms = Date.parse(t); return ms >= startMs && ms < endMs; }) || null;
}

/**
 * #468: why a run produced no final, in one line, plus the candidate that finals first.
 *   state, candidate, checks   the picked verdict (and its candidate) — the run's reported state
 *   period                     the picked candidate's own period, or null
 *   skipped                    pickNewestClean's skipped list, the cheap-skipped testing ones included
 *   now                        ISO timestamp (the module stays clock-free)
 * Returns null when a final was made (or the version is already final); else { line, next } where
 * `next` = { tag, endsAt, hoursLeft } for the TESTING candidate whose own period ends soonest, or null.
 */
function whyNoFinal({ state, candidate, checks, period, skipped, now } = {}) {
  if (state === 'finalized' || state === 'already-final') return null;
  const nowMs = Date.parse(now);
  const testing = [
    ...(state === 'testing' && candidate && period ? [{ tag: candidate.tag, endsAt: period.endsAt }] : []),
    ...(skipped || []).filter((x) => x.state === 'testing' && x.endsAt),
  ].filter((x) => !Number.isNaN(Date.parse(x.endsAt)));
  testing.sort((a, b) => Date.parse(a.endsAt) - Date.parse(b.endsAt) || String(a.tag).localeCompare(String(b.tag)));
  const first = testing[0] || null;
  const next = first
    ? { tag: first.tag, endsAt: first.endsAt, hoursLeft: Number.isNaN(nowMs) ? null : Math.max(0, Math.ceil((Date.parse(first.endsAt) - nowMs) / 3600000)) }
    : null;
  const nextText = next ? `${next.tag} is first, its own test period ends ${next.endsAt}${next.hoursLeft !== null ? ` (${next.hoursLeft}h left)` : ''}` : null;
  const why = stateDetail({ state, checks });
  const tag = candidate ? candidate.tag : 'no candidate';
  let line;
  if (state === 'no-candidate') line = `no open candidate to finalize${why ? ` — ${why}` : ''}`;
  else if (state === 'testing') {
    const allTesting = (skipped || []).every((x) => x.state === 'testing');
    line = allTesting && nextText
      ? `no candidate's own test period has elapsed clean — ${nextText}`
      : `${tag} is still testing (${why || 'test period'})${nextText ? `; ${nextText}` : ''}`;
  } else line = `${tag}: ${state}${why ? ` — ${why}` : ''}${nextText ? `; ${nextText}` : ''}`;
  const older = (skipped || []).filter((x) => x.state !== 'testing');
  if (older.length && state === 'testing') {
    const counts = {};
    for (const x of older) counts[x.state] = (counts[x.state] || 0) + 1;
    line += `; older candidates: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}`;
  }
  return { line, next };
}

// ---- the run that cut the candidate (#566) ------------------------------------------------------

// Slack around the tag's cut instant: the tagger date is the runner's clock, a run's createdAt /
// updatedAt are GitHub's, both to the second.
const CUT_RUN_SLACK_MS = 120000;

/**
 * #819: the run id `colab release cut` recorded on the candidate's tag, read from the tag message's
 * HEADER paragraph only — the second blank-line-separated paragraph, after the subject. Everything a
 * human or a `--reason` might type lives BELOW that paragraph (signals, the migration section, a
 * condition's detail), so free text can never supply a `Cut-Run:`. Reading stops at the header's last
 * line, `Bump:` — the bump line carries a `--reason` verbatim, and a multi-line reason could otherwise
 * open a paragraph containing one.
 *
 * Returns the digit string, `'none'` (the cut happened outside Actions, so no run pushed the tag), or
 * null (no record: a candidate cut by a colab older than this change, or an unread tag).
 */
function parseCutRun(message) {
  if (typeof message !== 'string' || !message) return null;
  const header = message.split('\n\n')[1];
  if (!header) return null;
  for (const line of header.split('\n')) {
    if (/^Bump:/.test(line)) break;
    const m = /^Cut-Run:[ \t]*(\S+)[ \t]*$/.exec(line);
    if (m) return m[1] === 'none' ? 'none' : (/^\d+$/.test(m[1]) ? m[1] : null);
  }
  return null;
}

/**
 * Did the run that CUT this candidate finish what it does after the cut? `rows` are the workflow
 * runs at the candidate's commit (`git.ghRunsAtCommit`, null = unread), WITHOUT the #425 own-workflow
 * filter — the release workflow is exactly the one this reads; only the calling run itself is dropped
 * (`ownRunId`), since a run cannot vouch for or against itself while it is still running.
 *
 * The cutter is every run that was in progress at `cutAt` (the annotated tag's date): created no later
 * than the cut, and either not finished or finished no earlier than it. Each one must have concluded
 * `success`. Measured (#566): the run that cut a candidate had its image-publish job CANCELLED; ci-green
 * and full-suite set that run aside as superseded (#461 — a cancelled run never stands for its workflow
 * while that workflow has any other run at the sha) and counted an EARLIER run of the same workflow at
 * the same commit that concluded success having cut nothing. finalize said candidate-ready for a
 * candidate whose image did not exist. Here only the cutter vouches, and cancelled is a failure: a run
 * cancelled after its cut may have stopped before its publish.
 *
 * A CANCELLED row whose job count `jobCount(databaseId)` reads 0 never ran — the measured shape of a
 * pending run GitHub cancelled out of the release workflow's concurrency group when a newer one queued —
 * so it cut nothing and is dropped. Asked lazily, only for a cancelled row; null (unread) keeps it.
 *
 * A SKIPPED row whose jobs `jobsOf(databaseId)` read as all skipped (or none at all) never started a
 * job — the measured shape of a post-cut `workflow_run` smoke whose every job is gated by
 * `if: vars.<LANE>_CI == 'true'` while that lane has no runner (#749). It published nothing, so it is
 * neutral, the way #616 treats a skipped-only workflow for ci-green/full-suite, and the verdict names it
 * once. Asked lazily, only for a skipped row; null (unread) keeps it, and so does a run where any job
 * did something other than skip — a job that ran and then a publish skipped or cancelled is still the
 * #566 refusal. A re-run cannot change a skipped run (the same `if:` skips it again), so the refusal
 * offers `gh run rerun` only for a run that can conclude differently.
 *
 * #819: a bystander. A workflow in `policy.ignore` (`ship-ignore-workflows`) whose run fell inside the
 * cut window but was NOT the run that pushed the tag is set aside when the tag positively records a
 * different cutter (`cutRunId`, from `parseCutRun`). Such a run — the issue's `cut-run` started by a
 * `workflow_run` trigger fired by a failed sibling — cut nothing, and without the record the clock
 * window alone cannot tell it from the cutter. Set aside only when ALL of: the workflow is in
 * `policy.ignore`; `cutRunId` is a run id (a hand cut records `'none'` and settles it too); the row's id
 * differs from it; and `row.headBranch !== tag` (a run on the candidate's own tag is publishing THIS
 * candidate, so no config sets it aside). No record (`cutRunId === null`) sets nothing aside: refuse
 * when unsure, #566. The recorded run, when present in the rows, is counted even if its timestamps fall
 * outside the ~120s window — positive identification beats the clock, and a `--sha` cut (#622) runs
 * under `workflow_run` from elsewhere. Every set-aside run is named once in the verdict.
 *
 * No run in progress at the cut → ok: the candidate was cut by hand (`colab release cut` outside a
 * workflow), and no run owes it anything. A completed row with no `updatedAt` (an older read) cannot
 * be placed around the cut and is not counted — absence of the field never refuses.
 *
 * Returns { ok, detail, runs } — `runs` the cutter rows' ids, for the report.
 */
function cutRunVerdict(rows, { tag, cutAt, ownRunId = null, jobCount = null, jobsOf = null, policy = null, cutRunId = null } = {}) {
  if (rows === null || rows === undefined) return { ok: false, detail: `the workflow runs at ${tag} could not be read — the run that cut it cannot be checked`, runs: [] };
  const cut = Date.parse(cutAt);
  if (Number.isNaN(cut)) return { ok: false, detail: `${tag} carries no readable cut time — the run that cut it cannot be found`, runs: [] };
  const own = ownRunId === null || ownRunId === undefined || ownRunId === '' ? null : String(ownRunId);
  // #819: `cutRunId` is the id the tag records, `'none'` for a hand cut, null when the tag records none.
  const cutId = cutRunId === null || cutRunId === undefined || cutRunId === '' ? null : String(cutRunId);
  const recorded = cutId && cutId !== 'none' ? cutId : null;
  const ignore = policy && Array.isArray(policy.ignore) ? policy.ignore : [];
  const cutters = rows.filter((r) => {
    if (!r || (own && String(r.databaseId) === own)) return false;
    // #819: the positively recorded cutter is counted even if the clock would place it outside the window.
    if (!(recorded && String(r.databaseId) === recorded)) {
      const created = Date.parse(r.createdAt);
      if (Number.isNaN(created) || created > cut + CUT_RUN_SLACK_MS) return false;
      if (r.status !== 'completed') return true;
      const ended = Date.parse(r.updatedAt);
      if (Number.isNaN(ended) || ended < cut - CUT_RUN_SLACK_MS) return false;
      if (r.conclusion === 'cancelled' && typeof jobCount === 'function' && r.databaseId != null && jobCount(r.databaseId) === 0) return false;
      return true;
    }
    // The recorded cutter still honours the zero-job filter: a run GitHub cancelled before it ran cut nothing.
    if (r.conclusion === 'cancelled' && typeof jobCount === 'function' && r.databaseId != null && jobCount(r.databaseId) === 0) return false;
    return true;
  });
  const name = (r) => `${r.workflowName || '(unnamed workflow)'} run ${r.databaseId != null ? r.databaseId : '(id unread)'}`;
  // #749: a skipped run that started no job is gated off by its own `if:` — neutral, named once.
  const gatedOff = (r) => {
    if (r.status !== 'completed' || r.conclusion !== 'skipped' || typeof jobsOf !== 'function' || r.databaseId == null) return false;
    const jobs = jobsOf(r.databaseId);
    return Array.isArray(jobs) && jobs.every((j) => j && j.status === 'completed' && j.conclusion === 'skipped');
  };
  // #819: a cutter of an ignored workflow, on a branch other than the tag, that the tag does not record
  // as the cutter, is a bystander. Everything it could be — the recorded cutter, a hand cut, no record —
  // is kept, so an unclear record refuses rather than sets aside (#566).
  const fromIgnored = (r) => ignore.length > 0
    && r.headBranch !== tag
    && ignore.includes(verifyRuns.ownWorkflowName(r, policy));
  const bystanders = [];
  const untellable = [];
  const counted = [];
  for (const r of cutters) {
    if (!fromIgnored(r)) { counted.push(r); continue; }
    if (cutId === null) { untellable.push(r); counted.push(r); } // no record: refuse when unsure
    else if (cutId !== 'none' && String(r.databaseId) === cutId) counted.push(r); // it IS the recorded cutter
    else bystanders.push(r);
  }
  const noteBits = [
    ...bystanders.map((r) => `${name(r)} set aside (ship-ignore-workflows): not the run that cut ${tag}`),
    ...(untellable.length ? [`${tag} records no cutting run, so ${untellable.map(name).join(', ')} (ship-ignore-workflows) cannot be told from the cutter — cut by a colab older than this change; re-run it, or cut a new candidate (#819)`] : []),
    ...(recorded && !rows.some((r) => r && String(r.databaseId) === recorded) ? [`run ${recorded}, which the tag records as the cutter, was not found at this commit — its publish was not checked`] : []),
  ];
  const neutral = counted.filter(gatedOff);
  const vouching = counted.filter((r) => !neutral.includes(r));
  noteBits.push(...neutral.map((r) => `${name(r)} skipped by its own gate — not a publisher at this candidate`));
  const note = noteBits.length ? ` (${noteBits.join('; ')})` : '';
  const ids = vouching.map((r) => r.databaseId).filter((x) => x !== null && x !== undefined);
  if (!cutters.length) {
    const detail = recorded && recorded !== own
      ? `${tag} was cut by run ${recorded}, which was not found at this commit (${cutAt}) — its publish was not checked`
      : `no workflow run at ${tag} was in progress when it was cut (${cutAt}) — cut by hand, no run's publish to wait for`;
    return { ok: true, detail, runs: [] };
  }
  if (!vouching.length) return { ok: true, detail: `no run that cut ${tag} published anything after the cut${note}`, runs: [] };
  const bad = vouching.filter((r) => !(r.status === 'completed' && r.conclusion === 'success'));
  if (!bad.length) return { ok: true, detail: `the run that cut ${tag} (${vouching.map(name).join(', ')}) concluded success${note}`, runs: ids };
  const how = (r) => (r.status === 'completed' ? `concluded ${r.conclusion || 'with no conclusion'}` : `is still ${r.status || 'running'}`);
  // A skipped run is skipped again by the same `if:` on a re-run — never offer one for it.
  const rerunnable = (r) => r.status === 'completed' && r.conclusion !== 'skipped' && r.databaseId != null;
  const rerun = bad.filter(rerunnable).map((r) => `gh run rerun ${r.databaseId} --failed`);
  const running = bad.some((r) => r.status !== 'completed');
  const skipped = bad.filter((r) => r.status === 'completed' && r.conclusion === 'skipped');
  const next = [];
  if (rerun.length) next.push(`Re-run it (${rerun.join('; ')}) and finalize again, or cut a new candidate.`);
  else if (running) next.push('Wait for it to finish, then finalize again.');
  if (skipped.length) next.push(`A re-run cannot change ${skipped.map(name).join(', ')}: a skipped run is skipped again by the same condition, and ${typeof jobsOf === 'function' ? 'its jobs show one did not skip, or could not be read' : 'its jobs were not read'} — look at its jobs; if none started, it is gated off and publishes nothing (#749).`);
  return {
    ok: false,
    detail: `the run that cut ${tag} — ${bad.map((r) => `${name(r)} ${how(r)}`).join('; ')} — did not finish what it publishes after the cut (an image, a package, a Release): ${tag}'s artifacts may not exist. An earlier green run at the same commit that cut nothing cannot vouch for it (#566).${note} ${next.join(' ')}`,
    runs: ids,
  };
}

// ---- a failed deploy job: a report on a human final, a gate on an automatic one (#565) -------------

// A job whose name says it deploys. The release workflow deploys the candidate to staging after it has
// built, tested and published it; that job's failure is about the deploy target (a host the runner
// cannot reach, a registry permission, a sibling image that was never built), never about the code.
const DEPLOY_JOB_RE = /\bdeploy/i;

/** Does a job named `name` deploy? Read from the name: GitHub's job read carries no environment. */
function isDeployJob(name) {
  return DEPLOY_JOB_RE.test(String(name || ''));
}

/**
 * The runs at a candidate's commit that failed ONLY in deploy jobs (#565). `rows` are the run rows
 * (null = unread); `jobsOf(databaseId)` returns that run's jobs (`git.ghRunJobs`, null = unread), asked
 * lazily and only for a completed run that concluded `failure`.
 *
 * A run is deploy-only when its jobs were read, at least one did not pass, and every job that did not
 * pass (anything but success/skipped/neutral — cancelled included) is a deploy job. A job that builds,
 * tests or publishes failing keeps the run a failure; so does a run whose jobs could not be read.
 *
 * Returns { rows, failures } — `rows` a copy of `rows` where each deploy-only run reads `success` and
 * carries `deployFailed` (its failed deploy jobs), `failures` [{ workflowName, databaseId, jobs }] for
 * the report. Measuring this never decides anything: decide() uses the rewritten reading only on a
 * human final, and names the failures either way.
 */
function deployOnlyFailures(rows, jobsOf) {
  if (!Array.isArray(rows) || typeof jobsOf !== 'function') return { rows, failures: [] };
  const failures = [];
  const out = rows.map((r) => {
    if (!r || r.status !== 'completed' || r.conclusion !== 'failure' || r.databaseId == null) return r;
    const jobs = jobsOf(r.databaseId);
    if (!Array.isArray(jobs) || !jobs.length) return r;
    const bad = jobs.filter((j) => j && !(j.status === 'completed' && NOT_RED.has(j.conclusion)));
    if (!bad.length || !bad.every((j) => isDeployJob(j.name))) return r;
    const named = bad.map((j) => `${j.name} (${j.status === 'completed' ? j.conclusion || 'no conclusion' : j.status || 'unknown'})`);
    failures.push({ workflowName: r.workflowName || '(unnamed workflow)', databaseId: r.databaseId, jobs: named });
    return { ...r, conclusion: 'success', deployFailed: named };
  });
  return { rows: out, failures };
}

/** The `deploy-report` check's detail — what failed, and what it means on this final. */
function deployReportDetail(failures, { blocking }) {
  const what = failures.map((f) => `${f.workflowName} run ${f.databaseId}: ${f.jobs.join(', ')}`).join('; ');
  return blocking
    ? `a deploy job failed at this candidate (${what}); an automatic final treats it as blocking, so ci-green, full-suite and cut-run read the run as failed`
    : `a deploy job failed at this candidate (${what}); its build, tests and publish passed, so on a human final this is a report, not a gate: ci-green, full-suite and cut-run read that run without its deploy jobs. Check the deploy target before you finalize`;
}

// ---- the test period ----------------------------------------------------------------------------

/**
 * { start, endsAt, days, elapsed, detail } — start = max(cutAt, trackingCreatedAt), ISO strings. `days` 0
 * (#549, human final only) is no test period: elapsed at once, and the detail says so.
 */
function periodVerdict({ cutAt, trackingCreatedAt, testPeriodDays, now }) {
  const cut = Date.parse(cutAt);
  const created = trackingCreatedAt ? Date.parse(trackingCreatedAt) : NaN;
  const nowMs = Date.parse(now);
  const startMs = Number.isNaN(created) ? Math.max(cut, nowMs) : Math.max(cut, created);
  const endMs = startMs + testPeriodDays * 86400000;
  const elapsed = nowMs >= endMs;
  const left = Math.max(0, endMs - nowMs);
  const hours = Math.ceil(left / 3600000);
  return {
    start: new Date(startMs).toISOString(),
    endsAt: new Date(endMs).toISOString(),
    days: testPeriodDays,
    elapsed,
    detail: testPeriodDays === 0
      ? 'no test period (release.test-period: 0d, a human final — the human\'s finalize is the test, #549)'
      : elapsed
      ? `${testPeriodDays}d test period from ${new Date(startMs).toISOString()} ended ${new Date(endMs).toISOString()}`
      : `${testPeriodDays}d test period from ${new Date(startMs).toISOString()} ends ${new Date(endMs).toISOString()} (${hours}h left)`,
  };
}

/**
 * Trunk CI green THROUGHOUT the period. `runs` is the window's `gh run list --branch <b>` rows, merged
 * across windowBranches() by mergeWindowRuns() (null = unread), `truncated` true when a read hit its
 * limit, `branches` the branches read (named in the detail). Only runs created at/after `periodStart`, of a
 * workflow in `suiteWorkflows` (the workflows that vetted the candidate — an unrelated scheduled
 * workflow cannot veto a release), and not `pull_request` events, count.
 *
 * Returns { ok, permanent, pending, detail }:
 *   - a completed run that failed (anything but success/skipped/neutral/cancelled) -> permanent:
 *     trunk was red during this candidate's period, and nothing later un-reds it;
 *   - cancelled -> fine when a LATER run of the same workflow ON THE SAME BRANCH succeeded or is still running
 *     (pending), otherwise not clean (not permanent: a re-run can settle it);
 *   - a run still queued/in progress -> pending.
 */
function trunkGreenVerdict(runs, { periodStart, periodEnd = null, suiteWorkflows, truncated, branches = ['main'] }) {
  const on = (branches && branches.length ? branches : ['main']).join(' + ');
  if (runs === null || runs === undefined) return { ok: false, permanent: false, pending: false, detail: `gh run list on ${on} failed — cannot confirm trunk stayed green` };
  if (truncated) return { ok: false, permanent: false, pending: false, detail: 'the run list hit its read limit — cannot confirm trunk stayed green' };
  const startMs = Date.parse(periodStart);
  // #423: --auto bounds the window to the candidate's own period — a run after it closed is about newer code.
  const endMs = periodEnd ? Date.parse(periodEnd) : Infinity;
  const suite = new Set(suiteWorkflows || []);
  const inWindow = runs.filter((r) => r && Date.parse(r.createdAt) >= startMs && Date.parse(r.createdAt) < endMs && suite.has(r.workflowName || '(unnamed workflow)') && r.event !== 'pull_request');
  const red = inWindow.filter((r) => r.status === 'completed' && !NOT_RED.has(r.conclusion) && r.conclusion !== 'cancelled');
  if (red.length) {
    // #468: redAt — when each red run started — lets an --auto walk skip older candidates whose
    // window holds the same red run without paying a full judge for each (windowHasRed).
    return { ok: false, permanent: true, pending: false, redAt: red.map((r) => r.createdAt), detail: `trunk went red during the test period: ${red.map((r) => `${r.workflowName} ${r.conclusion}${r.branch ? ` on ${r.branch}` : ''} at ${String(r.headSha).slice(0, 7)} (${r.createdAt})`).join('; ')}` };
  }
  const unsettled = [];
  let pending = inWindow.some((r) => r.status !== 'completed');
  for (const c of inWindow.filter((r) => r.status === 'completed' && r.conclusion === 'cancelled')) {
    // #437: a later run on ANOTHER branch tested other code — it never settles this one's cancellation.
    const later = inWindow.filter((r) => r.workflowName === c.workflowName && (r.branch || null) === (c.branch || null) && Date.parse(r.createdAt) > Date.parse(c.createdAt));
    if (later.some((r) => r.status === 'completed' && r.conclusion === 'success')) continue;
    if (later.some((r) => r.status !== 'completed')) { pending = true; continue; }
    unsettled.push(`${c.workflowName} cancelled${c.branch ? ` on ${c.branch}` : ''} at ${String(c.headSha).slice(0, 7)} with no later run`);
  }
  if (unsettled.length) return { ok: false, permanent: false, pending: false, detail: `not settled: ${unsettled.join('; ')}` };
  if (pending) return { ok: false, permanent: false, pending: true, detail: 'a trunk run in the test period is still in flight' };
  return { ok: true, permanent: false, pending: false, detail: `${inWindow.length} run(s) on ${on} of the candidate's workflows since ${periodStart}${periodEnd ? ` until ${periodEnd}` : ''}, none red` };
}

/**
 * #437: the branches whose runs make up the trunk-green window. Candidates are cut from `main`, so
 * `main` is always read; where project.yml's `trunk:` is another branch (`trunk: dev` + `deploy: tag`)
 * it is read too. On that shape `main` receives CI only at promotions, so a `main`-only window holds
 * little beyond the promotion's own run and "trunk stayed green" would be close to vacuous — `trunk:`
 * is where the code under test actually moves during the period. A red run there counts exactly as a
 * red run on `main` does on `trunk: main`, where every run after the cut is newer code too.
 */
function windowBranches(trunk) {
  const t = String(trunk || '').trim();
  return t && t !== 'main' ? [t, 'main'] : ['main'];
}

/**
 * #437: `reads` is [{ branch, read }] where `read` is ghRunsSince()'s { runs, truncated } or null. Returns
 * { runs, truncated } with every row tagged `branch` (deduplicated by databaseId, first read wins), or
 * null when ANY branch could not be read — a window missing one branch is not a window that was clean.
 */
function mergeWindowRuns(reads) {
  const list = reads || [];
  if (!list.length || list.some((x) => !x || !x.read || !Array.isArray(x.read.runs))) return null;
  const seen = new Set();
  const runs = [];
  for (const { branch, read } of list) {
    for (const r of read.runs) {
      if (!r) continue;
      if (r.databaseId !== undefined && r.databaseId !== null) {
        if (seen.has(r.databaseId)) continue;
        seen.add(r.databaseId);
      }
      runs.push({ ...r, branch });
    }
  }
  return { runs, truncated: list.some((x) => !!x.read.truncated) };
}

/**
 * `edges` is the tracking issue's blocked_by list [{ number, state, closedAt }] (null = unread;
 * [] when there is no tracking issue yet). Returns { ok, permanent, detail }.
 */
function regressionVerdict(edges, { periodStart }) {
  if (edges === null || edges === undefined) return { ok: false, permanent: false, detail: 'the tracking issue\'s blocked_by edges could not be read — an unread regression is not a cleared one' };
  const startMs = Date.parse(periodStart);
  const open = edges.filter((e) => String(e.state).toLowerCase() !== 'closed');
  const closedAfter = edges.filter((e) => String(e.state).toLowerCase() === 'closed' && (!e.closedAt || Date.parse(e.closedAt) >= startMs));
  if (open.length) return { ok: false, permanent: false, detail: `open regression(s) against the candidate: ${open.map((e) => `#${e.number}`).join(', ')}` };
  if (closedAfter.length) {
    return { ok: false, permanent: true, detail: `regression(s) fixed after this candidate's test period began (${closedAfter.map((e) => `#${e.number}`).join(', ')}) — the fix is not in it; a new candidate is owed` };
  }
  return { ok: true, permanent: false, detail: edges.length ? `${edges.length} regression edge(s), all closed before the test period began` : 'no regression recorded against the candidate' };
}

// ---- an operator-granted automatic final (#441) ------------------------------------------------

/**
 * On a deploy-tag route whose final the operator granted automatic (release.final-grant), a final
 * that deploys production must not carry a database migration nobody granted: migration stays a
 * human gate. `paths` is every migration file changed since the last final (null = unread);
 * `grant` is migration-grant.js evaluateIssue() of the version's TRACKING issue, bound to the
 * version (`colab migration-grant <tracking> --branch vX.Y.Z`), or null when there was nothing to
 * evaluate. `layout` (#671) says whether a migration could have been seen at the candidate at all:
 * true = a `migrations:` prefix is declared or a default layout (Laravel database/migrations/,
 * Prisma prisma/migrations/) exists in the tree; false = neither, so an empty `paths` is "nothing
 * read", not "nothing changed"; null/absent = the tree could not be read. An empty `paths` passes
 * only with a layout — or (#672) with `none`: the candidate's committed `migrations: none` block
 * (`{ reason, dirs? }` — `dirs` the default-layout directories found, for the refusal), honoured only where no default layout exists (`layout` false). With a layout there
 * (`layout` true) the declaration is a contradiction and the gate refuses, migrations changed or not:
 * a repo that can have migrations is never waved through; an unread tree still fails closed.
 * #676: `layout` true comes from a declared path only when it EXISTS at the candidate
 * (migration-paths.js declaredPresence); `missing` lists the declared paths that do not. Every detail
 * names them, and with nothing else to read the refusal says so — a misspelled or stale path is not
 * a layout. Missing beside a real layout is reported, never refused: the gate reads what exists.
 * Returns { ok, detail } (+ unread: true when something could not be read).
 */
function migrationGrantVerdict(args) {
  const { missingNamed, ...v } = migrationGrantVerdictCore(args);
  const note = missingNamed ? '' : migrationPaths.missingNote(args.missing);
  return note ? { ...v, detail: `${v.detail} — ${note}` } : v;
}

function migrationGrantVerdictCore({ paths, grant, since, layout, none, missing }) {
  if (paths === null || paths === undefined) return { ok: false, unread: true, detail: 'the migration files since the last final could not be read — an unread migration is not an absent one' };
  if (none) {
    if (layout === true) return { ok: false, detail: `${migrationPaths.noneContradiction(none, none.dirs && none.dirs.length ? none.dirs : ['a Laravel database/migrations/ or Prisma prisma/migrations/ directory'])} — then the usual migration grant applies (COLAB_HUMAN=1 colab migration-grant <tracking issue> --branch <version>)` };
    if (layout === false && !paths.length) return { ok: true, detail: `no schema migrations to read since ${since || 'the first commit'}: the repo declares \`migrations: none\` (${none.reason}), and no Laravel or Prisma migrations directory exists at the candidate` };
  }
  if (!paths.length) {
    // #671: fail closed where nothing could have been seen — an automatically deployed final never
    // reads "nothing read" as "nothing changed". The way out is named in the detail, never implied —
    // route-neutral: release finalize prints its own human command, and route deploy-tag-fast has none.
    // #673: a schema applied inline by the server's own code is declarable too — as the FILE — and the
    // detail names the grant command that clears its next change, so no one reaches for a raw tag.
    const wayOut = 'declare where the schema lives as `migrations:` in .github/project.yml (project.schema.md `migrations`) — a migration directory (`migrations: [backend/migrations/]`) or, for a schema the server applies inline, the file itself (`migrations: [server/db.ts]`); a change under it then clears the usual way (COLAB_HUMAN=1 colab migration-grant <tracking issue> --branch <version>). A repo with no schema migrations at all declares that instead, with its reason (`migrations:` then `none: <why>`, #672). Until then the final is a human act, not the grant\'s';
    if (layout === false && missing && missing.length) {
      // #676: declared, but nothing it names is there — the same "cannot see" as an undeclared repo.
      return { ok: false, missingNamed: true, detail: `no migration was read since ${since || 'the first commit'}: the declared \`migrations:\` ${missing.length === 1 ? 'path' : 'paths'} ${missing.join(', ')} ${missing.length === 1 ? 'does' : 'do'} not exist at the candidate and there is no Laravel database/migrations/ or Prisma prisma/migrations/ directory, so a migration would be invisible — fix the path (a misspelled or stale entry is not a layout, #676), or ${wayOut}` };
    }
    if (layout === false) return { ok: false, detail: `no migration was read since ${since || 'the first commit'}: no \`migrations:\` declared and no Laravel database/migrations/ or Prisma prisma/migrations/ directory at the candidate, so a migration elsewhere would be invisible — ${wayOut}` };
    if (layout !== true) return { ok: false, unread: true, detail: `the tree at the candidate could not be read for a migration layout, so an empty migration list since ${since || 'the first commit'} is not evidence that none changed — ${wayOut}` };
    return { ok: true, detail: `no migration file changed since ${since || 'the first commit'}` };
  }
  const list = paths.join(', ');
  // `granted` (#709): the tracking issue whose live grant cleared it — what lets route deploy-tag-fast
  // read the same human decision as clearing a destructive schema change (release-cut.js decide()).
  if (grant && grant.ok) return { ok: true, granted: grant.issue, detail: `${paths.length} migration file(s) since ${since || 'the first commit'} (${list}), granted on the tracking issue #${grant.issue}` };
  return {
    ok: false,
    detail: `${paths.length} migration file(s) since ${since || 'the first commit'} (${list}) and no migration grant on the release${grant && grant.reason ? ` (${grant.reason})` : ''} — an automatically deployed final never carries an ungranted migration; a human finalizes, or grants it first (COLAB_HUMAN=1 colab migration-grant <tracking issue> --branch <version>)`,
  };
}

// ---- the verdict --------------------------------------------------------------------------------

/** The one command a human runs to finalize — printed and posted, never written into a skill. */
function handoffCommand(tag) {
  return `COLAB_HUMAN=1 colab release finalize --tag ${tag} --answered-by "<your name>"`;
}

/**
 * `facts`:
 *   policy       release-policy.js evaluateRelease(doc)
 *   selection    selectCandidate(...)
 *   tracking     { number|null, title|null, createdAt|null, held, wouldCreate } | { error } — `title` is the
 *                matched issue's own, shown so a record that is not `release: vX.Y.Z` is visible (#575);
 *                `none: '<why>'` (#681) names why no record is opened at all (a forge remote)
 *   supersededHeld  [issue numbers]
 *   period       periodVerdict(...)            (when there is a candidate)
 *   trunk        trunkGreenVerdict(...)
 *   regressions  regressionVerdict(...)
 *   ci, suite, schema, switches   { ok, detail }
 *   schemaGrant  #770 — { ok, issue, version, reason } the migration grant on this version's tracking issue
 *                (colab measureSchemaGrant); read only once `schema` is a measured destructive finding
 *   heavy        #610 — integration-profile.js releaseHeavyCondition(): { ok, pending, detail }; absent → no row
 *   cutRun       #566 — cutRunVerdict(): the run that cut the candidate concluded success
 *   finalGrant   #441 — release-policy.js finalGrantVerdict() of policy.effective.finalGrant (only
 *                read when the policy carries one; absent = unresolved, never a grant)
 *   migrations   #441 — migrationGrantVerdict() (only read when the policy carries a grant)
 *   human        { bar: bool, answeredBy }
 *
 * Returns { state, checks: [{ condition, ok, required, detail }], finalTag, handoff, grant }.
 *
 * #441: where the final is automatic only by an operator's grant (deploy-tag + release.final-grant),
 * the grant must still resolve AND no ungranted migration may ride along. Either one failing does not
 * refuse the release — it takes the automatic final away, so the run stops at candidate-ready and
 * hands a human the one command, exactly as on an ungranted deploy-tag repo. A human running the
 * bar on a granted repo takes the human path too: the grant adds a way to finalize, never removes one.
 * `grant` in the verdict is { issue, ruledBy } when a granted automatic final was reached, else null.
 */
function decide(facts) {
  const f = facts || {};
  const checks = [];
  const add = (condition, ok, detail, required = true) => checks.push({ condition, ok: !!ok, required, detail });
  let versionDecision = null;
  let firstStableApplies = false;
  const out = (state, extra = {}) => ({
    state, checks, finalTag: null, handoff: null, grant: null,
    ...(firstStableApplies ? { versionDecision } : {}),
    ...extra,
  });

  const p = f.policy;
  const finalMode = p && p.effective ? p.effective.final : 'human';
  const row = p && p.derived ? p.derived.row : 'unmatched';
  if (!p) add('release-policy', false, 'no release policy was evaluated');
  else if (p.findings && p.findings.length) add('release-policy', false, `the release: block is invalid — ${p.findings.map((x) => x.text).join('; ')}`);
  else if (!/^released-/.test(row)) add('release-policy', false, `${p.derived.axis}: ${p.derived.why} — nothing to finalize here (CONVENTIONS.md §6, The release rung)`);
  else add('release-policy', true, `${p.derived.axis} (${row}): final ${finalMode}, test period ${p.effective.testPeriodDays}d`);
  if (!checks[0].ok) return out('refused');
  // #446: route deploy-tag-fast tags its finals in `release cut --auto`, with no candidate. A leftover
  // candidate from an earlier route is superseded by the next final — never finalized here, where the
  // grant would otherwise finalize an old -rc days after the operator chose the fast route.
  if (p.effective.finalize === 'on-green-head') {
    add('candidate', false, 'route deploy-tag-fast cuts its finals in `colab release cut --auto` on every green head — there is no candidate to finalize; one left over from an earlier route is superseded by the next final');
    return out('no-candidate');
  }

  const s = f.selection || { kind: 'none', detail: 'no candidate selected' };
  if (s.kind === 'none') { add('candidate', false, s.detail); return out('no-candidate'); }
  if (s.kind === 'already-final') { add('candidate', true, s.detail); return out('already-final', { version: s.version }); }
  if (s.kind !== 'candidate') { add('candidate', false, s.detail); return out('refused'); }
  // #866: when an older candidate is pinned, the verdict names what the final leaves out — the
  // newer open candidates (in selection.detail) and how many commits on main it does not contain
  // (selection.leftOut, measured by the CLI).
  const leftOutNote = s.older
    ? (Number.isFinite(s.leftOut)
      ? ` — leaves out ${s.leftOut} commit${s.leftOut === 1 ? '' : 's'} on main since it was cut`
      : ' — leaves out an unknown number of commits on main since it was cut')
    : '';
  add('candidate', true, `${s.detail}${leftOutNote}`);
  const cand = s.candidate;

  // #869: the first-stable decision fact. `undefined` = not supplied (the output is unchanged);
  // `null` = live; an object says live (with issue/ruledBy) or why it is not (withdrawn/unread).
  const fs = firstStableFactOf(cand.version, f.firstStable);
  firstStableApplies = !!fs;
  const firstStableLive = firstStableApplies && fs.state === 'live';
  const fsIssue = firstStableLive && fs.issue !== undefined && fs.issue !== null ? fs.issue : null;
  const fsRuledBy = fsIssue !== null ? (fs.ruledBy || null) : null;
  // The CLI builds `null` for a live fact (plan part 5) and names the decision it read separately.
  const named = firstStableLive && fsIssue === null && f.versionDecision && f.versionDecision.issue !== undefined
    ? { issue: f.versionDecision.issue, ruledBy: f.versionDecision.ruledBy || null } : null;
  versionDecision = firstStableLive
    ? (fsIssue !== null ? { issue: fsIssue, ruledBy: fsRuledBy } : named)
    : null;
  if (firstStableApplies) {
    // #869: the policy row states the period this candidate runs for (library-fast gives a v1.0.0
    // candidate TEST_PERIOD_DAYS instead of none).
    // The row index 0 is the release-policy row added above.
    checks[0].detail = `${p.derived.axis} (${row}): final ${finalMode}, test period ${testPeriodDaysFor(cand.version, p.effective.testPeriodDays)}d — ${FIRST_STABLE_VERSION} is a first-stable candidate`;
  }

  const t = f.tracking || {};
  if (t.error) { add('tracking-issue', false, t.error); return out('refused'); }
  // #681: `none` — a remote where no run opens a tracking record (a forge: the adopter's tracker).
  add('tracking-issue', true, t.number ? `#${t.number} (${t.title ? JSON.stringify(t.title) : trackingTitle(cand.version)})` : t.none ? `none — ${t.none}` : `none yet — ${t.wouldCreate ? 'this run opens' : 'a non-dry run opens'} "${trackingTitle(cand.version)}"`);

  const held = [...(t.held && t.number ? [t.number] : []), ...(f.supersededHeld || [])];
  add('release-hold', !held.length, held.length
    ? `${HOLD_LABEL} on ${held.map((n) => `#${n}`).join(', ')} — a human veto; not finalized while it is present, and no command removes it`
    : `no ${HOLD_LABEL} on the tracking issue${(f.supersededHeld || []).length ? '' : ' or any superseded open one'}`);

  // #869: a v1.0.0 candidate exists only while the owner's recorded first-stable decision is live.
  if (firstStableApplies) {
    const liveIssue = fsIssue !== null ? fsIssue : (named ? named.issue : null);
    const liveRuledBy = fsIssue !== null ? fsRuledBy : (named ? named.ruledBy : null);
    const detail = firstStableLive
      ? `live — the owner's recorded decision sets ${FIRST_STABLE_VERSION}${liveIssue !== null ? ` (release.first-stable #${liveIssue}${liveRuledBy ? `, ruled by ${liveRuledBy}` : ''})` : ''}`
      : fs.state === 'unread'
        ? `the first-stable decision could not be read — ${fs.reason || 'unread'}; an unread decision is not a live one`
        : `the first-stable decision is not live — ${fs.reason || 'withdrawn'}`;
    add('first-stable', firstStableLive, detail);
  }

  const h = f.human || { bar: false };
  // #441: an automatic final that deploys production exists only by the operator's grant.
  const granted = p.effective.finalGrant || null;
  let auto = finalMode === 'auto';
  let grantUsed = null;
  if (granted && auto) {
    const g = f.finalGrant || { ok: false, detail: `release.final-grant #${granted.issue} was not resolved — an unresolved grant is not a grant` };
    add('final-grant', g.ok, `${g.detail}${g.ok ? '' : ' — the final falls back to a human act'}`, false);
    const mig = f.migrations || { ok: false, detail: 'migrations since the last final were not measured' };
    add('migration-grant', mig.ok, `${mig.detail}${mig.ok || !g.ok ? '' : ' — the final falls back to a human act'}`, false);
    if (!g.ok || !mig.ok || h.bar) auto = false;
    else grantUsed = { issue: granted.issue, ruledBy: g.ruledBy || null };
  }
  const reg = f.regressions || { ok: false, permanent: false, detail: 'not measured' };
  add('regressions', reg.ok, reg.detail);
  const per = f.period || { elapsed: false, detail: 'not measured' };
  // #627: an early human final. On a route whose final is automatic (and not by an operator's grant —
  // a granted deploy-tag final is already a human act whenever a human runs it), the test-period floor
  // binds the MACHINE: a human who answers for the release (the bar: COLAB_HUMAN=1 + --answered-by,
  // and --early, all three) may finalize the newest candidate before its period elapses. test-period
  // is then reported, not required; trunk-green stays required over the part of the window that has
  // elapsed (the CLI reads it up to now); every other check applies unchanged. --auto never carries
  // the bar, so nothing an agent sets alone shortens a period.
  let early = null;
  if (h.early) {
    const why = !h.bar ? 'needs the human bar (COLAB_HUMAN=1 + --answered-by)'
      : finalMode !== 'auto' ? 'applies only where the final is automatic — here the final is already a human act, and the test period is not required of it'
        : granted ? `applies only where the final is automatic by the row — here it is automatic only by the operator's grant (release.final-grant #${granted.issue}), so a human final already skips the period`
          : s.older ? 'applies only to the newest open candidate — an older one is finalized only once its own period elapsed clean (#548)'
            : null;
    if (why) add('early-final', false, `--early ${why}`);
    else {
      const startMs = Date.parse(per.start);
      const nowMs = Date.parse(f.now);
      const elapsedHours = Number.isNaN(startMs) || Number.isNaN(nowMs) ? null : Math.max(0, Math.floor((nowMs - startMs) / 3600000));
      const periodHours = Number(per.days) * 24;
      early = { answeredBy: h.answeredBy, elapsedHours, periodHours, at: f.now || null };
      add('early-final', true, per.elapsed
        ? `--early by ${h.answeredBy}, but the ${per.days}d test period has already elapsed — an ordinary human final`
        : `early human final, answered by ${h.answeredBy}: ${elapsedHours === null ? 'an unknown part' : `${elapsedHours}h`} of the ${periodHours}h test period elapsed — the floor binds the machine, not a person who answers for the release (CONVENTIONS.md §6)`);
      auto = false;
    }
  }
  // #548: an older candidate pinned by --tag is finalized only on its own clean clock — the rule
  // --auto applies to it — whatever the row: a newer candidate exists, so "the human is the test"
  // no longer explains why THIS one, and its own clean period is what does.
  // #866: on a route where the final is a person's act, a person's yes counts for the exact
  // candidate they were asked about, also before its test period ends. The bar's older `--tag`
  // reports the period instead of requiring it, while trunk-green stays required over its window.
  // `--auto` (and an automatic final) is unchanged: there the older candidate's period stays required.
  const humanOlder = !!s.older && !auto && !!h.bar;
  const ownClock = auto || (!!s.older && !humanOlder);
  add('test-period', per.elapsed, humanOlder
    ? `${per.detail} — reported, not required: a person's yes names the candidate it was asked about, also before its test period ends (#866)`
    : s.older && !auto ? `${per.detail} — required: an older candidate is finalized only once its own period elapsed clean (#548)` : early && !per.elapsed ? `${per.detail} — reported, not required: an early human final (#627)` : per.detail, ownClock);
  const tr = f.trunk || { ok: false, permanent: false, pending: false, detail: 'not measured' };
  // #627/#866: an early or human-bar older final keeps trunk-green REQUIRED — over the elapsed
  // part of the window, up to the moment of the final.
  const trunkRequired = ownClock || !!early || humanOlder;
  add('trunk-green', tr.ok, early ? `${tr.detail} (the elapsed part of the window, up to the early final)` : humanOlder ? `${tr.detail} (required from the start of its window up to this final, #866)` : tr.detail, trunkRequired);
  // #565: a run that failed only in deploy jobs is a report on a human final (the human who decides
  // sees it), and stays a gate on an automatic one. `deployReport` carries the verdicts re-read with
  // those runs counted as passed; it is absent when no such run exists.
  const dr = f.deployReport && Array.isArray(f.deployReport.failures) && f.deployReport.failures.length ? f.deployReport : null;
  const lenient = !!dr && !auto;
  const pick = (strict, relaxed) => (lenient && relaxed ? relaxed : strict);
  for (const [condition, v] of [['ci-green', pick(f.ci, dr && dr.ci)], ['full-suite', pick(f.suite, dr && dr.suite)], ['cut-run', pick(f.cutRun, dr && dr.cutRun)]]) {
    add(condition, v && v.ok, v ? v.detail : 'not measured');
  }
  if (dr) add('deploy-report', false, deployReportDetail(dr.failures, { blocking: !lenient }), false);
  // #610: the heavy lane green at the candidate's exact sha, under every integration profile.
  // integration-profile.js releaseHeavyCondition; absent from `facts` (a caller predating it) → no row.
  const hv = f.heavy || null;
  if (hv) add('heavy-lane', hv.ok, hv.detail);
  // #770: `release cut` clears a MEASURED destructive finding on the migration grant bound to the version's
  // tracking issue (#733); the final is the same person's decision on the same record, so the same grant
  // clears it here. Only a measured finding (never an unread tree, never a `migrations: none`
  // contradiction) and only a grant for THIS candidate's version; anything else refuses as before.
  let schema = f.schema;
  const sg = f.schemaGrant;
  if (schema && !schema.ok && schema.destructive && !schema.unread) {
    if (sg && sg.ok && sg.issue && sg.version === cand.version) {
      schema = { ok: true, detail: `${schema.detail} — cleared by a person's decision: the migration grant on the tracking issue #${sg.issue} for ${cand.version} (CONVENTIONS.md §6 contract item 4)` };
    } else {
      schema = { ...schema, detail: `${schema.detail} — a person lets it through with the migration grant on ${cand.version}'s tracking issue: COLAB_HUMAN=1 colab migration-grant ${t.number || '<tracking issue>'} --branch ${cand.version} (read the migration first — the grant is the review)${sg && !sg.ok && sg.reason ? `; the grant read: ${sg.reason}` : ''}` };
    }
  }
  for (const [condition, v] of [['schema-additive', schema], ['switch-dependencies', f.switches]]) {
    add(condition, v && v.ok, v ? v.detail : 'not measured');
    if (v && v.checked === false) checks[checks.length - 1].checked = false; // #670: passes, never a ✓
  }
  // #424: before any final — the tag equals the manifests, the commit is on trunk, the version outranks the latest final.
  for (const c of releaseTag.preTagChecks({ tag: cand.version, manifests: f.manifests, ancestry: f.ancestry, tags: f.tags, trunk: 'main', versionSource: p.effective.versionSource === 'tag' ? 'tag' : 'manifest' })) add(c.condition, c.ok, c.detail);
  if (!auto || firstStableApplies) {
    add('human', h.bar, h.bar
      ? `human bar met — answered by ${h.answeredBy}`
      : 'the final tag is a human act on this row: an agent run stops at candidate-ready and hands over the command');
  }

  if (held.length) return out('held');
  if ((reg.permanent) || (trunkRequired && tr.permanent)) return out('needs-new-candidate');
  const blocking = checks.filter((c) => c.required && !c.ok && !['test-period', 'trunk-green', 'human'].includes(c.condition)
    && !(c.condition === 'heavy-lane' && hv && hv.pending));
  if (blocking.length) return out('refused');
  if (ownClock) {
    if (!tr.ok && !tr.pending) return out('refused');
    if (!per.elapsed || tr.pending) return out('testing');
  }
  if (early || humanOlder) {
    if (!tr.ok && !tr.pending) return out('refused');
    if (tr.pending) return out('testing');
  }
  if (hv && hv.pending) return out('testing'); // #610: the heavy lane is still to run or still running
  // #869: a live first-stable candidate is still handed to a person before the final — on every route,
  // including one whose final is automatic: the decision sets the version, never the final tag.
  if (firstStableApplies && !h.bar) return out('candidate-ready', { handoff: handoffCommand(cand.tag) });
  if (auto) return out('finalized', { finalTag: cand.version, grant: grantUsed });
  if (!h.bar) return out('candidate-ready', { handoff: handoffCommand(cand.tag) });
  return out('finalized', { finalTag: cand.version, ...(early && !per.elapsed ? { early } : {}) });
}

// ---- announcing the final (#426) ----------------------------------------------------------------

// GitHub's closing-keyword vocabulary — kept identical to lib/squash.js CLOSING_KEYWORD_RE.
const CARRIED_RE = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s*:?\s*#(\d+)\b/gi;

/**
 * The issue numbers a release carries: every closing reference in `messages` (the commit messages in
 * the version's range), deduplicated, ascending, minus `exclude` (the release tracking issues — a
 * record, never something a release "fixes").
 */
function carriedIssues(messages, { exclude = [] } = {}) {
  const skip = new Set((exclude || []).map(Number));
  const out = new Set();
  for (const msg of messages || []) {
    CARRIED_RE.lastIndex = 0;
    let m;
    while ((m = CARRIED_RE.exec(String(msg || '')))) {
      const n = Number(m[1]);
      if (n > 0 && !skip.has(n)) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** The highest final tag strictly below `version`, or null — the lower bound of what `version` carries. */
function previousFinal(tagNames, version) {
  const below = (tagNames || []).filter((t) => parseVersion(t) && compareVersions(t, version) < 0).sort(compareVersions);
  return below.length ? below[below.length - 1] : null;
}

/** The event fields of a "released in" comment — one per issue per version. */
function releasedEvent(version) { return { released: version }; }

/** The comment body posted on each carried issue (marker included) — codec `encodeReleasedComment`. */
function releasedComment(version, sha, early = null) {
  return releaseCodec.encodeReleasedComment({ version, sha, early });
}

/**
 * #627: the one sentence an early human final is recorded with — on the tag, the tracking issue and
 * every "Released in" comment: who answered, how much of the period had elapsed.
 */
function earlyLine(early) {
  const e = early || {};
  const part = e.elapsedHours === null || e.elapsedHours === undefined ? 'an unknown part' : `${e.elapsedHours}h`;
  return `answered by ${e.answeredBy} after ${part} of the ${e.periodHours}h test period${e.at ? ` (${e.at})` : ''} — a human final before the period elapsed (CONVENTIONS.md §6)`;
}

/** The final tag's annotated message: which candidate, which period, every condition, who. */
function tagMessage(verdict, { candidate, period, actor, checkedBy }) {
  return [
    `${candidate.version} — release (colab release finalize)`,
    '',
    `Candidate: ${candidate.tag}`,
    `Commit: ${candidate.sha}`,
    period ? (period.days === 0 ? 'Test period: none (release.test-period: 0d — the human final is the test)' : `Test period: ${period.start} -> ${period.endsAt}`) : null,
    verdict.early ? `Early final: ${earlyLine(verdict.early)}` : null,
    `Finalized by: ${actor}`,
    verdict.versionDecision ? `Version decided by: release.first-stable -> decision #${verdict.versionDecision.issue}${verdict.versionDecision.ruledBy ? `, ruled by ${verdict.versionDecision.ruledBy}` : ''}` : null,
    checkedBy ? `Checked by: ${checkedBy}` : null,   // #673: which colab decided
    verdict.grant ? `Automatic final granted by: release.final-grant -> decision #${verdict.grant.issue}${verdict.grant.ruledBy ? `, ruled by ${verdict.grant.ruledBy}` : ''} (an operator's per-repo grant; deleting it, or final: human, revokes it)` : null,
    '',
    'Conditions (CONVENTIONS.md §6):',
    ...verdict.checks.map((c) => `- ${c.condition}: ${c.checked === false ? 'not checked' : c.ok ? 'ok' : (c.required ? 'FAILED' : 'informational')} — ${c.detail}`),
  ].filter((l) => l !== null).join('\n') + '\n';
}

module.exports = {
  STATES, CONDITIONS, HOLD_LABEL, CUT_SUBJECT_SUFFIX,
  FIRST_STABLE_VERSION, TEST_PERIOD_DAYS, isFirstStableVersion, testPeriodDaysFor, firstStableFactOf, firstStableRefusal,
  parseVersion, compareVersions, parseCandidate,
  parseReleaseMarker, releaseMarker, eventMarker, hasEvent, trackingTitle, trackingBody,
  selectCandidate, openCandidates, pickNewestClean, stateDetail, windowHasRed, whyNoFinal, periodVerdict, cutRunVerdict, parseCutRun, isDeployJob, deployOnlyFailures, deployReportDetail, trunkGreenVerdict, windowBranches, mergeWindowRuns, regressionVerdict,
  handoffCommand, decide, tagMessage, earlyLine, migrationGrantVerdict,
  carriedIssues, previousFinal, releasedEvent, releasedComment,
};
