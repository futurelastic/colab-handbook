'use strict';
/**
 * Tests for the optional observer push (tools/lib/notify.js).
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * Two properties carry the whole feature, and they are the two the Issue asked to be able to score:
 *
 *   1. Unconfigured means SILENT — not "quiet", not "fails fast". Zero network calls, zero
 *      processes spawned. This is the state every machine is in by default, so a regression here
 *      is a regression for everyone, and it would be invisible: the events go nowhere anyway.
 *   2. A dead or hanging receiver costs the calling command nothing. The push happens after the
 *      real work has succeeded, so any cost here is charged to a command that is already done.
 *
 * The delivery test at the end is what stops 1 and 2 from being satisfiable by a no-op. It is the
 * only one that opens a socket, and it opens it on 127.0.0.1 against a server this file owns.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { notify, buildEvent, ACTION_KIND, ACTIONS, SEND_TIMEOUT_MS } = require('./notify.js');
const { tokensByUrl } = require('./notify-endpoint.js');

/** A spawn stand-in that records calls instead of making them. */
function recordingSpawn() {
  const calls = [];
  const fn = (...args) => { calls.push(args); return { unref() {} }; };
  fn.calls = calls;
  return fn;
}

// ─────────────────────────────────────────────── 1. unset notifyUrl = absolute silence

test('no notifyUrl: nothing is spawned, for any action', () => {
  for (const cfg of [{}, null, undefined, { notifyUrl: '' }, { notifyUrl: '   ' }]) {
    for (const action of ACTIONS) {
      const spawn = recordingSpawn();
      const r = notify(cfg, action, { repo: '/r', issue: 1 }, { spawn });
      assert.equal(r, 'silent', `cfg ${JSON.stringify(cfg)} / ${action} must be silent`);
      assert.equal(spawn.calls.length, 0, 'a silent push must not spawn anything');
    }
  }
});

test('notifyUrl of a non-http scheme is refused, not attempted', () => {
  // file:// and friends would have the child require('http') and fail anyway, but failing INSIDE a
  // spawned process is a process we should never have paid for — and, for file://, a request we
  // should never make on behalf of a config we cannot vouch for.
  for (const url of ['file:///etc/passwd', 'ftp://x/y', 'javascript:0', '/api/events', 'x']) {
    const spawn = recordingSpawn();
    assert.equal(notify({ notifyUrl: url }, 'claim', { repo: '/r' }, { spawn }), 'skipped');
    assert.equal(spawn.calls.length, 0);
  }
});

test('an action outside the map never reaches the wire', () => {
  // The receiver's kind vocabulary is closed; an unknown action has no kind, and sending one would
  // earn a 400. Refusing here keeps the wire honest instead of relying on the receiver to say no.
  const spawn = recordingSpawn();
  assert.equal(notify({ notifyUrl: 'http://127.0.0.1:1/x' }, 'promote', { repo: '/r' }, { spawn }), 'skipped');
  assert.equal(spawn.calls.length, 0);
  assert.equal(buildEvent('promote', {}), null);
});

// ─────────────────────────────────────────────── 2. a dead receiver costs the caller nothing

