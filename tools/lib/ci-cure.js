'use strict';
/**
 * The cure rule (#281) — a machine-checkable arm added to `colab ship`'s trunk-CI-green
 * precondition, alongside the human-only ci-grant (tools/lib/ci-grant.js, #105), which
 * survives UNCHANGED for everything this rule does not cover.
 *
 * WHY THIS NEEDS NO HUMAN ATTESTATION, where a ci-grant does. A ci-grant's whole job is to
 * let a human certify a fact the gate cannot measure on its own: "this branch is the cure for
 * this specific red." The cure rule instead measures that fact directly, from two git+CI
 * signals stronger than what a grant checks today:
 *
 *   1. CONTAINMENT — the branch contains trunk's current red head sha (a real ancestor, not
 *      merely "no conflicts"). A ci-grant's evidence guard checks the branch's own head is
 *      green, but never containment — a branch cut from an OLDER, green base can carry a
 *      green run that proves nothing about the redness it is being exempted from.
 *   2. EVIDENCE — the branch's own CI is green AT ITS OWN CURRENT HEAD, measured (never
 *      asserted), same "ask by sha" discipline ci-grant.js already uses (2a) — AND, since #297,
 *      every job that is RED on trunk at the red sha exists in the branch's runs at that head,
 *      completed and concluded `success` (2b, `redJobsProvenOnBranch`). A green run alone never
 *      proved the check trunk is failing ran here: a `paths:` filter, a matrix change or a
 *      renamed job leaves the run green while the named check never ran.
 *
 * Containment + evidence TOGETHER mean the branch's tree passed the full suite INCLUDING the
 * tests trunk is currently failing — merging it provably turns trunk green. That is the one
 * thing the human click on a ci-grant is supposed to certify, mechanically checkable instead.
 *
 * THREE CONDITIONS THIS RULE ADDS ON TOP, deliberately narrowing it rather than trusting
 * containment+evidence alone:
 *
 *   3. ANTI-STACKING — the identical guard ci-grant.js's stackingVerdict already computes,
 *      reused VERBATIM (not re-derived): a repo that auto-cures once and stays red anyway must
 *      not auto-cure again on the same continuous red — that is how a permanently broken repo
 *      ships anyway, exactly the failure trunk-CI-green exists to prevent. The caller widens the
 *      trailer scan that feeds this (tools/colab's computeAntiStacking) to recognise BOTH a
 *      prior `CI-Grant:` trailer and a prior `CI-Cure:` trailer as "an exemption already merged
 *      against this red" — a cure and a grant are both exemptions for this guard's purposes.
 *      ONE NARROW ADMISSION (#477): PROGRESS. When the guard refuses because a prior exemption
 *      already merged on this continuous red, a further cure is still admitted iff trunk's red-job
 *      set at the current red sha is a STRICT subset of the red-job set at the red sha the prior
 *      exemption was measured against (`redSetShrank`, below). A fix that repaired one of two red
 *      jobs, or two independent failures healed by two successive fixes, then needs no human step;
 *      a cure that left the set unchanged — or grew it — still stops the chain, which is the loop
 *      condition 3 exists to break. Every other condition still applies to the remaining set.
 *   4. NO WORKFLOW-FILE CHANGES — the branch diff must not touch `.github/workflows/**`. A
 *      branch that edits the CI configuration doing the grading is not allowed to grade itself;
 *      that door stays behind a human ci-grant (condition 4 in the original proposal, #281).
 *      ONE GUARDED CARVE-OUT (#321), below, is the single way through it. The diff is read with
 *      `--no-renames` (tools/lib/cure-diff.js, #297), so moving a workflow file away counts.
 *   5. NO MANIFEST-SCRIPTS CHANGES (#297) — the branch diff must not change the `scripts` block of
 *      any `package.json`. The Node CI template decides from that block whether typecheck, lint
 *      and test run at all, and a skipped step leaves the job `success` — so deleting
 *      `scripts.test` weakens the instrument without touching a workflow file. No carve-out: see
 *      below for why the #321 door cannot adjudicate it.
 *      ONE NARROW ADMISSION (#475): an ADD-ONLY scripts change — keys added, none removed or changed,
 *      no lifecycle hook — makes the template run MORE, so it passes condition 5 on step evidence
 *      (`manifestStepProof`, below) instead of refusing.
 *   6. NO PYTHON DEPENDENCY-MANIFEST CHANGES (#377) — the branch diff must not change a file the
 *      Python CI template installs from (`pyproject.toml`/`setup.py`/`setup.cfg`, `requirements*`
 *      files and what they include — tools/lib/cure-diff.js names the set). That template runs
 *      ruff/mypy/pytest only when the tool is importable after install, so removing `pytest` from
 *      `requirements-dev.txt` skips the Test step and leaves the job `success`. Same shape as 5, a
 *      sibling door with no carve-out, for the same reason. ONE NARROW ADMISSION (#476): a PIN-ONLY
 *      change — only the version specifier of requirements present on both sides — passes on step
 *      evidence plus the no-late-skip test (`manifestStepProof`, below).
 *
 * THE STEP PROOF BEHIND BOTH ADMISSIONS (#475, #476). Every step that RAN in each red job on trunk —
 * the failing one included — ran on the branch and concluded `success`: the 4b read, applied here
 * without the carve-out's duration floor (no workflow changed, so no `run:` body can have been
 * gutted). Check-runs name steps, not commands, so "the step that runs the added script" is not
 * measurable as such; "the step trunk failed in now passes" is, and it is the claim a cure makes.
 * The pin admission adds one test (#476's open question, answered): a pin can drop a TRANSITIVELY
 * installed tool, and the Python template then skips that tool's step with the job still `success`.
 * Steps before trunk's failure point are covered by the superset; steps AFTER it were skipped on
 * trunk and so say nothing. So no step after the last one that ran on trunk may be `skipped` on the
 * branch. That refuses a repo that never had, say, mypy when its red came before the Typecheck step
 * — a false refusal, falling through to the ci-grant, the safe direction.
 *
 * THE WORKFLOW CARVE-OUT (#321) — why condition 4 could not simply stay absolute. The repair for
 * a CI-INFRASTRUCTURE outage is, by construction, a workflow change: when trunk goes red because
 * the runner pool cannot reach a service container, the branch that fixes it necessarily edits
 * `.github/workflows/**`, and was therefore permanently cure-ineligible however green it was. The
 * only exit was a human ci-grant — and a human reading a one-line grant prompt is measurably
 * BADLY placed to judge this particular case: a genuine repair and a "CI fix" that pins every job
 * to a runner missing a shared library read identically in prose, and granting the wrong one
 * converts a stalled trunk into a permanently red one. The CI evidence tells them apart; the
 * prompt does not.
 *
 * So condition 4 stays a refusal BY DEFAULT and gains exactly one guarded door, admissible only
 * on evidence this gate can actually measure (`workflowCarveOut`, below). On top of conditions
 * 1-3, ALL of:
 *
 *   4a. JOB-NAME SUPERSET — every job that is RED on trunk's run at the red sha exists on the
 *       branch's own green run, completed, concluded `success`. "I made the red job disappear"
 *       (deleted, renamed, filtered away) fails here.
 *   4b. EXECUTED-STEP SUPERSET — for each of those jobs, every step that actually RAN on trunk
 *       (reached a terminal, non-skipped conclusion) is present on the branch's job and concluded
 *       `success`. Steps AFTER the failing one are `skipped` on trunk and so constrain nothing —
 *       only steps that demonstrably ran do. "I made it exit early" fails here. This sub-test is
 *       the structural, primary one: it embeds no constant, is self-calibrating, and is symmetric
 *       with 4a one level down.
 *   4c. DURATION FLOOR — each of those jobs cost at least the wall time its failure did on trunk
 *       (`branchMs >= redMs`, both measurable and > 0). 4b proves the STEPS ran; it cannot see a
 *       step's `run:` body gutted to a no-op inside the very workflow file this door is carving
 *       an exception for, and duration is the only signal that touches that. The comparison is
 *       against a measurement taken in the SAME repo, on the SAME job, on the same runner class,
 *       minutes apart — so there is no repo-specific constant to tune and no floor to defend.
 *
 * WHY `conclusion === 'success'` ALONE IS NOT ENOUGH, even though it carries real weight: GitHub
 * reports a job whose steps were ALL skipped as `conclusion: success`. Run-level and job-level
 * success are both blind to the skip; step-level is not. That is why 4b exists rather than
 * trusting the conclusion, and it is the same shape #297's `package.json`-scripts scenario
 * produces.
 *
 * WHY `package.json`'s `scripts` BLOCK IS A SIBLING CONDITION (5), NOT A WIDENED
 * `workflowsTouched` (the seam #321 left, filled by #297 in exactly this shape). It is tempting to fold every path that
 * forms "the instrument" into one boolean and let this carve-out serve them all. It must not be:
 * the carve-out's evidence CANNOT adjudicate a `package.json`-scripts weakening in the general
 * case — that change happens inside a step whose name and conclusion are unchanged and whose
 * duration delta may sit below any signal, so 4b and 4c would both silently pass a change they
 * are structurally unable to see. Two instrument paths, two different doors. What this module
 * names once is the carve-out PREDICATE (`workflowCarveOut`, `redJobsProvenOnBranch`), never the
 * path list. Condition 5 is checked BEFORE the workflow block (see `cureVerdict`), because that
 * block returns success when the carve-out admits — a branch touching both must still meet door 5.
 *
 * WHY ONLY 4a IS HOISTED (as 2b), NOT 4b/4c (#297). The executed-step superset refuses genuine
 * cures often on the ordinary path — a cache-conditional step that ran on trunk is skipped on a
 * cache hit, and a push-only step that ran on trunk is skipped on the `pull_request` run a branch
 * frequently offers as evidence. It would catch the scripts case, but condition 5 already does,
 * without those false refusals. 4b/4c stay the carve-out's, where the workflow itself changed.
 *
 * HONEST LIMIT, stated rather than glossed (same posture as the #281 proposal): test-file
 * self-weakening is not detectable at this gate. A branch can go green by gutting the failing
 * tests. Check-runs name jobs, not files, so this module cannot see it; condition 4 closes only
 * the adjacent, checkable door (weakening the CI config itself). Content weakening is caught
 * where it is caught today — review/grade time, downstream of ship.
 *
 * HONEST LIMIT OF THE CARVE-OUT (#321), in the same register: it proves the red jobs still
 * exist, still ran the steps they ran on trunk, and still cost at least the wall time the failure
 * did. It cannot see what those steps ASSERTED. A workflow edit that preserves every step name
 * and every second of wall time while weakening what the commands actually check passes this
 * door — the same content-blindness the rule already confesses at test-file level, moved one
 * layer down into the workflow itself. What the carve-out closes is the STRUCTURAL form:
 * deleting, renaming, `if:`-ing away, or fast-exiting the job trunk is red on.
 *
 * KNOWN, ACCEPTED FALSE REFUSAL (4c): a trunk job that failed by TIMEOUT or hang ran longer than
 * any healthy green run, so the duration floor refuses the genuine repair. The direction of that
 * error is the safe one — it falls through to the ordinary ci-grant, exactly as before this
 * carve-out existed — and the refusal reason says so in as many words. Relaxing 4c when the red
 * job concluded `timed_out`/`cancelled` is a DELIBERATELY UNMADE decision: it is one `if`, and it
 * is the obvious first follow-up the moment that refusal is observed in the field, but adding it
 * unmeasured is precisely the speculative loosening condition 4 exists to resist.
 *
 * DRY-RUN EVIDENCE FOR A MAIN-ONLY WORKFLOW (#474). Some checks never run on a branch at all:
 * `release-auto.yml` fires on `workflow_run` after trunk CI, or on a schedule. 2b then refuses every
 * fix for a red in it (the job is absent on the branch), and a human ci-grant was the only door,
 * even for a mechanical defect. The workflow template therefore offers a DRY RUN: dispatched on the
 * fix branch, it runs the same job and the same steps, but with every external write turned off. Steps
 * that would publish are skipped, and their names end in `PUBLISH_STEP_MARKER`. A sentinel step named
 * `DRY_RUN_STEP` runs only in that mode, and is how a job instance is recognised as a dry run here.
 * Such an instance counts as the job's evidence for 2b (and hence 4a) only when, on top of 2b:
 *
 *   D1. both step lists are measurable — trunk's ran-steps and the dry run's steps;
 *   D2. every step that RAN on trunk, the failing one included, concluded `success` in the dry run.
 *       This is the not-a-back-door proof: a red INSIDE a publishing step can never be cured this way,
 *       because the dry run skips exactly that step. It is 4b, applied to dry-run instances on every
 *       path, not only the carve-out's;
 *   D3. every step the dry run did NOT run to success is a skipped publishing step, or one of the
 *       template's steps that every dry run skips by construction (`DRY_RUN_CONDITIONAL_STEPS`, #694).
 *       A dry run that also skipped some other step past trunk's failure point has not run the job, it
 *       has run part of it.
 *
 * Why a NAME marker and not a list declared in the workflow: steps are matched by exact name (D2/4b),
 * so marking the very step that failed on trunk renames it, and D2 then reads it as absent and
 * refuses. A list inside the workflow would be read from the branch, which is the party being graded.
 *
 * Why D3's second arm is a fixed list of exact names in this module (#694), not "also skipped on trunk"
 * and not a second marker. Steps past trunk's failure point are always skipped on trunk, and on a red
 * that ran zero steps every step was, so "also skipped on trunk" admits exactly what D3 refuses. A marker
 * needs a template change and a sync in every adopter's copy before it helps anyone. The list is read
 * from the CLI, never from the branch being graded, and it works on every copy already in the field; an
 * adopter who renames one of those steps gets a refusal, the safe direction. A branch that edits its
 * workflow can rename a step to a listed name, as it can append `[publish]` or gut a `run:` body: that is
 * the carve-out's stated content-blindness, and D2 still refuses for any step that ran on trunk.
 *
 * Limits, stated: a red in a publishing step, or in a later job that only runs after a tag (npm,
 * deploy), cannot be cured by a dry run. That stays a ci-grant. So does a red on a run where a listed
 * step RAN on trunk (the retry step on an hourly retry run, the heavy-lane start after a cut): D2 requires
 * it to pass in the dry run, and the dry run skips it. So does a dry run that skipped its Finalize step
 * because the heavy lane is not green at the candidate. And so does a red job that ran ZERO steps whose
 * timestamps are equal or missing, on the carve-out path: 4c has no usable duration for it. Measured, a
 * job the runner service refused has 2-6 s between its timestamps, so 4c passes it; relaxing 4c stays
 * unmade until the unusable shape is observed, like the timeout case.
 *
 * DISPATCH EVIDENCE FOR A JOB A BRANCH PUSH SKIPS (#510). One level below #474: the WORKFLOW runs on a
 * branch push, but one of its JOBS is trunk-only by its own `if:` (true on trunk, on a schedule and on
 * `workflow_dispatch`, false on a branch push) — an E2E suite moved off the branch path to keep branch CI
 * short. A branch push then shows that job skipped (or, for an unexpanded matrix, absent), 2b refuses,
 * and a human ci-grant was the only door. The same workflow dispatched on the branch runs the job. A
 * DISPATCH INSTANCE — a job row from a run with `event: workflow_dispatch` that is not a #474 dry run —
 * counts as the job's evidence only when, on top of 2b's own tests (completed `success`; no instance at
 * the head red or pending — so `skipped`, `neutral`, `cancelled` or absent never counts, and a job that
 * ran and FAILED on the push run is never rescued by a green dispatch):
 *
 *   W1. SAME WORKFLOW — the dispatch run's workflow id equals the red run's. Ids are per file and the same
 *       on every ref; the display name is not, two files can share a `name:`. Either id missing refuses.
 *   W2. SAME HEAD — the dispatch run's head sha is the branch evidence sha. Rows at any other sha are
 *       dropped by `shapeJobEvidence`; the check is repeated here so it holds without the caller.
 *   W5. THE FAILING STEP RAN — every step that went red on trunk is present by exact name in the dispatch
 *       instance and concluded `success`. GitHub reports a job whose steps were all skipped as `success`,
 *       so job-level success alone cannot see a step whose own `if:` depends on the event. Deliberately
 *       NOT the full executed-step superset (4b/D2): a cache-conditional step that ran on trunk is skipped
 *       on a cache hit, which would refuse genuine cures. A trunk red with no red STEP (a timeout, a lost
 *       runner) leaves W5 nothing to check, and job-level success decides — a stated limit.
 *   W6. PER JOB, BY EXACT NAME — the existing `jobKey`; matrix shards match by expanded name, one green
 *       shard never covers another, and nothing is matched by prefix. #804: the workflow half of that
 *       key is the workflow's ID when the row carries one, its name only when it does not — a run's
 *       `workflowName` is the RUN TITLE, and a `run-name:` may name the ref.
 *
 * W1 and W2 apply to a #474 dry-run instance too when its row says `workflow_dispatch` — the same
 * same-name hole. A green ordinary instance outranks a green dispatch instance, which outranks a green
 * dry run: each rule set applies only when that instance is the job's sole evidence.
 *
 * PURE BY CONSTRUCTION, identical posture to ci-grant.js / migration-grant.js / readiness.js /
 * shipguard.js: signals in, verdict out. No git, no network, no `gh`. The caller (tools/colab)
 * measures containment, evidence, anti-stacking and the workflow-file diff, and hands them in.
 * The carve-out's job-level signal is shaped here too (`shapeJobEvidence`), from raw `gh run view
 * --json jobs` rows the caller reads — so the red-job SELECTION rule is unit-testable and the
 * caller's untestable residue stays plain I/O.
 *
 * DELIBERATELY NOT THE SAME DOOR AS A CI GRANT: no label, no per-issue tracker comment, no
 * `COLAB_HUMAN=1` bar to pass through — the whole point of proving the fact mechanically is
 * that nothing here needs a human write. If any condition fails, the ordinary ci-grant remains
 * available as the fallback door, unaffected by anything in this module.
 */

