'use strict';
// #848 — the forge reads: complete, or failed. Never short.

const test = require('node:test');
const assert = require('node:assert');
const forge = require('./branch-prune-forge.js');

const ok = (body) => ({ ok: true, stdout: JSON.stringify(body), stderr: '' });
const failed = (body, stderr = 'gh: boom') => ({ ok: false, stdout: body ? JSON.stringify(body) : '', stderr });
const scripted = (...answers) => {
  const calls = [];
  const call = (args) => { calls.push(args); return answers[Math.min(calls.length, answers.length) - 1]; };
  return { call, calls };
};
const issueNode = (over = {}) => ({ __typename: 'Issue', state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-01-01T00:00:00Z', labels: { totalCount: 1, nodes: [{ name: 'a' }] }, ...over });

test('#848: issues — missing, pull request, absent from the answer and truncated labels stay distinct', () => {
  const body = {
    data: { repository: { i1: issueNode(), i2: null, i3: { __typename: 'PullRequest' }, i5: issueNode({ labels: { totalCount: 200, nodes: [] } }), i6: null } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'i2'], message: 'no' }],
  };
  const r = forge.readIssues(scripted(failed(body)).call, 'o/r', [1, 2, 3, 4, 5, 6]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.map.get(1).state, 'CLOSED');
  assert.strictEqual(r.map.get(2).kind, 'missing');
  assert.strictEqual(r.map.get(3).kind, 'pr');
  assert.strictEqual(r.map.has(4), false, 'absent from the answer');
  assert.strictEqual(r.map.get(5).labelsComplete, false);
  assert.strictEqual(r.map.has(6), false, 'null without NOT_FOUND is not "does not exist"');
});

test('#848: issues — any other error, no body, or a silent failure fails the whole read', () => {
  const data = { repository: { i1: issueNode() } };
  for (const [what, answer] of [
    ['rate limit', failed({ data, errors: [{ type: 'RATE_LIMITED', message: 'slow down' }] })],
    ['error on a field', failed({ data, errors: [{ type: 'NOT_FOUND', path: ['repository', 'i1', 'labels'] }] })],
    ['repository not found', failed({ data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'] }] })],
    ['no body', failed(null)],
    ['not JSON', { ok: true, stdout: '<html>', stderr: '' }],
    ['exit 1 with a clean body', failed({ data })],
  ]) assert.strictEqual(forge.readIssues(scripted(answer).call, 'o/r', [1]).ok, false, what);
});

test('#848: issues — 100 per call, and a later batch that fails fails the read', () => {
  const numbers = Array.from({ length: 250 }, (_, i) => i + 1);
  const all = ok({ data: { repository: {} } });
  const s = scripted(all);
  assert.strictEqual(forge.readIssues(s.call, 'o/r', [...numbers, ...numbers]).ok, true);
  assert.strictEqual(s.calls.length, 3, 'duplicates are asked once');
  assert.strictEqual(forge.readIssues(scripted(all, failed(null)).call, 'o/r', numbers).ok, false);
});

const prPage = (rows, { total = rows.length, next = null } = {}) => ok({
  data: { repository: { pullRequests: { totalCount: total, pageInfo: { hasNextPage: !!next, endCursor: next }, nodes: rows } } },
});
const pr = (head, base = 'main') => ({ headRefName: head, baseRefName: base });

test('#848: open pull requests — pages are followed, and anything short fails', () => {
  const s = scripted(prPage([pr('a')], { total: 2, next: 'c1' }), prPage([pr('b', 'x')], { total: 2 }));
  const r = forge.readOpenPrs(s.call, 'o/r');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual([[...r.heads], [...r.bases]], [['a', 'b'], ['main', 'x']]);
  assert.ok(s.calls[1].includes('after=c1'));
  for (const [what, answers] of [
    ['second page fails', [prPage([pr('a')], { total: 2, next: 'c1' }), failed(null)]],
    ['fewer rows than the total', [prPage([pr('a')], { total: 3 })]],
    ['next page with no cursor', [ok({ data: { repository: { pullRequests: { totalCount: 1, pageInfo: { hasNextPage: true, endCursor: null }, nodes: [pr('a')] } } } })]],
    ['a row without names', [prPage([{ headRefName: 'a' }])]],
    ['errors beside data', [ok({ data: { repository: { pullRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } } }, errors: [{ message: 'x' }] })]],
  ]) assert.strictEqual(forge.readOpenPrs(scripted(...answers).call, 'o/r').ok, false, what);
});

test('#848: protected branches — read until an empty page; a failed page fails', () => {
  const s = scripted(ok([{ name: 'a' }]), ok([{ name: 'b' }]), ok([]));
  const r = forge.readProtected(s.call, 'o/r');
  assert.deepStrictEqual([r.ok, [...r.names]], [true, ['a', 'b']]);
  assert.strictEqual(s.calls.length, 3, 'a short page is not the end');
  assert.strictEqual(forge.readProtected(scripted(ok([{ name: 'a' }]), failed(null)).call, 'o/r').ok, false);
  assert.strictEqual(forge.readProtected(scripted(ok({ message: 'no' })).call, 'o/r').ok, false);
});

test('#848: an Enterprise host is passed to gh', () => {
  const s = scripted(ok([]));
  forge.readProtected(s.call, 'git.example.invalid/o/r');
  assert.deepStrictEqual(s.calls[0].slice(0, 3), ['api', '--hostname', 'git.example.invalid']);
});
