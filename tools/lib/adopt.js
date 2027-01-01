'use strict';
/**
 * tools/lib/adopt.js — the core of `colab adopt` (#199, commit 1 of 2).
 *
 * This unit is DETECT / DERIVE / REPORT only. It never asks a human a question, never gates on
 * `COLAB_HUMAN`, and never writes `.github/project.yml` — see the plan on #199 for why asking and
 * writing are a separate commit ("the seam"). What lives here is the part that is useful on its
 * own: read whatever a repo has already declared, detect what its working tree already states,
 * derive what §9's checklist says follows from those answers, and hand back a structured report.
 *
 * Pure and injected-`io`, on purpose — every function here is unit-testable with a scripted `io`,
 * no real git/filesystem required (`tools/lib/adopt.test.js`); the real CLI wiring
 * (`tools/colab`'s `cmdAdopt`) is the only place that touches `fs`/`git` for real.
 *
 * `io` matches the local shape of `makeSource()` in `audit/audit.mjs` (~:538-590) — deliberately
 * narrow, three functions:
 *   readFile(relPath) -> string | null    file contents, or null if unreadable/absent
 *   listDir(relPath)  -> string[]         non-recursive listing, [] if unreadable/absent
 *   tags()            -> string[] | null  every git tag, or null if undeterminable
 *
 * Git facts that are NOT plain file reads (trunk, `core.hooksPath`, the fork remote and `git ls-files`
 * for #449) are passed in separately via
 * `extra`, rather than folded into `io` — `detectTrunk()` already lives in `tools/lib/git.js` and
 * belongs to the CLI layer, not duplicated here.
 *
 * `.github/project.yml`'s FIVE rows are exactly §9's shared question set (CONVENTIONS.md §9):
 * tier, room, exposure, writes, channels. `trunk`/`stack`/`ports` are DETECTED, never asked, and
 * are reported alongside the rows without being rows themselves.
 */

const axisAuthority = require('./axis-authority.js');
const writesAuthority = require('./writes-authority.js');
const yaml = require('./yaml.js');
const { consumerEvidence, describeEvidence } = require('./consumer-evidence.js');
const { evaluateExposure } = require('./exposure-shape.js');
const { UserError } = require('./util.js');
const dataExemption = require('./data-exemption.js'); // #762
const labels = require('./codec/labels.js');
const integrationProfile = require('./integration-profile.js'); // #880
const shipBatch = require('./ship-batch.js'); // #880

const ROW_NAMES = ['tier', 'room', 'exposure', 'writes', 'channels'];

/** #533: the rows that change a gate — the only ones a fresh adoption ASKS. `tier` here is the
 * production/deploy pair; `exposure` sets the gate count. The other three are optional in the
 * schema and legal absent (room → trail verbosity, writes → `free` is the default, channels →
 * descriptive), so adoption leaves them unanswered and names the `--axis` command instead. */
const GATING_ROWS = Object.freeze(['tier', 'exposure']);
const OPTIONAL_ROWS = Object.freeze(['room', 'writes', 'channels']);

// ---------------------------------------------------------------------- descriptor read

/** Parsed `.github/project.yml`, or {} when absent/unparseable — never throws. */
function readDescriptor(io) {
  const text = io.readFile('.github/project.yml');
  if (text === null) return {};
  try {
    return yaml.parse(text) || {};
  } catch (_) {
    return {};
  }
}

// ---------------------------------------------------------------------- detect (never ask)

/**
 * Stack candidates from manifest PRESENCE only — never a version, never a claim about which one
 * is authoritative when more than one manifest exists (a repo can genuinely be polyglot). Each
 * entry names the manifest found, so a human reads WHY a candidate was proposed.
 */
function detectStack(io) {
  const candidates = [];
  if (io.readFile('package.json') !== null) candidates.push('node (package.json)');
  if (io.readFile('composer.json') !== null) candidates.push('php (composer.json)');
  if (io.readFile('pyproject.toml') !== null) candidates.push('python (pyproject.toml)');
  if (io.readFile('.python-version') !== null) candidates.push('python (.python-version)');
  return candidates;
}

/**
 * Channel candidates (CONVENTIONS.md §2, "Channels") — evidence only, never an assertion that a
 * channel is real, mirroring the exposure-raising asymmetry: an agent may PROPOSE, never declare
 * absence. Reuses `consumerEvidence()` (#137, extracted #199) for the `workflow`/`artifact`
 * evidence it already gathers, and adds the one kind that function does not cover: a hooks dir or
 * a non-default `core.hooksPath`, evidence for `hook`.
 */
function detectChannelCandidates(io, workflows, extra) {
  const evidence = consumerEvidence(io, workflows);
  const candidates = [];
  if (evidence.deployPaths.some((p) => p.startsWith('.github/workflows/'))) candidates.push('workflow');
  if (evidence.versionTags.length) candidates.push('artifact');
  const hooksDirFiles = (extra && extra.hooksDirFiles) || [];
  const hooksPath = (extra && extra.hooksPath) || null;
  // A REPO-RELATIVE hooksPath (e.g. ".githooks") is a committed fact about the repo — real
  // evidence. An ABSOLUTE hooksPath is exactly the per-host mechanism CONVENTIONS.md §2
  // ("Channels — names the KIND, never the machine") says never belongs in the descriptor: test
  // fixtures and CI runners routinely point core.hooksPath at a scratch directory OUTSIDE the
  // repo to neutralise a developer's real hooks (CONVENTIONS.md §7, "Test fixtures"), and that
  // machine-local override must never read as the repo declaring a hook channel.
  if (hooksDirFiles.length > 0 || (hooksPath && !hooksPath.startsWith('/'))) candidates.push('hook');
  return { candidates, evidence, evidenceLine: describeEvidence(evidence) };
}

// ---------------------------------------------------------------------- derive (never ask)

/**
 * The legacy tier LETTER, as a pure function of `(production, deploy)` — never of `exposure`.
 * `tier` is a function of these two fields; the plan on #199 is emphatic about this direction
 * only, and explains why: `exposure` is what tier is now DERIVED FROM when declared, so deriving
 * exposure from a tier this function just invented would be circular.
 *
 *   production: null/absent          -> "B" (no production, the tier-B contract)
 *   production set + deploy push-main -> "C" (the promotion itself is the deploy)
 *   production set + deploy tag|manual -> "A" (a deliberate release artifact gates production)
 *   production set + deploy none/other -> null (a shape §2/schema.md has no letter for — a
 *                                          descriptor contradiction to REPORT, never guess past)
 */
function deriveTier(production, deploy) {
  const hasProduction = production !== null && production !== undefined && production !== '';
  if (!hasProduction) return 'B';
  if (deploy === 'push-main') return 'C';
  if (deploy === 'tag' || deploy === 'manual') return 'A';
  return null;
}

const RECOVERY_OBLIGATION = Object.freeze({
  none: "amend or `git reset` the trunk-direct commit — nothing outside the repo saw it",
  self: 'rebuild the checkout from a known-good ref and redeploy — the deploy gate, where the repo has one, is the recovery point',
  live: 'revert the commit, then promote the revert — the revert is a deploy in its own right, not a formality before one',
  released: 'cut a new version and publish an advisory — a release, once tagged, cannot be un-tagged',
});

/**
 * Everything §9/§7's "derived, never asked" list follows from `writes`/`exposure`/`room` alone —
 * CONVENTIONS.md §2 ("CI", "Recovery", "Ceremony", "Writes"). Every value here is null when the
 * axis it depends on is undeclared: this function derives, it never guesses a default beyond the
 * one the schema itself states.
 *
 * #237 (⚖ Decision on #233): `writes` stopped selecting a write-conflict prevention METHOD and
 * became a two-state VETO — `trunkDirectVetoed` (tools/lib/writes-authority.js), computed from
 * the RAW value, is the only reading anything downstream may act on now.
 *
 * #283 (structural fix for #282, replacing the `writesMethod`/`resolveWrites` reading): this
 * function now reads `writesAuthority.writesMode(writes)` — a TOTAL function onto exactly
 * `free` / `direct` / `isolated` — instead of `resolveWrites`, so `writesResolved` and
 * `trunkDirect` (still computed from the raw value via `trunkDirectVetoed`, unchanged since
 * #237) are derived from the SAME underlying fact and can never disagree in the same --json
 * blob. That disagreement was #282's whole complaint: `resolveWrites(raw).value` reads
 * 'isolated' for BOTH an explicit declaration and plain absence, so a `writesResolved` sourced
 * from it could say "isolated" while `trunkDirect` (sourced from `trunkDirectVetoed(raw)`) said
 * "permitted", in the same returned object. `writesMethod` — the retired 3-way parse whose only
 * job was that now-wrong reading — is dropped from the returned object entirely; nothing
 * downstream may read it as a method choice (#282's own suggested fix).
 *
 * `direct` is declared, stored, and honestly reported here — but its runtime is DEFERRED (#283,
 * Approach §2): `trunkDirect`/`ciRole`/`branchMandatory` each name that explicitly ("declared,
 * not yet enforced") rather than silently reusing `free`'s text, so a `direct` repo's report
 * never claims a guarantee this diff does not implement.
 */