/**
 * The condition-4 refusal, verbatim — the text a workflow-touching branch gets when the carve-out
 * (#321) does not admit it. Held as a constant so the plain refusal and the carve-out's more
 * specific one can never drift apart: the carve-out appends its own reason to THIS string rather
 * than restating it.
 */
const WORKFLOW_REFUSAL =
  'branch diff touches .github/workflows/** — the cure rule refuses to let a branch self-certify ' +
  'a change to the CI configuration that is grading it; a human ci-grant is the door for this case';

/**
 * The condition-5 refusal (#297) — the text a branch gets when its diff changes the `scripts` block
 * of any `package.json`. No carve-out follows it, deliberately: the #321 carve-out's evidence (job
 * names, executed steps, duration) cannot see a scripts weakening, which happens INSIDE a step whose
 * name and conclusion are unchanged.
 */
const MANIFEST_SCRIPTS_REFUSAL =
  'branch diff changes the `scripts` block of package.json — CI templates read that block to decide which ' +
  'checks run, so it is part of the instrument grading this branch and the cure rule will not let a branch ' +
  'change it and grade itself; there is no carve-out for this case, a human ci-grant is the door';

/**
 * The condition-6 refusal (#377) — a branch whose diff changes a Python dependency manifest. No
 * carve-out, for the same reason as condition 5: the skip happens inside a job whose name and
 * conclusion are unchanged.
 */
