'use strict';
/**
 * #848 — the git half of `colab branches prune`: read the facts, write and verify the backup, delete
 * with a lease, read the result back. The rule itself is `branch-prune.js` (pure); the forge reads
 * are `branch-prune-forge.js`; who holds a branch on this machine is `branch-prune-holders.js`.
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
const landed = require('./landed.js');
const ownerBranch = require('./owner-branch.js');
const forge = require('./branch-prune-forge.js');
const holders = require('./branch-prune-holders.js');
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
  const inCheckout = holders.readIfThere(path.join(repo, DESCRIPTOR));
  if (inCheckout !== null) texts.push([`${DESCRIPTOR} in ${repo}`, inCheckout]);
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

/**
 * `branches.prune-after` as the remote's default branch states it now (#855) — never the checkout,
 * which may be old. A value that cannot be read stops the run: it is not "not set".
 */
function pruneAfter(repo, list) {
  const read = rule.readPruneAfter(descriptorAt(repo, list.heads.get(list.defaultBranch)));
  if (read.problem) {
    throw new UserError(`${DESCRIPTOR} on the remote's ${list.defaultBranch}, ${read.problem}, so how long a finished branch stays is not known and nothing is deleted — fix it on ${list.defaultBranch}, or pass --days <N>`);
  }
  return read.days;
}

function readKeepFile(file, remote) {
  // Only "no flag" is "no file". An empty path is a failed read, like any other.
  if (file === null || file === undefined) return null;
  try {
    return rule.parseKeepFile(fs.readFileSync(file, 'utf8'), remote);
  } catch (e) {
    throw new UserError(`keep file ${file}: ${e.message} — nothing is deleted; fix the file or re-run without --keep-file`);
  }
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
 * re-read before a delete. `flagDays` is `--days`, or null. `→ { facts, names, forgeFailures: [why] }`.
 */
function gather({ repo, common, remote, slug, engine, call, keepFile, flagDays = null, only = null }) {
  // Before the fetch: in a checkout damaged since the run began, git answers for the one around it.
  if (holders.commonDir(run, repo) !== common) {
    throw new UserError(`${repo} is no longer the repository this run started on — nothing more is deleted; check it with \`git -C ${repo} status\``);
  }
  const list = fetchAndList(repo, remote);
  const names = (only || [...list.heads.keys()]).filter((n) => list.heads.has(n)).sort();
  const keepList = readKeepFile(keepFile, remote);
  const facts = {
    ...list,
    protectedNames: protectedNames(repo, list),
    // With the flag given the key is not read: the flag states the wait.
    wait: rule.resolveWait(flagDays, flagDays === null ? pruneAfter(repo, list) : null, list.defaultBranch),
    keepNames: keepList && keepList.names,
    keepEntries: keepList && keepList.entries,
    holders: holders.read(repo, remote, { run, must }),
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
  while (holders.absent(existing) && existing !== path.dirname(existing)) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  const refuse = (at) => new UserError(`--backup ${dir} is inside a git repository (${at}) — pass --backup <dir> outside every checkout, e.g. --backup ~/branch-backups`);
  for (let d = real; ; d = path.dirname(d)) {
    if (holders.lookup(path.join(d, '.git'), fs.lstatSync)) throw refuse(d);
    if (holders.bareAt(d)) throw refuse(d);
    if (d === path.dirname(d)) break;
  }
  return path.join(real, path.relative(existing, target));
}

/** A bare scratch repository of the clone's object format, from no template. The caller removes `dir`. */
function scratchRepo(format) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-prune-'));
  const store = path.join(dir, 'store.git');
  must(dir, ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, store], 'creating a scratch repository');
  return { dir, store };
}

const objectFormat = (repo) => must(repo, ['rev-parse', '--show-object-format'], 'reading the object format');

const commonDirOf = (repo) => path.resolve(repo, must(repo, ['rev-parse', '--git-common-dir'], 'finding the object store'));

/** The list's first line: the commit a branch must be on to be left out of the bundle. */
const listHead = (list) => `# default branch ${list.defaultBranch} at ${list.heads.get(list.defaultBranch)}`;