function deriveConsequences({ exposure, writes, room }) {
  const { mode: writesResolved, source: modeSource } = writesAuthority.writesMode(writes);
  const writesSource = writes === null || writes === undefined ? null : modeSource;
  const vetoed = writesAuthority.trunkDirectVetoed(writes); // the ONE reading that decides anything now (#237) — unchanged, raw value, direct never vetoes

  const gateCount = exposure && Object.prototype.hasOwnProperty.call(axisAuthority.GATE_COUNT, exposure)
    ? axisAuthority.GATE_COUNT[exposure]
    : null;

  const DIRECT_DEFERRED_POINTER = 'declared, not yet enforced — see CONVENTIONS.md §2, '
    + '"writes: direct — declared today, runtime deferred (#283)"';

  // #237: absence and every non-veto value now permit trunk-direct to an ATTENDED session
  // (COLAB_HUMAN=1) — a session-identity fact this function cannot see from the descriptor
  // alone, so `trunkDirect` names both branches rather than resolving to one. `direct` gets its
  // own branch (#283): it never over-claims a guarantee `free` does not already give — see
  // writes-authority.js's `WRITES_CURRENT` comment on the fail-safe direction this rests on.
  const trunkDirect = vetoed
    ? 'vetoed — writes: isolated forbids trunk-direct for every session, human or not (CONVENTIONS.md §2, Writes)'
    : writesResolved === 'direct'
      ? `${DIRECT_DEFERRED_POINTER} — an attended session may take trunk-direct today exactly as under free (COLAB_HUMAN=1, CONVENTIONS.md §5, The human flag)`
      : 'permitted to an attended human session only — COLAB_HUMAN=1, set on a human\'s explicit instruction (CONVENTIONS.md §5, The human flag)';

  // #283, Approach §3 (Q2 — decided and shipped): under `direct` there is no merge event, so CI
  // can never gate a merge that never happens — `ciRole` is alarm, always. This is cheap to
  // decide because `ciRole` is derived prose here, not enforcement.
  const ciRole = vetoed
    ? 'gate — isolated writers always branch, so CI runs before the merge lands (CONVENTIONS.md §7)'
    : writesResolved === 'direct'
      ? `alarm, always — ${DIRECT_DEFERRED_POINTER}`
      : 'gate for a worktree session, alarm for an attended trunk-direct one — what CI is follows '
        + 'whether the unit has a branch, a fact about the session rather than a declared value (CONVENTIONS.md §7)';

  const ciDepth = (exposure === 'live' || exposure === 'released')
    ? 'thorough — answers to a consumer with no way to ask a clarifying question (CONVENTIONS.md §7)'
    : (exposure === 'none' || exposure === 'self')
      ? 'answers only to the room (CONVENTIONS.md §7)'
      : null;

  const ceremonyWeight = room === 'solo'
    ? 'light narration is coherent — the trail has exactly one reader (CONVENTIONS.md §2, Ceremony)'
    : (room === 'team' || room === 'public')
      ? 'standard narration — more than one reader could ever comb the trail'
      : null;

  const branchMandatory = vetoed
    ? 'mandatory — isolated writers always use a worktree + branch'
    : writesResolved === 'direct'
      ? `${DIRECT_DEFERRED_POINTER} — the same two conditions as free decide it today`
      : 'mandatory for every session except an attended trunk-direct one, which needs a branch only '
        + 'when more than one unit is already in flight, or a gate must inspect a unit before it '
        + 'lands (CONVENTIONS.md §2, Writes)';

  const recoveryObligation = exposure && Object.prototype.hasOwnProperty.call(RECOVERY_OBLIGATION, exposure)
    ? RECOVERY_OBLIGATION[exposure]
    : null;

  return {
    writesResolved, writesSource, trunkDirect, gateCount, ciRole, ciDepth,
    ceremonyWeight, branchMandatory, recoveryObligation,
  };
}

// ---------------------------------------------------------------------- §9 remainder checklist

const migrationPaths = require('./migration-paths.js');
const codeowners = require('./codeowners.js');

/**
 * #483 — on a fork, the CODEOWNERS teams that belong to another org: inherited from the upstream,
 * unable to review here, and therefore ignored by `colab ship`'s core-path reader (CONVENTIONS.md
 * §2, *Core paths*). Adopt names them so the fork owner learns at adoption time, not at the first
 * ship, that the inherited file is inert until the fork writes its own. Null when there is nothing
 * to say: not a fork, the fork's owner unknown, no CODEOWNERS, or no foreign team in it.
 */
function detectInheritedCodeowners(io, fork, ownOrg) {
  if (!fork || !ownOrg) return null;
  for (const p of codeowners.CODEOWNERS_PATHS) {
    const text = io.readFile(p);
    if (text === null || text === undefined) continue;
    const teams = codeowners.foreignTeams(codeowners.parse(text).rules, { fork: true, ownOrg });
    return teams.length ? { path: p, ownOrg, teams } : null;
  }
  return null;
}

/**
 * #449 — the agent workflow an upstream ships inside the fork: entries under `.claude/skills/`
 * and `.claude/commands/`, plus a committed `AGENTS.md`. Upstream-owned files compete with the
 * `code-*` skills, and deleting or editing them is a fork patch that conflicts on every upstream
 * merge — so adopt only NAMES them, for the precedence line the appended block carries.
 */
function detectUpstreamAgentFiles(io) {
  const out = [];
  for (const dir of ['.claude/skills', '.claude/commands']) {
    for (const e of io.listDir(dir).slice().sort()) {
      if (e.startsWith('.')) continue;
      out.push(`${dir}/${e}`);
    }
  }
  return out;
}

/**
 * #449 — where this repo's migrations might live, beyond what `migrations:` and the two defaults
 * already cover. Two heuristics over `git ls-files`, both CANDIDATES for a human, never written:
 * a `migrations/` directory nothing covers (the audit's own rule, `undeclaredMigrationDirs`), and
 * a directory holding tracked `*.sql` files nothing covers (a fork whose upstream keeps them in
 * `modules/<name>/sql/` — measured: the no-new-migrations gate was blind there). The `.sql` rule
 * over-reports seeds and fixtures on purpose: a false candidate costs a glance, a missed layout
 * leaves a human-only gate seeing nothing.
 */
function detectMigrationCandidates(cfg, trackedFiles) {
  const parsed = migrationPaths.parseMigrationPaths(cfg);
  const declared = parsed.paths;
  const files = trackedFiles || [];
  const dirs = new Set(migrationPaths.undeclaredMigrationDirs(files, declared));
  for (const file of files) {
    if (!/\.sql$/i.test(file)) continue;
    const segs = String(file).split('/');
    if (segs.length < 2) continue;                       // a root-level .sql is not a layout
    if (segs.some((s) => s === 'node_modules' || s === 'vendor')) continue;
    if (migrationPaths.isMigrationPath(file, declared)) continue;
    const dir = `${segs.slice(0, -1).join('/')}/`;
    if ([...dirs].some((d) => dir.startsWith(d))) continue;
    dirs.add(dir);
  }
  return { declared: parsed.declared ? declared : null, none: parsed.none, candidates: [...dirs].sort() };
}

const MIGRATION_CANDIDATES_SHOWN = 6;

/** The step-2 remainder line about `migrations:` — adopt never asks it, so it always reports it. */
function migrationsStepText(m) {
  const tail = 'project.schema.md `migrations`; `colab adopt` does not ask it, step 2';
  if (m && m.none) {
    const extra = m.candidates.length ? ` — but these look like migrations, check: ${listShort(m.candidates)}` : '';
    return `\`migrations: none\` declared (${m.none.reason})${extra} — ${tail}`;
  }
  if (m && m.declared && m.declared.length) {
    const extra = m.candidates.length ? ` — still uncovered, check: ${listShort(m.candidates)}` : '';
    return `\`migrations:\` declared (${m.declared.join(', ')})${extra} — ${tail}`;
  }
  if (m && m.candidates.length) {
    return `Declare \`migrations:\` in .github/project.yml — candidate layouts outside database/migrations/ and prisma/migrations/: ${listShort(m.candidates)}. Until declared, the no-new-migrations gate cannot see them — ${tail}`;
  }
  return `Declare \`migrations:\` in .github/project.yml if this repo keeps migrations anywhere but database/migrations/ or prisma/migrations/ (none detected) — ${tail}`;
}

function listShort(items) {
  const shown = items.slice(0, MIGRATION_CANDIDATES_SHOWN).join(', ');
  return items.length > MIGRATION_CANDIDATES_SHOWN ? `${shown} (+${items.length - MIGRATION_CANDIDATES_SHOWN} more)` : shown;
}

