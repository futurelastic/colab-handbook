'use strict';
/**
 * #848 — the git half of `colab branches prune`: read the facts, write and verify the backup, delete
 * with a lease, read the result back. The rule itself is `branch-prune.js` (pure); the forge reads
 * are `branch-prune-forge.js`.
 *
 * Order, which is the whole safety argument: read → backup of EVERY remote branch → verify the backup
 * by reading it back → per small group, read everything again → push deletes, each leased on the sha
 * just backed up → read the remote back. Every step that cannot prove its answer stops or keeps.
 *
 * Nothing here reuses a reader that turns a failure into an empty answer (`worktreeListDetailed`,
 * `projectDoc`, `ghOpenPrs`): an empty answer is what permits a delete.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const git = require('./git.js');
const state = require('./state.js');
const landed = require('./landed.js');
const ownerBranch = require('./owner-branch.js');
const trackerGithub = require('./tracker-github.js');
const forge = require('./branch-prune-forge.js');
const rule = require('./branch-prune.js');
const yaml = require('./yaml.js');
const { UserError } = require('./util.js');

const GROUP_SIZE = 25;
const DESCRIPTOR = '.github/project.yml';

const run = (cwd, args, opts = {}) => git.git(args, cwd, { timeoutMs: 600_000, maxBuffer: 512 * 1024 * 1024, ...opts });
const firstLine = (r) => String(r.stderr || `exit ${r.code}`).split('\n').find(Boolean) || `exit ${r.code}`;

function must(cwd, args, what, opts) {
  const r = run(cwd, args, opts);
  if (!r.ok) throw new UserError(`${what} failed (${firstLine(r)}) — nothing was deleted; run \`git ${args.slice(0, 2).join(' ')}\` in ${cwd} to see why, then re-run \`colab branches prune\``);
  return r.stdout;
}

/** A shallow or partial clone cannot say what the default branch holds, nor write a whole backup. */
function assertWholeClone(repo) {
  if (must(repo, ['rev-parse', '--is-shallow-repository'], 'reading the clone') !== 'false') {
    throw new UserError(`${repo} is a shallow clone, so neither history nor a backup would be whole — run \`git fetch --unshallow\`, then re-run`);
  }
  const partial = run(repo, ['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor|remote\\..*\\.partialclonefilter)$']);
  if (partial.code !== 1) {
    throw new UserError(`${repo} is a partial clone (or its config could not be read), so a backup would not be whole — run it from a full clone: \`git clone <url>\``);
  }
}

/** The one remote, whose fetch and push address are the same single URL. */
function remoteOf(repo) {
  const name = git.remoteName(repo);
  if (!name) throw new UserError(`${repo} has no remote — add one with \`git remote add origin <url>\``);
  const urls = (extra) => must(repo, ['remote', 'get-url', ...extra, '--all', name], 'reading the remote URL').split('\n').filter(Boolean);
  const fetch = urls([]);
  const push = urls(['--push']);
  if (fetch.length !== 1 || push.length !== 1 || fetch[0] !== push[0]) {
    throw new UserError(`remote "${name}" does not fetch from and push to one and the same URL, so what is read may not be what is deleted — check \`git remote -v\` and fix it with \`git remote set-url\``);
  }
  return name;
}

/**
 * Fetch every branch, then list the remote with full shas. The shas of the LIST are the leases. A
 * listed commit that is not here (a push landed in between) gets one more round, then stops.
 */
function fetchAndList(repo, remote) {
  for (let attempt = 0; ; attempt++) {
    must(repo, ['fetch', '--quiet', '--prune', '--no-tags', remote, `+refs/heads/*:refs/remotes/${remote}/*`], `fetching ${remote}`);
    const list = rule.parseLsRemote(must(repo, ['ls-remote', '--symref', remote, 'HEAD', 'refs/heads/*', 'refs/claims/*'], `listing ${remote}`));
    if (!list.defaultBranch || !list.heads.has(list.defaultBranch)) {
      throw new UserError(`${remote} does not say which branch is its default — set it on the forge (or \`git symbolic-ref HEAD\` in a bare repository), then re-run`);
    }
    const shas = [...new Set(list.heads.values())];
    const have = must(repo, ['cat-file', '--batch-check=%(objecttype)'], 'reading the fetched commits', { input: `${shas.join('\n')}\n` }).split('\n');
    if (have.length === shas.length && have.every((t) => t === 'commit')) return list;
    if (attempt) throw new UserError(`${remote} lists commits this clone does not have, twice in a row — pushes are landing; re-run \`colab branches prune\` when they stop`);
  }
}

