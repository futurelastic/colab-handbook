'use strict';
/**
 * #793 end to end: `colab coauthor` on a branch, then `colab ship` — single, `--message`, `--dry` and
 * `--batch` — against a real git repository, a stand-in coauthor command and a `gh` stub.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const COLAB = path.resolve(__dirname, '..', 'colab');
const TMP = [];
test.after(() => { for (const d of TMP) fs.rmSync(d, { recursive: true, force: true }); });

const ANA = '123+ana@users.noreply.github.com';
const BEA = 'bea@users.noreply.github.com';
const DESK = 'desk@example.invalid';
const YML = 'tier: B\ntrunk: main\nproduction: null\ndeploy: none\nstack: node\nautonomy: auto-trunk\nci-docs-skip: off\nship-batch: 3\n';
const CI = "name: CI\non:\n  push:\n    branches: [main, 'ship-batch/**']\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n";

// The remote is a local path, so the forge's visibility is unreadable and `room:` decides (#367).
function fixture({ room = 'team' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-coauthor-'));
  TMP.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const home = path.join(root, 'colab-home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  const g = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  g('config', 'user.email', DESK);
  g('config', 'user.name', 'The Desk');
  g('config', 'core.hooksPath', path.join(root, '.nohooks'));
  g('remote', 'add', 'origin', origin);
  fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(work, '.github', 'project.yml'), room ? `${YML}room: ${room}\n` : YML);
  fs.writeFileSync(path.join(work, '.github', 'workflows', 'ci.yml'), CI);
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  g('push', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    'if [ "$1" = "auth" ]; then echo "Logged in (fixture)" >&2; exit 0; fi',
    'if [ "$1" = "api" ] && [ "$2" = "user" ]; then echo me; exit 0; fi',
    'if [ "$1" = "repo" ]; then echo PRIVATE; exit 0; fi',
    'if [ "$1" = "run" ] && [ "$2" = "list" ]; then',
    '  BR=""; while [ $# -gt 0 ]; do if [ "$1" = "--branch" ]; then BR="$2"; fi; shift; done',
    `  SHA=$(git -C "${origin}" rev-parse --verify -q "refs/heads/$BR")`,
    '  if [ -z "$SHA" ]; then echo "[]"; exit 0; fi',
    '  echo "[{\\"headSha\\":\\"$SHA\\",\\"status\\":\\"completed\\",\\"conclusion\\":\\"success\\",\\"attempt\\":1,\\"databaseId\\":9001,\\"workflowName\\":\\"CI\\",\\"createdAt\\":\\"2099-01-01T00:00:00Z\\"}]"; exit 0',
    'fi',
    'if [ "$1" = "run" ]; then echo 1; exit 0; fi',
    'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
    `  if git -C "${origin}" log main --format=%B | grep -q "Closes #$3\\b"; then S=CLOSED; else S=OPEN; fi`,
    '  echo "{\\"state\\":\\"$S\\",\\"labels\\":[],\\"comments\\":[],\\"body\\":\\"\\"}"; exit 0',
    'fi',
    'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo "[]"; exit 0; fi',
    'if [ "$1" = "issue" ] || [ "$1" = "label" ]; then exit 0; fi',
    'exit 1',
  ].join('\n') + '\n', { mode: 0o755 });
  // The stand-in command: prints whatever `reply` holds, and records that it was run.
  const reply = path.join(root, 'reply');
  const ran = path.join(root, 'ran');
  const adapter = path.join(root, 'adapter.js');
  fs.writeFileSync(adapter, "const fs=require('fs');const [r,m]=process.argv.slice(2);fs.writeFileSync(m,'1');"
    + "const t=fs.readFileSync(r,'utf8');if(t==='FAIL'){process.stderr.write('session host is down\\n');process.exit(1);}process.stdout.write(t);\n");

  const fx = { root, origin, work, home, g, ran };
  fx.colab = (args, cwd = work) => {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, COLAB_HOME: home,
      COLAB_SESSION: 'coauthor-test', COLAB_SESSION_NAME: '', COLAB_HUMAN: '' };
    // The fixture's own git identity is the desk's: an inherited override would replace it.
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[k];
    const r = spawnSync('node', [COLAB, ...args], { cwd, encoding: 'utf8', env });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
  };
  fx.configure = () => {
    const c = fx.colab(['config', 'set', 'coauthor', JSON.stringify([process.execPath, adapter, reply, ran])]);
    assert.strictEqual(c.code, 0, c.out + c.err);
  };
  fx.says = (value) => fs.writeFileSync(reply, typeof value === 'string' ? value : JSON.stringify(value));
  return fx;
}

const person = (name, address) => ({ person: name.toLowerCase(), name, ...(address ? { address } : {}) });

/** Start a claimed member branch; `commit(subject, trailers…)` on it, then `push()`. */
function branch(fx, name) {
  const num = name.match(/-(\d+)$/)[1];
  fx.g('checkout', '-q', '-b', name, 'main');
  let n = 0;
  return {
    commit(subject, ...trailers) {
      fs.writeFileSync(path.join(fx.work, `${num}-${++n}.txt`), `${subject}\n`);
      fx.g('add', '-A');
      fx.g('commit', '-q', '-m', subject, ...(trailers.length ? ['-m', trailers.join('\n')] : []));
    },
    push() {
      fx.g('checkout', '-q', 'main');
      const c = fx.colab(['claim', num, '--branch', name, '--repo', fx.work]);
      assert.strictEqual(c.code, 0, c.out + c.err);
      fx.g('push', '-q', 'origin', name);
    },
  };
}

