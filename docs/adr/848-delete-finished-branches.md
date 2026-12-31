# Finished branches are deleted after their repo's wait

Status: Accepted (#848). Ruled by the owner on 2026-12-27. The age rule was amended the same day by
#855 (*The wait is a repo setting*, below), and the backup by #856 (*The bundle leaves out what the
default branch holds*, below); the rest stands as ruled.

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
  the repo's wait ago (`branches: prune-after`, 14 days if not set; #855);
- the default branch holds all the branch's commits, or a commit there names each of those issues and
  no commit of the branch is as new as that ship — unless its content is already on the default
  branch (`tools/lib/landed.js`, a content answer only);
- no open pull request from it or into it, no claim lock, claim ref, `in-progress` label or local
  claim, and no worktree.

**Who holds a branch on this machine** (`tools/lib/branch-prune-holders.js`): colab's claim, worktree
and place records, and git's worktrees in every clone colab knows of the same repository — this one,
the current directory's, `config.json` `repos`, `repos.txt`, and every clone a record names. A
worktree holds the branch it has checked out, its tip when detached, the branch or commit a stopped
rebase (with its `--update-refs` list) or bisect will return to, and the remote branch its local
branch tracks. **A holder that cannot be seen must not read as no holder**, so the default for every
local fact is "holds" or "stop", never "skip":

- **Absent is only what a path lookup proves** (`ENOENT`/`ENOTDIR`). Permission denied, a damaged
  `.git`, a state or config file holding no object, a failed git call or an empty answer stops the run
  and names the path. git's worktree list is checked against the clone's own `worktrees/` directory:
  git leaves out an entry whose `gitdir` it cannot read, and lists one whose `HEAD` it cannot read
  with nothing on it, both with exit 0.
- **A trace of a repository is a repository.** Besides a `.git` entry, a directory holding two of
  `HEAD`, `objects`, `refs`, `packed-refs`, `config` (not a folder) and `worktrees` is one, whole or
  damaged; a part that is a link to nothing counts. A link that leads nowhere on the way to a known
  clone or to `--backup` stops the run, and so does a registered clone that is not a full path.
- **Every path is checked against the disk**, `--repo` and the current directory like any known
  clone, from where the path really leads. git walks up past a damaged `.git` and answers for the
  repository around it, so its answer must be for the one found on disk. The checkout is checked
  again before each group's fetch.