const PYTHON_MANIFEST_REFUSAL =
  'branch diff changes a Python dependency manifest — the Python CI template runs lint, typecheck and test only ' +
  'when the tool is installed from those files, so they are part of the instrument grading this branch and the cure ' +
  'rule will not let a branch change them and grade itself (a version pin counts too); there is no carve-out for ' +
  'this case, a human ci-grant is the door';

/** Conclusions that do NOT make a completed job red. Inverted allowlist, the same shape (and for
 *  the same reason) as tools/lib/git.js's run-level rule: a denylist gets chased value by value,
 *  an allowlist closes the family once. `skipped` joins the run-level pair here because a job that
 *  never ran is not a job that failed. */
const NOT_RED_CONCLUSIONS = new Set(['success', 'cancelled', 'skipped']);

/** The suffix a step name carries when the dry run skips it because it writes outside the run (#474).
 *  The template names its publishing steps with it; D3 admits no other skipped step. */
const PUBLISH_STEP_MARKER = '[publish]';

/** The sentinel step a dry-run job instance runs and an ordinary one skips (#474). Its successful
 *  presence is the only thing that marks an instance as a dry run here. Must match the template's
 *  step name byte for byte. */
const DRY_RUN_STEP = 'Dry run — nothing is tagged, released or published';

/** The template steps every dry run skips on their own `if:` (#694), admitted by D3 by exact name.
 *  The retry step runs only on the hourly retry run (`RETRY_RUN`, a schedule); the heavy-lane start needs
 *  a tag, and a dry run hands none on. tools/lib/release-auto-template.test.js pins these names and
 *  conditions against the template, and fails on a new conditional step nobody has classified. */
const DRY_RUN_CONDITIONAL_STEPS = Object.freeze([
  'Retry a refused cut once the CLI moved (#547)',
  'Start the heavy lane at the new candidate',
]);

function isPublishStepName(name) {
  return typeof name === 'string' && name.trimEnd().endsWith(PUBLISH_STEP_MARKER);
}

/** A step D3 lets a dry run skip: a publishing step, or one every dry run skips by construction. */
function dryRunMaySkip(name) {
  return isPublishStepName(name) || DRY_RUN_CONDITIONAL_STEPS.includes(name);
}

/** A step the job's own definition ran, as against the runner's bookkeeping, which GitHub reports as
 *  `success` even when every step of the job was skipped. */
function ranOwnStep(s) {
  return !!s && s.conclusion === 'success' && s.name !== 'Set up job' && s.name !== 'Complete job'
    && !String(s.name).startsWith('Post ');
}

/** A job instance is a dry run iff its sentinel step concluded `success`. A skipped sentinel is an
 *  ordinary run (the template's `if:` was false), never a dry one. */
function isDryRunSteps(steps) {
  return Array.isArray(steps) && steps.some((s) => s && s.name === DRY_RUN_STEP && s.conclusion === 'success');
}

/** A step "ran" on trunk iff it reached a terminal conclusion that is not `skipped`/`cancelled`.
 *  Steps after the failing one are skipped by GitHub, and a skipped step constrains nothing. */
function stepRan(s) {
  return !!s && s.status === 'completed' && s.conclusion !== 'skipped' && s.conclusion !== 'cancelled';
}

/** Milliseconds between two ISO timestamps, or null when either is missing/unparseable. Never 0-by
 *  default: an unmeasurable duration must reach the caller as null so it can fail closed, not as a
 *  zero that would silently satisfy a `>= 0` comparison. */
