# A head the final spacing holds back is waited out by a run the workflow starts

## Context

On route `deploy-tag-fast` a green head inside `release.final-spacing` is a no-op. Often no other
event follows, so it waited for a scheduled run. GitHub starts those late and drops many: measured
on one consumer repo, an hourly cron started 8 times in about 30 hours, 1 to 6.5 hours apart. The
template's hourly run would not have cut that head anyway: it re-tries only after the CLI moved or
a run was displaced (#547).

## Decision

When the spacing is the **only** refusal, the cut names its end (`heldUntil`). The release workflow
sends itself `repository_dispatch: release-wait`; a `wait` job sleeps until then and sends
`release-recut`, which runs an ordinary `colab release cut --auto` on `main`'s head.

- Waits have their own concurrency group with `cancel-in-progress: true`: the newer replaces the
  older. The run that cuts stays in the old group and is never cancelled.
- The cut reads the head and every brake at its own moment; the wait carries only a timestamp.
- On by default, at most 330 minutes a hop; `SPACING_WAIT_MAX_MINUTES: "0"` turns it off.

## Alternatives rejected

- **Sleep in the held run.** It keeps the workflow's concurrency group, so newer merges queue
  behind it, and a cancel could land during a tag or a publish.
- **`workflow_dispatch` with a delay input.** Promotion, finalize and the npm and downloads sweeps
  all run on a dispatch, so every one of their conditions would have to change.
- **A wait run that cuts by itself.** To be replaceable it must be cancellable, so it could be
  killed while tagging.
- **A denser cron line.** Subject to the same delays.
- **A second workflow file.** One more file to copy, and its runs would not be the release
  workflow's own, which the CLI sets aside (#425).

## Consequences

- A sleeping job holds a runner; a single-runner pool may want the wait off.
- A head that is red or still running when the wait ends is not cut then.
- A `release-hold` or a missing grant beside the spacing starts no wait; lifting it does not start
  one either.
- A wait run sits on the default branch's head. `colab ship` and `colab release` set it aside
  (#503); `colab promote` does not, so where `trunk: dev` is also the default branch a promotion
  waits until the run ends or is cancelled.
- An adopter needs both the re-copied template and a `HANDBOOK_REF` that carries `heldUntil`.
- That GitHub starts the run from a `GITHUB_TOKEN` dispatch is its documented exception; no test
  here can prove it, so the first adopter's run is the live check.
- A `candidates-per-day` window holds a candidate in the same way and is not covered.