- **Names and paths are read as the disk reads them** (#851):
  - A held branch name is compared without letter case. A disk that ignores case lets a worktree be
    on `feat/A-1` when the branch is `feat/a-1`, and git reports the typed name. Where the disk keeps
    the two apart, one holder keeps both.
  - A `..` in a registered or recorded path goes up from where the links before it lead.
  - On macOS a path under `/System/Volumes/Data` is the directory without that prefix.
  - A `repos.txt` line of the form `owner/name` is not read as a folder, so a relative `folder/clone`
    is not either. The output names every such line.
  - A directory with those names and no `.git` still stops the run. The message says which names it
    holds, since a damaged clone and a plain folder look the same.
- **Another repository is only what two histories prove**, by sharing no first commit. A different
  address proves nothing (rename, transfer, alias, mirror). A shallow clone or one with no commit
  proves nothing either, so it holds. So does one with the same `owner/name`, or with no remote.
- **The command tidies nothing first.** Recent git runs `git worktree prune` as auto maintenance after
  a fetch, so the command's own fetch deleted the record of a worktree git could not read, before it
  was read. Auto maintenance is off for every git call the command makes.
- **No git variable of the caller's reaches the command's git calls**: the list `git rev-parse
  --local-env-vars` prints is cleared, `GIT_NAMESPACE` with it, and replace refs and grafts are off.

So does the command line: a flag given with an empty value, or a switch given a value
(`--apply=false`), is refused.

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

`--apply` writes a backup of **every** remote branch outside any checkout, and reads it back before
anything is deleted (what it holds: #856, below). It then works in groups of 25: reads everything
again, deletes over git with a lease on the commit it backed up, and reads the remote back. The exit
code of the push decides nothing.

## The wait is a repo setting (#855)

As first ruled, the wait was 14 days, `--days` changed it for one run, and a value below 7 was
refused. The first cleanup showed why one number does not fit: a repo shipping about 15 branches a
day then always keeps about 200 finished ones (measured: 227 left, 208 of them shipped less than 14
days before), and it could neither state its own wait nor use 3 days at all.

**Decision (the owner, 2026-12-27).** Each repo states its wait in `.github/project.yml`, written
like `release: test-period`:

```yaml
branches:
  prune-after: 3d
```

- Order: `--days`, then `prune-after`, then 14 days. A repo that states nothing sees no change.
- The floor of 7 is gone. The one limit is a whole number of days of at least 1, for flag and key.
- The key is read from the default branch on the remote, not from the checkout, which may be old.
- **Not set and not readable are two answers.** No file, or no key: 14 days. A failed read, a value
  that is not `<N>d`, another key under `branches:`, or `prune-after` anywhere else: the run stops and
  nothing is deleted. The lenient descriptor reader skips what it does not know, so a typo such as
  `prune_after: 30d` would otherwise delete at 14 days; the block is read line by line instead, by one
  function the command and the audit share.
- With `--days` the key is not read: the flag states the wait, and a broken key does not block it.
- **`--apply` reads the key again for each group of 25**, with everything else. A wait raised while
  the run is going keeps every branch of the groups not yet deleted that the new value forbids; a key
  broken meanwhile stops the run there. Branches already deleted stay deleted, and are in the backup.
  A change made between a group's read and its push is not seen, like a claim made then.
- The output names the wait and where it came from.

Rejected: a fixed 3 days as the built-in default (the first version of #855 — it would change every
adopter's repo without their say); keeping the floor of 7 beside the key (a repo could still not use
3); reading the key from the checkout (an old clone would delete on a wait the repo no longer states).

## The bundle leaves out what the default branch holds (#856)

As first ruled, each run that deleted something wrote a bundle with the whole history of every remote
branch. Run daily on several repos that is too much disk: about 500 MB per round over six repos, up to
45 GB in the 90 days the backups are kept. Without what the default branch already holds it is about
52 MB per round, about 5 GB in 90 days (on one repo with 230 branches: 27 MB down to 1.8 MB).

**Decision.** The backup is two files that only together cover every branch, with no flag to change it:

- **The list** names every remote branch: commit, name, keep or delete, and `bundle` or `default`.
  Its first line names the default branch's commit, as read in that run.
- **The bundle** holds every branch without the commits reachable from that commit. A branch wholly on
  the default branch is in the list only (git leaves it out). When every branch is, there is no bundle
  (git refuses an empty one) and the run goes on with the list.
- **The read-back** fills an empty repository with the default branch at that commit, by a real fetch
  (a clone of a local path copies every object), shows that it cannot see the commits the bundle
  should bring, then unpacks the whole bundle (`git bundle verify` passed a damaged small one). Each
  listed branch must be found at its commit, from the bundle or on the default branch. Anything else
  stops the run before a delete.
- **Before each group's delete**, the default branch as just read must still contain that commit.
  A rewrite during the run would otherwise delete branches a fresh clone cannot restore, which the
  full bundle did not allow. A rewrite, or a check that cannot be made, stops the run there.
- **Restoring** needs a full clone that contains the default-branch commit named in the list. For a
  `bundle` branch, fetch it from the bundle and push it; for a `default` one, push its commit. A shallow
  clone is not enough. Bundles written before #856 hold every branch and restore as before.

## What this does not protect against

- **A rewritten default branch.** The smaller backup relies on the default branch keeping its history.
  If that is rewritten, a fresh clone can no longer restore from it: the bundle lacks the commits it
  builds on, and a `default` branch has no copy at all. A clone that still has the old commits can.
  A rewrite seen by a group's re-read stops the run; one made between that re-read and the push
  stays possible.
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
  The same for a worktree on a local branch with another name and no upstream (`--no-track`), even at
  the branch's tip.
- **A directory left with one of those names, or none, is not seen as a repository**, since any folder
  may hold `objects` or `refs`. A bare clone that bare keeps no record of a linked worktree. And a
  clone whose whole `.git` is gone is a plain folder: inside another checkout it is part of that one.
- **A worktree record git has already pruned is gone** (any other fetch or `git gc` on the machine can
  do that once the worktree is unreadable or has been missing for `gc.worktreePruneExpire`). colab's
  own record, where there is one, still holds.
- **A clone whose history was rewritten and whose address changed too** shares no first commit and no
  name, so it is read as another repository. The reverse costs only extra keeps: a fork, or a
  repository made from the same template commit, is taken for this one.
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