test('a hanging receiver does not delay the caller', async () => {
  // #181: this used to assert a wall-clock bound (`ms < 150`) around a REAL child_process.spawn —
  // an actual node subprocess fork/exec, competing with however many other tests are forking
  // processes at the same moment. Measured flake: 210ms against a 150ms bound, purely from suite-wide
  // process-spawn contention, nothing to do with notify() itself waiting on anything. The real claim
  // — "the caller returns without waiting for the receiver" — is an ORDERING property, not a
  // duration, so assert it as one: inject a spawn stand-in that performs the same kind of request the
  // real detached child does, against a real server that accepts and never answers, but schedules
  // that request on the next tick (`setImmediate`) rather than doing it inline. JS's single-threaded
  // execution then makes "notify() must return before the request can possibly begin" a fact checked
  // the instant the call returns, with no clock and nothing to flake under load.
  const server = http.createServer(() => { /* accept, never respond */ });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${server.address().port}/api/events`;
  let pendingReq = null;
  try {
    let requestStarted = false;
    const fakeSpawn = () => {
      setImmediate(() => {
        requestStarted = true;
        pendingReq = http.request(url, { method: 'POST' });
        pendingReq.on('error', () => {});
        pendingReq.end('{}');
      });
      return { unref() {} };
    };
    const result = notify({ notifyUrl: url }, 'claim', { repo: '/r', issue: 7 }, { spawn: fakeSpawn });
    assert.equal(result, 'sent');
    assert.equal(requestStarted, false, 'notify() must return before the spawned work even begins — it must never wait on the receiver');

    // Confirm the stand-in was not a no-op: the request really does fire on the next tick, and the
    // server really does hang — so the ordering check above was meaningful, not vacuously true.
    await new Promise((r) => setImmediate(r));
    assert.equal(requestStarted, true);
  } finally {
    if (pendingReq) pendingReq.destroy();
    server.close();
  }
});

test('an unroutable address is the same non-event', () => {
  // Port 1 on loopback: connection refused. Like the hanging-receiver test above (#181), this is an
  // ordering/structural property — notify() delegates to spawn and returns synchronously — not a
  // wall-clock one, so it is asserted the same way: via a spawn stand-in, not a real subprocess fork
  // whose timing depends on whatever else the suite is doing concurrently.
  const spawn = recordingSpawn();
  assert.equal(notify({ notifyUrl: 'http://127.0.0.1:1/api/events' }, 'ship', { repo: '/r' }, { spawn }), 'sent');
  assert.equal(spawn.calls.length, 1, 'notify() must delegate to spawn and return, not perform the request itself');
});

// ─────────────────────────────────────────────── several receivers (#546)

test('notifyUrl as an array: one child per URL; string and one-entry array behave identically', () => {
  const A = 'http://127.0.0.1:9000/e', B = 'http://127.0.0.1:9001/e';
  for (const cfg of [{ notifyUrl: A }, { notifyUrl: [A] }, { notifyUrl: [` ${A} `, A] }]) {
    const spawn = recordingSpawn();
    assert.equal(notify(cfg, 'claim', { repo: '/r' }, { spawn }), 'sent');
    assert.equal(spawn.calls.length, 1, JSON.stringify(cfg));
    assert.equal(spawn.calls[0][1][3], A);
  }
  const spawn = recordingSpawn();
  assert.equal(notify({ notifyUrl: [A, B] }, 'issue-merged', { repo: '/r', issue: 3 }, { spawn }), 'sent');
  assert.deepEqual(spawn.calls.map((c) => c[1][3]), [A, B]);
  assert.equal(spawn.calls[0][1][4], spawn.calls[1][1][4], 'every receiver gets the same event body');
});

test('notifyUrl array: empty / junk entries are silence; a bad entry is skipped, the good one still sent', () => {
  for (const cfg of [{ notifyUrl: [] }, { notifyUrl: ['', '  '] }, { notifyUrl: [3, null, {}] }, { notifyUrl: 42 }]) {
    const spawn = recordingSpawn();
    assert.equal(notify(cfg, 'claim', { repo: '/r' }, { spawn }), 'silent', JSON.stringify(cfg));
    assert.equal(spawn.calls.length, 0);
  }
  const spawn = recordingSpawn();
  assert.equal(notify({ notifyUrl: ['file:///etc/passwd', 'http://127.0.0.1:1/x'] }, 'claim', { repo: '/r' }, { spawn }), 'sent');
  assert.deepEqual(spawn.calls.map((c) => c[1][3]), ['http://127.0.0.1:1/x']);
});

test('one receiver whose spawn throws does not stop delivery to the next', () => {
  const seen = [];
  const spawn = (_exe, args) => {
    if (args[3].includes(':1/')) throw new Error('EAGAIN');
    seen.push(args[3]);
    return { unref() {} };
  };
  assert.equal(notify({ notifyUrl: ['http://127.0.0.1:1/x', 'http://127.0.0.1:9001/x'] }, 'claim', { repo: '/r' }, { spawn }), 'sent');
  assert.deepEqual(seen, ['http://127.0.0.1:9001/x']);
});

test('delivery: a dead receiver does not stop the live one getting the event (real children)', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push(body); res.end('{}'); });
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const live = `http://127.0.0.1:${server.address().port}/api/events`;
  try {
    const arrived = new Promise((resolve) => server.once('request', () => setTimeout(resolve, 50)));
    // The dead one first: if delivery were sequential in one child, it would be in the live one's way.
    const r = notify({ notifyUrl: ['http://127.0.0.1:1/api/events', live] }, 'issue-closed', { repo: '/r', issue: 9, payload: { reason: 'completed' } });
    assert.equal(r, 'sent');
    await Promise.race([arrived, new Promise((_, rej) => setTimeout(() => rej(new Error('no event reached the live receiver within 5s')), 5000))]);
    assert.equal(seen.length, 1);
    assert.equal(JSON.parse(seen[0]).kind, 'issue.closed');
  } finally {
    server.close();
  }
});

