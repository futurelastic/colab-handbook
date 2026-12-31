'use strict';
/**
 * #848 — who on THIS machine holds a branch: colab's own claim, worktree and place records, and git's
 * worktrees in every clone colab knows of the same repository.
 *
 * The one failure shape to keep out: a holder that is not seen reads as no holder, and no holder is
 * what permits a delete. So the default for every local fact is "holds" or "stop", never "skip":
 *
 *   - ABSENT is only what a path lookup proves (`ENOENT`/`ENOTDIR`). Permission denied, a damaged
 *     file, a failed git call or an empty answer stops the run and names the path;
 *   - ANOTHER repository is only what both histories prove, by sharing no first commit. A different
 *     address proves nothing: a rename, a transfer, an ssh alias, a mirror.
 *
 * `existsSync` is not used here: it answers `false` for "permission denied" too.
 */

const fs = require('fs');
const path = require('path');

const git = require('./git.js');
const state = require('./state.js');
const { heldKey } = require('./branch-prune.js');
const { UserError } = require('./util.js');

/** Files in one worktree's git directory that name what a stopped rebase or bisect will return to. */
const STOPPED_FILES = [
  'rebase-merge/head-name', 'rebase-apply/head-name', 'rebase-merge/orig-head', 'rebase-apply/orig-head',
  'rebase-merge/update-refs', 'BISECT_START',
];
const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

const unread = (what, why) => new UserError(`${what} could not be read (${why}) — nothing was deleted; fix it, then re-run \`colab branches prune\``);
const notThere = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';

/** `stat(p)`, or null ONLY when the lookup says there is no such file. Anything else stops. */
function lookup(p, stat = fs.statSync) {
  try { return stat(p); } catch (e) {
    if (notThere(e)) return null;
    throw unread(p, e.message);
  }
}

/**
 * Is there nothing at `p`? A link that leads nowhere — `p` itself or a directory above it — is a
 * trace of something there, not an absence, so it stops.
 */
function absent(p) {
  if (lookup(p)) return false;
  for (let d = p; d !== path.dirname(d); d = path.dirname(d)) {
    const at = lookup(d, fs.lstatSync);
    if (!at) continue;
    if (at.isSymbolicLink() && !lookup(d)) throw unread(d, 'it is a link that leads nowhere');
    break;
  }
  return true;
}

/** A file's text, or null when it is not there. Any other failure stops: an unread holder is not none. */
function readIfThere(file, what = file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (notThere(e)) return null;
    throw unread(what, e.message);
  }
}

/** macOS shows its data volume a second time under this folder: the same directories, not links. */
const DATA_VOLUME = '/System/Volumes/Data';
const inodeOf = (p) => fs.statSync(p, { bigint: true });

/**
 * Every path this is asked of is there; one that cannot be resolved throws, and the run stops.
 * `native`: a case-insensitive disk then answers in the case on disk, which is what git says.
 * `realpath` keeps a path under `DATA_VOLUME` as given and git answers without that prefix, so it is
 * taken off where the disk says both are one directory (#851).
 */
function real(p) {
  const full = fs.realpathSync.native(p);
  if (!full.startsWith(`${DATA_VOLUME}/`)) return full;
  const short = full.slice(DATA_VOLUME.length);
  const at = lookup(short, inodeOf);
  const own = at && inodeOf(full);
  return at && at.dev === own.dev && at.ino === own.ino ? short : full;
}

/**
 * `p`, absolute, with each `..` taken from where the links before it lead, as the disk takes it.
 * `path.resolve` takes it from the text and can name another directory (#851). Where the disk has
 * nothing at the end of it, `p` is left as written, for `absent` to judge.
 */