function durationMs(startedAt, completedAt) {
  if (!startedAt || !completedAt) return null;
  const a = Date.parse(startedAt);
  const b = Date.parse(completedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const d = b - a;
  return Number.isFinite(d) ? d : null;
}

/** A duration is usable for the 4c comparison only if it is a finite, strictly positive number.
 *  `0` is not "instant", it is "not measured" — a job GitHub reports with equal start and end
 *  timestamps tells us nothing, and admitting it would let a fast-exit satisfy the floor. */
function usableMs(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * Shapes the raw `gh run view --json jobs` rows the caller read into the `jobEvidence` structure
 * `workflowCarveOut` consumes — PURE, so the red-job selection rule is unit-testable rather than
 * buried in tools/colab's I/O.
 *
 * `redRunJobs` — every job of every NOT-GREEN workflow run at trunk's red sha, concatenated. The
 * caller must pass jobs from ALL such runs, not just one: a sha can carry several workflow runs,
 * and building the red set from one picked row could miss a second failing workflow and admit a
 * carve-out while a job is still red.
 *
 * `branchRunJobs` — every job of EVERY run at the branch's own head, concatenated (#297). Not just
 * the one green row the evidence read picked: once 2b applies to every cure, a red job living in a
 * sibling workflow would otherwise read as "absent on the branch" and refuse a genuine cure.
 *
 * Each row may carry `workflowName` (the caller tags it from the run it came from) and `workflowId`
 * (the workflow FILE's id, when the read has one); both are carried through on both sides so jobs are
 * matched per workflow, never by bare name across workflows. #804: `workflowName` is the run's TITLE —
 * a `run-name:` may put the ref in it — so `workflowId` is the identity whenever it is known.
 *
 * Returns `null` — meaning "unmeasurable", which every consumer below fails closed on — when
 * either input is not an array, or when ANY trunk job at the red sha has not COMPLETED. A
 * half-finished red run cannot be adjudicated: a job still in flight may yet become the red one
 * the branch would have to prove it repaired.
 */
function shapeJobEvidence({ redRunJobs, branchRunJobs, branchSha } = {}) {
  if (!Array.isArray(redRunJobs) || !Array.isArray(branchRunJobs)) return null;
  if (redRunJobs.some((j) => !j || j.status !== 'completed')) return null;

  const redJobs = redRunJobs
    .filter((j) => !NOT_RED_CONCLUSIONS.has(j.conclusion))
    .map((j) => ({
      name: j.name,
      workflowName: j.workflowName || '',
      workflowId: idOrNull(j.workflowId),
      conclusion: j.conclusion,
      durationMs: durationMs(j.startedAt, j.completedAt),
      ranSteps: Array.isArray(j.steps) ? j.steps.filter(stepRan).map((s) => s.name) : null,
      // #510 W5: the steps that went red on trunk — the ones a dispatch instance must show passing.
      failedSteps: Array.isArray(j.steps) ? j.steps.filter((s) => stepRan(s) && s.conclusion !== 'success').map((s) => s.name) : null,
    }));

  const branchJobs = branchRunJobs
    // #510 W2: a row at another sha is never evidence for this head — dropped when both shas are known.
    .filter((j) => !(branchSha && j && j.headSha && j.headSha !== branchSha))
    .map((j) => {
      const dryRun = !!j && isDryRunSteps(j.steps);
      const event = (j && j.event) || null;
      return {
        name: j && j.name,
        workflowName: (j && j.workflowName) || '',
        workflowId: j ? idOrNull(j.workflowId) : null,
        event,
        headSha: (j && j.headSha) || null,
        status: j && j.status,
        conclusion: j && j.conclusion,
        durationMs: j ? durationMs(j.startedAt, j.completedAt) : null,
        steps: j && Array.isArray(j.steps) ? j.steps.map((s) => ({ name: s && s.name, conclusion: s && s.conclusion })) : null,
        dryRun,
        dispatch: event === 'workflow_dispatch' && !dryRun,
      };
    });

  return { redJobs, branchJobs, branchSha: branchSha || null };
}

/** A workflow id as carried on a run row (#510 W1), or null — never `0`/`''` read as an id. */
function idOrNull(v) {
  return (typeof v === 'number' && Number.isFinite(v) && v > 0) || (typeof v === 'string' && v !== '') ? v : null;
}

/** How a job is named in a reason string: `workflow / job` when the workflow is known. */
function jobLabel(j) {
  return j.workflowName ? `${j.workflowName} / ${j.name}` : j.name;
}

/**
 * The workflow a row belongs to, as an identity (#804): the workflow FILE's id when the row carries
 * one, its name only when it does not. A run's `workflowName` is the RUN TITLE, not the workflow: a
 * workflow with `run-name: CI ${{ github.ref_name }}` gives the same job different titles on trunk and
 * on a branch, so a bare-name identity refuses a real cure. Forge commit-status rows carry no id, so
 * the name stays the fallback there. `null` when the row identifies neither — callers that group keep
 * such a row in its own group, never collapsed with another.
 */
function workflowKey(j) {
  const id = idOrNull(j && j.workflowId);
  if (id !== null) return `id\u0000${id}`;
  const name = j && j.workflowName;
  return name ? `name\u0000${name}` : null;
}

/**
 * True when `a` and `b` are the same workflow (#804). Both ids known → compare ids (the only test a
 * `run-name:` cannot defeat); otherwise compare names, exactly the old test. Never LOOSER than the
 * old name test: equal names with two DIFFERENT known ids is not a match, so a job in one workflow
 * still cannot stand in for the same-named job in another (#297).
 */
function sameWorkflow(a, b) {
  const ai = idOrNull(a && a.workflowId);
  const bi = idOrNull(b && b.workflowId);
  if (ai !== null && bi !== null) return String(ai) === String(bi);
  return ((a && a.workflowName) || '') === ((b && b.workflowName) || '');
}

/** The matching key: workflow AND job name (#297). A bare-name key over the union of every run at
 *  the branch head would let a passing `test` in one workflow stand in for a missing or failed
 *  `test` in another — fail-open. #804: the workflow half is `workflowKey` (id when known), so a
 *  run title that names the ref cannot split one workflow in two; a row with neither keys under
 *  `''` on both sides, as before. */
function jobKey(j) {
  const wf = workflowKey(j);
  return `${wf === null ? '' : wf}\u0000${j.name}`;
}

/**
 * Index the branch's jobs by `jobKey`. The same key legitimately appears more than once — the push
 * and the `pull_request` run of one workflow at one sha, or a cancelled attempt beside a green one.
 * The instance kept is a completed `success` one when any exists; `hasRed` records that ANY instance
 * completed with a red conclusion, and `hasPending` that any instance has not completed. Both refuse
 * in `redJobsProvenOnBranch`: a job that passed once and failed once at the same sha has not proven
 * anything, and one still in flight has not passed.
 */
function indexBranchJobs(branchJobs) {
  const idx = new Map();
  // A green ORDINARY instance outranks a green dispatch instance (#510), which outranks a green dry run
  // (#474): each rule set applies only when that instance is the sole evidence the branch has for the job.
  const rank = (x) => (x.status !== 'completed' || x.conclusion !== 'success' ? 0 : x.dryRun ? 1 : x.dispatch ? 2 : 3);
  for (const j of branchJobs) {
    if (!j || !j.name) continue;
    const k = jobKey(j);
    const prev = idx.get(k);
    const isRed = j.status === 'completed' && !NOT_RED_CONCLUSIONS.has(j.conclusion);
    const isPending = j.status !== 'completed';
    // #510: every instance completed `skipped` — the shape a trunk-only job leaves on a branch push.
    const isSkipped = j.status === 'completed' && j.conclusion === 'skipped';
    if (!prev) { idx.set(k, { job: j, hasRed: isRed, hasPending: isPending, allSkipped: isSkipped }); continue; }
    const better = rank(j) > rank(prev.job);
    idx.set(k, { job: better ? j : prev.job, hasRed: prev.hasRed || isRed, hasPending: prev.hasPending || isPending,
      allSkipped: prev.allSkipped && isSkipped });
  }
  return idx;
}

/**
 * The dry-run rules (#474), D1–D3 — see the module header. `red` is a trunk red job (with
 * `ranSteps`), `mine` the branch's dry-run instance of the same job (with `steps`). Returns a refusal
 * reason, or '' when the dry run is admissible evidence for this job.
 */
function dryRunEvidence(red, mine) {
  const label = jobLabel(red);
  if (!Array.isArray(red.ranSteps) || !Array.isArray(mine.steps)) {
    return `job \`${label}\` is proven only by a dry run, and its step lists could not be read — a dry run is admissible only step by step`;
  }
  const mySteps = new Map();
  for (const s of mine.steps) if (s && s.name) mySteps.set(s.name, s);
  for (const stepName of red.ranSteps) {
    const s = mySteps.get(stepName);
    if (!s) {
      return `step \`${stepName}\` RAN in job \`${label}\` on trunk and is absent from the branch's dry run — a dry run proves only the steps it executes`;
    }
    if (s.conclusion !== 'success') {
      return `step \`${stepName}\` RAN in job \`${label}\` on trunk and concluded \`${s.conclusion}\` in the branch's dry run — ` +
        'a dry run cannot cure a red in a step it does not execute (a red in a publishing step stays a ci-grant)';
    }
  }
  for (const s of mine.steps) {
    if (!s || s.conclusion === 'success') continue;
    if (s.conclusion === 'skipped' && dryRunMaySkip(s.name)) continue;
    return `step \`${s && s.name}\` concluded \`${s && s.conclusion}\` in the branch's dry run of job \`${label}\` and is not a publishing step ` +
      `(name ending \`${PUBLISH_STEP_MARKER}\`) or a step every dry run skips (${DRY_RUN_CONDITIONAL_STEPS.map((n) => `\`${n}\``).join(', ')}) — ` +
      'a dry run may skip only those';
  }
  return '';
}

/**
 * W1/W2 (#510) for any instance whose run was a `workflow_dispatch` — a #510 dispatch instance or a
 * #474 dry run. Returns a refusal reason, or ''.
 */
function dispatchRunIdentity(red, mine, branchSha) {
  const label = jobLabel(red);
  if (red.workflowId === null || red.workflowId === undefined || mine.workflowId === null || mine.workflowId === undefined) {
    return `job \`${label}\` is proven only by a workflow_dispatch run, and the workflow id of the red run or of that run could not be read — ` +
      'a dispatch run counts only as the SAME workflow file, and a display name is not proof of that';
  }
  if (String(red.workflowId) !== String(mine.workflowId)) {
    return `job \`${label}\` is proven only by a workflow_dispatch run of a DIFFERENT workflow (id ${mine.workflowId}, trunk's red run is ${red.workflowId}) — ` +
      'a workflow that shares the display name is not the workflow that is red';
  }
  if (!branchSha || !mine.headSha || mine.headSha !== branchSha) {
    return `job \`${label}\` is proven only by a workflow_dispatch run that is not at the branch's evidence head (\`${mine.headSha || '?'}\`) — ` +
      'evidence counts only at the head being shipped';
  }
  return '';
}

/**
 * The dispatch rules (#510) — W1, W2 and W5; see the module header. `red` is a trunk red job (with
 * `workflowId` and `failedSteps`), `mine` the branch's dispatch instance of the same job. Returns a
 * refusal reason, or '' when the dispatch run is admissible evidence for this job. W4 (job success, no
 * red or pending sibling) and W6 (the per-job key) are applied by `redJobsProvenOnBranch` before this.
 */
function dispatchEvidence(red, mine, branchSha) {
  const id = dispatchRunIdentity(red, mine, branchSha);
  if (id) return id;
  const label = jobLabel(red);
  if (!Array.isArray(red.failedSteps) || !Array.isArray(mine.steps)) {
    return `job \`${label}\` is proven only by a workflow_dispatch run, and the step lists could not be read — ` +
      'a dispatch run proves a cure only if the step that failed on trunk ran and passed in it';
  }
  const mySteps = new Map();
  for (const s of mine.steps) if (s && s.name) mySteps.set(s.name, s);
  for (const stepName of red.failedSteps) {
    const s = mySteps.get(stepName);
    if (!s) {
      return `step \`${stepName}\` failed in job \`${label}\` on trunk and is absent from the branch's workflow_dispatch run — ` +
        'a dispatch run proves only the steps it executes';
    }
    if (s.conclusion !== 'success') {
      return `step \`${stepName}\` failed in job \`${label}\` on trunk and concluded \`${s.conclusion}\` in the branch's workflow_dispatch run — ` +
        'a job that reports success with that step skipped has not run it';
    }
  }
  return '';
}

/**
 * Sub-test 4a (#321), and — since #297 — condition 2b of EVERY cure: every job RED on trunk exists
 * on the branch's runs at its own head, completed and successful.
 *
 * WHY HOISTED (#297). Condition 2 used to read a single run-level conclusion. That is weaker than
 * the rule's own claim — "the branch's tree provably turns trunk green" — because nothing checked
 * that the check trunk is red ON ran here and passed: a `paths:` filter, a matrix change, or a job
 * that simply no longer exists can leave a run green while the named check never ran. "The one
 * check that was failing must now pass" is the claim stated exactly. It is scoped to trunk's RED
 * set, so it never inherits a fold-every-check-run consumer's sensitivity to an advisory failure
 * that exists only on the branch: this certifies that the branch cures trunk's red, not that the
 * branch is spotless.
 *
 * Returns `{ok, reason, jobs, dryRunJobs, dispatchJobs}` — `jobs` is the list of red job names proven on
 * the branch, `dryRunJobs` the subset proven only by a dry run (#474), each having passed D1–D3, and
 * `dispatchJobs` the subset proven only by a workflow_dispatch run (#510), each having passed W1–W6.
 * Every unmeasurable input is a refusal, never a pass.
 */
