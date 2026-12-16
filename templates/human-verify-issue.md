Each row is a check on finished code that no unit test stands in for. Every row names **who** runs it:

- `who: agent` — the default. A browser or CLI check an agent session can run.
- `who: ops` — a machine, a throwaway VM, an ops agent.
- `who: physical` or `who: direction` — an owner class. Only these rows wait for the owner.

The runner ticks the row when it passes and posts the evidence. A failed row becomes a new bug issue linked to the row's source issue.

Row shape (one comment per row):

```
- [ ] #<source issue> — who: <agent|ops|physical|direction> — <exact steps: which build, which device or account, what to do, what should happen>
  Evidence wanted: <what the runner posts back>
```
