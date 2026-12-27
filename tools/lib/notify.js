'use strict';
/**
 * notify.js — OPTIONAL, best-effort event push to an external observer.
 *
 * Configure `notifyUrl` in ~/.colab/config.json and the state-changing commands (claim, release,
 * close, ship, worktree new, worktree rm, readiness) each POST one small JSON event as they succeed. Leave it unset
 * and this module makes no network call of any kind — that is the default and it is absolute.
 *
 * `notifyUrl` is a string (one receiver) or an array of strings (several — a machine running two
 * local observers side by side, #546). Every event goes to every URL, each through its OWN detached
 * child, so a dead or hanging receiver can never cost another receiver its event. One URL is stored
 * as a plain string, exactly as before the array form existed (`storedNotifyUrl` below), so a
 * single-observer machine's config.json never changes shape.
 *
 * ── What this is NOT ──────────────────────────────────────────────────────────────────────────
 * It is not a transport anyone may depend on. The observers this exists for already discover every
 * one of these facts on their own, by polling ~/.colab/state.json on a timer; the push only sharpens
 * the timestamp from "within a tick" to "the second it happened", and records which host did it. So
 * there is deliberately no retry, no queue, no response-body read, and no error surfaced. Anything
 * that would make the push load-bearing — a caller that waits on it, a receiver that needs it — is a
 * design error upstream, not a missing feature here.
 *
 * ── What a dropped event actually costs — and it is NOT one tick for every kind ────────────────
 * For a COLAB-LOCAL fact (a worktree, a port, a claim — all in ~/.colab/state.json) the fallback is
 * that state file, polled on a timer, so a lost event costs one tick and nothing else. But some
 * events report a PROVIDER-SIDE fact colab does not keep locally: a label it wrote (deps-checked,
 * in-progress), an issue it closed. There the fallback is not state.json — it is re-reading the
 * provider, which is eventually consistent: measured on a live fleet, a label written via the REST
 * API was still absent from a fresh GraphQL read EIGHT MINUTES later. So a dropped event for a
 * provider-side fact costs minutes of staleness, not a tick. This is still acceptable under
 * best-effort — the push is a latency optimisation, never the system of record — but the cost is
 * "the provider's read-after-write lag", not "one poll", and a receiver must be built for that.
 *
 * ── A receiver's token (#852) ─────────────────────────────────────────────────────────────────
 * An observer may ask its callers for a token. The caller of notify() hands in `deps.tokens()`, a
 * url → token map (lib/notify-endpoint.js `tokensByUrl`: only declared addresses). The child for that
 * URL, and no other, sends `Authorization: Bearer <token>`. The token travels in the child's
 * environment, never its argv. Node's plain request follows no redirect, so it goes nowhere else.
 *
 * ── Why a detached child process, and not just fetch() ────────────────────────────────────────
 * The CLI's process exits as soon as the event loop drains after main() returns — nothing here
 * awaits the parent process, so an in-flight request has no guarantee of surviving to completion.
 * An un-awaited fetch would therefore be silently dropped for exactly the operations worth
 * reporting, and awaiting it would mean plumbing async through a fully synchronous CLI *and*
 * letting a hung endpoint delay a command that has already done its real work. A detached, unref'd
 * child owns the request instead: the parent's cost is the spawn call, the child outlives the
 * parent's exit, and a receiver that hangs is the child's problem — bounded by SEND_TIMEOUT_MS,
 * invisible to the user.
 *
 * ── The kind vocabulary is the receiver's, and it is CLOSED ───────────────────────────────────
 * Receivers reject an unrecognised `kind` with 400 and write nothing. That rejection is correct and
 * we do not work around it: a journal read by machine counts events by kind, so two names for one
 * fact makes every future count quietly half-right. Hence ACTION_KIND below is a fixed map, not a
 * string built at the call site. Adding an action means agreeing a kind with the receiver first.
 */

const { spawn } = require('child_process');

/** Request timeout inside the child. Bounds a hung receiver; never observed by the parent. */
const SEND_TIMEOUT_MS = 200;

/**
 * colab action → the receiver's event kind. Deliberately not 1:1 with command names.
 *
 * `ship` maps to worktree.state-changed because no ship-shaped kind exists and inventing one is the
 * failure the closed vocabulary prevents. The observer's `intent.*` kinds describe ITS OWN button
 * lifecycle — an event claiming to be an intent while originating out here would be a false record.
 */