test('storedNotifyUrl: none → absent, one → plain string, several → array', () => {
  const { storedNotifyUrl, configuredUrls } = require('./notify.js');
  assert.equal(storedNotifyUrl([]), undefined);
  assert.equal(storedNotifyUrl(['http://a/x']), 'http://a/x');
  assert.deepEqual(storedNotifyUrl(['http://a/x', 'http://b/x']), ['http://a/x', 'http://b/x']);
  assert.deepEqual(configuredUrls({ notifyUrl: 'http://a/x' }), ['http://a/x']);
  assert.deepEqual(configuredUrls({}), []);
});

test('a spawn that throws is swallowed, not propagated', () => {
  // Every call site sits after the command has already succeeded, so an exception escaping notify()
  // would turn a completed claim into a failed one. Under process pressure spawn genuinely throws.
  const spawn = () => { throw new Error('EAGAIN'); };
  assert.equal(notify({ notifyUrl: 'http://127.0.0.1:1/x' }, 'claim', { repo: '/r' }, { spawn }), 'skipped');
});

// ─────────────────────────────────────────────── the event body

test('buildEvent: kinds come from the closed map, never from the action name', () => {
  assert.equal(buildEvent('claim', {}).kind, 'claim.appeared');
  assert.equal(buildEvent('release', {}).kind, 'claim.released');
  assert.equal(buildEvent('worktree-new', {}).kind, 'worktree.appeared');
  assert.equal(buildEvent('worktree-rm', {}).kind, 'worktree.removed');
  assert.equal(buildEvent('ship', {}).kind, 'worktree.state-changed');
  assert.equal(buildEvent('readiness', {}).kind, 'readiness.marked');
  assert.equal(buildEvent('issue-merged', {}).kind, 'issue.merged');
  assert.equal(buildEvent('issue-filed', {}).kind, 'issue.filed');
  assert.equal(buildEvent('gate-recorded', {}).kind, 'gate.recorded');
  assert.equal(buildEvent('issue-closed', {}).kind, 'issue.closed');
  // Guard the shape of the map itself: a kind added here without agreeing it with the receiver
  // first is the exact drift the closed vocabulary exists to prevent.
  assert.deepEqual(Object.keys(ACTION_KIND).sort(), [...ACTIONS].sort());
});

