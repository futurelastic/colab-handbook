# code-ship · B4b Mark the session done

Reference for [`code-ship`](SKILL.md) B4b. The core holds the step order, its rule and its stop
condition; this file holds the step's full text — the commands, edge cases and the measurements
behind them — moved here verbatim (#524).

## B4b. Mark the session done — the sweep's hint (#795)

`code-ship` is the step that ends a coding session — it merges, releases every claim and tears
the worktree down — but until now it left no sign of that on the session itself. A session sweep
therefore either waited out a long idle window or had a reader judge the turns. Saying so removes
the guesswork.

**Set this session's `done` label to `shipped@<time>`** — the session you are running in, the
one `code-start` §0 recorded as the `--session` join key (resolved as the host resolves it:
`worktree.session` → the session, or `colab claims`/`colab worktrees`; a session **name** is
display text and is not a join key). `<time>` is the moment this step reached its last line, in
the form the host's own label contract defines — this skill does not invent one.

**It is the last action, after the claims are released.** B3 releases every claim, and B4's
teardown releases the ones the worktree carried; only then is the session genuinely finished, so
this runs after both, not before and not instead of them. B5 (the release ritual) is a separate
act that this skill never performs, so nothing follows this step in the skill's own pass.

**On the same session, `shipped@` supersedes `wrap@`.** The label describes the session's
*current* state, so overwrite the value `code-wrap` set rather than adding a second label or a
second value. A sweep reading `done=shipped@` knows the whole session — implementer and
coordinator — is finished, which is the state it was waiting for.

**The host owns the transport.** This step names one fact — *this session is shipped* — not the
call that carries it. Where the host offers a command, use it; where it is an endpoint, call it.
There is deliberately no repo-local verb for this (no `colab` command, no `gh` label): a repo
cannot know a session host, so the write path belongs to the host. Read the host's own contract
for the exact spelling of `<time>` and the exact call.

**Best-effort, never a gate.** If the host is absent (a manually-opened session) or unreachable,
log one line and finish: a ship is never failed or held up for this, and its absence is not a
gap. The label only spares the sweep a guess — nothing in B0–B4, the evidence comments, or
*Verify complete* depends on it, and `§0`'s hand-off contract does not look for it (it is not an
artifact that skill verifies). Because `code-ship` released the claims and removed the worktree
first, a sweep that acts on this label finds nothing left to clear.
