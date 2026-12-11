# Grouping, epics and switches — how the CLI reads them

The mechanics behind [CONVENTIONS.md §5](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this) — the group label's lifecycle and enforcement points, closing a container with its last child, and the switch markers. The rules stay there in words that name no tool; how this repo's CLI carries them out lives here. Moved verbatim from CONVENTIONS.md §5 by #777 — only links were retargeted; each section keeps its heading there. Frozen with the rest of §5 ([ADR 604](../../docs/adr/604-scope-freeze.md)). What lives in this directory, and why: [README](README.md).

## Grouping — issues that change the same logic share one branch

The rule: [CONVENTIONS.md, *Grouping — issues that change the same logic share one branch*](../../CONVENTIONS.md#grouping--issues-that-change-the-same-logic-share-one-branch).

`code-triage` writes the label; `code-start` reads it before branching. **`colab ship`'s
B4 tears down the label OBJECT (not just an issue's use of it) once every member is
closed** (#82). Deletion removes it from future queries only — never touches closed issues'
own timelines or the durable `Because:` comment. Only `group:*` labels are ever in scope
— never the operational set (`in-progress`, `deps-checked`, `agent-filed`, `epic`).

**The label is a serialisation contract, so the group is ONE unit of work.** It is
realized as one branch — always, on
[`writes: isolated`](../../CONVENTIONS.md#writes--the-trunk-direct-veto-and-the-two-things-that-make-a-branch-mandatory);
on a repo permitting trunk-direct, either one branch or one attended trunk-direct
place-claim. **A second live branch across a group's members is a finding, never a
spawn.** Two enforcement points, and neither may be mistaken for the other:

- **triage prevents and names** — a triage pass never offers a `start:` line that would
  mint a second branch in a group, and it names every second live branch it can see at
  pass time as a finding, with the **carrier** branch and the **rebase order** so the
  members can be landed one at a time.
- **ship orders** — a ship lands one member branch at a time against a re-fetched base,
  and **never merges a sibling member's branch to borrow its unmerged fix**: sequence
  behind it or group onto it.

`code-start` is not a third enforcement point — it is the reader that honours the offer.

**Triage sees pass time only.** A second branch created after a pass ends is invisible to
that pass and is caught on the **next**: a newly-pushed sibling ref moves `code-triage`
§0's branch digest, so the next ping cannot short-circuit and takes a full pass.

## Epics — a container is not a start candidate

The rule: [CONVENTIONS.md, *Epics — a container is not a start candidate*](../../CONVENTIONS.md#epics--a-container-is-not-a-start-candidate).

**A container closes with its last child (#371).** A child's merge closes the child. So
`colab ship`, after it closes an issue, reads the issue's native parent and closes it in
the same step, with an evidence comment, when all of these hold:

- it carries the `epic` label;
- it has native sub-issues, and every one of them is closed;
- its body lists no unticked checklist item (`- [ ]`);
- its body states no `Done when` acceptance — a `Done when:` line or heading (#713);
- it is not a release tracking record, which `colab release finalize` closes.

Then it asks the same question of that parent's own parent. Any other shape is left open.
A parent whose sub-issues are all closed but which has no `epic` label, or which still lists an unticked item, is reported as a finding for a human.
An epic stating `Done when` stays open with one comment asking the coordinator to check that line and close if met: every *filed* child closed is not the end state holding.
A hand-written checklist with no native sub-issues is never closed this way (`code-ship` B2c). `code-sweep` §5 closes containers whose
last child closed by some other route, using the same conditions (`tools/lib/container-close.js`).

## Switched epics — concurrent unfinished features (#336)

The rule: [CONVENTIONS.md, *Switched epics — concurrent unfinished features (#336)*](../../CONVENTIONS.md#switched-epics--concurrent-unfinished-features-336).

**How a switch is declared — the part a check reads.** One marker, in the family of
`colab:evidence` / `colab:grade` / `colab:disposition` (*Rules*, above), on its own line
in the **epic's body**:

```md
<!-- colab:switch name=bulk-import -->
<!-- colab:switch name=bulk-export needs=bulk-import -->
```

and one on each of the two children that change the switch's existence, in **their**
bodies — `role=add` on the first child, `role=remove` on the last:

```md
<!-- colab:switch name=bulk-import role=add -->
<!-- colab:switch name=bulk-import role=remove -->
```

- **`name`** matches `^[a-z0-9][a-z0-9-]*$` and is **the literal identifier the code
  reads**, so `git grep <name>` finds every read site.
- **`needs`** (epic marker only, optional, comma-separated names) is rule 3's
  declaration; the `blocked_by` edge is its enforcement. A `needs` with no matching edge,
  or an edge with no `needs`, is a finding.
- **`role`** (child marker only) is a **closed** set of two — `add` · `remove` — read by
  equality. A child with no marker is an ordinary child of the epic.
- **Read the way the rest of the family is read**: an unrecognised token, a malformed
  name, or two markers on one issue disagreeing all mean **"not cleared"** — reported,
  never defaulted. An epic with no marker is **not** declared single-merge; it is simply
  undeclared, and whether it should have a switch is a question, not an answer.
- **A marker quoted inside code is not a marker.** Text in an inline code span or a
  fenced block — like the examples above, or prose that names the family as
  `` `<!-- colab:switch -->` `` — is documentation and is never read as a marker (#466).

From these a check derives everything rule 6 and the release cut need, with no other
record: a switch **exists** once its `role=add` child is closed by a merge, it is
**finished** once its `role=remove` child is, it is **unfinished** in between, and its
**age** is that `add` child's close date. How the code reads a switch — an environment
variable, a config file, a build flag — is the repo's own, as its stack is; this
subsection fixes only that one selector chooses between the two configurations, that
its absence means release, and that each switch's identifier is its declared `name`.

Two checks read these markers (#340). `code-triage` §2 reports each epic's switch state
along with rule 3's and rule 6's findings, as findings and never as blockers. `code-ship`
B1c grades a switched epic's children against rules 1, 2 and 5: an `add` or ordinary child
must be dark with the switch off, and the `remove` child must remove the switch completely
and perform the destructive steps it deferred.