const ACTION_KIND = Object.freeze({
  'claim': 'claim.appeared',
  'release': 'claim.released',
  'ship': 'worktree.state-changed',
  'worktree-new': 'worktree.appeared',
  'worktree-rm': 'worktree.removed',
  // readiness reports a PROVIDER-SIDE fact (the deps-checked label colab now writes, #45), so a
  // dropped event costs the provider's read-after-write lag, not one tick. The receiver has agreed
  // this kind and ingests it as an optimistic "ready" hint that bridges that lag (#46); payload is
  // { state: 'checked' | 'unchecked' } — 'unchecked' (--clear) drops the hint, 'checked' applies it.
  'readiness': 'readiness.marked',
  // issue-merged is the PER-ISSUE companion to ship (#46 §2). `ship` reports one worktree state
  // change carrying every issue in its payload; this fires once per issue so the receiver can flip a
  // single issue to done the instant its merge lands, ahead of the eventually-consistent read. The
  // sha (a payload field) is the evidence; repo and issue ride the envelope. Agreed one-per-issue,
  // not a fan-out — the shape the receiver ingests.
  'issue-merged': 'issue.merged',
  // issue-filed reports work APPEARING rather than finishing (#102) — the gap the other two kinds
  // leave: a session that files, labels, and rewires several issues in a row has no event at all
  // today, so the receiver only learns about them when its own snapshot TTL expires. There is no
  // colab command that creates an issue (every call site still runs a raw `gh issue create`), so
  // this kind is pushed by a standalone command (`colab issue-filed`) run right after, rather than
  // falling out of a write colab already owns the way `readiness` and `issue-merged` do. Payload
  // carries nothing beyond repo + issue — the receiver's response is the same refresh either way.
  'issue-filed': 'issue.filed',
  // gate-recorded reports a PROVIDER-INDEPENDENT fact: code-wrap's own A3 step ("run the repo's
  // quality gate") already knows its verdict the moment the gate finishes, so this fires right after
  // that run rather than falling out of a write colab already owns (#116). It backs one mark on the
  // receiver's per-branch hand-off checklist — "does this branch have a recorded quality-gate
  // result?" — which reads "unknown" until an event with a matching sha arrives; a stale event (an
  // old sha behind the branch's current HEAD) collapses back to "unknown" rather than being trusted.
  // Payload is { ok: boolean, sha: string }; repo + worktree ride the envelope as the join key, and
  // worktree must match exactly what `colab worktrees` lists for it.
  'gate-recorded': 'gate.recorded',
  // issue-closed reports a close colab performed OUTSIDE a ship (#381, `colab close`): a `Refs #N`
  // issue whose follow-up finished, a spent container, a claim-only sweep bucket. `ship` already
  // tells the receiver about the closes it performs (`issue.merged`, and the `ship` event's issue
  // list on evidence-close); a close anywhere else used to be a bare `gh issue close` the receiver
  // never heard about, so it kept offering the closed issue as startable until its own cache
  // expired (~10 minutes, measured). Provider-side fact, same staleness class as `readiness`.
  // Payload is { reason: 'completed' | 'not-planned' }; repo + issue ride the envelope. Sender-first
  // is safe: until the receiver adds this kind to its vocabulary it 400s and drops it, inertly.
  'issue-closed': 'issue.closed',
});

/** Actions this module knows how to report. Exported so a caller can be checked against it. */
const ACTIONS = Object.freeze(Object.keys(ACTION_KIND));

/**
 * Build the event body for an action. Pure — no I/O — so the shape is testable without a receiver.
 * Returns null for an unknown action, which is how an unrecognised kind is prevented from ever
 * being sent rather than being sent and 400'd.
 *
 * Absent fields are omitted, not sent as null: the receiver coerces missing to null itself, and an
 * explicit null in a payload reads like a measured absence rather than a field we never had.
 */
function buildEvent(action, fields, ts) {
  const kind = ACTION_KIND[action];
  if (!kind) return null;
  const f = fields || {};
  const ev = { kind, ts: ts || new Date().toISOString() };
  if (f.repo) ev.repo = String(f.repo);
  if (Number.isInteger(f.issue) && f.issue > 0) ev.issue = f.issue;
  if (f.worktree) ev.worktree = String(f.worktree);
  if (f.session) ev.session = String(f.session);
  if (f.payload != null) ev.payload = f.payload;
  return ev;
}

/**
 * Every configured receiver, in order, deduplicated, trimmed. Accepts the string form (one URL) and
 * the array form (#546); any other shape — a number, an object, a non-string array entry — reads as
 * no receiver rather than a crash, because this sits on the path of commands that already succeeded.
 * Validity (http/https) is NOT filtered here: notify() distinguishes "nothing configured" (silent)
 * from "configured but unusable" (skipped), and a health check needs to see the raw entries.
 */
