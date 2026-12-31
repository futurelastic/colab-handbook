# code-ship · B4b Mark the session done

Reference for [`code-ship`](SKILL.md) B4b. The core holds the step order, its rule and its stop
condition; this file holds the step's full text — the commands, edge cases and the measurements
behind them.

## B4b. Mark the session done — the sweep's hint (#795)

`code-ship` is the step that ends a coding session — it merges, releases every claim and tears
the worktree down — but until now it left no sign of that on the session itself. A session sweep
therefore either waited out a long idle window or had a reader judge the turns. Saying so removes
the guesswork.

**Set `done=shipped@<time>` on the session this skill is executing in — the *running* session,
not the implementer's.** `code-ship` normally runs in its own coordinator session, which never ran
`code-start` and owns no claim or worktree of its own. Name the session by the host's own
reference for the session your process is in — for example, a handle or environment variable the
host sets for the session it spawned you in. **Do not resolve it from `worktree.session`, `colab
claims` or `colab worktrees`:** those name the *implementer's* session (the one `code-start` §0
recorded), and here — after B3 released the claim and B4 removed the worktree — they would label
the wrong session or none at all. A session **name** is display text and is not a join key either.
`<time>` is the moment this step reached its last line, in the form the host's own label contract
defines — this skill does not invent one.

**If the running session cannot be identified, log one line and finish.** A host that gives you no
reference, or none you can read, is the ordinary best-effort case below — never a failure, and
never a reason to fall back to the claim or worktree record.

**Mark once, when the session has no further candidate.** The label means the session's work is
finished, so it is false while more of that session's work is still queued. A standalone
`code-ship` — one candidate, its own session — marks here at B4b. When `code-sweep` drives
`code-ship` once per candidate in one coordinator session, or a batch ships several, a mid-pass
`code-ship` does **not** mark: the mark belongs to the **last** candidate, set once the queue
holds no further ship. Mark on that last pass only.

**After the claims are released.** B3 releases every claim, and B4's teardown releases the ones
the worktree carried; only then is the session's work genuinely finished, so this runs after both,
not before and not instead of them. B5 (the release ritual) is a separate act that this skill
never performs, so nothing follows this step in the skill's own pass.

**`shipped@` supersedes `wrap@` only within one session.** The label describes the *current* state
of the session it lands on, so when one session both wrapped and shipped, overwrite the `wrap@`
that `code-wrap` set rather than adding a second label or a second value. That is the exception;
the ordinary case is **two sessions** — the implementer's, which `code-wrap` marked `wrap@`, and
the coordinator's, which `code-ship` runs in. They are different sessions, each carries its own
`done` label, and **`code-ship` does not touch the implementer's `wrap@`** — it labels the
coordinator session and leaves the code session's label as `code-wrap` left it.

**The host owns the transport.** This step names one fact — *this session is shipped* — not the
call that carries it. Where the host offers a command, use it; where it is an endpoint, call it.
There is deliberately no repo-local verb for this (no `colab` command, no `gh` label): a repo
cannot know a session host, so the write path belongs to the host. Read the host's own contract
for the exact spelling of `<time>` and the exact call.

**Best-effort, never a gate.** If the running session cannot be identified, or the host is absent
(a manually-opened session) or unreachable, log one line and finish: a ship is never failed or
held up for this, and its absence is not a gap. The label only spares the sweep a guess — nothing
in B0–B4, the evidence comments, or *Verify complete* depends on it, and `§0`'s hand-off contract
does not look for it (it is not an artifact that skill verifies). Because `code-ship` released the
claims and removed the worktree first, a sweep that acts on this label finds nothing left to clear.
