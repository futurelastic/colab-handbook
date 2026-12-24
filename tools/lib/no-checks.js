'use strict';
/**
 * #826 — "this repo has no checks": the measurements behind the ONE CI row an owner's verified
 * answer may pass. The door itself is `shipNoChecksDoor` in tools/colab; this module holds what it
 * reads, so each rule is testable on its own.
 *
 * "No checks" is strict on purpose, because the merge record will say nothing was tested:
 *   - no CI DEFINITION in the tree — the three workflow directories, plus the usual other CI files.
 *     A definition that has not run (no runner, not triggered yet) is still a check the repo has;
 *   - and NOTHING on the host at the commit — zero workflow runs, check runs and commit statuses, of
 *     any kind and any colour.
 * Every read that fails, is cut short or does not parse answers "unknown", never "none".
 *
 * Pure but for the injected `git` / `count`.
 */

const { WORKFLOW_DIRS } = require('./cure-diff');

const OTHER_CI_DIRS = ['.woodpecker', '.circleci'];
const OTHER_CI_FILES = ['.woodpecker.yml', '.woodpecker.yaml', '.gitlab-ci.yml', 'Jenkinsfile',
  '.drone.yml', '.travis.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml'];

/**
 * The CI definitions in the tree at `sha`: their paths, `[]` for none, null when the commit or tree
 * cannot be read. Inside a CI directory only YAML counts (a README beside the workflows defines
 * nothing) — but a symlink or submodule there counts, since what it holds is not readable here.
 */
function ciDefinitions(git, repo, sha) {
  if (!sha || !git.git(['cat-file', '-e', `${sha}^{commit}`], repo).ok) return null;
  const dirs = [...WORKFLOW_DIRS.map((d) => d.replace(/\/$/, '')), ...OTHER_CI_DIRS];
  const ls = git.git(['ls-tree', '-r', '-z', '--full-tree', sha, '--', ...dirs, ...OTHER_CI_FILES], repo);
  if (!ls.ok) return null;
  const found = [];
  for (const raw of ls.stdout.split('\0')) {
    if (!raw.trim()) continue;
    const m = /^\s*(\d+) \S+ \S+\t([\s\S]+)$/.exec(raw);
    if (!m) return null;
    const [, mode, file] = m;
    const under = dirs.some((d) => file.startsWith(`${d}/`));
    if (under && mode.startsWith('100') && !/\.ya?ml$/i.test(file)) continue;
    found.push(file);
  }
  return found;
}

/**
 * Is there anything at all on GitHub at `sha`? Three counts, each must read exactly 0. Any run of any
 * kind closes it — a green one too, since "no checks ran" would then be false. `count(endpoint)` is
 * git.ghTotalCount: a number, or null when unread.
 * @returns {{ ok: boolean, unread: boolean, reason: string }}
 */
function githubChecksAt(count, sha) {
  const at = String(sha).slice(0, 7);
  for (const [what, endpoint] of [
    ['workflow run', `actions/runs?head_sha=${sha}&per_page=1`],
    ['check run', `commits/${sha}/check-runs?per_page=1`],
    ['commit status', `commits/${sha}/status?per_page=1`],
  ]) {
    const n = count(endpoint);
    if (typeof n !== 'number') return { ok: false, unread: true, reason: `could not read the ${what}s at ${at} — an unread answer is never "none"` };
    if (n !== 0) return { ok: false, unread: false, reason: `${n} ${what}(s) exist at ${at}, so the repo has checks` };
  }
  return { ok: true, unread: false, reason: '' };
}

/** `host/path` for a URL or scp-style remote, the path itself for a local one — to tell two remotes apart. */
function remoteIdentity(url) {
  const s = String(url || '').trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(s)
    || /^(?:[^/@\s]+@)?([^/:\s]{2,}):(?!\/\/)(.+)$/.exec(s);
  return m ? `${m[1].toLowerCase()}/${m[2].replace(/^\/+/, '')}` : s;
}

const TRAILER_KEY = 'CI-Owner-Answer';

/** The squash trailer of a ship that landed on no checks. */
function answerTrailer(v) {
  return `${TRAILER_KEY}: no-checks head ${v.head} answer ${v.answerId} by ${v.answeredBy}`;
}

/** Every line of `message` that claims to be that trailer. */
function answerTrailerLines(message) {
  return String(message || '').split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => /^CI-Owner-Answer\s*:/i.test(l));
}

/** null when `message` carries exactly the trailer ship wrote (or none, when it wrote none), else why not. */
function trailerProblem(message, expected = null) {
  const lines = answerTrailerLines(message);
  const want = expected ? [expected] : [];
  if (lines.length === want.length && lines.every((l, i) => l === want[i])) return null;
  return `the squash message carries a \`${TRAILER_KEY}:\` line ship did not write (${lines.length} found, ${want.length} expected) — ` +
    'only ship records that an owner accepted a merge; reword the commit or --message that holds it';
}

module.exports = { OTHER_CI_DIRS, OTHER_CI_FILES, ciDefinitions, githubChecksAt, remoteIdentity, answerTrailer, answerTrailerLines, trailerProblem };
