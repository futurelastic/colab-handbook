# CI lanes, integration profiles and runners

What `colab ship`, `colab release` and `colab promote` read from a repo's CI, the two lanes the
templates ship, the integration profiles, the artifact store and runner guidance. The contract these
serve is [CONVENTIONS.md §7](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607); what CI
runs and where is the repo's business. Moved verbatim from CONVENTIONS.md §7 by #635; each section
keeps its heading there as a stub. What lives in this directory, and why: [README](README.md).

## What ship reads — the CI contract (#607)

The rule: [CONVENTIONS.md, *What ship reads — the CI contract (#607)*](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607).

**The CI templates are guidance; the handbook enforces only what `colab ship` reads.** A copy may
differ from its template in any way: the audit prints that drift as a `▸` suggestion, never a fail
or warn, and `colab update` never exits 1 on it. The contract the audit does check: a run on
every push to trunk (above), on a branch push where `gate: authoritative: ci`, on `ship-batch/**`
where `ship-batch` is above 1, and a `Migration round-trip…` job where `migration-grant: reviewer`.
Ship counts push and pull-request runs only (or what `ship-gate-workflows` names); scheduled and
dispatched runs are set aside (`tools/lib/verify-runs.js`). Why: [ADR 607](../../docs/adr/607-ci-templates-guidance-two-lanes.md).

## Two lanes — light on every merge, heavy on official builds and nightly (#607)

The rule: [CONVENTIONS.md, *Two lanes — light on every merge, heavy on official builds and nightly (#607)*](../../CONVENTIONS.md#two-lanes--light-on-every-merge-heavy-on-official-builds-and-nightly-607).

- **Light** (`ci-<stack>.yml` → `ci.yml`), on every push: secret scan, build, typecheck/lint, the
  fast tests — about 5 minutes at p50. It is the lane ship reads. Since #724 the copy is a thin caller:
  the gate, the scan and the quick/full jobs run in the handbook's reusable `.github/workflows/ci-light.yml`,
  pinned to a release tag (templates/README.md, *The reusable light lane*). Its secret scan reads only the
  commits the run brings — a branch's commits not yet on trunk, or a trunk push's pushed range —
  never every fetched branch, so one branch's finding cannot red another branch's run (#716).
- **Heavy** (`ci-<stack>-heavy.yml` → `ci-heavy.yml`), never on a push: the whole suite,
  integration, browser/e2e, both configurations of a switched epic, load, and the secret scan of
  every commit trunk's tip reaches (job `secrets`, #716). It runs nightly on
  trunk's tip, and is skipped when trunk has not moved since the last green nightly. It runs at
  every official build: `release-tag.yml` publishes only on its green, and `release-auto.yml`
  finalizes a candidate only on its green run at that exact sha.
- **A red nightly is a trunk finding, not a merge block.** It opens one `trunk-red` issue per
  lane, naming the commits since the last green nightly.
- **The adopter marks heavy tests; an unmarked test is light**: a `test:heavy` script (Node), the
  pytest marker `heavy`, or the Pest/PHPUnit group `heavy`.
- **The trade-off:** a defect the light lane misses can sit on trunk for up to a day. A repo that
  cannot accept that declares another [integration profile](#integration-profiles--where-the-heavy-lane-runs-and-what-a-green-trunk-promises-610).

## Integration profiles — where the heavy lane runs, and what a green trunk promises (#610)

The rule: [CONVENTIONS.md, *Integration profiles — where the heavy lane runs, and what a green trunk promises (#610)*](../../CONVENTIONS.md#integration-profiles--where-the-heavy-lane-runs-and-what-a-green-trunk-promises-610).

`integration-profile:` in `project.yml` ([schema](../../project.schema.md#integration-profile-heavy-workflow--optional))
picks one shape. Every profile keeps the light lane on session branches; ship, release and promote read it.

| | `gated` | `qualify` | `release-heavy` (default) | `promote` |
|---|---|---|---|---|
| A landing (serial or batch) | waits on a **green heavy run at its sha** | light only | light only | light only, into `dev` |
| Heavy lane | every landing + release gate | trunk on a clock (the heavy cron, every few hours) + nightly + release gate | nightly (required) + release gate | at the `dev → main` promotion |
| Trunk promise | always heavy-green | heavy-red for at most one clock window | light-green; heavy-red until the next nightly | `dev` always heavy-green |
| A heavy red | blocks landing; a red wave splits toward the culprit | revert first, landings continue | a trunk finding naming the sha range; blocks the final | blocks the promotion |
| Meant for | trunk deploys or must always be shippable | tooling with many small landings a day | low-volume repos on a release train | repos already running `dev → main` for an approval gate |

- **Absent ⇒ `release-heavy`**, #607's shape: a repo that never declares changes nothing.
- **A final release needs the heavy lane green at its exact sha under every profile**, wherever the
  repo has one; still running (or not yet run) keeps the candidate testing. Only runs that vouch for
  the release count (#772): a scheduled nightly at the same sha — it runs when trunk has not moved
  since the cut, and it tests more than a release owes — is set aside, as `colab ship` sets it aside
  for a merge verdict, in the heavy-lane row and in ci-green / full-suite alike. This reads the same
  rows on a candidate route (`release finalize`, #772) and on a route that tags a final with no
  candidate (`deploy-tag-fast`, `library-fast`, #845): there the cut itself reads the heavy lane, and
  a nightly that started after a green run was dispatched for the release must not outrank it — and a
  nightly that ends red must not hold it. A release whose only heavy run is a nightly reads "no heavy
  run yet" and prints the start command.
- **On a Forgejo remote the heavy lane is read through the forge (#783).** The workflow file is looked
  for in `.forgejo/workflows/` first, then `.github/workflows/`; its runs are matched by that file and
  read from the forge's runs list, because a `workflow_dispatch` run posts no commit status. `colab`
  does not dispatch it there: the "start it" hint is the forge's dispatch call (`POST
  …/actions/workflows/<file>/dispatches`, the token named by its env var), never `gh workflow run`. The
  release rows keep #776's rule — a dispatch run still never clears a failed `ci-green` / `full-suite`.
- **`exposure: live` without `deploy: tag` may only declare `gated` or `promote`**: `qualify` and
  `release-heavy` allow a heavy-red trunk, and there the promotion deploys it. The audit fails it.
- **`release-heavy` is the higher-risk choice**: a red found late implicates the whole range, its
  authors usually gone — which is why its nightly is never optional.
- **`promote` is not for new repos.** For an approval gate prefer a merge queue on trunk, or a
  `release/x.y` branch cut from trunk.
- **Test tiers**, the vocabulary every profile uses: `smoke` (the dev machine) · `affected` (branch
  CI) · `integration` (a wave's cross-feature subset) · `full` (the whole suite) · `heavy` (e2e,
  multi-configuration, load). An adopter maps its tests with the [marker](#two-lanes--light-on-every-merge-heavy-on-official-builds-and-nightly-607); unmarked is light.
- **Revert first** (`qualify`, and `gated` when a red reaches trunk): bisect the red window with
  isolated re-runs of only the failing tests; retry a failure once before calling it red; revert
  automatically only a culprit an isolated re-run proved, otherwise a human or coordinator decides.
  The fixer gets a brief: failing tests, log excerpt and run link, culprit with the bisect proof,
  the original issue, a reproduction command, the flaky-or-real verdict, and the revert to re-land with a regression test.
- **Batch size:** start at 4–6; tune from the per-branch wave failure rate and the flake rate.

Why each shape, and why only `gated` changes ship: [ADR 610](../../docs/adr/610-integration-profiles.md).

## One verdict per tree — quick on branches, full once (#719)

The rule: [CONVENTIONS.md, *One verdict per tree — quick on branches, full once (#719)*](../../CONVENTIONS.md#one-verdict-per-tree--quick-on-branches-full-once-719).

Where each of the seven rules is kept today (rule 5 has two halves):

| Rule | Kept by | Reads as |
|---|---|---|
| 1. A tree's green run is reused where the tree lands | the reusable `.github/workflows/ci-light.yml` (#721, called through `templates/ci-call.yml`) and the light templates' `dedupe` guard: sha mode on a ref's first push (#418); tree mode on a trunk push (#493) and on a `ship-batch/**` ref's first push (#717) — sha first (#552), newest reusable first (#592) | `tree-already-green` notice naming the run relied on ([ci-gate](ci-gate.md)) |
| 2. Light on branches; full/heavy once per sha, where the profile says | the two lanes and [`integration-profile:`](#integration-profiles--where-the-heavy-lane-runs-and-what-a-green-trunk-promises-610) | the table above |
| 3. A schedule skips a passed sha; one dispatch per sha | the heavy templates' `plan` job: the nightly skips when its tip is the last green nightly's sha, or a green dispatched run of the same workflow tested it (#719); `colab ship` / `colab release` dispatch the heavy lane only when no run exists at that sha | `heavy-skipped` notice |
| 4. A trunk-only job never blocks reuse | a separate workflow, or `TRUNK_ONLY_JOBS` in the guard (#717) | — |
| 5a. A superseded run costs one quick slot: on a non-trunk ref (the refs `concurrency` cancels) heavy jobs start only after quick succeeded; a trunk run is never cancelled, never delayed | the reusable `ci-light.yml`: the full command as twins of one name — `full` (trunk ref, beside `quick`) and `full-staged` (any other ref, `needs: [dedupe, quick]`, only on quick's success); a hand-written copy stages its own heavy jobs the same way ([templates README](../../templates/README.md#the-reusable-light-lane--calling-instead-of-copying-721)) | `Staged start proof` in the handbook's self-test |
| 5b. A mid-session backup push starts no run; the hand-off push always does | the session: `git push origin HEAD:refs/backup/<branch>` mid-session — outside `refs/heads`, so no push workflow fires (the claim ref's mechanism, #550); [`code-wrap`](../../skills/code-wrap/SKILL.md) A5's push to the branch runs CI and deletes the backup ref | — |
| 6. A run that selected only part of its work says so; a selected run is never taken for the full run trunk is owed except where a working heavy lane pays for it (#877) | the mark steps `colab: selected checks` (never cited) and `colab: selected tests` (cited on trunk and `ship-batch/**` only under a heavy lane: profile absent/`qualify`/`release-heavy`, heavy workflow at that sha, newest scheduled run under 4 days old, not `live` without `deploy: tag`); a created trunk ref runs the suite | `tree-already-green … selected` notice (`ci-gate.md`) |
| 7. A branch selection compares with the last commit where the same job passed only when provably safe; otherwise the merge base with trunk, and every path when even that is unreadable or meaningless (#886) | `.github/actions/selection-base` (its script embedded byte-identically in `ci-light.yml`) and the four light caller templates' `changes` job: newest push run where every named job passed, no copied job, merge base with trunk unchanged, and no change since touching `.github/`, the selector paths or a toolchain/lockfile; else merge base; unreadable or unknown → everything | `kind`, `base` and why in the step summary; the filter's `::notice` when it falls open |

- **Called, the guard reads the same runs a copy did** (#721): a called workflow's `github` context is the
  caller's, so the run id and the workflow id are the caller's. Its jobs are listed as `<caller job> / <job>`,
  so #511's skip rule matches the guard and every `trunk-only-jobs` name exactly or as that ` / <name>`
  suffix. The audit reports a copied gate, and a gate that never skipped in its last 10 trunk runs, as
  drift ([handbook-sync §7](../../skills/handbook-sync/7-convention-drift.md#a-copied-ci-gate-or-one-that-never-skips-721)).
- **Rule 1 does not reach a branch's later pushes.** The guard is skipped at scheduling on a non-creating
  branch push, so a session's first real commit always gets a run of its own at its own sha (#418).
- **Under `gated`, a landing's light run may still be a reuse** — the landing's verdict is its heavy run
  at that sha; the light lane's skip only avoids testing the same tree twice.
- **Rule 5a's twins and #511** (#734): every green run now skips one of the two `Full (test, build)` twins,
  so #511 passes over a skipped job whose exact name a *successful* job of the same run also carries. A
  skip-chained run is still refused — its suite jobs have no twin that ran. Same predicate as the caller's
  `cancel-in-progress` (a ref outside `trunk-branches`): the stage applies exactly where a run can be
  cancelled. A red `quick` on such a ref leaves full unrun — that push's verdict is already red.
- **No settle step before the stage — measured, not guessed** (#734). On the busiest self-hosted repository's
  main CI over 7 days (95 cancelled push runs that had a successor), the next push to the same branch came a
  median 16 min after the cancelled run started (p10 9 min, p90 33 min); only 4 of 95 came within 5 min. A
  settle long enough to cover the typical gap would delay every branch verdict by a quarter of an hour, and
  one short enough not to would catch almost nothing. What the stage saves is `quick`'s duration × the heavy
  jobs' width on *every* cancelled run, plus the whole run when the cancel lands during `quick`; the larger
  lever is rule 5b — a backup push that starts no run at all.
- **A backup ref is not secret-scanned until the hand-off push** (rule 5b). The scan is detective either way —
  a pushed secret is on the remote before any CI sees it — so the pre-commit hooks stay the preventive layer;
  the hand-off push scans the same commits (#716's range).
- **`TRUNK_ONLY_JOBS` names jobs outside the gate only.** A cited branch run that skipped one of them is
  still reused, because that job's `if:` never reads the guard's `tested` output and so runs on trunk
  anyway. A suite job, or any job behind the gate, must never be listed: trunk would then skip it a second
  time — exactly what #511 refuses. Empty (as copied) keeps #511 unchanged. A workflow of its own is
  simpler and needs no list.

## A red lane stops costing — one issue after a day, a brake after three reds (#809)

A trunk lane that stays red keeps running at full price on every push and every night until someone
owns the fix, and the light lane files nothing when trunk goes red. The heavy templates carry two
rules, both read from GitHub, neither a daemon:

1. **Red for more than a day ⇒ one issue.** The nightly's `lanes` job reads the latest trunk-push
   runs of each lane in `TRUNK_LANES` (default `ci.yml`). A lane red for more than `RED_AFTER_HOURS`
   (24) files one `trunk-red` issue titled `Trunk lane red: <workflow name>`, or comments on the open one
   with the newest red run and the count in a row. The heavy lane itself files at its first red nightly
   (`report`) and comments on the open issue the same way.
2. **Brake after `BRAKE_AFTER` (3) reds.** The scheduled trigger skips the suite (`heavy-braked` notice)
   when the lane's `trunk-red` issue is open and its last 3 scheduled runs were red. A scheduled run the
   brake or an unmoved trunk skipped is passed over, so the count survives the skipped nights; a run that
   ran and passed ends it. **Closing the issue lifts the brake** — the issue body says so — and the next
   scheduled run runs; if it is red again a new issue opens and the brake returns after that one more run.
   Only the clock stops: a dispatch, an official build (`release-tag`, `release-auto`) and a `gated`
   landing run as before.

Both fail closed on reading: an issue list or run list that cannot be read runs the suite (never skips on
doubt) and fails the `lanes` job, so a silent miss is never taken for "nothing red".

## Path filters — browser and e2e jobs follow what the push touches (#808)

The light caller templates carry a `changes` job beside the call. On a branch push each class's job
takes its selection base from the shared `.github/actions/selection-base` step (rule 7 above): the newest
commit on the branch where that same job passed, when that is provably safe, otherwise the merge base
with trunk. It lists the files changed since that base and sets `browser` and `e2e` from per-class globs
(`EDIT:`). On a trunk ref both are `true`; so they are on any unreadable, unknown or unsafe base, or a
diff of 300 paths or more — the compare API returns at most 300 files and cuts a longer diff silently
(fail open). A job gated on a flag is *skipped*, not failed: `changes` never skips, so a run is never
wholly skipped (which ship reads as not-green), and the skipped job is named in `trunk-only-jobs` so the
dedupe gate reuses the branch's verdict (#511) while the job itself runs on the trunk push.

Real-browser tests belong in the `browser` job behind `changes`, never in `full:` — they cost minutes on
every push, and the filter keeps them off pushes that cannot move a page. `ci-node.yml`'s example paths
include an edge-worker folder (`functions/*`), since a worker can change the HTML a page serves; tests
that live beside the worker often check pages, so choose the globs by what a test visits, not by the
folder it is in (#878).

## Fast CI from day one — the missing rules (#880)

The rules the [day-one checklist](../../templates/README.md#fast-ci-from-day-one-880) links that had no
page of their own.

### A job waits only for what it needs

A `needs:` entry is for an output or an artifact the job consumes, not for the suite to finish first. The
one deliberate exception is the light call's staged `full` twin on a non-trunk ref (#734): a superseded
branch run should spend one quick slot, never a full slot. A filtered browser/e2e job waits on `changes`
alone, even though a red build may then occupy a browser runner — the path filter keeps that rare.

### Inside a job, cheap and often-failing first

Order the steps so a lint/typecheck/secret-scan failure stops the job before an expensive install or
build. The templates' `quick:` and `full:` commands are the same idea; put the fastest failure first.

### Cache what every job installs or compiles

A job that installs dependencies or compiles the same output as every other job should restore it from
the first job's cache instead of repeating the work. The templates' package caches (npm, pip, Composer)
run on GitHub-hosted runners only — a remote cache measured as a loss on self-hosted runners (#512).
Compiled output belongs in your own artifact store ([#601](#ci-artifacts--your-own-store-not-the-allowance-601)),
keyed on the inputs that produced it.

### Fault-planting tests run only when the checker changes

A test that plants a fault to prove a checker rejects it costs the same as the checker and proves
nothing new on an unrelated change. Run it when the checker (or the fault fixture) changes — not on
every push; name it so the path filter or a dedicated job can select it.

### Budget each job's time, and shorten the one that ends last

Give every job a `timeout-minutes` budget and notice when its duration grows. Shorten the job that ends
last, ranked by waiting time first and machine time second — making any other job faster does not shorten
the run. Check what runs before the tests: keep shared setup small, and use a simulated browser only for
the tests that need one. Measure queue and work separately
([Self-hosted runners](#self-hosted-runners--capacity-is-the-agent-count-not-the-machine-355)).

## Test reports — one JSON line per test file (#882)

Five self-contained reporters in `templates/` write one machine-readable record per test file when
`COLAB_TEST_REPORT_DIR` is set on the runner. The steps inherit the variable; a job inside
`container:` does not see it, and a task runner that strips unknown variables hides the switch
silently. The reporters are examples: wire one only by committing the file and its wiring together,
because a reporter that cannot be loaded turns the run red.

- **Unset or empty:** no file and no notice. Only a set folder is checked.
- **Bad folder:** relative path, missing folder, not a folder, or not writable: no file, and one
  notice line starting `::notice title=test-report::<reason>` (a fixed reason and an error code such
  as `ENOENT`, never the folder path or an error message). The folder is never created. The
  not-writable check looks at permission bits, so running as root does not turn it into a pass.
- **Writing:** lines are kept in memory and written once at the end through a temp file in the same
  folder, renamed to `<run>-<attempt>-<job>-<runner>-<pid>-<random>.jsonl` with each part cleaned to
  `[A-Za-z0-9._-]`. No lines, no file. A cancelled or killed job leaves no report.
- **Never red:** every hook body, constructor and the final write is guarded. The first error turns
  the reporter off and leaves one notice at the end; the run's exit code is unchanged.
- **Tests:** `.github/workflows/test-report-examples.yml` installs the real runners and runs
  `tools/lib/ci-template-test-report.test.js`, which builds small projects and checks every row
  below. Copy a project from the test file if you want a runnable example.

**Format, version 1.** One JSON object per line, keys in this order:

```json
{"v":1,"runner":"vitest","repo":"acme/shop","run":"123","attempt":1,"job":"full","file":"src/cart.test.ts","result":"pass","duration_ms":1840,"setup_ms":1510,"retries":0,"selection":"full","reason":"no-report"}
```

| Key | Meaning |
|---|---|
| `v` | format version, `1` |
| `runner` | `node`, `vitest`, `jest`, `pytest`, or `phpunit` (Pest reports as `phpunit`) |
| `repo`, `run`, `attempt`, `job` | ids from `GITHUB_REPOSITORY`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_JOB`; null outside Actions. `attempt` is an integer or null; `job` is the job **id** (matrix shards share one) |
| `file` | test file path relative to `GITHUB_WORKSPACE` (else the working folder) after resolving links, with `/`; a file outside it is dropped and counts as the one notice (`outside-workspace`) |
| `result` | `fail` if any test or hook failed or the file did not load; `skip` if nothing ran; else `pass`. A pass on retry is `pass` with `retries` above 0 |
| `duration_ms`, `setup_ms` | rounded integers, `duration_ms` includes `setup_ms`; null where the runner gives no number, never a made-up 0. Under parallel workers this is worker time |
| `retries` | retry count, or null where the runner gives no number |
| `selection`, `reason` | how the run's selection mark was decided, from the table below |

One line per file per reporter process. The same file in two Vitest or Jest projects is merged:
times and retries added (null if either is unknown), worst result kept.

**Wiring and tested versions.**

| File | Runner and versions tested | Wiring |
|---|---|---|
| `test-report-vitest.mjs` | Vitest 3.2.7 and 5.1.2 | Name `default` too (and `github-actions` if wanted): a named reporter replaces the default list. `test: { reporters: ['default', './.github/test-report/vitest.mjs'] }`; lines are built in `onTestRunEnd` |
| `test-report-jest.mjs` | Jest 29.7.0 and 30.5.2 | `reporters: ['default', '<rootDir>/.github/test-report/jest.mjs']` in the Jest config |
| `test-report-node.mjs` | Node 22.23.5 and 24.24.0 | Every `--test-reporter` needs its own `--test-reporter-destination`; the report yields no text: `node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./.github/test-report/node.mjs --test-reporter-destination=stdout` |
| `test-report-pytest.py` | pytest 9.2.0 with pytest-rerunfailures 16.7 and pytest-xdist 3.9.0 | Copy as `colab_test_report.py`; `PYTHONPATH=.github/test-report pytest -q -p colab_test_report` |
| `test-report-phpunit.php` | PHPUnit 11.5.56 with Pest 3.8.7 and PHPUnit 13.4.7 with Pest 5.5.0, on PHP 8.5 | Add to Composer `autoload-dev.files` and run `composer dump-autoload`, then `<extensions><bootstrap class="ColabTestReportExtension"/></extensions>` in `phpunit.xml`. Works for Pest too |

**What each runner gives.**

| Runner | `setup_ms` | `duration_ms` | `retries` |
|---|---|---|---|
| Vitest 3, 5 | environment + prepare + collect + setup | those plus the tests' `duration` | sum of `retryCount` |
| Jest 30 | environment + both setup-file phases; import time not included | `end` minus `loadTestEnvironmentStart` | `invocations` minus 1, summed |
| Jest 29 | null | `end` minus `start` (setup files and `environment.setup()` inside, building the environment not) | `invocations` minus 1, summed |
| node:test 22, 24 | file-level time minus the summary's time; null without a summary | file-level time | null |
| pytest | module import plus setup phases; under xdist, setup phases only | the same import time plus all test phases | count of `rerun` outcomes |
| PHPUnit, Pest | class suite start to first test start, plus each test's prepare time | class suite start to the last test's finish | failed attempts on PHPUnit 13; null on 11 |

- **Jest** picks the row by whether `perfStats.setupFilesStart` exists, not by a version string.
  All times 0 on an unloadable file are written as null.
- **Vitest** writes `fail` when the module's state is `failed`, whatever the tests read. A module
  with errors and no tests is written with null times.
- **PHPUnit** makes a file `fail` on `BeforeFirstTestMethodErrored`. A file that fails to load
  aborts the whole run, so no report is written. PHPUnit 13 event classes are registered only when
  they exist; PHPUnit 12 is not tested.
- **pytest** writes `fail` for a failed collection and `skip` for a skipped one (module-level
  skip). A file that neither ran nor produced a failed or skipped collection gets no line.
- **node:test** without process isolation (`--experimental-test-isolation=none` on Node 22,
  `--test-isolation=none` on Node 24) has no per-file events: no lines, one `no-isolation` notice.
- **PHPUnit parallel:** `--parallel` is not supported. Times compare within one runner and major
  version, not across them.

**Selection.** Read from `$GITHUB_OUTPUT` at the end of the run, by the same rule as the `Full`
script. A selector writes its `selected=` line **before** the tests start, in the same step.

| Found | `selection` | `reason` |
|---|---|---|
| any `selected=` line other than `selected=false` | `selected` | `marked` |
| only `selected=false` | `full` | `reported` |
| no line, `COLAB_SELECT_BASE` non-empty (#886) | `selected` | `base-no-report` |
| no line, no base, or the output file path is set but unreadable | `full` | `no-report` |

**Limits.** A report never changes the job result. Branch code can write anything into the folder,
so collectors treat lines as data. The node:test reporter cost 343 ms on a suite of 295 test files
(this repo's unit suite, 2027-01-01); the other four are not timed on a real suite, and their
headers say so. A deadline or budget that needs a report should treat a missing report as unknown,
never as "all passed". Notice reasons are fixed:
`folder-relative`, `folder-missing`, `folder-not-dir`, `folder-not-writable`, `outside-workspace`,
`no-isolation`, `internal-error`, `write-failed`.

## CI artifacts — your own store, not the allowance (#601)

The rule: [CONVENTIONS.md, *CI artifacts — your own store, not the allowance (#601)*](../../CONVENTIONS.md#ci-artifacts--your-own-store-not-the-allowance-601).

**Files passed between jobs go through a store the organisation owns, not GitHub's capped
artifact allowance** — `.github/actions/artifact-store/`, one for one with the official actions
(`mode: publish` for release files, `object` for a runner with no bash and no S3 client):
[`docs/artifact-store.md`](../../docs/artifact-store.md).

## Self-hosted runners — capacity is the agent count, not the machine (#355)

The rule: [CONVENTIONS.md, *Self-hosted runners — capacity is the agent count, not the machine (#355)*](../../CONVENTIONS.md#self-hosted-runners--capacity-is-the-agent-count-not-the-machine-355).

The templates assume GitHub-hosted capacity: every job gets a fresh machine the moment
it is queued. **A self-hosted runner breaks that assumption, and a flow copied unchanged
spends most of its wall time waiting rather than working.** Why, with the measurement: [ADR 539](../../docs/adr/539-ci-toolchain-rationale.md).

- **A repo's capacity is how many agents it has, not how big the host is.** One agent
  runs one job at a time for that repo, whatever the host has spare.
- **Measure queue and work separately, at job and step level.** Run duration
  (`created → updated`) adds the two together, so a slow suite and a starved runner read
  identically. Compare each job's `startedAt` with the run's creation time, and each
  step's duration with the job's, before you optimise either.
- **Where the merge gate waits for a completed trunk run, give trunk its own agent.**
  Branch runs that are informative only must not delay the one run a merge waits for.
  Use **disjoint** label sets: trunk → the `trunk` class, everything else → `quick` or
  `full`, chosen in `runs-on` with an expression on `github.ref`
  ([*Runner classes*](#runner-classes--moving-a-pool-from-host-labels-720)). Until that lane
  exists, a single shared agent is also why a copied template's every-branch trigger
  goes back to trunk-only, with `pull_request` restored ([*Branch CI*](ci-gate.md#branch-ci--the-candidates-own-run-read-as-a-class-314), #384, #512). Two traps:
  - **A label no online agent carries leaves the job queued forever, with no error.**
    Register the agent before merging the routing, and change the routing in the same
    change that retires the agent.
  - **Route every job of a trunk run, including non-blocking ones.** A run is not
    *completed* until its last job is, and `continue-on-error` does not change that.
- **With few agents, every job is a queue slot.** A 13-second job (a secret scan) that
  sits in its own job costs one more wait per run. Fold it into the main job as its
  first steps; it still runs on every run and still fails the job before any test
  starts. The main job must check out full history: the scan computes its range against
  trunk, and both ends of it must be in the clone (#716). Split jobs
  out again only when there are enough agents to run them side by side.
- **Never run the same check twice in one job.** Drop the copy whose removal breaks
  nothing; a test that pins the test script's shape decides which one that is.
- **Test parallelism follows the cores the runner *exposes*, but more cores only help a
  CPU-bound suite.** Runners that size their concurrency from `os.availableParallelism()`
  (node:test does) are capped by the container's core limit, not by the host's. Raising
  that limit is cheap on a memory-bound host, and it is not a speed-up you can assume. Before you count on a gain, compare the batch's wall time with the CPU it
  actually used.
- **Cap test-runner workers in CI with a fixed number. Size it to the slot's memory,
  not to the CPUs the job can see (#478).** The bullet above assumes the slot limits
  cores. Many slots limit only memory: they run as a memory-capped cgroup, and the
  job's tmpfs work dir (`node_modules` included) counts against that cap. The job
  still sees every CPU on the host. A runner that sizes its pool from
  `os.availableParallelism()` (vitest, jest, node:test, playwright; pytest-xdist
  `-n auto` and parallel PHPUnit do the same) then starts one worker per *host*
  core, so the worker count changes when someone upgrades the host.
  - The fix is a cap in the test config, read from CI so that local runs keep
    their full parallelism: vitest `maxWorkers: process.env.CI ? 4 : undefined`,
    jest `--maxWorkers=4`, node:test `--test-concurrency=4`, playwright
    `workers: process.env.CI ? 4 : undefined`. Pick the number from the slot's
    memory divided by one worker's peak, with room left for the work dir. Do not
    use the core count.
  - If a suite that used to be green starts timing out on a self-hosted pool with
    no code change, check the slot's memory pressure (`memory.events` `high`) and
    the worker count before you widen any timeout.
- **Before adding an agent, check the runner's disk as well as its memory.** Each agent
  brings its own runner install and workspace (GBs for a Node repo). On a
  memory-bound host, a second agent inside an existing runner container buys the same
  concurrency as a new container, without a second OS's overhead.
- **A persistent runner never resets, so tests must clean up after themselves.** A test
  that makes a temp dir and never removes it leaks on every run. The same persistence
  makes a hosted cache action redundant: the package cache is already on disk.

## Runner classes — moving a pool from host labels (#720)

The rule: [CONVENTIONS.md, *Runner classes — `runs-on` names a job class, never a host (#720)*](../../CONVENTIONS.md#runner-classes--runs-on-names-a-job-class-never-a-host-720).

**Which class each template job takes**, once a private repo goes self-hosted (every template
ships `ubuntu-latest`, and each `runs-on` line's `EDIT:` names its class):

| Job | Class |
|---|---|
| `dedupe`, `gitleaks`, the light-lane `build` (ci-node/python/laravel) | `quick` or `full` on a branch — `quick` only when the whole job keeps quick's promise; `trunk` on trunk |
| a service-container job (the Laravel database, the migration round-trip) | `e2e`, on every ref |
| the heavy lane's suite (`*-heavy.yml`) | `e2e` with service containers, `browser` when browser-driven, else `trunk` |
| the heavy lane's `plan`, `secrets`, `report`, and the release jobs (`release-tag.yml`, `release-auto.yml`) | `trunk` — they run only on trunk or a tag |
| deploy, publish/signing, `deploy-xserver.yml`, Windows/macOS builds | their own restricted label, outside the classes; a job that runs `docker` also names a `docker` label, for example `[self-hosted, linux, docker]`, never a pool label alone |

The ref expression, for a job that takes `trunk` on trunk and `full` elsewhere:

```yaml
runs-on: ${{ fromJSON(github.ref == 'refs/heads/main' && '["self-hosted","trunk"]' || '["self-hosted","full"]') }}
```

On a repo with its own capped lane, every list gains the lane label: `["self-hosted","<repo-lane>","trunk"]`.

**Moving a pool off host labels is additive, in four steps.** A runner reads its labels only when
it starts, so each label change needs an idle restart of each slot.

1. **The class names are fixed** — the table in CONVENTIONS §7.
2. **The pool adds the class labels beside the host labels** it carries today, restarts each slot
   while it is idle, and confirms each class is online.
3. **Workflows switch to class labels**, one repo at a time, and only to a class the pool has
   confirmed. A job asking for a label no online runner carries stays queued forever and never
   fails.
4. **The pool drops the host labels last**, once no adopter's workflow names one. A host label is
   kept only until every adopter has moved.

**Memory decides between classes.** A slot's memory cap counts the job's in-RAM work directory.
Put a job that peaks above about 8 GB on `browser` (or a heavier class the pool defines), never on
`quick` or `full`.
