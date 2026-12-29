# `.github/project.yml` — field reference

The per-repo marker file. One flat YAML document, committed, at
`.github/project.yml`. It exists so a human or agent can learn the repo's state
with zero API calls — including in repos that have no GitHub remote at all.

Keep it flat. No nested maps, no anchors — the readers (the audit tool, the
`colab` CLI, CI resolution steps) deliberately use a minimal YAML subset:
`key: value` scalars, plus **lists of scalars** in either form (`[a, b]`, or
`- a` lines indented under the key). Anything else is reported as a parse
finding rather than half-read.

## Key kinds

Every key below is one of three kinds. The kind says who may change the key, not how much
it matters.

| kind | what the key says | keys |
|---|---|---|
| **fact** | something true of the repo, which a reader can check against the repo | `tier`, `trunk`, `production`, `deploy`, `runbook`, `stack`, `integration`, `releaseBranch`, `owner`, `migrations`, `data`, `room`, `exposure`, `channels`, `distribution`, `ceremony`, `writes`, `contention`, `release`, `downloads`, `live-env`, `tree-reuse`, `ci-docs-skip`, `docs-only-paths`, `instruction-files`, `integration-profile`, `gate`, `node`, `php`, `python` |
| **owner's grant** | who may take a consequential action here without a person's word each time | `autonomy`, `promotion`, `migration-grant`, `ci-grant`, `release-only-checks`, and `release`'s `final-grant` |
| **tool tuning** | how a tool behaves here; every valid value is safe to choose | `ports`, `worktreePorts`, `ship-batch`, `ship-batch-wait`, `ship-batch-steps`, `ci-wait-factor`, `thresholds`, `holds`, `generated`, `branchPrefix`, `branches`, `ship-gate-workflows`, `ship-ignore-workflows`, `heavy-workflow` |

`trust-humans` is identity, not a grant: it says who counts as a person, which every grant
relies on, so the grant rule covers it too. `data` is a fact, but adding `data: none` lowers a
protection, so a person adds it, as a person lowers exposure.

**The grant rule, one rule for every grant key:** only a person changes a grant key or
`trust-humans`. An agent may propose the change on a branch; it lands on a person's word,
never on the agent's own. A fact changes when the repo does. Tuning may change without an
issue only where the tool that reads it allows; that list is the tool's, and is never wider
than the tuning row above.

## Fields

### `tier` — optional (legacy)

`A`, `B` or `C`. The tiers differ in **how many gates stand between a merge and
users**:

| Tier | Production | Gates | Shape |
|---|---|---|---|
| `B` | none | 0 | one branch, `main`. Nothing to deploy. |
| `C` | yes | 1 | promotion `dev` → `main` **is** the deploy. |
| `A` | yes | 2 | promotion verifies; a **tag** deploys. |

- `B` — no production target. The default; an imminent launch is still `B`.
- `C` — live, but the promotion itself ships it. `C` is `A` minus the tag.
- `A` — live, and a deliberate release artifact (the tag) gates production.

**A/B/C are labels, not grades.** The letters name *shapes*, not maturity, and moving from
`B` to `C` is not a demotion any more than `C` to `A` is a promotion in quality. Pick the
one that describes your pipeline truthfully; a repo claiming a gate it does not have is
the failure this file exists to prevent.

