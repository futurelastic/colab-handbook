# Templates

Starting points you **copy into your own repo**. That is the entire model.

> **These are NOT called remotely — with two exceptions.** `instruction-files.yml` is a caller:
> its one job `uses:` this handbook's reusable `.github/workflows/instruction-files.yml` (#588,
> kept for compatibility — see *Where each file lives* below). The light CI templates are the other:
> `ci-node.yml`, `ci-python.yml`, `ci-laravel.yml` (since #724) and the generic `ci-call.yml` call the
> reusable light lane `.github/workflows/ci-light.yml`, pinned to a release tag (#721 — see
> *The reusable light lane* below). Every other file here is copied, not called. (`dist-refs.yml` is a
> `workflow_call` workflow, but its caller is your own release workflow, in the same repo, via
> `uses: ./.github/workflows/dist-refs.yml` — the file still lives, in full, where it runs.) An earlier version of this
> handbook told repos to call shared workflows; that was reversed. Every other workflow now
> lives, in full, inside the repo that runs it. You copy the file, you edit it, **you
> own it.** Divergence between your copy and this template is expected — a shared
> workflow that silently changes under a hundred repos is the failure mode we are
> avoiding.

**The CI templates are guidance, not enforcement (#607).** Change your copy in any way you
like. The audit reports a difference from a CI template as a `▸` suggestion only, never a fail
or warn. The handbook enforces only what `colab ship` reads from your CI
([CONVENTIONS §7, *What ship reads*](../CONVENTIONS.md#what-ship-reads--the-ci-contract-607)):
- a run on every push to trunk;
- a run on a branch push where `gate: authoritative: ci`;
- a run on `ship-batch/**` where `ship-batch` is above 1;
- a `Migration round-trip…` job where `migration-grant: reviewer`.

### Two lanes — light on every merge, heavy on official builds and nightly

| Lane | Template → copy | Runs | What |
|---|---|---|---|
| **light** | `ci-<stack>.yml` → `ci.yml` | every push (branch and trunk); the lane `colab ship` reads | secret scan of the commits the run brings (#716), build, typecheck/lint, the fast tests — aim for under 5 minutes at p50 |
| **heavy** | `ci-<stack>-heavy.yml` → `ci-heavy.yml` | nightly on trunk's tip (skipped when trunk has not moved since the last green nightly), at every release candidate and tag, and by hand — **never per merge** | the whole suite including heavy-marked tests, integration, browser/e2e, load; the secret scan of trunk's whole history (job `secrets`, #716) |

- **The adopter marks which tests are heavy; an unmarked test is light**, so nothing stops
  running per merge until someone decides it should.
  - Node: a `test:heavy` script, for example over `*.heavy.test.*` files that `test` does not run.
  - Python: the pytest marker `heavy`.
  - Laravel: the Pest/PHPUnit group `heavy`.
- **The heavy lane gates official builds.** `release-tag.yml` calls it (`workflow_call`) at the
  tag and publishes only on green. `release-auto.yml` dispatches it at every new candidate and
  finalizes only on its green run at that candidate's exact sha. With no `ci-heavy.yml`, both
  skip the gate.
- **A red nightly is a trunk finding, not a merge block.** It files one `trunk-red` issue per
  lane, naming the commit range since the last green nightly. An open issue for the lane
  suppresses a new one and gets a comment with the newest red run and the count of red nightlies
  in a row. If the issue list cannot be read, it files nothing and fails the job.
- **A red lane stops costing (#809).** The heavy template's `lanes` job reads the light lane
  (`TRUNK_LANES`, default `ci.yml`): red on trunk for more than `RED_AFTER_HOURS` (24) files one
  `trunk-red` issue for it, and comments on the open one thereafter. And the scheduled run of the
  heavy lane skips itself, with a notice, when its own `trunk-red` issue is open and the last
  `BRAKE_AFTER` (3) scheduled runs were red. **Closing the issue lifts the brake.** A dispatch, an
  official build and a `gated` landing never wait on it. An issue or run list that cannot be read
  runs the lane and fails `lanes`. **An existing copy adopts it** by copying the new `env:` block
  (`BRAKE_AFTER`, `TRUNK_LANES`, `RED_AFTER_HOURS`, `RED_STREAK`), the `plan` and `report` jobs and
  the new `lanes` job from the template — the three heavy templates carry them byte-for-byte alike —
  and granting the call in `release-tag.yml` `actions: read` and `issues: write`, which it already has.
- **A path filter keeps browser/e2e off pushes that cannot affect them (#808).** The light caller
  templates carry a `changes` job: on a branch push it calls `.github/actions/selection-base@HANDBOOK_TAG`
  for each class (the newest commit where that same job last passed, when provably safe; otherwise the
  merge base with trunk, and fail-open otherwise — #886) and sets `browser` and `e2e` from the
  `BROWSER_PATHS` / `E2E_PATHS` globs you edit. On a trunk ref, and whenever the base or diff cannot be
  read, both are `true`. A browser/e2e job of yours gates itself on a flag (the commented examples
  show it) and lists its name in the call's `trunk-only-jobs`: a skipped job does not fail the run,
  and naming it keeps the dedupe gate reusing the branch's verdict (#511). **An existing copy
  adopts it** by copying the `changes` job and the commented jobs below it, editing the globs,
  granting `actions: read` beside `contents: read`, and adding `Browser tests, E2E tests` (your job
  names) to `trunk-only-jobs`. A repo with no browser/e2e job deletes the `changes` job.
- **Before setting `selector-paths` or calling `selection-base`, prove the selector in three steps:**
  (1) print what it selected but run everything and report `selected=false`; (2) replay past red runs and
  count how many it would have caught; (3) break a file outside the obvious path and see CI go red. A
  selector that errors, or finds no tests because of an error, exits non-zero; its run says what it left
  out. The heavy lane never selects.
- **Exposure sets the bar.** `live`/`released` repos run the heavy lane before every official
  build. `none`/`self` repos may run it nightly only.
- **The trade-off:** a defect the light lane misses can sit on trunk for up to a day. A repo that
  cannot accept that picks another `integration-profile:` (below).

### Where each integration profile wires the heavy lane (#610)

`integration-profile:` in `project.yml` ([CONVENTIONS §7](../CONVENTIONS.md#integration-profiles--where-the-heavy-lane-runs-and-what-a-green-trunk-promises-610))
decides when the heavy lane runs. The light `ci.yml` is the same under every profile; only the heavy
file's triggers change:

| Profile | What to change in `ci-heavy.yml` |
|---|---|
| `release-heavy` (absent) | nothing — the template as copied: nightly, plus every official build |
| `gated` | nothing — `colab ship` dispatches it (`workflow_dispatch`, input `ref` = the sha) at each landing's branch or batch head, and lands only on its green. Keep `workflow_dispatch` and its `ref` input. |
| `qualify` | the `schedule` cron becomes the clock: every few hours on trunk's tip (e.g. `"23 */4 * * *"`), still skipped when trunk has not moved |
| `promote` | dispatch it on the trunk tip before `colab promote` (`gh workflow run ci-heavy.yml --ref dev -f ref=<sha>`) — promote refuses until it is green |

Named it something other than `ci-heavy.yml`? Say so with `heavy-workflow:` in `project.yml`.
- **Traps the heavy template already handles:**
  - It has no push or `pull_request` trigger, so ship never counts its run.
  - The `plan` job, not an all-skipped run, is what concludes `success` on a skipped nightly.
  - It has no `concurrency` group, so no heavy run is ever cancelled.
  - The nightly never commits.
  - The tested sha is in the job name, `Full suite @ <sha>`, which is how the next nightly knows
    whether trunk moved.
- **A docs-only change needs no CI wait:** `colab ship` decides that from the diff (#606). The
  light templates show a commented `paths-ignore` for docs as an option; the old in-workflow
  docs-only guard is gone.

## Where each file lives — the handbook ships no enforcement (#643)

Every file in this folder is an **optional starting file**: copy it if it helps, change it as
you like, or write your own. The handbook states rules; the tool that runs a file is what
enforces anything, and that tool is the file's home. Where the runner is still a `colab`
command in this repo, the file stays here until that command's replacement ships — code moves
only after its replacement exists (epic #631), and a file that moves keeps its path here with a
header naming its new home ([`docs/compat-surfaces.md`](../docs/compat-surfaces.md)).

| File | Runs it today | Home |
|---|---|---|
| `ci-node.yml`, `ci-python.yml`, `ci-laravel.yml` (with the #625 `Migration round-trip` job), `ci-*-heavy.yml` | your forge's CI; `colab ship` / `promote` read or dispatch the runs; `colab template --roundtrip` writes the round-trip job | the adopter's CI layer; until it ships (#608), an optional starting file here |
| `release-tag.yml`, `release-auto.yml` | your forge's CI; `release-auto.yml` runs `colab release cut` / `finalize --auto` | the release commands' new home (#608); an optional starting file here until then |
| `forgejo-release-auto.yml` | a Forgejo repo's CI; runs `colab release cut --auto` | the owner's #681 exception to #608 item 10 for Forgejo; an optional starting file here |
| `dist-refs.yml`, `npx-launcher.mjs`, `npx-service.mjs` | your own release workflow and package `bin` | stays here, as an optional starting file |
| `publish-downloads.yml`, `publish-downloads.mjs` | your own release workflow, as its last job | stays here, as an optional starting file |
| `deploy-xserver.yml`, `deploy-container.yml`, `deploy-container-run.mjs`, `deploy-adapter-portainer.mjs` | your repo's deploy workflow | the adopter's deploy tooling; here as an optional starting file |
| `pre-push-guard` | git, honouring `COLAB_SHIP=1` from `colab ship` | the tool that lands branches (#608); an optional starting file here until then |
| `pre-commit-dispatch`, `pre-commit-identity`, `identity-vocabulary.example` | git (this repo's own `.githooks/` run them in place) | stays here, as an optional starting file |
| `pre-commit-instruction-files`, `instruction-files.yml` | `colab instruction-files`; the reusable workflow in this repo | the `colab instruction-files` command; the reusable workflow is the one remote call this folder keeps, for compatibility |
| `docs-lint.mjs`, `docs-lint.yml`, `branch-name.yml` | your CI (advisory or opt-in); `code-wrap`'s docs step | stays here, as an optional starting file |
| `repo-CLAUDE-block.md`, `gotchas-d-README.md`, `adr-README.md`, `docs-README.md`, `human-verify-issue.md` | nothing — text you paste or copy (`colab adopt` pastes the block) | stays here |

Nothing in this table changes what a copied file does. A stamp, a drift report or a `colab`
check that reads one of these files is that tool's behaviour, documented with the tool.

## What each template is for

**On a Forgejo (or Gitea) remote, the CI rows below are not your file.** They are GitHub-dialect,
and the Forgejo CI file comes from your own CI layer in `.forgejo/workflows/` (#608 item 2). Forgejo
also runs `.github/workflows/` at any ref without `.forgejo/workflows/`, and a run-identity field in a
concurrency group evaluated empty there. Read [`tools/docs/ci-gate.md`, *CI on a Forgejo remote*](../tools/docs/ci-gate.md#ci-on-a-forgejo-remote-761)
before a move (#761).

| File | Copy to | For | Notes |
|---|---|---|---|
| `ci-call.yml` | `.github/workflows/ci.yml` | The generic caller: a hybrid repo, or a stack with no `ci-<stack>.yml` of its own (#721) | **A caller, not a copy:** triggers, concurrency and one `uses:` of the handbook's reusable `.github/workflows/ci-light.yml` — the dedupe gate, the secret scan, a `quick` and a `full` job, job-class `runs-on`. `colab template ci-call` writes this repo's trunk refs and pins the call to the release it stamps. Your commands go in `with:` (`toolchain`, `install`, `quick`, `full`); your own jobs sit beside the call. A copied gate is reported as drift. |
| `ci-node.yml` | `.github/workflows/ci.yml` | Pure Node repos: Vite SPA, node libs, Astro static, **Capacitor apps** | A **caller** of `ci-light.yml` (#724), its `with:` filled in for Node: typecheck/lint in `quick`, `npm test` and the build in `full`, each only if `package.json` declares it. The call resolves Node from `project.yml` → `.nvmrc`/`engines` → **fails**. Never a default. Opt-in `Migration round-trip` job beside the call — `--roundtrip` writes it live, see *Migration round-trip* below. Opt-in `Page limits` block for a static site — one Lighthouse run per page (accessibility, page weight, requests; never a performance score), see *Page limits* below (#878). |
| `ci-laravel.yml` | `.github/workflows/ci.yml` | Laravel + Inertia + Vite fullstack (with route/type codegen) | A **caller** of `ci-light.yml` (#724). Same resolution for **both** PHP and Node. Its `full` script carries the test tier (`RUN_TESTS`), the sqlite bootstrap + explicit wayfinder step and the Vite build; beside the call, a `migrations` job that round-trips the schema (migrate → rollback → seed → migrate, schema compared) on the test engine **and** the deploy engine (a MariaDB/MySQL service container at production's version). Its data-dependent checks need `ROUNDTRIP_SEEDER` — see *Migration round-trip* below. |
| `ci-node-heavy.yml`, `ci-python-heavy.yml`, `ci-laravel-heavy.yml` | `.github/workflows/ci-heavy.yml` | The heavy lane beside the matching `ci-<stack>.yml` (above) | `schedule` + `workflow_dispatch` + `workflow_call`, never a push. **Still a copy** (#724 kept it one: it runs nightly and on candidates, never per merge, so it is not what drifted, and its plan gate is per-repo). Its toolchain resolution follows the same precedence as the reusable light lane's, and the `secrets` job's gitleaks install and `GITLEAKS_VERSION` follow its `gitleaks` job — keep them in step. `TRUNK` is an edit point. |
| `ci-python.yml` | `.github/workflows/ci.yml` | Python: FastAPI/Flask services, CLIs, libraries | A **caller** of `ci-light.yml` (#724): byte-compile, ruff and mypy in `quick`, pytest in `full`, each only if installed. The call resolves Python from `project.yml` → `.python-version`/`requires-python` → **fails**. `requirements.txt` does not count. **Hybrid** Python+Node repo: `toolchain: python,node` in the same call — see the template header. Opt-in `Migration round-trip` job, as in `ci-node.yml`. |
| `release-tag.yml` | `.github/workflows/release.yml` | Any repo cutting `v*.*.*` releases | Triggers on tag push. Publishes a grouped GitHub Release — a `-rc.N` tag as a pre-release, every summary since the previous *final* tag. No toolchain, no deploy; its header shows the `!v*.*.*-*` exclusion a deploy trigger needs. |
| `release-auto.yml` | `.github/workflows/release-auto.yml` | A repo whose release tags land on `main` (`trunk: main`, `deploy: tag` or `none`) and whose §6 release route cuts candidates | Runs `colab release cut --auto` after a listed push workflow goes green on main — the list names every one, so the last to finish cuts (#835) — at the sha that run tested (`--sha`, #622), even once main has moved on — and `colab release finalize --auto` daily — plus an hourly run that re-tries only a refused cut, once the fetched CLI has moved within `RETRY_WINDOW_MINUTES` or a run at main's head was cancelled (#547). On route `deploy-tag-fast` a head that `release.final-spacing` holds back gets a `wait` job, started by the workflow's own `repository_dispatch`, that sleeps out the spacing and cuts again — no schedule needed (#849; it holds a runner, `SPACING_WAIT_MAX_MINUTES: "0"` turns it off). A first job, `decide`, skips the heavy job on a run with nothing to do: a red CI run, a CI run at a sha that already carries its tag, or an hourly run with nothing to retry (#735). It uses a handbook ref (`HANDBOOK_REF` — the `stable` channel by default, `next` for the fast channel, or an exact tag to freeze; #445) — the handbook's own copy runs its checkout's CLI instead, since it ships the CLI it releases with (#428). **Publishes the Release in the same run** — a tag pushed with `GITHUB_TOKEN` triggers no other workflow, so `release-tag.yml` would never fire for it. A transient refusal is a warning, not a red run; a standing refusal is an error annotation and fails the run (#784). Reads and creates tags, and fast-forwards the release channels `next` / `stable` (branches naming the newest candidate / final, #445); never pushes a commit. The audit recognises any workflow running `release cut/finalize --auto` and warns when the route leaves candidates off, when it tags without publishing while a tag-push workflow waits, or when it commits. |
| `forgejo-release-auto.yml` | `.forgejo/workflows/release-auto.yml` | A repo hosted on **Forgejo** (or Gitea) whose §6 release route cuts candidates, with the forge named in the machine config's `forges` (#678) | The Forgejo dialect of `release-auto.yml` (#681). It has no `workflow_run`: the job you append to your CI (in its header) dispatches it when CI ends green, with `source=ci-completed` and the sha it tested. It waits for CI at that sha (`colab ci-wait`), then runs `colab release cut --auto --sha`, which tags the candidate and publishes its pre-release through the forge's API. No `permissions:` blocks, full-URL `uses:`, the runner label from the `RELEASE_RUNNER` variable, verdicts printed to the log (Forgejo drops the step summary), no `jq`. A transient refusal stays green; a standing refusal is a stall error and fails the run (#784). No verdict is a red run. **No finalize step**: on a forge a final is a human's `release finalize` under the human bar, which also publishes the final's release, so no tag-push workflow is needed. Keep its `name:` equal to the file's base name, because the CLI drops its own statuses by that name. |
| `dist-refs.yml` | `.github/workflows/dist-refs.yml` | A **private** repo shipping a **compiled** tool, installed as `npx github:<org>/<repo>#vX.Y.Z` ([CONVENTIONS §6, *Distribution*](../CONVENTIONS.md#distribution--one-install-surface-npx-442)) | `workflow_call`, called from the same run that cut the release tag (a tag pushed with `GITHUB_TOKEN` triggers nothing else). Takes one build artifact per `<os>-<arch>` and pushes each as an orphan commit at `refs/tags/dist/vX.Y.Z/<os>-<arch>` with a `SHA256SUMS`. Refuses a public or unreadable repository (a public compiled tool ships npm platform packages instead), a version that is not an existing tag, and a missing platform — before pushing any. Never moves a dist ref that exists. |
| `npx-launcher.mjs` | anywhere in-repo (e.g. `bin/launch.mjs`), named by the root `package.json`'s `bin` | Pairs with `dist-refs.yml` | Node ≥ 18, zero dependencies, needs `git`. Reads the `#vX.Y.Z` npx installed, fetches that one dist ref with the same URL and credentials npx cloned with, verifies `SHA256SUMS`, installs to a stable per-user path (`$XDG_DATA_HOME`/`%LOCALAPPDATA%`), and execs it; `--print-path` prints that path. A **channel** committish (`#stable`, `#next`, #465) is resolved to the release tag on the commit npx installed, then installed as that version; any other branch is refused. Also the library `npx-service.mjs` imports. `*.mjs`, so `colab template npx-launcher.mjs --dest <path>` copies it stamped, `--dest` required. One edit point: `BIN` (defaults to the package name without its scope). |
| `npx-service.mjs` | the same directory as your `npx-launcher.mjs` copy (e.g. `bin/service.mjs`), named by the root `package.json`'s `bin` | A tool that runs as a **per-machine service** (a dashboard, a daemon, a JS app a launch agent serves), installed with npx ([CONVENTIONS §6, *Services over npx*](../CONVENTIONS.md#services-over-npx--init-update-rollback-465)) | `npx github:<org>/<repo>#vX.Y.Z init [--auto-update 6h \| --no-auto-update]`, then `<tool> update [--check] [--version vX.Y.Z] [--channel next\|stable]`, `<tool> rollback`, `<tool> status`, `<tool> uninstall [--purge]` (#472: unit, timer, shim and every version go; config and state stay unless `--purge`); anything else runs the current version's payload. Versions side by side under `$XDG_DATA_HOME/<tool>/` with `current`/`previous` links the unit and the `~/.local/bin` shim go through; update installs beside, switches, restarts, health-checks, and **switches back** on failure. Config/secrets under `$XDG_CONFIG_HOME/<tool>/`, state and logs under `$XDG_STATE_HOME/<tool>/` — the unit carries their locations, never a value. launchd agent on macOS, systemd user unit on Linux, Windows refused; `<TOOL>_SERVICE_MANAGER=none` skips the manager. `--auto-update` (#471) adds a timer (launchd `StartInterval` agent / systemd user `.timer`) that runs the same `update`. Node ≥ 18, zero dependencies; needs `git`, `npm` for `update`, `tar` for `dist`. **Imports `./npx-launcher.mjs`** — copy both, or edit the import. Edit points: `KIND` (`binary` = a compiled tool from dist refs, `package` = a JS app run with node, `dist` = a prebuilt JS app unpacked from one verified tarball in the `dist/vX.Y.Z/any` ref, #470), `LABEL`, `SERVICE_ARGS`, `ENTRY`, `DIST_FILE`, `HEALTH_URL`, `KEEP`, `AUTO_UPDATE`, `VERBS`. The package's `files` must include both copies (and a `package` app's built output). `colab template npx-service.mjs --dest <path>`, `--dest` required. |
| `publish-downloads.yml` | `.github/workflows/publish-downloads.yml` | A repo whose **finals** carry files people install on their own machines, published to a **self-hosted downloads site** ([CONVENTIONS §6, *Downloads*](../CONVENTIONS.md#downloads--finals-to-a-self-hosted-site-648); contract in [`docs/downloads.md`](../docs/downloads.md)) | `workflow_call` from your release workflow's last job (a tag or Release made with `GITHUB_TOKEN` triggers nothing else), and `workflow_dispatch` with a tag to retry, finish a partial run, or `dry_run`. Finals only. Downloads the Release's files the `downloads:` block in `project.yml` names and runs the script below. Inputs: `runs-on` — a runner that can **reach the site** (a private-network site is unreachable from a GitHub-hosted runner; an unresolvable name fails the run before anything is sent) — and `reserved`, names the site keeps for itself. Secrets `DOWNLOADS_SSH_KEY` / `_SSH_HOST` / `_SSH_PORT` / `_SSH_USER` / `_SSH_KNOWN_HOSTS` (the older `DOWNLOADS_KNOWN_HOSTS` is still read as a fallback), variable `DOWNLOADS_URL` (the site root). Edit point: `PUBLISH_SCRIPT`. |
| `publish-downloads.mjs` | `.github/downloads/publish-downloads.mjs` (the workflow's `PUBLISH_SCRIPT`) | Pairs with `publish-downloads.yml` | `check` · `names vX.Y.Z` · `publish vX.Y.Z <dir> [--dry-run]`. rsync over SSH in a fixed order — the version folder, each file read back over HTTPS against its checksum, `SHA256SUMS`, installers (`@DOWNLOADS_URL@` stamped), `manifest.json`, `latest.json` **last** (never moved back to an older final) — then reads it all back. Never replaces a published file; a different `SHA256SUMS` for a published version refuses; a re-run sends nothing. Validates the manifest the portal lists. Node ≥ 18, zero dependencies. `colab template publish-downloads.mjs --dest <path>`, `--dest` required. |
| `deploy-xserver.yml` | `.github/workflows/deploy-xserver.yml` | PHP-framework + Vite apps shipped to **shared hosting over SSH** (no root, no Docker): build on a runner, rsync, migrate on the server | Derived from three independently-written copies. Resolves Node the same way the CI templates do — all three hardcoded it, and one shipped on a different major than its CI built on. Migrates **production**; keeps a **mandatory** smoke test. Does **not** change your tier. |
| `deploy-container.yml` | `.github/workflows/deploy-container.yml` | A **container** app on a host whose platform has an API (Portainer today), `deploy: tag` ([CONVENTIONS §6, *A container deploy*](../CONVENTIONS.md#6-releases), #452) | One contract on every host: build each listed image **once** per final tag (`vX.Y.Z` + commit sha), run the pre-deploy hook, have the platform run exactly that tag (all images, one call), green only on a **verified running version** (stack settled, commit and container images checked, then `release.health-url` reporting `X.Y.Z`), roll back to the previous final on a failure after the platform accepted — except a refusal that left the stack in error with its containers untouched, where no rollback is sent (it would remove them) and the previous version keeps running (#857; a copy of the driver and adapter from before it rolls back there, so re-copy both). **Two jobs (#460):** `publish` builds and pushes on **every** final, ungated — so a repo not yet cut over still gets each final's image in the registry; `deploy` `needs:` it, never builds (a missing image fails before the platform is touched), and is the one job you gate on "is the platform switched on". Images and build args sit in the workflow-level `env`, written once for both jobs. Triggers: a final tag push (route `deploy-tag`), `workflow_dispatch` with a tag (a manual deploy or rollback), and `workflow_call` — route `deploy-tag-fast` reaches it from `release-auto.yml`'s commented `deploy` job, like `dist-refs.yml` from its release run. Needs its two scripts below. One required secret: `PORTAINER_API_KEY`, a non-admin key owning only this app's stack; optional `HEALTH_AUTH_HEADER` (`Name: value`) or `HEALTH_BASIC_AUTH` (`user:password`) when the version URL sits behind auth — masked, never printed. **Every redeploy recreates the containers.** Does **not** change your exposure. |
| `deploy-container-run.mjs` | `.github/deploy/deploy-container-run.mjs` | Pairs with `deploy-container.yml` | The driver: builds, runs the hook, calls the adapter, verifies, rolls back, records. `--publish-only` = build and push only (no platform config, no version URL needed); `--deploy-only` = everything after, refusing a tag whose image is not in the registry. **Build args:** `DEPLOY_BUILD_ARGS`, one per line — `KEY=VALUE` for every image or `<image-ref> KEY=VALUE` for one; `${TAG}` (`vX.Y.Z`), `${VERSION}` (`X.Y.Z`) and `${SHA}` are filled in by the driver, so a static site can bake public config and its version into a served file. They end up in the image — public values only, never a secret. Node ≥ 18, zero dependencies; shells out to `git`, `docker`, `gh`. `colab template deploy-container-run.mjs --dest <path>`, `--dest` required, stamped on line 2. |
| `deploy-adapter-portainer.mjs` | `.github/deploy/deploy-adapter-portainer.mjs` — **beside** the driver, which loads `./deploy-adapter-<DEPLOY_ADAPTER>.mjs` | Pairs with `deploy-container.yml` | The Portainer adapter: git stacks redeploy `refs/tags/vX.Y.Z`, file stacks update with the compose file; the stack's **whole** `Env` is sent back with `IMAGE_TAG` replaced; 409 waited out and retried, any other error a hard failure (nothing changed). Another platform = another file exporting the same five names (`name`, `configFromEnv`, `snapshot`, `deploy`, `restore`). |
| `repo-CLAUDE-block.md` | *paste into* `CLAUDE.md` | Every adopting repo | The discovery hook — how an agent finds the handbook at all. |
| `gotchas-d-README.md` | `docs/gotchas.d/README.md` | Any repo starting a `docs/gotchas.d/` directory ([`code-wrap`](../skills/code-wrap/SKILL.md)'s A2 step) | Naming rule (`<issue>-<slug>.md`) and the don't-copy-back rule against an existing `docs/gotchas.md`. Optional — writing the first gotcha entry does not require copying this in first. |
| `adr-README.md` | `docs/adr/README.md` | Any repo starting a `docs/adr/` directory ([`code-wrap`](../skills/code-wrap/SKILL.md)'s A2 step) | Same issue-keyed naming rule as `gotchas-d-README.md`, applied to architecture decision records instead of gotchas — an existing sequentially-numbered `docs/adr/` is left as-is; only new decisions use `<issue>-<slug>.md`. Optional, same as above. |
| `docs-README.md` | `docs/README.md` | Any repo whose `docs/` has three or more root entries and no index (`handbook-sync` offers it at adoption; [`code-wrap`](../skills/code-wrap/SKILL.md)'s A2 *`docs/` layout*, #686) | The index: one line per root entry, the `merge=union` line for `.gitattributes`, the reserved root names and the layout in brief. Delete the example lines you do not have yet. Optional — a repo may write its index by hand. |
| `human-verify-issue.md` | the body of the repo's open `Human verify:` issue (read by `code-wrap` and `code-ship`) | Any repo that has a person-only check to hand over (CONVENTIONS.md §5, *Human verify*, #790) | The issue body and the row shape, with the `who:` column: `agent` (default), `ops`, or an owner class (`physical`, `direction`). Only owner-class rows wait for the owner. Optional — a repo may word its own. |
| `docs-lint.mjs` | anywhere in-repo (e.g. `tools/docs-lint.mjs`) | Every repo — checks the STRUCTURE of the doc graph (router integrity, orphans, drafts-in-`docs/`, router size budget, dated files, §-citation resolution, `gotchas.d/` registry discipline, two-surface linkage) and, as WARN only, the `docs/` layout (#686: the index, plan/report and dated names, non-kebab names, design artifacts outside `design/<slug>-<N>/`, images over 1 MB, fonts outside `design/_assets/`) | Zero-dependency, plain Node — but it does **shell out to `git check-ignore`** once per enumeration, so that a git-ignored scratch file (your `.plans/` plan file, say) can never fail a structural check on your repo (#310). No git, or no repo, and it filters nothing and lints exactly as before. **Enumerated by `colab template` and DOES take an automatic version stamp** (colab-handbook #252): `colab template docs-lint.mjs --dest tools/docs-lint.mjs` copies it stamped on its **second** line (`// colab-handbook: docs-lint @ <version>`, after the `#!/usr/bin/env node` shebang — a bare `#` on any other line is a JS syntax error, unlike the YAML templates above) — `--dest` is required, since this file has no formulaic destination the way a workflow does. Pairs with `docs-lint.yml`. Also runs from `code-wrap`'s docs step and a weekly fleet sweep (colab-handbook #249) — this row is the third of its three seats. |
| `docs-lint.yml` | `.github/workflows/docs-lint.yml` | Every repo that copied `docs-lint.mjs` | Advisory job — `continue-on-error: true` on the lint step, so a finding never blocks a merge until a repo deliberately removes that line. Requires `docs-lint.mjs` to already be in the repo; does not vendor it. |
| `test-report-vitest.mjs`, `test-report-jest.mjs`, `test-report-node.mjs`, `test-report-pytest.py`, `test-report-phpunit.php` | `.github/test-report/` (one file: `colab template <name> --dest <path>` for the three `.mjs`; copy the `.py` and `.php` by hand) | A repo running Vitest, Jest, node:test, pytest or PHPUnit/Pest that wants one JSON line per test file | Self-contained reporter; see [*Test reports*](../tools/docs/ci-lanes.md#test-reports--one-json-line-per-test-file-882) and each file header for wiring, measured times and limits. `COLAB_TEST_REPORT_DIR` selects an existing writable folder; the reporter never changes the job result. Commit the file and its wiring together. |
| `instruction-files.yml` | `.github/workflows/instruction-files.yml` | Every repo with a `CLAUDE.md` (#588) | **A caller, not a copy:** its one job `uses:` the handbook's reusable `.github/workflows/instruction-files.yml`, so the judgement is maintained once and works from any org. Fails when a `CLAUDE.md` carries repo prose instead of `@AGENTS.md` + tool blocks — **ratcheted**: only when the change touches `CLAUDE.md`/`AGENTS.md`, or the repo had already migrated. An unmigrated repo stays green until it edits those files. Pin `@<tag>` plus `with: handbook-ref: <tag>` to freeze the checker. No GitHub-hosted minutes (self-hosted-only org)? `with: runs-on: <label>` or a JSON list `'["self-hosted","linux"]'` (#594) — any Linux runner with git; the job sets up its own Node. |
| `branch-name.yml` | `.github/workflows/branch-name.yml` | Opt-in — any repo that wants §4's branch shape checked on every PR | One step, no dependencies: the PR's head branch against CONVENTIONS.md §4's regex, both shapes (`<type>/<slug>-<N>` and the `<login>/<machine>/` prefixed one) passing as shipped. Once the repo declares `branchPrefix: machine`, delete the `?` after the regex's first group to require the prefix. The head ref reaches the script through `env:`, never interpolated — on a public repo it is attacker-chosen. |

### The `dedupe` job — why a claimed branch's first run skips the suite (#418)

All three CI templates open with a `dedupe` job. It runs only on the push that **creates** a
ref, which is what a session claim does: it pushes the new branch at trunk's head. It checks
nothing out, needs `permissions: actions: read`, and asks whether this same workflow already
has a green, non-pull-request run at this exact sha. If one exists, every other job is
skipped and the run still concludes `success`. If not, or if the check cannot run, the suite
runs as before. Every later push skips the guard, so real commits always get the full suite.
Two things to keep in a copy:

- **The guard calls `gh`.** GitHub-hosted images have it. On a self-hosted image without
  `gh`, the guard prints a notice and the suite runs, so nothing breaks, but nothing is saved
  either.
- **Every other job needs `!cancelled()` in its `if:`.** Without it, a job inherits the
  implicit `success()`, which reads every ancestor, `dedupe` included. A job that only needs
  `dedupe` indirectly would then be skipped on every ordinary push. That is why the Laravel
  `migrations` job checks `needs.build.result == 'success'` explicitly. Add the same pair of
  conditions to any job you add.

### The same job on trunk — why a squash merge's run skips the suite (#493)

The `dedupe` job also runs on every push to a trunk ref named in `concurrency` (`main`, `dev`).
There it asks a different question, because a squash merge lands a **new sha** whose **tree**
is byte-identical to the tree its branch run passed: does this workflow have a green `push` run,
on another ref of this repo, whose commit has this exact tree? It reads `.github/project.yml` at
the pushed sha and acts only when the ref is that file's `trunk:` and no `tree-reuse:` line is
present. It confirms the candidate's tree through the git object, then skips the suite and
leaves a `tree-already-green` notice naming the run. `colab ship` and `colab trunk-ci` read that
notice back and print the run they relied on. Three things to keep in a copy:

- **It needs `contents: read`** on top of `actions: read`, to read the descriptor and the
  commit objects.
- **The trunk refs in its `if:` mirror `concurrency`'s list.** The list appears three times in a
  copy: the `group:`, `cancel-in-progress:`, and this `if:` (#512 gave each trunk commit its own
  group, keyed by the sha since #761, so a pending trunk run is never replaced by a later merge's). On a repo whose trunk has another
  name, edit all three. Until you do, the guard simply never fires on trunk — nothing breaks;
  but a trunk left out of `group:` and `cancel-in-progress:` has its runs cancelled.
- **Never put a trunk-only job behind it.** Publish, deploy and release jobs must run whatever
  the guard says. Give them their own `if:` that does not read `needs.dedupe` — and **name them
  in the guard's `TRUNK_ONLY_JOBS`** (#717), or move them to a workflow of their own. A branch run
  skips such a job, and an unlisted skip makes that run unusable on trunk (#511), so a workflow
  that mixes trunk-only jobs with its suite otherwise never reuses anything.
- **A batch-landing ref gets the same tree mode** (#717): the first push of a `ship-batch/**`
  ref skips the suite when a member branch already passed its exact tree. Nothing to edit.

The rule all of this keeps: [one verdict per tree](../CONVENTIONS.md#one-verdict-per-tree--quick-on-branches-full-once-719).

Opt out with `tree-reuse: off` (`project.schema.md`) when trunk's run proves something a branch
run cannot: secrets only trunk gets, `github.ref`-conditional steps, unpinned runner images.

### The reusable light lane — calling instead of copying (#721)

The guard above drifted copy by copy: measured across adopters (2026-11-09 → 11-11), missing in six
repositories and present but never skipping in three, and #717's fix reached a copy only through a manual
sync. `.github/workflows/ci-light.yml` carries the same guard, the same secret scan and the descriptor check
once, for every caller; `ci-node.yml`, `ci-python.yml` and `ci-laravel.yml` are its callers since #724, and
`ci-call.yml` is the generic one. What changes for you:

- **Only the caller is yours**: the triggers and `concurrency` (a called workflow cannot own either), the
  `with:` block, and your own jobs beside the call. A job behind the gate reads `needs: ci` +
  `if: ${{ !cancelled() && needs.ci.result == 'success' && needs.ci.outputs.tested != 'true' }}` (the
  result term keeps it off a red call); a trunk-only job outside it is named in `trunk-only-jobs` (#717).
- **Pinned to a release tag, never `main`.** `colab template ci-<stack>` writes the version it stamps the
  copy with; `colab update` moves a pristine copy's stamp and pin together — including a pristine full copy
  from before #724, which it moves onto the caller. **Until a final release carries `ci-light.yml`** (the
  stamp is always the latest final, never a candidate, #334), `colab template ci-<stack>` and `colab update`
  write that release's *own* template — a full copy that runs today — never a caller pinned at a release
  that cannot run it (#724).
- **The quick/full split is two jobs**: `quick` (descriptor check, lint, types, unit — the `quick` class)
  and `full` (the light suite, the build — the `full` class); both run on every push the gate does not skip,
  and both take the `trunk` class on a trunk ref under `runs-on: classes`.
- **On a non-trunk ref, full starts only after quick passed** (#734). Those are the refs `concurrency`
  cancels, and a run cancelled by the next push used to have every lane running already: late cancels
  were 8.5% of a self-hosted fleet's runner-minutes over 14 days. A trunk run is unchanged — never
  cancelled, never delayed, full beside quick. `needs:` cannot be conditional, so the call holds the full
  command as two jobs of one name (`full` on trunk, `full-staged` elsewhere); exactly one runs, a required
  check by name is met by it, and the gate does not count the skipped twin as a skip (#511).
  A red quick on a branch therefore hides that push's full failures until quick is fixed — the price of
  not paying for a full run whose verdict is already red.
- **Not calling it yet?** A hand-written CI with heavy jobs (full tests, browser/e2e, desktop builds) should
  stage them the same way: on a non-trunk ref, `needs:` the quick job and require
  `needs.<quick>.result == 'success'`; on a trunk ref, keep them beside it. The pair, as the call writes it:
  ```yaml
  e2e:          # trunk twin — unchanged
    needs: dedupe
    if: ${{ !cancelled() && needs.dedupe.outputs.tested != 'true' && contains(fromJSON('["main","dev"]'), github.ref_name) }}
  e2e-staged:   # every other ref — the ones concurrency cancels
    name: <the same name as e2e>
    needs: [dedupe, quick]
    if: ${{ !cancelled() && needs.dedupe.outputs.tested != 'true' && needs.quick.result == 'success' && !contains(fromJSON('["main","dev"]'), github.ref_name) }}
  ```
  Give both twins one `name:` and identical steps. If your copy carries the dedupe guard, its #511 skip
  rule must also pass over a skipped job whose name a successful job of the same run carries (the call's
  guard does — copy that `jq`), or no branch run can be cited at the landing again.
- **A job that ran only part of its work says so (#877).** Two mark steps name what was left out:
  `colab: selected checks` (lint, types, anything else) and `colab: selected tests` (tests, which the
  heavy lane runs). Every job lists both, `skipped` when nothing was left out; a command that selected
  writes `selected=true` to `$GITHUB_OUTPUT`, and the call sets the right mark (`quick:` checks,
  `full:` tests). An adopter's own selecting job adds the step with the right name. Duty at `quick:` and
  `full:`: **`full:` leaves out tests only** — the heavy lane runs every test it can leave out, and
  builds and other checks run whole; a `quick:` selection is never reused on trunk, so selection belongs
  in `full:`. The gate never cites a `selected checks` run (or a successful job with no `steps`), and
  cites a `selected tests` run on trunk or `ship-batch/**` only when a working heavy lane pays for the
  full run; its notice ends in ` selected`. **The marks need a gate from the release that carries #877
  or later** — a copied gate, or a call pinned before it, can still cite a selected run.

- **Mid-session backup pushes start no run at all** when they go to `refs/backup/<branch>` instead of the
  branch (CONVENTIONS.md §7, *One verdict per tree*, rule 5).
- **The package caches moved too**: npm, pip and Composer, each on only on a GitHub-hosted runner and with
  its lockfile present (#571), now in the call. Laravel's PHP extensions are the `php-extensions` input.
- A workflow still carrying its own copy of the gate is reported as drift — a suggestion until a handbook
  release tag carries `ci-light.yml`, a warning from then on.

### Page limits — a static site, opt-in (#878)

`ci-node.yml` carries an opt-in `##>>> page limits` block, commented out as shipped so no adopter's
checks change on an update. Uncomment it between the fences (the `sed` recipe is in the block) and walk
its `EDIT` points: `PAGES` (one served path per line), `MAX_BYTES`, `MAX_REQUESTS`,
`MIN_ACCESSIBILITY`, the build and serve commands, and `node-version`.

- **What it asserts:** one Lighthouse run per page — accessibility, total page weight and the number of
  network requests. **Never a performance score**: a shared runner's timings move with load, not with the
  commit. A performance score belongs in a scheduled workflow (the nightly heavy lane), which reads that
  machine's benchmark first — never on a push.
- **It starts beside the call, not behind it.** On a branch push (`ship-batch/**` included) the branch
  twin has no `needs:` and runs while the suite runs. On trunk it is skipped when the gate says `tested`,
  and runs when the gate could not decide (`tested != 'true'`) and the call was green.
- **How one job does both:** `needs:` cannot be conditional, so the block holds two twins of one `name:`
  (`page-limits` on a non-trunk ref, `page-limits-trunk` on trunk) with identical steps, as the light
  call does for `full`/`full-staged` (#734). Exactly one runs per run; the gate's #511 skip rule passes
  over a skipped job whose exact name a successful job of the same run carries, so a branch run that
  ran `Page limits` is still reused on trunk (#734).
- **Real-browser tests go in the `browser` job behind `changes`**, never in `full:` (the comment at
  `full:` says so); the example paths include an edge-worker folder, and the warning with it: tests that
  live beside the worker often check pages, so choose the globs by what a test visits, not by the folder
  it is in.

### Migration round-trip — have it from the first copy

`migration-grant: reviewer` grants only where a `Migration round-trip…` job passed at the
shipped head (condition R, [CONVENTIONS §5](../CONVENTIONS.md#migration-exemption--a-narrow-door-through-no-new-migrations-opened-by-a-role-98-402)).
`ci-laravel.yml` always carries it, as a job beside the call (`needs: ci`, behind the gate). `ci-node.yml`
and `ci-python.yml` carry it as an opt-in
block, and **the time to opt in is the copy** (#625):

```sh
colab template ci-node   --dest .github/workflows/ci.yml --roundtrip --roundtrip-apply 'npx knex migrate:latest'
colab template ci-python --dest .github/workflows/ci.yml --roundtrip --roundtrip-apply 'alembic upgrade head'
```

- **Why at copy.** A later branch that adds the job edits `.github/workflows/`, and a branch
  that can rewrite the job grading it never passes R — so that one branch, and its migration,
  ships on a human grant. In the commit that creates the workflows, there is no such branch.
- **No migrations yet?** Leave out `--roundtrip-apply`. The job is written but **skipped**
  until `ROUNDTRIP_APPLY` (the `roundtrip-config` job's `env`, beside the call — a job-level `if:` cannot read `env`, so that small job hands it on) is set: a skipped leg never passes
  R, so migrations ship on a human grant, and CI stays green — a fresh repo is not held red.
  The build job prints a warning saying so. The cost while skipped: trunk does not reuse a
  branch's identical-tree run (#511). A green no-op job would pass R without testing
  anything; the job never becomes one.
- **What `--roundtrip` writes:** every `##>>> migration round-trip` fence uncommented (four:
  the workflow env, the build job's `roundtrip` output and its warning step, the job),
  `ROUNDTRIP_APPLY` from `--roundtrip-apply`, and `MIGRATIONS_PATHS` from `.github/project.yml`
  `migrations:` when declared. The other edit points (Postgres image, `ROUNDTRIP_SEED`, reset
  and dump commands) are still yours to walk. By hand, the template header's `sed` does the
  same uncommenting.
- **Not in the heavy lane.** `--roundtrip` refuses `ci-*-heavy`: that lane never runs at a
  branch's head, and R reads the shipped head.
- **`colab template` names the gap.** Copying a `ci-*` template into a repo whose policy
  resolves to `reviewer` (the repo key, else this machine's value) without any round-trip job
  prints a warning with the re-copy command. The audit warns the same for a declared `reviewer`.
- A copy made with `--roundtrip` differs from the template text, so `colab update` reads it as
  locally edited and leaves it to you — copy-and-own, as for any edit.

### Migration round-trip — what the Laravel job proves, and what it cannot

`ci-laravel.yml`'s `migrations` job runs every migration **twice per database engine**: once from
zero, then — after rolling back the migrations the change adds and seeding rows at the
schema *before* the change — once more, the way a deploy lands new migrations on data
that predates them. The schema after both passes must match. Two things to know before
trusting a green run:

- **A `down()` that sqlite cannot run, or one that does not undo its `up()`**, turns a leg red —
  and nothing else in CI ever runs `down()`.
- **Both legs matter.** The engines disagree: a `NOT NULL` column added without a default
  fails on sqlite when rows exist, while MariaDB accepts it and silently writes `''` into
  every existing row. A deploy-engine leg at a version production does not run proves
  nothing about production — set the image to the exact version.
- **Without `ROUNDTRIP_SEEDER`, the data traps pass.** A foreign key over orphan rows,
  `->change()` dropping an unrestated `nullable`, lossy numeric conversion and the
  `NOT NULL` case all need rows to fire; on empty tables every one is green on both
  engines. The seeder runs against the pre-change schema, so it writes the way old data
  looks — raw `DB::table()` inserts into long-lived columns, not factories.

**Prisma.** No Prisma stack template exists here, so there is no Prisma job to add. The
round-trip does not translate directly anyway: Prisma Migrate has no down migrations. A
Prisma repo's nearest equivalent is applying its migrations to an empty deploy-engine
database (`prisma migrate deploy`) and then asserting no drift
(`prisma migrate diff --from-migrations … --to-schema-datamodel … --exit-code`) — worth a
template of its own once a Prisma stack is adopted.

### Hooks — the same model, copied by hand

These are `sh`, with no file extension at all, and their destination filename does not
match their source stem (`pre-push-guard` → `<hooks>/pre-push`) — so `colab template`
does not carry them, and they take **no version stamp**. The original reason a stamp
was impossible here — prepending a comment line above a `#!` shebang breaks it — is
fixed for `docs-lint.mjs` above (a second-line stamp, colab-handbook #252), but that fix
still needs a destination formula before it can apply to these too, and these
files don't have one. Copy them with `cp`, `chmod +x`, and own them exactly as you own
a workflow.

| File | Copy to | For | Notes |
|---|---|---|---|
| `pre-push-guard` | `<hooks>/pre-push` | Every repo with a protected trunk | Refuses a raw push to trunk, a declared integration line, or `main` on a repo that promotes, and the release channels `next` / `stable`, which only `colab release cut` / `finalize` move (#445). Reads `project.yml`; missing descriptor → allows, with a warning. |
| `pre-commit-dispatch` | `<hooks>/pre-commit` | Any repo that needs **more than one** pre-commit check | Runs every hooklet in `pre-commit.d/`, fails if any failed, and **refuses when there is nothing to run**. Read its header before installing — it replaces a hook you already have, and step 2 of its instructions is where your existing check survives. |
| `pre-commit-identity` | `<hooks>/pre-commit.d/20-identity` | Any repo that could publish an identity — every public one, and any private one that may ever be opened | Scans staged content against a vocabulary the operator supplies **by path**. Also installs as `commit-msg`. |
| `pre-commit-instruction-files` | `<hooks>/pre-commit.d/30-instruction-files` | Every repo with a `CLAUDE.md` (#588) | Runs `colab instruction-files --staged` only when a `CLAUDE.md`/`AGENTS.md` is staged — otherwise one `git diff --cached` and out. Same judgement and ratchet as the CI caller above. No `colab` on the machine → warns and passes; CI still judges the push. |
| `identity-vocabulary.example` | *outside every repo* — e.g. `~/.colab/identity-vocabulary` | The above | Invented entries. **A real one is never committed anywhere**, which is the whole reason the scanner takes a path instead of shipping a list. |

`<hooks>` is `git config core.hooksPath` if you set one, else `.git/hooks`. The
executable bit is per-clone for anything git does not track, so ship a one-line install
script that chmods — put it **inside `<hooks>` itself** (this repo's
`.githooks/install.sh` is the pattern), not in a top-level `scripts/` dir. It is
never invoked as a hook (git only ever runs the exact hook filenames it knows —
`pre-commit`, `pre-push`, etc. — never every file in the directory), and
colocating it with what it installs means a repo whose only "script" is this
one installer does not end up with a whole `scripts/` folder for a single
506-byte file. An earlier version of this handbook shipped the pattern at
`scripts/install-hooks.sh`; that scaffolded a bare one-file `scripts/`
directory into ~45 repos and was wrong — fixed 2026-08-20.

### dev-setup — a checkout made ready (#764)

One pair per stack under `dev-setup/<stack>/`: `dev-setup` makes a fresh or stale checkout
ready, `dev` starts the trunk dev server. Both copy to `<repo>/.colab/` (`cp`, keep the
executable bit), take no stamp, and you own them like the hooks above. The contract they
implement is [CONVENTIONS §3, *Boot recipe*](../CONVENTIONS.md#boot-recipe--an-entry-point-the-repo-owns-not-a-table-a-consumer-keeps);
the pilot that shaped it is [ADR 764](../docs/adr/764-dev-setup-rationale.md). Each pair went
from a fresh checkout to a page answering, re-ran under the live server, and stopped cleanly.

| Stack | `dev-setup` does | `dev` runs | The https name (`DEV_HOST`) |
|---|---|---|---|
| `node-vite` | `npm ci` when the lockfile moved | `vite --port $PORT --strictPort` | `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`, an env Vite reads — no config edit |
| `next` | `npm ci` when the lockfile moved | `next dev -p $PORT` (not your `dev` script, which may pin a port) | **edit once:** `next.config` reads `DEV_HOST` into `allowedDevOrigins`; without it the page loads but HMR is refused |
| `laravel` | `.env` once, then `APP_URL` every run; SQLite file, or a MariaDB/MySQL container on `COLAB_PORTS` entry `DB_SLOT`, labelled `colab.dev-setup=<checkout>`; `composer install`, `npm ci`, migrate, seed **once per database** (marker written after success), build, `queue:restart` | server + a self-restarting queue worker under `concurrently` from your lockfile | `APP_URL=$DEV_URL` (or trust the local proxy) |
| `python` | `.venv`, pip install as `ci-python.yml` does, when a dependency file moved | `uvicorn $APP_MODULE` with `--proxy-headers` (Django: see the file) | forwarded headers trusted from `127.0.0.1` |

Removing a checkout? Remove its containers with it:
`docker rm -f $(docker ps -aq --filter label=colab.dev-setup=<absolute checkout path>)` — a
worktree's `.colab/hooks/pre-remove` is the natural place.

## How to adopt

### Fast CI from day one (#880)

The copy-day defaults; each line says what to do and links the rule.

- **Two lanes from the first copy:** light under 5 minutes on every push, heavy nightly and before a release; what a branch leaves out runs before the release — copy `ci-<stack>-heavy.yml` beside the light one, because without `ci-heavy.yml` the release skips that gate ([Two lanes](#two-lanes--light-on-every-merge-heavy-on-official-builds-and-nightly)).
- **Browser and e2e jobs behind the `changes` filter:** gate each on its flag and name it in `trunk-only-jobs` ([#808](../tools/docs/ci-lanes.md#path-filters--browser-and-e2e-jobs-follow-what-the-push-touches-808)).
- **Batch landing on from the start, where `autonomy: auto-trunk` is granted:** declare `ship-batch: 4` (start at 4–6) ([Batch landing](../CONVENTIONS.md#batch-landing--one-combined-run-then-a-fast-forward-373)).
- **Trunk moving is no reason to merge it into a waiting branch:** merge only on a conflict, a needed landing, or the serial door ([#876](../CONVENTIONS.md#a-waiting-branch-takes-trunk-in-only-when-it-must-876)).
- **Skip work only when its inputs are unchanged since its own last green run, and mark a partial run:** report `selected=true` for what was left out ([#877/#719](../CONVENTIONS.md#one-verdict-per-tree--quick-on-branches-full-once-719)).
- **A job waits for another only when it needs its output:** the deliberate exception is the quick checks before the full ones on a branch ([#734](../tools/docs/ci-lanes.md#a-job-waits-only-for-what-it-needs)).
- **Inside a job, the cheap checks that often fail come first** ([order](../tools/docs/ci-lanes.md#inside-a-job-cheap-and-often-failing-first)).
- **Cache what every job installs or compiles, from the first job:** package caches are hosted-runner only (#512); build output goes to your own store ([cache](../tools/docs/ci-lanes.md#cache-what-every-job-installs-or-compiles)).
- **A flaky test gets an issue, not a re-run:** the single re-run for `red:infra` stays ([red:infra / finding](../tools/docs/ci-gate.md#branch-ci--the-candidates-own-run-read-as-a-class-314)).
- **A static site: copy the page-limits block beside the tests from the start** — each job's rule and the 8-minute target are in [Page limits](#page-limits--a-static-site-opt-in-878).
- **Tests that plant a fault to prove a checker works run only when the checker changes** ([fault planting](../tools/docs/ci-lanes.md#fault-planting-tests-run-only-when-the-checker-changes)).
- **Give each job a time budget and shorten the job that ends last:** rank by waiting time then machine time; check setup before tests, keep it small, and simulate a browser only where needed ([timing](../tools/docs/ci-lanes.md#budget-each-jobs-time-and-shorten-the-one-that-ends-last)).

1. **Copy — use `colab template`.** It copies the template *and* stamps it with the
   current handbook version in one act, so the audit can later tell you when the
   source moved on:

   ```sh
   colab template                                   # list templates + handbook version
   colab template ci-node   --dest .github/workflows/ci.yml
   colab template ci-node-heavy --dest .github/workflows/ci-heavy.yml   # the heavy lane, optional
   colab template release-tag --dest .github/workflows/release.yml
   colab template deploy-xserver --dest .github/workflows/deploy-xserver.yml
   colab template deploy-container --dest .github/workflows/deploy-container.yml
   colab template deploy-container-run.mjs     --dest .github/deploy/deploy-container-run.mjs
   colab template deploy-adapter-portainer.mjs --dest .github/deploy/deploy-adapter-portainer.mjs
   colab template publish-downloads --dest .github/workflows/publish-downloads.yml
   colab template publish-downloads.mjs --dest .github/downloads/publish-downloads.mjs
   colab template docs-lint.mjs --dest tools/docs-lint.mjs   # --dest is required for this one
   ```

   The stamp is one comment line — `# colab-handbook: <name> @ <version>` — prepended
   at the top for a YAML copy. `docs-lint.mjs` opens with a `#!/usr/bin/env node`
   shebang, so its stamp lands on the **second** line instead, spelled `//` (a bare `#`
   anywhere but a shebang is a JS syntax error) — the shebang still has to stay first
   for the file to run. Do a plain `cp` only if you have no `colab` on PATH, and then
   add that stamp line by hand (an unstamped copy is untrackable — the audit will nag
   you to re-copy).
2. **Walk the `# EDIT:` markers.** Each one is a decision only your repo can make:
   which branches exist, self-hosted runner or not, the build command, working
   directory.
3. **Declare your toolchain.** The CI templates refuse to guess a version. Put it in
   `.github/project.yml` (`node: "22"`, `php: "8.4"`, `python: "3.13"`), or rely on
   `.nvmrc` / `package.json engines.node` / `composer.json require.php` /
   `.python-version` / `pyproject.toml requires-python`. If none of these exists,
   CI fails on purpose with a message telling you to declare it. Note that
   `requirements.txt` is **not** one of these — it pins dependencies, not the interpreter.
4. **Add `.github/project.yml`** if you have not — copy the reference at the handbook's
   own `.github/project.yml`. The audit tool and the CI resolution step both read it.
5. **Paste the CLAUDE block** (`repo-CLAUDE-block.md`) so the next agent in the repo can
   find its way back here. Set its `<!-- colab-handbook @ <version> -->` stamp to the
   handbook version you adopted at.
6. **Own it.** From this point the file is yours. Edit freely; nothing overwrites it.

### Adopting a guard in an existing repo — why this is a template at all

**A guard delivered by scaffolding reaches only repos created after it shipped.** We have
measured that: one existed for months and covered a small minority of repositories, while
every older one — public ones included — had `core.hooksPath` set, a hooks directory
present, and no such check in it. Nothing was broken and nothing reported anything. The
repo *looked* configured, which is worse than an obviously empty one, because the state
that makes you go and look never arises.

Templates are copied into repositories that **already exist**. That is the mechanism that
actually propagates here, and it is why a guard belongs in this directory rather than in a
scaffold. A scaffold answers "what does a new repo start with"; a template answers "what
can any repo adopt today". A control that only the newest repos have is not a control.

So, into a repo that already has a `pre-commit` hook — the normal case, since a secret
scan is the one guard almost everything already carries:

```sh
mkdir -p <hooks>/pre-commit.d
git mv <hooks>/pre-commit <hooks>/pre-commit.d/10-secrets   # your existing check, unchanged
cp templates/pre-commit-dispatch <hooks>/pre-commit
cp templates/pre-commit-identity <hooks>/pre-commit.d/20-identity
cp templates/pre-commit-instruction-files <hooks>/pre-commit.d/30-instruction-files
chmod +x <hooks>/pre-commit <hooks>/pre-commit.d/*
cp templates/identity-vocabulary.example ~/.colab/identity-vocabulary   # then EDIT it, outside any repo
```

Four things to know before you do it:

1. **Your existing check is moved, never replaced.** The dispatcher sequences checks; it
   has no opinion about them. Step 2 above is load-bearing — skip it and you have swapped
   a working secret scan for a dispatcher with nothing to dispatch (which refuses to
   commit, so you will find out immediately, but you will have to go and get it back).
2. **Do not simply append the identity scan to your existing hook.** The usual secret-scan
   hook exits early when its scanner is not installed, and everything below that line is
   skipped with it — on exactly the machine that is already least protected. The
   dispatcher's header carries the full argument.
3. **The vocabulary is not ours to ship and not yours to commit.** Without one the scan
   warns on every commit and passes; that is a deliberate no-op, not a silent one.
4. **Verify by committing something you expect it to catch**, once. A guard nobody has ever
   seen fire is indistinguishable from one that is not installed — which is the failure
   this whole section is about.

Repository *metadata* — description, topics, homepage, the name — never passes through git,
so no hook can see any of it, and it is the first thing a visitor reads. That half is a
periodic sweep instead: `node audit.mjs --identity`, documented in
[`audit/README.md`](../audit/README.md). Same vocabulary, same path, same refusal to run
without one.

### Adopting the deploy template — the extra steps

A deploy workflow is the only template that can break something that is already
live, so it carries obligations the CI ones do not:

1. **Do the one-time server preparation first.** It is a checklist in the
   template header — subdomain, certificate, database, the server-side `.env`, the
   deploy key in `authorized_keys`. None of it is automated and the first deploy
   fails without it. Copy that checklist into the repo's runbook rather than
   leaving it in a workflow comment.
2. **Fill the `env:` block, and nothing below it.** Every per-repo value — host,
   user, paths, the server's PHP binary, the smoke URL — lives in that one block
   precisely so your diff against this template stays readable. Editing step
   bodies instead is how the three ancestors of this file drifted ~120 lines apart.
3. **Add the secret, one per repo.** `DEPLOY_SSH_KEY`, never shared between repos
   even when they deploy into the same hosting account: a shared key cannot be
   rotated for one of them, and a leak from any reaches all.
4. **Make `project.yml` true.** A tag deploys only where `deploy: tag` is
   declared. **This does not change your tier** — tier says whether production
   exists and how many gates guard it, and it moves only by the [§9](../CONVENTIONS.md#9-adopting-this) checklist. If
   the repo was `deploy: manual`, switching it now is a deliberate edit (and drop
   the `runbook:` that is no longer the mechanism). Adopting this into a Tier B
   repo is not an adoption at all: it is giving the repo a production, which is a
   different decision.
5. **Keep the smoke test.** It is the only step that distinguishes "the workflow
   went green" from "the site answers", and a deploy can do the first while
   failing the second.
6. **Retro-fitting an existing hand-written deploy workflow is a per-repo job, by
   hand.** Those files have local edits — extra artisan commands, app-specific
   backfills — that a blind overwrite destroys. `colab update` will classify such
   a file as `unrelated` (its name matches this template, its content never came
   from here) and refuse to touch it. That is correct: diff the two yourself and
   move across only what you mean to.

## Reconciliation — how you find out when a template changes

Because you own your copy, nothing pushes updates to you. Instead the copy is
**stamped** with the handbook version it came from, and `audit/audit.mjs` compares that
stamp against the handbook's git history. When a template you copied has changed since
your stamp, the audit flags it: review the diff, take what you want, and re-run
`colab template … --force` to re-stamp. That is the whole loop — no remote calls, no
silent updates, just an honest report that you are behind.

If you're the one editing a template *in this repo* and the change touches no rule at
all — a typo, a broken hyperlink, a comment — write `Rule-Neutral: yes` as a trailer on
that commit. Every adopter's drift finding for it then downgrades to a warn instead of a
hard fail, but only if **every** commit since their stamp declared it. A `ci-*` template's
drift is only ever a suggestion (#607), so the trailer is moot there. Full contract: [CONVENTIONS.md §8](../CONVENTIONS.md#8-conformance-and-reconciliation).

## Keeping honest

`audit/audit.mjs` in this handbook sweeps many repos and reports when a `project.yml`
is missing or incoherent, when a declared toolchain disagrees with what CI actually
pins, when branch names drift, and when a stamped copy has fallen behind its template.
It is advisory — run it locally or on a schedule. It is **not** wired into any repo's CI.
That multi-repo sweep is adopter tooling: it runs from here, unchanged, until its replacement
ships, and then leaves; only the text checks stay
([`audit/README.md`, *What stays and what leaves*](../audit/README.md#what-stays-and-what-leaves-643)).

## Runner policy

Decided 2026-07-19, after a GitHub Actions billing lock stopped every
`ubuntu-latest` job org-wide while self-hosted runners kept working:

| Repo class | `runs-on` | Why |
|---|---|---|
| **Public** repo | `ubuntu-latest` | Free minutes, unaffected by billing — and **never** self-hosted: a fork PR would execute arbitrary code on your runner. |
| **Private** CI | `[self-hosted, <class>]` — a job class, never a host ([CONVENTIONS.md §7, *Runner classes*](../CONVENTIONS.md#runner-classes--runs-on-names-a-job-class-never-a-host-720)) — **where the org's pool carries that class online**; `ubuntu-latest` otherwise | Immune to billing, persistent tool caches, local network. Runners are registered per-org — one org's runner serves nothing in another org. Register a runner for an org when its billing or scale makes it worth it, not preemptively. Each template's `runs-on` `EDIT:` names the class its job takes. |
| **Private** deploy | its own restricted runner label, outside the classes — plus a `docker` label when the job runs `docker` (for example `[self-hosted, linux, docker]`), never a pool label alone | Deploys must never queue behind CI jobs; a label set without `docker` can match docker-less runners, so an image-building deploy fails at random. |

Self-hosted job hygiene: no `sudo`, install tools into `$RUNNER_TEMP`, never
write outside the workspace, prefer the runner's native toolchains. A shared
runner is infrastructure, not a throwaway VM.

### Self-hosted patterns that earn their place

- **Split a test matrix by purpose.** The leg matching production is the release
  gate → self-hosted (immune to billing/outage). Forward-compat legs (next PHP,
  next Node) are reconnaissance → keep them on hosted runners with
  `continue-on-error: true`. Losing an advisory signal during an outage is fine;
  losing the gate is not.
- **Service containers on a shared runner: never fix the host port.** The runner
  machine likely runs its own database on the default port. Publish the container
  port unmapped (`- 3306`) and read the randomly assigned host port from the job's
  service context (`job.services.mysql.ports['3306']`), threading it through your
  env. A fixed `3306:3306` works exactly until the first job lands on a runner
  that already listens there.

### One run per commit — why the CI templates have no `pull_request` trigger (#512)

The three `ci-*` templates trigger on `push: ['**']` and `workflow_dispatch`. A same-repo PR
commit gets the push run and nothing else; a `pull_request` trigger beside it ran the suite twice
and let the later run, which tests the merge ref, decide the verdict. Two edits belong to a copy:
a repo that goes back to trunk-only push restores `pull_request: branches: [<trunk>]`, and a repo
that accepts fork PRs keeps one (a fork's push never runs a workflow here). Detail:
`CONVENTIONS.md` §4, *Branch CI*.