test('buildEvent: absent fields are omitted, not sent as null', () => {
  const ev = buildEvent('claim', { repo: '/r' }, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(ev, { kind: 'claim.appeared', ts: '2026-01-01T00:00:00.000Z', repo: '/r' });
  assert.ok(!('issue' in ev) && !('worktree' in ev) && !('session' in ev));
});

test('buildEvent: only a positive integer issue survives', () => {
  // Claims are stored as "#12" strings elsewhere; a caller passing the raw tag must not produce
  // `issue: "#12"` on the wire, where the receiver would coerce it to null and lose the number.
  for (const bad of ['12', '#12', 0, -1, 1.5, null, undefined, NaN]) {
    assert.ok(!('issue' in buildEvent('claim', { repo: '/r', issue: bad })), `issue ${String(bad)} must be dropped`);
  }
  assert.equal(buildEvent('claim', { issue: 12 }).issue, 12);
});

test('buildEvent: gate-recorded carries {ok, sha} in payload, keyed by worktree not branch', () => {
  const ev = buildEvent('gate-recorded', { repo: '/r', worktree: 'gate-recorded-event-116', payload: { ok: true, sha: 'abc123' } });
  assert.equal(ev.kind, 'gate.recorded');
  assert.equal(ev.repo, '/r');
  assert.equal(ev.worktree, 'gate-recorded-event-116');
  assert.deepEqual(ev.payload, { ok: true, sha: 'abc123' });
  const red = buildEvent('gate-recorded', { repo: '/r', worktree: 'w', payload: { ok: false, sha: 'def456' } });
  assert.deepEqual(red.payload, { ok: false, sha: 'def456' });
});

test('delivery: the child really posts the event body', async () => {
  // Without this, "silent when unset" and "fast when hanging" would both pass a no-op. This is the
  // one test that proves an event leaves the machine at all — and that it survives the parent's exit.
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, type: req.headers['content-type'], body });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${server.address().port}/api/events`;
  try {
    const arrived = new Promise((resolve) => server.once('request', () => setTimeout(resolve, 50)));
    notify({ notifyUrl: url }, 'worktree-new', {
      repo: '/repos/thing', worktree: 'feat-x', session: 'session_abc', payload: { branch: 'feat/x-1' },
    });
    await Promise.race([arrived, new Promise((_, rej) => setTimeout(() => rej(new Error('no event arrived within 5s')), 5000))]);

    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].type, 'application/json');
    const ev = JSON.parse(seen[0].body);
    assert.equal(ev.kind, 'worktree.appeared');
    assert.equal(ev.repo, '/repos/thing');
    assert.equal(ev.worktree, 'feat-x');
    assert.equal(ev.session, 'session_abc');
    assert.deepEqual(ev.payload, { branch: 'feat/x-1' });
    assert.ok(!Number.isNaN(Date.parse(ev.ts)), 'ts must be a parseable timestamp');
  } finally {
    server.close();
  }
});

test('delivery: a name that looks like shell metacharacters is data, never code', () => {
  // Branch and worktree names are user input. spawn() with an argv array involves no shell, and the
  // body travels as an argument rather than being interpolated into the child's source — this test
  // is here so that a future "simplification" to `-e` string building fails loudly.
  const spawn = recordingSpawn();
  const nasty = '$(touch /tmp/pwned); `id`; "\'\n';
  notify({ notifyUrl: 'http://127.0.0.1:1/x' }, 'claim', { repo: '/r', worktree: nasty }, { spawn });
  const [, args, opts] = spawn.calls[0];
  assert.equal(args[0], '-e');
  assert.ok(!args[1].includes('pwned'), 'the child script must not contain caller data');
  assert.equal(JSON.parse(args[4]).worktree, nasty, 'the name travels as an argv value, intact');
  assert.equal(opts.detached, true);
  assert.equal(opts.stdio, 'ignore');
  assert.ok(args[1].includes(String(SEND_TIMEOUT_MS)), 'the child bounds itself with the timeout');
});

// ─────────────────────────────────────────────── 3. a receiver's token (#852)

const TOKEN = 's3cret-T0ken#1';

/** A receiver that records the Authorization header of each request; `redirect` answers 307 there. */
async function receiver(t, redirect) {
  const seen = [];
  let onRequest = () => {};
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    res.writeHead(redirect ? 307 : 201, redirect ? { location: redirect } : {});
    res.end();
    onRequest();
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const got = () => new Promise((resolve, reject) => {
    if (seen.length) return resolve();
    const timer = setTimeout(() => reject(new Error('no event arrived within 5s')), 5000);
    onRequest = () => { clearTimeout(timer); resolve(); };
    return undefined;
  });
  return { url: `http://127.0.0.1:${server.address().port}/api/events`, seen, got };
}

/** A COLAB_HOME declaring `urls`; `token` is the token file's text. */
function tokenHome(t, urls, token) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-notify-token-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'notify-endpoint'), urls.join('\n') + '\n');
  if (token !== undefined) fs.writeFileSync(path.join(dir, 'notify-token'), token, { mode: 0o600 });
  return dir;
}

const send = (urls, dir, deps = {}) => notify({ notifyUrl: urls }, 'claim', { repo: '/r' }, { tokens: () => tokensByUrl(dir), ...deps });