function asOnDisk(p) {
  const full = path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
  if (!full.split(/[/\\]/).includes('..')) return path.resolve(full);
  try { return fs.realpathSync.native(full); } catch (e) {
    if (notThere(e)) return full;
    throw unread(full, e.message);
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A JSON file holding an object, or null when it is not there. A file holding `null` is not "empty". */
function readObject(file, what) {
  const text = readIfThere(file, what);
  if (text === null) return null;
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw unread(what, `${file}: ${e.message}`); }
  if (!isObject(doc)) throw unread(what, `${file} holds no object`);
  return doc;
}

/** colab's state, read whole or not at all (`state.loadState` turns a file holding `null` into none). */
function readState() {
  const what = "colab's own state";
  const doc = readObject(state.STATE_FILE, what);
  const out = { worktrees: {}, claims: {}, solo: {}, places: {}, read: doc !== null };
  for (const key of ['worktrees', 'claims', 'solo', 'places']) {
    const part = doc === null ? undefined : doc[key];
    if (part === undefined) continue;
    const readable = (record) => isObject(record) && ['branch', 'repo', 'path'].every((f) => record[f] === undefined || record[f] === null || typeof record[f] === 'string');
    if (!isObject(part) || (key !== 'solo' && !Object.values(part).every(readable))) throw unread(what, `\`${key}\` in ${state.STATE_FILE} is not a set of records`);
    out[key] = part;
  }
  return out;
}

/** The linked worktrees' git directories under one common directory. */
function linkedGitDirs(common) {
  const root = path.join(common, 'worktrees');
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => !e.isFile()).map((e) => path.join(root, e.name));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw unread(root, e.message);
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
    const at = path.join(gitDir, file);
    const text = readIfThere(at);
    if (text === null) continue;
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) throw unread(at, 'it is empty');
    for (const line of lines) {
      if (line.startsWith('refs/heads/')) names.push(line.slice('refs/heads/'.length));
      else if (SHA.test(line)) shas.push(line);
      // `git bisect start` records a bare branch name, or the commit it started from when detached.
      else if (file === 'BISECT_START') names.push(line);
      else if (line !== 'detached HEAD' && file !== 'rebase-merge/update-refs') throw unread(at, `it holds "${line}"`);
    }
  }
  return { names, shas };
}

/** `owner/name` of a remote address: host, scheme and ssh alias do not make it another repository. */
const repoKey = (url) => url.replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '')
  .split(/[/:\\]/).filter(Boolean).slice(-2).join('/').toLowerCase();

/**
 * Every `owner/name` a clone's remotes (`only` = one of them) give, raw as configured and as git
 * rewrites them. null when they could not be read.
 */
function identities(run, dir, only = null) {
  const configured = run(dir, ['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$']);
  const shown = run(dir, ['remote', '-v']);
  if (!(configured.ok || configured.code === 1) || !shown.ok) return null;
  const found = [
    ...configured.stdout.split('\n').map((l) => /^remote\.(.*)\.(?:url|pushurl) (.+)$/.exec(l.trim())),
    ...shown.stdout.split('\n').map((l) => /^([^\t]+)\t(.+) \((?:fetch|push)\)$/.exec(l)),
  ];
  return new Set(found.filter((m) => m && (!only || m[1] === only)).map((m) => repoKey(m[2])));
}

/**
 * The commits a clone's history starts from, or null when they can prove nothing: there is none, or
 * the clone is shallow (the commits it was cut at look like first commits).
 */
function firstCommits(must, dir) {
  const what = `reading the history of ${dir}`;
  if (must(dir, ['rev-parse', '--is-shallow-repository'], what) !== 'false') return null;
  const out = must(dir, ['rev-list', '--max-parents=0', '--all'], what);
  return out ? out.split('\n') : null;
}

/** The names a git directory holds. */
const GIT_PARTS = ['HEAD', 'objects', 'refs', 'packed-refs', 'config', 'worktrees'];

/** Which of those names `d` holds. A link counts whether or not it leads anywhere. */
function gitParts(d) {
  return GIT_PARTS.filter((name) => {
    const at = lookup(path.join(d, name), fs.lstatSync);
    return at && !(name === 'config' && at.isDirectory()); // a `config/` folder is in many projects
  });
}

/**
 * Is `d` itself a git directory, whole OR damaged? Two of the names make it one; one alone is a name
 * any folder may use.
 */
const bareAt = (d) => gitParts(d).length >= 2;

/**
 * The nearest directory at or above `dir` that is a git repository by what is ON DISK — a `.git`
 * entry, or `bareAt` — or null when every lookup on the way up said "no such file".
 */
function repoAt(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const dotGit = path.join(d, '.git');
    if (lookup(dotGit, fs.lstatSync)) return { top: d, dotGit };
    if (bareAt(d)) return { top: d, dotGit: null };
    if (d === path.dirname(d)) return null;
  }
}

/** The git directory `<top>/.git` stands for, or null when it names none. */
function gitDirNamedBy({ top, dotGit }) {
  const at = lookup(dotGit);
  if (at && at.isDirectory()) return dotGit;
  const m = /^gitdir: (.+)$/m.exec(readIfThere(dotGit) || ''); // a link to nothing reads as none
  return m ? path.resolve(top, m[1].trim()) : null;
}

/**
 * The clone's shared git directory, or null only when there is provably no repository at or above
 * `dir`. git must answer for the repository that is on disk: past a damaged `.git` it walks up and
 * answers for the one outside.
 */
