'use strict';
/**
 * Thin wrappers over `git` and `gh` via child_process. No dependencies.
 * Every function degrades gracefully: git/gh missing, no remote, not a repo — return null/false,
 * never throw for "environment doesn't have it". Real failures (bad args) still surface.
 */

const { spawnSync } = require('child_process');
const path = require('path');

/**
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] - bound how long we'll wait (see #62: `git worktree remove` on
 *   a slow/synced volume, or a hook script blocked on a dead network call, used to hang forever
 *   with NO output — indistinguishable from slow-but-working). Omit for the historical unbounded
 *   behavior; every call site that can plausibly block on something outside the repo should pass one.
 */
function run(cmd, args, opts = {}) {
  const { timeoutMs, ...spawnOpts } = opts;
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...(timeoutMs ? { timeout: timeoutMs } : {}), ...spawnOpts });
  const timedOut = !!(res.error && res.error.code === 'ETIMEDOUT');
  const stderr = (res.stderr || '').trim();
  return {
    ok: res.status === 0 && !timedOut && !res.error,
    code: res.status,
    stdout: (res.stdout || '').trim(),
    // A spawn error (#585) leaves stderr empty: ENOBUFS kills the child once stdout passes
    // `maxBuffer` (1 MiB by default), ENOENT means the binary is missing. An empty detail then
    // reads as "git said nothing" and a caller's remedy guesses at the wrong cause, so the error
    // itself becomes the detail whenever the child wrote none.
    stderr: timedOut ? `timed out after ${timeoutMs}ms with no output` : (stderr || spawnErrorLine(res.error, spawnOpts)),
    error: res.error || null,
    timedOut,
  };
}

/** One line naming a spawn error, or '' for none. ENOBUFS names the buffer it overran (#585). */
function spawnErrorLine(error, spawnOpts = {}) {
  if (!error) return '';
  const code = error.code || 'error';
  if (code === 'ENOBUFS') {
    const max = spawnOpts.maxBuffer || 1024 * 1024;
    return `ENOBUFS: output passed the ${Math.round(max / 1024)} KiB read buffer and the child was killed`;
  }
  return `${code}: ${error.message || 'spawn failed'}`;
}

/**
 * Every `gh` spawn in this module goes through the tracker adapter (#500) — the one place the CLI
 * talks to GitHub. Lazy require, deliberately: `module.exports = {…}` below REPLACES the exports
 * object, so a top-level require cycle would hand tracker-github a stale empty `{}`.
 */
function gh(args, opts = {}) {
  return require('./tracker-github').exec(args, opts);
}

/**
 * The read buffer for a call whose output scales with a branch's size — a whole three-dot diff, a
 * file's text at a ref (#758). spawnSync's 1 MiB default kills the child with ENOBUFS, and a design
 * branch carrying frozen frames and a copied stylesheet passes 1 MiB routinely; the read then fails
 * and whatever it gates (the docs-only secret check) holds forever with no override. Same class as
 * #585's batch-stats log read, and the same 256 MiB headroom.
 */
const DIFF_MAX_BUFFER = 256 * 1024 * 1024;

function git(args, cwd, opts = {}) {
  return run('git', args, { ...(cwd ? { cwd } : {}), ...opts });
}

/** Absolute repo root for a path (default cwd), or null if not a git repo. */
function repoRoot(cwd) {
  const r = git(['rev-parse', '--show-toplevel'], cwd);
  return r.ok ? r.stdout : null;
}

/**
 * The MAIN working tree's root, even when `cwd` is inside a linked worktree.
 *
 * `repoRoot` answers "which tree am I standing in", which is a different question and the wrong
 * one for anything keyed by repo identity. Claims, ports and worktree records are all stored
 * under the main repo path, so resolving from inside a worktree used to miss every one of them:
 * `colab ship` composed its squash message with an EMPTY issue list and never emitted `Closes #N`,
 * silently, while the issue stayed open with its code merged.
 *
 * `--git-common-dir` is the shared `.git` for every worktree of a repo, so its parent is the main
 * tree. Falls back to `repoRoot` whenever the layout is not the ordinary one (bare repos, a
 * `.git` file that is not named `.git`) rather than guessing.
 */
function mainRepoRoot(cwd) {
  let dir = null;
  // --path-format needs git >= 2.31; fall back to resolving the relative answer ourselves.
  const abs = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (abs.ok && abs.stdout) dir = abs.stdout;
  else {
    const rel = git(['rev-parse', '--git-common-dir'], cwd);
    if (rel.ok && rel.stdout) dir = path.resolve(cwd || process.cwd(), rel.stdout);
  }
  if (dir && path.basename(dir) === '.git') return path.dirname(dir);
  return repoRoot(cwd);
}

// ---------------------------------------------------------------------------
// Which remote (#301) — the ONE place colab decides it. Every fetch, push, ls-remote,
// remote-tracking ref and remote-naming message routes through here instead of the literal
// `origin`. The first matching rule wins:
//   1. `git config colab.remote <name>`  — the explicit, per-clone override. Wins even over
//      `origin`. Naming a remote that does not exist is an error, never a fall-through to a guess.
//   2. a remote named `origin`            — the parity rule: every repo that worked before #301
//      takes byte-for-byte the same path it took then.
//   3. `remote.pushDefault`, if it names an existing remote.
//   4. exactly one remote                 — that one.
//   5. no remote at all                   — null (a local-only repo; callers keep their
//      "no remote" behavior).
//   6. anything else is AMBIGUOUS         — refused with the remotes named and the fix. colab
//      never picks one of several remotes by itself.
// `origin` ranks above `pushDefault` on purpose: pushDefault is a push-only knob used in fork
// (triangular) setups, and letting it outrank `origin` would silently move where trunk is fetched
// from and where claims are pushed in a repo that works today. `colab.remote` is the one
// deliberate way off `origin`. It lives in git config, not project.yml: the remote name belongs to
// one clone, not to the repo.
// ---------------------------------------------------------------------------

const REMOTE_OVERRIDE_KEY = 'colab.remote';
const remoteCache = new Map();

/** Test hook: forget every cached resolution (a test that adds/renames remotes after resolving). */
function _resetRemoteCache() { remoteCache.clear(); }

function listRemotes(repo) {
  const r = git(['remote'], repo);
  return r.ok && r.stdout ? r.stdout.split('\n').map((x) => x.trim()).filter(Boolean) : [];
}

function configValue(repo, key) {
  const r = git(['config', '--get', key], repo);
  return r.ok && r.stdout ? r.stdout : null;
}

/**
 * How this repo's remote resolves — `{ name, source, remotes }`. NEVER throws (this module's
 * contract: an environment without something is an answer, not an exception); `name` is null for
 * `none`, `ambiguous` and `config-missing`. `source` ∈ config | origin | pushDefault | single |
 * none | ambiguous | config-missing. Cached per resolved repo path for the life of the process —
 * a linked worktree and its main checkout share config, so either path answers the same.
 */
function remoteInfo(repo) {
  const key = path.resolve(repo || process.cwd());
  if (remoteCache.has(key)) return remoteCache.get(key);
  const remotes = listRemotes(repo);
  const has = (n) => remotes.includes(n);
  let info;
  const override = configValue(repo, REMOTE_OVERRIDE_KEY);
  const pushDefault = configValue(repo, 'remote.pushDefault');
  if (override) info = has(override) ? { name: override, source: 'config' } : { name: null, source: 'config-missing', override };
  else if (has('origin')) info = { name: 'origin', source: 'origin' };
  else if (pushDefault && has(pushDefault)) info = { name: pushDefault, source: 'pushDefault' };
  else if (remotes.length === 1) info = { name: remotes[0], source: 'single' };
  else if (remotes.length === 0) info = { name: null, source: 'none' };
  else info = { name: null, source: 'ambiguous' };
  info.remotes = remotes;
  remoteCache.set(key, info);
  return info;
}

/** The refusal text for an unresolvable remote, or null when it resolves (or there is none). */
function remoteProblem(info) {
  if (info.source === 'ambiguous') {
    return `this repo has ${info.remotes.length} git remotes (${info.remotes.join(', ')}) and none is named origin — ` +
      `colab will not guess which one to fetch from and push to. Pick one: git config ${REMOTE_OVERRIDE_KEY} <name>`;
  }
  if (info.source === 'config-missing') {
    return `git config ${REMOTE_OVERRIDE_KEY} names "${info.override}", but this repo has no such remote ` +
      `(remotes: ${info.remotes.length ? info.remotes.join(', ') : 'none'}). Fix it: git config ${REMOTE_OVERRIDE_KEY} <name>, ` +
      `or git config --unset ${REMOTE_OVERRIDE_KEY}`;
  }
  return null;
}

/**
 * The remote colab uses in this repo, or null when there is none. THROWS a UserError (loudly,
 * naming the remotes and the fix) when the remotes are ambiguous or the override is broken —
 * the one case this module throws for, because silently guessing a remote is worse than stopping.
 */
function remoteName(repo) {
  const info = remoteInfo(repo);
  const problem = remoteProblem(info);
  if (problem) {
    const { UserError } = require('./util'); // lazy: util must stay free of a git.js dependency
    throw new UserError(problem);
  }
  return info.name;
}

/**
 * For call sites that used the literal `'origin'` unconditionally: the resolved remote, or the
 * literal `'origin'` when the repo has none — so a local-only repo fails at git exactly as it did
 * before #301 (same command, same error), instead of in some new way. Throws like remoteName.
 */
function remoteFor(repo) {
  return remoteName(repo) || 'origin';
}

/** URL of the resolved remote, or null (no remote, or unresolvable — never throws). */
function remoteUrl(repo) {
  const { name } = remoteInfo(repo);
  if (!name) return null;
  const r = git(['remote', 'get-url', name], repo);
  return r.ok && r.stdout ? r.stdout : null;
}

/** Pre-#301 name, kept as an alias: the resolved remote's URL (it was `origin`'s, which is still what an origin repo gets). */
function originUrl(repo) {
  return remoteUrl(repo);
}

/** Trunk branch name from <remote>/HEAD, best-effort. Never throws: an unresolvable remote reads as `origin`, as before #301. */
function detectTrunk(repo, remote = remoteInfo(repo).name || 'origin') {
  let r = git(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], repo);
  if (r.ok && r.stdout) return r.stdout.startsWith(`${remote}/`) ? r.stdout.slice(remote.length + 1) : r.stdout;
  r = git(['remote', 'show', remote], repo);
  if (r.ok) {
    const m = r.stdout.match(/HEAD branch:\s*(\S+)/);
    // `(unknown)` is git's placeholder when the remote's HEAD names a branch that does not exist —
    // not a branch. Returned verbatim it became a trunk/owner name (#405).
    if (m && m[1] !== '(unknown)') {
      git(['remote', 'set-head', remote, m[1]], repo); // cache it
      return m[1];
    }
  }
  return null;
}

/**
 * Does a branch name resolve to a ref in this repo — locally, or as origin's copy?
 *
 * The local check alone is not enough: a session on another machine pushed the branch, and a claim
 * naming it is perfectly healthy here. False in this function therefore means "nothing anywhere
 * knows this name", which is the only claim strong enough to refuse a ship over. A falsy branch
 * (null = "no branch") is false without asking git.
 */
