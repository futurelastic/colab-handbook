'use strict';
/**
 * #678 — the engine map (tools/lib/tracker.js engineFor/engineFromConfig) and the Forgejo CI engine
 * (tools/lib/ci-forgejo.js). The contract scenarios live in tracker-contract.test.js; this file pins
 * what they do not: the map's defaults, the status→row mapping, paging, every failed read reading
 * null, and the token travelling in a header of the child's request — never on an argument list.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const tracker = require('./tracker');
const forgejo = require('./ci-forgejo');

const SHA = 'e'.repeat(40);
const ENG = { engine: 'forgejo', host: 'forge.example', owner: 'acme', repo: 'app', api: 'https://forge.example/api/v1', tokenEnv: 'FORGEJO_TOKEN' };
const st = (id, context, status, t = '2026-11-01T10:00:00Z') => ({ id, context, status, created_at: t, updated_at: t });

test('engineFromConfig: an unnamed host, a bad URL, and no config all read github', () => {
  assert.strictEqual(tracker.engineFromConfig('git@github.com:acme/app.git', {}).engine, 'github');
  assert.strictEqual(tracker.engineFromConfig('https://forge.example/acme/app.git', {}).engine, 'github');
  assert.strictEqual(tracker.engineFromConfig('https://forge.example/acme/app.git', null).engine, 'github');
  assert.strictEqual(tracker.engineFromConfig('/local/path/repo.git', { forges: { 'forge.example': 'forgejo' } }).engine, 'github');
  assert.strictEqual(tracker.engineFromConfig(null, { forges: { 'forge.example': 'forgejo' } }).engine, 'github');
});

test('engineFromConfig: a mapped host gets forgejo, with api and token env defaults', () => {
  for (const url of ['https://forge.example/acme/app.git', 'ssh://git@forge.example:2222/acme/app.git', 'git@forge.example:acme/app.git', 'https://Forge.Example/acme/app']) {
    const e = tracker.engineFromConfig(url, { forges: { 'forge.example': { engine: 'forgejo' } } });
    assert.deepStrictEqual([e.engine, e.host, e.owner, e.repo, e.api, e.tokenEnv, e.source],
      ['forgejo', 'forge.example', 'acme', 'app', 'https://forge.example/api/v1', 'FORGEJO_TOKEN', 'map'], url);
  }
  const short = tracker.engineFromConfig('https://forge.example/acme/app.git', { forges: { 'forge.example': 'forgejo' } });
  assert.strictEqual(short.engine, 'forgejo');
  const o = tracker.engineFromConfig('https://forge.example/acme/app.git',
    { forges: { 'forge.example': { engine: 'forgejo', api: 'https://forge.example/git/api/v1/', tokenEnv: 'MY_FORGE_TOKEN' } } });
  assert.deepStrictEqual([o.api, o.tokenEnv], ['https://forge.example/git/api/v1', 'MY_FORGE_TOKEN']);
  // A token env that is not a variable name is never used as one.
  const bad = tracker.engineFromConfig('https://forge.example/acme/app.git', { forges: { 'forge.example': { engine: 'forgejo', tokenEnv: 'abc; rm -rf' } } });
  assert.strictEqual(bad.tokenEnv, 'FORGEJO_TOKEN');
});

test('engineFromConfig: an engine the CLI does not know is invalid and reads github, saying why', () => {
  const e = tracker.engineFromConfig('https://forge.example/acme/app.git', { forges: { 'forge.example': { engine: 'gitlab' } } });
  assert.strictEqual(e.engine, 'github');
  assert.strictEqual(e.source, 'invalid');
  assert.match(e.why, /gitlab/);
});

test('engineFor reads the CONFIGURED remote url, not the insteadOf-expanded one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-forgejo-'));
  try {
    const run = (...a) => cp.execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    run('init', '-q');
    run('remote', 'add', 'origin', 'https://forge.example/acme/app.git');
    run('config', 'url./somewhere/local.insteadOf', 'https://forge.example/');
    const cfg = path.join(dir, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ forges: { 'forge.example': 'forgejo' } }));
    const e = tracker.engineFor(dir, { configFile: cfg });
    assert.deepStrictEqual([e.engine, e.owner, e.repo], ['forgejo', 'acme', 'app']);
    assert.strictEqual(tracker.engineFor(dir, { configFile: path.join(dir, 'missing.json') }).engine, 'github');
    assert.strictEqual(tracker.ciFor(dir, { configFile: cfg }).kind, 'forgejo');
    assert.strictEqual(tracker.ciFor(dir, { configFile: path.join(dir, 'missing.json') }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('statusRow: pending is unfinished; only success is green; every other state is a finished non-success', () => {
  assert.deepStrictEqual(pickRow(forgejo.statusRow(SHA, st(1, 'CI / test (push)', 'pending'))), ['in_progress', '', 'CI / test (push)', null]);
  assert.deepStrictEqual(pickRow(forgejo.statusRow(SHA, st(1, 'c', 'success'))), ['completed', 'success', 'c', null]);
  for (const s of ['failure', 'error', 'warning']) assert.deepStrictEqual(pickRow(forgejo.statusRow(SHA, st(1, 'c', s))), ['completed', s, 'c', null]);
});
function pickRow(r) { return [r.status, r.conclusion, r.workflowName, r.databaseId]; }

/**
 * One combined-status page as Forgejo serves it (#839): `total_count` is the length of THIS page, not of
 * the commit, and a page past the end is the empty struct with `statuses: null`. `cap` is the server's
 * maximum page size (`[api] MAX_RESPONSE_ITEMS`, 50 by default), which wins over a larger `limit`.
 */
function statusPage(url, statuses, cap = 50) {
  const m = /[?&]page=(\d+)&limit=(\d+)/.exec(url);
  const page = Number(m[1]); const size = Math.min(Number(m[2]), cap);
  const slice = statuses.slice((page - 1) * size, page * size);
  if (!slice.length) return { state: '', sha: '', total_count: 0, statuses: null };
  return { state: 'x', sha: SHA, total_count: slice.length, statuses: slice };
}

/** A fetcher over a fixed status list, paged as Forgejo pages it. */
function pagedFetcher(statuses, calls = [], cap = 50) {
  return (url) => {
    calls.push(url);
    return { status: 200, body: JSON.stringify(statusPage(url, statuses, cap)) };
  };
}

/** The rows of `url`'s page, as a server serving at most `cap` rows per page cuts `rows` (#842). */
function pageOf(url, rows, cap = 50) {
  const page = Number(/[?&]page=(\d+)/.exec(url)[1]);
  const size = Math.min(Number(/[?&]limit=(\d+)/.exec(url)[1]), cap);
  return rows.slice((page - 1) * size, page * size);
}
const reply = (body) => ({ status: 200, body: JSON.stringify(body) });

/** `n` contexts, all green but the ones `red` names (0-based). */
const contexts = (n, red = []) => Array.from({ length: n }, (_, i) => st(i + 1, `ctx-${i}`, red.includes(i) ? 'failure' : 'success'));

