# A person's yes counts for the candidate it names

Status: Accepted, built (#866). `colab release finalize` now finalizes an older candidate named by
`--tag` under the human bar on a human-final row, also before its own test period ends.

Ruled by the owner on 2026-12-29. It replaces one part of #548: that a person's final on an **older**
candidate waits until that candidate's own test period has ended. The rest of #548 stands.

## Context

On a repo whose final is a person's act, the person is asked about one candidate, `rc.N`. While the
question is open, every green commit on trunk cuts another candidate. When the yes comes,
`colab release finalize --tag <rc.N>` refuses, because `rc.N` is no longer the newest and its own test
period has not ended (#548). For the newest candidate the same period is only reported.

So the same yes, for the same commit with the same green checks, is accepted or refused depending on
what else landed in between. Measured on one consumer repo: four newer candidates were cut in the two
hours after the dry run that said `candidate-ready`, the yes was refused, the staging checks were run
again, and all landings stopped so that the next yes would count. That freeze is what #548 was filed
to end.

The accept check sent the question to the owner, because the change loosens a check that guards
production releases. He was told that it does so in every repo that uses the handbook, and that a red
`main` still stops the final.

## Decision

On a route where the final is a person's act, a person's yes counts for the exact candidate they were
asked about: also when newer candidates exist, and also before that candidate's test period has ended.

- **The test period** of an older candidate named with `--tag` under the human bar is **reported, not
  required**, as it already is for the newest one.
- **`trunk-green` stays required**, from the start of the candidate's window up to the moment of the
  final, as an early final reads it (#627). A red `main` in that time still stops the final.
- **Everything else stays required:** CI green at the candidate's commit, no regression found against
  it, no `release-hold`, and a green deploy where the route asks for one.
- **The verdict says what is left out:** it names the newer open candidates and how many commits the
  final does not contain, so the person sees it in the dry run.
- **`--auto` does not change.** There an older candidate's period stays required. Nothing an agent
  does alone shortens it.

## Alternatives rejected

- **Keep the period required for an older candidate (#548 as built).** It makes the answer depend on
  unrelated landings, and the way around it is to stop trunk.
- **A mark that stops new candidates while a question is open.** Somebody has to set it and lift it,
  and it holds back work that has nothing to do with the question.
- **Drop `trunk-green` together with the period.** A red `main` while the candidate is being tested is
  a finding about it, and the person's yes was given without knowing of it.

## Consequences

- Trunk no longer has to stop while a person decides.
- A final can go out with less test time than the declared period. The person who says yes answers for
  that, and the dry run shows it before they do.
- An older candidate whose period **has** ended keeps #548's reading: `trunk-green` covers its own
  window, and a red run after it closed is about newer code.
- `--early` on a route whose final is automatic is not part of this ruling. It still applies to the
  newest candidate only (#627).