function branchExists(repo, branch, remote = remoteInfo(repo).name || 'origin') {
  if (!branch || typeof branch !== 'string') return false;
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`]) {
    if (git(['rev-parse', '--verify', '--quiet', ref], repo).ok) return true;
  }
  return false;
}

/**
 * #324: WHERE a branch name resolves — `{localSha, remoteSha}`, each a full sha or null. The answer
 * `branchExists` above deliberately flattens: "exists only as origin's copy" is exactly the shape of
 * another machine's work, which `ship` must not adopt silently. Read it BEFORE anything that runs
 * `git worktree add <dir> <branch>`: git's DWIM checkout silently creates the local ref from the
 * remote one, after which the branch is indistinguishable from one this machine made.
 *
 * #343: "indistinguishable" by refs alone — but not by the branch's reflog. `localFromRemote` is true
 * when the local ref's OLDEST reflog entry says it was created from origin's copy of the SAME name.
 * Measured on git 2.55, one fixture per creation path:
 *   git checkout <b> / git switch <b> / git worktree add <dir> <b>   (DWIM)
 *                                            → `branch: Created from refs/remotes/origin/<b>`
 *   git branch --track <b> origin/<b> / git worktree add -b <b> <dir> origin/<b> / checkout -b <b> origin/<b>
 *                                            → `branch: Created from origin/<b>`
 *   git checkout -b <b>                       → `branch: Created from HEAD`       (a local branch)
 *   git checkout -b <b> origin/main           → `branch: Created from origin/main` (a local branch)
 * The signal is one-directional: it can only turn a "local" reading into "came from origin", never
 * the reverse. Where it is absent it degrades to the pre-#343 reading, silently — the known blind
 * spots are an expired reflog (gc.reflogExpire, 90 days by default), `core.logAllRefUpdates=false`,
 * and a ref created by `git fetch origin <b>:<b>` (reflog `fetch …: storing head`, deliberately not
 * matched — its wording carries the refspec, not a "created from" source).
 */
function branchRefs(repo, branch, remote = remoteInfo(repo).name || 'origin') {
  if (!branch || typeof branch !== 'string') return { localSha: null, remoteSha: null, localFromRemote: false };
  const at = (ref) => { const r = git(['rev-parse', '--verify', '--quiet', ref], repo); return r.ok && r.stdout ? r.stdout : null; };
  const localSha = at(`refs/heads/${branch}`);
  const remoteSha = at(`refs/remotes/${remote}/${branch}`);
  return { localSha, remoteSha, localFromRemote: localSha ? createdFromRemote(repo, branch, remote) : false };
}

/** #343: is `refs/heads/<branch>`'s oldest reflog entry "Created from <remote>/<branch>"? See branchRefs. */
function createdFromRemote(repo, branch, remote = remoteInfo(repo).name || 'origin') {
  const r = git(['reflog', 'show', '--format=%gs', `refs/heads/${branch}`, '--'], repo);
  if (!r.ok || !r.stdout) return false;
  const lines = r.stdout.split('\n').filter(Boolean);
  const oldest = lines[lines.length - 1] || '';
  return oldest === `branch: Created from refs/remotes/${remote}/${branch}` || oldest === `branch: Created from ${remote}/${branch}`;
}

/**
 * Authoritative "does this branch name already resolve to a ref" check — for the one caller
 * (`worktree new`, #124) that must refuse rather than silently cut a fresh branch over an
 * existing one's history.
 *
 * `branchExists` above is not enough here: it trusts the LOCAL remote-tracking ref, and the
 * `git fetch origin <base>` `worktree new` runs beforehand only refreshes `base` — never an
 * arbitrary branch name — so a branch pushed from another machine (or by a session whose
 * worktree was already torn down) can be invisible to it. `ls-remote` asks origin directly, no
 * local cache involved, so it is fresh regardless of what has or hasn't been fetched.
 *
 * Local wins when both exist (it is the one a `git worktree add -b` would actually collide
 * with). Returns `{ ref, sha }` (sha short, 7 chars) or `null` when neither resolves.
 */
function existingBranchRef(repo, branch, remote = remoteFor(repo)) {
  if (!branch || typeof branch !== 'string') return null;
  const local = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo);
  if (local.ok && local.stdout) return { ref: `refs/heads/${branch}`, sha: local.stdout.slice(0, 7) };
  const r = git(['ls-remote', '--exit-code', remote, `refs/heads/${branch}`], repo);
  if (r.ok && r.stdout) {
    const sha = r.stdout.split(/\s+/)[0] || '';
    return { ref: `refs/remotes/${remote}/${branch}`, sha: sha.slice(0, 7) };
  }
  return null;
}

/**
 * The git remote a CLAIM is recorded on (#325). Since #301 this is `remoteName` — the same resolver
 * every other remote-touching command uses — so claims live on the remote everything else fetches
 * from. `null` = a repo with no remote at all, where the local record is the whole truth because
 * nothing else could ever share the branch. Throws on ambiguous remotes, like remoteName.
 */
function claimRemote(repo) {
  return remoteName(repo);
}

/**
 * Every branch head on `remoteName` — plus every legacy claim ref (`refs/claims/<branch>`, #550) and
 * every claim LOCK (`refs/heads/claim/<N>`, #741) — asked of the remote directly (`ls-remote`, no
 * fetch, no local cache): the claim record another machine can read (#325). Unlike
 * `existingBranchRef`, a failed ask is NOT "no branches": it returns `{ ok: false, stderr }` so the
 * caller can refuse (fail closed) instead of reading an unreachable remote as clear ground.
 * `{ ok: true, heads: [{ branch, sha, claimRef? }], locks: [{ issue, sha, fullSha }] }` otherwise,
 * `sha` short (7) — `parseRemoteHeads` / `parseClaimLocks`. A lock is never a head.
 */
function remoteHeads(repo, remoteName) {
  const r = git(['ls-remote', remoteName, 'refs/heads/*', `${CLAIM_REF_PREFIX}*`], repo, { timeoutMs: 60_000 });
  if (!r.ok) return { ok: false, stderr: r.stderr || (r.timedOut ? 'ls-remote timed out' : `exit ${r.code}`) };
  return { ok: true, heads: parseRemoteHeads(r.stdout), locks: parseClaimLocks(r.stdout) };
}

/**
 * #550 — where `colab worktree new` recorded a claim at cut until #741: `refs/claims/<branch>`, NOT
 * the branch. Since #741 nothing writes it; it is still READ as a holder (and deleted at
 * `worktree rm`) until no checkout carries one. The lock that replaced it is below.
 * A push to `refs/heads/<branch>` fires every CI `push` trigger, and at cut the branch is identical
 * to trunk, so each claim re-ran the full suite on a commit trunk had already tested (measured: ~209
 * of 230 duplicate runs in one org over 3 days, one sha run 8 times). GitHub fires `push` workflows
 * for branches and tags only, so a ref outside both namespaces is a claim record every machine can
 * still `ls-remote`, at zero CI cost (probed live 2026-10-07: a refs/claims push started no run).
 * The branch itself reaches the remote at its first real push (code-wrap), where CI is wanted.
 */
const CLAIM_REF_PREFIX = 'refs/claims/';
function claimRef(branch) { return `${CLAIM_REF_PREFIX}${branch}`; }

/**
 * `ls-remote` output → `[{ branch, sha, claimRef? }]`, short sha. A `refs/claims/<b>` entry reads as
 * branch `<b>` with `claimRef: true`; when the same name is ALSO a real branch, only the branch row is
 * kept (it is the stronger record — it carries commits). Pure, for tests.
 */
function parseRemoteHeads(stdout) {
  const heads = new Map();
  const claims = new Map();
  for (const line of String(stdout || '').split('\n')) {
    const m = line.match(/^([0-9a-f]{7,})\s+refs\/(heads|claims)\/(.+)$/);
    if (!m) continue;
    // #741: `refs/heads/claim/*` is the lock namespace, not a session's branch — `parseClaimLocks`
    // reads it, and no head reader (claim conflicts, sweep, landed) ever sees it as a branch.
    if (m[2] === 'heads' && m[3].startsWith(CLAIM_LOCK_BRANCH_PREFIX)) continue;
    if (m[2] === 'heads') heads.set(m[3], { branch: m[3], sha: m[1].slice(0, 7) });
    else claims.set(m[3], { branch: m[3], sha: m[1].slice(0, 7), claimRef: true });
  }
  for (const [b, c] of claims) if (!heads.has(b)) heads.set(b, c);
  return [...heads.values()];
}

/**
 * Push the claim record for `branch` (#550): `<branch>:refs/claims/<branch>`, CREATE-ONLY
 * (`--force-with-lease=<ref>:` with an empty expect), so two machines cutting one name still race on
 * a real compare-and-swap and the loser is rejected. No `-u`: there is no remote branch to track yet.
 */
function pushClaimRef(repo, remote, branch) {
  const ref = claimRef(branch);
  return git(['push', remote, `--force-with-lease=${ref}:`, `refs/heads/${branch}:${ref}`], repo, { timeoutMs: 120_000 });
}

/**
 * Delete the claim record for `branch` from `remote` (#550). Idempotent: an absent ref is success
 * (nothing to release), so teardown never fails on a claim that was never pushed or already gone.
 */
function deleteClaimRef(repo, remote, branch) {
  const ref = claimRef(branch);
  const ls = git(['ls-remote', remote, ref], repo, { timeoutMs: 60_000 });
  if (!ls.ok) return { ok: false, stderr: ls.stderr || `exit ${ls.code}` };
  if (!String(ls.stdout || '').trim()) return { ok: true, absent: true };
  const r = git(['push', remote, '--delete', ref], repo, { timeoutMs: 120_000 });
  return { ok: r.ok, stderr: r.stderr };
}

/**
 * #741 — THE claim lock: one create-only ref per issue in the branch namespace,
 * `refs/heads/claim/<N>`. Custom ref namespaces (`refs/claims/*`) are not safe to assume on every
 * forge; the branch namespace is. Issue grain, so two claimants cutting DIFFERENT branch names for
 * one issue race on the same ref and exactly one wins — `refs/claims/<branch>` was branch grain and
 * let both through.
 *
 * The ref points at a parentless commit on the empty tree: it needs no trunk object locally (a
 * `colab claim` has fetched nothing), it is a tiny push, and it changes no path, so `holders` and
 * `landed` never list it. The `[skip ci]` line keeps the #550 promise — a claim starts no CI run —
 * now that the ref sits where every `push: branches: ['**']` trigger looks (measured 2026-11-14: an
 * orchestrator's `[skip ci]` lock commits on this namespace started no run).
 *
 * Only digit suffixes are locks; `claim/<anything else>` is some tool's own ref and is ignored.
 */
const CLAIM_LOCK_BRANCH_PREFIX = 'claim/';
const CLAIM_LOCK_PREFIX = `refs/heads/${CLAIM_LOCK_BRANCH_PREFIX}`;
const CLAIM_LOCK_AUTHOR = { name: 'colab-claim', email: 'claim@colab.invalid' };
const CLAIM_LOCK_WRITER = 'colab';
function claimLockRef(num) { return `${CLAIM_LOCK_PREFIX}${num}`; }

/** `ls-remote` output → `[{ issue, sha, fullSha }]` for every `refs/heads/claim/<digits>`. Pure. */
function parseClaimLocks(stdout) {
  const out = [];
  for (const line of String(stdout || '').split('\n')) {
    const m = line.match(/^([0-9a-f]{7,})\s+refs\/heads\/claim\/(\d+)$/);
    if (!m) continue;
    const issue = Number(m[2]);
    if (Number.isInteger(issue) && issue > 0) out.push({ issue, sha: m[1].slice(0, 7), fullSha: m[1] });
  }
  return out;
}

/** One trailer value: a single line, trimmed. */
function trailerValue(v) { return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim(); }

/**
 * The lock commit's message. Pure. The subject names every issue the push takes; the trailers say
 * who holds them, readable from the ref alone by any machine. `Claimed-By: colab` marks a lock this
 * tool wrote — the one kind whose ownership is decided by colab's own state, never by its
 * `Machine:` line (see `remoteClaimConflicts`).
 */
function claimLockMessage({ nums, branch = null, machine = '', machineId = '', session = '', claimedAt }) {
  const lines = [`claim: ${nums.map((n) => `#${n}`).join(' ')}`, ''];
  if (branch) lines.push(`Branch: ${trailerValue(branch)}`);
  if (machine) lines.push(`Machine: ${trailerValue(machine)}`);
  if (machineId) lines.push(`Machine-Id: ${trailerValue(machineId)}`);
  if (session) lines.push(`Session: ${trailerValue(session)}`);
  lines.push(`Claimed-At: ${trailerValue(claimedAt || new Date().toISOString())}`);
  lines.push(`Claimed-By: ${CLAIM_LOCK_WRITER}`);
  lines.push('[skip ci]');
  return lines.join('\n') + '\n';
}

/**
 * A lock commit's message (or a whole `git cat-file commit` body) → its trailers, lower-cased keys:
 * `{ branch, machine, machineId, session, claimedAt, claimedBy, intent, claimId, author }`, and
 * `colab: true` when this tool wrote it. Pure. Reads the other writer's format too (an
 * orchestrator's `Machine:` / `Intent:` / `Claim-Id:`).
 */
function parseClaimLockMessage(text) {
  const s = String(text || '');
  const out = { colab: false };
  const am = s.match(/^author (.+?) <[^>]*>/m);
  if (am) out.author = am[1];
  const keys = { branch: 'branch', machine: 'machine', 'machine-id': 'machineId', session: 'session', 'claimed-at': 'claimedAt', 'claimed-by': 'claimedBy', intent: 'intent', 'claim-id': 'claimId' };
  for (const line of s.split('\n')) {
    const m = line.match(/^([A-Za-z][A-Za-z-]*):\s*(.*)$/);
    if (!m) continue;
    const k = keys[m[1].toLowerCase()];
    if (k && out[k] === undefined) out[k] = m[2].trim();
  }
  out.colab = out.claimedBy === CLAIM_LOCK_WRITER;
  // #746: the issues the subject names (`claim: #12 #13`) — both writers use this subject. A release
  // that has no recorded lock sha to lease on checks the lock names its issue before deleting it.
  // A `git cat-file commit` body carries headers first; the message starts after the first blank line.
  const message = /^tree [0-9a-f]+$/m.test(s.split('\n')[0]) ? s.slice(s.indexOf('\n\n') + 2) : s;
  const sm = (/^claim:\s*(.*)$/.exec(message.split('\n')[0].trim()) || [])[1];
  out.issues = sm ? [...sm.matchAll(/#(\d+)/g)].map((m) => Number(m[1])).filter((n) => Number.isInteger(n) && n > 0) : [];
  return out;
}

/**
 * Write the lock commit (not pushed): the empty tree, no parent, a fixed author so no `user.name`
 * is needed, and `--no-gpg-sign` — signing a claim is #743's, and an unattended session must never
 * stall on a key passphrase here. `{ ok, sha, stderr }`.
 */
function makeClaimLockCommit(repo, message, at = new Date()) {
  const tree = run('git', ['mktree'], { cwd: repo, input: '' });
  if (!tree.ok) return { ok: false, stderr: tree.stderr || 'git mktree failed' };
  const date = `${Math.floor(at.getTime() / 1000)} +0000`;
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: CLAIM_LOCK_AUTHOR.name, GIT_AUTHOR_EMAIL: CLAIM_LOCK_AUTHOR.email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: CLAIM_LOCK_AUTHOR.name, GIT_COMMITTER_EMAIL: CLAIM_LOCK_AUTHOR.email, GIT_COMMITTER_DATE: date,
  };
  const c = run('git', ['commit-tree', '--no-gpg-sign', tree.stdout, '-F', '-'], { cwd: repo, input: message, env });
  if (!c.ok) return { ok: false, stderr: c.stderr || 'git commit-tree failed' };
  return { ok: true, sha: c.stdout };
}

/**
 * Take the locks for `nums` on `remote`, pointing every one at `sha` — ONE atomic push, each ref
 * create-only (`--force-with-lease=<ref>:` with an empty expect), so a branch carrying several
 * issues takes all of them or none, and two claimants for one issue race on a real compare-and-swap
 * whose loser is rejected. `expect` (issue → full sha) turns one ref's lease into "overwrite exactly
 * this holder" — the `--force` takeover, never a blind overwrite.
 *
 * A remote that refuses `--atomic` gets the refs one by one; the first rejection rolls back the ones
 * this call already took (lease-deleted on `sha`), so the outcome is still all or none.
 * `{ ok, taken: [N], rejected: [N], atomic, stderr }`.
 */
function takeClaimLocks(repo, remote, nums, sha, { expect = {} } = {}) {
  if (!nums.length) return { ok: true, taken: [], rejected: [], atomic: true };
  const lease = (n) => `--force-with-lease=${claimLockRef(n)}:${expect[n] || ''}`;
  const spec = (n) => `${sha}:${claimLockRef(n)}`;
  const r = git(['push', '--atomic', remote, ...nums.map(lease), ...nums.map(spec)], repo, { timeoutMs: 120_000 });
  if (r.ok) return { ok: true, taken: [...nums], rejected: [], atomic: true };
  if (!/atomic/i.test(r.stderr || '') || !/support/i.test(r.stderr || '')) {
    return { ok: false, taken: [], rejected: [...nums], atomic: true, stderr: r.stderr || `exit ${r.code}` };
  }
  const taken = [];
  for (const n of nums) {
    const one = git(['push', remote, lease(n), spec(n)], repo, { timeoutMs: 120_000 });
    if (one.ok) { taken.push(n); continue; }
    for (const t of taken) releaseClaimLock(repo, remote, t, sha);
    return { ok: false, taken: [], rejected: [n], atomic: false, stderr: one.stderr || `exit ${one.code}` };
  }
  return { ok: true, taken, rejected: [], atomic: false };
}

/**
 * Release one lock — but only while it still points at `sha`, the lock this claim holds
 * (`--force-with-lease=<ref>:<sha>`): a lock someone else has taken since is theirs and is never
 * deleted from under them. `{ ok, absent? , moved?, stderr? }`; absent and moved are both success
 * (there is nothing of ours left to release).
 */
function releaseClaimLock(repo, remote, num, sha) {
  const ref = claimLockRef(num);
  const ls = git(['ls-remote', remote, ref], repo, { timeoutMs: 60_000 });
  if (!ls.ok) return { ok: false, stderr: ls.stderr || `exit ${ls.code}` };
  const now = (String(ls.stdout || '').split(/\s+/)[0] || '').trim();
  if (!now) return { ok: true, absent: true };
  if (sha && !now.startsWith(sha) && !String(sha).startsWith(now)) return { ok: true, moved: true, now: now.slice(0, 7) };
  const r = git(['push', remote, `--force-with-lease=${ref}:${now}`, `:${ref}`], repo, { timeoutMs: 120_000 });
  return { ok: r.ok, stderr: r.stderr };
}

/**
 * #746 — where `refs/heads/claim/<num>` points on `remote` right now. `{ ok, sha }` (full sha, or
 * `null` when there is no lock) or `{ ok: false, stderr }` when the remote could not be asked.
 */
function remoteClaimLock(repo, remote, num) {
  const ls = git(['ls-remote', remote, claimLockRef(num)], repo, { timeoutMs: 60_000 });
  if (!ls.ok) return { ok: false, stderr: ls.stderr || (ls.timedOut ? 'ls-remote timed out' : `exit ${ls.code}`) };
  const sha = (String(ls.stdout || '').split(/\s+/)[0] || '').trim();
  return { ok: true, sha: sha || null };
}

/**
 * Read who holds a lock: the commit at `fullSha`, fetched from `remote` when this clone lacks it.
 * `{ ok, trailers }` (`parseClaimLockMessage`) or `{ ok: false, stderr }` — a failed read is the
 * caller's to treat as foreign (fail closed).
 */
function readClaimLock(repo, remote, num, fullSha) {
  let body = fullSha ? git(['cat-file', 'commit', fullSha], repo) : { ok: false };
  if (!body.ok) {
    const f = git(['fetch', '--quiet', remote, claimLockRef(num)], repo, { timeoutMs: 60_000 });
    if (!f.ok) return { ok: false, stderr: f.stderr || `exit ${f.code}` };
    body = git(['cat-file', 'commit', fullSha || 'FETCH_HEAD'], repo);
    if (!body.ok) return { ok: false, stderr: body.stderr || 'cat-file failed' };
  }
  return { ok: true, trailers: parseClaimLockMessage(body.stdout) };
}

/**
 * #744 — the committer time (ms) of the commit a remote ref points at, or null when it cannot be read.
 * `ref` is the full remote ref (`refs/heads/<b>`, `refs/claims/<b>`, `refs/heads/claim/<N>`); `sha`
 * (short or full) is what `ls-remote` saw. Read locally when this clone has the commit, else fetched
 * by ref name. A null is the caller's to treat as "recent" (fail closed: an unreadable holder is
 * never proven stale).
 */
function remoteRefCommitTime(repo, remote, ref, sha) {
  const at = (rev) => {
    const r = git(['log', '-1', '--format=%ct', rev, '--'], repo);
    const n = r.ok ? Number(String(r.stdout).trim()) : NaN;
    return Number.isFinite(n) && n > 0 ? n * 1000 : null;
  };
  if (sha) {
    const local = git(['cat-file', '-e', `${sha}^{commit}`], repo);
    if (local.ok) return at(sha);
  }
  const f = git(['fetch', '--quiet', '--no-tags', remote, ref], repo, { timeoutMs: 60_000 });
  if (!f.ok) return null;
  return at('FETCH_HEAD');
}

/** List worktree paths registered in a repo (porcelain). */
function worktreeList(repo) {
  const r = git(['worktree', 'list', '--porcelain'], repo);
  if (!r.ok) return [];
  return r.stdout.split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
}

/**
 * `git worktree list --porcelain`, parsed per-block instead of flattened — a caller that needs
 * "which branch is checked out at THIS path" (not just "is this branch checked out somewhere")
 * needs the path/branch pairing, which a flat line-filter throws away. Returns
 * `[{path, branch, detached, bare}]`; `branch` is null for a detached or bare entry.
 *
 * Ground truth for what worktrees actually exist, independent of anyone's record of them — see
 * `worktreeList` above for the flat form, kept because `shippedBranches` only ever needed "is this
 * branch checked out anywhere" and a block parse would be pure overhead there.
 */
function worktreeListDetailed(repo) {
  const r = git(['worktree', 'list', '--porcelain'], repo);
  if (!r.ok) return [];
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur);
      cur = { path: line.slice('worktree '.length), branch: null, detached: false, bare: false };
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (cur && line === 'detached') {
      cur.detached = true;
    } else if (cur && line === 'bare') {
      cur.bare = true;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Resolves where `branch` is actually checked out right now, from git's own ground truth —
 * never a caller's own record of it (a `wtPath` field on a session/worktree object), which can
 * be null or stale (the record went missing, or was never written — happens, has multiple real
 * producers) while a live worktree of that branch still exists on disk. `colab ship`'s B0 used
 * to trust `sess.wtPath` alone and, on a stale/missing record, fall through to minting an
 * ADDITIONAL temp checkout of the same branch — which git then refuses ("already checked out
 * at …"), because two checkouts of one branch is something git itself does not allow (#286).
 *
 * Built on `worktreeListDetailed` above rather than re-parsing `--porcelain` output — same
 * ground-truth source already used for `colab worktrees`' reconciliation and the orphan-branch
 * scan, and already covered by its own tests.
 *
 * Returns null when git itself says the branch is not checked out anywhere — the only case in
 * which minting a fresh (ephemeral) checkout is safe.
 */
function resolveWorktreePathForBranch(repo, branch) {
  const hit = worktreeListDetailed(repo).find((w) => w.branch === branch);
  return hit ? hit.path : null;
}

/**
 * `stderr.split('\n')[0]` on a failed `git worktree add` keeps git's own generic progress line
 * ("Preparing worktree (checking out '<branch>')") and discards the `fatal:` line beneath it —
 * the only line that actually names what went wrong, including (in a checkout-collision) the
 * path of the worktree already holding that branch (#287). Prefer the first `fatal:` line; fall
 * back to the last non-empty line for a failure that doesn't say `fatal:` at all, rather than
 * always the first line, which is the one most likely to be boilerplate progress output.
 */
function gitFailureLine(stderr) {
  const lines = (stderr || '').split('\n');
  const fatal = lines.find((l) => l.startsWith('fatal:'));
  if (fatal) return fatal;
  const nonEmpty = lines.filter(Boolean);
  return nonEmpty.length ? nonEmpty[nonEmpty.length - 1] : lines[0];
}

/**
 * `git status --porcelain` split into its tracked and untracked halves, or null if git could not
 * answer. Two deliberate choices, both load-bearing for the callers below:
 *
 * - **`-uall`, not the default `-unormal`.** Porcelain normally collapses an untracked directory
 *   into a single `?? dir/` line. The callers of `dirtyUntracked` are about to DELETE what they
 *   are describing, and `?? tools/lib/` does not tell a human which of their new sources is at
 *   stake. Listing them costs a directory walk over non-ignored paths only.
 * - **No `--ignored`, ever.** Ignored files stay invisible here by construction. Build output,
 *   `node_modules`, a copied `.env` — those are exactly what a teardown is right to destroy
 *   without asking, and a worktree post-create hook legitimately produces them.
 */
function statusPorcelain(wtPath) {
  const r = git(['status', '--porcelain', '-uall'], wtPath);
  if (!r.ok) return null;
  const lines = r.stdout.split('\n').filter(Boolean);
  return {
    tracked: lines.filter((l) => !l.startsWith('??')),
    untracked: lines.filter((l) => l.startsWith('??')),
  };
}

// All three degrade to '' ("clean") when git itself cannot answer, which for a destructive caller
// means "proceed". That is deliberate and not a fail-open bug: the case where `git status` fails in
// a directory that exists is a worktree that is no longer a worktree — the #62 husk, whose whole
// removal path exists to clean it up. A gate that refused there would make husks unremovable.

/** Tracked (non-untracked) uncommitted changes in a worktree, or '' if clean. */
function dirtyTracked(wtPath) {
  const s = statusPorcelain(wtPath);
  return s ? s.tracked.join('\n') : '';
}

/**
 * Untracked, NON-IGNORED files in a worktree, or '' if none (#86).
 *
 * The companion `dirtyTracked` never had. A file that has never been `git add`ed exists in exactly
 * one place — the working tree — so it is the ONLY category of work a teardown can destroy with
 * nothing to restore from: not the index, not a commit, not the remote. Tracked changes always
 * have at least a committed base to diff against; untracked ones have nothing.
 */
function dirtyUntracked(wtPath) {
  const s = statusPorcelain(wtPath);
  return s ? s.untracked.join('\n') : '';
}

/** Everything uncommitted: tracked changes AND untracked non-ignored files. '' if the tree is clean. */
function dirtyAny(wtPath) {
  const s = statusPorcelain(wtPath);
  return s ? [...s.tracked, ...s.untracked].join('\n') : '';
}

// ---- gh ----

/**
 * #344: is gh usable — and if not, WHY. `{ ok, reason }`, reason `null` | `'missing'` (no gh binary)
 * | `'no-credential'` (gh is there, but the credential it would actually use does not work)
 * | `'rate-limited'` (#516: the credential works, its quota is spent — `resetAt` epoch ms or null).
 * Cached per process.
 *
 * A bare `gh auth status` is the wrong question: it exits 1 when ANY configured account is broken,
 * even when the one gh actually uses is fine (measured: a valid `GH_TOKEN` plus an expired, inactive
 * keyring account → `gh auth status` exit 1 while `gh api user` / `gh run list` work). That read gh
 * as absent for the whole run — ship refused CI, claims went local-only — and flipped whenever the
 * inactive token expired. So: `gh auth status --active` (only the account gh will use; present on
 * gh 2.98, measured — absent on older builds)
 * first, and when that fails — an older gh without the flag, or a genuinely broken active account —
 * the decisive probe is the credential doing real work: `gh api user`.
 */
let _ghState = null;
function ghState() {
  if (_ghState) return _ghState;
  if (!gh(['--version']).ok) return (_ghState = { ok: false, reason: 'missing' });
  if (gh(['auth', 'status', '--active']).ok) return (_ghState = { ok: true, reason: null });
  const who = gh(['api', 'user', '-q', '.login']);
  if (who.ok && who.stdout) {
    if (_ghLogin === undefined) _ghLogin = who.stdout;
    return (_ghState = { ok: true, reason: null });
  }
  // #516: a spent QUOTA is not a broken credential. `gh api user` answers 403/429 "API rate limit
  // exceeded" (or a "secondary rate limit") for a token that is perfectly valid — and `gh auth status`
  // then calls it invalid too. Reported as `no-credential`, that sent an operator hunting a broken
  // token when the cure is to wait for the reset or switch account. Classified by the SAME rule
  // ci-wait reads a REST response with (#495), so both name a rate limit identically.
  const status = /\bHTTP (\d{3})\b/.exec(who.stderr || '');
  const cls = require('./ci-wait').classifyResponse({ status: status ? Number(status[1]) : null, stderr: who.stderr || '' });
  if (cls.kind === 'rate-limited') return (_ghState = { ok: false, reason: 'rate-limited', resetAt: ghRateLimitReset() });
  return (_ghState = { ok: false, reason: 'no-credential' });
}

/**
 * #516: when the REST core quota resets, as epoch ms — or null when it cannot be read or is not the
 * limit in force (quota left means a SECONDARY rate limit, whose end GitHub does not publish).
 * `GET /rate_limit` does not count against the quota, so it answers even while `api user` cannot.
 */
function ghRateLimitReset() {
  const r = gh(['api', 'rate_limit', '-q', '.resources.core | "\\(.remaining) \\(.reset)"']);
  const m = r.ok ? /^(\d+)\s+(\d+)$/.exec((r.stdout || '').trim()) : null;
  if (!m || Number(m[1]) > 0) return null;
  return Number(m[2]) * 1000;
}

function ghAvailable() {
  return ghState().ok;
}

/** gh issue edit — returns {ok, stderr}. cwd must be inside the repo so gh resolves the remote. */
function ghIssueEdit(repo, issueNum, args) {
  return gh(['issue', 'edit', String(issueNum), ...args], { cwd: repo });
}

/** The current gh user's login (`gh api user`), or null if it can't be determined. Cached. */
let _ghLogin;
function ghCurrentLogin() {
  if (_ghLogin !== undefined) return _ghLogin;
  const r = gh(['api', 'user', '-q', '.login']);
  _ghLogin = r.ok && r.stdout ? r.stdout : null;
  return _ghLogin;
}

/** Raw `gh api` call — returns {ok, stdout, stderr, code}. cwd must be inside the repo so `{owner}`
 * / `{repo}` placeholders resolve to the right remote. */
function ghApi(repo, args) {
  return gh(['api', ...args], { cwd: repo });
}

/**
 * True when a gh CLI failure is specifically a GraphQL quota exhaustion, not a REST one (#164).
 * `gh` prefixes every GraphQL-transport error with a literal `GraphQL:` on the first line of
 * stderr (its own reporting convention, not something we control) — so this is the one reliable
 * signal that the failing write went over GraphQL rather than REST. REST and GraphQL are counted
 * as SEPARATE hourly quotas, so this failure says nothing about whether the REST equivalent below
 * can still complete — that is the entire reason a fallback is worth attempting.
 */
function isGraphqlRateLimit(stderr) {
  const first = String(stderr || '').split('\n')[0] || '';
  return /^GraphQL:/i.test(first) && /rate limit/i.test(first);
}

/**
 * #824: true when a `gh issue …` failure is specifically "that ISSUE does not exist" FOR THIS number —
 * the case where the tracker claim is already gone, so `colab release N` must clear the local claim
 * record rather than keep retrying a release against a number the tracker has never heard of.
 *
 * The message NAMES the number, and only that number counts. `gh` runs the edit over GraphQL, whose
 * not-found text is `Could not resolve to an issue or pull request with the number of <N>`; a resolve
 * failure for a DIFFERENT number is a different issue's problem, not this one's. A missing REPOSITORY
 * (`Could not resolve to a Repository with the name …`) and a generic `HTTP 404: Not Found` name no
 * number and are refused too: those say "this read cannot be trusted", which is not "N is gone".
 *
 * Exported because the real `gh` cannot be asked for a 404 on the test host — the string this reads
 * is pinned by a unit test, the same contract `isGraphqlRateLimit` keeps.
 */
function isIssueMissing(stderr, issueNum) {
  const n = String(issueNum);
  for (const line of String(stderr || '').split('\n')) {
    const m = /Could not resolve to an issue or pull request with the number of (\d+)/i.exec(line);
    if (m && m[1] === n) return true;
  }
  return false;
}

/**
 * Who holds an issue's tracker claim, read from the issue itself (#363) — never assumed to be the
 * caller. A fleet that works under more than one account (an operator login and an agent login,
 * say) routinely claims under one and releases under the other; a release that only drops `@me`
 * then removes `in-progress` and leaves the claimer assigned — a half-claim by §5's own
 * definition, which nobody starts and nothing repairs.
 *
 * The claimer is the actor of the LATEST `labeled in-progress` event: the claim writes the label
 * and the assignee in one call, by one account, so that actor is the account whose assignee is
 * the claim's other half. The event survives the label's removal, so this also finds the claimer
 * of an issue already reduced to an assignee-only half-claim — the repair case.
 *
 * Both reads are REST (`gh api`), deliberately: release has a REST fallback for a GraphQL-only
 * rate limit (#164), and a lookup that spent GraphQL quota would fail in exactly that case.
 * Returns {assignees, claimer}; either is null when it could not be read — "could not read",
 * never "nobody", the same contract as ghIssueView.
 */
function ghClaimHolder(repo, issueNum) {
  const a = ghApi(repo, [`repos/{owner}/{repo}/issues/${issueNum}`, '--jq', '.assignees[].login']);
  const assignees = a.ok ? String(a.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean) : null;
  const e = ghApi(repo, [
    '--paginate', `repos/{owner}/{repo}/issues/${issueNum}/events`,
    '--jq', '.[] | select(.event == "labeled" and .label.name == "in-progress") | .actor.login',
  ]);
  const actors = e.ok ? String(e.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean) : [];
  const claimer = actors.length ? actors[actors.length - 1] : null;
  return { assignees, claimer };
}

/**
 * Release an issue's tracker claim — remove the `in-progress` label and the assignee that holds
 * the claim. Primary path is `gh issue edit` (GraphQL, one mutation for both). On a GraphQL-specific
 * rate limit (#164) it retries each half over REST instead, since the two quotas are independent:
 *   DELETE /repos/{owner}/{repo}/issues/{n}/labels/in-progress
 *   DELETE /repos/{owner}/{repo}/issues/{n}/assignees   (body: {assignees:[login,...]})
 * Any other kind of failure (network down, issue not found, ...) is NOT retried — a GraphQL
 * rate limit is the one case where "try a different transport" is actually a different question,
 * not a repeat of the same one.
 *
 * Which assignee (#363): the caller (`@me`, always — unassigning a login that is not assigned is a
 * no-op) AND the claimer read from the issue by `ghClaimHolder`, when that is a different login
 * still assigned. `opts.selfOnly` restricts it to `@me` — for the yield path, where the latest
 * labeler may be the WINNER of the race, whose assignee must survive. A lookup that fails
 * degrades to `@me` alone (the pre-#363 behaviour) and says so in `note`; it never blocks the
 * release.
 *
 * Returns {ok, stderr, code, others, caller, note}: `others` = logins other than the caller that
 * were unassigned (empty in the ordinary one-account case) — a caller prints them, because
 * removing someone else's assignee is a thing a human should see happened.
 *
 * #824: when the tracker answers that issue `issueNum` does not exist, the claim is gone with it —
 * there is nothing to remove. That is reported as a SUCCESS with `missing: true` (`ok: true`, all
 * other fields reset), so a caller clears the local claim record and stops retrying. Any other
 * failure keeps today's shape, so a transient error never looks like a missing issue.
 */
function ghIssueRelease(repo, issueNum, opts = {}) {
  const caller = ghCurrentLogin();
  let others = [];
  let note = '';
  if (!opts.selfOnly) {
    const h = ghClaimHolder(repo, issueNum);
    if (h.claimer && h.claimer !== caller && (h.assignees === null || h.assignees.includes(h.claimer))) {
      others = [h.claimer];
    } else if (!h.claimer && h.assignees === null) {
      note = 'could not read who holds the claim — unassigned @me only';
    }
  }
  const r = gh(['issue', 'edit', String(issueNum),
    '--remove-assignee', ['@me', ...others].join(','), '--remove-label', 'in-progress'], { cwd: repo });
  // #824: "no such issue" is not a failure to report and retry — the claim is already gone. Checked
  // BEFORE the rate-limit fallback: a not-found is not a transport problem, so a REST retry would
  // only re-ask a question whose answer is already known.
  if (!r.ok && isIssueMissing(r.stderr, issueNum)) {
    return { ok: true, missing: true, stderr: '', code: 0, others: [], caller, note: '' };
  }
  if (r.ok || !isGraphqlRateLimit(r.stderr)) return { ...r, others: r.ok ? others : [], caller, note };

  const label = ghApi(repo, ['-X', 'DELETE', `repos/{owner}/{repo}/issues/${issueNum}/labels/in-progress`]);
  const logins = [caller, ...others].filter(Boolean);
  const assignee = logins.length
    ? ghApi(repo, ['-X', 'DELETE', `repos/{owner}/{repo}/issues/${issueNum}/assignees`,
      ...logins.flatMap((l) => ['-f', `assignees[]=${l}`])])
    : { ok: false, stderr: 'could not resolve current gh login for assignee removal (gh api user failed)' };

  const ok = label.ok && assignee.ok;
  const stderr = ok ? '' : [
    !label.ok && `label removal: ${label.stderr.split('\n')[0] || label.code}`,
    !assignee.ok && `assignee removal: ${assignee.stderr.split('\n')[0] || assignee.code}`,
  ].filter(Boolean).join('; ');
  return { ok, stderr, code: ok ? 0 : 1, others: assignee.ok ? others : [], caller, note };
}

/**
 * `gh issue view N --json <fields>` → parsed object, or null on any failure (gh missing,
 * bad repo, network, unparseable). Callers treat null as "couldn't read" — never as "empty".
 */
function ghIssueView(repo, issueNum, fields) {
  const r = gh(['issue', 'view', String(issueNum), '--json', fields.join(',')], { cwd: repo });
  if (!r.ok) return null;
  try { return JSON.parse(r.stdout); }
  catch (_) { return null; }
}

/**
 * Post a comment on an issue — returns {ok, stderr}. Best-effort at the call sites. Primary path
 * is `gh issue comment` (GraphQL); on a GraphQL-specific rate limit (#164) it retries once over
 * the REST equivalent (`POST /repos/{owner}/{repo}/issues/{n}/comments`) — a separate quota, so a
 * GraphQL exhaustion says nothing about whether this can still land.
 */
/**
 * #350: the OPEN pull request whose head is `branch`, with its reviews, or null (none open, or the
 * read failed — `{ error }` distinguishes the two). One call answers both "is there a PR?" and "has
 * someone approved it?", so the core-path pause costs one read on the resume path.
 */
function ghPrForBranch(repo, branch) {
  const r = gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,state,author,headRefOid,reviews'], { cwd: repo });
  if (!r.ok) return { error: (r.stderr || '').split('\n')[0] || `gh pr list exited ${r.code}` };
  try {
    const list = JSON.parse(r.stdout || '[]');
    return { pr: Array.isArray(list) && list.length ? list[0] : null };
  } catch (_) { return { error: 'gh pr list returned unparseable JSON' }; }
}

/**
 * #584: EVERY open pull request whose head is `branch` — not just the first, as ghPrForBranch
 * returns — so `colab ship` can close each CI-trigger PR its squash left behind. `{ prs }` on
 * success (possibly empty), `{ error }` when the read failed; never conflate the two.
 */
function ghOpenPrsForBranch(repo, branch) {
  const r = gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,headRefOid,headRefName'], { cwd: repo });
  if (!r.ok) return { error: (r.stderr || '').split('\n')[0] || `gh pr list exited ${r.code}` };
  try {
    const list = JSON.parse(r.stdout || '[]');
    return { prs: Array.isArray(list) ? list : [] };
  } catch (_) { return { error: 'gh pr list returned unparseable JSON' }; }
}

/** #584: every open pull request in the repo, for `colab doctor --sync`'s landed-PR listing. */
function ghOpenPrs(repo) {
  const r = gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,url,headRefOid,headRefName'], { cwd: repo });
  if (!r.ok) return { error: (r.stderr || '').split('\n')[0] || `gh pr list exited ${r.code}` };
  try {
    const list = JSON.parse(r.stdout || '[]');
    return { prs: Array.isArray(list) ? list : [] };
  } catch (_) { return { error: 'gh pr list returned unparseable JSON' }; }
}

/**
 * #367: the forge's visibility for this repo — "PUBLIC" | "PRIVATE" | "INTERNAL" — or null when it
 * could not be read (no gh, no GitHub remote, offline). Null is "could not read", never "private":
 * tools/lib/machine-trailer.js fails closed on it.
 *
 * #701: the repo is NAMED — the resolved remote's slug (tracker-github `pinnedRepo`, the remote a
 * squash is pushed to). A bare `gh repo view` ignores the GH_REPO pin every other call carries
 * (#658: it takes a positional repo, not -R), so on a private fork with a public `upstream` it read
 * the upstream and reported PUBLIC. No slug (a local-path remote, an SSH alias, a host gh does not
 * serve) → null, never gh's own guess.
 */
function ghRepoVisibility(repo) {
  const slug = require('./tracker-github').pinnedRepo(repo);
  if (!slug) return null;
  const r = gh(['repo', 'view', slug, '--json', 'visibility', '-q', '.visibility'], { cwd: repo });
  if (!r.ok) return null;
  const v = (r.stdout || '').trim().toUpperCase();
  return /^[A-Z]+$/.test(v) ? v : null;
}

/** #350: open a PR `head` → `base`. Returns {ok, url, stderr}; `url` is gh's printed PR URL. */
function ghPrCreate(repo, { base, head, title, body }) {
  const r = gh(['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body], { cwd: repo });
  const url = (r.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || null;
  return { ok: r.ok, url, stderr: r.stderr };
}

/** #350: close a PR whose work landed by squash elsewhere, with a comment saying where. */
function ghPrClose(repo, num, comment) {
  return gh(['pr', 'close', String(num), '--comment', comment], { cwd: repo });
}

/** #605: cancel one workflow run (a deleted batch ref's run still in flight). The run result, ok or not. */
function ghRunCancel(repo, id) {
  return gh(['run', 'cancel', String(id)], { cwd: repo });
}

function ghIssueComment(repo, issueNum, body) {
  const r = gh(['issue', 'comment', String(issueNum), '--body', body], { cwd: repo });
  if (r.ok || !isGraphqlRateLimit(r.stderr)) return r;
  return ghApi(repo, ['-X', 'POST', `repos/{owner}/{repo}/issues/${issueNum}/comments`, '-f', `body=${body}`]);
}

/**
 * #732: the newest page of this repo's issue comments (REST, newest-first, up to 100) — the second
 * place a grant writer looks for an existing comment by the posting account, whose
 * `author_association` predicts the grant comment's (tools/lib/trust-humans.js posterTrust). Null on
 * any failure: "could not read", never "no comments".
 */
function ghRecentRepoComments(repo) {
  const r = ghApi(repo, ['repos/{owner}/{repo}/issues/comments?sort=created&direction=desc&per_page=100']);
  if (!r.ok) return null;
  try { const v = JSON.parse(r.stdout); return Array.isArray(v) ? v : null; }
  catch (_) { return null; }
}

/**
 * #732: delete one issue comment, named by its url (`…#issuecomment-<id>`, the shape
 * `gh issue view --json comments` reports) — returns {ok, stderr}. Used only to take back a grant
 * comment the reader would reject; a url carrying no id is a refusal, never a guess.
 */
function ghDeleteIssueComment(repo, url) {
  const m = /#issuecomment-(\d+)$/.exec(String(url || ''));
  if (!m) return { ok: false, code: 'no-id', stderr: `no comment id in ${JSON.stringify(url || '')}` };
  return ghApi(repo, ['-X', 'DELETE', `repos/{owner}/{repo}/issues/comments/${m[1]}`]);
}

/**
 * #357: the created-at timestamps of every `labeled` event for `label` on one issue (issue
 * events API, paginated), oldest-first — or null when the read failed. Null is "could not read",
 * never "no events": tools/lib/decision-record.js pairVerdict keeps an unread timeline
 * UNDETERMINED (surfaced as pending) rather than guessing.
 */
function ghIssueLabelEvents(repo, issueNum, label) {
  const r = ghApi(repo, [
    '--paginate', `repos/{owner}/{repo}/issues/${issueNum}/events`,
    '--jq', `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | .created_at`,
  ]);
  if (!r.ok) return null;
  return String(r.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
}

/**
 * #407: the actor login of every `labeled` event for `label` on one issue, oldest-first — or null
 * when the read failed ("could not read", never "nobody applied it"). tools/lib/trust-humans.js
 * labelApplierIsHuman reads the LAST one. Only called when a repo declares trust-humans.
 */
function ghIssueLabelActors(repo, issueNum, label) {
  const r = ghApi(repo, [
    '--paginate', `repos/{owner}/{repo}/issues/${issueNum}/events`,
    '--jq', `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | .actor.login`,
  ]);
  if (!r.ok) return null;
  return String(r.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
}

/**
 * The label names defined on a repo's tracker (`gh label list`), or null on any failure (gh
 * missing, no remote, network). Null means "could not read" — never "empty set", the same
 * contract as ghIssueView: a caller must not read absence as proof a label is missing.
 */
function ghListLabels(repo) {
  const r = gh(['label', 'list', '--limit', '500', '--json', 'name', '-q', '.[].name'], { cwd: repo });
  if (!r.ok) return null;
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

/**
 * `gh issue list --label <name> --state <state>` → array of parsed objects (the requested JSON
 * fields), or null on failure (gh missing, no remote, network). Null means "could not read" —
 * the same contract as ghIssueView; a caller must not read a failed call as "no issues".
 */
function ghIssueListByLabel(repo, label, state, fields) {
  const r = gh(['issue', 'list', '--label', label, '--state', state,
    '--json', fields.join(','), '--limit', '200'], { cwd: repo });
  if (!r.ok) return null;
  try { return JSON.parse(r.stdout); }
  catch (_) { return null; }
}

/**
 * #448: the open issues carrying `label`, as numbers, read through the REST issues list — NOT
 * search. `gh issue list --label` (ghIssueListByLabel above) is served by GraphQL `search(...)`,
 * whose index can lag a burst of closes and answer "0 open" for a label still on an open issue;
 * this endpoint reads the issues table directly. Pull requests share the endpoint and are dropped.
 * Null on any failure — "could not read", never "none open", same contract as ghIssueListByLabel.
 * Used as the confirming read before a `group:` label is deleted (group-labels.js
 * teardownSpentGroupLabel).
 */
function ghOpenIssueNumbersByLabel(repo, label) {
  const r = ghApi(repo, [
    '--method', 'GET', '--paginate', 'repos/{owner}/{repo}/issues',
    '-f', `labels=${label}`, '-f', 'state=open', '-f', 'per_page=100',
    '--jq', '.[] | select(.pull_request == null) | .number',
  ]);
  if (!r.ok) return null;
  return String(r.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).map(Number);
}

/**
 * `gh label delete <name> --yes` — returns {ok, stderr}. Deletes the LABEL OBJECT from the
 * repo's tracker, not one issue's use of it — every issue that carried it loses it. Callers
 * that mean "remove this label from one issue" want ghIssueEdit(..., ['--remove-label', name])
 * instead; this is only for tearing down a spent `group:<key>` label (CONVENTIONS.md §5).
 */
function ghLabelDelete(repo, name) {
  return gh(['label', 'delete', name, '--yes'], { cwd: repo });
}

/**
 * `gh label create <name> --color <color> --description <description>`, or the raw `run()`
 * result on failure (the label already exists, no auth, rate limit) — the caller (`colab labels
 * --ensure`, #206) decides what a failure means; this is a thin wrapper, same posture as
 * ghLabelDelete just above. No `--force`: overwriting an existing label's color/description is a
 * different, more destructive act than provisioning a MISSING one, and `--ensure`'s whole contract
 * is "create what's absent, never touch what's there" — the caller checks presence first via
 * ghListLabels and only calls this for a name confirmed missing.
 */
function ghLabelCreate(repo, name, color, description) {
  return gh(['label', 'create', name, '--color', color, '--description', description], { cwd: repo });
}

/**
 * `gh label list` WITH descriptions → [{ name, description }], or null on failure — the same
 * null-means-could-not-read contract as ghListLabels (which stays names-only for its many
 * callers). Only `colab labels --ensure` needs the text, to find a convention label whose
 * description has drifted from the handbook's (#364).
 */
function ghListLabelsDetailed(repo) {
  const r = gh(['label', 'list', '--limit', '500', '--json', 'name,description'], { cwd: repo });
  if (!r.ok) return null;
  try {
    const rows = JSON.parse(r.stdout);
    if (!Array.isArray(rows)) return null;
    return rows.map((l) => ({ name: String(l.name), description: typeof l.description === 'string' ? l.description : '' }));
  } catch (_) { return null; }
}

/**
 * `gh label edit <name> --description <text>` — returns {ok, stderr}. Rewrites ONE label's
 * description on the tracker; colour is deliberately never passed (#364 out of scope). Called
 * only by `colab labels --ensure --refresh-descriptions`, for a name ghListLabelsDetailed just
 * read with a differing description.
 */
function ghLabelEditDescription(repo, name, description) {
  return gh(['label', 'edit', name, '--description', description], { cwd: repo });
}

/**
 * CI verdict for a branch, judged by SHA rather than by recency (#92).
 *
 * The naive "read the newest run" reading breaks under the repo's own
 * `concurrency: { cancel-in-progress: true }`: two runs can race on one push, one gets cancelled by
 * design, and if THAT one happens to land last, the gate reports red while an identical run on the
 * exact same commit already passed. Nothing inside `colab ship` can clear that — the branch that
 * would produce a newer run is the one the gate is blocking — so it deadlocked every queued ship
 * until a human re-ran the cancelled workflow by hand.
 *
 * Ask the right question instead: does a completed, successful run exist for `branch`'s CURRENT
 * remote head? `git ls-remote` reads that head without touching local refs — this may run before
 * any fetch, mid-precondition. `-L limit` widens the window past "the latest row" because the
 * duplicate this exists for can be two runs deep.
 *
 * Returns { status, conclusion, sha, createdAt, databaseId, runCount }:
 *   - EVERY run at the head sha finished, and one succeeded → {status:'completed', conclusion:'success', sha}
 *   - the head sha has run(s) and no green verdict is owed → {status, conclusion} of the most
 *     informative one (a still-running row over a finished-but-failed/cancelled one), sha set.
 *     "No green verdict owed" covers both a sha where nothing succeeded AND a sha where something
 *     did but a sibling has not finished yet (#307) — the latter reads as still-running, not green.
 *   - the head sha has no run in the recent window     → {status:'none', conclusion:null, sha}
 *     (still not green — this is also how a billing-style fail-to-start reads: no run was ever
 *     created for the commit that would need one)
 *   - the branch does not exist on the remote (#301: the resolved one, `origin` in an origin repo), or `git`/`gh` failed → null
 * `runCount` (#176) is additive on every non-null branch — the number of workflow rows found at
 * that sha (0 for the 'none' case) — so a caller can report a verdict that names its own sample
 * size instead of a bare singular that hides how many workflows were actually consulted.
 *
 * A cancelled sibling of a passing run on the SAME sha is not evidence of anything — it is simply
 * not read, because the passing run for that sha is what answers the question. Any OTHER completed
 * conclusion sitting next to it is a different matter: `forSha` holds one row per workflow, and
 * green requires ALL of them to have succeeded (cancelled excepted), not merely one having
 * succeeded (#146/#162/#165) — checked BEFORE the success check below, so a `failure`, `timed_out`,
 * `action_required`, `startup_failure`, or any other not-success completed conclusion is never
 * masked by a passing sibling on the same sha. This is deliberately an ALLOWLIST (only `success` and
 * `cancelled` are not-bad) rather than a denylist of conclusion values as they get discovered —
 * #146 covered `failure` alone and #165 was filed the moment a second denylist entry was on the
 * table; inverting the quantifier once closes the whole family instead of chasing it value by value.
 *
 * That ALL-quantifier binds `status` exactly as it binds `conclusion` (#307), and for one reason:
 * a sibling that has not FINISHED has not passed — it can still fail. Applying the quantifier to
 * only one of the two fields made the same workflow gating when red and invisible when merely
 * unfinished, so a repo whose fast workflows (build, lint) finish ahead of its slow one (a
 * self-hosted test suite) read fully green for as long as the gap between them — tens of minutes
 * on the measured repo, with `colab ship`'s autonomy path trusting exactly this verdict. The
 * not-yet-finished sha therefore falls through to the still-running branch below, which is the
 * state `classifyCiRun` already knows how to handle: SELF_CLEARING (retry later), or HUMAN_GATED
 * when tools/lib/ci-verdict.js finds the run WEDGED rather than merely slow. Nothing here waits or
 * polls — it reports what is true at read time and lets the caller decide.
 */
function ghRunForSha(repo, branch, limit = 10, remote = remoteInfo(repo).name || 'origin', opts = {}) {
  const head = run('git', ['ls-remote', remote, `refs/heads/${branch}`], { cwd: repo });
  if (!head.ok) return null;
  const sha = (head.stdout.split('\n')[0] || '').split('\t')[0].trim();
  if (!sha) return null; // branch does not exist on the remote
  return ghRunForCommit(repo, branch, sha, limit, opts);
}

/**
 * The same per-sha verdict `ghRunForSha` computes for a branch's CURRENT remote head, generalized
 * to ANY sha reachable through `branch`'s workflow history (#293). `ghRunForSha` resolves its own
 * sha via `git ls-remote` — fine for "is this branch's head green", useless for "was the commit
 * this branch was CUT FROM green", which is almost never any branch's current head. Split out so
 * both callers share one allowlist rule (only `success`/`cancelled` are not-bad) rather than
 * silently drifting apart the way `shipCiCheck` and `ci-grant`'s red check once did (#155's frame).
 *
 * `branch` narrows the `gh run list` query exactly as it does in `ghRunForSha` (workflow runs list
 * by branch, not by sha) — pass the branch whose history `sha` lives on. For a base-sha check that
 * is almost always trunk, since the sha in question is the merge-base a feature branch was cut from.
 *
 * Returns the identical `{status, conclusion, sha, createdAt, databaseId, runCount}` shape as
 * `ghRunForSha` (see its doc comment for what each state means), or null on a `gh`/parse failure or
 * a missing `sha`. Never resolves `sha` itself — a caller with no sha to ask about has nothing to
 * pass here, unlike `ghRunForSha`'s branch-name convenience.
 */
/**
 * EVERY workflow run at one sha — the raw row list `ghRunForCommit` picks its single verdict from
 * (#321). Same query, same `--json` field set, same filter; split out so both share one filter
 * rather than drifting apart the way `shipCiCheck` and `ci-grant`'s red check once did.
 *
 * Returns the (possibly empty) array of rows at `sha`, or `null` on a `gh`/parse failure, a
 * missing `sha`, or a fallback window that filled without a verifying run (#887) — `null` is "the
 * read failed", never "no runs", exactly as it is for the singular function below.
 *
 * WHY A CALLER WOULD WANT ALL OF THEM. `ghRunForCommit` answers "is this sha green", for which one
 * picked row is the right answer. It is the WRONG answer for "which jobs are red at this sha": a
 * sha can carry several workflow runs, so building a red-job set from the one picked row could
 * miss a second failing workflow entirely. tools/lib/ci-cure.js's cure rule — condition 2b (#297)
 * and the #321 carve-out — needs the full set for exactly that reason, on both the red sha and the
 * branch head.
 */
function ghRunsForCommit(repo, branch, sha, limit = 10) {
  // #529: every row filter below is strict equality against a 40-hex head_sha. An abbreviated sha
  // would filter to [] — read by every caller as "no runs yet" — so resolve it, and when it cannot
  // be resolved answer null ("the read failed"), never an empty set.
  sha = fullSha(repo, sha);
  if (!sha) return null;

  // #495: one REST call (`actions/runs?head_sha=&branch=`) instead of `gh run list`'s two (runs +
  // workflows), and no `-L` window to fall out of. A rate limit is final — falling back would spend
  // two more calls on a quota that is already gone. Any other failure (an old gh, a test stub that
  // only answers `run list`, a non-GitHub remote) falls through to the `gh run list` read below.
  const rest = ghRunsAtShaRest(repo, sha, branch);
  if (rest.rows) return rest.rows;
  if (rest.rateLimited || rest.unread) return null; // #771: an unread supplement is a failed read, not a gh-run-list fallback

  // createdAt + databaseId are additive (#155): a NON-completed pick needs both to let a caller
  // judge whether it is merely slow or structurally WEDGED (tools/lib/ci-verdict.js) — createdAt for
  // the age backstop, databaseId to look up its jobs (ghRunJobs, below — a second call, made lazily
  // by the caller, never here: an ordinary green check must not pay for a read it never needs).
  const r = gh(['run', 'list', '--branch', branch, '-L', String(limit),
    // workflowName is additive (#338): `colab release cut`'s full-suite condition groups the rows by
    // workflow — a workflow whose only run at the sha was cancelled never ran its suite.
    // event is additive (#451): summarizeRunsForCommit drops `dynamic` rows (workflows the repo
    // does not own) before it computes a verdict, and can only do that if the row says so.
    // workflowDatabaseId is additive (#510): the cure rule's same-workflow test reads the workflow's
    // id, never its display name; mapped to `workflowId`, the name the REST row (ci-wait restRow) uses.
    // updatedAt is additive (#555): a finished run's completion time, the lone-member wait's anchor.
    // headBranch is additive (#705): the ref the concurrency-queue read (ghActiveRunsOfWorkflow) keys on.
    // attempt is additive (#730): a cancelled run whose one re-run is spent (attempt > 1) is red to the
    // reviewer grant (ci-cure.js spentCancelledRuns); the REST row carries it as run_attempt.
    // startedAt is additive (#833): the current attempt's start, which the wedge age is measured from.
    '--json', 'headSha,status,conclusion,createdAt,startedAt,updatedAt,databaseId,workflowName,workflowDatabaseId,event,headBranch,attempt'], { cwd: repo });
  if (!r.ok) return null;
  let runs;
  try { runs = JSON.parse(r.stdout); } catch (_) { return null; }
  if (!Array.isArray(runs)) return null;
  const forSha = runs.filter((x) => x && x.headSha === sha)
    .map(({ workflowDatabaseId, ...x }) => ({ ...x, workflowId: workflowDatabaseId ?? null }));
  // #887: a window that came back FULL without a verifying event among the sha's rows is unread —
  // the verifying run may sit below the window's edge (a trunk quiet enough to be crowded by
  // `schedule` / `issues` rows), so calling it "no run at this sha" would be a lie.
  if (runs.length >= limit && !forSha.some(isVerifyingRunRow)) return null;
  // #413: an empty filter over a sha that HAS a green run was measured intermittently and never
  // reproduced. Opt-in trace of what the read actually returned, so the next occurrence says
  // whether gh answered nothing, answered other shas, or failed in a way that parsed as [].
  if (forSha.length === 0 && process.env.COLAB_DEBUG_CI) {
    const heads = runs.slice(0, 5).map((x) => (x && x.headSha ? String(x.headSha).slice(0, 7) : '?')).join(',');
    process.stderr.write(`colab debug-ci: gh run list --branch ${branch} -L ${limit} → ok=${r.ok} rows=${runs.length} ` +
      `none at ${String(sha).slice(0, 7)} (first heads: ${heads || '-'})\n`);
  }
  return forSha;
}

/**
 * #495: `gh api -i <path>`, optionally conditional (`If-None-Match: <etag>`). Returns the
 * classified response from tools/lib/ci-wait.js: `{ kind: ok|not-modified|rate-limited|error,
 * status, etag, json?, detail? }`. A 304 does not count against the REST primary rate limit, so a
 * poller that sends its last ETag pays for a read only when something changed. gh exits 1 on a 304
 * and still prints the head to stdout (measured), so the head is parsed whatever the exit code.
 */
function ghApiConditional(repo, apiPath, etag) {
  const ciWait = require('./ci-wait');
  const args = ['api', '-i', ...(etag ? ['-H', `If-None-Match: ${etag}`] : []), apiPath];
  // #887: a saturated per-sha read can pass 1 MiB (measured: 87 runs, ~1.28 MB); spawnSync's
  // default buffer would kill `gh` with ENOBUFS and turn a readable answer into "read failed".
  const r = gh(args, { cwd: repo, timeoutMs: 60000, maxBuffer: DIFF_MAX_BUFFER });
  const http = ciWait.parseHttp(r.stdout);
  return ciWait.classifyResponse({ ...http, stderr: r.stderr });
}

/**
 * #529: `sha` as the full 40-hex object name the Actions API reports as `head_sha`, or null. A
 * 40-hex value passes through (lowercased) without a local lookup — the commit may exist only on
 * the remote. Anything shorter is resolved with `git rev-parse --verify <sha>^{commit}` in `repo`;
 * unresolvable (unknown here, or ambiguous) is null. Never a prefix match: a short sha can be
 * ambiguous across runs, and a match against the wrong run is worse than a refusal.
 */
function fullSha(repo, sha) {
  const s = String(sha || '').trim();
  if (/^[0-9a-f]{40}$/i.test(s)) return s.toLowerCase();
  if (!/^[0-9a-f]{4,39}$/i.test(s)) return null;
  const r = git(['rev-parse', '--verify', '--quiet', `${s}^{commit}`], repo);
  const out = r.ok ? r.stdout.trim() : '';
  return /^[0-9a-f]{40}$/.test(out) ? out : null;
}

/**
 * Every workflow run at `sha` in ONE REST call (#495) — `actions/runs?head_sha=<sha>[&branch=<b>]`,
 * rows in `gh run list --json` shape. Returns `{ rows }` on success, `{ rateLimited: true }` on a
 * rate limit, `{}` on any other failure (the caller decides whether to fall back).
 *
 * #651: an EMPTY filtered answer is not believed on its own. The forge's filter index was measured
 * returning `total_count: 0` for both `head_sha=` and `branch=` about 10 hours after the runs
 * finished, while the unfiltered listing held them (green). Read that way, a green trunk is "CI is
 * not wired" (HUMAN_GATED). So an empty answer is re-read from the unfiltered listing, filtered
 * here by the same two keys (UNFILTERED_RUN_PAGES pages at most). Rows found that way carry
 * `readVia: 'unfiltered-listing'`, so the verdict can say how it was read. Nothing found either:
 * the empty set stands, and the read still fails closed.
 */
function ghRunsAtShaRest(repo, sha, branch) {
  sha = fullSha(repo, sha); // #529: the API's head_sha is 40-hex; an abbreviated one matches no row
  if (!sha) return {};
  const ciWait = require('./ci-wait');
  const q = `head_sha=${encodeURIComponent(sha)}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}&per_page=100`;
  const r = ghApiConditional(repo, `repos/{owner}/{repo}/actions/runs?${q}`);
  if (r.kind === 'rate-limited') return { rateLimited: true, detail: r.detail };
  if (r.kind !== 'ok' || !r.json || !Array.isArray(r.json.workflow_runs)) {
    // #887: only an answer that never spoke HTTP may fall through to `gh run list` below — an old
    // gh without `api -i`, or a test stub that answers `run list` only. A real HTTP failure (a 4xx,
    // or a 2xx whose body was cut off or unparseable) is "the read failed", never "no run".
    if (r.kind === 'error' && r.status == null) return {};
    return { unread: true, detail: `runs read failed (${r.detail || r.kind})` };
  }
  let rows = r.json.workflow_runs.map(ciWait.restRow).filter((x) => x.headSha === sha);
  // #771: a page the sha's runs overflow (total_count > what came back) is full of whatever is
  // NEWEST at the sha — on a quiet trunk an hourly `schedule` workflow — and the verifying run, which
  // is the OLDEST, is on a page never read. Ask for the verifying events by name instead.
  if (Number(r.json.total_count) > r.json.workflow_runs.length) {
    const sup = ghRunsAtShaByEvent(repo, sha, branch);
    if (sup.rateLimited || sup.unread) return sup;
    rows = mergeRunRows(rows, sup.rows);
  }
  if (rows.length) return { rows };
  const fb = ghRunsAtShaUnfiltered(repo, sha, branch);
  if (fb.rateLimited || fb.unread) return fb;
  return { rows: fb.rows && fb.rows.length ? fb.rows : rows };
}

/**
 * #771: the events whose runs can verify a sha, read by name when a per-sha read is SATURATED. The
 * verifying set the verdict counts (verify-runs.js) plus `workflow_dispatch`, which the lost-push
 * rescue (#567) counts when a push-verifying workflow has no push run. `schedule` is never here: it
 * is the crowd being got past. A workflow that `ship-gate-workflows` names but triggers on another
 * event is not reached by this supplement.
 */
function saturationEvents() {
  return [...require('./verify-runs').VERIFYING_EVENTS, 'workflow_dispatch'];
}

/**
 * #887: can this row's event VERIFY the code (or is the field absent — absence never excludes a
 * row, as in isRepoOwnedRun)? `schedule` / `issues` / `workflow_run` rows are the crowd a full
 * window is made of; they do not tell whether the sha's verifying run sits below the window's edge.
 */
function isVerifyingRunRow(x) {
  return !!x && (!x.event || saturationEvents().includes(x.event));
}

/** #771: `a` plus the rows of `b` whose run id `a` does not hold, in order. */
function mergeRunRows(a, b) {
  const seen = new Set(a.map((x) => x.databaseId));
  return [...a, ...(b || []).filter((x) => !seen.has(x.databaseId))];
}

/**
 * #771: the runs at `sha` of each verifying event, one REST read per event (`event=<e>`, 100 a page).
 * Only called once the plain read overflowed, so an ordinary read pays nothing. Fails closed: an
 * event whose read fails other than by rate limit yields `{ unread: true }` — the caller reads that
 * as "the read failed", never as "no run", because a missing event is exactly what hid the verifying
 * run in the first place. Returns `{ rows }`, `{ rateLimited: true }` or `{ unread: true }`.
 */
function ghRunsAtShaByEvent(repo, sha, branch) {
  const ciWait = require('./ci-wait');
  let rows = [];
  for (const ev of saturationEvents()) {
    const q = `head_sha=${encodeURIComponent(sha)}&event=${ev}${branch ? `&branch=${encodeURIComponent(branch)}` : ''}&per_page=100`;
    const r = ghApiConditional(repo, `repos/{owner}/{repo}/actions/runs?${q}`);
    if (r.kind === 'rate-limited') return { rateLimited: true, detail: r.detail };
    if (r.kind !== 'ok' || !r.json || !Array.isArray(r.json.workflow_runs)) return { unread: true, detail: `event=${ev} read failed` };
    rows = mergeRunRows(rows, r.json.workflow_runs.map(ciWait.restRow).filter((x) => x.headSha === sha));
  }
  return { rows };
}

/** #651: how many pages (100 runs each, newest first) the unfiltered re-read may spend. */
const UNFILTERED_RUN_PAGES = 3;
/** #651: a run is never created before its commit. This margin absorbs committer-clock skew. */
const UNFILTERED_SKEW_MS = 60 * 60 * 1000;

/**
 * #651: the runs at `sha` (and on `branch`, when given) read from the UNFILTERED `actions/runs`
 * listing, filtered here by the same keys the server filter would have used. Bounded: at most
 * UNFILTERED_RUN_PAGES pages. It stops early on a short page, and on a page whose oldest run was
 * created before the commit, with UNFILTERED_SKEW_MS of margin. A sha with no run yet usually
 * costs one extra read, because page 1 already reaches back past the commit. Returns `{ rows }`
 * (possibly empty), `{ rateLimited: true }`, `{ unread: true }` when a page failed for any reason
 * other than an old `gh` (#887), or `{}` when an old `gh` (no HTTP answer) read no page.
 */
function ghRunsAtShaUnfiltered(repo, sha, branch) {
  const ciWait = require('./ci-wait');
  const born = commitTimeMs(repo, sha);
  const floor = born == null ? null : born - UNFILTERED_SKEW_MS;
  const found = [];
  let readAny = false;
  let unreadDetail = null;
  for (let page = 1; page <= UNFILTERED_RUN_PAGES; page++) {
    const r = ghApiConditional(repo, `repos/{owner}/{repo}/actions/runs?per_page=100&page=${page}`);
    if (r.kind === 'rate-limited') return { rateLimited: true, detail: r.detail };
    if (r.kind !== 'ok' || !r.json || !Array.isArray(r.json.workflow_runs)) {
      // #887: an old gh (no HTTP answer at all) lets the caller fall back; a real HTTP failure on
      // any page makes the listing INCOMPLETE — "the read failed", never "nothing there".
      if (!(r.kind === 'error' && r.status == null)) unreadDetail = `unfiltered listing read failed (${r.detail || r.kind})`;
      break;
    }
    readAny = true;
    const raw = r.json.workflow_runs;
    for (const x of raw) {
      if (!x || x.head_sha !== sha) continue;
      if (branch && x.head_branch !== branch) continue;
      found.push({ ...ciWait.restRow(x), readVia: 'unfiltered-listing' });
    }
    if (raw.length < 100) break;
    const oldest = raw.reduce((m, x) => {
      const t = x && x.created_at ? Date.parse(x.created_at) : NaN;
      return Number.isFinite(t) && (m === null || t < m) ? t : m;
    }, null);
    if (floor != null && oldest != null && oldest < floor) break;
  }
  if (unreadDetail) return { unread: true, detail: unreadDetail };
  return readAny ? { rows: found } : {};
}

/** Is a `gh` binary on PATH (#495)? No API call — cached per process. The credential is proven by
 * the first real read, not by a probe in front of it (`gh auth status` costs a REST + a GraphQL). */
let _ghInstalled;
function ghInstalled() {
  if (_ghInstalled === undefined) _ghInstalled = gh(['--version']).ok;
  return _ghInstalled;
}

/**
 * Every run on `ref` at `sha`, WITH its `attempt` (#373). A sibling of ghRunsForCommit, not a change
 * to its field list: batch landing needs the attempt number to enforce "re-run a red:infra ONCE", and
 * nothing else reads it. Null on a gh/parse failure or a missing sha — never "no runs".
 */
function ghRunsForRef(repo, ref, sha, limit = 20) {
  if (!sha) return null;
  // event is additive (#801): the batch verdict must judge the same run set ci-wait does (#503), and
  // setAsideReason can only set a row aside by trigger when the row carries its `event`. Without it a
  // workflow_dispatch run of a non-privileged workflow counted at the batch head.
  const r = gh(['run', 'list', '--branch', ref, '-L', String(limit),
    '--json', 'headSha,status,conclusion,createdAt,updatedAt,databaseId,workflowName,event,attempt'], { cwd: repo });
  if (!r.ok) return null;
  let runs;
  try { runs = JSON.parse(r.stdout); } catch (_) { return null; }
  if (!Array.isArray(runs)) return null;
  return runs.filter((x) => x && x.headSha === sha);
}

/**
 * #723: the repo's workflows as a Map of file path → `{ state, id, name }` — one REST call. `state`
 * (`active`, `disabled_manually`, …): a disabled workflow never gets a run, so it is never expected at
 * a head. `id` / `name` are how its runs identify it (a run's `workflow_id`, its `name`). Null on any
 * failure: the caller then takes every workflow as active and matches runs by the definition's name.
 */
function ghWorkflowStates(repo) {
  const r = gh(['api', 'repos/{owner}/{repo}/actions/workflows?per_page=100'], { cwd: repo });
  if (!r.ok) return null;
  let j;
  try { j = JSON.parse(r.stdout); } catch (_) { return null; }
  if (!j || !Array.isArray(j.workflows)) return null;
  const m = new Map();
  for (const w of j.workflows) if (w && w.path) m.set(w.path, { state: w.state || null, id: w.id ?? null, name: w.name || null });
  return m;
}

function ghRunForCommit(repo, branch, sha, limit = 10, opts = {}) {
  return summarizeRunsForCommit(ghRunsForCommit(repo, branch, sha, limit), sha, opts);
}

/**
 * Every run at `sha` read by commit, not by branch recency (#339): `colab release finalize` checks
 * a candidate that may be days and many trunk runs old, which a `--branch main -L 10` window no
 * longer reaches. Same row shape as ghRunsForCommit; null on failure.
 *
 * #654: `--commit` reads the same forge filter index #651 measured empty, so an EMPTY answer gets
 * the same re-read from the bounded unfiltered listing (any branch — this read never had a branch
 * key). Rows found that way carry `readVia: 'unfiltered-listing'`, which summarizeRunsForCommit
 * passes on to the verdict. Nothing there either (or the re-read is unreadable): the empty set stands.
 */
function ghRunsAtCommit(repo, sha, limit = 100) {
  if (!sha) return null;
  // updatedAt is additive (#566): release finalize places a run around the candidate's cut instant.
  const r = gh(['run', 'list', '--commit', sha, '-L', String(limit),
    '--json', 'headSha,status,conclusion,createdAt,startedAt,updatedAt,databaseId,workflowName,event,headBranch'], { cwd: repo });
  if (!r.ok) return null;
  let runs;
  try { runs = JSON.parse(r.stdout); } catch (_) { return null; }
  if (!Array.isArray(runs)) return null;
  let rows = runs.filter((x) => x && x.headSha === sha);
  // #771: a window that came back FULL may be all `schedule` rows with the verifying run past its
  // edge. Read each verifying event by name; a failed one is an unread sha (null), never "no run".
  if (runs.length >= limit) {
    for (const ev of saturationEvents()) {
      const s = gh(['run', 'list', '--commit', sha, '--event', ev, '-L', String(limit),
        '--json', 'headSha,status,conclusion,createdAt,startedAt,updatedAt,databaseId,workflowName,event,headBranch'], { cwd: repo });
      if (!s.ok) return null;
      let more;
      try { more = JSON.parse(s.stdout); } catch (_) { return null; }
      if (!Array.isArray(more)) return null;
      rows = mergeRunRows(rows, more.filter((x) => x && x.headSha === sha));
    }
  }
  if (rows.length) return rows;
  const full = fullSha(repo, sha);
  if (full !== sha) return rows; // an abbreviated sha would match no fallback row against `sha` anyway
  const fb = ghRunsAtShaUnfiltered(repo, full, null);
  if (fb.unread) return null; // #887: the re-read failed; the empty set is not evidence of "no run"
  return fb.rows && fb.rows.length ? fb.rows.slice(0, limit) : rows;
}

/**
 * ghRunForCommit's verdict over a BY-COMMIT read (#413) — every run at `sha` whatever ref it ran
 * on, instead of `--branch <ref> -L N`. The second opinion `colab ship` asks for before it calls an
 * empty trunk read `none`: the branch-filtered list was measured returning nothing for a trunk sha
 * whose green run existed, and clearing on its own a minute later. Null on failure, as elsewhere.
 */
function ghRunForCommitAnyRef(repo, sha, limit = 50, opts = {}) {
  return summarizeRunsForCommit(ghRunsAtCommit(repo, sha, limit), sha, opts);
}

/**
 * Committer time of `sha` in epoch ms, or null when the object is not local or git failed (#413).
 * The committer time of a trunk squash is the moment it was merged, so this is how young a trunk
 * sha is — the window in which "no run yet" is the ordinary state, not a missing workflow.
 */
function commitTimeMs(repo, sha) {
  if (!sha) return null;
  const r = run('git', ['show', '-s', '--format=%ct', sha], { cwd: repo });
  if (!r.ok) return null;
  const n = Number(r.stdout.trim());
  return Number.isFinite(n) && n > 0 ? n * 1000 : null;
}

/**
 * Runs on `branch` created on or after `sinceDay` (YYYY-MM-DD; a caller filters the exact instant
 * locally) — #339's trunk-green-throughout read. Returns { runs, truncated } or null on failure;
 * `truncated` is true when the read filled its limit, which a caller must treat as unread.
 */
function ghRunsSince(repo, branch, sinceDay, limit = 1000) {
  const r = gh(['run', 'list', '--branch', branch, '--created', `>=${sinceDay}`, '-L', String(limit),
    '--json', 'headSha,status,conclusion,createdAt,databaseId,workflowName,event'], { cwd: repo });
  if (!r.ok) return null;
  let runs;
  try { runs = JSON.parse(r.stdout); } catch (_) { return null; }
  if (!Array.isArray(runs)) return null;
  return { runs, truncated: runs.length >= limit };
}

/**
 * #451: a run whose `event` is `dynamic` comes from a workflow the repo does not own — GitHub's
 * dynamic workflows (Dependabot Updates, code scanning default setup, …), which never execute the
 * code at the sha they are filed against. Such a row is not evidence about that sha, so it is
 * dropped before any verdict is computed. A row with no `event` field (an older read, a hand-built
 * fixture) is kept: absence of the field never excludes anything.
 */
function isRepoOwnedRun(x) {
  return !(x && x.event === 'dynamic');
}

/** The dropped rows, in the compact shape a verdict detail names them by. */
function excludedRunSummary(rows) {
  return rows.map((x) => ({
    workflowName: x.workflowName || null, status: x.status || null,
    conclusion: x.conclusion || null, databaseId: x.databaseId || null,
    ...(x.setAsideWhy ? { why: x.setAsideWhy } : {}),
  }));
}

/**
 * ghRunForCommit's pick, over rows already read (null in -> null out).
 *
 * #451: rows from workflows the repo does not own (`event: dynamic`) are dropped first; when any
 * were, the result carries an additive `excluded` list naming them, so a caller can say what it
 * did not count. When nothing is left the sha reads `none`, exactly as if no run had existed —
 * a repo-owned red is never affected, since only `dynamic` rows are dropped.
 *
 * #461: the repo-owned rows are then reduced to the newest run per workflow (newestRunPerWorkflow,
 * below); the rows that reduction set aside ride along as an additive `superseded` list, same shape
 * as `excluded`, present only when non-empty. Every quantifier below runs over the reduced set.
 *
 * #503: `opts.verifying` (a tools/lib/verify-runs.js policy, `{gate, ignore}`) narrows the owned rows
 * to the runs that VERIFY the code — push / pull-request triggered, or the declared set — BEFORE the
 * per-workflow reduction; the rest (a `workflow_run` release, a scheduled finalize, a deploy) ride
 * along as `setAside`, each with its reason. #567: a `workflow_dispatch` run the policy's
 * `dispatchVerifies` resolver rescues (lost push event) is counted and named in `dispatchCounted`. Opt-in: without `opts.verifying` nothing changes, so
 * readers that never asked (release finalize, ci-grant) read exactly as before.
 *
 * #688: a workflow whose every run at the sha was skipped is then set aside beside a run that can
 * verify the code (setAsideWhollySkipped, below); the rows ride along as `skippedOnly`, and `allSkipped`
 * says nothing but such workflows ran here. `runCount` no longer counts them (#461's rule).
 *
 * #723: `opts.expected` (verify-runs.js `expectedWorkflows(...).expected`, `[{name, path, dispatch}]`)
 * names the workflows that SHOULD have a run at the sha. One with no counted row there rides along as
 * `missing` (same entries), present only when non-empty. The summary's status and conclusion are left
 * exactly as the runs that exist make them — a caller that asked for `expected` reads `missing` and
 * holds a would-be green (ci-wait.runState, stale-base.githubBranchHeadRedVerdict). Measured: only a
 * small `instruction-files` workflow ran at a branch head, the repo's CI never got a run there, and the
 * head read green from that one unrelated run.
 */
function summarizeRunsForCommit(allForSha, sha, opts = {}) {
  if (allForSha === null) return null;
  const dropped = allForSha.filter((x) => !isRepoOwnedRun(x));
  let owned = dropped.length ? allForSha.filter(isRepoOwnedRun) : allForSha;
  let setAside = [];
  let dispatchCounted = [];
  if (opts && opts.verifying) {
    const split = require('./verify-runs').splitVerifying(owned, opts.verifying);
    owned = split.counted;
    setAside = split.setAside;
    dispatchCounted = split.dispatchCounted || [];
  }
  const missing = missingExpected(owned, opts && opts.expected);
  const { heads, superseded } = newestRunPerWorkflow(owned);
  const { judged, skippedOnly, allSkipped } = setAsideWhollySkipped(heads, superseded, opts && opts.verifying);
  const extra = {
    ...(dropped.length ? { excluded: excludedRunSummary(dropped) } : {}),
    ...(superseded.length ? { superseded: excludedRunSummary(superseded) } : {}),
    ...(skippedOnly.length ? { skippedOnly: excludedRunSummary(skippedOnly) } : {}),
    ...(allSkipped ? { allSkipped: true } : {}),
    ...(setAside.length ? { setAside: excludedRunSummary(setAside) } : {}),
    ...(dispatchCounted.length ? { dispatchCounted: excludedRunSummary(dispatchCounted) } : {}),
    ...(missing.length ? { missing: missing.map((e) => ({ name: e.name, path: e.path || null, dispatch: !!e.dispatch, ...(e.id != null ? { id: e.id } : {}) })) } : {}),
    // #691: opt-in (`opts.finishedRed`), so no reader that never asked sees a new field — every
    // JUDGED run that finished red: completed, and not success, cancelled or skipped (neither of
    // those two executed anything). The summary's single `conclusion` names only the first not-green
    // row it meets, which can be a `skipped` one beside a real failure; a caller asking "did any run
    // finish red here" reads this list instead. Absent when none did.
    ...(opts && opts.finishedRed && judged.some(isFinishedRed) ? { finishedRed: excludedRunSummary(judged.filter(isFinishedRed)) } : {}),
    // #736: opt-in (`opts.heads`) — the JUDGED heads themselves (newest run per counted workflow, the
    // wholly skipped set aside), so the release-only door can tell which workflow made the sha red.
    // Absent unless asked, exactly like `finishedRed`.
    ...(opts && opts.heads ? { heads: excludedRunSummary(judged) } : {}),
    // #651: the rows came from the unfiltered listing because the forge's filter index was empty.
    ...(allForSha.some((x) => x && x.readVia === 'unfiltered-listing') ? { readVia: 'unfiltered-listing' } : {}),
  };
  const r = summarizeRepoOwnedRuns(judged, sha);
  return { ...r, ...extra };
}

/**
 * #723: the expected workflows with no counted row at the sha. A row stands for an expected workflow
 * when its workflow FILE id matches (`workflowId`, the workflows API's id), or its name matches the
 * definition's or the API's. A row carrying neither a name nor an id cannot be told apart from any
 * workflow, so its presence means nothing is called missing — absence of a field never adds a hold,
 * the same rule as everywhere above.
 */
function missingExpected(rows, expected) {
  const exp = Array.isArray(expected) ? expected.filter((e) => e && e.name) : [];
  if (!exp.length) return [];
  if (rows.some((x) => x && !x.workflowName && (x.workflowId === undefined || x.workflowId === null))) return [];
  const stands = (x, e) => !!x && ((e.id != null && x.workflowId != null && Number(x.workflowId) === Number(e.id))
    || x.workflowName === e.name || (!!e.apiName && x.workflowName === e.apiName));
  return exp.filter((e) => !rows.some((x) => stands(x, e)));
}

/** #691: a run that ran and failed — completed, and not success, cancelled or skipped. */
function isFinishedRed(x) {
  return !!x && x.status === 'completed' && x.conclusion !== 'success' && x.conclusion !== 'cancelled' && x.conclusion !== 'skipped';
}

/** Sort key for "which run of one workflow is newer": createdAt, then databaseId; null = unknown. */
function runRecency(x) {
  const t = x && x.createdAt ? Date.parse(x.createdAt) : NaN;
  const id = x && x.databaseId != null ? Number(x.databaseId) : NaN;
  return { t: Number.isFinite(t) ? t : null, id: Number.isFinite(id) ? id : null };
}

/** True when `a` is provably newer than `b`; false when older OR when neither key can tell. */
function isNewerRun(a, b) {
  const ra = runRecency(a); const rb = runRecency(b);
  if (ra.t !== null && rb.t !== null && ra.t !== rb.t) return ra.t > rb.t;
  if (ra.id !== null && rb.id !== null && ra.id !== rb.id) return ra.id > rb.id;
  return false;
}

/**
 * #461: each workflow is judged by its NEWEST run at the sha — an earlier attempt of the SAME
 * workflow that a later one superseded no longer vetoes it. Measured: a `workflow_run`-triggered
 * workflow fired once per CI attempt at one trunk sha; the two red CI attempts gave it two
 * `skipped` runs, the green third attempt a `success`, and the two stale rows held the sha
 * not-green forever (a re-run replays the original payload and skips again).
 *
 * Grouped by workflow IDENTITY, not a bare name (#804): ci-cure.js `workflowKey` — the workflow FILE's
 * id when the row carries one, its name (`workflowName`, the run's TITLE) when it does not. A
 * `run-name:` may put the ref in the title, so two rows of ONE workflow at one sha can differ by title;
 * a name-only grouping judged them as two workflows (a stale red beside the re-run's green). A row that
 * identifies no workflow (no id, no name — an older read, a hand-built fixture) is its own group:
 * absence of the field never collapses anything, so every verdict that could be computed before #461
 * without the field is computed identically now. Rows of DIFFERENT workflows are never reduced: a
 * failing workflow beside a passing one still reads not-green (#146/#162).
 *
 * `cancelled` never supersedes: a cancelled run executed nothing and has always been neutral here
 * (#92), so it cannot stand for its workflow while that workflow has any non-cancelled run at the
 * sha — otherwise a cancel-in-progress straggler created after the passing run would turn #92's
 * green back into "every run was cancelled". It still counts when it is all a workflow has.
 *
 * #514: `skipped` is neutral in exactly the same way. A run whose every job was skipped executed
 * nothing (a same-repo `pull_request` run gated off by a fork-PR `if:`, a `workflow_run` that
 * declined), so a newer `skipped` row never stands for a workflow that has a run that ran: push
 * `failure` + newer `skipped` reads red, push `success` + newer `skipped` reads green. A workflow
 * whose runs are ALL skipped is setAsideWhollySkipped's question (#688).
 *
 * Newest = later createdAt, then higher databaseId; when neither key separates two rows, gh's
 * newest-first order decides (the first row seen is kept). An unfinished newest run still blocks
 * green (#307): it is the head, so the all-finished quantifier sees it.
 *
 * Returns the heads in their original order (callers' newest-first `forSha[0]` pick relies on it)
 * plus the rows they superseded.
 */
/** Conclusions of a run that executed nothing — never chosen over a run that did (#92, #514). */
const NEUTRAL_RUN = new Set(['cancelled', 'skipped']);

function newestRunPerWorkflow(rows) {
  const { workflowKey } = require('./ci-cure'); // #804: lazy, like this module's other lib deps
  const best = new Map();
  rows.forEach((x, i) => {
    const key = workflowKey(x);
    if (key === null) return;
    const cur = best.get(key);
    if (cur === undefined) { best.set(key, i); return; }
    const c = rows[cur];
    const xNeutral = NEUTRAL_RUN.has(x.conclusion);
    const cNeutral = NEUTRAL_RUN.has(c.conclusion);
    if (xNeutral !== cNeutral) { if (cNeutral) best.set(key, i); return; }
    if (isNewerRun(x, c)) best.set(key, i);
  });
  const heads = []; const superseded = [];
  rows.forEach((x, i) => {
    const key = workflowKey(x);
    if (key === null || best.get(key) === i) heads.push(x); else superseded.push(x);
  });
  return { heads, superseded };
}

/**
 * #688: a NAMED workflow whose every run at the sha concluded `skipped` executed nothing, so it does
 * not decide the sha once another run there can. Measured: a workflow with every job gated on an
 * unset repository variable fires on a trunk push, concludes `skipped`, and the sha read
 * `conclusion=skipped` beside a green CI — every later ship refused, by a merge that passed every
 * check. The rest of the heads then decide as usual: success is green, a failure is named, a run in
 * flight is pending (a skipped sibling used to read red while CI ran), cancelled-only is #628's.
 *
 * Nothing is set aside when:
 *   - no other head can verify the code. All-skipped stays not-green (#514): nothing verified it.
 *     With no policy, only a verifying trigger counts, so a `workflow_run` success never carries a
 *     skipped CI; with one, its counted rows are already that set.
 *   - `ship-gate-workflows` is declared. That list says exactly these workflows must count, so a
 *     skip there is the owner's named gate not running.
 *   - the workflow has a `cancelled` attempt at the sha: a run started and never finished (#628).
 *   - the row identifies no workflow (no id, no name): it cannot be told apart from a straggler of
 *     another run (#92).
 *
 * `allSkipped` marks a sha where such workflows are all that exist, whichever of the above held:
 * nothing ran there, which is not a red, so the docs-only door (#606) may read past it.
 */
function setAsideWhollySkipped(heads, superseded, policy) {
  const { workflowKey } = require('./ci-cure'); // #804: same workflow identity as the grouping above
  const isSkipped = (x) => !!x && x.status === 'completed' && x.conclusion === 'skipped';
  const otherAttempt = new Set(superseded.filter((x) => x && !isSkipped(x) && workflowKey(x) !== null).map(workflowKey));
  const wholly = heads.filter((x) => isSkipped(x) && workflowKey(x) !== null && !otherAttempt.has(workflowKey(x)));
  const allSkipped = wholly.length > 0 && wholly.length === heads.length;
  const unchanged = { judged: heads, skippedOnly: [], allSkipped };
  if (!wholly.length || allSkipped || (policy && policy.gate)) return unchanged;
  const rest = heads.filter((x) => !wholly.includes(x));
  const canVerify = policy ? () => true : (x) => require('./verify-runs').setAsideReason(x, null) === null;
  if (!rest.some(canVerify)) return unchanged;
  return { judged: rest, skippedOnly: wholly, allSkipped: false };
}

function summarizeRepoOwnedRuns(forSha, sha) {
  if (forSha.length === 0) return { status: 'none', conclusion: null, sha, createdAt: null, databaseId: null, runCount: 0 };

  // runCount (#176) is additive: how many sibling workflow rows exist at this sha, so a caller can
  // report "N runs at <sha>: all success" instead of a singular verdict that hides how many
  // workflows actually agreed. It is the row count BEFORE any of the picks below, not "how many
  // succeeded" — the picked row already tells the caller the conclusion; this tells it the sample size.
  // Since #461 that is the count of rows JUDGED (one per named workflow, after superseded attempts
  // are set aside) — "3 runs: all success" must never count two skipped attempts it did not judge.
  const runCount = forSha.length;

  // A completed sibling whose conclusion is anything but success or cancelled makes the sha
  // not-green, regardless of any sibling that succeeded — checked BEFORE the success check below,
  // so it is never masked by a passing one on the same sha.
  const notGreen = forSha.find(
    (x) => x.status === 'completed' && x.conclusion !== 'success' && x.conclusion !== 'cancelled',
  );
  if (notGreen) return { status: 'completed', conclusion: notGreen.conclusion, sha, createdAt: notGreen.createdAt || null, databaseId: notGreen.databaseId || null, runCount };

  // #628: a NAMED workflow whose head is `cancelled` has no run at this sha that ran to the end —
  // newestRunPerWorkflow never lets a cancelled row stand for a workflow that has a non-neutral
  // run (#92), so a cancelled head means cancelled is all it has. That workflow verified nothing,
  // and a sibling workflow's success must not carry the verdict for it. Measured: the only test
  // workflow at a trunk head hung and was cancelled, and the head read GREEN on a lint workflow's
  // success. Unnamed rows (older reads, hand-built fixtures) stay neutral exactly as before — they
  // cannot be told apart from a superseded straggler of a passing run, which is #92's case.
  const cancelledOnly = forSha.find((x) => x && x.workflowName && x.status === 'completed' && x.conclusion === 'cancelled');
  if (cancelledOnly) {
    return {
      status: 'completed', conclusion: 'cancelled', sha, createdAt: cancelledOnly.createdAt || null,
      databaseId: cancelledOnly.databaseId || null, runCount,
      cancelledOnly: { workflowName: cancelledOnly.workflowName, databaseId: cancelledOnly.databaseId || null },
    };
  }

  // A green verdict is owed only when EVERY sibling at this sha has finished (#307). A row that is
  // still queued/in_progress has not passed — it has not run — so picking the first completed
  // success here would stamp `runCount` (the FULL sibling count) onto a verdict that inspected one
  // row. Same all-quantifier as `notGreen` above, on `status` instead of `conclusion`; when it does
  // not hold, control reaches the still-running pick below.
  const allFinished = forSha.every((x) => x.status === 'completed');
  const success = allFinished ? forSha.find((x) => x.conclusion === 'success') : null;
  if (success) return { status: 'completed', conclusion: 'success', sha, createdAt: success.createdAt || null, databaseId: success.databaseId || null, runCount };

  // No green verdict is owed for this sha — either nothing succeeded, or something did while a
  // sibling is still unfinished (#307). Report the most informative row: a run still in flight (the
  // sha may yet go green) over a finished-but-not-successful one (gh returns newest-first, so
  // forSha[0] is the newest remaining row either way).
  const pending = forSha.find((x) => x.status !== 'completed');
  const pick = pending || forSha[0];
  // #705: a still-running pick carries its workflow id and ref, when the row had them, so the wedge
  // read can ask whether it is only queued behind an older run of the same workflow on the same ref
  // (its concurrency group) — additive, and absent on rows that never had them.
  const queueKeys = pending ? {
    ...(pick.startedAt ? { startedAt: pick.startedAt } : {}), // #833: the wedge age's anchor
    ...(pick.workflowId != null ? { workflowId: pick.workflowId } : {}),
    ...(pick.headBranch ? { headBranch: pick.headBranch } : {}),
  } : {};
  return { status: pick.status, conclusion: pick.conclusion || null, sha, createdAt: pick.createdAt || null, databaseId: pick.databaseId || null, runCount, ...queueKeys };
}

/**
 * Job count for one workflow run (#155) — how many jobs GitHub has attached to it. A queued run
 * with ZERO jobs has not been picked up by any runner: the measured shape of a billing lockout or a
 * dead runner pool. The wedge read in tools/colab `classifyCiRunRaw` now takes the count from
 * `ghRunJobs` below (#650 needs the jobs' statuses too, from the same one call); this stays for the
 * callers that need only the count (release-finalize's displaced-run check). Deliberately a separate call from `ghRunForSha` (never folded into
 * its `--json` field list): job counts require `gh run view`, one call per run, and the ordinary
 * green-trunk ship makes zero of these — callers fetch it lazily, only for a run that is already
 * non-completed and therefore a wedge candidate.
 *
 * Returns the job count, or null if it could not be read (gh failure, run gone) — null must NOT be
 * read as zero; a caller that cannot measure this falls back to the age backstop alone.
 */
function ghRunJobCount(repo, runDatabaseId) {
  if (runDatabaseId === null || runDatabaseId === undefined) return null;
  const r = gh(['run', 'view', String(runDatabaseId), '--json', 'jobs', '-q', '.jobs | length'], { cwd: repo });
  if (!r.ok) return null;
  const n = Number(r.stdout);
  return Number.isFinite(n) ? n : null;
}

/**
 * The IN-PROGRESS runs of one workflow on one ref (#705) — `[{databaseId, status, createdAt, startedAt,
 * headSha, headBranch, workflowId}]` (ci-wait restRow shape), or null when it could not be read. null must NOT
 * be read as "none in progress": the caller then keeps the verdict it had without this read.
 *
 * Why it exists: a run waiting for its concurrency group (`concurrency: { group: …${github.ref} }`
 * with no cancel-in-progress on trunk) sits at `status: pending` with ZERO jobs until the older run
 * holding the group finishes — exactly #155's wedge shape, while it is ordinary queueing. The older
 * run in progress on the same workflow and ref is what tells the two apart.
 *
 * One REST call (`actions/workflows/<id>/runs?branch=&status=in_progress`), made lazily: only for a
 * pending run that would otherwise read WEDGED on zero jobs. Falls back to `gh run list` on any
 * failure but a rate limit, the same posture as ghRunsAtShaRest.
 */
function ghActiveRunsOfWorkflow(repo, workflowId, branch) {
  if (workflowId == null || !branch) return null;
  const ciWait = require('./ci-wait');
  const q = `branch=${encodeURIComponent(branch)}&status=in_progress&per_page=20`;
  const r = ghApiConditional(repo, `repos/{owner}/{repo}/actions/workflows/${encodeURIComponent(String(workflowId))}/runs?${q}`);
  if (r.kind === 'rate-limited') return null;
  if (r.kind === 'ok' && r.json && Array.isArray(r.json.workflow_runs)) {
    return r.json.workflow_runs.map(ciWait.restRow).filter((x) => x.status === 'in_progress' && (!x.headBranch || x.headBranch === branch));
  }
  const l = gh(['run', 'list', '--workflow', String(workflowId), '--branch', branch, '--status', 'in_progress', '-L', '20',
    // startedAt (#837): the current attempt's start, which the runs are ordered by.
    '--json', 'databaseId,status,createdAt,startedAt,headSha,headBranch,workflowDatabaseId'], { cwd: repo });
  if (!l.ok) return null;
  let rows;
  try { rows = JSON.parse(l.stdout); } catch (_) { return null; }
  if (!Array.isArray(rows)) return null;
  return rows.filter((x) => x && x.status === 'in_progress')
    .map(({ workflowDatabaseId, ...x }) => ({ ...x, workflowId: workflowDatabaseId ?? workflowId }));
}

/**
 * The JOBS of one workflow run, with their steps (#321) — `[{name, status, conclusion, startedAt,
 * completedAt, steps: [{name, status, conclusion}]}]`, or `null` if it could not be read (gh
 * failure, run gone, unparseable body). `null` must NOT be read as "no jobs"; every consumer of
 * this fails closed on it.
 *
 * A SIBLING of `ghRunJobCount` above, deliberately not a refactor of it — the release-finalize
 * caller needs only the count. Since #650 this is also the wedge read: `classifyCiRunRaw` calls it
 * (once, for a non-completed run only) instead of `ghRunJobCount`, because telling "every job
 * completed, the forge never concluded the run" from #155's shapes needs the jobs' statuses and
 * timestamps, and `gh run view --json jobs` costs the same one call either way.
 *
 * Costs one `gh run view` per run, so callers fetch it LAZILY — the wedge read above, the cure rule
 * (tools/lib/ci-cure.js, condition 2b, #297, and the #321 carve-out), and the release paths. An
 * ordinary green or plain-failed trunk read makes zero of these calls.
 *
 * Step-level detail is the whole point: GitHub reports a job whose steps were all SKIPPED as
 * `conclusion: success`, so run- and job-level conclusions are blind to exactly the fast-exit the
 * carve-out has to catch.
 */
function ghRunJobs(repo, runDatabaseId) {
  if (runDatabaseId === null || runDatabaseId === undefined) return null;
  const r = gh(['run', 'view', String(runDatabaseId), '--json', 'jobs'], { cwd: repo });
  if (!r.ok) return null;
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch (_) { return null; }
  if (!parsed || !Array.isArray(parsed.jobs)) return null;
  return parsed.jobs.map((j) => ({
    name: j && j.name,
    status: j && j.status,
    conclusion: j && j.conclusion,
    startedAt: (j && j.startedAt) || null,
    completedAt: (j && j.completedAt) || null,
    steps: j && Array.isArray(j.steps)
      ? j.steps.map((s) => ({ name: s && s.name, status: s && s.status, conclusion: s && s.conclusion }))
      : null,
  }));
}

/**
 * Every check run at one commit, flattened for the #493 tree-skip read — `[{id, name, status,
 * conclusion, suite, annotations}]` (`suite` = check-suite id = one workflow run; `annotations` =
 * output.annotations_count), or null on a gh/parse failure. One call per green trunk read, made
 * lazily by readCiVerdict; `{owner}/{repo}` is resolved by gh from the cwd's remote.
 */
function ghCommitCheckRuns(repo, sha) {
  if (!sha) return null;
  const r = gh(['api', `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`,
    '--jq', '[.check_runs[] | {id, name, status, conclusion, suite: .check_suite.id, annotations: .output.annotations_count}]'], { cwd: repo });
  if (!r.ok) return null;
  try { const v = JSON.parse(r.stdout); return Array.isArray(v) ? v : null; } catch (_) { return null; }
}

/**
 * #826: the `total_count` a list endpoint of this repo reports (`actions/runs?head_sha=…`,
 * `commits/<sha>/check-runs`, `commits/<sha>/status`) as a number, or null on any failure — a caller
 * asking "is there nothing at all here" must never read a failed call as 0.
 */
function ghTotalCount(repo, endpoint) {
  const r = gh(['api', `repos/{owner}/{repo}/${endpoint}`, '--jq', '.total_count'], { cwd: repo });
  const out = r && r.ok ? String(r.stdout).trim() : '';
  return /^\d+$/.test(out) ? Number(out) : null;
}

/** One check run's annotations as `[{title, message, level}]`, or null on failure (#493). */
function ghCheckRunAnnotations(repo, checkRunId) {
  if (checkRunId === null || checkRunId === undefined) return null;
  const r = gh(['api', `repos/{owner}/{repo}/check-runs/${checkRunId}/annotations`,
    '--jq', '[.[] | {title, message, level: .annotation_level}]'], { cwd: repo });
  if (!r.ok) return null;
  try { const v = JSON.parse(r.stdout); return Array.isArray(v) ? v : null; } catch (_) { return null; }
}

/**
 * Dispatch `workflowFile` on `ref` (#474) — `gh workflow run <file> --ref <ref> -f k=v…`. Returns
 * `{ok, withInputs, detail}`. If the call with inputs is refused (GitHub can validate inputs against
 * a workflow file that does not declare them yet), it is retried ONCE without them: the release-auto
 * template forces dry mode on any ref other than main, so an input-less dispatch of a capable file is
 * still a dry run. The caller only ever dispatches a file it read as dry-run capable at that ref.
 * Never waits for the run.
 */
function ghWorkflowDispatch(repo, workflowFile, ref, inputs = {}) {
  const flags = [];
  for (const [k, v] of Object.entries(inputs)) flags.push('-f', `${k}=${v}`);
  const first = gh(['workflow', 'run', workflowFile, '--ref', ref, ...flags], { cwd: repo });
  if (first.ok) return { ok: true, withInputs: true, detail: '' };
  if (!flags.length) return { ok: false, withInputs: false, detail: (first.stderr || first.stdout || '').trim().split('\n')[0] || 'gh workflow run failed' };
  const second = gh(['workflow', 'run', workflowFile, '--ref', ref], { cwd: repo });
  if (second.ok) return { ok: true, withInputs: false, detail: (first.stderr || '').trim().split('\n')[0] || '' };
  return { ok: false, withInputs: false, detail: (second.stderr || second.stdout || '').trim().split('\n')[0] || 'gh workflow run failed' };
}

/**
 * Issues claimed by the current gh user in a repo = assigned to @me AND labeled in-progress
 * (that pairing is exactly what `colab claim` writes). Returns array of numbers, or null on failure.
 */
function ghAssignedIssues(repo) {
  const r = gh(['issue', 'list', '--assignee', '@me', '--label', 'in-progress', '--state', 'open',
    '--json', 'number', '--limit', '200'], { cwd: repo });
  if (!r.ok) return null;
  try { return JSON.parse(r.stdout).map((o) => o.number); }
  catch (_) { return null; }
}

module.exports = {
  ghCommitCheckRuns, ghTotalCount, ghCheckRunAnnotations,
  run, spawnErrorLine, DIFF_MAX_BUFFER, git, repoRoot, mainRepoRoot, originUrl, remoteInfo, remoteName, remoteFor, remoteUrl, remoteProblem, _resetRemoteCache,
  detectTrunk, branchExists, branchRefs, existingBranchRef,
  claimRemote, remoteHeads, parseRemoteHeads, CLAIM_REF_PREFIX, claimRef, pushClaimRef, deleteClaimRef,
  CLAIM_LOCK_PREFIX, claimLockRef, parseClaimLocks, claimLockMessage, parseClaimLockMessage, makeClaimLockCommit,
  takeClaimLocks, releaseClaimLock, readClaimLock, remoteClaimLock, remoteRefCommitTime,
  worktreeList, worktreeListDetailed, resolveWorktreePathForBranch, gitFailureLine,
  dirtyTracked, dirtyUntracked, dirtyAny,
  ghAvailable, ghState, ghInstalled, ghApiConditional, ghRunsAtShaRest, ghRunsAtShaUnfiltered, fullSha, ghIssueEdit, ghListLabels, ghOpenIssueNumbersByLabel, ghAssignedIssues,
  ghCurrentLogin, ghIssueView, ghIssueComment, ghRecentRepoComments, ghDeleteIssueComment, ghRunForSha, ghRunForCommit, ghRunsForCommit, ghRunsForRef, ghWorkflowStates, ghRunsAtCommit, ghRunForCommitAnyRef, commitTimeMs, ghRunsSince, summarizeRunsForCommit, isRepoOwnedRun,
  ghRunJobCount, ghRunJobs, ghActiveRunsOfWorkflow, ghWorkflowDispatch,
  ghIssueListByLabel, ghLabelDelete, ghLabelCreate, ghListLabelsDetailed, ghLabelEditDescription,
  ghApi, isGraphqlRateLimit, isIssueMissing, ghIssueRelease, ghClaimHolder, ghIssueLabelEvents, ghIssueLabelActors,
  ghPrForBranch, ghOpenPrsForBranch, ghOpenPrs, ghPrCreate, ghPrClose, ghRepoVisibility, ghRunCancel,
};