function redJobsProvenOnBranch(jobEvidence) {
  if (!jobEvidence || typeof jobEvidence !== 'object') {
    return { ok: false, jobs: [], reason: 'the job-level evidence needed to judge it could not be measured (a failed read, or no run to read)' };
  }
  const { redJobs, branchJobs } = jobEvidence;
  if (!Array.isArray(redJobs) || redJobs.length === 0) {
    // An EMPTY red set is the dangerous shape, not a vacuous pass: trunk is red at run level, so
    // "I could not name a single red job" is an unmeasurable state. Every `.every()` below would
    // be trivially true over it.
    return { ok: false, jobs: [], reason: 'trunk is red but no red JOB could be named on its run — an unmeasurable red is never cured' };
  }
  if (!Array.isArray(branchJobs) || branchJobs.length === 0) {
    return { ok: false, jobs: [], reason: "the branch's own run reported no jobs to compare against" };
  }
  const idx = indexBranchJobs(branchJobs);
  const dryRunJobs = [];
  const dispatchJobs = [];

  // #804: the index is keyed by workflow IDENTITY (id when known, title otherwise), so a dispatch run of
  // a different workflow sharing the red job's TITLE now lands in its own entry. Before refusing an
  // unproven job, look for that instance anyway — W2's "DIFFERENT workflow" / "workflow id unreadable"
  // refusal diagnoses the operator's actual mistake (dispatched the wrong file) where "concluded
  // `skipped`" or "does not exist" would not.
  const foreignDispatch = (red) => (branchJobs || []).find((j) => j
    && j.event === 'workflow_dispatch' && j.name === red.name && (j.workflowName || '') === (red.workflowName || '')) || null;

  for (const red of redJobs) {
    if (!red || !red.name) {
      return { ok: false, jobs: [], reason: 'a job red on trunk has no name — it cannot be matched on the branch' };
    }
    const label = jobLabel(red);
    const entry = idx.get(jobKey(red));
    if (!entry) {
      const foreign = foreignDispatch(red);
      const why = foreign && dispatchRunIdentity(red, foreign, jobEvidence.branchSha);
      if (why) return { ok: false, jobs: [], reason: why };
      return { ok: false, jobs: [],
        reason: `job \`${label}\` is red on trunk and does not exist on the branch's run — a cure may not make the failing job disappear (deleted, renamed, or filtered away)` };
    }
    const mine = entry.job;
    if (mine.status !== 'completed' || entry.hasPending) {
      return { ok: false, jobs: [],
        reason: `job \`${label}\` is red on trunk and has not COMPLETED on the branch's run — a job still in flight has not passed` };
    }
    if (mine.conclusion !== 'success') {
      const foreign = foreignDispatch(red);
      const why = foreign && dispatchRunIdentity(red, foreign, jobEvidence.branchSha);
      if (why) return { ok: false, jobs: [], reason: why };
      return { ok: false, jobs: [],
        reason: `job \`${label}\` is red on trunk and concluded \`${mine.conclusion}\` on the branch's run — every red job must pass, not merely exist` };
    }
    if (entry.hasRed) {
      return { ok: false, jobs: [],
        reason: `job \`${label}\` is red on trunk and failed in another run at the branch's own head — a job that both passed and failed at one sha has proven nothing` };
    }
    if (mine.dryRun) {
      const why = (mine.event === 'workflow_dispatch' ? dispatchRunIdentity(red, mine, jobEvidence.branchSha) : '')
        || dryRunEvidence(red, mine);
      if (why) return { ok: false, jobs: [], reason: why };
      dryRunJobs.push(red.name);
    } else if (mine.dispatch) {
      const why = dispatchEvidence(red, mine, jobEvidence.branchSha);
      if (why) return { ok: false, jobs: [], reason: why };
      dispatchJobs.push(red.name);
    }
  }
  return { ok: true, jobs: redJobs.map((r) => r.name), ...(dryRunJobs.length ? { dryRunJobs } : {}),
    ...(dispatchJobs.length ? { dispatchJobs } : {}), reason: '' };
}

/**
 * The guarded carve-out through condition 4 (#321) — 4a (via `redJobsProvenOnBranch`), then 4b
 * (executed-step superset) and 4c (duration floor). See the module header for why each sub-test
 * exists and what the carve-out is honestly blind to.
 *
 * Returns `{ok, reason, jobs}` — on success `jobs` is `[{name, redMs, branchMs}]`, the audit
 * detail the caller folds into the `CI-Cure:` trailer and the `--dry --json` payload so a later
 * reader can tell WHICH door spent this red episode's single permitted exemption.
 */
function workflowCarveOut(jobEvidence) {
  const proven = redJobsProvenOnBranch(jobEvidence);
  if (!proven.ok) return { ok: false, jobs: [], reason: proven.reason };

  const idx = indexBranchJobs(jobEvidence.branchJobs);

  const jobs = [];
  for (const red of jobEvidence.redJobs) {
    const mine = idx.get(jobKey(red)).job; // present: redJobsProvenOnBranch above refused otherwise

    // 4b — executed-step superset.
    if (!Array.isArray(red.ranSteps)) {
      return { ok: false, jobs: [], reason: `the steps that ran in job \`${red.name}\` on trunk could not be read — an unmeasurable step list is never a cure` };
    }
    if (!Array.isArray(mine.steps)) {
      return { ok: false, jobs: [], reason: `the steps of job \`${red.name}\` on the branch's run could not be read — an unmeasurable step list is never a cure` };
    }
    const mySteps = new Map();
    for (const s of mine.steps) if (s && s.name) mySteps.set(s.name, s);
    for (const stepName of red.ranSteps) {
      const s = mySteps.get(stepName);
      if (!s) {
        return { ok: false, jobs: [],
          reason: `step \`${stepName}\` RAN in job \`${red.name}\` on trunk and is absent from the branch's run — a cure may not delete the steps the failure went through` };
      }
      if (s.conclusion !== 'success') {
        return { ok: false, jobs: [],
          reason: `step \`${stepName}\` RAN in job \`${red.name}\` on trunk and concluded \`${s.conclusion}\` on the branch — a step skipped away is not a step repaired` };
      }
    }

    // 4b leaves nothing to compare when the job ran no step on trunk, and GitHub reports a job whose
    // steps were all skipped as `success` (#694) — so the branch must show one step of its own that ran.
    if (!red.ranSteps.length && !mine.steps.some(ranOwnStep)) {
      return { ok: false, jobs: [],
        reason: `job \`${red.name}\` ran no step on trunk and no step of its own on the branch's run — a job whose steps were all skipped reports success without having run anything` };
    }

    // 4c — duration floor, relative to the failure it replaces.
    if (!usableMs(red.durationMs) || !usableMs(mine.durationMs)) {
      return { ok: false, jobs: [],
        reason: `job \`${red.name}\` has no usable wall-clock duration on one or both runs — the carve-out cannot tell a real run from a fast exit without it` };
    }
    if (mine.durationMs < red.durationMs) {
      return { ok: false, jobs: [],
        reason: `job \`${red.name}\` took ${mine.durationMs}ms on the branch but ${red.durationMs}ms to fail on trunk — too fast to have done the work the failure did. ` +
          '(If trunk went red by TIMEOUT or hang, that failure ran LONGER than any healthy run and this refusal is a known false one — take the ordinary ci-grant door, which is unaffected.)' };
    }

    jobs.push({ name: red.name, redMs: red.durationMs, branchMs: mine.durationMs });
  }

  return { ok: true, jobs, reason: '' };
}

/**
 * The step proof behind the #475/#476 manifest admissions — 4b without 4c, plus (for a pin) the
 * no-late-skip test. See the module header. Returns `{ok, reason}`; every unmeasurable input refuses.
 * Called only after `redJobsProvenOnBranch` passed, so every red job has a successful branch instance.
 */
function manifestStepProof(jobEvidence, { noLateSkip = false } = {}) {
  if (!jobEvidence || !Array.isArray(jobEvidence.redJobs) || !Array.isArray(jobEvidence.branchJobs)) {
    return { ok: false, reason: 'the job-level evidence could not be measured' };
  }
  const idx = indexBranchJobs(jobEvidence.branchJobs);
  for (const red of jobEvidence.redJobs) {
    // A dry-run instance (#474) is the job's branch evidence like any other — redJobsProvenOnBranch
    // already held it to D1–D3, which imply the superset below. See the late-skip note.
    const entry = idx.get(jobKey(red));
    if (!entry) return { ok: false, reason: `job \`${jobLabel(red)}\` is absent on the branch` };
    const mine = entry.job;
    if (!Array.isArray(red.ranSteps) || !red.ranSteps.length) {
      return { ok: false, reason: `the steps that ran in job \`${jobLabel(red)}\` on trunk could not be read` };
    }
    if (!Array.isArray(mine.steps)) {
      return { ok: false, reason: `the steps of job \`${jobLabel(red)}\` on the branch could not be read` };
    }
    let last = -1;
    for (const stepName of red.ranSteps) {
      const at = mine.steps.findIndex((s) => s && s.name === stepName);
      if (at === -1) {
        return { ok: false, reason: `step \`${stepName}\` ran in job \`${jobLabel(red)}\` on trunk and is absent on the branch` };
      }
      if (mine.steps[at].conclusion !== 'success') {
        return { ok: false,
          reason: `step \`${stepName}\` ran in job \`${jobLabel(red)}\` on trunk and concluded \`${mine.steps[at].conclusion}\` on the branch` };
      }
      if (at > last) last = at;
    }
    if (noLateSkip) {
      // A dry run (#474) skips the steps `dryRunMaySkip` names by design, and D3 already refused any
      // OTHER skip in it — so those, and only those, are not a dropped tool.
      const late = mine.steps.slice(last + 1)
        .find((s) => s && s.conclusion === 'skipped' && !(mine.dryRun && dryRunMaySkip(s.name)));
      if (late) {
        return { ok: false,
          reason: `step \`${late.name}\` in job \`${jobLabel(red)}\` comes after trunk's failure point and was skipped on the branch — ` +
            'trunk never reached it, so whether the pin dropped the tool it needs is unmeasurable' };
      }
    }
  }
  return { ok: true, reason: '' };
}

