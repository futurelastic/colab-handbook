# Finished branches are deleted 14 days after their issue ships

Status: Accepted (#848). Ruled by the owner on 2026-12-27.

It replaces "report only, never delete" (#331, which kept #17) **for finished branches only**.
`colab ship` still keeps the branch by default (the Refs-only exception, #368, is unchanged),
`doctor` still deletes no ref, and `code-sweep` still deletes none.

## Context

#331 kept the #17 ruling and added a `spent-remote` bucket: list the pile, delete nothing, and come
back with the count if it keeps growing. It was 54 branches on one repo then. On 2026-12-27 it was 46
to 1273 branches on each of six repos, about 3,400 in all. A list that long is not acted on by hand.

No setting does this. `--delete-branch` deletes at the moment of one ship and does nothing for the
branches already there, and nothing waits for an age or checks that the work shipped.

## Decision

`colab branches prune` deletes a **finished** remote branch. It reads by default and deletes only
with `--apply`.

Finished means all of these:

- every issue number at the end of the name is closed as completed, and the last one closed at least
  14 days ago (`--days`, never below 7 — a lower value is refused, not raised);
- the default branch holds all the branch's commits, or a commit there names each of those issues and
  no commit of the branch is as new as that ship — unless its content is already on the default
  branch (`tools/lib/landed.js`, a content answer only);
- no open pull request from it or into it, no claim lock, claim ref, `in-progress` label or local
  claim, and no worktree.

**Who holds a branch on this machine** (`tools/lib/branch-prune-holders.js`): colab's claim, worktree
and place records, and git's worktrees in every clone colab knows of the same repository — this one,
the current directory's, `config.json` `repos`, `repos.txt`, and every clone a record names. A clone
is the same repository when any of its remotes names the same `owner/name`. A worktree holds the
branch it has checked out, its tip when detached, the branch a stopped rebase (with its
`--update-refs` list) or bisect will return to, and the remote branch its local branch tracks. **A
holder that cannot be seen must not read as no holder:** a record or clone whose repository cannot be
told holds, and state, config, registry or a clone that cannot be read stops the run. So does the
command line: a flag given with an empty value, or a switch given a value (`--apply=false`), is
refused.

"As new as that ship" compares the branch's newest own commit with the earliest of: the newest
commit on the default branch naming each issue, and the moment each issue closed. The second half is
narrower than the ruling asked: without it, a later "follow-up to #N" would move the line past work
that never shipped.

Kept whatever else is true: the default branch, trunk, `main`, `production`, every `integration:`
line, the release branch, the owner's branch, `release/*`, `ship-batch/*`, `dependabot/*`,
`claim/*`, protected branches, and a name with no issue number.

**Not known means kept.** A failed or partial read, a number missing from the answer, a number that
is a pull request, no close reason: each is its own reason to keep. A failed read of a whole list
deletes nothing in that run.

`--apply` writes a git bundle of **every** remote branch, outside any checkout, and reads it back
whole before anything is deleted. It then works in groups of 25: reads everything again, deletes over
git with a lease on the commit it backed up, and reads the remote back. The exit code of the push
decides nothing.

## What this does not protect against

- **A passing mention counts as a naming commit.** "see #N" on the default branch, a completed issue
  and an old enough branch read as finished, even if that branch's work never shipped. The backup is
  the net. Requiring a closing keyword would be stricter than the ruled text.
- **A trailing date reads as issue numbers.** `snapshot-2026-12-01` carries 2026, 12 and 1, by the
  same rule every reader of branch names uses (`branchIssueNumbers`). On a repo where all three
  shipped, such a branch is judged like any other.
- **Worktrees on other machines cannot be seen.** Claim locks and the `in-progress` label are read
  from the remote; everything else comes from `--keep-file`, and the output says so.
- **A clone colab does not know is not read** (not in `config.json` `repos` or `repos.txt`, named by
  no record, and not the one the command runs in or on). Nor is a detached worktree holding commits
  on top of a branch's tip: its commits are local, so deleting the remote branch does not lose them.
- **A commit made before the ship but never part of it** (pushed late, or left out of the squash)
  reads as shipped: the rule compares commit times only. The backup is the net.
- **An open pull request from this repository into another one** (a fork's parent) is not seen: only
  pull requests into this repository are listed.
- **A pull request or claim made between a group's second read and its push is not seen.** The lease
  covers new commits only.
- **A repository ruleset the protected-branch list does not report** is caught only by the server
  refusing the delete.
- **Commit times are the writer's clock.** A commit made with a clock set back can look older than
  the ship.

## Alternatives rejected

- **Delete at ship (#331's option A).** Deletes before anyone has used the branch for a follow-up,
  and does nothing for the branches already there.
- **The forge's delete-branch API or merged-branch button.** No lease, so a branch that moved is
  lost; and a squash leaves no ancestry for the forge to call "merged".
- **Delete on a `landed` verdict alone.** `landed` answers about content, not about who still needs
  the branch, and reads `unknown` after trunk rewrites the same lines.
- **Run it from `code-sweep`.** Deleting shared refs stays a command somebody runs on purpose.
- **Forgejo.** Its issues record no close reason, so "closed as completed" cannot be told from
  "closed unshipped". The command lists there and deletes nothing.
