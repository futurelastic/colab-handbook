'use strict';
/**
 * #848 — who on THIS machine holds a branch: colab's own claim, worktree and place records, and git's
 * worktrees in every clone colab knows of the same repository.
 *
 * The one failure shape to keep out: a holder that is not seen reads as no holder, and no holder is
 * what permits a delete. So every source here answers, or its doubt HOLDS (or stops the run). None
 * returns an empty answer for an error.
 */

const fs = require('fs');
const path = require('path');

const git = require('./git.js');
const state = require('./state.js');
const { UserError } = require('./util.js');

/** Files in one worktree's git directory that name the branch a stopped rebase or bisect will return to. */
const STOPPED_FILES = ['rebase-merge/head-name', 'rebase-apply/head-name', 'rebase-merge/update-refs', 'BISECT_START'];

const exists = (p) => fs.existsSync(p);
const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

/** A file's text, or null when it is not there. Any other failure stops: an unread holder is not none. */
function readIfThere(file, what) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw new UserError(`${what} could not be read (${e.message}) — nothing was deleted; fix the permission or the file, then re-run \`colab branches prune\``);
  }
}

/** The linked worktrees' git directories under one common directory. */
function linkedGitDirs(common) {
  const root = path.join(common, 'worktrees');
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new UserError(`${root} could not be read (${e.message}) — nothing was deleted; fix the permission, then re-run \`colab branches prune\``);
  }
}

/**
 * What a stopped rebase or bisect in one git directory holds: `{ names, shas }`. During either one
 * `git worktree list` says only `detached`, at a commit that is not the branch's tip.
 */
function stoppedIn(gitDir) {
  const names = [];
  const shas = [];
  for (const file of STOPPED_FILES) {
    const text = readIfThere(path.join(gitDir, file), path.join(gitDir, file));
    if (text === null) continue;
    for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (line.startsWith('refs/heads/')) names.push(line.slice('refs/heads/'.length));
      // `git bisect start` records a bare branch name, or the commit it started from when detached.
      else if (file === 'BISECT_START') (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(line) ? shas : names).push(line);
    }
  }
  return { names, shas };
}

/** `owner/name` of a remote address: host, scheme and ssh alias do not make it another repository. */
const repoKey = (url) => url.replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '')
  .split(/[/:\\]/).filter(Boolean).slice(-2).join('/').toLowerCase();

/**
 * Every repository a clone's remotes name (`only` = one remote), raw as configured and as git rewrites
 * them. A remote that is a local directory is followed, so a clone of a clone is still this repository.
 * null when the config could not be read.
 */
