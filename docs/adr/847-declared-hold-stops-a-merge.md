# A declared hold also stops a merge

Status: Accepted, built (#847). The row is `tools/lib/ship-declared-hold.js`; what each ship path
does is in [`tools/docs/readiness.md`](../../tools/docs/readiness.md), *Holds*.

Ruled by the owner on 2026-12-27, as an exception to the
[scope freeze](604-scope-freeze.md) for this one rule. Everything else that file freezes stays
frozen.

## Context

`holds:` in `.github/project.yml` was defined as a list of **start** holds
([ADR 360](360-holds-rationale.md)). A hold is often set after the work has started, and by then the
merge is the only thing left to stop. On an `auto-trunk` repo, an owner withdrew the words a finished
branch would publish. The coordinator put a hold on the issue and said the branch must not merge.
`colab ship --dry` still answered READY, and a ship session was working there. The branch stayed off
trunk only because the coordinator read that dry run and added `needs-decision`.

The accept check then reproduced it with the label declared: the real ship landed. Because the fix
changes what a hold means, and holds are in the frozen area, the question went to the owner.

## Decision

`holds:` is no longer only a start hold. A label declared there stops a start **and** a merge:

- **Refused:** a ship that would **close** an issue wearing a label the repo declares under `holds:`.
  The labels are read at ship time, and an answer that cannot be read refuses.
- **Warning only:** a declared hold on an issue the ship only references (`--refs`).
- **Warning only:** a hold the repo does not declare. A name is still never guessed.
- **What clears it:** somebody takes the label off. Nothing else passes the refusal, the human door
  included.

## Alternatives rejected

- **Keep `holds:` a start hold, with `needs-decision` the only label that stops a merge.** That puts a
  question in front of the owner when there is nothing to answer.
- **Refuse on a `--refs` issue too.** Parking the issue in the same ship is the recommended way to keep
  it open for a non-code leftover (#385), so the refusal would punish the right act.
- **Refuse on any label that looks like a hold.** The list exists so that nobody guesses a hold from
  its name.
- **Let the human door pass the refusal with a name, as an open question does (#695).** The hold lasts
  until it is taken off. A person who wants the merge takes the label off, and the issue then says so.

## Consequences

- A repo that declares no `holds:` is only warned, so an unattended ship there still lands. The repo
  where this was found declares none. Declaring the labels is what turns the protection on.
- A repo that already declares `holds:` gets the stricter reading with the release that builds this.
