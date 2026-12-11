# Core paths — the pause, the fork and the resume

How `colab ship` reads `CODEOWNERS`, pauses a landing for a non-author approval, and resumes it. The rule is in [§2, *Core paths*](../../CONVENTIONS.md#core-paths--a-pr-and-a-non-author-approval-before-landing-350): a branch that touches a core path lands only after an account other than its author approves it. The sections below moved verbatim from `CONVENTIONS.md` §2 by #778; only their links were retargeted. "Above" and "below" in them still mean the neighbouring text of §2.

## Inert while one account is alone, and a fork's inherited file

**Inert while one account is alone.** With no `CODEOWNERS`, or one whose owners are all the
author's own forge login (the login running ship, plus the `<login>/` of a
[`branchPrefix: machine`](../../CONVENTIONS.md#4-branches-and-commits) branch), a single-operator repo lands exactly
as before, with no extra `gh` call. The rule turns on when the file names someone else. A team
(`@org/team`) or an email counts as someone else: a team cannot be expanded without a network
call, and every doubt resolves toward review.

**A fork's inherited `CODEOWNERS` binds nothing until the fork writes its own (#483).** A
[fork of an upstream](../../CONVENTIONS.md#a-fork-of-an-upstream--a-repo-you-own-that-tracks-one-you-dont-449)
carries the upstream's file unchanged, and that file names the upstream's teams. Why, with the measurement: [ADR 483](../../docs/adr/483-core-path-fork-codeowners-rationale.md). Also [ADR 539](../../docs/adr/539-autonomy-core-paths-rationale.md). So on a
fork, `colab ship` ignores every owner of the form `@org/team` whose org is not the fork's own
owner, before anything else is read, and says so in the `core-path review` row. A rule left with
no owner carves its paths out, exactly like an ownerless line. Everything else is unchanged:
logins and emails still count, a team of the fork's own org still counts, and a line the fork
adds to the file applies as written. The fork test is the one `colab adopt` uses: a remote named `upstream`
whose URL differs from `origin`'s — or, on a checkout without that remote, the committed record of the same
test, `instruction-files: upstream` in `project.yml` (#602, #658). The fork's owner is read from its configured
remote URL. When either is unknown, nothing is ignored. When the test reads "not a fork" but every owner in the
file is a team of another org, the row and a warning say "fork not detected" and name that declaration, never changing the verdict ([#702](../../docs/adr/483-core-path-fork-codeowners-rationale.md#a-fork-the-clone-cannot-see-702)).
`colab adopt` names the ignored teams at adoption time, so a fork owner who wants a review on some paths learns there that the fix is to write the fork's own owners into the file, as a fork patch.

## Resuming a paused landing

A paused ship is not a failed one. Exit 3 is this CLI's code for a human-gated outcome.
`--dry --json` reports it ahead of time as `mode: "pr-pending"`, together with `coreReview`
(the core paths, the PR and the approval verdict).

**Resuming.** Re-run the same `colab ship`. It lands the branch when a review meets all of
these:

- its verdict is `APPROVED`;
- it was given on the branch's **current head**. An approval of an older head is stale;
- the reviewer is neither the PR's author nor the author logins above.

Only the latest review from each reviewer counts, and any outstanding `CHANGES_REQUESTED`
blocks the landing.

The landing itself is still ship's squash, not the PR's merge button. That keeps the composed
message, the B1 CI re-check, the place-claim and the push guard. After B0, the diff is measured
again, and a core path the approval did not cover refuses. Once the push lands, ship closes the
PR with the landed sha.

**Operators who share one forge account cannot approve each other.** The forge already refuses
an author's approval of their own PR, and this rule excludes the same logins. To the forge, one
account is one operator, however many machines or agent fleets push from it. Telling those
machines apart is what the `Machine:` trailer and the branch prefix are for
([§4](../../CONVENTIONS.md#4-branches-and-commits)): they support measurement, not approval. A second operator
needs a second account.

## A trunk-direct unit that touches a core path

**[Hard — gate: colab ship --direct refuses]** **A trunk-direct unit that touches a core path is refused, not paused (#351).** `colab ship
--direct` closes a branchless unit whose commits are already on trunk, so there is no branch to
open a PR from and nothing left to hold back. When the rule is active and the unit touched a core
path, `--direct` refuses to close it. The precondition table gains a `core-path review` row,
marked `✗` and human-gated, and nothing is closed. The remedy is to redo the change on a branch
and ship that, so the pause above applies. The unit's change set is the one the docs-only
exception uses: every trunk commit since its earliest claim, by anyone. That can only err toward
refusing. When the paths belong to another unit's reviewed landing, a human closes the issue by
hand. `CODEOWNERS` is read twice: from trunk as it stood before the unit's first commit, and from
trunk now. A path is core if either file covers it, and the rule is inert only when both files
are. The door that makes the trunk-direct commit
in the first place (`colab solo`) does not check core paths.

**Not covered here:** escalating to the repo owner after a set wait. That is a separate change.
