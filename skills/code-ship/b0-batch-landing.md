# code-ship · B0 Batch landing (#373)

Reference for [`code-ship`](SKILL.md) B0. The core holds the step order, its rule and its stop
condition; this file holds the step's full text — the commands, edge cases and the measurements
behind them — moved here verbatim (#524).

### Batch landing — several ready candidates, one combined run (#373)

**Only where `.github/project.yml` declares `ship-batch: <N>` greater than 1.** Absent or 1,
skip this subsection: every candidate ships alone, as below. With it, the candidates that
are each **ready** — `green` at their own head (B1a's class, or the `none` that cannot
arrive), merge-clean against trunk — land through one command instead of one ship each,
**however many there are: a batch of one is valid** (#562)
(`CONVENTIONS.md`
[§4, *Batch landing*](../../CONVENTIONS.md#batch-landing--one-combined-run-then-a-fast-forward-373)):

0. **Gather, do not reuse.** Right before each `--batch` call, re-read the candidate set and
   name **every** candidate ready at that moment — not the list the pass started with. A
   candidate that turned green while you graded another is a member, not the next pass's
   work (#555).
1. Run §0 through B1c **per member** as usual — hand-off contract, the already-shipped grep,
   `landed`, B1b's harvest, B1c's grade. **Grading stays per member**; a batch never grades
   a diff it did not read. A member that fails any of it leaves the batch. A member behind
   trunk is taken as it is: no sync, whatever its class says about the base
   ([CONVENTIONS.md §4, *A waiting branch*](../../CONVENTIONS.md#a-waiting-branch-takes-trunk-in-only-when-it-must-876)).
2. **Do not run B0's sync or B1a's post-sync re-run per member.** Instead:
   ```sh
   colab ship --batch <b1>,<b2>[,…] --repo <repo>
   ```
   **A member whose issue must stay open joins too** (#864): write it on the member,
   `<b1>#refs=12+13` (with a hand-off, `<b1>#refs=12@<ref>`) — that member's `--refs 12,13`.
   A branch that delivers only part of an issue does not go serial for that. Repeat the same
   list on every call: a staged batch built with a different `#refs` is rebuilt, not landed.
   The hold B2 asks for on a non-code leftover is the same as for a serial `--refs`.
   It re-reads each member's own ship gates, builds trunk + one squash commit per member on
   `ship-batch/<trunk-sha7>`, and pushes it. (A coordinator that wants the **next** batch
   tested while this one is still in CI adds `--onto ship-batch/<sha7>`: the batch is built on
   that batch's head and lands only after it — `CONVENTIONS.md` batch landing step 11, #605.
   Use it only for members that are ready now; it is a bet on the parent going green, and a
   red parent sends the child back to the queue.) That ref's **one combined run replaces every
   member's post-sync re-run** (B1a, below). A member whose overlap with those already in is
   confined to `generated:` paths is **not** dropped: the build runs `.colab/hooks/pre-ship` on
   the combined head, B0's rule, and prints a `↻ <member>: … regenerated` line naming the
   files (#387). Only an overlap outside `generated:` — or no hook to regenerate with, or a hook
   that exits 0 but leaves conflict markers staged (#436) — drops a member to the next batch
   (`✗ <member>: …`). Re-running on a staged batch lands **only the members it carries**; a branch
   you name that it does not carry is printed as `NOT in the staged batch` — ship it afterwards,
   it was not forgotten silently (#415). `--dry` is a read on every path, including a staged green
   batch: it prints what would land and writes nothing.
   **A branch editing `.github/workflows/**`** (#875) is a batch of **one** on its own: it
   must be green at its own head — being behind trunk is not a refusal — and lands through
   `colab ship --batch <b>` with no trunk sync. Named beside any other candidate it is left
   out with `name it alone: colab ship --batch <b>`, and the rest build; a list of only
   workflow-editing candidates is declined with that line and builds nothing. Never chain it
   (`--onto`) as parent or child. Before the push, and again before a staged batch lands,
   every workflow that fires on a `ship-batch/**` push at trunk's tip must still fire at the
   combined head: an edit that removes one or its trigger is declined with nothing pushed. A
   workflow only the edit adds must have a run at the combined head before the batch is green.
3. Read the exit code — it never waits for you:
   - **`3` — paused.** The combined run (or trunk's own) is still going, or the batch was just
     (re)built. Wait on the run id it printed with B1a's bound — `colab ci-wait <id>`
     (#495; no `--timeout`: its default is that bound, #559) — then run **the same command** again. The cap expiring is a defer
     exactly as B1a records one; the batch ref stays for the next pass.
   - **`0` — landed.** Trunk fast-forwarded to the tested head; each member's claim, worktree,
     branch and 🚢 comment are handled as a serial ship handles them. Go to B2b for the
     per-issue evidence (the 🚢 line already names the combined run). When trunk moved since the
     batch's base but gained **only docs** (#830), it is the same `0`: the tested batch is kept
     and merged (`--no-ff`) onto the new tip, its evidence naming the tested commit and the docs
     paths gained after it — nothing is rebuilt. (If its combined run is still in flight it is
     kept and waits, exit `3`, not deleted; a non-doc path, a conflict, or a tree differing in
     anything else rebuilds as before.)
   - **`4` — declined; nothing landed.** The last line is `→ SERIAL: colab ship --branch …` —
     ship those members one at a time from B0. If the reason was a **red combined run**, first
     classify it like any branch red (B1a, *Telling infra from finding*): `red:infra` → run the
     printed `gh run rerun <id> --failed` once, wait, and re-run the batch command.
     `red:finding` on a batch of **two or more** → run the printed
     `colab ship --batch … --split` (#557): it rebuilds the batch with its first half (exit `3`)
     and holds the rest for the next batch — never go serial. A red that comes back after its
     one re-run splits by itself, with no flag. `red:finding` on a batch of **one** → go serial,
     and that member returns to its implementer as a class when its own sync run goes red.
   - **A split (`3`, `splitting (#557)`)** is a batch like any other: wait on its run and call
     again. A red half splits again; a green one lands. After it lands, step 0 gathers again —
     the held members are ready candidates like any other.
   - **`3` with `does not land — … declared hold`** (#847) — a member's issue got a label the repo
     lists under `holds:` after the batch was staged. The batch is discarded and nothing landed: run
     the same command again, and the rebuild leaves the held member out. Never take the label off to
     get it through; that is its owner's act. (If the line says an issue could not be read, the batch
     is kept: run again once the tracker answers.)
   - **`3` with `does not land — … needs-decision`** (#850) — a question opened on a member's issue,
     closing or `Refs`, or on one a member's commit closes by keyword, after the batch was staged. The batch is discarded and nothing landed: run the
     same command again, and the rebuild leaves that member out. Settle the question as
     `colab decision` says, never by taking the label off. (If the line says an issue could not be
     read, the batch is kept: run again once the tracker answers.)
   - **`3` with `⏸ BATCH-CHAINED`** (#605) — a batch built `--onto` another is green, but
     its parent has not landed yet. Wait on the parent (land it with its own command), then
     call again: once trunk's tip is the parent's head it lands with no second run. A red or
     discarded parent turns this call into a `4`, and the child's members go back to step 0.
   - **`3` with `⏸ PARTNER-WAIT`** (#555) — only where `project.yml` declares
     `ship-batch-wait`: exactly one member could join, and the lane was otherwise idle. The
     line gives the seconds left in the window, counted from when that member became ready,
     so calling again never restarts it. Wait at most that long — a bounded `colab ci-wait`
     on another candidate still in CI counts toward it. Then go back to step 0, gather
     again, and call `--batch` with every ready candidate. Once the window has passed, the
     same one-branch call builds it as a batch of one (exit `3`, then `0` once its combined
     run is green). **With one ready candidate on such a repo, call `colab ship --batch <it>`
     instead of shipping it serially** — with or without the field: the combined run is what
     gates it with every setup the repo runs only on `ship-batch/**` and trunk (#562).
4. A red trunk declines a batch outright: the cure and ci-grant doors (B1, *Red trunk*) apply to
   one member at a time, never to a batch.
