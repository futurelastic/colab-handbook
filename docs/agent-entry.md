# The rationale behind `AGENTS.md`

[`AGENTS.md`](../AGENTS.md) is the operational distillation handed to an agent session before any
work starts, so it is kept under its **8 KB** size budget (`thresholds.claude-md-kb`, CONVENTIONS.md
[§9](../CONVENTIONS.md#9-adopting-this) item 6). Each rule it carries was earned by a measured
failure; this file holds the measurements and the prose cut from it in #800, so the rule stays in
`AGENTS.md` and the "why" lives here. Read it when a rule's reason matters — not on every turn.
The normative rules themselves are in [`CONVENTIONS.md`](../CONVENTIONS.md); where `AGENTS.md` and
it ever disagree, `CONVENTIONS.md` wins.

## The descriptor and its axes

`trunk:`'s value is the branch a session branches off. The tier letter only ever *correlates* with
it — it never decides it — which is why `AGENTS.md` says "read the field, not the letter". The axis
never fixes trunk's name either: where the promotion deploys (Tier C, and two-branch Tier A), trunk
is any branch other than `main` — `dev` by default, any other name equally conforming; on a
single-branch repo (Tier B, and tag-gated Tier A) it is the existing default branch, whatever its
name. A descriptor that declares only `tier` reads through `tools/lib/axis-authority.js`:
`A → released`, `C → live`, `B → null`. A bare `tier: B` carries no derivable opinion about what consumes a merge,
and this fleet has all three of `none`, `self` and `released` measured under `B` today, so a guess
would be wrong a third of the time. Declaring neither key is the one hard failure ("no axis of
record").

`exposure` is a label, not a grade: `none`/`self` have no production at all, `live` is `released`
minus the tag. "Upgrading" a repo's exposure (or its legacy tier) to be helpful makes the
documentation lie — the worst outcome this repo tracks.

**Why no `dev` in a Tier B repo.** A release branch nothing consumes does not sit idle; it decays
into noise. The handbook carries one measured example: a `dev` branch 76 commits stale, because
nothing ever read it. Changing exposure (or the legacy tier) is a deliberate checklist
(CONVENTIONS.md [§9](../CONVENTIONS.md#9-adopting-this)), never a side effect of tidiness.

**Why an imminent launch does not make a repo live.** The test is whether a deploy target exists
*today*. Shipping by hand does not make a repo `none`/`self`: a live repo that deploys by rsync or
`docker compose` is `released` with `deploy: manual` and a `runbook:`. `deploy:` says *how* it
reaches production; `exposure` (or the legacy `tier`) says *whether* production exists and *what
gates* it.

**The `deploy: push-main` mismatch.** `tier: A` + `deploy: push-main` is a finding — push-main is a
perfectly good mechanism, it just cannot satisfy A's contract (a deliberate artifact gates
production). The fix is usually `tier: C`, the honest descriptor for the same pipeline. The same
mismatch exists on the axis of record: `exposure: released` + `deploy: push-main`, fixed the same
way, usually to `exposure: live`. Report it; do not retier or re-expose a repo yourself unless that
is the task you were given.

## Merging to trunk

**CI alive and green, by commit, not by recency.** A merge once went on for 12 hours into repos
whose CI was silently dead from a runner outage — a run that never started is not a run that
passed. And `gh run list --branch <trunk> -L 1` answers the wrong question: under
`cancel-in-progress` a cancelled straggler can outrank a passing run on the *same* commit and
deadlock every ship. The question is whether **every** run at the branch's head sha has finished
and one of them succeeded. `colab ship` asks it; the branch's own run gates too, read at its head
sha as one of four classes — `green` · `none` · `red:infra` · `red:finding`
(CONVENTIONS.md [§4](../CONVENTIONS.md#4-branches-and-commits)).

**The merge message must say `Closes #N`.** A bare `(#N)` does not auto-close. This is measured,
twice: 26 of 30 issues sat open with their code long since merged because the message only carried
`(#N)`; and a claim registry alone is not enough corroboration, because a co-tenant session's
mid-flight claim reads identically to yours — one such claim would have closed an issue whose work
had just started. So each `Closes #N` must be corroborated by git: the branch name's trailing
number group, or a `#N` / `(issue N)` in a commit body.

## Releases

**Prepare, do not perform.** An agent's job ends with the trunk merge prepared and the Issue
updated. This has bitten us in payroll: a production fix sat merged-but-unreleased because nothing
said a release was due. Say so explicitly when a release looks overdue.

**The trunk-merge exception, in full.** With `autonomy: auto-trunk`, an agent may complete Phase B
through **`colab ship` and no other path** — it checks the preconditions (CI alive and green, no new
migrations, no hand-code conflicts) and refuses when any fail; a refusal means a human finishes, not
that the agent improvises around it. Raw `git push` to the trunk is blocked by hook regardless.
Without the grant, `colab ship` still completes Phase B for a **docs-only** change (every changed
path `.md`/`.mdx`/`.txt` or under a top-level `docs/`, none of them agent rules or config, no
binary/symlink/empty), and such a change does not wait for CI either, after a secret check
(CONVENTIONS.md [§4](../CONVENTIONS.md#docs-only--no-ci-wait-606)). Neither exception reaches
promotion, tags, or anything that deploys. `deploy: manual` is not a loophole — with no automated
gate after the promotion it is the *strictest* case, and `colab promote` requires a human there
exactly as on `push-main`. `exposure: live` is not a loophole either: `auto-trunk` there still only
merges into `dev`, which does not deploy, so the deploying step stays human on every exposure.

## Worktrees

**The main checkout stays on trunk at rest.** Other things read that working tree — a dev server, a
symlink, a LaunchAgent — and none of them know an agent branched it. We branched a repo's main
checkout for a chore; it ran always-on from that tree, so the live app served unmerged
feature-branch code until a human noticed by eye. A worktree honours the rule by construction, which
is why it is the default.

**Tear down when done.** Finished-but-not-removed worktrees are the single most-skipped step we
measured: 8 of 9 sessions, 2.9 GB left behind.

**Never `git stash` in a repo with more than one checkout.** `refs/stash` is one ref shared by the
whole repo, not scoped per checkout, so two concurrent sessions stashing around the same time can
push/pop over each other with no error and silently swap uncommitted work between checkouts. We
measured exactly this on a repo running 10+ concurrent worktree sessions. Use `git diff` /
`git status`, a targeted `git checkout -- <path>`, or diff directly against `origin/<trunk>`.
**Wrote into the wrong checkout?** Capture a patch and replay it in the right one — never a stash
entry, which is exactly as shared as the worktree-to-worktree case — never a stale `stash@{N}`
index. CONVENTIONS.md [§4](../CONVENTIONS.md#4-branches-and-commits) holds the full incident and the
patch-capture recipe.

## The Issue is the memory

**A comment carries what is true of *this issue*, not of the command that wrote it.** An automated
check's fixed explanation of what it can and cannot see (what graph it read, what it is blind to) is
true of *every* run, on *every* issue, forever, and belongs once in the command's own documentation.
We measured one repo where that boilerplate was 82% of such a comment's bytes and had landed on 40%
of an open backlog, growing with every newly-checked issue because nothing capped it. The
issue-specific payload — what was measured, and when — still belongs on the Issue.

**A session that finds no work must not re-post a conclusion the issue already records.** Measured
across six repeatedly-selected issues: ~148 KB of comments, 41% of it repeated "nothing to do"
notes. One issue collected 15 of them; another six in a row whose text visibly escalated ("third
session, same conclusion" … "this is now recurring noise") before one finally stopped restating and
traced the root cause instead. The **first** such note still gets posted — it is real information —
and **new** information always earns a comment; only the repeat is silenced. The repeat count itself
is telemetry, not Issue content: it belongs wherever the project keeps local state, never as a
comment.
