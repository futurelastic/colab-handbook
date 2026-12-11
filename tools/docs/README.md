# `tools/docs/` — how the `colab` CLI enforces the conventions

[`CONVENTIONS.md`](../../CONVENTIONS.md) states what must be true, in words that name no tool.
This directory holds how **this** repo's CLI makes it true today: which runs it reads, what it
refuses and when, the doors through a refusal, and the measurements behind each threshold. An
adopter with its own tooling follows `CONVENTIONS.md` and may ignore this directory entirely.

| File | Mechanics of | The rule it serves |
|---|---|---|
| [`ci-gate.md`](ci-gate.md) | trunk CI by commit, a branch's own run, the docs-only skip, batch landing, CI on a Forgejo remote (#678, #682) | [§7, the CI contract](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607), invariants 2–3 |
| [`red-trunk.md`](red-trunk.md) | who opens a red trunk's patch; the grant and cure doors | [§7, the CI contract](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607), invariant 1 |
| [`ci-lanes.md`](ci-lanes.md) | what ship reads, the two lanes, integration profiles, the artifact store, self-hosted runners | [§7, the CI contract](../../CONVENTIONS.md#what-ship-reads--the-ci-contract-607), invariant 4 |
| [`contention.md`](contention.md) | solo flow (trunk-direct on a shared checkout) and the place-claim lock | [§2, *Contention*](../../CONVENTIONS.md#contention--what-may-run-at-once-636), rule 4 |
| [`writes.md`](writes.md) | `writes: direct` — what is stored and reported, its deferred runtime, and how a trunk-direct unit closes (#778) | [§2, *Writes*](../../CONVENTIONS.md#writes--the-trunk-direct-veto-and-the-two-things-that-make-a-branch-mandatory), the `direct` rules |
| [`autonomy.md`](autonomy.md) | how ship measures the docs-only class, the tuning-only class and the human door (#778) | [§2, *Autonomy*](../../CONVENTIONS.md#autonomy--the-docs-only-exception-345) |
| [`core-paths.md`](core-paths.md) | reading `CODEOWNERS`, a fork's inherited file, the pause and the resume (#778) | [§2, *Core paths*](../../CONVENTIONS.md#core-paths--a-pr-and-a-non-author-approval-before-landing-350) |
| [`axes.md`](axes.md) | how the audit and the adoption command read `exposure` and `channels`, and what each added unit did (#778) | [§2, *Exposure*](../../CONVENTIONS.md#exposure--what-consumes-a-merge-here) and [*Channels*](../../CONVENTIONS.md#channels--by-what-path-does-code-reach-the-thing-that-runs-it) |
| [`releases.md`](releases.md) | cutting and finalizing candidates, the release workflow, releasing on a Forgejo remote (#681), operator grants, deploy-tag-fast, container deploys, version-source, npm, channels, the release summary | [§6, the release contract](../../CONVENTIONS.md#6-releases) |
| [`distribution.md`](distribution.md) | install routes, dist refs, services over npx | [§6, *Distribution* and *Services over npx*](../../CONVENTIONS.md#distribution--one-install-surface-npx-442) |
| [`branches.md`](branches.md) | the `Machine:` trailer, the squash-subject picker, the issue-close gates and the doors through them, the landed check's CI advisory | [§4, the landing contract](../../CONVENTIONS.md#4-branches-and-commits) |
| [`claims.md`](claims.md) | the claim ref and its refusals, the tracker mirror and half-claims, the local cache, the claim comments and marker family, tracking issues | [§5, the claims and decisions contract](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this), items 1–2 |
| [`readiness.md`](readiness.md) | writing and reading the dependency graph, the checked and graph-empty markers, the `wake:` vocabulary, the `shape:` field, the park kinds and the hold record, the disposition marker and who may apply it | [§5, the claims and decisions contract](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this), items 3–6 |
| [`decisions.md`](decisions.md) | recording and reopening a ruling, both labels at once, the options block, the `Mockup:` line, an ask said once, the decision box | [§5, the claims and decisions contract](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this), items 7–8 |
| [`grants.md`](grants.md) | the human flag, the migration grant's roles, `trust-humans` and the reviewer conditions | [§5, the claims and decisions contract](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this), item 9 |
| [`factories.md`](factories.md) | reading `.github/factories.yml` from trunk, the claim-commit and verdict-marker signature formats (the canonical payload), the shared label and status names (#739) | [§5, *Factories*](../../CONVENTIONS.md#factories--several-teams-on-one-repository-739) |
| [`scheduled-drivers.md`](scheduled-drivers.md) | what an unattended caller honours: the provenance gate, the landing, promotion and tag routes, the release workflow template, an owner's branch (#777) | [§5, *Scheduled drivers*](../../CONVENTIONS.md#scheduled-drivers--provenance-and-autonomy-meet-a-caller-that-is-not-a-person) |
| [`epics.md`](epics.md) | the group label's teardown and its two enforcement points, closing a container with its last child, the switch markers (#777) | [§5, *Grouping*, *Epics* and *Switched epics*](../../CONVENTIONS.md#grouping--issues-that-change-the-same-logic-share-one-branch) |
| [`planning.md`](planning.md) | the plan directory settings and resolution, the holders check before a conclusion is written (#777) | [§5, *Planning* and *Writing a conclusion down*](../../CONVENTIONS.md#planning--a-plan-file-that-outlives-one-command-and-who-drafts-it-94) |
| [`delivery.md`](delivery.md) | how the classifier reads a `delivery:*` value the handbook does not define (#777) | [§5, *Delivery type*](../../CONVENTIONS.md#delivery-type--route-not-start-112) |
| [`adoption.md`](adoption.md) | the human step of `colab adopt`, what it executes and how `--land` lands the descriptor; `adopt --local`, the integration branch and `colab deliver` | [§9, the adoption contract](../../CONVENTIONS.md#9-adopting-this), items 4, 5 and 8 |
| [`quick-reference.md`](quick-reference.md) | the `gh`, `git` and `colab` commands for starting, finishing and releasing work | the whole of [`CONVENTIONS.md`](../../CONVENTIONS.md#11-quick-reference); formerly §11 (#640) |

## How a section moves here (#635, the pattern #636–#640 follow)

1. **Text moves now; code moves only after its replacement ships.** A section moves verbatim —
   only its links are retargeted — and the CLI keeps doing what it describes.
2. **The heading stays in `CONVENTIONS.md` as a stub**: the rule in one line plus a link here, so
   every anchor an adopter links to keeps resolving ([`docs/compat-surfaces.md`](../../docs/compat-surfaces.md)).
3. **Every rule keeps its inventory id**; only its `dest` changes to the file here
   ([`docs/rule-inventory.md`](../../docs/rule-inventory.md)). A hard rule here keeps the marker
   that names its gate, `**[Hard — gate: …]**` — naming the tool is right where the tool is
   documented. The rule left in `CONVENTIONS.md` uses the tool-free form,
   `**[Hard <id> — refuse: …]**`.
4. **`scripts/check-doc-move.mjs --into …,tools/docs` proves nothing was dropped**, and its
   result is recorded in the inventory's *Move check*.
