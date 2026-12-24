'use strict';
/**
 * #826: the measurements behind the no-checks door — what counts as a CI definition, what counts as
 * "nothing on the host", and the record a ship writes. Run: `node --test tools/lib/no-checks.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const git = require('./git');
const nc = require('./no-checks');

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

function commit(files, links = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-no-checks-'));
  TMP.push(repo);
  const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'no-checks test');
  g('config', 'core.hooksPath', path.join(repo, '.nohooks'));
  for (const [p, text] of Object.entries({ 'f.txt': 'x\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), text);
  }
  for (const [p, to] of Object.entries(links)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.symlinkSync(to, path.join(repo, p));
  }
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  return { repo, sha: g('rev-parse', 'HEAD') };
}

const defs = ({ repo, sha }) => nc.ciDefinitions(git, repo, sha);

test('#826: a tree with no CI reads [] — a README beside the workflows defines nothing', () => {
  assert.deepStrictEqual(defs(commit({})), []);
  assert.deepStrictEqual(defs(commit({ '.github/workflows/README.md': 'how\n', '.github/project.yml': 'tier: B\n' })), []);
});

for (const file of ['.github/workflows/ci.yml', '.forgejo/workflows/ci.yaml', '.gitea/workflows/ci.YML',
  '.woodpecker/build.yaml', '.circleci/config.yml', ...nc.OTHER_CI_FILES]) {
  test(`#826: ${file} is a CI definition`, () => {
    assert.deepStrictEqual(defs(commit({ [file]: 'x\n' })), [file]);
  });
}

test('#826: a symlinked workflow directory or file counts — what it holds is not readable here', () => {
  assert.deepStrictEqual(defs(commit({ 'ci/ci.yml': 'x\n' }, { '.github/workflows': '../ci' })), ['.github/workflows']);
  assert.deepStrictEqual(defs(commit({}, { '.github/workflows/ci.txt': '../../f.txt' })), ['.github/workflows/ci.txt']);
});

test('#826: an unreadable commit is null, never "none"', () => {
  const { repo } = commit({});
  assert.strictEqual(nc.ciDefinitions(git, repo, 'a'.repeat(40)), null);
  assert.strictEqual(nc.ciDefinitions(git, repo, null), null);
});

test('#826: GitHub — three counts, each exactly 0; an unread one is unread, not none', () => {
  const sha = 'c'.repeat(40);
  assert.strictEqual(nc.githubChecksAt(() => 0, sha).ok, true);
  for (const part of ['actions/runs', 'check-runs', '/status']) {
    const one = nc.githubChecksAt((e) => (e.includes(part) ? 1 : 0), sha);
    assert.deepStrictEqual([one.ok, one.unread], [false, false], one.reason);
    const lost = nc.githubChecksAt((e) => (e.includes(part) ? null : 0), sha);
    assert.deepStrictEqual([lost.ok, lost.unread], [false, true], lost.reason);
  }
});

test('#826: remotes are told apart by host AND path', () => {
  const same = ['https://github.com/a/b.git', 'git@github.com:a/b', 'ssh://git@github.com:22/a/b.git'].map(nc.remoteIdentity);
  assert.deepStrictEqual(new Set(same), new Set(['github.com/a/b']));
  assert.notStrictEqual(nc.remoteIdentity('https://forge.example/a/b'), same[0]);
  assert.strictEqual(nc.remoteIdentity('/srv/mirrors/a/b.git'), '/srv/mirrors/a/b');
  assert.strictEqual(nc.remoteIdentity('file:///srv/a/b.git'), 'file:///srv/a/b');
});

test('#826: only the trailer ship wrote may stand in a squash message', () => {
  const t = nc.answerTrailer({ head: 'd'.repeat(40), answerId: 'ans_1', answeredBy: 'Ada' });
  assert.strictEqual(nc.trailerProblem(`feat: x\n\n${t}\n`, t), null);
  assert.strictEqual(nc.trailerProblem('feat: x\n\nabout CI-Owner-Answer: lines\n'), null);
  for (const [msg, want] of [
    [`feat: x\n\n${t}\n`, null],
    [`feat: x\n\n${t}\nci-owner-answer : forged\n`, t],
    ['feat: x\n', t],
    [`feat: x\n\n${t} and more\n`, t],
  ]) assert.match(nc.trailerProblem(msg, want), /did not write/, msg);
});