/**
 * Write the backup of EVERY remote branch at the sha the list gave: the name/commit list, and a bundle
 * without the commits the default branch holds at the commit read in this run (#856). A branch wholly
 * on it is in the list only (git would leave it out of the bundle), and when every branch is, there is
 * no bundle (git refuses an empty one). The refs are recreated in a scratch repository borrowing this
 * clone's objects, so the bundle holds them as `refs/heads/<name>` — the form the restore command
 * fetches. Never overwrites. `→ { bundle: path | null, listFile, inBundle: Set name, base: sha }`
 */
function writeBackup(repo, dir, list, doomed) {
  const outDir = assertOutsideCheckout(dir);
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const stem = path.join(outDir, `${path.basename(repo)}-branches-${stamp}-${process.pid}`);
  const listFile = `${stem}.refs.tsv`;
  let bundle = `${stem}.bundle`;
  for (const file of [bundle, listFile]) {
    if (holders.lookup(file)) throw new UserError(`${file} already exists — pass --backup with another directory`);
  }
  const base = list.heads.get(list.defaultBranch);
  const format = objectFormat(repo);
  const { dir: tmp, store } = scratchRepo(format);
  let inBundle;
  try {
    fs.writeFileSync(path.join(store, 'objects', 'info', 'alternates'), `${path.join(commonDirOf(repo), 'objects')}\n`);
    const refs = [...list.heads].map(([name, sha]) => `create refs/heads/${name} ${sha}\n`).join('');
    must(store, ['update-ref', '--stdin'], 'recreating the branches for the backup', { input: refs });
    inBundle = new Set(must(store, ['for-each-ref', `--no-merged=${base}`, '--format=%(refname)', 'refs/heads/'], 'finding the branches with commits of their own')
      .split('\n').filter(Boolean).map((ref) => ref.slice('refs/heads/'.length)));
    if (inBundle.size) must(store, ['bundle', 'create', bundle, '--all', '--not', base], 'writing the backup bundle');
    else bundle = null;
    const rows = [...list.heads].map(([name, sha]) => `${sha}\t${name}\t${doomed.has(name) ? 'delete' : 'keep'}\t${inBundle.has(name) ? 'bundle' : 'default'}`);
    fs.writeFileSync(listFile, `${[listHead(list), ...rows].join('\n')}\n`, { flag: 'wx' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { bundle, listFile, inBundle, base };
}

/**
 * Read the backup back, in an empty repository that is given ONLY the default branch at the commit
 * read in this run, by a real fetch (a clone of a local path copies every object, so it would already
 * see the branch commits). It must then SHOW it cannot see the commits the bundle should bring: one
 * that can (an alternate object store, by any route) never unpacks the pack, so a damaged bundle
 * passes. Then `git bundle verify`, and the WHOLE bundle is unpacked (`verify` alone does not read the
 * pack). Every branch of the list — read from disk — must be at its commit, from the bundle or on the
 * default branch, and the list must name every branch it was meant to. THROWS otherwise.
 */
function verifyBackup(repo, { bundle, listFile }, list) {
  const bad = (why) => new UserError(`the backup did not verify (${why}) — nothing was deleted; check the disk holding ${bundle || listFile}, then re-run \`colab branches prune --apply --backup <dir>\``);
  const base = list.heads.get(list.defaultBranch);
  const { dir: tmp, store } = scratchRepo(objectFormat(repo));
  try {
    let lines;
    try { lines = fs.readFileSync(listFile, 'utf8').split('\n').filter(Boolean); } catch (e) { throw bad(`the list could not be read: ${e.message}`); }
    const rows = new Map(lines.filter((l) => !l.startsWith('#')).map((l) => { const [sha, name, , held] = l.split('\t'); return [name, { sha, held }]; }));
    if (rows.size !== list.heads.size) throw bad(`the list names ${rows.size} of ${list.heads.size} branches`);
    if (lines[0] !== listHead(list)) throw bad(`the list does not name the commit of ${list.defaultBranch}`);
    const inBundle = [];
    const onDefault = [];
    for (const [name, sha] of list.heads) {
      const row = rows.get(name);
      if (!row || row.sha !== sha) throw bad(`the list does not name ${name} at ${sha}`);
      if (row.held === 'bundle') inBundle.push({ name, sha });
      else if (row.held === 'default') onDefault.push({ name, sha });
      else throw bad(`the list does not say where ${name} is held`);
    }

    const filled = run(store, ['-c', 'protocol.version=2', '-c', 'protocol.file.allow=always',
      'fetch', '--quiet', '--no-tags', commonDirOf(repo), `${base}:refs/heads/${list.defaultBranch}`]);
    if (!filled.ok) throw bad(`reading ${list.defaultBranch} into the scratch repository: ${firstLine(filled)}`);
    const shas = [...new Set(list.heads.values())];
    const missing = new Set(must(store, ['cat-file', '--batch-check'], 'checking the scratch repository', { input: `${shas.join('\n')}\n` })
      .split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]));

    const notThere = (b) => bad(`${b.name} at ${b.sha} is listed as on ${list.defaultBranch} and is not there`);
    const absent = onDefault.find((b) => missing.has(b.sha));
    if (absent) throw notThere(absent);
    must(store, ['update-ref', '--stdin'], 'recreating the branches on the default branch',
      { input: onDefault.map((b, i) => `create refs/on-default/${i} ${b.sha}\n`).join('') });
    const off = must(store, ['for-each-ref', `--no-merged=${base}`, '--format=%(refname)', 'refs/on-default/'], 'comparing them with the default branch')
      .split('\n').filter(Boolean);
    if (off.length) throw notThere(onDefault[Number(off[0].slice('refs/on-default/'.length))]);

    if (!inBundle.length) return;
    if (inBundle.some((b) => !missing.has(b.sha))) throw bad('the scratch repository already sees these commits, so reading the bundle back would prove nothing');
    if (!bundle) throw bad('the list puts branches in a bundle and none was written');
    const verify = run(store, ['bundle', 'verify', bundle]);
    if (!verify.ok) throw bad(`git bundle verify: ${firstLine(verify)}`);
    const fetch = run(store, ['fetch', '--quiet', '--no-tags', bundle, '+refs/heads/*:refs/heads/*']);
    if (!fetch.ok) throw bad(`unpacking it: ${firstLine(fetch)}`);
    const found = new Map(must(store, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'], 'reading the backup back')
      .split('\n').filter(Boolean).map((l) => { const [ref, sha] = l.split(' '); return [ref.slice('refs/heads/'.length), sha]; }));
    for (const b of inBundle) {
      if (found.get(b.name) !== b.sha) throw bad(`the bundle does not hold ${b.name} at ${b.sha}`);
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
 * Delete the branches of the backed-up list, group by group. `backedUpOn` is the default branch's
 * commit the backup builds on: a group is deleted only while the default branch still contains it,
 * because a fresh clone of a rewritten default branch cannot restore from that backup (#856).
 *
 * `→ { deleted: [{name, sha}], kept: [{name, sha, why}], refused: [{name, sha, why}], stopped: why|null }`
 * `refused` are deletes that were pushed and did not happen; `stopped` leaves the rest untouched.
 */
function deleteInGroups(ctx, doomed, backedUpOn, { groupSize = GROUP_SIZE, now = Date.now, progress = () => {} } = {}) {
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
    const { defaultBranch, heads } = fresh.facts;
    const contains = run(ctx.repo, ['merge-base', '--is-ancestor', backedUpOn, heads.get(defaultBranch)]);
    if (!contains.ok) {
      stop(contains.code === 1
        ? `${defaultBranch} no longer contains ${backedUpOn}, the commit the backup builds on, so a fresh clone could not restore from that backup — re-run \`colab branches prune --apply --backup <dir>\` to back up the history it has now`
        : `whether ${defaultBranch} still contains ${backedUpOn} could not be read (${firstLine(contains)})`);
      return out;
    }

    const still = [];
    for (const b of group) {
      const sha = fresh.facts.heads.get(b.name);
      if (sha === undefined) { out.kept.push({ ...b, why: 'it is no longer on the remote — somebody else removed it' }); continue; }
      if (sha !== b.sha) { out.kept.push({ ...b, why: 'it moved since the backup' }); continue; }
      // The wait is the one read just now, not the one the run started with.
      const v = rule.classify(b.name, fresh.facts, { now: now(), days: fresh.facts.wait.days });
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
  commonDir: (dir) => holders.commonDir(run, dir),
};
