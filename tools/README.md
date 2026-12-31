# colab

A tiny, portable CLI that lets **parallel coding sessions and agents on one machine** avoid
collisions. Three independent capabilities, each usable on its own:

1. **Issue claims** — so two sessions, on one machine or several, don't grab the same issue. The
   claim's record is its **branch on the git remote** — at cut, the claim lock `refs/heads/claim/<N>`,
   one per issue, whose `[skip ci]` commit starts no CI run (#550, #741) — refused against from any machine (#325); also written to local state (fast) and mirrored to GitHub for people
   (`gh issue edit --add-assignee @me --add-label in-progress`).
2. **Ports** — every dev server gets a unique port; a project's reserved trunk port is never handed
   to a worktree, even while that trunk server is down.
3. **Worktrees** — *optional* git worktrees, with machine-specific setup delegated to repo hooks.

Plain Node, **zero npm dependencies**. It shells out to `git` and `gh`. If `gh` is missing, claims
still stand and their tracker half is marked pending; a repo with **no remote at all** claims on
this machine alone and says so. The one hard stop is a remote that exists but cannot be read — a
claim then fails closed, because it could not be checked against another machine's (#325).

This generalizes three machine-specific scripts (`issues.active`, `ports.reserved`,
`worktree-new.sh`) so anyone, on any machine, in any repo, across any GitHub owner, can use them.

**What the CLI enforces, and how**, for the rules `CONVENTIONS.md` states in tool-free words, lives
in [`docs/`](docs/README.md) beside this file — today the CI gate, the red-trunk doors and the CI
lanes (#635).

## Install

```sh
# symlink the entry point onto your PATH
ln -s /absolute/path/to/tools/colab ~/.local/bin/colab   # or /usr/local/bin
colab --help
```

Node >= 18. No build step, no `npm install`.

`../install.sh --tools` does this and one more thing: it also writes a **frozen copy** of the CLI
(`colab` + `lib/`) to `~/.colab/bin/`, stamped `# colab-handbook: colab-bin @ <version>`. The two
installs differ on purpose. A symlink resolves through the handbook's **working tree**, so it
follows whatever branch is checked out there — right for a human session, wrong for anything that
outlives one: an always-on service would change behaviour because of an unrelated checkout, keep
running, and report nothing. **Always-on services (launch agents, daemons, headless runners) call
`~/.colab/bin/colab`.** Re-freezing is deliberate — re-run `install.sh`; `colab update` reports the
copy when the CLI has moved on since its stamp, and `colab --version` names which install answered.
`../install.sh --check` goes one step further and names the commands an old frozen copy does not
dispatch (logic: `lib/install-check.js`). The copy carries no `templates/`, so `colab template`
refuses there, as `colab update` does.

**`install.sh` is a release artifact.** A new top-level command either gets a line in its "next"
block or an entry, with the reason, in `NOT_IN_NEXT` in `lib/install-sh.test.js` — the test fails
until one of the two lands. Anything `freeze_cli` copies must also be in `stamp.js`
`FROZEN_SOURCES`, or a change to it never marks a frozen copy behind; the same test holds the
two lists together.

## Quick start

```sh
# tell colab which repos to aggregate reserved ports from (once per machine)
colab config add-repo /path/to/repoA
colab config add-repo /path/to/repoB

# claim a group of related issues onto one worktree/branch
colab claim 115 114 113 --worktree import-fixes-115-114-113 --branch fix/import-fixes-115-114-113

# or let `worktree new` do it all: create the worktree, allocate ports, claim the group
colab worktree new fix/import-fixes-115-114-113 --issues 115,114,113 --ports 1

# cut from a long-lived line instead of trunk (only one declared in project.yml `integration:`);
# the base is recorded, and `colab ship` merges back into IT, never into trunk
colab worktree new feat/checkout-rewrite-42 --issues 42 --base v2

# has this work already landed on its base? (correct across squash merges — "commits ahead" is not)
colab landed --all

# who else is holding this file — fetches, then filters the raw git-log sweep through `landed`
# (refuses to answer "clean ground" if it could not fetch: an empty result off stale refs is wrong)
colab holders CONVENTIONS.md

# finish issues one at a time; siblings and the worktree survive
colab release 114

# tear the whole group down (releases all its claims, frees its ports)
colab worktree rm import-fixes-115-114-113

# heal drift (dead worktrees, orphan/stale claims, orphan ports)
colab doctor            # report
colab doctor --prune    # apply
```

Every command has real `--help`. Exit code is `0` on success, non-zero on failure, so scripts can
branch on it.

## Concepts

- **A worktree owns its ports.** Claims reference a worktree *by name*; they don't carry ports.
  This is why a group of issues shares one set of ports instead of duplicating them.
- **Claims are many-to-one with worktrees.** Multiple issues can be worked on one branch/worktree.
  Releasing one issue leaves the rest (and the worktree) alive. Removing the worktree releases the
  whole group.
- **Claiming and ports work without a worktree.** `colab claim 42 --session <id>` (a trunk
  claim — `--session` mandatory here since #242, see *Place-claims*) and `colab port alloc`
  are standalone.
- **A trunk claim's checkout hold ends with the last claim holding it (#305).** The no-worktree
  shape takes a place-claim on the checkout at `claim` time, and `colab release` gives it back —
  but a place-claim covers the *checkout*, not one issue, so `claim 1480 1481` mints two claims
  and ONE hold, and only the second `release` frees it. Ownership is proved from the claim
  record's own `session` (written by the same `claim` invocation that wrote the hold), never from
  an ambient `--session`: `colab release` has no such flag, so a stale claim swept long after a
  LATER session re-took the checkout correctly touches nothing. A failed GitHub write keeps the
  claim (`releasePending`) and therefore keeps the hold with it. **#312 brought the other three
  claim-deletion sites to the same rule** — the tie-break loser inside `colab claim`, `claims
  --sync --prune`, and `doctor`'s stale worktree-less-claim prune; the remaining sites are
  worktree-keyed and never took a checkout hold at all, and each says so at the site.
- **`--session` takes a URL or any stable id — but a session NAME in that slot is warned about
  (#306).** Nothing rejects a non-URL value (`requirePlaceIdentity` promises
  `<url-or-any-stable-id>`), but a value that looks like neither a URL nor a `session_…` id draws
  a warning at write time, because `place release`'s self-check is exact equality: a name recorded
  there means presenting your real URL later fails your own ownership check. See
  `docs/adr/306-session-identity-fixed-at-write-time-not-name-matched-at-release.md`. The warning
  still stands, but it is no longer the only backstop: #317's anchor proof recognises such a hold as
  the caller's own regardless of what string is on file.
- **"No branch" is `null`, and never the word `trunk`.** A claim held on the trunk checkout has no
  branch, and `trunk` is a *role* — the branch this repo merges into, `main` or `dev`. Recording the
  role word as though it were a name is refused on write (`colab claim --branch trunk` exits 1, and
  so does `colab worktree new trunk`), because everything downstream resolves that field as a ref:
  `landed` answered `unknown` on it, and `ship` — which matches claims to a branch **by name** —
  found none and merged with no `Closes #N`. See *Records that cannot be acted on*.
- **A worktree owns its base, and the base is the merge target.** It is trunk unless
  `--base <line>` named a branch the repo declared in `project.yml` `integration:`. `ship`
  merges into the recorded base rather than resolving trunk afresh — base and target are one
  decision, because a branch cut from a long-lived line and merged into trunk would carry the
  whole line in with it inside a single squash commit. Shipping a declared line itself into
  trunk is refused in every configuration, `autonomy: auto-trunk` included.

### Which remote (#301)

colab never assumes the remote is called `origin`. One resolver (`lib/git.js` `remoteInfo`)
picks it per repo, and every fetch, push, `ls-remote` and remote-tracking ref goes through it.
The first rule that matches wins:

1. `git config colab.remote <name>`, the explicit per-clone override. It wins even over
   `origin`. If it names a remote that does not exist, colab refuses.
2. A remote named `origin`. Every repo that has one behaves exactly as before.
3. `remote.pushDefault`, if it names an existing remote.
4. The only remote, when there is exactly one.
5. No remote at all: local-only. Commands keep their existing "no remote" behavior.

Anything else (several remotes, none of them `origin`, no `pushDefault`) is refused. The
message names the remotes and the fix, `git config colab.remote <name>`; colab never guesses.
`pushDefault` ranks below `origin` on purpose. It is a push-only setting used in fork setups,
and ranking it higher would silently move where trunk is fetched from in a repo that works
today. Fleet-wide commands (`doctor --sync`, `release status`) skip an ambiguous repo with
that message instead of aborting.

Elsewhere in this document, `origin` means "the repo's resolved remote". Every `gh` call colab
makes is pinned to that remote's GitHub repo through `GH_REPO` (#658), so a fork checkout with an
`upstream` remote reads its own issues and CI whatever `gh repo set-default` says. The pin reads the
configured url (`url.<x>.insteadOf` does not move it) and applies only to `github.com` or the host
`GH_HOST` names; a call that passes `--repo`, or an environment that already sets `GH_REPO`, keeps
its explicit choice.

## Claim lifecycle (enforced)

Claims are **enforced, not advisory**. `colab claim` and `colab worktree new --issues` go through
three gates; `colab release` and `colab worktree rm` close the loop.

### 1. Refusal — check-then-refuse, three layers

Before a claim is written, colab checks three layers and **refuses with exit 1** if any says the
issue is taken:

- **Remote** (#325, first): `git ls-remote <remote> 'refs/heads/*' 'refs/claims/*'` — asked of the
  remote directly, so a clone that never fetched sees what a fresh one would. A claim lock
  `refs/heads/claim/<N>` (#741) that is not this machine's refuses `#N` (whose it is:
  `tools/docs/claims.md`). A branch (or legacy claim ref `refs/claims/<b>`, #550) whose trailing number run
  (`CONVENTIONS.md` §4) carries the issue, and that no worktree/claim record in *this machine's*
  state names, is another machine's claim → refuse, naming `<remote>/<branch> @ sha` and the
  commands to continue it. **Remote unreachable → refused** (no local-only fallback, no `--force`).
  A repo with no remote at all skips this layer and says so. `colab worktree new --issues` and
  `colab claim` take the **claim lock** `refs/heads/claim/<N>` for every issue in one atomic push
  (`--force-with-lease=refs/heads/claim/<N>:`, create-only), not the branch — a branch push re-runs
  CI on trunk's own commit (#550), the lock commit says `[skip ci]` (#741); the branch follows at
  code-wrap's push. A lost or failed push removes the worktree + branch again and takes nothing.
  `colab worktree rm` and `colab release` delete the lock while it is still theirs, and `worktree rm`
  still deletes a legacy `refs/claims/<b>` (absent is fine).
- **Local** (always): if the issue already has a live claim in `state.json` attached to a
  *different* worktree (or a trunk claim vs. a worktree claim), refuse and print the holder —
  worktree, branch, host, and the date since. Re-claiming onto the **same** worktree is idempotent
  and succeeds silently-OK (so re-running a command is safe).
- **GitHub** (when `gh` is authed and the repo has an `origin`): `gh issue view <n> --json
  assignees,labels,comments`. A genuinely simultaneous pair of full claims is the *tie-break*'s
  job (§3), not this gate's.
  - **Assignee set** does not include your `gh api user` login, label present → refuse, naming the
    assignee.
  - **Half-claim** (#323, `CONVENTIONS.md` §5): a claim is the assignee *and* the label, so either
    half alone is a broken claim, not a free issue → refuse, naming the half present and the repair.
    Someone else's assignee with no label refuses; a label with nobody assigned refuses unless a
    live `🔒 Claimed` comment of *yours* shows it is your own interrupted claim. Your own assignee
    with no label is not a conflict — claiming completes it.
  - **Co-tenant** (#267, only checked when `claimIdentity` includes `session` — see *Identity
    granularity* below): the assignee set is keyed by GitHub login, so it cannot distinguish two of
    *your own* sessions on one machine. If a **live** `🔒 Claimed` comment exists from a *different*
    session under your own login+host, refuse and name it — `#N GitHub: live claim comment by
    <identity> (same account, different session)`.
  - **Another machine** (#325, always on): the assignee set is keyed by login, so it cannot say
    *which machine* holds the issue. A live `🔒 Claimed` comment under your own login from a
    different machine (canonical id, #327 — below) refuses: `#N GitHub: live claim comment from
    another machine (host …) — same account`.
  A failed/blank read is *skipped*, never treated as "free" (same rationale as `claims --sync` being
  add-only). If `gh` is unavailable this layer is skipped and the claim's tracker half is marked
  **pending** (`trackerPending`, ⚠ in `colab claims`): the claim stands on the remote and locally,
  and re-running the same claim once `gh` works posts the assign/label, comment and tie-break.

**One machine, one holder — whatever its hostname (#327).** Every claim and worktree record carries
`machine`, the canonical id from `lib/machine.js` (hardware-bound, drift-proof), beside the raw
`host` kept for display. Every comparison — the same-host upgrade, the co-tenant and other-machine
checks, the tie-break — goes through `claim-identity.js` `sameHost`: machine ids when both sides
have one, else the canonical hostname (`box.local` = `Box.` = `box.lan`). Legacy records without
`machine` are canonicalised on read, no migration. `colab doctor` lists records whose host no longer
matches this machine: *renamed* (same id) or *unproven* (no id / a different one — a pre-#327 rename,
or a file-synced `~/.colab`). Report-only.

**Planner claims (#326).** `colab claim N --session intent:<id>` holds an issue *before* the session
that will work it exists — an autopilot on each machine claims, then spawns. It takes no worktree
and no checkout place-claim, and needs `gh` (the tracker is its only cross-machine record — there is
no branch yet). The spawned session's `colab claim N --worktree …` or `colab worktree new --issues N`
from the **same machine** upgrades the record in place (one claim, real session + worktree; the
tracker's assignee, label and comment are not re-posted). `colab claims` shows it as
`intent:<id> (planner)`. One still carrying its intent id past `plannerClaimTTLMinutes` (default 30)
is a spawn that never claimed: `colab doctor` flags it; `doctor --prune --sync` releases its tracker
half and removes it (plain `--prune` keeps it — doctor only touches the tracker under `--sync`, and
deleting the local record alone would strand the half other machines see).

`--force` overrides **every** layer except an unreachable remote and prints exactly what it takes over
(`--force: taking over #7 from worktree "A" …`) — a takeover is always visible, never silent. Every
refusal ends by reminding you that stale claims from dead worktrees are freed by
`colab doctor --prune`, so a crashed session can never block an issue forever.

### 2. Claim comment — metadata on the Issue

On each successful claim (when `gh` is usable) colab posts **one** comment, in this **exact,
stable, machine-greppable** format (the refusal path and future dashboards parse it — do not reword):

```
🔒 Claimed — worktree `<name|->` · branch `<branch|->` · host `<hostname|h:<12 hex>>` · <ISO timestamp>[ · machine `m:<12 hex>`][ · session …]
```

**`host` names the machine only where the destination may (#369).** The same rule #367 applies to
a squash's `Machine:` trailer (`tools/lib/machine-trailer.js` `mayNameHost`): a forge that reads
PUBLIC, or `room: public`, gets the opaque token `h:` + sha256 of the canonical hostname (12 hex,
`tools/lib/machine.js` `hostToken`) in the same field instead of the name; a private forge — or an
unreadable one with `room: solo|team` — keeps the raw name; unreadable with no `room:` fails closed
to the token. The field keeps its place, so every older parser still reads the comment, and the
tie-break compares a token with a raw name by digesting the name (`sameHostName`). The token is
opaque, not secret: a hostname is guessable, and a guess can be confirmed against it. The same
value goes into every other comment colab posts with a `host` field — migration and CI grants and
their revokes (and the revoke hints printed when that post fails), decision records, dependency-edge
receipts — and a yield names its winner by the token too. `colab adopt` drops the host from the
provenance comments it commits into `.github/project.yml` under the same rule.

Both `worktree` and `branch` render as `-` when absent. `machine` (#327) is appended after the
timestamp — the four leading fields stay byte-stable for every older reader — and is a **digest**
(`m:` + sha256 of the canonical id, 12 hex): the raw id is a hardware serial, and the comment is
public on a public repo. It is omitted when no id resolved; a comment without it is compared by
canonical hostname. `branch` used to render the word `trunk`
for a claim that had none, which read as a branch name that never existed.

**A re-claim can never DOWNGRADE a known value (#264).** `branch`, `session` and `sessionName` are
**monotonic** for the same holder (same worktree): a `colab claim N --worktree w` run again with a
blank `--branch` keeps whatever branch that worktree's claim already recorded — it does not
overwrite it with `-`. This is what makes "claim before the branch is cut, then claim again once it
is" safe: the first call is idempotent-with-nothing-changed if genuinely nothing changed, but if it
*supplies new information* (a branch this worktree's claim did not have yet) it is a **correction**:
the local record is updated and **one fresh** `🔒 Claimed` comment is posted — printed as `#N
re-claimed — branch recorded: <branch> (was <old>)` — so any consumer reading the comment stream
(not just `state.json`) sees the fix too. A correction does **not** re-run the tie-break (§3);
acquisition was already settled at the first claim. A `--force` **takeover from a different holder**
never inherits the displaced holder's branch/session — the new record honestly reflects what the new
holder actually supplied, even if that means recording `-` (a trunk-checkout takeover that genuinely
has no branch yet is still an honest `-`, not a lie in either direction). See
`tools/lib/claim-identity.js` (`mergeClaimRecord`) for the exact rule.

On `release` / `worktree rm` it posts `✅ Released` — **unless the issue is already CLOSED**, in
which case it stays silent (a `Closes #N` merge already ended the story). Comments are
**best-effort**: a failed comment warns but never fails the claim itself.

**One door to the tracker (#500).** Every `gh` spawn colab makes goes through
`tools/lib/tracker-github.js` — the one implementation of the contract named in
`tools/lib/tracker.js` (`METHODS`, `forRepo`). The `gh*` helpers in `tools/lib/git.js` keep their
names and shapes and route through it; new GitHub calls belong on the adapter, never as a fresh
`spawnSync('gh', …)` (`tracker-github.test.js` fails on one). Methods are synchronous, bound to one
repo, and return failures as data — a list read's `data` is `null` for "could not read", never
"none".

**The contract as data (#501).** What an implementation must *do* is specified in
`tools/lib/tracker-scenarios.json`, which ships in the package: seed a tracker from a scenario's
`given`, run its `steps`, compare each return value to `expect` under the file's own `match` rules
(partial objects, length-exact arrays, `$re`, `$type`). Adapters cannot be shared across consumers
(this CLI is synchronous), so the scenarios are what is shared — a consumer runs the same file
against its own adapter, in any language. `tracker-contract.test.js` runs every scenario against two
implementations: `tracker-fake.js` (in memory, also `forRepo(repo, { kind: 'fake' })`, and usable as
a no-network tracker in a consumer's tests) and the GitHub adapter, its `gh` replies replayed from
`tracker-scenarios.github.json` (test-only, not shipped). The replay is strict — each spawn must be
the next recorded argv and every recorded reply must be used — so a new scenario needs both its
`expect`s and its transcript, and the test fails until it has them.

**GraphQL rate limit → REST fallback, and self-describing residue (#164).** Claim comments, ship
comments, and the release write (unassign + delabel) all go through `gh issue comment`/`gh issue
edit`, which is GraphQL under the hood — a **separate** hourly quota from REST. If GraphQL is
exhausted while REST still has budget, `ghIssueComment`/`ghIssueRelease` (`tools/lib/git.js`) retry
once over the REST equivalent (`gh api`) instead of failing outright. If the release write still
fails on **both** transports, `colab release` / `colab worktree rm` do **not** clear the local claim
record — it is kept marked `releasePending` with a `releaseNote` (retry hint), so `colab claims`
shows a `⚠` instead of the claim silently vanishing while GitHub still shows `in-progress`. Retry
with `colab release <N>`.

The one failure kept **out** of `releasePending` is the tracker saying it has **no such issue**
(#824). A `Could not resolve to an issue or pull request with the number of <N>` naming the issue
being released clears the local record instead — a retry against a number the tracker never had
can never succeed, so `colab release` reports it, drops the claim, and posts no `✅ Released`
comment. A resolve failure naming a *different* number, a missing repository, a bare `404`, and a
rate limit are all still pending as above.

**Release unassigns the claimer, not just `@me` (#363).** The release write reads who holds the
claim from the issue — the account behind the latest `labeled in-progress` event, via two REST
reads so a GraphQL-exhausted release can still make them — and unassigns it alongside the caller,
printing a line when that is a different login. A claim taken under one account and released
under another would otherwise lose its label and keep its assignee: a half-claim. Any other
assignee is left alone. The yield path passes `selfOnly`, because there the latest labeler is the
race's winner. A lookup that fails degrades to `@me` and warns that a half-claim may remain.

### 3. Tie-break — settling a true simultaneous race

GitHub has no atomic check-and-set on labels/assignees, so two sessions can both pass the refusal
gate in the same instant and both assign themselves. The claim comment is the substrate that breaks
the tie **deterministically**, so both racers independently reach the *same* verdict:

1. After posting our claim comment, re-read the issue's comments.
2. Compute the **live** claims: every `🔒 Claimed` comment not cancelled by a later release (#375):
   - a plain `✅ Released` cancels **every** earlier claim, **whoever** posted either — colab's
     release already clears the label and the claimer's assignee whatever account took it (#363),
     so the comment layer agrees with the label layer. Keyed on the release's author, a claim
     released under a second account stayed live in the comments forever and later "won" a race
     against a fresh claim on free work;
   - a yield, `✅ Released (yielded — earlier claim by <who> wins)`, cancels only its **own
     author's** earlier claims, and **never** the claim it names as the winner — a yield is one
     racer standing down, not a release of the issue.

   Each live claim carries `login`, `host`, `machine`, `session` (parsed from the comment body), and
   the comment's authoritative GitHub `createdAt`. The rule is a pure function of the comment list
   (`tools/lib/claim-comments.js`), so every reader of the same comments gets the same live set.
   The comment format itself — both markers and every field — is an encode/decode pair in
   `tools/lib/codec/claim.js`, pinned byte for byte by the golden samples in `codec/samples.json`.
3. Identify **ours** = the **earliest** live claim that is the *same claimant* as us (see *Identity
   granularity* below) — **earliest**, not latest: a same-holder correction comment (the previous
   section) must never restart our own priority and cost us a race our first comment had already won.
4. If any **other** live claim (not the same claimant) has an **earlier** `createdAt` than ours,
   by **no more than the race window** (`RACE_WINDOW_MS`, 10 minutes, #378), **we lost**.
   Exact-timestamp ties break on the identity string — the lexicographically smaller identity
   wins — so the verdict is fully deterministic even at equal timestamps. A live claim older than
   the window is not a race: it is one nobody released with a marker (abandoned, or released in
   prose only), and unbounded it won every later tie-break on the issue. A claim genuinely still
   held never gets this far — the refusal gate above refuses it first. The window reads comment
   timestamps only, so the verdict stays a pure function of the comment list.
5. On a loss we **yield automatically**: remove our local claim, post
   `✅ Released (yielded — earlier claim by <who> wins)`, and exit 1 telling the caller to pick
   another issue. We remove our GitHub `in-progress` label + `@me` assignee **only when the winner
   is a different GitHub user** — if the winner shares our login (another machine, or another
   session, of ours), the label/assignee is a single shared marker the winner still needs, so we
   leave it and let the comment layer record the handover. (This is a deliberate refinement of
   "remove our label only if we added them": on GitHub the label/assignee is keyed by login, not by
   host or session, so it cannot be split between two sessions of the same user.)

In `worktree new`, a lost issue is yielded the same way but the **worktree is kept** (its files may
already be set up) — reuse it for another issue or `colab worktree rm <name>`; the command exits 1.

#### Identity granularity — `claimIdentity` (#267)

"Same claimant" above is computed from a **configured** set of components, not a hardcoded
`login@host`:

- **`login,host`** (the default — unset behaves exactly as before this was configurable). Two
  sessions of your own account on one machine are **indistinguishable**: the tie-break's "never
  yield to ourselves" rule treats a co-tenant's live claim as our own, so neither racer can ever lose
  to the other. This was a measured near-miss, not a theoretical gap.
- **`login,host,session`** (opt-in: `colab config set claimIdentity login,host,session`) —
  distinguishes two sessions of one account on one host. **Only turn this on where `--session` /
  `COLAB_SESSION` is a STABLE id across a restart or resume of that session.** If it is not, a
  session's own earlier claim comment reads as a *different* claimant on resume and it will yield to
  itself — a property of how sessions are managed on your fleet, not of `colab`, hence a knob with a
  conservative default rather than always-on.
- **Degrade-on-missing**: `session` sharpens a comparison only when **both** sides being compared
  carry a non-empty one. A legacy comment with no session field (written before #242, or any
  comment where the session field is genuinely blank) still compares on `login,host` alone even with
  the fine setting active — otherwise turning the knob on would make every such comment from your
  own account read as a stranger, and any that is still live would instantly win every future race.
- A co-tenant yield's message is distinct and louder than an ordinary yield — it names both session
  ids, says which setting produced the verdict, and prints both undos (`colab claim N --force …`
  to take it back, `colab config set claimIdentity login,host` to stop distinguishing sessions) — a
  wrong self-yield here must be diagnosable in one screen.

See `tools/lib/claim-identity.js` for the implementation and `colab config -h` for the setting.

### 4. What `doctor` does NOT do

`colab doctor --prune` heals **machine-local** drift only (dead worktrees, orphan/stale claims,
orphan ports, and merged-worktree sweeps). It deliberately **never posts GitHub comments** and never
edits GitHub — a cleanup cron may be pruning another person's dead session on a shared machine, and
it must not speak on their behalf on the Issue. A stale GitHub `in-progress` label is instead healed
by the `claims --sync --prune` reconcile path (which acts on *your own* assigned issues).

It also **never kills a process.** `doctor` reports **ghost ports** — something is LISTENING on a
port inside the allocation window that the registry considers free — and stops at reporting, by the
same rule `worktree rm` follows: only a cwd inside a known worktree proves ownership, and a ghost
port by definition has no registry entry to prove anything. Killing by port would, in exactly the
case the check exists for (a stale registry), kill an unrelated process legitimately holding it. So
it joins the two books, names the disagreement, and leaves the verdict to you.

A long-running service that legitimately lives in the window (an emulator, a local database) is not
drift; declare it in `extraReserved` and it stops reporting *and* stops being allocatable. A ghost
whose `cwd` no longer exists is the real orphan — that one wants killing.

It also **never deletes a git ref**. `doctor` lists branches whose content is already in trunk —
`git branch --merged` cannot find them after a squash — and stops there, even under `--prune`,
printing the commands instead. Declared `integration:` lines are excluded from that list: a
long-lived line contains nothing new until work is merged into it, which is exactly when
suggesting its deletion would be most destructive. Every other prune touches only colab's own state file; deleting refs
across every repo a shared machine happens to know about is categorically different.

Because `ship` **keeps** branches by default, that list is the primary cleanup path and is *expected
to be non-empty*: one branch lands on it per shipped session. It therefore prints **after** the
health verdict and is **not** counted as drift — `All healthy — nothing to prune.` and a list of
shipped branches together is the normal steady state, not a contradiction. Work through it when
convenient.

Two exclusions, both deliberate. Branches checked out in a worktree are skipped: a live session's
branch is not spent, and a freshly-cut empty branch is "contained" by construction. And a branch
whose work trunk has since **rewritten** will *conflict* against trunk rather than match it, so it
is omitted rather than reported — being wrong in that direction would mean telling someone unmerged
work was finished. **The list is honest, not exhaustive**; a periodic human sweep is still worth
doing. Issue #17's own cleanup hit exactly this case.

The one command that does delete refs on a shared remote is `colab branches prune` (next section).

## Finished branches — `colab branches prune` (#848)

A remote branch is **finished** when every issue number at the end of its name was closed as
completed at least **the repo's wait** ago, the default branch has its work, and nobody holds it.

The wait, in days, at least 1: `--days`, else `branches: prune-after: <N>d` in `.github/project.yml`
([`project.schema.md`](../project.schema.md#branches--optional)), else 14. The key is read from the
remote's default branch, again for each group of 25; a value that cannot be read stops the run. The
output names the wait and where it came from. The rule, and what it cannot see, are in
[ADR 848](../docs/adr/848-delete-finished-branches.md).

```sh
colab branches prune                                  # dry run: every branch and why
colab branches prune --keep-file held.txt             # plus the branches other machines hold
colab branches prune --apply --backup ~/branch-backups
```

- **The dry run deletes nothing.** It fetches, then asks GitHub in batches: 100 issues per query,
  100 open pull requests or protected branches per page. Several hundred branches take under 20 calls.
- **Holders here** are read from every clone colab knows of this repository (`config.json` `repos`,
  `repos.txt`, its records, the current directory), stopped rebases and bisects included. The output
  names them; `colab register <path>` adds one. A known clone is another repository only when the two
  histories share no first commit. Anything that cannot be read stops the run.
- **`held.txt`** is one branch name per line. Only this machine's worktrees can be read, so collect
  the list on the others (`git worktree list --porcelain | sed -n 's#^branch refs/heads/##p'`). A line
  matching no remote branch is named in the output.
- **`--apply`** writes `<repo>-branches-<time>.refs.tsv` and `.bundle` into `--backup`, which must be
  outside every git checkout. The list names **every** remote branch (commit, name, keep or delete,
  `bundle` or `default`) after a first line naming the default branch's commit. The bundle holds them
  without the commits the default branch already holds: a branch wholly on it is in the list only, and
  when every branch is, there is no bundle. Both are read back. Then, 25 at a time: read everything
  again, delete with `--force-with-lease=<ref>:<backed-up sha>`, read the remote back. A moved,
  reopened, claimed or refused branch stays and is named. A default branch rewritten since the
  backup (it no longer contains the commit on the list's first line) stops the run there.
- **Restore one** in a full clone (not a shallow one) that contains the default-branch commit named in
  the list; the bundle alone is not enough. For a branch marked `bundle`:
  `git fetch <bundle> refs/heads/<branch> && git push origin <sha>:refs/heads/<branch>`. For one marked
  `default`: `git push origin <sha>:refs/heads/<branch>`. A backup written before #856 holds every
  branch in its bundle, so the first form restores any of them.
- **Forgejo** records no close reason, so it lists and deletes nothing.
- **Exit:** 0 for a completed dry run or every delete confirmed; 1 for a refusal, a failed forge
  read, or a branch pushed for deletion that is still there.

## Session identity (which conversation)

Every claim and worktree can record a **two-part session identity**:

| field | source (precedence) | typical value |
|---|---|---|
| `session` (id) | `--session <id>` **>** `COLAB_SESSION` env **>** absent | any stable id for the session — a URL (`https://…/session_…`), a uuid… |
| `sessionName` (label) | `--session-name <s>` **>** `COLAB_SESSION_NAME` env **>** absent | `colab-handbook`, `pilot-issue-30` |

Either, both, or neither may be set — never an error, **except at the two call sites that mint a
SHARED-checkout place-claim** (`colab claim` with no `--worktree`, and `colab solo`): there,
`session` is now mandatory (#242) — see *Place-claims* in CONVENTIONS.md for why a blank one can
never be recognized as its own later re-acquire.

- Both fields are stored on worktree **and** claim entries; a claim made via `worktree new --issues`
  **inherits both** from the worktree. Standalone `colab claim` reads the same flags/envs.
- **Display precedence** (tables, refusal / takeover / tie-break / doctor holder lines): the friendly
  `sessionName` wins; else the URL compacted to its `session_…` tail; else `-`. `--json` always
  carries **both** fields raw.
- In the `worktrees` / `claims` tables a name with **no URL** behind it is suffixed `(!)`, with a
  legend under the table. Without that marker a half-identity row renders identically to a fully
  identified one — which is exactly how the state went unnoticed.
- **GitHub comments** (`🔒 Claimed`, `🚢 Shipped`) render the session tail by shape:
  - both → a markdown link ` · session [<name>](<url>)`
  - URL only → ` · session <url>` (the original form)
  - name only → ` · session <name>`
  - neither → **nothing** — the comment stays **byte-identical** to the no-identity format (parsers
    depend on this).
- The comment **parser** (tie-break / `liveClaimComments`) decodes all three shapes **plus** the
  legacy plain-URL form written before `sessionName` existed, so old comments keep parsing; the
  tie-break yield message shows the friendly form.

Why: `host` says which *machine* holds a claim; the session says which *conversation* — and a short
`sessionName` makes a table row readable at a glance while the URL stays one click away. When a claim
looks stale, that's the difference between "which laptop is this?" and jumping straight to the chat.

### The two fields are not equivalent

`sessionName` is **display text**. `session` is **the only join key**: a consumer resolves a worktree
to a live session through `worktree.session` → its `session_…` tail → the session. The name
participates in no join at all. So the failure is asymmetric:

| state | consequence |
|---|---|
| URL, no name | **cosmetic** — renders as `session_01Lz5rfq…`: ugly, still reachable |
| name, no URL | **structural** — reads as owned, traces to nobody. Worse than anonymous |
| neither | honestly anonymous |

Therefore `claim` and `worktree new` **warn** (never fail — some agents genuinely have no URL) when a
`sessionName` resolves non-empty while `session` resolves empty. The gap used to be silent at exactly
the moment it was cheapest to close.

**Identity is never inferred from the name.** A consumer tried by-name matching and reverted it: a
worktree named `console-views-30-31-32` sat beside a live session with a nearly identical name and
*was not it*. Absent identity renders as "unknown", never as a guess.

### Repairing an existing worktree — `worktree tag`

```sh
colab worktree tag import-fixes-115-114-113 --session "<any stable session id>"
colab worktree tag import-fixes-115-114-113 --session "<url>" --session-name "import-fixes"
```

- Writes the worktree record **and every claim attached to it**. Claims carry their own copies of
  both fields, and claims are what `colab doctor` reports on — a worktree-only repair would leave
  doctor still printing anonymous rows, looking like the fix failed. One command, both records.
- Only the fields you pass are overwritten; the other is left as-is.
- **No env fallback** (unlike `claim` / `worktree new`): a repair writes exactly what you type.
  Inheriting `COLAB_SESSION_NAME` from a shell that never had `COLAB_SESSION` is how the
  half-identity gets created in the first place.
- Already-posted `🔒 Claimed` comments are **not** rewritten — a comment is dated history, not
  current state. `~/.colab/state.json` is what tables and `doctor` read.

**Agents: pass `--session` / `--session-name` as flags, not exports.** Shell state does not persist
between tool calls, so an `export` made once evaporates before the later `worktree new` runs — which
silently produces the anonymous rows the export was meant to prevent. The env route is for a human
with a persistent shell.

## Worktree lifecycle (`status`)

A worktree entry carries a `status`, backfilled-on-read (older/absent → `running`):

```
  running ───────────────► merged ───────────────► (killed)
  created by              branch landed on trunk    teardown removes the
  worktree new / claim    AND no live claims        entry entirely — no
                          · ship sets it after B1   "killed" status is stored
                          · doctor auto-detects      (worktree rm, or doctor
                            & records on --prune       --prune sweeping a merged one)
```

- **running → merged** has two writers: (1) `colab ship` sets it right after B1 lands the squash on
  the target (so a `--keep-worktree` entry survives as `merged`); (2) `colab doctor` auto-detects — for
  a `running` worktree with **no live claims** whose branch has **landed on its base**, it records the
  flip on `--prune`. That question is one shared rule (`lib/landed.js`, also behind `colab landed`):
  merging the branch into its base yields the base's exact tree. It is correct for **squash merges** —
  an ancestry/rev-list test would miss every one of them — and stays correct when the base has moved
  on since. It is asked against the worktree's **recorded base**, so a session on a declared line is
  not judged against trunk. When it cannot tell — a base that rewrote the branch's work leaves a
  conflict and no content answer — the verdict is `unknown` and the worktree stays `running`.
- **Any live claim keeps a worktree `running`**, even if the current branch is already contained — a
  group with an unfinished sibling is not done.
- **merged → killed**: `colab doctor --prune` now **sweeps** merged worktrees still on disk (full
  teardown: pre-remove hook → `git worktree remove` → free ports → drop the entry, all local-only). It
  **refuses** a merged worktree holding uncommitted work — **tracked** changes or **untracked**,
  non-ignored files (reports it instead; this is the unattended path, so the untracked half matters
  more here than in `worktree rm` — nobody is watching a `--prune` sweep decide), and **also
  refuses** — leaving the entry in place — one whose directory removal failed or timed out, reporting
  it separately rather than dropping the entry while a husk (or a still-live directory) sits on disk
  with nothing left pointing at it (#62). `running` worktrees are **never** swept. Teardown removes the
  entry outright — "killed" is the absence of a record, not a stored status (per Boss: no need to save
  it). That absence is exactly what the
  optional local journal recovers, without adding a status to the schema: teardown emits a
  `worktree.removed` line carrying `livedMs` and the last `status`, so how long the worktree lived
  and whether it ever reached `merged` survive the record that is being deleted.

## Readiness (`lib/readiness.js`) — a pure classifier, plus one command that owns the marker

"Can this issue start right now?" has three answers, not two — `blocked`, `ready-with-a-note`,
`ready` — because an open blocker whose code is already written and pushed is not blocking in
practice; only the human merge gate stands between it and trunk. `CONVENTIONS.md` [§5](../CONVENTIONS.md#readiness--open-and-unclaimed-is-not-enough) (*Readiness*)
is the rule; `lib/readiness.js` is the executable form of it, and `code-triage` §5.1 is the manual
procedure that reaches the same verdicts by hand.

It is **pure** — blocker facts in, verdict out, no git and no network — so a consumer computing
"startable now" (a dashboard, a vendored copy) can feed it facts it gathered its own way. It takes
the "written but unmerged?" half from `lib/landed.js` rather than counting commits a second time,
and it fails toward `blocked` in the same way `landed` fails toward `cargo`: neither will give the
optimistic answer from facts it could not measure. The **classifier** deliberately has no command —
computing the verdict needs facts gathered by `gh` reads this CLI does not otherwise make. But the
one input a human supplies, the `deps-checked` marker meaning "I reviewed the dependencies", **is**
now owned by a command: `colab readiness <N>` (and `--clear`). Owning the write in colab makes it
journaled like every other action, gives the label name a single source (`lib/labels.js`, shared
with the audit), and is the site the observer event will emit from once its kind is agreed with the
receiver. The marker lives on GitHub, so the command refuses when `gh` is unusable rather than write
a mark no other machine can see; there is no local-only fallback.

Evidence is a **pushed branch with real commits**. An active session on the blocker is not evidence
(intent, not code — one measured session was already dead ten minutes in, having never claimed its
issue), nor is an unpushed branch, nor an empty one.

## Hold wakes (`lib/wake.js`) — the closed `wake:` vocabulary, parsed and evaluated (#382)

A hold's `Hold: … — wake: …` line (`CONVENTIONS.md` §5, *Holds*) names what ends it, from a closed
vocabulary: `review-by:<date>` · `#N` · `ruling` · `issueClosed:<n|owner/repo#n>` ·
`branchLanded:<ref>` · `trunkAt:<sha>` · `labelPresent:<label>` · `after:<date>`. `lib/wake.js`
parses a `wake:` value (commas AND several conditions; one piece outside the vocabulary refuses the
whole value) and evaluates it against facts a caller gathered — `true` met, `false` not yet, `null`
unmeasured, never guessed. The parsers, and the `Hold:` / `Because:` line pair itself
(`encodeHold` / `decodeHold`), live in `lib/codec/hold.js` (#498); `lib/wake.js` re-exports them
and keeps the evaluation. It is **pure**, like `readiness.js`, and has no command: `code-triage`
§2 is the manual procedure that reaches the same verdicts. The checkable names are spelled exactly
as the one adopting scheduler that evaluates wakes spells them; `lib/wake.test.js` pins the list, so
a second spelling fails CI rather than drifting. `lib/disposition.js` reads it too: a `hold` whose
wake is a vocabulary `wake:` is a hold, and prose is not.

The line may also declare `shape: ask|task|wait` between `owner:` and `wake:` (#569) — what the
owner is asked for. `decodeHold` returns `shape` only when the line carries one; `holdShape(decoded)`
returns the declared shape when it is one of the three, else the inference that predates the field
(`ruling` in the wake → `ask`, otherwise `wait`), with `declared` and `invalid` saying which. A
reader built before the field still parses the line: its lazy owner match absorbs the field and
its wake stays whole — `codec.test.js` pins that against the old pattern.

## Tracker codec (`lib/codec/`) — every marker as an encode/decode pair (#497, #498, #499)

Everything this toolkit writes to a tracker with a meaning is encoded and decoded in one place,
pure and synchronous (no I/O, no clock), so a downstream tool can consume it from the published
package instead of keeping a hand copy. `codec/index.js` exports each half by name and flat:

| Half | Wire format | Old module (re-exports, names unchanged) |
|---|---|---|
| `labels` | the convention label vocabulary | `lib/labels.js` |
| `claim` | `🔒 Claimed` / `✅ Released` comments | `lib/claim-comments.js` |
| `grants` | `🛢`/`🚫` migration grant + revoke, `🔎` reviewer grant + record, `🚨`/`🧯` red-trunk CI grant + revoke | `lib/migration-grant.js`, `lib/ci-grant.js` |
| `decision` | `⚖ Decision recorded` / `↩ Decision reopened`, the options block, `Mockup:` lines | `lib/decision-record.js` |
| `hold` | `Hold:` / `Because:` lines and the `wake:` vocabulary's parsers | `lib/wake.js` |
| `release` | `colab:release` tracking marker, `colab:release-event` markers, the "released in" comment | `lib/release-finalize.js` |
| `markers` | parent and close-reason markers, for trackers with no native field for either | — (no writer yet) |

`codec/samples.json` is the language-neutral spec: real, scrubbed tracker strings (synthetic ones say
so in a `note`), each of which must satisfy `decode(wire)` = `decoded` and `encode(decoded)` = `wire`
byte for byte — an older CLI on another machine reads what a newer one writes. Comment markers keep
their trailing sentence as `tail` (`null` = the canonical text), so a hand-edited comment still
round-trips. Judging a marker — which grants are live, whose comment is trusted, whether a hold's
wake has fired — stays in the old module, never in the codec.

The `markers` half (#499) is designed from documented tracker capabilities: a parent is written into
the child's body as `<!-- colab:parent issue=<ref> -->` plus a visible `Parent: <ref>` line (in case
a tracker strips comments); a close reason as `<!-- colab:close-reason reason=completed|not-planned -->`
plus `Close reason: …`, read for closed items only. A parent is **never** a dependency edge — an edge
pointing at an epic is forbidden (`CONVENTIONS.md` §5, *Epics*).

## Dependency edges (`lib/blocked-by.js`) — the `blocked_by` write, owned (#251)

The `blocked_by` dependency edge was the one write in `CONVENTIONS.md` [§5](../CONVENTIONS.md#readiness--open-and-unclaimed-is-not-enough)
(*Readiness*) still hand-rolled `gh api`, and the one with two independent SILENT-failure modes
measured live on this repo: (1) the REST endpoint's payload is a global **database** id, not the
issue number a human types, so an empty variable or the issue number pasted where the id goes is
still a valid integer — the POST returns 200 and attaches whichever issue holds that id *anywhere*
on GitHub; (2) `blockedBy` is a **connection object** (`{nodes, totalCount}`), not an array —
`| length` reads `2` for an issue with zero blockers, so a hand-written guard can conclude
"already there" forever and never write the edge (#250).

`colab blocked <blocked> --by <blocker>` (and `--clear --reason "<why>" [--force]`) owns this write
the same way `colab readiness` owns `deps-checked`: it takes issue **numbers only** and resolves the
database id itself, reads the current edges before writing (idempotent — an already-present add or
an already-absent clear is a no-op), writes, and reads back to CONFIRM the edge names the intended
blocker before printing success — a read-back showing a *different* edge than the one just POSTed is
reported as a wrong-blocker error with the exact `gh api -X DELETE` remediation, never auto-"fixed".
`--clear` requires a `--reason` (colab cannot verify intent, so it records yours as a receipt comment
instead) and refuses a **closed** blocker by default — closing is not proof the edge is false, and
`--force` releases only that one guard. Cross-repo edges are refused structurally: the blocker is
always resolved through `gh api`'s own `{owner}/{repo}` placeholder, i.e. in the current repo.

`lib/blocked-by.js` is **pure** — the arg validation, edge-shape normalisation (the #250 trap),
presence check, resolved-blocker validation (failure mode 1's guard) and the read-back verdict are
all data judgements with no git/gh/network, so the two failure modes above are each pinned by a
three-line unit test (`lib/blocked-by.test.js`) instead of a subprocess fixture. `lib/blocked-cli.test.js`
covers the gh I/O wiring in `tools/colab` (`cmdBlocked`/`cmdBlockedAdd`/`cmdBlockedClear`).

No observer event is emitted for this write: `notify.js`'s `ACTION_KIND` is a closed vocabulary
agreed per-action with the receiver, and no `dependency.*` kind has been agreed yet (same posture as
`readiness --mechanical` and `solo` — see `pushEvent` below). The command's own source comments the
proposed shape (`dependency.changed`, payload `{state, blocker}`) for whoever agrees it later.

## State & config files (machine-local)

Everything lives under `~/.colab/` (override the directory with the `COLAB_HOME` env var):
`state.json` (current truth), `config.json`, `state.lock`, `plan-journal.jsonl` (one line per issue
whose plan file `colab ship` retired — code-ship B4; #663), and — only if you opt in — `journal.jsonl`
(history; see `journal` below). Writes to the first are atomic (temp file + `rename`) and guarded by
a `mkdir`-based lock (`state.lock`) so concurrent sessions don't lose writes; the journal is
append-only and never participates in that lock. The lock records its holder (`state.lock/owner.json`:
pid, host, process start, time), so a waiter breaks a lock whose holder is provably gone — dead pid,
reused pid, or no provable owner and older than 60 s — and logs one line; a live holder is never
broken, and `Lock stuck` names it with its age (#712).

### `~/.colab/config.json`

```json
{
  "repos": ["/abs/path/repoA", "/abs/path/repoB"],
  "extraReserved": [8765],
  "reservedFiles": ["~/code/.claude/ports.reserved"],
  "claimTTLHours": 24,
  "portRange": "5200-5999",
  "worktreeSubdir": ".worktrees"
}
```

| key | meaning |
|---|---|
| `repos` | repo roots to scan for reserved ports (`.github/project.yml` → `ports:`). The current repo is always included automatically. |
| `extraReserved` | reserved ports for **non-repo** services (a preview server, etc.). |
| `reservedFiles` | machine-local files of reserved ports to aggregate — for ports of repos **not** registered with colab (e.g. a pre-handbook global `ports.reserved`). Each file is parsed leniently: whitespace-separated port numbers per line, `#` starts a comment, non-numeric tokens ignored. `~` is expanded. Manage with `colab config add-reserved-file <path>` / `rm-reserved-file <path>`. |
| `claimTTLHours` | `doctor` flags worktree-less claims older than this (default 24). |
| `portRange` | default search window for `port alloc` / `worktree new` (default `5200-5999`). |
| `worktreeSubdir` | where worktrees are created inside a repo (default `.worktrees` — gitignore it). |
| `notifyUrl` | **absent by default** — optional observer endpoint, or a list of them, see below. Unset means colab makes no network call of its own, ever. |
| `journal` | **absent by default** — set to `true` for a local append-only record of every state transition and invocation in `~/.colab/journal.jsonl`, see below. Unset means colab writes no journal file, ever. Unrelated to `notifyUrl`: local file vs. remote push. |
| `policy` | **absent by default** — `policy["migration-grant"]` is this machine's migration-grant policy (#598), written only by `COLAB_HUMAN=1 colab config set migration-grant <human\|reviewer\|unset>`. See *Machine-level reviewer policy*. |
| `coauthor` | **absent by default** — a JSON array: the command `colab coauthor` runs to learn who asked, on a desk several people share (#793). See [Co-author credit](docs/branches.md#co-author-credit-on-a-shared-desk-793). |
| `claimIdentity` | **absent by default** (`login,host` behaviour, unchanged) — set to `login,host,session` to distinguish two of your own sessions on one machine in the claim tie-break (#267). See *Identity granularity* under *Claim lifecycle* above; only safe where `--session` is stable across a resume. |

### `notifyUrl` — optional event push (off by default)

Set it and each state-changing command POST one small JSON event each, as they succeed:

```sh
colab config set notifyUrl http://127.0.0.1:9000/api/events
colab config set notifyUrl ""      # unset — same state on disk as never having set it
colab config add-notify-url http://127.0.0.1:9001/api/events   # a second receiver, the first kept
colab config rm-notify-url  http://127.0.0.1:9001/api/events   # back to one — stored as a string again
```

**Several receivers (#546).** `notifyUrl` is a string (one receiver) or an array of URLs. A machine
can run two local observers side by side (a stable build and a release candidate on two ports), and
every event goes to each of them. Each URL gets its own detached child with the semantics below — no
retry, no response read — so a dead or hanging receiver never costs another receiver its event. One
URL is stored as a plain string, so a single-observer machine's `config.json` looks exactly as it
did before the list form existed.

| command | event `kind` |
|---|---|
| `claim` | `claim.appeared` (one per issue actually kept — an issue lost to the tie-break was never yours) |
| `release`, and each claim released by `worktree rm` | `claim.released` |
| `worktree new` | `worktree.appeared` |
| `worktree rm` | `worktree.removed` |
| `ship` (after the push succeeds) | `worktree.state-changed` |
| `readiness <N>` / `readiness <N> --clear` | `readiness.marked` (payload `{state: 'checked'\|'unchecked'}`; `--mechanical` emits nothing — see below) |
| `ship`, once per issue the merge carried | `issue.merged` (payload `{sha}`) |
| `close <N>` — a close outside a ship (#381) | `issue.closed` (payload `{reason: 'completed'\|'not-planned'}`), once per close, after the close and the claim release; a dead receiver never fails the close |
| `issue-filed <N>` | `issue.filed` — the ONLY command here with no local write of its own; it exists purely to notify after a raw `gh issue create` (#102) |
| `gate-recorded [--fail]` | `gate.recorded` (payload `{ok, sha}`, keyed by repo + worktree name) — no local write of its own either; run right after code-wrap's own A3 quality-gate step (#116) |

Body: `{kind, ts, repo?, issue?, worktree?, session?, payload?}`.

**This is a secondary signal and is designed to be undependable.** The observers it exists for
already discover every one of these facts by polling `state.json` on a timer; the push only sharpens
the timestamp from *within a tick* to *the second it happened*, and records which host acted. So:

- **No retry, no queue, no response read, no error surfaced.** A dropped event costs an observer one
  tick of latency and nothing else. Never build something that needs the event to arrive.
- **It cannot fail or slow the command.** Each event rides a detached child process, so the CLI's
  own exit does not wait on it — a receiver that hangs is invisible to you (the child gives up after
  200 ms). Every push happens *after* the command's real work has already succeeded.
- **`kind` comes from a fixed map, because receivers keep a closed vocabulary** and answer 400 to
  anything else. That refusal is correct: a record counted by kind gets quietly half-right answers
  the moment one fact has two names. Adding an action means agreeing a kind with the receiver first.
- **Order is carried by `ts`, not by arrival.** Events are emitted in a deliberate order (claims
  before the worktree that held them), but each child races the others; inverted arrival has been
  observed. Sort by `ts`.

Unset, none of this exists: `notify()` returns before it can resolve a host, and the test suite
asserts that no process is spawned for any action.

**Unset is right on a machine with no observer — and a silent outage on one that has one (#414).**
`issue.merged`, `issue.closed`, `readiness.marked` and `gate.recorded` reach an observer only by
push. Measured on two machines running the same observer: the one configured by hand recorded 2 292
`issue.merged` events; the one set up a month later with `install.sh` recorded 0, and nothing said
so. So an observer announces itself, and colab reads the announcement instead of guessing a port:

- **`<COLAB_HOME>/notify-endpoint`** — written by the observers, never by colab: one events URL per
  non-comment line (`#` starts a comment), **each observer owning its own line** — an observer adds
  or removes its line and never rewrites the file, so a second observer cannot silence the first. A
  one-line file is the one-observer case. A line that is not an http(s) URL is reported and ignored.
- **`install.sh --tools`** adds to `notifyUrl` every URL in that file the key lacks;
  **`install.sh --notify-url <url>`** adds the flag's URL too. An existing entry is never removed
  or rewritten — adding is the only write. With nothing to seed from, install prints that
  `notifyUrl` is unset and which events that drops.
- **`colab doctor`** and **`install.sh --check`** report `notifyUrl: unset` when the file exists and
  the key does not, and one `notifyUrl: lacks <url>` line for **each** declared URL the key is
  missing, with the `colab config add-notify-url` fix. A configured URL the file does not declare
  (a remote observer, say) is a deliberate value and reported as nothing. No file, no line: silence
  stays the default for a machine with no observer. Logic: `lib/notify-endpoint.js`.

**A receiver that asks for a token (#852).** The observer writes `<COLAB_HOME>/notify-token`
(mode 0600), one line per observer: its address exactly as in `notify-endpoint`, one space, the
token. Lines starting with `#` are comments.

```
# <address>                        <token>
http://127.0.0.1:9000/api/events s3cret
```

colab then sends `Authorization: Bearer <token>` with each event, to that address only, and only
when the address is in `notifyUrl` **and** declared in `notify-endpoint`; any other receiver gets no
header. A redirect is not followed. The token is passed to the sending child in its environment,
never its arguments, and is never printed. A missing, empty, unreadable or malformed file changes
nothing: the event is sent without the header and the command does not fail. `colab doctor` says
whether a token is in use, without showing it.

**Two senses of the word "journal", and they are not the same thing.** Whatever a `notifyUrl`
receiver keeps on its own side is *its* record: remote, someone else's, and possibly empty, since
delivery here is undependable by design. The `journal` key below is *local*: a file on this machine,
written directly, never sent anywhere, and complete whether or not any observer exists. When both
appear in one sentence, say **receiver-side** or **local journal**. They share no code, no
vocabulary of kinds, and no configuration.

### `journal` — optional local record (off by default)

`state.json` answers *what is true now* and only that: records are **deleted**, not retired. So the
one number worth having — how long something lived — is destroyed at the moment it becomes knowable,
because the record being deleted is the only thing still carrying `created`. Set `journal: true` and
colab appends one JSON object per line to `~/.colab/journal.jsonl` (`COLAB_HOME`-aware):

```sh
colab config set journal true
colab config set journal false     # removes the key; the existing file is left alone
```

| kind | when | notable fields |
|---|---|---|
| `colab.invoked` | every invocation, success or failure | `cmd`, `argv`, `exit`, `durationMs`, `repo`, `cwd`, `pid`, `error?` |
| `worktree.created` / `claim.created` / `port.allocated` | a record enters state | the record's own fields |
| `worktree.changed` / `claim.changed` | a field changes in place (e.g. `status` → `merged`, which is what dates a merge) | `changed: {field: [before, after]}`, `ageMs` |
| `worktree.removed` / `claim.removed` / `port.freed` | a record leaves state | **`livedMs`**, plus the record as it was |
| `journal.truncated` | the file hit its size cap | `droppedBytes` |

What it is for — each of these is a query over the file alone, and none is answerable without it.
The examples use an **external `jq`**, which is not part of anything this repo ships and is not
present on every machine: `colab` itself parses its own JSON, and where a shipped path needs a
filter it uses `gh`'s built-in (`-q` / `--jq`). So these are one-off queries you run by hand, and
if `jq` is missing they emit nothing — which is silent, and harmless only because no digest is
taken of the output. Do not lift the pattern into a pipeline whose result is hashed or compared:
`shasum` of empty input is a stable, plausible value (`e3b0c44298fc1c14`) that reads as a
successful, unchanging answer forever.

```sh
# how long did each worktree live, and was anything merged first?
jq -r 'select(.kind=="worktree.removed") | "\(.repo) \(.name) \(.livedMs/1000)s \(.status)"' ~/.colab/journal.jsonl
# worktrees torn down with nothing landed
jq -r 'select(.kind=="worktree.removed" and .status!="merged") | .name' ~/.colab/journal.jsonl
# which invocations failed
jq -r 'select(.kind=="colab.invoked" and .exit!=0) | "\(.exit) \(.argv|join(" "))"' ~/.colab/journal.jsonl
# where the wall clock goes, per command
jq -r 'select(.kind=="colab.invoked") | "\(.cmd) \(.durationMs)"' ~/.colab/journal.jsonl
```

Design notes, in case a future change is tempted to relax one:

- **Off is absolute.** Unset, nothing here runs: the snapshot returns `null` on its first line, no
  path is touched and no directory created. A test spies on every `fs` write entry point and asserts
  that not one targets a journal path, because a grep cannot see a write it did not think to look for.
- **It cannot corrupt state, structurally.** The journal is a separate append-only file. It never
  reads, writes or locks `state.json`. Only the *diff* is computed inside the state lock; the append
  happens after the lock is released, so a slow disk blocks no other session, and every journal call
  is wrapped so that a failure to record can never fail the mutation being recorded.
- **The kinds above are ours, and are deliberately not `notifyUrl`'s.** That vocabulary is closed and
  owned by an external receiver; widening it for local use would force a change on a contract we do
  not own. Nothing here touches a socket.
- **`livedMs` costs no bookkeeping anywhere.** It is `now − created`, read one instruction before
  the record is destroyed. That is the whole trick, and it is why the hook is in `mutate()`.
- **Size-capped, oldest-first.** Past 5 MiB the file is truncated to its newest half on the next
  write, cut at a line boundary — and the truncation writes a `journal.truncated` line, so a count
  taken from the file can never mistake a trimmed history for a complete one. This is deliberately
  not a rotation scheme: numbered files and a compactor are more machinery than an opt-in local file
  earns, and each part is another thing that can fail inside a command doing real work.
- **`config set <key> <value>` is recorded without its value.** The key survives, so "who changed
  what, when" still answers; the value does not, because `notifyUrl` can carry a token and a local
  file that quietly accumulates credentials is a worse problem than the one this solves.
- **No per-step timing inside `ship`.** Invocation totals are free; per-step numbers mean editing the
  ship path itself, and new code on the path that merges work is a poor trade for a first version.

### `~/.colab/state.json` (version 1)

```jsonc
{
  "version": 1,
  "worktrees": {
    "import-fixes-115-114-113": {
      "name": "...", "repo": "/abs/repo", "branch": "fix/...",
      "base": "main",                   // cut from this, and `ship` merges back into it
      "path": "/abs/repo/.worktrees/...", "ports": [5230],
      "host": "machine", "session": "https://claude.ai/code/session_…",
      "sessionName": "colab-handbook",  // short human label (either/both/neither)
      "status": "running",              // running → merged (killed = entry removed);
                                        // `pending` = a claim stub, no directory yet
      "created": "<iso>"
    }
  },
  "claims": {
    "/abs/repo#115": {
      "issue": "#115", "repo": "/abs/repo",
      "worktree": "import-fixes-115-114-113",   // or null for a trunk claim
      "branch": "fix/...",                      // or null for "no branch" — NEVER the word `trunk`
      "host": "machine",
      "session": "https://claude.ai/code/session_…",   // both inherited from the worktree
      "sessionName": "colab-handbook",
      "created": "<iso>"
    }
  },
  "ports": {
    "5230": { "port": 5230, "owner": { "type": "worktree", "ref": "import-fixes-115-114-113" },
              "host": "machine", "created": "<iso>" }
  },
  "solo": {
    "/abs/repo": { "host": "machine", "session": "https://claude.ai/code/session_…",
                   "sessionName": "colab-handbook", "since": "<iso>" }
  },
  "places": {
    "/abs/repo/or/worktree/path": {
      "path": "/abs/repo/or/worktree/path", "repo": "/abs/repo",
      "branch": null,                          // same representation as a claim's — null or a real name
      "host": "machine", "machine": "iokit:1234-…",  // hardware-bound id, #289 — tolerate-absence, no migration
      "session": "https://claude.ai/code/session_…",
      "sessionName": "colab-handbook",
      "pid": 4242,                              // the anchor process's pid, never a `colab` invocation's own
      "pidKind": "anchor",                      // #288 — "anchor" (or absent) probed; "invocation" never is
      "since": "<iso>"
    }
  }
}
```

- **Global per machine**: ports are unique across *all* repos, so it's one file, not per-repo.
- Port `owner.type` is `worktree` | `claim` | `manual`; `ref` is the worktree name, claim key, or
  a manual label.
- `session`, `sessionName`, `status` and `base` are **backward-compatible**: entries written before
  they existed render as blank identity / `running` status, and a missing `base` falls back to the
  repo's trunk — no migration needed. See *Session identity* and *Worktree lifecycle* below.
- **`branch` is a real branch name or `null`.** Null means "no branch" — a claim held on the trunk
  checkout. Readers must tolerate it; it is not an error state, and it is what the word `trunk` used
  to say badly. `status: "pending"` is likewise readable as "a stub, not a worktree": it is the one
  status allowed a `null` path, written when a claim names a worktree that does not exist yet, and
  replaced by the real record when `colab worktree new` runs.
- **This file has readers outside this repo** — an internal dashboard joins worktrees and claims to
  live sessions straight from it. Treat the shape as a published contract: adding a field is safe,
  renaming or removing one breaks consumers you cannot grep for.
- **`solo` is keyed by repo, not by issue or worktree.** Solo flow (CONVENTIONS.md, *Solo flow*;
  `writes: serial`) makes no claim and no worktree, so it needed its
  own machine-local lock — `colab solo` writes it after its entry gate passes (no worktree/claim
  held, checkout on trunk, no unpushed branch, clean tree, no conflicting place-claim), and
  `colab solo --done` is the only remover, after re-checking clean + pushed. A consumer that infers
  activity from `worktrees`/`claims` alone will under-report a repo running solo — reading `solo`
  too is that consumer's own call, same as the readiness label's.
- **`places` is keyed by absolute checkout PATH** — the writer-verifiable hold `writes: serial`
  needs (CONVENTIONS.md, *Place-claims*; #136). Unlike `solo`, it is not repo-scoped: a repo running
  several worktrees needs one hold per checkout in use. `colab place check <path>` lets ANY writer
  ask "may I write here right now", not just `colab solo`'s own entry gate — the thing a spawn-time
  lock cannot answer for an implementer agent fanned out by a coordinator. **Never trust a stored
  flag for release** — every reader (`colab place check`, `colab places`, `colab doctor`) re-derives
  liveness from `pid` at read time; a record surviving its holder's death is expected, not a bug.
  `machine` and `pidKind` are backward-compatible the same way as `session`/`base` above — a record
  written before #288/#289 simply lacks them, no migration: `machine` (this machine's hardware id)
  replaces a raw hostname string compare so a drifted-but-same-machine record is not misread as
  foreign; `pidKind` (`'anchor'`/absent vs `'invocation'`) says whether `pid` may ever be probed for
  liveness, so a short-lived per-tool-call shell pid an agent recorded is kept as a human lead
  (`colab places`) without ever producing a false "dead" verdict. `anchorProof` (#317) is additive
  in the same way — absent on every pre-#317 record, and read by nothing except the ownership test
  below.
- **A hold is yours by session string OR by proven anchor, and a corpse is nobody's (#317).**
  `pidKind` alone cannot decide ownership: `resolveAnchor` rules 1, 2 *and* 4 all write `'anchor'`,
  but rule 4 records a bare `process.ppid` — the parent shell #242 rejected as an identity — so
  `anchorProof` (`verified` · `declared` · `default` · `none` · absent) is the second term.
  Self-ownership needs an `'anchor'` pid whose proof is `verified`/`declared`, alive, and this
  process or a proven ancestor of it right now; a `default` or absent proof never qualifies, which
  is what keeps #242 closed. A CONFIRMED-dead holder is cleared by the next command that writes at
  that path and needs no `COLAB_HUMAN` to release; `live: null` (unprovable) is never touched.
  `colab place check` and `colab ship`/`promote` report the answer as one of `free` ·
  `foreign-machine` · `own` · `dead` · `unknown` · `live-other`, with the exact next command. Full
  argument: `docs/adr/317-anchor-pid-self-ownership.md`.

### Records that cannot be acted on

A worktree/claim pair was once found holding `{"branch": "trunk", "path": null}`. The real branch
existed and was healthy; only the record was wrong — and it failed **silently in three places**:

| command | what it did | why nothing caught it |
|---|---|---|
| `landed` | resolved the ref, got nothing, answered `unknown` | `unknown` is honest; a sweep simply could not bucket it |
| `ship` | matched claims **by branch name**, found none, merged | `(none claimed)` was treated as benign, so **no `Closes #N`** |
| `doctor` | reported nothing | "dead" means the directory is *gone*; this record named none |

Three changes, one per failure:

- **On write** (`lib/records.js`, hooked into `state.mutate` so no write site can forget): a role
  word or an empty string is refused as a branch, and only a `pending` stub may carry a null path.
  It judges **problems this mutation introduced**, not the file — a record already broken stays
  writable, or `doctor` could not repair the very records it exists to find.
- **`ship`** refuses outright when the session's recorded branch resolves to no ref, and treats an
  empty claim set as suspicious rather than benign: it says loudly that the squash will carry no
  `Closes #N`, and **refuses** when some claim in the repo names a branch that resolves to nothing —
  because then "no claims" is a broken lookup, not a fact about the branch.
- **`doctor`** reports both shapes. `--prune` repairs only what a directory on disk proves (adopting
  its path and its checked-out branch, and the claims hanging off it); a branch nothing can see is
  never guessed.

A `pending` stub (see above — a claim stub with `path: null`, written by `colab claim --worktree`
for a worktree that does not exist yet) can itself end up unreachable, a mirror-image failure of the
same shape (#110): the claim that pointed at it gets repointed elsewhere (`colab worktree new`
derives its own key rather than reading the claim's), or the claim aborts before `worktree new` ever
runs. Either way the stub has no directory, no ports, no branch, and now no claim either — and its
only documented purpose was shielding a claim from the orphan pass, so once no claim points at it
that purpose is spent. `doctor` treats **zero claims referencing the stub** as proof, not a
probability: it is reported (and, under `--prune`, deleted outright) with **no TTL**, unlike the
sibling case just below of a stub a claim still holds, which stays age-gated (it may be mid-flight,
between `claim` and `worktree new`).

Repair by hand goes **through the CLI**, never by editing `state.json` — several sessions write to
it concurrently, so a read-modify-write there can lose another session's update:

```sh
colab release <N>
colab claim <N> --branch <real-branch> [--worktree <name>] --session <id>
```

`--session` is mandatory when `[--worktree <name>]` is omitted (#242, *Place-claims*) — a claim
with no worktree takes the trunk-checkout place-claim, and a blank session can never be
recognized as its own later re-acquire. Shown above unconditionally since it's accepted (though
not required) either way.

## Reserved ports — the design change

Previously reserved ports lived in one hand-maintained central file, and adding a project meant
editing **two** places (that file *and* a docs table) — a duplication that already drifted out of
sync. Instead, **each repo declares its own** reserved ports in `.github/project.yml`:

```yaml
trunk: main
ports: [5220]                 # this project's trunk dev server port(s) — never allocated
worktreePorts: [47150, 47199] # OPTIONAL: window this repo's worktrees allocate from
```

`colab` aggregates the reserved set across every repo it knows (`config.repos` + the current repo)
plus `config.extraReserved` **plus every `config.reservedFiles` entry**. One source of truth per
project, no central duplication. See it with `colab ports` or `colab config show`.

### Worktree port window (`worktreePorts`)

`ports:` is a repo's **reserved trunk** ports. `worktreePorts: [lo, hi]` is the separate, optional
window that **worktrees of this repo** allocate from. When allocating for a worktree of repo *R*,
the search range resolves in precedence order:

1. an explicit `--range A-B` (or `--at`) flag,
2. *R*'s `.github/project.yml` `worktreePorts`,
3. the global `config.portRange`.

So a repo can keep its worktree servers in a dedicated band (e.g. `47150–47199`) without touching
the global default. Pairing (even/odd, etc.) is **not** built into the CLI — it's too repo-specific;
use `--at` for exact ports (below) or let the repo's `post-create` hook adjust.

### Exact port pinning (`--at`)

`colab port alloc --at p1,p2,...` and `colab worktree new --at p1,p2,...` pin **exactly** those
ports instead of first-fit within a range. Any port that is reserved or already allocated is
**refused (exit 1)** — the same refusal semantics as reserved ports. `--at` is mutually exclusive
with `--count`/`--range`/`--ports`. It's the way to get a specific parity, e.g. an even base for a
pair: `--at 47150,47151`.

## Worktree hooks contract

The portable core does only universal steps: fetch origin, create the worktree from
`origin/<trunk>` (trunk read from `.github/project.yml`, else `origin/HEAD`), copy `.env*` if
present, allocate ports, record state. **Machine-specific setup** (DB cloning, dependency
symlinking, dev-server restarts) is *not* hardcoded — the adopting repo provides optional hooks:

| hook | when | non-zero exit |
|---|---|---|
| `<repo>/.colab/hooks/post-create` | after a worktree is created | **warning** (worktree already exists) |
| `<repo>/.colab/hooks/pre-remove`  | before a worktree is removed | **aborts** removal (unless `--force`) |
| `<repo>/.colab/hooks/pre-ship`    | during `colab ship` B0, in the **branch** worktree, to regenerate generated files that conflicted | **aborts** the ship (nothing has been pushed yet) |
| `<repo>/.colab/hooks/post-ship`   | after `colab ship` pushes, in the **trunk checkout** — trunk targets only | **warning** — the merge already landed (#304) |

Each hook is run only if it exists **and is executable**. It receives:

- **argv:** `<worktree-path> <port> <port> ...`
- **env:** `COLAB_WORKTREE_PATH`, `COLAB_WORKTREE_NAME`, `COLAB_BRANCH`, `COLAB_PORTS` (csv),
  `COLAB_REPO`, `COLAB_TRUNK`, `COLAB_BASE`, `COLAB_ISSUES` (csv)
- `post-ship` additionally: `COLAB_TARGET` (branch merged into), `COLAB_SHA` (the squash commit),
  `COLAB_LOCKFILES` (csv of dependency lockfiles this merge changed — empty when none did)

### `post-ship` — the trunk-side half

`post-ship` is where trunk-side machine-specific work belongs: **re-install dependencies**,
migrate the trunk DB, restart the trunk dev server. It exists because a merge is not a checkout
update — `colab ship` commits the squash *in the shared trunk checkout* when the target is trunk,
and nothing re-installs `vendor/` or `node_modules/` afterwards. A merge that adds a Composer
package therefore leaves a trunk whose installed tree does not match its lockfile, and anything
regenerating committed output from that tree (a route-binding generator, an always-on dev server)
can **delete** those committed files, leaving trunk dirty and blocking every other session's ship
(#304 — `docs/gotchas.d/`).

Four rules, and they are the whole contract:

1. **Trunk targets only.** A merge into a declared `integration:` line happens in a throwaway
   worktree; there is no long-lived installed tree to go stale.
2. **`COLAB_WORKTREE_PATH` is the trunk checkout**, not a worktree — this is what distinguishes
   `post-ship` from `pre-ship`, which runs in the *branch* worktree during B0. `post-ship` also
   **runs** there (its `cwd` is the trunk checkout), so a bare `composer install` reaches the right
   tree; `post-create`/`pre-remove` still inherit colab's own cwd, unchanged.
3. **Non-zero is a warning, never a failed ship.** The push has already landed; an error exit
   would read as "ship failed" and invite a re-merge.
4. **The hook must leave the trunk checkout clean.** A dirty trunk blocks every other session's
   ship — precisely the failure this hook exists to prevent.

With no `post-ship` hook, a merge that changed a lockfile prints a warning naming the file and the
install command. **`colab` never runs a package manager on your checkout itself** — the same rule
that keeps DB cloning out of the portable core keeps `composer install` out of it.

```sh
#!/bin/sh
# <repo>/.colab/hooks/post-ship — trunk checkout is $COLAB_WORKTREE_PATH
set -e
cd "$COLAB_WORKTREE_PATH"
case ",$COLAB_LOCKFILES," in *,composer.lock,*) composer install --no-interaction ;; esac
case ",$COLAB_LOCKFILES," in *,package-lock.json,*) npm ci ;; esac
```

Example `post-create` that clones a MySQL DB and symlinks `node_modules` (the kind of logic that
used to be baked into the machine-specific script):

```sh
#!/bin/bash
set -euo pipefail
WT="$1"; shift
[ -f "$WT/package.json" ] && ln -snf "$COLAB_REPO/node_modules" "$WT/node_modules"
# ... clone DB into <db>_wt_<name>, rewrite $WT/.env, etc.
```

> **Gotcha — the ignore rule must be `node_modules`, not `node_modules/`.** The trailing
> slash matches a **directory only**, and this symlink is a *file*. So a repo whose
> `.gitignore` uses the common `node_modules/` form does **not** ignore the link:
> `git status` in every Node worktree then shows `?? node_modules`
> (`git check-ignore -v node_modules` confirms no rule matches), which trains people to
> tune out `git status` and quietly weakens "the worktree is clean" as the end-of-session
> check that wrap and teardown rely on. Drop the trailing slash — `node_modules` (no slash)
> matches both a real directory and this symlink, and the untracked entry disappears.

## Command reference

Run `colab <cmd> --help` for full detail.

| command | purpose |
|---|---|
| `claim <issue>... [--worktree N] [--branch B] [--session S] [--session-name S] [--force] [--repo P]` | claim one or many issues (atomic; onto one worktree). **Enforced** — see *Claim lifecycle* below |
| `release <issue> [--repo P]` | release a single issue; siblings + worktree survive. A no-worktree claim's **checkout place-claim** is given back too, but only on the LAST such claim this session holds there, and only when the claim record's own session matches the hold (#305). Run from inside a linked worktree it still finds the main-root claim, and it also clears a legacy row keyed by a (possibly vanished) linked-worktree path under the repo, releasing its tracker half against the main root (#487) |
| `close <issue> [--comment T \| --comment-file F] [--reason completed\|not-planned] [--repo P]` | close an issue **outside a ship** (#381) — a `Refs #N` issue whose follow-up finished, a spent container, a claim-only sweep bucket. Posts the evidence comment, closes, releases the claim exactly as `release` does (local record, label, the claimer's assignee #363, a worktree-less claim's checkout hold #305; with no local claim, a leftover `in-progress` label is still removed), then emits `issue.closed`. Refuses, changing nothing, when the issue would end up with no comment colab did not write (the #90 evidence gate). A worktree left with zero claims is reported, never removed. An already-closed issue is not an error — the release and the event still run. The one verb for this; skills never say bare `gh issue close` |
| `issue-filed <issue> [--repo P]` | notify-only event (`issue.filed`, #102) for an issue a raw `gh issue create` just made — no state.json entry, no label, no gh call of its own |
| `gate-recorded [--sha S] [--fail] [--worktree N] [--repo P]` | notify-only event (`gate.recorded`, #116) for code-wrap's own A3 quality-gate step — no state.json entry, no label, no gh call of its own |
| `gate-hermetic [--net auto\|on] [--keep V,...] [--json] [--verbose] [--repo P] -- <test cmd>` | code-wrap A3's second test run (#403) — mandatory in `local` gate mode; a repo declaring `gate: authoritative: ci` with branch CI firing gets its hermetic run from CI instead (#410): runs the test step as-is, then hermetically (fresh empty `HOME`, XDG re-pointed, service-address/credential/socket/proxy/runtime variables unset, network off via `sandbox-exec` on macOS or `unshare --net` on Linux, loopback kept up, and the network line always printed). Verdict `green` / `red` / `live-env` / `skipped`; exits 0 only for `green`, or `skipped` with a green normal run. Skipped only when **trunk's** `project.yml` declares `live-env: none` |
| `solo [--force] [--session S] [--session-name S] [--repo P]` \| `solo --done [--repo P]` | entry-gated trunk-direct flow — `writes: serial` only, no issue/claim/worktree (see *Solo flow*, CONVENTIONS.md) |
| `place acquire\|check\|release <path> [--repo P] [--session S] [--session-name S] [--force]` | path-scoped, machine-local checkout hold `writes: serial` needs (see *Place-claims*, CONVENTIONS.md; #136). `check` exits 0/1/2 (free-or-mine / held-by-a-live-other / liveness-unknown-or-lock-unreachable); releasing someone else's hold requires `COLAB_HUMAN=1` |
| `places [--json]` | list every place-claim on this machine, liveness resolved right now (never a stored flag) |
| `readiness <issue> [--clear] [--repo P]` | own the `deps-checked` marker ([§5](../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this)): add it after reviewing the dependencies — the success line then reports the open `blockedBy` count it read (never "verified", never refusing on it, #388) — `--clear` on a new blocker or reopen. Journaled; refuses when `gh` is unusable (the marker has no local-only form) |
| `blocked <blocked> --by <blocker> [--clear --reason R [--force]] [--repo P]` | own the `blocked_by` dependency-edge write (#251): numbers only, resolves the database id itself, reads before writing, reads back to confirm. `--clear` requires `--reason` and refuses a closed blocker without `--force`. Refuses cross-repo; refuses when `gh` is unusable |
| `claims [--json] [--sync [--prune]]` | list (grouped by worktree); `--sync` **adds** claims found on GitHub (assigned + in-progress); `--prune` also **removes** local claims GitHub no longer shows |
| `port alloc [--count N] [--range A-B \| --at p1,p2,...] [--worktree N \| --claim I \| --label S]` | allocate consecutive free ports, or pin exact ports with `--at` |
| `port free <port> \| --worktree N \| --claim I` | free ports |
| `ports [--json]` | list allocated ports + the reserved set |
| `worktree new <branch> [--issues N,M] [--ports N \| --at p1,..] [--name X] [--trunk T] [--session S] [--session-name S] [--repo P]` | create a worktree (optional); hides the scratch dirs and the worktree subdir itself in the clone's `.git/info/exclude`, so trunk's `git add -A` never stages a live worktree as a gitlink (#488, #527) |
| `worktree rm <name> [--force] [--repo P]` | remove a worktree; release its group; free its ports. Refuses on uncommitted work — tracked changes **or** untracked, non-ignored files (the latter is the only category with no copy in the index, a commit, or the remote; ignored build output and copied `.env` files never block) — **or** processes the worktree owns (cwd inside it); `--force` overrides both, terminating the owned processes. Ports still bound afterwards are reported as such, never as freed. Directory removal (and the pre-remove hook) is bounded at 5min (`COLAB_TEARDOWN_TIMEOUT_MS`); a failed or timed-out removal leaves the claim(s) and state record in place for a retry instead of releasing them anyway, unless `--force`. A directory missing `.git` (an earlier removal interrupted partway) is recognized as a **husk** and finished by hand rather than re-fought with `git worktree remove`, which can never succeed against it |
| `worktree tag <name> --session S [--session-name S]` | **repair** session identity on an existing worktree **and its claims** (see *Session identity*) |
| `worktrees [--json]` | list worktrees (status + on-disk liveness); also reports directories git never linked at all (no `.git`) but that look worktree-shaped (`CLAUDE.md` + `.github/project.yml`) — reports only, never prunes (#99) |
| `branches prune [--apply --backup D] [--days N] [--keep-file F] [--repo P]` | list, or with `--apply` delete, remote branches whose work shipped longer ago than the repo's wait (`branches: prune-after`, 14 days if not set); backup first (#848, *Finished branches*) |
| `ship [--worktree N \| --branch B \| --direct \| --batch B1,B2[,B3]] [--message M] [--keep-worktree] [--delete-branch \| --keep-branch] [--adopt \| --handoff REF] [--session S] [--dry]` | `code-ship`: squash-merge a session branch → trunk. `--batch` (#373): up to `ship-batch:` green branches tested as one combined head, then one fast-forward (see *Batch landing*). The branch is **kept** unless `--delete-branch` — except a Refs-only ship (nothing closed), which deletes it unless `--keep-branch` (#368). Gated by repo autonomy (see *Phase B autonomy ladder*). `--direct` (#302): evidence-close for a branchless trunk-direct unit — this session's no-worktree, no-branch claims, once the work is published; refused where #350's core-path rule is active and the unit touched a core path (#351 — redo it on a branch). `--adopt` (#324): required to ship a no-digit branch that exists only on origin with no local claim — or whose local ref a git checkout here created from origin's copy (reflog, #343); the squash records a `Colab-Adopted:` trailer. `--handoff REF` (#578): land a branch whose claim lives on another machine from its executor's hand-off comment, named forge-neutrally as `<forge-host>/<owner>/<repo>#<N>@comment:<id>` or by its URL (alias) and read through the tracker adapter — the Forgejo engine on a forge remote (#740) — verified against the remote head and the executor's live claim, nothing claimed here, branch kept, `Colab-Handoff:` trailer recording the neutral form; refuses rather than takes over. A head moved only by clean base-sync merges since the hand-off still verifies (#579), so a stale branch is synced by the lander and lands without a new hand-off. After it closes an issue, it also closes that issue's native parent, with an evidence comment, when `lib/container-close.js` says the container is spent: labelled `epic`, every sub-issue closed, no unticked item in its body (#371), no `Done when` line or heading in its body — such an epic stays open with a one-line comment asking the coordinator to check it (#713). It also closes every open PR whose head is the landed branch — the PR opened only to obtain branch CI, which the forge never sees as merged by a squash — with a comment naming the squash sha and the issues, provided the PR's head commit is the landed tip or an ancestor of it; a PR carrying commits that did not land is kept open with a warning. Best-effort: a failed list or close is a warning after `✓ Shipped`, never a failed ship (#584) |
| `promote [--repo P] [--message M] [--dry] [--auto] [--json]` | **promotion** trunk → main (`--no-ff`). Gated by `deploy` + `promotion`; never tags/deploys directly. `--auto` is the release workflow's unattended mode (see *Promotion*) |
| `deliver [--repo P] [--dry] [--json] [--reopen]` | **delivery** to the owner's branch, only where `project.yml` declares `owner:` (#394): opens or refreshes ONE PR trunk → `owner.branch`, never merges it. Delivered is read from PR state (squash/rebase safe); a rejected last PR stops it (exit 3). Writes need `COLAB_HUMAN=1`; `--dry` is read-only |
| `doctor [--prune] [--ttl H] [--json] [--sync]` | heal dead worktrees / orphan + stale claims / orphan ports; report records whose branch or path cannot be resolved, including a zero-claim `pending` stub (no TTL — see *Records that cannot be acted on*); flip + sweep **merged** worktrees (see *Worktree lifecycle*); **list** shipped branches awaiting deletion (never deletes them); `--sync` also flags a worktree-less claim the tracker no longer shows assigned+in-progress (no TTL either), spent `group:<key>` labels, and open PRs whose head commit already landed in trunk (#584 — report-only, `--prune` never closes a PR) |
| `release-notes [<range>] [--repo P] [--out F] [--headline "..."]` | grouped Markdown release summary from git history (see below) |
| `release cut [--repo P] [--sha S] [--auto \| --bump patch\|minor --reason "..."] [--dry] [--json]` | cut a release **candidate** `vX.Y.Z-rc.N` on `origin/main` (its head, or the commit `--sha` names, #622) where §6's routes allow it and all four conditions plus the three pre-tag checks hold on that commit; `--auto` computes the bump (majors included) and honours the route's cadence; never a final tag — except on route `library-fast`, where the cut (by hand or `--auto`) tags the final once a first final exists (#590), and route `deploy-tag-fast`, where `--auto` tags the final itself (#446) (see *Release cut*, below) |
| `release finalize [--repo P] [--auto \| --tag RC [--answered-by N [--early]]] [--dry] [--json]` | a candidate's next step under §6's routes; `--auto` finalizes the newest candidate clean on its own clock, `--tag` any open one (an older one on its own clean clock, #548, or — on a human-final row behind the human bar — before its period ends, #866), `--early` the newest one before its period elapses on an automatic-final route, as a human act (#627) — `testing` / `held` / `needs-new-candidate` / `refused` / `candidate-ready` / `finalized`, re-checked every run, one tracking issue per version; tags the final only where the rung row makes it automatic, or behind the human bar (see *Release finalize*, below) |
| `release npm [--repo P] [--json]` | whether release-auto.yml's `npm` job publishes this repo, and what: the package, its directory and the gate, read from `release.npm` / `release.npm-gate`; read-only (see *Release npm*, below) |
| `template [<name>] [--dest F] [--repo P] [--force]` | copy a handbook workflow template into a repo, **stamped** with the handbook version (see below) |
| `update [<repo>...] [--apply] [--json] [--quiet]` | sweep the fleet registry for stamped copies that fell behind a changed template; `--apply` refreshes the **pristine** ones. Never commits; never touches a hand-edited copy (see below) |
| `register [<path>] [--remove] [--list]` | add/remove a repo in **both** fleet registries at once; `--list` flags drift (see below) |
| `config [show \| add-repo P \| rm-repo P \| add-reserved-file P \| rm-reserved-file P \| add-notify-url U \| rm-notify-url U \| set K V]` | manage config (`set` keys: `claimTTLHours`, `portRange`, `worktreeSubdir`, `notifyUrl`, `journal`, `claimIdentity`, `coauthor`) |
| `coauthor [--repo P]` | the one line a branch commit adds for the person who asked, on a shared desk (#793): `Co-authored-by: …`, or a `Co-author-omitted: …` note ship reports and strips; prints nothing when not configured, on a public repo, or for nobody. Exit 2 = could not find out ([Co-author credit](docs/branches.md#co-author-credit-on-a-shared-desk-793)) |
| `adopt [--repo P] [--json] [--no-verify] [--axis a,b] [--room R] [--exposure E] [--writes W] [--channels C] [--production U\|none] [--deploy D] [--stack S] [--answered-by N] [--reason "..."]` | detect + ask + derive + WRITE CONVENTIONS.md [§9](../CONVENTIONS.md#9-adopting-this)'s five rows (`tier`, `room`, `exposure`, `writes`, `channels`) in one act (#199) — asks only the gating rows (`production`/`deploy`, `exposure`); `room`/`writes`/`channels` are optional, asked only via `--axis` or their own flag, and named in one report line (#533); a single trunk of any spelling (`master` included) adopts as `exposure: none`, a `main` beside it is refused (#522); a human-gated refusal prints the one command to run as its first line — a complete descriptor just reports; a flag makes the whole run non-interactive, a TTY prompts, neither refuses fast. Lowering `exposure` (or a first `none`/`self`) needs a human (`COLAB_HUMAN=1` + `--answered-by`, or a terminal); raising, or a first `live`/`released`, does not. Append-only — never rewrites an existing byte; never writes `tier` unless `exposure` ends unanswered. On a repo with no descriptor before the run and no `CLAUDE.md`, it also writes the thin-shell `CLAUDE.md` (`@AGENTS.md` + the Conventions block, stamped and filled) and an `AGENTS.md` stub if none exists (#417, CONVENTIONS.md §9 step 5) — never over an existing `CLAUDE.md`, never under `--local`. Every plain run also hides the scratch dirs and the worktree subdir (`.worktrees/` or the configured `worktreeSubdir`) in the clone's `.git/info/exclude` — machine-local, idempotent — so a repo adopted before `worktree new` excluded its own dir is covered too (#527). **`--local --trunk <integration-branch> [--no-labels]`** (#393): for a repo the fleet does not own — hides `.github/project.yml`, `CLAUDE.local.md`, the scratch dirs (`.plans/`, `.briefs/` or their `COLAB_PLANS_DIR`/`COLAB_BRIEFS_DIR` overrides, plus the legacy `.claude/plans/` — #488) and the worktree subdir via `.git/info/exclude`, writes the descriptor into the main checkout with trunk = the fleet's integration branch (exposure required, usually `self`), writes a stub `CLAUDE.local.md`, ensures the four load-bearing labels, moves the main checkout onto that branch when clean, and prints what it did not do and why (CONVENTIONS.md [§9, *Working in a repo you don't own*](../CONVENTIONS.md#working-in-a-repo-you-dont-own)) |
| `instruction-files [--base B \| --staged] [--repo P] [--json]` | is every tracked `CLAUDE.md` `@AGENTS.md` + tool blocks (CONVENTIONS.md [§9](../CONVENTIONS.md#9-adopting-this) step 5, #588)? One judgement shared with the audit, the pre-commit hooklet and the reusable CI workflow; `--base` ratchets against the merge base, `--staged` judges the index. A fork declaring `instruction-files: upstream` in `.github/project.yml` passes unjudged — read on the judged side, and `colab adopt` writes it on a detected fork (#602). Exit 0 pass · 1 fail · 2 cannot judge |

### Release notes

`colab release-notes` builds a grouped Markdown release summary from git history — the same
grouping the release workflow (`templates/release-tag.yml`) produces, but runnable locally. It
exists because when org GitHub Actions was billing-locked the workflow couldn't run and the
summary had to be hand-built; this makes that path first-class and non-drifting. The subcommand
and the workflow's summary step are **deliberate copies** of each other (the workflow must stay
self-contained git+shell, so they can't share code) — a comment in both says to edit them together.

Non-merge commit subjects in the range are grouped by Conventional Commit type
(`feat, fix, perf, refactor, docs, chore, test`) with per-group counts, plus an `Other` bucket for
unprefixed subjects. The range defaults to `<most recent tag reachable from HEAD>..HEAD`; with no
tags and no explicit range it errors rather than guessing. `--headline "..."` inserts one sentence
after the commit-count line; `--out <file>` writes to a file instead of stdout.

Composable — pipe straight into `gh`:

```sh
colab release-notes v0.3.0..v0.4.0 | gh release create v0.4.0 --notes-file - --generate-notes
```

### Release cut (candidates)

`colab release cut [--repo P] [--sha S] [--auto | --bump patch|minor --reason "..."] [--dry] [--json]` (#338) cuts a
release **candidate**, `vX.Y.Z-rc.N`, on `origin/main`'s head — or on the commit `--sha` names (#622) — the tooling behind CONVENTIONS.md
[§6's release rung](../CONVENTIONS.md#6-releases). It never creates a final `vX.Y.Z`; finalizing a
candidate after its test period is `colab release finalize`'s (*Release finalize*, below), and is a
human act wherever the tag reaches production.

Everything is measured **at the commit the tag would name**, not at the checkout: the workflows
that would fire on the tag push are read from that commit, and a green trunk head later on does
not count for it. Every check is reported, each by a stable `condition` name (`--json` keys on
them), and any one failing refuses the cut:

| condition | refuses when |
|---|---|
| `release-policy` | the rung row + the `release:` block leave candidates off, or the block is invalid — `tools/lib/release-policy.js`, the audit's own reading |
| `prerelease-trigger` | a deploy workflow's tag trigger matches `v1.2.0-rc.1` — `tools/lib/workflow-triggers.js`, the audit's own check (#332), either severity |
| `version` | no bump is owed, a major is (a breaking change on ≥1.0, `--bump major`, the 0.x → 1.0.0 step unless a live `release.first-stable` decision sets it), there is no final tag yet, or the version is already final |
| `already-candidate` | the commit already carries a candidate of that version. Under `--auto` a **no-op** (#443): main's head already being a candidate is the guarantee holding, so the daily schedule and a CI re-run are safe |
| `ci-green` | §6 condition 1: not every run at the commit finished with one success — `colab ship`'s whole-sha check |
| `full-suite` | §6 condition 2: some workflow that ran at the commit has no successful run (a cancelled-only workflow never ran its tests; `ci-green` alone reads that as green) |
| `schema-additive` | §6 condition 3: a migration since the last final tag is destructive — Laravel `database/migrations` with a drop/rename/`->change()` in `up()`, Prisma SQL with `DROP`/`RENAME`/`ALTER COLUMN` — or an existing migration was edited or deleted. A `.sql` file's explicit Down section (sql-migrate `-- +migrate Down`, goose `-- +goose Down`, dbmate `-- migrate:down`) and an added `*.down.sql` are rollbacks and never count, the same as Laravel's `down()`; text outside any marker is read (#545). A finding names `file:line` and the statement. Comments are not read: `//` and `/* … */` in a non-`.sql` source file, and `--` in SQL, so a destructive keyword inside one is never a finding (#792). `.php`/`.sql` under a `project.yml` `migrations:` prefix are read the same way; a declared migration in another format is named in the detail for a human read (#383). Other layouts are not read. **Not checked** (#670) — printed `·`, never `✓`, and refusing nothing: no default layout anywhere in the tree at the commit and no `migrations:` declared (nothing was read — the detail says how to declare the directory), or a declared migration in another format changed and nothing read is destructive. Its `--json` row carries `"checked": false`, the one optional key a check row has; `release finalize` prints and reports it the same way |
| `switch-dependencies` | §6 condition 4: a `colab:switch` marker is malformed, or a finished switch `needs` one that is not finished |
| `heavy-lane` | #610, the two final routes only (a candidate is gated at `release finalize`): the heavy workflow (`heavy-workflow:`, default `ci-heavy.yml`) exists at the commit and has no green run there. Red refuses; not yet run (dispatched once under `--auto`) or still running is a **no-op**. No heavy workflow in the repo → passes |
| `manifest-version` | #424: the tag does not equal the version a manifest declares — `VERSION`, `package.json` `version`, `Cargo.toml` `[package]` — or, on a workspace root, `[workspace.package]` when `[package]` is absent, has no version, or inherits it with `version.workspace = true` (#620) — `pyproject.toml` `[project]`/`[tool.poetry]` (a `dynamic` version is derived from the tag and passes). A manifest that does not parse, or a member crate inheriting a workspace version from a root that is not in the repo, refuses; no manifest declaring a version passes — the tag is the version. Under `release.version-source: tag` (#438 — the default on a route where the machine cuts the tag, #484) a manifest that differs is **derivable**: skipped, named in the detail and in the tag message (`Derivable manifests …`), and stamped from the tag by the repo's own release step, never on trunk |
| `on-trunk` | #424: the commit is not an ancestor of `origin/main`, or the checkout is **shallow** and cannot answer (a release workflow needs `fetch-depth: 0`) |
| `outranks-final` | #424: the version is not strictly greater than the **highest** final tag by SemVer — not the nearest one — so "latest" never moves backwards |
| `cadence` | `--auto` only (#422): a declared `release.candidates-per-day` cap is reached over the last 24h — no route has one by default (#443). A **no-op**, not a refusal: exit 0, `noop: true`; the first run after the window cuts `main`'s head, never an older commit |
| `qualified-sha` | #622, only when `--sha` names a commit below `main`'s head (every other row is already measured at that commit, and `on-trunk` requires it on `main`; the bump reads `<last final>..<sha>`): a release tag — candidate or final — already names a **later** commit (a CI run that finished out of order; a candidate here would move `next` backwards), the route's cut is a **final** (`deploy-tag-fast`, `library-fast` tag only `main`'s head), or `--auto` runs under a `release.candidates-per-day` cap (the cut is spent on the head). A **no-op** under `--auto`, a refusal by hand; an unreadable tag list refuses. Absent at the head, so that `--json` is unchanged. `release-auto.yml` passes the sha its triggering CI run tested, so a busy trunk — something landing during every long suite run — still gets a candidate at each green sha |
| `promotion` | `--auto` only, and only where `project.yml`'s `trunk:` is not `main` (#429): `main`'s head is not a promotion of trunk — neither a `--no-ff` merge whose later parent is on `origin/<trunk>` nor a fast-forward onto it. A **no-op** like `cadence` (a hotfix straight on `main` is carried by the next promotion, or cut by hand without `--auto`); an unreadable `origin/<trunk>` **refuses**. Absent on `trunk: main`, so that `--json` is unchanged |

**Inside Actions, the calling workflow's own runs are not read** (#425). With `GITHUB_ACTIONS=true`,
the runs at the commit — for `release cut`, and for `release finalize`'s candidate and trunk-green
reads — drop every row whose workflow name equals `GITHUB_WORKFLOW`. The release workflow
(`templates/release-auto.yml`) runs at the very commit it judges; counted, its own in-progress run
would read as *CI not finished* forever, and a refused run's red one would poison the next read.
So never run these commands from the workflow that runs the suite: that suite would be dropped too.

**A standing refusal is told apart from a transient one (#467).** `--json` carries `standing: [condition]`
— the failed conditions no later run clears by itself: `release-policy`, `prerelease-trigger`,
`version` (above all: no final tag yet, so `--auto` has nothing to bump from), `schema-additive`,
`switch-dependencies`, the three pre-tag checks, `final-grant`, `migration-grant`
(`STANDING_CONDITIONS` in `tools/lib/release-cut.js`). Never standing: `ci-green` / `full-suite` (a run in
flight, a red run the next merge fixes), `release-hold` (a deliberate human veto is the system working),
and any condition that failed because a **read** failed — an unread bump signal, issue list, manifest
list, grant, or diff — which the next run reads again. Empty on `ok` and on a no-op. The release
workflow turns a non-empty `standing` into an `::error title=Release stalled::` annotation naming the
refusing condition and detail (for `prerelease-trigger`, the workflow whose tag trigger refuses), a
summary banner, and a failed run (#784) — a stall must not sit green for days. A red release run no
longer blocks the ship that clears it: `colab ship` sets `workflow_run`/`schedule` runs aside from the
CI it reads (#503, `tools/lib/verify-runs.js`). A transient refusal stays a warning and green.
`colab release-status` flags the commonest case on its own, `headCandidate.state: no-final` —
candidates automatic, no final tag at all.

**`--auto` (#422)** is the release workflow's mode: the bump is computed with no human input and
`--bump`/`--reason` are refused beside it. Since the last final tag — fixes and chores → patch (any
commit at all owes one); a `feat`, or a switch-removal child (`role=remove`) closed since then →
minor; a breaking change → minor below 1.0, **major from 1.0**. Breaking is any of:

- **commits** — `!` or `BREAKING CHANGE:`;
- **the repo's guard** — `release.guard-run` (a command, run at the repo root with
  `COLAB_RELEASE_FROM` = the last final and `COLAB_RELEASE_SHA` = the commit; the working tree must
  be at that commit) or `release.guard-result` (a file an earlier CI step wrote). Either yields one
  JSON object, `{"breaking": true|false, "findings": ["<one line each>"]}` — the contract a repo
  plugs its own detectors into (a destructive schema, a config format, an API response). A non-zero
  exit, unparseable output or a missing file **refuses**: an unread guard is not a clean one;
- **exports** — a removed `package.json` `exports` subpath or `bin` name, or a line removed from the
  committed public-symbol list `release.exports` names (one per line, `#` comments; a rename is a
  removal plus an addition).

A major is refused unless `MIGRATION.md` at the commit has a heading naming the version
(`## v2.0.0`) whose section carries a non-empty `Measured cost:` line; that section is copied into
the tag. Every signal and detector result — breaking or not — is printed and written into the
annotated tag's `Signals` block, so the reason for the bump is recorded mechanically. Nothing merged
since the last final is a no-op (exit 0), as is the cadence window above.

**On `trunk: dev`** (+ `deploy: tag`, #429) the candidate is still cut on `origin/main`'s head —
there, the promotion merge — and `--json` carries `trunk`. The bump reads `<last final>..<merge>`
with merges skipped, which is exactly the trunk commits promoted since the last final: never the
merge subject, never trunk commits not yet promoted. A switch-removal child counts when its
`Closes #N` is in that promoted range rather than by its close date, because an issue closes when
it merges to trunk, not when it is promoted. `manifest-version` reads the promotion commit, so a
version bump must reach `main` through the promotion. Topology, not the subject line, says what a
promotion is: `colab promote --message` overrides the subject and a hand-run `git merge --no-ff`
writes git's own.

Without `--auto`, the bump is `release-status`'s suggestion since the last **final** tag (candidates skipped): fix →
patch, feat → minor, a breaking change → minor pre-1.0 and a refusal from 1.0 on. `--bump` may
override it to patch or minor with a `--reason`; the chosen bump, the override and every condition's
detail are recorded in the annotated tag's message. The tag is pushed to origin; if the push fails
the local tag is deleted again, so a refusal or a failure never leaves a candidate behind.
**The step from `0.x` to `1.0.0` is a recorded decision (#869).** On an open issue, the repo owner
writes `decision.md` with exactly one `First stable version: v1.0.0` line plus the reasoning, then
records it with `colab decision <N> --record --ruled-by "<owner's name>" --body-file decision.md`.
The line is read from the recorded `⚖ Decision recorded` comment (not the issue body). The repo
names the issue in `release.first-stable: <N>`. While the record is live — `decision-recorded` label,
a live trusted `⚖ Decision recorded` comment, not reopened — a `0.x` repo's next cut is
`v1.0.0-rc.N` on every route that cuts candidates, with the same checks (a breaking change still
needs `MIGRATION.md` for `v1.0.0`); on `library-fast` the cut makes a candidate for this one
version. Without a live decision (or with an unread or reopened one) the `0.x` → `1.0.0` step is
refused. The `v1.0.0` final is never automatic on any route: `release finalize` stops at
`candidate-ready` and hands over the human command. A tag or final at `1.0.0` or above spends the
decision. See [ADR 869](../docs/adr/869-first-stable-version-is-decided.md).

**Every cut publishes its GitHub pre-release** (#443) — before, only the release workflow's own
publish step made one, so a `release cut` run by hand left a bare tag with no release page. The
notes are the `release-notes` summary since the last final plus the tag's own message (bump,
signals, conditions), under `### Candidate record`; the release is `--prerelease --latest=false`.
A tag that already has a Release is left as it is (so the workflow's publish step, finding it, skips).
Publishing is best-effort: the tag is already on origin, so a failure is a warning — `--json`
`published: { ok, detail }`, `null` when nothing was cut — and never undoes the cut.

`schema-additive` is a heuristic and fails closed; it is not the §6 judgement about breaking
changes the commit types do not reveal, which the release notes still owe.

The handbook's own `scripts/release.sh` is the other half: it refuses a `-rc` version (candidates
come from here), computes its notes range from the previous **final** tag, and tags a final on its
version's newest candidate commit when one exists — and, when an agent has already tagged the final
through `colab release finalize`, resumes from its publish-and-reconcile step.

**The `next` channel (#445).** Every cut also fast-forwards the branch `next` — always the newest
candidate — to the candidate's commit (`tools/lib/release-channel.js`), pushed with `COLAB_RELEASE=1`
so `pre-push-guard` lets it through. Forward only, never forced: a `next` that is not an ancestor of
the candidate is refused and left where it is. Best-effort like the pre-release: the tag already
stands, so a failure is a warning and `--json` `channel: { channel, ok, action, detail }` says
`ok: false`. `--dry` reports the move it would make. CONVENTIONS.md §6, *Release channels*.

**Route `library-fast` — the cut is the final, nothing deploys (#590).** On a no-production repo
that declares `release.route: library-fast`, `release cut` — by hand or `--auto` — tags the **final**
`vX.Y.Z` on main's green head once a first final exists, publishes it as the latest GitHub Release,
moves `stable` and posts `Released in vX.Y.Z` on every issue it carries. `--json` says `final: true`,
`route: "library-fast"`, `deploy: null` — so the release workflow publishes it and its deploy job
stays skipped. `already-final` replaces `already-candidate` (a head already final is a no-op) and
`release-hold` is checked; nothing else from `deploy-tag-fast` below applies. On
`release.version-source: manifest` (the route's default) the version is the manifest's
(`decideManifestVersion`): equal to the last final is a **no-op**, never a stall; lower, a
pre-release, manifests that disagree, `0.x` → `1.0.0` without a live `release.first-stable`
decision (with one, the cut makes a `v1.0.0-rc.N` candidate and the final is a person's go), a
major without its `MIGRATION.md` section, or a breaking signal the bump under-declares (a major
from 1.0, a minor below) **refuses**; `--bump` has nothing to override there. No manifest stating
a version, or `version-source: tag`, computes the bump as for a candidate. A `final: human`
narrowing makes every final a human act, and `release-policy` says so by route name.

**Route `deploy-tag-fast` — the cut is the final (#446).** On a `deploy: tag` repo that declares
`release.route: deploy-tag-fast` with the operator's grant and a health gate
([`project.schema.md`](../project.schema.md#release--optional)), `--auto` tags the **final**
`vX.Y.Z` on main's green head — no candidate, no test period — publishes it as the latest GitHub
Release (`### Release record`), moves `stable` instead of `next`, posts `Released in vX.Y.Z` on every
issue it carries (#426, the same helper `release finalize` uses) and closes an open tracking issue
for the version. `--json` adds `final: true`, `deploy: { healthUrl, rollback }`, `grant: { issue,
ruledBy }`, `handoff` and `heldUntil`; the keys are present on every route (`final: false`, `deploy: null`,
`heldUntil: null` elsewhere), so the release workflow reads one shape. Without `--auto` it **refuses**: a final cut by
hand would reach production with no deploy job behind it. In place of `already-candidate` and on top
of every condition above:

| condition | refuses when |
|---|---|
| `spacing` | `--auto` only: the newest final (a human's counts) is younger than `release.final-spacing` (default and floor `1h`). A **no-op**: the first run after it tags main's head. When it is the **only** condition refusing, `--json` `heldUntil` names that moment (ISO), else `null`; the release workflow waits until then and cuts again (#849) |
| `already-final` | main's head already carries a final — a **no-op** under `--auto` |
| `final-grant` | `release.final-grant`'s decision issue does not resolve — the #441 reader, unchanged: recorded, trusted, not reopened |
| `release-hold` | an open issue carries `release-hold` — repo-wide, since this route has no candidate issue to put it on; an unread issue list refuses |
| `migration-grant` | a migration file changed since the last final and the version's tracking issue (`release: vX.Y.Z`) carries no migration grant. A non-dry run opens that issue when it is missing and posts the one human command once (`COLAB_HUMAN=1 colab migration-grant <N> --branch vX.Y.Z`); the next green run after the grant tags it |

The template's `deploy` job deploys the final in the same run and polls `health-url` for the
version — a tag pushed with `GITHUB_TOKEN` starts no `push: tags` workflow
([`templates/release-auto.yml`](../templates/release-auto.yml), *DEPLOYING IN THIS RUN*). A
container app can point that job at
[`templates/deploy-container.yml`](../templates/deploy-container.yml) instead (#452), the same
deploy a human-pushed final runs on route `deploy-tag`.
`release finalize` on this route always reports `no-candidate`: a candidate left over from an
earlier route is superseded by the next final, never finalized.

### Release finalize

`colab release finalize [--repo P] [--auto | --tag vX.Y.Z-rc.N [--answered-by N [--early]]] [--dry] [--json]` (#339)
takes the newest candidate — or the one `--tag` names — one step further under §6's release rung. It is run — repeatedly — by
the release workflow ([`templates/release-auto.yml`](../templates/release-auto.yml), `--auto`, daily);
the [`release-rung`](../skills/release-rung/SKILL.md) skill is the manual fallback that runs the same
commands from a coordinator session when that workflow cannot (#426). There is no
daemon: every run re-measures from git and GitHub, and the decision is `tools/lib/release-finalize.js`
(pure). Every run ends in exactly one `state`:

| state | meaning | exit |
|---|---|---|
| `no-candidate` | no `vX.Y.Z-rc.N` whose version is not final yet | 1 |
| `already-final` | the version is already tagged final; an open tracking issue for it is closed, and a `stable` channel left behind is fast-forwarded to it (#445) | 1 |
| `testing` | the test period has not ended, or a trunk run inside it is still in flight | 1 |
| `held` | `release-hold` is on the tracking issue, or on a superseded version's still-open one | 1 |
| `needs-new-candidate` | a regression was fixed after the period began, or (automatic-final row) trunk went red during it | 1 |
| `refused` | a required check failed that a later run may clear | 1 |
| `candidate-ready` | the final is a human act here: nothing tagged; `handoff` is the one command, also posted on the tracking issue | 0 |
| `finalized` | an annotated `vX.Y.Z` is tagged on the candidate's commit and pushed, the tracking issue closed, and every issue the version carries told `Released in vX.Y.Z`; the `stable` channel is fast-forwarded to it (#445) (with `--dry`: would be) | 0 |

**The per-candidate state contract** — stable; a downstream dashboard's release view reads it:

- **Candidates** are annotated `vX.Y.Z-rc.N` tags on origin whose message's first line ends
  `(colab release cut)` and whose commit is on `origin/main`. The newest open one (highest version,
  then highest `N`) is the candidate unless `--tag` names another open one (#548, below); a
  lightweight or hand-made one is refused, never finalized. The message also records the run that
  pushed the tag (`Cut-Run: <id>`, or `Cut-Run: none` for a cut by hand, #819), which `release
  finalize`'s `cut-run` check reads to tell that run from another that merely began at the same commit.
- **One tracking issue per version**, opened by the first non-`--dry` run for that version:
  title `release: vX.Y.Z`, body's first line `<!-- colab:release version=vX.Y.Z -->` (only the
  marker identifies it, and only at the body's start — leading whitespace tolerated; an issue that
  mentions the marker anywhere else is never adopted as the record, #575). `--json`'s `tracking.title`
  is the matched issue's own title, so a record that is not `release: vX.Y.Z` shows. Every `-rc.N` of the version reuses it. Two open ones for a version, or a
  closed one for a version not yet final, refuse rather than guess. Once a final is tagged, every
  open, un-held issue of a version *below* it is closed with a "superseded" comment — never earlier,
  and never a newer version's (#548: any open candidate may still be finalized by `--tag`).
- **Veto:** the `release-hold` label on it (a convention label — `colab labels --ensure`). No
  command removes it.
- **Regression:** a `blocked_by` edge on it (`colab blocked <tracking> --by <regression>`), read
  from `issues/<n>/dependencies/blocked_by`: open → `refused`; closed after the period began →
  `needs-new-candidate`; closed before → fine.
- **Test period** starts at the later of the candidate tag's tagger date and the issue's
  `createdAt`, and lasts the effective `release: test-period` (3 days by default). A human-final
  repo may declare `0d`: no period, and the human bar finalizes the newest candidate as soon as
  every other check passes (#549).
- **Events** are comments carrying `<!-- colab:release-event … -->` markers, each posted once:
  `candidate=<rc>` (the period starts), `state=candidate-ready candidate=<rc>` (carries the
  handoff), `state=finalized tag=<vX.Y.Z>`, `state=superseded by=<vX.Y.Z>`.
- **Released-in (#426):** once a final is tagged, every issue the version *carries* gets one
  comment `Released in **vX.Y.Z**`, marked `<!-- colab:release-event released=vX.Y.Z -->`.
  "Carries" is read from git, not the tracker: each GitHub closing keyword (`Closes`/`Fixes`/
  `Resolves #N`, any tense, optional colon) in a commit message in `(previous final, final]`,
  tracking issues excluded. The first version (no previous final) announces nothing rather than
  every issue ever closed. An `already-final` run finishes a set a crashed run left half-posted; the
  marker keeps every re-run from posting twice. `--json` reports it as `announced`
  (`{range, issues, posted, skipped}` — `skipped` is an issue the tracker could not read).

| condition | what it checks | blocks |
|---|---|---|
| `release-policy` | the rung row is a `released-*` row and the `release:` block is valid | always |
| `candidate` | a candidate exists, made by `colab release cut`, on `origin/main`; `--tag` names an open one (an older one is marked so, #548, and named with how many commits on `main` the final leaves out, #866) | always |
| `tracking-issue` | exactly one findable record for the version | always |
| `release-hold` | no hold on it or on a superseded open record | always |
| `regressions` | as above | always |
| `test-period` | the period has ended | automatic-final row, or an older `--tag` (#548) unless the human bar names it on a human-final row — reported, not required, on an early human final (#627) or that older `--tag` (#866) |
| `trunk-green` | every run created since the period began on `main` — and on `trunk:` too where that is another branch (`trunk: dev`, #437: there `main` gets CI only at promotions, so a `main`-only window is close to vacuous) — of the workflows that ran at the candidate (not `pull_request`), finished without going red — a `cancelled` one needs a later success; a read that hit its limit fails closed | automatic-final row, an older `--tag`, an early human final (read up to now, #627), and an older `--tag` under the human bar on a human-final row (read up to the final, #866) |
| `ci-green` · `full-suite` · `schema-additive` · `switch-dependencies` | §6's four candidate conditions, re-measured at the candidate's commit by the same code `release cut` uses | always |
| `heavy-lane` | #610, under every `integration-profile`: the heavy workflow (`heavy-workflow:`, default `ci-heavy.yml`) has a green run at the candidate's exact commit. Red refuses; not yet run or still running keeps the candidate `testing` (the release workflow starts it at each candidate). No heavy workflow at the commit → passes, nothing to gate | always, where a heavy lane exists |
| `cut-run` | #566: the run that cut the candidate — every workflow run at its commit in progress at the tag's date, minus the calling run, a cancelled one with zero jobs (a pending run displaced from the concurrency group), and a skipped one whose every job skipped (#749: a post-cut workflow gated off by its own `if: vars.<LANE>_CI` — neutral, named once as *skipped by its own gate*) — concluded `success`. A cancelled cutter is a failure: what it publishes after the cut (an image, a package) may not exist. An earlier green run at the same commit that cut nothing never vouches for it — `full-suite` sets the cancelled run aside as superseded (#461), this does not. A skipped cutter whose jobs ran or could not be read still refuses, without a re-run hint — the same `if:` skips a re-run again. #819: `release cut` writes the run that pushed the tag into its message (`Cut-Run: <id>`, or `Cut-Run: none` for a cut by hand), and a run of a `ship-ignore-workflows` workflow that is neither that run nor on the candidate's own tag is named and set aside, so a run that began at the same commit but cut nothing no longer refuses. A tag with no such record — cut before #819, or an id it could not read — sets nothing aside (refuse when unsure, as before), and the recorded cutter is counted even where it falls outside the window around the tag's date. No run around the cut (cut by hand) passes | always |
| `deploy-report` | #565: present only when a run at the candidate's commit failed **only** in deploy jobs (a job whose name contains `deploy`, e.g. the release workflow's *Deploy to staging*) while its build, test and publish jobs passed — jobs read lazily, and only once `ci-green`, `full-suite` or `cut-run` already failed. On a **human** final it is a report: those three conditions are re-read with that run counted as passed, so the release owner sees the failure without being blocked by it. On an **automatic** final it stays a gate: the three read the run as failed. A failed build/test/publish job, or jobs that could not be read, never qualify | never (informational) |
| `manifest-version` · `on-trunk` · `outranks-final` | #424's pre-tag checks (see *Release cut*), on the final `vX.Y.Z` | always |
| `final-grant` | #441: the decision issue `release.final-grant` names still carries a recorded, trusted, not-reopened ruling (`decision-recorded` label + live `⚖ Decision recorded` comment) | granted `deploy-tag` only; reported — failing takes the automatic final away (→ `candidate-ready`) |
| `migration-grant` | #441: no migration file (any, destructive or not) since the last final, or a live migration grant on the version's tracking issue bound to `vX.Y.Z` (`COLAB_HUMAN=1 colab migration-grant <tracking> --branch vX.Y.Z`) | granted `deploy-tag` only; reported — failing takes the automatic final away (→ `candidate-ready`) |
| `early-final` | #627, present only with `--early`: the human bar is met, the final is automatic by the row (not by `final-grant`), and the candidate is the newest open one. Its detail says how much of the period had elapsed | always, when `--early` is passed |
| `first-stable` | #869, present only for a `v1.0.0` candidate: the decision issue `release.first-stable` names still carries a live, trusted, not-reopened record whose body has exactly one `First stable version: v1.0.0` line. A withdrawn record leaves its `v1.0.0` candidates out of the open set; an unread one refuses the run | always for a `v1.0.0` candidate |
| `human` | human-final row, every route for a `v1.0.0` candidate (#869), and an early final: `COLAB_HUMAN=1` + `--answered-by` + `--tag` (the `adopt` gate's precedent) | reported; absent → `candidate-ready` |

The human bar never overrides a hold — on a human-final row the period is informational, also for an
older `--tag` candidate it names (#866), and `release: test-period: 0d` declares none (#549). Where it is met, the final's
annotated message records who answered. On a granted `deploy-tag` repo (#441) the final is automatic
only while both grant checks pass; the tag message then names the grant and its decision issue
(`Automatic final granted by: …`), and `--json` carries it as `grant: {issue, ruledBy}`. A human bar
there takes the human path, never the grant's.

**A `v1.0.0` candidate is always handed to a person (#869).** A live `release.first-stable` decision
sets the version to `v1.0.0`, never the final. On an automatic route the candidate still runs its
test period (3 days on `library-fast` too) and `trunk-green`; once it is clean `release finalize`
ends at `candidate-ready` with the handoff `COLAB_HUMAN=1 colab release finalize --tag v1.0.0-rc.N
--answered-by "<your name>"`, even under `--auto`. On `deploy-tag` the human bar is as it always was.
The tag message adds `Version decided by: release.first-stable -> decision #N, ruled by …`. A
reopened or deleted decision leaves open `v1.0.0-rc.N` candidates unfinalized (listed in `skipped`);
a tag at or above `1.0.0` spends the decision.

**An early human final (#627).** On an automatic-final row the period floor binds the machine, not a
person who answers for the release. `--early`, with the whole human bar (`COLAB_HUMAN=1` + `--tag`
+ `--answered-by` — refused before anything is read without it, and never with `--auto`), finalizes
the **newest** candidate before its period elapses: `test-period` is reported, not required;
`trunk-green` stays required, read over `[start, now)` — the elapsed part of the window; every other
condition applies unchanged (a hold still holds, a red run still owes a new candidate). The final's
tag message carries an `Early final:` line and `Finalized by: <name> (human bar: COLAB_HUMAN=1,
--early)`; the tracking issue's finalized comment and every "Released in" comment add
`Early final: answered by <name> after <N>h of the <M>h test period.`; `--json` carries
`early: {answeredBy, elapsedHours, periodHours, at}`. Refused (`early-final` fails) on a human-final
row, on a `final-grant` row (a human final there already skips the period), and on an older
candidate on an automatic-final row (#548's own-clock rule stands there; on a human-final row the
bar alone finalizes an older `--tag` candidate, #866). Run once the period has elapsed, it is an
ordinary human final with no early record.

**The final's Release page (#803).** The run that tags a final also publishes its Release page
itself — on GitHub as on a forge, marked latest, with or without a `downloads:` block — because a
final a person tags (early, or a human-final row) has no run to publish it, and `release-auto.yml`'s
downloads sweep exits at "No downloads: block" before it looks for one. Its notes are built like an
automatic final's: the `release-notes` summary since the last final, and — on GitHub — GitHub's own
generated notes appended below it (`gh release create --generate-notes`, #813), the same body
`release-auto.yml` and `release-tag.yml` produce. A page another publisher
already made is left as it is, and a create that races one is the same skip — this command only ever
creates, so it never fails or overwrites a page that is already there. `--json` carries
`published: {ok, detail}` — `null` when no final was tagged this run; a failure is a warning naming
the by-hand `gh release create` command, never an undo of the final.

**An older candidate by `--tag` (#548/#866).** On an active trunk every merge cuts a candidate, and
each starts its own clock — so a final that may only name the newest needs trunk to stop merging for
a whole test period. `--tag` therefore names **any open candidate**. An older one on an
automatic-final row is judged exactly as `--auto` judges it: `test-period` and `trunk-green` become
required on every row (read over its own window `[start, endsAt)`, so a red run after it closed is
about newer code), and `release-hold`, `regressions` and every pre-tag check apply as always — still
testing → `testing`, red inside its window → `needs-new-candidate`. On a human-final row, without
the bar the same own-clock rule applies; with the human bar a person's yes counts for the exact
candidate it names (#866): the older candidate is finalized also before its period ends,
`test-period` is reported not required, and `trunk-green` stays required over its window from start
up to the final (red inside it → `needs-new-candidate`, pending → `testing`); a hold, a regression
and every pre-tag check still stop it. The candidate verdict names the newer open candidates and how
many commits on `main` the final leaves out; `--auto` does not change
([ADR 866](../docs/adr/866-a-persons-yes-names-its-candidate.md)). The newest candidate keeps the
human row's rule (period informational, `0d` allowed). The newer candidates stay open for the next
version: a final closes only the records of versions below it.

**`--auto` (#423)** is the release workflow's daily run, and changes only *which* candidate is
judged. Without it, the newest candidate is the one judged — so on a repo cutting a candidate every
day, its period never elapses and no candidate ever finishes one. With it, on a route whose final is
automatic, the open candidates are walked newest-first and the **newest one whose own test period
has elapsed clean** is finalized: each candidate on its own clock (its own tag date, its version's
tracking issue), a newer candidate never restarting an older one's, and `trunk-green` read over
that candidate's own window `[start, endsAt)` — a red run after it closed is about newer code. Younger
candidates are listed under `skipped`; a superseded record is closed only for a version *below* one
just tagged. `release-hold` and the regression rule are unchanged — a hold on any open record stops
the run. On `deploy-tag` it never tags: it stops at `candidate-ready` and posts the one command,
number pre-filled. `--auto` never combines with `--tag`/`--answered-by`, and `testing`,
`no-candidate` and `already-final` exit 0 under it — nothing to do yet is the workflow's ordinary
output.

**Why no final (#468).** A run that makes no final says why. `--json` carries `why: { line, next }`
(`null` once a final is tagged or the version is already final) and `next: { tag, endsAt, hoursLeft }`
— the **testing** candidate whose own period ends soonest, i.e. the one that finals first if nothing
goes red; each `skipped` entry carries `detail` (the one check that explains its state,
`<condition>: <detail>`) and `endsAt`. Without it, a run that falls back to reporting the newest
candidate (because none elapsed) reads exactly like "only the newest candidate is considered". The
release workflow prints the line and up to ten other open candidates in its summary. The walk also
skips, without a full judge and without counting toward its judged-candidate cap, every older
candidate whose own window holds a red trunk run it already saw (`trunk-green`'s `redAt`,
`windowHasRed`) — one red run on a repo cutting several candidates a day otherwise used up the cap on
candidates all owing a new candidate, and the walk stopped before the older clean one. That skip
assumes the red run's workflow vetted the older candidate too, so it can only delay a final, never
make one.

### Release npm

`colab release npm [--repo P] [--json]` (#433) is the one input of
[`templates/release-auto.yml`](../templates/release-auto.yml)'s `npm` job: the workflow asks it
rather than parse `.github/project.yml` in shell, so the `release:` block has one reading
(`tools/lib/release-policy.js`). It publishes nothing and reads no network.

`--json` prints `{ publish, dir, gate, package, why, findings }`. `publish` is true only when
`release.npm` and `release.npm-gate` are both declared, valid, on route `public-tool`, and
`<npm>/package.json` names a package that is not `"private": true`. Exit 0 with a verdict either
way (publishing, or nothing declared); exit 1 when the npm keys are declared but cannot publish —
the workflow turns that into a warning and no npm publish, never a failed release. Repository
visibility is the workflow's check, not this one: the file does not say it.

### Templates

`colab template` copies a handbook workflow template (`../templates/*.yml`) into a repo
and **prepends a version stamp** — `# colab-handbook: <name> @ <version>`, where the
version is `git describe --tags` in the handbook checkout, pre-release tags excluded
(`tools/lib/release-tag.js`, #334; `v0` before any release tag). With no
name it lists the available templates; it refuses to overwrite an existing destination
unless `--force` (and prints a `diff` hint instead). The stamp exists so
`../audit/audit.mjs` can later tell an adopter that the source template has changed since
they copied it — copy-and-own with a reconciliation trail, never a remote call. Making
copy+stamp one command matters because a manual stamp is the step people skip.

A `ci-*` template is written with the repo's own protected refs (#526,
`lib/template-trunk.js`): the template names `main`/`dev` in `concurrency` and the `dedupe`
guard; the copy names the descriptor's `trunk:` (plus `main` where a promotion into it
releases), and the command prints what it wrote and what it could not find. It then lists
the repo's other workflows that also run on push — keep, merge or delete, the person decides.
`colab update` renders the same way, both to recognise a pristine copy and to refresh one.

### Update (the outward sweep)

`colab template` is how a repo *adopts* a template; `colab update` is how the machine finds out
which adoptions have gone stale, and refreshes the ones it can prove are safe.

It is an **outward sweep**, not a broadcast. The handbook cannot push to consumers — the fleet
registry is machine-local and deliberately uncommitted (this repo is public; a list of private
repo paths is not something to publish). So the sweep runs *from* the machine holding the list.

```sh
colab update                 # report on every registered repo (read-only)
colab update my-repo         # limit to one repo (abs path, or a trailing path segment)
colab update --apply         # write the refreshable copies
colab update --quiet --json  # for a scheduled run
```

Each stamped artifact is classified. The two git reads that matter are performed against the
handbook's own history — **the classification never compares version strings alone**:

| state | meaning | `--apply` |
|---|---|---|
| `current` | the stamp is the handbook's version, **or** `git log <stamp>..HEAD -- templates/<name>` is empty — the template genuinely has not moved | — |
| `behind` | the stamp is older, the template really changed, **and** the copy still matches `git show <stamp>:templates/<name>` — i.e. pristine | **rewritten** |
| `diverged` | the copy does *not* match the template as of **its own stamp**: hand-edited | **never written** |
| `unstamped` | its **content** carries text only our templates contain, but there is no stamp: lineage unknown, so replacing it could destroy edits nobody can see. The row names the template the evidence points to | **never written** |
| `unrelated` | its **name** matches a template but its content carries none of it — the repo's own file, reported only so nobody re-copies over it | **never written** |
| `n-a` | not assessable, always with a stated reason (an `owner/name` slug has no working tree here; a stamp from a tag this checkout lacks; an unknown template name) | — |

Getting `diverged` right is the crux, and it is why the tool reads the template **at the old
tag** rather than only the current one. Comparing a copy against today's template would label
every out-of-date copy "hand-edited" and make the safe/unsafe distinction meaningless.

**What it deliberately will not do:**

- **Never commits, stages or pushes.** Every repo has its own tier and trunk rules; committing
  into a Tier A repo's `dev` would have this tool violate the handbook it enforces. It writes
  files into the working tree and stops — review with `git diff`, commit through that repo's flow.
- **Never treats a filename as provenance.** "Copied from us" is decided by content that only our
  templates contain — step names we coined, not the vocabulary of the stack. A file that merely
  shares a template's *name* is `unrelated`, and the report says so instead of suggesting a
  re-copy: advising `--force` on a file we cannot attribute would overwrite work that never came
  from here. (Both misfires we shipped were stack vocabulary — a framework's codegen command and a
  third-party tool's download URL.)
- **Never rewrites a `diverged` copy**, even with `--apply`. Copy-and-own ([§7](../CONVENTIONS.md#7-ci-and-toolchain)) makes local edits
  legitimate; a tool that silently overwrote them would destroy the principle it serves.
- **Never rewrites the CLAUDE conventions block.** That block is a *fragment* pasted into a
  larger hand-written file, and the template ships placeholders the adopter fills in (`<A|B>`,
  `<dev|main>`). A correctly adopted block therefore never matches byte-for-byte — divergence is
  undecidable — and regenerating it would replace a repo's real tier and trunk with angle
  brackets. It is classified (`current`/`behind`) and handed to a human to re-paste.
- **Skips the handbook itself**, which is a guaranteed false positive: a stamp means "copied from
  version X", and this repo *is* X.

A refreshed file is byte-identical to what `colab template <name> --force` would have written —
`update` is that command applied only where it can prove the copy was untouched.

**The frozen CLI is reported alongside the fleet**, as one line before the table. Same question
(is a stamped copy behind?), same git read (`git log <stamp>..HEAD -- tools/colab tools/lib`) — so
a release that changed no CLI code does not mark the machine stale. It is the one stamped artifact
that lives in no repo, and the one whose staleness nothing else would ever surface: a service goes
on running the old CLI quite happily, which is what freezing it was for. States are `current`,
`behind`, `n-a` and `absent` (no frozen copy installed at all). There is no `diverged`: a template
copy is copy-and-own and its edits must be protected, while the frozen copy is a cache of this
repo's own tool that `install.sh` overwrites wholesale.

It is **reported, never written** — not even with `--apply`. Re-freezing swaps the toolchain a
live service is executing, so it stays a human act (`./install.sh --tools`). Run `colab update`
*from* the frozen copy and it refuses: that copy has no handbook history to compare against, and
an "untagged handbook" report would have been technically true and completely misleading.

Exit code is **1 when anything is `behind`** — the frozen copy included — so a scheduled run
alerts on a stale CLI exactly as it does on a stale workflow. 0 otherwise.

### Register (fleet registries)

There are two machine-local registries under `~/.colab/` (honoring `COLAB_HOME`):

- `repos.txt` — the audit fleet list, read by `../audit/audit.mjs`.
- `config.json` `repos[]` — the reserved-ports aggregation source used by this CLI.

They serve different tools, so they used to be hand-edited separately — the exact
two-places-drift disease this handbook exists to kill. `colab register` writes **both** in one
act (dedup, atomic, under the same lock):

```sh
colab register                 # register the current repo (its git toplevel) into both
colab register /path/to/repo   # register an explicit repo (must be a git repo; non-git refused)
colab register /path/to/repo --remove   # remove from both
colab register --list          # show every registered repo and which registry knows it
```

`--list` marks each repo `T` (in `repos.txt`) and `C` (in `config.json`). A **local path in only
one** registry is drift and is flagged with a fix hint; `--list` exits non-zero when any drift
exists (scriptable). Owner/name **slugs** are audit-only (they can't be a local port-scan root),
so they show `n/a` in the `CFG` column and are never counted as drift. Registering a
one-registry-only repo re-syncs both ("drift healed").

## Releasing the handbook itself

The handbook ships **no** `release-tag.yml` workflow of its own (that file is a *template* it
hands to other repos). Its release path is `scripts/release.sh`:

```sh
sh scripts/release.sh vX.Y.Z ["optional headline sentence"]
sh scripts/release.sh vX.Y.Z --dry    # run every guard + print the plan, change nothing
```

It guards (version shape, tag not already present, clean tracked tree, on `main`, `main` ==
`origin/main`), then tags, pushes the tag, publishes a GitHub Release whose body comes from
`colab release-notes`, and finally runs `../audit/audit.mjs` as a **fleet reconciliation report**
under a `── Reconciliation @ vX.Y.Z ──` banner. Audit findings are advisory — the release still
succeeds and the script exits 0 when the release steps themselves succeeded.

## Phase B autonomy ladder (`colab ship` + `pre-push-guard`)

`colab ship` is the **one sanctioned door** for `code-ship` — squash-merging a finished
session branch into the repo's trunk. It exists so an agent can close the loop *only where a human
has granted it*, and so a rogue agent can never raw-push trunk.

### Autonomy is granted by the repo, not the caller

The repo's `.github/project.yml` carries an `autonomy:` field:

```yaml
autonomy: auto-trunk   # colab ship may squash-merge session branches into trunk
# autonomy: manual     # (or absent) — ship refuses; a human runs Phase B
```

`auto-trunk` is the *only* value that enables `ship` for any change. Anything else (or absent) → ship
refuses, with one exception it computes itself: a **docs-only** diff (#345) — every changed path is
`.md`/`.mdx`/`.txt` or under a top-level `docs/`; none is `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`
or under `.claude/`, `.github/`, `.githooks/`; no binary (except a `.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`/`.svg`/`.pdf`
under `docs/`, #606), no symlink, not empty. The caller cannot
assert it and nothing widens it ([CONVENTIONS §2](../CONVENTIONS.md#autonomy--the-docs-only-exception-345)). The same
classification lands a docs-only change **without waiting for CI** — branch run not required (a red one
still refuses), trunk CI on a docs-only tip read at the newest code commit, a secret check on the added
lines first; `ci-docs-skip:` lists paths a suite reads, `off` turns it off ([CONVENTIONS §4](../CONVENTIONS.md#docs-only--no-ci-wait-606), #606). And
one door for a person (#525): a human running `ship` at an interactive terminal (not an agent shell;
ship asks `proceed? [y/N]`), or with `COLAB_HUMAN=1 --answered-by <name>`, is the go — every other
precondition still runs, and the 🚢 comment records the door
([CONVENTIONS §2](../CONVENTIONS.md#autonomy--the-human-door-525)). An unattended refusal prints
both commands. This
gate has **no override** — `--force` does not exist on `ship`. Autonomy is a property of the repo a
human configured, never a flag the caller can pass. `ship` **never** touches `main` when `trunk ≠
main`, **never** tags, and **never** promotes — those belong to `promote` and CONVENTIONS §6's release rung.

**The caller here need not be a human-opened session.** A scheduled driver — a per-repo autopilot
that ships and triages on a cadence — is a legitimate caller of `ship`, subject to this identical
gate and no other: `auto-trunk` grants it exactly as much as it grants any agent, and it still never
promotes or tags. See [*Scheduled drivers*](../CONVENTIONS.md#scheduled-drivers--provenance-and-autonomy-meet-a-caller-that-is-not-a-person)
for the additional properties a scheduler owes on top of this gate (excluding `agent-filed` work by
default, spawning ordinary sessions rather than writing to the tracker itself, and telling a
self-clearing blocker apart from one only a human can clear).

### The gated sequence

Each step is checked; any failure aborts **before the push**, so trunk is never left half-shipped:

| step | what | abort condition |
|---|---|---|
| a. autonomy | repo grants `auto-trunk`, or the diff is docs-only (#345, computed, re-measured after B0), or a person runs it through the human door (#525) | none → refuse, naming the human's command (no override) |
| a′. resolvable | the session's recorded branch resolves to a ref (locally or on `origin`) | it does not → refuse: everything below is keyed to that name, and a record nothing can act on silently costs the `Closes` |
| a″. claim sanity | the branch resolves to at least one claimed issue | zero → **loud warning** (the squash will carry no `Closes #N`); zero **and** some claim in the repo names an unresolvable branch → refuse, because "no claims" is then a broken lookup |
| b. preconditions | reported as a ✓/✗ table | any ✗ → abort |
| | · trunk CI alive **and** green (`gh run list --branch <trunk> -L 1`) | not `completed`+`success`, UNLESS every claimed issue holds a valid `colab ci-grant` over trunk's CURRENT red sha (#105, below) → human must run Phase B (billing fail-to-start counts as ✗ regardless — never exempted, see below). **No run at trunk's head** is re-read once by commit before it counts (the branch-filtered list was measured returning nothing for a sha whose green run existed, #413); still none on a sha committed under 10 minutes ago → self-clearing (its run may not exist yet), older → human-gated. `COLAB_DEBUG_CI=1` traces what an empty branch-filtered read actually returned |
| | · **no new migration files** on the branch (`database/migrations/`, `prisma/migrations/`, plus every `project.yml` `migrations:` prefix — trunk's and the branch's, #383) | any present, UNLESS every claimed issue holds a valid `colab migration-grant` for this branch (#98, below) → human must run Phase B |
| | · trunk checkout is on trunk and clean | wrong branch / dirty tracked tree |
| | · the local merge target agrees with `origin/<target>` (#322) | **behind** → self-clearing, the remedy is one `git merge --ff-only`; **ahead / diverged** → human-gated: those are unpublished commits on a push-guarded branch, to be moved onto a session branch, never published from there. Unmeasurable (no `origin`, fetch failed) is a ✗ too — a merge that cannot be pushed is the state this row exists to prevent |
| c. B0 sync | merge trunk **into** the branch | conflict in a **non-generated** file → abort (hand-merge); generated-only conflict → the repo's `.colab/hooks/pre-ship` regenerates, else abort |
| d. B1 squash | re-verify CI green, then squash-merge branch → trunk | CI no longer green / squash fails |
| e. B2 push | push trunk with `COLAB_SHIP=1` in the env | push rejected → the squash is **rolled back** to the target's pre-merge sha (#322), so nothing is left locally that only a guard bypass could publish; the branch still carries the work, so `colab ship` is re-runnable. Rollback impossible (something else moved the target) → says so and prints the exact `reset --hard`, never an environment variable |
| e2. post-ship | trunk targets only: run the repo's `.colab/hooks/post-ship` on the trunk checkout (re-install deps, migrate, restart). With no hook, a merge that changed a dependency lockfile warns, naming the install command | **never aborts** — the push already landed (#304) |
| f. B3 teardown | `colab worktree rm` (releases claims + ports + `✅` comments) unless `--keep-worktree`; claims with **no** worktree are released through `colab release` (#319). The **branch is kept**; `--delete-branch` removes it local + remote. A **Refs-only** ship deletes it unless `--keep-branch` (#368) | branch deletion is best-effort — a failure warns, it never fails a ship that already pushed |
| g/h. B4 + summary | verify each issue auto-closed; post `🚢 Shipped to <trunk> by colab ship — <sha> · implemented by session <claim holder> · shipped by session <shipper>` — one clause `implemented and shipped by the same session <x>` when they are one session, `shipped by: unknown` when the shipper passed no identity (#372; evidence-close comments carry the same suffix) | non-closing issues are reported, not fatal |

#### Batch landing — `colab ship --batch` (#373)

Opt-in per repo: `ship-batch: <N>` (1–8) in `.github/project.yml`, plus `autonomy: auto-trunk`
and a CI workflow whose `push: branches:` includes `'ship-batch/**'`. Absent or `1`, every
`--batch` call declines and the sequence above is untouched.

```sh
colab ship --batch fix/a-11,fix/b-12,fix/c-13 [--split] [--dry]
```

| step | what | outcome |
|---|---|---|
| wiring | a workflow fires on a `ship-batch/**` push (static read of trunk's `.github/workflows`) | none → **exit 4**, the refusal line, then `→ SERIAL: …` |
| trunk CI | green at its head — read with **no** cure/grant door | red → exit 4 (the doors are per member); still running → **exit 3** |
| members | each: pushed head = local head · its own `ship --dry --json` ok · an ordinary auto-trunk squash into trunk · `green` at its own head (or no run can arrive) · edits no workflow. File-disjoint first, capped at the batch size (N, or the adaptive step — below) | none → exit 4 |
| build | trunk head + one squash commit per member (own `Closes #N`, `Ship-Batch:` trailer) in a throwaway detached worktree; a member conflicting with those already in drops to the next batch → push `ship-batch/<trunk-sha7>` | **exit 3** — wait on the combined run, then run the same command |
| verdict | every run at the batch head: pending → exit 3 · red on attempt 1 → exit 4 with `gh run rerun <id> --failed` for a `red:infra` (ref kept), and — two or more members — the `--split` command for a `red:finding` · red again, or `--split`: two or more members → **split** (#557): the same ref is rebuilt with the first half, exit 3; one member → exit 4, ref deleted · green → land | |
| land | trunk not moved → `merge --ff-only` + a plain, non-forced push; a rejected push rolls back and exits 3 (rebuild on the next call). Trunk moved but gained **only docs** (#830) → the tested batch is **kept**: `merge --no-ff` onto the new tip, same non-forced push. Then the ref is deleted, post-ship runs once, and each member gets B3–i2 with its own squash sha; the 🚢 comment names the combined run | **exit 0** |

A trunk that moved since the batch was built deletes the stale ref and rebuilds on the new head —
nothing untested ever reaches trunk. **Except when the move gained only docs** (#830): if every path
trunk gained since the batch's base is docs-only (`lib/docs-only.js`; a `ci-docs-skip:` path does not
count, and `ci-docs-skip: off` disables the rule), the batch's combined run is green, and the batch
merges cleanly onto the new tip leaving a tree that differs from the tested tree only in those gained
docs paths, the tested batch is **kept** — merged (`--no-ff`) and pushed — and its evidence names the
tested commit and the docs paths gained after it. A kept batch whose run is still in flight waits
(exit 3) rather than being deleted; any failed git read, a non-doc path, a conflict, or a tree that
differs in anything else rebuilds as before. The same rule applies to a chain root named by `--onto`;
a child of a kept root waits on it, and once the root lands by merge the child's own `--onto` call
finds the kept child and lands it the same way — no rebuild, no second combined run. While trunk's
own run for a landed batch head is still in flight, `ship`'s trunk-CI row accepts the batch ref's green run for that same sha, only when the
workflows firing on a trunk push and on a `ship-batch/**` push are the same set.

A member dropped at build is recorded on the batch head as `Ship-Batch-Dropped: <ref>
<branch>@<sha> <class>` (`conflict` · `generated-no-hook` · `hook-failed` · `hook-markers` ·
`squash-failed` · `empty` · `message` · `commit-failed`), one line per drop in the last member's
trailer block — only when the batch is built; a build that collapses to serial pushes nothing (#554).

**Adaptive size** (#557, `ship-batch-steps: 2,4,8`). Each batch head also carries
`Ship-Batch-Size: <s>` — the step it was built at — or `Ship-Batch-Size: <s> red` on a split half
(always written on a split, whether or not steps are declared). The next build reads the newest one on
trunk's first-parent log (`git log -1 --grep`): green → the next step up, `red` → the next step
down, none → the smallest step. Absent or malformed steps → a fixed size of `ship-batch`, and no
size trailer on an ordinary build.

**Tuning the knobs — `colab batch-stats [--since 30d] [--json]`** (`lib/batch-stats.js`, #554). Read-only,
from git + CI only: trunk's first-parent log in the window, and the repo's runs over REST, one query
per UTC day (a filtered run list stops at 1000 rows; a day that still hits it is named). Reports
batches landed and their fill, combined-run builds (first-attempt green, green after re-run, red,
pending), red builds and how many members then landed serially (an unlanded build's commits are
read through the compare API), drops by class and the eviction rate, **missed partners** — a serial
landing while another change landed later was already green at its head, or went green inside this
landing's trunk-CI cycle (a near miss, with the wait from the lone change's own green that would have
caught it) — and queue wait, green-at-head → landing. A partner is judged at that moment, never at
its final head: a serial ship syncs the other branches, so every final head post-dates it. The
cycle ends at the trunk run's last update or the next landing, whichever is first (a re-run moves
`updated_at`). "Green" is the branch's own CI, not every ship gate, so a branch held for review
counts as a missed partner — read the pair list in `--json` before treating it as lost throughput.

#### If `ship` exits non-zero — establish which step it reached, don't guess

The gated sequence above promises the abort case: "any failure aborts before the
push, so trunk is never left half-shipped." It says nothing about the case an
operator actually has to reason about — **the process exited non-zero and gave no
usable signal for which side of the push it died on.**

Observed once: `colab ship` exited **144** (128+16 — death by signal, not a code
path the CLI itself returns; the handler only ever yields `0` or a caught error's
`1`) having printed **nothing at all**, not even the header line a `--dry` run on
the same branch printed immediately. So the exit code alone is not self-describing
— "aborted safely, re-run it" and "fully shipped, re-running would double-merge
the same content" are both plausible, and they call for opposite next actions.
**Never re-run on a guess.** Check, in order — the sequence is ordered, so the
last completed step bounds what did and did not happen:

1. **Is the squash on the local target, and on the remote?**
   (`git log --oneline -1 <trunk>` locally and `git log --oneline -1 origin/<trunk>`
   — the push, step e, is the pivot: before it, nothing is shared.)
2. **Is the worktree gone** from `git worktree list`, and its record gone from
   `colab worktrees`?
3. **Is the claim released**, and is the issue closed with its `🚢 Shipped`
   evidence comment posted?
4. **Is CI green** on the new target sha?

A posted `🚢 Shipped` comment (the sequence's *last* step, g/h) means every step
before it ran — so a "yes" on (3) settles all of it without needing (1)/(2)
separately. Treat this as the recovery procedure, not a special case: re-running
`ship` after a genuine partial failure is correct and re-running it after a
successful ship whose reporting tail died is a second merge of the same content —
the check above is what tells the two apart.

#### Migration grants (#98) — the one narrow, human-created exemption

The no-new-migrations precondition is right by default — a schema change merged into trunk is
pulled by every other worktree next, and where dev data is shared a bad one costs everyone at
once. But it makes one legitimate class of work permanently un-shippable without a person: an
issue whose entire deliverable IS a schema change. Under a scheduled driver such an issue gets
coded and wrapped unattended, then parks forever, every tick.

A migration grant is the narrow yes: **per-issue, branch-bound, human-only, expiring.**
Deliberately *not* a repo-level or tier-level switch — a repo-level key gets set once and then
silently covers schema changes nobody actually reviewed.

```sh
# grant #98's branch an exemption — requires COLAB_HUMAN=1, exactly like colab promote
COLAB_HUMAN=1 colab migration-grant 98 --branch feat/schema-98

# revoke it — same bar, restores the gate the same minute
COLAB_HUMAN=1 colab migration-grant 98 --revoke

# see every grant outstanding right now (read-only, no COLAB_HUMAN needed)
colab migration-grant --list
```

Required properties, and how each is met:

- **Human-only to create.** `colab migration-grant` refuses (exit 1) unless `COLAB_HUMAN=1` is set
  — the identical bar `colab promote` holds a production promotion to, and the check runs
  *before* any network call. No flag, no `project.yml` field, and no inference from an issue's
  content, age, or park count can produce a grant. Revoke carries the same bar.
  (`colab place release`/`--force acquire` on someone else's hold uses this same
  `COLAB_HUMAN=1` bar — see *Place-claims*, CONVENTIONS.md; #136.)
- **Bound to one issue AND one branch.** The grant is a `migration-granted` label (index +
  GitHub's own write-permission check — a drive-by public commenter cannot manufacture one) plus
  a comment on the issue carrying the exact branch name (a label alone cannot: GitHub caps label
  names at 50 characters). `ship` honors a grant only when the comment's branch matches the branch
  being shipped. The name must resolve to a ref, except a final version (`vX.Y.Z`) on the issue
  whose release tracking marker names exactly it (#677) — the grant a release hand-off prints,
  minted before the version is a tag; the release gate reads it against the version.
- **Expires.** The instant the issue closes — `ship` reads the issue's live `state`, not a
  separate expiry date. A grant can never become standing permission that outlives the work it
  was reviewed for.
- **Visible from any machine.** Both the label and the comment live on the tracker, exactly like
  the `deps-checked` readiness marker — `ship` may run on a different machine than the one that
  granted, so nothing here is written or read local-only. Without a usable `gh` and not on a
  configured forge remote, every `migration-grant` subcommand refuses rather than write (or read)
  something invisible to the machine that will later run `ship`. On a Forgejo/Gitea forge remote
  (#872), `ship` reads grants through the forge engine, while `migration-grant` writes nothing: it
  prints the exact comment body (stdout) and the applying steps (stderr) — the grant comment and
  `migration-granted` label are added by hand in the forge UI. `--revoke` prints the label removal
  and receipt. `--list` and release-version bindings refuse on a forge; grant a branch instead.
- **Covers the whole ship set, not one member of it (requirement 5).** `ship` validates the grant
  over **every issue the branch carries** (`--issues`, never narrowed by `--refs`) — a migration
  cannot be mechanically attributed to one member of a group branch, so if any claimed issue
  lacks a valid grant for this branch, `ship` still refuses. One granted issue never smuggles an
  unreviewed migration in for its siblings.
- **Revocable, and auditable afterwards.** `--revoke` removes the label first (the gate is
  restored the same minute) then posts a revoke receipt — answerable later who authorized which
  schema change, when, and for which branch, straight from the issue's own comment history.
- **Reviewable while outstanding.** `colab migration-grant --list` shows every issue with a live
  grant right now, the branch it is bound to, who granted it, and when.

**Round-trip proof on a forge (#872).** A Forgejo commit status alone cannot prove a job ran
(skipped maps to `success` with `Has been skipped`, and any write token can post a status). R reads
the run, raw statuses and `/actions/tasks`; only a runner task at the head whose run is finished,
whose status is clean (or absent with a successful run), and whose job is not a reusable `uses:`
call can pass. A dispatch-only repo defines no leg and cannot pass R; an unread result or page-cap
hit refuses. A branch editing any workflow folder (`.forgejo/workflows/`, `.gitea/workflows/`,
`.github/workflows/`) cannot pass R and ships on a human grant. The ACL and grant readers use the
forge's label actors, permissions and UTC-normalised comment timestamps.

**Nothing else changes.** CI green, claim corroboration, the trunk-checkout check, and the
hand-merge conflict check all still run in full on a granted branch — a grant only ever widens
the *one* precondition it targets, never reads as blanket authority. On a fully-granted branch the
`no new migrations` row in the precondition table reads ✓, exactly as if there were no migration
at all; a partially-granted branch still reads ✗ `human-gated`, naming which issue is missing a
grant. See `colab migration-grant --help` for the full command reference.

#### Machine-level reviewer policy (#598)

Whether a bound reviewer may grant migrations is usually one decision made by whoever runs the
repos, not a separate one per repo. On a machine that runs a set of repos, a human records it once,
in that machine's colab config:

```sh
COLAB_HUMAN=1 colab config set migration-grant reviewer [--by <name>]   # human-only, like minting a grant
colab config show                                  # prints the machine value, who set it and when
COLAB_HUMAN=1 colab config set migration-grant unset                    # withdraw it
```

- **Precedence:** a repo's own `migration-grant:` beats this machine's value, which beats the
  default `human`. `migration-grant: human` in a repo opts it out, and the mint refusal says so.
- **Where it lives:** `policy["migration-grant"]` in `config.json` — `{ value, by, at, host,
  machine }`. The `machine` id binds it to the machine that wrote it: a copied or synced config
  reads as unset elsewhere. A record that is malformed, unreadable or foreign fails closed to
  `human`, and the refusal says why.
- **Reach:** this machine only. A ship run on a machine where nobody set it resolves to `human`.
- **Where it is read:** by `colab migration-grant` (mint and `--list`) and by `colab ship` on its
  migration path, all through `tools/lib/grant-policy.js` `effectiveGrantPolicy`. A console on the
  same machine imports that same function, so it never computes a different answer than the gate.
  `--list --json` and ship's `--dry --json` name the source: `repo`, `machine` or `default`.
- **The owner-level record (#596) is retired.** It was a marker comment in `<owner>/.github`
  accepted from any org member, and the shared account agent sessions post from usually is one.
  No gate reads it; `colab owner-policy show` still prints it, marked not honoured, and
  `colab owner-policy set` refuses. Why: `docs/adr/539-migration-rationale.md`.

#### CI grants (#105) — the one-shot door through a genuinely red trunk

A red trunk usually means "don't merge" — but when the candidate branch's entire content IS the
fix, that becomes a real deadlock: the fix cannot reach trunk without shipping, and shipping
requires the green the fix would produce. This is a DIFFERENT case from the one `CONVENTIONS.md`
already covers under "ask by commit, not by recency" (#92) — that fix resolves a FALSE red (a
cancelled `cancel-in-progress` straggler); this is the untreated, GENUINE red.

A CI grant is the same shape as a migration grant, on purpose — same precedent, same solution — but
it is strictly MORE dangerous (a bad migration grant merges one reviewed schema change; a bad CI
grant merges into a repo whose own test suite is known-failing), so it carries two guards the
migration grant does not need:

```sh
# grant #105's branch an exemption over trunk's CURRENT red sha — requires COLAB_HUMAN=1
COLAB_HUMAN=1 colab ci-grant 105 --branch fix/red-trunk-ci-grant-105

# revoke it — same bar, restores the gate the same minute
COLAB_HUMAN=1 colab ci-grant 105 --revoke

# see every grant outstanding right now (read-only, no COLAB_HUMAN needed)
colab ci-grant --list
```

- **Human-only to create, identical bar.** Same `COLAB_HUMAN=1` check, same "before any network
  call" ordering, same test coverage (no skill in this repo ever sets it) as `migration-grant`.
- **Bound to one issue, one branch, AND the red trunk sha it was reviewed against.** A migration
  grant only needs the first two. This one also expires the instant trunk's head moves — granted-
  and-consumed by this exact ship, or moved for any other reason — because a grant surviving into a
  DIFFERENT red was never reviewed against that failure.
- **Evidence is MEASURED, never asserted.** Creating a grant requires a completed, successful CI
  run for the branch's own current head (the identical "ask by sha" check `ship` itself uses).
  `--evidence-run` is a recording-only pointer for the audit trail; it never substitutes for the
  measured run. No branch run yet? Open a PR (`gh pr create`), let CI finish, then re-run.
  `colab ship` closes that PR once the branch lands (#584) — no one has to close it by hand.
- **Never stacks.** Creating a grant refuses outright against a green trunk (nothing to exempt),
  and refuses again if a PRIOR CI grant already merged something and trunk has been red
  continuously since — fix trunk by hand, or revert the bad merge, instead of granting again.
- **Visible from any machine, covers the whole ship set, revocable and auditable, reviewable while
  outstanding** — identical properties to the migration grant. A grant-authorized merge additionally
  carries a `CI-Grant: #N branch <branch> over-red <trunk>@<sha> evidence <sha>` trailer in the
  squash commit itself — belt and braces with the tracker comment.
- **Scoped narrowly, mechanically so.** This exemption covers ONLY the trunk-CI-green precondition,
  wired through exactly one integration point (`shipCiCheck`) so it cannot accidentally widen. It
  never touches the migration gate, claim corroboration, the trunk-checkout check, the hand-merge
  conflict preview, or `colab promote`. It is also TRUNK-ONLY — an integration line's red already
  borrows trunk's advisory verdict when the line has no runs of its own, and this feature does not
  widen that.

**Nothing else changes.** On a fully-granted branch the `trunk CI green` row reads ✓ with a detail
naming the override, the issue, the red sha, and the evidence run — a partially-granted branch (or
one with no runs at all for its own head) still reads ✗ `human-gated`. See `colab ci-grant --help`
for the full command reference.

#### The squash commit message

With `--message`, the subject is yours and a `— Closes #N, …` trailer is appended. Without it, the
message is composed (`tools/lib/squash.js`, unit-tested):

- **No skip directive** — `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` and
  `skip-checks: true` are removed from every commit subject, body and trailer the message takes in (the
  rest of the line stays), so a work-in-progress commit cannot stop CI on the batch ref or on trunk. A
  `--message` carrying one is refused (#841).
- **Subject** — the branch's **highest-weight** commit, among the ones it actually wrote itself:
  breaking > `feat` > `fix` > `perf` > `refactor` > `docs` > `test` > `chore`, ties going to the
  **oldest** (the commit that established what the branch is for). Not the newest commit. That was
  the old rule, and it was wrong in exactly the common case: on a well-run branch the newest commit
  is the docs pass, so features shipped titled `docs:` and — because release notes group on the
  prefix ([§4](../CONVENTIONS.md#4-branches-and-commits)) — vanished from the changelog without anything failing. If no commit carries a
  recognised prefix there is nothing to weigh, and it falls back to the newest.
  "Wrote itself" is a first-parent walk from the merge-base, not a raw `<base>..<branch>` diff — the
  latter cannot tell a commit the branch authored from one it merely merged in from elsewhere, and a
  higher-weight borrowed commit used to win the subject silently (#57). A branch with **no** commits
  of its own on that chain (a freshly-cut one, most commonly) no longer borrows the base's tip to
  produce a plausible-looking subject either: `ship` refuses and asks for `--message` instead.
- **Body** — `Closes #N` for **every** issue the branch claims in `state.json` (a group branch
  closes all its siblings), then the other commit subjects as bullets with `chore(sync)` merge-noise
  dropped, then the chosen commit's body, then `Co-Authored-By:` / `Claude-Session:` trailers
  harvested from **every** commit on the branch and de-duplicated.

`--dry` prints the subject it would use — the last moment a wrong one can be caught, since a bad
subject fails silently and cannot be corrected once it is inside a published tag.

#### Why B3 keeps the branch

**The branch survives a ship. `--delete-branch` opts into removing it** — with one exception, a
Refs-only ship (below).

An agent deleting refs from a **shared remote** is the wrong default however well-verified the
deletion is: reporting is safe and reversible, deleting is neither. Nobody is harmed by a branch
that outlives its merge; someone can be harmed by a ref that vanishes from under them. So `ship`
keeps it and `colab doctor` lists what has accumulated.

The cost is accepted deliberately, and it is real: **shipped branches pile up, one per session.**
A squash merge leaves **no ancestry**, so `git branch --merged <trunk>` will never list them — the
standard cleanup check is structurally blind, not merely unrun. That is exactly why `doctor`'s list
is the *primary* mechanism here rather than a safety net, and why it prints below the health verdict
as routine maintenance instead of as drift.

`--delete-branch` does it when you want it: local and remote, **after** B2 has pushed trunk (the
content is durable before the ref goes), with `branch -D` since `-d` refuses a squashed branch for
the same missing-ancestry reason. Best-effort — a failure warns rather than failing a ship that
already succeeded. Passing it with `--keep-worktree` is refused with a warning, because git will not
delete a branch that is still checked out.

**The exception: a Refs-only ship deletes the branch (#368).** Everything above assumes a kept
branch is harmless clutter. It is, while every number it carries is closed: every name-keyed reader
sees a closed issue and moves on, `code-sweep` lists the ref as `spent-remote`, and `colab branches
prune` deletes it after the repo's wait (`branches: prune-after`, 14 days if not set; #848). A ship that
closes **nothing** — every issue it names is `Refs #N`, via `--refs` or the `tracking` label — breaks
that. Its issue stays open by design, so the kept ref carries the number of an **open** issue for as
long as that issue lives, and triage's ref enumeration, `git branch -a --list '*<n>*'` and a
scheduler's file-hold check all read it as live work on it. Nothing downstream can tell otherwise:
the squash left no ancestry, and the ship has just released the claim, so `code-sweep`'s
`orphan-candidate` bucket (which needs `in-progress`) never sees it either. Measured: one such ref
held a file against a scheduler's start check for about eight hours, until a human deleted it by
hand. So on a Refs-only ship B3 deletes it — same mechanics as `--delete-branch` — at the one moment
the tool knows for certain the content landed. A ship that closes even one issue keeps the default.
`--keep-branch` keeps a Refs-only branch (a next slice will be cut from it); passing it with
`--delete-branch` is refused. With `--keep-worktree` nothing can be deleted, so ship warns, naming
the open issue and the two commands that clear the ref once the worktree goes. The decision lives in
`tools/lib/shipped-branch.js`.

This premise has been wrong twice, in opposite directions — first a comment claiming a deletion that
never happened, then a deletion the operator did not want. It is now a decision with a flag and a
docstring behind it rather than an assumption. [`code-ship`](../skills/code-ship/SKILL.md) B3 and
[`code-sweep`](../skills/code-sweep/SKILL.md) §3 tell humans to delete these by hand; under this
default that guidance is **load-bearing**, not redundant.

A **generated** file is one matching `package-lock.json`,
`pnpm-lock.yaml`, `yarn.lock`, `composer.lock`, `Cargo.lock`, `go.sum`, `dist/`, `build/`,
`public/build/`, `.astro/`, **plus** the repo's `.github/project.yml` `generated: [...]` globs.

`--dry` prints the plan + the precondition table and changes nothing (exit 0 if READY, 1 if not).

### Promotion (`colab promote`) — trunk → main, split from release

The ladder has three rungs with **separate permissions**: `ship` (branch → trunk) · `promote`
(trunk → main, a `--no-ff` merge) · **release** (the tag — candidates automatic, final tag by
exposure; CONVENTIONS §6). `colab promote` is the
checked door for the middle rung. It **never tags and never deploys directly**; there is no
`--tag`/`--release` flag.

Two gates, **both** must pass:

- **Hard safety** — derived from the repo's `deploy:` semantics, and **no field or flag can lower
  it**:
  - `deploy: push-main` → promoting main *is* a production deploy → requires `COLAB_HUMAN=1`.
  - `deploy: manual` → promoting main is the human's own "about to deploy" step, and the deploy
    that follows has no gate but the operator → requires `COLAB_HUMAN=1`.
  - `deploy: tag` → promotion is **verification-only** (heavy CI runs on main, nothing deploys).
  - anything else / absent → treated as production-risk → `COLAB_HUMAN=1` (fail-closed).
- **`promotion:` field** (`project.yml`, `human` | `main-loop`, default `human`, fail-closed on
  unknown): on a `deploy: tag` repo, `promotion: main-loop` lets the main-loop promote with no human
  word; otherwise a human (`COLAB_HUMAN=1`) is required.

Tier B (`trunk == main`) has **no promotion** — `ship` goes straight to main; `promote` refuses.
Tiers A and C both promote; the CLI keys on `trunk`/`deploy`, never on the tier letter.
Preconditions (✓/✗ table): trunk CI green · `trunk == origin/trunk` · `main == origin/main` · main
checkout usable (the repo checkout if it's on `main` and clean — **never** a dirty switch — else a
temporary worktree). The merge message is `--message` (full override) or
`release: <trunk> → main — <date> (promotion via colab promote)`; the push carries `COLAB_PROMOTE=1`.
After a successful promotion on a `deploy: tag` repo it prints the release reminder:
`git tag vX.Y.Z && git push origin vX.Y.Z`. `--dry` shows the table + plan and changes nothing.

**`--auto` — the release workflow's unattended mode (#440).** `templates/release-auto.yml` runs
`colab promote --auto --json` on its daily schedule, before the cut. It promotes **only** where
`deploy: tag` **and** `promotion: main-loop`; every other descriptor — `trunk: main`, `deploy:
push-main` / `manual` / `none`, `promotion: human` or absent — is a no-op (`noop: true`, exit 0),
and `COLAB_HUMAN` is ignored in both directions (it never makes a repo eligible; an eligible repo
never needs it). It is also a no-op when `origin/<trunk>` has nothing `origin/main` lacks, adds the
precondition `<trunk> ahead of main`, and — on a runner that checked out `main` alone — creates the
local trunk branch at `origin/<trunk>` (an existing one is never moved). It never tags: the workflow
dispatches CI on `main` after a promotion (a `GITHUB_TOKEN` push triggers no workflow), and that
run's green completion cuts the candidate. `--json` prints one verdict on stdout — `{ ok, promoted,
noop, auto, dry, reason, from, into, deploy, promotion, checks: [{condition, ok, detail}], sha }` —
and the human table on stderr; exit 1 on any refusal, which the workflow records as a warning.

On a **`deploy: manual`** repo a *successful* promotion prints a block, not a line, because it is
the one case where finishing the command does not finish the job: `main` moved, **production did
not**, and no workflow will ever fire. The block says production is not updated and names the
repo's `runbook:` as the required next step. If `runbook:` is absent it prints `NEXT STEP —
UNKNOWN` rather than an empty path — silence there would read as "nothing further required",
which is precisely the misreading (a promoted `main` everyone believes is live) this exists to
prevent.

### `pre-push-guard` — trunk, main and the release channels are push-protected locally

`templates/pre-push-guard` is a POSIX-sh git `pre-push` hook that **refuses raw pushes to protected
branches** (read from `.github/project.yml`):

- **trunk** — unless `COLAB_SHIP=1` (set by `colab ship`) or `COLAB_HUMAN=1`.
- **main**, only where `trunk != main` (tiers A and C) — unless `COLAB_PROMOTE=1` (set by `colab promote`)
  or `COLAB_HUMAN=1`. `COLAB_SHIP` does **not** open main — `ship` is trunk-only by design.
- **`next` and `stable`**, the release channels (#445) — unless `COLAB_RELEASE=1` (set by
  `colab release cut` / `finalize` when they move a channel) or `COLAB_HUMAN=1`. Like the two
  above, `COLAB_RELEASE` is a process-identity assertion no agent sets by hand
  (`tools/lib/sanctioned-path-vars.test.js`). A repo that uses a branch of either name for
  something else edits its copy of the hook.

**`COLAB_SHIP` and `COLAB_PROMOTE` are process-identity assertions, not permissions, and no agent
ever sets either by hand.** They mean "`colab ship`/`colab promote` ran its preconditions" — a
claim only that process can truthfully make. Typed at a shell they assert it falsely and reach a
direct trunk push while skipping the grade, the branch-CI check, the claim release and the evidence
comment. Unlike `COLAB_HUMAN`, neither has any sanctioned hand-set case at all — not even #237's
solo-flow one — and `tools/lib/sanctioned-path-vars.test.js` fails the build if a skill sets either.

**The guard's refusals therefore name the remedy, never the variable (#322).** They used to end
with the assignment that defeats them, which is a bypass printed at the exact moment its reader has
run out of ideas — and it was taken twice in one day by two sessions that had never read it in a
skill. The trunk refusal now points at `colab ship`, and — for the corner that produced the
incident, a commit *already* made on the trunk checkout, which `ship` has no path for — spells out
moving it onto a branch and resetting the checkout. The variables stay documented here and in the
template's header comment, where a person looks them up deliberately and an error message does not
put them in front of an agent.

On tier B (`trunk == main`) the trunk rule already covers main. Non-protected pushes always pass; a
missing `project.yml` degrades to *allow* with a warning (never blocks work). Install copy-and-own,
per repo:

```sh
cp templates/pre-push-guard .git/hooks/pre-push && chmod +x .git/hooks/pre-push
# or into a shared hooks dir:
cp templates/pre-push-guard "$(git config core.hooksPath)/pre-push"
```

Together they form the ladder: an agent may `ship` **only** where the repo granted `auto-trunk`,
`promote` **only** where `deploy`/`promotion` allow, and even a mis-behaving agent can't route around
either with a bare `git push` — the guard blocks trunk and main.

## Safety

- **Claims are enforced.** `claim` / `worktree new --issues` refuse (exit 1) an issue already held
  by another worktree (local) or another GitHub user (`in-progress` + assigned to someone else),
  naming the holder; `--force` takes over visibly. A simultaneous-claim race is settled
  deterministically by the tie-break, and the loser auto-yields. See *Claim lifecycle* above.
- **Phase B is gated + push-protected.** `colab ship` merges to trunk only where the repo's
  `project.yml` grants `autonomy: auto-trunk` (no flag override), and aborts before any push if CI
  isn't green, the branch adds migrations with no valid `colab migration-grant` covering every
  claimed issue (#98 — human-only, branch-bound, expires on close), or a non-generated merge
  conflict appears. The `pre-push-guard` hook blocks raw pushes to trunk without
  `COLAB_SHIP=1`/`COLAB_HUMAN=1`. See *Phase B autonomy ladder* above.
- **Promotion is split from release.** `colab promote` (trunk → main) requires `COLAB_HUMAN=1` on a
  `deploy: push-main` repo (promotion *is* the production deploy) and allows an unattended main-loop
  run only on `deploy: tag` + `promotion: main-loop` (verification-only); unknown `deploy`/`promotion`
  values fail closed to human. It never tags — the release rung is separate (CONVENTIONS §6). The guard also blocks
  raw pushes to `main` on tier-A repos without `COLAB_PROMOTE=1`/`COLAB_HUMAN=1` (`COLAB_SHIP` does not
  open main). See *Promotion* above.
- `worktree rm` refuses if the worktree has uncommitted **tracked** changes, unless `--force`.
  (Untracked files like a copied `.env` are expected and don't block.)
- `claims --sync` is **add-only by default**: it adds claims for issues GitHub shows as assigned +
  in-progress, and never deletes local claims unless you pass `--prune` (which prints exactly what
  it removes and why). Removal is opt-in because a successful-but-partial GitHub response (rate
  limit, paging) is indistinguishable from a complete one, so a destructive reconcile must be
  deliberate. Repos gh can't reach are skipped, never treated as "GitHub shows no claims".
- `doctor` without `--prune` never changes anything — it only reports (including would-be `running →
  merged` flips and merged-worktree sweep candidates).
- Worktree-less ("trunk") claims are never auto-removed; `doctor` only *flags* stale ones. You
  remove them with `--prune`. This is deliberate — a trunk claim may be a long-running deliberate one.
- Under `--sync`, `doctor` also flags (and, with `--prune`, removes) a worktree-less claim whose
  issue the tracker no longer shows assigned + `in-progress` — regardless of age (#111). This is the
  same predicate `claims --sync --prune` already applies by hand, reusing `git.ghAssignedIssues` the
  same way and computed **before** any lock is taken (network work never happens while `state.json`
  is held open). A repo `gh` can't reach is skipped for this check, exactly like `claims --sync`:
  never read as "nothing assigned", which would reap every claim on the machine.
- `doctor --prune` sweeps only **merged** worktrees, and only when their tracked tree is clean;
  `running` worktrees (and any worktree with a live claim) are never swept. The sweep is local-only —
  `doctor` never touches GitHub.