/**
 * §9's remainder, as data, not prose, so a caller (a report printer, or a future `handbook-sync`
 * call site) does not grow its own paraphrase of these steps. Adopt writes the descriptor and
 * nothing else (Boundary, #199's plan), so steps 3-9 are always listed.
 *
 * `ctx` (all optional, #449):
 *   migrations      — `detectMigrationCandidates()`'s result; adds the step-2 `migrations:` line
 *                      (absent ctx = the pre-#449 list, steps 3-9 only)
 *   fork            — `{ remote, url, source }` when this repo tracks an upstream it does not own:
 *                      step 5 becomes the append-only block instead of the thin-shell conversion
 *                      (CONVENTIONS.md §9, *A fork of an upstream*)
 *   upstreamAgentFiles — on a fork, the upstream's own agent workflow, named for the precedence line
 *   releaseRung     — `releaseRungSteps()`'s result (#492): extra step-6 lines on exposure: released
 */
const releasePolicy = require('./release-policy.js');

const FINAL_TAG = /^v\d+\.\d+\.\d+$/;

/**
 * #492 — on `exposure: released`, step 6 is not only CI: the release rung (CONVENTIONS.md §6) has
 * to be wired at adoption too, or the repo never cuts a candidate until someone notices. Measured:
 * six adopters in one fleet sweep with no `release:` block and no release workflow, several more
 * with the workflow but no first final (`release cut` refuses with no final to bump from).
 *
 * Pure: reads the descriptor and what `io` already exposes. Returns step-6 entries (possibly
 * none). Never decides a route on a human's behalf beyond §6's own derivation — the no-production
 * row's choice is PROPOSED (public room -> public-tool, else rapid-app), and the text says so.
 *
 * `ctx`: { cfg, workflowTexts: { [file]: text }, tags: string[]|null, stackFiles: string[] }
 */
function releaseRungSteps(ctx = {}) {
  const cfg = ctx.cfg || {};
  const def = releasePolicy.deriveDefault(cfg);
  const exposure = axisAuthority.axisOfRecord(cfg).exposure;
  if (exposure !== 'released') return [];
  const steps = [];
  const block = cfg.release && typeof cfg.release === 'object' ? cfg.release : null;

  // 6a — the release: block.
  if (block && block.route) {
    steps.push({ n: 6, text: `Release rung: \`release.route: ${block.route}\` declared — keep it; confirm \`version-source\` (default \`tag\` where the machine cuts the tag, #484), CONVENTIONS.md §6 *Release routes*` });
  } else if (def.row === 'released-tag' || def.row === 'released-manual') {
    steps.push({ n: 6, text: `Release rung: add a nested \`release:\` block to .github/project.yml with \`route: deploy-tag\` and \`version-source: tag\` (block style — the descriptor reader parses no \`{ }\` flow map) — the tag deploys production (deploy: ${cfg.deploy}), so candidates are automatic and every final is a human click (CONVENTIONS.md §6 *Release routes*, #492)` });
  } else if (def.row === 'released-no-production') {
    const proposed = cfg.room === 'public' ? 'public-tool' : 'rapid-app';
    steps.push({ n: 6, text: `Release rung: add a nested \`release:\` block to .github/project.yml with \`route: ${proposed}\` and \`version-source: tag\` (block style) — PROPOSED from room: ${cfg.room || 'undeclared'} (public CLI/handbook adopters install → public-tool; an app or tool with few installers → rapid-app; a library its consumers pin → library-fast) — confirm with the human, CONVENTIONS.md §6 *Release routes* (#492)` });
  } else {
    steps.push({ n: 6, text: 'Release rung: exposure: released but production/deploy match no §6 row — no route derives, a human tags; fix `deploy:`/`production:` before wiring a release workflow (CONVENTIONS.md §6, #492)' });
    return steps;
  }

  // 6b — the release workflow.
  const texts = ctx.workflowTexts || {};
  const releaseWf = Object.keys(texts).find((f) => /colab release cut/.test(texts[f] || ''));
  if (releaseWf) {
    steps.push({ n: 6, text: `Release workflow present (.github/workflows/${releaseWf}) — check its \`HANDBOOK_REF\` names a ref the handbook carries (#480) and its \`runs-on\` is the trunk class, [self-hosted, trunk], on a private repo` });
  } else {
    steps.push({ n: 6, text: 'Copy the release workflow — `colab template release-auto`, then walk its `# EDIT:` points: `HANDBOOK_REF` (a channel or tag the handbook carries, #480), the test-suite workflow `name:`, and on a PRIVATE repo the self-hosted runner label from ci.yml on every job except `npm` (#492)' });
  }

  // 6c — a deploy template by stack, only where the tag deploys.
  if (def.row === 'released-tag' || def.row === 'released-manual') {
    const files = new Set(ctx.stackFiles || []);
    const deployWf = Object.keys(texts).find((f) => /^deploy/.test(f));
    const php = files.has('composer.json');
    const container = ['Dockerfile', 'compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'].some((f) => files.has(f));
    const tpl = php ? 'deploy-xserver' : container ? 'deploy-container' : null;
    if (deployWf) {
      steps.push({ n: 6, text: `Deploy workflow present (.github/workflows/${deployWf}) — nothing to copy` });
    } else if (tpl) {
      steps.push({ n: 6, text: `Copy the deploy template for this stack — \`colab template ${tpl}\` (${php ? 'PHP: composer.json' : 'container: a Dockerfile/compose file'}) — and keep it DISARMED: leave only its \`workflow_dispatch\` trigger until the operator has set its secrets and arms the \`push: tags\` trigger (#492)` });
    } else {
      steps.push({ n: 6, text: 'No deploy template matches this stack (none for it under templates/) — the deploy stays the runbook\'s, by hand (#492)' });
    }
  }

  // 6d — the first final.
  const tags = ctx.tags;
  if (tags === null || tags === undefined) {
    steps.push({ n: 6, text: 'First final: tags could not be read — check for a `vX.Y.Z` final; `colab release cut` refuses until one exists (#492)' });
  } else if (!tags.some((t) => FINAL_TAG.test(t))) {
    steps.push({ n: 6, text: 'First final: none yet, and `colab release cut` refuses with no final to bump from — the first final is the operator\'s to set (e.g. `git tag -a v0.1.0 -m "v0.1.0" && git push origin v0.1.0`); an agent tags it only when told to (#492)' });
  }
  return steps;
}

/**
 * #880 — the day-one fast-CI lines for step 6. Names the heavy template when the heavy workflow
 * file is absent, and proposes `ship-batch` where `autonomy: auto-trunk` is granted but landings
 * are still serial. Pure; reads only the descriptor and the workflow file names.
 *
 * `ctx`: { cfg, workflows: string[] }
 */
function fastCiSteps(ctx = {}) {
  const cfg = ctx.cfg || {};
  const workflows = ctx.workflows || [];
  const steps = [];
  const heavy = integrationProfile.parseHeavyWorkflow(cfg);
  if (!workflows.includes(heavy.file)) {
    steps.push({ n: 6, text: `Fast CI: no heavy lane detected (.github/workflows/${heavy.file} absent) — copy \`colab template ci-<stack>-heavy --dest .github/workflows/${heavy.file}\`, then walk templates/README.md *Fast CI from day one* (#880)` });
  }
  const batch = shipBatch.parseShipBatch(cfg);
  if (batch.n <= 1 && cfg.autonomy === 'auto-trunk') {
    steps.push({ n: 6, text: 'Fast CI: `autonomy: auto-trunk` is granted but `ship-batch` is absent or 1 (serial landings) — propose `ship-batch: 4` (start at 4–6) in .github/project.yml (CONVENTIONS.md §4 *Batch landing*, #373)' });
  }
  return steps;
}

