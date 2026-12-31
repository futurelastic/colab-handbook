'use strict';
/**
 * #848 — which remote branches are FINISHED, and may be deleted by `colab branches prune`.
 *
 * Pure: facts in, one verdict per branch out. No git, no forge, no clock of its own. The IO half is
 * `branch-prune-io.js`, the forge reads are `branch-prune-forge.js`; the dry run and the re-read just
 * before a delete run these same functions, so there is one rule and not two.
 *
 * The direction of every doubt is KEEP. A branch is deleted only by reaching the one `delete` at the
 * bottom of `classify`, past a positive answer on every question above it. A fact that was not read,
 * was read partly, or was not in the answer is its own reason to keep — never "no".
 *
 * Verdicts:
 *   delete — finished: shipped the repo's wait ago or more, nobody holds it, the default branch has its
 *            work;
 *   review — kept, and listed for a person (open or reopened issue, closed without shipping, or the
 *            default branch does not prove the last commits landed);
 *   keep   — kept, with the reason.
 */

const branchName = require('./branch-name.js');

/** The wait of a repo that states none (#855). */
const DEFAULT_DAYS = 14;
/** The one limit on a stated wait, for the flag and the key alike. */
const MIN_DAYS = 1;
const DAY_MS = 86_400_000;
/** GraphQL `Int` is 32-bit; a larger number in one branch name would fail the whole issue query. */
const MAX_ISSUE_NUMBER = 2147483647;
/** Kept by prefix, whatever their trailing digits say. */
const KEPT_PREFIXES = ['release/', 'ship-batch/', 'claim/', ...branchName.BOT_BRANCH_PREFIXES];
/** Kept by exact name in every repo; the descriptor's own lines are added by the caller. */
const KEPT_NAMES = ['main', 'production'];

/** `--days` → an integer of at least MIN_DAYS, or null when the flag was not given. THROWS on anything else. */
function parseDays(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!/^\d{1,6}$/.test(s) || Number(s) < MIN_DAYS) {
    throw new Error(`--days must be a whole number of at least ${MIN_DAYS} (got "${value}") — pass e.g. --days ${DEFAULT_DAYS}, or leave the flag off`);
  }
  return Number(s);
}

/**
 * Any spelling of the key, anywhere on a line, so a near miss is named and never read as "not set":
 * `branches.prune-after:`, a flow map under another key, `branches_prune_after:`, `prune-after-days:`.
 */
