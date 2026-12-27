'use strict';
// #848 — the pure rule. Every fact missing on its own must keep the branch.

const test = require('node:test');
const assert = require('node:assert');
const prune = require('./branch-prune.js');
const { referencesIssue } = require('./spent-carriers.js');

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-30T00:00:00Z');
const SHA = 'a'.repeat(40);
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const sec = (daysAgo) => Math.floor((NOW - daysAgo * DAY) / 1000);
const issue = (over = {}) => ({ kind: 'issue', state: 'CLOSED', stateReason: 'COMPLETED', closedAt: iso(30), labels: [], labelsComplete: true, ...over });

/** Facts under which `name` is finished; each test breaks exactly one. */
function facts(name = 'feat/x-7', over = {}) {
  return {
    defaultBranch: 'main',
    heads: new Map([[name, SHA]]),
    claimLocks: new Set(),
    claimRefs: [],
    protectedNames: new Map(),
    keepNames: null,
    holders: { worktreeBranches: new Map(), detachedShas: new Set(), localClaims: new Set() },
    issues: { ok: true, map: new Map([[7, issue()]]) },
    prs: { ok: true, heads: new Set(), bases: new Set() },
    protection: { ok: true, names: new Set() },
    naming: new Map([[7, sec(30)]]),
    git: () => ({ ancestor: false, newest: sec(40), landed: () => false }),
    ...over,
  };
}
const judge = (f, name = 'feat/x-7') => prune.classify(name, f, { now: NOW, days: 14 });
const withIssue = (over) => facts('feat/x-7', { issues: { ok: true, map: new Map([[7, issue(over)]]) } });
const evidence = (over) => facts('feat/x-7', { git: () => ({ ancestor: false, newest: sec(40), landed: () => false, ...over }) });

test('#848: the finished shapes', () => {
  assert.deepStrictEqual([judge(facts()).verdict, judge(facts()).code], ['delete', 'shipped']);
  const merged = judge(facts('feat/x-7', { naming: new Map(), git: () => ({ ancestor: true, newest: null }) }));
  assert.deepStrictEqual([merged.verdict, merged.code], ['delete', 'merged']);
});

test('#848 point 1: a commit as new as the ship keeps the branch unless its content landed', () => {
  assert.strictEqual(judge(evidence({ newest: sec(2) })).code, 'unclear');
  assert.strictEqual(judge(evidence({ newest: sec(30) })).code, 'unclear', 'equal counts as newer');
  assert.strictEqual(judge(evidence({ newest: sec(2), landed: () => true })).verdict, 'delete');
  // a later "follow-up to #7" on the default branch does not move the cutoff past the close
  assert.strictEqual(judge({ ...evidence({ newest: sec(10) }), naming: new Map([[7, sec(1)]]) }).code, 'unclear');
  // no commit names the issue
  assert.strictEqual(judge(facts('feat/x-7', { naming: new Map() })).code, 'unclear');
  // content landed alone is not enough without the naming commit
  assert.strictEqual(judge({ ...evidence({ landed: () => true }), naming: new Map() }).code, 'unclear');
});

