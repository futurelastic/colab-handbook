'use strict';
/**
 * #495: one CI-wait primitive. The cost of a wait is asserted here, not estimated: the issue's
 * "done when" is a ship or sweep waiting on a 15-minute run spending under 40 REST calls, and a
 * rate-limit error ending the wait with its own exit code.
 *
 * Unit half: the pure loop over a fake clock. CLI half: the real `colab ci-wait` against a fake
 * `gh` that answers `api -i` with an HTTP head — the shape gh really prints (measured: a 304 exits
 * 1 with the head on stdout and `gh: HTTP 304` on stderr).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const cw = require('./ci-wait');
const cp = require('./ci-profile');

function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: (ms) => { t += ms; }, at: () => t };
}

const ok = (state, etag = '"e1"') => ({ kind: 'ok', status: 200, etag, state, summary: { status: state === 'pending' ? 'in_progress' : 'completed' } });

test('#682 forgePoll: a forge summary becomes a poll — no ETag, its state; a failed read ends UNKNOWN, never waits', () => {
  assert.deepStrictEqual(cw.forgePoll({ status: 'completed', conclusion: 'success' }, 'forgejo').state, 'green');
  assert.strictEqual(cw.forgePoll({ status: 'completed', conclusion: 'failure' }).state, 'red');
  assert.strictEqual(cw.forgePoll({ status: 'none' }).state, 'pending');
  assert.strictEqual(cw.forgePoll({ status: 'in_progress' }).etag, null);
  const failed = cw.forgePoll(null, 'forgejo');
  assert.deepStrictEqual([failed.kind, failed.detail], ['error', 'forgejo commit-status read failed']);
  const c = clock();
  const seq = [{ status: 'in_progress' }, { status: 'in_progress' }, { status: 'completed', conclusion: 'success' }];
  const res = cw.waitLoop({ poll: () => cw.forgePoll(seq.shift()), sleep: c.sleep, now: c.now });
  assert.deepStrictEqual([res.outcome, res.polls, res.notModified, res.forced], ['GREEN', 3, 0, 0]);
  assert.strictEqual(cw.waitLoop({ poll: () => cw.forgePoll(null), sleep: c.sleep, now: c.now }).outcome, 'UNKNOWN');
});

test('delayFor: 0 first, then 30 → 60 → 120, and 120 repeats', () => {
  assert.deepStrictEqual([0, 1, 2, 3, 4, 9].map((i) => cw.delayFor(i)), [0, 30, 60, 120, 120, 120]);
});

// #831: the step is capped whatever the deadline, so a finished run on a slow repo is seen at once.
test('#831: a 152-minute wait polls at the 120 s cap, and a run that finishes is seen within one step', () => {
  const sched = cp.scheduleFor(152 * 60);
  assert.deepStrictEqual(sched, [30, 60, 120], 'the schedule no longer stretches with the bound');
  assert.ok(sched.every((s) => s <= cp.MAX_STEP_SEC));
  for (const finishSec of [1, 30, 60, 119, 120, 121, 210, 600, 3600, 9000, 9119]) {
    const c = clock();
    const start = c.at();
    const res = cw.waitLoop({
      now: c.now, sleep: c.sleep, deadlineSec: 152 * 60, schedule: sched,
      poll: () => ok(c.at() - start >= finishSec * 1000 ? 'green' : 'pending'),
    });
    assert.strictEqual(res.outcome, 'GREEN', `finish at ${finishSec}s`);
    const lateMs = (c.at() - start) - finishSec * 1000;
    assert.ok(lateMs <= cp.MAX_STEP_SEC * 1000, `finish at ${finishSec}s was seen ${lateMs}ms late`);
  }
});

test('#831: a stale validator adds at most two polls — a finished run is seen within three', () => {
  const c = clock();
  const start = c.at();
  const finishSec = 400;
  const events = [];
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep, deadlineSec: 152 * 60, schedule: cp.scheduleFor(152 * 60),
    // Every conditional poll answers 304 (a validator that never changes); only the forced read sees truth.
    poll: (etag) => (etag ? { kind: 'not-modified', status: 304 } : ok(c.at() - start >= finishSec * 1000 ? 'green' : 'pending', '"stale"')),
    onPoll: (p) => events.push({ at: p.elapsedMs, state: p.state }),
  });
  assert.strictEqual(res.outcome, 'GREEN');
  const green = events.findIndex((e) => e.state === 'green');
  const atFinish = events.findIndex((e) => e.at >= finishSec * 1000);
  assert.ok(green >= atFinish && green - atFinish <= 2, `seen within three polls of the finish: ${JSON.stringify(events)}`);
});

test('#831: a full 152-minute wait costs 79 polls, 27 of them paid — the issue\'s numbers', () => {
  const c = clock();
  let paid = 0;
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep, deadlineSec: 152 * 60, schedule: cp.scheduleFor(152 * 60),
    // A 304 is free; only the first read and every forced re-read (no If-None-Match) is paid.
    poll: (etag) => { if (!etag) paid++; return etag ? { kind: 'not-modified', status: 304 } : ok('pending', '"e"'); },
  });
  assert.strictEqual(res.outcome, 'TIMEOUT');
  assert.strictEqual(res.polls, 79);
  assert.strictEqual(res.forced, 26);
  assert.strictEqual(paid, 27, 'the first read plus every forced re-read is paid');
});

test('a 15-minute run costs well under 40 calls — the issue\'s done-when', () => {
  const c = clock();
  const start = c.at();
  let calls = 0;
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep,
    poll: () => { calls++; return ok(c.at() - start >= 15 * 60_000 ? 'green' : 'pending'); },
  });
  assert.strictEqual(res.outcome, 'GREEN');
  assert.ok(calls < 40, `calls=${calls}`);
  assert.ok(calls <= 12, `backoff should land a 15-min run near 10 polls, got ${calls}`);
  assert.strictEqual(res.polls, calls);
});

test('every poll after the first sends the last ETag; a 304 keeps the previous state — for two polls (#505)', () => {
  const c = clock();
  const seen = [];
  let n = 0;
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep,
    poll: (etag) => {
      seen.push(etag);
      n++;
      if (n === 1) return ok('pending', '"a"');
      if (n < 4) return { kind: 'not-modified', status: 304 };
      return ok('green', '"b"');
    },
  });
  // Poll 4 follows two 304s in a row, so it sends no ETag (#505).
  assert.deepStrictEqual(seen, [null, '"a"', '"a"', null]);
  assert.strictEqual(res.outcome, 'GREEN');
  assert.strictEqual(res.notModified, 2);
  assert.strictEqual(res.forced, 1);
});

test('#505: a run that turns green behind a validator that never changes still ends GREEN', () => {
  // The measured failure: poll 1 reads pending, every conditional poll after it answers 304, and
  // meanwhile the runs complete green. Only a read WITHOUT If-None-Match can see it.
  const c = clock();
  const start = c.at();
  const seen = [];
  const truth = () => (c.at() - start >= 3 * 60_000 ? 'green' : 'pending');
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep, deadlineSec: 15 * 60,
    poll: (etag) => { seen.push(etag); return etag ? { kind: 'not-modified', status: 304 } : ok(truth(), '"stale"'); },
  });
  assert.strictEqual(res.outcome, 'GREEN');
  assert.ok(c.at() - start <= 3 * 60_000 + 3 * 120_000, `seen within a few polls of turning green, took ${c.at() - start}ms`);
  for (let i = 0; i + 2 < seen.length; i++) {
    assert.ok(!(seen[i] && seen[i + 1] && seen[i + 2]), `never three conditional polls in a row: ${JSON.stringify(seen)}`);
  }
});

test('#505: the poll on the deadline is unconditional even with the 304 cap disabled', () => {
  const c = clock();
  const start = c.at();
  const seen = [];
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep, deadlineSec: 100, maxNotModified: Infinity,
    poll: (etag) => { seen.push(etag); return etag ? { kind: 'not-modified', status: 304 } : ok(c.at() - start >= 100_000 ? 'green' : 'pending'); },
  });
  assert.deepStrictEqual(seen, [null, '"e1"', '"e1"', null]);
  assert.strictEqual(res.outcome, 'GREEN');
  assert.strictEqual(res.forced, 1);
});

test('#505: a 304 streak never forces a re-read before any ETag exists', () => {
  const c = clock();
  const seen = [];
  cw.waitLoop({ now: c.now, sleep: c.sleep, poll: (etag) => { seen.push(etag); return ok('red', null); } });
  assert.deepStrictEqual(seen, [null]);
});

test('a rate limit ENDS the wait on that poll — no retry', () => {
  const c = clock();
  let calls = 0;
  const res = cw.waitLoop({
    now: c.now, sleep: c.sleep,
    poll: () => { calls++; return calls === 1 ? ok('pending') : { kind: 'rate-limited', status: 403, detail: 'API rate limit exceeded' }; },
  });
  assert.strictEqual(res.outcome, 'RATE_LIMITED');
  assert.strictEqual(calls, 2);
  assert.strictEqual(cw.EXIT[res.outcome], 4);
});

test('a read error or an unrecognised state is UNKNOWN, never "keep waiting"', () => {
  const c = clock();
  assert.strictEqual(cw.waitLoop({ now: c.now, sleep: c.sleep, poll: () => ({ kind: 'error', status: 500, detail: 'HTTP 500' }) }).outcome, 'UNKNOWN');
  assert.strictEqual(cw.waitLoop({ now: c.now, sleep: c.sleep, poll: () => ok('unknown') }).outcome, 'UNKNOWN');
  assert.strictEqual(cw.waitLoop({ now: c.now, sleep: c.sleep, poll: () => ({ kind: 'not-modified', status: 304 }) }).outcome, 'UNKNOWN');
});

test('the deadline ends a pending wait as TIMEOUT, with the sleep clipped to it', () => {
  const c = clock();
  const start = c.at();
  const res = cw.waitLoop({ now: c.now, sleep: c.sleep, deadlineSec: 100, poll: () => ok('pending') });
  assert.strictEqual(res.outcome, 'TIMEOUT');
  assert.strictEqual(c.at() - start, 100_000, 'never sleeps past the deadline');
  assert.strictEqual(res.polls, 4); // +0, +30, +90, then one last look after a 10s sleep clipped to the deadline
});

test('red is RED with exit 1', () => {
  const c = clock();
  const res = cw.waitLoop({ now: c.now, sleep: c.sleep, poll: () => ok('red') });
  assert.strictEqual(res.outcome, 'RED');
  assert.strictEqual(cw.EXIT.RED, 1);
});

test('parseHttp + classifyResponse: 200, 304, 403-quota, 429, 403-other, no head', () => {
  const head = (st, extra = '') => `HTTP/2.0 ${st}\r\nEtag: "x"\r\n${extra}\r\n`;
  const c200 = cw.classifyResponse(cw.parseHttp(head('200 OK') + '{"status":"completed"}'));
  assert.strictEqual(c200.kind, 'ok');
  assert.strictEqual(c200.json.status, 'completed');
  assert.strictEqual(c200.etag, '"x"');
  assert.strictEqual(cw.classifyResponse({ ...cw.parseHttp(head('304 Not Modified')), stderr: 'gh: HTTP 304' }).kind, 'not-modified');
  assert.strictEqual(cw.classifyResponse(cw.parseHttp(head('403 Forbidden', 'X-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1791199282\r\n') + '{}')).kind, 'rate-limited');
  assert.strictEqual(cw.classifyResponse(cw.parseHttp(head('429 Too Many Requests') + '{}')).kind, 'rate-limited');
  assert.strictEqual(cw.classifyResponse(cw.parseHttp(head('403 Forbidden', 'X-Ratelimit-Remaining: 4000\r\n') + '{"message":"Resource not accessible"}')).kind, 'error');
  assert.strictEqual(cw.classifyResponse({ ...cw.parseHttp(''), stderr: 'gh: API rate limit exceeded for user' }).kind, 'rate-limited');
  assert.strictEqual(cw.classifyResponse({ ...cw.parseHttp('[]'), stderr: 'refusing' }).kind, 'error');
});

test('runState: none/queued/in_progress pending; success green; failure/cancelled red', () => {
  assert.strictEqual(cw.runState({ status: 'none' }), 'pending');
  assert.strictEqual(cw.runState({ status: 'queued' }), 'pending');
  assert.strictEqual(cw.runState({ status: 'completed', conclusion: 'success' }), 'green');
  assert.strictEqual(cw.runState({ status: 'completed', conclusion: 'cancelled' }), 'red');
  assert.strictEqual(cw.runState({ status: 'weird' }), 'unknown');
  assert.strictEqual(cw.runState(null), 'unknown');
});

test('parseDuration', () => {
  assert.deepStrictEqual(['45m', '90s', '1h', '120', 'x', ''].map(cw.parseDuration), [2700, 90, 3600, 120, null, null]);
});

test('acquireLock: a live holder refuses a second waiter; a dead holder is taken over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-wait-lock-'));
  try {
    const a = cw.acquireLock(dir, '123', 111, () => true);
    assert.ok(a.ok);
    const b = cw.acquireLock(dir, '123', 222, () => true);
    assert.strictEqual(b.ok, false);
    assert.strictEqual(b.holder, 111);
    const c = cw.acquireLock(dir, '123', 333, () => false);
    assert.ok(c.ok, 'dead holder taken over');
    c.release();
    assert.ok(cw.acquireLock(dir, '123', 444, () => true).ok, 'released lock is free');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- CLI, against a fake gh

const COLAB = path.resolve(__dirname, '..', 'colab');

function fixture(responses) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-ci-wait-'));
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/example.git'], { cwd: work });
  const seq = path.join(root, 'seq');
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(seq, '0');
  responses.forEach((r, i) => {
    fs.writeFileSync(path.join(root, `r${i}.out`), r.out);
    fs.writeFileSync(path.join(root, `r${i}.code`), String(r.code));
  });
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "gh version 0.0.0 (fixture)"; exit 0; fi',
    `echo "$*" >> "${log}"`,
    `n=$(cat "${seq}"); echo $((n+1)) > "${seq}"`,
    `f="${root}/r$n"; [ -f "$f.out" ] || f="${root}/r${responses.length - 1}"`,
    'cat "$f.out"; c=$(cat "$f.code"); [ "$c" = 304 ] && echo "gh: HTTP 304" >&2; [ "$c" = 0 ] || exit 1',
  ].join('\n') + '\n', { mode: 0o755 });
  return { root, work, log, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COLAB_HOME: path.join(root, 'home'),
    // #559: no CI-history read in these fixtures — the deadline is the bootstrap, the gh call counts hold.
    COLAB_CI_PROFILE_TTL: '0' } };
}

const http = (status, body, extra = '') => `HTTP/2.0 ${status}\r\nEtag: "e"\r\n${extra}\r\n${body}`;

test('CLI: run-id green → exit 0, one call, prints the wait', () => {
  const fx = fixture([{ out: http('200 OK', JSON.stringify({ status: 'completed', conclusion: 'success', html_url: 'https://x/run/9' })), code: 0 }]);
  const r = spawnSync('node', [COLAB, 'ci-wait', '9', '--repo', fx.work, '--json'], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.outcome, 'GREEN');
  assert.strictEqual(body.polls, 1);
  assert.strictEqual(body.url, 'https://x/run/9');
  assert.match(fs.readFileSync(fx.log, 'utf8'), /^api -i repos\/\{owner\}\/\{repo\}\/actions\/runs\/9$/m);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('CLI: a rate limit exits 4, with no retry', () => {
  const fx = fixture([{ out: http('403 Forbidden', '{"message":"API rate limit exceeded"}', 'X-Ratelimit-Remaining: 0\r\n'), code: 1 }]);
  const r = spawnSync('node', [COLAB, 'ci-wait', '9', '--repo', fx.work], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stdout, /^RATE_LIMITED/);
  assert.strictEqual(fs.readFileSync(fx.log, 'utf8').trim().split('\n').length, 1);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('CLI: --sha reads every workflow at the sha — one red sibling is RED (exit 1)', () => {
  const sha = 'a'.repeat(40);
  const runs = { workflow_runs: [
    { id: 1, head_sha: sha, status: 'completed', conclusion: 'success', name: 'CI', event: 'push', html_url: 'u1' },
    { id: 2, head_sha: sha, status: 'completed', conclusion: 'failure', name: 'Release', event: 'push', html_url: 'u2' },
  ] };
  const fx = fixture([{ out: http('200 OK', JSON.stringify(runs)), code: 0 }]);
  const r = spawnSync('node', [COLAB, 'ci-wait', '--sha', sha, '--branch', 'main', '--repo', fx.work, '--json'], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).url, 'u2');
  assert.match(fs.readFileSync(fx.log, 'utf8'), /actions\/runs\?head_sha=a{40}&branch=main&per_page=100/);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('#503 CLI: --sha ends GREEN when the verifying CI is green and a workflow_run release is still running', () => {
  const sha = 'b'.repeat(40);
  const runs = { workflow_runs: [
    { id: 2, head_sha: sha, status: 'in_progress', conclusion: null, name: 'Release (auto)', event: 'workflow_run', html_url: 'u2' },
    { id: 1, head_sha: sha, status: 'completed', conclusion: 'success', name: 'CI', event: 'push', html_url: 'u1' },
  ] };
  const fx = fixture([{ out: http('200 OK', JSON.stringify(runs)), code: 0 }]);
  const r = spawnSync('node', [COLAB, 'ci-wait', '--sha', sha, '--branch', 'main', '--repo', fx.work, '--json'], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.outcome, 'GREEN');
  assert.strictEqual(body.polls, 1, 'no wait on the release lane');
  assert.deepStrictEqual(body.setAside.map((x) => x.workflowName), ['Release (auto)']);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('CLI: usage errors exit 2', () => {
  const fx = fixture([{ out: '', code: 1 }]);
  for (const args of [[], ['x1'], ['9', '--sha', 'abc'], ['--branch', 'main'], ['9', '--timeout', 'soon']]) {
    const r = spawnSync('node', [COLAB, 'ci-wait', ...args, '--repo', fx.work], { encoding: 'utf8', env: fx.env });
    assert.strictEqual(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
  }
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('#510: restRow carries the workflow FILE id as workflowId (null when absent)', () => {
  assert.strictEqual(cw.restRow({ id: 1, name: 'CI', workflow_id: 7, head_sha: 'a' }).workflowId, 7);
  assert.strictEqual(cw.restRow({ id: 1, name: 'CI', head_sha: 'a' }).workflowId, null);
});

test('#804: restRow carries the workflow FILE path as workflowPath (null when absent) — `name` is the run title', () => {
  const row = cw.restRow({ id: 1, name: 'CI (main)', workflow_id: 7, path: '.github/workflows/ci.yml', head_sha: 'a' });
  assert.strictEqual(row.workflowPath, '.github/workflows/ci.yml');
  assert.strictEqual(row.workflowName, 'CI (main)');
  assert.strictEqual(cw.restRow({ id: 1, name: 'CI', head_sha: 'a' }).workflowPath, null);
});

test('#730: restRow carries run_attempt as attempt (null when absent)', () => {
  assert.strictEqual(cw.restRow({ id: 1, name: 'CI', run_attempt: 2, head_sha: 'a' }).attempt, 2);
  assert.strictEqual(cw.restRow({ id: 1, name: 'CI', head_sha: 'a' }).attempt, null);
});

test('#529 CLI: an abbreviated --sha is resolved to the full sha before polling', () => {
  const fx = fixture([]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: fx.work });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.work, encoding: 'utf8' }).trim();
  const runs = { workflow_runs: [{ id: 1, head_sha: sha, status: 'completed', conclusion: 'success', name: 'CI', event: 'push', html_url: 'u1' }] };
  fs.writeFileSync(path.join(fx.root, 'r0.out'), http('200 OK', JSON.stringify(runs)));
  fs.writeFileSync(path.join(fx.root, 'r0.code'), '0');
  const r = spawnSync('node', [COLAB, 'ci-wait', '--sha', sha.slice(0, 7), '--branch', 'main', '--repo', fx.work, '--json'], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).polls, 1, 'matched on the first read, not left pending');
  assert.match(fs.readFileSync(fx.log, 'utf8'), new RegExp(`head_sha=${sha}&`));
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('#529 CLI: an abbreviated --sha that does not resolve is refused (exit 2) without polling', () => {
  const fx = fixture([{ out: '', code: 1 }]);
  const r = spawnSync('node', [COLAB, 'ci-wait', '--sha', 'deadbee', '--repo', fx.work], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /not a full 40-hex sha/);
  assert.ok(!fs.existsSync(fx.log), 'no gh api call was made');
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('#529: git.fullSha — 40-hex passes through, a short sha resolves, junk and unknown are null', () => {
  const git = require('./git');
  const fx = fixture([]);
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: fx.work });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.work, encoding: 'utf8' }).trim();
  assert.strictEqual(git.fullSha(fx.work, 'A'.repeat(40)), 'a'.repeat(40), 'not required to exist locally');
  assert.strictEqual(git.fullSha(fx.work, sha.slice(0, 8)), sha);
  assert.strictEqual(git.fullSha(fx.work, 'deadbee'), null);
  assert.strictEqual(git.fullSha(fx.work, 'HEAD'), null, 'a ref name is not a sha');
  assert.strictEqual(git.fullSha(fx.work, ''), null);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- #723: an expected workflow with no run

const MISSING = [{ name: 'CI', path: '.github/workflows/ci.yml', dispatch: false }];

test('#723 runState: a green summary with an expected workflow missing is pending; red stays red', () => {
  assert.strictEqual(cw.runState({ status: 'completed', conclusion: 'success', missing: MISSING }), 'pending');
  assert.strictEqual(cw.runState({ status: 'completed', conclusion: 'failure', missing: MISSING }), 'red');
  assert.strictEqual(cw.runState({ status: 'none', missing: MISSING }), 'pending');
  assert.strictEqual(cw.runState({ status: 'completed', conclusion: 'success', missing: [] }), 'green');
});

test('#723 waitLoop: the deadline with a workflow still runless ends NO_RUN (exit 7), naming it — never GREEN, never TIMEOUT', () => {
  const c = clock();
  const poll = () => ({ kind: 'ok', status: 200, etag: null, summary: { status: 'completed', conclusion: 'success', missing: MISSING },
    state: cw.runState({ status: 'completed', conclusion: 'success', missing: MISSING }) });
  const res = cw.waitLoop({ now: c.now, sleep: c.sleep, deadlineSec: 100, poll });
  assert.strictEqual(res.outcome, 'NO_RUN');
  assert.strictEqual(cw.EXIT.NO_RUN, 7);
  assert.match(res.detail, /^no-run:CI — /);
  // The run appearing green before the deadline ends it GREEN, as any pending wait does.
  const c2 = clock();
  const seq = [poll(), { kind: 'ok', status: 200, etag: null, summary: { status: 'completed', conclusion: 'success' }, state: 'green' }];
  assert.strictEqual(cw.waitLoop({ now: c2.now, sleep: c2.sleep, deadlineSec: 100, poll: () => seq.shift() }).outcome, 'GREEN');
});

test('#723 CLI: --sha --branch where only an unrelated workflow ran and CI never did — NO_RUN (exit 7), not GREEN', () => {
  const fx = fixture([
    { out: JSON.stringify({ workflows: [{ path: '.github/workflows/ci.yml', state: 'active' }, { path: '.github/workflows/instr.yml', state: 'active' }] }), code: 0 },
    { out: 'placeholder', code: 0 },
  ]);
  const g = (...a) => execFileSync('git', a, { cwd: fx.work, encoding: 'utf8' }).trim();
  g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
  fs.mkdirSync(path.join(fx.work, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'ci.yml'), 'name: CI\non:\n  push:\n    branches: ["feat/**"]\njobs: {}\n');
  fs.writeFileSync(path.join(fx.work, '.github', 'workflows', 'instr.yml'), 'name: instruction-files\non: [push]\njobs: {}\n');
  g('add', '-A'); g('commit', '-q', '-m', 'fix: the hot path');
  const sha = g('rev-parse', 'HEAD');
  const runs = { workflow_runs: [{ id: 5, head_sha: sha, status: 'completed', conclusion: 'success', name: 'instruction-files', event: 'push', html_url: 'u5' }] };
  fs.writeFileSync(path.join(fx.root, 'r1.out'), http('200 OK', JSON.stringify(runs)));
  const r = spawnSync('node', [COLAB, 'ci-wait', '--sha', sha, '--branch', 'feat/hot-1', '--repo', fx.work, '--timeout', '1s', '--json'], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r.status, 7, r.stdout + r.stderr);
  const body = JSON.parse(r.stdout);
  assert.strictEqual(body.outcome, 'NO_RUN');
  assert.deepStrictEqual(body.missing.map((x) => x.name), ['CI']);
  assert.match(body.hint, /draft PR/);
  assert.match(body.detail, /^no-run:CI/);
  assert.match(fs.readFileSync(fx.log, 'utf8'), /^api repos\/\{owner\}\/\{repo\}\/actions\/workflows\?per_page=100$/m);
  // A head whose commit says [skip ci] expects nothing: the instruction-files run decides, GREEN.
  g('commit', '-q', '--allow-empty', '-m', 'chore: note [skip ci]');
  const sha2 = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(fx.root, 'seq'), '0');
  fs.writeFileSync(path.join(fx.root, 'r0.out'), http('200 OK', JSON.stringify({ workflow_runs: [{ ...runs.workflow_runs[0], head_sha: sha2 }] })));
  fs.writeFileSync(path.join(fx.root, 'r1.out'), http('200 OK', JSON.stringify({ workflow_runs: [{ ...runs.workflow_runs[0], head_sha: sha2 }] })));
  const r2 = spawnSync('node', [COLAB, 'ci-wait', '--sha', sha2, '--branch', 'feat/hot-1', '--repo', fx.work, '--timeout', '1s', '--json'], { encoding: 'utf8', env: fx.env });
  assert.strictEqual(r2.status, 0, r2.stdout + r2.stderr);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('#833: a re-run\'s run_started_at survives the REST row and the summary (null when absent)', () => {
  const git = require('./git');
  const rest = { id: 1, name: 'CI', head_sha: 'a', status: 'queued', created_at: '2026-12-23T16:00:00Z', run_started_at: '2026-12-24T05:37:46Z', run_attempt: 2 };
  const row = cw.restRow(rest);
  assert.strictEqual(row.startedAt, rest.run_started_at);
  const sum = git.summarizeRunsForCommit([row], 'a');
  assert.deepStrictEqual([sum.createdAt, sum.startedAt], [rest.created_at, rest.run_started_at]);
  const bare = cw.restRow({ id: 1, name: 'CI', head_sha: 'a', status: 'queued' });
  assert.strictEqual(bare.startedAt, null);
  assert.strictEqual('startedAt' in git.summarizeRunsForCommit([bare], 'a'), false);
});
