# code-wrap · Hand off — mark the session done

Reference for [`code-wrap`](SKILL.md) *Hand off*. The core holds the step order, its rule and its
stop condition; this file holds the step's full text — the commands, edge cases and the
measurements behind them.

### Mark the session done — the sweep's hint (#795)

`code-wrap` is the step that ends the implementer's half of a session, but until now it left no
sign of that on the session itself. A session sweep — the pass that closes finished sessions —
therefore either waited out a long idle window or had a reader judge the turns. Saying so
removes the guesswork.

**Set this session's `done` label to `wrap@<time>`** once the hand-off contract above is
asserted. `code-wrap` runs in one session; the host that spawned it holds that session's
record, and it resolves a worktree to the session through the id `code-start` §0 recorded as
the `--session` join key (`worktree.session` → the session, or `colab claims`/`colab
worktrees`). A session **name** is display text and participates in no join — never mark by
name. `<time>` is the moment this step reached its last line, in the form the host's own
label contract defines; this skill does not invent one.

**The host owns the transport.** This step names one fact — *this session is wrapped* — not
the call that carries it. Where the host offers a command, use it; where it is an endpoint,
call it. There is deliberately no repo-local verb for this (no `colab` command, no `gh`
label): a repo cannot know a session host, so the write path belongs to the host. Read the
host's own contract for the exact spelling of `<time>` and the exact call.

**Best-effort, never a gate.** The host may be absent — a human-opened session with no
dashboard — or unreachable at the moment. Then log one line saying so and carry on: a wrap
never fails, delays, or blocks on this. The label is a hint to the sweep, not a condition of
the hand-off contract; no box above depends on it and its absence is never a finding.

**Only a completed wrap marks.** A partial wrap is a checkpoint (#486): the session carries
on, so its turn has not finished and it does not set `done=wrap@`. Mark on the turn where the
contract is asserted and this skill stops.

**The worktree and the claim stay.** This label says the *implementer's* half is done, not the
session's: the sweep may close the session on it, but the worktree and the claim are left for
`code-ship` (a sweep never removes a worktree). `code-ship` marks **its own** session
`done=shipped@<time>` as its last step, after it releases them (B4b). It usually runs in a
separate coordinator session, so a `wrap@` here normally stands on its own; only when one
session both wrapped and shipped does its `shipped@` overwrite this `wrap@`.