test('#848 point 4: every fact that is not known keeps, each with its own reason', () => {
  const cases = [
    ['descriptor', { protectedNames: undefined }, 'descriptor-unread'],
    ['holders', { holders: undefined }, 'holders-unread'],
    ['issue read', { issues: { ok: false, why: 'x' } }, 'issues-unread'],
    ['no issue facts', { issues: undefined }, 'issues-unread'],
    ['number not answered', { issues: { ok: true, map: new Map() } }, 'number-unanswered'],
    ['missing number', { issues: { ok: true, map: new Map([[7, { kind: 'missing' }]]) } }, 'number-missing'],
    ['pull request number', { issues: { ok: true, map: new Map([[7, { kind: 'pr' }]]) } }, 'number-is-pr'],
    ['pr read', { prs: { ok: false, why: 'x' } }, 'prs-unread'],
    ['no pr facts', { prs: undefined }, 'prs-unread'],
    ['protection read', { protection: { ok: false, why: 'x' } }, 'protection-unread'],
    ['git', { git: undefined }, 'git-unread'],
    ['ancestry', { git: () => ({ ancestor: null }) }, 'git-unread'],
    ['commit times', { git: () => ({ ancestor: false, newest: null, landed: () => true }) }, 'git-unread'],
    ['history', { naming: null }, 'git-unread'],
  ];
  for (const [what, over, code] of cases) {
    const v = judge(facts('feat/x-7', over));
    assert.deepStrictEqual([v.verdict, v.code], ['keep', code], what);
  }
  for (const [over, code] of [
    [{ stateReason: null }, 'no-close-reason'],
    [{ state: undefined }, 'state-unknown'],
    [{ closedAt: null }, 'closed-at-unknown'],
    [{ closedAt: iso(-5) }, 'closed-at-unknown'],
    [{ labelsComplete: false }, 'labels-unread'],
    [{ labels: null }, 'labels-unread'],
  ]) assert.deepStrictEqual([judge(withIssue(over)).verdict, judge(withIssue(over)).code], ['keep', code], code);
});

test('#848: open, reopened and not-shipped are listed for a person; young and held are kept', () => {
  assert.strictEqual(judge(withIssue({ state: 'OPEN', stateReason: null })).code, 'open-issue');
  assert.strictEqual(judge(withIssue({ state: 'OPEN', stateReason: 'REOPENED' })).code, 'reopened');
  for (const stateReason of ['NOT_PLANNED', 'DUPLICATE']) assert.deepStrictEqual([judge(withIssue({ stateReason })).verdict, judge(withIssue({ stateReason })).code], ['review', 'not-shipped']);
  assert.strictEqual(judge(withIssue({ closedAt: iso(13.9) })).code, 'too-young');
  assert.strictEqual(judge(withIssue({ closedAt: iso(14) })).verdict, 'delete');
  assert.strictEqual(judge(withIssue({ labels: ['in-progress'] })).code, 'claimed');
});

test('#848 point 2: each holder on its own keeps the branch', () => {
  const holders = (over) => ({ holders: { worktreeBranches: new Map(), detachedShas: new Set(), localClaims: new Set(), ...over } });
  for (const [what, over, code] of [
    ['claim lock', { claimLocks: new Set([7]) }, 'claimed'],
    ['legacy ref by name', { claimRefs: ['feat/x-7'] }, 'claimed'],
    ['legacy ref by number', { claimRefs: ['fix/other-7'] }, 'claimed'],
    ['local claim', holders({ localClaims: new Set([7]) }), 'claimed'],
    ['worktree', holders({ worktreeBranches: new Map([['feat/x-7', '/w']]) }), 'worktree'],
    ['detached worktree', holders({ detachedShas: new Set([SHA]) }), 'worktree'],
    ['keep file', { keepNames: new Set(['feat/x-7']) }, 'keep-file'],
    ['open pr head', { prs: { ok: true, heads: new Set(['feat/x-7']), bases: new Set() } }, 'open-pr'],
    ['open pr base', { prs: { ok: true, heads: new Set(), bases: new Set(['feat/x-7']) } }, 'open-pr'],
    ['protected', { protection: { ok: true, names: new Set(['feat/x-7']) } }, 'protected'],
  ]) {
    const v = judge(facts('feat/x-7', over));
    assert.deepStrictEqual([v.verdict, v.code], ['keep', code], what);
  }
});

