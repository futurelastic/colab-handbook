#!/usr/bin/env bash
# selection-base — the commit a path selection compares with, computed once per job (#886).
#
# Reads COLAB_BASE_JOBS (newline-separated job names, every shard listed), COLAB_BASE_RUN_ALL
# (true forces a full run), COLAB_BASE_SELECTOR_PATHS (whitespace-separated `case` globs naming the
# selector's own files), and the standard GITHUB_* variables plus GH_TOKEN. Writes the composite
# action's outputs (kind, base, files-path, reason) and always exits 0.
#
# kind:
#   green       the newest push run where every named job passed, on this branch, with no copy and
#               no change since that touches .github/, the selector's own paths, or a toolchain /
#               lockfile — the job may compare against that commit (base) and its changed files.
#   merge-base  the merge base with trunk (base) and the files since it.
#   all         run everything; base and files-path are empty.
#
# Every unreadable or unknown case runs more tests, never fewer. The script holds no GitHub
# expression syntax because ci-light.yml carries the same text in a workflow-level `env:` block
# (#886).

trim() { local s="$1"; s="${s#"${s%%[![:space:]]*}"}"; s="${s%"${s##*[![:space:]]}"}"; printf '%s' "$s"; }

WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/selection-base.XXXXXX")"
OUT="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/selection-base-files.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

finish() { # <kind> <base> <files> <reason> [run]
  local kind="$1" base="$2" files="$3" reason="$4" run="${5:-}"
  if [ "$kind" = all ]; then rm -f "$OUT"; files=""; fi
  printf '%s\n' "$reason" | tr '\n\r' '  ' > "$WORK/reason"
  reason="$(cat "$WORK/reason")"
  {
    printf 'kind=%s\n' "$kind"
    printf 'base=%s\n' "$base"
    printf 'files-path=%s\n' "$files"
    printf 'reason=%s\n' "$reason"
  } >> "${GITHUB_OUTPUT:-/dev/null}"
  printf '::notice title=selection-base::%s\n' "$reason"
  {
    printf '### Selection base\n\n'
    printf -- '- kind: `%s`\n' "$kind"
    [ -z "$base" ] || printf -- '- base: `%s`\n' "$base"
    [ -z "$run" ] || printf -- '- run: `%s`\n' "$run"
    [ -z "$files" ] || printf -- '- paths: `%s`\n' "${CMP_LINES:-0}"
    printf -- '- why: %s\n' "$reason"
  } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
}

all() { finish all "" "" "$1"; }

# Compare base...head once: status, behind_by, merge-base sha, file count and both names of a
# rename. Files land in OUT, one repository-root-relative path per line.
CMP_STATUS=""; CMP_BEHIND=""; CMP_MB=""; CMP_NF=""; CMP_LINES=0
run_compare() { # <base> <head>
  CMP_STATUS=""; CMP_BEHIND=""; CMP_MB=""; CMP_NF=""; CMP_LINES=0
  if ! gh api "repos/$REPO/compare/$1...$2?per_page=1" --jq '
    "status=" + (.status // ""),
    "behind=" + (if .behind_by == null then "" else (.behind_by | tostring) end),
    "mb=" + (.merge_base_commit.sha // ""),
    "nf=" + (((.files // []) | length) | tostring),
    ((.files // [])[] | "F=" + .filename),
    ((.files // [])[] | select((.previous_filename // "") != "") | "F=" + .previous_filename)
  ' > "$WORK/cmp" 2>"$WORK/err"; then
    return 1
  fi
  : > "$OUT"
  while IFS= read -r l; do
    case "$l" in
      status=*) CMP_STATUS="${l#status=}" ;;
      behind=*) CMP_BEHIND="${l#behind=}" ;;
      mb=*) CMP_MB="${l#mb=}" ;;
      nf=*) CMP_NF="${l#nf=}" ;;
      F=*) CMP_LINES=$((CMP_LINES + 1)); printf '%s\n' "${l#F=}" >> "$OUT" ;;
    esac
  done < "$WORK/cmp"
  return 0
}

is_sha() { case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac; [ "${#1}" -eq 40 ]; }

# A changed path that must send the job back to the merge base: the workflow directory, the
# selector's own globs, or a toolchain / lockfile at any depth.
forbidden() {
  local p="$1" pat base
  case "$p" in .github|.github/*) return 0 ;; esac
  base="${p##*/}"
  case "$base" in
    package.json|package-lock.json|npm-shrinkwrap.json|pnpm-lock.yaml|pnpm-workspace.yaml|yarn.lock|bun.lock|bun.lockb|.npmrc|composer.json|composer.lock|pyproject.toml|requirements*.txt|constraints*.txt|poetry.lock|uv.lock|pdm.lock|Pipfile|Pipfile.lock|setup.py|setup.cfg|go.mod|go.sum|Cargo.toml|Cargo.lock|Gemfile|Gemfile.lock|rust-toolchain|rust-toolchain.toml|.nvmrc|.node-version|.python-version|.ruby-version|.tool-versions|mise.toml|.mise.toml)
      return 0 ;;
  esac
  if [ -n "${SELECTORS:-}" ]; then
    set -f # a selector glob is a pattern for `case`, never expanded against the runner's files
    for pat in $SELECTORS; do
      # shellcheck disable=SC2254
      case "$p" in $pat) set +f; return 0 ;; esac
    done
    set +f
  fi
  return 1
}

RUNNER_TEMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
REPO="${GITHUB_REPOSITORY:-}"
SHA="${GITHUB_SHA:-}"
EVENT="${GITHUB_EVENT_NAME:-}"
RUN_ID="${GITHUB_RUN_ID:-}"
REF_NAME="${GITHUB_REF_NAME:-}"
[ -n "$REF_NAME" ] || REF_NAME="${GITHUB_REF#refs/heads/}"
JOBS="$(printf '%s' "${COLAB_BASE_JOBS:-}" | tr -d '\r')"
SELECTORS="$(printf '%s' "${COLAB_BASE_SELECTOR_PATHS:-}" | tr '\n\r' '  ')"
RUN_ALL="${COLAB_BASE_RUN_ALL:-}"
export REPO RUN_ID

# 1. Anything that is not a branch push / pull request, or a forced full run, runs everything.
case "$RUN_ALL" in true|True|TRUE|1|yes) all "run-all is set — running everything" ;; esac
case "$EVENT" in
  push|pull_request) ;;
  *) all "event '$EVENT' is not a push or pull request — running everything" ;;