/** What `colab coauthor` prints when the current turn is `who`'s. */
function ask(fx, who) {
  fx.says(who);
  const r = fx.colab(['coauthor']);
  assert.strictEqual(r.code, 0, r.err);
  return r.out.trim();
}

const landed = (fx, ref = 'main') => execFileSync('git', ['log', '-1', '--format=%B', ref], { cwd: fx.origin, encoding: 'utf8' }).trim();
const trailers = (fx, message) => execFileSync('git', ['interpret-trailers', '--parse'], { cwd: fx.work, input: message, encoding: 'utf8' }).trim().split('\n');

test('coauthor: not configured → silent on stdout, exit 0', () => {
  const fx = fixture();
  const r = fx.colab(['coauthor']);
  assert.deepStrictEqual([r.code, r.out], [0, '']);
  assert.match(r.err, /not configured/);
});

test('coauthor: a named person, nobody, the desk itself, and a missing address', () => {
  const fx = fixture();
  fx.configure();
  const b = branch(fx, 'fix/a-11');
  assert.strictEqual(ask(fx, person('Ana', ANA)), `Co-authored-by: Ana <${ANA}>`);
  assert.strictEqual(ask(fx, { person: null }), '');
  fx.g('config', 'user.email', BEA);
  assert.strictEqual(ask(fx, person('Bea', BEA)), '', 'the commit\'s own author is not its co-author');
  fx.g('config', 'user.email', DESK);
  assert.strictEqual(ask(fx, person('Kim')), 'Co-author-omitted: Kim - no forge noreply address');
  b.commit('fix: a', `Co-authored-by: Ana <${ANA}>`);
  assert.strictEqual(ask(fx, person('Ana Lee', ANA)), `Co-authored-by: Ana <${ANA}>`, 'an address already on the branch keeps its line');
  fx.g('checkout', '-q', 'main');
  assert.strictEqual(ask(fx, person('Kim')), '', 'no squash will strip a marker committed straight to trunk');
});

test('coauthor: "could not find out" is exit 2 with nothing on stdout', () => {
  const fx = fixture();
  fx.configure();
  for (const reply of ['FAIL', 'not json', '{}', 'x'.repeat(100 * 1024)]) {
    fx.says(reply);
    const r = fx.colab(['coauthor']);
    assert.deepStrictEqual([r.code, r.out], [2, ''], reply.slice(0, 20));
    assert.match(r.err, /speaker unknown/);
  }
});

test('coauthor: a public or unreadable repository adds nothing and never runs the command', () => {
  for (const room of ['public', null]) {
    const fx = fixture({ room });
    fx.configure();
    fx.says(person('Ana', ANA));
    const r = fx.colab(['coauthor']);
    assert.deepStrictEqual([r.code, r.out], [0, ''], String(room));
    assert.match(r.err, /nothing added/);
    assert.strictEqual(fs.existsSync(fx.ran), false, 'no person is read where none may be written');
  }
});