function commonDir(run, dir) {
  const at = repoAt(real(dir)); // from where git itself stands: a link's parents are not its target's
  if (!at) return null;
  const expected = at.dotGit ? gitDirNamedBy(at) : at.top;
  const r = run(at.top, ['rev-parse', '--absolute-git-dir', '--git-common-dir']);
  const [gitDir, common] = r.ok ? r.stdout.split('\n') : [];
  if (!expected || !common || real(gitDir) !== real(expected)) {
    const unknown = 'so its worktrees are not known — nothing was deleted';
    if (at.dotGit) throw new UserError(`${at.top} is a git repository that git cannot read, ${unknown}; run \`git -C ${at.top} worktree list\` to see why`);
    // Known by its names alone: a damaged clone and a plain folder that uses them look the same.
    const names = gitParts(at.top).map((n) => `\`${n}\``).join(' and ');
    throw new UserError(`${at.top} is a git repository that git cannot read, or a folder that only looks like one: it holds ${names} and no \`.git\`, ${unknown}. `
      + `If it is a damaged clone, run \`git -C ${at.top} worktree list\` to see why. If it is a plain folder, rename one of those, or remove the entry that names ${dir} (\`repos\` in ${state.CONFIG_FILE}, ${path.join(state.COLAB_DIR, 'repos.txt')}, or a record in ${state.STATE_FILE})`);
  }
  return real(path.resolve(at.top, common));
}

/**
 * colab's two clone registries: config.json `repos` and repos.txt (`colab register` writes both).
 * → `{ clones: [full path], notRead: [repos.txt lines taken for `owner/name`] }`.
 */
function registeredClones() {
  const config = readObject(state.CONFIG_FILE, "colab's config") || {};
  const repos = config.repos === undefined ? [] : config.repos;
  if (!Array.isArray(repos) || repos.some((r) => typeof r !== 'string')) {
    throw new UserError(`\`repos\` in ${state.CONFIG_FILE} is not a list of paths, so the clones on this machine are not known and nothing is deleted — fix it, then check with \`colab config show\``);
  }
  const lines = (readIfThere(path.join(state.COLAB_DIR, 'repos.txt'), 'repos.txt') || '')
    .split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean);
  // `owner/name` entries are for the audit's remote reads. A relative `folder/clone` looks the same
  // and names no one directory, so every such line is returned, to be named in the output.
  const slug = (l) => /^[^/~.][^/]*\/[^/]+$/.test(l);
  // Not `path.join`: it would take a `..` in the entry from the text.
  const home = (p) => (p === '~' || p.startsWith('~/') ? `${require('os').homedir()}${p.slice(1)}` : p);
  const clones = [...new Set([...repos, ...lines.filter((l) => !slug(l))].filter((p) => p.trim()).map((p) => {
    const full = home(p);
    // A relative entry names a different directory from each place the command runs in.
    if (!path.isAbsolute(full)) throw new UserError(`the registered clone "${p}" is not a full path, so the clones on this machine are not known and nothing is deleted — fix it in ${state.CONFIG_FILE} or ${path.join(state.COLAB_DIR, 'repos.txt')}, then check with \`colab register --list\``);
    return asOnDisk(full);
  }))];
  return { clones, notRead: [...new Set(lines.filter(slug))] };
}

/**
 * The worktrees of one clone, from `git worktree list` — checked against the clone's own
 * `worktrees/` directory, because git leaves out one whose `gitdir` it cannot read, and lists one
 * whose `HEAD` it cannot read with nothing on it. Both exit 0.
 */
function worktreesOf(must, dir, common) {
  const listed = must(dir, ['worktree', 'list', '--porcelain'], `listing the worktrees of ${dir}`)
    .split('\n\n').filter(Boolean).map((entry) => entry.split('\n'));
  const linked = linkedGitDirs(common);
  if (listed.length !== linked.length + 1) {
    throw new UserError(`git lists ${listed.length} worktree(s) of ${dir}, but it has one and ${linked.length} under ${path.join(common, 'worktrees')}, so one could not be read — nothing was deleted; run \`git -C ${dir} worktree prune --dry-run --verbose\` to see which`);
  }
  const holds = listed.map((lines) => {
    const value = (key) => (lines.find((l) => l.startsWith(`${key} `)) || '').slice(key.length + 1);
    const where = value('worktree');
    if (value('branch').startsWith('refs/heads/')) return { where, branch: value('branch').slice('refs/heads/'.length) };
    if (lines.includes('detached') && SHA.test(value('HEAD')) && !/^0+$/.test(value('HEAD'))) return { where, sha: value('HEAD') };
    if (lines.includes('bare')) return { where };
    throw new UserError(`git does not say what the worktree ${where} of ${dir} has checked out — nothing was deleted; run \`git -C ${dir} worktree list\` and repair or remove it`);
  });
  return { holds, gitDirs: [common, ...linked] };
}

