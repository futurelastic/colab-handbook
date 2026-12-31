# AGENTS.md — agent entry point

Working in a repo that follows the colab-handbook conventions, or in the handbook
itself. The normative rules live in [`CONVENTIONS.md`](CONVENTIONS.md), which wins
where the two disagree — report the discrepancy. Prose cut to hold this file to
its 8 KB budget (#800): [`docs/agent-entry.md`](docs/agent-entry.md).

## Before touching anything

1. Read `.github/project.yml`: it names `trunk` (the branch you branch off — the
   tier letter only correlates with it), `production`, `deploy`, `stack`,
   `exposure` (or legacy `tier`), and pins. **Missing, or neither `trunk:` nor an
   axis of record declared?** The one hard failure: propose a value, say so in your
   report — never invent a tier or trunk.
2. `gh issue list --label in-progress` — anything listed is claimed; don't take it.
   An **assignee but no label** is a broken half-claim: report it, don't start it
   ([§5](CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this)).
3. Claim **before** starting: `gh issue edit <N> --add-assignee @me --add-label
   in-progress`.

## Hard rules

- **`exposure` is the axis of record; `tier`'s letters are only a legacy read of
  it.** Gates follow the axis — `none`/`self` → 0, `live` → 1, `released` → 2.
  The axis never fixes trunk's name: where the promotion deploys, trunk is any
  branch other than `main` (`dev` by default); on a single-branch repo it is the
  existing default branch, whatever its name. Never guess a tier; declaring
  neither key is the hard failure ("no axis of record"). Labels, not grades:
  never "upgrade" a repo's exposure (or legacy tier) to be helpful
  ([§2](CONVENTIONS.md#exposure--what-consumes-a-merge-here)).
- **Never create a branch named `trunk`** — it is the branch sessions merge into
  (the value of `trunk:`). Read the field, not the letter.
- **Never create a `dev` branch in a Tier B repo** — a release branch nothing
  consumes decays into noise; retiering is a deliberate checklist
  ([§9](CONVENTIONS.md#9-adopting-this)), not a side effect.
- **An imminent launch does not make a repo live.** The test: does a deploy target
  exist *today*? Shipping **by hand** is `released` with `deploy: manual` and a
  `runbook:`, never `none`/`self`.
- **A `deploy: push-main` with `released` (or `tier: A`) is a finding** — the fix
  is usually `live` (`tier: C`). Report it; don't retier a repo yourself unless that
  is your task.
- **Branch names**:
  `^([a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*/)?(feat|fix|docs|chore|refactor|test|perf|design)/[a-z0-9._-]+$`,
  ending in the issue number; the `<login>/<machine>/`
  prefix only where `project.yml` declares `branchPrefix: machine`. Grandfathered
  violators — **never rename them**.
- **Branch off trunk, never off another feature branch.**
- **Conventional Commits** (`feat:` `fix:` `docs:` `chore:` `refactor:` `test:`
  `perf:` `design:`): release notes group on these prefixes; an unprefixed commit
  is invisible. Ranked squash-subject set:
  [`tools/docs/branches.md`](tools/docs/branches.md).

## Merging to trunk

1. **Check CI is alive and green first — by commit, not by recency.** No run at
   all (billing, outage) means stop, and a cancelled straggler under
   `cancel-in-progress` can outrank a passing run on the *same* commit. Ask
   whether **every** run at the branch head sha finished and one succeeded
   (`colab ship` does), reading the branch's own run as `green` · `none` ·
   `red:infra` · `red:finding`
   ([§4](CONVENTIONS.md#4-branches-and-commits)).
2. Squash-merge, one commit per unit of work.
3. **The merge message must say `Closes #N`** — one per issue in the group; a bare
   `(#N)` does not auto-close, and git must corroborate each (the branch name's
   trailing number group, or a `#N`/`(issue N)` in a commit body), not the claim
   registry alone ([§4](CONVENTIONS.md#4-branches-and-commits)).
4. **A deliverable with no diff still closes** — zero commits is a real outcome
   (a decision, an investigation, an artifact outside the repo); `colab ship`
   switches to evidence-close instead of refusing.
5. Release your claim — both halves: `gh issue edit <N> --remove-assignee
   <claimer> --remove-label in-progress` (`<claimer>` = `@me` only if you claimed
   it), even unfinished
   ([§5](CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this)).

## Releases — the ritual follows `exposure`, and none of it is yours to perform

What follows a trunk merge follows
[`exposure`](CONVENTIONS.md#exposure--what-consumes-a-merge-here):

- **`released`** — the tag ships it. `trunk: dev` → promotion `dev` → `main`
  (`--no-ff`, never squash) + a `v*.*.*` tag; `trunk: main` (tag-gated) → the tag
  alone ([§6](CONVENTIONS.md#6-releases)).
- **`live`** — the promotion into `main` **is** the deploy, putting code in front
  of users immediately; `colab promote` requires `COLAB_HUMAN=1`. The most
  consequential act here — never unattended.
- **`none`/`self`** — no release ritual; the trunk merge is the whole act.

**Your job ends with the trunk merge prepared and the Issue updated** — prepare a
release, do not perform one, and say so explicitly if one looks overdue.

**One graduated exception — the trunk merge itself**
([§2](CONVENTIONS.md#autonomy--the-docs-only-exception-345)): `autonomy:
auto-trunk` completes Phase B through **`colab ship` and no other path** (a refusal
means a human finishes; raw `git push` to trunk is hook-blocked anyway). Without
it, `colab ship` still completes Phase B for a **docs-only** change (`.md`/`.mdx`/
`.txt` or under `docs/`, no agent rules/config, no binary/symlink/empty) after a
secret check, no CI wait — ship computes it from the diff, you never assert it
([§4](CONVENTIONS.md#docs-only--no-ci-wait-606)). **Neither exception reaches
promotion, tags, or any deploy** — a tag is automatic only where
[§6](CONVENTIONS.md#6-releases) says so; `exposure: live` is no loophole.

## Worktrees — the default, because the main checkout stays on trunk

**The main checkout stays on trunk at rest. Always.** Other things read that tree
and none know you branched it — so a worktree is the default. A plain branch is
allowed only on a repo nothing reads from; then **you** own restoring the checkout
to trunk. Prefer the CLI:

```sh
colab claim 115 114 113 --worktree import-fixes-115-114-113
colab worktree new fix/import-fixes-115-114-113 --issues 115,114,113 --ports 2
colab worktree rm <name>        # releases all its claims, frees its ports
```

- Ports in a repo's `project.yml` `ports:` belong to its trunk dev server — never
  use them for a worktree, even while the trunk server is down.
- Machine setup lives in `.colab/hooks/` and runs automatically — don't replicate
  it by hand.
- **Tear down when done**; if you cannot, say so in your report.
- **Never `git stash` in a repo with more than one checkout** — `refs/stash` is
  shared repo-wide, so two sessions can silently swap uncommitted work. Use
  `git diff`/`git status`, a targeted `git checkout -- <path>`, or diff against
  `origin/<trunk>`; wrote into the wrong checkout? capture a patch and replay it
  ([§4](CONVENTIONS.md#4-branches-and-commits)).

## The Issue is the memory

Comment progress onto the Issue; anyone resuming should get full context from
`gh issue view N` without re-reading the codebase. Distil anything non-obvious (a
gotcha, a decision, a dead end) onto the Issue before you stop.

- **A comment carries what is true of *this issue*.** A standing "what a check can
  and cannot see" belongs once in the command's docs; the issue-specific payload
  — what was measured, and when — still belongs.
- **Do not re-post a conclusion the issue already records.** The first "nothing to
  do" note is real information and gets posted; **new** information always earns a
  comment; only a repeat writes nothing.

## When in doubt

Report a conflict rather than resolving it silently: a `project.yml` that
contradicts reality, toolchain versions that disagree between files, a stale or
broken claim, CI red for reasons unrelated to your change. These are findings —
surface them.
