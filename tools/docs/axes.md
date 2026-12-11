# Exposure and channels — how the audit reads them

How the descriptor's `exposure` and `channels` axes are read by the audit and the adoption command, and what each unit that added them did. The rules are in [§2, *Exposure*](../../CONVENTIONS.md#exposure--what-consumes-a-merge-here) and [§2, *Channels*](../../CONVENTIONS.md#channels--by-what-path-does-code-reach-the-thing-that-runs-it). The sections below moved verbatim from `CONVENTIONS.md` §2 by #778; only their links were retargeted. "Above" and "below" in them still mean the neighbouring text of §2.

## Exposure — the old→new mapping, executed by code

**The old→new mapping is now executed by code, not merely prose** (`tools/lib/axis-authority.js`,
consumed by both the audit and, in time, `colab`). `tier: A`'s contract — a deliberate
release artifact gates production — is exactly `released`; `tier: C`'s contract — the
promotion itself ships — is exactly `live`. Both directions rest on committed facts (a
non-null `production`, a committed deploy path), so an agent may *propose* either. `tier: B`
maps to nothing: `none`, `self`, and `released` are all found under `B` in this fleet today
(the measured 5–5 split, and the tag-published, adopter-consumed shape this very repo is),
so no rule may ever conclude a `B` repo's exposure value — the legacy read for `B` stays
`null`, forever, until a human answers by hand. When BOTH keys are declared and disagree
about gate count, that is exactly one finding naming the disagreement; `tier: B` disagrees
with nothing, because a bare `B` never had an opinion to contradict.

## Exposure — what later units added

**What later units added** (what #132 and #144 shipped: [ADR 539](../../docs/adr/539-room-exposure-rationale.md)). **#137 shipped 2 of 5 possible
falsifiers against a declared `exposure: none`** — a version-shaped tag exists, and a
committed deploy path exists — each a `warn` naming the evidence, never a `fail` (a
falsifier proves the CLASS of evidence that usually accompanies a consumer, not a consumer
itself). `exposure: self` gets no falsifier at all. #137
also added a **duration report** — how long `exposure: none` has held, from the
descriptor's own git history, never a new field. The exposure
question is now asked, in words, by [§9](../../CONVENTIONS.md#9-adopting-this)'s shared question set (question 3),
and `colab adopt` (#199) is the tool that detects/asks/derives/writes it in one act — gated on
a human for the `none`/`self`/lowering direction ([§9](../../CONVENTIONS.md#9-adopting-this)'s "colab adopt executes this checklist"
paragraph). And no rule here answers the question for any specific repo other than the one
raise recorded in this repo's own `project.yml`, which rests on a human-given answer already
on record in the epic ruling, not on anything this unit concluded.

## Channels — what the introducing unit did, and what is checked today

What the unit that introduced `channels` did, and the falsifier #137 added: [ADR 523](../../docs/adr/523-channels-axis-rationale.md).
Of the seven values above, only `artifact` (a tag) and `workflow` (a committed deploy path)
are checked today; `hook`, `procedure`, `checkout`, `data`, and sync membership are each a
named, deliberate deferral — see `audit/README.md` for the reason each was left out and what
would reopen it. No mechanism flips authority from
`tier`/`deploy` to `channels`, or makes the key required — that is #144. The channel
question is now asked, in words, by [§9](../../CONVENTIONS.md#9-adopting-this)'s shared question set (question
5, first-time adoption or a sync against a repo predating this axis), and `colab adopt`
(#199) detects/asks/derives/writes the set in one act — proposed candidates only (a tag, a
committed deploy path, a hooks dir), never an asserted absence, on the same asymmetry as
`exposure`. Why: [ADR 539](../../docs/adr/539-channels-marker-rationale.md).
What the merge left unchanged: [ADR 523](../../docs/adr/523-channels-axis-rationale.md).