Whether production exists is the tier question. *How* it deploys — a tag, a
`main` push, a human following a runbook — is [`deploy`](#deploy--required)'s
job, and the two must agree.

**`colab adopt` (#199) writes `tier` only when `exposure` ends the run still unanswered**
— declined at an interactive prompt, or simply not among the axes a non-interactive run
answered — and no `tier` key already exists. The written value is derived purely from
`(production, deploy)` (`tools/lib/adopt.js:deriveTier`), never from `exposure`, with a
comment naming how to answer `exposure` later. The normal path — `exposure` answered —
never writes `tier` at all: nothing in `tools/colab` reads it. An already-declared `tier`
is never touched.

**As of #144, [`exposure`](#exposure--optional) is the AXIS OF RECORD when declared —
`tier` is a legacy read, not a second source of truth.** The precedence
(`tools/lib/axis-authority.js`):

1. `exposure` declared → it governs gate count outright. `tier`, declared or not, is
   carried through unread by the derivation (though see the contradiction rule below).
2. Else `tier` declared → gate count is DERIVED from it: `A → released`, `C → live`, `B →
   null`. The `null` is deliberate, not an oversight — a bare `tier: B` carries no
   derivable opinion about what consumes it, so nothing may guess which one it means.
3. Neither declared → **a finding**: no axis of record.

**`exposure` does NOT become required by this unit.** Making `exposure` mandatory is a
later, separate step (phase 3 of the epic tracking this model, CONVENTIONS.md
[§2](CONVENTIONS.md#2-tiers)).

**Both keys declared and agreeing is silent — carrying both is fine, and this repo's own
descriptor (`tier: B` + `exposure: released`) models exactly that**, deliberately, so the
self-audit keeps exercising the legacy path. **Both declared and DISAGREEING about gate
count is exactly one finding** naming the disagreement (`tier: A` is consistent only with
`exposure: released`; `tier: C` only with `exposure: live`; `tier: B` is consistent with
every value, because a bare `B` never had an opinion to contradict).

Why `tier → exposure` is a function, not a bijection, and the measurements behind this
section: [ADR 539](docs/adr/539-schema-tier-rationale.md).

**Which axis actually governs `trunk`, `production` and `deploy`, below.** The rule that
is actually enforced is dispatched by axis of record, not always by `tier`: on a
descriptor that has declared `exposure`, the tier-voiced coherence checks below **do not
run at all** — `exposure`'s own gate-contract table, in [`exposure`](#exposure--optional)
below, is what governs trunk shape, `production`'s non-null-ness, and `deploy`'s legal
values instead (`tools/lib/exposure-shape.js`, consumed by both the audit and `colab
adopt`; the split point is `tools/lib/axis-authority.js`, whose own comment names it:
"Runs ONLY on the tier-legacy path"). Read `trunk`/`production`/`deploy` below as the
**legacy** shape, and `exposure`'s table as the current one when that key is declared.

### `trunk` — required

The branch sessions merge into. On `tier: B` (and `exposure: none`, or
`released` with `production: null`) it is the repo's **default branch** —
`main` by convention, but an existing repo's `master`, or any other spelling, is
equally conforming (#522). What is enforced there is that it is the **only**
long-lived branch: a `main` beside a non-`main` trunk is the two-branch shape and
is a finding (`tools/lib/exposure-shape.js` `singleTrunkViolation`, read by both
the audit and `colab adopt`; when the branch list cannot be read it fails closed
to `main`). On `tier: A` it is `dev` **or**, when `deploy: tag`, `main` (see the
exception below) — fixed. Any other value on (outside the tag-gated exception) A
is a finding.

**On `tier: C`, `trunk` is a declared setting, not a fixed spelling (#205).** What is
enforced is the **two-branch split**, not the name: `trunk` must be a branch distinct from
`main`, the release branch the promotion deploys to. `dev` is the **default** — the value
`colab adopt` and the templates propose when nothing is said — but a repo that declares a
different name (`develop`, say) is **conforming, not exempted**: no advisory, no "legacy"
framing. This is deliberately narrower than "any name is legal" — (non-tag-gated) Tier A
keeps a fixed value, and Tier B's single trunk may never sit beside a `main`.
`tools/lib/exposure-shape.js`'s `evaluateLive` and `audit/audit.mjs`'s tier-C coherence
check are the two places this is enforced; they agree by construction, not by two authors
reading the same prose.

The two-branch split (`dev` → `main`) holds for hand-deployed Tier A repos too (`deploy: manual`).

Tier C keeps the identical split, whatever its trunk is named.

**The exception: a tag-gated Tier A may run a single trunk `main`.** When `deploy: tag`,
the **tag** is the deliberate release artifact, so the tag itself marks the release
boundary — the last `v*.*.*` is "what shipped and when", the job the `dev` → `main` split
does on a hand-deployed repo. A second branch marking the same boundary is then redundant,
so such a repo may land day-to-day work on `main` and cut releases by tag (a release
script fast-forwards a long-lived release branch an external poller redeploys, or a
workflow ships on the tag). This applies **only** to `deploy: tag`: `manual` and
`push-main` have no tag to mark the boundary, so they keep the `dev`/`main` split, and
`main` on either of those is still a finding. Why, with the measurement: [ADR
539](docs/adr/539-schema-trunk-deploy-rationale.md).

### `production` — required

The production URL as a string, or `null`. Must be non-null when `tier: A` or
`tier: C`, `null` when `tier: B`.

### `deploy` — required

**How** the repo reaches production — never **whether** it is Tier A. The tier
test is "does a deploy target exist today?" ([CONVENTIONS.md §9](CONVENTIONS.md#9-adopting-this));
`deploy` only describes the mechanism a Tier A repo uses.

- `tag` — pushing a `v*.*.*` tag deploys. The tag's path to production must be
  committed: either an **in-repo deploy workflow** (`.github/workflows/deploy-*.yml`
  firing on the tag), **or**, when an **external** deployer ships it — a GitOps
  poller that fast-forwards a release branch on the tag, with no in-repo workflow
  by design — a [`runbook:`](#runbook--required-when-an-out-of-ci-deploy-has-no-workflow)
  documenting that path.
- `manual` — production exists, but shipping is a **human running a documented
  procedure** (rsync + `docker compose up -d --build`, an upload, a console
  action) with no workflow and no tag trigger. Requires [`runbook:`](#runbook--required-when-an-out-of-ci-deploy-has-no-workflow).
- `none` — nothing deploys. Required value for `tier: B`. Names the absence of a
  **promotion trigger**, never the absence of anything that runs this code anywhere —
  that question is [`channels`](#channels--optional).
- `push-main` — a push to `main` **is** the deploy. The required value for
  [`tier: C`](#tier--optional-legacy), and a finding on `tier: A` — see below.

`push-main` has a home — **tier C is exactly this shape** — and the finding is on the
**combination** `tier: A` + `push-main`, never on the value itself.

**It is a tier mismatch, not a bad way to deploy.** Deploying on a `main` push
is a reasonable choice for plenty of software. What it cannot do is meet Tier
A's contract, which is that a **deliberate release artifact gates production**
— promote code now, decide to ship it later ([§6](CONVENTIONS.md#6-releases)).
Where every push to `main` reaches users, there is no such artifact and no such
gate, so a repo claiming Tier A is claiming a guarantee its pipeline does not
provide. Options:

1. **Retier to `C`** — usually the right answer. Tier C *is* this shape, so nothing about
   the pipeline changes; the descriptor simply stops claiming a gate that was never there.
2. **Migrate the pipeline to a tag trigger** → `deploy: tag`, staying tier A.
   Choose this when the site has earned a release ritual someone will actually
   honour.
3. **If shipping really is run by hand**, say so → `deploy: manual` plus
   [`runbook:`](#runbook--required-when-an-out-of-ci-deploy-has-no-workflow). Not a downgrade — an
   accurate description, which is always worth more than a flattering one.

Why `manual` exists, and why a tag ritual nobody honours is worse than none: [ADR
539](docs/adr/539-schema-trunk-deploy-rationale.md).

**[Hard — gate: colab promote refuses]** **`manual` grants no automation.** It is strictly *less* automated than `tag`,
and the permission ladder treats it that way: `colab promote` allows an
unattended promotion only on a `deploy: tag` repo, where promotion is
verification-only. On a `manual` repo, promotion is the deliberate "I am about
to deploy" act, so it needs `COLAB_HUMAN=1` — exactly like `push-main`, and
`promotion: main-loop` cannot lower it. See [`promotion`](#promotion--optional).

### `runbook` — required when an out-of-CI deploy has no workflow

```yaml
runbook: docs/deploy.md
```

Repo-relative path to the committed document describing how production is
reached: the hosts, the commands or the external system, the order, and how to
verify it worked. The audit checks that the path actually exists.

Required in the two cases where the deploy runs **outside** CI, so no workflow
file documents it:

- `deploy: manual` — a **human** runs the procedure. Always required.
- `deploy: tag` **with no in-repo deploy workflow** — an **external** deployer
  runs it (a GitOps poller fast-forwards a release branch on the tag). Required
  there because the tag's path to production is otherwise written down nowhere. A
  `deploy: tag` repo whose own CI holds the deploy job documents itself in that
  workflow and needs no runbook. On route `deploy-tag-fast` that workflow is the
  release workflow itself — its `deploy` job ships the final the cut tagged, since
  a tag pushed with `GITHUB_TOKEN` starts no `deploy-*.yml` — so it counts as the
  in-repo deploy path the same way (#454).

Omit the key when an in-repo deploy workflow already answers "how does this reach
production?". Why a runbook is required: [ADR
539](docs/adr/539-schema-trunk-deploy-rationale.md).

### `stack` — required

**Free-form string.** Describe the repo honestly: `laravel-inertia`,
`capacitor-vite`, `astro-static`, `go-cli`, … There is no fixed list — a closed
enum was tried and immediately failed on a repo that fit no bucket. Used by
humans and agents for orientation, never for machine dispatch.

### `integration` — optional

```yaml
trunk: dev
integration:
  - v2          # a long-lived line; it merges into trunk by hand, when it is ready
```

Additional **long-lived integration branches** — lines that accumulate work for a
release far enough out that they are not merged into trunk for weeks. Empty and
absent are the same thing, and absent is the normal case.

**[Hard — gate: colab worktree new refuses]** Declaring a line does three things and no more: `colab worktree new --base <line>`
will cut from it, `colab ship` merges a worktree back into **the base it was cut
from**, and the line is guarded and exempted the way trunk is (no raw pushes, no
branch-name regex, not a "ghost" when a workflow names it).

`trunk` stays tier-locked ([above](#trunk--required)) and this is a separate axis.

**[Hard — gate: colab ship refuses]** **The guarantee: nothing in the promote / tag / deploy path reads this field.** A
branch on this axis cannot reach production by construction, not by discipline. The
only way work on a line reaches users is for a human to merge that line into trunk
and then promote — and `colab ship` refuses the line → trunk merge even under
[`autonomy: auto-trunk`](#autonomy--optional), because a long divergence meeting the
branch that promotes is an integration event of the same weight as a promotion.

Validity: an entry may not be `trunk`'s value, may not be `main` (the release branch
on Tiers A and C, the trunk on Tier B), may not be the word `trunk` (a role, never a
branch name), and **must exist as a branch**. A declared line nobody ever cut is the
same failure as a release branch nothing consumes, so the audit reports it.

**[Hard — gate: colab ship refuses]** CI on a line is checked but **advisory**: a line
with no workflow triggering on push to it gets a warning, never a failure. Trunk's CI gate
remains a hard requirement. Why, with the measurement: [ADR
539](docs/adr/539-schema-lines-and-hosts-rationale.md).

### `releaseBranch` — optional

```yaml
tier: A
trunk: main       # single-trunk, tag-gated — see trunk's exception above
deploy: tag
releaseBranch: release
```

Names the long-lived branch an **external GitOps poller** fast-forwards on release, in
the single-trunk, tag-gated shape ([`trunk`](#trunk--required)'s exception): day-to-day
work lands on `main`, and a release script cuts a tag and fast-forwards this *separate*
branch, which the poller watches and redeploys. Empty and absent are the same thing,
and absent is the normal case — most Tier A repos deploy from `main` itself and need no
extra name.

**[Hard — gate: colab worktree new refuses]** **This is the opposite axis from [`integration`](#integration--optional), not a
variant of it.** An integration line *accumulates* development work over weeks; a
release branch is *consumed* — a release script overwrites it wholesale on every tag —
and it is a **production** ref, exactly the thing `integration:` guarantees never to
touch. A worktree may never be cut from it or shipped into it; declaring one here grants
no such base (it is not added to the set [`allowedBases`](#integration--optional)
computes).

Why `releaseBranch` exists, with the incident: [ADR
539](docs/adr/539-schema-lines-and-hosts-rationale.md).

Validity: an entry may not be `trunk`'s value, may not be `main`, may not be the word
`trunk` (a role, never a branch name), and **must exist as a branch**. Same fail-closed
rule as `integration:` — a malformed entry is dropped rather than honoured, and the
audit reports it as a finding rather than silently leaving the real branch unprotected.

### `owner` — optional

```yaml
trunk: fleet/integration   # the fleet's own integration branch
exposure: self
owner:
  branch: master           # required when the block is present
  remote: origin           # optional; the repo's own remote when absent
```

For a repo the fleet builds in but **does not own**
([CONVENTIONS.md §9, *Working in a repo you don't own*](CONVENTIONS.md#working-in-a-repo-you-dont-own)).
It names the **owner's branch**: the one only the owner merges into. Absent is the normal
case, and absent means today's behaviour, byte for byte (#394). `colab adopt --local` writes
the block when it detects the owner's default branch, and never overwrites a declared one (#405).

What it changes, and what it does not:

- **Per-issue landing is unchanged.** `colab ship` keeps squashing each branch onto
  `trunk:`, closing its issues and releasing its claims. `trunk:` stays the fleet's
  integration branch.
- **The owner's branch is reached by one pull request, never by a push.** `colab deliver`
  opens (or refreshes) a single PR from `trunk:` to `owner.branch`, listing the commits and
  issues it carries, and stops. The owner merges it by any method. The PR is batch-shaped:
  everything landed on trunk since the last delivery, not one PR per issue.
- **Delivered is read from PR state, not ancestry.** A merged delivery PR counts whether the
  owner used a merge commit, squash or rebase; the next `colab deliver` treats that PR's
  head as the boundary and offers only what landed after it. A PR the owner closed unmerged
  is reported as a rejection, and nothing new is opened without `--reopen`.
- **[Hard — gate: colab refuses a push]** **No colab command moves `owner.branch`.** `ship`, the ship batch and `promote` refuse a
  push to it, whatever the grant — `COLAB_HUMAN=1` does not lower this. A worktree may not be
  cut from it even if `integration:` lists it.
- **[Hard — gate: colab deliver refuses]** **A write to the owner's repo needs a human.** Opening or editing the PR requires
  `COLAB_HUMAN=1`; `colab deliver --dry` only reads, so a scheduled driver may run it and read
  the state (`waiting-on-owner` / `nothing-to-deliver` / `ready` / `rejected`), and never
  acts on the owner's branch unattended.
- **[Hard — gate: colab ship refuses]** **The core-path rule stays on top.** A branch touching a CODEOWNERS path still needs a
  non-author approval before `colab ship` lands it on trunk ([`CONVENTIONS.md` §4](CONVENTIONS.md#4-branches-and-commits), #350).

Why `owner`, not `upstream`: [ADR 539](docs/adr/539-schema-lines-and-hosts-rationale.md).

**[Hard — gate: colab refuses a push]** Validity: `branch` is required and is not the word `trunk`; only `branch` and `remote` are
defined sub-keys; `branch` may not equal `trunk:`, appear in `integration:`, or equal
`releaseBranch:`. `colab deliver` supports only the case where the owner's branch lives on
the same remote trunk is pushed to (a fork delivery is refused, not guessed). A malformed
block fails closed: every branch-moving push refuses until it is fixed.

### Per-host deploy target — deliberately not a field

Not modeled here, on purpose ([CONVENTIONS.md §2](CONVENTIONS.md#2-tiers)). "Which branch does
*this checkout* serve" is a fact about one machine, not about the repo — the opposite of
everything else on this page — so it holds no key in this file, on any tier.

A repo running on more than one host may legitimately want a different answer per host: a dev
tool serving a built bundle out of its own working tree, rebuilt and restarted whenever *that
host's* line moves, gated on `HEAD` matching what that host serves. That fact belongs to a
per-host mechanism the repo owns — an environment variable read by the host's own service
definitions, or a machine-local config file — the same shape as `colab`'s own cache
(`~/.colab/state.json`: local, uncommitted, fenced off from VCS and file-sync) rather than a
schema entry. Putting it here instead (`deploys: { <host>: <branch> }`) would put hostnames into
a shared, often-public file that drifts the moment a machine is renamed or retired, with nothing
here able to tell a stale entry from a live one. `integration:` does not cover it either — it
declares that a line *exists*, never that a given checkout *serves* it.

Whatever mechanism a repo picks, it must **name** the branch it serves, unset-by-default, and
never widen or disable the gate it overrides — see [CONVENTIONS.md §2](CONVENTIONS.md#2-tiers)
for why that direction is the only safe one. `trunk:` and `integration:` keep answering only the
correctness question — what has landed, what is safe to delete, what a new worktree is cut
from; this axis never reads them and they never read it.

### `ports` — optional

```yaml
ports: [5220]
```

**[Hard — gate: colab port allocator refuses]** TCP ports reserved for this repo's **trunk dev server(s)**. The `colab` CLI
aggregates `ports:` across all registered repos into the machine-wide reserved
set and will never allocate these to a worktree — even when the trunk server is
currently down. One declaration here replaces any hand-maintained central list.

Omit if the repo has no dev server (CLI tools, libraries).
The order matters: `ports[0]` is `PORT` for `.colab/dev` and `.colab/dev-setup`, the list is `COLAB_PORTS` ([CONVENTIONS §3, *Boot recipe*](CONVENTIONS.md#boot-recipe--an-entry-point-the-repo-owns-not-a-table-a-consumer-keeps)).

### `worktreePorts` — optional

```yaml
worktreePorts: [47150, 47199]
```

A two-element `[lo, hi]` range naming the window that **worktrees of this repo**
allocate ports from. Distinct from `ports:` — those are the repo's *reserved trunk*
ports (never handed out); `worktreePorts` is where `colab worktree new` /
`colab port alloc` *search* for free ones when working on this repo.

Precedence when allocating: explicit `--range`/`--at` flag > this field > the
machine-global `config.portRange`. Malformed values fall through to the default.
Keep the window disjoint from every repo's reserved `ports:` — the allocator
refuses reserved ports anyway, but a disjoint window avoids churn. Parity/pairing
schemes are not expressed here; use `--at` or a `post-create` hook.

### `autonomy` — optional

```yaml
autonomy: auto-trunk     # manual (default) · auto-trunk
```

How much of a session's Phase B (merge to **trunk**) an agent may perform alone.

- **[Hard — gate: colab ship refuses]** `manual` (or absent) — an agent stops after Phase A; a human triggers the merge.
  **One exception, computed rather than declared (#345):** a change `colab ship`
  measures as documentation only passes the autonomy gate without this grant —
  [CONVENTIONS.md §2, *Autonomy — the docs-only exception*](CONVENTIONS.md#autonomy--the-docs-only-exception-345).
  No value of this field, or of any other, widens what counts as documentation.
  **A second, also computed (#561):** a diff that changes only tuning keys of this file
  (`ship-batch`, `ship-batch-wait`, `ship-batch-steps`, `ci-wait-factor`, `thresholds`) to valid values passes it
  too, with no issue — `colab config set <key> <value> --evidence "<why>"` writes one —
  [CONVENTIONS.md §2, *Autonomy — the tuning-only class*](CONVENTIONS.md#autonomy--the-tuning-only-class-561).
- **[Hard — gate: colab ship refuses]** `auto-trunk` — an agent may complete the trunk merge itself **through `colab ship`
  only**, and only when every precondition passes: trunk CI alive and green, no new
  DB migrations in the branch, no hand-code conflicts after sync-regen. Any ✗ falls
  back to asking a human.

**[Hard — gate: colab ship never tags or promotes]** This grants **trunk** autonomy only — never promotion, a tag, or anything that
deploys; the field cannot express otherwise. Promotion follows
[`promotion`](#promotion--optional) and `deploy`; a tag follows
[CONVENTIONS §6's release routes](CONVENTIONS.md#6-releases). The grant lives in the repo file (not the caller's flags) so autonomy is
a property of the repo's risk profile, reviewed in a commit like any other change.

On a repo adopting for the first time, `colab adopt --autonomy auto-trunk --land`
(`COLAB_HUMAN=1`, `--answered-by`) records the grant and commits the descriptor straight
to trunk, so the branch that adds CI is already judged by it
([CONVENTIONS.md §9](CONVENTIONS.md#9-adopting-this), #481).

### `ship-batch` — optional

```yaml
ship-batch: 3     # 1–8; absent or 1 = serial landing (the default)
```

**[Hard — gate: colab ship --batch declines]** How many green candidates `colab ship
--batch` may land at once ([CONVENTIONS.md §4, *Batch
landing*](CONVENTIONS.md#batch-landing--one-combined-run-then-a-fast-forward-373)). An
integer from 1 to 8 — the repo's ceiling; with
[`ship-batch-steps`](#ship-batch-steps--optional) the size adapts below it. **Absent or `1` keeps today's serial landing exactly** — every
`--batch` call declines, and a plain `colab ship` is unchanged whatever this says. Any
other value (`0`, `9`, `2.5`, a word) fails the audit **and the CI templates' descriptor
check** (#416), and `colab ship` fails closed to serial on it: a malformed opt-in must
never widen what an unattended merge does. A copy of the CI templates older than #416
lacks the step. Copy it in.

Why the cap is 8, and why it was 3 until #557: [ADR 539](docs/adr/539-schema-ship-batch-rationale.md).
The cap rose once a red batch had a cheaper exit than N serial cycles: a red combined run of
two or more members **splits** — the same ref is rebuilt with the first half of its members,
the rest wait for the next batch, and a red half splits again — so a red stays logarithmic
rather than linear ([CONVENTIONS.md §4, *Batch landing*](CONVENTIONS.md#batch-landing--one-combined-run-then-a-fast-forward-373), step 6).
A queue longer than the cap still drains as consecutive batches.

**[Hard — gate: colab ship --batch declines]** With N > 1, `colab ship --batch <b1,b2[,…]>` puts trunk's head plus one squash commit per
member (each with its own `Closes #N`) on `ship-batch/<trunk-sha7>`, needs **one** combined CI
run there to be green, and fast-forwards trunk to it only if trunk has not moved. Two things
must also be true, and the audit warns when either is not:

- **[Hard — gate: colab ship --batch declines]** **A CI workflow fires on a `ship-batch/**` push.** Consumer workflows must opt in — add
  `'ship-batch/**'` to a CI workflow's `push: branches:` (a copy of the current CI templates
  already does: their `'**'` covers it, #384). Without it the combined run can never
  arrive, so every `--batch` call says so and declines.
- **[Hard — gate: colab ship --batch declines]** **`autonomy: auto-trunk`.** A batch lands every member in one unattended push; without the
  grant the field is inert.

`ship-batch/` is a ref namespace `colab ship` owns: it creates, force-replaces (only within that
namespace, on a rebuild) and deletes those refs itself. Exit codes of `--batch`: `0` landed ·
`3` paused (wait on the printed run, bounded, then run the same command again) · `4` declined —
nothing landed: ship the members one at a time, or — a red batch of two or more on its first
attempt — re-run it (`red:infra`) or call the same command with `--split` (`red:finding`).
While a batch ref at trunk's tip has its combined run in flight (or green, not yet landed,
within a short grace), it holds the trunk lane: a serial `colab ship` into trunk pauses with
exit `3` rather than discard that run (#581).

### `ship-batch-wait` — optional

```yaml
ship-batch-wait: 6m   # a whole number with a unit: s, m or h; absent = no wait (the default)
```

How long a **lone** ready candidate waits for
a partner before it lands alone (#555). Only read where `ship-batch` > 1; with `ship-batch`
absent or 1 it is inert, and the audit says so. **Absent keeps today's behaviour exactly.**
`0s`/`0m` is valid and also means no wait.

The handbook ships **no default value and no ceiling**: the window is the repo's choice,
taken from its own history (how long after one candidate goes green the next one usually
does).

**[Hard — gate: the audit fails it]** A unit is required — a bare `6` could be seconds or minutes, so it is refused rather
than guessed. Any malformed value fails the audit **and the CI templates' descriptor
check** (the #416 pattern), and `colab ship` fails closed to no wait on it: a bad value must
never delay a landing.

With it set, `colab ship --batch <b1>` takes a single branch. When exactly one member can
join and the lane is otherwise idle (trunk's own run finished, no batch in flight at this
base), it exits `3` with `⏸ PARTNER-WAIT` and the seconds left. The window is counted from
when that member became ready: its head CI's last update, or its head commit's date when no
run can arrive. Every call works out the time left again, on any machine, so the window
never restarts. The caller waits, gathers every ready candidate again, and calls `--batch`
with all of them. Once the window has passed, the same call builds the lone member as a
batch of one (#562) — it still lands through the combined run, never serially.

### `ship-batch-steps` — optional

```yaml
ship-batch: 8
ship-batch-steps: 2,4,8   # ascending sizes within ship-batch; absent = a fixed size (the default)
```

The sizes an **adaptive** batch walks through (#557): one step up after a green batch, one
step down after a red one. Only read where `ship-batch` > 1. **Absent keeps a fixed size —
every batch up to `ship-batch` — exactly as before.** `[2, 4, 8]` reads the same. The handbook
ships **no default steps**: the repo picks them from its own `colab batch-stats`; no step may
exceed `ship-batch`.

With no state outside git: each batch head carries `Ship-Batch-Size: <s>` (the step it was
built at), or `<s> red` on a split half of a red batch built at `s`. The next build reads the
newest one on trunk: green → the smallest step above `s`; `red` → the largest step below `s`;
none yet → the smallest step. A red batch of one cannot split and records no shrink.

**[Hard — gate: the audit fails it]** Strictly ascending whole numbers, each within
`ship-batch`. Any malformed value fails the audit **and the CI templates' descriptor check**
(the #416 pattern), and `colab ship` fails closed to the fixed size on it — never wider than
the ceiling the repo declared.

### `ci-wait-factor` — optional

`ci-wait-factor: 2` (a number ≥ 1; absent = 2). Every CI wait bound — B1a's, B2a's trunk cap,
`colab ci-wait`'s default deadline, `colab ship`'s wedged-run age and empty-read grace — is
**measured** from the repo's own CI history, and this multiple is the only declared part of it (#559).
`colab ci-profile` prints both. A kind with too few samples stays on its bootstrap value, the
pre-#559 value exactly; the 6 h wedge cap and 30/60/120 s polling are safety limits measurement may only tighten, and the 120 s poll step is also a ceiling — a longer deadline never stretches it (#831).
`colab ship` reads the cached profile only — a verdict never waits on a history fetch. Formulas:
[ADR 559](docs/adr/559-ci-wait-bounds-measured-rationale.md). **[Hard — gate: the audit fails it]**
Anything but a number ≥ 1 fails the audit **and the CI templates' descriptor check** (the #416 pattern, #564); the tools use `2` and say so — a bad value never produces a different behaviour.

### `thresholds` — optional

```yaml
thresholds:            # one level of `name: whole number`; absent = every default
  hot-file-count: 4
```

The **advisory** thresholds — numbers that decide what is flagged, ranked or warned about, never
what is refused — are the repo's to set (#560). Each default is today's value, so a repo that
declares nothing sees no change. `colab thresholds` prints every value in force and who reads it.

| name | default | read by |
|---|---|---|
| `hot-file-count` · `dependents-count` | 3 · 3 | `code-triage` §3 HOT FILE, §4 leverage |
| `hold-stale-days` | 30 | `tools/lib/disposition.js`, a hold human-confirmed |
| `smoke-minutes` | 3 | `code-wrap` A3, the `gate.smoke` target |
| `claude-md-kb` · `claude-md-line-multiple` · `claude-md-line-floor-bytes` | 8 · 6 · 2048 | the audit's instruction-file (`CLAUDE.md`/`AGENTS.md`) size advisory |
| `transitional-days` | 180 | the audit's "has held for" line on a transitional value |
| `doc-budget-slack` | 100 | `scripts/check-doc-budget.mjs`'s ratchet |
| `batch-overlap-pct` · `batch-first-green-pct-min` · `batch-eviction-pct-max` · `batch-min-samples` | **none** | the audit's `--batch-history` (#556) |

The `batch-*` names have **no default** (owner ruling on #556: no hard-coded number). `audit.mjs
--batch-history` shows each local repo's measured picture from `colab batch-stats --json` — overlap
of serial landings with a partner inside their trunk-CI cycle, fill, first-attempt green, eviction —
and flags a rate only against a value the repo declares here: overlap ≥ it (serial repo: consider
`ship-batch`), first-green below it (consider lowering), eviction above it. Undeclared ⇒ shown, not
judged; a declared rate with no samples, or fewer than `batch-min-samples`, is listed as not judged.

Safety limits (a cap a repo may only tighten) and protocol counts are not thresholds and keep
their own fields. **[Hard — gate: the audit fails it]** An unknown name, a value that is not a
whole number of at most nine digits, or one under its floor (2 for `hot-file-count` and
`claude-md-line-multiple`, 0 for `claude-md-line-floor-bytes`, `doc-budget-slack` and the
percents, else 1), or a percent (`*-pct*`) over 100
fails the audit **and the CI templates' descriptor check** (the #416 pattern); every reader
falls back to the default and says so (a `batch-*` name: not judged).

### `migrations` — optional

```yaml
migrations: [backend/migrations/, server/db.ts]   # repo-relative directories or files; absent = the two defaults alone
```

**[Hard — gate: colab ship refuses]** Where this repo's migrations live, **beyond** the two layouts every reader already knows —
Laravel `database/migrations/` and Prisma `prisma/migrations/`, both matched anywhere in the path. `colab ship`'s no-new-migrations gate
([CONVENTIONS.md §5, *Migration exemption*](CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402))
and `colab release cut`'s `schema-additive` check read this one list (`tools/lib/migration-paths.js`); neither keeps a regex of its own.
**Absent changes nothing** — a repo that declares nothing is gated exactly as before; where neither default layout exists
either, `schema-additive` read nothing, so it prints **not checked** — never a green pass, never a refusal (#670).
**[Hard — gate: colab release finalize / release cut refuse]** The [`final-grant`](#release--optional) migration gate **fails closed** there instead: the final is a human act until a layout is declared or exists, or the repo declares it has none (#671, #672).

Why `migrations` exists, with the measurement: [ADR 539](docs/adr/539-schema-migrations-and-grants-rationale.md).

- **Entries are repo-relative directories or files**, from the repo root: `a/` is a directory, `a` that path or anything under it — so `server/db.ts` declares a schema the server applies inline (#673, [ADR 539](docs/adr/539-schema-migrations-and-grants-rationale.md)); an absolute path, a `..`, a glob, or the repo root
  itself is a finding — a path match would silently mean something other than what was written.
- **An entry must name something that exists** (#676): a tracked file under a directory entry, or the file (or a directory holding one) a no-slash entry names. A missing entry is not a layout — `release cut`/`finalize` read only the entries that exist at the candidate and name the rest, and with nothing else to read the migration-grant gate fails closed as for an undeclared repo. The audit fails an entry missing at HEAD (local audits only).
- **[Hard — gate: colab ship refuses]** **Additive, never a replacement.** The defaults
  always apply; restating one is harmless (an advisory). There is deliberately no opt-out
  of the defaults.
- **[Hard — gate: colab ship refuses]** **Ship reads trunk's declaration and the branch's, unioned.** A branch that adds its own
  declaration is gated by it; a branch that deletes trunk's is still gated by trunk's.
- **A declared schema FILE is read by what its change added** — an edit is never "rewritten"; an added `DROP`/`RENAME`/`ALTER COLUMN` is refused at `file:line`, a deleted or unread file fails closed, and any change is a migration to the ship gate and the grant (#673).
- **`release cut` reads `.php`/`.sql` under a declared prefix** with the same destructive heuristic as the defaults. A declared migration in any other format (`.mjs`, `.go`) is *named* in the check's detail — the heuristic cannot read it, so the §6 judgement owes it a human read — never folded silently into "none destructive".
- **No schema migrations at all is declared with its reason** — `migrations:` then, indented, `none: <why>` (#672): the grant gate reads *nothing to read*, not *cannot see*, and `schema-additive` prints **not checked** naming the reason. Without a reason (a bare `migrations: none`, an empty `none:`, a `none` list entry) it is a finding and declares nothing; it counts only as committed at the candidate, and only where no path is declared.
  **[Hard S1.migrations.11 — refuse: a declaration of no schema migrations in a repo where a Laravel or Prisma migrations directory exists]** — at the commit, on every cut and in the audit: a repo that can have migrations is never waved through.
- **The audit reports a tracked `*/migrations/` directory no rule covers** (advisory, local
  audits only): the likely undeclared layout. A `docs/migrations/` upgrade guide is a false
  positive only a human can tell apart; committed dependency trees (`node_modules/`, `vendor/`)
  are skipped.

### `migration-grant` — optional

```yaml
migration-grant: human      # human-only whatever the machine sets; absent → machine value, else human
migration-grant: reviewer   # a migration-reviewer grant may also be minted
```

**[Hard — gate: colab ship refuses]** This key decides who may open the no-new-migrations door
([CONVENTIONS.md §5, *Migration exemption*](CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402)).
`human` accepts only the human grant. `reviewer` also lets `colab migration-grant --role
migration-reviewer` mint a grant that carries a review record. The grant is bound to the
reviewed migration content (a `migrations:` id in the record, #508), so a trunk sync that
leaves the migration files byte-identical keeps it.
The one reading is `tools/lib/migration-grant.js` `parseGrantPolicy`.

- **[Hard — gate: colab ship refuses]** **Three levels, highest first (#598):** this key → this
  machine's value (`colab config set migration-grant`, human-only) → `human`. Declaring the key here
  always wins, so `human` opts this repo out. `tools/lib/grant-policy.js` `resolveGrantPolicy` is the one precedence.
- **It is a separate flat key, not nested under `migrations:`.**
- **[Hard — gate: colab ship refuses]** **Only the trunk checkout's value counts.** `colab migration-grant` reads the checkout,
  never the branch, so a branch cannot raise its own policy.
- **[Hard — gate: colab ship refuses]** **An invalid value falls back to `human`.** That is the stricter reading, and the audit
  fails it.
- **[Hard — gate: colab ship refuses]** **`colab ship` honours a reviewer grant only with P + M + HEAD + R** (#401). Ship reads
  this key at the tip of the branch being merged into. It also needs a passing review
  record that binds the branch's head, either as the exact reviewed HEAD or by an
  unchanged migration content id (#508), plus a live, passing `Migration round-trip`
  CI job on the shipped head. See [CONVENTIONS.md §5, *Migration exemption*](CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402).
  A repo with no such job can declare `reviewer`, but every reviewer grant there fails R and the
  audit warns. `ci-laravel.yml` carries the job; `ci-node.yml` and `ci-python.yml` carry it as an
  opt-in block (#494) that `colab template <name> --roundtrip` writes live at copy (#625).
- **The audit always reports the value** in `--json` as `migrationGrant` and `migrationGrantSource` (`repo`/`undeclared`).

### `ci-grant` — optional

```yaml
ci-grant: human      # absent = human — only a person opens the red-trunk door
ci-grant: reviewer   # the coordinator agent may also mint a ci-reviewer grant
```

**[Hard — gate: colab ship refuses]** This key decides who may open the red-trunk door when the cure rule refuses
([CONVENTIONS.md §5, *Red-trunk exemption*](CONVENTIONS.md#red-trunk-exemption--the-one-shot-door-through-trunk-ci-green-105)).
`human` accepts only the human grant (`COLAB_HUMAN=1`). `reviewer` also lets `colab ci-grant
--role ci-reviewer` mint a grant **without** `COLAB_HUMAN=1`, carrying a review record and
bound to one HEAD and one red trunk sha (#504). The one reading is `tools/lib/ci-grant.js`
`parseGrantPolicy`.

- **[Hard — gate: colab ship refuses]** **Only trunk's committed value counts.** Both `colab ci-grant` and `colab ship` read it
  from trunk (`git show <trunk>:.github/project.yml`), never the branch, so a branch cannot
  opt itself in.
- **[Hard — gate: colab ship refuses]** **An invalid value falls back to `human`.** That is the stricter reading, and the audit
  fails it.
- **Declaring it is a human act**, like lowering exposure: it is the line that lets an agent
  through a red trunk, so the agent it lets through does not add it.
- **The audit always reports the value.** It appears in `--json` as `ciGrant`.

### `trust-humans` — optional

```yaml
trust-humans: [operator-login, second-operator]   # absent = the association class decides
```

This key names the logins that count as **human** for a grant (`migration-granted`,
`ci-granted`) or a ruling (`⚖ Decision recorded`) ([CONVENTIONS.md §5, *Migration
exemption*](CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402)).
Declare it when your agents run under their own GitHub account. The one reading is
`tools/lib/trust-humans.js` `parseTrustHumans`.

- **Absent → nothing changes.** A trusted association counts as human, as before.
- **[Hard — gate: colab ship refuses]** **Declared → only listed logins are human.** A grant or ruling by any other author is
  refused, and the reason names the login. The author must also still hold a trusted
  association. For the two grant labels, the account that last applied the label must be
  listed too. Logins compare case-insensitively.
- **[Hard — gate: colab ship refuses]** **Read from the target, never the branch.** `colab ship` reads it at the tip of the
  branch being merged into; rulings read trunk's. A branch that adds its own author changes
  nothing for its own ship. Editing the list is a human act, like lowering exposure.
- **A reviewer grant is not judged by it.** A `migration-reviewer` grant passes or fails on
  its own four conditions. The list only decides what a *human* grant is.
- **A flat key holding a list, not `trust: { humans: … }`.** Both list spellings work:
  `[a, b]` or a `- a` block sequence.
- **[Hard — gate: colab ship refuses]** **A malformed value means nobody is human.** An
  empty list, a non-list, or an entry that is not a GitHub login blocks every human grant
  and ruling until it is fixed, and the audit fails it. Why these keys are shaped this
  way: [ADR 539](docs/adr/539-schema-migrations-and-grants-rationale.md).
- **The audit always reports the value.** It appears in `--json` as `trustHumans`
  (lowercased), or `null` when absent or malformed.

### `data` — optional

```yaml
data: none   # absent (or real) = every new migration waits for a grant
```

Says whether any database this repo's code runs against holds **real data** — data anyone
would miss. `none` is the one value that changes anything: `colab ship`'s no-new-migrations
gate has nothing to protect, so a branch adding migrations lands without a grant while no
sign of production is present (#762). The one reading is `tools/lib/data-exemption.js`.

- **Absent or `real` → nothing changes.** The gate runs as before. Anything else is a
  finding, and the gate reads it as absent.
- **[Hard — gate: colab ship refuses]** **Any falsifier brings the gate back**, with no edit:
  `production` non-null, `tier` A or C or `exposure` live or released, a `deploy` mechanism,
  or a version-shaped tag on the target (an unreadable tag list counts). The refusal names
  the falsifier, so the exemption cannot outlive the greenfield stage.
- **[Hard — gate: colab ship refuses]** **Read from the target, never the branch.** A branch
  that adds `data: none` gets no exemption for its own migrations.
- **[Hard — gate: colab ship refuses]** **Adding it is a human act**, like lowering exposure:
  a branch that introduces `data: none` lands only through the human door, whatever
  `autonomy` says. `colab adopt --data` records it at adoption under the same bar as
  `--autonomy auto-trunk`, and a first adoption asks it.
- **The audit reports the value** (`--json`: `data`) and warns when `data: none` sits beside
  a falsifier in the same descriptor. Mechanics:
  [`tools/docs/grants.md`](tools/docs/grants.md#no-real-data--data-none-762).

### `room` — optional

```yaml
room: solo     # one human — and every agent that human starts
room: team     # several people in one org, who may disagree or take over
room: public   # people outside the org, with no shared context and no way to ask
```

Who else could ever read what a session writes down here ([CONVENTIONS.md §2,
*Room*](CONVENTIONS.md#room--who-else-is-here)). It decides what an Issue is *for* (memory
for `solo`, coordination for `team`, documentation for `public`), which language it is
written in, and whether "a human performs the release" names a role or only names a
species. It replaces both earlier proxies: Issue language derived from repo privacy, and
`ceremony` standing in for "will anyone read the audit trail."

**Omission means undeclared, not `solo`.** Nothing infers a repo's room from its GitHub
visibility, its `production:` value, or anything else. The audit enum-checks the value for
typos exactly like `ceremony`/`writes` do, and nothing more: no downstream rule reads
`room` yet. A later unit may add one; until it does, this field is a fact a human writes
down, not a fact anything derives or verifies.

### `branchPrefix` — optional

```yaml
branchPrefix: machine   # colab worktree new cuts <login>/<machine>/<type>/<slug>-<N>
```

Whether session branches carry the account and machine that cut them
([CONVENTIONS.md §4](CONVENTIONS.md#4-branches-and-commits)). One value today, `machine`;
**absent means the unprefixed `<type>/<slug>-<N>` shape**, which stays conforming either way.
With it declared, `colab worktree new` takes the ordinary §4 name and prepends
`<login>/<machine>/` itself — the login from the forge (`gh api user`), the machine label from
the host's name — so the branch it pushes at cut names who holds the claim, readable from the
ref alone by any other machine.

Why `branchPrefix` is a descriptor field, not a flag: [ADR
539](docs/adr/539-schema-checks-and-gates-rationale.md).

Readers never need this field: both shapes parse everywhere, because the issue numbers stay in
the trailing `-<N>` run and the prefix is at the other end. The machine label is a **label**, not
an identity — two hosts with the same short name share it; claim comparisons stay on the
per-machine identity `colab` already records. The audit enum-checks the value, nothing more.

### `branches` — optional

```yaml
branches:
  prune-after: 3d   # <N>d, a whole number of days of at least 1; absent = 14 days
```

How long a [finished branch](CONVENTIONS.md#finished-branches--deleted-after-the-ship-848) stays,
counted from the close of its last issue, before `colab branches prune` deletes it. `--days` on the
command line wins over it; a repo that states nothing waits **14 days**.

**[Hard — gate: colab branches prune refuses]** The command reads it from the default branch on the
remote, never from the checkout. Not set and not readable are two answers: no `project.yml` there, or
no such key, is 14 days; a failed read, or anything that tries to set it and cannot be read (a value
that is not `<N>d`, `0d`, another key under `branches:`, `prune-after` outside it), stops the run and
nothing is deleted. The audit fails the same values.

### `holds` — optional

```yaml
holds: [hold:manual, needs-rescope]   # labels that stop a start and a merge (#847)
```

The labels, beyond the handbook's own gates, that this repo treats as **holds**: each stops a start
**and a merge** ([CONVENTIONS.md §5, *Holds*](CONVENTIONS.md#holds--every-label-that-stops-a-start-names-its-owner-and-its-wake-360)).
`code-triage` reports an issue carrying one as blocked, never ready, and `colab ship` refuses to
close it until the label comes off (an issue it only references gets a warning). **Absent means none
declared.** Nothing infers a hold from a name: for a `Hold:` line whose label is not in the list,
`ship` only warns ([ADR 847](docs/adr/847-declared-hold-stops-a-merge.md)). So a scheduler's view
matches triage's READY list, and nobody has to guess a hold from its name.

Declaring a label here does not relax the rule every hold follows: the issue still names an owner
and a wake condition in a `Hold:` line when the label goes on. Nor does it add the label to the
convention set. These names stay the repo's own, and `colab labels --ensure` never creates them.

The audit checks the shape only: a list, and each member a non-empty string listed once. It does not
check whether the labels exist on the tracker.

### `exposure` — optional

```yaml
exposure: none       # nothing consumes a merge here
exposure: self       # only parties already in the room — a subset of the room's collaborator set
exposure: live       # users, via the promotion itself
exposure: released   # users or adopters, via a deliberate artifact (a tag, a runbook)
```

What consumes a merge here — as of **#144**, the AXIS OF RECORD for gate count when
declared (CONVENTIONS.md [§2](CONVENTIONS.md#exposure--what-consumes-a-merge-here),
"Exposure — what consumes a merge here?"; [`tier`](#tier--optional-legacy) above states
the full precedence). **This is the breaking change of the major version**: a descriptor
that opted into `exposure` during phase 1 (additive, inert) now has a LOAD-BEARING key —
declaring it drives the trunk-shape/deploy-path/production-non-null rules directly, in
`exposure`'s own vocabulary, rather than `tier`'s. A repo that has **never** declared
`exposure` sees zero change: the legacy `tier` read reproduces pre-#144 behaviour byte for
byte, including every outside adopter of this public repo who has not opted in.

**The gate contract, once `exposure` governs** (`tools/lib/exposure-shape.js` is the one
executable version of every rule below, shared by the audit and by `colab adopt`'s own
"can this repo declare that value" check — read it, not this prose, if the two ever
disagree):

- `none` — `trunk: main` (nothing consumes this repo, so there is no release branch to
  speak of) **and** no committed deploy workflow — one existing alongside `none` is a
  contradiction (nothing is supposed to consume this repo, yet something is wired to
  deploy it), beyond the pairing advisory below.
- `self` — **no mechanism or contract rule at all, not even trunk shape.** Its consumer
  set is a subset of the room's ([`room`](#room--optional)), so policing its
  deploy/production/trunk shape is out of scope by design.
- `live` — `trunk` distinct from `main` (the two-branch split, `dev` by default — see
  [`trunk`](#trunk--required); NOT a fixed spelling, #205), a non-null `production`,
  `deploy: push-main`, and a committed `deploy-*.yml` workflow. Keeps the old tier C
  contract's no-runbook asymmetry: there is **no `runbook:` escape hatch** for `live` — a
  deploy workflow must actually exist.
- `released` — **two legal shapes, told apart by whether `production` is set.**
  - **Shape 1 — `production` non-null.** Mirrors the old tier A contract: `deploy` must be
    `tag` or `manual` (never `push-main` — every push reaching users with no release
    artifact gating it is the `live` shape, not `released`; never `none` — contradictory
    with a live URL), a committed deploy path exists (a workflow, or a `runbook:` when the
    deploy runs outside CI: `deploy: manual`, or `deploy: tag` with no in-repo workflow),
    and `trunk: dev` — **or**, only when `deploy: tag`, `trunk: main` (the identical
    tag-gated single-trunk exception [`trunk`](#trunk--required)'s own section states).
  - **Shape 2 — `production: null`, new in #144.** `trunk: main`, and `deploy` absent or
    `none` — nothing is live, so there is neither a release-branch split nor a deploy
    trigger with anything to gate. Evidenced instead by a version-shaped git tag or
    `channels: [artifact]`: adopters consume a release even though there is no server.

`self` is defined against the [`room`](#room--optional) axis: the consumer set is a subset
of the room's collaborator set. Why `prelaunch` was rejected in favour of a relationship
word, the old→new mapping from `tier`, and the reasoning behind the `production:` pairing
rule below all live in CONVENTIONS.md
[§2](CONVENTIONS.md#exposure--what-consumes-a-merge-here), "Exposure" — read there for the
argument; this page states the field.

**The `production:` pairing advisory.** `exposure` and `production` are two flat sibling
keys, read independently; there is no nested or paired syntax. `exposure: none` **and**
`production: null` together — the claim that both nothing consumes this repo and there is
nothing to point at — is an advisory. It is a `warn`, never a `fail`: the descriptor is
not lying, it is unanswered, and answering it is a human act ([CONVENTIONS.md §2,
*Exposure*](CONVENTIONS.md#exposure--what-consumes-a-merge-here)) — a `fail` here would
make declaring the key riskier than omitting it. Every other combination is clean,
including `live`/`released` **with `production: null`** — a repo that ships by tag to real
adopters and runs no server (this repo is exactly that shape) is not a finding.

**The falsifier and duration report (#137).** The pairing advisory above is
descriptor-internal; it cannot confirm or deny a "nothing consumes this" claim against the
outside world. `exposure: none` additionally gets **evidence falsification**: the audit
looks for a version-shaped git tag, or a committed deploy path (a `deploy-*`/`release-*`
workflow, or a `deploy`/`release` script at the repo root/`scripts/`/`bin/`) — cheap
repo-local artifacts that usually accompany a consumer. Finding one is a `warn` naming the
evidence, never a `fail`. Alongside it, a **duration report**: how long the current value
has held, computed from the descriptor's own git history (never a new field), silent under
roughly six months and degrading to a lower bound ("at least N months") when the exact
origin is not visible. Both are gated on `exposure` being exactly `"none"` — every other
value, including undeclared, triggers neither and does no new IO. `exposure: self` gets
neither. Full falsifier set, what shipped and what did not, and why: `audit/README.md`.

**Omission means undeclared, not `none`.** Nothing infers a repo's exposure from its
GitHub visibility, its `production:` value, its `tier`, or a deploy workflow: the only
path to a `none`/`self` value is a human committing the string. Raising exposure
(proposing `live`/`released` from a committed `production` URL or a deploy workflow) is a
narrower claim an agent may propose; lowering it never is. The audit enum-checks the
value, pairs it with `production:` as above, and — as of #144 — drives the gate contract
itself when declared. **`exposure` is now coupled to `tier` in exactly one sense: when
BOTH are declared and disagree about gate count, that is a finding** (`tier: A` is
consistent only with `exposure: released`; `tier: C` only with `exposure: live`; `tier: B`
is consistent with every value). It is still true that nothing INFERS `exposure` from
`tier`, GitHub visibility, or a deploy workflow — the asymmetry
[`writes`](#writes--optional) also carries ("do not add one") is about inference, not
about disagreement between two values a human wrote down separately. CI role and
thoroughness and the rollback obligation are now derived from it ([CONVENTIONS.md,
CI](CONVENTIONS.md#ci--what-it-is-follows-the-units-shape-how-much-follows-exposure);
[CONVENTIONS.md, Recovery](CONVENTIONS.md#recovery--what-must-exist-to-undo-a-merge)).
`exposure` otherwise stays a declared fact whose only enforced consequence is the one
advisory above. Why omission means undeclared: [ADR
539](docs/adr/539-schema-exposure-and-channels-rationale.md).

### `channels` — optional

```yaml
channels: [none]                    # nothing runs this code anywhere
channels: [workflow]                # merge -> CI -> a deploy workflow
channels: [hook]                    # a git hook, in-repo or installed locally, fires on a git act
channels: [procedure]               # a human builds/installs/restarts from a checkout, by a documented procedure
channels: [checkout]                # a per-machine service definition serves the working tree directly
channels: [artifact]                # a tag or package that adopters/others consume
channels: [data]                    # the process is local; the effect lands in another system's production data
channels: [workflow, hook]          # several channels at once — the reason this key is a LIST, not a scalar
```

By what path a commit reaches something that *runs* it — a different question from
[`deploy`](#deploy--required), which names only the trigger that promotes to production
(CONVENTIONS.md [§2](CONVENTIONS.md#channels--by-what-path-does-code-reach-the-thing-that-runs-it), "Channels — by what path does code reach the thing that runs it?").
**Strictly additive in this unit**: a new key alongside `deploy`, `deploy` stays fully
authoritative, and no rule anywhere reads `channels` to change a `tier`/`trunk`/`deploy`/
`production` finding. A repo declaring nothing behaves exactly as it does today, byte for
byte, including every outside adopter of this public repo who has not opted in.

**A list, not a scalar** — the one structural difference from `exposure`/`room`/`writes`.

**Names the KIND of channel, never the machine.** "A local hook rebuilds this on merge" is
a fact about the repo; *which* machine runs the hook is not — see [Per-host deploy target —
deliberately not a field](#per-host-deploy-target--deliberately-not-a-field), the identical
ruling this key inherits rather than reopens. Machine-specific mechanism lives in a
per-host config the repo owns, never in this descriptor.

**Shape rules, the entire audit surface:**
- Always a **list**. A bare scalar is a finding naming the list form.
- Every member must be one of the seven values above. An unknown member is a finding.
- **No duplicate members** — `[workflow, workflow]` is a finding pointing at the
  deduplicated form, same severity as the other shape rules here. `[none, none]` is caught
  by this rule too (previously it was only caught incidentally, by the exclusivity rule
  below).
- `none` is **exclusive** — `[none]` alone, never combined with another kind. `[none,
  workflow]` is a finding, not a richer answer.
- `[]` (empty list) is a finding pointing at `[none]` — an empty list is not an answer.
- **Omission means undeclared, never `none`** — the identical asymmetry `exposure` carries,
  for the identical reason: declaring that nothing runs this code anywhere is a claim about
  *absence* that nothing here can verify, so only a human may write it down. An agent may
  *propose* adding a channel it found evidence for; it may never write `[none]`.

`deploy: none` names the absence of a promotion trigger; it is not evidence about
`channels` either way — three of the seven observed paths this axis was built from were
found under a repo declaring `deploy: none`, so no rule may ever conclude a `deploy: none`
repo's channel set from `deploy` alone. Why `procedure` and not `manual`: [ADR
539](docs/adr/539-schema-exposure-and-channels-rationale.md).

**An unintended channel is a finding, never a value.** A working tree file-synced between
machines with git metadata deliberately excluded is a bug, not a deployment strategy — the
model must not normalise it into a legal member of this list. The full argument, including
what a file-synced working tree costs a repo permitting trunk-direct (⚖ #233: any repo
that does not declare `writes: isolated`), lives in CONVENTIONS.md [§2](CONVENTIONS.md#channels--by-what-path-does-code-reach-the-thing-that-runs-it),
"Channels" — read there for the argument; this page states the field.

**The descriptor-internal coherence advisory.** `channels: [none]` together with a fact
already authoritative elsewhere in the same descriptor that contradicts it — a non-null
`production:`, or a `deploy:` other than `none` — is an advisory. It is a `warn`, never a
`fail`, on `exposure`'s precedent: a `fail` would make declaring the key riskier than
omitting it. This check is descriptor-internal coherence against fields already
authoritative — it is deliberately **not** paired with `exposure`, matching
[`writes`](#writes--optional)'s own "do not add that coupling" instruction.

**The falsifier and duration report (#137).** The coherence advisory above only checks
`channels` against other fields in the SAME descriptor; it says nothing about the outside
world. `channels: [none]` additionally gets **evidence falsification** — the identical
artifact hunt `exposure: none` gets (a version-shaped git tag, or a committed deploy path:
a `deploy-*`/`release-*` workflow, or a `deploy`/`release` script at the repo root/
`scripts/`/`bin/`), because a tag is evidence against BOTH claims at once. A `warn` naming
the evidence, never a `fail`, for the identical reason. Alongside it, the same **duration
report** as `exposure`: how long `channels: [none]` has held, from git history, silent
under roughly six months, degrading to a lower bound when the exact origin is not visible.
Both gated on `channels` being exactly `["none"]`. Of the artifact classes this axis
enumerates, only a tag (`artifact`) and a committed deploy path (`workflow`) are checked
today — a per-machine service definition (`checkout`), an installed hook (`hook`), sync
membership, and a build/restart procedure (`procedure`/`data`) are each a **named,
deliberate deferral**, not an oversight: `audit/README.md` states why for each. This check
stays descriptor-internal-only in one sense and world-facing in another; it is never paired
with `exposure` regardless — no rule reads one key to decide the other's finding.

### `distribution` — optional

```yaml
distribution: js          # this repository ships a JS tool people install with npx
distribution: compiled    # … a compiled tool (binaries per platform)
```

Says that this repository **distributes a tool**, and which column of CONVENTIONS.md §6
*Distribution*'s table it sits in. The values are that table's own words. The other dimension,
public or private, is read from the GitHub API, never declared. **Omission means undeclared, not
"no tool"**: nothing in a repository mechanically tells a tool from a library or from an app
nobody installs — a root `bin`, a build matrix and a release workflow are each just as true of
those — so the audit checks only a declared value and never infers one (#469). There is no
`none` value; nothing would read it.

What the audit accepts as the install route, per row:

| declared | visibility | route present when |
|---|---|---|
| `js` | public | a workflow step publishes to npm **and** a manifest (root or workspace member) without `"private": true` has a `bin` |
| `js` | private / internal | the root `package.json` has a non-empty `bin` (the `npx github:<org>/<repo>#vX.Y.Z` entry point) |
| `compiled` | public | a workflow step publishes to npm **and** a non-private manifest has a `bin` and non-empty `optionalDependencies` (the per-platform packages, usually generated in CI and so not checked themselves) |
| `compiled` | private / internal | the root `package.json` has a `bin` **and** a workflow calls (`uses: ./.github/workflows/<f>`) a workflow that pushes `refs/tags/dist/` — the [`dist-refs`](templates/dist-refs.yml) template or a renamed copy; a non-reusable workflow pushing them itself counts too. A copy nothing calls is not a route |
| either | unreadable / no remote | either row's route above |

An unknown value is a **finding** (`fail`), like every enum. A declared tool with no route is
**advisory** (`warn`): the evidence is text in this repository's workflows, so a publish step
in a reusable workflow that lives elsewhere is invisible to it. Not coupled to `exposure` —
§6 says *every* distributed tool installs with npx, a team-only tool included.

### `downloads` — optional

```yaml
downloads:
  app: myapp                         # the app's folder on the downloads site
  files: [myapp-{v}.tgz, MyApp_{v}_x64.dmg]   # every final carries these; {v} is X.Y.Z
  optional: [MyApp_{v}_x64.msi]      # published when the Release has it
  installers: [scripts/install.sh]   # stamped with the site root, uploaded beside latest.json
  manifest: .github/downloads/manifest.json   # the default
```

Says that this repository publishes its **finals' files to a self-hosted downloads site**, and
which. Read by the [`publish-downloads`](templates/publish-downloads.mjs) template, which refuses —
before uploading anything — an `app` that is not `[a-z0-9][a-z0-9-]*`, starts with `_` or is a name
the site reserves, a file name with a path in it, a listed file missing from the Release, an invalid
manifest, and a `requires` the site cannot install. Absent means the repo publishes nothing there;
the audit reads no rule from it. The site, the order, the manifest: [`docs/downloads.md`](docs/downloads.md).

### `ci` — deliberately not a field

Not modeled here, on purpose ([CONVENTIONS.md,
CI](CONVENTIONS.md#ci--what-it-is-follows-the-units-shape-how-much-follows-exposure)).
What CI *is* — gate or alarm — is derived from whether the unit has a branch, a fact about
the session (⚖ #233 retired the `writes`-keyed reading — a branch, not a declared value,
decides this now); how thorough it must be is derived from `exposure`. Why `ci` is not a
field: [ADR 539](docs/adr/539-schema-checks-and-gates-rationale.md).

[`gate`](#gate--optional) is not that field: it declares the fast **local** command and which
verdict the skills read (#410), never what CI is or how thorough it must be.

A repo needing something its copied workflow doesn't cover edits that file directly.
Copy-and-own already permits this, and the audit reads the edit as a suggestion at most — CI
templates are guidance (#607; [CONVENTIONS.md §7, *What ship reads*](CONVENTIONS.md#what-ship-reads--the-ci-contract-607)).
Nothing here refuses customization; it refuses a *declared summary* of
behavior the session-shape/`exposure` axes already determine.

### `ceremony` — optional

```yaml
ceremony: standard   # default; omission = standard — no existing repo changes behavior
ceremony: light      # repos where nobody in the room will comb through the trail
```

How much record-keeping DEPTH a session owes this repo — a separate axis from `tier`,
which counts gates to production ([CONVENTIONS.md §2](CONVENTIONS.md#2-tiers)), and from
`room` (who could ever read it). Descriptive, not evaluative — like `deploy:`. It never
says the code matters less; it says the repo has opted out of audit-trail depth.

**What `light` relaxes:**

1. **Evidence & narration** — Phase B evidence comments are skipped; the squash's
   `Closes #N` suffices. Issue narration distills real gotchas only, no progress
   commentary.
2. **Readiness ceremony** — triage orders and groups but skips the `deps-checked` labeling
   pass.
3. **Audit severity** — memory-ceremony gaps (empty readiness column, missing
   evidence, stamp drift on non-CI templates) downgrade to advisories.

**What `light` may never relax:** claim before start · branch-off-trunk & worktree
discipline · reserved ports · main checkout at rest on trunk · squash + `Closes #N` ·
Conventional Commits · CI secret scan + build.

**Narration follows `room`; recoverability follows exposure and irreplaceable state — and
`ceremony` only ever touches the first.** The one coherence rule that survives is the one
that protects someone other than this repo's own room:

- **[Hard — gate: colab adopt refuses]** **`light` is incompatible with `autonomy:
  auto-trunk`.** A repo that wants unattended ships accepts `standard` — that is the
  trade.

**[Hard — gate: colab solo refuses]** **`ceremony: light` no longer, by itself, enables
solo flow.** ⚖ #233 re-based the gate itself: `colab solo` now refuses outright on any
repo declaring `writes: isolated` (the veto, human or not), and on any session that cannot
assert `COLAB_HUMAN=1` — the `writes`-keyed method distinction (`serial-direct` vs
`serial-gated`) this paragraph used to describe no longer exists, both spellings are inert
— see [`writes`](#writes--optional) below for the entry gate and the rules it never
relaxes. Why, with the history: [ADR
539](docs/adr/539-schema-ceremony-and-writes-rationale.md).

### `writes` — optional

```yaml
# (key omitted)          # coexistence — the default
writes: free              # coexistence, spelled out (#283) — IS the former blank
writes: direct             # coexistence, PLUS a declared intent (#283) — declared today, runtime deferred
writes: isolated         # the veto — no trunk-direct here, human or not; NOT the default
writes: serial-direct    # inert (⚖ #233) — identical to omitting the key (reads as `free`, #283)
writes: serial-gated     # inert (⚖ #233) — its one real assertion moved to the axis that owns gating
writes: serial            # LEGACY ALIAS of serial-direct — inert, same as omitted
```

**⚖ #233 (2026-08-19): this field stopped selecting a write-conflict prevention METHOD and
became a two-state VETO.** `writes: isolated` means exactly one thing — no trunk-direct in
this repo, human or not, no field/flag/override lowers that bar. Absence, and every other
declared value (`serial-direct`, `serial-gated`, and the legacy `serial` alias — all three
now INERT, identical to absence), means **coexistence**: a worktree session and an
attended human trunk-direct session (`COLAB_HUMAN=1`, `CONVENTIONS.md` [§5, "The human
flag"](CONVENTIONS.md#the-human-flag--what-colab-human1-asserts)) run side by side.

**#283 (2026-08-27) widened the vocabulary again, without touching the two-state model
above.** `free` and `direct` are the CURRENT spellings the wizard (`colab adopt`) offers;
every pre-#283 spelling — `isolated`/`serial-direct`/`serial-gated`, plus the `serial`
alias — is still accepted and still resolves the same way. `free` is coexistence, spelled
out: it IS the state absence already named. `direct` is coexistence **plus a declared
intent**: stored and reported honestly (`tools/lib/writes-authority.js`'s `writesMode`,
`tools/lib/adopt.js`'s `deriveConsequences`), but its runtime is **deferred** —
`trunkDirectVetoed('direct')` is `false`, identical to `free`, so declaring it changes no
session's actual permissions today. See `CONVENTIONS.md` §2, "writes: direct — declared
today, runtime deferred (#283)" for the four open questions this vocabulary shipped with
and how each is unblocked.

A fourth shape — many units in flight, writing trunk-direct, with no attendance and no
veto — is not legal under either state; nothing coordinates concurrent UNATTENDED
trunk-direct writers, so it stays named as incoherent (`CONVENTIONS.md` [§2](CONVENTIONS.md#writes--the-trunk-direct-veto-and-the-two-things-that-make-a-branch-mandatory), *Writes*)
and has no declarable value.

**The constraint matrix, re-based for ⚖ #233 — read this before granting anything to a
repo that does not declare `writes: isolated`.** Two columns keyed on the descriptor now,
not three keyed on a declared method — the runtime distinction moved into the rows:

| constraint | `writes: isolated` (the veto) | `free` · `direct` · absent · `serial` · `serial-direct` · `serial-gated` (coexistence) |
|---|---|---|
| trunk-direct, human at the keyboard (`COLAB_HUMAN=1`) | **forbidden** | allowed |
| trunk-direct, automated session | **forbidden** | **forbidden** |
| `autonomy: auto-trunk` | allowed | allowed |
| place-claim needed | n/a — nothing writes the shared checkout | yes, on the trunk checkout |
| branch | always | always, except an attended trunk-direct unit |
| `ceremony: light` + `autonomy: auto-trunk` | **forbidden** | **forbidden** |

**Exactly two conditions make a branch mandatory** for an attended trunk-direct
session — every other kind of session (a worktree one) has a branch by construction, so
this now governs solo flow specifically: more than one unit in flight, or a gate that must
inspect a unit before it lands. "It feels safer" is not on that list. A repo where a gate
must inspect every unit says so by *having* one — a trunk-gating CI workflow, or branch
protection (`CONVENTIONS.md` [CI](CONVENTIONS.md#ci--what-it-is-follows-the-units-shape-how-much-follows-exposure))
— never by a declared value; this is where the retired `serial-gated` spelling's one real
assertion now lives.

**The legacy values: `serial`, `serial-direct`, and `serial-gated` all resolve to
coexistence — none of them veto.** `tools/lib/writes-authority.js` is the ONE shared
resolver (the audit and `colab adopt` both read it, the same split
`tools/lib/axis-authority.js` draws for `tier` → `exposure`); its 3-way parse of these
spellings is UNCHANGED (still resolves `serial` toward `serial-direct`, never
`serial-gated`, for the historical reasons below), but nothing downstream treats that
parse as selecting a method any longer — both branches land on the identical veto answer
(none), so the alias question this resolver spends effort on no longer changes any repo's
observable behaviour:

1. **Byte-identical preservation, still the operative reason.** Every repo declaring bare
   `serial` today stays solo-flow-eligible (subject to attendance, ⚖ #233) — including
   this handbook's own descriptor (see this file's own `.github/project.yml`).

**Reclassifying an EXISTING repo's descriptor to `serial-gated` is now presentation-only —
it changes nothing observable.** Now it is inert, identical to leaving the field absent or
as bare `serial` — the field going fully advisory is the next step, per the epic, once
measured.

**Deliberately not coupled to `tier`, `production`, or exposure.** A busy repo with three
concurrent sessions needs a place-claim regardless of whether it has a production deploy;
a quiet repo with one session at a time does not need one merely because it is live. No
coherence rule is audited against `tier`/`production`; do not add one. Why, with the
history: [ADR 539](docs/adr/539-schema-ceremony-and-writes-rationale.md).

**No field for the place-claim itself.** The lock that a shared trunk checkout needs
(`CONVENTIONS.md`, *Solo flow* / place-claims) is a fact about one checkout on one
machine at one moment — the same reasoning that keeps `deploys: {host: branch}` out of
this schema ([§2](CONVENTIONS.md#2-tiers)) applies here: a path on one host is meaningless
read from another, so it lives in session state (`~/.colab/state.json`), never in this file.

### `contention` — optional

```yaml
contention:
  coupled: [database/migrations/, db/schema.rb, openapi.yaml]   # absent = [] = nothing coupled
```

`coupled` lists the repo paths — an exact file, or a directory prefix ending in `/` — that no
two live branches may edit at once: migrations, a schema, a public API contract (#630). It is
the only path-keyed start brake: an orchestrator, and `code-triage` §5's file gate, hold an
issue's start only while a live branch edits a path it will edit **and** that path is listed
here. Every other shared file starts in parallel (`CONVENTIONS.md` §5, *Readiness*). No glob.
`coupled` is the key's only field; the rule it serves is [`CONVENTIONS.md` §2, *Contention*](CONVENTIONS.md#contention--what-may-run-at-once-636).
The list is **inline only** — the audit's reader takes no block list inside a map and reports
one as a finding; an unreadable value reads as absent.

### `promotion` — optional

```yaml
promotion: main-loop     # human (default) · main-loop
```

Who may run the **promotion** (`trunk → main`, via `colab promote`) without a
per-instance human word. Distinct from **release** (the tag), which follows exposure
([CONVENTIONS §6](CONVENTIONS.md#6-releases)): automatic candidates, and a human final
tag wherever the tag deploys production.

- `human` (or absent) — promotion needs `COLAB_HUMAN=1`.
- `main-loop` — the main loop may promote unattended, **but only on a
  `deploy: tag` repo**, where promotion is verification-only (main runs the heavy
  suite; nothing deploys). The release workflow
  ([`templates/release-auto.yml`](templates/release-auto.yml)) acts on it too (#440):
  its daily run runs `colab promote --auto`, which promotes a green trunk that is
  ahead of `main` and dispatches CI there, so the candidate is cut with no human
  step. The final tag stays a human click. Without this value, `--auto` is a no-op.

**[Hard — gate: colab promote refuses]** Unknown values fail closed to `human`. This field **cannot** lower the bar set by
`deploy:` — on a `deploy: push-main` repo promotion *is* the production deploy, and
on a `deploy: manual` repo promotion is the human's signal to run the deploy; both
always require `COLAB_HUMAN=1`. Only `deploy: tag` makes promotion
verification-only, so only there can `main-loop` apply. Nothing here ever
authorizes tagging.

The full permission ladder, one rung per boundary:
**ship** (branch→trunk, gated by `autonomy`) · **promote** (trunk→main, gated by
`deploy`+`promotion`) · **release** (tag — candidates automatic, final tag by exposure,
[CONVENTIONS §6](CONVENTIONS.md#6-releases)).

### `release` — optional

```yaml
release:
  route: public-tool      # none · rapid-app · public-tool · library-fast · deploy-tag · deploy-tag-fast · live
  candidates: auto        # auto · off
  candidates-per-day: 1   # optional — a positive integer; no route has a cap by default (#443)
  test-period: 3d         # <N>d — never shorter than 3d; 0d (no test period) only where the final is human
  final: auto             # auto · human
  guard-run: node scripts/breaking-guard.mjs   # optional — a breaking-change detector (or guard-result: <file>)
  exports: api/public-symbols.txt              # optional — the committed public-symbol list
  npm: .                                       # optional — publish this package directory to npm (public-tool only)
  npm-gate: node scripts/check-pack-allowlist.mjs   # required with npm — the pack-allowlist gate
  version-source: manifest                     # optional — manifest · tag; default tag where the machine cuts the tag (#438, #484)
  final-grant: 123                             # optional — deploy-tag / deploy-tag-fast only: the operator's recorded grant (#441, #446)
  first-stable: 124                            # optional — where the cut makes a candidate: the owner's recorded decision to take 0.x to v1.0.0 (#869)
  health-url: https://app.example.com/health   # deploy-tag / deploy-tag-fast (required there) — the endpoint reporting the running version (#446, #452)
  rollback: auto                               # deploy-tag-fast only — the deploy rolls itself back on a failed check (#446)
  final-spacing: 1h                            # deploy-tag-fast only — minimum time between finals, <N>h · <N>d, never under 1h (#446)
```

How the **release** — the tag — runs on this repo: which
[release route](CONVENTIONS.md#6-releases) it takes, whether candidate tags
`vX.Y.Z-rc.N` are cut automatically (and, if this repo opts in, at most how many a day), how long a candidate's test period
lasts, and whether its final `vX.Y.Z` is automatic. The one block that is a nested map; the
audit's reader accepts it under this key and no other.

**Absent means the default, and the default is derived — never declared.** The route comes
from `exposure` + `deploy` (+ `production`), and each route carries its own policy, exactly
as [CONVENTIONS §6's release routes](CONVENTIONS.md#6-releases) table them:

| Descriptor | Derived `route` | May declare | `candidates` | `candidates-per-day` | `test-period` | `final` |
|---|---|---|---|---|---|---|
| `exposure: none` / `self` | `none` | `none` | `off` — no tags | — | `3d` | `human` |
| `exposure: released`, `production: null`, `deploy: none` — adopters install it | `public-tool` | `public-tool` · `rapid-app` · `library-fast` · `none` | `auto` | uncapped | `3d` | `auto` |
| `exposure: released`, `deploy: tag` — the tag deploys production | `deploy-tag` | `deploy-tag` · `deploy-tag-fast` (grant + health gate only, below) · `none` | `auto` | uncapped | `3d` | `human` — `auto` only by an operator's grant (`final-grant`, below) |
| `exposure: released`, `deploy: manual` — a person deploys from the tag | `deploy-tag` | `deploy-tag` · `none` | `auto` | uncapped | `3d` | `human` |
| `exposure: live` | `live` | `live` · `none` | `off` — the promotion is the deploy | — | `3d` | `human` |
| anything else — undeclared or unknown `exposure`, a bare `tier: B`, a `released` repo whose `deploy`/`production` match no row | none — fail closed | `none` | `off` | — | `3d` | `human` |

The two routes only a no-production `released` repo may choose, and what they change:

| Route | `candidates` | `candidates-per-day` | `test-period` | `final` |
|---|---|---|---|---|
| `rapid-app` | `auto` | uncapped | `3d`, newest clean candidate finalizes; a newer one does not restart its clock | `auto` |
| `library-fast` | `off` — the tag triggers the publish; `v1.0.0-rc.N` candidates while `release.first-stable` is live (#869) | — | none — except a `v1.0.0` candidate, `3d` | `auto` — except a `v1.0.0` final, a human act after a clean test period (#869) |

And the one route a `deploy: tag` repo may choose besides its derived `deploy-tag` — only with
the operator's grant and a declared health gate (*`deploy-tag-fast`*, below):

| Route | `candidates` | `candidates-per-day` | `test-period` | `final` |
|---|---|---|---|---|
| `deploy-tag-fast` | `off` — `release cut --auto` tags the final itself | — | none — finals at least `final-spacing` apart | `auto`, on every green trunk head, deployed in the same run |

Legacy `tier: A` reads as `released` and takes the route its `deploy` names; `tier: C` reads
as `live` ([`tier`](#tier--optional-legacy)). `final` applies only to a candidate (or, on
`library-fast`, to the tag itself), so with `candidates: off` elsewhere it has nothing to act
on.

**`route` chooses; it never widens.** A declared route must be one the descriptor's row
permits (the *May declare* column). A route outside that set is a **failure**, and the
derived route stays in effect. If the repo really changed, change `exposure`/`deploy`
first. `none` is permitted everywhere: turning releases off is always a narrowing.

**The other keys may narrow the route in effect, never widen it.** Each moves in one
direction only, measured against the route — declared, or derived:

- `candidates` — `auto` → `off` is a narrowing; `auto` where the route cuts none is a
  **failure**. `none`, `live`, `library-fast` and a fail-closed descriptor reject
  `candidates: auto`.
- `candidates-per-day` — a positive whole number, an **opt-in** cap. No route carries one
  by default (#443, reversing #439's derived cap of `1` on `rapid-app` and `public-tool`):
  the newest candidate always names trunk's head. So any value narrows. A repo that declares one still gets the guarantee: inside the
  rolling 24h window `colab release cut --auto` is a no-op, and the first run after it — a
  merge's green CI or the daily schedule — cuts **main's head**, never an older commit. On
  a route with no candidates it has nothing to cap and is a **failure**.
- `final` — `auto` → `human` is a narrowing (a no-production repo that wants a person to
  finalize each release may say so); `auto` where the route says `human` is a **failure**.
  `final: auto` on a `deploy-tag` route is never an override — where the final tag deploys
  production, no key *on its own* lowers that. The one exception is the operator's grant,
  `final-grant` below, and it is a recorded human act, not a value.
- `test-period` — a whole number of days, `<N>d`. Longer than `3d` narrows; shorter is a
  **failure**. On `library-fast` and `deploy-tag-fast`, which have no test period, it is a
  failure too — a `v1.0.0` candidate on `library-fast` runs the default `3d` without declaring it (#869). **One exception: `0d`, where the final is a human act** (`final: human`,
  `deploy-tag`'s own default included) — no test period at all, because the human's finalize
  is the test: `colab release finalize --tag <any open rc> --answered-by <name>` tags it as soon
  as every other check passes, and `--auto` posts `candidate-ready` on its first run (#549).
  Where the final is automatic, `0d` is a failure: the period is the only look a candidate
  gets there, and no human looked. No value shortens it for one version — a person does (#627): `--early` with the human bar ([CONVENTIONS §6](CONVENTIONS.md#6-releases)) finalizes the newest candidate before the period elapses, every other check intact; the declared period still binds every automatic final.

**Three keys add evidence to the computed version, never permission** (#422) — they narrow and
widen nothing, so each only has to be a non-empty string:

- `guard-run` — a command `colab release cut --auto` runs at the repo root (with
  `COLAB_RELEASE_FROM` / `COLAB_RELEASE_SHA` set) to detect a breaking change the commit types do
  not reveal; it prints one JSON object, `{"breaking": true|false, "findings": [string]}`.
- `guard-result` — instead, the path of a file an earlier CI step wrote in that same shape. One
  detector or the other: declaring both is a failure.
- `exports` — a committed list of public symbols, one per line; a line removed since the last final
  tag is a breaking change (`package.json` `exports`/`bin` are read without it).

**[Hard — gate: colab release cut refuses]** A guard that cannot be read refuses the cut — the contract and the rest of the computation:
[`tools/README.md`, *Release cut*](tools/README.md#release-cut-candidates).

**Two keys opt a `public-tool` repo into publishing to npm** (#433) — the `npm` job of
[`templates/release-auto.yml`](templates/release-auto.yml), in the same run that tagged
([CONVENTIONS §6](CONVENTIONS.md#6-releases)):

- `npm` — the package directory, relative to the repo root (`.` for the root). Its `package.json`
  must name a package and must not be `"private": true`; it needs no `version`, which the job
  stamps from the tag.
- `npm-gate` — the command run at the repo root, after the version stamp and before every
  `npm publish`, that fails when the tarball would carry a file nobody meant to ship (a
  pack-allowlist check). It is not optional.

They are a pair — one without the other is a **failure** — and they fit only the
`public-tool` route: on any other route, declared or derived, they are a **failure**, since an
app's tag deploys and `rapid-app` / `library-fast` are not published by this workflow. A
directory outside the repo (absolute, or through `..`) is a failure too. Absent, nothing
publishes to npm. Repository visibility is not in this file, so a private repo declaring them
passes here and is refused by the workflow itself — and failed by the audit's public-npm check
(#432). `colab release npm` prints what the job would do
([`tools/README.md`, *Release npm*](tools/README.md#release-npm)).

**`version-source` says where the tag's version comes from** (#438) — `manifest` or `tag`. It
narrows and widens nothing; it only decides which file the number lives in.

**The default follows the route** (#484): `tag` wherever the machine cuts the tag —
automatic candidates (`rapid-app`, `public-tool`, `deploy-tag`) or a final `release cut
--auto` tags itself (`deploy-tag-fast`) — and `manifest` everywhere a person cuts it
(`library-fast`, a route narrowed to `candidates: off`, every route that cuts no tag). It
is read from the route as narrowed, so `candidates: off` moves it back to `manifest`. A
declared value always wins, in either direction; an invalid one is a finding and leaves
the route's default.

- **[Hard — gate: colab release cut refuses]** `manifest` — every declared manifest (`VERSION`, `package.json`, `Cargo.toml`,
  `pyproject.toml`) must already equal the tag at the tagged commit, or `colab release cut` /
  `finalize` refuse at `manifest-version`. With no manifest declared the tag is the version
  either way, so it costs a manifest-less repo nothing. Declare it on an automatic route only if
  the repo really commits a manifest bump to trunk before every cut.
- `tag` — the manifests are **derivable**: `manifest-version` skips one that differs and
  names it, and the tag message records it (`Derivable manifests …`). The repo's own
  release or deploy step stamps the number from the tag — on a deploy-only ref, or at
  build time — **never as a commit on trunk**, which the release workflow never pushes. A
  manifest that cannot be read at all (an unparsable `package.json`, an empty `VERSION`)
  still refuses: derivable says where a number comes from, not that a broken file is fine.
  A defaulted `tag` says so in the tag message (`… the default on a route that tags
  automatically`), so a stale manifest stays visible on every cut.

**`final-grant` lets an operator make one `deploy-tag` repo's final automatic** (#441). The
default stays: a final tag that deploys production is a human act. An operator who chooses
otherwise for a repo records that ruling on a decision issue (`colab decision <N> --record
--ruled-by <human>`) and names it here, with `final: auto`:

- **Shape and place.** The decision issue's number (`123` or `"#123"`), on the `deploy-tag`
  route of a `deploy: tag` repo only — anywhere else it is a **failure**. `deploy: manual` stays
  human: a person runs that deploy anyway. `final: auto` on `deploy-tag` without it remains the
  widening failure above.
- **A tracker fact, checked on every read.** The audit and every `colab release finalize` read
  the decision issue: it must carry the `decision-recorded` label and a live `⚖ Decision
  recorded` comment by a trusted human (`trust-humans`, when declared). Unreadable, reopened, or
  never recorded → the audit **fails**, and finalize falls back to the human final.
- **Revocable at once.** Deleting the line, or `final: human`, revokes it; so does
  `colab decision <N> --reopen`. The next finalize reads the new state.
- **An agent never writes it.** The grant is the operator's choice, transcribed; the
  conditions an automatic deploying final adds on top of a candidate's are in
  [CONVENTIONS §6](CONVENTIONS.md#6-releases).

**[Hard S2.release.49 — refuse: the 0.x to v1.0.0 step without a live recorded decision]** **`first-stable` lets a repo owner decide the one number a commit cannot compute: the step to `v1.0.0`** (#869). Every other number stays computed; without it the `0.x` → `1.0.0` step is refused.

- **Shape and place.** The decision issue's number (`123` or `"#123"`), valid only where the cut makes a candidate: `public-tool`, `rapid-app`, `deploy-tag`, and `library-fast` with `final: auto` (there the cut makes a `v1.0.0-rc.N` candidate for this one version instead of tagging the final). On `deploy-tag-fast`, `none`, `live`, `candidates: off`, and `library-fast` with `final: human` it is a **failure**.
- **[Hard S2.release.51 — refuse: a first-stable record without a live trusted decision]** **A tracker fact, checked on every read.** The decision issue must carry the `decision-recorded` label and a live `⚖ Decision recorded` comment by a trusted human (`trust-humans`, when declared); its body carries exactly one `First stable version: v1.0.0` line — no line, two lines or another version is a refusal. An unreadable, reopened or never-recorded decision is not live: the audit **fails** (under `--offline` it records the check as not checked), `colab release cut` refuses a `0.x` → `1.0.0` cut, and `colab release finalize` refuses or skips `v1.0.0` candidates.
- **[Hard S2.release.52 — refuse: a v1.0.0 final without a person's go]** **It sets the version, never the final.** While live, a `0.x` repo's next cut is `v1.0.0-rc.N`; every release check still applies, and a breaking change still owes `MIGRATION.md` for `v1.0.0`. The final `v1.0.0` is a person's go on every route: on automatic routes its test period (3 days even on `library-fast`) must run clean before `release finalize` stops at `candidate-ready` and hands over `COLAB_HUMAN=1 colab release finalize --tag v1.0.0-rc.N --answered-by "<name>"`; on `deploy-tag` the human bar is as today. The tag message records `Version decided by: release.first-stable -> decision #N, ruled by …`.
- **Revocable and spent once.** Deleting the line, removing the key, or `colab decision <N> --reopen` revokes it at once: existing `v1.0.0-rc.N` candidates cannot be finalized, while `0.x` candidates continue on their prior path. Once a final or any tag at or above `1.0.0` exists, the decision is spent and the computed bump resumes.
- **An agent never records it or gives the final go.** The ruling is the owner's, transcribed; an agent may run the cut once it is live, and only relays the handoff.
- **Rollout.** An older CLI rejects the unknown `release.first-stable` key; the key lands only once the handbook reference carries this change. A library whose own publish workflow runs on any `v*` tag could publish `v1.0.0-rc.N` on a hand cut. A repo without `trust-humans` treats write-access accounts as human, the same limit as `final-grant`.

**`deploy-tag-fast` — a final on every green head, for a `deploy: tag` repo the operator chose
it for** (#446). No candidate and no test period: `colab release cut --auto` tags `vX.Y.Z` on
main's green head and the release workflow deploys it in the same run. Three keys stand in for
the test period it does not have, and the route stands only with all of them:

- `final-grant` — the operator's recorded ruling, read exactly as above (the same reader, the
  same audit failure, the same revocation). On this route it needs no `final: auto` beside it:
  the route itself is the automatic final. `final: human` here is a **failure** — there is no
  candidate for a human to finalize; declare `route: deploy-tag` for that.
- `health-url` — an absolute `https://` URL the release workflow polls after the deploy until it
  reports the version (the template's `deploy` job). Anything else is a **failure**. It is the
  one verify key every deploy shares (#452): also legal on `deploy-tag` (below), never required
  there.
- `rollback: auto` — the only accepted value: the operator's statement that the deploy
  restores the previous version by itself when that check fails.

Missing any of the three → the route is a **failure** and the derived `deploy-tag` stays in
effect, final human — it fails closed, never into an untested automatic deploy. Only on
`deploy: tag`: `deploy: manual` and a no-production repo reject it (`library-fast` keeps its
meaning — nothing it tags reaches production). `final-spacing` — `<N>h` or `<N>d`, default and
floor `1h` — keeps two finals at least that far apart; inside it a run is a no-op and the first
run after it tags the head. Shorter, `0h` or a minute value is a **failure**. `rollback` and
`final-spacing` on any other route are a **failure**, and so are `candidates`,
`candidates-per-day` and `test-period` on this one. The gates it keeps — trunk CI green, no
`release-hold`, no ungranted migration since the last final — are in
[CONVENTIONS §6](CONVENTIONS.md#6-releases).

**`health-url` on `deploy-tag` — the container deploy's version check** (#452). On route
`deploy-tag` (`deploy: tag` or `deploy: manual`) `health-url` is optional and grants nothing: it
names the URL [`templates/deploy-container.yml`](templates/deploy-container.yml) waits on until
it reports the version just deployed, and the deploy is green only then. Same shape rule (an
absolute `https://` URL, else a **failure**). On a route nothing deploys from — `public-tool`,
`rapid-app`, `library-fast`, `none`, `live` — it is a **failure**: there is no running version to
check. A workflow running the container deploy with no `health-url` declared (and no
`HEALTH_URL` set in the copy) is an audit **advisory**: every one of its deploys would fail its
first step.

An unknown sub-key, a value outside its set, or a scalar `release:` is a failure too. **No
key picks or approves a version number** — every number is computed, majors included, and a
major without a migration section carrying its measured cost is refused
([§6, *Versioning*](CONVENTIONS.md#6-releases)). `release.first-stable` is not a value that
picks one: it points at a recorded owner decision that sets only the fixed step to `v1.0.0`;
the final still waits for a person's go and every other number stays computed.

What reads it: the audit, and the release tooling (`colab release cut` #338, `colab
release finalize` #339, and the release workflow that runs both), all through
`tools/lib/release-policy.js` — the one executable version of the tables above. If this
page and that module ever disagree, the module is what runs; report the drift. Why, with
the measurements: [ADR 539](docs/adr/539-schema-release-rationale.md).

### `generated` — optional

```yaml
generated: ["resources/js/routes/**", "schemas/lock.json"]
```

Path globs that are **regenerated, not authored** (codegen output, lockfiles).
`colab ship` treats a sync-merge conflict confined to these as resolvable by the
repo's `.colab/hooks/pre-ship` regen step instead of forcing a human — on a single
branch's sync (B0) and equally inside a `ship --batch` build, where it regenerates on the
combined head rather than dropping the member (#387). Extends the
built-in default set (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`,
`composer.lock`, `Cargo.lock`, `go.sum`, `dist/`, `build/`, `public/build/`, `.astro/`).

### `live-env` — optional

```yaml
live-env: none      # absent = code-wrap A3's hermetic second test run is required
```

Declares that this repo's tests read **no live environment** — nothing from the user's home
directory, no local daemon or dashboard, no token from the shell. It is the only way to skip the
hermetic second run of the test step that `code-wrap` A3 requires (`colab gate-hermetic`, #403):
a fresh empty `HOME`, every service-address/credential/socket variable unset, network off where
the platform allows it. **Absent means the run happens** — the default is the check, not the
exemption.

Why the hermetic run exists, measured before the key: [ADR
539](docs/adr/539-schema-checks-and-gates-rationale.md).

- **`none` is the only value.** Anything else is a finding. The reader treats it as absent, so
  the hermetic run still happens, but a declaration that silently does nothing is not an answer.
- **Only trunk's value counts.** `colab gate-hermetic` reads `live-env` from `origin/<trunk>`
  (else the local `<trunk>`), never from the branch being gated — a branch cannot opt its own
  tests out. A branch-only declaration is named in the output and the run still happens.
- **Declare it only when it is true, and cheap to keep true.** A repo whose suite is too
  slow to run twice is a better candidate for a faster split test step than for this key.
- The one reading is `tools/lib/hermetic.js` `parseLiveEnv`; the audit reports the value
  (`--json`: `liveEnv`).

### `tree-reuse` — optional

```yaml
tree-reuse: off     # absent = trunk may skip its suite on a tree a green branch run already passed
```

Turns off the trunk half of the CI templates' `dedupe` guard (#493). Without it, a push to
trunk whose tree is byte-identical to the tree of a green `push` run of the same workflow
on another ref of this repo skips the suite and cites that run. **Absent means reuse is
on.**

- **Declare `off` when trunk's run proves something a branch run cannot**: the suite reads secrets
  or variables only trunk gets, steps branch on `github.ref`, the runner image or a toolchain
  download is unpinned, or a trunk run is itself the deliverable someone audits.
- **`off` is the only value.** Anything else is a finding. The guard reads *any* `tree-reuse:`
  line as off — the stricter direction, so the full suite runs — but a value nobody defined is
  not a declaration anyone can trust.
- **Read at the pushed sha.** The guard fetches `.github/project.yml` at the trunk commit it is
  judging, so the declaration that counts is the one that landed with that commit.
- Trunk-only jobs (publish, deploy, release) are never gated by the guard, whatever this says.
- The one reading in tooling is `tools/lib/tree-green.js` `parseTreeReuse`; the audit reports the
  value (`--json`: `treeReuse`).

### `ci-docs-skip` — optional

```yaml
ci-docs-skip: [docs/api/]   # absent = on, nothing excluded · [] = the same · off = off
```

The docs-only path list. `colab ship` lands a change whose every path is documentation
(`tools/lib/docs-only.js`) without waiting for CI, after a secret check (`CONVENTIONS.md` §4,
[*Docs-only — no CI wait*](CONVENTIONS.md#docs-only--no-ci-wait-606), #606). **Absent means on.**

- **A suite that reads documentation MUST list what it reads** — a generator's `docs/api/`, a
  README a link checker reads, a doc index a test checks. A change to a member, or under it
  (`docs/api` never matching `docs/apiary.md`), is not docs-only. Nothing detects an unlisted one.
- **`off`** (or a YAML 1.1 `false`): every change needs CI. Members are plain paths: no glob, `..`,
  `.` or leading `/`, only `[A-Za-z0-9._/-]`. Anything else, an empty value included, is a finding
  and reads as off. A `.txt` a suite pulls in under a name that is not a build input (a `-r`
  include): list it. The list never narrows the autonomy exception (#345).
- A CI copy cut before #607 may still run the #570 guard, which reads the same list but opt-in:
  there, absent and `off` both run the full suite. One reading in tooling: `tools/lib/docs-only.js`
  `parseCiDocsSkip` (`--json`: `ciDocsSkip` — the list, `"off"`, or null when invalid).

### `docs-only-paths` — optional

```yaml
docs-only-paths: [public/images/blog]   # absent = [] = nothing added
```

Extra repo paths whose content files count as docs-only **for the no-CI-wait path only** (#626):
under a member, `.md`/`.mdx`/`.txt` and the `docs/` design-artifact types
(`.png .jpg .jpeg .gif .webp .svg .pdf`, any case), text or binary. Plain paths as `ci-docs-skip`
members — no glob (`public/images/blog`, not `public/images/blog/**`). It never widens the autonomy
exception (#345); `ci-docs-skip`, agent rules, config dirs, symlinks and submodules still win.
Anything else is a finding and reads as absent. One reading: `tools/lib/docs-only.js`
`parseDocsOnlyPaths` (`--json`: `docsOnlyPaths`, null when invalid).

**`.github/secret-scan-terms` — optional.** Forbidden terms for that secret check, read at the
target's tip, in [`templates/identity-vocabulary.example`](templates/identity-vocabulary.example)'s
format (`re:` lines included). A term under 3 characters or a bad expression refuses the ship.
**It is committed, so it is as public as the repo:** a vocabulary of sensitive names stays outside
every repository ([ADR 606](docs/adr/606-docs-only-no-ci-wait-rationale.md)).

### `instruction-files` — optional

```yaml
instruction-files: upstream   # absent = every CLAUDE.md is judged
```

A fork whose `CLAUDE.md`/`AGENTS.md` belong to the upstream it tracks (`CONVENTIONS.md` §9, *A
fork of an upstream*) declares this, and the instruction-file check — the audit's
`prose-in-claude-md`/`no-agents-md`, the pre-commit hooklet, the reusable CI workflow, all one gate —
passes without judging them (#602). It is the committed record of `colab adopt`'s fork test, written on
a detected fork, never a second test — read by CI and by ship's CODEOWNERS fork test (#658).

- **`upstream` is the only value.** Anything else is a finding; it reads as absent, so the files are judged.
- **Read on the judged side** — the head commit, the index or the working tree — never the merge base,
  so the change that adopts the CI caller and appends the Conventions block can declare it too.
- The one reading is `tools/lib/instruction-file.js` `parseInstructionFiles` (`--json`: `instructionFiles`).

### `ship-gate-workflows`, `ship-ignore-workflows` — optional

```yaml
ship-gate-workflows: [CI]          # absent = every push / pull_request-triggered workflow counts
ship-ignore-workflows: [Deploy]    # absent = nothing beyond the default is set aside
```

Which workflow runs at a sha count as **its CI** for `colab ship`'s CI gate, `colab trunk-ci`,
`colab ci-wait --sha` (#503) and `colab release cut`'s ci-green / full-suite (#624). **Absent means the runs that verify the code
count** — those triggered by `push`, `pull_request`, `pull_request_target` or
`merge_group` — and every run of another trigger at the same sha is set aside and named in
the verdict: a `workflow_run` release ([`release-auto.yml`](templates/release-auto.yml)
fires when CI completes, then cuts a candidate, publishes and deploys to staging), the
same template's scheduled finalize, a dispatch, a deploy. Those runs act on the verdict
after it exists; a failure there belongs to the release lane, so it neither turns trunk
red for ship nor makes ship wait.

**One exception: a `workflow_dispatch` run of the workflow that verifies the code** (#567).
It counts when the workflow's own file at that sha is triggered by a branch push or a pull
request — so it is the CI, not a release lane that merely accepts a manual trigger — and that
workflow has **no** push or pull-request run at the sha. That is the recovery for a lost
`push` event (the forge dropped it, so there is no run to re-run): dispatch the CI workflow on
trunk, and its run at that sha is the verdict, red or green. Where the push run exists it stays
the verdict. The verdict detail names every run counted this way. A tags-only `push:` trigger
does not make a workflow a code verifier, and a sha whose tree cannot be read rescues nothing.

- **`ship-gate-workflows`** — the explicit set. Exactly these workflows count, whatever their
  trigger; every other workflow at the sha is set aside. Declare it when a workflow that verifies
  the code is not push-triggered.
- **`ship-ignore-workflows`** — set these aside as well, even when push-triggered (a deploy that
  fires on a push to trunk). A name in both lists is set aside. `colab release finalize`'s `cut-run`
  check reads the same list (#819): a run of an ignored workflow at the candidate's commit that is
  neither the run the tag records as the cutter nor a run on the candidate's own tag is named and
  set aside, so a deploy that simply began at the same commit does not refuse a good candidate.
- Values are workflow **names** (the workflow file's `name:`), the one workflow identity every run
  read carries. A single string is read as a one-item list. An empty list, or an entry that is not a
  non-empty string, is a finding, and the reader ignores that key and applies the default.
- A run with no recorded trigger (an older read) is counted.
- Not the [`ci`](#ci--deliberately-not-a-field) field that page refuses: this says which runs the
  ship gate reads, never what CI is or how thorough it must be.
- The one reading in tooling is `tools/lib/verify-runs.js` `parsePolicy`; the audit reports the
  value (`--json`: `shipCiWorkflows`).

### `release-only-checks` — optional

```yaml
release-only-checks:                                 # absent = every trunk red holds every branch
  Install smoke: [packaging/, scripts/install.sh]    # a whole workflow, by its `name:`
  "CI / install (*)": [installer/**]                 # one job of a workflow; `*` in the job part
```

Checks that matter only to a **release**, each next to the paths it covers (#736). When trunk's
red at its head comes **only** from these checks, and something else ran green there, `colab ship`
lets a branch land if it touches none of the paths of the checks that are red; the trunk-CI row,
`--dry --json`'s `releaseOnly` and a `CI-Release-Only:` trailer name the red it ignored. A branch
that touches them falls through to the cure rule and the ci-grant, as before. Nothing else reads the
key: `colab trunk-ci` still reads the red, and `colab release cut` still refuses that commit.

- A key is a workflow's `name:`, or `<workflow> / <job>` (split at the first ` / `), quoted or
  not; a name containing `:` cannot be declared. Each value is an **inline** list of
  CODEOWNERS-style paths, and must not be empty.
- An owner's grant: ship reads it at **trunk**, never from the branch it judges.
- Any malformed entry is a finding, and the reader ignores the whole key, so it exempts nothing.
- The one reading in tooling is `tools/lib/release-only.js`; the audit reports it
  (`--json`: `releaseOnlyChecks`). Mechanics: [`tools/docs/red-trunk.md`](tools/docs/red-trunk.md#release-only-checks--a-red-only-a-release-reads-736).

### `integration-profile`, `heavy-workflow` — optional

```yaml
integration-profile: gated    # gated · qualify · release-heavy · promote; absent = release-heavy
heavy-workflow: ci-heavy.yml  # the heavy lane's file in .github/workflows; absent = ci-heavy.yml
```

**[Hard — gate: colab ship / release / promote refuse]** Where the heavy CI lane runs and what a
green trunk promises ([CONVENTIONS.md §7, *Integration profiles*](CONVENTIONS.md#integration-profiles--where-the-heavy-lane-runs-and-what-a-green-trunk-promises-610)).
**Absent reads `release-heavy`** — #607's two lanes exactly, so a repo that never declares changes
nothing. Only `gated` changes `colab ship`: a code landing (serial or `--batch`) needs a green run
of the heavy workflow at the candidate's exact sha, and a real ship dispatches a missing one and
pauses (exit `3`). `promote` gates `colab promote` the same way at the promoted trunk tip. Under
every profile, a final release needs the heavy lane green at its sha wherever the repo has one.

`heavy-workflow` names the heavy lane by **file**, because that is what a dispatch takes; ship reads
the file's `name:` at the sha to know which runs are heavy. Any other value fails the audit and the
readers fail closed to the default: a typo must not weaken a declared `gated` silently.

### `gate` — optional

```yaml
gate:
  smoke: npm run smoke     # the fast local check code-wrap A3 runs once (lint, types, changed tests)
  authoritative: ci        # ci | local — absent = local
```

Where the gate's **verdict** comes from (#410). With `authoritative: ci`, `code-wrap` A3 runs
`smoke` once — no hermetic second pass — and pushes; the verdict is the branch-CI run at the
pushed head sha, which the hand-off names by run id and `code-ship` reads instead of re-running
tests locally. A clean CI runner is the hermetic run by construction. **Absent, or
`authoritative: local`, means today's gate exactly**: the local full gate plus
`colab gate-hermetic` (`live-env` above).

Why `gate` can take its verdict from CI: [ADR
539](docs/adr/539-schema-checks-and-gates-rationale.md).

- **`ci` needs branch CI that can arrive.** It takes effect only where a workflow fires on a push
  to a session branch (`tools/lib/gate.js` `gateMode`); a repo whose CI runs on PRs and trunk
  pushes alone stays on the local gate however it is declared, and the audit warns. #408's other
  two conditions still apply, and the skill checks them: the workflow runs the tests, on a runner
  that does not share a developer's machine.
- **A block, not an inline map.** `gate: { smoke: … }` is not parsed by this descriptor's readers
  and is a finding. `smoke` is required; `authoritative` is `ci` or `local`; any other key is a
  finding. A `#` in the command starts a comment — wrap the command in a script if it needs one.
  Every defect is read as absent (local full gate) while the audit fails it.
- **Only trunk's value counts**, as with `live-env` — a branch cannot move its own verdict to CI.
- The one reading is `tools/lib/gate.js` `parseGate`; the audit reports the value (`--json`:
  `gate`).

### `node`, `php`, `python` — optional toolchain pins

```yaml
node: 22
php: 8.4
python: 3.13
```

Explicit toolchain versions. These **win** over the ecosystem manifest per the
precedence in [CONVENTIONS.md §7](CONVENTIONS.md#7-ci-and-toolchain):

| Key | Manifest it overrides |
|---|---|
| `node` | `.nvmrc`, then `package.json → engines.node` |
| `php` | `composer.json → require.php` |
| `python` | `.python-version`, then `pyproject.toml → requires-python` |

Use only when the manifest cannot express the truth, or for a deliberate pin —
the manifest is the normal answer. If neither source declares a version, CI must
fail, not guess.

**`requirements.txt` is not a manifest for this purpose.** It pins dependencies, never the
interpreter. A Python repo carrying only a `requirements.txt` has declared nothing about
which Python it runs on, so it must set `python:` here or add a `.python-version`.

When a pin here contradicts the manifest, the audit tool reports it. That is
intentional: a disagreement is a finding to surface, not to auto-resolve.

## Sibling file: `.github/factories.yml`

Optional. It declares the teams ("factories") that share one repository with nothing but its forge
([CONVENTIONS.md §5, *Factories*](CONVENTIONS.md#factories--several-teams-on-one-repository-739)).
It is a separate file, not a `project.yml` key, and it is read from trunk only, like `trust-humans`.
The one reading is `tools/lib/factories.js` `parseFactories`; the audit runs it.

```yaml
version: 1
steward: core                      # the factory that owns intake, trunk health and release
forge: github.com                  # the repository's one home forge, a host name
factories:                         # a map keyed by factory id, never a list of factory objects
  core:
    tier: steward                  # steward · partner · outside
    machines: [box-a, box-b]
    key: ssh-ed25519 AAAAC3Nza…     # one SSH public key line
    humans: [operator-a]           # logins that count as a human for grants
    slices: [slice:core]
  mobile:
    tier: partner
    machines: [mobile-1]
    key: ssh-ed25519 AAAAC3Nza…
    slices: [slice:mobile]
steward-areas: [CONVENTIONS.md, .github/**]   # path globs whose change needs one steward verdict
```

| Rule | Failure it prevents |
|---|---|
| `version: 1`; no key outside the ones above, at either level | a file written for a format the reader does not know |
| `factories` a map; a factory id is lowercase letters, digits and hyphens, declared once | two factories merged silently under one id |
| `steward` names the one factory whose `tier` is `steward` | intake and release with no owner, or two |
| `machines` non-empty; each machine id in exactly one factory | one machine's claim read as two teams' |
| `key` one SSH public key line; no two factories share a key | a signature that proves no single factory |
| `slices` are `slice:<name>` labels; each in exactly one factory | two teams both owning the same issues |
| `humans` logins (may be empty); `steward-areas` path globs | — |

**An invalid file trusts nobody.** Every lookup answers "no factory, no human", and the audit fails
each finding: a reader that fell back to "no file" would drop every rule the file turns on.

## Examples

Tier B (no production yet):

```yaml
tier: B
trunk: main
production: null
deploy: none
stack: capacitor-vite
ports: [5220]
```

Tier C (live, and the promotion is the deploy — no tag ritual):

```yaml
tier: C
trunk: dev
production: https://site.example.com
deploy: push-main
stack: astro-static
```

Tier A (live product):

```yaml
tier: A
trunk: dev
production: https://app.example.com
deploy: tag
stack: laravel-inertia
ports: [8080, 8081]
php: 8.4
```

Tier A, deployed by hand (live, but no workflow and no tag trigger):

```yaml
tier: A
trunk: dev
production: https://app.example.com
deploy: manual
runbook: docs/deploy.md
stack: fastapi + vite spa
```

Tier A, single-trunk tag-gated, deployed by an external GitOps poller:

```yaml
tier: A
trunk: main
production: https://app.example.com
deploy: tag
runbook: docs/deploy.md
releaseBranch: release
stack: laravel-inertia
```

Declared purely by axis, no `tier` key at all — the shape a repo adopting the model fresh
should reach for, live product, tag-gated, gates counted by `exposure` rather than derived
from a letter:

```yaml
trunk: dev
production: https://app.example.com
deploy: tag
stack: laravel-inertia
exposure: released
room: team
writes: isolated
```

`tier` is optional precisely so this is legal on its own: `exposure: released` with a
non-null `production` and a committed deploy path is a complete answer to "how many gates
stand between a merge and users," and nothing here reads a `tier` that was never written.
Add `tier: A` later only if something outside this handbook still expects to read it.

Tier B, but genuinely consumed — a public, tag-published repo with real adopters and no
server, `exposure` declared alongside `tier`, and one writer serving many readers (this
repo's own shape):

```yaml
tier: B
trunk: main
production: null
deploy: none
stack: docs + copy-and-own CI templates + audit CLI (no build)
writes: serial
room: public
exposure: released
channels: [artifact]
```

Note `writes: serial` beside `room: public` — the two axes are independent, and this is
the shape that shows it. One writer at a time says nothing about who reads the record;
`writes: serial` never implies `room: solo`.

## Validity rules (what the audit tool checks)

| Rule | Failure it prevents |
|---|---|
| file present and parseable | undescribed repo — agents guess |
| `tier` and `exposure` both absent → **finding**, "no axis of record" | a descriptor with no answer at all about gate count |
| `tier` and `exposure` both present and disagreeing about gate count → **finding** | a descriptor that contradicts itself about how many gates its own pipeline has |
| `tier` ∈ {A, B, C}, when set | — |
| **Legacy path** (`tier` set, `exposure` absent) — reproduces every rule below, worded against the tier letter, byte for byte with pre-#144 behaviour: | |
| `tier: A` → `trunk: dev`, `production` non-null, `deploy` ∈ {`tag`, `manual`} | a release branch nothing consumes |
| `tier: A` + `deploy: push-main` → **finding**, pointing at tier C | claiming a release gate the pipeline does not have |
| `tier: C` → `trunk` a branch distinct from `main` (`dev` by default, any name conforming), `production` non-null, `deploy: push-main`, a deploy workflow exists | a tier whose shape does not match its mechanism |
| `deploy: tag` (or `push-main`) → a deploy workflow exists | a tier claimed but never wired up |
| `deploy: manual` → `runbook:` set, and the path exists in the repo | a hand-deploy only one person knows how to run |
| `tier: B` → `trunk: main`, `deploy: none`, `production: null` | ceremony without benefit |
| **Axis path** (`exposure` set — governs regardless of whether `tier` is also set): | |
| `exposure: live` → `trunk` a branch distinct from `main` (`dev` by default, any name conforming), `production` non-null, `deploy: push-main`, a deploy workflow exists (no `runbook:` escape hatch) | a live shape claimed but never wired up |
| `exposure: released`, shape 1 → `production` non-null, `deploy` ∈ {`tag`, `manual`} (never `push-main` — that's `live` — or `none`), a committed deploy path (workflow, or `runbook:` outside CI), `trunk: dev` (or `main` only when `deploy: tag`) | a release claimed but never wired up |
| `exposure: released`, shape 2 → `production: null`, `trunk: main`, `deploy` absent or `none`, and (a version-shaped tag, or `channels: [artifact]`) | a "released with no server" claim with no evidence it ships anywhere |
| `exposure: none` → `trunk: main` + no committed deploy workflow (a NAMED `production` alone stays clean — the transitional read) | claiming nothing consumes this repo while something is wired to deploy it |
| `exposure: self` → no rule at all | policing a room-bounded repo's deploy shape, which is out of scope |
| declared `trunk` branch actually exists | docs describing a repo that doesn't exist |
| every `integration` entry exists, and is not `trunk` / `main` / the word `trunk` | a dev-side line acquiring a path to production |
| declared `releaseBranch` exists, and is not `trunk` / `main` / the word `trunk` | `colab doctor` misreading a live deploy target as a spent branch and advising its deletion |
| `branches`, when set, holds only `prune-after: <N>d` with N ≥ 1, and `prune-after` appears nowhere else | a wait the prune command cannot read, or a typo that reads as "not set" |
| declared `owner` has a `branch`, only `branch`/`remote` sub-keys, and its branch is not trunk, an `integration` line or the `releaseBranch` | a colab command reaching the branch only the owner merges into (#394) |
| toolchain pin vs manifest agreement | building on one version, deploying on another |
| `ceremony` ∈ {`standard`, `light`} when set | a misspelled value silently read as `standard` |
| `ceremony: light` → not `autonomy: auto-trunk` | an unattended merge with no evidence trail nobody can audit |
| `writes` ∈ {`free`, `direct`, `isolated`, `serial-direct`, `serial-gated`, `serial`} when set | a misspelled value silently read as coexistence (⚖ #233: never veto on an unrecognised value) |
| `room` ∈ {`solo`, `team`, `public`} when set | a misspelled value silently read as undeclared |
| `branchPrefix` = `machine` when set | a misspelled value silently read as the unprefixed default |
| `ship-batch` an integer 1–8 when set → **finding** otherwise | a misspelled opt-in silently read as serial by `colab ship` |
| `ship-batch` > 1 with no workflow firing on a `ship-batch/**` push, or without `autonomy: auto-trunk` → **advisory** | a batch opt-in that can never land a batch |
| `ship-batch-wait` a whole number with a unit (`s`/`m`/`h`) when set → **finding** otherwise | a misspelled window silently read as no wait by `colab ship` |
| `ship-batch-wait` > 0 with `ship-batch` absent or 1 → **advisory** | a partner window with no batch to fill |
| `ship-batch-steps` strictly ascending whole numbers within `ship-batch` when set → **finding** otherwise | a misspelled list silently read as a fixed size by `colab ship` |
| `ship-batch-steps` with `ship-batch` absent or 1 → **advisory** | steps with no batch to size |
| `ci-wait-factor` a number ≥ 1 when set → **finding** otherwise | a misspelled multiple silently read as the default by every CI wait |
| `migrations` a list of repo-relative directories or files when set — an absolute path, `..`, glob, the repo root, or a non-list → **finding** | a declaration the migration gate cannot honestly read |
| `migrations` empty, restating a default, or naming one prefix twice → **advisory** | redundancy, harmless |
| a tracked `*/migrations/` directory outside the defaults and every declared prefix → **advisory** (local only) | a migration layout `colab ship`'s gate cannot see |
| a declared `migrations` entry naming nothing tracked at HEAD → **finding** (local only, #676) | a misspelled or stale path reads nothing, and the release gates no longer count it as a layout |
| `migration-grant` ∈ {`human`, `reviewer`} when set → **finding** otherwise | a misspelled policy silently read as `human` |
| `trust-humans` a non-empty list of GitHub logins when set → **finding** otherwise | a malformed list read as "nobody is human", so every human grant and ruling silently stops counting |
| `live-env` = `none` when set → **finding** otherwise | a misspelled opt-out read as absent, so it silently does nothing |
| `tree-reuse` = `off` when set → **finding** otherwise | the guard reads any value as off; an undefined value is not a declaration |
| `ci-docs-skip` a list of plain repo paths or `off` when set → **finding** otherwise | every reader takes an invalid value as off, so the declaration silently opts the repo out of the docs-only path |
| `docs-only-paths` a list of plain repo paths when set → **finding** otherwise | every reader takes an invalid value as absent, so the declaration silently adds nothing |
| `ship-gate-workflows` / `ship-ignore-workflows` = a non-empty list of workflow names when set → **finding** otherwise | the reader ignores an invalid list, so the declaration does nothing |
| `integration-profile` ∈ {`gated`, `qualify`, `release-heavy`, `promote`} when set; `heavy-workflow` a file name in `.github/workflows` when set → **finding** otherwise | a misspelled value silently read as `release-heavy` by every gate |
| `integration-profile: qualify` or `release-heavy` declared on `exposure: live` without `deploy: tag` → **finding**; absent there → **suggestion** | a trunk allowed to be heavy-red, promoted straight to users |
| `integration-profile: promote` with `trunk: main` → **finding**; `gated` with no heavy workflow file → **advisory** | a profile with no promotion to gate; a gate that refuses every code landing |
| `gate` a block with `smoke` + `authoritative` ∈ {`ci`,`local`} when set → **finding** otherwise; `ci` with no branch-push trigger → **warn** | a malformed block is read as absent, so it silently does nothing; a `ci` verdict that can never arrive leaves every reader on the local gate |
| `holds` is a list of non-empty strings, each listed once, when set → **finding** otherwise | a scalar or malformed list silently read as "no holds declared", so triage reports held work ready |
| `exposure` ∈ {`none`, `self`, `live`, `released`} when set | a misspelled value silently read as undeclared |
| `exposure: none` + `production: null` → **advisory** | the both-empty claim ("nothing consumes this, and there is nothing to point at") going unflagged |
| `exposure: live` + `trunk: main` + no `writes: isolated` → **advisory** (⚖ #233, replacing the dropped deploy-shape prohibition) | a trunk-direct commit reaching users immediately, with the descriptor never naming the one field that vetoes it |
| `channels` is a list, each member ∈ {`workflow`, `hook`, `procedure`, `checkout`, `artifact`, `data`, `none`}, when set | a misspelled or scalar value silently read as undeclared |
| `channels` contains no duplicate member → **finding** | `[workflow, workflow]` passing silently as though it were a richer answer than `[workflow]` |
| `channels: [none]` combined with another member, or `channels: []` → **finding** | an empty or self-contradicting answer read as a real one |
| `channels: [none]` + (`production` non-null or `deploy` ≠ `none`) → **advisory** | the claim "nothing runs this" going unflagged against a fact already on record elsewhere in the same descriptor |
| `distribution` ∈ {`js`, `compiled`}, when set → else **finding** (#469) | a misspelled value silently read as undeclared, and the tool never checked |
| `distribution` declared, but no install route §6 recognises for its row → **advisory** (#469) | a tool nobody can install the way §6 says every tool installs |
| `release` is a one-level block of `candidates` ∈ {`auto`, `off`}, `test-period` `<N>d`, `final` ∈ {`auto`, `human`}, when set — no other sub-key | a misspelled knob silently read as the default |
| `release` widening its derived default — `candidates: auto` where the rung cuts no tags, `final: auto` where the final tag is a human act (`deploy: tag` without a resolvable `final-grant`, or `manual`), `test-period` under `3d` (except `0d` on a human final, #549) → **finding** | a descriptor lowering §6's human gate on a tag that deploys production |
| `route: deploy-tag-fast` without a resolvable `final-grant`, `health-url` and `rollback: auto`, or whose release workflow deploys nothing from the final it tags (#446) → **finding** | a final on every green head that nobody chose, or that reaches the Release page while production never moves |

`push-main` on a Tier A repo **is a finding** — a mismatch between the mechanism and the
tier's contract, not a judgement on the mechanism, and the usual fix is `tier: C` rather
than any pipeline change. On Tier B the value is caught by the `deploy: none` rule
instead: a Tier B repo that deploys is mistiered, whatever mechanism it names. Why, with
the history: [ADR 539](docs/adr/539-schema-checks-and-gates-rationale.md).

On Tier C the wrong `deploy` value is likewise redirected rather than merely
rejected, because each one names a different gate count and therefore a
different tier: `tag` and `manual` both point back to A (two gates, and a
promotion that does not itself deploy), `none` points to B.

The runbook path is verified against a **local working tree**. When a repo is
audited through the GitHub API (an `owner/name` entry) there is no tree to
stat, and a failed read cannot be told apart from a missing file, so a miss is
reported as an advisory instead of a violation.