function remainingSteps(ctx = {}) {
  const steps = [];
  if (ctx.migrations) steps.push({ n: 2, text: migrationsStepText(ctx.migrations) });
  // #704: name the repo in the step-4 hint. `gh repo edit`'s repo is a POSITIONAL argument, not
  // `-R`, so it ignores `GH_REPO` (unlike `gh repo view`, #701). A bare `gh repo edit --add-topic …`
  // in a fork checkout — an `upstream` remote, no `gh repo set-default` — edits the UPSTREAM's
  // topics: a confusing 404 with no admin there, a silent wrong-repo tag with it. The resolved slug
  // (`tracker-github.pinnedRepo`, the remote every other gh call is pinned to, #658) arrives through
  // ctx from the CLI layer; a caller with nothing resolved gets the explicit `<owner>/<repo>`
  // placeholder, never a repo-less form that would follow gh's default.
  const repoSlug = ctx.repoSlug || '<owner>/<repo>';
  steps.push(
    { n: 3, text: `Create the full label set (${labels.conventionLabelNames().length} names) — \`colab labels --ensure\`, CONVENTIONS.md §9 step 3 (#206)` },
    { n: 4, text: `Optional: add the tier topic to the GitHub repo — \`gh repo edit ${repoSlug} --add-topic tier-<b|c|a>\`, step 4. Needs repo ADMIN (push access alone gets \`HTTP 404 …/topics\`); nothing in colab or the audit reads it, so skip it when you are not one (#522)` },
  );
  if (ctx.fork) {
    steps.push({ n: 5, text: `Fork of an upstream (${ctx.fork.source === 'flag' ? '--fork' : `remote "${ctx.fork.remote}"`}): do NOT make CLAUDE.md the thin shell — append templates/repo-CLAUDE-block.md at the END of the upstream's CLAUDE.md (create it only if upstream has none), record that append as a fork patch, leave AGENTS.md and the upstream prose untouched, and keep \`instruction-files: upstream\` in .github/project.yml (adopt writes it with the descriptor; add it by hand to one that predates #602) so the instruction-file check leaves the upstream's files unjudged; CONVENTIONS.md §9 "A fork of an upstream", step 5` });
    const agentFiles = ctx.upstreamAgentFiles || [];
    if (agentFiles.length) {
      steps.push({ n: 5, text: `Upstream ships its own agent workflow (${listShort(agentFiles)}): leave it in place, and say in the appended block that fork work runs code-start → code-wrap → code-ship, not that workflow — §9 "A fork of an upstream", step 5` });
    }
  } else {
    steps.push({ n: 5, text: 'Make CLAUDE.md the thin shell — `@AGENTS.md` plus templates/repo-CLAUDE-block.md, repo prose in AGENTS.md (adopt writes both on a new repo, #417), step 5' });
  }
  steps.push(
    { n: 6, text: "Make sure CI meets §7's outcome — `colab template <name>`, then walk templates/README.md *Fast CI from day one* (#880), step 6" },
    ...fastCiSteps(ctx),
    ...(ctx.releaseRung || []),
    { n: 7, text: 'Register the repo — `colab register`, step 7' },
    { n: 8, text: 'Leave existing branches alone — nothing to do, step 8' },
    { n: 9, text: 'Do not create `dev` unless genuinely Tier A or Tier C — nothing to do, step 9' },
  );
  return steps;
}

// ---------------------------------------------------------------------- row state

/** One of the five §9 rows: { state: 'answered'|'missing'|'detected'|'legacy read', value, source }. */
function rowFromDeclared(cfg, key) {
  const has = Object.prototype.hasOwnProperty.call(cfg, key) && cfg[key] !== null && cfg[key] !== undefined;
  return has
    ? { state: 'answered', value: cfg[key], source: 'declared in .github/project.yml' }
    : { state: 'missing', value: null, source: null };
}

function rowExposure(cfg, axis) {
  if (axis.source === 'exposure') {
    return { state: 'answered', value: axis.exposure, source: 'declared in .github/project.yml' };
  }
  if (axis.source === 'tier-legacy') {
    return {
      state: 'legacy read',
      value: axis.exposure, // may be null (tier: B carries no derivable opinion)
      source: `derived from tier: ${axis.tier} (tools/lib/axis-authority.js)`,
    };
  }
  return { state: 'missing', value: null, source: null };
}

function rowChannels(cfg, channelInfo) {
  const has = Object.prototype.hasOwnProperty.call(cfg, 'channels') && cfg.channels !== null && cfg.channels !== undefined;
  if (has) return { state: 'answered', value: cfg.channels, source: 'declared in .github/project.yml' };
  if (channelInfo.candidates.length > 0) {
    return {
      state: 'detected',
      value: channelInfo.candidates,
      source: channelInfo.evidenceLine || 'working-tree evidence',
    };
  }
  return { state: 'missing', value: null, source: null };
}

function rowTier(cfg, legacyTierLetter) {
  const has = Object.prototype.hasOwnProperty.call(cfg, 'tier') && cfg.tier !== null && cfg.tier !== undefined;
  if (has) return { state: 'answered', value: cfg.tier, source: 'declared in .github/project.yml' };
  if (legacyTierLetter !== null) {
    return {
      state: 'detected',
      value: legacyTierLetter,
      source: 'derived from production + deploy (tools/lib/adopt.js:deriveTier)',
    };
  }
  return { state: 'missing', value: null, source: null };
}

// ---------------------------------------------------------------------- detect (top-level)

/**
 * The whole report. `io` — see the module header. `extra` — everything the CLI already knows
 * that is not a plain file read: `{ trunk, hooksPath, hooksDirFiles }`, all optional.
 *
 * Never asks, never writes. Returns a plain object — the CLI decides how to render it (text or
 * `--json`), and both paths read the same structure so they cannot drift apart from each other.
 */
function detect(io, extra = {}) {
  const cfg = readDescriptor(io);
  const axis = axisAuthority.axisOfRecord(cfg);

  const workflows = io.listDir('.github/workflows').filter((f) => /\.ya?ml$/.test(f));
  const channelInfo = detectChannelCandidates(io, workflows, extra);
  const stackCandidates = detectStack(io);

  const production = Object.prototype.hasOwnProperty.call(cfg, 'production') ? cfg.production : null;
  const deploy = Object.prototype.hasOwnProperty.call(cfg, 'deploy') ? cfg.deploy : null;
  const legacyTierLetter = deriveTier(production, deploy);

  const rows = {
    tier: rowTier(cfg, legacyTierLetter),
    room: rowFromDeclared(cfg, 'room'),
    exposure: rowExposure(cfg, axis),
    writes: rowFromDeclared(cfg, 'writes'),
    channels: rowChannels(cfg, channelInfo),
  };

  const consequences = deriveConsequences({
    exposure: axis.exposure,
    writes: cfg.writes || null,
    room: cfg.room || null,
  });

  const declaredTrunk = Object.prototype.hasOwnProperty.call(cfg, 'trunk') ? cfg.trunk : null;
  const detectedTrunk = (extra && extra.trunk) || null;
  // 'origin-head' (the ordinary case) | 'current-branch-fallback' (no origin remote at all —
  // exactly first-time adoption's own shape: `git init`, adopt, add a remote later) | null
  // (nothing could be determined). Surfaced so a human sees a fallback was INFERRED, not read
  // from a remote's HEAD — tools/colab's adoptGitExtras() is the only place that computes it.
  const trunkSource = (extra && extra.trunkSource) || null;

  // #449: a repo you own that tracks an upstream you don't. The CLI detects it (a remote named
  // `upstream` whose URL differs from origin's) or takes `--fork`/`--no-fork`; null = not a fork.
  const fork = (extra && extra.fork) || null;
  const upstreamAgentFiles = fork ? detectUpstreamAgentFiles(io) : [];
  const inheritedCodeowners = detectInheritedCodeowners(io, fork, (extra && extra.ownOrg) || null);
  // Only when the CLI handed over `git ls-files` — a pure-io caller without it gets no step-2 line
  // rather than a false "none detected".
  const migrations = extra && Array.isArray(extra.trackedFiles)
    ? detectMigrationCandidates(cfg, extra.trackedFiles)
    : null;

  // #492: on exposure: released, step 6 also wires the release rung.
  const workflowTexts = {};
  for (const f of workflows) workflowTexts[f] = io.readFile(`.github/workflows/${f}`) || '';
  const stackFiles = ['composer.json', 'Dockerfile', 'compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml']
    .filter((f) => io.readFile(f) !== null);
  const releaseRung = releaseRungSteps({ cfg, workflowTexts, tags: io.tags ? io.tags() : null, stackFiles });

  return {
    descriptorExists: io.readFile('.github/project.yml') !== null,
    cfg,
    axis,
    rows,
    detected: {
      trunk: { declared: declaredTrunk, detected: detectedTrunk, source: trunkSource, agree: declaredTrunk === null || detectedTrunk === null ? null : declaredTrunk === detectedTrunk },
      stackCandidates,
      ports: Object.prototype.hasOwnProperty.call(cfg, 'ports') ? cfg.ports : null,
      channelCandidates: channelInfo.candidates,
      channelEvidenceLine: channelInfo.evidenceLine,
    },
    legacyTierLetter,
    consequences,
    fork,
    upstreamAgentFiles,
    inheritedCodeowners,
    migrations,
    remaining: remainingSteps({ cfg, workflows, migrations, fork, upstreamAgentFiles, releaseRung, repoSlug: (extra && extra.repoSlug) || null }),
    optionalUnanswered: optionalUnanswered(cfg), // #533
  };
}

// =========================================================================================
// commit 2 of #199 — asking, the human gate, and the write.
//
// Everything above this line is commit 1 (detect / derive / report; never asks, never
// writes). Everything below is new: which of the five §9 rows still needs a human answer,
// whether a PROPOSED answer is one this repo's own shape can support (EXPOSURE_SHAPE), whether
// the answer needs authorization before it may be written (gateVerdict), and how to append it
// to `.github/project.yml` without disturbing a single byte that was already there
// (renderDescriptor). tools/colab's cmdAdopt is the only place that reads env/tty/argv and
// calls fs.writeFileSync — every function here stays pure and unit-testable.
// =========================================================================================

