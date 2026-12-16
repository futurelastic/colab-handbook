'use strict';
/**
 * #790 — the owner-answer door on `colab ship`'s autonomy gate.
 *
 * The human door (#525) is a person at a terminal, or `COLAB_HUMAN=1` typed live. When the owner
 * has ALREADY answered "ship this" through the owner-answer service, asking again at a terminal is
 * the same question twice. This door lets `colab ship --owner-answer` take that answer instead —
 * under four conditions, every one checked here AND by the service that issued the answer:
 *
 *   - VERIFIED  the service says the answer is genuine (it holds the owner's signature; colab never
 *               sees or judges the proof);
 *   - ACTION    it answers the `ship` question, not some other act;
 *   - TARGET    it names exactly this ship's target `<owner/repo>#<N>`, N = the lowest issue the
 *               branch carries — an answer for one change never opens another;
 *   - LIVE      unexpired, and not yet consumed. A missing expiry reads as expired.
 *
 * The answer is spent ONCE: `verify` (no side effect — dry runs and the precondition table call
 * it freely) opens the door, and `consume` runs at the moment the door is used, right before the
 * first write. A consume that is refused (another ship got there first) refuses this ship.
 *
 * The service is an external command, named by the machine's `COLAB_OWNER_ANSWER_CMD` (for
 * example `<tool> answer verify`). colab appends `--action ship --target <t> --json`, plus
 * `--consume --id <id>` for the spend, and reads one JSON document from stdout:
 *   { "verified": true, "id": "...", "action": "ship", "target": "<owner/repo>#<N>",
 *     "answeredBy": "<name>", "expiresAt": "<ISO-8601>", "consumed": false }
 * An unset command, a non-zero exit or unparseable output is a closed door — never a guess.
 *
 * Pure but for the injected `run` (argv → { status, stdout }), so every branch is unit-testable.
 */

const ENV_CMD = 'COLAB_OWNER_ANSWER_CMD';

/** The verifier's argv prefix from the environment, or null when none is configured. */
function commandFromEnv(env) {
  const raw = String((env && env[ENV_CMD]) || '').trim();
  return raw ? raw.split(/\s+/) : null;
}

/**
 * `https://host/owner/name(.git)` · `git@host:owner/name(.git)` · `ssh://git@host/owner/name` →
 * "owner/name"; a local path (a mirror, a bare repo) → its last two segments.
 */
function slugFromRemoteUrl(url) {
  const s = String(url || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^/@]+@)?[^/]+\/|[^/@\s]+@[^:\s]+:)([^/\s]+\/[^/\s]+)$/i.exec(s)
    || /^(?:file:\/\/)?\/(?:.*\/)?([^/\s]+\/[^/\s]+)$/.exec(s);
  return m ? m[1] : null;
}

/** The ship's target: `<owner/repo>#<N>`, N the lowest carried issue. null when either is unknown. */
function shipTarget(slug, issues) {
  const nums = (issues || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!slug || !nums.length) return null;
  return `${slug}#${Math.min(...nums)}`;
}

/** Judge one answer record against this ship. Pure. → { ok, reason, id, answeredBy }. */
function judgeAnswer(rec, { target, now }) {
  const no = (reason) => ({ ok: false, reason, id: null, answeredBy: null });
  if (!rec || typeof rec !== 'object') return no('no answer record');
  if (rec.verified !== true) return no('the answer is not verified');
  if (rec.action !== 'ship') return no(`the answer is for action "${rec.action}", not "ship"`);
  if (!target) return no('this ship has no target to bind an answer to (no repo slug or no carried issue)');
  if (rec.target !== target) return no(`the answer is for ${rec.target}, this ship is ${target}`);
  if (rec.consumed) return no('the answer was already used');
  const exp = Date.parse(rec.expiresAt);
  if (!Number.isFinite(exp)) return no('the answer carries no readable expiry');
  if (exp <= now) return no(`the answer expired at ${rec.expiresAt}`);
  if (typeof rec.id !== 'string' || !rec.id) return no('the answer has no id to spend');
  if (typeof rec.answeredBy !== 'string' || !rec.answeredBy.trim()) return no('the answer names nobody');
  return { ok: true, reason: '', id: rec.id, answeredBy: rec.answeredBy.trim() };
}

function parseJson(stdout) {
  try { return JSON.parse(String(stdout || '')); } catch (_) { return null; }
}

/**
 * Ask the service whether an owner's ship answer exists for `target`. No side effect.
 * @returns {{ ok, reason, id, answeredBy, target }}
 */
function verifyOwnerAnswer({ cmd, target, run, now }) {
  const closed = (reason) => ({ ok: false, reason, id: null, answeredBy: null, target });
  if (!cmd) return closed(`no owner-answer service: ${ENV_CMD} is not set`);
  if (!target) return closed('this ship has no target to ask about');
  let r;
  try { r = run([...cmd, '--action', 'ship', '--target', target, '--json']); } catch (e) { return closed(`the owner-answer service could not run: ${e.message}`); }
  if (!r || r.status !== 0) return closed(`the owner-answer service found no answer for ${target} (exit ${r ? r.status : '?'})`);
  const j = judgeAnswer(parseJson(r.stdout), { target, now });
  return { ...j, target };
}

/**
 * Spend the answer — once. The service refuses a second spend; colab re-checks that what comes
 * back is the same answer, consumed.
 * @returns {{ ok, reason }}
 */
function consumeOwnerAnswer({ cmd, target, id, run }) {
  if (!cmd || !target || !id) return { ok: false, reason: 'nothing to consume' };
  let r;
  try { r = run([...cmd, '--action', 'ship', '--target', target, '--consume', '--id', id, '--json']); } catch (e) { return { ok: false, reason: `the owner-answer service could not run: ${e.message}` }; }
  if (!r || r.status !== 0) return { ok: false, reason: `the owner-answer service refused to spend ${id} (exit ${r ? r.status : '?'}) — it was used or withdrawn` };
  const j = parseJson(r.stdout);
  if (!j || j.id !== id || j.consumed !== true) return { ok: false, reason: `the owner-answer service did not confirm ${id} as consumed` };
  return { ok: true, reason: '' };
}

module.exports = { ENV_CMD, commandFromEnv, slugFromRemoteUrl, shipTarget, judgeAnswer, verifyOwnerAnswer, consumeOwnerAnswer };