esac
if [ "$EVENT" = push ]; then
  case "${GITHUB_REF_TYPE:-}" in
    "") case "${GITHUB_REF:-}" in refs/heads/*) ;; *) all "push ref '${GITHUB_REF:-}' is not a branch — running everything" ;; esac ;;
    branch) ;;
    *) all "push of a ${GITHUB_REF_TYPE} is not a branch — running everything" ;;
  esac
fi
command -v gh >/dev/null 2>&1 || all "gh is not installed — running everything"
is_sha "$SHA" || all "head sha '$SHA' is not a commit — running everything"
[ -n "$REPO" ] || all "GITHUB_REPOSITORY is not set — running everything"
[ -n "$REF_NAME" ] || all "the ref name could not be read — running everything"

# 2. Trunk from .github/project.yml at the head sha, with the gate's own read.
if ! DESC="$(gh api "repos/$REPO/contents/.github/project.yml?ref=$SHA" -H 'Accept: application/vnd.github.raw' 2>/dev/null)" || [ -z "$DESC" ]; then
  all "could not read .github/project.yml at $SHA — running everything"
fi
TRUNK="$(printf '%s\n' "$DESC" | sed -nE "s/^trunk:[[:space:]]*[\"']?([A-Za-z0-9._/-]+).*/\1/p" | head -n 1)"
[ -n "$TRUNK" ] || all ".github/project.yml at $SHA declares no trunk: — running everything"

# 3. A push to trunk or to main never selects.
[ "$REF_NAME" != "$TRUNK" ] || all "the ref is trunk ($TRUNK) — running everything"
[ "$REF_NAME" != main ] || all "the ref is main — running everything"

# 4. The merge base with trunk and its files: the fallback every path below lands on.
if ! run_compare "$TRUNK" "$SHA"; then
  all "could not compare $TRUNK...$SHA — running everything"
fi
MB_SHA="$CMP_MB"
is_sha "$MB_SHA" || all "the compare of $TRUNK...$SHA gave no merge base — running everything"
if [ -z "$CMP_NF" ] || [ "$CMP_NF" -ge 300 ] || [ "$CMP_LINES" -ge 300 ]; then
  all "the diff from $TRUNK to $SHA has no files or 300+ paths — running everything"
fi
[ "$CMP_LINES" -gt 0 ] || all "the diff from $TRUNK to $SHA has no files — running everything"
cp "$OUT" "$WORK/mb-files"

to_merge_base() { # <reason>
  if [ -f "$WORK/mb-files" ]; then cp "$WORK/mb-files" "$OUT"; fi
  CMP_LINES="$(grep -c . "$OUT" 2>/dev/null || true)"
  finish merge-base "$MB_SHA" "$OUT" "$1"
}

# 5. A green base is searched only on a branch push that is not a batch landing, with jobs named.
if [ "$EVENT" != push ]; then
  to_merge_base "a $EVENT compares with the merge base ($TRUNK)"