const VALID_ROOM = new Set(['solo', 'team', 'public']);
// #283: `colab adopt --writes` accepts the CURRENT 3-way vocabulary (free/direct/isolated) AND
// every pre-#283 spelling (isolated/serial-direct/serial-gated, plus the `serial` alias) — an
// existing script or muscle-memory invocation keeps working, exactly like the audit's own
// read-side acceptance (tools/lib/writes-authority.js's WRITES_ACCEPTED_SET is the ONE set both
// share). `--writes direct` is legal here but subject to `writesGateVerdict` below before a
// write may proceed.
const VALID_WRITES = writesAuthority.WRITES_ACCEPTED_SET;
const VALID_EXPOSURE = new Set(['none', 'self', 'live', 'released']);
const VALID_CHANNELS = new Set(['workflow', 'hook', 'procedure', 'checkout', 'artifact', 'data', 'none']);
const VALID_DEPLOY = new Set(['tag', 'manual', 'push-main', 'none']);

/** `--channels` / the wizard's shared validator (#283: moved here from tools/colab so
 * `resolveChoice` below can share it with `adoptAnswersFromFlags`'s flag-driven path without a
 * second copy): non-empty, every member in VALID_CHANNELS, no duplicate member, and "none" must
 * stand alone. Throws UserError — the CLI's flag path lets that surface directly; `resolveChoice`
 * below catches it and turns it into an `{ ok: false, message }`. */
function adoptValidateChannels(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new UserError('--channels must be a non-empty comma-separated list — use "none" if nothing runs this code anywhere');
  }
  const unknown = list.filter((c) => !VALID_CHANNELS.has(c));
  if (unknown.length) throw new UserError(`--channels contains ${JSON.stringify(unknown)}, expected members of: ${[...VALID_CHANNELS].join(', ')}`);
  const deduped = [...new Set(list)];
  if (deduped.length !== list.length) throw new UserError(`--channels contains a duplicate member — declare each channel once: ${JSON.stringify(deduped)}`);
  if (list.includes('none') && list.length > 1) throw new UserError('--channels combines "none" with another value — "none" must stand alone');
  return list;
}

// ---------------------------------------------------------------------- §9 question set

/**
 * The five §9 rows, phrased exactly as CONVENTIONS.md §9 phrases them to a human — never
 * restated with different wording (this handbook has paid for a duplicated checklist drifting
 * from its source twice in one day; see skills/handbook-sync/SKILL.md's own note on the same
 * failure). `axis: 'tier'` writes `production` + `deploy`, never `tier` itself — question 1 is
 * the MECHANISM question ("does a deploy target exist today, and how is it reached?"), and
 * `tier` is a function of those two answers, never a row a human answers directly
 * (tools/lib/adopt.js:deriveTier). The `axis` name matches `ROW_NAMES` on purpose: it is the
 * same five names the report table already uses, so `--axis` and the report agree on vocabulary.
 *
 * #283: every entry below now carries a `choices` array — the wizard's forced multiple-choice
 * menu, rendered by `renderMenu(axis)` and resolved by `resolveChoice(axis, raw)` (both below).
 * `tier`'s `choices` are the `deploy` menu's four options — `production` is a URL, not an enum
 * member, so it is asked as its own two-option gate ("does a deploy target exist today?")
 * directly in `tools/colab`'s `adoptAskInteractive`, never through this generic mechanism; a URL
 * cannot honestly be a menu choice without pretending it belongs to a closed set. `channels` is
 * the one `multi: true` entry — "one or more numbers or names, comma-separated" — and its
 * resolution still runs through `adoptValidateChannels` unchanged (dedupe, "none" stands alone).
 * `exposure` is the one entry with a `skip` — see the "blank = skip" rule below its prompt.
 */
const QUESTIONS = Object.freeze([
  {
    axis: 'tier',
    keys: ['production', 'deploy'],
    prompt: 'Does a deploy target exist today (a URL), and how is it reached — a tag gates '
      + 'production, the promotion itself deploys (push-main), a human runs a runbook '
      + '(manual), or nothing is live yet (none)?',
    choices: [
      { value: 'push-main', label: 'the promotion itself deploys' },
      { value: 'tag', label: 'a version tag gates production' },
      { value: 'manual', label: 'a human runs a documented runbook' },
      { value: 'none', label: 'nothing is live yet' },
    ],
  },
  {
    axis: 'room',
    keys: ['room'],
    prompt: 'Who else works here? (solo / team / public)',
    choices: [
      { value: 'solo', label: 'nobody else could ever read what a session writes here' },
      { value: 'team', label: 'colleagues could read the record' },
      { value: 'public', label: 'anyone could read the record' },
    ],
  },
  {
    axis: 'exposure',
    keys: ['exposure'],
    prompt: 'What would break if you merged something wrong here? (none / self / live / released)',
    choices: [
      { value: 'none', label: 'nothing outside this room consumes a merge' },
      { value: 'self', label: 'only parties already in the room' },
      { value: 'live', label: 'the promotion into trunk is itself the deploy' },
      { value: 'released', label: 'a deliberate artifact (a tag, a runbook) deploys' },
    ],
    // #283: the ONE row that keeps a decline path — CONVENTIONS.md §9's own fallback (derive
    // `tier` from production+deploy instead) is a real fallback that consumes the absence. The
    // other four rows have no such fallback, so a skip there would just re-create #282's "leave
    // unanswered" shape under a different name.
    skip: { label: 'skip — derive tier from production + deploy instead' },
  },
  {
    axis: 'writes',
    keys: ['writes'],
    // #283: `free` IS the former blank. The old prompt told a human to "leave unanswered" for
    // coexistence because there was no spelling for it; now `free` names it directly, so this
    // prompt no longer offers (or needs) a decline — a later reader must not "restore" the
    // decline path here as a regression fix, it is deliberately gone (§5 of the plan on #283).
    prompt: 'Should a human ever be allowed to commit straight to this repo\'s trunk checkout, '
      + 'alongside worktree sessions? free allows it with no runtime restriction; direct allows '
      + 'it and additionally declares intent for a stronger guarantee later (declared today, not '
      + 'yet enforced — CONVENTIONS.md §2); isolated vetoes it outright, human or not.',
    choices: [
      { value: 'free', label: 'no restriction beyond the ordinary worktree flow (the default)' },
      { value: 'direct', label: 'declares intent for a future guarantee; declared today, not yet enforced' },
      { value: 'isolated', label: 'vetoes trunk-direct outright, human or not' },
    ],
  },
  {
    axis: 'channels',
    keys: ['channels'],
    prompt: 'By what path does a commit reach something that runs it? (a list — several may '
      + 'apply: workflow / hook / procedure / checkout / artifact / data / none)',
    multi: true,
    choices: [
      { value: 'workflow', label: 'merge → CI → a deploy workflow' },
      { value: 'hook', label: 'a git hook fires on a git act' },
      { value: 'procedure', label: 'a human builds/installs/restarts by a documented procedure' },
      { value: 'checkout', label: 'a per-machine service serves the working tree directly' },
      { value: 'artifact', label: 'a tag or package that adopters/others consume' },
      { value: 'data', label: 'the effect lands in another system\'s production data' },
      { value: 'none', label: 'nothing runs this code anywhere' },
    ],
  },
]);

// ---------------------------------------------------------------------- the wizard (#283) — pure menu logic

/**
 * The numbered menu block for `axis` — one line per choice ("N) value — label"), plus a
 * trailing skip line when the axis declares one (`exposure` only, today). Pure string building;
 * `tools/colab`'s `adoptAskInteractive` prints the question's `prompt` separately, then this.
 */
function renderMenu(axis) {
  const q = QUESTIONS.find((x) => x.axis === axis);
  if (!q || !q.choices) return '';
  const lines = q.choices.map((c, i) => `  ${i + 1}) ${c.value} — ${c.label}`);
  if (q.skip) lines.push(`  ${q.choices.length + 1}) ${q.skip.label}`);
  return lines.join('\n');
}

/**
 * Resolve a raw typed answer for `axis` against its menu (#283). Accepts EITHER the option
 * NUMBER or the literal VALUE — muscle memory and scriptability read the same validating set:
 * `resolveChoice('room', '2')` and `resolveChoice('room', 'team')` both succeed identically.
 *
 * Returns one of:
 *   { ok: true, value }     — an ordinary choice, resolved to its declared value.
 *   { ok: true, skip: true } — the skip option, only for an axis that declares one (`exposure`).
 *   { ok: false, message }  — anything else; `message` names the valid options so a reprompt
 *                             (or a scripted caller) knows exactly what would have worked.
 *
 * `channels` is the one `multi: true` axis: `raw` is a comma-separated list of numbers/names,
 * each resolved independently against the same menu, then the whole resulting list is run
 * through `adoptValidateChannels` UNCHANGED (dedupe, "none" stands alone) — a thrown UserError
 * from that call becomes this function's ordinary `{ ok: false, message }` shape, never a throw.
 */