/**
 * → `{ worktreeBranches: Map name → where, detachedShas, localClaims, clones: [read], missing: [not
 * found], notRead: [repos.txt lines], stateRead }`. `run`/`must` are the caller's git spawns; `must`
 * stops the run on failure.
 */
function read(repo, remote, { run, must }) {
  const st = readState();
  const { clones: registered, notRead } = registeredClones();

  const mine = identities(run, repo, remote);
  let ours = null;
  const verdicts = new Map();
  /** Is the clone at `dir` this repository? Only two histories with no first commit in common say no. */
  const sameRepo = (dir) => {
    if (!verdicts.has(dir)) {
      const theirs = identities(run, dir);
      let same = !mine || !theirs || !theirs.size || [...theirs].some((k) => mine.has(k));
      if (!same) {
        ours = ours || firstCommits(must, repo);
        const their = firstCommits(must, dir);
        same = !their || their.some((sha) => ours.includes(sha));
      }
      verdicts.set(dir, same);
    }
    return verdicts.get(dir);
  };
  /**
   * Does a record about `p` concern this repository? A path that is gone is attributed only to the
   * clone whose `.worktrees/` held it; anything else would be a guess at an enclosing repository.
   */
  const recordHolds = (p) => {
    if (!p) return true;
    let at = asOnDisk(p);
    if (!lookup(at)) {
      const cut = at.lastIndexOf(`${path.sep}.worktrees${path.sep}`);
      if (cut < 0 || !lookup(at.slice(0, cut))) return true;
      at = at.slice(0, cut);
    }
    const top = run(at, ['rev-parse', '--show-toplevel']);
    if (!top.ok || !top.stdout || real(top.stdout) !== real(at)) return true;
    return sameRepo(at);
  };

  const worktreeBranches = new Map();
  const detachedShas = new Set();
  const localClaims = new Set();
  const hold = (branch, where) => { if (!worktreeBranches.has(heldKey(branch))) worktreeBranches.set(heldKey(branch), where); };
  const claimKeys = Object.keys(st.claims).map((key) => [key, key.slice(0, key.lastIndexOf('#'))]);

  for (const w of Object.values(st.worktrees)) {
    if (w.branch && recordHolds(w.repo)) hold(w.branch, w.path || w.name || 'a worktree record');
  }
  for (const [key, dir] of claimKeys) {
    if (!recordHolds(dir)) continue;
    const c = st.claims[key];
    const own = Number(String(c.issue).replace(/^#/, ''));
    const n = Number.isInteger(own) && own > 0 ? own : Number(key.slice(key.lastIndexOf('#') + 1));
    if (!Number.isInteger(n) || n <= 0) throw unread("colab's own state", `the claim "${key}" names no issue`);
    localClaims.add(n);
    if (c.branch) hold(c.branch, 'a claim record names it');
  }
  for (const p of Object.values(st.places)) {
    if (p.branch && recordHolds(p.path)) hold(p.branch, `a place-claim on ${p.path}`);
  }

  // Every clone anything here names, this one first. Each is read once, whichever path led to it.
  const known = [
    repo,
    process.cwd(),
    ...registered,
    ...Object.values(st.worktrees).flatMap((w) => [w.repo, w.path]),
    ...claimKeys.map(([, dir]) => dir),
    ...Object.keys(st.solo),
    ...Object.values(st.places).map((p) => p.path),
  ].filter(Boolean).map(asOnDisk);
  const upstreams = [];
  const clones = [];
  const missing = [];
  const done = new Set();
  for (const dir of new Set(known)) {
    const common = absent(dir) ? null : commonDir(run, dir);
    if (!common) { if (registered.includes(dir)) missing.push(dir); continue; }
    if (done.has(common)) continue;
    done.add(common);
    if (dir !== path.resolve(repo) && !sameRepo(dir)) continue;
    clones.push(path.basename(common) === '.git' ? path.dirname(common) : common);

    const { holds, gitDirs } = worktreesOf(must, dir, common);
    for (const h of holds) {
      if (h.branch) hold(h.branch, h.where);
      if (h.sha) detachedShas.add(h.sha);
    }
    for (const gitDir of gitDirs) {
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
    const where = worktreeBranches.get(heldKey(local));
    if (local !== theirs && where !== undefined) hold(theirs, `${where}, as the upstream of ${local}`);
  }
  return { worktreeBranches, detachedShas, localClaims, clones, missing, notRead, stateRead: st.read };
}

module.exports = { read, lookup, absent, bareAt, commonDir, readIfThere, repoKey, stoppedIn };