function configuredUrls(cfg) {
  const raw = cfg ? cfg.notifyUrl : undefined;
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  const out = [];
  for (const u of list) {
    if (typeof u !== 'string') continue;
    const t = u.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * The on-disk value for a list of URLs: absent for none, a plain string for one, an array for
 * several. One URL is stored exactly as it always was, so a single-observer machine's config.json is
 * byte-for-byte what it would have been before the array form existed (#546 ask 4).
 */
function storedNotifyUrl(urls) {
  if (!urls || urls.length === 0) return undefined;
  return urls.length === 1 ? urls[0] : urls.slice();
}

/** How a token reaches the child (#852). */
const TOKEN_ENV = 'COLAB_NOTIFY_TOKEN';

/**
 * The script the child runs. Kept as one string, taking url and body from argv rather than being
 * interpolated into source — the body carries branch and worktree names typed by a user, and
 * building code out of them is how a quoting bug becomes code execution. spawn() with an argv array
 * never involves a shell, so nothing here is re-parsed.
 */
const CHILD_SCRIPT = `
const url = process.argv[1], body = process.argv[2];
const token = process.argv[3] === 'auth' ? process.env.${TOKEN_ENV} : '';
delete process.env.${TOKEN_ENV};
try {
  const lib = require(url.startsWith('https:') ? 'https' : 'http');
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
  const opts = { method: 'POST', headers, timeout: ${SEND_TIMEOUT_MS} };
  // agent: false — never the global agent, which an env proxy can reroute, token and all.
  if (token) { headers.authorization = 'Bearer ' + token; opts.agent = false; }
  const req = lib.request(url, opts, (res) => { res.resume(); });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.end(body);
} catch (_) { /* best-effort: a malformed URL is silence, never a crash */ }
`;

/**
 * Fire one event at every configured receiver. Returns a string saying what happened, for tests and
 * for --json callers; NOTHING about the send is reported to the user, because a warning about a
 * secondary signal is noise on the output of a command that succeeded.
 *
 *   'silent'  no notifyUrl configured — not one network call was made
 *   'skipped' unknown action, or no URL we will send to (every one non-http, or every spawn failed)
 *   'sent'    handed to at least one detached child; delivery is neither awaited nor known
 *
 * One child per URL, never one child looping over the list: a child stuck on a hung receiver would
 * then hold every later receiver's request behind it, and a receiver that throws mid-loop would cost
 * the rest their event. Separate children make "a dead receiver never fails the command" hold per
 * receiver too (#546).
 *
 * @param {object} cfg   loaded config (state.loadConfig())
 * @param {string} action  one of ACTIONS
 * @param {object} fields  { repo, issue, worktree, session, payload }
 * @param {object} [deps]  { spawn, tokens } — spawn is injectable so tests never open a socket;
 *                        tokens() returns the url → token Map (#852), read only when something is sent
 */
function notify(cfg, action, fields, deps) {
  // The unconfigured path must return before anything else can throw, allocate, or resolve a host.
  // "Absolute silence" is the documented default, so it is checked first and checked cheaply.
  const urls = configuredUrls(cfg);
  if (urls.length === 0) return 'silent';
  const usable = urls.filter((u) => /^https?:\/\//i.test(u));
  if (usable.length === 0) return 'skipped';

  const ev = buildEvent(action, fields);
  if (!ev) return 'skipped';

  const spawnFn = (deps && deps.spawn) || spawn;
  const body = JSON.stringify(ev);
  let tokens = null;
  try { tokens = deps && deps.tokens ? deps.tokens() : null; } catch (_) { /* send as without one */ }
  let sent = 0;
  for (const url of usable) {
    try {
      const token = tokens && tokens.get(url);
      const args = ['-e', CHILD_SCRIPT, '--', url, body];
      const options = { detached: true, stdio: 'ignore' };
      if (token) {
        args.push('auth');
        options.env = { ...process.env, [TOKEN_ENV]: token };
      }
      const child = spawnFn(process.execPath, args, options);
      // unref() is what makes this fire-and-forget rather than fire-and-wait: without it the parent's
      // event loop would keep the child in its dependants and the exit would block on a hung receiver.
      if (child && typeof child.unref === 'function') child.unref();
      sent += 1;
    } catch (_) {
      // Spawning can fail for reasons that have nothing to do with the user's command (EAGAIN under
      // process pressure, a locked-down execPath). Swallowing is the whole contract — and it is
      // per URL, so one failed spawn never costs the next receiver its event.
    }
  }
  return sent > 0 ? 'sent' : 'skipped';
}

module.exports = { notify, buildEvent, configuredUrls, storedNotifyUrl, ACTION_KIND, ACTIONS, SEND_TIMEOUT_MS };