const PRUNE_KEY = /prune[-_ ]?after[\w-]*["']?\s*:/i;
/**
 * #858: the same attempt written without a colon. Only where a key stands — the start of a line, with
 * an optional `branches` prefix — and only when what follows looks like a setting (`=`, a number, or
 * nothing), so prose that mentions pruning stays "not set".
 */
const PRUNE_NO_COLON = /^\s*(?:-\s+)?["']?(?:branch(?:es)?[-_./\s]?)?(?:prune[-_ ]?after[\w-]*["']?\s*=|prune[-_]?after[\w-]*["']?(?:\s+["']?-?\d|$))/i;

/**
 * `branches: prune-after: <N>d` from the text of one project.yml (#855) → `{ days, problem }`.
 * Not set (no file, or no such key) is `{ days: null, problem: null }`. Anything that looks like an
 * attempt to set it and cannot be read is a `problem`, never "not set": the lenient YAML reader skips
 * what it does not know, so the block is read line by line here.
 */
function readPruneAfter(text) {
  const bad = (line, why) => ({ days: null, problem: `line ${line}: ${why}` });
  const lines = String(text === null || text === undefined ? '' : text).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  let days = null;
  let stated = false; // a `branches:` key was seen
  let inBlock = false;
  let children = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/(^|\s)#.*$/, '$1').replace(/\s+$/, '');
    if (!line) continue;
    const at = i + 1;
    if (inBlock && /^\s/.test(line)) {
      const m = line.match(/^\s+([^:]+?)\s*:\s*(.*)$/);
      if (!m || m[1] !== 'prune-after') return bad(at, `branches: takes one key, "prune-after: <N>d" (got "${line.trim()}")`);
      if (children++) return bad(at, 'branches.prune-after is stated twice');
      const value = m[2].replace(/^(["'])(.*)\1$/, '$2');
      const d = /^(\d{1,6})d$/.exec(value);
      if (!d || Number(d[1]) < MIN_DAYS) {
        return bad(at, `branches.prune-after is "${value}", expected a whole number of days of at least ${MIN_DAYS}, written <N>d (e.g. 3d)`);
      }
      days = Number(d[1]);
      continue;
    }
    // a value on the `branches:` line itself keeps its own message, below
    const listed = inBlock && /^-(\s|$)/.test(line); // has its own message, below
    if (!listed && (PRUNE_KEY.test(line) || PRUNE_NO_COLON.test(line)) && !/^["']?branches["']?\s*:/.test(line)) {
      return bad(at, 'prune-after is read only as an indented key under "branches:", written "prune-after: <N>d"');
    }
    if (/^\s/.test(line)) continue;
    if (listed) return bad(at, 'branches: is a map, not a list');
    inBlock = false;
    const head = line.match(/^["']?branches["']?\s*:\s*(.*)$/);
    if (!head) continue;
    if (stated) return bad(at, 'branches: is stated twice');
    stated = true;
    if (!head[1]) inBlock = true;
    else if (!/^(null|~)$/.test(head[1])) return bad(at, `branches: takes an indented "prune-after: <N>d" under it (got "${head[1]}")`);
  }
  return { days, problem: null };
}

/** Which wait a run uses and where it came from: the flag, else the key, else the default. */
function resolveWait(flagDays, keyDays, defaultBranch) {
  if (flagDays !== null) return { days: flagDays, source: '--days' };
  if (keyDays !== null) return { days: keyDays, source: `branches.prune-after on ${defaultBranch}` };
  return { days: DEFAULT_DAYS, source: `the default: ${defaultBranch} states no branches.prune-after` };
}

/**
 * The keep file: one branch name per line, blank lines ignored. A name may be written as git prints it
 * — `refs/heads/<b>`, `<remote>/<b>`, `remotes/<remote>/<b>`, `refs/remotes/<remote>/<b>` — and each
 * spelling is kept as well as the bare one, so a list copied out of another machine protects what it
 * names. `→ { names: Set, entries: [{ line, text, forms }] }`; `entries` lets the caller name the
 * lines that match no branch.
 * THROWS on an empty file (a list that failed to be collected reads exactly like one), on a line that
 * cannot be a branch name, and on a ref this cannot turn into a branch of this remote — accepted, it
 * would protect nothing.
 */
function parseKeepFile(text, remote = 'origin') {
  const names = new Set();
  const entries = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/[\x00-\x20~^:?*[\\]|\.\.|@\{|^-|^\/|\/$|\.$/.test(line)) {
      throw new Error(`line ${i + 1} is not a branch name: ${JSON.stringify(line)}`);
    }
    const forms = [line];
    const prefix = ['refs/heads/', `refs/remotes/${remote}/`, `remotes/${remote}/`, `${remote}/`, 'heads/'].find((p) => line.startsWith(p));
    if (prefix) forms.push(line.slice(prefix.length));
    else if (/^(refs|remotes)\//.test(line)) {
      throw new Error(`line ${i + 1} is not a branch of ${remote}: ${JSON.stringify(line)} — write the branch name, e.g. feat/thing-12`);
    }
    for (const f of forms) names.add(f);
    entries.push({ line: i + 1, text: line, forms });
  }
  if (!names.size) throw new Error('the file names no branch');
  return { names, entries };
}

/**
 * `git ls-remote --symref <remote> HEAD 'refs/heads/*' 'refs/claims/*'` →
 * `{ defaultBranch, heads: Map name → full sha, claimRefs: [name], claimLocks: Set issue }`.
 * `heads` holds EVERY branch, the claim locks included: the backup covers them too.
 */
function parseLsRemote(stdout) {
  const out = { defaultBranch: null, heads: new Map(), claimRefs: [], claimLocks: new Set() };
  for (const line of String(stdout || '').split('\n')) {
    const sym = line.match(/^ref: refs\/heads\/([^\t]+)\tHEAD$/);
    if (sym) { out.defaultBranch = sym[1]; continue; }
    const m = line.match(/^([0-9a-f]{40,64})\trefs\/(heads|claims)\/([^\t]+)$/);
    if (!m) continue;
    const [, sha, space, name] = m;
    if (space === 'claims') { out.claimRefs.push(name); continue; }
    out.heads.set(name, sha);
    const lock = name.match(/^claim\/(\d+)$/);
    if (lock) out.claimLocks.add(Number(lock[1]));
  }
  return out;
}

/**
 * `git log --format=%ct%x00%B%x1e <default>` → Map issue number → committer time (seconds) of the
 * NEWEST commit whose message references it. Same boundary as spent-carriers `referencesIssue`:
 * `#84` is not `#848`, and `owner/repo#5` is another repo's number.
 */
function namingIndex(stdout) {
  const index = new Map();
  for (const entry of String(stdout || '').split('\x1e')) {
    const nul = entry.indexOf('\x00');
    if (nul < 0) continue;
    const time = Number(entry.slice(0, nul).trim());
    if (!Number.isInteger(time)) continue;
    for (const m of entry.slice(nul + 1).matchAll(/(?<![0-9A-Za-z_&])#(\d+)/g)) {
      const n = Number(m[1]);
      if (!index.has(n) || index.get(n) < time) index.set(n, time);
    }
  }
  return index;
}

/**
 * The key a held branch is stored and looked up by: without letter case. A disk that ignores case
 * lets a worktree be switched to `feat/A-1` when the branch is `feat/a-1`, and git reports the typed
 * name (#851). Where the disk keeps both apart, one holder keeps both.
 */
const heldKey = (branch) => branch.toLowerCase();

const keep = (code, why) => ({ verdict: 'keep', code, why });
const review = (code, why) => ({ verdict: 'review', code, why });

/**
 * The part of the verdict that needs no forge: the names that are always kept, the keep file, a name
 * with no issue number, and whoever holds the branch or its issue. Returns null when the branch is
 * still a candidate — only those numbers are asked of the forge.
 */
function localVerdict(name, facts) {
  if (name === facts.defaultBranch) return keep('default-branch', 'the default branch');
  if (!facts.protectedNames) return keep('descriptor-unread', 'the protected branch names were not read');
  if (facts.protectedNames.has(name)) return keep('always-kept', facts.protectedNames.get(name));
  if (KEPT_NAMES.includes(name)) return keep('always-kept', `\`${name}\` is always kept`);
  const prefix = KEPT_PREFIXES.find((p) => name.startsWith(p));
  if (prefix) return keep('always-kept', `\`${prefix}*\` is always kept`);
  if (facts.keepNames && facts.keepNames.has(name)) return keep('keep-file', 'named in the keep file');

  const nums = branchName.branchIssueNumbers(name);
  if (!nums.length) return keep('no-issue', 'no issue number at the end of the name');
  const huge = nums.find((n) => n > MAX_ISSUE_NUMBER);
  if (huge !== undefined) return keep('number-missing', `#${huge} is not an issue number`);

  const h = facts.holders;
  if (!h) return keep('holders-unread', 'claims and worktrees were not read');
  const held = h.worktreeBranches.get(heldKey(name));
  if (held !== undefined) return keep('worktree', `checked out or recorded as a worktree on this machine (${held})`);
  if (h.detachedShas.has(facts.heads.get(name))) return keep('worktree', 'a detached worktree on this machine is at its tip');
  for (const n of nums) {
    if (facts.claimLocks.has(n)) return keep('claimed', `claim lock refs/heads/claim/${n} on the remote`);
    if (h.localClaims.has(n)) return keep('claimed', `#${n} is claimed on this machine`);
  }
  const ref = facts.claimRefs.find((r) => r === name || branchName.branchIssueNumbers(r).some((n) => nums.includes(n)));
  if (ref) return keep('claimed', `claim ref refs/claims/${ref} on the remote`);
  return null;
}

/**
 * The whole verdict for one remote branch.
 *
 * facts: {
 *   defaultBranch, heads: Map name → sha, claimLocks: Set, claimRefs: [name],
 *   protectedNames: Map name → why, keepNames: Set | null,
 *   holders: { worktreeBranches: Map heldKey(name) → where, detachedShas: Set, localClaims: Set },
 *   issues: { ok, code?, why?, map: Map n → { kind: 'issue'|'pr'|'missing', state, stateReason, closedAt, labels, labelsComplete } },
 *   prs: { ok, why?, heads: Set, bases: Set },
 *   protection: { ok, why?, names: Set },
 *   naming: Map n → seconds | null,
 *   git: (name) => { ancestor: true|false|null, newest: seconds|null, landed: () => boolean },
 * }
 */
function classify(name, facts, { now, days }) {
  const local = localVerdict(name, facts);
  if (local) return local;
  const nums = branchName.branchIssueNumbers(name);

  const issues = facts.issues;
  if (!issues || !issues.ok) return keep((issues && issues.code) || 'issues-unread', (issues && issues.why) || 'the issues were not read');
  const closed = new Map();
  for (const n of nums) {
    const i = issues.map.get(n);
    if (!i) return keep('number-unanswered', `the forge's answer does not include #${n}`);
    if (i.kind === 'missing') return keep('number-missing', `#${n} does not exist on the forge`);
    if (i.kind === 'pr') return keep('number-is-pr', `#${n} is a pull request, not an issue`);
    if (i.kind !== 'issue') return keep('number-unanswered', `the forge's answer for #${n} is not readable`);
    if (!Array.isArray(i.labels) || i.labelsComplete !== true) return keep('labels-unread', `the labels of #${n} were not read whole`);
    if (i.labels.includes('in-progress')) return keep('claimed', `#${n} carries the in-progress label`);
    if (i.state === 'OPEN') {
      return i.stateReason === 'REOPENED' ? review('reopened', `#${n} was reopened`) : review('open-issue', `#${n} is open`);
    }
    if (i.state !== 'CLOSED') return keep('state-unknown', `the state of #${n} is not known`);
    if (!i.stateReason) return keep('no-close-reason', `#${n} records no close reason`);
    if (i.stateReason !== 'COMPLETED') return review('not-shipped', `#${n} was closed as ${i.stateReason}, not completed`);
    const at = Date.parse(i.closedAt || '');
    if (!Number.isFinite(at) || at > now) return keep('closed-at-unknown', `when #${n} closed is not known`);
    closed.set(n, at);
  }

  const prs = facts.prs;
  if (!prs || !prs.ok) return keep('prs-unread', (prs && prs.why) || 'the open pull requests were not read');
  if (prs.heads.has(name)) return keep('open-pr', 'an open pull request comes from this branch');
  if (prs.bases.has(name)) return keep('open-pr', 'an open pull request goes into this branch');

  const protection = facts.protection;
  if (!protection || !protection.ok) return keep('protection-unread', (protection && protection.why) || 'the protected branches were not read');
  if (protection.names.has(name)) return keep('protected', 'the forge marks it protected');

  const lastClosed = Math.max(...closed.values());
  if (now - lastClosed < days * DAY_MS) {
    return keep('too-young', `shipped ${Math.floor((now - lastClosed) / DAY_MS)} day(s) ago, under ${days}`);
  }

  const g = facts.git ? facts.git(name) : null;
  if (!g || (g.ancestor !== true && g.ancestor !== false)) return keep('git-unread', 'git could not compare it with the default branch');
  if (g.ancestor === true) return { verdict: 'delete', code: 'merged', why: 'every commit is on the default branch' };

  if (!facts.naming) return keep('git-unread', 'the default branch history was not read');
  let cutoff = Infinity; // seconds: the earliest moment any of its issues is known to have shipped
  for (const n of nums) {
    const named = facts.naming.get(n);
    if (named === undefined) return review('unclear', `it has commits of its own, and no commit on ${facts.defaultBranch} names #${n}`);
    // `closedAt` as well as the naming commit: a later "follow-up to #N" must not move the cutoff
    // past work that never shipped.
    cutoff = Math.min(cutoff, named, Math.floor(closed.get(n) / 1000));
  }
  if (!Number.isInteger(g.newest)) return keep('git-unread', 'the commit times of its own commits were not read');
  if (g.newest >= cutoff && g.landed() !== true) {
    return review('unclear', `a commit on it is as new as the ship or newer, and its content is not on ${facts.defaultBranch}`);
  }
  return { verdict: 'delete', code: 'shipped', why: `${nums.map((n) => `#${n}`).join(' ')} shipped on ${facts.defaultBranch}` };
}

/** What a leased delete really did, from the remote read back afterwards — never from the exit code. */
function judgeReadback(leasedSha, nowSha) {
  if (nowSha === undefined) return 'deleted';
  return nowSha === leasedSha ? 'refused' : 'moved';
}

/** A branch name may hold `$`, `;`, `&`, quotes: every printed command quotes it. */
function shellQuote(s) {
  const t = String(s);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that puts one deleted branch back, run in a full clone that has the default-branch
 * commit the backup's list names. `bundle` is null for a branch wholly on the default branch (#856):
 * git left it out of the bundle, so a push of its commit is the whole restore.
 */
function restoreCommand(bundle, remote, branch, sha) {
  const push = `git push ${shellQuote(remote)} ${shellQuote(`${sha}:refs/heads/${branch}`)}`;
  return bundle ? `git fetch ${shellQuote(bundle)} ${shellQuote(`refs/heads/${branch}`)} && ${push}` : push;
}

module.exports = {
  DEFAULT_DAYS, MIN_DAYS, MAX_ISSUE_NUMBER, KEPT_PREFIXES, KEPT_NAMES,
  heldKey, parseDays, readPruneAfter, resolveWait, parseKeepFile, parseLsRemote, namingIndex, localVerdict, classify, judgeReadback, shellQuote, restoreCommand,
};
