#!/usr/bin/env node
// colab-handbook convention audit.
//
// This is NOT in-repo CI. It is a CLI you run locally (or on a schedule) that audits
// MANY repositories across MULTIPLE owners at once — five of them, GitHub orgs and
// personal accounts alike — plus local-only repos that have no GitHub presence
// at all. That breadth is the point: the failure mode it exists to catch is drift
// BETWEEN repos, which no single repo's CI can ever see.
//
// Why it left CI: a convention guard living inside each repo can only check the repo
// it ships in, has to be copied everywhere to be useful, and rots differently in each
// copy. One external auditor with one source of truth is simpler and honest about
// what it is — an advisory report, not a gate.
//
// Dependencies: none. Plain Node, plus `gh` shelled out for GitHub API reads (only
// when a repo is given as an owner/name slug rather than a local path).
//
// It also runs RECONCILIATION checks: copied handbook artifacts carry a stamp naming
// the template and the handbook version they were copied at (see `colab template`).
// This audit compares each stamp against the handbook's own git history and flags a
// repo whose copy is now behind a changed template — so an adopted repo finds out via
// the audit, not by luck. The handbook is this checkout (the audit knows its own
// location); its current version is `git describe --tags --abbrev=0`.
//
// Repo list resolution (highest precedence first):
//   1. --config <path>            explicit; errors if missing
//   2. ~/.colab/repos.txt         machine-local fleet registry (PRIVATE, not committed)
//   3. <this dir>/repos.txt       the committed neutral example (fallback only)
// (COLAB_HOME overrides ~/.colab, matching the colab CLI.)
//
// Usage:
//   node audit.mjs                       # audit everything in the resolved repo list
//   node audit.mjs --local ~/code/foo    # audit one local path, ad hoc
//   node audit.mjs --config other.txt    # a different repo list
//   node audit.mjs --json                # machine-readable
//   node audit.mjs --quiet               # only repos with findings
//   node audit.mjs --identity            # also scan PUBLIC repository METADATA (description,
//                                        # topics, homepage, name) against the operator's
//                                        # private identity vocabulary — see "Identity" below
//   node audit.mjs --batch-history       # also read each local repo's batch landing history
//                                        # (colab batch-stats --json) — see "Batch history" below
//   node audit.mjs --base <rev>          # the instruction-file ratchet's base for LOCAL repos
//                                        # (default origin/<trunk>) — see checkInstructionFileShape
//   node audit.mjs --offline             # local checks only: no GitHub read at all — see "Remote cache"
//   node audit.mjs --fresh               # ignore the cache TTL: re-ask GitHub (still conditional)
//   node audit.mjs --cache-ttl <secs>    # how long a cached GitHub read is served unasked
//                                        # (default 600; env COLAB_AUDIT_CACHE_TTL; 0 = always ask)
//
// Remote cache (#593): the GitHub reads (repository metadata, labels, and a slug target's files,
// branches and tags) are cached across runs, one file per repo under COLAB_AUDIT_CACHE_DIR, else
// ${COLAB_HOME:-~/.colab}/cache/audit when that home already exists (the audit never creates it).
// Within the TTL a read costs no request; past it each page is re-asked with If-None-Match, and a
// 304 costs no quota. A rate limit or no response serves the cached copy, marked stale. --json
// states per repo where its remote facts came from (`remote`). --offline is the cheap frequent
// pass: local checks only, remote-only (slug) entries skipped, and it refuses --identity,
// --batch-history and --fresh, which all need the network.
//
// Identity (--identity): metadata never passes through git, so the pre-commit identity scan
// (templates/pre-commit-identity) structurally cannot see it, and it is the first thing a
// visitor reads. This is the periodic sweep for it. The vocabulary is supplied by path and
// kept outside every repo — COLAB_IDENTITY_VOCAB, else ${COLAB_HOME:-~/.colab}/identity-
// vocabulary — and is never shipped, printed, or written into a report. Off unless asked
// for: it needs the network, and a fleet sweep must stay runnable offline.
//
// Batch history (--batch-history, #556): per LOCAL repo, the measured batch picture from
// `colab batch-stats --json` — overlap of serial landings with a partner inside their trunk-CI
// cycle, batch fill, first-attempt green rate, eviction rate. Shown, never judged on its own:
// an advisory is raised ONLY against a `batch-*` value the repo declares under `thresholds:`
// in project.yml, and none of those has a default. Off unless asked for, like --identity: it
// reads the CI history over the network (one API listing per day of the window).
//
// Exit code: 0 when every repo passes, 1 when any repo has a finding, 2 on a usage
// error. Findings never crash the run — a repo missing project.yml is a result, not
// an exception.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, basename, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// The stamp/drift logic is SHARED with `colab update` (tools/lib/stamp.js), which refreshes what
// this tool reports. Two readings of a stamp that disagreed about what "behind" means is the
// two-places-drift disease this handbook exists to kill, so there is one implementation. It is
// CommonJS because the CLI is; `createRequire` is how ESM consumes it.
const require = createRequire(import.meta.url);
const stamp = require("../tools/lib/stamp.js");
// The convention-label set is shared with adoption/sync (they provision what this reports),
// so the three surfaces cannot drift about what the full set is. See tools/lib/labels.js.
const { missingConventionLabels, staleConventionDescriptions, MINIMAL_LABEL_NAMES } = require("../tools/lib/labels.js");
// #393: "adopted locally, not committed" — one classifier, shared with `colab adopt --local`.
const { localAdoptionState } = require("../tools/lib/local-adopt.js");
// #158 heading slugs, shared with the rule-inventory check (#632).
const { collectHeadingSlugs } = require("../tools/lib/md-anchors.js");
// #144's authority-flip precedence ladder — shared with `tools/colab` for the same reason
// every other cross-tool reading in this file is: two implementations of "which key governs"
// is exactly the two-places-drift disease this handbook exists to kill.
const axisAuthority = require("../tools/lib/axis-authority.js");
// #137's falsifier evidence-gathering — shared with `colab adopt` (#199) for the identical
// reason: `install.sh` freezes tools/colab + tools/lib/ only, nothing under audit/ is frozen,
// so anything both need has to live in tools/lib/. This module only gathers evidence; the
// severity policy built on top of it (warn vs fail, the 2-of-5 reach) stays here.
const {
  VERSION_TAG_RE, versionShapedTags, DEPLOY_BASENAME_RE, consumerEvidence, describeEvidence,
} = require("../tools/lib/consumer-evidence.js");
// #207: the exposure mechanism contract's ONE shared representation — this file used to hand-
// encode the VALIDATOR half (report every violation) separately from `colab adopt`'s CONSTRUCTOR
// half (does declaring this exposure value stay possible at all?). Same install.sh-freezes-
// tools/lib/ reasoning as the other requires on this page.
const { evaluateExposure, singleTrunkViolation } = require("../tools/lib/exposure-shape.js");
// #208's `writes` split precedence ladder — same shared-module reasoning as axisAuthority
// above, reused for a second axis rather than a bespoke second mechanism.
const writesAuthority = require("../tools/lib/writes-authority.js");
// #337's `release:` block — CONVENTIONS §6's release routes (#421) as one derivation table, plus the
// narrow-never-widen validation of what a repo declares. Shared with `colab release cut` (#338)
// so the audit and the tool that cuts tags can never read the routes two ways.
const releasePolicy = require("../tools/lib/release-policy.js");
// #394: the owner's-branch block — shape and collisions, shared with `colab deliver` and every
// push-site guard in the CLI, so the audit and the tool can never disagree about what it means.
const ownerBranchLib = require("../tools/lib/owner-branch.js");
const npmGuard = require("../tools/lib/npm-publish-guard.js");
const installRoute = require("../tools/lib/install-route.js");
const releaseRunner = require("../tools/lib/release-runner.js"); // #453
const { parseWorkflowOn, workflowFiresOnTag, prereleaseTagTriggers, workflowsFiringOnBranchPush, instructionFilesCallerFindings } = require("../tools/lib/workflow-triggers.js");
// #721: a copied CI gate, or one that never skips, is drift — the pure reading lives with its tests.
const gateDrift = require("../tools/lib/gate-drift.js");
const shipBatch = require("../tools/lib/ship-batch.js");
const integrationProfile = require("../tools/lib/integration-profile.js"); // #610
const ciProfile = require("../tools/lib/ci-profile.js"); // #559
const thresholdsLib = require("../tools/lib/thresholds.js"); // #560
const branchPrune = require("../tools/lib/branch-prune.js"); // #855
const batchHistory = require("../tools/lib/batch-history.js"); // #556
// #593: every GitHub REST read goes through one on-disk, per-repo cache (ETag + TTL) — see the module.
const auditCache = require("../tools/lib/audit-cache.js");
// #383: where migrations live — the one rule `colab ship`'s gate and `release cut` read; the audit
// validates the `migrations:` declaration against it and reports a `*/migrations/` dir it misses.
const migrationPaths = require("../tools/lib/migration-paths.js");
// #398: the `migration-grant:` policy key — read through the same module `colab migration-grant` uses.
const migrationGrant = require("../tools/lib/migration-grant.js");
const tracker = require("../tools/lib/tracker.js");
// #504: the `ci-grant:` policy key — read through the same module `colab ci-grant` uses.
const ciGrantLib = require("../tools/lib/ci-grant.js");
// #407: the optional `trust-humans` list — read through the same module every grant reader uses.
const trustHumansLib = require("../tools/lib/trust-humans.js");
// #739: `.github/factories.yml` — the trust file for several teams on one repository.
const factoriesLib = require("../tools/lib/factories.js");
// #403: the `live-env:` key — read through the same module `colab gate-hermetic` uses.
const hermeticLib = require("../tools/lib/hermetic.js");
// #762: the `data:` fact — read through the same module `colab ship`'s migration gate uses.
const dataExemptionLib = require("../tools/lib/data-exemption.js");
// #493: the `tree-reuse:` opt-out — read through the same module `colab ship` reads citations with.
const treeGreenLib = require("../tools/lib/tree-green.js");
// #570: the `ci-docs-skip:` opt-in — read through the same module whose rule the CI guard mirrors.
const docsOnlyLib = require("../tools/lib/docs-only.js");
// #503: `ship-gate-workflows:` / `ship-ignore-workflows:` — read through the same module ship's CI gate uses.
const verifyRunsLib = require("../tools/lib/verify-runs.js");
// #736: `release-only-checks:` — read through the same module ship's release-only door uses.
const releaseOnlyLib = require("../tools/lib/release-only.js");
// #410: the optional `gate:` block — read through the same module the skills name.
const gateLib = require("../tools/lib/gate.js");
// #417: CLAUDE.md as a thin shell over AGENTS.md — the @-import resolver and the tool-block table,
// shared with `colab adopt` so the shell it writes and the shape the audit checks are one shape.
const instructionFile = require("../tools/lib/instruction-file.js");
const instructionGate = require("../tools/lib/instruction-gate.js"); // #588
// #228's identity vocabulary — resolution, parsing, matching and REDACTION. Shared with the
// conformance test that holds it and the shell hook (templates/pre-commit-identity) to the
// same semantics; the shell scanner cannot require it (a template lands in repos with no
// Node and no tools/lib/), which is exactly why the semantics needed one written home.
const identity = require("../tools/lib/identity.js");
const {
  handbookInfo, templateNames, templateChangedSince, cmpParts, cmpSemver,
  parseWorkflowStamp, parseClaudeStamp, workflowProvenance, unstampedFinding, isCiProvenance, looksLikeHandbookClaude,
} = stamp;

const HERE = dirname(fileURLToPath(import.meta.url));
// audit/ lives inside the handbook checkout; COLAB_HANDBOOK overrides for running the
// audit from elsewhere (or for tests that point at a scratch handbook).
const HANDBOOK_ROOT = process.env.COLAB_HANDBOOK ? resolve(process.env.COLAB_HANDBOOK) : resolve(HERE, "..");
const COLAB_HOME = process.env.COLAB_HOME || join(homedir(), ".colab");

// ---------------------------------------------------------------------------- args

function parseArgs(argv) {
  // config === null means "resolve from the precedence chain"; a string means explicit.
  const opts = { config: null, locals: [], slugs: [], json: false, quiet: false, help: false, identity: false, batchHistory: false, offline: false, fresh: false, cacheTtl: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--quiet" || a === "-q") opts.quiet = true;
    else if (a === "--identity") opts.identity = true;
    else if (a === "--batch-history") opts.batchHistory = true;
    else if (a === "--offline" || a === "--no-remote") opts.offline = true;
    else if (a === "--fresh") opts.fresh = true;
    else if (a === "--cache-ttl") {
      const p = argv[++i];
      if (p === undefined) die("--cache-ttl needs a number of seconds");
      opts.cacheTtl = p;
    }
    else if (a === "--base") {
      const p = argv[++i];
      if (!p) die("--base needs a rev");
      opts.base = p;
    }
    else if (a === "--local") {
      const p = argv[++i];
      if (!p) die("--local needs a path");
      opts.locals.push(p);
    } else if (a === "--config" || a === "-c") {
      const p = argv[++i];
      if (!p) die("--config needs a path");
      opts.config = p;
    } else if (a === "--help" || a === "-h") {
      // Signal, don't print-and-exit. The help text is ~12 KB — larger than a
      // pipe buffer — so exiting here truncated it for any reader that is not
      // a terminal. See the note above process.exitCode in main.
      opts.help = true;
      return opts;
    } else if (a.startsWith("-")) die(`unknown flag: ${a}`);
    else opts.slugs.push(a); // bare argument = slug or path
  }
  return opts;
}

// Resolve the repo-list file per the documented precedence. Returns { path, source }
// or null when auditing only --local / positional targets (no list needed).
function resolveConfig(opts) {
  if (opts.config) {
    if (!existsSync(opts.config)) die(`config not found: ${opts.config}`);
    return { path: opts.config, source: "--config" };
  }
  const local = join(COLAB_HOME, "repos.txt");
  if (existsSync(local)) return { path: local, source: COLAB_HOME + "/repos.txt" };
  const bundled = join(HERE, "repos.txt");
  return { path: bundled, source: "bundled example (audit/repos.txt)" };
}

function die(msg) {
  // Deliberately keeps process.exit(): die() is a control-flow terminator called
  // from mid-loop and mid-function, where returning would let the caller carry
  // on with invalid state. Exiting is safe here because it writes a single short
  // line to stderr — always well under a pipe buffer, and stderr is a separate
  // buffer from the JSON on stdout, so it cannot be the thing that gets cut.
  console.error(`audit: ${msg}`);
  process.exit(2);
}

// ------------------------------------------------------------------- tiny YAML read
//
// project.yml is a flat mapping of scalars by design. A hand-rolled reader keeps this
// tool dependency-free; anything it cannot understand is reported as a parse finding
// rather than silently ignored, so the narrowness is visible instead of dangerous.
//
// ONE indented form is accepted: a block sequence of scalars under a key, because
// `integration:` is a list and a descriptor that cannot express a list would push repos
// into encoding one in a string. Nesting of every other shape remains a finding — the
// reader stays narrow on purpose, and the narrowness stays visible.
//
// ONE nested map is accepted too, and only under a key named in NESTED_MAP_KEYS: a single
// level of `sub: scalar` pairs (#337's `release:` block, #394's `owner:`, #410's `gate:`). The allow-list is the check — a
// nested map under any other key, a second level, or a list item under a map key is still
// a finding, so this is one named exception, not a general loosening.
//
// (The `colab` CLI reads the same file through tools/lib/yaml.js, which accepts nested
// maps as well. The two are deliberately NOT merged: this one's refusal to parse nesting
// is a CHECK — it is how an over-clever descriptor gets reported instead of silently
// half-read — while the CLI only needs to consume valid files. Sharing one reader would
// mean deleting the check.)

