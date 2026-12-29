---
name: release-rung
description: "The manual fallback and explainer for ONE repo's release rung (CONVENTIONS.md §6), for when the release workflow cannot run: decide whether a release is owed and at what bump, cut the -rc candidate, watch its test period, respect a release-hold veto, take the final. Triggers: 'cut a release', 'is a release owed', 'release candidate', 'finalize the release'. Never tags by hand."
---

# release-rung — trigger → bump → candidate → test period → final

**Local policy for this repo** (#520) — optional, one file per skill:

!`cat .colab/skills/release-rung.md 2>/dev/null || echo "(no local policy for release-rung in this repo)"`

If `.colab/skills/release-rung.md` exists in this repo, read it before continuing. Local policy
refines this skill for this repo and wins over the text below where they differ. It never
changes a `colab` gate. **Role guide (#642):** what to decide is in the **by hand** guide — [`guides/by-hand.md`](../../guides/by-hand.md), *Release*; this skill keeps its name and triggers, and its body stays the reference for *how*.

The release rung of [`CONVENTIONS.md` §6](../../CONVENTIONS.md#6-releases) says who may cut a tag.
**The release workflow drives it; this skill is the manual fallback and the explainer** (#426).
The commands decide either way; this skill sequences them by hand and writes the judgement they
cannot.

## Fallback, not driver — check the workflow first

A repo that tags carries [`templates/release-auto.yml`](../../templates/release-auto.yml):
a green CI run on trunk tries a candidate (`colab release cut --auto`), a daily run tries to
finalize (`colab release finalize --auto`), and the same run publishes what it tagged. When that
workflow is in place and running, it is the release rung, and a hand-driven pass beside it only
races it.

**Before stage 0, look:** `gh run list --workflow release-auto.yml -L 5` (or whatever the repo
named its copy).

| What you find | What this skill does |
|---|---|
| Recent runs, finishing | **Explain, don't drive.** Read `colab release finalize --dry --json` and report the state (stage 3's table says what each one means). Cut nothing, finalize nothing. |
| No such workflow in the repo | Drive stages 0–4 by hand, and say in the report that the workflow is missing — copying it in is the durable fix ([`handbook-sync`](../handbook-sync/SKILL.md)). |
| Present but disabled, or not run for longer than its schedule | Drive by hand; report that it is not running. |
| Its last run failed with no verdict (a crash, `gh` unusable) | Drive by hand from the stage its output reached; report the failure. A *refusal* is not a failure — that is the workflow's ordinary output, and it means there is nothing to do. |

Driving by hand runs the same commands the workflow runs, re-checked at the moment they run, so
the next workflow run picks up from where this pass left off. The two paths never disagree about
the state; they can only race on a write, which is why "explain, don't drive" is the default
whenever the workflow is alive.

- [`colab release cut`](../../tools/README.md#release-cut-candidates) makes a candidate.
- [`colab release finalize`](../../tools/README.md#release-finalize) takes it the rest of the way.

Nothing here tags on its own authority, and no step works around a refusal.

**Who runs it.** A coordinator session scoped to one repo, when the table above says to. A scheduler may *start* such a session
([*Scheduled drivers*](../../CONVENTIONS.md#scheduled-drivers--provenance-and-autonomy-meet-a-caller-that-is-not-a-person)),
but the scheduler never tags anything itself. `code-ship` never runs this skill as a side effect:
ship merges branches, and this skill cuts tags.

**Cheap to re-run, and meant to be.** There is no daemon. The test period ends while nobody is
watching, and the next run notices. Each run re-measures everything, so a run that finds nothing
new reports one line and stops.

## Where the state lives (read once, it explains every stage)

| Fact | Lives in |
|---|---|
| The candidates | annotated `vX.Y.Z-rc.N` tags on origin, made by `colab release cut` |
| The version's record | **one tracking issue per version**, title `release: vX.Y.Z`, whose body opens with `<!-- colab:release version=vX.Y.Z -->`. `colab release finalize` opens it on its first run for that version. Every rc.N of that version reuses it. |
| The human veto | the **`release-hold`** label on that issue. It is part of the convention label set, so `colab labels --ensure` creates it. |
| A regression against the candidate | a `blocked_by` edge on that issue (`colab blocked <tracking> --by <regression>`) |
| When the test period started | the later of the candidate tag's date and the issue's creation time |
| Whether trunk stayed green | re-read from GitHub's run list on every run, never stored |

The tracking issue is a **record, not a unit of work**. Never claim it, never start it, never
put it in a triage bucket as work.

## 0. Row — does this repo have a rung to walk?

**Reads:** `colab release finalize --dry --json`, first check (`release-policy`) and `row`.

**Refuses (stop, one line):**
- `no-tags` (exposure `none`/`self`): nothing consumes a tag.
- `live`: the promotion is the deploy and stays human.
- `unmatched`: fail closed, and a human tags.
- An invalid `release:` block. Report its findings verbatim.

`final: auto` vs `final: human` in the same output decides how stage 4 ends. Say which one
applies in the report.

## 1. Trigger — is a release owed, and which bump?

**First, is a candidate already in flight?** If `state` in step 0's output is `testing`, `held`,
`needs-new-candidate`, `refused` or `candidate-ready`, skip to stage 3. Never cut a new
candidate while one is `testing`: on a busy trunk that would restart the test period forever,
and the release would never finalize.

**Reads:**
- `colab release cut --dry --json`, its `suggestion` and `version` fields. It computes the
  bump since the last **final** tag from Conventional-Commit types: `fix` → patch, `feat` →
  minor.
- On a `deploy: tag` repo, also `colab release-status --json`, for the unreleased gap and its
  flag. That command answers n/a on every other repo, so it is not the source of the bump.
- The finished epics since the last final: closed issues carrying
  `<!-- colab:switch name=… role=remove -->`. A finished epic means **minor**
  ([*Switched epics*](../../CONVENTIONS.md#switched-epics--concurrent-unfinished-features-336)),
  even when the commit types alone say patch.

**Does:**
- Confirms the bump or overrides it. An override is `--bump minor --reason "epic #N switch
  removed"` (or `patch`), and the reason is recorded on the tag.
- **Reads the diff since the last final, not only its subjects**, for the breaking change the
  types don't reveal: a destructive schema change, a config-format change, an API contract
  change. A breaking change pre-1.0 ships as a minor. On a ≥1.0 repo it means **stop**: a
  major is a human decision, so report what you found and cut nothing. The one `0.x` exception
  is a live `release.first-stable` decision, whose recorded ruling sets the fixed step to
  `v1.0.0` (its candidate still owes `MIGRATION.md`'s `v1.0.0` section when breaking).

**Refuses:**
- No bump owed (docs/chore only).
- A major, in any form — except the `v1.0.0` candidate under a live `release.first-stable`
  decision (`release-policy` passes; the final stays a person's go).
- No final tag yet: the first version is a human's to choose — unless a live
  `release.first-stable` decision records `v1.0.0` (`release.first-stable: <N>`).

## 2. Candidate — cut it, open its record, draft its notes

**Does, in order:**
1. Run `colab release cut --json`, with `--bump … --reason …` only if stage 1 overrode the
   bump. On a refusal, report every failed `condition` with its `detail`, and stop. Cut refuses
   on all of these:
   - `release-policy`
   - `prerelease-trigger` (a deploy workflow would fire on the candidate)
   - `version`
   - `already-candidate`
   - `ci-green`
   - `full-suite`
   - `schema-additive`
   - `switch-dependencies`
2. Run `colab release finalize --json`. On a new version this opens the tracking issue and
   posts the candidate's "test period starts" event. Its `state` will be `testing` (or
   `candidate-ready` on a human-final row, or for a `v1.0.0` candidate on any route,
   once everything else passes).
3. Post the release-notes draft on the tracking issue, as one comment:
   - the output of `colab release-notes <last final>..<candidate>`;
   - the bump chosen and why;
   - each breaking change found, or that none was and what was checked (§6: "put the reasoning
     in the release notes").

**Refuses:** whatever `cut` refuses. Never create or push a candidate tag any other way.

## 3. Test period — re-run, read the state, act on exactly that

**Reads:** `colab release finalize --json`, its `state`, `checks`, `periodEndsAt` and `handoff`.

**Does, by state:**

| `state` | What this skill does |
|---|---|
| `testing` | Report when the period ends (`periodEndsAt`), or which trunk run is still in flight. Stop. |
| `held` | Report who holds it and on which issue (the `release-hold` check names it). Stop. **Never remove the label, never comment asking for it to be removed.** A hold ends when a human lifts it. |
| `needs-new-candidate` | A regression was fixed after the period began, or trunk went red during it. Once the fix is on main and trunk is green, go back to stage 2. `cut` issues `-rc.N+1` of the same version (or a new version if the bump changed), and its period starts afresh. If the fix is not on main yet, report the blocker and stop. |
| `refused` | Report every failed required check. A later run may clear it (a trunk run re-run, an open regression closed). Nothing to force. |
| `candidate-ready` | Stage 4, human branch. For `v1.0.0` this is every route, automatic rows included — report the handoff command verbatim and stop. |
| `finalized` | Stage 4, automatic branch (never a `v1.0.0` final, #869). |
| `already-final` | Report it. The command has closed a stale tracking issue. |
| `no-candidate` | Back to stage 1. |

A regression found during the period is recorded by whoever finds it, with `colab blocked
<tracking> --by <regression issue>`. This skill may add that edge when it finds an open bug that
names the candidate. It **never clears one**.

## 4. Final

**Automatic row** (`final: auto`, only `exposure: released` with `production: null` and
`deploy: none`):
- **A `v1.0.0` candidate is never automatic (#869):** `release finalize` stops at
  `candidate-ready` and hands over the human command — follow the human row below.
- **Does:** when stage 3 reads `finalized` in a `--dry` run, run `colab release finalize --json`
  for real. It re-checks everything at that moment. Then it tags an annotated `vX.Y.Z` on the
  candidate's commit, pushes it, and closes the tracking issue.
- **It also tells every issue the version carries** — each `Closes`/`Fixes`/`Resolves #N` in a
  commit since the previous final — with one comment, `Released in vX.Y.Z` (#426). For a repo
  others install, merged is not delivered; that comment is how a reporter learns which version
  has the fix. The command posts it, never you, and its `--json` `announced` field lists who was
  told and who could not be read. A run that died between the tag push and these comments is
  finished by the next run, which reads `already-final` and posts only what is missing.
- **Then publish the GitHub Release:**
  - `colab release finalize` publishes it itself, in the run that tags — marked latest, the grouped
    release-notes summary, plus GitHub's own generated notes on GitHub (`--generate-notes`,
    #803, #813).
  - A repo carrying `templates/release-tag.yml` publishes it on the tag push.
  - A repo carrying `templates/release-auto.yml` already published it in the run that tagged.
  - On the handbook itself, its own `release-auto.yml` publishes in the same run (#428);
    `scripts/release.sh vX.Y.Z` is the fallback and the fleet reconciliation — it finds the tag
    (and any Release) already there and resumes from its publish-and-reconcile step.
  - Anywhere else, use §6's manual fallback line.

**Human row** (`final: human`: `deploy: tag`, `deploy: manual`, or a `release:` block that
narrowed it):
- **Does:** relay the `handoff` string from `colab release finalize --json` to the human,
  verbatim, and stop. The command has already posted it on the tracking issue. Running it is
  the human's act. It requires the human flag and `--answered-by`, pins the exact candidate
  with `--tag`, and re-checks everything before tagging.
- **The page comes from that same command, not a separate step.** In the run that tags the final
  the command publishes the GitHub Release (or the forge's own release object), marked latest,
  with notes built like an automatic final's — the grouped summary since the last final, plus
  GitHub's own generated notes on GitHub (`--generate-notes`, #803, #813). A repo also carrying
  `templates/release-tag.yml` may publish the page on the tag push first; an existing page is left
  as it is, so nothing is raced or overwritten. No hand step publishes the page.
- **Refuses:** everything past the handoff, except the owner's own card answer below. Copy the
  command into the report, never into a shell.

**One exception — the owner's own card answer (#805).** When the owner will not type the
handoff, this session may raise a decision card instead and run the handoff itself, **only** on
the owner's answer in that same session, choosing the release option for that exact candidate
tag. Every part is required:

- **Raised and answered in this session.** The session that runs the handoff holds the owner's
  answer itself — a go relayed from another session, a chat line, or a comment on the tracking
  issue does not count. The owner is at this session; a headless or scheduled run never takes
  this door.
- **That exact candidate tag.** The card names the repo and the candidate tag, and the chosen
  option releases the candidate stage 2 cut. Any other answer — hold, ask again, no release —
  closes the card, comments on the tracking issue, and changes nothing.
- **`--answered-by` records the owner and the card id**, e.g. `--answered-by "<owner> (card <id>)"`.
- **The card leads with what changed** since the previous final: the issues closed by commits
  since that tag, one plain line each, `Change | Kind` with Kind `New` or `Fix` — every `New` row
  before any `Fix` row, then internal work as one count row. It also states, in one plain line,
  what waiting costs. It leaves out the sha, the gate state, the dates and the checks list unless
  something is wrong.

Without such a card answer, nothing changes: relay the handoff, stop.

## Never

- `git tag` or a tag push by hand, for a candidate or a final. The commands are the only path.
- Drive the rung by hand while the release workflow is alive — explain its state instead.
- Post `Released in vX.Y.Z` on an issue by hand. `colab release finalize` posts it, once.
- Set the human flag yourself, or finalize a human-final row on a human's behalf — the owner's
  own decision-card answer in this same session (§4) is the one exception.
- Remove `release-hold`, clear a `blocked_by` edge, or close a tracking issue by hand.
- Cut a major — the one exception is cutting the `v1.0.0-rc.N` candidate while a recorded
  `release.first-stable` decision is live; never record or revoke that decision, and never give
  the `v1.0.0` final go yourself.
- Cut a new candidate while the current one is `testing`.
- Run as part of `code-ship`, `code-wrap` or `code-sweep`, or promote anything.

## Report

One block per run:
- whether the release workflow is running, and so whether this pass explained or drove;
- the repo and its rung row (`final: auto|human`);
- the candidate tag and the tracking issue number;
- the `state`;
- for `testing`, the period end; for `held`, `refused` or `needs-new-candidate`, each failing
  check's detail; for `candidate-ready`, the handoff command; for `finalized`, the final tag,
  where its Release was published, and which issues were told `Released in` it.

A run that changed nothing since the last one says so in one line.

## Full former `description:` — kept verbatim (#799)

The front-matter `description:` is now the ≤400-byte trigger summary the loader reads (#799). The fuller text it used to carry is kept here verbatim, because the rule is move, never drop:

> The MANUAL FALLBACK and explainer for ONE repo's release rung (CONVENTIONS.md §6). The driver is the release workflow (templates/release-auto.yml: `colab release cut --auto` on green trunk, `colab release finalize --auto` daily, publish in the same run); run this skill only when that workflow cannot run — not copied in yet, disabled, a runner outage, a failed run to finish, or a human asking what the rung is doing and why. Walks it from a coordinator session: decide whether a release is owed and at what bump, cut the -rc candidate through `colab release cut`, watch its test period, respect a human's release-hold veto, cut a new candidate when a regression lands, and take the final — tagged by `colab release finalize` where the rung row makes it automatic, handed to a human as one command where the final reaches production. No daemon: every run re-measures from git and GitHub, and the only stored state is the version's tracking issue. Never tags by hand, never a major, never removes release-hold. Trigger phrases: 'cut a release', 'is a release owed', 'release candidate', 'finalize the release', 'check the release', 'how is the candidate doing', 'is the test period over', 'tag the final'; and — when this session's last act was a release-rung pass — the re-ping forms 'again', 'check again', or a bare 'go'. Scoped to the repo the session runs in. Separate from code-ship, which never tags.
