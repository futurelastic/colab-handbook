# Scheduled drivers — how the CLI keeps an unattended caller inside the rules

The mechanics behind [CONVENTIONS.md §5](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this) — what a scheduler must honour: the provenance gate, the landing, promotion and tag routes, the release workflow template and an owner's branch. The rules stay there in words that name no tool; how this repo's CLI carries them out lives here. Moved verbatim from CONVENTIONS.md §5 by #777 — only links were retargeted; each section keeps its heading there. Frozen with the rest of §5 ([ADR 604](../../docs/adr/604-scope-freeze.md)). What lives in this directory, and why: [README](README.md).

## Scheduled drivers — provenance and autonomy meet a caller that is not a person

The rule: [CONVENTIONS.md, *Scheduled drivers — provenance and autonomy meet a caller that is not a person*](../../CONVENTIONS.md#scheduled-drivers--provenance-and-autonomy-meet-a-caller-that-is-not-a-person).

A **scheduled driver** — a per-repo autopilot waking on a cadence, shipping finished
branches, triaging the backlog, starting sessions for ready groups — breaks the
assumption that the caller is a person or an agent a person is watching. Nothing above
stops applying; this is what a scheduler must additionally honour.

**It inherits the provenance gate, re-applied on every tick, not filtered once:**

- `agent-filed` issues are excluded from what a scheduler starts, every run.
- `epic`-labelled issues are excluded.
- `needs-decision` issues are excluded — no human has answered the blocking question — even
  if the work item itself is human-filed,
  unblocked, and a genuine leaf task.
- **The only admission is a human act recording the decision** (`colab decision --record`,
  above) — a scheduler may never infer an answer from content, age, or repeat proposal,
  and never treats the label's mere absence as an answer: it checks for
  `decision-recorded` or the live comment marker. The converse
  holds too: `needs-decision` *beside* `decision-recorded` is not an admission. It is
  resolved by the pair rule in *Decision gate* (above), and anything but a proven
  interrupted write stays excluded.
- An `agent-filed` issue whose `Ask:` reads `ruling` or `permission` is excluded, for the
  same reason `needs-decision` is.

**A scheduler starts work only by spawning ordinary sessions** (`code-triage` →
`code-start` → work → `code-wrap` → where granted, `code-ship`) — it may not claim,
label, comment, or merge directly.

**[Hard — gate: colab ship refuses]** **It may complete a trunk merge only where the repo has granted `autonomy: auto-trunk`
— or where `colab ship` itself measures the change as
[docs-only](../../CONVENTIONS.md#autonomy--the-docs-only-exception-345) — and only through `colab ship`**, subject to the identical gates as any other caller (CI
green, a proven cure, or a valid CI grant, no new migrations or a valid migration grant
of a role the repo accepts ([*Migration exemption*](../../CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402)),
no hand-merge conflict, no `--force`). Without a proven cure or the grant, `ship`
refuses and a human runs Phase B.

**[Hard — gate: colab ci-grant refuses]** **A genuinely red trunk with no proven cure and no valid CI grant is human-gated, not
self-clearing** — a scheduler must not queue and wait on it; it parks, states it once,
and stops. A scheduler never mints a ci-grant itself either way — only the cure rule's
mechanical door is available to it unattended, exactly as it is to any other caller. On a
repo declaring `ci-grant: reviewer`, a coordinator session that has reviewed the cure may
mint a `ci-reviewer` grant ([*Red-trunk exemption*](../../CONVENTIONS.md#red-trunk-exemption--the-one-shot-door-through-trunk-ci-green-105),
#504); the scheduler only reads it, through `colab ship`, like any other grant.

**[Hard — gate: colab refuses any tag or promotion outside the release routes]** **Never promotes, on any repo, on any tier — except the release workflow, through `colab
promote --auto`, on a repo declaring `deploy: tag` and `promotion: main-loop` (#440)** — **and
never tags by any path but the release workflow's two commands.** A **release workflow**
(#420) is the one scheduled caller that may tag: it may run `colab release cut --auto` and
`colab release finalize --auto`, unattended, because both **refuse on any failed
condition** — the route ([§6, *Release routes*](../../CONVENTIONS.md#6-releases)) is the permission, each
command measures it on the exact commit, and a refusal is the run's whole output, never a
reason to retry around it. Nothing else a scheduler runs tags: not the driver directly,
not `colab ship`, not a hand-typed `git tag`. **It may never finalize a tag on a
`deploy-tag` route** — where the tag deploys production, the final is the one human click
the routes keep, and `finalize --auto` stops at *candidate ready* there by construction —
**unless the operator granted that repo an automatic final** ([§6, *An operator-granted
automatic final*](../../CONVENTIONS.md#6-releases), #441): a recorded human ruling, re-read on every run, which
adds conditions (no ungranted migration) and is revoked the moment it is reopened. On a repo
the operator moved to route `deploy-tag-fast` under the same kind of grant (#446),
`cut --auto` itself tags the final on a green head and the same run deploys it ([§6, *A final
on every green head*](../../CONVENTIONS.md#6-releases)).
A candidate a human has put `release-hold` on is held for the workflow exactly as it is for
a person.
The handbook ships one to copy, [`templates/release-auto.yml`](../../templates/release-auto.yml)
(#425): cut on a green CI run on `main`, finalize daily, and **publish in the same run**; an hourly
run re-tries only a refused cut, once the fetched colab CLI has moved (#547). On route
`deploy-tag-fast` a head held by the final spacing is waited for by a run the workflow starts
itself, never by a schedule ([releases](releases.md), #849). It reads and creates
tags and writes no commit. The same file fits `trunk: main` and `trunk: dev` + `deploy: tag` (#429):
on the latter `main` moves only when trunk is promoted, so the promotion's green CI run is the
trigger, and the CLI cuts only when `main`'s head is a promotion of trunk.

**On a private repo the release workflow runs on the repo's own runners (#453).** Its
jobs run on the self-hosted label the repo's CI already uses; `ubuntu-latest` is right
only on a public repo. The npm publish job is the one exception, hosted
everywhere because npm trusted publishing requires it, and it only ever runs on a public
repo (below). The label is a literal edit point in the template, not an expression keyed
on visibility. The audit flags a private repo whose release
workflow still runs a hosted job and names the label its other workflows use (advisory;
unreadable visibility reports nothing).

**Who promotes is `promotion:`, and the release workflow honours it (#440).** Where a
`deploy: tag` repo declares `promotion: main-loop`, the workflow's daily run first runs
`colab promote --auto`: when trunk's head CI is green and trunk is ahead of `main`, it
merges trunk into `main` (`--no-ff`) and pushes, then dispatches CI on `main`, and that run's green completion cuts the candidate as it would for a human
promotion. So a candidate needs no human; the final tag, which deploys, still does.
Everywhere else `--auto` is a recorded no-op — `promotion: human` or absent, `deploy:
push-main` (the promotion *is* the deploy), `manual` (it signals a human deploy),
`none`, and `trunk: main` (nothing to promote). `COLAB_HUMAN` changes nothing in either
direction.

Why, with the measurements: [ADR 440](../../docs/adr/440-scheduled-drivers-rationale.md).

**[Hard — gate: colab refuses to move an owner's branch]** **Never acts on an owner's branch.** On a repo declaring `owner:` (a repo the fleet does
not own, #394), a scheduler may run `colab deliver --dry` and report its state, and nothing
more: opening or editing the delivery PR needs a human, and no colab command moves the
owner's branch at all ([§9, *Working in a repo you don't own*](../../CONVENTIONS.md#working-in-a-repo-you-dont-own)).
An open delivery PR reads as **waiting on the owner** — human-gated, stated once, never
re-announced — not as work waiting to ship.

A scheduler must tell a **self-clearing** blocker (temporarily red CI, a billing outage,
a regenerable merge conflict) apart from a **human-gated** one (no `auto-trunk` grant, an
unresolved new migration, an `agent-filed` label still on, a claim held by someone else).
For a human-gated blocker it states it once and parks — never re-announcing the same
unmet gate every cycle. A migration grant is the one human-gated blocker a driver may
watch for clearing without a person acting again mid-cycle — whichever role it carries,
the grant itself is still only ever minted by a human (`COLAB_HUMAN=1`), and a reviewer
grant clears the gate only where the repo's policy accepts that role.