fi
case "$REF_NAME" in ship-batch/*) to_merge_base "a ship-batch ref compares with the merge base ($TRUNK)" ;; esac
JOBS="$(printf '%s\n' "$JOBS" | grep -v '^[[:space:]]*$' || true)"
[ -n "$JOBS" ] || to_merge_base "no jobs were named — comparing with the merge base ($TRUNK)"

# 6. This run's workflow, and its newest 10 push runs on this branch (this run excluded).
if ! WFID="$(gh api "repos/$REPO/actions/runs/$RUN_ID" --jq '.workflow_id // ""' 2>/dev/null)" || [ -z "$WFID" ]; then
  to_merge_base "could not read this run's workflow id — comparing with the merge base ($TRUNK)"
fi
if ! gh api -X GET "repos/$REPO/actions/workflows/$WFID/runs" \
      -f event=push -f branch="$REF_NAME" -f per_page=10 \
      --jq '.workflow_runs[] | select((.id | tostring) != env.RUN_ID and .head_repository.full_name == env.REPO) | "\(.id)\t\(.head_sha)\t\(.run_started_at // "")\t\(.html_url // "")"' \
      > "$WORK/runs" 2>"$WORK/err"; then
  to_merge_base "could not list this workflow's push runs on $REF_NAME — comparing with the merge base ($TRUNK)"
fi

# 7. The newest qualifying run: every named job succeeded, every non-skipped job of those names
#    succeeded, no job was copied from an earlier attempt, and the list was not cut at 100.
#    A run that does not qualify is passed over.
found=
while IFS=$'\t' read -r CID CSHA CSTART CURL; do
  [ -n "$CID" ] || continue
  is_sha "$CSHA" || to_merge_base "candidate run $CID has no readable head sha — comparing with the merge base ($TRUNK)"
  if ! QUAL="$(CB_JOBS="$JOBS" CB_RUN_STARTED="$CSTART" gh api "repos/$REPO/actions/runs/$CID/jobs?per_page=100" --jq '
    if .total_count > (.jobs | length) then "cut"
    else
      (env.CB_JOBS | split("\n") | map(gsub("^\\s+|\\s+$"; "")) | map(select(. != ""))) as $names
      | ([.jobs[] | select(.name as $n | any($names[]; . == $n))]) as $mine
      | if any($names[]; . as $n | any($mine[]; .name == $n and .conclusion == "success") | not) then "missing"
        elif any($mine[]; .conclusion != "skipped" and .conclusion != "success") then "not-green"
        elif any($mine[]; .conclusion == "success" and ((.started_at // "") == "" or (env.CB_RUN_STARTED // "") == "" or .started_at < env.CB_RUN_STARTED)) then "copied"
        else "ok" end
    end' 2>/dev/null)"; then
    to_merge_base "could not list the jobs of run $CID — comparing with the merge base ($TRUNK)"
  fi
  case "$QUAL" in
    ok) found="$CID $CSHA $CURL"; break ;;
    cut|missing|not-green|copied) continue ;;
    *) to_merge_base "could not read the jobs of run $CID — comparing with the merge base ($TRUNK)" ;;
  esac
done < "$WORK/runs"
[ -n "$found" ] || to_merge_base "no green run of every named job on $REF_NAME — comparing with the merge base ($TRUNK)"
read -r CID CSHA CURL <<EOF
$found
EOF

# 8. The candidate must be an ancestor of the head with no commits behind it, and its merge base
#    with trunk must be the same as the head's.
if ! run_compare "$CSHA" "$SHA"; then
  to_merge_base "could not compare the green run's $CSHA to $SHA — comparing with the merge base ($TRUNK)"
fi
case "$CMP_STATUS" in
  ahead|identical) ;;
  *) to_merge_base "green run $CID at $CSHA is not an ancestor of $SHA (${CMP_STATUS:-unknown}) — comparing with the merge base ($TRUNK)" ;;
esac
[ "$CMP_BEHIND" = 0 ] || to_merge_base "green run $CID at $CSHA is $CMP_BEHIND commit(s) behind $SHA — comparing with the merge base ($TRUNK)"
if ! CMB="$(gh api "repos/$REPO/compare/$TRUNK...$CSHA?per_page=1" --jq '.merge_base_commit.sha // ""' 2>/dev/null)"; then
  to_merge_base "could not read the merge base of green run $CID's $CSHA with $TRUNK — comparing with the merge base ($TRUNK)"
fi
[ "$CMB" = "$MB_SHA" ] || to_merge_base "green run $CID at $CSHA has a different merge base with $TRUNK (trunk was merged into the branch) — comparing with the merge base ($TRUNK)"

# 9. The diff since the green commit must be small and touch none of the files that could change
#    what a selection means.
if [ -z "$CMP_NF" ] || [ "$CMP_NF" -ge 300 ] || [ "$CMP_LINES" -ge 300 ]; then
  to_merge_base "the diff since green run $CID has 300+ paths — comparing with the merge base ($TRUNK)"
fi
while IFS= read -r p; do
  [ -n "$p" ] || continue
  if forbidden "$p"; then
    to_merge_base "green run $CID is stale: the diff since it touches $p — comparing with the merge base ($TRUNK)"
  fi
done < "$OUT"

finish green "$CSHA" "$OUT" "the named jobs last passed in run $CID at $CSHA and the diff since touches no workflow, selector or toolchain file" "$CID"
