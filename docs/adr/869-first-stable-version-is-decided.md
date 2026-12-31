# The step from 0.x to 1.0.0 is decided, not computed

Status: Accepted, built (#869). The recorded decision, candidate cut and human final handoff are in `colab release cut`, `colab release finalize` and the release audit.

Ruled by the owner on 2026-12-30. It amends point 1 of the ruling on #420 (2026-10-02), "Every version
number is computed, majors included. No human picks or approves a number": the step to `1.0.0` is the
one exception. Every other number stays computed.

## Context

Below 1.0 a breaking change counts as a minor, so no commit can ever compute `v1.0.0`. The tool refuses
the step for every flag and both version sources, and its messages called it "a human decision", or said
the tag had to be pushed by hand. No command took that decision.

The only way left was a hand-pushed tag. It skipped the candidate, the full checks, the finalize checks
and the record of who said yes. The text and the tool also disagree: CONVENTIONS §6 says that every
number is computed, and the refusal cites that same section for a human decision.

The accept check sent the question to the owner, because the fix is an exception to his own ruling and
adds a recorded grant.

## Decision

The owner of a repo may decide the step from `0.x` to `1.0.0`, once per repo, on record.

- **It replaces only the number.** The tool then cuts `v1.0.0-rc.N`, and all release checks still run
  on that candidate.
- **It is not the yes for the final.** The final still needs its own go.
- **Every other number stays computed**, later majors included.

## Alternatives rejected

- **Keep every number computed.** The tool would never make `v1.0.0`, and the release that says "this is
  stable now" would stay the one release that skips every check.

## Consequences

- The [scope freeze](604-scope-freeze.md) holds new gates on who may do an act. This grant is allowed
  next to it because the owner ruled on it by name; everything else that file freezes stays frozen.
- How the decision is recorded, read and pointed at is the plan's choice in #869. Every path that computes
  a version has to read it, the automatic one included. Otherwise the next automatic cut computes a `0.x`
  minor beside an open `v1.0.0-rc.N`.
- CONVENTIONS §6, the tool's documentation and the refusal messages change with the code, so that they
  never describe a command that does not exist yet.
