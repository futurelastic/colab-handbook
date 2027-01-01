# The CI gate — how `colab` reads a branch's CI

The mechanics behind invariants 2 and 3 of the CI contract
([CONVENTIONS.md §7](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607)): how `colab ship`
reads a branch's own run, when a documentation-only change skips the wait, how a batch lands, and
how it reads CI on a Forgejo remote.
Moved verbatim from CONVENTIONS.md §4 by #635; each section keeps its heading there as a stub.
What lives in this directory, and why: [README](README.md).

## Trunk CI — by commit, not by recency

The rule: [CONVENTIONS.md §4](../../CONVENTIONS.md#4-branches-and-commits), and invariants 1–2 of [the CI contract](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607).

- **[Hard — gate: colab ship refuses unless trunk CI green]** **Before merging to trunk, check that trunk's last CI run is green — and that it ran at
  all.** **Ask by commit, not by recency
  (#92):**
  The right question: has EVERY run at this branch's current head sha completed, and did
  one of them succeed? `colab ship` asks it that way. Both halves are load-bearing: a
  sibling that is merely still in progress has not passed either (#307), so a fast
  workflow finishing green must never answer for a slow one that has not run yet.
  Only runs of workflows the repo owns count (#451): a run with `event: dynamic`
  (Dependabot Updates and GitHub's other dynamic workflows) never executes the sha, so it is
  dropped before the verdict and named in its detail; if nothing is left, the sha reads `none`.
  Only runs that **verify the code** count (#503): those triggered by a push or pull request.
  A run that comes *after* the verdict and acts on it — a `workflow_run` release such as
  `release-auto.yml`, its scheduled finalize, a dispatch, a deploy — is set aside and named the
  same way. Its failure belongs to the release lane, so it never turns trunk red for ship and
  ship never waits for it ([why](../../docs/adr/539-schema-checks-and-gates-rationale.md)) — except a
  dispatch of the push- or PR-triggered CI workflow with no push run at the sha (#567: a lost push
  event). A push trigger counts only when its `branches` / `branches-ignore` filter matches the
  branch being read (#769): a post-CI upload lane that keeps `push: branches: ['**', '!main']` only to
  validate itself on feature branches never fires on trunk, so a dispatch of it stays set aside.
  `ship-gate-workflows:` / `ship-ignore-workflows:` override the set by workflow name ([schema](../../project.schema.md#ship-gate-workflows-ship-ignore-workflows--optional)).
  `release-only-checks:` does **not** (#736): a red on a release-only check is red here, for
  `trunk-ci` and the release cut alike; only ship's per-branch release-only door reads that key
  ([red-trunk.md](red-trunk.md#release-only-checks--a-red-only-a-release-reads-736)).
  A trunk sha whose tree has **no workflow file at all** (#482) — a freshly adopted repo whose
  adoption branch is what adds CI — can never draw a run, so nothing there can be red: its
  `none` gets the *Branch CI* treatment for a run that cannot arrive, and the candidate's own
  run at its remote head decides (green passes; red, in flight or absent still refuses). A
  **docs-only** candidate (#606's measurement, secret check included) needs no run at all on
  such a trunk (#711): it can never draw one, and #606 already says it is not required, so
  the row passes naming both. A trunk that has workflows but no run at its sha is a real gap
  and still refuses.
  Each workflow is then judged by its **newest** run at the sha (#461): an earlier attempt of
  the *same* workflow that a later one superseded is set aside and named in the detail, so
  skipped `workflow_run` attempts no longer hold the sha red. A newer run decides in both
  directions — a newer failure vetoes an older success, a newer run still in flight blocks
  (#307) — except that a `cancelled` run never supersedes, because it ran nothing (#92). Runs of
  *different* workflows are never reduced: a failing one beside a passing one is still not
  green, and a workflow whose **only** run was cancelled verified nothing, so it blocks green (#628).
  A workflow whose runs at the sha were **all `skipped`** ran nothing, so it does not decide the sha
  once a run that can verify the code is there (#688): beside a green CI the sha is green and the detail
  names the workflow, beside a failure it reads that failure, and beside a run in flight it is pending. This is
  why a job gated behind a repository variable cannot close trunk while the variable is unset. It
  still reads not green when only skipped workflows ran (nothing verified the code), when the workflow also has
  a `cancelled` attempt at the sha, and when `ship-gate-workflows` is declared, since that list names what must
  run. A docs-only tip where only skipped workflows ran is read like `none` (#606, below).
  `colab trunk-ci` prints that verdict for trunk's head, read-only and from the same function
  (#463); a skill that needs it calls the verb instead of restating the rule as a `gh run
  list` filter ([why](../../docs/adr/539-schema-checks-and-gates-rationale.md)).
  **Waiting for that verdict is `colab ci-wait`, never a loop (#495).** It backs off
  (30 s → 60 s → 120 s, then 120 s — the step is capped whatever the deadline, so a finished run is
  seen within a step even on a slow repo, #831; the deadline is the repo's own CI wait bound, measured
  from its history, `colab ci-profile`, #559; guard-skipped trunk runs are not samples, and the trunk
  bound never falls below the branch bound, #706), sends conditional requests so an unchanged read is
  free, and ends with its own exit code on a rate limit or an unreadable state instead of
  retrying. `colab trunk-ci` itself costs one runs read (plus one check-runs read on green) and
  caches its verdict per trunk sha for 45 s in the repo's git dir, shared by every session on
  that checkout. Why: [ADR 539](../../docs/adr/539-branches-and-commits-rationale.md).
  That is the half of the question about what is merged **into**; the branch's own run
  is the other half — see *Branch CI*, below.
- **That resolves a FALSE red — a real one has two different doors, one of them
  human-only (#105), one machine-checkable (#281).** A **genuinely** red trunk (the sha
  really failed) is a true deadlock when the candidate branch's entire content IS the
  fix — see *Red-trunk exemption* and *Cure rule* below.

## Branch CI — the candidate's own run, read as a class (#314)

The rule: [CONVENTIONS.md, *Branch CI — the candidate's own run, read as a class (#314)*](../../CONVENTIONS.md#branch-ci--the-candidates-own-run-read-as-a-class-314).

Trunk CI answers *"is the thing I am merging into healthy?"*. It says nothing about the
thing being merged, and both gate a merge. A local quality gate does not answer for the
branch's CI either: local and runner disagree for ordinary reasons — a different OS, a
browser the runner has to boot, a toolchain pin the local machine already satisfies. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).

**One cause of that disagreement is closed before the push, not read after it (#403).** A
test that reads its author's machine (the home directory's config, a local daemon, a token
in the shell) is green locally and red on every runner. So the local gate is green only when
the test step has passed twice: once as-is, and once **hermetically**, with a fresh empty
`HOME`, every service-address and credential variable unset, and the network off where the
platform allows it (`colab gate-hermetic`, `code-wrap` A3). A toolchain manager's home is
the one thing carried across, pinned to its real path and printed (#447): the toolchain is
what the tests run on, not state they read. A green normal run with a red
hermetic run is its own verdict, `live-env`, and it is not green. The only exemption is a
`live-env: none` declaration on trunk's `project.yml`
([schema](../../project.schema.md#live-env--optional)). The branch-CI read below still applies:
runners differ in more ways than a stripped environment can reproduce.

**A green branch-CI run can *be* that hermetic run (#408).** A run is one when all three hold:
it is `green` at the branch's current head sha (the class below), its workflow runs the
same test command the local gate runs, and its runner does not share a developer's machine
(a hosted runner, or an ephemeral container runner, but never a self-hosted runner that
runs in someone's login session with their `HOME` and daemons). That run already had no
developer `HOME` and no local daemon, at the exact commit being merged, so repeating it
locally adds minutes and no evidence. So the hermetic verdict may be
recorded as `branch-ci` with that run's sha, and `colab gate-hermetic` runs locally only
when branch CI cannot arrive (no trigger for the branch), is not `green`, or does not run
the tests. The same holds after a sync: push and read the new branch run before
re-running the suite locally. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).

**Local is a smoke check; branch CI is the one gate (#410).** A repo whose branch CI can
arrive may say so in `project.yml` (`gate:` with `smoke:` and `authoritative: ci`,
[schema](../../project.schema.md#gate--optional)). There, `code-wrap` A3 runs the declared smoke
check once (lint, types, the tests for what changed — a few minutes, no hermetic second pass)
and pushes; the verdict is the branch-CI run at the pushed head sha, read as the class below,
and the hand-off names that run's id. `code-ship` reads the run and never re-runs the suite
locally. A clean CI runner is the hermetic run by construction, so `colab gate-hermetic`
stays only where the local gate is still the verdict. While iterating, run the tests for what
you changed; the full suite runs once, where the verdict comes from. The fallback is today's
rule, unchanged: no `gate:`, `authoritative: local`, or no workflow firing on a session-branch
push ⇒ the local full gate plus the hermetic run. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).

**Read the runs at the branch's current head sha, and report the result as one of four
classes — not as pass/fail.** The names are shared vocabulary: the implementer records
one when it pushes, the coordinator re-derives it before merging, and a fleet planner
reading either sees the same spelling. Spell them exactly so, everywhere:

| class | what the runs at the head sha show | next step |
|---|---|---|
| `green` | **every** run `completed`, at least one `success`, none `failure` | nothing owed — this precondition passes |
| `none` | no run exists, or **any** run is still in flight | a run queued or in flight has not passed, it has **not run**: wait, bounded — **the repo's CI wait bound per candidate** (measured from its own CI history, `colab ci-profile`; 15 minutes until it has one, #559), then a defer carrying a re-measure trigger, never an open-ended poll (#370). A run that **cannot arrive** for this ref — no workflows, or workflows triggering only on `pull_request` / trunk push — is not pending: proceed, and the base's own CI is the whole CI story — so the trunk run at the squash sha is read after the merge, before any evidence is posted, and a red there is filed as `TRUNK RED:` in the same pass (`code-ship` B2a, #374) |
| `red:infra` | a run failed **before** the suite could judge the branch — runner boot, browser install, billing lockout, dependency fetch. **Exit 2** where the repo separates them | re-run **once**; an identical failure twice is the runner, not the branch — hand it to the ops lane. Never merged past, never sent back to the implementer: there is nothing in the diff to fix |
| `red:finding` | the suite ran and something in it failed. **Exit 1** where separated | back to an implementer session, **as a class** — a [send-back](../../CONVENTIONS.md#who-may-touch-a-branch--the-coordinator-never-edits-implementer-work-409), never a coordinator fix. Never merged past, never re-run |

- **[Hard — gate: colab ship refuses stale-base]** **The run must have seen the current base (#395).** A class read at a head that does not
  contain the base's current tip is **`stale-base`**, whatever its runs say: two branches
  each green alone can combine red when neither run saw the other, and a textually clean
  merge re-runs nothing.
  The next step depends on the door. On a repo declaring `ship-batch: <N>` > 1 where a batch
  takes the branch as it is, it is `colab ship --batch <b>` — no trunk sync
  ([CONVENTIONS.md §4, *A waiting branch*](../../CONVENTIONS.md#a-waiting-branch-takes-trunk-in-only-when-it-must-876)).
  The same holds for a branch the batch refuses **not yet** — its own run is still in flight, it
  is red at its own head, or its own preconditions fail (trunk CI still running): the line names
  what to wait for or fix and then `colab ship --batch <b>`, with no trunk sync (#883).
  Otherwise — no `ship-batch`, or a serial class the batch refuses (migration, core path,
  docs-only door, adopted branch, grant or cure, another base, a hand-merge conflict with trunk),
  which the refusal names — it is mechanical: sync the base in, push, wait on the new run (the
  same bound), then land.
  `colab ship` refuses with this verdict, `self-clearing`. A
  head with no run at all is not stale (the `none` row above governs it). Skipping the
  re-run because the base's new commits "touch nothing the branch's tests import" is only
  ever allowed on a measurement, never on a guess — and no generic measurement exists today. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).
- **[Hard — gate: colab ship refuses a head that finished red]** **On GitHub too, a branch head whose
  run finished red refuses (#691).** `colab ship`, dry and real, adds the row
  `branch CI green at its head (#682)` when a run at the pushed head finished red: completed, and
  not `success`, `cancelled` or `skipped` (the same rule the docs-only row below uses). It refuses
  `HUMAN_GATED` and names each failing workflow; whether that is `red:infra` or `red:finding` is
  still `code-ship` B1a's read. Only the runs that verify the code count, under the same
  verifying-runs rule as trunk's (#503), so a run that rule sets aside never refuses. Every other
  state adds no row on GitHub and reads as before: no run, a run in flight (`colab ci-wait` is still
  how B1a waits on it), a run that cannot arrive, and a `green` head. The cure and ci-grant doors
  already demand a green head, so this row never changes them. Measured before the fix: a head
  whose required secret-scan job had failed before scanning read READY on every row.
- **[Hard — gate: colab ship holds a head where a workflow that should have run has no run]**
  **The runs that exist never stand in for one that is missing (#723).** The verdict is the newest
  run per workflow among the runs at the sha, so a workflow with no run there was not counted at
  all, and one green unrelated run made the head green. Now `colab ship` (dry and real, the same
  row) and `colab ci-wait --sha <head> --branch <b>` first read which workflows **should** have a
  push run at that head: a workflow file at the head sha triggered by `push`, whose branch filters
  match the branch, with no `paths`/`paths-ignore` filter, in `ship-gate-workflows` when declared,
  not in `ship-ignore-workflows`, and not disabled. None are expected when the head commit carries a
  skip directive (`[skip ci]` …). Every doubt (an unreadable filter, a tree that cannot be read)
  means not expected, which is the old reading. A run stands for an expected workflow by its name or
  its workflow id; a run carrying neither could be any workflow, so then nothing is missing. An expected workflow with no run holds a would-be
  green: ship adds the row as `pending`, `SELF_CLEARING`; ci-wait keeps waiting, and at the deadline
  ends `NO_RUN` (exit 7, `no-run:<workflow>`). A red still wins. Both name how to get the run, as a
  hint only: `gh workflow run` where the workflow takes `workflow_dispatch` (#567 counts that run),
  else a draft PR, or an empty re-push, which is the implementer's call. A head with no run at all
  is still Branch CI's `none`. Measured: one push created only a small `instruction-files` run, the
  repo's CI never got a run at that sha, and both `ci-wait` and `ship --dry` read it green.
- **The quantifiers are the trunk rule's, unchanged (#92, #307).** `every … completed`: a
  fast sibling already green never answers for a slow one still running — that sha is
  `none`, not `green`. `cancelled` is `completed` and not a `failure`, so a cancelled
  straggler beside a real `success` of its own workflow is still `green` (a cancelled-only
  workflow is not, #628); the ladder must not reintroduce the deadlock #92 fixed.
- **A claim's first push is `green` from a guard run, not a second suite run (#418).** A
  branch pushed at trunk's head (a plain-git cut; `colab` pushes a claim ref instead, §5,
  *Record of a claim*) sits on a sha the same workflow has usually already tested. The CI templates (and this repo's own
  workflow) open with a `dedupe` job that runs only on a ref's **first** push, checks nothing
  out, and asks the platform one thing: does *this* workflow already have a completed,
  `success`, non-pull-request run at *this* sha? Yes ⇒ every other job is skipped, and the run
  concludes `success` — the branch reads `green`, truthfully, because the same workflow passed
  at the same sha. Trunk's run still in flight or red, no `gh` on the runner, or any API error
  ⇒ the suite runs as before (fail-open). Every later push skips the guard at scheduling time,
  so the session's first real commit always gets the full suite at its own sha. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).
- **Trunk reuses a green run of an identical tree (#493).** A ship squash-merges a branch
  whose green run already contained the current base, so the trunk commit's *tree* is
  byte-identical to the tree that run passed — only the sha is new, and a sha-keyed skip can
  never see it. On a non-creating push to trunk the same `dedupe` guard therefore also asks:
  does *this* workflow have a `success` run, from a `push` on another ref of *this* repo, whose
  commit has *this* exact tree? It filters the run listing by tree and then confirms the tree
  through the git object. Yes ⇒ the suite is skipped, the run concludes `success`, and the
  guard leaves a `tree-already-green` notice naming the run it relied on; `colab ship`'s
  trunk-CI row and `colab trunk-ci` print that run ("relied on <url>"). **The rule: an
  identical tree plus a green run of the same workflow is tested — unless the run selected only part of
  its tests (#877): a `colab: selected checks` mark (or a successful job with no `steps` list) is never
  cited; a `colab: selected tests` mark is cited on trunk or `ship-batch/**` only when the profile is
  absent, `qualify` or `release-heavy`, the heavy workflow exists at that sha and its newest scheduled
  run is under 4 days old, and the repo is not `live` (or legacy `tier: C`) without `deploy: tag`, and
  the notice then ends in ` selected` (ship says the heavy lane owes the full run). A push that creates
  a trunk ref runs the suite.** An identical tree covers
  every committed byte — workflow files, lockfiles, the descriptor — but not what lives outside
  the repo: runner images, unpinned toolchain downloads, secrets and variables, steps that
  branch on `github.ref`. A repo whose suite depends on those declares `tree-reuse: off`
  (`project.schema.md`) and trunk always runs in full. The guard reads `trunk:` from the
  descriptor *at that sha* and acts only there — never on a release branch, never on a
  promotion push to `main` where trunk is `dev`, never on a dispatch. Any doubt — no
  descriptor, an opt-out, an API error, no exact match — runs the full suite. A green `push`
  run at *this* sha on another ref (a `ship-batch/*` run trunk fast-forwarded to) is asked for
  first, by an exact query, so a busy repo's listing window cannot miss it (#552). A cited run
  is reused only if it skipped no job but the guard: a job gated on the trunk ref is `skipped`
  on every branch push, and reusing that run would skip it on trunk too (#511); matches are
  walked newest first and the first that passes is cited, so a skipping one never hides an older
  full run (#592). A trunk-only job (publish, deploy, release) never sits behind this gate: it
  lives in a workflow of its own, or ungated and named in the guard's `TRUNK_ONLY_JOBS`, whose
  skip in a cited run is excused because it runs on trunk anyway (#717). **A batch-landing ref's
  first push (`ship-batch/**`) gets the same tree mode** — the same checks, minus the trunk one —
  so a batch whose tree a member branch already passed skips the suite too (#717). The rule these
  serve: [one verdict per tree](../../CONVENTIONS.md#one-verdict-per-tree--quick-on-branches-full-once-719). One reading turns such a run red: a
  cited head that is local and whose tree provably differs from trunk's (`HUMAN_GATED` —
  trunk is untested at that sha). A citation that cannot be read leaves the run green and says
  so, because the run's own `success` is the verdict, exactly as for #418. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).
- **The docs-only guard has left the templates (#607).** `colab ship` decides docs-only itself
  ([*Docs-only — no CI wait*](#docs-only--no-ci-wait-606), below), so a template no longer carries
  the rule in shell. A copy that still runs the #570 guard keeps working: its `success` +
  `docs-only-skip` notice reads green. A `paths-ignore` for docs is safe now, and the templates show
  one as an option: a docs-only trunk tip with no run is read at its newest code commit.
- **An unclassifiable red is `red:finding`.** Where a repo does not separate exit 1 from
  exit 2, `failure` is all the platform reports: read the failing job's log far enough to
  say which side of the line it fell on, and if that cannot be told, report `red:finding`. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).
- **Telling `red:infra` from `red:finding` is a test, not taste (#354).** The same test
  reads a red **trunk** run, where it chooses between re-running once and filing a
  `TRUNK RED:` issue — the choice this section's re-run permission otherwise leaves to
  judgement at exactly the moment it matters. Where the repo separates exit 1 from exit
  2, the exit code already answers; where it does not, apply this in order:
  1. **At least one named failing assertion ⇒ `red:finding`**, whatever else the run
     shows — a test name with an expected/received pair, an `assert` message, a count
     like `794 pass / 37 fail`. **Never re-run it**: a green second run hides a real
     defect, and a flaky one is a defect too.
  2. **Otherwise it is `red:infra` when the tests demonstrably never ran**, shown by any
     of: the run's **duration far below this repo's own norm** for that workflow
     (compare `gh run list --workflow <w> --status success -L 10 --json startedAt,updatedAt`
     — an order of magnitude short means it died in checkout, install or runner boot);
     **`gh run view <id> --log-failed` returning nothing at all**; or failure text that
     names the environment rather than the code — `EADDRINUSE`, `signal: killed`, a lost
     runner, a job queued for hours and then failed with no log.
  3. **Neither ⇒ `red:finding`** — the unclassifiable rule above, unchanged.

  Two readings that the text alone gets wrong:
  - **A timeout is `red:infra` only if the host was loaded.** The same text on an idle host
    is a real slow-test bug. Check the host (load, swap, I/O pressure) before calling it
    infra; no host evidence ⇒ `red:finding`. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).
  - **Infra-shaped is not the same as harmless.** A port collision (`EADDRINUSE`) from a
    single random draw with no retry is re-run once to clear the red **and** filed as a
    defect — the re-run unblocks the base, the cause is still the code's. The two are
    not exclusive.

  Measured shapes, one repo: a build failed in **26 s** where the normal run is 20+
  minutes and `--log-failed` returned nothing — re-ran green; a job queued ~2 h and failed
  with no log while its self-hosted host had swap 100 % full — re-ran green. The contrast
  in the same repo: 37 failures each naming an assertion, at normal duration — a real
  regression that a re-run would have buried.
- **Give the branch a run of its own — but only where trunk runs have their own capacity
  (#384).** A workflow triggering on trunk push and `pull_request` alone leaves every
  PR-less session branch at the cannot-arrive `none`: its first real run is the post-merge
  trunk run, so a red there is a `TRUNK RED:` for everyone instead of a hand-back to one
  implementer, and the ship pass waits on that run before it can post evidence. Measured
  across one fleet over two weeks (~830 landings, 14 repos): CI wait was the second-largest
  source of wait inside ship passes (186 waits, median 7.4 min), and only the repos that had
  hand-edited their copy to `push: branches: ['**']` got a branch signal before the merge.
  So the CI templates now trigger on **every** branch push, with a per-ref `concurrency`
  group that cancels a superseded run on the same branch and **never** a trunk run — every
  trunk sha keeps a completed run of its own, which is what the trunk half of the gate
  reads. That is the default **only where trunk has capacity of its own**: GitHub-hosted
  runners, a runner pool, or a trunk-only runner label chosen in `runs-on` on `github.ref`
  ([*Self-hosted runners*](ci-lanes.md#self-hosted-runners--capacity-is-the-agent-count-not-the-machine-355)).
  On a **single self-hosted agent shared with trunk**, keep trunk-only triggers (and restore
  `pull_request`, below) until a trunk lane exists — measured there (#355), branch pushes queued a trunk build job 33 min
  behind other branches' jobs, delaying the one run a merge waits for. The cancel list
  names the repo's trunk and release branch by name; a trunk missing from it has each run
  cancelled by the next merge, leaving that squash sha with no completed run of its own for
  the by-commit trunk read (#92) or the post-merge read (`code-ship` B2a) to find.
- **One commit, one run: the templates do not trigger on `pull_request` (#512).** With `push` on
  `'**'` a branch that has an open PR in the same repository already has a run at its head, and
  a `pull_request` run beside it ran the whole suite a second time — measured on one Laravel
  adopter, a docs-only PR of 4 commits produced 8 runs, 4 of them duplicates; across nine
  adopting repos over 15 days, 126 push-plus-PR pairs. The second run also *decided* the
  verdict: every reader keeps the newest run per workflow at a sha, and the PR run is created
  seconds after the push run, so it won — while testing the merge ref, not the sha that lands.
  The templates therefore carry `push` and `workflow_dispatch` only. Three things follow:
  1. **A copy that went back to trunk-only push (#355) restores `pull_request: branches: [<trunk>]`.**
     There the PR run is the only branch run (the *none* paragraph above, and #353 below).
  2. **Trunk commits keep a group of their own.** The group is `ci-<ref>` for a branch, so a newer
     push cancels the older run, and `ci-<ref>-<sha>` for the trunk and release refs: GitHub
     cancels an older run still **pending** in a group even when `cancel-in-progress` is
     `false`, so a third quick merge would drop the second one's run before it started. The key
     is the commit sha, never a run-identity field (#761; [*CI on a Forgejo remote*](#ci-on-a-forgejo-remote-761),
     below). Two runs on one sha — a push run and a dispatch, or a re-dispatch — share the group,
     so the newer can displace a still-pending older one; it tests the same sha, and every reader
     judges the newest run per workflow at a sha, so the sha keeps its verdict. The trunk
     list appears three times in a copy — the group, `cancel-in-progress`, and the `dedupe`
     job's `if:` — and the three must name the same refs.
  3. **Do not deduplicate any other way.** A shared push/PR group (`head_ref || ref_name`) can
     leave the merge-ref run as the survivor, lets a promotion PR cancel the trunk's own
     in-flight run, and leaves a `cancelled` run at the head. An `if:` that skips jobs on a
     same-repo PR, or `paths-ignore`, leaves a `skipped` or absent run: `colab ship` reads a
     code commit where only `skipped` runs exist as not green, and a docs-only squash with no trunk
     run as `none`.
  **Fork PRs are opt-in — and this handbook's own `ci.yml` has taken it (#574).** A push to a
  fork never runs a workflow in the base repository, so a repo that takes fork PRs needs
  `pull_request`. The templates carry it commented out, and every suite job carries
  `github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name != github.repository`.
  With the trigger live, that term skips a same-repo PR's jobs (its push run already tests that
  head, so the PR run is a duplicate) while a fork PR's run — which no push run covers — runs the
  suite (#514). A run whose jobs all skipped concludes `skipped`, and `colab`'s newest-run pick
  treats `skipped` like `cancelled` — it never stands for a workflow that has a run that ran.
  Uncomment only once every reader of the repo's CI does the same. This handbook's own `ci.yml` is
  the one copy that has: `pull_request` is live and its four suite jobs (`gitleaks`, `actionlint`,
  `instruction-files`, `self-check`) each carry the fork term, so a same-repo PR's run concludes
  `skipped` — neutral to every reader (colab's, and the session dashboard's) — and a fork PR's run
  executes the suite (#574). Private repos with forking disabled are not affected. A Laravel
  copy's heavy suite used to run only on the PR run; it now runs on the push run (`RUN_TESTS: auto`,
  decided from the descriptor's `trunk:`).
- **Say which `none`.** A bare `none` turns a bounded wait into a wait for a run that was
  never coming. A repo whose workflows trigger only on a trunk push and `pull_request` is
  the permanent shape: a wrap pushes a backup branch without opening a PR, so branch CI
  does not exist there before the merge — a normal state, not a missing measurement.
- **At a red base, that `none` has one way out — and only the patch may take it (#353).**
  "Proceed, the base's CI is the whole story" is a stop when the base is red, and the
  *Cure rule* below needs the branch green at its own head — a run a trunk-push-only repo
  produces for a branch **only through a PR**. A PR's run is against its merge ref, and
  that merge ref **includes the red base**. So opening one is legitimate for exactly one
  branch: the one **carrying the fix** — its head contains the red sha (cure condition 1)
  and repairs it, so its run is fix-on-top-of-red, the verdict wanted. A **bystander** —
  ready work that merely happens to be queued — waits for green: its PR inherits the red
  through the merge ref, returns a red run that says nothing about the branch, and
  spreads the failure signal. Both read the same remedy, so ask first: **is this branch
  the patch?** — its title or issue says it repairs the red, or its head fixes the
  failing test. Yes → it goes first, ahead of anything queued. No → it waits, and does
  not rebase onto the red either: containment proves a cure only for a branch that is
  one. Why: [ADR 539](../../docs/adr/539-branch-ci-rationale.md).
- **A class describes one sha.** Anything that moves the head — a sync merge of the base
  into the branch — invalidates it; read it again at the new head. A green inherited from
  an earlier sha is exactly the green-run-on-a-different-commit this section refuses.
  The one sanctioned substitute for that re-read is a **batch's combined run** — one run at
  a head that contains every member on top of the base, which grades each member's synced
  state at once ([*Batch landing*](#batch-landing--one-combined-run-then-a-fast-forward-373),
  below).
- **A red class is data, not a failed wrap.** The implementer records it and stops; the
  table says who acts next. Only `red:finding` names the implementer, and only when the
  finding is the branch's own.
- **One re-run per red episode, not per attempt** — and it is the only CI action the
  coordinator takes. A second identical failure is evidence; spending more re-runs on it
  just moves the wall further out.

## A Forgejo remote — CI from commit statuses, landing only (#678)

On a repo whose remote is a Forgejo (or Gitea) forge, `colab ship` lands without `gh`. The owner's
ruling on #678 was **landing only**: the CLI reads that forge's CI, and writes nothing to its issue
tracker. Claim labels and comments, readiness, holds and close-with-evidence stay frozen
(#604/#608), so on a forge they belong to the adopter's own tracker layer.

**Tell colab which hosts are Forgejo.** Use the machine config, `$COLAB_HOME/config.json`
(default `~/.colab/config.json`). It is never a tracked file, so an adopter extends the map without
editing the handbook:

```json
{ "forges": { "git.example.com": { "engine": "forgejo", "api": "https://git.example.com/api/v1", "tokenEnv": "FORGEJO_TOKEN" } } }
```

- The key is the remote's host, read from the **configured** remote URL. A `url.<x>.insteadOf`
  rewrite changes how git reaches the remote, never which forge it is.
- `api` defaults to `https://<host>/api/v1`, and `tokenEnv` defaults to `FORGEJO_TOKEN`. The short
  form `"git.example.com": "forgejo"` takes both defaults.
- A host the map does not name is GitHub, which is today's behaviour. An engine name colab does not
  know reads as GitHub, and colab says why.
- **The token comes from the environment and never from an argument list.** colab reads the
  variable `tokenEnv` names inside the child process that makes the request. If the variable is
  unset, the read is anonymous: it works on a public repo, and on a private one it reads as
  "could not read".

**What colab reads.** For a commit it reads the combined commit status,
`GET {api}/repos/{owner}/{repo}/commits/{sha}/status`. That holds the newest status for each
context, and Forgejo Actions names each context `<workflow> / <job> (<event>)`. colab judges it by
the same rule as GitHub runs (tools/lib/git.js `summarizeRunsForCommit`):

- `pending` has not finished, so it is not green yet.
- Only `success` counts as green. `failure`, `error` and `warning` are all red.
- A `skipped` context beside one that can verify the code does not decide the sha (#688, as above).
- A commit with no status reads `none`. Forgejo 15 answers it with `"statuses": null` and
  `"total_count": 0` (#826).
- Every page is read, until one comes back with no status. `total_count` is the length of that page,
  not of the commit, and a server may serve pages smaller than the 50 asked for, so neither it nor a
  short page ends the list (#839).
- A failed read is never green: no response, an HTTP error, unparseable JSON, or more statuses
  than ten pages.

The other list reads follow the same rule (#842). The issue list, the label timeline and an issue's
dependencies end on an empty page (past its end the timeline answers `null`), the workflow runs end on
`total_count`, which is a real total there, and an issue's comments are not paged, so they are read in
one request. A list that cannot be read to its end reads as "could not read", never as a short list.

**A failed status a later green run supersedes (#776).** Forgejo 15.x has no API to re-run a run, and
a `workflow_dispatch` run posts no commit status, so a flaky push run used to hold its sha red with no
cure. When a context's newest status is a failure, colab also reads the workflow runs at that sha
(`GET {api}/repos/{owner}/{repo}/actions/runs?head_sha=`). It finds the status's own run from the
number in its `target_url`, takes that run's `workflow_id` (the file), and clears the red when the
**newest run of that same workflow at the sha is `success`** and newer than the failed one. It only
ever clears: a pending status, a green one, a status whose run cannot be found, a newer run that is
red or still going, a green run of another workflow, and any failed or partial runs read all leave
the status verdict as it was. The one fold sits in the status read, so `trunk-ci`, the `ship` trunk
gate and `ci-wait` (any event may clear) and `release cut`'s rows (a verifying event only: a
dispatch does not, matching how GitHub's verifying rule sets a dispatch aside) cannot disagree
beyond that. A verdict that was cleared names what cleared it (`cleared`).

**A status's `<event>` is the workflow's trigger declaration, not what fired the run (#821).** Forgejo
labels a scheduled nightly's status `(push)`, so a rule that matches on `schedule` — the verifying-runs
set-aside `release cut` and `release finalize` share — missed it, and a red nightly read as a red push
and vetoed the head. The same runs read corrects each row's event to its own run's real trigger
(`trigger_event` when Forgejo gives one, else `event`); a row whose run is not found, and every row
when the runs read fails, keeps the context's label. `readAt` reads the runs only when a row failed, so
a green or pending nightly still passes through unchanged.

The read is the tracker contract's `ciVerdict` method (tools/lib/tracker.js), which
tools/lib/ci-forgejo.js implements. The contract scenarios `ci-verdict*` hold it to the same
expectations as the GitHub adapter.

**Which ship rows read it:**

| Row | On a Forgejo remote |
|---|---|
| trunk CI green, and B1's re-check before the merge | trunk's remote head, by commit status. A finished red still goes through the red-trunk doors (documentation-only #867, release-only, cure rule, ci-grant); the documentation-only door is measured from git and the branch's secret scan, while the others read their evidence from commit statuses. What a status cannot supply (steps, an attempt count, a `gh workflow run`) makes that door refuse with its reason: see [red-trunk.md, *On a Forgejo remote*](red-trunk.md#on-a-forgejo-remote--the-doors-evidence-from-commit-statuses-765) (#765). The trunk row also sets aside, and names in its detail, what GitHub's verifying-runs rule would (#781): a context whose workflow (the part of the context before ` / `) is in `ship-ignore-workflows`, or outside `ship-gate-workflows` when that list is declared; and a failed run of a **tag** push (a release workflow that runs only on tag pushes lands its status on the commit the tag points at, which is not the branch's verdict). A status cannot say tag from branch, so the run's ref is read from the runs API and, failing that, its short ref is looked up among the remote's tags and branches; a run whose ref cannot be told (or that shares its workflow with a branch run at the sha) stays red, and the detail says so. Only the name rules apply to a forge: its verdict has never filtered on event. The GitHub-only doors are not offered: by-commit re-read, docs-only tip, batch substitute, tree-green citation, no-workflow trunk. The owner-answer door on a repo with no checks (#826) **is** offered. A failed read is `SELF_CLEARING`. |
| branch run contains current base (#395) | the branch head's commit status, through the same method. A branch behind trunk is `stale-base`. An unreadable status refuses as `unread`. A head with **no** status passes only where neither its tree nor trunk's defines CI (#826): otherwise a check has not reported, and the row refuses. |
| branch CI green at its head (#682) | the same read, judged on its own, over the contexts the verifying-runs rule counts (the trunk row's two set-asides, above; #838): a failing counted context refuses `HUMAN_GATED` and is named; one still running is not ready (`SELF_CLEARING`) and the row names the `colab ci-wait` to run. A set-aside context never decides the row, and if the filtered read fails the unfiltered one is judged. A head with no status, or none counted, adds no row: Branch CI's `none` governs it, as on GitHub. On GitHub the row appears only for a head whose run finished red (#691), or where a workflow that should have run there has none (#723); a running or green head adds none, and code-ship B1a reads the class through `colab ci-wait`. |
| tracker writes after the push (🚢 evidence, group-label and container teardown, PR close) | skipped. One `B4:` line names the issues the adopter's tracker should close. Skipping never fails the ship. |

**`colab ci-wait --sha` on such a repo** polls the same commit status until it is green, red, or the
deadline passes, with the exit codes it has on GitHub (#682). It judges only the contexts the
verifying-runs rule counts, as the two CI rows above do (#840): a context set aside by
`ship-ignore-workflows`, or by a declared `ship-gate-workflows`, or a failed tag-push run, neither
reddens nor greens the wait, and is named (`setAside`). A head where no context is counted stays
pending and ends `TIMEOUT`, never green. A status has no run id, so the
`<run-id>` form is a usage error there. A failed read ends the wait as `UNKNOWN`. `--batch` still
needs `gh`, because it reads its combined run through gh, so on a forge it refuses and names why.

`gh` is treated as unusable on such a repo even where it is installed and logged in for GitHub, so
no `gh` call is ever sent at a Forgejo slug. Without `gh` or a mapped forge, there is no CI read at
all, and the stale-base row refuses as `unread` instead of passing.

**Releasing on such a repo** (#681) reads the same statuses, and also reads, never writes, the
forge's issue list. It publishes release objects through the forge. See
[releases.md, *A Forgejo remote*](releases.md#a-forgejo-remote--candidates-by-the-workflow-finals-by-a-human-681).

### CI on a Forgejo remote (#761)

The handbook ships **no Forgejo CI file**. The CI templates here (`templates/ci-*.yml` and the
reusable `.github/workflows/ci-light.yml`) are GitHub-dialect. Per #608 item 2, a per-forge CI file
belongs to the adopter's CI layer, which puts it in `.forgejo/workflows/`. The one Forgejo starting
file here is `templates/forgejo-release-auto.yml`, the release exception of #681, and that
exception does not cover CI. A light template copied as-is still degrades rather than breaks there,
because its dedupe gate reads runs through `gh api` and falls back to the full suite without `gh`
(#418). It is still not a working answer for a Forgejo remote. Three rules hold whoever writes the
file:

- **Forgejo falls back to `.github/workflows/` per ref.** It reads `.forgejo/workflows/` and, at a
  ref where that directory does not exist, runs `.github/workflows/` instead. The lookup is per ref,
  so after a move every branch and tag from the GitHub era still runs the GitHub workflows. Measured
  on one Node repo: mirroring its refs to a Forgejo host produced about 450 runs from the old
  `.github/workflows/`. About 150 of them waited forever on a runner label the new host does not
  have, and about 300 failed.
  - **Once the Forgejo CI exists, retire `.github/workflows/` on trunk.** At a ref that has
    `.forgejo/workflows/`, Forgejo never runs the old files, so they are dead text that every person
    and tool grepping the repo reads as its CI.
  - **Older refs still carry it.** On a move, push only the refs still wanted (trunk and the live
    branches). Otherwise turn the repository's Actions unit off for the mirror push and back on after
    it, so the old refs never queue a run.
- **Never put a run-identity field in a concurrency group.** On Forgejo 15.0.6, `github.run_id`
  expanded to an empty string when the group was evaluated. Every trunk run then shared one group
  (`ci-refs/heads/main-`), and with `cancel-in-progress: false` one stale run held it. Every later
  trunk run sat `waiting` on an idle runner, trunk CI never turned green, and `colab ship` refused
  every landing. Forgejo's reference lists `run_id` as supported. The empty value looks like an
  evaluation-order defect: the Gitea code Forgejo Actions derives from evaluated the workflow-level
  group before the run was stored, so the run had no id yet (go-gitea/gitea#37331). Whether a given
  Forgejo version carries that fix is unconfirmed, so keep `run_id`, `run_number` and `run_attempt`
  out of every group. The light templates key a trunk run's group by `github.sha`, which comes from
  the triggering push rather than the stored run. That is reasoning from the defect's cause, not a
  measurement on Forgejo.
- **The CI read is still the commit status.** Whatever the file is, `colab ship` judges trunk and
  the branch by the combined commit status (above), so a job's context name is what a reader sees.

## No checks — the owner's verified answer (#826)

A small or new repo with no CI at all can never draw a green run, so nothing could ever land there.
`colab ship --owner-answer` passes trunk's CI row — that row only — when **all** of these hold, and
refuses on any one that cannot be read:

- the trunk row reads `none` (#482 and #711 are tried first, and then the answer is not needed);
- the commit ship would squash is the branch's head on the remote, contains trunk's tip, and changes
  something;
- **no CI is defined** on trunk or on the branch: nothing in `.github/workflows`, `.forgejo/workflows`
  or `.gitea/workflows`, no `.woodpecker*`, `.circleci/`, `.gitlab-ci.yml`, `Jenkinsfile`,
  `.drone.yml`, `.travis.yml`, `azure-pipelines.yml` or `bitbucket-pipelines.yml`, and no
  `ship-gate-workflows` in trunk's `project.yml`;
- **nothing ran or reported** at either commit: zero workflow runs, check runs and commit statuses
  (on a forge, commit statuses), of any colour;
- the head was committed longer ago than the empty-read grace, so a system outside the repo has had
  time to report;
- the answer is verified, for this target, unexpired and unconsumed, and its record adds `head` (the
  full sha), `branch` and `accepts: ["no-checks"]`;
- ship pushes to the repository `origin` names, which is the one the answer is about.

A repo with workflow files and **no runner** is not this case. Its runs never start, which cannot be
told from a slow queue, so it is refused: register a runner, or a person lands the change outside
this door. A CI system that leaves no file in the repo and reports nothing cannot be detected at all.

The answer is spent once, just before the push — whichever gate opened autonomy — after colab has
re-read the commit it made: it must sit on the trunk tip that was checked and hold exactly the
accepted head's tree. A pause or a failed commit hook leaves the answer unspent; a failed push does
not, and needs a new answer. The squash carries
`CI-Owner-Answer: no-checks head <sha> answer <id> by <name>` (on a forge, the only record); ship
refuses a message that holds such a line it did not write. B1 re-runs every condition, and a check
that appeared since the table aborts the ship.

**The service contract.** colab asks with `--head <sha> --branch <name>`, plus `--needs no-checks`
when neither tree defines CI, and repeats the call without them if the service rejects it. A service
holding a head or branch for an answer must return it, asked for or not, and sets `accepts` from the
question the owner saw, never by echoing the request. An answer naming another head or branch is
refused by every door, `--direct` included. A service that returns none keeps the #790 autonomy door
and never opens this one.

**Trust limit.** Whoever can set `COLAB_OWNER_ANSWER_CMD` chooses the service; colab does not verify
the owner's proof itself (#790). An agent must not point it anywhere else, and the answer id in the
record can be audited at the service.

## Docs-only — no CI wait (#606)

The rule: [CONVENTIONS.md, *Docs-only — no CI wait (#606)*](../../CONVENTIONS.md#docs-only--no-ci-wait-606).

**[Hard — gate: colab ship]** **⚖ Ruled by the repo owner, 2026-10-14 ([#606](https://github.com/futurelastic/colab-handbook/issues/606)).**
Documentation and design artifacts touch no code, so they do not wait for CI. **`colab ship`
decides this; the CI templates do not.** Why: [ADR 606](../../docs/adr/606-docs-only-no-ci-wait-rationale.md).

**Documentation has its own line to trunk (#867, ruled by the repo owner 2026-12-29).** A red
trunk does not stop a documentation-only change: a docs-only branch under this same classification
whose secret check is clean lands without a cure or grant. The evidence line records that the trunk
was red and at which commit; the landing is not a cure and trunk still reads red. Nothing else is
relaxed — a red branch run, a secret-scan hit, a `ci-docs-skip` path, and any code change still
refuse. See [red-trunk.md, *Documentation-only door*](red-trunk.md#documentation-only-door--documentation-lands-over-a-red-trunk-867).
A range since the last final holding only documentation also cuts nothing (#867):
[releases.md, *Documentation-only ranges cut nothing*](releases.md#documentation-only-ranges-cut-nothing-867).

- **Which change.** Ship classifies the branch with `tools/lib/docs-only.js` — the
  [docs-only rule](../../CONVENTIONS.md#autonomy--the-docs-only-exception-345), design artifacts under `docs/`
  included — narrowed by `ci-docs-skip` ([schema](../../project.schema.md#ci-docs-skip--optional)).
  **Absent means on.** A path listed there is one the suite reads; a change touching it needs CI
  as usual. `ci-docs-skip: off` turns this path off. **`docs-only-paths`** (#626,
  [schema](../../project.schema.md#docs-only-paths--optional)) adds repo paths whose content files —
  text and the design-artifact types — count here, for a content site whose CI `paths-ignore`s them.
- **Branch CI is not required.** No run, a run in flight and a `stale-base` run (#395) all pass, as
  `docs-only: CI not required (<n> files)`. **A run that exists at the pushed head and finished red
  still refuses** — ship never overrides a red verdict. Only a run the verifying-runs rule counts
  (#503) can be that run: a set-aside one (`ship-ignore-workflows`, outside `ship-gate-workflows`,
  another trigger) never refuses, on GitHub or a forge (#834).
- **Trunk CI on a docs-only tip is read at the newest code commit.** A trunk tip with no finished
  run, or with only `skipped` workflows (#688), that is itself docs-only takes the verdict of its
  newest first-parent ancestor that is not (50 commits back at most), for every ship and for
  `colab trunk-ci`. A tip whose run finished red stays red.
- **A secret check runs before the merge.** Ship scans the lines a docs-only change **adds** for
  credential shapes (private keys, cloud and API tokens, `password=`-style assignments) and for the
  terms in `.github/secret-scan-terms` when the target has one (`tools/lib/secret-scan.js`). A hit
  refuses with the file and line, never the matched text.
- Every other precondition still applies; the classification and the scan are both measured again
  after B0 sync. The 🚢 comment records `docs-only: CI not required (<n> files)` and the trunk sha CI
  was read at. A copy still carrying the #570 guard keeps working: its `docs-only-skip` `success`
  still reads green.

## Batch landing — one combined run, then a fast-forward (#373)

The rule: [CONVENTIONS.md, *Batch landing — one combined run, then a fast-forward (#373)*](../../CONVENTIONS.md#batch-landing--one-combined-run-then-a-fast-forward-373).

Why, with the measurement: [ADR 539](../../docs/adr/539-who-may-touch-and-batch-landing-rationale.md).

Every mature system that lands several changes per cycle (merge trains, merge queues,
rollups, speculative pipelines) **tests the combined state before it becomes trunk**. None
lands first and tests afterwards. So a repo that declares
[`ship-batch: <N>`](../../project.schema.md#ship-batch--optional) (1–8; absent or 1 is serial,
unchanged) may land through `colab ship --batch <b1,b2[,…]>`:

**A batch of one is a batch** (#562): a lone ready candidate lands through the same path,
never serially, so a repo running its full matrix only on `ship-batch/**` and trunk still
tests every setup before trunk moves — whether or not a sibling was ready. Under
[`integration-profile: gated`](ci-lanes.md#integration-profiles--where-the-heavy-lane-runs-and-what-a-green-trunk-promises-610)
the heavy lane must also be green at the batch head; a heavy red re-runs or splits like a light one.

1. **Joining.** A member is `green` at its own head (or a `none` that cannot arrive), and is
   taken as it is — a member behind trunk needs no sync when the batch takes it
   ([*Branch CI*](#branch-ci--the-candidates-own-run-read-as-a-class-314);
   [CONVENTIONS.md §4, *A waiting branch*](../../CONVENTIONS.md#a-waiting-branch-takes-trunk-in-only-when-it-must-876)).
   It passes every gate its own serial ship would,
   and is an ordinary squash into trunk through the `auto-trunk` grant. Anything special
   ships serially, where its path already is: the docs-only door (judged per branch), a
   migration, a ci-grant or cure, a core-path review, an adopted branch. A branch editing
   `.github/workflows/**` is not in a batch of several: a workflow edit lands alone as a batch
   of one (`name it alone: colab ship --batch <b>`), and is held out when any other candidate
   is present; it is never a chain parent or child. Before the push — and again before a
   staged batch lands — every workflow that fires on a `ship-batch/**` push at trunk's tip
   must still fire at the combined head: an edit that removes one or its trigger is declined
   with nothing pushed, and a workflow only the edit adds must have a run before the batch is
   green (#875). File-disjoint members
   are preferred — only as a pre-filter that lowers eviction odds. **Disjointness is never
   the correctness gate**: semantic conflicts need no shared file. The combined run is.
   A member that delivers only part of an issue still joins (#864): `<branch>#refs=12+13`
   on the list is that member's `--refs`, so its squash says `Refs #N` for those. The single
   door's `--refs` checks refuse that member only — an issue it does not carry (refused here,
   only warned there), a closing keyword against one — and a staged batch is compared on each
   member's asked refs as well as its head.
2. **[Hard — gate: combined-head build fails on staged conflict markers]** **Building.** Trunk's current head — green exactly as the trunk gate requires — plus
   one squash commit per member, **each its own commit with its own `Closes #N`**, so
   per-issue evidence and revert stay one-to-one. A member that conflicts with those
   already in drops to the next batch — **unless every conflicting path is
   [`generated`](../../project.schema.md#generated--optional)** (#387): then the build does what
   B0 does for one branch, running `.colab/hooks/pre-ship` on the combined head to
   regenerate them, and the member stays in (the combined run is still the gate). With no
   hook to regenerate, or a hook that fails, it drops as before — and a hook that exits 0
   but leaves a `<<<<<<<`/`>>>>>>>` line staged in a path it was handed **has failed**: its
   exit code is a claim, the index is the proof, and serial B0 reads it the same way (#436).
   Sharing only generated
   paths does not count against disjointness in step 1's pre-filter either. The result is
   pushed to `ship-batch/<base-sha7>` — the base is trunk's tip, or a parent's head (step 11).
3. **One combined run** there must be `green`. It **replaces** each member's post-sync
   re-run — not a skip justified by disjointness, but one run instead of N; a workflow whose only run was cancelled blocks `green`, as on trunk (#629).
   A workflow whose every run there was `skipped` ran nothing, so it does not decide the batch once a
   run that can verify the code is there (#688's rule, #692): beside a green CI the batch is green and
   the reason names the workflow, and beside a run in flight it is pending. It still reads red when only
   skipped workflows ran, and when `ship-gate-workflows` names it. `colab batch-stats` reads its builds
   and green times the same way. Step 5's stand-in for trunk does **not** take this rule: there, every
   batch row must have run and passed.
4. **Landing.** Trunk fast-forwards to the batch head **only if trunk's tip is still the
   batch's base** (for a chain, once the parent landed at that sha — step 11), by a plain
   non-forced push. A moved trunk normally fails it and the batch is rebuilt on the new head —
   **unless the move gained only docs** (#830). When trunk's tip moved since the batch's base
   but every path it gained is docs-only (`tools/lib/docs-only.js`; a `ci-docs-skip:` path does
   not count, and `ci-docs-skip: off` disables the rule), the batch's combined run is green, and
   the batch merges cleanly onto the new tip leaving a tree that differs from the tested tree
   only in those gained docs paths — then the tested batch is **kept**: it is merged onto the
   new tip (`--no-ff`, so the tested head is a parent of the landing) and that merge commit is
   pushed by the same plain non-forced push. Its evidence names the tested commit and the docs
   paths gained after it. A kept batch whose run is still in flight is kept and waits (exit `3`)
   rather than deleted. Any failed git read, a non-doc path, a conflict, or a tree that differs
   in anything else rebuilds as before. The same rule applies to a chain root named by `--onto`;
   a child of a kept root waits on it (exit `3`), and once the root lands by merge the child's own
   `--onto` call finds the kept child and lands it the same way — no rebuild, no second combined run.
   Each member's evidence names the combined run. While that run is in
   flight (or green, within a grace), the batch **holds the trunk lane**: serial ships pause (#581).
   **One batch per base**: a `--batch` naming other members waits (exit `3`) on a batch at its
   base by the same bound — pending, or green within that grace. A red one is declined (#391),
   and a green one still unlanded past the grace has lost its lander; either is deleted and the
   requested batch built in its place. Green with an unreadable settle time still waits: only a
   provably abandoned batch is deleted (#659). So does one whose combined run **never started**:
   no run within the grace of its build is abandoned too, an unreadable build time waits (#742).
   **The ref is the turn** (#742): a build pushes it create-only, a split replaces it and a delete
   removes it only while it still holds the head that call read (`--force-with-lease`). Of two
   landers at one base exactly one push lands; the other exits `3` and waits on the winner. The
   combined run is read through the forge contract (`runsAtRef`), so the turn reads the same on
   GitHub and Forgejo (commit statuses there; no attempt count, so a re-run red asks again).
5. **A green batch run stands in for trunk's own run at that same sha** — while trunk's
   run is still in flight — only when **the same workflows** ran there: the workflow files
   firing on a trunk push and on a `ship-batch/**` push must be the same set. Otherwise
   trunk waits for its own run, as always.
6. **Failure — split, then retry** (#557). A red run lands nothing. `red:infra` → re-run
   once. With two or more members, `red:finding` (`--split`) or red after that re-run splits
   it: the same ref is rebuilt on the same base with the **first half** of its members; the
   rest wait for the next batch, and a red half splits again. A red batch of **one** cannot
   split: that member ships serially and returns to its implementer as a class.
7. **Wiring.** If no workflow fires on a `ship-batch/**` push, the combined run can never
   arrive: `colab ship` says so and declines to serial — it never waits for it. Consumer
   CI opts in by adding `'ship-batch/**'` to a CI workflow's `push: branches:` — a copy of
   the current CI templates already fires there, since their `'**'` covers it (#384).
8. **[Hard — gate: colab ship --batch declines on red trunk]** **A red trunk still stops everything** except the cure/grant doors, and those apply
   **per member, never to a batch**: a red trunk declines the batch outright.
9. **Gathering, and the partner wait** (#555). A ship pass builds a batch from **every**
   candidate ready at that moment — re-read the set right before each `--batch` call, never
   reuse the list the pass started with. A lone ready candidate lands alone at once — as a
   batch of one — unless
   the repo declares [`ship-batch-wait: <duration>`](../../project.schema.md#ship-batch-wait--optional):
   then, with the lane otherwise idle (trunk's run finished, no batch in flight), it waits
   up to that window — counted from when it became ready, so it never restarts — for a
   partner, and lands alone after, still as a batch of one. The handbook gives no default and no ceiling: absent
   is no wait. A repo picks the value from its own history.
10. **Adaptive size** (#557): with [`ship-batch-steps`](../../project.schema.md#ship-batch-steps--optional),
   one step up after a green batch, one step down after a red one; no default steps.
11. **Speculative chain** (#605). `--onto ship-batch/<sha7>` builds the batch on an in-flight
   batch's head; the chain is kept only while it ends at a batch on trunk's tip, at most 3 deep.
   `--onto` is refused when the named batch has no combined run in flight or green, is not
   rooted at trunk's tip, or is already 3 deep. A child lands only once trunk's tip **is** its
   parent's head; a parent that is red, gone or rebuilt, or a trunk moved any other way,
   deletes the child (its run cancelled) and declines it. Every batch of a chain rooted at
   trunk's tip holds the lane, as one batch does. Why, and the edge rulings:
   [ADR 605](../../docs/adr/605-speculative-batch-chain-rationale.md).

`colab ship --batch` never waits: each call reads the remote, takes one step, and exits
`0` landed · `3` paused (wait on the printed run, bounded as any other CI wait, then run
the same command again) · `4` declined, nothing landed, ship the members one at a time (a
red of two or more: re-run or `--split`, step 6). Declining is never a silent fall-through to the serial path: that path's sync commit
still needs its own re-run, and landing it unseen is the thing this section exists to stop.

**Tuning — the repo's own history, read by `colab batch-stats`** (#554). No knob has a
handbook default, so a repo sets `ship-batch:`, `ship-batch-wait:` and `ship-batch-steps:` from
what `colab batch-stats [--since <window>] [--json]` reports for it — fill, first-attempt green,
reds, drops by class (each a `Ship-Batch-Dropped:` trailer on the batch head), **missed
partners** and queue wait; the metrics are defined in `tools/README.md`. On a `ship-batch` repo
`alone` (serial plus a batch of one, #580), not `serial`, tunes `ship-batch-wait`. It reads
git and CI only, so it answers the same on every machine.
