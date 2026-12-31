'use strict';
/** #793: unit tests for tools/lib/coauthor.js and its one hook into the squash composer — pure. */
const test = require('node:test');
const assert = require('node:assert');
const { parseConfig, cleanName, isForgeNoreply, parseReply, render, creditLines, omittedFrom, stripOmitted } = require('./coauthor');
const { composeSquashMessage } = require('./squash');

const GH = { engine: 'github', host: 'github.com' };
const FORGE = { engine: 'forgejo', host: 'git.example.test' };
const ANA = '123+ana@users.noreply.github.com';

test('config: unset is off; only a non-empty array of strings is a command', () => {
  assert.deepStrictEqual(parseConfig(undefined), { argv: null, problem: null });
  assert.deepStrictEqual(parseConfig(['a', 'b']).argv, ['a', 'b']);
  for (const bad of ['adapter --x', [], [''], [1], {}, true]) {
    assert.strictEqual(parseConfig(bad).argv, null, JSON.stringify(bad));
    assert.ok(parseConfig(bad).problem, JSON.stringify(bad));
  }
});

test('address: only this forge\'s noreply address is ever written', () => {
  assert.ok(isForgeNoreply(ANA, GH));
  assert.ok(isForgeNoreply('ana@users.noreply.github.com', { engine: 'github', host: 'ssh-alias' }), 'an SSH host alias is not the host');
  assert.ok(isForgeNoreply('ana@noreply.git.example.test', FORGE));
  assert.ok(!isForgeNoreply('ana@example.com', GH), 'a private mail address');
  assert.ok(!isForgeNoreply('noreply@vendor.test', GH));
  assert.ok(!isForgeNoreply('ana@noreply.other.test', FORGE), 'another host');
  assert.ok(!isForgeNoreply('ana@users.noreply.github.com', FORGE), 'GitHub address on another forge');
  assert.ok(!isForgeNoreply('ana@users.noreply.github.com.evil.test', GH));
  assert.ok(!isForgeNoreply(undefined, GH));
});

test('a name from outside cannot add a line, a mention, a closing keyword or a skip directive', () => {
  const name = cleanName('Ana\nCo-authored-by: x <x@y> @someone closes #5 [skip ci]');
  assert.doesNotMatch(name, /[\n<>#@[\]]/);
  assert.strictEqual(cleanName('  Zoë   Müller '), 'Zoë Müller');
  assert.strictEqual(cleanName('x'.repeat(500)).length, 80);
});

test('reply: null is nobody; anything unreadable is a problem, never nobody', () => {
  assert.deepStrictEqual(parseReply('{"person": null}'), { person: null });
  for (const bad of ['', 'nope', '[]', '{}', '{"person": ""}', '{"person": 7}']) {
    assert.ok(parseReply(bad).problem, JSON.stringify(bad));
  }
});

test('render: credit with an address, an omission marker without one', () => {
  assert.strictEqual(render({ person: 'ana', name: 'Ana', address: ANA }, GH).line, `Co-authored-by: Ana <${ANA}>`);
  assert.strictEqual(render({ person: 'ana', address: ANA }, GH).line, `Co-authored-by: ana <${ANA}>`, 'no name → the login');
  assert.strictEqual(render({ person: 'ana', name: 'Ana' }, GH).line, 'Co-author-omitted: Ana - no forge noreply address');
  assert.strictEqual(render({ person: 'ana', address: 'ana@example.com' }, GH).kind, 'omitted');
});

test('reading the branch: one credit per address, omissions by name', () => {
  const commits = [
    { body: `Co-authored-by: Ana <${ANA}>\nCo-Authored-By: A Bot <noreply@vendor.test>` },
    { body: `Co-authored-by: Ana Lee <${ANA}>\nCo-author-omitted: Kim - no forge noreply address` },
    { body: 'Co-author-omitted: Kim - no forge noreply address' },
  ];
  assert.deepStrictEqual(creditLines(commits, GH), [`Co-authored-by: Ana <${ANA}>`]);
  assert.deepStrictEqual(omittedFrom(commits), ['Kim - no forge noreply address']);
});

test('stripOmitted leaves text without a marker exactly as it was', () => {
  for (const text of ['a\n\n\n\nb\n', '\nx', 'Co-authored-by: a <b@c>', '']) assert.strictEqual(stripOmitted(text), text);
});

test('composer: a marker never lands, and the trailers stay one block', () => {
  const msg = composeSquashMessage([
    { subject: 'feat: the thing', body: `Why.\n\nCo-authored-by: Ana <${ANA}>\nCo-author-omitted: Kim - no forge noreply address` },
    { subject: 'fix: a detail', body: 'Co-authored-by: Bea <bea@users.noreply.github.com>' },
  ], [5], [], undefined, ['Machine: box']);
  assert.doesNotMatch(msg, /Co-author-omitted/);
  assert.ok(msg.endsWith(`Why.\n\nCo-authored-by: Ana <${ANA}>\nCo-authored-by: Bea <bea@users.noreply.github.com>\nMachine: box`), msg);
});
