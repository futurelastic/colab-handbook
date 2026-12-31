# 872 — Migration grants and round-trip proof on a Forgejo/Gitea remote

## Status

Accepted — implemented for #872.

## Context

On a GitHub remote, `colab ship` reads a migration grant directly from the issue (label,
comment, author permission, reopened/closed state) and proves reviewer Condition R from
GitHub's Actions runs and jobs. On a Forgejo remote the same branch cannot call `gh`, and
Forgejo's model differs in three ways that matter:

- A runner job that is skipped is still posted as a `success` commit status with description
  `Has been skipped`, and any token with write permission can post a status. A status alone
  therefore cannot prove a job ran.
- Forgejo v15.0.6 exposes jobs only as rows at `GET /repos/{o}/{r}/actions/tasks`
  (`{ total_count, workflow_runs: [{ name, head_sha, run_number, status, created_at }] }`),
  newest first, with no
  steps-of-a-run or log route and no API that writes a task row.
- `CreatePlaceholderTask` can write a task row for the outer job of a reusable-workflow call
  (`uses:` at job level) with no runner behind it, copying the called job's status.

`colab migration-grant` also cannot create a grant on a forge: `colab` writes nothing to a forge's
tracker (#678), so the label and comment are written by a person with forge permissions, while
`ship` must still honour the result.

## Decision

- **Grants on a forge are read through the forge engine, never `gh`.** The label, issue state,
  comment body/time, label actors and permissions use the Forgejo reader, with the same
  checks as GitHub. Comment times are normalised from Forgejo's local offset to UTC before
  sorting; an unparseable time makes the record unreadable (fail closed).
- **`migration-grant` on a forge writes nothing.** `--branch <branch>` runs local validation,
  requires the issue open and the `migration-granted` label present, and for a reviewer
  `ci-roundtrip: pass` record checks round-trip proof at the recorded head. It prints the
  exact comment body alone on stdout and the posting + label steps on stderr. `--revoke`
  prints the label removal first, then the receipt. `--list` and release-version bindings
  (`vX.Y.Z`) refuse on a forge because they depend on `gh` release plumbing; grant a branch.
- **Condition R reads runner task rows.** Read the runs at the head, raw (unfolded) statuses,
  and `/actions/tasks` (`workflow_runs`) newest-first until a row predates the earliest run's
  `created`, with a page cap. A task counts only when `head_sha` and `run_number` match a run at this head; per
  run/job only the newest task counts (timestamp ties go to the earlier API row). A leg is
  defined by a status pointing at an Actions run at this head; a dispatch run posts no status,
  so its tasks may satisfy a leg but never define one. A reusable `uses:` job is refused by
  reading the workflow file at the head. A pass needs a successful task, a finished run, and a
  clean status (`success`, not `Has been skipped`) or no status with a successful run. Any
  unread, cap hit, skipped task, unfinished run, unusable workflow file or missing job fails
  closed.
- **Workflow folder coverage is forge-aware.** Templates, the reviewer-policy audit and R's
  “workflow edited” guard read the first present of `.forgejo/workflows`,
  `.gitea/workflows`, `.github/workflows` on a forge, and `.github/workflows` on GitHub.
  `cure-diff` counts all three as workflow folders for the touched check; an unreadable diff
  counts as touched.

## Consequences

- `colab ship` can accept a human or reviewer migration grant on a Forgejo remote without
  `gh`, and refuses on the same trust and proof failures as GitHub.
- A skipped job, a posted status with no runner, a reusable-workflow placeholder task, a
  dispatch-only repository, an unread response or a workflow-folder edit cannot satisfy R.
- Minting on a forge requires a person to post the printed comment and add the label; `--list`
  and release-version grants wait for a forge-native release gate.
- The one intended change on GitHub: a branch that edits `.forgejo/` or `.gitea/` workflows, or
  moves a file out of a workflow folder, now fails R there too.
- The forge fixture shapes are the Forgejo 15.0.6 replies measured live on #861
  (2026-12-31): `/actions/tasks` returns `{ total_count, workflow_runs }` (an empty
  `workflow_runs` list past the end), and the proof rule accepted a true head while
  refusing a skipped one. `GET /actions/tasks` and the reader are therefore verified
  live; the `colab migration-grant` command and `colab ship --dry` themselves were not
  run live there (#861, #873).