test('#852 delivery: the header is sent when the token file names the address, and not without the file', async (t) => {
  const withFile = await receiver(t);
  send([withFile.url], tokenHome(t, [withFile.url], `# observer\n${withFile.url} ${TOKEN}\n`));
  await withFile.got();
  assert.deepEqual(withFile.seen, [`Bearer ${TOKEN}`]);

  const without = await receiver(t);
  send([without.url], tokenHome(t, [without.url]));
  await without.got();
  assert.deepEqual(without.seen, [undefined]);
});

test('#852 delivery: two receivers, each token to its own address; an undeclared one never gets one', async (t) => {
  const a = await receiver(t);
  const b = await receiver(t);
  const other = await receiver(t);
  // `other` is in notifyUrl and has a token line, but notify-endpoint does not declare it.
  const dir = tokenHome(t, [a.url, b.url], `${a.url} token-a\n${other.url} token-other\n`);
  send([a.url, b.url, other.url], dir);
  await Promise.all([a.got(), b.got(), other.got()]);
  assert.deepEqual([a.seen, b.seen, other.seen], [['Bearer token-a'], [undefined], [undefined]]);
});

test('#852 the token is never in the child argument list', (t) => {
  const url = 'http://127.0.0.1:1/x';
  const other = 'http://127.0.0.1:2/x';
  const spawn = recordingSpawn();
  send([url, other], tokenHome(t, [url], `${url} ${TOKEN}\n`), { spawn });
  const [[, args, options], [, otherArgs, otherOptions]] = spawn.calls;
  assert.ok(!args.join('\n').includes(TOKEN), 'argv carries no token');
  assert.equal(options.env.COLAB_NOTIFY_TOKEN, TOKEN);
  assert.deepEqual([otherArgs.length, otherOptions], [5, { detached: true, stdio: 'ignore' }], 'no token: spawned as before');
});

test('#852 an empty, unreadable, malformed or oversized token file: sent as today, never a throw', async (t) => {
  const r = await receiver(t);
  const unreadable = tokenHome(t, [r.url]);
  fs.mkdirSync(path.join(unreadable, 'notify-token')); // a directory reads as unreadable, root or not
  const homes = [
    tokenHome(t, [r.url], ''),
    unreadable,
    tokenHome(t, [r.url], `${r.url}\n${r.url} two words\n${r.url} tok\u00e9n\n#${r.url} commented\n`),
    tokenHome(t, [r.url], `${r.url} ${'x'.repeat(70 * 1024)}\n`),
  ];
  for (const dir of homes) assert.equal(tokensByUrl(dir).size, 0);
  assert.equal(send([r.url], unreadable), 'sent');
  await r.got();
  assert.deepEqual(r.seen, [undefined]);
  // a reader that throws costs the token, never the event
  const spawn = recordingSpawn();
  assert.equal(notify({ notifyUrl: r.url }, 'claim', { repo: '/r' }, { spawn, tokens: () => { throw new Error('x'); } }), 'sent');
  assert.equal(spawn.calls[0][1].length, 5);
});

test('#852 delivery: a redirect is not followed, so the token reaches no other address', async (t) => {
  const target = await receiver(t);
  const first = await receiver(t, target.url);
  send([first.url], tokenHome(t, [first.url], `${first.url} ${TOKEN}\n`));
  await first.got();
  await new Promise((res) => setTimeout(res, 500));
  assert.deepEqual([first.seen.length, target.seen], [1, []]);
});

test('#852 delivery: an env proxy is not handed the token', async (t) => {
  const r = await receiver(t);
  const proxy = await receiver(t);
  const before = { ...process.env };
  t.after(() => { for (const k of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY']) if (k in before) process.env[k] = before[k]; else delete process.env[k]; });
  process.env.NODE_USE_ENV_PROXY = '1';
  process.env.HTTP_PROXY = new URL(proxy.url).origin;
  send([r.url], tokenHome(t, [r.url], `${r.url} ${TOKEN}\n`));
  await r.got();
  assert.deepEqual([r.seen, proxy.seen], [[`Bearer ${TOKEN}`], []]);
});
