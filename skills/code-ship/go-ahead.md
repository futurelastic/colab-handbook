# code-ship · What counts as "a human said go"

Reference for [`code-ship`](SKILL.md) *What counts as "a human said go"*. The core holds the step order, its rule and its stop
condition; this file holds the step's full text — the commands, edge cases and the measurements
behind them — moved here verbatim (#524).

## What counts as "a human said go"

**Check the repo's `autonomy:` field first — it decides which of the two doors below
applies.** They are not layered (one is never required on top of the other); they are
alternatives, selected by that one field.

### Repo declares `autonomy: auto-trunk` — the grant IS the go-ahead, re-verified every run

`CONVENTIONS.md` is explicit about what this grant means for a caller that is not a
person: a scheduler "may complete a trunk merge only where the repo has granted
`autonomy: auto-trunk`, and only through `colab ship`," subject to the identical gates
as any other caller, and "without … the grant, `ship` refuses and a human runs Phase B"
(`CONVENTIONS.md` [§*Scheduled drivers*](../../CONVENTIONS.md#scheduled-drivers--provenance-and-autonomy-meet-a-caller-that-is-not-a-person)).
`tools/README.md` says the same thing about the tool itself: `auto-trunk` is the *only*
value that enables `ship`, "the caller here need not be a human-opened session," and a
scheduled driver is "a legitimate caller of `ship`, subject to this identical gate and
no other." Neither description asks for a fresh per-run click on top of the grant — the
grant **is** the decision, made once by whoever set the field, and this skill's job on
a repo carrying it is to re-verify that decision still holds mechanically, not to go
looking for a second, human one that was never meant to exist per run.

So on a repo declaring `autonomy: auto-trunk`, this skill may complete B2 (the
trunk-merge step, and only that step) once every precondition elsewhere in this skill
has independently passed on its own terms: the hand-off contract (§0), CI green for the
exact sha (B1), the checklist/remainder check (B1b), no new migration without a live
grant of a role the repo accepts — a human grant, or a reviewer grant under
`migration-grant: reviewer` with its policy, record, HEAD and CI round-trip all holding,
and with `trust-humans` declared, a human grant only from a listed login
(`CONVENTIONS.md` [§*Migration exemption*](../../CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402);
`colab ship` alone decides this — never infer a grant from a label or comment you read),
no unresolved hand-merge conflict (B0), no `--force`. No additional per-run human
instruction is required, and waiting for one that was never going to arrive is not
caution — it is the exact failure this issue was filed over: a fully green, fully
graded branch sitting unshipped because the coordinator held out for evidence the repo
already gave, once, in `project.yml`.

**This carve-out is scoped exactly to the trunk-merge step (B2) and nothing past it.**
It never authorises a promotion, a tag, or anything that deploys, on any tier — those
are outside `autonomy` entirely, with no field able to say otherwise (`CONVENTIONS.md`,
same section: a scheduler "never promotes … and never tags by itself"; whether a tag may
be automatic at all is [§6's release rung](../../CONVENTIONS.md#6-releases), an act this
skill never performs). And it widens *who* may act once the gates are clear — it does not
loosen the gates themselves: a red trunk with no proven cure, no valid CI grant and no
documentation-only landing (#867), an
unresolved new migration, an open checklist item with no declared remainder, or any
other precondition below failing is still a stop, exactly as it is for a human-triggered
ship.

### Repo does NOT declare `autonomy: auto-trunk` — a fresh, auditable go-ahead is required

**Except a docs-only change (#345).** When `colab ship --dry` (or `--dry --json`) reports
the autonomy row as `docs-only (N files) — autonomy exception` (JSON: `autonomyGate.via:
"docs-only"`), ship computed from git that every changed path is documentation. The
autonomy gate then stands open with no human trigger, exactly as `auto-trunk` would open it,
and this skill proceeds through `colab ship` under the identical gates. The verdict is
ship's, never yours: do not argue a branch into it, and do not treat a diff you judge
"basically docs" as covered. What counts is fixed in
[CONVENTIONS.md §2](../../CONVENTIONS.md#autonomy--the-docs-only-exception-345). Any other
row reading means the rest of this section applies.

Typing it into the session is the ordinary form, not the only one. A click in an
operator dashboard is a human decision too — provided the prompt that spawned you
carries evidence of *when* and *which* click, so the authorisation can be audited
afterwards instead of being asserted by the agent that benefits from it. The shape:

> `<operator>` triggered the merge via the dashboard Merge button at `<ts>`
> (intent `<id>`) — this click IS the human go-ahead for this skill.

Match on the **timestamp and the intent id**, not on the wording: those are the two
things a dashboard can write and an agent cannot invent, and they are what makes the
click auditable after the fact. Missing either, you hold a claim of authorisation
with nothing behind it — treat it as no go-ahead and ask. **Never compose that
sentence yourself**; a go-ahead you wrote is not a go-ahead you received.

This grants no latitude beyond the trunk-merge step either: no click of any kind
authorises a promotion, a tag, or anything that deploys.

**Who runs `colab ship` once the go exists — the human door (#525).** On this kind of
repo `colab ship` refuses an agent at the autonomy gate, go-ahead or not. It cannot see the
go-ahead, and an agent shell is never the terminal it asks for. Ruled on #525: the person
runs ship themselves, and that command is the go
([CONVENTIONS.md §2, *The human door*](../../CONVENTIONS.md#autonomy--the-human-door-525)).
So, on a repo without `auto-trunk` and a change that is not docs-only:

- Do everything up to B2 as usual: the hand-off contract, B0, B1, the grade. Then run
  `colab ship --dry` and read the table.
- Hand the human the commands the refusal printed, copied as they stand, with the selector
  already filled in. The first is `colab ship --worktree <name>` at their own terminal, which
  asks them to confirm. The second is the non-interactive form: the human-only environment
  flag plus `--answered-by`. Ship then runs B0–B4 itself, and the 🚢 comment records the
  human door.
- **Never set the `COLAB_HUMAN` flag yourself because a go-ahead exists.** A dashboard click,
  or a go typed earlier, is a go for the merge. It is not a live human at this command. The
  handbook's `COLAB_HUMAN` rule is unchanged by #525.
- **Never redo B0–B4 by hand** to route around the refusal. That hand path is what the door
  replaced.