/** The descriptor text at `sha`, or null when that commit has none. A failed read stops. */
function descriptorAt(repo, sha) {
  if (!must(repo, ['ls-tree', sha, '--', DESCRIPTOR], `reading ${DESCRIPTOR}`)) return null;
  return must(repo, ['show', `${sha}:${DESCRIPTOR}`], `reading ${DESCRIPTOR}`);
}

/** Parse one descriptor strictly: a list this parser cannot read must not read as "no list". */
function protectedFrom(text, where) {
  const stop = (why) => new UserError(`${where}: ${why}, so the protected branches are not known and nothing is deleted — fix the file (check it with \`node audit/audit.mjs --local .\`), then re-run`);
  const doc = yaml.parse(text);
  if (!doc.trunk && !doc.exposure && !doc.tier) throw stop('it declares neither trunk nor exposure — it does not parse as a descriptor');
  const names = new Map();
  if (doc.trunk) names.set(String(doc.trunk), 'the trunk');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  const at = lines.findIndex((l) => /^integration\s*:/.test(l));
  if (at >= 0) {
    const value = doc.integration;
    const listFollows = /^\s*-(\s|$)/.test(lines[at + 1] || '');
    if (Array.isArray(value)) {
      if (value.some((v) => typeof v !== 'string' || !v.trim())) throw stop('integration: holds something that is not a branch name');
      for (const v of value) names.set(v.trim(), 'an integration line');
    } else if (value !== null || listFollows) {
      throw stop('integration: is not a list this tool can read');
    }
  }
  if (doc.releaseBranch !== undefined && doc.releaseBranch !== null) {
    if (typeof doc.releaseBranch !== 'string') throw stop('releaseBranch: is not a branch name');
    names.set(doc.releaseBranch.trim(), 'the release branch');
  }
  const owner = ownerBranch.read(doc);
  if (owner.problems.length) throw stop(owner.problems[0]);
  if (owner.branch) names.set(owner.branch, "the owner's branch");
  return { names, trunk: doc.trunk ? String(doc.trunk) : null };
}

/** The union over the default branch's descriptor, the trunk's, and the checkout's. */
function protectedNames(repo, list) {
  const texts = [];
  const onDefault = descriptorAt(repo, list.heads.get(list.defaultBranch));
  if (onDefault !== null) texts.push([`${DESCRIPTOR} on ${list.defaultBranch}`, onDefault]);
  try {
    texts.push([`${DESCRIPTOR} in ${repo}`, fs.readFileSync(path.join(repo, DESCRIPTOR), 'utf8')]);
  } catch (e) {
    if (e.code !== 'ENOENT') throw new UserError(`could not read ${DESCRIPTOR} (${e.message}) — fix the file permission, then re-run \`colab branches prune\``);
  }
  if (!texts.length) throw new UserError(`${repo} has no ${DESCRIPTOR}, so the protected branches are not known — add one with \`colab adopt\``);
  const names = new Map();
  const trunks = new Set();
  for (const [where, text] of texts) {
    const p = protectedFrom(text, where);
    for (const [n, why] of p.names) names.set(n, why);
    if (p.trunk) trunks.add(p.trunk);
  }
  for (const t of trunks) {
    const sha = t !== list.defaultBranch && list.heads.get(t);
    const onTrunk = sha ? descriptorAt(repo, sha) : null;
    if (onTrunk !== null) for (const [n, why] of protectedFrom(onTrunk, `${DESCRIPTOR} on ${t}`).names) names.set(n, why);
  }
  return names;
}

function readKeepFile(file, remote) {
  if (!file) return null;
  try {
    return rule.parseKeepFile(fs.readFileSync(file, 'utf8'), remote);
  } catch (e) {
    throw new UserError(`keep file ${file}: ${e.message} — nothing is deleted; fix the file or re-run without --keep-file`);
  }
}

