# A repo with no checks — why only the owner's answer lands it, and what "no checks" means

Rule: [`CONVENTIONS.md` §7, *What ship reads*](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607)
(C7.contract.03). Mechanics: [`tools/docs/ci-gate.md`, *No checks*](../../tools/docs/ci-gate.md#no-checks--the-owners-verified-answer-826).

## Context

A branch lands only on its own green run. A repo with no CI never draws one, so nothing could land
there, even when the owner had looked at the change and wanted it in.

## Decision

The owner's verified answer (#790) may pass trunk's CI row where there is nothing to read: no CI is
defined on trunk or on the branch, and the host holds no run, check or status at either commit. The
answer names the head and branch, records that the owner accepted that nothing tests the change, is
spent once, and is written into the squash. Every read that fails counts as "unknown", and unknown
refuses.

## Rejected

- **A flag, a `project.yml` field or `autonomy: auto-trunk` opening it.** Each lets an agent decide
  that untested code may land.
- **The head sha folded into the answer's `target`.** It breaks every #790 answer; `head` and
  `branch` are separate fields.
- **Treating any head-bound "ship" answer as enough.** A plain "ship" does not show the owner knew
  nothing would test it. The record must carry `accepts: ["no-checks"]`, set from the question the
  owner saw.
- **Calling workflow files with no runner "no checks".** A runner that will never come cannot be told
  from a slow queue, and the files say the repo means to be checked. Register a runner, or a person
  lands the change outside this door.
- **Reading the summarised CI verdict as the evidence.** Its `none` can also mean that runs were set
  aside by an ignore rule. The door reads raw counts at both commits, and any run of any colour
  closes it.
- **A `base` field on the answer.** Requiring the head to contain trunk's tip, and the squash to hold
  exactly the head's tree, proves more.
- **Spending the answer where the autonomy door spends it.** That is skipped under `auto-trunk` and
  docs-only, and runs before pauses that would waste the answer. The spend happens once, after the
  commit and just before the push.

## Consequences

- The answer service must return `head`, `branch` and `accepts`. Until it does, the door stays shut;
  a service without them still opens the #790 autonomy door.
- An answer bound to another head or branch is now refused by every door.
- A trunk landing while an answer waits makes it stale: sync, push, ask again.
- A push that fails burns the answer.
- Not closed here: whoever sets `COLAB_OWNER_ANSWER_CMD` chooses the service (the #790 limit), and a
  CI system that leaves no file in the repo and has reported nothing cannot be detected.
- Found on the way: Forgejo answers a commit with no status with `"statuses": null`, which colab read
  as "could not read". Reading it as `none` alone would have let an unreported check pass the
  stale-base row, so a head with no status is now refused on a forge wherever either tree defines CI.
