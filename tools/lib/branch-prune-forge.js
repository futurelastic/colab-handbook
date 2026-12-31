'use strict';
/**
 * #848 — the three forge reads `colab branches prune` needs, on GitHub, each complete or failed:
 * issue state, open pull requests, protected branches. A read that is partial is a failed read.
 *
 * Batched on purpose: a repo with several hundred branches costs under 20 calls (100 issues per
 * GraphQL query, 100 pull requests or branches per page). Not part of the tracker contract — this is
 * one command's read, and a forge without it (Forgejo records no close reason) deletes nothing.
 *
 * Every function takes `call(args) → { ok, stdout, stderr }` (a `gh` spawn) so tests script it.
 */

const ISSUES_PER_CALL = 100;
const PAGE = 100;
const MAX_PAGES = 200;

const firstLine = (s) => String(s || '').split('\n').find(Boolean) || 'no detail';

function json(stdout) {
  try { return JSON.parse(stdout); } catch (_) { return null; }
}

/** `owner/name` or `host/owner/name` (tracker-github `pinnedRepo`) → `{ host, owner, name }`. */
function splitSlug(slug) {
  const parts = String(slug || '').split('/');
  if (parts.length === 2) return { host: null, owner: parts[0], name: parts[1] };
  if (parts.length === 3) return { host: parts[0], owner: parts[1], name: parts[2] };
  return null;
}

// Always named: without it `gh api` asks whichever host GH_HOST holds, where this repository's pull
// requests would read as none. A two-part slug is github.com (tracker-github `ghRepoFromUrl`).
const hostArgs = (s) => ['--hostname', s.host || 'github.com'];

function graphql(call, s, query, vars = {}) {
  const args = ['api', 'graphql', ...hostArgs(s), '-f', `query=${query}`, '-f', `owner=${s.owner}`, '-f', `name=${s.name}`];
  for (const [k, v] of Object.entries(vars)) args.push('-f', `${k}=${v}`);
  const r = call(args);
  // `gh` exits non-zero when the body carries `errors`, and still prints the body.
  return { r, body: json(r.stdout) };
}

function issueQuery(numbers) {
  const fields = numbers.map((n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state stateReason closedAt labels(first: 100) { totalCount nodes { name } } } }`).join(' ');
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
}

/**
 * `→ { ok: true, map: Map n → { kind, state, stateReason, closedAt, labels, labelsComplete } }`.
 * A number GitHub says does not exist is `kind: 'missing'`; a number simply absent from the answer is
 * left out of the map (its own reason to keep); any other error fails the whole read.
 */
function readIssues(call, slug, numbers) {
  const s = splitSlug(slug);
  if (!s) return { ok: false, why: `"${slug}" is not an owner/name` };
  const map = new Map();
  const wanted = [...new Set(numbers)].sort((a, b) => a - b);
  for (let at = 0; at < wanted.length; at += ISSUES_PER_CALL) {
    const chunk = wanted.slice(at, at + ISSUES_PER_CALL);
    const { r, body } = graphql(call, s, issueQuery(chunk));
    const repo = body && body.data && body.data.repository;
    if (!repo) return { ok: false, why: `the issue read failed (${firstLine(r.stderr)})` };
    const errors = Array.isArray(body.errors) ? body.errors : [];
    const notFound = new Set();
    for (const e of errors) {
      // Only "this number does not exist" is an answer; an error anywhere deeper is a partial read.
      const m = e && e.type === 'NOT_FOUND' && Array.isArray(e.path) && e.path.length === 2 && /^i(\d+)$/.exec(String(e.path[1]));
      if (!m) return { ok: false, why: `the issue read failed (${firstLine(e && e.message)})` };
      notFound.add(Number(m[1]));
    }
    if (!r.ok && !errors.length) return { ok: false, why: `the issue read failed (${firstLine(r.stderr)})` };
    for (const n of chunk) {
      const node = repo[`i${n}`];
      if (node === null && notFound.has(n)) { map.set(n, { kind: 'missing' }); continue; }
      if (!node) continue;
      if (node.__typename === 'PullRequest') { map.set(n, { kind: 'pr' }); continue; }
      if (node.__typename !== 'Issue') continue;
      const nodes = node.labels && Array.isArray(node.labels.nodes) ? node.labels.nodes : null;
      map.set(n, {
        kind: 'issue',
        state: node.state,
        stateReason: node.stateReason || null,
        closedAt: node.closedAt || null,
        labels: nodes ? nodes.map((l) => l && l.name) : null,
        labelsComplete: !!nodes && node.labels.totalCount === nodes.length,
      });
    }
  }
  return { ok: true, map };
}

const PR_QUERY = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { pullRequests(states: OPEN, first: ${PAGE}, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { headRefName baseRefName } } } }`;

/** Every open pull request's head and base branch name, or a failed read — never a short list. */
function readOpenPrs(call, slug) {
  const s = splitSlug(slug);
  if (!s) return { ok: false, why: `"${slug}" is not an owner/name` };
  const heads = new Set();
  const bases = new Set();
  let after = null;
  let rows = 0;
  const failed = (why) => ({ ok: false, why: `the open pull request read failed (${why})` });
  for (let page = 0; page < MAX_PAGES; page++) {
    const { r, body } = graphql(call, s, PR_QUERY, after ? { after } : {});
    const prs = body && body.data && body.data.repository && body.data.repository.pullRequests;
    if (!r.ok || (body && body.errors) || !prs || !Array.isArray(prs.nodes) || !prs.pageInfo) return failed(firstLine(r.stderr || (body && body.errors && body.errors[0] && body.errors[0].message)));
    for (const n of prs.nodes) {
      if (!n || typeof n.headRefName !== 'string' || typeof n.baseRefName !== 'string') return failed('a row without its branch names');
      heads.add(n.headRefName);
      bases.add(n.baseRefName);
    }
    rows += prs.nodes.length;
    if (prs.pageInfo.hasNextPage === false) {
      return rows === prs.totalCount ? { ok: true, heads, bases } : failed(`${rows} rows of ${prs.totalCount}`);
    }
    if (prs.pageInfo.hasNextPage !== true || !prs.pageInfo.endCursor) return failed('the page does not say where the next one starts');
    after = prs.pageInfo.endCursor;
  }
  return failed('too many pages');
}

/** Every branch the forge marks protected, read until an empty page — a short page is not the end. */
function readProtected(call, slug) {
  const s = splitSlug(slug);
  if (!s) return { ok: false, why: `"${slug}" is not an owner/name` };
  const names = new Set();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = call(['api', ...hostArgs(s), `repos/${s.owner}/${s.name}/branches?protected=true&per_page=${PAGE}&page=${page}`]);
    const rows = r.ok ? json(r.stdout) : null;
    if (!Array.isArray(rows) || rows.some((b) => !b || typeof b.name !== 'string')) {
      return { ok: false, why: `the protected branch read failed (${firstLine(r.stderr)})` };
    }
    if (!rows.length) return { ok: true, names };
    for (const b of rows) names.add(b.name);
  }
  return { ok: false, why: 'the protected branch read failed (too many pages)' };
}

module.exports = { ISSUES_PER_CALL, splitSlug, readIssues, readOpenPrs, readProtected };