/** Which forge repository a checkout's remote names, or null when that cannot be told. */
function remoteIdentity(repo) {
  try {
    const name = git.remoteName(repo);
    const u = name ? run(repo, ['config', '--get', `remote.${name}.url`]) : null;
    if (!u || !u.ok || !u.stdout) return null;
    const slug = trackerGithub.pinnedRepo(repo);
    return (slug || u.stdout.replace(/\.git\/*$/, '').replace(/\/+$/, '')).toLowerCase();
  } catch (_) { return null; }
}

/** The main checkout a recorded path belongs to, or null when that cannot be told. */
function homeOf(p) {
  let dir = p;
  while (dir && !fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
  return dir ? git.mainRepoRoot(dir) : null;
}

/**
 * Worktrees and claims on THIS machine: colab's own records plus git's list, for this clone and for
 * every other clone colab knows of the same remote. A record whose repository cannot be told holds.
 */
function localHolders(repo) {
  let st;
  try { st = state.loadState(); } catch (e) {
    throw new UserError(`colab's own state could not be read (${e.message}) — nothing is deleted; repair that file, then check with \`colab claims\``);
  }
  const mine = remoteIdentity(repo);
  const seen = new Map([[repo, true]]);
  const sameRemote = (p) => {
    const home = p ? homeOf(p) : null;
    if (!home) return true; // vanished or not a repo: unknown, so it holds
    if (!seen.has(home)) {
      const other = remoteIdentity(home);
      seen.set(home, other === null || other === mine);
    }
    return seen.get(home);
  };

  const worktreeBranches = new Map();
  const detachedShas = new Set();
  const localClaims = new Set();
  for (const w of Object.values(st.worktrees)) {
    if (w.branch && sameRemote(w.repo)) worktreeBranches.set(w.branch, w.path || w.name);
  }
  for (const [key, c] of Object.entries(st.claims)) {
    if (!sameRemote(key.slice(0, key.lastIndexOf('#')))) continue;
    const n = Number(String(c.issue).replace(/^#/, ''));
    localClaims.add(Number.isInteger(n) && n > 0 ? n : Number(key.slice(key.lastIndexOf('#') + 1)));
    if (c.branch) worktreeBranches.set(c.branch, 'a claim record names it');
  }
  for (const [clone, same] of [...seen]) {
    if (!same) continue;
    let where = null;
    let head = null;
    for (const line of must(clone, ['worktree', 'list', '--porcelain'], `listing the worktrees of ${clone}`).split('\n')) {
      if (line.startsWith('worktree ')) { where = line.slice('worktree '.length); head = null; }
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length);
      else if (line.startsWith('branch refs/heads/')) worktreeBranches.set(line.slice('branch refs/heads/'.length), where);
      else if (line === 'detached' && head) detachedShas.add(head);
    }
  }
  return { worktreeBranches, detachedShas, localClaims };
}

/** Git's own evidence for one branch, asked only for a branch every other check passed. */
function evidence(repo, list) {
  const base = list.heads.get(list.defaultBranch);
  return (name) => {
    const sha = list.heads.get(name);
    const a = run(repo, ['merge-base', '--is-ancestor', sha, base]);
    const ancestor = a.code === 0 ? true : a.code === 1 ? false : null;
    let newest = null;
    if (ancestor === false) {
      const log = run(repo, ['log', '--format=%ct', `${base}..${sha}`]);
      const times = log.ok ? log.stdout.split('\n').map(Number).filter((t) => Number.isInteger(t) && t > 0) : [];
      if (times.length) newest = times.reduce((m, t) => (t > m ? t : m), 0);
    }
    return {
      ancestor,
      newest,
      // Content only: the two-signal fallback calls a branch with nothing ahead `landed`.
      landed: () => { const v = landed.landedState(repo, base, sha); return v.state === 'landed' && v.method === 'content'; },
    };
  };
}

/**
 * Read every fact once. `only` narrows the branches (and so the issues asked) to one group, for the
 * re-read before a delete. `→ { facts, names, forgeFailures: [why] }`.
 */
function gather({ repo, remote, slug, engine, call, keepFile, only = null }) {
  const list = fetchAndList(repo, remote);
  const names = (only || [...list.heads.keys()]).filter((n) => list.heads.has(n)).sort();
  const facts = {
    ...list,
    protectedNames: protectedNames(repo, list),
    keepNames: readKeepFile(keepFile, remote),
    holders: localHolders(repo),
  };
  const candidates = names.filter((n) => !rule.localVerdict(n, facts));
  const forgeFailures = [];
  if (engine !== 'github') {
    facts.issues = { ok: false, code: 'forge-no-close-reason', why: `the ${engine} forge records no close reason` };
  } else if (candidates.length) {
    const numbers = candidates.flatMap((n) => require('./branch-name.js').branchIssueNumbers(n));
    facts.issues = forge.readIssues(call, slug, numbers);
    facts.prs = facts.issues.ok ? forge.readOpenPrs(call, slug) : { ok: false, why: 'the open pull requests were not read' };
    facts.protection = facts.issues.ok && facts.prs.ok ? forge.readProtected(call, slug) : { ok: false, why: 'the protected branches were not read' };
    const failed = [facts.issues, facts.prs, facts.protection].find((x) => !x.ok);
    if (failed) forgeFailures.push(failed.why);
  }
  if (candidates.length && engine === 'github') {
    const log = run(repo, ['log', '--format=%ct%x00%B%x1e', list.heads.get(list.defaultBranch), '--']);
    facts.naming = log.ok ? rule.namingIndex(log.stdout) : null;
    facts.git = evidence(repo, list);
  }
  return { facts, names, forgeFailures };
}

/**
 * The backup directory must be outside every git checkout: a bundle written inside one is one
 * `git clean` or one `git add -A` away from gone, or from published.
 */
function assertOutsideCheckout(dir) {
  const target = path.resolve(dir);
  let existing = target;
  while (!fs.existsSync(existing) && existing !== path.dirname(existing)) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  const refuse = (at) => new UserError(`--backup ${dir} is inside a git repository (${at}) — pass --backup <dir> outside every checkout, e.g. --backup ~/branch-backups`);
  for (let d = real; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) throw refuse(d);
    if (['HEAD', 'objects', 'refs'].every((f) => fs.existsSync(path.join(d, f)))) throw refuse(d);
    if (d === path.dirname(d)) break;
  }
  return path.join(real, path.relative(existing, target));
}

/** A bare scratch repository of the clone's object format. The caller removes `dir`. */
function scratchRepo(format) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-prune-'));
  const store = path.join(dir, 'store.git');
  must(dir, ['init', '--bare', '--quiet', `--object-format=${format}`, store], 'creating a scratch repository');
  return { dir, store };
}

const objectFormat = (repo) => must(repo, ['rev-parse', '--show-object-format'], 'reading the object format');

/**
 * Write the bundle of EVERY remote branch at the sha the list gave, plus the name/commit list. The
 * refs are recreated in a scratch repository borrowing this clone's objects, so the bundle holds them
 * as `refs/heads/<name>` — the form the restore command fetches. Never overwrites.
 */
function writeBackup(repo, dir, list, doomed) {
  const outDir = assertOutsideCheckout(dir);
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const stem = path.join(outDir, `${path.basename(repo)}-branches-${stamp}-${process.pid}`);
  const bundle = `${stem}.bundle`;
  const listFile = `${stem}.refs.tsv`;
  if (fs.existsSync(bundle)) throw new UserError(`${bundle} already exists — pass --backup with another directory`);
  const format = objectFormat(repo);
  const { dir: tmp, store } = scratchRepo(format);
  try {
    const common = path.resolve(repo, must(repo, ['rev-parse', '--git-common-dir'], 'finding the object store'));
    fs.writeFileSync(path.join(store, 'objects', 'info', 'alternates'), `${path.join(common, 'objects')}\n`);
    const refs = [...list.heads].map(([name, sha]) => `create refs/heads/${name} ${sha}\n`).join('');
    must(store, ['update-ref', '--stdin'], 'recreating the branches for the backup', { input: refs });
    must(store, ['bundle', 'create', bundle, '--all'], 'writing the backup bundle');
    const rows = [...list.heads].map(([name, sha]) => `${sha}\t${name}\t${doomed.has(name) ? 'delete' : 'keep'}`);
    fs.writeFileSync(listFile, `${rows.join('\n')}\n`, { flag: 'wx' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { bundle, listFile };
}

/**
 * Read the backup back: `git bundle verify`, then unpack the WHOLE bundle into an empty repository
 * (`verify` alone does not read the pack), then every branch and commit of the list — read from disk
 * — must be in it, and the list must name every branch it was meant to. THROWS otherwise.
 */
function verifyBackup(repo, { bundle, listFile }, list) {
  const bad = (why) => new UserError(`the backup did not verify (${why}) — nothing was deleted; check the disk holding ${bundle}, then re-run \`colab branches prune --apply --backup <dir>\``);
  const { dir: tmp, store } = scratchRepo(objectFormat(repo));
  try {
    const verify = run(store, ['bundle', 'verify', bundle]);
    if (!verify.ok) throw bad(`git bundle verify: ${firstLine(verify)}`);
    const fetch = run(store, ['fetch', '--quiet', '--no-tags', bundle, '+refs/heads/*:refs/heads/*']);
    if (!fetch.ok) throw bad(`unpacking it: ${firstLine(fetch)}`);
    const found = new Map(must(store, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'], 'reading the backup back')
      .split('\n').filter(Boolean).map((l) => { const [ref, sha] = l.split(' '); return [ref.slice('refs/heads/'.length), sha]; }));
    let rows;
    try {
      rows = new Map(fs.readFileSync(listFile, 'utf8').split('\n').filter(Boolean).map((l) => { const [sha, name] = l.split('\t'); return [name, sha]; }));
    } catch (e) { throw bad(`the list could not be read: ${e.message}`); }
    if (rows.size !== list.heads.size) throw bad(`the list names ${rows.size} of ${list.heads.size} branches`);
    for (const [name, sha] of list.heads) {
      if (rows.get(name) !== sha) throw bad(`the list does not name ${name} at ${sha}`);
      if (found.get(name) !== sha) throw bad(`the bundle does not hold ${name} at ${sha}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Delete over git, each ref leased on the sha that was backed up. The exit code decides nothing. */
function pushDelete(repo, remote, items) {
  return run(repo, ['push', '--porcelain', '--no-follow-tags',
    ...items.map((b) => `--force-with-lease=refs/heads/${b.name}:${b.sha}`),
    remote, ...items.map((b) => `:refs/heads/${b.name}`)]);
}

/** Every head on the remote now, or null when it could not be read — a list with no branch at all is that. */
function readHeads(repo, remote) {
  const r = run(repo, ['ls-remote', '--heads', remote]);
  const heads = r.ok ? rule.parseLsRemote(r.stdout).heads : null;
  return heads && heads.size ? heads : null;
}

/**
 * Delete the branches of the backed-up list, group by group.
 *
 * `→ { deleted: [{name, sha}], kept: [{name, sha, why}], refused: [{name, sha, why}], stopped: why|null }`
 * `refused` are deletes that were pushed and did not happen; `stopped` leaves the rest untouched.
 */
function deleteInGroups(ctx, doomed, { days, groupSize = GROUP_SIZE, now = Date.now, progress = () => {} }) {
  const out = { deleted: [], kept: [], refused: [], stopped: null };
  for (let at = 0; at < doomed.length; at += groupSize) {
    const group = doomed.slice(at, at + groupSize);
    const rest = doomed.slice(at);
    const stop = (why) => { out.stopped = why; out.kept.push(...rest.map((b) => ({ ...b, why }))); };
    let fresh;
    try {
      fresh = gather({ ...ctx, only: group.map((b) => b.name) });
    } catch (e) {
      stop(`the re-read before deleting failed: ${e.message}`);
      return out;
    }
    if (fresh.forgeFailures.length) { stop(`the re-read before deleting failed: ${fresh.forgeFailures[0]}`); return out; }

    const still = [];
    for (const b of group) {
      const sha = fresh.facts.heads.get(b.name);
      if (sha === undefined) { out.kept.push({ ...b, why: 'it is no longer on the remote — somebody else removed it' }); continue; }
      if (sha !== b.sha) { out.kept.push({ ...b, why: 'it moved since the backup' }); continue; }
      const v = rule.classify(b.name, fresh.facts, { now: now(), days });
      if (v.verdict !== 'delete') { out.kept.push({ ...b, why: `changed since the first read: ${v.why}` }); continue; }
      still.push(b);
    }
    if (!still.length) continue;

    const push = pushDelete(ctx.repo, ctx.remote, still);
    const after = readHeads(ctx.repo, ctx.remote);
    if (!after) {
      const why = 'the remote could not be read back after the push, so what was deleted is not known — check with `git ls-remote --heads`';
      out.stopped = why;
      out.refused.push(...still.map((b) => ({ ...b, why })));
      out.kept.push(...doomed.slice(at + groupSize).map((b) => ({ ...b, why: 'not attempted: the run stopped' })));
      return out;
    }
    for (const b of still) {
      const result = rule.judgeReadback(b.sha, after.get(b.name));
      if (result === 'deleted') out.deleted.push(b);
      else if (result === 'moved') out.refused.push({ ...b, why: 'it gained a commit before the delete — the lease kept it' });
      else out.refused.push({ ...b, why: `the remote refused the delete (${pushReason(push, b.name)})` });
    }
    progress(out);
  }
  return out;
}

/** The porcelain line git printed for one ref's rejection, or the push's first error line. */
function pushReason(push, name) {
  const line = String(push.stdout || '').split('\n').find((l) => l.startsWith('!') && l.includes(`:refs/heads/${name}\t`));
  return line ? line.split('\t').pop() : firstLine(push);
}

module.exports = {
  GROUP_SIZE, assertWholeClone, remoteOf, gather, assertOutsideCheckout, writeBackup, verifyBackup,
  pushDelete, readHeads, deleteInGroups, protectedFrom,
};