test('#848 point 6: always-kept names, and a revert sha is never read as an issue', () => {
  const all = new Map([[7, issue()], [99, issue()], [1234567, issue()]]);
  for (const name of ['production', 'release/x-7', 'ship-batch/x-7', 'dependabot/npm/x-7', 'claim/7']) {
    const v = judge(facts(name, { issues: { ok: true, map: all } }), name);
    assert.deepStrictEqual([v.verdict, v.code], ['keep', 'always-kept'], name);
  }
  assert.strictEqual(judge(facts('dev', { defaultBranch: 'dev' }), 'dev').code, 'default-branch');
  assert.strictEqual(judge(facts('main', { defaultBranch: 'dev' }), 'main').code, 'always-kept');
  assert.strictEqual(judge(facts('line-7', { protectedNames: new Map([['line-7', 'an integration line']]) }), 'line-7').code, 'always-kept');
  const revert = 'fix/revert-1234567-99';
  const v = judge(facts(revert, { issues: { ok: true, map: new Map([[99, issue()]]) }, naming: new Map([[99, sec(30)]]) }), revert);
  assert.deepStrictEqual([v.verdict, /#99 /.test(v.why), /1234567/.test(v.why)], ['delete', true, false]);
  assert.strictEqual(judge(facts('feat/no-number'), 'feat/no-number').code, 'no-issue');
  assert.strictEqual(judge(facts('feat/x-99999999999'), 'feat/x-99999999999').code, 'number-missing');
});

test('#848: a grouped branch needs every issue', () => {
  const name = 'feat/x-7-8';
  const f = facts(name, { issues: { ok: true, map: new Map([[7, issue()], [8, issue({ state: 'OPEN' })]]) } });
  assert.strictEqual(judge(f, name).code, 'open-issue');
  const young = facts(name, { issues: { ok: true, map: new Map([[7, issue()], [8, issue({ closedAt: iso(3) })]]) }, naming: new Map([[7, sec(30)], [8, sec(3)]]) });
  assert.strictEqual(judge(young, name).code, 'too-young', 'the LAST close counts');
});

test('#848/#855: --days — at least 1, and null when the flag is not given', () => {
  assert.strictEqual(prune.parseDays(undefined), null);
  assert.strictEqual(prune.parseDays('1'), 1);
  assert.strictEqual(prune.parseDays('90'), 90);
  for (const bad of ['0', '-14', '7.5', 'abc', '', '1e3', '3d']) assert.throws(() => prune.parseDays(bad), /at least 1/, bad);
});

test('#855: branches.prune-after — the values that state a wait', () => {
  const read = (text) => prune.readPruneAfter(text);
  for (const [text, days] of [
    ['branches:\n  prune-after: 3d\n', 3], ['branches:\n  prune-after: 1d\n', 1], ['trunk: main\nbranches:   # why\n    prune-after: "30d" # why\nstack: x\n', 30],
    ['branches:\n\n  # prune-after: 1d\n  prune-after: \'7d\'\n', 7], ['\uFEFFbranches:\r\n  prune-after: 5d\r\n', 5], ['branches:\n  prune-after : 4d\n', 4],
  ]) assert.deepStrictEqual(read(text), { days, problem: null }, JSON.stringify(text));
});

test('#855: not set is its own answer', () => {
  for (const text of [null, undefined, '', 'trunk: main\n', 'branches:\ntrunk: main\n', 'branches: null\n', 'branches: ~\n',
    'branches:\n  # prune-after: 3d\n', '# branches:\n#   prune-after: 3d\n', 'stack: prune-after the branches\n', 'branchPrefix: machine\n']) {
    assert.deepStrictEqual(prune.readPruneAfter(text), { days: null, problem: null }, JSON.stringify(text));
  }
});

test('#855: anything that tries to set the wait and cannot be read is a problem, never "not set"', () => {
  const under = /takes one key, "prune-after: <N>d"/;
  const value = /expected a whole number of days of at least 1/;
  const outside = /only as an indented key under "branches:"/;
  for (const [text, why] of [
    ['branches:\n  prune-after: 0d\n', value], ['branches:\n  prune-after: 3\n', value], ['branches:\n  prune-after: 3w\n', value],
    ['branches:\n  prune-after:\n', value], ['branches:\n  prune-after: ""\n', value], ['branches:\n  prune-after: -3d\n', value],
    ['branches:\n  prune-after: 1.5d\n', value], ['branches:\n  prune-after: "3d\n', value], ['branches:\n  prune-after:\n    3d\n', value],
    ['branches:\n  prune_after: 30d\n', under], ['branches:\n  pruneAfter: 30d\n', under], ['branches:\n  prune-after-days: 30\n', under],
    ['branches:\n  prune-after: 30d\n  other: 1\n', under], ['branches:\n  old:\n    prune-after: 3d\n', under],
    ['branches:\n  - prune-after: 3d\n', under], ['branches:\n- prune-after\n', /a map, not a list/],
    ['branches:\n  prune-after: 30d\n  prune-after: 3d\n', /stated twice/], ['branches:\n  prune-after: 3d\nbranches:\n', /stated twice/],
    ['branches: 3d\n', /takes an indented/], ['branches: {prune-after: 30d}\n', /takes an indented/],
    ['prune-after: 30d\n', outside], ['prune_after: 30d\n', outside], ['branches:\nprune-after: 30d\n', outside],
    ['release:\n  prune-after: 30d\n', outside], ['branch:\n  prune-after: 30d\n', outside], ['  branches:\n    prune-after: 30d\n', outside],
    ['branches: null\n  prune-after: 30d\n', outside],
    ['branches.prune-after: 30d\n', outside], ['branch: {prune-after: 30d}\n', outside], ['release: {prune-after: 30d}\n', outside],
    ['release: {a: 1,prune-after: 30d}\n', outside], ['"branches.prune-after": 30d\n', outside],
    ['branches-prune-after: 30d\n', outside], ['branches_prune_after: 30d\n', outside], ['branchesPruneAfter: 30d\n', outside],
    ['branches/prune-after: 30d\n', outside], ['prune-after-days: 30\n', outside], ['  branches: {prune-after: 30d}\n', outside],
  ]) {
    const r = prune.readPruneAfter(text);
    assert.strictEqual(r.days, null, JSON.stringify(text));
    assert.match(r.problem || '(none)', why, JSON.stringify(text));
  }
});

test('#858: the key written without a colon is a problem that names the line, never "not set"', () => {
  for (const line of ['prune-after = 30d', 'prune-after=30d', 'prune-after 30d', 'prune_after 30', 'prune-after', 'pruneAfter "30d"', 'prune after = 30d',
    'branches.prune-after 30d', 'branches.prune-after = 30d', 'branches prune-after 30d', 'branch_prune_after\t30d', 'branches/prune-after 30d',
    '  prune-after = 30d', '- prune-after 30d', 'prune-after-days 30']) {
    const r = prune.readPruneAfter(`trunk: main\n${line}\n`);
    assert.strictEqual(r.days, null, JSON.stringify(line));
    assert.match(r.problem || '(none)', /^line 2: prune-after is read only as an indented key under "branches:"/, JSON.stringify(line));
  }
});

test('#858: words about pruning that set nothing still read as not set', () => {
  for (const text of ['# prune-after = 30d\n', 'trunk: main # prune-after 30d\n', 'stack: prune-after the branches\n', 'notes: |\n  prune after 30 days of quiet\n',
    'notes: |\n  prune-after the release is out\n', 'stack: x, prune-after = 30d\n']) {
    assert.deepStrictEqual(prune.readPruneAfter(text), { days: null, problem: null }, JSON.stringify(text));
  }
});

// Decided on #858: a key that merely CONTAINS the words stays refused, as since #855 — a refusal
// deletes nothing and names the line; reading a near miss as "not set" deletes at 14 days.
test('#858: an unrelated key that contains the words is refused too', () => {
  assert.match(prune.readPruneAfter('cache-prune-after-days: 7\n').problem || '(none)', /^line 1: prune-after is read only/);
});

test('#855: the flag, then the key, then 14 days', () => {
  assert.deepStrictEqual(prune.resolveWait(30, 3, 'main'), { days: 30, source: '--days' });
  assert.deepStrictEqual(prune.resolveWait(1, 30, 'main'), { days: 1, source: '--days' });
  assert.deepStrictEqual(prune.resolveWait(null, 3, 'dev'), { days: 3, source: 'branches.prune-after on dev' });
  assert.deepStrictEqual(prune.resolveWait(null, null, 'main'), { days: 14, source: 'the default: main states no branches.prune-after' });
});

test('#855: the edge of the wait, to the second', () => {
  const name = 'feat/x-7';
  for (const days of [1, 3, 14]) {
    const at = (age) => prune.classify(name, withIssue({ closedAt: new Date(NOW - age).toISOString() }), { now: NOW, days }).code;
    assert.strictEqual(at(days * DAY + 1000), 'shipped', `just over ${days}`);
    assert.strictEqual(at(days * DAY), 'shipped', `exactly ${days}`);
    assert.strictEqual(at(days * DAY - 1000), 'too-young', `just under ${days}`);
  }
});

test('#848: the keep file', () => {
  const { names, entries } = prune.parseKeepFile('feat/a-1\n\n origin/feat/b-2 \nrefs/heads/feat/c-3\r\nremotes/origin/feat/d-4\nrefs/remotes/origin/feat/e-5\nheads/feat/f-6\n');
  for (const n of ['feat/a-1', 'feat/b-2', 'feat/c-3', 'feat/d-4', 'feat/e-5', 'feat/f-6']) assert.ok(names.has(n), n);
  assert.deepStrictEqual(entries.map((e) => e.line), [1, 3, 4, 5, 6, 7]);
  for (const bad of ['refs/tags/v1', 'refs/remotes/upstream/feat/x-1', 'remotes/upstream/feat/x-1', 'refs/claims/feat/x-1']) {
    assert.throws(() => prune.parseKeepFile(`ok\n${bad}\n`), /line 2 is not a branch of origin/, bad);
  }
  assert.throws(() => prune.parseKeepFile('\n \n'), /names no branch/);
  for (const bad of ['two words', 'a..b', '-x', 'x/', 'a:b', 'a*']) assert.throws(() => prune.parseKeepFile(`ok\n${bad}\n`), /line 2/, bad);
});

test('#848: ls-remote — full shas, nested names, claim locks and legacy refs', () => {
  const s = 'b'.repeat(40);
  const out = prune.parseLsRemote([
    'ref: refs/heads/main\tHEAD', `${s}\tHEAD`, `${s}\trefs/heads/main`, `${s}\trefs/heads/a/b/feat/x-1`,
    `${s}\trefs/heads/claim/12`, `${s}\trefs/claims/feat/y-2`, `${s}\trefs/tags/v1`,
  ].join('\n'));
  assert.strictEqual(out.defaultBranch, 'main');
  assert.deepStrictEqual([...out.heads.keys()], ['main', 'a/b/feat/x-1', 'claim/12']);
  assert.deepStrictEqual([...out.claimLocks], [12]);
  assert.deepStrictEqual(out.claimRefs, ['feat/y-2']);
  assert.ok(prune.parseLsRemote(`${s}\trefs/heads/feat/a\u00a0b-1`).heads.has('feat/a\u00a0b-1'), 'every branch the remote lists is read');
});

test('#848: the naming index takes the newest commit and agrees with referencesIssue', () => {
  const messages = [
    [100, 'feat: a (#84)\n\nCloses #848'], [300, 'docs: follow-up #848'], [200, 'see #848,#9'],
    [400, 'other/repo#5 and x_#6 and &#7; and a#8'], [50, '(#10)\n#11'],
  ];
  const index = prune.namingIndex(messages.map(([t, m]) => `${t}\x00${m}\x1e`).join('\n'));
  assert.strictEqual(index.get(848), 300);
  assert.strictEqual(index.get(84), 100);
  assert.strictEqual(index.get(9), 200);
  for (const n of [5, 6, 7, 8, 9, 10, 11, 84, 848]) {
    assert.strictEqual(index.has(n), messages.some(([, m]) => referencesIssue(m, n)), `#${n}`);
  }
});

test('#848: the read-back decides, and printed commands are quoted', () => {
  assert.strictEqual(prune.judgeReadback('a', undefined), 'deleted');
  assert.strictEqual(prune.judgeReadback('a', 'a'), 'refused');
  assert.strictEqual(prune.judgeReadback('a', 'b'), 'moved');
  assert.strictEqual(prune.shellQuote('feat/x-1'), 'feat/x-1');
  assert.strictEqual(prune.shellQuote("feat/$(x);'-1"), "'feat/$(x);'\\''-1'");
});
