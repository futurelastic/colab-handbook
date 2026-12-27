# code-wrap · Hand off — the hand-off comment is the last word on its head

Reference for [`code-wrap`](SKILL.md) Hand off. The core holds the rule and its stop condition;
this file holds the why and the edge cases (#586).

### Why it must be last

A landing coordinator on a different machine from the one that built the branch finds the
hand-off by reading the issue thread. A comment posted after it — a CI re-check note, a status
line — can hide it: in one measured case a wrapped, green branch was never picked up for landing,
because the last comment on its issue was a CI re-check note. The coordinator is also being taught
to look past such comments; the skill still makes the hand-off unambiguous on its own.

### What it carries

- **First line, a marker** (#685): `<!-- colab:handoff branch=<branch> head=<full sha> gate=<word> -->`. It
  costs a human reader nothing in the rendered comment, and it lets a tool find the hand-off
  without matching the branch name and sha in prose. The newest marker whose `head=` equals the
  branch's remote head is the live hand-off; an older one names a head that no longer lands.
  Where trunk has a `.github/factories.yml`, add ` factory=<id>` before ` -->`: the id
  `colab factory` prints (#743). A lander matches your claim by login **and** factory, so a
  hand-off without it is compared by login alone. `colab factory` exiting 1 means there is no
  factory to name, so leave the field out.
- **The gate field** (#757) says what A3's own gate run did at this head — `gate.smoke` in `ci`
  mode, the full local gate otherwise. Write it from what actually ran, never from what you expect:

  | A3 | field |
  |---|---|
  | ran, green | `gate=passed` |
  | ran, red (a red you report as unrelated, a `live-env` hermetic verdict) | `gate=failed gate-reason=<token>` |
  | did not run — a toolchain the sandbox cannot reach, a command that cannot start here | `gate=not-run gate-reason=<token>` |

  `gate-reason` is one token, no spaces (`toolchain-missing`, `lint-red-unrelated`); the prose
  below the marker says the rest. Put both before ` factory=`. Why it is a field and not prose: in
  one measured case three wrapped heads in about 45 minutes were each red on branch CI at a step the
  local smoke would have caught, and the only trace that smoke never ran was a sentence in the
  report — the lander could not tell those hand-offs from smoke-green ones. A marker with no
  `gate=` (written before #757) reads as `unknown`, never as `passed`.
- The branch, as a whole token, and the **full** head sha — `git rev-parse HEAD`, never a short
  form. `colab ship --handoff` accepts any 7–40 hex prefix of the remote head, but a full sha
  can never be ambiguous and reads the same on every tool that parses the thread.
- A1's distill: what was done, decided and left open.
- For a bug fix, the three cause lines ([below](#a-bug-fix-states-its-cause-860)).
- A5's branch-CI class at that head, with the run id where there is one
  (`branch-ci <sha7> run <databaseId>`), and the gate / hermetic verdict word (A3).
- The migration-grant request's evidence, when A3b filed one on this issue
  ([a3b-migration-grant.md](a3b-migration-grant.md#the-request-carries-its-evidence-685)).

That is why it is posted at *Hand off*, after A5, and not at A1: at A1 the deliverable is not
committed yet (A4), so the head the comment would name does not exist, and neither does its CI
class.

### A bug fix states its cause (#860)

When the branch carries an issue labelled `bug` (`gh issue view <N> --json labels`), the hand-off
holds three plain lines for each such issue, below the `colab:handoff` marker. The coder knows the
cause at the moment of the fix, and fixed words can be counted by a script, so nobody has to read
every issue again to learn which mistakes repeat. A branch with no `bug` issue adds nothing.

| Line | Values |
|---|---|
| `Bug-cause:` | `twins` a rule in several places, some not changed · `guess` an outside program assumed wrong · `stale` acted on an old copy · `unknown` a failed read taken as an answer · `late` late work treated as failed · `stuck` a state nothing clears · `identity` matched by name, not id · `limit` size or time not bounded · `permission` · `platform` · `test` the test is wrong · `other` with a few words |
| `Caused-by:` | `#N`, `owner/repo#N`, `old-code`, `not-known`, `elsewhere` |
| `Missed-by:` | `no-test`, `copied-guess` (a test repeated the coder's guess), `review`, `not-reviewed`, `not-known` |

- **In a public repo, `Caused-by:` never names a private repo:** write `elsewhere`.
- `not-known` is a valid answer. The lines are a record, never a reason to hold work.
- Several `bug` issues on the branch: each set stands under a line that names its issue (`For #88:`).
- A new hand-off for a new head repeats the lines.

Example:

```md
<!-- colab:handoff branch=fix/retry-loses-the-claim-88 head=<full sha> gate=passed -->
Bug-cause: twins
Caused-by: #71
Missed-by: no-test

**<YYYY-MM-DD>** — wrapped on `fix/retry-loses-the-claim-88` (head <full sha>): …
```

### After the hand-off

| what happened | what you do |
|---|---|
| CI re-checked, class changed, anything else learned — **same head** | `gh api -X PATCH repos/{owner}/{repo}/issues/comments/<id> -f body=@<file>` (edit the hand-off), or post a complete new hand-off that restates everything |
| new head — A5's `red:finding` fix, a sync, any commit | a complete new hand-off naming the new full sha; the old one names a head that no longer lands |
| nothing | nothing — no "still green", no "done" line after it |

Never a separate follow-up comment after the hand-off on the same head. A new hand-off must be
complete on its own: whoever reads only the last comment must find the marker, branch, full sha,
class and the distill there.

Prefer a **new** comment over an edit whenever the head moved: `code-ship` §0 looks for a distill
comment *newer than the head*, and an edit does not change when a comment was created.
