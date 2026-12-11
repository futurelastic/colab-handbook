# Writes — the `direct` value

How `writes: direct` is stored and reported, what stays deferred, and how a trunk-direct unit closes. The rules it serves are in [§2, *Writes*](../../CONVENTIONS.md#writes--the-trunk-direct-veto-and-the-two-things-that-make-a-branch-mandatory): the veto, the constraint matrix, and the two conditions that make a branch mandatory. The sections below moved verbatim from `CONVENTIONS.md` §2 by #778; only their links were retargeted. "Above" and "below" in them still mean the neighbouring text of §2.

## writes: direct — declared today, runtime deferred (#283)

#### writes: direct — declared today, runtime deferred (#283)

`direct` is a real, tested, storable value — the audit accepts it, `colab adopt`'s wizard
offers it, `.github/project.yml` may carry it — but this repo's tooling implements exactly
one guarantee about it today: **it never claims more than `free` already grants.**
`trunkDirectVetoed('direct')` is `false`, unchanged from `free` — an attended human session
may take trunk-direct under `direct` exactly as under `free`/absence, an automated session
may not, and no other file (`colab solo`, `tools/lib/place.js`, `code-ship`/`code-wrap`) was
touched to make this true. `direct` **under-delivers** relative to a naive reading of its
name, never over-delivers — the fail-safe direction, and the only reason storing it before
enforcing it is defensible.

Four open questions were named when this vocabulary shipped. Two are decided and enforced
now; one was handed to a ⚖ ruling and has since been ruled (#284, below — recorded; its close
path built in #302, the rest of the runtime still deferred); one remains a proposal of record:

- **Concurrency on the shared checkout — DONE (#285), and it turned out not to be a
  loosening at all.**
    - Why the original proposal (loosen `colab solo`'s entry gate so direct writers could
      share the trunk checkout) was wrong in both halves, with the measurements: [ADR 233](../../docs/adr/233-writes-veto-and-direct-rationale.md).
  So `direct` gains no new permission here — that is deliberate, and the matrix cells above
  are unchanged. Its one `direct`-specific consequence is a **tightening**: a place-claim on
  a `direct` repo's own trunk checkout must carry an identity (`--session`), because a
  blank-identity hold can never be re-acquired or released by its own owner (#242) and would
  wedge the very checkout whose serialization the value declares. Whether `direct` should
  additionally admit *automated* trunk-direct writers — the reading the original issue text
  invites — is a ⚖ ruling nobody has made, not an implementation detail; the "trunk-direct,
  automated session" row above still reads **forbidden** for every column.
- **CI role — DECIDED AND SHIPPED, as derived report text only.** Under `direct`, `ciRole` is
  **alarm, always** — nothing branches under a merge event that never happens, so CI can
  never gate a merge that doesn't exist.
- **The human merge gate and the Phase A / Phase B split — ⚖ RULED (#284); its close path
  IMPLEMENTED (#302, `colab ship --direct`).** The proposal handed to the ruling was: under `direct` there is no merge
  event, so Phase B does not apply at all; Phase A applies unchanged; the human
  authorization bar moves from the merge act to the session-start instruction. **The
  ruling amended it in one place** — see *Phase A / Phase B under `direct`* immediately
  below, which is the statement of record. Since #302 the close-accounting half has a
  runtime — `colab ship --direct` — and `code-ship`/`code-wrap` say how a trunk-direct unit
  reaches it; everything else about `direct`'s runtime is still deferred.
- **[Hard — gate: colab adopt refuses]** **Exposure restriction — DECIDED AND ENFORCED NOW.** Declaring `writes: direct` requires
  the same human bar as lowering exposure (an interactive TTY, or `COLAB_HUMAN=1` together
  with `--answered-by <name>` — `direct` is the only `writes` value that *expands*
  permission, `free`/`isolated` never do), and is refused outright when the *effective*
  exposure (this run's answer, else the descriptor's axis of record) is `live` or
  `released` — checked both directions, so declaring `direct` against an already-live/
  released repo and declaring `live`/`released` against an already-`direct` repo are both
  refused by the same check. `tools/lib/adopt.js`'s `writesGateVerdict`, wired into
  `tools/colab`'s `cmdAdopt` alongside the existing exposure gate. No `--force`, no override
  flag, consistent with the rest of this command's asymmetry.

##### Phase A / Phase B under `direct` — ⚖ ruled #284: the merge goes, the evidence stays

**The ruling (option B of three, 2026-09-01).** Under `direct`:

- **Phase A (`code-wrap`) applies in full and unchanged** — issue distillation, doc
  updates, quality gate, evidence on the issue. Nothing about it depended on a branch.
- **The MERGE half of Phase B never runs.** There is no branch and no squash, so there is
  nothing to merge, nothing to `Closes #N` from, and no CI gate on a merge that does not
  exist (which is the same fact that makes `ciRole` **alarm, always**, above).
- **`code-ship` still runs, in its existing evidence-close mode.** A `direct` unit leaves
  the same closing event as every other unit: evidence posted, the issue closed, claims
  released. Uniform audit trail; no merge.
- **The human authorization bar moves from the merge act to the session-start
  instruction** — the human who asked for the unit is the authorization, rather than a
  human clicking merge afterward. This is the real departure from "merge means the full
  code-wrap", and it is named here deliberately so nobody discovers it later by assuming
  Phase B still runs somewhere.

Why option A was declined, and the failure evidence-close was built to close: [ADR 233](../../docs/adr/233-writes-veto-and-direct-rationale.md).

**Which is also why it is cheap.** Evidence-close is not a new mode somebody has to build
for `direct`. Its trigger is `landed ∧ zero own commits` — **both measured from git, never
declared by the session**. A `direct` unit commits straight to trunk, so its work *is*
trunk: it should classify as landed with zero own commits against its base and fall into
evidence-close by the existing detection, with no new branch of logic. ⚠️ **Whoever
implements `direct`'s runtime verifies that rather than assumes it** — the design intent
lines up, the measurement has not been taken.

**Measured (#285, #302): false, at three layers.** The two refusals named below fire first;
and underneath them `landedState` itself answers `unknown` whenever base === branch
(`tools/lib/landed.js`), and `unknown` is never evidence-close. So `colab ship --direct`
(#302) does not route through that detection at all. "Nothing to merge" is structural there
(there is no branch); what it measures instead is that the unit is **published** — trunk
checked out, clean, and not ahead of `origin`. The claims it closes are matched by the
session's identity (same repo, no worktree, no branch, same `--session`/`COLAB_SESSION`),
never by a widened filter, and a blank identity is refused. It reuses everything else a
branch's evidence-close runs — the autonomy gate, trunk CI, the close/refs split, the
evidence comment, the claim release, the plan journal — so the audit trail stays uniform,
which was the point of the ruling. `writes: direct` is not required to use it: it grants no
write, only a close, so any repo whose `writes:` does not veto trunk-direct may.

**Two things this ruling deliberately did NOT settle** — the first has since been ruled (#342), the
second is still open; neither is answered by
silence:

- **[Hard — gate: close refuses without an evidence comment]** **Evidence-close is gated** on the issue *already carrying a comment the tool did not
  write* (colab's own markers do not count, nor does a comment that is only a one-line
  `— <name> · <machine>/<session>` signature, #535); an issue without one is reported and left
  open. Whether that gate is right for a `direct` unit — where the human's session-start
  instruction, not a comment, is the authorization — is a real follow-up question.
  **⚖ Ruled 2026-09-14 ([#342](https://github.com/futurelastic/colab-handbook/issues/342),
  option A: confirm all three readings #302 took)**: the gate is right for a
  `direct` unit too, because the two things answer different questions. The session-start
  instruction authorizes the *unit* to exist; the comment evidences its *delivery* — and
  Phase A, which applies to `direct` in full, writes that comment anyway (`code-wrap` A1).
  The same
  ruling confirmed the two further choices #302 made: the **autonomy gate still applies** to
  `--direct` (without `autonomy: auto-trunk` a human closes the unit — unless the unit is
  docs-only, [the one exception](../../CONVENTIONS.md#autonomy--the-docs-only-exception-345), which applies to
  this door exactly as to a branch), and **trunk CI still gates the close**, as it does a
  branch's evidence-close (the unit's own commit may be what turned it red). Reading "the bar
  moves to session-start" as lifting the autonomy gate would move merge authority to the
  session-start instruction; relaxing any of the three gates is a separate change for a human,
  brought with a measurement showing that gate cost something.
- **Everything else about `direct`'s runtime stays deferred**, concurrency included. The
  ruling settles close-accounting only; it does not authorize any session to take
  trunk-direct anywhere the veto and the attendance bar do not already allow it.

Why option C was declined, and the retired argument over `auto-trunk` and `serial-direct`: [ADR 233](../../docs/adr/233-writes-veto-and-direct-rationale.md).