/**
 * Would a dry run on the branch supply the evidence 2b is missing (#474)? PURE. Returns the sorted
 * workflow names to dispatch, or `[]`. Non-empty only when EVERY red job is either already passing
 * on the branch (completed `success`, nothing red or pending beside it) or ABSENT from the branch's
 * runs in a workflow listed in `dryRunCapable` — and at least one is absent. A red job that is
 * present-but-failing, pending, or absent in a workflow without a dry-run mode means no dispatch
 * would help, so none is asked for. Whether the dry run, once it exists, passes D1–D3 is decided
 * then, not predicted now.
 */
function dryRunDispatchPlan(jobEvidence, dryRunCapable) {
  return cureDispatchPlan(jobEvidence, { dryRunCapable }).dryRun;
}

/**
 * Which dispatch(es) would supply the evidence 2b is missing — a #474 dry run, or a #510 plain
 * `workflow_dispatch` of a branch workflow whose red job a branch push skips. PURE. Returns
 * `{dryRun: [workflow names], dispatch: [workflow names]}`, both sorted; both empty unless EVERY red job
 * is either already passing on the branch, or missing in a way one of the two dispatches answers:
 *
 *   - ABSENT from the branch's runs in a workflow listed in `dryRunCapable` → a dry run (#474, unchanged);
 *   - ABSENT, or present only as `skipped` instances, in a workflow listed in `dispatchable` → a dispatch
 *     (#510), and only when `branchRuns` shows that workflow has a completed, successful NON-dispatch run
 *     at the head (gate d: it is branch CI, not a main-only workflow a dispatch could publish from) and NO
 *     `workflow_dispatch` run there yet, whatever its status (gate e: a dispatch already made either is
 *     still running, or ran and did not supply the job — dispatching again would not help).
 *
 * #804: a list entry is a workflow name (older callers, forge reads with no id) or `{name, workflowId}`;
 * a red job is matched to it by `sameWorkflow` — id when both sides carry one, name otherwise — so a
 * `run-name:` that makes the trunk title differ from the branch's cannot hide the capability. The
 * returned names are the ENTRY's names (the workflow's declared name), which is what the caller looks
 * the dispatchable file up by.
 *
 * A red job present-but-failing, pending, or missing in a workflow neither list names means no dispatch
 * would help, so none is asked for. Whether the run, once it exists, passes D1–D3 or W1–W6 is decided
 * then, not predicted now.
 */
/** Normalize one `dryRunCapable`/`dispatchable` entry: a bare name, or `{name, workflowId}`. */
function capabilityEntry(e) {
  if (typeof e === 'string' && e) return { name: e, workflowId: null };
  if (e && typeof e.name === 'string' && e.name) return { name: e.name, workflowId: idOrNull(e.workflowId) };
  return null;
}

/** The same-workflow test for a red job and a capability entry, whose own name is its `workflowName`. */
function capabilityMatches(j, cap) {
  return sameWorkflow(j, { workflowName: cap.name, workflowId: cap.workflowId });
}

function cureDispatchPlan(jobEvidence, { dryRunCapable, dispatchable, branchRuns } = {}) {
  const none = { dryRun: [], dispatch: [] };
  const asList = (x) => (x instanceof Set ? [...x] : Array.isArray(x) ? x : []);
  const capable = asList(dryRunCapable).map(capabilityEntry).filter(Boolean);
  const plain = asList(dispatchable).map(capabilityEntry).filter(Boolean);
  if ((!capable.length && !plain.length) || !jobEvidence || !Array.isArray(jobEvidence.redJobs) || !jobEvidence.redJobs.length) return none;
  const idx = indexBranchJobs(Array.isArray(jobEvidence.branchJobs) ? jobEvidence.branchJobs : []);
  const dry = new Set();
  // The name reported → the identity its branch runs are matched by (the red row's, #804).
  const disp = new Map();
  for (const red of jobEvidence.redJobs) {
    if (!red || !red.name) return none;
    const entry = idx.get(jobKey(red));
    const capDry = capable.find((c) => capabilityMatches(red, c));
    const capDisp = plain.find((c) => capabilityMatches(red, c));
    if (!entry && capDry) { dry.add(capDry.name); continue; }
    if ((!entry || entry.allSkipped) && capDisp) {
      disp.set(capDisp.name, { workflowName: red.workflowName, workflowId: red.workflowId });
      continue;
    }
    if (!entry) return none;
    const mine = entry.job;
    if (mine.status !== 'completed' || entry.hasPending || mine.conclusion !== 'success' || entry.hasRed) return none;
  }
  if (disp.size) {
    if (!Array.isArray(branchRuns)) return none;
    for (const wf of disp.values()) {
      const runs = branchRuns.filter((r) => r && sameWorkflow(r, wf));
      if (runs.some((r) => r.event === 'workflow_dispatch')) return none;
      if (!runs.some((r) => r.event !== 'workflow_dispatch' && r.status === 'completed' && r.conclusion === 'success')) return none;
    }
  }
  return { dryRun: [...dry].sort(), dispatch: [...disp.keys()].sort() };
}

/**
 * The prior exemption's red sha (#477), read off its merge commit's message: both trailers carry
 * `over-red <trunk>@<sha>` — `CI-Grant:` (#105) and `CI-Cure:` (#281) — and that sha is what the
 * prior exemption was measured against. Returns the hex string as written (usually short) or `null`
 * when no such trailer line is present. Only a line STARTING with one of the two prefixes counts,
 * the same anchoring `computeAntiStacking`'s `--grep` uses, so prose quoting a trailer cannot feed it.
 */
function priorRedShaFromMessage(message) {
  if (typeof message !== 'string') return null;
  for (const line of message.split('\n')) {
    const m = /^CI-(?:Grant|Cure):.*\bover-red \S*@([0-9a-f]{7,40})\b/.exec(line.trim());
    if (m) return m[1];
  }
  return null;
}

/**
 * The red-job SET at one trunk sha (#477), from the raw job rows of every not-green run there —
 * the same selection `shapeJobEvidence` makes (an incomplete job → `null`, unmeasurable), reduced
 * to `{name, workflowName[, workflowId]}` identities. #804: `workflowId` rides along when the row
 * carries one (the identity the comparison uses); it stays absent on a read with no id (forge rows).
 */
function redJobSet(redRunJobs) {
  const shaped = shapeJobEvidence({ redRunJobs, branchRunJobs: [] });
  if (!shaped) return null;
  return shaped.redJobs.map((j) => ({ name: j.name, workflowName: j.workflowName,
    ...(j.workflowId !== null ? { workflowId: j.workflowId } : {}) }));
}

/** Run conclusions that executed nothing — a run of a workflow carrying only these never finished. */
const NEUTRAL_RUN_CONCLUSIONS = new Set(['cancelled', 'skipped']);

/**
 * #730 — the runs at one trunk sha that make it red by being cancelled with their one keyed re-run
 * already spent (#628 asks for exactly one re-run): a NAMED, completed, `cancelled` run whose
 * `attempt` is greater than 1, in a workflow with no other run at the sha that ran (anything but
 * `cancelled`/`skipped` — such a run supersedes it, #92). An unknown `attempt` is not a spent one:
 * the re-run is still the next step, so the run stays out. PURE; `runs` are run rows (repo-owned).
 */
function spentCancelledRuns(runs) {
  if (!Array.isArray(runs)) return [];
  // #804: "no other run of this workflow ran" groups by the workflow identity, not the run title.
  const ran = new Set(runs.filter((r) => r && workflowKey(r) !== null && !NEUTRAL_RUN_CONCLUSIONS.has(r.conclusion)).map(workflowKey));
  return runs.filter((r) => r && workflowKey(r) !== null && r.status === 'completed' && r.conclusion === 'cancelled'
    && Number(r.attempt) > 1 && !ran.has(workflowKey(r)));
}

/**
 * #730 — the red-job set the REVIEWER grant reads (mint and ship), never the cure rule's: the cure
 * path's `redJobSet` over the failed runs, plus every job of a spent cancelled run
 * (`spentCancelledRuns`) that did not pass or skip. Those carry `spentCancelled: true`, which makes the
 * grant prove each such cure on the branch's own run of the same workflow and job
 * (ci-grant.js `spentCancelledCuresProven`) — a cancelled check verified nothing on either side, so
 * the branch's run must have.
 *
 * `failedRunJobs` / `cancelledRunJobs` are the raw job rows (tagged `workflowName` and, when the read
 * has one, `workflowId`) of each kind of run; `skippedWorkflows` (#689, optional) the workflows still
 * judged `skipped` at the sha — a name, or `{name, workflowId}` so the entry keeps the identity (#804).
 * `null` when either is not an array or any job is unfinished (unmeasurable), and when both sets
 * are empty — the same "nothing red could be named" answer the cure path gives. PURE.
 */
