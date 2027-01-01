# Autonomy — the mechanics behind the three doors

How `colab ship` measures the docs-only class, the tuning-only class and the human door. The rules are in [§2, *Autonomy*](../../CONVENTIONS.md#autonomy--the-docs-only-exception-345) (docs-only, tuning-only, human door): who may open the autonomy gate, and that nothing else is relaxed. The sections below moved verbatim from `CONVENTIONS.md` §2 by #778; only their links were retargeted. "Above" and "below" in them still mean the neighbouring text of §2.

## Docs-only — the change set ship measures

**The change set ship measures.**
- A branch: `git diff <target>...<branch>`, the same three-dot diff the squash lands, with
  renames split, so a rename is judged by **both** its old and its new name and a deletion by
  the path it deletes.
- A trunk-direct unit (`colab ship --direct`, which has no branch — ruled to carry this
  exception by [#342](https://github.com/futurelastic/colab-handbook/issues/342)): every commit on
  trunk since the unit's earliest claim, **by anyone**. Nothing mechanical ties a trunk commit to
  a session, so this over-includes on purpose — another session's code commit in the window turns
  the answer into a refusal, never the other way. The window is git's `--since`, which counts
  whole seconds and includes the claim's own second.

## Docs-only — strict reading, what the exception relaxes, and who may widen it

The tool reads the exclusions at the strict end wherever the list is silent. The three file
names, three directories and the `.colab/skills` subtree match **at any depth** (`pkg/CLAUDE.md` and `docs/.github/x.md` are
excluded too). Extensions compare exactly (`README.MD` is not `.md`). A submodule pointer counts
as a binary change. A zero-commit evidence-close has an empty diff, so it still needs
`auto-trunk` or a human.

**[Hard — gate: ship never tags or promotes]** **It relaxes the autonomy gate, and only that gate.** Every other precondition is unchanged:
grade, trunk CI, migrations (still opened only by a grant of a role the repo accepts), writes,
claims, and the `COLAB_SHIP=1` push. The #867 documentation-only door is a separate rule and does
not widen this exception. The autonomy row
reads `docs-only (N files) — autonomy exception` in place of `auto-trunk`. `--dry --json` adds
`autonomyGate: { via, docsOnly }`, with `via` one of `"auto-trunk"`, `"docs-only"`, `"tuning"`
(the tuning-only class, below), `"human"` (the human door, below) or `null`.
A refusal keeps the existing message and adds one line naming why the change is not docs-only.
A branch is measured **again after any B0 sync** — on a `ship-batch` repo a batch takes a behind
branch as it is, with no sync ([CONVENTIONS.md §4, *A waiting branch*](../../CONVENTIONS.md#a-waiting-branch-takes-trunk-in-only-when-it-must-876)) —
before the squash, so a `pre-ship` hook that
regenerated a file cannot carry code in behind the first verdict. The pre-push guard needs no
change: the push still carries `COLAB_SHIP=1` because ship ran its own preconditions. It grants
nothing past the trunk merge — promotion and deploys stay human, and a tag follows
[§6's release routes](../../CONVENTIONS.md#6-releases), never `colab ship`.

**Nothing widens the allowlist.** No `project.yml` field, flag or environment variable can add
to it: `tools/lib/docs-only.js` holds both lists as constants. Widening it is a handbook change,
reviewed in a commit like this one. #606 was one: the design-artifact binaries above widened this
exception **and** ship's no-CI-wait path for docs-only changes
([§4](../../CONVENTIONS.md#docs-only--no-ci-wait-606)) at once, because both read the same module. `ci-docs-skip` only
ever narrows the second; it never touches this exception. `docs-only-paths` (#626) only ever
widens the second — content images an adopter declares — and never this exception either.

## Tuning-only — the edit and the class

- **`colab config set <key> <value> --evidence "<why>"`** edits that one key only, validates the
  value with the parser every reader of the key uses, and commits `chore(project): <key> <old> → <new>`
  on fresh trunk as `chore/tune-<key>`, touching no checkout. The evidence is the commit body.
- **`colab ship` computes the class from the diff**, never asserted, and like docs-only it opens the
  autonomy gate without `auto-trunk`. It needs no issue and no `Closes #N`. Every other precondition
  still applies (trunk CI, branch CI class, conflicts), and it is re-measured before the squash,
  after any B0 sync.

## Human door — what it changes, and what it does not

What the door changes, and what it does not:
- It is checked **after** auto-trunk and docs-only, so those keep their own rows and records.
- The autonomy row reads `human door (#525): <how>`. `--dry --json` reports
  `autonomyGate.human: { open, how, why }` whenever the door was consulted, with `how` one of
  `"tty"`, `"colab-human"` or `null`.
- An unattended refusal names the exact commands a human runs, with the same selector
  (`--worktree`, `--branch` or `--direct`).
- The 🚢 comment (and the ✅ evidence-close comment) records that the merge went through the
  human door, and how.
- `colab ship --batch` is unchanged. It still needs `auto-trunk`, because a batch is one
  unattended push.
- It grants nothing past the trunk merge. Promotion, tags and deploys stay where §6 puts them.
- The owner's verified answer (`--owner-answer`, #790) opens this gate too. On a repo with no checks
  the same answer may also pass the CI row (#826) — see
  [ci-gate.md](ci-gate.md#no-checks--the-owners-verified-answer-826). `COLAB_HUMAN=1` never does.
