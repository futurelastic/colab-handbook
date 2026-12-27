# code-sweep · §3 bucket `spent-remote`

Reference for [`code-sweep`](SKILL.md) §3. The core holds the step order, its rule and its stop
condition; this file holds the step's full text — the commands, edge cases and the measurements
behind them — moved here verbatim (#524).

### `spent-remote` — a shipped branch nobody deleted

**The sweep reports and never deletes it, not even with every issue closed and `colab landed`
reading `landed`.** Finished branches are deleted by one command, `colab branches prune` (#848),
after the repo's wait (`branches: prune-after`, 14 days if not set) — dry run by default, `--apply`
only after a verified backup.
That replaces "never delete" (#17, #331) for finished branches; it does not make the sweep a
deleter. Name the count and point at the command:

```sh
colab branches prune                                   # what is finished, and why the rest stays
colab branches prune --apply --backup <dir>            # deletes; run it on purpose, not from a sweep
```

- **The key is issue state, not `colab landed`.** A squash followed by trunk movement reads
  as `unknown`. An `unknown` spent ref is not unshipped work, and a `landed` verdict
  is not permission to delete. Neither verdict belongs in this decision.
- **Every issue a branch carries must be CLOSED.** One open number makes the branch live.
  That includes a reopened issue: its old branch may be exactly what the next session
  continues from (`code-start` step 3).
- **Say when an issue closed as something other than COMPLETED.** §1.3 prints the
  `stateReason` (for example `NOT_PLANNED`). An issue closed without shipping can leave a
  branch holding the only copy of its work, the `unlinked` lesson in a different shape. It
  is still `spent-remote`, but give the reason on its line so the human deleting it knows
  to look first.
- **Does not stop the merge loop and needs no CI.** It merges nothing, so a dead trunk CI
  does not touch it (§4).
- **Deleting is not the sweep's act.** Name the refs in §6 with the dry run's verdict. Do not run
  `--apply`, and do not print a raw `git push --delete` for a branch the command keeps: its reason
  is the thing a person has to read first.

Why: [ADR 536](../../docs/adr/536-code-sweep-3-spent-remote-rationale.md), [ADR 848](../../docs/adr/848-delete-finished-branches.md).