function parseScalarValue(raw) {
  let val = raw.replace(/\s+#.*$/, "").trim(); // strip trailing comment
  if (/^".*"$/.test(val) || /^'.*'$/.test(val)) return val.slice(1, -1);
  if (val === "" || val === "null" || val === "~") return null;
  if (val === "true") return true;
  if (val === "false") return false;
  return val;
}

const NESTED_MAP_KEYS = new Set(["release", "owner", "gate", "thresholds", "contention", "release-only-checks", "branches"]); // owner: #394 · gate: #410 · thresholds: #560 · contention: #630 · release-only-checks: #736 · branches: #855
// #736: the one map whose KEYS are free text — a check's display name ("Install smoke", "CI / install (*)"),
// optionally quoted, never containing ":" — and whose every value is an INLINE list of paths. Still one
// level, still no block list: any other line under it is a finding.
const FREE_KEY_MAP_KEYS = new Set(["release-only-checks"]);
// The one map whose pairs may hold an INLINE list (`coupled: [a, b]`) — still one level, still no block list (#630).
const LIST_IN_MAP_KEYS = new Set(["contention"]);
// A key whose empty value may open EITHER a block list or a one-level map: `migrations:` is a list of
// paths, or the `none: <reason>` block (#672). The two line shapes cannot be mistaken for each other.
const LIST_OR_MAP_KEYS = new Set(["migrations"]);

function parseFlatYaml(text) {
  const out = {};
  const problems = [];
  // The key whose block sequence may follow. Cleared by any column-0 line, so a `- item`
  // can never attach to a key it does not sit directly under.
  let listKey = null;
  // The NESTED_MAP_KEYS key whose one-level map may follow, and the indent its first pair
  // set — a pair at any other indent is a second level (or a stray), and is reported.
  let mapKey = null;
  let mapIndent = null;
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.replace(/\t/g, "  ");
    if (!line.trim() || /^\s*#/.test(line)) return;
    if (/^\s+/.test(line)) {
      const item = line.match(/^\s+-\s*(.*)$/);
      if (listKey !== null && item) {
        if (!Array.isArray(out[listKey])) out[listKey] = [];
        out[listKey].push(parseScalarValue(item[1]));
        return;
      }
      if (mapKey !== null && FREE_KEY_MAP_KEYS.has(mapKey) && !item) {
        const fp = line.match(/^(\s+)("[^"]+"|'[^']+'|[^\s#"'][^:#]*?)\s*:\s*(.*)$/);
        const fpVal = fp ? fp[3].replace(/\s+#.*$/, "").trim() : "";
        if (fp && (mapIndent === null || fp[1].length === mapIndent) && /^\[.*\]$/.test(fpVal)) {
          if (mapIndent === null) mapIndent = fp[1].length;
          if (out[mapKey] === null || typeof out[mapKey] !== "object") out[mapKey] = {};
          const inner = fpVal.slice(1, -1).trim();
          out[mapKey][fp[2]] = inner === "" ? [] : inner.split(",").map((x) => parseScalarValue(x));
          return;
        }
        problems.push(`line ${idx + 1}: "${mapKey}:" takes one level of "<check name>: [paths]" pairs, each list inline — nothing deeper, no block list`);
        return;
      }
      const pair = line.match(/^(\s+)([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (mapKey !== null && pair && !item) {
        const [, indent, sub, subRaw] = pair;
        if (mapIndent === null) mapIndent = indent.length;
        const subTrimmed = subRaw.replace(/\s+#.*$/, "").trim();
        const inlineList = /^\[.*\]$/.test(subTrimmed);
        if (indent.length === mapIndent && inlineList && LIST_IN_MAP_KEYS.has(mapKey)) {
          if (out[mapKey] === null || typeof out[mapKey] !== "object") out[mapKey] = {};
          const inner = subTrimmed.slice(1, -1).trim();
          out[mapKey][sub] = inner === "" ? [] : inner.split(",").map((s) => parseScalarValue(s));
          return;
        }
        if (indent.length === mapIndent && subTrimmed !== "" && !inlineList) {
          if (out[mapKey] === null || typeof out[mapKey] !== "object") out[mapKey] = {};
          // #439: an unquoted whole number under `release:` is a number, as the CLI's YAML reader
          // reads it (`candidates-per-day: 1`, `final-grant: 7`, `first-stable: 7`) — kept a string, the one reading
          // in release-policy.js failed a valid declaration that colab release cut accepts. A
          // quoted "1" stays a string on both readers, and fails on both.
          const scalar = parseScalarValue(subRaw);
          out[mapKey][sub] = mapKey === "release" && typeof scalar === "string" && /^[0-9]+$/.test(subTrimmed) ? Number(scalar) : scalar;
          return;
        }
        problems.push(`line ${idx + 1}: "${mapKey}:" takes one level of "key: scalar" pairs — nothing deeper, and no lists`);
        return;
      }
      problems.push(`line ${idx + 1}: nested/indented YAML is not supported by this reader (flat key: value, or a "- item" list under a key)`);
      return;
    }
    listKey = null;
    mapKey = null;
    mapIndent = null;
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m) {
      problems.push(`line ${idx + 1}: not a "key: value" pair -> ${line.trim()}`);
      return;
    }
    const [, key, rawVal] = m;
    const trimmed = rawVal.replace(/\s+#.*$/, "").trim();
    if (/^\[.*\]$/.test(trimmed)) {
      const inner = trimmed.slice(1, -1).trim();
      out[key] = inner === "" ? [] : inner.split(",").map((s) => parseScalarValue(s));
      return;
    }
    out[key] = parseScalarValue(rawVal);
    // A key with a genuinely empty value may open a block sequence on the next lines. It
    // stays `null` if none follows — `production:` must keep meaning null, not [].
    // A NESTED_MAP_KEYS key opens a one-level map instead (and never a list).
    if (trimmed === "") {
      if (NESTED_MAP_KEYS.has(key)) mapKey = key;
      else listKey = key;
      if (LIST_OR_MAP_KEYS.has(key)) mapKey = key;
    }
  });
  return { data: out, problems };
}

// ------------------------------------------------------------------ version helpers

// "^8.3" ">=22.1 <23" "v22" "22.x" -> "8.3" "22.1" "22" "22"
function normaliseVersion(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  const m = s.match(/(\d+(?:\.\d+)*)/);
  return m ? m[1] : null;
}

function major(v) {
  const n = normaliseVersion(v);
  return n ? n.split(".")[0] : null;
}

function isRange(s) {
  const t = String(s).trim();
  return /^[\^~><=]/.test(t) || /[\s|]/.test(t) || /\.(\*|x)$/i.test(t);
}

// (cmpParts comes from tools/lib/stamp.js — one numeric version compare, shared.)

// Agreement at the precision both sides actually state. "22" vs "22.1" agree —
// nobody declared the minor, so nobody is claiming anything about it. "8.3" vs "8.4"
// DISagree, because both sides stated a minor and they differ. This matters: a Node
// major is the unit that breaks builds, while PHP minors are real feature releases.
function prefixAgree(a, b) {
  const A = (normaliseVersion(a) || "").split(".").map(Number);
  const B = (normaliseVersion(b) || "").split(".").map(Number);
  if (!A.length || !B.length) return true;
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) if (A[i] !== B[i]) return false;
  return true;
}

// Does a concrete version satisfy a manifest constraint like "^8.3", "~22.1",
// ">=22 <23"? Whitespace-separated clauses are ANDed, which is how both npm and
// composer read them. Anything unparseable returns true — this tool reports drift,
// it does not invent violations out of syntax it does not understand.
function satisfiesConstraint(version, constraint) {
  const v = normaliseVersion(version);
  if (!v) return true;
  const vp = v.split(".").map(Number);
  const clauses = String(constraint).trim().split(/\s+/).filter(Boolean);
  if (!clauses.length) return true;
  return clauses.every((cl) => {
    const m = cl.match(/^(\^|~|>=|<=|>|<|=)?v?(\d+(?:\.\d+)*)/);
    if (!m) return true;
    const op = m[1] || "=";
    const t = m[2].split(".").map(Number);
    const c = cmpParts(vp, t);
    switch (op) {
      case "^": // same major, at or above
        return vp[0] === t[0] && c >= 0;
      case "~": // same major.minor (when a minor was given), at or above
        return vp[0] === t[0] && (t.length < 2 || vp[1] === t[1]) && c >= 0;
      case ">=": return c >= 0;
      case ">": return c > 0;
      case "<=": return c <= 0;
      case "<": return c < 0;
      default: return prefixAgree(v, m[2]);
    }
  });
}


// ------------------------------------------------------- handbook version + stamps
//
// Reconciliation rests on two facts the audit can establish locally:
//   1. The handbook's CURRENT version — `git describe --tags --abbrev=0` in this
//      checkout. Before any tag exists that command fails; we then treat the version
//      as `v0` and mark the handbook "untagged", which DEACTIVATES stamp comparisons
//      (there is no real version line to compare against) rather than failing.
//   2. Whether a template CHANGED since a given stamp — `git log <stamp>..HEAD` scoped
//      to that template's file. Non-empty history = the adopter's copy is behind.

// All of the above now lives in tools/lib/stamp.js, imported at the top of this file:
// gitIn, handbookInfo, templateNames, cmpSemver, templateChangedSince, parseWorkflowStamp,
// parseClaudeStamp, WORKFLOW_FINGERPRINTS, workflowProvenance, unstampedFinding, looksLikeHandbookClaude.
// They take the handbook root explicitly (this file passes HANDBOOK_ROOT) because `colab update`
// locates the handbook differently.

// Run all stamp/reconciliation checks for one repo, pushing findings via fail/warn.
// Silent when there is nothing to say (the common, healthy case).
function checkStamps(src, hb, tmplNames, fail, warn, { ceremony = "standard", missingAxes = [], predatesAxes = [], writesRaw = null, suggest = () => {} } = {}) {
  const cur = hb.version;

  const compareStamp = (kind, name, stampVersion, files, { isCi = false } = {}) => {
    // Deactivated while the handbook is untagged — a global note already says so.
    if (hb.untagged || !hb.hasGit) return;
    // #607: a CI template is GUIDANCE. How an adopter's CI produces its verdict is the adopter's
    // business; the handbook enforces only what `colab ship` reads (checked elsewhere in this file:
    // trunk CI-gated, the branch trigger under gate: ci, ship-batch, the round-trip job name). So
    // every stamp observation on a `ci-*` copy is information — never a fail, never a warn.
    const warn_ = isCi ? suggest : warn;
    const fail_ = isCi ? suggest : fail;
    if (name !== null && !tmplNames.has(name)) {
      warn_(`${kind} stamped @ ${stampVersion} names unknown template "${name}" — not in handbook templates/`);
      return;
    }
    if (cmpSemver(stampVersion, cur) > 0) {
      warn_(`${kind} stamped @ ${stampVersion} is NEWER than handbook current ${cur} — clock skew or a hand-edited stamp`);
      return;
    }
    const { verifiable, changed, ruleNeutral } = templateChangedSince(HANDBOOK_ROOT, files, stampVersion);
    if (!verifiable) {
      warn_(`${kind} stamped @ ${stampVersion}, a version not in this handbook checkout — cannot verify drift (fetch tags, or re-copy)`);
      return;
    }
    if (changed) {
      // ceremony: light (#79) downgrades drift on a NON-CI template to an advisory — CI/secret-scan
      // integrity is never optional, on any ceremony value or any production status, so a `ci-*`
      // template copy stays a hard finding regardless (isCi guards this unconditionally, below).
      // This is the "stamp drift on non-CI templates" item project.schema.md's ceremony section
      // names; it exists to stop beta noise from drowning real findings on a repo nobody in the
      // room will comb through, never to let a live repo's CI drift unnoticed — narration (which
      // `light` relaxes) and CI integrity (which it never does) are exactly the two things #175
      // split apart.
      const msg = `${kind} copied @ ${stampVersion} — template changed since (${cur}): review, re-copy via colab template`;
      // ruleNeutral (#272, ruling option C): every commit since the stamp declared itself
      // rule-neutral, by the person who wrote it, at commit time — never inferred here from
      // the diff. Same downgrade shape as ceremony: light and the same CI carve-out: a `ci-*`
      // template stays a hard fail regardless of the declaration, for the identical reason
      // `isCi` already overrides ceremony above. Declaring nothing (the default) is unaffected
      // — that repo gets exactly today's fail.
      if (isCi) fail_(`${kind} copied @ ${stampVersion} — template has a newer suggestion (${cur}); adopt it if it helps: \`colab update\` shows the diff`);
      else if (ruleNeutral) warn(`${msg} (declared rule-neutral at commit time — see CONVENTIONS.md §8)`);
      else if (ceremony === "light") warn(`${msg} (ceremony: light — advisory)`);
      else fail(msg);
    }
  };

  // --- workflow copies ---
  for (const wf of src.listDir(".github/workflows").filter((f) => /\.ya?ml$/.test(f))) {
    const text = src.readFile(`.github/workflows/${wf}`);
    const stem = wf.replace(/\.ya?ml$/, "");
    const stamp = parseWorkflowStamp(text);
    if (stamp) {
      const isCi = /^ci-/.test(stamp.name);
      compareStamp(`${wf}`, stamp.name, stamp.version, [`templates/${stamp.name}.yml`, `templates/${stamp.name}.yaml`], { isCi });
    } else {
      // Content decides, never the filename — a workflow that merely SHARES a template's name
      // was not copied from it, and saying otherwise pushes people toward asserting a lineage
      // they never had (the advice being `--force`, that is a data-loss bug once a template of
      // that name exists). `unstampedFinding` is shared with `colab update` so the two tools
      // cannot drift on this. The `unrelated` finding is deliberately NOT raised here: it has no
      // action, and the audit reports drift, not reassurance.
      const prov = workflowProvenance(text, stem, tmplNames);
      const finding = unstampedFinding(prov);
      // #607: an unstamped CI copy is the adopter's own CI — information, like any CI-template drift.
      const isCiCopy = isCiProvenance(prov); // the bare import: `stamp` is shadowed in this loop
      if (finding && finding.state === 'unstamped') (isCiCopy ? suggest : warn)(`${wf} unstamped — ${finding.reason}`);
    }
  }

  // --- CLAUDE.md conventions block ---
  const claude = src.readFile("CLAUDE.md");
  if (claude) {
    const stampInfo = parseClaudeStamp(claude);
    if (stampInfo) {
      compareStamp("CLAUDE block", null, stampInfo.version, ["templates/repo-CLAUDE-block.md"]);
      // Adoption compatibility window (#138): an axis missing on this repo is only a
      // finding when its marker actually PREDATES the axis — never merely undeclared,
      // which stays silent everywhere else (#131/#132/#133/#151's own asymmetry). `warn`
      // only, never `fail`: the marker was not lying when it was written; the question
      // simply did not exist yet.
      if (!hb.untagged && hb.hasGit && missingAxes.length) {
        const { verifiable, axes } = stamp.axesPredating(HANDBOOK_ROOT, stampInfo.version);
        if (verifiable) {
          const predates = missingAxes.filter((a) => axes.includes(a));
          if (predates.length) {
            predates.forEach((a) => predatesAxes.push(a));
            warn(`marker predates the axis model — ${predates.join("/")} entered the model after this repo's stamp @ ${stampInfo.version}; answer ${predates.length > 1 ? "them" : "it"} via CONVENTIONS.md §9's question set (a sync), same as first-time adoption asks (omission stays legal: undeclared, never a default)`);
          }
        }
      }
      // ⚖ #233 sync announcement (#239): a repo whose marker predates the ruling never got
      // told what silence (or its own declared value) now means — the ONLY channel that
      // reaches a repo declaring nothing, because there is no diff to show it (#239's own
      // argument: a change to what silence means cannot be delivered as a diff). Gated on the
      // ruling's own arrival at this repo's stamped ref, not a version number — see
      // `writesRulingKnownAt`'s docstring (tools/lib/stamp.js) for why this deliberately does
      // NOT mirror the `AUTHORITY_FLIP_VERSION`-gated check further down this file, which
      // defers on purpose; this one must not defer at all.
      if (!hb.untagged && hb.hasGit) {
        const { verifiable, known } = stamp.writesRulingKnownAt(HANDBOOK_ROOT, stampInfo.version);
        if (verifiable && !known) warn(writesAuthority.writesSyncAdvisory(writesRaw));
      }
    } else if (looksLikeHandbookClaude(claude)) {
      warn("CLAUDE.md has the conventions block but no colab-handbook stamp — cannot track handbook drift; re-paste the current block");
    }
  }
}

// -------------------------------------------------------- workflow `on:` triggers
//
// parseWorkflowOn / githubFilterMatches / workflowFiresOnTag live in tools/lib/workflow-triggers.js
// (#338) — shared with `colab release cut`, imported near the top of this file.

// Minimal shell-glob for branch patterns like `release/*`. Plain names compare as
// equality; only `*` and `?` are honoured — enough for GitHub branch filters.
function globMatch(pattern, name) {
  if (!/[*?[]/.test(pattern)) return pattern === name;
  const rx = "^" + pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
  try { return new RegExp(rx).test(name); } catch { return false; }
}

// ------------------------------------------------------------------- repo acquisition

function runGh(args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// A slug is fetched read-only through the API — nothing is cloned, nothing is written
// into anyone's working tree. Every REST read below goes through `remoteCache` (#593), set up
// once per run in runAudit; the `--jq` filters these used to pass are applied here in JS,
// because a cached page is the raw API body.
let remoteCache = auditCache.create({ dir: null, ttlSeconds: 0 });

function readRemoteFile(slug, path) {
  const r = remoteCache.get(slug, `repos/${slug}/contents/${path}`, { accept: "application/vnd.github.raw" });
  return r.status === "ok" ? r.text : null;
}

function listRemoteDir(slug, path) {
  const r = remoteCache.get(slug, `repos/${slug}/contents/${path}`);
  if (r.status !== "ok") return [];
  try {
    const arr = JSON.parse(r.text);
    return Array.isArray(arr) ? arr.map((e) => String(e.name || "").trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// #721: one GitHub REST read, parsed — null when it could not be read (offline, no auth, an API error).
function readRemoteJson(slug, path) {
  const r = remoteCache.get(slug, `repos/${slug}/${path}`);
  if (r.status !== "ok") return null;
  try { return JSON.parse(r.text); } catch { return null; }
}

function listRemoteBranches(slug) {
  const r = remoteCache.get(slug, `repos/${slug}/branches`, { paginate: true });
  return r.status === "ok" ? r.items.map((b) => String(b.name)) : null; // null = could not determine, distinct from "no branches"
}

// Same null/[] contract as listRemoteBranches: null = could not determine (no remote, no
// auth, gh absent, API error), never invented as "no tags". Used by the exposure/channels
// falsifiers (#137) — a version-shaped tag is evidence against a declared "nothing consumes
// this" claim, whether the source is local or remote.
function listRemoteTags(slug) {
  const r = remoteCache.get(slug, `repos/${slug}/tags`, { paginate: true });
  return r.status === "ok" ? r.items.map((t) => String(t.name)) : null;
}

// Labels live on GitHub, not in the working tree, so this is the audit's one check that
// needs the tracker. `null` means "could not determine" — no remote, no auth, gh absent,
// API error, --offline — and the caller stays SILENT on it rather than warning: unlike branches
// (every git repo has them), labels are a GitHub-only concept and a remote-less or
// offline audit legitimately cannot see them. A warn per offline repo would be noise,
// and we cannot assert a label is missing when we could not read the set at all.
//   Each entry is { name, description } (#364). Any page that does not parse makes the whole
// read null: a half-read set would report the unread half as "missing".
function listRemoteLabels(slug) {
  const r = remoteCache.get(slug, `repos/${slug}/labels`, { paginate: true });
  if (r.status !== "ok") return null;
  return r.items.map((l) => ({ name: String(l.name), description: typeof l.description === "string" ? l.description : "" }));
}

// The repository's own METADATA — name, description, homepage, topics, visibility — which
// lives only on GitHub and never passes through git. #228's whole reason for existing as a
// second mechanism: no commit-time hook can see any of it.
//
// Three outcomes, never conflated:
//   { status: "ok", data }   the API answered
//   { status: "unreadable" } gh is absent, unauthenticated, offline, or the repo is gone —
//                            a check that did not run, which the caller reports as a FAIL.
//                            It is deliberately NOT the silent null that listRemoteLabels()
//                            returns: labels are a provisioning nag, and being unable to read
//                            them costs nothing; being unable to read metadata while the
//                            operator explicitly asked for an identity scan is a scan that
//                            silently did not happen.
//   { status: "no-remote" }  (local sources only) nothing on GitHub to have metadata.
//   { status: "remote-unresolved", reason }  (local sources only, #376) the checkout's remotes
//                            are ambiguous or its `colab.remote` override is broken — the caller
//                            fails with `reason`, which names the fix. Never guessed.
// One issue's state, labels and comments (#441 — a release.final-grant's decision issue), or null
// when it could not be read. null is never "no decision": the caller fails closed on it.
function readRemoteIssue(slug, num) {
  if (remoteCache.offline) return null; // --offline: no tracker read (the caller skips the check)
  try {
    return JSON.parse(runGh(["issue", "view", String(num), "--repo", slug, "--json", "state,labels,comments"]));
  } catch {
    return null;
  }
}

// Memoized per slug: several checks read visibility (#432, #453) and one audit run must not pay
// one API call per check.
const remoteMetadataCache = new Map();
function readRemoteMetadata(slug) {
  if (remoteMetadataCache.has(slug)) return remoteMetadataCache.get(slug);
  let r;
  const got = remoteCache.get(slug, `repos/${slug}`);
  if (got.status === "offline") r = { status: "offline" };
  else if (got.status !== "ok") r = { status: "unreadable" };
  else {
    try { r = { status: "ok", data: JSON.parse(got.text) }; } catch { r = { status: "unreadable" }; }
  }
  remoteMetadataCache.set(slug, r);
  return r;
}

// github.com/owner/name, git@github.com:owner/name.git → "owner/name". Non-GitHub or
// unparseable remotes return null, so a local-only repo (or a self-hosted git remote)
// contributes no label finding — matching the skill's "no remote" branch.
function githubSlugFromRemote(url) {
  if (!url) return null;
  const m = String(url).trim().match(/github\.com[:/]+([^/]+)\/(.+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

// Which git remote a LOCAL checkout's GitHub URL is read from (#376) — the same resolver every
// `colab` command uses since #301 (tools/lib/git.js `remoteInfo`; rule order in tools/README.md,
// "Which remote"), so the audit and the CLI can never pick two different remotes in one clone. A
// repo with an `origin` resolves to it, so it reads exactly the URL it read before this existed.
// Ambiguous remotes (several, none `origin`, no override) resolve to NO url and are REPORTED by
// the checks below through `remoteProblem()` — never guessed. Imported here rather than in the
// block above: it serves makeSource alone.
const gitRemote = require("../tools/lib/git.js");

// A uniform accessor so every check below is written once and works for both a local
// path and a remote slug.
/** #393: the git facts `localAdoptionState` classifies — tracked / ignored are null outside a
 * git checkout (nothing to say), never guessed. */
function gitDescriptorFacts(root, exists) {
  const run = (args) => {
    try { execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "ignore", "ignore"] }); return true; }
    catch (e) { return e && typeof e.status === "number" ? false : null; }
  };
  const inGit = run(["rev-parse", "--git-dir"]);
  if (!inGit) return { exists, tracked: null, ignored: null };
  return {
    exists,
    tracked: run(["ls-files", "--error-unmatch", "--", ".github/project.yml"]),
    ignored: run(["check-ignore", "-q", "--", ".github/project.yml"]),
  };
}

function makeSource(target) {
  if (target.kind === "local") {
    const root = resolve(target.path);
    return {
      label: target.label,
      kind: "local",
      root,
      exists: existsSync(root),
      readFile: (p) => {
        const f = join(root, p);
        return existsSync(f) ? readFileSync(f, "utf8") : null;
      },
      listDir: (p) => {
        const d = join(root, p);
        try {
          return existsSync(d) ? readdirSync(d) : [];
        } catch {
          return [];
        }
      },
      branches: () => {
        try {
          const out = execFileSync("git", ["-C", root, "for-each-ref", "--format=%(refname:short)", "refs/heads"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
          const heads = out.split("\n").map((s) => s.trim()).filter(Boolean);
          // Zero local branch refs plus a detached HEAD is what a shallow `pull_request`
          // checkout looks like (actions/checkout defaults to fetch-depth 1 and checks out
          // the merge commit detached, with no refs/heads at all) — not the same claim as
          // "this repo genuinely has no branches". Report it the same way as "not a git
          // checkout": unverifiable, not a trunk-missing finding (#104). This guard is
          // keyed off `refs/heads` alone, on purpose — a real shallow CI checkout has no
          // remote-tracking refs either, so unioning in refs/remotes below never changes
          // whether this fires.
          if (heads.length === 0) {
            try {
              const head = execFileSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
              if (head === "HEAD") return null;
            } catch {
              // rev-parse itself failed — fall through and report the (empty) list as-is.
            }
          }
          // A branch that exists only as a remote-tracking ref (refs/remotes/<remote>/<name>)
          // is still a branch in every sense the checks below care about: `git clone
          // --branch main` leaves every OTHER branch — including trunk, on a Tier A/C repo
          // where trunk isn't the default — in exactly this shape, and `colab worktree new`
          // already cuts from origin/<trunk>, never a local ref. Reading refs/heads alone
          // reported that trunk as missing on the most pristine checkout there is (#204).
          // Union it in, stripping the leading "<remote>/" generically (not hard-coded to
          // "origin" — whatever remote is configured) and excluding the symbolic ref every
          // remote carries pointing at its default branch. `refname:short` renders that one
          // two different ways depending on git version: "<remote>/HEAD" (has a slash, would
          // strip to the literal branch name "HEAD") or just "<remote>" with no slash at all
          // (git's shorthand for "this remote's HEAD") — the no-slash form is why entries
          // without a "/" are dropped BEFORE stripping, not after; naively slicing one at
          // `indexOf("/") + 1` over "-1" would keep the whole remote name as a fake branch.
          let remotes = [];
          try {
            const remoteOut = execFileSync("git", ["-C", root, "for-each-ref", "--format=%(refname:short)", "refs/remotes"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
            remotes = remoteOut.split("\n").map((s) => s.trim()).filter(Boolean)
              .filter((s) => s.includes("/"))
              .map((s) => s.slice(s.indexOf("/") + 1))
              .filter((s) => s && s !== "HEAD");
          } catch {
            // no remotes configured, or the command failed — local refs alone still stand.
          }
          return [...new Set([...heads, ...remotes])];
        } catch {
          return null; // not a git repo, or git unavailable
        }
      },
      // refs/heads only, no remote union — used exactly once, by the "checkout parked on
      // the wrong branch" finding below, to tell "trunk exists but this checkout drifted
      // off it" (fire) apart from "trunk has never had a local ref here" (a fresh `git
      // clone --branch <default>` or a CI checkout — nothing to "return" the checkout to,
      // because it was never there). branches() above stays the general-purpose,
      // remote-inclusive answer for existence checks; this one exists to preserve the
      // local/remote distinction that decision specifically needs (#204).
      localBranches: () => {
        try {
          const out = execFileSync("git", ["-C", root, "for-each-ref", "--format=%(refname:short)", "refs/heads"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
          return out.split("\n").map((s) => s.trim()).filter(Boolean);
        } catch {
          return null;
        }
      },
      currentBranch: () => {
        try {
          return execFileSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        } catch {
          return null;
        }
      },
      // Every tag name, no filtering — the exposure/channels falsifiers (#137) decide
      // which are version-shaped. null = could not determine (not a git repo, git
      // unavailable), same contract as branches() above.
      tags: () => {
        try {
          const out = execFileSync("git", ["-C", root, "tag", "--list"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
          return out.split("\n").map((s) => s.trim()).filter(Boolean);
        } catch {
          return null;
        }
      },
      // Commits whose diff to .github/project.yml touched a line matching `^\s*<key>:`,
      // newest first — the raw material declaredStateAge() (#137) walks to find when a
      // declared axis last changed. `-G`, not `-S`: `-S` counts occurrence-count changes
      // (a line moved elsewhere with the same net count would be invisible to it); `-G`
      // matches any diff touching a line the pattern matches, which is what "did this
      // key's line change" actually means. Capped at 50 commits — a repo whose descriptor
      // has changed that many times has no honest "since when" answer either way, and the
      // cap becomes one of declaredStateAge's own lower-bound degradations rather than an
      // unbounded git log over a huge history. null = could not determine (not a git repo,
      // git unavailable); the caller stays silent on null, same contract as tags()/
      // branches() above.
      descriptorHistory: (key) => {
        try {
          const out = execFileSync(
            "git",
            ["-C", root, "log", `-G^\\s*${key}:`, "--max-count=50", "--format=%H %ct", "--", ".github/project.yml"],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
          );
          const lines = out.split("\n").map((s) => s.trim()).filter(Boolean);
          if (!lines.length) return null;
          return lines.map((l) => {
            const sp = l.indexOf(" ");
            return { sha: l.slice(0, sp), epoch: Number(l.slice(sp + 1)) };
          });
        } catch {
          return null;
        }
      },
      // A file's content AT a given ref (`git show <ref>:<path>`), or null — the same
      // shape as tools/lib/stamp.js's templateAt, reused here rather than duplicated
      // because both answer "what did this path look like as of some historical point."
      // null covers every unreadable case identically: the ref does not resolve (a
      // shallow clone's history boundary, e.g. `<sha>^` past the fetched depth), the path
      // did not exist at that ref, or git itself is unavailable — declaredStateAge (#137)
      // reads null as "cannot see further back" and degrades to a lower bound rather than
      // guessing.
      fileAt: (ref, path) => {
        try {
          return execFileSync("git", ["-C", root, "show", `${ref}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        } catch {
          return null;
        }
      },
      // A LINKED worktree is on a feature branch by design — that is the whole point of
      // one. Only the main checkout owes the on-trunk invariant, so the caller skips the
      // check here. Detection: git-dir sits under .git/worktrees/<name> in a linked tree,
      // while git-common-dir always points at the real .git.
      isLinkedWorktree: () => {
        try {
          const g = (a) => execFileSync("git", ["-C", root, "rev-parse", a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
          const dir = resolve(root, g("--git-dir"));
          const common = resolve(root, g("--git-common-dir"));
          return dir !== common;
        } catch {
          return false;
        }
      },
      // The refusal text when this checkout's remote cannot be resolved (ambiguous, or a
      // `colab.remote` override naming a remote that does not exist), else null. The checks
      // that read the remote's URL report it instead of passing silently (#376).
      remoteProblem: () => gitRemote.remoteProblem(gitRemote.remoteInfo(root)),
      // A local checkout has no labels of its own — they live on its GitHub remote, if it
      // has one. Resolve the remote's slug (#376: the resolved remote, not the literal
      // `origin`) and read them there; a repo with no GitHub remote returns null and
      // contributes no label finding.
      labels: () => {
        const url = gitRemote.remoteUrl(root);
        if (!url) return null;
        const slug = githubSlugFromRemote(url);
        return slug ? listRemoteLabels(slug) : null;
      },
      // #441: a release.final-grant's decision issue, on the same resolved remote as labels().
      // Read only when the descriptor declares a grant; no GitHub remote = unreadable (null).
      issue: (num) => {
        const url = gitRemote.remoteUrl(root);
        const slug = url ? githubSlugFromRemote(url) : null;
        return slug ? readRemoteIssue(slug, num) : null;
      },
      // #721: a REST read under repos/<slug>/ on the same resolved remote; null = unreadable.
      ghApi: (p) => {
        const url = gitRemote.remoteUrl(root);
        const slug = url ? githubSlugFromRemote(url) : null;
        return slug ? readRemoteJson(slug, p) : null;
      },
      // Same remote-slug resolution as labels() above, one API call, and only when the
      // identity scan was explicitly asked for — see readRemoteMetadata for the contract.
      // An unresolvable remote is its own status, not "no-remote": the scan was asked for
      // and did not run, which the caller reports as a fail naming the fix.
      metadata: () => {
        const problem = gitRemote.remoteProblem(gitRemote.remoteInfo(root));
        if (problem) return { status: "remote-unresolved", reason: problem };
        const url = gitRemote.remoteUrl(root);
        if (!url) return { status: "no-remote" };
        const slug = githubSlugFromRemote(url);
        return slug ? readRemoteMetadata(slug) : { status: "no-remote" };
      },
      // Every tracked `*.md` path, repo-relative — used by the anchor-link check (#158).
      // git-tracked, not a filesystem walk: an untracked scratch file citing a bogus
      // anchor is not a repo finding. Empty array (not null) on any failure — the
      // caller's contract is "nothing to check", not "unverifiable", because a local
      // checkout with no `.md` files at all is a legitimate, silent pass.
      markdownFiles: () => {
        try {
          const out = execFileSync("git", ["-C", root, "ls-files", "*.md"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
          return out.split("\n").map((s) => s.trim()).filter(Boolean);
        } catch {
          return [];
        }
      },
      // #676: the tracked files at HEAD under the given declared `migrations:` entries (pathspec-
      // limited, never the whole tree). null = git could not list — the check then says nothing.
      filesAtHeadUnder: (paths) => {
        try {
          const out = execFileSync("git", ["-C", root, "ls-tree", "-r", "--name-only", "HEAD", "--", ...paths], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
          return out.split("\n").map((s) => s.trim()).filter(Boolean);
        } catch {
          return null;
        }
      },
      // Every path under a directory named `migrations` (#383's undeclared-layout check). null =
      // git could not list — the check then says nothing rather than reporting a clean tree.
      migrationDirFiles: () => {
        try {
          const out = execFileSync("git", ["-C", root, "ls-files", "--", ":(glob)**/migrations/**"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
          return out.split("\n").map((s) => s.trim()).filter(Boolean);
        } catch {
          return null;
        }
      },
    };
  }
  return {
    label: target.label,
    kind: "remote",
    exists: true,
    readFile: (p) => readRemoteFile(target.slug, p),
    listDir: (p) => listRemoteDir(target.slug, p),
    branches: () => listRemoteBranches(target.slug),
    currentBranch: () => null,
    isLinkedWorktree: () => false,
    labels: () => listRemoteLabels(target.slug),
    issue: (num) => readRemoteIssue(target.slug, num),
    ghApi: (p) => readRemoteJson(target.slug, p),
    // Anchor-link check is local-only by design (#158) — enumerating markdown remotely
    // would be N `gh api` calls per repo across a fleet sweep. Empty list = the check
    // scans nothing and emits nothing for a remote source, matching checkRunbook's
    // "would rather under-report than invent" posture for API-backed reads.
    markdownFiles: () => [],
    // Same cost argument as markdownFiles: a recursive tree listing per repo per sweep. null = not
    // enumerated, so #383's undeclared-migration-layout check is local-only, silently.
    migrationDirFiles: () => null,
    // Same cost argument: the declared-path existence check (#676) is local-only too.
    filesAtHeadUnder: () => null,
    tags: () => listRemoteTags(target.slug),
    metadata: () => readRemoteMetadata(target.slug),
    // The duration report (#137) needs a per-commit walk over historical blobs
    // (`git show <sha>^:path`), which has no cheap `gh api` equivalent — reading N
    // historical revisions would be N API calls per repo across a fleet sweep, the same
    // cost markdownFiles() above already declined for the identical reason. A remote
    // source contributes no duration finding, silently, rather than an advisory.
    descriptorHistory: () => null,
    fileAt: () => null,
  };
}

// --------------------------------------------------------------------- self-audit
//
// The sweep covers the handbook's CONSUMERS — and the handbook itself is in the repo
// list, so it ends up asking the handbook whether it has copied the handbook. The
// answer is permanently "no", and the two stamp advisories that follow can never be
// cleared honestly: this repo's ci.yml is purpose-written rather than derived from
// templates/ci-node.yml, and its CLAUDE.md is the source the conventions block is
// extracted FROM, not a paste of it. Hand-stamping them would clear the output and
// simultaneously make the repo claim it copied itself from a version of itself —
// converting an honest advisory into a false claim, which is strictly worse than noise.
//
// Detected STRUCTURALLY, never by matching the string "colab-handbook": a fork or a
// rename must keep working, and a consumer that merely happens to carry that name must
// not inherit the exemption. Two structural facts, in order:
//
//   1. the target resolves to HANDBOOK_ROOT — the ordinary case.
//   2. the target shares a git COMMON DIR with HANDBOOK_ROOT — a linked worktree of the
//      handbook is still the handbook. Sessions run from a worktree while the repo list
//      names the main checkout, so a path-only test would silently miss exactly when an
//      agent is looking at the output.
//
// Remote (owner/name) targets are out of scope: recognising "self" through the API would
// require the name match this deliberately avoids.

// The predicate itself now lives in tools/lib/stamp.js, shared with `colab update`. It was
// duplicated, and the copies had already drifted: this one compared git common dirs (worktree-safe)
// while the CLI's compared path strings, so the same handbook was exempt here and audited as its
// own consumer there. Only this target-shaped wrapper — kind, `~`, existence — stays local.
function isHandbookItself(target) {
  if (target.kind !== "local") return false;
  const raw = target.path.startsWith("~") ? join(process.env.HOME || "", target.path.slice(1)) : target.path;
  const root = resolve(raw);
  if (!existsSync(root)) return false;
  return stamp.isHandbookItself(root, HANDBOOK_ROOT);
}

// ------------------------------------------------------------------------- checks

// §4's branch shape — both of them since #348 (`<type>/<slug>` and `<login>/<machine>/<type>/<slug>`)
// — defined once in tools/lib/branch-name.js and shared with `colab worktree new`, which emits it.
const { BRANCH_RE } = require("../tools/lib/branch-name.js");
const INTEGRATION_BRANCHES = new Set(["main", "dev", "master", "trunk"]);
// Tiers count the GATES between a merge and users: B has no production (0), C promotes and
// that promotion IS the deploy (1), A promotes to verify and a tag deploys (2). They are
// labels, not grades — C is not "worse than B"; B has no production at all.
const VALID_TIERS = new Set(["A", "B", "C"]);
const VALID_DEPLOY = new Set(["tag", "manual", "push-main", "none"]);
// `ceremony` scales memory/record-keeping DEPTH, never the safety rails (claim discipline,
// worktree isolation, reserved ports, squash + Closes #N, CI secret scan + build stay full-
// strength on every value). Omission means "standard" — no existing repo's behaviour changes
// by this field merely existing. `light` is for repos where narration has no reader (follows
// `room`, not production status — #175); the one coherence rule below (vs `autonomy:
// auto-trunk`) keeps it from drifting onto an unattended-merge repo, where an evidence trail
// is needed for a different reason than narration (project.schema.md "ceremony — optional").
const VALID_CEREMONY = new Set(["standard", "light"]);

// `writes` names which write-conflict prevention method a repo's sessions default to —
// a separate axis from both `tier` and `ceremony` (project.schema.md "writes — optional").
// Omission means "isolated", the fleet's status quo, so an unset key changes no behavior.
// #208 split the declarable value into three (`isolated` / `serial-direct` / `serial-gated`)
// and kept `serial` valid as a legacy alias — tools/lib/writes-authority.js is the ENUM
// (accepted-or-not) AND the resolution (which of the three a value means) in one shared
// module, the same split axisAuthority draws for tier -> exposure.
// `room` names who else could ever read what a session writes down — the fourth axis
// (#131). Omission means undeclared, not "solo": nothing infers this from GitHub
// visibility or anything else, and no rule reads it yet (project.schema.md "room — optional").
const VALID_ROOM = new Set(["solo", "team", "public"]);
// `exposure` names what consumes a merge here — the axis `tier`'s gate count will
// eventually be DERIVED from (#132, epic #128 axis 2). Strictly additive alongside `tier`
// in this unit: `tier` stays authoritative, and no rule here reads `exposure` to change a
// `tier`/`trunk`/`deploy`/`production` finding. Omission means undeclared, not "none" —
// exactly like `room`, and for the same reason: the only path to a value is a human
// committing the string. Nothing here infers it from GitHub visibility, `production:`,
// `tier`, or a deploy workflow (project.schema.md "exposure — optional").
const VALID_EXPOSURE = new Set(["none", "self", "live", "released"]);
// `channels` names every path by which a commit reaches something that RUNS it — a
// different question from `deploy`, which names only the trigger that promotes to
// production (#151, epic #128 §2d). Strictly additive alongside `deploy` in this unit:
// `deploy` stays authoritative, and no rule here reads `channels` to change a
// `tier`/`trunk`/`deploy`/`production` finding. A LIST, not a scalar — unlike every other
// axis here — because a repo can genuinely have several channels open at once (a deploy
// workflow AND a machine-local hook AND a tag adopters copy out of); a scalar would force
// picking the most visible one, the exact failure that produced this finding. Omission
// means undeclared, not "none" — the identical asymmetry `exposure` carries, and for the
// identical reason: only a human may write down that nothing runs this code anywhere,
// because every candidate value for an undeclared repo is a claim about an absence that
// nothing here can verify (project.schema.md "channels — optional").
const VALID_CHANNELS = new Set(["workflow", "hook", "procedure", "checkout", "artifact", "data", "none"]);
// `deploy` answers HOW a repo reaches production, never WHETHER it is tier A — the tier
// test is "does a deploy target exist today?". `manual` describes the honest third case:
// production exists, but shipping is a human running a documented runbook (rsync, compose
// up) with no workflow and no tag trigger. Before it existed, such repos had to either
// claim `tier: A, deploy: tag` (and fail the deploy-workflow rule) or claim `tier: B` and
// declare `production: null` — a lie, which §8 calls the worst outcome we can produce.
// `push-main` stays in the enum and always will: for the repos using it, a push to `main`
// GENUINELY triggers the deploy, and a project.yml that describes something other than what
// happens is the worst outcome this tool can produce (§8). It is a legitimate mechanism —
// the finding is on the combination `tier: A` + `push-main` (see the tier A block), because
// tier A's contract requires a release artifact gating production, which this shape has no
// room for. That is a mismatch with the tier, not a defect in the mechanism — and `tier: C`
// is where the mechanism fits, so the finding now has somewhere to point rather than only
// telling repos what they are not.
// NOTE: `stack` is deliberately NOT validated against a closed set. The old enum had
// no value for a Capacitor mobile app and forced one of ours to be mislabelled, so the
// enum was doing harm. It is now free-form documentation.

// ----------------------------------------------------------- exposure/channels falsifiers
//
// #137: the audit cannot CONFIRM a declared "nothing consumes this" claim (`exposure: none`
// / `channels: [none]`) — no local check can prove a negative about the outside world. What
// it CAN do is hunt for cheap repo-local artifacts that CONTRADICT the claim, the same
// falsification posture the rest of this file already takes toward tier/trunk/deploy.
//
// Severity is `warn`, never `fail`, on `exposure`'s own precedent (see the `production:`
// pairing advisory above): a falsifier proves evidence of the class that USUALLY accompanies
// a consumer, not a consumer itself — a repo released years ago and now dead is truthfully
// `exposure: none` today, tag and all. `fail` stays reserved for a descriptor contradicting
// something authoritative INSIDE itself (the tier/trunk/deploy checks above); this is
// evidence from outside the descriptor, which can misfire on a repo that is honestly
// describing its own history.
//
// Reach is deliberately 2 of 5 possible falsifiers, the two answerable from what is already
// on disk or one `gh api` call, with no per-host or cross-repo reads:
//   F1 — a version-shaped tag exists (versionShapedTags, tools/lib/consumer-evidence.js).
//   F5 — a committed deploy path exists: a `deploy-*`/`release-*` workflow (already
//        enumerated by the tier checks — zero new IO), or a `deploy`/`release` basename
//        file directly under the repo root, scripts/, or bin/ (no recursion, so a
//        `templates/deploy-*.yml` — this very repo has one — or an example under docs/ is
//        never mistaken for a live path).
// Three more were named in #137 and deliberately deferred, each for a reason that does not
// go away with more code:
//   F2 (a per-machine service definition serves the path) — the schema already ruled this
//      OUT as a field ("Per-host deploy target — deliberately not a field", project.schema.md):
//      it answers differently on every machine for the same commit, and reading outside the
//      checkout is a line this tool has never crossed.
//   F3 (another repo's stamp names this one as a source) — the stamp vocabulary today has
//      exactly one possible source, the literal string "colab-handbook", which declares
//      `exposure: released` and so could never fire on a `none` claim. Dead code until a
//      later unit generalises the stamp to name an arbitrary source.
//   F4 (a declared `production:` target resolves in DNS) — the repo-local half is already
//      BLESSED: `exposure: none` with a named `production` is the pinned-clean "visibly
//      transitional" read (CONVENTIONS.md §2, audit-exposure.test.js). Firing on it would
//      contradict a shipped ruling. The resolving half needs network, which this tool does
//      not use, and is weak evidence anyway (parked domains, wildcards, CDN catch-alls).
//      What F4 reached for — visibility into a state that has lasted a long time — is served
//      by the duration report below instead.
//
// `exposure: self` gets NO falsifier: `self` claims a consumer set bounded by the room
// (CONVENTIONS.md §2, "Room"), and a tag or a deploy script is perfectly compatible with a
// team shipping to itself — falsifying `self` needs evidence of a consumer OUTSIDE the room,
// which none of F1/F5 are. That falsifier (if one is ever built) is out of scope here.
//
// Non-coupling, by construction: consumerEvidence() reads only the working tree (tags,
// workflow filenames, root/scripts/bin listings) — it never reads `exposureRaw` or
// `channelsRaw`. Each caller below decides independently, from its OWN key only, whether to
// gather evidence at all; neither key's finding is used to compute the other's.

// VERSION_TAG_RE, versionShapedTags, DEPLOY_BASENAME_RE, consumerEvidence and describeEvidence
// moved to tools/lib/consumer-evidence.js (#199) — install.sh freezes tools/lib/ but not audit/,
// so `colab adopt` needed them there. Consumed above via the same createRequire this file already
// uses for stamp.js/labels.js/axis-authority.js. No behaviour change: verified with a byte-diff of
// `audit.mjs --local . --json` before/after the move.

// The raw right-hand side of a top-level `key: value` line in flat project.yml text, comment
// stripped, or undefined when the key is absent. Deliberately not parseFlatYaml: this only
// ever compares two revisions of the SAME key for equality (did the text change), so a raw
// string compare is enough and a second parser implementation is not needed for it.
function yamlRawValue(text, key) {
  const re = new RegExp(`^${key}\\s*:\\s*(.*)$`, "m");
  const m = re.exec(text || "");
  if (!m) return undefined;
  return m[1].replace(/\s+#.*$/, "").trim();
}

const DURATION_MIN_DAYS = thresholdsLib.DEFAULTS["transitional-days"]; // 180, the DEFAULT (#560: a repo may declare thresholds.transitional-days); below this, silence — see audit-exposure.test.js's pinned
                                // "transitional descriptor is clean" case, which this
                                // threshold exists to keep passing untouched: a descriptor
                                // committed moments ago must never earn a duration line.
const DURATION_DAY_SECONDS = 86400;

// How long `key`'s CURRENT value has held, from the descriptor's own git history — never a
// new field, recomputed every run. Walks descriptorHistory(key) newest -> oldest, reading
// each commit's PARENT blob, and stops at the first commit whose parent disagreed with the
// current value (that commit is when the current value was set). Three ways this degrades
// to a LOWER BOUND instead of a precise date, all handled identically (return the oldest
// commit actually inspected, marked lowerBound): the walk hits its cap without finding a
// disagreement, the oldest matching commit's own parent blob is unreadable (a shallow
// clone's history boundary, or the repo's root commit), or every parent inspected already
// agreed with HEAD (the value has not changed across all of this key's tracked history).
// Returns null — silently — when there is nothing to determine at all: no git, no matching
// commit, or the key is not currently present (nothing to date).
function declaredStateAge(src, key) {
  const history = src.descriptorHistory(key);
  if (!history || !history.length) return null;

  const currentText = src.readFile(".github/project.yml");
  if (currentText === null) return null;
  const currentValue = yamlRawValue(currentText, key);
  if (currentValue === undefined) return null;

  for (const { sha, epoch } of history) {
    const parentText = src.fileAt(`${sha}^`, ".github/project.yml");
    if (parentText === null) return { epoch, lowerBound: true }; // shallow boundary / root commit
    if (yamlRawValue(parentText, key) !== currentValue) return { epoch, lowerBound: false };
  }
  // Exhausted every matching commit (or the walk cap) without a disagreement — the value
  // has held for at least as long as the oldest inspected commit.
  return { epoch: history[history.length - 1].epoch, lowerBound: true };
}

// Prose for a declaredStateAge() result, or null when it is too recent to be worth saying
// (the DURATION_MIN_DAYS gate — the caller must check this before calling warn()).
function renderDuration(age, minDays = DURATION_MIN_DAYS) {
  const days = Math.floor((Date.now() / 1000 - age.epoch) / DURATION_DAY_SECONDS);
  if (days < minDays) return null;
  const months = Math.floor(days / 30); // coarse on purpose — a report, not a countdown
  return `${age.lowerBound ? "at least " : ""}${months} month${months === 1 ? "" : "s"}`;
}

function auditRepo(target, ctx) {
  remoteCache.begin();
  const info = auditRepoInner(target, ctx);
  // #593: where this repo's remote facts came from — cache, revalidated (304), fetched, stale —
  // and how old the oldest is. Absent when the repo made no GitHub read at all.
  const remote = remoteCache.summary();
  if (remote) info.remote = remote;
  return info;
}

function auditRepoInner(target, ctx) {
  const src = makeSource(target);
  // #522: the branch list is read by the single-trunk rule (tier B / exposure none|released) AND the
  // trunk-exists check below — one read, so a remote target costs one API listing, not three.
  let branchesMemo;
  const branchList = () => (branchesMemo === undefined ? (branchesMemo = src.branches()) : branchesMemo);
  const findings = []; // { level: 'fail'|'warn', text }
  // `self` = this target IS the handbook, not one of its consumers. Surfaced in the
  // report (and in --json) so the row reads as source-of-truth rather than clean-by-luck:
  // a silent skip is indistinguishable from a check that quietly stopped working.
  const isSelf = isHandbookItself(target);
  const info = { repo: src.label, kind: src.kind, tier: null, exposure: null, channels: null, self: isSelf, adoption: null, findings: [] };

  const fail = (t) => findings.push({ level: "fail", text: t });
  const warn = (t) => findings.push({ level: "warn", text: t });

  if (!src.exists) {
    fail(`path does not exist: ${target.path}`);
    return finish();
  }

  // ---- .github/project.yml -------------------------------------------------
  const rawCfg = src.readFile(".github/project.yml");
  let cfg = null;
  // #560: the advisory thresholds this run applies — defaults until the descriptor declares otherwise.
  let th = thresholdsLib.parseThresholds(null);
  if (rawCfg === null) {
    fail("no .github/project.yml — repo is undescribed (tier/trunk/deploy unknown)");
  } else {
    const { data, problems } = parseFlatYaml(rawCfg);
    problems.forEach((p) => fail(`project.yml: ${p}`));
    cfg = data;
    th = thresholdsLib.parseThresholds(cfg);
    // #855: `branches: prune-after` — read by the same function `colab branches prune` uses, from the
    // text, so a near miss (`prune_after`, the key outside its block) fails here and is not passed over.
    const pruneAfter = branchPrune.readPruneAfter(rawCfg);
    if (pruneAfter.problem) fail(`project.yml ${pruneAfter.problem} — see project.schema.md, branches`);
    // `tier` is deliberately NOT in this list as of #144: it used to be the sole axis of
    // record and therefore unconditionally required, but a descriptor may now answer the
    // gate-count question with `exposure` instead — see the "axis of record" check below,
    // which fails exactly once when NEITHER key is present. `trunk`/`production`/`deploy`/
    // `stack` are unrelated to that flip and stay required unconditionally.
    const required = ["trunk", "production", "deploy", "stack"];
    // `production: null` is legal and meaningful for Tier B, so test key PRESENCE,
    // not truthiness.
    const missing = required.filter((k) => !(k in data));
    if (missing.length) fail(`project.yml: missing key(s): ${missing.join(", ")}`);
  }

  // ---- local-only adoption (#393) -------------------------------------------
  // A repo the fleet does not own carries its descriptor in the local clone only, hidden by
  // .git/info/exclude (CONVENTIONS.md §9, "Working in a repo you don't own"). That is a real
  // adoption state, not "not adopted" — name it, and narrow the checks whose fix would be a
  // commit to the owner's repo. A descriptor untracked but NOT excluded is the accident the
  // mechanism exists to prevent: the next `git add -A` commits it into someone else's history.
  // Only a local audit can see this; a remote one reads the forge, where the file never exists.
  if (src.kind === "local") {
    info.adoption = localAdoptionState(gitDescriptorFacts(resolve(target.path), rawCfg !== null));
    if (info.adoption === "untracked") {
      warn(".github/project.yml is untracked and NOT excluded — `git status` shows it and the next `git add -A` commits it. " +
        "Commit it (an ordinary adoption), or, in a repo you don't own, hide it via .git/info/exclude (`colab adopt --local`)");
    }
  }
  const locallyAdopted = info.adoption === "local";

  // Read once, early, so both the tier/deploy checks further down AND the exposure/
  // channels falsifiers (#137) can reuse the same listing — the falsifiers' F5 evidence
  // is explicitly "zero new IO" over what the tier checks already enumerate.
  const workflows = src.listDir(".github/workflows").filter((f) => /\.ya?ml$/.test(f));

  const tier = cfg?.tier ?? null;
  const trunk = cfg?.trunk ?? null;
  const production = cfg?.production ?? null;
  const deploy = cfg?.deploy ?? null;
  // #144: which key is the axis of record for gate count — set inside `if (cfg)` below
  // (an unparseable/missing project.yml already fails earlier and has nothing to derive
  // from). Declared here so both halves of the decomposition — the legacy trunk-shape
  // check inside that block, and the deploy/production dispatch further down, outside it —
  // can read the same computation.
  let authority = null;
  // Omission means "standard" (#9 step 3's "no existing repo changes behavior" guarantee) —
  // so the raw value (possibly absent) is what gets validated against the enum, while the
  // defaulted value is what the coherence rules below reason from.
  const ceremonyRaw = "ceremony" in (cfg || {}) ? cfg.ceremony : null;
  const ceremony = ceremonyRaw ?? "standard";
  const autonomy = cfg?.autonomy ?? null;
  info.tier = tier;
  // Raw, no `?? default` — the load-bearing line for the "lowering exposure is a human
  // act" asymmetry (#132): there is no defaulted `exposure` variable anywhere in this
  // file, so no rule can accidentally reason from a synthesised value, and `--json`
  // reports `null` (undeclared) rather than "none" (declared: nothing consumes this).
  const exposureRaw = "exposure" in (cfg || {}) ? cfg.exposure : null;
  info.exposure = exposureRaw;
  // Raw, no `?? default` — the identical asymmetry, for the identical reason (#151):
  // `--json` reports `null` (undeclared) rather than `["none"]` (declared: nothing runs
  // this code anywhere).
  const channelsRaw = "channels" in (cfg || {}) ? cfg.channels : null;
  info.channels = channelsRaw;
  // Raw, no default — same shape as exposureRaw/channelsRaw two lines up. Declared here
  // (not inside `if (cfg)` below, where the enum-check half of this axis lives) because
  // #239's sync announcement, further down past that block, needs it too.
  const writesRaw = "writes" in (cfg || {}) ? cfg.writes : null;

  if (cfg) {
    // Gated on presence, unlike before #144: `tier` left the `required` list above, so an
    // absent tier is no longer itself a finding here — the axis-of-record check below
    // (which runs whether or not `exposure` fills the gap) is what reports an undescribed
    // repo now. A PRESENT-but-invalid value is still reported exactly as before.
    if (tier !== null && !VALID_TIERS.has(tier)) fail(`tier is ${JSON.stringify(tier)}, expected "A", "B" or "C"`);
    if (deploy !== null && !VALID_DEPLOY.has(deploy)) fail(`deploy is ${JSON.stringify(deploy)}, expected one of: ${[...VALID_DEPLOY].join(", ")}`);
    // Only when the key exists but is blank — a wholly absent key is already
    // reported by the missing-keys check above, and saying it twice is noise.
    if ("stack" in cfg && (cfg.stack === null || cfg.stack === "")) warn("stack is empty — set a free-form string describing the stack");
    if (ceremonyRaw !== null && !VALID_CEREMONY.has(ceremonyRaw)) fail(`ceremony is ${JSON.stringify(ceremonyRaw)}, expected "standard" or "light" (omit for standard)`);

    // ---- ceremony coherence (#79, narrowed by #175) --------------------------
    // `light` relaxes memory-ceremony DEPTH only. #175 removed the `production: null`
    // rule this used to carry: narration follows the ROOM (a live single-operator repo's
    // trail still has one reader, live or not), recoverability follows exposure and
    // irreplaceable state, and welding the two together forbade the first and was silent
    // on the second. The one guarantee left here protects anyone other than this repo's
    // own history: an unattended merge needs an evidence trail exactly when nobody
    // watched it happen.
    if (ceremony === "light") {
      if (autonomy === "auto-trunk") {
        fail(`ceremony: light is incompatible with autonomy: auto-trunk — an unattended merge with no evidence trail is a closure nobody can audit. Keep autonomy: auto-trunk and use ceremony: standard, or drop autonomy to manual`);
      }
    }

    // ---- autonomy needs the tool it grants latitude to run (#216) -------------
    // `autonomy: auto-trunk` grants code-ship exactly one graduated exception — Phase B
    // may complete unattended, but ONLY through `colab ship`, and no other path
    // (CLAUDE.md, "One graduated exception"). A repo that declares the grant with no
    // `tools/colab` to run it with is not unsafe: nothing can act on a permission nothing
    // can invoke, so no unattended merge actually happens. But the descriptor still
    // asserts a capability the repo does not have — the same class of drift the tier +
    // deploy mismatch above reports, at `warn` rather than `fail` because nothing here is
    // a safety hazard, only a stale or aspirational field.
    if (autonomy === "auto-trunk" && src.readFile("tools/colab") === null) {
      warn(`autonomy: auto-trunk but no tools/colab in this repo — the grant has nothing to act on`);
    }

    // ---- writes axis (#133) --------------------------------------------------
    // Deliberately NOT coupled to tier/production/exposure — see CONVENTIONS.md §2 and
    // project.schema.md. `writesRaw` itself is declared above `if (cfg)`, alongside
    // exposureRaw/channelsRaw — see that declaration's own comment for why.
    if (writesRaw !== null && !writesAuthority.isAcceptedWritesValue(writesRaw)) {
      fail(`writes is ${JSON.stringify(writesRaw)}, expected "free", "direct", or "isolated" `
        + '(the legacy spellings "serial", "serial-direct", "serial-gated" are also accepted; '
        + 'omit for free — #283)');
    }
    // #237 (⚖ Decision on #233, ruling 3): the informational replacement for the deployment-
    // shape prohibition that unit DROPPED outright ("where the trunk merge is itself the
    // deploy, keep a branch and a pre-merge gate" — no longer enforced or derived). A repo
    // needing that restriction now declares it: `writes: isolated` vetoes trunk-direct
    // outright. This is the one finding that names the veto as the remedy — the pre-existing
    // exposure/tier-legacy shape `fail`s below (both the `exposure: live` mechanism-rule path
    // and the `tier: C` + `trunk: main` legacy path) tell an adopter to move their trunk, and
    // neither mentions `writes` at all.
    //
    // MEASURED, not guessed: this can only ever fire ALONGSIDE one of those existing `fail`s —
    // `exposure: live` + `trunk: main` already fails exposure-shape's `evaluateLive`, and the
    // `tier: C` + `trunk: main` legacy path fails separately below — so it is dormant by
    // construction today (the ruling's own measurement: zero instances of this shape across 40
    // adopted descriptors). Shipped anyway per the ruling: it survives if the exposure-shape
    // rule is ever relaxed, and it is the only finding a reader sees that connects THIS shape
    // to THIS remedy. Deliberately narrow — do NOT broaden the trigger to `deploy: push-main`
    // alone, or to the tier-legacy path; that goes past what was ruled.
    const authorityForWrites = axisAuthority.axisOfRecord(cfg);
    if (
      authorityForWrites.source === "exposure" && authorityForWrites.exposure === "live"
      && trunk === "main" && !writesAuthority.trunkDirectVetoed(writesRaw)
    ) {
      warn(
        'exposure: live with trunk "main" and no writes: isolated — here a trunk-direct commit ' +
        "reaches users immediately, because the branch a merge lands on is the branch that " +
        "deploys. Declare writes: isolated to veto trunk-direct in this repo. Informational: " +
        "this never refuses (CONVENTIONS.md §2, Writes)",
      );
    }

    // ---- room axis (#131) ----------------------------------------------------
    // Enum sanity only — the same shape as ceremony/writes above. #131 introduces the
    // field's meaning; nothing here infers a repo's room from GitHub visibility or
    // anything else, and no downstream rule reads this value yet. A later unit may add
    // one; until it does, `room` is a declared fact this check only spell-checks.
    const roomRaw = "room" in (cfg || {}) ? cfg.room : null;
    if (roomRaw !== null && !VALID_ROOM.has(roomRaw)) fail(`room is ${JSON.stringify(roomRaw)}, expected "solo", "team" or "public" (omit if undeclared)`);

    // ---- branchPrefix (#348) ------------------------------------------------
    // Enum sanity only, the room shape. One value today: `machine` — `colab worktree new` then cuts
    // <login>/<machine>/<type>/<slug>-<N> (CONVENTIONS.md §4). Absent = the unprefixed default.
    const prefixRaw = "branchPrefix" in (cfg || {}) ? cfg.branchPrefix : null;
    if (prefixRaw !== null && prefixRaw !== "machine") fail(`branchPrefix is ${JSON.stringify(prefixRaw)}, expected "machine" (omit for the unprefixed default)`);

    // ---- ship-batch (#373) ------------------------------------------------------
    // Batch landing's opt-in: an integer 1–MAX_BATCH (tools/lib/ship-batch.js parseShipBatch — the one reading
    // `colab ship --batch` uses, so the two cannot disagree). A malformed value makes ship fail closed
    // to serial, which is safe but silent, so it fails here — and, since this audit is run by hand, in
    // the CI templates' descriptor check too (#416, held to this same parser by
    // tools/lib/ci-template-descriptor-check.test.js). Two further shapes are inert rather than
    // wrong, so they warn: no workflow fires on a `ship-batch/**` push (the combined run can never
    // arrive), and no `autonomy: auto-trunk` (a batch lands in one unattended push, which needs it).
    if ("ship-batch" in (cfg || {}) && cfg["ship-batch"] !== null) {
      const sbCfg = shipBatch.parseShipBatch(cfg);
      if (!sbCfg.valid) fail(`${sbCfg.reason} — the cap is deliberate, see project.schema.md, ship-batch`);
      else if (sbCfg.n > 1) {
        const firing = workflowsFiringOnBranchPush({ readFile: (p) => src.readFile(p), workflows, branch: shipBatch.PROBE_REF });
        if (!firing.length) warn(`ship-batch: ${sbCfg.n} but no workflow in .github/workflows fires on a push to ship-batch/** — colab ship --batch will always fall back to serial; add 'ship-batch/**' to a CI workflow's push: branches:`);
        if (autonomy !== "auto-trunk") warn(`ship-batch: ${sbCfg.n} is inert without autonomy: auto-trunk — colab ship --batch lands every member in one unattended push`);
      }
    }

    // ---- ship-batch-wait (#555) -------------------------------------------------
    // How long a lone ready candidate waits for a partner (tools/lib/ship-batch.js parseShipBatchWait,
    // the reading `colab ship --batch` uses). Malformed fails here and in the CI templates' descriptor
    // check, the #416 pattern — ship fails closed to no wait, silently. A window with no batch to fill
    // (ship-batch absent or 1) is inert, so it warns. No ceiling: the repo chooses the value.
    if ("ship-batch-wait" in (cfg || {}) && cfg["ship-batch-wait"] !== null) {
      const wCfg = shipBatch.parseShipBatchWait(cfg);
      if (!wCfg.valid) fail(`${wCfg.reason} — see project.schema.md, ship-batch-wait`);
      else if (wCfg.sec > 0 && shipBatch.parseShipBatch(cfg).n <= 1) warn(`${wCfg.reason} is inert without ship-batch > 1 — there is no batch for a partner to join`);
    }

    // ---- ship-batch-steps (#557) -------------------------------------------------
    // The sizes an adaptive batch walks through (tools/lib/ship-batch.js parseShipBatchSteps, the
    // reading `colab ship --batch` uses): ascending whole numbers within ship-batch. Malformed fails
    // here and in the CI templates' descriptor check, the #416 pattern — ship fails closed to the fixed
    // size, silently. Steps with no batch to size (ship-batch absent or 1) are inert, so they warn.
    if (shipBatch.STEPS_KEY in (cfg || {}) && cfg[shipBatch.STEPS_KEY] !== null) {
      const sCfg = shipBatch.parseShipBatchSteps(cfg);
      if (!sCfg.valid) fail(`${sCfg.reason} — see project.schema.md, ship-batch-steps`);
      else if (shipBatch.parseShipBatch(cfg).n <= 1) warn(`${sCfg.reason} is inert without ship-batch > 1 — there is no batch to size`);
    }

    // ---- ci-wait-factor (#559) ----------------------------------------------------
    // The one declared part of every CI wait bound: a multiple of the repo's MEASURED CI duration
    // (tools/lib/ci-profile.js parseFactor, the reading colab ci-wait and colab ship use). A malformed
    // value fails here; the tools fall back to the documented default (2) and say so — never to a
    // different behaviour. No ceiling: how patient a repo is, is the repo's choice.
    if (ciProfile.FACTOR_KEY in (cfg || {}) && cfg[ciProfile.FACTOR_KEY] !== null) {
      const f = ciProfile.parseFactor(cfg);
      if (!f.valid) fail(`${f.reason} — see project.schema.md, ci-wait-factor`);
    }

    // ---- thresholds (#560) --------------------------------------------------------
    // Repo-declared values for the advisory thresholds (tools/lib/thresholds.js, the one reading
    // `colab thresholds` and every consumer use). A malformed entry fails here and in the CI
    // templates' descriptor check (the #416 pattern); every consumer falls back to the default.
    thresholdsLib.parseThresholds(cfg).problems.forEach((p) => fail(`${p} — see project.schema.md, thresholds`));

    // ---- migrations (#383) ----------------------------------------------------
    // Where the repo's migrations live, beyond the two defaults (database/migrations/,
    // prisma/migrations/) — tools/lib/migration-paths.js is the one reading, shared with
    // `colab ship`'s no-new-migrations gate and `release cut`'s schema-additive check, so the
    // three cannot disagree. An invalid entry fails: ship reads it leniently only in the stricter
    // direction, and a declaration nobody can trust is not an answer. Redundancy only warns.
    // Then the half no declaration can answer for itself: a tracked `*/migrations/` directory
    // that NO rule covers is most likely a layout the gate cannot see — the exact shape that let
    // a production backfill read `no new migrations ✓`. Advisory: a `docs/migrations/` guide is
    // a false positive, and only a human can tell the two apart. Local-only (see migrationDirFiles).
    const migCfg = migrationPaths.parseMigrationPaths(cfg);
    migCfg.problems.forEach((p) => fail(p));
    migCfg.notes.forEach((p) => warn(p));
    const migFiles = src.migrationDirFiles();
    // #672's guard, where the declaration is read: `migrations: none` beside a Laravel or Prisma
    // migrations directory is a contradiction, and every later cut refuses it too (release-cut.js
    // schemaVerdict, release-finalize.js migrationGrantVerdict). Local-only, like the rule below.
    if (migFiles && migCfg.none) {
      const dirsOf = migFiles.map((f) => f.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))).flat();
      const why = migrationPaths.noneContradiction(migCfg.none, migrationPaths.defaultLayoutDirs([...new Set(dirsOf)]));
      if (why) fail(`migrations: ${why}`);
    }
    // #676: a declared path that names nothing at HEAD is not a layout — release cut/finalize no
    // longer count it as one, and here it fails where the declaration is read, so the typo is found
    // before a release refuses on it. Local-only, like the rules around it.
    if (migCfg.paths.length && src.filesAtHeadUnder) {
      const presence = migrationPaths.declaredPresence(migCfg.paths, src.filesAtHeadUnder(migCfg.paths));
      if (presence && presence.missing.length) fail(`migrations: ${migrationPaths.missingNote(presence.missing, "HEAD")}`);
    }
    if (migFiles) {
      const undeclared = migrationPaths.undeclaredMigrationDirs(migFiles, migCfg.paths);
      if (undeclared.length) {
        warn(`migration-shaped director${undeclared.length === 1 ? "y" : "ies"} outside every declared path: ${undeclared.join(", ")} — colab ship's no-new-migrations gate does not see ${undeclared.length === 1 ? "it" : "them"}; declare in project.yml (migrations: [${undeclared.join(", ")}]) if these are migrations`);
      }
    }

    // ---- migration-grant (#398) -----------------------------------------------
    // Who may open the no-new-migrations door: `human` (absent — today's behaviour) or `reviewer`.
    // A flat key, deliberately NOT nested under `migrations:` (that stays a list of path prefixes,
    // read by three consumers). tools/lib/migration-grant.js parseGrantPolicy is the one reading, so
    // `colab migration-grant` and the audit cannot disagree. The value is always reported
    // (info.migrationGrant). An invalid value fails: the reader falls back to `human`, which is safe
    // but silent. `reviewer` is clean when a round-trip job exists: colab ship honours it under
    // P+M+HEAD+R (#401), and R needs that job (#494).
    {
      const pol = migrationGrant.parseGrantPolicy(cfg);
      info.migrationGrant = pol.policy;
      // #598: an undeclared key is not "human, full stop" — the machine-level value (the gating
      // machine's colab config) may apply, and this audit cannot know which machine gates. So the
      // source is reported: `repo` (declared here, final) or `undeclared` (repo-local default human,
      // machine level unread). The round-trip warning below stays on a DECLARED reviewer only: for a
      // machine-level reviewer the mint itself refuses without the job, which is where it surfaces.
      info.migrationGrantSource = pol.declared ? "repo" : "undeclared";
      if (!pol.valid) fail(pol.reason);
      // #494: R needs a live `Migration round-trip…` job. Without one every reviewer grant fails R
      // (the mint and ship both refuse) and the declared policy does nothing — say so here, not at
      // ship time. A warning: the policy fails safe, back to a human grant.
      if (pol.valid && pol.policy === "reviewer") {
        // #872: on a forge remote look in the workflow folder the forge actually runs (first
        // present of .forgejo/.gitea/.github); GitHub keeps .github/workflows.
        let rtFolder = ".github/workflows";
        let rtWorkflows = workflows;
        if (src.kind === "local" && tracker.engineFor(resolve(target.path)).engine !== "github") {
          for (const d of [".forgejo/workflows", ".gitea/workflows", ".github/workflows"]) {
            const files = src.listDir(d).filter((f) => /\.ya?ml$/.test(f));
            if (src.listDir(d).length) { rtFolder = d; rtWorkflows = files; break; }
          }
          if (rtFolder === ".github/workflows" && !src.listDir(rtFolder).length) rtWorkflows = workflows;
        }
        const rt = migrationGrant.roundtripJobWorkflows({ readFile: (p) => src.readFile(p), workflows: rtWorkflows, folder: rtFolder });
        info.migrationRoundtrip = rt;
        if (!rt.length) {
          warn(`migration-grant: reviewer, but no workflow in ${rtFolder} has a "${migrationGrant.ROUNDTRIP_JOB_PREFIX}" job — every reviewer grant fails R (the mint and colab ship refuse); adopt the job from templates/ci-laravel.yml, or the opt-in block in templates/ci-node.yml / ci-python.yml (\`colab template ci-node --roundtrip\` writes it live, #625), or declare migration-grant: human`);
        }
      }
    }

    // ---- ci-grant (#504) -------------------------------------------------------
    // Who may open the red-trunk door when the cure rule refuses: `human` (absent) or `reviewer`, the
    // coordinator agent minting `colab ci-grant --role ci-reviewer` without COLAB_HUMAN=1.
    // tools/lib/ci-grant.js parseGrantPolicy is the one reading. Always reported (info.ciGrant); an
    // invalid value fails, because the reader then falls back to `human` silently.
    {
      const pol = ciGrantLib.parseGrantPolicy(cfg);
      info.ciGrant = pol.policy;
      if (!pol.valid) fail(pol.reason);
    }

    // ---- trust-humans (#407) --------------------------------------------------
    // Which logins count as HUMAN for a grant or a ruling. Absent = the association class, as
    // before. tools/lib/trust-humans.js parseTrustHumans is the one reading. A malformed value
    // fails: the reader then treats NOBODY as human (fail closed), which blocks every human grant
    // until fixed — loud here rather than discovered at the next migration ship.
    {
      const tr = trustHumansLib.parseTrustHumans(cfg);
      info.trustHumans = tr.declared && tr.valid ? [...tr.humans] : null;
      if (!tr.valid) fail(tr.reason);
    }

    // ---- .github/factories.yml (#739) -----------------------------------------
    // The trust file several teams ("factories") share one repository through. Absent = nothing
    // (one team, no cross-factory rule). tools/lib/factories.js parseFactories is the one reading.
    // An invalid file fails: every reader then answers "nobody" (fail closed), so each cross-factory
    // rule the file was meant to turn on stops matching anyone — loud here, not at the next claim.
    {
      const text = src.readFile(factoriesLib.PATH);
      if (text === null || text === undefined) info.factories = null;
      else {
        const fr = factoriesLib.parseFactories(text);
        info.factories = fr.valid ? Object.keys(fr.doc.factories) : null;
        for (const why of fr.findings) fail(`${factoriesLib.PATH}: ${why}`);
      }
    }

    // ---- live-env (#403) ------------------------------------------------------
    // `live-env: none` is the one declaration that skips code-wrap A3's hermetic second test run
    // (`colab gate-hermetic`). tools/lib/hermetic.js parseLiveEnv is the one reading. An invalid
    // value fails: the reader treats it as absent (the stricter direction — the run still happens),
    // so the declaration silently does nothing, and a declaration nobody can trust is not an answer.
    {
      const le = hermeticLib.parseLiveEnv(cfg);
      info.liveEnv = le.declared ? le.value : null;
      if (!le.valid) fail(le.reason);
    }

    // ---- data (#762) -----------------------------------------------------------
    // `data: none` exempts `colab ship`'s no-new-migrations gate while no sign of production is
    // present. tools/lib/data-exemption.js is the one reading. An invalid value fails: the gate then
    // reads it as absent (the stricter direction), so the declaration silently does nothing. A
    // `data: none` beside a falsifier in the same descriptor warns: the gate is back already, and
    // the line now says something the repo no longer is.
    {
      const dp = dataExemptionLib.parseData(cfg);
      info.data = dp.value;
      if (!dp.valid) fail(dp.reason);
      else if (dp.value === "none") {
        const f = dataExemptionLib.falsifiers(cfg, null);
        if (f.length) warn(`data: none no longer applies — ${f.map((x) => x.detail).join("; ")}; the migration gate runs again. Remove the line (or set data: real) so the descriptor says what the repo is`);
      }
    }

    // ---- tree-reuse (#493) ----------------------------------------------------
    // `tree-reuse: off` makes the CI templates' guard run trunk's full suite even when a green run
    // of the same workflow already passed an identical tree. tools/lib/tree-green.js parseTreeReuse
    // is the one reading. An invalid value fails: the guard reads ANY tree-reuse line as off (the
    // stricter direction), so the repo gets the full suite — but a value nobody defined is not an answer.
    {
      const tr = treeGreenLib.parseTreeReuse(cfg);
      info.treeReuse = tr.declared ? tr.value : null;
      if (!tr.valid) fail(tr.reason);
    }

    // ---- instruction-files (#602) ---------------------------------------------
    // `instruction-files: upstream` — a fork whose CLAUDE.md/AGENTS.md belong to the upstream it
    // tracks; the instruction-file shape is then not judged (checkInstructionFileShape below, and
    // the shared gate the hook and the CI workflow run). tools/lib/instruction-file.js
    // parseInstructionFiles is the one reading. An invalid value fails: it reads as absent (judged —
    // the stricter direction), so the declaration silently does nothing.
    {
      const ifl = instructionFile.parseInstructionFiles(cfg);
      info.instructionFiles = ifl.declared ? ifl.value : null;
      if (!ifl.valid) fail(ifl.reason);
    }

    // ---- ci-docs-skip (#570, #606) ---------------------------------------------
    // The docs-only path list (tools/lib/docs-only.js parseCiDocsSkip). ON BY DEFAULT (#606): absent
    // = on, a list = on with those paths excluded (a change to one is not docs-only), `off` = off.
    // `colab ship` reads it to decide a docs-only change needs no CI; the CI templates' legacy guard
    // reads the same list. Reported as the exception list (`[]` when absent), `"off"`, or null when
    // invalid. An invalid value fails: every reader takes it as "not docs-only", so it silently
    // opts the repo out.
    {
      const ds = docsOnlyLib.parseCiDocsSkip(cfg);
      info.ciDocsSkip = !ds.valid ? null : ds.on ? ds.exclude : "off";
      if (!ds.valid) fail(ds.reason);
    }

    // ---- docs-only-paths (#626) -----------------------------------------------
    // Extra repo paths whose content files (text + the design-artifact binaries) count as
    // documentation for the no-CI-wait path only (tools/lib/docs-only.js parseDocsOnlyPaths) — never
    // for the autonomy exception. Reported as the list (`[]` when absent), or null when invalid. An
    // invalid value fails: every reader takes it as absent, so the declaration silently adds nothing.
    {
      const dp = docsOnlyLib.parseDocsOnlyPaths(cfg);
      info.docsOnlyPaths = dp.valid ? dp.include : null;
      if (!dp.valid) fail(dp.reason);
    }

    // ---- ship-gate-workflows / ship-ignore-workflows (#503) ---------------------
    // Which workflow runs at trunk's head count as "trunk CI" for ship. Absent = the runs that verify
    // the code (push / pull_request triggered); post-CI release/deploy runs are set aside. An invalid
    // list fails: the reader ignores it and applies the default, so the declaration does nothing.
    {
      const vp = verifyRunsLib.parsePolicy(cfg);
      info.shipCiWorkflows = vp.gate || vp.ignore.length ? { gate: vp.gate, ignore: vp.ignore } : null;
      for (const why of vp.problems) fail(why);
    }

    // ---- release-only-checks (#736) ---------------------------------------------
    // Checks that matter only to a release, each next to the paths it covers: ship's per-branch
    // release-only door lets a branch past a trunk red only on them when it touches none of those
    // paths. An invalid declaration fails: the reader ignores the whole key, so it exempts nothing.
    {
      const ro = releaseOnlyLib.parseReleaseOnly(cfg);
      info.releaseOnlyChecks = ro.declared && ro.valid
        ? ro.checks.map((c) => ({ check: c.key, workflow: c.workflow, job: c.job, paths: c.paths }))
        : null;
      for (const why of ro.problems) fail(why);
    }

    // ---- gate (#410) ----------------------------------------------------------
    // Local = a fast smoke check, branch CI = the one authoritative gate. tools/lib/gate.js
    // parseGate is the one reading. An invalid block fails: the reader falls back to the local full
    // gate, so the declaration silently does nothing. `authoritative: ci` with no workflow firing on
    // a feature-branch push warns: the verdict can never arrive, so every reader stays on local.
    {
      const gt = gateLib.parseGate(cfg);
      info.gate = gt.declared && gt.valid ? { smoke: gt.smoke, authoritative: gt.authoritative } : null;
      if (!gt.valid) fail(gt.reason);
      else if (gt.authoritative === "ci") {
        const firing = workflowsFiringOnBranchPush({ readFile: (p) => src.readFile(p), workflows, branch: gateLib.PROBE_REF });
        if (!firing.length) warn("gate: authoritative ci but no workflow in .github/workflows fires on a push to a feature branch — branch CI can never arrive, so code-wrap and code-ship stay on the local full gate; add a push: branches trigger covering session branches");
      }
    }

    // ---- holds (#360) ---------------------------------------------------------
    // Shape only: the labels this repo treats as holds, read by code-triage so its READY list
    // matches what the scheduler would start, and by `colab ship`, which refuses to close an issue
    // wearing one (#847) (CONVENTIONS.md §5, Holds). A malformed value would be read as "no holds
    // declared" — held work then reports ready and merges — so every shape defect is a fail. Whether the labels exist on the tracker is not checked.
    if ("holds" in (cfg || {}) && cfg.holds !== null) {
      const holdsRaw = cfg.holds;
      if (!Array.isArray(holdsRaw)) {
        fail(`holds is ${JSON.stringify(holdsRaw)}, expected a list of label names (e.g. [needs-rescope]) — a bare scalar is not a valid shape`);
      } else if (holdsRaw.some((h) => typeof h !== "string" || h.trim() === "")) {
        fail(`holds contains an empty or non-string member (${JSON.stringify(holdsRaw)}) — each member is one label name`);
      } else if (new Set(holdsRaw).size !== holdsRaw.length) {
        fail(`holds contains a duplicate member (${JSON.stringify(holdsRaw)}) — list each label once: ${JSON.stringify([...new Set(holdsRaw)])}`);
      }
    }

    // ---- exposure axis (#132) -------------------------------------------------
    // Enum sanity, plus exactly one pairing advisory — the same restrained shape as
    // room/writes above. `tier` stays authoritative in this unit; nothing here changes
    // any tier/trunk/deploy/production finding, and no rule couples exposure to tier
    // (CONVENTIONS.md §2 "Exposure", project.schema.md "exposure — optional": "do not add
    // one" mirrors the writes axis's own instruction, for the same reason).
    if (exposureRaw !== null && !VALID_EXPOSURE.has(exposureRaw)) {
      fail(`exposure is ${JSON.stringify(exposureRaw)}, expected one of: none, self, live, released (omit if undeclared)`);
    }
    // The one case that asserts BOTH "nothing consumes this" AND "there is nothing to
    // point at" — advisory, not a failure: the descriptor isn't lying (nothing here can
    // verify absence of a consumer), it's unanswered, and answering it is a human act
    // (#128 ruling) this unit does not perform. A `fail` here would make declaring the
    // key riskier than omitting it, which would suppress exactly the opt-in adoption data
    // a later unit needs.
    if (exposureRaw === "none" && (production === null || production === "")) {
      warn(`exposure: none and production: null — either nothing is left to reach here, or nobody has answered the exposure question yet. Both read the same to this tool; a human should confirm which`);
    }
    // ---- exposure falsifier + duration report (#137) --------------------------
    // Gated on the raw value alone — `self`/`live`/`released`/undeclared never reach here,
    // so an outside adopter who has not opted into this axis does no new IO at all. See the
    // "exposure/channels falsifiers" block above for the full argument (severity, the 2-of-5
    // reach, why `self` gets nothing here).
    if (exposureRaw === "none") {
      const evidenceLine = describeEvidence(consumerEvidence(src, workflows));
      if (evidenceLine) {
        warn(
          `exposure: none is contradicted by repo evidence — ${evidenceLine}. This does not ` +
          `prove a live consumer (a repo released years ago and now dead is truthfully ` +
          `exposure: none) — it means the claim is worth a second look, not that it is wrong`,
        );
      }
      const exposureAge = declaredStateAge(src, "exposure");
      const durationLine = exposureAge && renderDuration(exposureAge, th.values["transitional-days"]);
      if (durationLine) {
        warn(`exposure: none has held for ${durationLine} (per the descriptor's own git history) — visible so a long-running transitional state does not go unnoticed`);
      }
    }

    // ---- release: block (#337) -------------------------------------------------
    // Gated on the key's presence: a descriptor with no `release:` does no work here and
    // gets no finding — its policy is the default §6's release rung derives from exposure +
    // deploy, which `colab release cut` (#338) reads through the same module. A declared
    // block may narrow that default and never widen it; every widening attempt, bad value
    // or unknown sub-key is a `fail`, because a silently ignored widening would make the
    // rung's human gate a suggestion.
    if ("release" in cfg) {
      const rel = releasePolicy.evaluateRelease(cfg);
      for (const f of rel.findings) {
        if (f.level === "fail") fail(f.text);
        else warn(f.text);
      }
      // #441: `final: auto` on deploy-tag stands only on an operator's grant, and the grant is a
      // tracker fact — the decision issue it names must carry a recorded, trusted ruling that has
      // not been reopened. Unreadable fails closed: an automatic production deploy nobody can
      // trace to a human's choice is exactly what the grant exists to rule out.
      const grant = rel.effective.finalGrant;
      if (grant && ctx.offline) {
        // #593: --offline reads no tracker. Recorded, not judged — the run header says once that
        // remote facts were not read, so this row is never mistaken for a verified grant.
        info.releaseFinalGrant = { issue: grant.issue, ok: null, checked: false, reason: "--offline" };
      } else if (grant) {
        const v = releasePolicy.finalGrantVerdict(src.issue ? src.issue(grant.issue) : null, { issue: grant.issue, trust: trustHumansLib.parseTrustHumans(cfg) });
        info.releaseFinalGrant = { issue: grant.issue, ok: v.ok, ruledBy: v.ruledBy };
        if (!v.ok) {
          fail(rel.effective.route === releasePolicy.FAST_ROUTE
            ? `route: deploy-tag-fast has no resolvable operator grant — ${v.detail} (CONVENTIONS.md §6, A final on every green head)`
            : `release.final: auto on deploy-tag has no resolvable operator grant — ${v.detail} (CONVENTIONS.md §6, An operator-granted automatic final)`);
        }
      }
      // #869: release.first-stable points at a decision record whose body names the first stable
      // version — a tracker fact, read the same way as final-grant. Unreadable fails closed; under
      // --offline it is recorded, not judged.
      const fsDecl = rel.effective.firstStable;
      if (fsDecl && ctx.offline) {
        info.releaseFirstStable = { issue: fsDecl.issue, ok: null, checked: false, reason: "--offline" };
      } else if (fsDecl) {
        const v = releasePolicy.firstStableVerdict(src.issue ? src.issue(fsDecl.issue) : null, {
          issue: fsDecl.issue, trust: trustHumansLib.parseTrustHumans(cfg), version: releasePolicy.FIRST_STABLE_VERSION,
        });
        info.releaseFirstStable = { issue: fsDecl.issue, ok: v.ok, ruledBy: v.ruledBy };
        if (!v.ok) {
          fail(`release.first-stable #${fsDecl.issue} has no resolvable first stable version — ${v.detail} (CONVENTIONS.md §6, Versioning)`);
        }
      }
    }

    // ---- channels axis (#151) -------------------------------------------------
    // Shape + enum sanity, a descriptor-internal coherence advisory, and — when the shape is
    // exactly `[none]` — the repo-evidence falsifier and duration report (#137, wired below,
    // gated on `channelsRaw` alone so it never reads `exposureRaw`). `deploy` stays
    // authoritative in this unit; nothing here changes any tier/trunk/deploy/production
    // finding, and no rule couples `channels` to `exposure` (CONVENTIONS.md §2 "Channels",
    // project.schema.md "channels — optional": deliberately not paired, mirroring the writes
    // axis's own "do not add one" instruction).
    if (channelsRaw !== null) {
      if (!Array.isArray(channelsRaw)) {
        fail(`channels is ${JSON.stringify(channelsRaw)}, expected a list (e.g. [workflow]) — a bare scalar is not a valid shape`);
      } else if (channelsRaw.length === 0) {
        fail(`channels is an empty list — that is not an answer; declare [none] if nothing runs this code anywhere, or omit the key if undeclared`);
      } else {
        const unknown = channelsRaw.filter((c) => !VALID_CHANNELS.has(c));
        const deduped = [...new Set(channelsRaw)];
        if (unknown.length) {
          fail(`channels contains ${JSON.stringify(unknown)}, expected members of: ${[...VALID_CHANNELS].join(", ")}`);
        } else if (deduped.length !== channelsRaw.length) {
          // #197's second ruling: a duplicate member (even of an otherwise-valid value, e.g.
          // `[workflow, workflow]`) previously passed silently — only `[none, none]` was ever
          // caught, and only incidentally, via the exclusivity check below. Same severity as
          // every other shape rule in this block (`fail`): a duplicate is a malformed answer,
          // not a real one, same class as the empty-list and unknown-member cases above.
          fail(`channels contains a duplicate member (${JSON.stringify(channelsRaw)}) — declare each channel once: ${JSON.stringify(deduped)}`);
        } else if (channelsRaw.includes("none") && channelsRaw.length > 1) {
          fail(`channels combines "none" with another value (${JSON.stringify(channelsRaw)}) — "none" means nothing runs this code anywhere and must stand alone`);
        } else if (
          channelsRaw.length === 1 &&
          channelsRaw[0] === "none" &&
          ((production !== null && production !== "") || (deploy !== null && deploy !== "none"))
        ) {
          // The one advisory: "nothing runs this code anywhere" against a fact already
          // authoritative elsewhere in the same descriptor that says otherwise. `warn`,
          // never `fail`, on exposure's precedent — a `fail` would make declaring the key
          // riskier than omitting it.
          warn(`channels: [none] together with production: ${JSON.stringify(production)} / deploy: ${JSON.stringify(deploy)} — either nothing actually runs this code, or channels was declared before the rest of the descriptor was; a human should confirm which`);
        }

        // ---- channels falsifier + duration report (#137) --------------------
        // Gated on the validated shape alone (length 1, "none") — a standalone check, not a
        // branch of the if/else-if chain above, but the condition alone already implies
        // `unknown` is empty and nothing else is combined with "none" ("none" is a member of
        // VALID_CHANNELS and length 1 excludes the multi-value case). See the "exposure/
        // channels falsifiers" block above for the full argument.
        if (channelsRaw.length === 1 && channelsRaw[0] === "none") {
          const evidenceLine = describeEvidence(consumerEvidence(src, workflows));
          if (evidenceLine) {
            warn(
              `channels: [none] is contradicted by repo evidence — ${evidenceLine}. This does ` +
              `not prove a live consumer — it means the claim is worth a second look, not that ` +
              `it is wrong`,
            );
          }
          const channelsAge = declaredStateAge(src, "channels");
          const durationLine = channelsAge && renderDuration(channelsAge, th.values["transitional-days"]);
          if (durationLine) {
            warn(`channels: [none] has held for ${durationLine} (per the descriptor's own git history) — visible so a long-running transitional state does not go unnoticed`);
          }
        }
      }
    }

    // ---- distribution (#469) -----------------------------------------------------
    // Optional, raw, no default: absent means undeclared — nothing in a repository tells a tool
    // from a library, so only a declared value is ever checked (checkInstallRoute, below).
    if ("distribution" in cfg && !installRoute.VALID_DISTRIBUTION.has(cfg.distribution)) {
      fail(`distribution is ${JSON.stringify(cfg.distribution)}, expected "js" or "compiled" — omit the key if this repository distributes no tool`);
    }

    // ---- axis of record (#144) -----------------------------------------------
    // Which key governs gate count: `exposure` when declared (it wins outright — see
    // tools/lib/axis-authority.js for why this is a function, not a bijection, of `tier`),
    // else a LEGACY read derived from `tier` (byte-identical to pre-#144 behaviour for every
    // descriptor that has not declared `exposure`), else neither — the one new hard failure
    // this unit adds, replacing the old unconditional "missing key(s): tier".
    authority = axisAuthority.axisOfRecord(cfg);
    if (authority.source === "none") {
      fail("project.yml: no axis of record — neither tier nor exposure is declared. Set one (CONVENTIONS.md §2)");
    } else if (authority.tier !== null && VALID_TIERS.has(authority.tier) && authority.source === "exposure") {
      // Both declared. Consistent -> silent (no nag to delete `tier`; carrying both is fine
      // and this repo's own descriptor models exactly that). Inconsistent -> exactly one
      // fail naming the disagreement; the `exposure` branch below still enforces afterward.
      const disagreement = axisAuthority.contradiction(authority.tier, authority.exposure);
      if (disagreement) fail(disagreement);
    }
    // The one new advisory this unit ships, and it is dormant today: activates only once
    // the HANDBOOK ITSELF (not this repo's stamp) reaches AUTHORITY_FLIP_VERSION, mirroring
    // the `hb.untagged` precedent `compareStamp` already uses elsewhere in this file. Gated
    // on `tier-legacy` only — a repo that already declared `exposure` has nothing to be
    // nudged about.
    if (
      authority.source === "tier-legacy" &&
      !ctx.handbook.untagged && ctx.handbook.hasGit &&
      cmpSemver(ctx.handbook.version, stamp.AUTHORITY_FLIP_VERSION) >= 0
    ) {
      warn(
        `exposure is undeclared — tier is now read as a LEGACY value (tier ${authority.tier} -> ` +
        `exposure: ${authority.exposure ?? "null"}) rather than the axis of record. Declare ` +
        `exposure: explicitly to opt in (CONVENTIONS.md §2)`,
      );
    }

    // ---- tier <-> trunk coherence, legacy voice ------------------------------
    // Runs ONLY on the `tier-legacy` path (no `exposure` declared) and is otherwise
    // UNCHANGED from before #144 — this is the half of the decomposition that must stay
    // byte-identical for every descriptor without `exposure` (#144's primary oracle). The
    // canonical Tier A shape is the dev/main split — sessions land on dev, main is the
    // release branch — which buys a place for the expensive suite to run at promotion time.
    // But a TAG-GATED A may run a SINGLE trunk `main`: when a version tag gates production,
    // the tag itself marks the release boundary, so a second branch marking the same
    // boundary (dev vs main) is redundant. The tier is defined by the promotion GATE (a
    // deliberate release artifact — the tag), not the trunk NAME, so `main` is coherent here
    // — and ONLY here. `deploy: manual`/`push-main` have no tag to mark the boundary, so
    // they keep the dev split and its promotion as the ship-ward act.
    if (authority.source === "tier-legacy") {
      if (tier === "A" && trunk !== "dev" && !(deploy === "tag" && trunk === "main")) {
        fail(deploy === "tag"
          ? `tier A with deploy: tag requires trunk "dev" or "main", found ${JSON.stringify(trunk)}`
          : `tier A requires trunk "dev", found ${JSON.stringify(trunk)} — only a tag-gated A (deploy: tag) may run a single trunk "main"`);
      }
      // #522: B is the single-trunk shape — one long-lived branch, any spelling. `master` (or
      // whatever an existing repo's default is) conforms; a "main" beside a non-main trunk does not.
      if (tier === "B") {
        const single = singleTrunkViolation(trunk, branchList());
        if (single) fail(`tier B requires a single trunk — ${single}`);
      }
      // C uses A's two-branch split: main = what is live, trunk = where sessions land. #205:
      // this validates the SPLIT, not the spelling — trunk is a declared setting (default
      // "dev", proposed by colab adopt and the templates), never required to literally be
      // "dev". The one thing that must hold is that trunk is NOT main itself, since main is
      // the release branch the promotion deploys — collapsing the two would remove the only
      // moment anyone decides to ship. A declared name other than "dev" is conforming, not
      // exempted (CONVENTIONS.md §2, project.schema.md "trunk — required").
      if (tier === "C" && (!trunk || trunk === "main")) fail(`tier C requires trunk to be a branch distinct from "main" (the release branch the promotion deploys), found ${JSON.stringify(trunk)} — "dev" is the default trunk name; any other declared name is equally conforming (CONVENTIONS.md §2)`);
    }
  }

  // ---- integration-profile / heavy-workflow (#610) ---------------------------
  // Read through tools/lib/integration-profile.js — the module `colab ship` and `colab release` use,
  // so the audit and the gates cannot disagree about a value. A malformed value makes the gates fail
  // closed to release-heavy (ship unchanged), which is safe but silent, so it fails here. The `live`
  // restriction fails only a DECLARED qualify/release-heavy; a repo that never declared gets a
  // suggestion, never a new failure.
  let integrationSuggestion = null;
  if (cfg) {
    const ipCfg = integrationProfile.parseProfile(cfg);
    const hwCfg = integrationProfile.parseHeavyWorkflow(cfg);
    if (!ipCfg.valid) fail(`${ipCfg.reason} — see project.schema.md, integration-profile`);
    if (!hwCfg.valid) fail(`${hwCfg.reason} — see project.schema.md, heavy-workflow`);
    if (ipCfg.valid) {
      const lr = integrationProfile.liveRestriction({ profile: ipCfg.profile, declared: ipCfg.declared, exposure: authority ? authority.exposure : null, deploy });
      if (lr && lr.level === "fail") fail(lr.message);
      else if (lr) integrationSuggestion = lr.message;
      if (ipCfg.profile === "promote" && (!trunk || trunk === "main")) {
        fail(`integration-profile: promote gates the promotion into main with the heavy lane, but trunk is ${JSON.stringify(trunk)} — there is no promotion to gate. Choose gated, qualify or release-heavy (CONVENTIONS.md §7, Integration profiles)`);
      }
      if (ipCfg.profile === "gated" && hwCfg.valid && !workflows.includes(hwCfg.file)) {
        warn(`integration-profile: gated but no .github/workflows/${hwCfg.file} — colab ship refuses every code landing until a heavy lane exists (templates/ci-<stack>-heavy.yml), or name it with heavy-workflow:`);
      }
    }
  }

  // Additive `--json` keys only (#144's oracle: "`tier` continues to report the DECLARED
  // letter... New keys are additive"). `axisOfRecord` names which key governs
  // ('exposure' | 'tier-legacy' | 'none' | null when project.yml itself did not parse);
  // `gates` is the gate count that resolves to, when known.
  info.axisOfRecord = authority ? authority.source : null;
  info.gates = authority && authority.exposure ? (axisAuthority.GATE_COUNT[authority.exposure] ?? null) : null;

  // ---- convention labels present on the tracker ---------------------------
  // A convention label absent from an adopted repo is a check that can never fire: the
  // claim (`in-progress`) cannot land, the readiness column (`deps-checked`) can never
  // leave "nobody looked", provenance (`agent-filed`) reads every filed issue as human-
  // approved. It happens when a repo adopted at an OLDER handbook version, before a label
  // entered the set, and nothing back-filled it — so a repo missing the label passes clean
  // while a downstream board keeps advising "run triage to fill the column", a no-op.
  //   Gated on `cfg`: an undescribed repo already fails above, and labels are meaningless
  // without adoption. `labels()` is null for a remote-less or offline audit (see
  // listRemoteLabels) — we stay silent there, since we cannot assert a label is missing
  // when we could not read the set. A warn, not a fail: the fix is one `colab labels
  // --ensure` (#206), it breaks no build and it does not make the descriptor lie.
  if (cfg) {
    const labels = src.labels();
    // #376: an unresolvable remote is not "offline" — the operator can fix it in one command, and
    // staying silent would read as a clean label set. Reported, never guessed. Same warn level.
    const remoteProblem = !labels && src.remoteProblem ? src.remoteProblem() : null;
    if (remoteProblem) warn(`convention labels: not checked — ${remoteProblem}`);
    if (labels) {
      // #393: a locally adopted repo owes only the load-bearing subset — the rest is opt-in by use
      // on a tracker the fleet does not own.
      const inScope = (n) => !locallyAdopted || MINIMAL_LABEL_NAMES.includes(n);
      const missing = missingConventionLabels(labels).filter(inScope);
      if (missing.length && locallyAdopted) {
        warn(`missing load-bearing label(s): ${missing.join(", ")} — a locally adopted repo needs only ` +
          `${MINIMAL_LABEL_NAMES.join(", ")}. Run \`colab labels --ensure --minimal\``);
      } else if (missing.length) {
        warn(
          `missing convention label(s): ${missing.join(", ")} — a repo adopted before a ` +
          `label entered the set never back-filled it, so the check it powers can never ` +
          `fire. Run \`colab labels --ensure\` to back-fill the whole set`,
        );
      }
      // #364: the reverse gap. `--ensure` never overwrites an existing label, so a label
      // created before the handbook reworded it keeps the old description forever and the
      // tracker states a meaning the handbook has since changed. Same warn-not-fail reasoning
      // as above. It cannot tell older wording from a declared local divergence (CONVENTIONS.md
      // §8, Upstream) — that is a reading of both texts, which the fix command's own report
      // prints; this line only makes the difference visible.
      const stale = staleConventionDescriptions(labels).filter((d) => inScope(d.name));
      if (stale.length) {
        warn(
          `convention label description(s) differ from the handbook's: ` +
          `${stale.map((d) => d.name).join(", ")} — \`colab labels --ensure\` never rewrites ` +
          `an existing label, so a reworded meaning never reached this tracker. Run ` +
          `\`colab labels --ensure\` to see both texts, then \`--refresh-descriptions\` ` +
          `(\`--keep <name>\` for a declared local divergence)`,
        );
      }
    }
  }

  // ---- CLAUDE.md is a router, not an archive (#64) -------------------------
  // Unconditional: this is a repo-doc concern, not a tier/deploy one, and it applies to
  // the handbook's OWN CLAUDE.md too (not a stamp check, so it is not gated on !isSelf).
  checkClaudeMdSize(src, warn, th.values);
  // #417: same posture — a tool block loaded twice, or the Conventions block moved out of the
  // file tools look it up in, is a repo-doc concern on every repo, the handbook's own included —
  // except the misplaced-Conventions-block half, which is a stamp check: the handbook has no
  // block to place, and its AGENTS.md says it "follows the colab-handbook" (#587).
  checkInstructionFileBlocks(src, warn, { self: isSelf });
  // #419: and prose left in CLAUDE.md / no AGENTS.md at all — same posture, same reason.
  // #588: and the same finding FAILS where the instruction-file ratchet trips (local repos only).
  checkInstructionFileShape(src, warn, fail, { base: ctx.base, trunk: cfg?.trunk ?? null, upstreamOwned: instructionFile.parseInstructionFiles(cfg).exempt });
  // #599: a caller of the reusable instruction-files workflow narrowed off session branches, or not
  // dispatchable, defeats the ratchet's point (fail on the branch) and the cure rule's way out.
  checkInstructionFilesCaller(src, workflows, cfg?.trunk ?? null, warn);

  // ---- markdown anchor links resolve (#158) --------------------------------
  // Unconditional, same posture as checkClaudeMdSize above: general markdown hygiene,
  // not a stamp/tier concern, applies to the handbook's own docs unchanged. A `§N`
  // prose citation is invisible to this on purpose — only an actual `](file#slug)`
  // link is checked, so the ~280 not-yet-migrated citations produce zero findings.
  checkAnchorLinks(src, fail);

  // ---- deploy workflow presence -------------------------------------------
  const deployWorkflows = workflows.filter((f) => /^deploy[-.]/.test(f));
  checkPrereleaseTagTrigger(src, workflows, deploy, fail, warn);
  checkReleaseAuto(src, workflows, cfg, warn);
  checkFastRouteDeploy(src, workflows, cfg, fail);
  checkDeployContainer(src, workflows, cfg, warn);
  checkPrivateNpm(src, workflows, fail, warn);
  checkInstallRoute(src, workflows, cfg, warn);
  checkReleaseRunner(src, workflows, warn);

  const runbook = cfg && "runbook" in cfg ? cfg.runbook : null;
  // #454: on route deploy-tag-fast the release workflow's own `deploy` job ships the final (a tag
  // pushed with GITHUB_TOKEN starts no `push: tags` run, so it cannot be a deploy-*.yml). A cutter
  // that deploys what it tagged IS the in-repo path to production — it is not an external deployer,
  // and owes no runbook. One whose deploy step is still the placeholder counts too: the path is in
  // the repo, unfinished, and checkFastRouteDeploy above already fails it by name.
  const fastDeployers = (fastRouteCutters({ readFile: (p) => src.readFile(p), workflows, cfg }) || {}).deploying || [];
  const inRepoDeploy = deployWorkflows.length > 0 || fastDeployers.length > 0;

  // ---- gate contract, dispatched by axis of record (#144) ------------------
  // `authority` is null only when project.yml itself did not parse (already failed above,
  // nothing to derive from). `tier-legacy` runs the UNCHANGED tier-voiced block — the half
  // that must stay byte-identical for every descriptor without `exposure`. `exposure` runs
  // the new exposure-voiced rules below: the DECOMPOSITION #144's plan calls for. No branch
  // in the exposure-voiced half ever reads `tier` — proof the split was cut in the right
  // place. `none` (no axis of record at all) already got its one fail above; there is
  // nothing further to derive a gate contract from.
  if (authority && authority.source === "tier-legacy") {
    if (tier === "A") {
      // The answer to "how does this reach production?" must be committed. A CI-driven deploy commits
      // it as an in-repo deploy-*.yml; a deploy that runs OUTSIDE CI must instead be WRITTEN DOWN in a
      // runbook: — the same invariant, honoured two ways. Two shapes deploy outside CI:
      //   - deploy: manual              → a human runs the runbook.
      //   - deploy: tag with no workflow → an EXTERNAL deployer (a GitOps poller fast-forwards a
      //                                    release branch on the tag, or the like) ships it; the
      //                                    runbook documents that path. A deploy: tag repo whose own
      //                                    CI holds the deploy job keeps its deploy-*.yml and needs no
      //                                    runbook — the workflow already commits the answer.
      //                                    So does a deploy-tag-fast repo whose release workflow
      //                                    deploys the final it cut (#454).
      const externalTagDeploy = deploy === "tag" && !inRepoDeploy;
      if (deploy === "manual") {
        checkRunbook(src, runbook, fail, warn, "deploy: manual");
      } else if (externalTagDeploy) {
        checkRunbook(src, runbook, fail, warn, "deploy: tag deployed outside CI (an external GitOps poller)");
      } else if (!inRepoDeploy) {
        fail("tier A but no .github/workflows/deploy-*.yml — the path to production is not in the repo (use deploy: manual + runbook: if it ships by hand, or deploy: tag + runbook: when a GitOps poller deploys the tag from outside CI)");
      }
      if (production === null || production === "") fail("tier A but production is null — set the live URL, or drop to tier B");
      if (deploy === "none") fail('tier A with deploy: none is contradictory — use "tag" or "manual"');
      // A TIER MISMATCH, not a bad mechanism. push-main is a perfectly good way to deploy;
      // it just cannot satisfy tier A's contract, which is that a deliberate release artifact
      // gates production. Here every push to main reaches users, so that gate does not exist.
      // The message says "options include" on purpose: the two named exits are not exhaustive
      // and must not read as though they were.
      if (deploy === "push-main") {
        fail(
          "tier A with deploy: push-main — tier A's contract is that a deliberate release " +
          "artifact gates production, and here every push to main reaches users with no such " +
          "gate. Options include: retier to C (tier C is exactly this shape — promotion IS the " +
          "deploy — and is the honest home for a live, low-stakes site), migrate the pipeline " +
          "to a tag trigger (deploy: tag), or — if shipping really is run by hand — " +
          "deploy: manual plus runbook: naming the committed procedure.",
        );
      }
    } else if (tier === "C") {
      // C = "promotion IS the deploy": one gate (the dev→main merge) stands between a merge and
      // users. It exists because a tag ritual nobody honours is worse than no tag ritual — a
      // live low-stakes site had nowhere honest to sit, so it claimed A and failed A's contract.
      if (production === null || production === "") fail("tier C but production is null — tier C is for repos that ARE live; set the live URL, or drop to tier B");
      if (!deployWorkflows.length) fail("tier C but no .github/workflows/deploy-*.yml — the path to production is not in the repo");
      // C is defined by its mechanism: the promotion itself deploys. Any other `deploy` value
      // describes a DIFFERENT number of gates, which is a different tier — so each wrong value
      // is redirected to the tier that actually matches it, rather than being merely rejected.
      if (deploy !== "push-main") {
        if (deploy === "tag") {
          fail('tier C with deploy: tag — a tag gating production is tier A\'s shape (promotion verifies, the tag deploys = two gates). If you really have a tag ritual, you are tier A; if the tag is aspirational, drop it and use deploy: push-main');
        } else if (deploy === "manual") {
          fail('tier C with deploy: manual — there the promotion does NOT deploy (a human running the runbook does), which is tier A with deploy: manual. Retier to A, or use deploy: push-main if the promotion itself ships');
        } else if (deploy === "none") {
          fail('tier C with deploy: none is contradictory — tier C means the promotion deploys. Use deploy: push-main, or drop to tier B if nothing is live');
        } else {
          fail(`tier C requires deploy: push-main, found ${JSON.stringify(deploy)} — C is defined as "promotion IS the deploy"`);
        }
      }
    } else if (tier === "B") {
      // This was silently unchecked before: a tier B repo that actually deploys is
      // either mistiered or shipping to production with none of the tier A gates.
      if (deploy !== null && deploy !== "none") fail(`tier B must have deploy: none, found ${JSON.stringify(deploy)} — if this really deploys, retier: C when the promotion itself ships, A when a tag or a runbook gates it`);
      if (production !== null && production !== "") fail(`tier B must not declare a production URL, found ${JSON.stringify(production)} — retier to C (promotion deploys) or A (a tag/runbook gates the deploy)`);
      if (deployWorkflows.length) fail(`tier B but a deploy workflow exists (${deployWorkflows.join(", ")}) — retier to C or A, or delete it`);
    }
  } else if (authority && authority.source === "exposure") {
    const exp = authority.exposure; // already enum-validated above: none | self | live | released | garbage
    const hasProduction = production !== null && production !== "";

    // The ONE piece of this axis that stays hand-authored here rather than in the shared table
    // (#207, tools/lib/exposure-shape.js): `warn`, deliberately never `fail` (#144's plan,
    // "rulings") — raising exposure by proposing `released` ahead of the evidence that would
    // confirm it is the direction an agent may propose, and a `fail` would make declaring the
    // key riskier than omitting it, punishing exactly the adoption this axis exists to invite.
    // `colab adopt`'s constructor (EXPOSURE_SHAPE, now exposureShapeVerdict) never blocks on
    // this either — it is advisory on both sides, so there was never a second copy to unify.
    if (exp === "released" && !hasProduction) {
      const hasArtifactEvidence = versionShapedTags(src.tags()).length > 0 || (Array.isArray(channelsRaw) && channelsRaw.includes("artifact"));
      if (!hasArtifactEvidence) {
        warn(
          "exposure: released with production: null and no evidence of a release artifact " +
          "(no version-shaped git tag, no channels: [artifact]) — either the evidence has not " +
          "landed yet, or this should read exposure: self/none for now. Both look the same to " +
          "this tool; a human should confirm which",
        );
      }
    }

    // Every mechanism/contract rule (self/none/live/released) is the ONE shared table (#207,
    // tools/lib/exposure-shape.js) — `colab adopt`'s constructor reads the identical table to
    // decide whether a NEW declaration is supported at all. `self` yields no entries by
    // construction (CONVENTIONS.md §2: no mechanism rule applies to it, not even trunk shape).
    // A `runbook`-kind entry defers to `checkRunbook` here (this file can read the repo and tell
    // "missing" from "unreadable via the API"); every other entry is a ready `fail` message.
    const shapeCtx = { trunk, hasProduction, deploy, hasDeployWorkflow: inRepoDeploy, deployWorkflowNames: [...deployWorkflows, ...fastDeployers], branches: branchList() };
    for (const entry of evaluateExposure(exp, shapeCtx)) {
      if (entry.kind === "runbook") checkRunbook(src, runbook, fail, warn, entry.why);
      else fail(entry.message);
    }
  }

  // ---- declared trunk actually exists -------------------------------------
  const branches = branchList();
  if (trunk && branches === null) {
    warn(`cannot list branches (not a git checkout, or gh unavailable) — trunk "${trunk}" unverified`);
  } else if (trunk && branches && !branches.includes(trunk)) {
    fail(`declared trunk "${trunk}" does not exist (branches: ${branches.slice(0, 6).join(", ")}${branches.length > 6 ? ", …" : ""})`);
  }

  // ---- the main checkout is on trunk at rest -------------------------------
  // Other things read a repo's working tree — a dev server, a symlink, a LaunchAgent —
  // and none of them know a session branched it. We branched one repo's main checkout
  // for a chore; it ran always-on from that tree, so the live app served unmerged
  // feature-branch code until a human noticed by eye. Sessions belong in a worktree;
  // a checkout parked on a feature branch is the failure, not the work.
  // Remote (owner/name) targets have no checkout, so currentBranch() is null there —
  // stay silent rather than invent a violation, as with `branches === null` above.
  //
  // Decision (#204): only fire when trunk has (or had) a LOCAL ref here. `git clone
  // --branch main` of a conforming Tier A/C repo legitimately leaves the checkout on
  // "main" with trunk ("dev") existing only as `origin/dev` — that checkout was never on
  // trunk, so "return the checkout to dev" is not advice, it is noise: there is nothing to
  // return it to. A checkout that once had trunk locally and has since drifted onto
  // another branch is the actual failure this check exists for, so that case still fires
  // exactly as before — the branch-existence fix above (union with refs/remotes) is
  // deliberately NOT reused here; `localBranches()` keeps the local/remote distinction
  // this specific decision turns on.
  const head = src.currentBranch();
  const localBranches = src.localBranches ? src.localBranches() : null;
  const trunkEverLocal = Array.isArray(localBranches) && localBranches.includes(trunk);
  if (trunk && head && head !== "HEAD" && head !== trunk && !src.isLinkedWorktree() && trunkEverLocal) {
    fail(`main checkout is on "${head}", not trunk "${trunk}" — anything reading this working tree (dev server, symlink, LaunchAgent) is serving that branch. Move the work to a worktree and return the checkout to ${trunk}`);
  }

  // ---- integration lines (optional, dev-side only) -------------------------
  // A declared long-lived line that worktrees may be cut from and shipped back into. It is NOT a
  // second trunk: nothing in the promote / tag / deploy path reads this field, which is what keeps
  // such a line unable to reach production BY CONSTRUCTION rather than by discipline. The tier↔trunk
  // coherence check above is deliberately untouched — relaxing `trunk:` was the rejected design,
  // because on tiers A and C trunk IS the branch promotion consumes.
  const integration = checkIntegration(cfg, trunk, branches, fail, warn);
  // Declared lines are integration points, so they inherit trunk's exemptions: the §4 branch-name
  // regex does not apply to them, and a workflow naming one is not referencing a ghost.

  // ---- release branch (optional, production-side, opposite axis from integration) ----
  // Names the branch an EXTERNAL GitOps poller fast-forwards on tag, in the single-trunk
  // tag-gated shape (trunk: main). Unlike integration lines this is a PRODUCTION ref — it
  // grants no worktree base, nothing here adds it to allowedBases() — but it needs the same
  // naming-regex and ghost-branch exemptions integration lines get, for the same reason: it
  // is a long-lived name a workflow or a human may reasonably reference. Its real payoff is
  // in `colab doctor` (tools/colab), which otherwise reads it as a spent branch between
  // releases and advises deleting a live deploy target (#63).
  const releaseBranch = checkReleaseBranch(cfg, trunk, branches, fail, warn, deploy);

  // ---- owner's branch (optional, #394) ----
  // A repo the fleet builds in but does not own may name the owner's branch; trunk stays the
  // fleet's integration branch and the owner's branch is reached only by a PR he merges
  // (`colab deliver`). Gated on the key's presence — no key, no work, no finding. It may not
  // collide with anything a colab command pushes to.
  for (const f of ownerBranchLib.evaluate(cfg, { trunk, integration, releaseBranch, branches: Array.isArray(branches) ? branches : null })) {
    if (f.level === "fail") fail(f.text);
    else warn(f.text);
  }
  const ownerDeclared = ownerBranchLib.read(cfg);
  const ownerExempt = ownerDeclared.branch && !ownerDeclared.problems.length ? [ownerDeclared.branch] : [];
  const exemptList = [...integration, ...(releaseBranch ? [releaseBranch] : []), ...ownerExempt];
  const exempt = exemptList.length ? new Set([...INTEGRATION_BRANCHES, ...exemptList]) : INTEGRATION_BRANCHES;

  // ---- branch naming -------------------------------------------------------
  // Deliberately LOCAL branches only, not the refs/remotes-inclusive `branches` union above
  // (#204). "Does trunk exist" and "is a workflow's trigger a ghost" are existence
  // questions, where a remote-only branch is as real as a local one. Naming convention is a
  // different question — it is about what THIS checkout's own history has produced — and
  // widening it to every branch that has ever touched the remote pulls in every worktree
  // session, past or present, from every machine and every collaborator: measured against
  // the live fleet, that turned a quiet advisory into a double-digit list on several repos,
  // none of it actionable from here. `localBranches()` is null for a remote (owner/name)
  // target (no local checkout to have local refs), so that case still falls back to the
  // full API list `branches()` already gave it — unaffected by this distinction, exactly as
  // before this fix.
  const branchesForNaming = localBranches !== null ? localBranches : branches;
  if (branchesForNaming) {
    const bad = branchesForNaming.filter((b) => !exempt.has(b) && !BRANCH_RE.test(b));
    if (bad.length) {
      warn(`branch name(s) off-convention: ${bad.slice(0, 4).join(", ")}${bad.length > 4 ? ` (+${bad.length - 4})` : ""} — want <type>/<slug>, or <login>/<machine>/<type>/<slug> (CONVENTIONS.md §4)`);
    }
  }

  // ---- trunk is CI-gated ---------------------------------------------------
  // Merges land on the trunk as PUSHES; if no CI workflow triggers on push to the
  // declared trunk, every merge runs zero CI while everyone believes it is gated.
  // #393: in a locally adopted repo the workflows are the OWNER's — gating the fleet's integration
  // branch would be a commit to his repo — so an ungated trunk is an advisory there, not a failure.
  // It is still stated, because it is not cosmetic: `colab ship` reads "no run at trunk's head" as
  // human-gated, so every ship onto that branch will need a ci-granted exemption.
  const trunkCiFail = locallyAdopted
    ? (t) => warn(`${t} — locally adopted: the workflows are the owner's, so this is not yours to fix by commit, but every \`colab ship\` onto it stays human-gated (ci-granted) until a workflow runs there`)
    : fail;
  checkTrunkCiGated(src, trunk, workflows, branches, trunkCiFail, warn, { integration, exempt });

  // ---- toolchain agreement -------------------------------------------------
  // Report disagreement; never auto-resolve. Three sources can disagree: the
  // descriptor, the ecosystem manifest, and what the workflows actually pin.
  const tool = collectToolchain(src, cfg, workflows);
  tool.findings.forEach((f) => findings.push(f));

  // ---- handbook reconciliation (stamps) -----------------------------------
  // EXEMPTION, not suppression, and scoped by CONSTRUCTION: a single guarded STATEMENT
  // rather than `if (!isSelf) { … }`, so a check somebody adds next to this one cannot
  // silently inherit the exemption by landing inside the block. The handbook is not
  // exempt from its own rules — every check above runs on it unchanged — it is exempt
  // only from being audited as its own consumer.
  //
  // Note this is narrower than it may look: one of our Python+Node hybrids emits the
  // SAME two advisory lines, legitimately (its ci.yml really is an unstamped copy).
  // Identical text, opposite meanings — nothing here may generalise to that row.
  // ---- adoption compatibility window (#138) --------------------------------
  // An old descriptor must report as PREDATING this version, never as broken — reusing
  // the stamp machinery already above rather than a new mechanism. Missing axes are
  // "undeclared" on every repo (#131/#132/#133/#151's own asymmetry: never a default,
  // never nagged on their own); this adds exactly one extra fact when a repo's CLAUDE
  // stamp names a handbook version at which those axes did not yet exist in
  // project.schema.md — the marker is not lying, it is simply from before the question
  // was ever asked.
  const missingAxes = cfg ? stamp.AXES.filter((a) => !(a in cfg)) : [];
  info.predatesAxes = [];
  info.suggestions = [];
  const suggest = (t) => info.suggestions.push(t);
  // #721: the CI dedupe gate maintained once — a copy of it, or a gate that never skips, is drift.
  checkGateDrift(src, workflows, cfg?.trunk ?? null, warn, { self: isSelf, suggest });
  if (integrationSuggestion) suggest(integrationSuggestion); // #610
  if (!isSelf) checkStamps(src, ctx.handbook, ctx.templateNames, fail, warn, { ceremony, missingAxes, predatesAxes: info.predatesAxes, writesRaw, suggest });

  // ---- repository metadata identity scan (#228 part 4) ----------------------
  // Explicitly NOT gated on isSelf: the handbook is public, its description and topics are
  // read by every visitor, and it is subject to the rule it publishes.
  if (ctx.identity) checkIdentityMetadata(src, ctx.identity, info, fail);

  // ---- batch history (#556) ------------------------------------------------------
  checkBatchHistory(src, target, cfg, ctx, info, warn);

  function finish() {
    info.findings = findings;
    info.ok = !findings.some((f) => f.level === "fail");
    info.clean = findings.length === 0;
    return info;
  }
  return finish();
}

/**
 * #556 — the repo's measured batch picture, from `colab batch-stats --json` (this handbook's own
 * CLI, so the audit and the command read history the same way). Writes `info.batchHistory` on every
 * path. The picture is never a finding; an advisory is raised only for a `batch-*` threshold the
 * repo declares (tools/lib/batch-history.js judge — no defaults, by the owner's ruling). A run that
 * was asked for and could not read the history warns: a quiet row must not read as "checked".
 */
function checkBatchHistory(src, target, cfg, ctx, info, warn) {
  const declared = batchHistory.declaredBatchKeys(cfg);
  if (!ctx.batchHistory) {
    info.batchHistory = { status: "not-requested", declared };
    return;
  }
  if (src.kind !== "local") {
    info.batchHistory = { status: "not-applicable", reason: "batch-stats reads a clone's trunk log — audit a local path", declared };
    return;
  }
  let rep;
  try {
    const out = execFileSync(process.execPath, [join(HANDBOOK_ROOT, "tools", "colab"), "batch-stats", "--repo", resolve(target.path), "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
    rep = JSON.parse(out);
  } catch (err) {
    const why = String((err.stderr || err.message || "")).trim().split("\n").pop() || "no output";
    info.batchHistory = { status: "unreadable", reason: why, declared };
    warn(`batch history: colab batch-stats could not read it (${why}) — nothing was measured or judged`);
    return;
  }
  const measured = batchHistory.measure(rep);
  const verdict = batchHistory.judge(rep, cfg, measured);
  info.batchHistory = {
    status: "read", since: rep.since, until: rep.until, landings: rep.landings, measured,
    picture: batchHistory.picture(rep, measured), declared, judged: verdict.judged, unjudged: verdict.unjudged, notes: rep.notes || [],
  };
  verdict.advisories.forEach(warn);
}

/**
 * #228 part 4 — the identity scan of REPOSITORY METADATA: name, description, homepage and
 * topics. None of it passes through git, so the pre-commit scan cannot see any of it, and it
 * is the first thing a visitor reads.
 *
 * SCOPED TO PUBLIC REPOS. The harm this answers is publication: a hostname in a private
 * repo's description is visible to the people who already have the repo. A private repo is
 * therefore NOT APPLICABLE — a determination, reached by successfully reading `visibility`,
 * which is a different thing from a check that could not run and must not be reported the
 * same way.
 *
 * FAIL DIRECTION. `unreadable` is a `fail`, not a warn and never silence. The operator passed
 * --identity, so a repo whose metadata could not be read is a scan that did not happen, and
 * the one outcome that must never be possible is a sweep reporting clean over a check that
 * never ran. This is deliberately stricter than the labels check next door, which stays
 * silent on the same failure: nothing there was asked for, and an unreadable label set costs
 * a provisioning nag rather than a missed disclosure.
 *
 * REDACTION. A hit prints the field and the vocabulary entry number, never the matched text.
 * The audit's output is pasted into issues and chat far more often than a hook's is, so
 * republishing the string in a finding ABOUT that string is the one thing this must not do.
 * COLAB_IDENTITY_SHOW=1 unredacts locally, the same lever the hook uses.
 *
 * Writes `info.identityMetadata` on every path, including the silent ones, so `--json`
 * always states what happened even where the text report says nothing.
 */
function checkIdentityMetadata(src, vocab, info, fail) {
  const meta = src.metadata ? src.metadata() : { status: "unreadable" };

  if (meta.status === "no-remote") {
    info.identityMetadata = { status: "not-applicable", reason: "no GitHub remote — no repository metadata exists" };
    return;
  }
  if (meta.status === "remote-unresolved") {
    info.identityMetadata = { status: "unreadable", reason: meta.reason };
    fail(`repository metadata: ${meta.reason} — the identity scan did NOT run`);
    return;
  }
  if (meta.status !== "ok" || !meta.data) {
    info.identityMetadata = { status: "unreadable" };
    fail("repository metadata: could not be read through `gh` (offline, unauthenticated, or no such repo) — the identity scan did NOT run");
    return;
  }

  const data = meta.data;
  const isPublic = data.visibility ? data.visibility === "public" : data.private === false;
  if (!isPublic) {
    info.identityMetadata = { status: "not-applicable", reason: "repository is not public" };
    return;
  }

  const records = [];
  if (data.name) records.push({ location: "repository name", text: String(data.name) });
  if (data.description) records.push({ location: "description", text: String(data.description) });
  if (data.homepage) records.push({ location: "homepage", text: String(data.homepage) });
  for (const [i, topic] of (Array.isArray(data.topics) ? data.topics : []).entries()) {
    records.push({ location: `topic ${i + 1}`, text: String(topic) });
  }

  const hits = identity.scan(records, vocab.terms);
  if (!hits.length) {
    info.identityMetadata = { status: "clean", fields: records.length };
    return;
  }

  const show = process.env.COLAB_IDENTITY_SHOW === "1";
  info.identityMetadata = {
    status: "matched",
    fields: records.length,
    // The report carries the same redaction as the text output — see the note above.
    hits: hits.map((h) => ({ location: h.location, entry: h.entry, chars: h.chars, ...(show ? { value: h.value } : {}) })),
  };
  for (const hit of hits) {
    fail(`repository metadata names something the identity vocabulary forbids — ${identity.describeHit(hit, { show })}`);
  }
}

// `integration:` — the declared dev-side axis. Optional; absent is the normal case.
//
// It answers one question: which OTHER long-lived branches may a worktree legitimately be cut from
// and shipped back into? A team keeping a line for a release months out otherwise has nowhere to put
// it, and the two available workarounds are both worse: park the main checkout on it (the exact
// state the on-trunk check exists to catch — everything reading that working tree serves the line),
// or declare it as `trunk` (which points the promotion path at it, since on tiers A and C trunk is
// what promotion consumes).
//
// The validity rules all defend the same boundary — that a declared line is a DEVELOPMENT
// integration point and can never be a production one:
//   - not `trunk`: trunk is already the primary integration point; listing it twice would give the
//     same branch two sets of rules, one of which reaches production.
//   - not `main`: on tiers A and C that is the release branch, and on tier B it is trunk. Either way
//     it is the branch this field must never touch.
//   - not literally `trunk`: a branch by that name is banned outright (§2 — trunk is a role).
//   - it must EXIST: a declared line nobody cut is the "release branch nothing consumes" failure
//     under a new name, and the CLI would cut worktrees from a ref that is not there.
//
// Returns the validated list (possibly empty) so callers can exempt these branches from the
// naming regex and the ghost-branch advisory.
function checkIntegration(cfg, trunk, branches, fail, warn) {
  if (!cfg || !("integration" in cfg)) return [];
  const raw = cfg.integration;
  if (raw === null) return []; // `integration:` with nothing under it — an empty list, the default
  if (!Array.isArray(raw)) {
    fail(`integration must be a list of branch names, found ${JSON.stringify(raw)} — write it as "- <branch>" lines or [a, b]`);
    return [];
  }
  const out = [];
  for (const entry of raw) {
    const b = entry === null || entry === undefined ? "" : String(entry).trim();
    if (!b) { fail("integration contains an empty entry"); continue; }
    if (b === trunk) {
      fail(`integration lists the trunk ("${b}") — trunk is already the primary integration point; the field is for ADDITIONAL lines`);
      continue;
    }
    if (b === "main") {
      fail('integration lists "main" — that is the release branch (tiers A and C) or the trunk (tier B), and nothing on this axis may have a path to production');
      continue;
    }
    if (b === "trunk") {
      fail('integration lists "trunk" — "trunk" is a role, never a branch name (CONVENTIONS.md §2)');
      continue;
    }
    if (out.includes(b)) { warn(`integration lists "${b}" twice`); continue; }
    out.push(b);
  }
  if (Array.isArray(branches)) {
    for (const b of out) {
      if (!branches.includes(b)) fail(`integration line "${b}" does not exist as a branch — a declared line nobody cut is the same failure as a release branch nothing consumes`);
    }
  } else if (out.length) {
    warn(`cannot list branches — integration line(s) ${out.join(", ")} unverified`);
  }
  return out;
}

// `releaseBranch:` — the declared external-deploy axis. Optional; absent is the normal case, and
// most Tier A repos deploy from `main` itself and need no extra name.
//
// It answers a different question from `integration:`, on the opposite side of the fence: which
// branch does an EXTERNAL GitOps poller fast-forward on release, in the single-trunk tag-gated
// shape (`trunk: main`, `deploy: tag`)? That branch is, by construction, an ancestor of trunk
// between releases — the release script fast-forwarded it to trunk's tip as of the last tag, and
// trunk has moved on since — which reads identically to a spent session branch to any check that
// reasons from ancestry alone. `colab doctor` is exactly that kind of check (tools/colab), and
// undeclared it prints a ready-to-paste delete command for a ref a live deploy pipeline is
// polling (#63). Declaring it here is what lets doctor tell the two apart.
//
// The validity rules mirror checkIntegration's, because both defend a declared name actually
// meaning something — but the axis itself is inverted: this field is scoped to touch nothing
// BUT production (a worktree may never be cut from it or ship into it), where integration's
// whole guarantee is to never touch production at all.
//   - not `trunk`: this field names a THIRD branch, distinct from trunk and from `main` — the
//     single-trunk tag-gated shape already treats `main` as the release artifact's landing spot.
//   - not `main`: same branch, same reasoning, stated for the same "fail closed on a malformed
//     descriptor" reason integration's check states it.
//   - not literally `trunk`: banned outright, same as everywhere (§2 — trunk is a role).
//   - it must EXIST: a declared branch nobody cut is the identical failure this field exists to
//     name — "a release branch nothing consumes" — just reached from the descriptor side instead
//     of doctor's ancestry side.
//
// Returns the validated branch name, or "" (never a list — a repo has at most one).
function checkReleaseBranch(cfg, trunk, branches, fail, warn, deploy) {
  if (!cfg || !("releaseBranch" in cfg)) return "";
  const raw = cfg.releaseBranch;
  if (raw === null) return ""; // `releaseBranch:` with nothing under it — same as absent
  if (Array.isArray(raw) || (typeof raw === "object" && raw !== null)) {
    fail(`releaseBranch must be a single branch name, found ${JSON.stringify(raw)} — a repo has at most one`);
    return "";
  }
  const b = String(raw).trim();
  if (!b) { fail("releaseBranch is set but empty"); return ""; }
  if (b === trunk) {
    fail(`releaseBranch names the trunk ("${b}") — it must name a DIFFERENT branch than trunk (the single-trunk tag-gated shape already lands day-to-day work on trunk itself)`);
    return "";
  }
  if (b === "main") {
    fail('releaseBranch is "main" — that is trunk itself in the single-trunk tag-gated shape this field targets; name the separate branch the external poller actually watches');
    return "";
  }
  if (b === "trunk") {
    fail('releaseBranch is "trunk" — "trunk" is a role, never a branch name (CONVENTIONS.md §2)');
    return "";
  }
  if (Array.isArray(branches)) {
    if (!branches.includes(b)) {
      fail(`releaseBranch "${b}" does not exist as a branch — a declared release branch nobody cut is the same failure as a release branch nothing consumes`);
      return "";
    }
  } else {
    warn(`cannot list branches — releaseBranch "${b}" unverified`);
  }
  // Advisory, not a failure: the field's only meaning is a tag fast-forwarding this branch, so a
  // repo declaring it under any other `deploy:` is very likely describing a shape that does not
  // exist yet, or that has already changed underneath the descriptor.
  if (deploy !== "tag") {
    warn(`releaseBranch "${b}" is declared but deploy is ${JSON.stringify(deploy)} — this field only means something for deploy: tag (an external poller fast-forwarding it on release)`);
  }
  return b;
}

// `CLAUDE.md` is the router (code-wrap A2), loaded in full into EVERY session before any
// work starts — together with every in-repo file it @-imports (#417: a thin-shell CLAUDE.md
// that imports AGENTS.md is measured as the whole loaded set, not as the shell alone). Issue #64: A2's rule was prose-only, and its own worst-case citation is
// framed in LINES — which is structurally blind to the failure that actually occurred. A
// repo audited clean at 197 lines carried 112,382 bytes because a single "pointer" row had
// grown into a hand-maintained paraphrase of the whole document it was meant to point at:
// 68,350 bytes, 60.8% of the file, 9.3x the next-largest row. Because CLAUDE.md sits in the
// cached prompt PREFIX, that cost is paid on every TURN of every session, not once per
// session — a byte ceiling on the whole file catches the aggregate, and a per-LINE ceiling
// catches the specific signature: one physical line ballooning while nothing else grows.
//
// Deliberately NOT scoped to markdown table rows: a repo that routes with a bullet list
// (`- docs/x.md — one line`) carries the identical risk if one bullet's line balloons, and
// scanning physical lines catches both shapes without assuming either.
//
// Both thresholds are WARN, not FAIL. The issue that proposed them offered the numbers "as
// a starting point rather than a recommendation", wanting calibration across adopting repos
// before anything here becomes a hard gate — the goal is a finding with the measured number
// ("state the condition"), not a build-breaking assertion of a still-uncalibrated one.
const CLAUDE_MD_MAX_BYTES = thresholdsLib.DEFAULTS["claude-md-kb"] * 1024; // 8 KB by default (#560, #800)
// The per-line multiple ("some small multiple of the [file's] median row", default 6) and its
// absolute floor (default 2048 bytes — below it, flagging on the multiple alone is noise: tiny
// medians make everything look huge) live in tools/lib/thresholds.js with the ceiling (#560).

// #117: the byte ceiling above was built to catch hand-written accretion, but it counts
// TOTAL file bytes — which also charges a repo for content it cannot shorten by the rule's
// own logic: a derived block (e.g. a generated table of contents a script rebuilds from
// another doc's headings) that a test elsewhere asserts matches byte-for-byte. That content
// grows by construction, one line per source fact, and editing it by hand to "fix" the
// advisory makes the repo's OWN gate red. A repo following the router rule perfectly still
// gets charged for adopting a pattern the handbook prefers.
//
// The fix: let a repo mark a span as derived, and gate the advisory on AUTHORED bytes
// (total minus every marked span) instead of total. Total is still reported — a file that
// is mostly derived is still fully loaded into every session, and that cost stays visible —
// but only authored bytes decide whether the finding fires. `id=` is required so a repo
// with more than one generated block (e.g. a TOC and a changelog) can have both.
const DERIVED_START_RE = /^<!--\s*colab:derived:start\s+id=(\S+)\s*-->\s*$/;
const DERIVED_END_RE = /^<!--\s*colab:derived:end\s*-->\s*$/;

/**
 * Splits `text` into `{ authoredLines, derivedBytes, malformed }`. `authoredLines` holds
 * every physical line (marker lines included, since they are structural annotations, not
 * prose) EXCEPT lines inside a well-formed derived span. `malformed` lists any marker
 * problem (unterminated start, stray end, nested start) — on malformed input we fail open:
 * the offending span and everything after its unmatched marker is treated as AUTHORED, so a
 * broken marker never hides real prose from the advisory it exists to inform.
 */
function splitDerivedSpans(text) {
  const lines = text.split(/\r?\n/);
  const authoredLines = [];
  const malformed = [];
  let openId = null;
  let spanLines = [];

  for (const line of lines) {
    if (openId === null) {
      const m = line.match(DERIVED_START_RE);
      if (m) {
        openId = m[1];
        spanLines = [line];
        continue;
      }
      if (DERIVED_END_RE.test(line)) {
        malformed.push(`a colab:derived:end with no matching start`);
        authoredLines.push(line); // stray end — keep it, it's just text at that point
        continue;
      }
      authoredLines.push(line);
    } else {
      if (DERIVED_START_RE.test(line)) {
        malformed.push(`nested colab:derived:start (id=${openId} was still open)`);
        // Fail open: treat the whole thing-so-far as authored and stop tracking a span.
        authoredLines.push(...spanLines, line);
        openId = null;
        spanLines = [];
        continue;
      }
      spanLines.push(line);
      if (DERIVED_END_RE.test(line)) {
        openId = null; // well-formed span closes; its lines are NOT authored
        spanLines = [];
      }
    }
  }

  if (openId !== null) {
    malformed.push(`colab:derived:start id=${openId} was never closed`);
    authoredLines.push(...spanLines); // fail open — count the unterminated span as authored
  }

  return { authoredLines, malformed };
}

// slugifyHeading + collectHeadingSlugs live in tools/lib/md-anchors.js (#632) — one slugifier,
// shared with scripts/check-rule-inventory.mjs, so an inventory `dest#anchor` and a doc link
// cannot disagree about what a heading's anchor is.

// Every `](target#fragment)` markdown link, repo-relative to the file that carries it.
// `target` is `""` for a same-file link (`[…](#slug)`); anything already resolved by the
// caller. Deliberately link-shaped ONLY — a bare `§N` in prose, or a bare `FILE.md#slug`
// mention with no `[...](...)` around it, is not a citation this check may touch (#158's
// whole scope boundary: the ~280 un-migrated `§N` citations must be invisible to this).
const ANCHOR_LINK_RE = /\]\(([^)#\s]*\.md)?#([^)\s]+)\)/g;

// Blanks out fenced code blocks and inline `code spans` before the link scan runs, so a
// doc that shows link syntax as a LITERAL EXAMPLE (this very file does, documenting this
// very check) is never mistaken for a real citation. Same fence-skip as
// collectHeadingSlugs, plus a same-line inline-span strip; not a full markdown parser,
// just enough to keep a documented example from tripping the thing it documents.
function stripCodeForLinkScan(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; out.push(""); continue; }
    out.push(inFence ? "" : line.replace(/`[^`\n]*`/g, ""));
  }
  return out.join("\n");
}

// Levenshtein edit distance, local and dependency-free (#187) — the check's suggestion
// list needs a real similarity measure to earn the word "nearest" in its message; plain
// two-row DP is all that's warranted at the scale of a heading slug, no need to optimise.
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1, // deletion
        curr[j - 1] + 1, // insertion
        prev[j - 1] + cost, // substitution
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function checkAnchorLinks(src, fail) {
  if (src.kind !== "local") return; // remote enumeration is O(files) gh API calls — skip, not warn (see markdownFiles())
  const files = src.markdownFiles();
  const headingCache = new Map(); // repo-relative path -> Set<slug> | null (null = unreadable)

  const slugsFor = (path) => {
    if (headingCache.has(path)) return headingCache.get(path);
    const text = src.readFile(path);
    const result = text === null ? null : collectHeadingSlugs(text);
    headingCache.set(path, result);
    return result;
  };

  for (const file of files) {
    const text = src.readFile(file);
    if (text === null) continue; // listed by git but unreadable — not this check's concern
    const dir = dirname(file);
    let m;
    ANCHOR_LINK_RE.lastIndex = 0;
    const scanText = stripCodeForLinkScan(text);
    while ((m = ANCHOR_LINK_RE.exec(scanText))) {
      const [, rawTarget, fragment] = m;
      const line = scanText.slice(0, m.index).split("\n").length;
      // An external target is not a repo-relative path, even though it ends in ".md".
      // The comment that stood here claimed ANCHOR_LINK_RE's `.md$` requirement already
      // excluded http(s) — it does not: `https://host/README.md#install` ends in ".md"
      // exactly as happily as a local file, so it was joined against the linking file's
      // directory and reported as missing, at `fail` severity, with a mangled path. The
      // false comment is why the gap survived review, so it is corrected rather than
      // merely supplemented (#184). Two shapes, because the second carries no scheme:
      // an absolute URL (`https:`, `mailto:`) and a protocol-relative one (`//host/…`).
      // Checked BEFORE the repo-absolute `/` branch below — `//host/x.md` starts with
      // "/" too, and would otherwise be sliced into the path `/host/x.md`.
      if (rawTarget && (/^[a-z][a-z0-9+.-]*:/i.test(rawTarget) || rawTarget.startsWith("//"))) continue;
      const targetPath = rawTarget ? (rawTarget.startsWith("/") ? rawTarget.slice(1) : join(dir, rawTarget)) : file;
      const normalized = targetPath.split("/").filter((p) => p !== ".").join("/");
      const slugs = slugsFor(normalized);
      if (slugs === null) {
        fail(`${file}:${line}: links to ${normalized}#${fragment}, but ${normalized} does not exist`);
        continue;
      }
      if (!slugs.has(fragment)) {
        // Ranked by edit distance to the unresolved fragment, ascending, so "nearest"
        // means what it says (#187 — it used to be the first five headings in document
        // order, unrelated to the broken fragment). Ties break on document order (the
        // Set's insertion order) so the message is deterministic — it is asserted in
        // tests, and a nondeterministic suggestion list would make the suite flaky.
        const near = [...slugs]
          .map((slug, index) => ({ slug, index, dist: levenshtein(fragment, slug) }))
          .sort((a, b) => a.dist - b.dist || a.index - b.index)
          .slice(0, 5)
          .map((entry) => entry.slug);
        fail(
          `${file}:${line}: anchor #${fragment} does not resolve in ${normalized} — ` +
          (near.length ? `nearest headings: ${near.join(", ")}` : "that file has no headings at all"),
        );
      }
    }
  }
}

function checkClaudeMdSize(src, warn, limits = thresholdsLib.DEFAULTS) {
  // #560: the three numbers below are the defaults; a repo may declare its own under `thresholds:`.
  const maxBytes = limits["claude-md-kb"] * 1024;
  const lineMultiple = limits["claude-md-line-multiple"];
  const lineFloor = limits["claude-md-line-floor-bytes"];
  // #417/#800: measure what is LOADED, not one file. The entry is CLAUDE.md where it exists, else
  // AGENTS.md — a repo whose only instruction file is AGENTS.md is still loaded in full every session,
  // so measuring only CLAUDE.md would leave it unmeasured. Where CLAUDE.md is a thin shell
  // (`@AGENTS.md` plus tool blocks), follow its in-repo `@`-imports recursively so a bloated
  // AGENTS.md cannot ride in behind the tiny shell on every turn. The loaded set is CLAUDE.md (else
  // AGENTS.md) plus every in-repo file it @-imports, recursively (tools/lib/instruction-file.js).
  const readable = (p) => { const t = src.readFile(p); return t !== null && t !== undefined; };
  const entry = readable("CLAUDE.md") ? "CLAUDE.md" : "AGENTS.md";
  const { files } = instructionFile.collectLoaded((p) => src.readFile(p), entry);
  if (!files.length) return; // neither an instruction file here — a separate concern (project.yml already covers "undescribed")

  let bytes = 0;
  let authoredBytes = 0;
  const perFile = [];
  for (const f of files) {
    const { authoredLines, malformed } = splitDerivedSpans(f.text); // markers pair within one file
    for (const problem of malformed) {
      warn(`${f.path} has a malformed colab:derived marker (${problem}) — treating the affected span as authored, not derived, until it's fixed`);
    }
    const fileAuthored = Buffer.byteLength(authoredLines.join("\n"), "utf8");
    bytes += Buffer.byteLength(f.text, "utf8");
    authoredBytes += fileAuthored;
    perFile.push({ path: f.path, authoredLines, authoredBytes: fileAuthored });
  }
  const derivedBytes = Math.max(0, bytes - authoredBytes);

  if (authoredBytes > maxBytes) {
    const totalNote = derivedBytes > 0
      ? ` (of ${bytes} bytes total; ${derivedBytes} bytes are marked colab:derived and excluded — #117)`
      : "";
    const subject = files.length === 1
      ? `${entry} is`
      : `${entry} plus its @-imports (${files.slice(1).map((f) => f.path).join(", ")}) is`;
    warn(
      `${subject} ${authoredBytes} bytes (~${(authoredBytes / 1024).toFixed(1)} KB)${totalNote} — over the ` +
      `${maxBytes / 1024} KB advisory ceiling (#64${maxBytes === CLAUDE_MD_MAX_BYTES ? "" : ", declared in thresholds.claude-md-kb"}). It is loaded in full into every session before ` +
      `any work starts; if the knowledge belongs in docs/, the ${files.length === 1 ? entry : "instruction-file"} change is a pointer, not a copy (code-wrap A2)`,
    );
  }

  // Median over non-empty PHYSICAL lines, derived spans excluded — a monster line is one
  // that never wrapped, so a line-count-based reader (like A2's own cited metric) never
  // sees it either. Excluding derived lines here too: a generated block can legitimately
  // contain a long row, and that is not the "pointer became a copy" signature this hunts.
  // Per FILE (#417): each file against its own median, so a fat imported file is blamed by name.
  for (const f of perFile) {
    const lens = f.authoredLines.filter((l) => l.length > 0).map((l) => Buffer.byteLength(l, "utf8")).sort((a, b) => a - b);
    if (lens.length < 2) continue; // no meaningful median from 0 or 1 lines
    const median = lens[Math.floor(lens.length / 2)];
    const worst = lens[lens.length - 1];
    if (median > 0 && worst > lineFloor && worst > median * lineMultiple) {
      const pct = ((worst / f.authoredBytes) * 100).toFixed(1);
      warn(
        `${f.path} has a single line of ${worst} bytes — ${(worst / median).toFixed(1)}x the file's median line ` +
        `(${median} bytes), ${pct}% of authored content (#64). That is the "pointer became a copy" signature: a ` +
        `router line should name where the depth lives, not reproduce it`,
      );
    }
  }
}

// #417: CLAUDE.md as a thin shell over AGENTS.md. Two silent failures that shape invites:
//
//   1. A tool-generated block (one framework's guidelines generator writes the same ~200-line
//      block into BOTH files) sits in CLAUDE.md and in AGENTS.md. Once CLAUDE.md imports
//      AGENTS.md that block is loaded twice into every session, and the generator re-adds it
//      after any hand cleanup — the fix is the generator's target config, not an edit.
//   2. The handbook's Conventions block is moved into AGENTS.md along with the prose. Its stamp
//      is then invisible to this audit's drift check, `colab update` and handbook-sync, which all
//      look for it in CLAUDE.md BY NAME — the repo silently reads as never adopted.
//
// Both WARN, never FAIL: neither stops anything working, they cost tokens or drift tracking.
// Byte-identical CLAUDE.md and AGENTS.md (a symlinked or copied pair) are ONE file here, or
// every symlinked repo would warn on a duplicate it does not have.
function checkInstructionFileBlocks(src, warn, { self = false } = {}) {
  const read = (p) => src.readFile(p);
  const loaded = instructionFile.collectLoaded(read, "CLAUDE.md").files;
  const claude = loaded.find((f) => f.path === "CLAUDE.md");
  const scan = loaded.map((f) => ({ path: f.path, text: f.text }));
  const agents = read("AGENTS.md");
  if (agents !== null && !scan.some((f) => f.path === "AGENTS.md")) scan.push({ path: "AGENTS.md", text: agents });
  if (scan.length < 2) return;
  if (claude && agents !== null && claude.text === agents) return; // one file under two names

  const loadedPaths = new Set(loaded.map((f) => f.path));
  for (const { id, paths } of instructionFile.duplicateToolBlocks(scan)) {
    const both = paths.join(" and ");
    if (paths.every((p) => loadedPaths.has(p))) {
      warn(
        `tool block "${id}" appears in both ${both}, and CLAUDE.md imports the other, so it is loaded twice into ` +
        `every session — configure the generator to write AGENTS.md only, then delete the CLAUDE.md copy (#417)`,
      );
    } else {
      warn(`tool block "${id}" appears in both ${both} — keep one copy, in AGENTS.md, and configure the generator to write only there (#417)`);
    }
  }

  // The handbook source carries no Conventions block by design (it is X, nothing to copy from),
  // so "the block moved out of CLAUDE.md" cannot be true of it — skip, like every stamp check.
  if (self) return;
  const hasBlock = (t) => !!(parseClaudeStamp(t) || looksLikeHandbookClaude(t));
  if (!(claude && hasBlock(claude.text))) {
    const elsewhere = scan.filter((f) => f.path !== "CLAUDE.md" && hasBlock(f.text)).map((f) => f.path);
    if (elsewhere.length) {
      warn(
        `the colab-handbook Conventions block is in ${elsewhere.join(", ")}, not CLAUDE.md — the audit, handbook-sync ` +
        `and \`colab update\` look for it in CLAUDE.md by name, so its stamp is invisible there; move it back into ` +
        `CLAUDE.md, next to the @AGENTS.md import (#417)`,
      );
    }
  }
}

// #419: the rule #417 documented, reported. CLAUDE.md holds only the `@AGENTS.md` import, blank
// lines and recognised tool blocks (the Conventions block, paired `BEGIN:`/`<name>:start` blocks);
// every line of repo prose belongs in AGENTS.md. Two findings, each named by a stable token at the
// start of its text so a reader can grep for it:
//
//   prose-in-claude-md — CLAUDE.md carries anything else; the line ranges are named. Covers both
//                        the legacy prose-only file and a thin shell with prose added next to the
//                        import.
//   no-agents-md       — the repo has a CLAUDE.md but no AGENTS.md, so its prose has nowhere to go.
//                        A repo with neither file is not this check's business (no instruction
//                        file at all is an adoption gap, reported elsewhere).
//
// WARN, and FAIL only under the ratchet (#588): existing repos migrate over time (handbook-sync's
// graft step moves the prose), so the finding fails only where `colab instruction-files` would —
// a LOCAL repo inside git, judged against merge-base(<base>, HEAD) with <base> = `--base`, else
// origin/<trunk>: some CLAUDE.md non-conforming in the working tree AND either a CLAUDE.md/AGENTS.md
// changed since the merge base, or every CLAUDE.md conformed there. Same code as the hook and the
// reusable workflow (tools/lib/instruction-gate.js), so the three cannot disagree. A remote source,
// or a local one with no base to compare against, keeps the warning: no ratchet, no failure.
function instructionRatchet(src, opts) {
  if (src.kind !== "local" || !src.root) return null;
  const base = opts.base || (opts.trunk ? `origin/${opts.trunk}` : null);
  if (!base) return null;
  const r = instructionGate.gate({ cwd: src.root, base, head: "worktree" });
  if (!r.ok) return opts.base ? { ok: false, error: r.error } : null; // an explicit base that cannot be read is said aloud
  return r;
}

//
// #602: a fork declaring `instruction-files: upstream` is not judged at all — neither the ratchet's
// failure nor the two warnings: its CLAUDE.md/AGENTS.md are the upstream's (CONVENTIONS.md §9, *A
// fork of an upstream*), and the --json `instructionFiles` field says why nothing was reported.
function checkInstructionFileShape(src, warn, fail = warn, opts = {}) {
  if (opts.upstreamOwned) return;
  const ratchet = instructionRatchet(src, opts);
  if (ratchet && !ratchet.ok) warn(`instruction-file ratchet not evaluated: ${ratchet.error} (#588)`);
  if (ratchet && ratchet.ok && ratchet.fail) {
    const why = ratchet.reason === "touched"
      ? "this change touches CLAUDE.md/AGENTS.md"
      : "every CLAUDE.md conformed at the merge base, so this regresses the repo";
    for (const f of ratchet.bad) {
      fail(`prose-in-claude-md: ${f.message} (CONVENTIONS.md §9 step 5; ratchet: ${why}; \`colab instruction-files --base <rev>\` reproduces it) (#588)`);
    }
  }
  const claude = src.readFile("CLAUDE.md");
  if (claude === null || claude === undefined) return;
  const agents = src.readFile("AGENTS.md");
  if (agents === null || agents === undefined) {
    warn(
      `no-agents-md: the repo has a CLAUDE.md but no AGENTS.md — repo prose belongs in AGENTS.md, with CLAUDE.md ` +
      `reduced to \`@AGENTS.md\` plus tool blocks (CONVENTIONS.md §9 step 5; handbook-sync's graft step does the move) (#419)`,
    );
  } else if (agents === claude) {
    return;
  }
  if (ratchet && ratchet.ok && ratchet.fail) return; // already reported above, as a failure
  const residue = instructionFile.shellResidue(claude);
  if (!residue.length) return;
  const shape = instructionFile.isThinShell(claude)
    ? "next to its @AGENTS.md import"
    : "and it has no @AGENTS.md import (a legacy prose-only file)";
  warn(
    `prose-in-claude-md: CLAUDE.md lines ${instructionFile.lineRanges(residue, claude)} carry repo prose ${shape} — move ` +
    `them to AGENTS.md and keep CLAUDE.md to the import, blank lines and tool blocks such as the Conventions ` +
    `block (CONVENTIONS.md §9 step 5; handbook-sync's graft step does the move) (#419)`,
  );
}

// `deploy: manual` promises that the hand-deploy procedure is written down and findable.
// An unwritten runbook is how "only one person can ship this" happens, so the field is
// required and the path is verified — but verification degrades by source:
//
//   local working tree  → authoritative. A declared path that is not on disk is a FAIL.
//   remote (gh API)     → best-effort. A miss can mean "file absent" OR "the API read
//                         failed" (private repo, token scope, rate limit, default branch
//                         differs). Those are indistinguishable from here, so a miss is an
//                         ADVISORY naming both possibilities. We would rather under-report
//                         than invent a violation — the same reason `branches === null`
//                         downgrades the trunk check to "unverified".
// `why` names the deploy shape that OWES the runbook, so the finding reads honestly whether the
// caller is `deploy: manual` (a human runs it) or `deploy: tag` deployed OUTSIDE CI (a GitOps
// poller runs it). Both share the same invariant: the deploy runs off no in-repo workflow, so the
// path to production must be WRITTEN DOWN or nobody but its author can ship it.
// ---- the instruction-files caller's trigger (#599) ---------------------------
// The logic lives in tools/lib/workflow-triggers.js beside the other trigger readers. WARN, never
// fail: the caller is a copy the repo owns, and handbook-sync's trigger graft is the fix.
function checkInstructionFilesCaller(src, workflows, trunk, warn) {
  for (const f of instructionFilesCallerFindings({ readFile: (p) => src.readFile(p), workflows, trunk })) warn(f.text);
}

// ---- CI gate drift (#721) ----------------------------------------------------
// The dedupe gate lives once, in the handbook's reusable workflow (.github/workflows/ci-light.yml).
// Two readings, both warn (drift, not customisation — the repo still owns its files):
//   1. a workflow carrying its own copy of the gate instead of calling ci-light.yml — static, always;
//   2. a guarded workflow whose last N trunk push runs never skipped although one landed a tree another
//      ref had already passed green — read from run history, so only where GitHub can be read.
// The handbook itself is the source: its ci.yml and ci-light.yml carry the gate by design, so the
// static reading is off here (self-audit); the history reading still runs.
// Reading 1 is a warn only once the handbook's latest release tag carries ci-light.yml: before that
// there is nothing to switch TO (a caller pins a tag), so it is a suggestion — the #607 posture for a
// CI copy — and it turns into drift by itself the day a release ships the workflow.
let reusableReleasedMemo;
function reusableReleased() {
  if (reusableReleasedMemo !== undefined) return reusableReleasedMemo;
  const hb = handbookInfo(HANDBOOK_ROOT);
  reusableReleasedMemo = false;
  if (hb.hasGit && !hb.untagged) {
    try {
      execFileSync("git", ["-C", HANDBOOK_ROOT, "cat-file", "-e", `${hb.version}:${gateDrift.REUSABLE_PATH}`], { stdio: "ignore" });
      reusableReleasedMemo = hb.version;
    } catch { reusableReleasedMemo = false; }
  }
  return reusableReleasedMemo;
}
function checkGateDrift(src, workflows, trunk, warn, { self = false, suggest = () => {} } = {}) {
  const { callers, copies } = gateDrift.copiedGates({ readFile: (p) => src.readFile(p), workflows });
  if (!self && copies.length) {
    const released = reusableReleased();
    for (const wf of copies) {
      if (released) warn(gateDrift.copiedGateText(wf));
      else suggest(`${wf}: ${gateDrift.copiedGateText(wf)} — a suggestion until a handbook release tag carries ${gateDrift.REUSABLE_PATH}`);
    }
  }
  if (!trunk || typeof src.ghApi !== "function") return;
  for (const wf of [...callers, ...copies]) {
    if (self && wf === "ci-light.yml") continue; // the callee: its runs are its callers'
    const q = (p) => src.ghApi(`actions/workflows/${encodeURIComponent(wf)}/${p}`);
    const trunkList = q(`runs?branch=${encodeURIComponent(trunk)}&event=push&status=completed&per_page=${gateDrift.RECENT_TRUNK_RUNS}`);
    if (!trunkList || !Array.isArray(trunkList.workflow_runs)) continue; // unreadable or offline — say nothing
    const greenList = q("runs?event=push&status=success&per_page=50"); // the guard's own window (#493)
    if (!greenList || !Array.isArray(greenList.workflow_runs)) continue;
    const tree = (r) => (r.head_commit && r.head_commit.tree_id) || null;
    const trunkRuns = trunkList.workflow_runs.slice(0, gateDrift.RECENT_TRUNK_RUNS).map((r) => {
      const j = src.ghApi(`actions/runs/${r.id}/jobs?per_page=100`);
      return { id: r.id, tree: tree(r), created: r.created_at, jobs: j && Array.isArray(j.jobs) ? j.jobs : null };
    });
    const greenRuns = greenList.workflow_runs.map((r) => ({ id: r.id, branch: r.head_branch, tree: tree(r), created: r.created_at }));
    const r = gateDrift.gateNeverSkips({ trunkRuns, greenRuns, trunk });
    if (r.verdict === "drift") warn(gateDrift.inertGateText(wf, r));
  }
}

// ---- a deploy trigger that fires on a pre-release tag (#332) ---------------
// The logic lives in tools/lib/workflow-triggers.js (#338) so `colab release cut` refuses on the
// same finding; this maps its severity onto the audit's fail/warn.
function checkPrereleaseTagTrigger(src, workflows, deploy, fail, warn) {
  for (const f of prereleaseTagTriggers({ readFile: (p) => src.readFile(p), workflows, deploy })) {
    (f.level === "fail" ? fail : warn)(f.text);
  }
}

// ---- the release workflow: colab release cut/finalize --auto (#425) -----------
// Recognises any workflow that runs `colab release cut --auto` or `release finalize --auto` —
// a copy of templates/release-auto.yml or a hand-written one, by what it RUNS, not by its name.
// Three advisories, each a way such a workflow silently does nothing or does too much:
//   1. the release rung leaves candidates off here, so every cut is a refusal;
//   2. it tags but publishes nothing itself while another workflow waits on the tag push — a tag
//      pushed with GITHUB_TOKEN never triggers another workflow, so no Release ever appears;
//   3. it commits or pushes something other than a tag — the release workflow reads and creates
//      tags, never commits. The one non-tag push it may make is a promotion, and only through
//      `colab promote --auto` (#440), whose gate is the descriptor — never a hand-written push.
// Warn, never fail: each is a judgement about a file the repo owns.
const RELEASE_AUTO_RUN = /\brelease\s+(cut|finalize)\s+--auto\b/;
function releaseAutoFindings({ readFile, workflows, cfg }) {
  const out = [];
  const effective = cfg ? releasePolicy.evaluateRelease(cfg).effective : null;
  for (const wf of workflows || []) {
    const text = readFile(`.github/workflows/${wf}`);
    if (!text || !RELEASE_AUTO_RUN.test(text)) continue;
    const runsCut = /\brelease\s+cut\s+--auto\b/.test(text);
    // #446: on deploy-tag-fast candidates are off by design — `cut --auto` tags the final itself.
    if (runsCut && effective && effective.candidates === "off" && effective.finalize !== "on-green-head") {
      out.push(`${wf} runs \`colab release cut --auto\`, but the release rung leaves candidates off on this descriptor (${effective.route === null ? "no route" : `route ${effective.route}`}) — every run refuses; remove the workflow, or change exposure/deploy/release: deliberately (CONVENTIONS.md §6)`);
    }
    const publishesHere = /\bgh\s+release\s+create\b/.test(text) || /action-gh-release/.test(text) || /uses:\s*\.\/\.github\/workflows\//.test(text);
    if (!publishesHere) {
      const waiting = workflows.filter((o) => o !== wf).filter((o) => {
        const t = readFile(`.github/workflows/${o}`);
        return t && workflowFiresOnTag(parseWorkflowOn(t), "v1.2.0");
      });
      if (waiting.length) {
        out.push(`${wf} creates release tags but publishes nothing in its own run, while ${waiting.join(", ")} fires on the tag push — a tag pushed with GITHUB_TOKEN triggers no other workflow, so that never runs; publish in the same run (templates/release-auto.yml) or call it via workflow_call`);
      }
    }
    const pushesNonTag = text.split("\n").some((l) => /\bgit\s+push\b/.test(l) && !/--tags|refs\/tags|\$TAG\b|\$\{TAG\}/.test(l));
    if (/\bgit\s+commit\b/.test(text) || pushesNonTag) {
      out.push(`${wf} runs \`colab release … --auto\` and also commits or pushes a non-tag ref — the release workflow reads and creates tags, never commits; move that step elsewhere`);
    }
  }
  return out;
}
function checkReleaseAuto(src, workflows, cfg, warn) {
  for (const text of releaseAutoFindings({ readFile: (p) => src.readFile(p), workflows, cfg })) warn(text);
}

// ---- route deploy-tag-fast: the final is deployed in the run that tags it (#446) ----------------
// A tag pushed with GITHUB_TOKEN starts no `push: tags` workflow, so on this route the workflow that
// runs `colab release cut --auto` must itself deploy what it tagged — templates/release-auto.yml's
// `deploy` job reads the cut step's `final` output. Fail, not warn: without it every final reaches
// the Release page and `stable` while production never moves, and nothing says so. Also fails the
// template's deploy step left unedited (it fails every run by design, but the audit says why first).
// What the audit cannot check is that the deploy really rolls back on a failed health check —
// release.rollback: auto is the operator's statement of that, which is why the grant is required.
const FAST_DEPLOY_CONSUMER = /outputs\.(final|deploy-tag)\b|\.final\s*\/\/|jq -r '\.final\b/;
const FAST_DEPLOY_UNEDITED = /the deploy step of release-auto\.yml was never edited/;
// The cutters and, of those, the ones that deploy the final the cut produced. Null when the effective
// route does not finalize on a green head (not the fast route). Shared by the findings below and by
// the deploy-presence rule (#454), which counts a deploying cutter as the in-repo deploy path.
function fastRouteCutters({ readFile, workflows, cfg }) {
  const effective = cfg ? releasePolicy.evaluateRelease(cfg).effective : null;
  if (!effective || effective.finalize !== "on-green-head") return null;
  const cutters = (workflows || []).filter((wf) => {
    const t = readFile(`.github/workflows/${wf}`);
    return t && /\brelease\s+cut\s+--auto\b/.test(t);
  });
  const deploying = cutters.filter((wf) => FAST_DEPLOY_CONSUMER.test(readFile(`.github/workflows/${wf}`)));
  return { cutters, deploying };
}
function fastRouteDeployFindings({ readFile, workflows, cfg }) {
  const found = fastRouteCutters({ readFile, workflows, cfg });
  if (!found) return [];
  const { cutters, deploying } = found;
  if (!cutters.length) {
    return ["route: deploy-tag-fast but no workflow runs `colab release cut --auto` — nothing tags or deploys a final; copy templates/release-auto.yml (CONVENTIONS.md §6, A final on every green head)"];
  }
  const out = [];
  if (!deploying.length) {
    out.push(`route: deploy-tag-fast, but ${cutters.join(", ")} runs \`colab release cut --auto\` and deploys nothing from its result — a tag pushed with GITHUB_TOKEN starts no \`push: tags\` run, so the final would never deploy; deploy in the same run (templates/release-auto.yml, job \`deploy\`)`);
  }
  for (const wf of deploying) {
    if (FAST_DEPLOY_UNEDITED.test(readFile(`.github/workflows/${wf}`))) {
      out.push(`route: deploy-tag-fast, but ${wf}'s deploy step is still the template's unedited placeholder — every final would be tagged and published but not deployed; replace it with your deploy (templates/release-auto.yml, DEPLOYING IN THIS RUN)`);
    }
  }
  return out;
}
function checkFastRouteDeploy(src, workflows, cfg, fail) {
  for (const text of fastRouteDeployFindings({ readFile: (p) => src.readFile(p), workflows, cfg })) fail(text);
}

// ---- a deploy-container copy needs a version to wait for (#452) ---------------------------------
// templates/deploy-container.yml is green only on a verified running version, read from
// release.health-url (or a HEALTH_URL the repo set in its own copy). A copy with neither fails every
// deploy at its first step — advisory, not a failure: the repo owns the file, and may have wired
// the URL in by hand.
function deployContainerFindings({ readFile, workflows, cfg }) {
  const effective = cfg ? releasePolicy.evaluateRelease(cfg).effective : null;
  if (effective && effective.healthUrl) return [];
  const out = [];
  for (const wf of workflows || []) {
    const text = readFile(`.github/workflows/${wf}`);
    if (!text) continue;
    const stamp = parseWorkflowStamp(text);
    const isCopy = (stamp && stamp.name === "deploy-container") || /deploy-container-run\.mjs/.test(text);
    if (!isCopy) continue;
    if (/^\s*HEALTH_URL:\s*["']?https:\/\//m.test(text)) continue;
    out.push(`${wf} deploys through deploy-container-run, but release.health-url is not declared — its verify step has no version to wait for, so every deploy fails; declare release.health-url (route deploy-tag or deploy-tag-fast)`);
  }
  return out;
}
function checkDeployContainer(src, workflows, cfg, warn) {
  for (const text of deployContainerFindings({ readFile: (p) => src.readFile(p), workflows, cfg })) warn(text);
}

// ---- a private repo never publishes to public npm (#432) ---------------------
// Visibility is read from the GitHub API, and only when the repo has an npm surface at all (so an
// npm-free repo costs no API call). Unreadable / no remote → reported as a warn, never passed.
//
// #442 rides on the same visibility read: a private repo whose workflows upload GitHub Release
// assets is installing from somewhere other than npx — advisory (warn), never a failure.
function checkPrivateNpm(src, workflows, fail, warn) {
  const reader = { readFile: (p) => src.readFile(p), listDir: (p) => src.listDir(p), workflows };
  const npmSurface = npmGuard.exposure(reader).problems.length > 0;
  const assetSurface = npmGuard.releaseAssetUploads(workflows, reader.readFile).length > 0;
  if (!npmSurface && !assetSurface) return;
  const meta = src.metadata ? src.metadata() : { status: "unreadable" };
  // #593: --offline reads no visibility by request; the run header already says so once, and a
  // "could not be read" advisory on every offline pass would mark every such repo non-clean.
  if (meta.status === "offline") return;
  let visibility = null;
  if (meta.status === "ok" && meta.data) {
    visibility = meta.data.visibility || (meta.data.private === true ? "private" : meta.data.private === false ? "public" : null);
  }
  const all = [
    ...(npmSurface ? npmGuard.findings({ ...reader, visibility }) : []),
    ...(assetSurface ? npmGuard.assetFindings({ ...reader, visibility }) : []),
  ];
  for (const f of all) (f.level === "fail" ? fail : warn)(f.text);
}

// ---- a declared distributed tool has an install route (#469) -------------------
// CONVENTIONS.md §6, Distribution. Runs only when project.yml declares `distribution: js|compiled`,
// so an undeclared repository costs no read and no API call. Visibility from the GitHub API, same
// derivation as checkPrivateNpm; unreadable → the module accepts either row's route. Advisory:
// a publish step in a reusable workflow outside this repository is invisible to it.
function checkInstallRoute(src, workflows, cfg, warn) {
  const distribution = cfg && "distribution" in cfg ? cfg.distribution : null;
  if (!installRoute.VALID_DISTRIBUTION.has(distribution)) return;
  const meta = src.metadata ? src.metadata() : { status: "unreadable" };
  let visibility = null;
  if (meta.status === "ok" && meta.data) {
    visibility = meta.data.visibility || (meta.data.private === true ? "private" : meta.data.private === false ? "public" : null);
  }
  const reader = { readFile: (p) => src.readFile(p), listDir: (p) => src.listDir(p), workflows };
  for (const f of installRoute.findings({ distribution, ...reader, visibility })) warn(f.text);
}

// ---- the release workflow runs on the repo's own runners when private (#453) -------------------
// A hosted job on a private repo is billed, and a billing refusal fails the release run at trunk's
// head — `colab ship` then reads trunk as red. Visibility from the GitHub API, read only when a
// release workflow exists; unreadable → nothing reported (advisory, never invented).
function checkReleaseRunner(src, workflows, warn) {
  const readFile = (p) => src.readFile(p);
  const hasRelease = (workflows || []).some((wf) => releaseRunner.RELEASE_AUTO_RUN.test(readFile(`.github/workflows/${wf}`) || ""));
  if (!hasRelease) return;
  const meta = src.metadata ? src.metadata() : { status: "unreadable" };
  let visibility = null;
  if (meta.status === "ok" && meta.data) {
    visibility = meta.data.visibility || (meta.data.private === true ? "private" : meta.data.private === false ? "public" : null);
  }
  for (const text of releaseRunner.findings({ readFile, workflows, visibility })) warn(text);
}

function checkRunbook(src, runbook, fail, warn, why = "deploy: manual") {
  if (runbook === null || runbook === "") {
    fail(`${why} requires runbook: — name the committed doc that describes how production is reached (e.g. docs/deploy.md), or nobody but you can ship`);
    return;
  }
  const path = String(runbook).trim().replace(/^\.\//, "");
  if (src.readFile(path) !== null) return;
  if (src.kind === "local") fail(`runbook "${runbook}" does not exist in the repo — ${why} points at a doc that is not there`);
  else warn(`runbook "${runbook}" not found via the API — either it is missing, or the read failed (permissions/branch); verify in a checkout`);
}

// The bug this catches (found in the wild in three of our Tier A repos): a repo moved
// its trunk (main -> dev) but its CI workflows' push triggers still named the OLD
// branches, so every merge to the real trunk ran ZERO CI — silently — while the B1
// gate ("check trunk CI is green") checked runs that could never exist.
//
// Deploy/release workflows are NOT CI gates: a deploy-*.yml firing on a push to main is a
// deploy trigger, not a check, so it must never be counted as "the trunk is gated". We
// exclude them by filename (deploy*/release*) and by trigger shape (a tags-only or
// workflow_dispatch-only workflow does no branch gating and is not CI-type). This exclusion
// is about what COUNTS AS CI here and says nothing about whether the setup is desirable —
// a `deploy: push-main` repo is separately a tier A finding above.
function checkTrunkCiGated(src, trunk, workflows, branches, fail, warn, { integration = [], exempt = INTEGRATION_BRANCHES } = {}) {
  if (!trunk || !workflows.length) return;

  const ci = []; // CI-type workflows: { wf, pushGate, prGate, refs }
  for (const wf of workflows) {
    if (/^(deploy|release)[-.]/.test(wf)) continue; // deploy/release by filename
    const on = parseWorkflowOn(src.readFile(`.github/workflows/${wf}`));
    if (!on.found) continue;

    // Effective push branch gate: an array of patterns | "all" | {ignore:[…]} | null.
    // Bare `push:` = every branch ("all"); `push:` with only tags = no branch push.
    let pushGate = null;
    if (on.events.has("push")) {
      if (on.pushBranches !== null) pushGate = on.pushBranches;
      else if (on.pushBranchesIgnore !== null) pushGate = { ignore: on.pushBranchesIgnore };
      else if (on.pushTags !== null) pushGate = null; // tags-only push
      else pushGate = "all";
    }
    const prGate = (on.events.has("pull_request") || on.events.has("pull_request_target"))
      ? (on.prBranches !== null ? on.prBranches : "all")
      : null;

    // Not CI-type if it does no branch-based triggering (tags-only + dispatch, etc.).
    if (pushGate === null && prGate === null) continue;

    // Positive branch references, for the stale-reference advisory (ignore lists and
    // glob patterns are not concrete "references" to a branch).
    const refs = [];
    for (const list of [on.pushBranches, on.prBranches]) {
      if (Array.isArray(list)) for (const b of list) if (b) refs.push(b);
    }
    ci.push({ wf, pushGate, prGate, refs });
  }

  // No CI at all here is a DIFFERENT concern (does this repo want CI?) — out of scope.
  // This check only catches CI that exists but points at the wrong branch.
  if (!ci.length) return;

  const pushGates = (g, branch) => {
    if (g === "all") return true;
    if (Array.isArray(g)) return g.some((p) => globMatch(p, branch));
    if (g && g.ignore) return !g.ignore.some((p) => globMatch(p, branch));
    return false;
  };
  const gatedBySomeWorkflow = (branch) => ci.some((c) => pushGates(c.pushGate, branch));

  if (!gatedBySomeWorkflow(trunk)) {
    const gates = ci.map((c) => {
      if (Array.isArray(c.pushGate)) return `${c.wf} gates: ${c.pushGate.join(", ")}`;
      if (c.pushGate === "all") return `${c.wf} gates: all branches`;
      return `${c.wf}: pull_request only`;
    });
    fail(`trunk "${trunk}" is not CI-gated — no workflow triggers on push to it (${gates.join("; ")})`);
  }

  // A declared integration line without its own push gate is an ADVISORY, never a failure. Work
  // merges into such a line the same way it merges into trunk, so ungated is a real gap — but a
  // line that is not yet CI-gated is a normal early state, and failing the repo for it would push
  // teams to declare the line nowhere (which is the state this field exists to end). Trunk's gate
  // is the one that must exist, because trunk is what reaches a release.
  for (const b of integration) {
    if (!gatedBySomeWorkflow(b)) {
      warn(`integration line "${b}" is not CI-gated — no workflow triggers on push to it, so merges into it run zero CI (advisory: an ungated line is a normal early state)`);
    }
  }

  // Stale-reference advisory: a workflow names a branch that does not exist. Standard
  // integration aliases (main/master/dev/trunk) and this repo's declared integration
  // lines are exempt — teams list them defensively; the anti-pattern is a
  // project-specific ghost like develop/workos.
  if (Array.isArray(branches)) {
    for (const c of ci) {
      const ghosts = [...new Set(c.refs)]
        .filter((b) => !/[*?[]/.test(b)) // glob patterns aren't concrete branches
        .filter((b) => !exempt.has(b))
        .filter((b) => !branches.includes(b));
      if (ghosts.length) warn(`${c.wf} triggers on nonexistent branch(es): ${ghosts.join(", ")}`);
    }
  }
}

function collectToolchain(src, cfg, workflows) {
  const findings = [];

  // --- declared -------------------------------------------------------------
  const declared = {
    node: cfg && "node" in cfg ? cfg.node : null,
    php: cfg && "php" in cfg ? cfg.php : null,
    python: cfg && "python" in cfg ? cfg.python : null,
  };

  // --- manifest -------------------------------------------------------------
  const manifest = {
    node: null, nodeRaw: null, nodeFrom: null,
    php: null, phpRaw: null, phpFrom: null,
    python: null, pythonRaw: null, pythonFrom: null,
  };

  const nvmrc = src.readFile(".nvmrc");
  if (nvmrc && nvmrc.trim()) {
    manifest.nodeRaw = nvmrc.split("\n").find((l) => l.trim() && !l.trim().startsWith("#"))?.trim() ?? null;
    manifest.node = normaliseVersion(manifest.nodeRaw);
    manifest.nodeFrom = ".nvmrc";
  }
  const pkgRaw = src.readFile("package.json");
  let pkg = null;
  if (pkgRaw) {
    try {
      pkg = JSON.parse(pkgRaw);
    } catch (e) {
      findings.push({ level: "fail", text: `package.json does not parse: ${e.message.split("\n")[0]}` });
    }
  }
  if (pkg && !manifest.node && pkg.engines?.node) {
    manifest.nodeRaw = pkg.engines.node;
    manifest.node = normaliseVersion(pkg.engines.node);
    manifest.nodeFrom = "engines.node";
  }

  const composerRaw = src.readFile("composer.json");
  let composer = null;
  if (composerRaw) {
    try {
      composer = JSON.parse(composerRaw);
    } catch (e) {
      findings.push({ level: "fail", text: `composer.json does not parse: ${e.message.split("\n")[0]}` });
    }
  }
  if (composer?.require?.php) {
    manifest.phpRaw = composer.require.php;
    manifest.php = normaliseVersion(composer.require.php);
    manifest.phpFrom = "composer.json require.php";
  }

  // Python. Precedence mirrors node's: the dedicated version file first (pyenv's
  // .python-version, which local tooling also reads), then the package manifest.
  //
  // requirements.txt is deliberately ABSENT from this list — it pins dependencies,
  // never the interpreter. A repo carrying only a requirements.txt has declared
  // nothing about which Python it runs on, and the undeclared-but-pinned advisory
  // below is exactly the right thing to say about it.
  const pyver = src.readFile(".python-version");
  if (pyver && pyver.trim()) {
    manifest.pythonRaw = pyver.split("\n").find((l) => l.trim() && !l.trim().startsWith("#"))?.trim() ?? null;
    manifest.python = normaliseVersion(manifest.pythonRaw);
    manifest.pythonFrom = ".python-version";
  }
  const pyproject = src.readFile("pyproject.toml");
  if (pyproject && !manifest.python) {
    // A line match, not a TOML parser: this tool is dependency-free by design, and
    // requires-python is a single top-level string in [project].
    const m = pyproject.match(/^\s*requires-python\s*=\s*["']([^"']+)["']/m);
    if (m) {
      manifest.pythonRaw = m[1];
      manifest.python = normaliseVersion(m[1]);
      manifest.pythonFrom = "pyproject.toml requires-python";
    }
  }

  // --- what the workflows actually pin -------------------------------------
  const pins = { node: [], php: [], python: [] };
  for (const wf of workflows) {
    const text = src.readFile(`.github/workflows/${wf}`);
    if (!text) continue;
    for (const [, v] of text.matchAll(/^\s*node-version:\s*["']?([^"'\s#]+)/gm)) {
      if (!v.includes("${{")) pins.node.push({ wf, v: normaliseVersion(v) });
    }
    for (const [, v] of text.matchAll(/^\s*php-version:\s*["']?([^"'\s#]+)/gm)) {
      if (!v.includes("${{")) pins.php.push({ wf, v: normaliseVersion(v) });
    }
    for (const [, v] of text.matchAll(/^\s*python-version:\s*["']?([^"'\s#]+)/gm)) {
      if (!v.includes("${{")) pins.python.push({ wf, v: normaliseVersion(v) });
    }
  }

  for (const eco of ["node", "php", "python"]) {
    const d = declared[eco] ? normaliseVersion(declared[eco]) : null;
    const m = manifest[eco];
    const rawConstraint = manifest[`${eco}Raw`];
    const from = manifest[`${eco}From`];

    // Descriptor vs manifest. If the manifest states a range, the descriptor's
    // concrete version must live inside it; otherwise compare them directly.
    if (d && m) {
      const agrees = isRange(rawConstraint) ? satisfiesConstraint(d, rawConstraint) : prefixAgree(d, m);
      if (!agrees) {
        findings.push({ level: "fail", text: `${eco}: project.yml=${d} but ${from}=${rawConstraint}` });
      }
    }

    // Declared truth vs what the workflows actually pin. project.yml wins as the
    // reference when present; otherwise the manifest is the reference.
    const truthLabel = d ? "project.yml" : from;
    const reference = d || m;
    const referenceIsRange = !d && isRange(rawConstraint);
    for (const p of pins[eco]) {
      if (!p.v || !reference) continue;
      const agrees = referenceIsRange ? satisfiesConstraint(p.v, rawConstraint) : prefixAgree(reference, p.v);
      if (!agrees) {
        const shown = referenceIsRange ? rawConstraint : normaliseVersion(reference);
        findings.push({ level: "fail", text: `${eco}: ${truthLabel}=${shown} but ${p.wf} pins ${p.v}` });
      }
    }

    // workflows disagreeing with EACH OTHER is the exact bug that started this:
    // ci.yml on Node 20, deploy-xserver.yml on Node 22.
    const pinned = pins[eco].filter((p) => p.v);
    const inconsistent = pinned.some((p) => !prefixAgree(p.v, pinned[0].v));
    if (inconsistent) {
      findings.push({
        level: "fail",
        text: `${eco}: workflows disagree — ${pins[eco].map((p) => `${p.wf}=${p.v}`).join(", ")}`,
      });
    }

    // Nothing declared anywhere, but CI pins something: the pin is the only source
    // of truth and nobody can see it without opening the YAML.
    if (!reference && pins[eco].length) {
      findings.push({
        level: "warn",
        text: `${eco}: undeclared — only pinned inside ${[...new Set(pins[eco].map((p) => p.wf))].join(", ")} (declare it in project.yml)`,
      });
    }
  }

  return { findings };
}

// -------------------------------------------------------------------- config load

function loadTargets(opts) {
  const targets = [];

  for (const p of opts.locals) {
    targets.push({ kind: "local", path: p, label: labelForPath(p) });
  }

  const entries = [];
  if (opts.slugs.length) {
    entries.push(...opts.slugs);
  } else if (!opts.locals.length) {
    const cfg = resolveConfig(opts);
    opts.resolvedConfig = cfg; // surfaced in the report header
    for (const line of readFileSync(cfg.path, "utf8").split(/\r?\n/)) {
      const s = line.replace(/#.*$/, "").trim();
      if (s) entries.push(s);
    }
  }

  for (const e of entries) {
    // A path if it looks like one or exists on disk; otherwise an owner/name slug.
    const looksPath = e.startsWith("/") || e.startsWith("~") || e.startsWith(".");
    const expanded = e.startsWith("~") ? join(process.env.HOME || "", e.slice(1)) : e;
    if (looksPath || existsSync(expanded)) {
      targets.push({ kind: "local", path: expanded, label: labelForPath(expanded) });
    } else if (/^[^/]+\/[^/]+$/.test(e)) {
      targets.push({ kind: "remote", slug: e, label: e });
    } else {
      targets.push({ kind: "local", path: expanded, label: e }); // will report "does not exist"
    }
  }
  return targets;
}

// Two path segments read better than one in a report: `company/project`.
function labelForPath(p) {
  const r = resolve(p.startsWith("~") ? join(process.env.HOME || "", p.slice(1)) : p);
  const parent = basename(dirname(r));
  return parent && parent !== "/" ? `${parent}/${basename(r)}` : basename(r);
}

// ------------------------------------------------------------------------- output

function report(results, opts, ctx) {
  if (opts.json) {
    console.log(JSON.stringify({
      generated: new Date().toISOString(),
      handbook: { version: ctx.handbook.version, untagged: ctx.handbook.untagged, root: ctx.handbook.root },
      configSource: opts.resolvedConfig?.source ?? (opts.locals.length || opts.slugs.length ? "ad-hoc (--local / positional)" : null),
      // Whether the metadata identity scan ran, stated on every run — a consumer must never
      // have to infer it from the absence of findings. The terms themselves are NEVER here.
      identity: ctx.identity
        ? { scanned: true, vocabulary: ctx.identity.path, source: ctx.identity.source, terms: ctx.identity.count }
        : { scanned: false, reason: "not requested (--identity)" },
      batchHistory: ctx.batchHistory ? { read: true } : { read: false, reason: "not requested (--batch-history)" },
      // #593: whether GitHub was read at all this run, and the cache it was read through.
      remote: ctx.offline
        ? { read: false, reason: "--offline" }
        : { read: true, cache: ctx.cache.dir, persistent: !!ctx.cache.dir, ttlSeconds: ctx.cache.ttlSeconds, fresh: ctx.cache.fresh },
      results,
    }, null, 2));
    return;
  }

  // Header: which repo list + handbook version, so a scheduled run is self-documenting.
  if (opts.resolvedConfig) console.log(`repo list: ${opts.resolvedConfig.source}`);
  console.log(`handbook:  ${ctx.handbook.version}${ctx.handbook.untagged ? " (untagged — stamp checks inactive)" : ""}`);
  // Whether repository METADATA was scanned, said out loud on every run. A per-repo advisory
  // would be the alternative, and on a fleet where most repos have no vocabulary configured
  // it would mark every one of them non-clean — training the reader to ignore the report,
  // which is a worse failure than the silence it fixes. Once per run, always, is the honest
  // middle: no run can be mistaken for having checked something it did not.
  console.log(ctx.identity
    ? `identity:  ${ctx.identity.count} term(s) from ${ctx.identity.path} (${ctx.identity.source}) — public repository metadata scanned`
    : "identity:  repository metadata NOT scanned (pass --identity)");
  // #556: same once-per-run statement for batch history — a per-repo line on every offline run
  // would make every row non-clean for a read nobody asked for.
  console.log(ctx.batchHistory
    ? "batch:     batch landing history read per local repo (colab batch-stats); advisories only against declared thresholds"
    : "batch:     batch landing history NOT read (pass --batch-history)");
  // #593: same once-per-run statement for the remote reads.
  console.log(ctx.offline
    ? "remote:    GitHub NOT read (--offline) — labels, visibility and grants unchecked; remote-only entries skipped"
    : `remote:    GitHub read through ${ctx.cache.dir ? `the cache at ${ctx.cache.dir}` : "an in-memory cache (no colab home to persist it)"}, TTL ${ctx.cache.ttlSeconds}s${ctx.cache.fresh ? ", --fresh" : ""}`);
  console.log("");

  const shown = opts.quiet ? results.filter((r) => !r.clean) : results;
  const width = Math.max(0, ...shown.map((r) => r.repo.length));
  const tierW = 6;

  for (const r of shown) {
    const tier = r.tier ? `tier ${r.tier}` : "tier ?";
    const head = `${r.repo.padEnd(width)}  ${tier.padEnd(tierW)}`;
    const cont = "".padEnd(width + 2 + tierW + 2); // continuation indent

    const lines = [];
    // The handbook's own row says WHY it carries no stamp findings. Without this it
    // would read as clean-by-luck, which is indistinguishable from a check that
    // quietly stopped working.
    if (r.skipped === "offline") lines.push("– skipped (--offline: a remote-only entry has nothing local to check)");
    else if (r.self) lines.push("⌂ handbook source — every rule applies except its own stamps (it has nothing to copy from)");
    else if (r.adoption === "local") lines.push(`⌂ adopted locally, not committed — descriptor hidden by .git/info/exclude; a repo the fleet does not own (CONVENTIONS.md §9)${r.clean ? " ✓" : ""}`);
    else if (r.clean) lines.push("✓");
    r.findings.forEach((f) => lines.push(`${f.level === "fail" ? "⚠" : "·"} ${f.text}`));
    // #607: CI-template drift — information, not a finding, so it never changes clean/ok.
    (r.suggestions || []).forEach((s) => lines.push(`▸ ${s}`));
    // #556: the measured picture — information, not a finding, so it never changes clean/ok.
    if (r.batchHistory?.status === "read") {
      r.batchHistory.picture.forEach((l) => lines.push(`▸ ${l}`));
      if (!r.batchHistory.declared.length) lines.push("▸ no batch-* thresholds declared — shown, not judged");
      r.batchHistory.unjudged.forEach((u) => lines.push(`▸ thresholds.${u.key} not judged: ${u.why}`));
    } else if (r.batchHistory?.status === "not-applicable") lines.push(`▸ batch history: ${r.batchHistory.reason}`);

    // Repeat the name on every line so the output stays greppable.
    lines.forEach((l, i) => console.log(`${i === 0 ? head : cont}  ${l}`));
  }

  const failed = results.filter((r) => !r.ok).length;
  const warned = results.filter((r) => r.ok && !r.clean).length;
  const skipped = results.filter((r) => r.skipped).length;
  console.log("");
  console.log(`${results.length} repo(s): ${results.length - failed - warned - skipped} clean, ${warned} with advisories, ${failed} with problems${skipped ? `, ${skipped} skipped` : ""}.`);
}

/**
 * Resolve + load the identity vocabulary for a --identity run, or exit 2.
 *
 * EVERY failure here is a usage error, never a degraded run: the operator asked for a scan
 * that has one input, and there is no honest way to perform it without that input. A missing
 * file, an unreadable one and a malformed one all end the run before a single repo is audited
 * — because the alternative is a sweep that prints "N clean" over a check that never ran,
 * which is the exact outcome this part of #228 exists to make impossible.
 *
 * `git config colab.identityVocabulary` is deliberately NOT consulted: it is a per-repo
 * setting and this tool sweeps many repos at once, so there is no single repo whose config
 * could answer for the run. The hook (which has exactly one repo) does read it.
 */
function loadIdentityVocabulary() {
  const resolved = identity.resolveVocabularyPath({ env: process.env });
  const loaded = identity.loadVocabulary(resolved.path);
  if (!loaded) {
    die(`--identity: no vocabulary at ${resolved.path} (${resolved.source}).\n`
      + "  It is supplied by path and kept outside every repo — start from the handbook's\n"
      + "  templates/identity-vocabulary.example, or set COLAB_IDENTITY_VOCAB.");
  }
  if (loaded.problems.length) {
    die(`--identity: the vocabulary at ${resolved.path} is unusable:\n`
      + loaded.problems.map((p) => `  ${p.message}`).join("\n"));
  }
  if (!loaded.terms.length) {
    die(`--identity: the vocabulary at ${resolved.path} has no terms — an empty list is not a scan.`);
  }
  return { path: resolved.path, source: resolved.source, terms: loaded.terms, count: loaded.terms.length };
}

// The usage block is this file's own leading comment, rendered on demand.
function helpText() {
  return readFileSync(fileURLToPath(import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("//"))
    .map((l) => l.replace(/^\/\/ ?/, ""))
    .join("\n");
}

// Returns the exit code rather than taking it — see the note in main.
function runAudit(opts) {
  const targets = loadTargets(opts);
  if (!targets.length) die("nothing to audit — add entries to the repo list or pass --local <path>");

  if (opts.offline) {
    // Each of these is a read of the network the operator asked for; an offline run that quietly
    // skipped it would report clean over a check that never ran.
    if (opts.identity) die("--offline and --identity conflict: the identity scan reads repository metadata from GitHub");
    if (opts.batchHistory) die("--offline and --batch-history conflict: batch history reads CI runs from GitHub");
    if (opts.fresh) die("--offline and --fresh conflict: --fresh asks GitHub, --offline never does");
  }
  const ttlSeconds = auditCache.resolveTtlSeconds(opts.cacheTtl);
  if (ttlSeconds === null) die(`--cache-ttl / COLAB_AUDIT_CACHE_TTL must be a whole number of seconds (got "${opts.cacheTtl ?? process.env.COLAB_AUDIT_CACHE_TTL}")`);
  remoteCache = auditCache.create({
    dir: auditCache.resolveDir(process.env, COLAB_HOME), ttlSeconds, fresh: opts.fresh, offline: opts.offline,
  });

  const ctx = { handbook: handbookInfo(HANDBOOK_ROOT), templateNames: templateNames(HANDBOOK_ROOT) };
  ctx.offline = !!opts.offline;
  ctx.cache = { dir: remoteCache.dir, ttlSeconds, fresh: !!opts.fresh };
  ctx.identity = opts.identity ? loadIdentityVocabulary() : null;
  ctx.batchHistory = !!opts.batchHistory;
  ctx.base = opts.base || null;

  const results = [];
  for (const t of targets) {
    if (ctx.offline && t.kind !== "local") {
      // A slug target has nothing local to check: every fact about it is a GitHub read.
      results.push({ repo: t.label, kind: t.kind, tier: null, ok: true, clean: true, skipped: "offline", remote: { mode: "offline" }, findings: [] });
      continue;
    }
    try {
      results.push(auditRepo(t, ctx));
    } catch (err) {
      // Degrade gracefully: one broken repo must never take the whole sweep down.
      results.push({
        repo: t.label,
        kind: t.kind,
        tier: null,
        ok: false,
        clean: false,
        findings: [{ level: "fail", text: `audit crashed: ${err.message.split("\n")[0]}` }],
      });
    }
  }

  report(results, opts, ctx);
  return results.every((r) => r.ok) ? 0 : 1;
}

// --------------------------------------------------------------------------- main

/*
 * Both branches below SET process.exitCode and let Node exit on its own once stdout
 * has drained. process.exit() would not wait: writes to a pipe are asynchronous, so
 * exiting straight after console.log() discards whatever is still buffered, handing
 * the reader a truncated payload *with a success-looking exit code*. Nothing in the
 * contract signals the failure, so a consumer parses garbage or silently sees less.
 *
 * Two things made this expensive to diagnose, both worth remembering:
 *   - `| wc -c` does NOT reproduce it. A shell consumer drains greedily and wins the
 *     race, reporting the full byte count. Only a reader that buffers stdout
 *     (execFile/spawn — i.e. every tool that consumes --json) sees the cut.
 *   - The threshold is the platform's pipe buffer: ~8 KB on macOS, 64 KB on Linux.
 *     So it surfaces per-machine, and only once the report grows past it. Findings
 *     inflate the payload faster than repo count does.
 *
 * The exit-code contract is unchanged: 0 clean, 1 findings, 2 usage error.
 * (Block-comment syntax deliberately: helpText scrapes line comments, and this note
 * is for maintainers, not users.)
 */

const opts = parseArgs(process.argv.slice(2));

if (opts.help) {
  console.log(helpText());
  process.exitCode = 0;
} else {
  process.exitCode = runAudit(opts);
}
