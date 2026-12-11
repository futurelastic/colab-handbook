# Planning and conclusions — where the plan file lives and how a path is checked

The mechanics behind [CONVENTIONS.md §5](../../CONVENTIONS.md#5-claiming-work--how-to-say-im-on-this) — the plan directory settings and their resolution, and the holders check before a conclusion is written. The rules stay there in words that name no tool; how this repo's CLI carries them out lives here. Moved verbatim from CONVENTIONS.md §5 by #777 — only links were retargeted; each section keeps its heading there. Frozen with the rest of §5 ([ADR 604](../../docs/adr/604-scope-freeze.md)). What lives in this directory, and why: [README](README.md).

## Planning — a plan file that outlives one command, and who drafts it (#94)

The rule: [CONVENTIONS.md, *Planning — a plan file that outlives one command, and who drafts it (#94)*](../../CONVENTIONS.md#planning--a-plan-file-that-outlives-one-command-and-who-drafts-it-94).

**The directory is a setting, and it is not under `.claude/` (#488).** `COLAB_PLANS_DIR`
overrides `.plans` (relative to the main checkout, or absolute); `COLAB_BRIEFS_DIR` does
the same for dispatch briefs, default `.briefs`. **Writers write only the configured
dir. Readers** (`code-wrap`'s hand-off check, `code-ship`'s grade and teardown, `colab
ship`'s plan journal) **read the configured dir first, then the legacy
`.claude/plans/`**, for one transition; teardown deletes the plan wherever it found it.
Old files are never moved. `colab worktree new` and `colab adopt --local` hide the
configured dirs and the legacy one in the clone's shared `.git/info/exclude`, and a
scratch file left inside a worktree never makes its teardown refuse
(`tools/lib/scratch-dirs.js`).

**Resolved via an absolute path, never bare relative (#113):**

```sh
MAIN_REPO="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
case "${COLAB_PLANS_DIR:-.plans}" in /*) PLANS_DIR="$COLAB_PLANS_DIR" ;; *) PLANS_DIR="$MAIN_REPO/${COLAB_PLANS_DIR:-.plans}" ;; esac
PLAN="$PLANS_DIR/issue-<N>.md"                       # write here
LEGACY_PLAN="$MAIN_REPO/.claude/plans/issue-<N>.md"  # read here too, after $PLAN (#488 transition)
```

## Writing a conclusion down — the decision and the document are two units

The rule: [CONVENTIONS.md, *Writing a conclusion down — the decision and the document are two units*](../../CONVENTIONS.md#writing-a-conclusion-down--the-decision-and-the-document-are-two-units).

**The collision unit is the file (the hunk), never the folder** — two sessions each
adding a new file under one tree cannot conflict:

```sh
colab holders <path>          # fetches first; refuses to say "clean" if it could not
```

Empty output (or a nonexistent path) is clean ground; non-empty is information — group
only when theirs changes the same logic (*Grouping*) or the path is `contention.coupled`.
`unknown` still means *look*, never *assume clear*.

**It fetches before it enumerates.**
`--no-fetch` (offline, or a pinned view) still reports holders it *can* see, but
**refuses** the clean verdict with exit 2 instead of printing it.

No `colab` installed: `git fetch --prune origin` **first**, then `git log --all --not
origin/<trunk> --source --format='%S' -- <path> | sort -u` — the fetch is not optional
there either, and every ref it lists is a candidate, not a verdict; check each by hand.