test('ciVerdict: green needs every context green; a warning or error is red', () => {
  const at = (sts) => forgejo.withFetcher(pagedFetcher(sts), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  const g = at([st(1, 'a', 'success'), st(2, 'b', 'success')]);
  assert.deepStrictEqual([g.status, g.conclusion, g.runCount, g.sha], ['completed', 'success', 2, SHA]);
  assert.strictEqual(at([st(1, 'a', 'success'), st(2, 'b', 'warning')]).conclusion, 'warning');
  assert.strictEqual(at([st(1, 'a', 'error')]).conclusion, 'error');
  assert.strictEqual(at([st(1, 'a', 'success'), st(2, 'b', 'pending')]).status, 'in_progress');
  const none = at([]);
  assert.deepStrictEqual([none.status, none.runCount], ['none', 0]);
});

test('#682 ciVerdict names the contexts that keep the sha from green, and only those', () => {
  const at = (sts) => forgejo.withFetcher(pagedFetcher(sts), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  const red = at([st(1, 'CI / lint (push)', 'success'), st(2, 'CI / smoke (push)', 'failure'), st(3, 'CI / e2e (push)', 'pending')]);
  assert.deepStrictEqual(red.notGreen, [
    { name: 'CI / smoke (push)', status: 'completed', conclusion: 'failure' },
    { name: 'CI / e2e (push)', status: 'in_progress', conclusion: null },
  ]);
  assert.strictEqual('notGreen' in at([st(1, 'a', 'success')]), false, 'a green sha carries no notGreen field');
  assert.strictEqual('notGreen' in at([]), false, 'no statuses: nothing to name');
});

test('#688 ciVerdict: a skipped context beside a verifying success reads green and is not named as holding it', () => {
  const at = (sts) => forgejo.withFetcher(pagedFetcher(sts), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  const g = at([st(1, 'Gated / install (push)', 'skipped'), st(2, 'CI / test (push)', 'success')]);
  assert.strictEqual(g.conclusion, 'success');
  assert.deepStrictEqual(g.skippedOnly.map((x) => x.workflowName), ['Gated / install (push)']);
  assert.strictEqual('notGreen' in g, false);
  const only = at([st(1, 'Gated / install (push)', 'skipped')]);
  assert.strictEqual(only.conclusion, 'skipped');
  assert.deepStrictEqual(only.notGreen.map((x) => x.name), ['Gated / install (push)']);
  const red = at([st(1, 'Gated / install (push)', 'skipped'), st(2, 'CI / test (push)', 'failure')]);
  assert.strictEqual(red.conclusion, 'failure');
  assert.deepStrictEqual(red.notGreen.map((x) => x.name), ['CI / test (push)']);
});

test('ciVerdict: reads every page, and a red context on page 2 is not missed', () => {
  const sts = contexts(60, [55]);
  const calls = [];
  const v = forgejo.withFetcher(pagedFetcher(sts, calls), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  // #776: a red context also reads the runs once. #839: two pages of statuses, then the empty page that ends them.
  assert.strictEqual(calls.filter((u) => /\/status\?/.test(u)).length, 3);
  assert.match(calls[0], /^https:\/\/forge\.example\/api\/v1\/repos\/acme\/app\/commits\/e{40}\/status\?page=1&limit=50$/);
  assert.strictEqual(v.conclusion, 'failure');
  assert.strictEqual(v.runCount, 60);
});

test('#839 a failing 51st context is read although total_count is only the page length', () => {
  const v = forgejo.withFetcher(pagedFetcher(contexts(51, [50])), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  assert.deepStrictEqual([v.conclusion, v.runCount], ['failure', 51]);
  assert.deepStrictEqual(v.notGreen.map((x) => x.name), ['ctx-50']);
});

test('#839 a server page size below the limit does not end the read at its short first page', () => {
  const v = forgejo.withFetcher(pagedFetcher(contexts(51, [50]), [], 30), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  assert.deepStrictEqual([v.conclusion, v.runCount], ['failure', 51]);
});

test('#839 exactly 50 contexts, then a `statuses: null` page, reads all 50', () => {
  const calls = [];
  const v = forgejo.withFetcher(pagedFetcher(contexts(50), calls), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  assert.deepStrictEqual([v.conclusion, v.runCount], ['success', 50]);
  assert.strictEqual(calls.length, 2);
});

test('#839 a later page that cannot be read is null, never the pages before it', () => {
  const sts = contexts(51);
  for (const second of [{ status: 500, body: '' }, { status: 200, body: 'not json' }, { status: 200, body: '{"total_count":1,"statuses":null}' }, { status: 200, body: '{}' }]) {
    const f = (url) => (/[?&]page=2&/.test(url) ? second : pagedFetcher(sts)(url));
    assert.strictEqual(forgejo.withFetcher(f, () => forgejo.create('/r', ENG).ciVerdict(SHA)), null, JSON.stringify(second));
  }
});

test('ciVerdict: more statuses than the page cap is null, never a partial verdict', () => {
  const at = (n) => forgejo.withFetcher(pagedFetcher(contexts(n)), () => forgejo.create('/r', ENG).ciVerdict(SHA));
  assert.strictEqual(at(forgejo.PAGE_LIMIT * 11), null);
  // #839: ten full pages are read — the eleventh, empty, is what proves there is no more
  assert.strictEqual(at(forgejo.PAGE_LIMIT * 10).runCount, forgejo.PAGE_LIMIT * 10);
  assert.strictEqual(at(forgejo.PAGE_LIMIT * 10 + 1), null);
});

test('ciVerdict: every failed read is null — HTTP error, no response, bad JSON, no statuses array, bad sha', () => {
  const v = (reply, sha = SHA) => forgejo.withFetcher(() => reply, () => forgejo.create('/r', ENG).ciVerdict(sha));
  assert.strictEqual(v({ status: 404, body: '{"message":"not found"}' }), null);
  assert.strictEqual(v({ status: 401, body: '' }), null);
  assert.strictEqual(v({ status: 0, body: '' }), null);
  assert.strictEqual(v({ status: 200, body: 'not json' }), null);
  assert.strictEqual(v({ status: 200, body: '{"state":"success"}' }), null);
  assert.strictEqual(v({ status: 200, body: '{}' }, 'not-a-sha'), null);
});

test('the real read: token in the request header, never on the argument list (child fetch, local server)', async () => {
  const token = 'tok-' + Math.random().toString(36).slice(2);
  const server = cp.spawn(process.execPath, ['-e', `
    const http = require('http');
    const s = http.createServer((req, res) => {
      const ok = req.headers.authorization === 'token ' + process.env.WANT;
      if (ok && !/[?&]page=1&/.test(req.url)) { res.writeHead(200); res.end(JSON.stringify({ total_count: 0, statuses: null })); return; }
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(ok ? JSON.stringify({ state: 'success', sha: '${SHA}', total_count: 1, statuses: [{ id: 1, context: 'CI / t (push)', status: 'success', created_at: 'x', updated_at: 'x' }] }) : '{}');
    });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
  `], { env: { ...process.env, WANT: token }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise((resolve, reject) => {
      server.stdout.once('data', (d) => resolve(Number(String(d).trim())));
      server.once('exit', () => reject(new Error('server exited')));
    });
    // Observe every spawn the module makes: a fresh copy binds spawnSync at load, so load it wrapped.
    const real = cp.spawnSync;
    const argvs = [];
    cp.spawnSync = (cmd, args, opts) => { argvs.push([cmd, ...args].join(' ')); return real(cmd, args, opts); };
    delete require.cache[require.resolve('./ci-forgejo')];
    let fresh;
    try { fresh = require('./ci-forgejo'); } finally { cp.spawnSync = real; }
    const eng = { ...ENG, api: `http://127.0.0.1:${port}/api/v1`, tokenEnv: 'COLAB_TEST_FORGE_TOKEN' };
    process.env.COLAB_TEST_FORGE_TOKEN = token;
    let v;
    try { v = fresh.create('/r', eng).ciVerdict(SHA); } finally { delete process.env.COLAB_TEST_FORGE_TOKEN; }
    assert.ok(v, 'the read succeeded with the token from the environment');
    assert.deepStrictEqual([v.status, v.conclusion], ['completed', 'success']);
    assert.ok(argvs.length >= 1, 'the module spawned its child');
    for (const a of argvs) assert.ok(!a.includes(token), 'the token never appears on an argument list');
    // Without the token the private read fails, and that is null — never a verdict.
    assert.strictEqual(fresh.create('/r', eng).ciVerdict(SHA), null);
  } finally {
    server.kill();
    delete require.cache[require.resolve('./ci-forgejo')];
  }
});

// ---- #681: the release half of the forge engine ----------------------------------------------------

test('#681 statusRow reads the event from a Forgejo Actions context; a context without one carries none', () => {
  assert.strictEqual(forgejo.statusRow(SHA, st(1, 'CI / test (push)', 'success')).event, 'push');
  assert.strictEqual(forgejo.statusRow(SHA, st(2, 'release-auto / cut (workflow_dispatch)', 'pending')).event, 'workflow_dispatch');
  assert.strictEqual('event' in forgejo.statusRow(SHA, st(3, 'ci/woodpecker', 'success')), false);
  assert.strictEqual(forgejo.statusRow(SHA, st(4, 'CI / test (push)', 'success', '2026-11-01T10:05:00Z')).updatedAt, '2026-11-01T10:05:00Z');
});

test('#681 withoutOwnWorkflow on a Forgejo runner drops the running workflow\'s contexts by file path or base name — not on GitHub', () => {
  const { withoutOwnWorkflow } = require('./release-cut');
  const rows = [{ workflowName: 'CI / test (push)' }, { workflowName: 'release-auto / cut (workflow_dispatch)' }, { workflowName: 'release-autopsy / x (push)' }];
  const fj = { GITHUB_ACTIONS: 'true', FORGEJO_ACTIONS: 'true', GITHUB_WORKFLOW: '.forgejo/workflows/release-auto.yml' };
  assert.deepStrictEqual(withoutOwnWorkflow(rows, fj).map((r) => r.workflowName), ['CI / test (push)', 'release-autopsy / x (push)']);
  assert.deepStrictEqual(withoutOwnWorkflow(rows, { ...fj, GITHUB_WORKFLOW: 'release-auto' }).length, 2);
  assert.deepStrictEqual(withoutOwnWorkflow(rows, { ...fj, FORGEJO_ACTIONS: undefined, GITEA_ACTIONS: 'true' }).length, 2);
  // GitHub: the exact-name rule only — a context-shaped name is never matched by prefix there.
  assert.deepStrictEqual(withoutOwnWorkflow(rows, { GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'release-auto' }).length, 3);
  assert.deepStrictEqual(withoutOwnWorkflow(rows, {}).length, 3);
});

test('#681 issueListAll pages, drops pull requests, maps to the GitHub shape newest first, and reads data:null on any failed page', () => {
  const page1 = Array.from({ length: forgejo.PAGE_LIMIT }, (_, i) => ({ number: i + 1, title: `t${i + 1}`, body: '', state: 'open', labels: [], created_at: 'x', pull_request: i === 0 ? { merged: false } : null }));
  const page2 = [{ number: 60, title: 'closed', body: 'b', state: 'closed', labels: [{ name: 'release-hold' }], created_at: 'c', closed_at: 'd', html_url: 'u' }];
  const urls = [];
  const r = forgejo.withFetcher((url) => {
    urls.push(url);
    return reply(/page=1&/.test(url) ? page1 : /page=2&/.test(url) ? page2 : []);
  }, () => forgejo.create('/r', ENG).issueListAll({ limit: 5000, fields: ['number', 'state', 'labels', 'closedAt', 'url'] }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(urls.length, 3); // #842: two pages, then the empty one that ends them
  assert.match(urls[0], /\/repos\/acme\/app\/issues\?state=all&type=issues&page=1&limit=50$/);
  assert.strictEqual(r.data.length, forgejo.PAGE_LIMIT, 'the pull request (number 1) is not an issue');
  assert.deepStrictEqual(r.data[0], { number: 60, state: 'CLOSED', labels: [{ name: 'release-hold' }], closedAt: 'd', url: 'u' });
  assert.ok(!r.data.some((i) => i.number === 1));
  const bad = forgejo.withFetcher((url) => (/page=2&/.test(url) ? { status: 502, body: '' } : { status: 200, body: JSON.stringify(page1) }),
    () => forgejo.create('/r', ENG).issueListAll({ limit: 5000 }));
  assert.deepStrictEqual([bad.ok, bad.data], [false, null]);
});

test('#842 issueListAll: a server page size below the limit does not end the list at its short first page', () => {
  const issues = Array.from({ length: 51 }, (_, i) => ({ number: i + 1, title: 't', body: '', state: 'open', labels: [] }));
  const list = (o, f = (url) => reply(pageOf(url, issues, 30))) => forgejo.withFetcher(f, () => forgejo.create('/r', ENG).issueListAll(o));
  assert.strictEqual(list().data.length, 51);
  // a small `limit` still stops early, and the default limit reaches past 20 short pages
  assert.strictEqual(list({ limit: 40 }).data.length, 40);
  const many = Array.from({ length: 700 }, (_, i) => ({ number: i + 1, state: 'open', labels: [] }));
  assert.strictEqual(list({}, (url) => reply(pageOf(url, many, 30))).data.length, 700);
  const failed = list({}, (url) => (/[?&]page=2&/.test(url) ? { status: 500, body: '' } : reply(pageOf(url, issues, 30))));
  assert.deepStrictEqual([failed.ok, failed.data], [false, null]);
  // pages that never add an issue cannot loop for ever, and are not a complete (empty) list
  let asked = 0;
  const stuck = list({ limit: 5 }, () => { asked++; return reply([{ number: 1, pull_request: {} }]); });
  assert.deepStrictEqual([stuck.ok, stuck.data, asked], [false, null, 6]);
});

test('#681 releaseCreate: the token\'s env var is named when the forge refuses the write; 409 is "already exists"', () => {
  const mk = (status) => forgejo.withFetcher((url, o) => ({ status, body: o.method === 'POST' ? '{}' : '' }),
    () => forgejo.create('/r', ENG).releaseCreate('v1.0.0', { final: true }));
  assert.match(mk(403).stderr, /FORGEJO_TOKEN cannot write releases/);
  assert.match(mk(409).stderr, /already exists/);
  const ok = mk(201);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.stdout, 'https://forge.example/acme/app/releases/tag/v1.0.0');
});

test('#681 blockedBy reads an issue\'s dependencies; a failed read is null, never "no edges"', () => {
  const edges = forgejo.withFetcher((url) => {
    assert.match(url, /\/issues\/7\/dependencies\?page=\d+&limit=50$/);
    return reply(pageOf(url, [{ number: 9, state: 'closed', closed_at: '2026-11-02T00:00:00Z' }]));
  }, () => forgejo.create('/r', ENG).blockedBy(7));
  assert.deepStrictEqual(edges, [{ number: 9, state: 'closed', closedAt: '2026-11-02T00:00:00Z' }]);
  // #842: an open regression past a short first page is still read
  const many = Array.from({ length: 31 }, (_, i) => ({ number: i + 1, state: i === 30 ? 'open' : 'closed' }));
  const all = forgejo.withFetcher((url) => reply(pageOf(url, many, 30)), () => forgejo.create('/r', ENG).blockedBy(7));
  assert.deepStrictEqual([all.length, all[30].state], [31, 'open']);
  assert.strictEqual(forgejo.withFetcher((url) => (/[?&]page=2&/.test(url) ? { status: 500, body: '' } : reply(pageOf(url, many, 30))),
    () => forgejo.create('/r', ENG).blockedBy(7)), null);
  assert.strictEqual(forgejo.withFetcher(() => ({ status: 404, body: '' }), () => forgejo.create('/r', ENG).blockedBy(7)), null);
});

test('#681 ciVerdict takes a rowsFilter — the rows it drops are not part of the verdict', () => {
  const body = JSON.stringify({ total_count: 2, statuses: [st(1, 'CI / test (push)', 'success'), st(2, 'release-auto / cut (workflow_dispatch)', 'pending')] });
  const past = JSON.stringify({ total_count: 0, statuses: null });
  const v = forgejo.withFetcher((url) => ({ status: 200, body: /[?&]page=1&/.test(url) ? body : past }), () => forgejo.create('/r', ENG).ciVerdict(SHA, { rowsFilter: (rows) => rows.filter((r) => !/^release-auto \//.test(r.workflowName)) }));
  assert.deepStrictEqual([v.status, v.conclusion, v.runCount], ['completed', 'success', 1]);
});

test('#740 commentView reads one comment by id; every failed read is null', () => {
  const body = { id: 555, html_url: 'https://forge.example/acme/app/issues/90#issuecomment-555', user: { login: 'exec' }, body: 'wrapped', created_at: '2026-10-08T12:00:00Z' };
  const c = forgejo.withFetcher((url) => {
    assert.strictEqual(url, 'https://forge.example/api/v1/repos/acme/app/issues/comments/555');
    return { status: 200, body: JSON.stringify(body) };
  }, () => forgejo.create('/r', ENG).commentView('555'));
  assert.deepStrictEqual(c, { body: 'wrapped', login: 'exec', createdAt: '2026-10-08T12:00:00Z', htmlUrl: body.html_url });
  for (const reply of [{ status: 404, body: '' }, { status: 0, error: 'x' }, { status: 200, body: 'nope' }, { status: 200, body: '[]' }]) {
    assert.strictEqual(forgejo.withFetcher(() => reply, () => forgejo.create('/r', ENG).commentView('555')), null, JSON.stringify(reply));
  }
  let called = false;
  assert.strictEqual(forgejo.withFetcher(() => { called = true; return { status: 200, body: '{}' }; }, () => forgejo.create('/r', ENG).commentView('5/../x')), null);
  assert.strictEqual(called, false, 'a non-numeric id is never requested');
});

test('#740 issueView: the GitHub shape; comments only when asked, every one read, a failed read is null', () => {
  const issue = { number: 90, title: 'feat', body: '', state: 'closed', closed_at: '2026-10-09T00:00:00Z', labels: [], assignees: [], created_at: '2026-10-01T00:00:00Z', html_url: 'https://forge.example/acme/app/issues/90' };
  const cm = (i) => ({ id: i, user: { login: 'exec' }, body: `c${i}`, created_at: '2026-10-08T12:00:00Z', html_url: `https://forge.example/acme/app/issues/90#issuecomment-${i}` });
  const calls = [];
  // #842: Forgejo does not page this endpoint — it has no `page`/`limit` and answers every comment each time.
  const fetcher = (comments) => (url) => {
    calls.push(url);
    if (/\/issues\/90$/.test(url)) return reply(issue);
    return /\/issues\/90\/comments(\?|$)/.test(url) ? comments : { status: 404, body: '' };
  };
  const view = (comments, fields) => forgejo.withFetcher(fetcher(comments), () => forgejo.create('/r', ENG).issueView(90, fields));
  // no comments asked → one request
  assert.deepStrictEqual(view(reply([]), ['state', 'closedAt']), { state: 'CLOSED', closedAt: '2026-10-09T00:00:00Z' });
  assert.strictEqual(calls.length, 1);
  // more comments than a page holds → all of them, in order, from one read, in GitHub's comment shape
  calls.length = 0;
  const v = view(reply(Array.from({ length: 69 }, (_, i) => cm(i + 1))), ['state', 'comments']);
  assert.strictEqual(v.comments.length, 69);
  assert.deepStrictEqual(v.comments[68], { author: { login: 'exec' }, body: 'c69', createdAt: '2026-10-08T12:00:00Z', url: 'https://forge.example/acme/app/issues/90#issuecomment-69' });
  assert.deepStrictEqual(calls.filter((u) => /comments/.test(u)), ['https://forge.example/api/v1/repos/acme/app/issues/90/comments']);
  assert.deepStrictEqual(view(reply([]), ['comments']), { comments: [] });
  // a failed comment read is null — never a short list a claim read would trust
  for (const bad of [{ status: 502, body: '' }, { status: 200, body: 'not json' }, { status: 200, body: 'null' }, { status: 200, body: '{}' }]) {
    assert.strictEqual(view(bad, ['comments']), null, JSON.stringify(bad));
  }
  // an issue the forge does not have is null
  assert.strictEqual(forgejo.withFetcher(() => ({ status: 404, body: '' }), () => forgejo.create('/r', ENG).issueView(91, ['state'])), null);
});


// #765 — the run/job model the red-trunk doors read on a forge, and the two grant reads.

test('#765 jobFromRow: an Actions context splits into workflow, job and event; an external one is its own job', () => {
  const row = (ctx, s = 'success') => forgejo.statusRow(SHA, st(1, ctx, s));
  assert.deepStrictEqual(
    (({ name, workflowName, event, status, conclusion, headSha, steps, startedAt }) => ({ name, workflowName, event, status, conclusion, headSha, steps, startedAt }))(forgejo.jobFromRow(row('CI / Build (push)', 'failure'))),
    { name: 'Build', workflowName: 'CI', event: 'push', status: 'completed', conclusion: 'failure', headSha: SHA, steps: null, startedAt: null });
  // the FIRST ` / ` splits, so a job name holding a slash survives
  const nested = forgejo.jobFromRow(row('CI / test / unit (pull_request)'));
  assert.deepStrictEqual([nested.workflowName, nested.name, nested.event], ['CI', 'test / unit', 'pull_request']);
  // a status from an external CI (no ` / `) is its own workflow and job, with no event
  const ext = forgejo.jobFromRow(row('ci/woodpecker/push/build'));
  assert.deepStrictEqual([ext.workflowName, ext.name, ext.event], ['ci/woodpecker/push/build', 'ci/woodpecker/push/build', null]);
  // pending stays not completed — a job in flight is never evidence
  assert.strictEqual(forgejo.jobFromRow(row('CI / Build (push)', 'pending')).status, 'in_progress');
});

test('#765 runsFromRows: one run per workflow, jobs inline, green only when all of it is', () => {
  const rows = [
    st(1, 'CI / Build (push)', 'failure'), st(2, 'CI / Lint (push)', 'success'),
    st(3, 'Docs / check (push)', 'success'), st(4, 'Nightly / x (push)', 'skipped'),
    st(5, 'Slow / y (push)', 'pending'),
  ].map((s) => forgejo.statusRow(SHA, s));
  const runs = forgejo.runsFromRows(rows);
  const by = Object.fromEntries(runs.map((r) => [r.workflowName, r]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['CI', 'Docs', 'Nightly', 'Slow']);
  assert.deepStrictEqual([by.CI.status, by.CI.conclusion, by.CI.jobs.map((j) => j.name)], ['completed', 'failure', ['Build', 'Lint']]);
  assert.deepStrictEqual([by.Docs.status, by.Docs.conclusion], ['completed', 'success']);
  assert.deepStrictEqual([by.Nightly.status, by.Nightly.conclusion], ['completed', 'skipped']);
  assert.deepStrictEqual([by.Slow.status, by.Slow.conclusion], ['in_progress', '']);
  // the run id is a synthetic key, never a number gh could be handed
  assert.strictEqual(by.CI.databaseId, 'status:CI');
  assert.strictEqual(by.CI.event, 'push');
  // push + pull_request contexts of one workflow are ONE run; the jobs keep their own event
  const both = forgejo.runsFromRows([st(1, 'CI / Build (push)', 'success'), st(2, 'CI / Build (pull_request)', 'success')].map((s) => forgejo.statusRow(SHA, s)));
  assert.strictEqual(both.length, 1);
  assert.strictEqual(both[0].event, null);
  assert.deepStrictEqual(both[0].jobs.map((j) => j.event), ['push', 'pull_request']);
  // a skipped job beside a passing one concludes success, as GitHub concludes such a run
  const mixed = forgejo.runsFromRows([st(1, 'CI / a (push)', 'success'), st(2, 'CI / b (push)', 'skipped')].map((s) => forgejo.statusRow(SHA, s)));
  assert.strictEqual(mixed[0].conclusion, 'success');
  // no rows is no runs; an unread read stays unread
  assert.deepStrictEqual(forgejo.runsFromRows([]), []);
  assert.strictEqual(forgejo.runsFromRows(null), null);
});

test('#765 associationFrom: owner and write are trusted classes; read, none and unread are not', () => {
  assert.strictEqual(forgejo.associationFrom('Acme', 'acme', 'read'), 'OWNER');
  assert.strictEqual(forgejo.associationFrom('ada', 'acme', 'owner'), 'OWNER');
  assert.strictEqual(forgejo.associationFrom('ada', 'acme', 'admin'), 'COLLABORATOR');
  assert.strictEqual(forgejo.associationFrom('ada', 'acme', 'write'), 'COLLABORATOR');
  assert.strictEqual(forgejo.associationFrom('ada', 'acme', 'read'), 'NONE');
  assert.strictEqual(forgejo.associationFrom('ada', 'acme', 'none'), 'NONE');
  assert.strictEqual(forgejo.associationFrom('ada', 'acme', undefined), '');
});

test('#765 authorAssociation: the permission read, a 404 is NONE, a failed read is untrusted', () => {
  const f = (status, body) => () => ({ status, body: JSON.stringify(body) });
  const read = (fetch, login) => forgejo.withFetcher(fetch, () => forgejo.create('/r', ENG).authorAssociation(login));
  let asked = null;
  assert.strictEqual(forgejo.withFetcher((u) => { asked = u; return { status: 200, body: '{"permission":"write"}' }; },
    () => forgejo.create('/r', ENG).authorAssociation('ada')), 'COLLABORATOR');
  assert.strictEqual(asked, 'https://forge.example/api/v1/repos/acme/app/collaborators/ada/permission');
  assert.strictEqual(read(f(404, {}), 'drive-by'), 'NONE');
  assert.strictEqual(read(f(500, {}), 'ada'), '');
  assert.strictEqual(read(() => { throw new Error('never asked'); }, 'acme'), 'OWNER'); // the repo owner needs no read
});

test('#765 labelActors: who ADDED the label, from the timeline; removals and other labels do not count; a failed page is null', () => {
  const ev = (type, label, login, body) => ({ type, label: label && { name: label }, user: { login }, body });
  const tl = [ev('label', 'ci-grant', 'ada', '1'), ev('label', 'ci-grant', 'bob', ''), ev('label', 'bug', 'eve', '1'), ev('comment', null, 'eve', 'hi')];
  assert.deepStrictEqual(forgejo.labelAddersFrom(tl, 'ci-grant'), ['ada']);
  assert.strictEqual(forgejo.labelAddersFrom(null, 'ci-grant'), null);
  // #842: as Forgejo serves it — paged, and `null` (not `[]`) past the end.
  const paged = (rows, cap = 50) => (url) => { const slice = pageOf(url, rows, cap); return reply(slice.length ? slice : null); };
  const actors = (f) => forgejo.withFetcher(f, () => forgejo.create('/r', ENG).labelActors(7, 'ci-grant'));
  const urls = [];
  assert.deepStrictEqual(actors((u) => { urls.push(u); return paged(tl)(u); }), ['ada']);
  assert.match(urls[0], /\/repos\/acme\/app\/issues\/7\/timeline\?page=1&limit=50$/);
  assert.strictEqual(urls.length, 2);
  assert.strictEqual(actors(() => ({ status: 502, body: '' })), null);
  assert.strictEqual(actors(() => reply(null)), null, 'a `null` first page is unread, not "nobody added it"');
});

test('#842 labelActors: a later re-add past a short page is read; rows dropped after the cut do not end the list', () => {
  const add = (login) => ({ type: 'label', label: { name: 'ci-grant' }, user: { login }, body: '1' });
  const note = { type: 'comment', user: { login: 'eve' }, body: 'hi' };
  const paged = (rows, cap) => (url) => { const slice = pageOf(url, rows, cap).filter((r) => r.type !== 'hidden'); return reply(slice.length ? slice : null); };
  const actors = (f) => forgejo.withFetcher(f, () => forgejo.create('/r', ENG).labelActors(7, 'ci-grant'));
  // the last adder is who the grant readers judge: here it sits on row 51, at 30 rows a page
  const rows = [add('ada'), ...Array(49).fill(note), add('agent')];
  assert.deepStrictEqual(actors(paged(rows, 30)), ['ada', 'agent']);
  // Forgejo drops some rows after it cuts the page, so a default-size page can come back short too
  assert.deepStrictEqual(actors(paged([add('ada'), { type: 'hidden' }, ...Array(48).fill(note), add('agent')], 50)), ['ada', 'agent']);
  assert.strictEqual(actors((u) => (/[?&]page=2&/.test(u) ? { status: 500, body: '' } : paged(rows, 30)(u))), null);
  assert.deepStrictEqual(actors(paged([add('ada'), ...Array(299).fill(note)], 30)), ['ada'], 'ten full pages are read');
  assert.strictEqual(actors(paged([add('ada'), ...Array(300).fill(note)], 30)), null, 'more than that is unread, never partial');
});



// ---------------------------------------------------------------------------------------------------
// #776 — a later green run of the SAME workflow at the sha clears a failed status; it never creates red.
// ---------------------------------------------------------------------------------------------------
const stUrl = (id, context, status, runN, t = '2026-12-08T10:00:00Z') => ({ ...st(id, context, status, t), target_url: `https://forge.example/acme/app/actions/runs/${runN}/jobs/0` });
const wrun = (index, workflow, event, status, extra = {}) => ({ id: 9000 + index, index_in_repo: index, workflow_id: workflow, event, status, commit_sha: SHA, html_url: `https://forge.example/acme/app/actions/runs/${index}`, ...extra });

/** A fetcher: statuses on /status, `runs` (a list, or a reply object) on /actions/runs; counts the runs reads. */
function runsFetcher(statuses, runs, counter = { runs: 0 }) {
  return (url) => {
    if (/\/actions\/runs\?/.test(url)) {
      counter.runs++;
      if (runs && typeof runs === 'object' && !Array.isArray(runs) && 'status' in runs) return runs;
      return { status: 200, body: JSON.stringify({ total_count: runs.length, workflow_runs: runs }) };
    }
    return pagedFetcher(statuses)(url);
  };
}
const verdictAt = (sts, runs, counter) => forgejo.withFetcher(runsFetcher(sts, runs, counter), () => forgejo.create('/r', ENG).ciVerdict(SHA));
const FAILED = [stUrl(1, 'CI / Build (push)', 'failure', 5), stUrl(2, 'Lint / lint (push)', 'success', 6)];

test('#842 the runs at a sha are read to total_count, not to the first short page', () => {
  const runs = Array.from({ length: 51 }, (_, i) => wrun(100 - i, 'ci-heavy.yml', 'workflow_dispatch', 'success'));
  const served = (cap, rows = runs, total = rows.length) => (url) => reply({ total_count: total, workflow_runs: pageOf(url, rows, cap) });
  const heavy = (f) => forgejo.withFetcher(f, () => forgejo.create('/r', ENG).heavyRunsAt(SHA, 'ci-heavy.yml'));
  const calls = [];
  assert.strictEqual(heavy((u) => { calls.push(u); return served(30)(u); }).length, 51);
  assert.strictEqual(calls.length, 2, 'total_count ends the list: no empty page is asked for');
  // the list runs out below total_count: rows are missing, so it is unread
  assert.strictEqual(heavy(served(30, runs, 60)), null);
  // a reply with no total_count ends on the empty page only
  assert.strictEqual(heavy((u) => reply({ workflow_runs: pageOf(u, runs, 30) })).length, 51);
  assert.strictEqual(heavy((u) => (/[?&]page=2&/.test(u) ? { status: 500, body: '' } : served(30)(u))), null);
});

test('#776 a green workflow_dispatch run of the same workflow clears the failed push status', () => {
  const v = verdictAt(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(6, 'lint.yml', 'push', 'success'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success')]);
  assert.deepStrictEqual([v.status, v.conclusion], ['completed', 'success']);
  assert.strictEqual(v.notGreen, undefined);
  assert.deepStrictEqual(v.cleared.map((c) => [c.name, c.runId, c.event, c.was]), [['CI / Build (push)', 9007, 'workflow_dispatch', 'failure']]);
});

test('#776 a green push re-run of the same workflow clears it too', () => {
  const v = verdictAt(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(8, 'ci.yml', 'push', 'success')]);
  assert.strictEqual(v.conclusion, 'success');
});

test('#776 a green run of a DIFFERENT workflow does not clear the red', () => {
  const v = verdictAt(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(6, 'lint.yml', 'push', 'success'), wrun(7, 'other.yml', 'workflow_dispatch', 'success')]);
  assert.notStrictEqual(v.conclusion, 'success');
  assert.deepStrictEqual(v.notGreen.map((x) => x.name), ['CI / Build (push)']);
  assert.strictEqual(v.cleared, undefined);
});

test('#776 a failed, an unreadable or a malformed runs read leaves the status verdict (fail closed)', () => {
  for (const reply of [{ status: 500, body: '' }, { status: 404, body: '{}' }, { status: 0, body: '' }, { status: 200, body: 'not json' }, { status: 200, body: '{"total_count":1}' }, { status: 200, body: '[]' }]) {
    const v = verdictAt(FAILED, reply);
    assert.strictEqual(v.conclusion, 'failure', JSON.stringify(reply));
    assert.deepStrictEqual(v.notGreen.map((x) => x.name), ['CI / Build (push)']);
  }
});

test('#776 the newest run of the workflow decides: a later red or still-running run keeps it red; an older green does not clear', () => {
  assert.strictEqual(verdictAt(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success'), wrun(9, 'ci.yml', 'workflow_dispatch', 'failure')]).conclusion, 'failure');
  assert.notStrictEqual(verdictAt(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success'), wrun(9, 'ci.yml', 'workflow_dispatch', 'running')]).conclusion, 'success');
  // the green run is OLDER than the failed one the status names: nothing supersedes it
  assert.strictEqual(verdictAt([stUrl(1, 'CI / Build (push)', 'failure', 7)], [wrun(4, 'ci.yml', 'push', 'success'), wrun(7, 'ci.yml', 'push', 'failure')]).conclusion, 'failure');
});

test('#776 it only clears: a pending status is never cleared, a green sha stays green with no runs read, an unresolvable run stays red', () => {
  const pend = verdictAt([stUrl(1, 'CI / Build (push)', 'pending', 5)], [wrun(5, 'ci.yml', 'push', 'running'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success')]);
  assert.strictEqual(pend.status, 'in_progress');
  const counter = { runs: 0 };
  assert.strictEqual(verdictAt([stUrl(1, 'CI / Build (push)', 'success', 5)], [wrun(7, 'ci.yml', 'workflow_dispatch', 'failure')], counter).conclusion, 'success');
  assert.strictEqual(counter.runs, 0, 'no failed status, no runs read');
  // the status names run 5, the runs list has no run 5; and a status with no run url at all
  assert.strictEqual(verdictAt(FAILED, [wrun(7, 'ci.yml', 'workflow_dispatch', 'success')]).conclusion, 'failure');
  assert.strictEqual(verdictAt([st(1, 'CI / Build (push)', 'failure')], [wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success')]).conclusion, 'failure');
});

test('#776 the runs read is for this sha, paged, and a run of another commit does not count', () => {
  const calls = [];
  const f = (url) => { calls.push(url); return runsFetcher(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success', { commit_sha: 'f'.repeat(40) })])(url); };
  const v = forgejo.withFetcher(f, () => forgejo.create('/r', ENG).ciVerdict(SHA));
  assert.strictEqual(v.conclusion, 'failure', 'a green run of another commit never clears this one');
  assert.ok(calls.some((u) => u.includes(`/actions/runs?head_sha=${SHA}&`)), calls.join('\n'));
  // more runs than the page cap is an unread, never a partial list
  const many = Array.from({ length: forgejo.PAGE_LIMIT }, (_, i) => wrun(100 + i, 'x.yml', 'push', 'success'));
  const capped = (url) => (/\/actions\/runs\?/.test(url) ? { status: 200, body: JSON.stringify({ total_count: 99999, workflow_runs: many }) } : pagedFetcher(FAILED)(url));
  assert.strictEqual(forgejo.withFetcher(capped, () => forgejo.create('/r', ENG).ciVerdict(SHA)).conclusion, 'failure');
});

test('#776 ciRunsAt (release cut\'s rows) clears only on a verifying event: a dispatch does not, a push re-run does', () => {
  const rowsWith = (runs) => forgejo.withFetcher(runsFetcher(FAILED, runs), () => forgejo.create('/r', ENG).ciRunsAt(SHA));
  const ci = (rows) => rows.find((r) => r.workflowName === 'CI / Build (push)');
  assert.strictEqual(ci(rowsWith([wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success')])).conclusion, 'failure');
  const cleared = ci(rowsWith([wrun(5, 'ci.yml', 'push', 'failure'), wrun(8, 'ci.yml', 'push', 'success')]));
  assert.deepStrictEqual([cleared.conclusion, cleared.event, cleared.clearedBy.event], ['success', 'push', 'push']);
  assert.strictEqual(forgejo.withFetcher(runsFetcher(FAILED, { status: 500, body: '' }), () => forgejo.create('/r', ENG).ciRunsAt(SHA)).length, 2);
});

test('#776 foldRunsIntoRows is pure: unchanged rows come back as the same array, and nothing it is given is mutated', () => {
  const rows = [forgejo.statusRow(SHA, stUrl(1, 'CI / Build (push)', 'failure', 5))];
  const frozen = JSON.stringify(rows);
  assert.strictEqual(forgejo.foldRunsIntoRows(rows, null), rows);
  assert.strictEqual(forgejo.foldRunsIntoRows(rows, []), rows);
  const out = forgejo.foldRunsIntoRows(rows, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'workflow_dispatch', 'success')], { sha: SHA });
  assert.strictEqual(out[0].conclusion, 'success');
  assert.strictEqual(JSON.stringify(rows), frozen);
  assert.strictEqual(forgejo.runNumberFromUrl('https://f/o/r/actions/runs/13/jobs/2'), 13);
  assert.strictEqual(forgejo.runNumberFromUrl('https://f/o/r/actions/runs/13'), 13);
  assert.strictEqual(forgejo.runNumberFromUrl('https://ci.example/build/42'), null);
});

// ---------------------------------------------------------------------------------------------------
// #781 — the ship trunk-CI row on a forge: ship-ignore-workflows / ship-gate-workflows by workflow name,
// and a failed tag-push run is not the branch's verdict.
// ---------------------------------------------------------------------------------------------------
const verifyRunsLib = require('./verify-runs');
const POLICY_IGNORE = verifyRunsLib.parsePolicy({ 'ship-ignore-workflows': ['Release (Forgejo)'] });
const MIXED = [
  stUrl(1, 'CI / Build (push)', 'success', 5),
  stUrl(2, 'Release (Forgejo) / Build and attach the installable bundles (push)', 'failure', 7),
];
const verdictWith = (sts, runs, policy) => forgejo.withFetcher(runsFetcher(sts, runs), () => forgejo.create('/r', ENG).ciVerdict(SHA, { policy }));

test('#781 a failing context of an ignored workflow is set aside by name and the sha reads green', () => {
  const runs = [wrun(5, 'ci.yml', 'push', 'success', { prettyref: 'main' }), wrun(7, 'release.yml', 'push', 'failure', { prettyref: 'v1.2.3' })];
  const v = verdictWith(MIXED, runs, POLICY_IGNORE);
  assert.strictEqual(v.status, 'completed');
  assert.strictEqual(v.conclusion, 'success');
  assert.strictEqual(v.notGreen, undefined);
  assert.strictEqual(v.setAside.length, 1);
  assert.match(v.setAside[0].workflowName, /^Release \(Forgejo\) \//);
  assert.strictEqual(v.setAside[0].why, 'ship-ignore-workflows');
  // without a policy (every other caller) nothing changes: the same sha is red
  assert.strictEqual(verdictWith(MIXED, runs, null).conclusion, 'failure');
});

test('#781 ship-gate-workflows, when declared, sets aside every workflow outside it', () => {
  const gate = verifyRunsLib.parsePolicy({ 'ship-gate-workflows': ['CI'] });
  const v = verdictWith(MIXED, [wrun(5, 'ci.yml', 'push', 'success'), wrun(7, 'release.yml', 'push', 'failure')], gate);
  assert.strictEqual(v.conclusion, 'success');
  assert.strictEqual(v.setAside[0].why, 'not in ship-gate-workflows');
  // a failure INSIDE the gate list still reads red
  const red = verdictWith([stUrl(1, 'CI / Build (push)', 'failure', 5)], [wrun(5, 'ci.yml', 'push', 'failure')], gate);
  assert.strictEqual(red.conclusion, 'failure');
});

test('#781 a failed tag-push run of a non-ignored workflow is set aside as not-trunk, and named', () => {
  const none = verifyRunsLib.parsePolicy({});
  const runs = [wrun(5, 'ci.yml', 'push', 'success', { prettyref: 'main' }), wrun(7, 'release.yml', 'push', 'failure', { ref: 'refs/tags/v1.2.3', prettyref: 'v1.2.3' })];
  const v = verdictWith(MIXED, runs, none);
  assert.strictEqual(v.conclusion, 'success');
  assert.match(v.setAside[0].why, /^tag-push run of v1\.2\.3/);
});

test('#781 a branch-push failure stays red; an unreadable ref stays red and is flagged; a tag run beside a branch run of the same workflow stays counted', () => {
  const none = verifyRunsLib.parsePolicy({});
  const branchRed = verdictWith(MIXED, [wrun(5, 'ci.yml', 'push', 'success'), wrun(7, 'release.yml', 'push', 'failure', { ref: 'refs/heads/main' })], none);
  assert.strictEqual(branchRed.conclusion, 'failure');
  assert.strictEqual(branchRed.setAside, undefined);
  const unknown = verdictWith(MIXED, [wrun(5, 'ci.yml', 'push', 'success'), wrun(7, 'release.yml', 'push', 'failure')], none);
  assert.strictEqual(unknown.conclusion, 'failure');
  assert.strictEqual(unknown.notGreen[0].refUnread, true);
  const both = verdictWith(MIXED, [wrun(5, 'ci.yml', 'push', 'success'), wrun(7, 'release.yml', 'push', 'failure', { ref: 'refs/tags/v1' }), wrun(6, 'release.yml', 'push', 'success', { ref: 'refs/heads/main' })], none);
  assert.strictEqual(both.conclusion, 'failure'); // the status may be the tag run's overwrite of a branch run: unknowable, so red
});

test('#781 setAsideForTrunk is pure and reads the workflow name off the context (a job name holding a slash does not matter)', () => {
  const rows = [forgejo.statusRow(SHA, { context: 'Deploy / a / b (push)', status: 'failure' }), forgejo.statusRow(SHA, { context: 'CI / t (push)', status: 'success' })];
  const copy = JSON.stringify(rows);
  const r = forgejo.setAsideForTrunk(rows, null, { policy: { gate: null, ignore: ['Deploy'] }, sha: SHA });
  assert.deepStrictEqual(r.counted.map((x) => x.workflowName), ['CI / t (push)']);
  assert.strictEqual(r.setAside.length, 1);
  assert.strictEqual(JSON.stringify(rows), copy);
});

// ---- #783: the heavy lane's runs on a forge ----------------------------------------------------------

const HSHA = 'c'.repeat(40);
const hrun = (index, workflow, event, status, extra = {}) => ({ id: 9000 + index, index_in_repo: index, workflow_id: workflow, event, status, commit_sha: HSHA, html_url: `https://forge.example/acme/app/actions/runs/${index}`, created: '2026-12-08T05:00:00Z', ...extra });

test('#783 heavyRowsFromRuns: one workflow file, GitHub run-row shape, finished vs in flight', () => {
  const rows = forgejo.heavyRowsFromRuns([
    hrun(1, 'ci-heavy.yml', 'workflow_dispatch', 'success'),
    hrun(2, 'ci-heavy.yml', 'schedule', 'running'),
    hrun(3, 'ci.yml', 'push', 'failure'),
    hrun(4, '.forgejo/workflows/ci-heavy.yml@refs/heads/main', 'workflow_dispatch', 'failure'),
    hrun(5, 'ci-heavy.yml', 'workflow_dispatch', 'success', { commit_sha: 'd'.repeat(40) }),
  ], 'ci-heavy.yml', { sha: HSHA });
  assert.deepStrictEqual(rows.map((r) => [r.databaseId, r.status, r.conclusion, r.event]), [
    [1, 'completed', 'success', 'workflow_dispatch'],
    [2, 'in_progress', '', 'schedule'],
    [4, 'completed', 'failure', 'workflow_dispatch'],
  ]);
  assert.strictEqual(rows[0].url, 'https://forge.example/acme/app/actions/runs/1');
  assert.strictEqual(rows[0].createdAt, '2026-12-08T05:00:00Z');
});

test('#783 heavyRowsFromRuns: an unreadable list is null (never "no heavy run"); no run of the file is an empty list', () => {
  assert.strictEqual(forgejo.heavyRowsFromRuns(null, 'ci-heavy.yml'), null);
  assert.deepStrictEqual(forgejo.heavyRowsFromRuns([hrun(1, 'ci.yml', 'push', 'success')], 'ci-heavy.yml'), []);
});

// ---- #818: a Forgejo nightly's real trigger is `trigger_event`, not `event` -------------------------

const ip = require('./integration-profile');

test('#818 runTrigger: trigger_event wins when the forge gives one, else event; neither is null', () => {
  assert.strictEqual(forgejo.runTrigger({ event: 'push', trigger_event: 'schedule' }), 'schedule');
  assert.strictEqual(forgejo.runTrigger({ event: 'push' }), 'push');
  assert.strictEqual(forgejo.runTrigger({ event: 'workflow_dispatch' }), 'workflow_dispatch');
  assert.strictEqual(forgejo.runTrigger({ event: 'schedule' }), 'schedule');
  assert.strictEqual(forgejo.runTrigger({ event: 'push', trigger_event: '' }), 'push', 'an empty trigger_event falls back to event');
  assert.strictEqual(forgejo.runTrigger({ event: 'push', trigger_event: null }), 'push');
  assert.strictEqual(forgejo.runTrigger({}), null);
  assert.strictEqual(forgejo.runTrigger(null), null);
});

test('#818 heavyRowsFromRuns reports the real trigger: a nightly reads schedule; push and dispatch read as before', () => {
  const rows = forgejo.heavyRowsFromRuns([
    hrun(1, 'ci-heavy.yml', 'push', 'success', { trigger_event: 'schedule' }), // a Forgejo nightly
    hrun(2, 'ci-heavy.yml', 'push', 'success'),
    hrun(3, 'ci-heavy.yml', 'workflow_dispatch', 'success'),
  ], 'ci-heavy.yml', { sha: HSHA });
  assert.deepStrictEqual(rows.map((r) => [r.event, r.conclusion]), [
    ['schedule', 'success'], ['push', 'success'], ['workflow_dispatch', 'success'],
  ]);
});

test('#818 a nightly does not vouch for a release: withoutScheduledRows drops it and the gate asks for a dispatch', () => {
  const rows = forgejo.heavyRowsFromRuns([hrun(1, 'ci-heavy.yml', 'push', 'success', { trigger_event: 'schedule' })], 'ci-heavy.yml', { sha: HSHA });
  const kept = ip.withoutScheduledRows(rows);
  assert.deepStrictEqual(kept, [], 'the nightly row is dropped');
  const verdict = ip.heavyVerdict(kept);
  assert.strictEqual(verdict.state, 'none');
  const gate = ip.landingGate({ profile: 'gated', heavyPresent: true, verdict, file: 'ci-heavy.yml', at: `main@${HSHA}` });
  assert.strictEqual(gate.action, 'dispatch');
  assert.match(gate.detail, /no heavy run at/);
  // a dispatched run at the sha still vouches (the gate passes), exactly as before
  const dispatched = ip.withoutScheduledRows(forgejo.heavyRowsFromRuns([hrun(2, 'ci-heavy.yml', 'workflow_dispatch', 'success')], 'ci-heavy.yml', { sha: HSHA }));
  assert.strictEqual(ip.heavyVerdict(dispatched).state, 'green');
  assert.strictEqual(ip.landingGate({ profile: 'gated', heavyPresent: true, verdict: ip.heavyVerdict(dispatched), file: 'ci-heavy.yml', at: `main@${HSHA}` }).action, 'pass');
});

test('#818 foldRunsIntoRows: a nightly of the same workflow does not clear a failed row when the allow-list is the verifying set', () => {
  const rows = [forgejo.statusRow(SHA, stUrl(1, 'CI / Build (push)', 'failure', 5))];
  // ciRunsAt passes events = VERIFY; the nightly's real trigger (schedule) is not verifying, so it cannot clear
  const nightly = wrun(7, 'ci.yml', 'push', 'success', { trigger_event: 'schedule' });
  const stayed = forgejo.foldRunsIntoRows(rows, [wrun(5, 'ci.yml', 'push', 'failure'), nightly], { sha: SHA, events: ['push', 'pull_request'] });
  assert.strictEqual(stayed[0].conclusion, 'failure');
  // a real push re-run still clears, as before
  const cleared = forgejo.foldRunsIntoRows(rows, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(8, 'ci.yml', 'push', 'success')], { sha: SHA, events: ['push', 'pull_request'] });
  assert.strictEqual(cleared[0].conclusion, 'success');
  assert.strictEqual(cleared[0].clearedBy.event, 'push');
  // with no allow-list a nightly may still clear, and clearedBy names its real trigger
  const nightlyClear = forgejo.foldRunsIntoRows(rows, [wrun(5, 'ci.yml', 'push', 'failure'), nightly], { sha: SHA, events: null });
  assert.strictEqual(nightlyClear[0].conclusion, 'success');
  assert.strictEqual(nightlyClear[0].clearedBy.event, 'schedule');
});

test('#818 ciRunsAt (release cut rows) does not clear on a nightly — its real event is schedule', () => {
  const v = forgejo.withFetcher(runsFetcher(FAILED, [wrun(5, 'ci.yml', 'push', 'failure'), wrun(7, 'ci.yml', 'push', 'success', { trigger_event: 'schedule' })]),
    () => forgejo.create('/r', ENG).ciRunsAt(SHA));
  assert.strictEqual(v.find((r) => r.workflowName === 'CI / Build (push)').conclusion, 'failure');
});

// ---- #821: a Forgejo nightly's status is labelled (push); the runs list gives its real trigger -------

const rc = require('./release-cut');
const rowsAt = (sts, runs) => forgejo.withFetcher(runsFetcher(sts, runs), () => forgejo.create('/r', ENG).ciRunsAt(SHA));
const cutRead = (rows) => rc.verifyingRunsForCut(rows, { gate: null, ignore: [] });

test('#821 a red nightly status labelled (push) is set aside by the release cut / finalize readers', () => {
  // A green push CI, and a red heavy row whose context says (push) but whose run was scheduled.
  const sts = [stUrl(1, 'CI / Build (push)', 'success', 5), stUrl(2, 'CI heavy / e2e (push)', 'failure', 7)];
  const runs = [wrun(5, 'ci.yml', 'push', 'success'), wrun(7, 'ci-heavy.yml', 'push', 'failure', { trigger_event: 'schedule' })];
  const rows = rowsAt(sts, runs);
  assert.strictEqual(rows.find((r) => r.workflowName === 'CI heavy / e2e (push)').event, 'schedule',
    'the run\'s real trigger replaces the context label');
  const read = cutRead(rows);
  assert.deepStrictEqual(read.rows.map((r) => r.workflowName), ['CI / Build (push)']);
  assert.deepStrictEqual(read.setAside.map((r) => [r.workflowName, r.setAsideWhy]), [['CI heavy / e2e (push)', 'event: schedule']]);
  assert.strictEqual(rc.fullSuiteVerdict(read.rows, `main@${SHA}`).ok, true, 'the nightly no longer vetoes the head');
});

test('#821 a red status from a real push still makes the head not green', () => {
  const sts = [stUrl(1, 'CI / Build (push)', 'success', 5), stUrl(2, 'CI heavy / e2e (push)', 'failure', 7)];
  const runs = [wrun(5, 'ci.yml', 'push', 'success'), wrun(7, 'ci-heavy.yml', 'push', 'failure')]; // no trigger_event: a real push
  const rows = rowsAt(sts, runs);
  assert.strictEqual(rows.find((r) => r.workflowName === 'CI heavy / e2e (push)').event, 'push');
  const read = cutRead(rows);
  assert.deepStrictEqual(read.rows.map((r) => r.workflowName), ['CI / Build (push)', 'CI heavy / e2e (push)']);
  assert.strictEqual(read.setAside.length, 0);
  assert.strictEqual(rc.fullSuiteVerdict(read.rows, `main@${SHA}`).ok, false);
});

test('#821 an unreadable runs list leaves the rows as they are today', () => {
  const sts = [stUrl(2, 'CI heavy / e2e (push)', 'failure', 7)];
  const rows = forgejo.withFetcher(runsFetcher(sts, { status: 500, body: '' }), () => forgejo.create('/r', ENG).ciRunsAt(SHA));
  assert.strictEqual(rows[0].event, 'push', 'no runs read: the context label stands');
  const read = cutRead(rows);
  assert.strictEqual(read.rows.length, 1);
  assert.strictEqual(rc.fullSuiteVerdict(read.rows, `main@${SHA}`).ok, false, 'a red row with no runs read still vetoes');
});

test('#821 a workflow on both push and schedule: the nightly status replaces the push one, is set aside, and does not veto', () => {
  // Forgejo keeps one status per context; a workflow on both push and schedule posts the same
  // `CI heavy / e2e (push)` context, and the nightly's newer status supersedes the push run's.
  const sts = [stUrl(1, 'CI / Build (push)', 'success', 5), stUrl(2, 'CI heavy / e2e (push)', 'failure', 7)];
  const runs = [wrun(5, 'ci.yml', 'push', 'success'), wrun(6, 'ci-heavy.yml', 'push', 'success'), wrun(7, 'ci-heavy.yml', 'push', 'failure', { trigger_event: 'schedule' })];
  const rows = rowsAt(sts, runs);
  const read = cutRead(rows);
  assert.deepStrictEqual(read.rows.map((r) => r.workflowName), ['CI / Build (push)'], 'no row is left for the overwritten workflow');
  assert.deepStrictEqual(read.setAside.map((r) => r.workflowName), ['CI heavy / e2e (push)']);
  assert.strictEqual(rc.fullSuiteVerdict(read.rows, `main@${SHA}`).ok, true, 'the nightly does not veto the head');
});

// #826: the shape Forgejo 15 sends for a commit with no status (`GetCombinedCommitStatusByRef` answers
// an empty CombinedStatus), read from its source — a live server was not queried.
const NO_STATUS = { state: '', sha: '', total_count: 0, statuses: null, repository: null, commit_url: '', url: '' };

test('#826 ciVerdict: `statuses: null` with total_count 0 is `none`, not an unread commit', () => {
  const at = (body, m) => forgejo.withFetcher(() => ({ status: 200, body: JSON.stringify(body) }), () => forgejo.create('/r', ENG)[m](SHA));
  assert.strictEqual(at(NO_STATUS, 'ciVerdict').status, 'none');
  assert.strictEqual(at({ ...NO_STATUS, total_count: 3 }, 'ciVerdict'), null, 'a missing list with statuses counted stays unread');
});

test('#826 statusCountAt: 0 only for a readable, empty answer; anything unread is null', () => {
  const at = (reply) => forgejo.withFetcher(() => reply, () => forgejo.create('/r', ENG).statusCountAt(SHA));
  const json = (body) => ({ status: 200, body: JSON.stringify(body) });
  assert.strictEqual(at(json(NO_STATUS)), 0);
  assert.strictEqual(at(json({ total_count: 0, statuses: [] })), 0);
  assert.strictEqual(at(json({ total_count: 1, statuses: [st(1, 'c', 'success')] })), 1);
  for (const reply of [{ status: 404, body: '{}' }, { status: 0, body: '' }, { status: 200, body: 'x' }, json({}), json({ total_count: 2, statuses: null }), json({ total_count: 2, statuses: [] })]) {
    assert.strictEqual(at(reply), null, reply.body);
  }
});

// #872: round-trip proof reads runner task rows, not commit statuses alone. Fixture shapes are the
// Forgejo 15.0.6 replies measured live on #861 (2026-12-31); the task list key is `workflow_runs`.
test('#872 roundtripLegFromContext finds the marker past a workflow name holding a slash', () => {
  assert.strictEqual(forgejo.roundtripLegFromContext('CI / unit / Migration round-trip (mysql) (push)', 'Migration round-trip'), 'Migration round-trip (mysql)');
  assert.strictEqual(forgejo.roundtripLegFromContext('CI / Build (push)', 'Migration round-trip'), null);
});

test('#872 roundtripJobGuard refuses a reusable-call job, not a step using an action', () => {
  const text = [
    'name: CI', 'jobs:',
    '  matrix:', '    name: Migration round-trip (${{ matrix.engine }})', '    runs-on: x', '    steps:', '      - uses: actions/checkout@v4',
    '  call:', '    name: Migration round-trip (called)', '    uses: ./.github/workflows/x.yml',
  ].join('\n');
  assert.deepStrictEqual(forgejo.roundtripJobGuard(text, 'Migration round-trip (mysql)', 'Migration round-trip'), { found: true, uses: false });
  assert.deepStrictEqual(forgejo.roundtripJobGuard(text, 'Migration round-trip (called)', 'Migration round-trip'), { found: true, uses: true });
  assert.deepStrictEqual(forgejo.roundtripJobGuard(text, 'Migration round-trip other', 'Migration round-trip'), { found: false, uses: false });
});

test('#872 roundtripRunsAt: a runner success proves a leg; a skipped status, no-run status, reuse and cap refuse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-roundtrip-'));
  try {
    const git = (...a) => cp.execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'core.hooksPath', path.join(dir, '.nohooks')); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'a');
    fs.mkdirSync(path.join(dir, '.forgejo/workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.forgejo/workflows/ci.yml'), 'jobs:\n  m:\n    name: Migration round-trip (${{ matrix.engine }})\n    runs-on: x\n    steps:\n      - run: true\n  r:\n    name: Migration round-trip (reuse)\n    uses: ./.github/workflows/x.yml\n');
    git('add', '-A'); git('commit', '-qm', 'x');
    const sha = git('rev-parse', 'HEAD');
    const api = 'https://forge.example/api/v1/repos/acme/app';
    const run = { id: 9007, index_in_repo: 7, workflow_id: '.forgejo/workflows/ci.yml@refs/heads/main', workflow_name: 'CI', status: 'success', created: '2026-12-01T10:00:00Z' };
    const status = (context, state, description = '', target = `${api.replace('/api/v1/repos/acme/app', '')}/acme/app/actions/runs/7`) => ({ context, status: state, description, target_url: target });
    const task = (name, state = 'success') => ({ name, status: state, head_sha: sha, run_number: 7, created_at: '2026-12-01T10:01:00Z' });
    const read = ({ runRow = run, statuses = [], tasks = [], taskReply = null, statusReply = null } = {}) => forgejo.withFetcher((url) => {
      const ok = (body) => ({ status: 200, body: JSON.stringify(body) });
      if (url.startsWith(`${api}/actions/runs?`)) return ok({ total_count: 1, workflow_runs: [runRow] });
      if (url.includes('/status?')) return statusReply ? statusReply(url) : ok(url.includes('page=1&') ? { total_count: statuses.length, statuses } : { total_count: 0, statuses: [] });
      if (url.includes('/actions/tasks?')) {
        if (taskReply) return taskReply(url);
        if (url.includes('page=2&')) return ok({ total_count: 0, workflow_runs: [] });
        return ok({ total_count: tasks.length, workflow_runs: tasks });
      }
      return { status: 404, body: '{}' };
    }, () => forgejo.create(dir, { engine: 'forgejo', host: 'forge.example', owner: 'acme', repo: 'app', api: api.replace('/repos/acme/app', ''), tokenEnv: 'FORGEJO_TOKEN' }).roundtripRunsAt(sha));

    const proven = read({ statuses: [status('CI / Migration round-trip (mysql) (push)', 'success')], tasks: [task('Migration round-trip (mysql)')] });
    assert.strictEqual(proven[0].jobs[0].ran, true);
    assert.strictEqual(proven[0].jobs[0].conclusion, 'success');

    const skipped = read({ statuses: [status('CI / Migration round-trip (mysql) (push)', 'success', 'Has been skipped')], tasks: [task('Migration round-trip (mysql)', 'skipped')] });
    assert.strictEqual(skipped[0].jobs[0].ran, undefined);
    assert.strictEqual(skipped[0].jobs[0].conclusion, 'skipped');

    const noRun = read({ statuses: [status('CI / Migration round-trip (mysql) (push)', 'success', '', 'https://forge.example/acme/app/actions/runs/999')], tasks: [task('Migration round-trip (mysql)')] });
    assert.deepStrictEqual(noRun[0].jobs, []);

    const reuse = read({ statuses: [status('CI / Migration round-trip (reuse) (push)', 'success')], tasks: [task('Migration round-trip (reuse)')] });
    assert.strictEqual(reuse[0].jobs[0].conclusion, 'unproven');

    assert.strictEqual(read({ statuses: [status('CI / Migration round-trip (mysql) (push)', 'success')], tasks: [task('Migration round-trip (mysql)')], taskReply: () => ({ status: 200, body: JSON.stringify({ total_count: 50, workflow_runs: Array.from({ length: 50 }, (_, i) => ({ ...task('Migration round-trip (mysql)'), created_at: `2026-12-01T10:${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z` })) }) }) }), null);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
});

test('#872 roundtripRunsAt refusal matrix: vetoes, pending, status-less failures, newest-task order, ties, unreadable replies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-roundtrip-matrix-'));
  try {
    const git = (...a) => cp.execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'core.hooksPath', path.join(dir, '.nohooks')); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'a');
    fs.mkdirSync(path.join(dir, '.forgejo/workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.forgejo/workflows/ci.yml'), 'jobs:\n  m:\n    name: Migration round-trip (${{ matrix.engine }})\n    runs-on: x\n    steps:\n      - run: true\n');
    git('add', '-A'); git('commit', '-qm', 'x');
    const sha = git('rev-parse', 'HEAD');
    const api = 'https://forge.example/api/v1/repos/acme/app';
    const mkRun = (id, index, status = 'success', created = '2026-12-01T10:00:00Z') => ({ id, index_in_repo: index, workflow_id: '.forgejo/workflows/ci.yml@refs/heads/main', workflow_name: 'CI', status, created });
    const run7 = mkRun(9007, 7);
    const status = (context, state, description = '', target = 'https://forge.example/acme/app/actions/runs/7') => ({ context, status: state, description, target_url: target });
    const task = (state = 'success', created = '2026-12-01T10:01:00Z') => ({ name: 'Migration round-trip (mysql)', status: state, head_sha: sha, run_number: 7, created_at: created });
    const read = ({ runs = [run7], statuses = [], tasks = [], statusReply = null, taskReply = null } = {}) => forgejo.withFetcher((url) => {
      const ok = (body) => ({ status: 200, body: JSON.stringify(body) });
      if (url.startsWith(`${api}/actions/runs?`)) return ok({ total_count: runs.length, workflow_runs: runs });
      if (url.includes('/status?')) return statusReply ? statusReply(url) : ok(url.includes('page=1&') ? { total_count: statuses.length, statuses } : { total_count: 0, statuses: [] });
      if (url.includes('/actions/tasks?')) {
        if (taskReply) return taskReply(url);
        if (url.includes('page=2&')) return ok({ total_count: 0, workflow_runs: [] });
        return ok({ total_count: tasks.length, workflow_runs: tasks });
      }
      return { status: 404, body: '{}' };
    }, () => forgejo.create(dir, { engine: 'forgejo', host: 'forge.example', owner: 'acme', repo: 'app', api: api.replace('/repos/acme/app', ''), tokenEnv: 'FORGEJO_TOKEN' }).roundtripRunsAt(sha));

    const green = status('CI / Migration round-trip (mysql) (push)', 'success');

    // red status at run 7 is not cleared by a later green run that has no migration job
    const red = read({ runs: [mkRun(9008, 8, 'success', '2026-12-01T10:10:00Z'), run7], statuses: [status('CI / Migration round-trip (mysql) (push)', 'failure')], tasks: [task()] });
    assert.strictEqual(red.find((r) => r.databaseId === 7).jobs[0].conclusion, 'failure');
    assert.strictEqual(red.find((r) => r.databaseId === 8).jobs.length, 0);

    // pending status beside a runner success does not prove the leg
    const pending = read({ statuses: [green, status('CI / Migration round-trip (mysql) (push)', 'pending')], tasks: [task()] });
    assert.notStrictEqual(pending[0].jobs[0].ran, true);
    assert.notStrictEqual(pending[0].jobs[0].conclusion, 'success');

    // status-less concluded failure: a task alone defines no leg, so no job is proven
    const failedRun = read({ runs: [mkRun(9007, 7, 'failure')], statuses: [], tasks: [task('success', '2026-12-01T10:01:00Z'), task('success', '2026-12-01T10:00:00Z')] });
    assert.ok(failedRun.every((r) => r.jobs.length === 0), 'no status means no leg is defined, so the run has no migration job');

    // newer failed task beats an older success
    const newerFail = read({ statuses: [green], tasks: [task('failure', '2026-12-01T10:02:00Z'), task('success', '2026-12-01T10:01:00Z')] });
    assert.notStrictEqual(newerFail[0].jobs[0].ran, true);
    assert.notStrictEqual(newerFail[0].jobs[0].conclusion, 'success');

    // equal timestamps: the earlier API row is the newer task
    const tieFail = read({ statuses: [green], tasks: [task('failure', '2026-12-01T10:01:00Z'), task('success', '2026-12-01T10:01:00Z')] });
    assert.notStrictEqual(tieFail[0].jobs[0].ran, true);
    const tieOk = read({ statuses: [green], tasks: [task('success', '2026-12-01T10:01:00Z'), task('failure', '2026-12-01T10:01:00Z')] });
    assert.strictEqual(tieOk[0].jobs[0].ran, true);
    assert.strictEqual(tieOk[0].jobs[0].conclusion, 'success');

    // unfinished run is unread, not a pass
    assert.strictEqual(read({ runs: [mkRun(9007, 7, 'running')], statuses: [green], tasks: [task()] }), null);

    // unreadable statuses / tasks replies are unread, never swallowed as empty
    assert.strictEqual(read({ statuses: [green], tasks: [task()], statusReply: () => ({ status: 500, body: 'boom' }) }), null);
    assert.strictEqual(read({ statuses: [green], tasks: [task()], taskReply: () => ({ status: 404, body: '{}' }) }), null);
    // a 200 reply with no recognised list key is unread too (fail closed)
    assert.strictEqual(read({ statuses: [green], tasks: [task()], taskReply: () => ({ status: 200, body: JSON.stringify({ total_count: 1, tasks: [task()] }) }) }), null);
    assert.strictEqual(read({ statuses: [green], tasks: [task()], taskReply: () => ({ status: 200, body: JSON.stringify({ total_count: 1 }) }) }), null);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
});


const proofEdgeRepo = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-roundtrip-edges-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  const git = (...a) => cp.execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'core.hooksPath', path.join(dir, '.nohooks')); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'a');
  fs.mkdirSync(path.join(dir, '.forgejo/workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.forgejo/workflows/ci.yml'), [
    'jobs:', '  m:', '    name: Migration round-trip (mysql)', '    runs-on: x',
    '    steps:', '      - run: true', '',
  ].join('\n'));
  git('add', '-A'); git('commit', '-qm', 'x');
  return { dir, sha: git('rev-parse', 'HEAD') };
};

const proofEdgeRead = (dir, sha, { runs = [], statuses = [], tasks = [], runsReply = null } = {}) => {
  const api = 'https://forge.example/api/v1/repos/acme/app';
  return forgejo.withFetcher((url) => {
    const ok = (body) => ({ status: 200, body: JSON.stringify(body) });
    if (url.startsWith(`${api}/actions/runs?`)) return runsReply ? runsReply(url) : ok({ total_count: runs.length, workflow_runs: runs });
    if (url.includes('/status?')) return ok(url.includes('page=1&') ? { total_count: statuses.length, statuses } : { total_count: 0, statuses: [] });
    if (url.includes('/actions/tasks?')) return ok(url.includes('page=2&') ? { total_count: 0, workflow_runs: [] } : { total_count: tasks.length, workflow_runs: tasks });
    return { status: 404, body: '{}' };
  }, () => forgejo.create(dir, { engine: 'forgejo', host: 'forge.example', owner: 'acme', repo: 'app', api: 'https://forge.example/api/v1', tokenEnv: 'FORGEJO_TOKEN' }).roundtripRunsAt(sha));
};

const edgeRun = (sha, index, status, created = '2026-12-01T10:00:00Z') => ({
  id: 9000 + index, index_in_repo: index, workflow_id: '.forgejo/workflows/ci.yml@refs/heads/main',
  head_sha: sha, workflow_name: 'CI', status, created,
});
const edgeStatus = (state = 'success', description = '', { run = 7, leg = 'mysql' } = {}) => ({
  context: `CI / Migration round-trip (${leg}) (push)`, status: state, description,
  target_url: `https://forge.example/acme/app/actions/runs/${run}`,
});
const edgeTask = (sha, { state = 'success', run = 7, name = 'Migration round-trip (mysql)', created = '2026-12-01T10:01:00Z', head = sha } = {}) => ({
  name, status: state, head_sha: head, run_number: run, created_at: created,
});

test('#872 proof edge: a clean success status with no task is not proof, and neither is success "Has been skipped" with no task', (t) => {
  const fx = proofEdgeRepo(t);
  const clean = proofEdgeRead(fx.dir, fx.sha, { runs: [edgeRun(fx.sha, 7, 'failure')], statuses: [edgeStatus('success')], tasks: [] });
  assert.strictEqual(clean[0].jobs.length, 1);
  assert.notStrictEqual(clean[0].jobs[0].ran, true);
  assert.notStrictEqual(clean[0].jobs[0].conclusion, 'success');
  const skipped = proofEdgeRead(fx.dir, fx.sha, { runs: [edgeRun(fx.sha, 7, 'failure')], statuses: [edgeStatus('success', 'Has been skipped')], tasks: [] });
  assert.notStrictEqual(skipped[0].jobs[0].ran, true);
});

test('#872 proof edge: a "Has been skipped" status beside a success task is not proof', (t) => {
  const fx = proofEdgeRepo(t);
  const r = proofEdgeRead(fx.dir, fx.sha, {
    runs: [edgeRun(fx.sha, 7, 'success')],
    statuses: [edgeStatus('success'), edgeStatus('success', 'Has been skipped')],
    tasks: [edgeTask(fx.sha)],
  });
  assert.notStrictEqual(r[0].jobs[0].ran, true);
  assert.notStrictEqual(r[0].jobs[0].conclusion, 'success');
});

test('#872 proof edge: a status-less sibling run passes only when it concluded success, never on its task alone', (t) => {
  const fx = proofEdgeRepo(t);
  const run7 = edgeRun(fx.sha, 7, 'failure');
  const run8Fail = edgeRun(fx.sha, 8, 'failure', '2026-12-01T10:05:00Z');
  const failRead = proofEdgeRead(fx.dir, fx.sha, {
    runs: [run7, run8Fail],
    statuses: [edgeStatus('failure', '', { run: 7 })],
    tasks: [edgeTask(fx.sha, { run: 7 }), edgeTask(fx.sha, { run: 8 })],
  });
  const failB = failRead.find((r) => r.databaseId === 8);
  assert.strictEqual(failB.jobs.length, 1);
  assert.notStrictEqual(failB.jobs[0].ran, true);
  assert.notStrictEqual(failB.jobs[0].conclusion, 'success');
  const run8Ok = edgeRun(fx.sha, 8, 'success', '2026-12-01T10:05:00Z');
  const okRead = proofEdgeRead(fx.dir, fx.sha, {
    runs: [run7, run8Ok],
    statuses: [edgeStatus('failure', '', { run: 7 })],
    tasks: [edgeTask(fx.sha, { run: 7 }), edgeTask(fx.sha, { run: 8 })],
  });
  const okB = okRead.find((r) => r.databaseId === 8);
  assert.strictEqual(okB.jobs[0].ran, true);
  assert.strictEqual(okB.jobs[0].conclusion, 'success');
});

test('#872 proof edge: a matching run_number on another head_sha is not proof', (t) => {
  const fx = proofEdgeRepo(t);
  const r = proofEdgeRead(fx.dir, fx.sha, {
    runs: [edgeRun(fx.sha, 7, 'success')],
    statuses: [edgeStatus('success')],
    tasks: [edgeTask(fx.sha, { head: 'f'.repeat(40) })],
  });
  assert.notStrictEqual(r[0].jobs[0].ran, true);
  assert.notStrictEqual(r[0].jobs[0].conclusion, 'success');
});

test('#872 proof edge: a run without index_in_repo makes the result null', (t) => {
  const fx = proofEdgeRepo(t);
  const run = edgeRun(fx.sha, 7, 'success');
  delete run.index_in_repo;
  assert.strictEqual(proofEdgeRead(fx.dir, fx.sha, { runs: [run], statuses: [edgeStatus('success')], tasks: [edgeTask(fx.sha)] }), null);
});

test('#872 proof edge: a runs reply of 500 makes the result null, never "no runs"', (t) => {
  const fx = proofEdgeRepo(t);
  assert.strictEqual(proofEdgeRead(fx.dir, fx.sha, { runsReply: () => ({ status: 500, body: 'boom' }) }), null);
});

test('#872 proof edge: a workflow file absent at the head, and a file with no such job, are not proven', (t) => {
  const fx = proofEdgeRepo(t);
  const absentRun = { ...edgeRun(fx.sha, 7, 'success'), workflow_id: '.forgejo/workflows/absent.yml@refs/heads/main' };
  const absent = proofEdgeRead(fx.dir, fx.sha, { runs: [absentRun], statuses: [edgeStatus('success')], tasks: [edgeTask(fx.sha)] });
  assert.notStrictEqual(absent[0].jobs[0].ran, true);
  assert.notStrictEqual(absent[0].jobs[0].conclusion, 'success');
  const noJob = proofEdgeRead(fx.dir, fx.sha, {
    runs: [edgeRun(fx.sha, 7, 'failure')],
    statuses: [edgeStatus('success', '', { leg: 'sqlite' })],
    tasks: [edgeTask(fx.sha, { name: 'Migration round-trip (sqlite)' })],
  });
  assert.notStrictEqual(noJob[0].jobs[0].ran, true);
  assert.notStrictEqual(noJob[0].jobs[0].conclusion, 'success');
});