test('config set coauthor: only a JSON array; "" unsets', () => {
  const fx = fixture();
  assert.notStrictEqual(fx.colab(['config', 'set', 'coauthor', 'adapter --flag']).code, 0);
  fx.configure();
  assert.strictEqual(fx.colab(['config', 'set', 'coauthor', '']).code, 0);
  assert.match(fx.colab(['coauthor']).err, /not configured/);
});

/** Two people over three commits, plus one person with no forge address. */
function sharedWork(fx, name = 'fix/a-11') {
  const b = branch(fx, name);
  b.commit('feat: one', ask(fx, person('Ana', ANA)));
  b.commit('fix: two', ask(fx, person('Bea', BEA)));
  b.commit('fix: three', ask(fx, person('Ana', ANA)), ask(fx, person('Kim')));
  b.push();
}

for (const [label, extra] of [['composed', []], ['--message', ['--message', 'feat: by hand']]]) {
  test(`ship (${label}): each person credited once, author stays the desk, the omission reported`, () => {
    const fx = fixture();
    fx.configure();
    sharedWork(fx);
    const flags = ['ship', '--branch', 'fix/a-11', '--repo', fx.work, ...extra];
    const dry = fx.colab([...flags, '--dry']);
    assert.match(dry.out, new RegExp(`Co-authored-by: Ana <${ANA.replace('+', '\\+')}>`), dry.out + dry.err);
    assert.match(dry.out + dry.err, /Co-author left out: Kim - no forge noreply address/);
    const json = JSON.parse(fx.colab([...flags, '--dry', '--json']).out);
    assert.strictEqual(json.coauthors.length, 2);
    assert.deepStrictEqual(json.coauthorsOmitted, ['Kim - no forge noreply address']);

    const r = fx.colab(flags);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(r.out + r.err, /Co-author left out: Kim/);
    const msg = landed(fx);
    assert.doesNotMatch(msg, /Co-author-omitted|Kim/);
    const t = trailers(fx, msg);
    assert.deepStrictEqual(t.filter((l) => l.startsWith('Co-authored-by')).sort(), [`Co-authored-by: Ana <${ANA}>`, `Co-authored-by: Bea <${BEA}>`], msg);
    assert.ok(t.some((l) => l.startsWith('Machine: ')), msg);
    assert.strictEqual(execFileSync('git', ['log', '-1', '--format=%ae', 'main'], { cwd: fx.origin, encoding: 'utf8' }).trim(), DESK);
  });
}

test('not configured: the landed message is what it was before #793, composed and --message', () => {
  for (const [extra, expected] of [
    [[], /^fix: a\n\nCloses #11\n\nCo-authored-by: Ana <[^>]+>\nMachine: \S+$/],
    [['--message', 'fix: by hand'], /^fix: by hand\n\nCloses #11\n\nMachine: \S+$/],
  ]) {
    const fx = fixture();
    const b = branch(fx, 'fix/a-11');
    b.commit('fix: a', `Co-authored-by: Ana <${ANA}>`); // hand-written: composed carries it, --message never has
    b.push();
    const r = fx.colab(['ship', '--branch', 'fix/a-11', '--repo', fx.work, ...extra]);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(landed(fx), expected);
  }
});

test('ship --batch: each squash carries only its own people, omissions named per branch', () => {
  const fx = fixture();
  fx.configure();
  for (const [name, who] of [['fix/a-11', person('Ana', ANA)], ['fix/b-12', person('Kim')]]) {
    const b = branch(fx, name);
    b.commit(`fix: ${name}`, ask(fx, who));
    b.push();
  }
  const args = ['ship', '--batch', 'fix/a-11,fix/b-12', '--repo', fx.work];
  const first = fx.colab(args);
  assert.match(first.out + first.err, /Co-author left out of fix\/b-12: Kim/);
  const second = fx.colab(args);
  assert.strictEqual(second.code, 0, second.out + second.err);
  assert.doesNotMatch(landed(fx, 'main') + landed(fx, 'main~1'), /Co-author-omitted/);
  assert.match(landed(fx, 'main~1'), new RegExp(`Co-authored-by: Ana`));
  assert.doesNotMatch(landed(fx, 'main'), /Co-authored-by/);
});