function resolveChoice(axis, raw) {
  const q = QUESTIONS.find((x) => x.axis === axis);
  const trimmed = (raw === null || raw === undefined ? '' : String(raw)).trim();
  if (!q || !q.choices) return { ok: false, message: `no menu defined for axis "${axis}"` };

  const findOne = (part) => {
    if (/^\d+$/.test(part)) {
      const byNumber = q.choices[Number(part) - 1];
      if (byNumber) return byNumber;
    }
    return q.choices.find((c) => c.value === part) || null;
  };
  const optionsText = () => {
    const base = q.choices.map((c, i) => `${i + 1}) ${c.value}`).join(', ');
    return q.skip ? `${base}, ${q.choices.length + 1}) ${q.skip.label}` : base;
  };

  if (q.multi) {
    if (trimmed === '') {
      return { ok: false, message: `choose one or more of: ${q.choices.map((c) => c.value).join(', ')} (numbers or names, comma-separated)` };
    }
    const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    const values = [];
    for (const part of parts) {
      const choice = findOne(part);
      if (!choice) return { ok: false, message: `"${part}" is not one of: ${optionsText()}` };
      values.push(choice.value);
    }
    try {
      return { ok: true, value: adoptValidateChannels(values) };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  if (q.skip && trimmed === String(q.choices.length + 1)) return { ok: true, skip: true };
  if (trimmed === '') return { ok: false, message: `choose one of: ${optionsText()}` };

  const choice = findOne(trimmed);
  if (!choice) return { ok: false, message: `"${trimmed}" is not one of: ${optionsText()}` };
  return { ok: true, value: choice.value };
}

/**
 * Is `axis` (one of `ROW_NAMES`) still unanswered in `cfg`? This is deliberately NOT the same
 * question `detect()`'s `rows` answer — `rows.tier` reads `detected` the moment `production`
 * defaults to "no production" (a genuine derivation), and `rows.exposure` reads `legacy read`
 * off a declared `tier` (a genuine, useful fallback for REPORTING). Neither counts as "answered"
 * here: asking is about what a human has explicitly put on record, not what this tool could
 * infer on their behalf. A legacy `tier: C` reading as `exposure: live` must still be ASKED —
 * that explicit declaration is the entire point of phase 3 of the epic this unit closes.
 */
function axisMissing(cfg, axis) {
  const c = cfg || {};
  switch (axis) {
    case 'tier':
      return !('production' in c) || !('deploy' in c);
    case 'room':
      return !('room' in c) || c.room === null || c.room === undefined;
    case 'exposure':
      return axisAuthority.axisOfRecord(c).source !== 'exposure';
    case 'writes':
      return !('writes' in c) || c.writes === null || c.writes === undefined;
    case 'channels':
      return !('channels' in c) || c.channels === null || c.channels === undefined;
    default:
      return false;
  }
}

/**
 * #533: which rows this run asks. A gating row is asked when it is still missing; an optional row
 * (room/writes/channels) only when the caller forced it (`--axis`) or supplied its answer flag —
 * a fresh adoption never prompts for it. `flagAxes` — the rows an answer flag was given for.
 */
function axesToAsk(cfg, forcedAxes, flagAxes) {
  const forced = forcedAxes instanceof Set ? forcedAxes : new Set(forcedAxes || []);
  const flagged = flagAxes instanceof Set ? flagAxes : new Set(flagAxes || []);
  return ROW_NAMES.filter((a) => forced.has(a)
    || (axisMissing(cfg, a) && (GATING_ROWS.includes(a) || flagged.has(a))));
}

/** #533: the optional rows still unanswered after a run — reported in one line, never asked. */
function optionalUnanswered(cfg) {
  return OPTIONAL_ROWS.filter((a) => axisMissing(cfg, a));
}

/** The one line naming them and the command that answers each later (#533). null when none. */
function optionalRowsLine(rows) {
  if (!rows || !rows.length) return null;
  return `not asked (optional, legal absent): ${rows.join(', ')} — answer later with \`colab adopt --axis ${rows.join(',')}\``;
}

/** Shell-quote one argument only when it needs it — the printed command must paste and run. */
function shellArg(v) {
  const t = String(v);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `"${t.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * #522: the ONE command a human runs to finish an adoption an agent could not — printed as the
 * first line of a human-gated refusal, answers already filled in. `flags` is an ordered list of
 * `[flag, value]` pairs (value undefined/null for a bare flag); `--answered-by` is appended as a
 * placeholder when absent, because the human bar needs it alongside COLAB_HUMAN=1.
 */
function humanAdoptCommand(flags) {
  const parts = ['COLAB_HUMAN=1', 'colab', 'adopt'];
  let hasAnsweredBy = false;
  for (const [flag, value] of flags || []) {
    if (flag === '--answered-by') hasAnsweredBy = true;
    parts.push(value === undefined || value === null || value === true ? flag : `${flag} ${shellArg(value)}`);
  }
  if (!hasAnsweredBy) parts.push('--answered-by "<your name>"');
  return parts.join(' ');
}

// ---------------------------------------------------------------------- EXPOSURE_SHAPE — the constructor

/**
 * exposureShapeVerdict — the CONSTRUCTOR half of #144's exposure contract, where
 * `audit/audit.mjs`'s exposure block is the VALIDATOR half. Given the shape a repo is actually
 * IN right now — `{ trunk, hasProduction, deploy, hasDeployWorkflow, hasRunbook }` (`hasRunbook`:
 * a `runbook:` key is declared AND the file it names exists — only `released` with
 * `deploy: manual`, or `deploy: tag` with no committed workflow, ever reads it) — does it
 * support DECLARING a given exposure value?
 *
 * Both this and the audit's block now read ONE shared rule table, `tools/lib/exposure-shape.js`
 * (#207) — this function's whole job is picking the FIRST violation `evaluateExposure` reports
 * (the audit reports every one; a constructor only needs one reason to refuse) and resolving the
 * one entry kind ('runbook') whose verdict depends on which caller is asking: the audit can read
 * the repo and tell "missing" from "unreadable"; this constructor only has `ctx.hasRunbook`.
 * `EXPOSURE_SHAPE` (the old per-exposure closure table, and the module-level export of the same
 * name) is retired along with `tools/lib/adopt-audit-agreement.test.js` — see that file's
 * replacement, `tools/lib/exposure-shape.test.js`, for what now guards this.
 */
function exposureShapeVerdict(exposure, ctx) {
  for (const entry of evaluateExposure(exposure, ctx || {})) {
    if (entry.kind === 'runbook') {
      if (!(ctx && ctx.hasRunbook)) return { ok: false, reason: entry.message };
      continue; // runbook requirement met — this entry does not block the write
    }
    return { ok: false, reason: entry.message };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------- the human gate (#199's plan)

const EXPOSURE_RANK = Object.freeze({ none: 0, self: 1, live: 2, released: 3 });

const GATE_CLASS = Object.freeze({
  HUMAN_GATED: 'human-gated',
  EVIDENCE_CONTRADICTS: 'evidence-contradicts',
  REPO_SHAPE: 'repo-shape',
});

const EXIT_CODE = Object.freeze({
  ok: 0,
  [GATE_CLASS.HUMAN_GATED]: 3,
  [GATE_CLASS.EVIDENCE_CONTRADICTS]: 4,
  [GATE_CLASS.REPO_SHAPE]: 5,
});

/**
 * THE HONEST LIMIT (#199's plan is emphatic this be stated in code, not only in a comment
 * somewhere it can be missed): `COLAB_HUMAN=1` is an env var the gated party can set — #150 is
 * the parked epic that would make it mean something stronger, and until that lands this gate is
 * exactly as strong as `colab ship`'s identical bar, and no stronger. An interactive TTY is a
 * better DEFAULT (an agent must take an unusual act — allocate a pty — to defeat it, where
 * setting an env var is an entirely ordinary one), but a TTY is not identity either. The
 * provenance comment this module writes beside every answered key does not prevent a false
 * claim; it makes one require DELIBERATELY writing a lie into a committed file, which is
 * auditable after the fact. None of this becomes a real access-control boundary until #150's
 * identity work exists — this module does not pretend otherwise.
 *
 * The bar applies ONLY to the LOWERING direction (`EXPOSURE_RANK`: released > live > self >
 * none) plus first declarations of `none`/`self` — raising, or a FIRST declaration of
 * `live`/`released`, needs nothing beyond falsifier/shape clearance, because an agent may
 * PROPOSE those from committed evidence (CONVENTIONS.md §2's asymmetry) while only a human may
 * conclude "nothing" or "only the room" consumes a merge here.
 *
 * Pure — every fact this needs is passed in. `tools/colab`'s cmdAdopt is the only place that
 * reads `process.env.COLAB_HUMAN` / `process.stdin.isTTY` and passes the booleans through.
 */
function gateVerdict({ exposure, currentExposure, shapeCtx, evidence, isTTY, colabHuman, answeredBy, reason }) {
  const shape = exposureShapeVerdict(exposure, shapeCtx);
  if (!shape.ok) {
    return { ok: false, class: GATE_CLASS.REPO_SHAPE, exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE], message: `exposure: ${exposure} — ${shape.reason}` };
  }

  // Falsifier (#137, mirrored): only ever fires on `none` — `self` gets no falsifier at all, on
  // the audit's own precedent (its consumer set is a subset of the room's, which nothing here
  // can confirm or deny from repo-local evidence). Direction-independent: this is evidence about
  // the CLAIM, not about who is authorized to make it.
  if (exposure === 'none' && evidence) {
    const line = describeEvidence(evidence);
    if (line && !reason) {
      return {
        ok: false,
        class: GATE_CLASS.EVIDENCE_CONTRADICTS,
        exitCode: EXIT_CODE[GATE_CLASS.EVIDENCE_CONTRADICTS],
        message: `exposure: none is contradicted by repo evidence — ${line}. Choose again, or `
          + 'override with --reason "<text>", written into the file',
      };
    }
  }

  const isFirst = currentExposure === null || currentExposure === undefined;
  const isLowering = !isFirst && EXPOSURE_RANK[exposure] < EXPOSURE_RANK[currentExposure];
  const isRaisingOrFirstHigh = (exposure === 'live' || exposure === 'released') && !isLowering;
  if (isRaisingOrFirstHigh) return { ok: true };

  const authorized = isTTY || (colabHuman && answeredBy);
  if (!authorized) {
    return {
      ok: false,
      class: GATE_CLASS.HUMAN_GATED,
      exitCode: EXIT_CODE[GATE_CLASS.HUMAN_GATED],
      message: isLowering
        ? `lowering exposure from ${JSON.stringify(currentExposure)} to ${JSON.stringify(exposure)} requires `
          + 'a human: answer at an interactive terminal, or re-run with COLAB_HUMAN=1 and --answered-by "<name>"'
        : `declaring exposure: ${exposure} requires a human: answer at an interactive terminal, `
          + 'or re-run with COLAB_HUMAN=1 and --answered-by "<name>"',
    };
  }
  if (isLowering && !reason) {
    return {
      ok: false,
      class: GATE_CLASS.HUMAN_GATED,
      exitCode: EXIT_CODE[GATE_CLASS.HUMAN_GATED],
      message: `lowering exposure from ${JSON.stringify(currentExposure)} to ${JSON.stringify(exposure)} also `
        + 'requires --reason "<text>", written into the file',
    };
  }
  return { ok: true };
}

/**
 * #283, Approach §6: the declaration-time gate for `writes: direct` — a SIBLING of `gateVerdict`
 * above, never an overload of it, so neither function's existing tests get entangled with the
 * other's. `direct` is the only `writes` value that EXPANDS permission relative to `free`
 * (`free`/`isolated` never do), so it is the only one gated:
 *
 *   1. Human bar — the same bar as lowering exposure: an interactive TTY, or `COLAB_HUMAN=1`
 *      together with `--answered-by <name>`. `GATE_CLASS.HUMAN_GATED`, exit 3.
 *   2. Exposure refusal, BOTH directions — refused when the EFFECTIVE exposure (this run's
 *      exposure answer, else the descriptor's own axis of record) is `live` or `released`.
 *      `GATE_CLASS.REPO_SHAPE`, exit 5. The symmetric case matters: declaring `writes: direct`
 *      when exposure is already live/released is refused, and so is answering
 *      `--exposure live|released` against an already-declared `writes: direct` (or one answered
 *      in the SAME run) — the caller (`tools/colab`'s `cmdAdopt`) is what computes `effExposure`
 *      to cover both orders; this function only ever sees the resolved value.
 *
 * No `--force`, no override flag — consistent with `HELP_ADOPT`'s "There is no --force." A
 * `writes` value other than `direct` always clears this gate; it exists for `direct` alone.
 */
function writesGateVerdict({ writes, effExposure, isTTY, colabHuman, answeredBy }) {
  if (writes !== 'direct') return { ok: true };

  if (effExposure === 'live' || effExposure === 'released') {
    return {
      ok: false,
      class: GATE_CLASS.REPO_SHAPE,
      exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: `writes: direct is refused when exposure is ${JSON.stringify(effExposure)} — a `
        + 'repo where a merge reaches users or adopters directly is exactly the shape this '
        + 'declaration-time gate exists to stop before direct\'s runtime lands (CONVENTIONS.md '
        + '§2, "writes: direct — declared today, runtime deferred (#283)")',
    };
  }

  const authorized = isTTY || (colabHuman && answeredBy);
  if (!authorized) {
    return {
      ok: false,
      class: GATE_CLASS.HUMAN_GATED,
      exitCode: EXIT_CODE[GATE_CLASS.HUMAN_GATED],
      message: 'declaring writes: direct requires a human: answer at an interactive terminal, or '
        + 're-run with COLAB_HUMAN=1 and --answered-by "<name>" — direct is the one writes value '
        + 'that EXPANDS permission',
    };
  }
  return { ok: true };
}

const VALID_AUTONOMY = new Set(['manual', 'auto-trunk']);

/**
 * #481 — `--autonomy` on `colab adopt`: the maintainer's grant recorded at adoption, so the
 * descriptor trunk carries from its first commit already says whether an agent may complete
 * Phase B. `auto-trunk` is the one value that EXPANDS permission (an unattended trunk merge
 * through `colab ship`), so it carries the same human bar as `writes: direct`; `manual` is the
 * default and never gated. Append-only like every other answer: a value already on record is
 * either the same (no-op) or a hand edit, never overwritten here.
 *
 * Returns `{ ok, write }` — `write` false when the same value is already declared — or a refusal
 * `{ ok:false, class, exitCode, message }`. Pure: cmdAdopt passes every fact in.
 */
function autonomyGateVerdict({ autonomy, current, ceremony, isTTY, colabHuman, answeredBy }) {
  if (!VALID_AUTONOMY.has(autonomy)) {
    throw new UserError(`--autonomy must be one of: ${[...VALID_AUTONOMY].join(', ')} (got ${JSON.stringify(autonomy)})`);
  }
  if (current !== undefined && current !== null) {
    if (String(current) === autonomy) return { ok: true, write: false };
    return {
      ok: false,
      class: GATE_CLASS.REPO_SHAPE,
      exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: `project.yml already declares autonomy: ${current} — adopt is append-only and never `
        + 'rewrites a declared key; change it by hand, as its own reviewed commit',
    };
  }
  if (autonomy !== 'auto-trunk') return { ok: true, write: true };
  if (ceremony === 'light') {
    return {
      ok: false,
      class: GATE_CLASS.REPO_SHAPE,
      exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: 'autonomy: auto-trunk is refused alongside ceremony: light — an unattended merge with '
        + 'the ceremony skipped is the one combination the handbook forbids (CONVENTIONS.md §2)',
    };
  }
  if (!(isTTY || (colabHuman && answeredBy))) {
    return {
      ok: false,
      class: GATE_CLASS.HUMAN_GATED,
      exitCode: EXIT_CODE[GATE_CLASS.HUMAN_GATED],
      message: 'declaring autonomy: auto-trunk requires a human: answer at an interactive terminal, or '
        + 're-run with COLAB_HUMAN=1 and --answered-by "<name>" — it grants agents the trunk merge',
    };
  }
  return { ok: true, write: true };
}

const VALID_DATA = new Set(['none', 'real']);

/**
 * #762 — `data:` on `colab adopt`: does any database this repo's code runs against hold real data?
 * `none` LOWERS a protection (colab ship's migration gate is exempt while no sign of production is
 * present — tools/lib/data-exemption.js), so it carries the same human bar as `autonomy: auto-trunk`
 * and is refused outright against an effective descriptor that already shows a falsifier
 * (production, a deploy mechanism, live/released): the declaration would be false the moment it
 * was written. `real` is never gated. Append-only like every other answer.
 *
 * `eff` = the descriptor as it will stand after this run (cfg overlaid with this run's answers).
 * Returns `{ ok, write }` or a refusal `{ ok:false, class, exitCode, message }`. Pure.
 */
function dataGateVerdict({ data, current, eff, isTTY, colabHuman, answeredBy }) {
  if (!VALID_DATA.has(data)) {
    throw new UserError(`--data must be one of: ${[...VALID_DATA].join(', ')} (got ${JSON.stringify(data)})`);
  }
  if (current !== undefined) {
    if (String(current).trim() === data) return { ok: true, write: false };
    return {
      ok: false,
      class: GATE_CLASS.REPO_SHAPE,
      exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: `project.yml already declares data: ${current} — adopt is append-only and never `
        + 'rewrites a declared key; change it by hand, as its own reviewed commit (adding data: none lands through the human door)',
    };
  }
  if (data !== 'none') return { ok: true, write: true };
  const f = dataExemption.falsifiers(eff, null);
  if (f.length) {
    return {
      ok: false,
      class: GATE_CLASS.REPO_SHAPE,
      exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: `data: none contradicts this descriptor — ${f.map((x) => x.detail).join('; ')}. `
        + 'A repo with a sign of production is not a no-real-data repo; answer --data real',
    };
  }
  if (!(isTTY || (colabHuman && answeredBy))) {
    return {
      ok: false,
      class: GATE_CLASS.HUMAN_GATED,
      exitCode: EXIT_CODE[GATE_CLASS.HUMAN_GATED],
      message: 'declaring data: none requires a human: answer at an interactive terminal, or '
        + 're-run with COLAB_HUMAN=1 and --answered-by "<name>" — it lets migrations land with no grant',
    };
  }
  return { ok: true, write: true };
}

/** #762 — the default the first-adoption question offers: none only when nothing deploys. */
function dataDefault(eff) {
  return dataExemption.falsifiers(eff, null).length ? 'real' : 'none';
}

/**
 * #481 — may `colab adopt --land` commit the descriptor straight to trunk? Landing writes trunk,
 * so it is the human's act and never an agent's: COLAB_HUMAN=1 AND --answered-by, no TTY
 * substitute (a TTY proves a terminal, not that this particular write was asked for). It runs only
 * on a checkout standing ON trunk, never --local (a local descriptor is machine state, never
 * committed). Pure.
 */
function landVerdict({ local, colabHuman, answeredBy, trunk, currentBranch }) {
  if (local) {
    return { ok: false, class: GATE_CLASS.REPO_SHAPE, exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: '--land cannot combine with --local — a local-only descriptor is never committed (CONVENTIONS.md §9)' };
  }
  if (!(colabHuman && answeredBy)) {
    return { ok: false, class: GATE_CLASS.HUMAN_GATED, exitCode: EXIT_CODE[GATE_CLASS.HUMAN_GATED],
      message: '--land commits to trunk, which is a human act: re-run with COLAB_HUMAN=1 and --answered-by "<name>"' };
  }
  if (!trunk) {
    return { ok: false, class: GATE_CLASS.REPO_SHAPE, exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: '--land needs a trunk, and none could be determined' };
  }
  if (currentBranch !== trunk) {
    return { ok: false, class: GATE_CLASS.REPO_SHAPE, exitCode: EXIT_CODE[GATE_CLASS.REPO_SHAPE],
      message: `--land runs on the trunk checkout: this checkout is on ${currentBranch ? JSON.stringify(currentBranch) : 'no branch'}, trunk is ${JSON.stringify(trunk)} — `
        + `run it from the checkout standing on ${trunk}` };
  }
  return { ok: true };
}

/** The commit message `--land` writes. Conventional, so it is visible in release notes. */
function landCommitMessage({ answeredBy, paths }) {
  return 'chore: adopt the colab-handbook conventions — land the descriptor on trunk\n\n'
    + `Committed by \`colab adopt --land\` (COLAB_HUMAN=1, --answered-by ${JSON.stringify(answeredBy)}): `
    + 'the maintainer\'s adoption answers, on trunk from its first commit, so the branch that adds '
    + 'CI is judged by them.\n\n'
    + `Paths: ${paths.join(', ')}\n`;
}

// ---------------------------------------------------------------------- provenance + the append-only write

/** The comment placed beside a written key — never trusted as identity (see gateVerdict's
 * header note), only as an audit trail a false claim would have to be written deliberately into. */
function provenanceComment(key, meta) {
  if (meta.mode === 'interactive') {
    // #369: `host` is null where the destination may not name it — the comment keeps the date.
    return `# ${key}: answered interactively (${meta.host ? `${meta.host}, ` : ''}${meta.date})`;
  }
  const bits = [`supplied by ${meta.flags.join(', ')}`];
  if (meta.colabHuman) bits.push('COLAB_HUMAN=1');
  if (meta.answeredBy) bits.push(`--answered-by ${JSON.stringify(meta.answeredBy)}`);
  return `# ${key}: ${bits.join(', ')} (${meta.date})`;
}

function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '') return '""';
  if (/^(null|true|false|yes|no|~)$/i.test(s) || /[:#]/.test(s) || /^\s|\s$/.test(s) || /^['"]/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

function isBlockMap(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function yamlFlowSeq(arr) {
  return `[${arr.map((v) => yamlScalar(v)).join(', ')}]`;
}

/**
 * Append-only. `entries` — `[{ key, value, comment? }]` — are rendered in order and added to the
 * END of `rawText` (which may be `null`/`''`/absent for a repo adopting for the first time).
 * A plain-object `value` renders as a one-level block map of scalars (#405's `owner:` block).
 * Never re-parses, never re-serialises, never touches a byte already present: this repo's own
 * descriptor is ~60 lines of comment over 9 keys, and a parse-and-reserialise pass would destroy
 * every one of them. `tools/lib/adopt-cli.test.js` asserts `git diff` shows only appended lines.
 */
function renderDescriptor(rawText, entries) {
  const base = rawText === null || rawText === undefined ? '' : rawText;
  const lines = [];
  for (const e of entries) {
    if (isBlockMap(e.value)) {
      // A one-level block map (#405: `owner:` / `  branch: master`). The comment sits right after
      // `key:`, indented like the sub-keys — after them it would read as describing only the last.
      lines.push(`${e.key}:`);
      if (e.comment) lines.push(`  ${e.comment}`);
      for (const [k, v] of Object.entries(e.value)) lines.push(`  ${k}: ${Array.isArray(v) ? yamlFlowSeq(v) : yamlScalar(v)}`);
      continue;
    }
    const valueStr = Array.isArray(e.value) ? yamlFlowSeq(e.value) : yamlScalar(e.value);
    lines.push(`${e.key}: ${valueStr}`);
    if (e.comment) lines.push(e.comment);
  }
  const block = `${lines.join('\n')}\n`;
  if (base === '') return block;
  const needsNewline = !base.endsWith('\n');
  return base + (needsNewline ? '\n' : '') + block;
}

// ---------------------------------------------------------------------- the CLAUDE.md shell (#417)

/**
 * The thin-shell CLAUDE.md `colab adopt` writes on a new repo: an `@AGENTS.md` import on the
 * first line, then the Conventions block from templates/repo-CLAUDE-block.md with its
 * placeholders filled. The block stays in CLAUDE.md on purpose — the audit, handbook-sync and
 * `colab update` find it there by name (tools/lib/stamp.js); repo prose belongs in AGENTS.md.
 *
 * `tier` may be null (a shape with no legacy letter): the placeholder is then left for a human,
 * never guessed — the same rule deriveTier itself follows.
 */
function renderClaudeShell(blockTemplate, { version, trunk, tier, importAgents = true }) {
  let block = String(blockTemplate).replace(/^\s*<!--[\s\S]*?-->\s*/, ''); // the paste note
  block = block.replace('<!-- colab-handbook @ <version> -->', `<!-- colab-handbook @ ${version} -->`);
  if (trunk) {
    block = block.replace('`<dev|main>`', `\`${trunk}\``);
    block = block.replace(/^[ \t]*<!-- Tier A and C both use[^\n]*-->[ \t]*\n/m, '');
  }
  if (tier) {
    block = block.replace('`<A|B|C>`', `\`${tier}\``);
    // `<A = … · C = … · B = …>` → the one gloss that applies.
    block = block.replace(/<A = ([^·>]+?) · C = ([^·>]+?) · B = ([^>]+?)>/, (m, a, c, b) => ({ A: a, B: b, C: c })[tier] || m);
  }
  // #449: a fork with no upstream AGENTS.md gets the block alone — no import of a file adopt
  // must not create there.
  const body = block.replace(/\s*$/, '\n');
  return importAgents ? `@AGENTS.md\n\n${body}` : body;
}

/** The AGENTS.md stub written beside a new shell, only when no AGENTS.md exists. */
function renderAgentsStub() {
  return [
    '# AGENTS.md',
    '',
    "This repo's instructions for coding agents: what it is, how to run and test it, and pointers",
    'into `docs/` for anything deeper. It is the file you edit — CLAUDE.md only imports it',
    '(`@AGENTS.md`) and holds the tool-managed blocks that tools look up there by name.',
    '',
  ].join('\n');
}

module.exports = {
  detectInheritedCodeowners,
  renderClaudeShell,
  renderAgentsStub,
  ROW_NAMES,
  readDescriptor,
  detectStack,
  detectChannelCandidates,
  deriveTier,
  deriveConsequences,
  remainingSteps,
  fastCiSteps,
  releaseRungSteps,
  detectUpstreamAgentFiles,
  detectMigrationCandidates,
  detect,
  // commit 2
  VALID_ROOM,
  VALID_WRITES,
  VALID_EXPOSURE,
  VALID_CHANNELS,
  VALID_DEPLOY,
  adoptValidateChannels,
  QUESTIONS,
  renderMenu,
  resolveChoice,
  axisMissing,
  GATING_ROWS,
  OPTIONAL_ROWS,
  axesToAsk,
  optionalUnanswered,
  optionalRowsLine,
  humanAdoptCommand,
  EXPOSURE_RANK,
  GATE_CLASS,
  EXIT_CODE,
  exposureShapeVerdict,
  gateVerdict,
  writesGateVerdict,
  VALID_AUTONOMY,
  autonomyGateVerdict,
  VALID_DATA,
  dataGateVerdict,
  dataDefault,
  landVerdict,
  landCommitMessage,
  provenanceComment,
  renderDescriptor,
};