function reviewerRedJobSet({ failedRunJobs, cancelledRunJobs, skippedWorkflows } = {}) {
  if (!Array.isArray(failedRunJobs) || !Array.isArray(cancelledRunJobs)) return null;
  if (skippedWorkflows !== undefined && !Array.isArray(skippedWorkflows)) return null;
  const failed = failedRunJobs.length ? redJobSet(failedRunJobs) : [];
  if (failed === null) return null;
  if (cancelledRunJobs.some((j) => !j || j.status !== 'completed')) return null;
  const out = [...failed];
  const seen = new Set(out.map(jobKey));
  const idOf = (j) => idOrNull(j && j.workflowId);
  for (const j of cancelledRunJobs) {
    if (j.conclusion === 'success' || j.conclusion === 'skipped') continue;
    const id = idOf(j);
    const red = { name: j.name, workflowName: j.workflowName || '', ...(id !== null ? { workflowId: id } : {}), spentCancelled: true };
    if (seen.has(jobKey(red))) continue;
    seen.add(jobKey(red));
    out.push(red);
  }
  // #689 — a workflow whose run at the sha concluded `skipped` and still decides the verdict (#688
  // sets aside only one that a verifying run can stand in for) has no failed job to name. It is red at
  // WORKFLOW level: the entry is named by the workflow, marked `skippedWorkflow`, and proven on the
  // branch by its own `success` run of the same workflow (ci-grant.js `spentCancelledCuresProven`).
  const seenWf = new Set();
  for (const e of skippedWorkflows || []) {
    const name = typeof e === 'string' ? e : (e && typeof e.name === 'string' ? e.name : '');
    if (!name) continue;
    const entry = { name, workflowName: name, workflowLevel: true, skippedWorkflow: true };
    const id = typeof e === 'object' && e ? idOf(e) : null;
    if (id !== null) entry.workflowId = id;
    const k = workflowKey(entry);
    if (seenWf.has(k)) continue;
    seenWf.add(k);
    out.push(entry);
  }
  return out.length ? out : null;
}

/**
 * Progress past condition 3 (#477) — PURE. `prior` is the red-job set at the red sha the most recent
 * exemption on this continuous red was measured against; `current` the red-job set at trunk's red
 * sha now (the `redJobs` of `shapeJobEvidence`). Jobs are compared by `jobKey` — workflow AND name,
 * the same identity 2b matches on.
 *
 * ok only when `current` is a STRICT subset of `prior`: every job red now was already red then, and
 * at least one job red then is not red now. An equal set is no progress (the prior exemption fixed
 * nothing that stayed fixed); a job red now that was not red then is a NEW failure and refuses even
 * if another job was repaired — admitting it would let a chain of cures trade one red for another
 * forever. Either set unmeasured (`null`, non-array) or empty refuses: an empty `prior` cannot have
 * been the basis of an exemption, and an empty `current` on a red trunk is unmeasurable (same
 * posture as 2b).
 */
function redSetShrank(prior, current) {
  if (!Array.isArray(prior) || !Array.isArray(current)) {
    return { ok: false, reason: 'the red-job set at the prior exemption\'s red sha could not be measured' };
  }
  if (!prior.length || !current.length) {
    return { ok: false, reason: 'a red-job set to compare was empty — an unmeasurable red set is never progress' };
  }
  const before = new Map(prior.map((j) => [jobKey(j), j]));
  const now = new Map(current.map((j) => [jobKey(j), j]));
  const added = [...now.keys()].filter((k) => !before.has(k)).map((k) => jobLabel(now.get(k)));
  const healed = [...before.keys()].filter((k) => !now.has(k)).map((k) => jobLabel(before.get(k)));
  const still = [...now.values()].map(jobLabel);
  if (added.length) {
    return { ok: false, added, healed, still,
      reason: `trunk's red set did not shrink: ${added.map((n) => `\`${n}\``).join(', ')} is red now and was not at the prior exemption's red sha — a new failure is not progress` };
  }
  if (!healed.length) {
    return { ok: false, added, healed, still,
      reason: `trunk's red set is unchanged since the prior exemption (${still.map((n) => `\`${n}\``).join(', ')}) — no progress` };
  }
  return { ok: true, added, healed, still,
    reason: `trunk's red set shrank since the prior exemption: ${healed.map((n) => `\`${n}\``).join(', ')} healed, ` +
      `${still.map((n) => `\`${n}\``).join(', ')} still red` };
}

/**
 * Condition 3 as `cureVerdict` applies it (#477): the caller's `stacking` verdict, widened ONLY on
 * its stacked refusal (`stacking.stacked`, set by ci-grant.js's stackingVerdict) and only by
 * measured progress. Returns `{ok, reason, progress}` — `progress` is the `redSetShrank` result
 * whenever it was consulted, so the success path can carry it into the trailer.
 */
function stackingWithProgress(stacking, priorRedJobs, jobEvidence) {
  if (stacking && stacking.ok) return { ok: true, reason: '', progress: null };
  const base = (stacking && stacking.reason) || 'anti-stacking verdict unavailable';
  if (!stacking || !stacking.stacked) return { ok: false, reason: base, progress: null };
  const current = jobEvidence && Array.isArray(jobEvidence.redJobs) ? jobEvidence.redJobs : null;
  const progress = redSetShrank(priorRedJobs, current);
  if (!progress.ok) {
    return { ok: false, progress, reason: `${base} The progress admission (#477) does not admit it either: ${progress.reason}` };
  }
  return { ok: true, reason: '', progress };
}

/**
 * The cure verdict for one branch's attempt to ship into a red trunk.
 *
 * `containsRedSha` — bool, whether the branch's tree contains the red trunk sha as an ancestor
 * (the caller's `git merge-base --is-ancestor <redSha> <branch>`, translated to a bool — never
 * re-derived here, this module does not touch git).
 * `null` (#589) means the caller could NOT measure it — the ref did not resolve, or git failed —
 * and refuses with `containmentReason` ("could not resolve …"), never as "does not contain".
 *
 * `evidence` — `{ok, sha}` for a completed, successful CI run measured on the branch's CURRENT
 * head, or `null` when the caller's own read of it FAILED. Passing `evidence: null` means "the
 * read failed", never "no evidence" — same fail-closed posture ci-grant.js's evaluateIssue
 * takes on a failed record read.
 *
 * `redSha` — carried through only for the success/failure detail strings, never compared here
 * (the caller already used it to compute `containsRedSha` and `evidence`).
 *
 * `stacking` — `{ok, reason}`, the caller's `ciGrant.stackingVerdict(...)` result, reused
 * verbatim (condition 3) — this module never recomputes it. Its stacked refusal carries
 * `stacked: true`; only that refusal can be lifted, by progress (#477).
 *
 * `priorRedJobs` (#477) — `redJobSet(...)` at the red sha the prior exemption named in its trailer,
 * or `null` when unmeasured. Consulted only on a stacked refusal; compared with `jobEvidence.redJobs`.
 *
 * `workflowsTouched` — bool, whether the branch's diff against trunk touches any path under
 * `.github/workflows/` (condition 4 — tools/lib/cure-diff.js, `--no-renames`). `null` means the
 * diff could not be measured, and refuses.
 *
 * `manifestScriptsTouched` — bool, whether the diff changes the `scripts` block of any
 * `package.json` (condition 5, #297 — tools/lib/cure-diff.js). `null`/`undefined` = unmeasured,
 * which refuses: a caller that did not measure it has not shown the instrument is intact.
 * `manifestPaths` — the manifests whose scripts changed, named in the refusal.
 *
 * `manifestScriptsAddOnly` (#475) — cure-diff's classifier: `[{path, added}]` when every touched
 * manifest's scripts change is add-only, anything else (null/undefined) when not. Only consulted when
 * `manifestScriptsTouched` is true; a caller that does not pass it gets the pre-#475 refusal.
 *
 * `pythonManifestTouched` — bool, whether the diff changes a Python dependency manifest the Python
 * template installs from (condition 6, #377). `null`/`undefined` = unmeasured, which refuses.
 * `pythonManifestPaths` — those files, named in the refusal.
 *
 * `pythonPinOnly` (#476) — cure-diff's classifier: `[{path, pins}]` when every touched Python
 * manifest changed only version specifiers. Same posture as `manifestScriptsAddOnly`.
 *
 * `dispatchable` / `branchRuns` (#510) — the branch workflows a plain workflow_dispatch can run (by
 * name), and the run-level rows at the branch head (`{workflowName, workflowId, event, status,
 * conclusion}`). Read only on a 2b refusal, by `cureDispatchPlan`, to set `dispatchWanted`; a caller that
 * passes neither gets the pre-#510 refusal unchanged. A cure proven by a dispatch instance returns
 * `dispatch: {jobs}`, the same way a dry-run-proven one returns `dryRun`.
 *
 * `jobEvidence` — `shapeJobEvidence(...)`'s output, or `null`. Read on EVERY cure since #297 —
 * condition 2b (`redJobsProvenOnBranch`) — and again by the #321 carve-out when workflows were
 * touched. `null`, an empty `redJobs`, an empty `branchJobs`, an unreadable step list and an
 * unusable duration ALL refuse — evidence widens a door, the absence of it never does. The caller
 * measures it only once containment and 2a have passed, so an ordinary green-trunk ship still pays
 * no job-level `gh` calls.
 *
 * Order of checks: cheapest/most-fundamental first, each with a distinct actionable reason —
 * identical posture to ci-grant.js's evaluateIssue: containment → 2a (run green) → 2b (the red jobs
 * pass here) → anti-stacking → diff measurable → condition 5 (manifest scripts) → condition 6 (Python
 * manifests) → condition 4 with its carve-out. Conditions 5 and 6 sit BEFORE the workflow block, not after it: that block RETURNS
 * `ok: true` when the carve-out admits, so a check placed after it would never be reached by a
 * branch touching both — exactly the "two instrument paths, two doors" composition #321 asked for.
 *
 * Returns `{ok, reason}`; on success also `provenJobs` (the red job names 2b proved, additive,
 * #297), `admitted` (#475/#476 — `{scripts: [{path, added}], pins: [{path, pins}]}`, present only
 * when a manifest admission was used), `progress` (#477 — `{healed, still}`, present only when condition 3
 * was passed by progress past a prior exemption) and — ONLY on a cure that went through the carve-out —
 * `carveOut: {jobs}`. The ordinary
 * cure's reason text is unchanged, which is what lets the caller answer "which door was this?" by
 * the presence of `carveOut` rather than by re-deriving it.
 */