function identities(run, dir, only = null, depth = 0) {
  const configured = run(dir, ['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$']);
  const shown = run(dir, ['remote', '-v']);
  if (!(configured.ok || configured.code === 1) || !shown.ok) return null;
  const urls = [];
  for (const line of configured.stdout.split('\n')) {
    const m = /^remote\.(.*)\.(?:url|pushurl) (.+)$/.exec(line.trim());
    if (m && (!only || m[1] === only)) urls.push(m[2]);
  }
  for (const line of shown.stdout.split('\n')) {
    const m = /^([^\t]+)\t(.+) \((?:fetch|push)\)$/.exec(line);
    if (m && (!only || m[1] === only)) urls.push(m[2]);
  }
  const out = new Set();
  for (const url of urls) {
    out.add(repoKey(url));
    const local = path.resolve(dir, url.replace(/^file:\/\//, ''));
    if (depth < 2 && isDir(local)) {
      const inner = identities(run, local, null, depth + 1);
      if (inner === null) return null;
      for (const k of inner) out.add(k);
    }
  }
  return out;
}

/** The clone's shared git directory, or null when `dir` is not in a git repository. */
function commonDir(run, dir) {
  const r = run(dir, ['rev-parse', '--git-common-dir']);
  if (r.ok && r.stdout) return real(path.resolve(dir, r.stdout));
  // It looks like a repository and git will not read it (ownership, permissions, damage): stop.
  if (exists(path.join(dir, '.git')) || ['HEAD', 'objects', 'refs'].every((f) => exists(path.join(dir, f)))) {
    throw new UserError(`${dir} is a git repository that git cannot read, so its worktrees are not known — nothing was deleted; run \`git -C ${dir} worktree list\` to see why`);
  }
  return null;
}

/** colab's two clone registries: config.json `repos` and repos.txt (`colab register` writes both). */
function registeredClones() {
  let repos;
  try { ({ repos } = state.loadConfig()); } catch (e) {
    throw new UserError(`colab's config could not be read (${e.message}) — nothing is deleted; repair that file, then check with \`colab config show\``);
  }
  if (!Array.isArray(repos) || repos.some((r) => typeof r !== 'string')) {
    throw new UserError(`\`repos\` in ${state.CONFIG_FILE} is not a list of paths, so the clones on this machine are not known and nothing is deleted — fix it, then check with \`colab config show\``);
  }
  const listed = (readIfThere(path.join(state.COLAB_DIR, 'repos.txt'), 'repos.txt') || '')
    .split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim())
    // `owner/name` entries are for the audit's remote reads; they are no directory here.
    .filter((l) => l && !/^[^/~.][^/]*\/[^/]+$/.test(l));
  const home = (p) => (p === '~' || p.startsWith('~/') ? path.join(require('os').homedir(), p.slice(1)) : p);
  return [...new Set([...repos, ...listed].filter((p) => p.trim()).map((p) => path.resolve(home(p))))];
}

/**
 * → `{ worktreeBranches: Map name → where, detachedShas, localClaims, clones: [read], missing: [not
 * found], stateRead }`. `run`/`must` are the caller's git spawns; `must` stops the run on failure.
 */
function read(repo, remote, { run, must }) {
  let st;
  try { st = state.loadState(); } catch (e) {
    throw new UserError(`colab's own state could not be read (${e.message}) — nothing is deleted; repair that file, then check with \`colab claims\``);
  }
  const registered = registeredClones();

  const mine = identities(run, repo, remote);
  const verdicts = new Map();
  /** Is the clone at `dir` this repository? Anything that cannot be told reads as yes. */
  const sameRepo = (dir) => {
    if (!verdicts.has(dir)) {
      const theirs = identities(run, dir);
      verdicts.set(dir, !mine || !mine.size || !theirs || !theirs.size || [...theirs].some((k) => mine.has(k)));
    }
    return verdicts.get(dir);
  };
  /**
   * Does a record about `p` concern this repository? A path that is gone is attributed only to the
   * clone whose `.worktrees/` held it; anything else would be a guess at an enclosing repository.
   */
  const recordHolds = (p) => {
    if (!p) return true;
    let at = path.resolve(p);
    if (!exists(at)) {
      const cut = at.lastIndexOf(`${path.sep}.worktrees${path.sep}`);
      if (cut < 0 || !exists(at.slice(0, cut))) return true;
      at = at.slice(0, cut);
    }
    const top = run(at, ['rev-parse', '--show-toplevel']);
    if (!top.ok || !top.stdout || real(top.stdout) !== real(at)) return true;
    return sameRepo(at);
  };

  const worktreeBranches = new Map();
  const detachedShas = new Set();
  const localClaims = new Set();
  const hold = (branch, where) => { if (!worktreeBranches.has(branch)) worktreeBranches.set(branch, where); };
  const claimKeys = Object.keys(st.claims).map((key) => [key, key.slice(0, key.lastIndexOf('#'))]);

  for (const w of Object.values(st.worktrees)) {
    if (w.branch && recordHolds(w.repo)) hold(w.branch, w.path || w.name);
  }
  for (const [key, dir] of claimKeys) {
    if (!recordHolds(dir)) continue;
    const c = st.claims[key];
    const n = Number(String(c.issue).replace(/^#/, ''));
    localClaims.add(Number.isInteger(n) && n > 0 ? n : Number(key.slice(key.lastIndexOf('#') + 1)));
    if (c.branch) hold(c.branch, 'a claim record names it');
  }
  for (const p of Object.values(st.places)) {
    if (p.branch && recordHolds(p.path)) hold(p.branch, `a place-claim on ${p.path}`);
  }

  // Every clone anything here names, this one first. Each is read once, whichever path led to it.
  const known = [
    repo,
    git.mainRepoRoot(process.cwd()),
    ...registered,
    ...Object.values(st.worktrees).flatMap((w) => [w.repo, w.path]),
    ...claimKeys.map(([, dir]) => dir),
    ...Object.keys(st.solo),
    ...Object.values(st.places).map((p) => p.path),
  ].filter(Boolean).map((p) => path.resolve(p));
  const upstreams = [];
  const clones = [];
  const missing = [];
  const done = new Set();
  for (const dir of new Set(known)) {
    const common = exists(dir) ? commonDir(run, dir) : null;
    if (!common) { if (registered.includes(dir)) missing.push(dir); continue; }
    if (done.has(common)) continue;
    done.add(common);
    if (dir !== path.resolve(repo) && !sameRepo(dir)) continue;
    clones.push(path.basename(common) === '.git' ? path.dirname(common) : common);

    let where = null;
    let head = null;
    for (const line of must(dir, ['worktree', 'list', '--porcelain'], `listing the worktrees of ${dir}`).split('\n')) {
      if (line.startsWith('worktree ')) { where = line.slice('worktree '.length); head = null; }
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length);
      else if (line.startsWith('branch refs/heads/')) hold(line.slice('branch refs/heads/'.length), where);
      else if (line === 'detached' && head) detachedShas.add(head);
    }
    for (const gitDir of [common, ...linkedGitDirs(common)]) {
      const stopped = stoppedIn(gitDir);
      for (const n of stopped.names) hold(n, `a rebase or bisect is stopped in ${gitDir}`);
      for (const sha of stopped.shas) detachedShas.add(sha);
    }
    const merge = run(dir, ['config', '--get-regexp', '^branch\\..*\\.merge$']);
    if (!merge.ok && merge.code !== 1) {
      throw new UserError(`the branch settings of ${dir} could not be read — nothing was deleted; run \`git -C ${dir} config --get-regexp '^branch'\` to see why`);
    }
    for (const line of merge.stdout.split('\n')) {
      const m = /^branch\.(.+)\.merge refs\/heads\/(.+)$/.exec(line.trim());
      if (m) upstreams.push([m[1], m[2]]);
    }
  }
  // A held local branch may be another name for a remote one: `git worktree add -b mine <remote>/theirs`.
  for (const [local, theirs] of upstreams) {
    if (local !== theirs && worktreeBranches.has(local)) hold(theirs, `${worktreeBranches.get(local)}, as the upstream of ${local}`);
  }
  return { worktreeBranches, detachedShas, localClaims, clones, missing, stateRead: exists(state.STATE_FILE) };
}

module.exports = { read, repoKey, stoppedIn };