function cureVerdict({ containsRedSha, evidence, redSha, stacking, workflowsTouched, jobEvidence,
  manifestScriptsTouched, manifestPaths, manifestScriptsAddOnly, pythonManifestTouched, pythonManifestPaths,
  pythonPinOnly, dryRunCapable, dispatchable, branchRuns, priorRedJobs, containmentReason }) {
  // #589: `null` = containment could not be MEASURED (an unresolvable ref, a failed git read) — a
  // different fact from "not an ancestor", whose remedy (rebase onto the red) would be wrong advice.
  if (containsRedSha === null) {
    return { ok: false,
      reason: `${containmentReason || `could not resolve the branch or trunk's red head \`${redSha}\``} — ` +
        'containment was not measured, so this cannot prove a cure (an unmeasured read is never a cure)' };
  }
  if (!containsRedSha) {
    return { ok: false,
      reason: `branch does not contain trunk's current red head \`${redSha}\` as an ancestor — ` +
        'it cannot prove it cures this red without rebasing onto trunk first (this pays a fresh CI round, by design). ' +
        'Only if this branch IS the patch: a bystander does not rebase onto the red, it waits for green trunk (#353)' };
  }
  if (!evidence) {
    return { ok: false,
      reason: 'branch\'s own CI run could not be measured (a failed read) — a failed evidence read is never a cure' };
  }
  if (!evidence.ok) {
    return { ok: false,
      reason: 'branch has no completed, successful CI run at its own current head — the cure rule requires ' +
        'MEASURED evidence, never asserted, same bar a human ci-grant holds. Where the repo\'s workflows fire only on ' +
        'trunk push / pull_request, a PR is the only way to get that run — open one ONLY for the branch carrying the fix; ' +
        'a bystander\'s PR runs against a merge ref that includes the red trunk, so it waits for green instead (#353)' };
  }
  const proven = redJobsProvenOnBranch(jobEvidence);
  const cond3 = stackingWithProgress(stacking, priorRedJobs, jobEvidence);
  if (!proven.ok) {
    const out = { ok: false,
      reason: `branch's run is green, but the check trunk is red on is not proven here: ${proven.reason} — ` +
        'a cure must pass the named failing job(s), not merely produce a green run (#297)' };
    // #474: say which dry run would supply the missing evidence — only when every LATER condition
    // already holds, so a dispatch is never asked for on a branch that would refuse anyway.
    // #510: and which plain workflow_dispatch would supply a job a branch push skipped.
    const plan = cureDispatchPlan(jobEvidence, { dryRunCapable, dispatchable, branchRuns });
    // An admissible manifest change (#475/#476) does not suppress the ask: the admission is judged on
    // the dry run's steps once it exists, exactly like any other branch instance.
    const scriptsOk = manifestScriptsTouched === false
      || (manifestScriptsTouched === true && Array.isArray(manifestScriptsAddOnly) && manifestScriptsAddOnly.length > 0);
    const pythonOk = pythonManifestTouched === false
      || (pythonManifestTouched === true && Array.isArray(pythonPinOnly) && pythonPinOnly.length > 0);
    if (cond3.ok && scriptsOk && pythonOk && typeof workflowsTouched === 'boolean') {
      if (plan.dryRun.length) out.dryRunWanted = plan.dryRun;
      if (plan.dispatch.length) out.dispatchWanted = plan.dispatch;
    }
    return out;
  }
  const dry = proven.dryRunJobs && proven.dryRunJobs.length ? { jobs: proven.dryRunJobs } : null;
  const disp = proven.dispatchJobs && proven.dispatchJobs.length ? { jobs: proven.dispatchJobs } : null;
  const drySuffix = (dry ? ` — the main-only job(s) ${dry.jobs.map((n) => `\`${n}\``).join(', ')} proven by a dry run on the branch (#474)` : '')
    + (disp ? ` — the trunk-only job(s) ${disp.jobs.map((n) => `\`${n}\``).join(', ')} proven by a workflow_dispatch run at the branch head (#510)` : '');
  if (!cond3.ok) {
    return { ok: false, reason: cond3.reason };
  }
  const prog = cond3.progress ? { progress: { healed: cond3.progress.healed, still: cond3.progress.still } } : {};
  const progSuffix = cond3.progress ? `; past a prior exemption on this red because ${cond3.progress.reason} (#477)` : '';
  if (typeof workflowsTouched !== 'boolean' || typeof manifestScriptsTouched !== 'boolean'
    || typeof pythonManifestTouched !== 'boolean') {
    return { ok: false,
      reason: 'branch diff could not be measured (which CI files and manifests it touches) — an unmeasured diff is never a cure' };
  }
  const admitted = {};
  if (manifestScriptsTouched) {
    const named = Array.isArray(manifestPaths) && manifestPaths.length ? manifestPaths.join(', ') : 'package.json';
    if (!Array.isArray(manifestScriptsAddOnly) || !manifestScriptsAddOnly.length) {
      return { ok: false, reason: `${MANIFEST_SCRIPTS_REFUSAL} (changed: ${named}; not add-only — a script removed, renamed, ` +
        'changed, or a lifecycle hook added)' };
    }
    const proof = manifestStepProof(jobEvidence);
    if (!proof.ok) {
      return { ok: false, reason: `${MANIFEST_SCRIPTS_REFUSAL} (changed: ${named}). The add-only admission (#475) does not ` +
        `admit it either: ${proof.reason}` };
    }
    admitted.scripts = manifestScriptsAddOnly;
  }
  if (pythonManifestTouched) {
    const named = Array.isArray(pythonManifestPaths) && pythonManifestPaths.length
      ? pythonManifestPaths.join(', ') : 'a Python dependency manifest';
    if (!Array.isArray(pythonPinOnly) || !pythonPinOnly.length) {
      return { ok: false, reason: `${PYTHON_MANIFEST_REFUSAL} (changed: ${named}; not pin-only — a requirement, extra, ` +
        'marker, include or option changed, or the file is setup.py/setup.cfg)' };
    }
    const proof = manifestStepProof(jobEvidence, { noLateSkip: true });
    if (!proof.ok) {
      return { ok: false, reason: `${PYTHON_MANIFEST_REFUSAL} (changed: ${named}). The pin-only admission (#476) does not ` +
        `admit it either: ${proof.reason}` };
    }
    admitted.pins = pythonPinOnly;
  }
  const via = admittedText(admitted);
  if (workflowsTouched) {
    const carve = workflowCarveOut(jobEvidence);
    if (!carve.ok) {
      return { ok: false, reason: `${WORKFLOW_REFUSAL}. The #321 carve-out does not admit it either: ${carve.reason}` };
    }
    const detail = carve.jobs.map((j) => `\`${j.name}\` (${j.redMs}ms red on trunk, ${j.branchMs}ms passing here)`).join(', ');
    return { ok: true, provenJobs: proven.jobs, carveOut: { jobs: carve.jobs }, ...(dry ? { dryRun: dry } : {}), ...(disp ? { dispatch: disp } : {}),
      ...(via ? { admitted } : {}), ...prog,
      reason: `branch contains red \`${redSha}\` as an ancestor AND is green at its own current head (\`${evidence.sha}\`) — proven cure, ` +
        `admitted through the #321 workflow carve-out: every job red on trunk ran to success here with every step it took on trunk — ${detail}${drySuffix}${via}${progSuffix}` };
  }
  return { ok: true, provenJobs: proven.jobs, ...(dry ? { dryRun: dry } : {}), ...(disp ? { dispatch: disp } : {}),
    ...(via ? { admitted } : {}), ...prog,
    reason: `branch contains red \`${redSha}\` as an ancestor AND is green at its own current head (\`${evidence.sha}\`) — proven cure${drySuffix}${via}${progSuffix}` };
}

/** The reason-text suffix naming which manifest admission(s) a cure used (#475/#476), or ''. */
function admittedText(admitted) {
  const parts = [];
  if (admitted.scripts) {
    parts.push(`add-only package.json scripts (${admitted.scripts.map((a) => `${a.path}: ${a.added.join(',')}`).join('; ')})`);
  }
  if (admitted.pins) {
    parts.push(`pin-only Python requirements (${admitted.pins.map((a) => `${a.path}: ${a.pins.join(',')}`).join('; ')})`);
  }
  return parts.length ? `; manifest change admitted as ${parts.join(' and ')}, every step trunk ran passing here` : '';
}

module.exports = { cureVerdict, redJobsProvenOnBranch, workflowCarveOut, manifestStepProof, shapeJobEvidence, dryRunDispatchPlan,
  cureDispatchPlan, dispatchEvidence, workflowKey, sameWorkflow,
  priorRedShaFromMessage, redJobSet, redSetShrank, spentCancelledRuns, reviewerRedJobSet,
  WORKFLOW_REFUSAL, MANIFEST_SCRIPTS_REFUSAL, PYTHON_MANIFEST_REFUSAL, PUBLISH_STEP_MARKER, DRY_RUN_STEP, DRY_RUN_CONDITIONAL_STEPS };
