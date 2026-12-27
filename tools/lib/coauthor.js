'use strict';
/**
 * #793: credit the person who asked, on a desk several people share.
 *
 * Who typed the current turn can only be read by the working session, while the turn runs. `colab
 * ship` runs later, usually in another session. So the record is the branch commit itself: the session
 * runs `colab coauthor` and puts the printed line on its commit, and the squash composer (squash.js)
 * already carries `Co-authored-by` lines across.
 *
 * colab knows no session host and no contact book. The machine config's `coauthor` names a command
 * that does. It is run without a shell and prints ONE JSON object:
 *
 *   {"person": null}                                        nobody to credit: a one-person desk,
 *                                                           or input that proves no person
 *   {"person": "<id>", "name": "…", "address": "…"}         `address` is the person's forge noreply
 *                                                           address; absent when the contact record
 *                                                           holds no forge address
 *
 * A non-zero exit means "could not find out", which is never read as "nobody".
 *
 * Only a forge noreply address is ever written: a commit message cannot be edited once pushed, so a
 * private mail address must not reach one. Pure: no git, no network.
 */

const OMITTED_RE = /^[ \t]*Co-author-omitted:[ \t]*(.*?)[ \t]*$/i;
const CREDIT_RE = /^[ \t]*Co-authored-by:[ \t]*[^<>]*<([^<>\s]+)>[ \t]*$/i;
const ADDRESS_RE = /^[A-Za-z0-9][A-Za-z0-9+._[\]-]*@[A-Za-z0-9.-]+$/;
const NAME_MAX = 80;
const ADDRESS_MAX = 200;

/** The machine config's `coauthor` value: `{ argv }` (null when unset) or `{ problem }`. */
function parseConfig(value) {
  if (value === undefined || value === null) return { argv: null, problem: null };
  if (Array.isArray(value) && value.length && value.every((a) => typeof a === 'string' && a.length)) {
    return { argv: value, problem: null };
  }
  return { argv: null, problem: 'coauthor must be a JSON array of strings: the command and its arguments' };
}

/**
 * A name is text from outside this process. What is removed: line breaks and control characters (a
 * second trailer), `<>` (the address field), `#` (an issue-closing keyword), `[]` (a CI skip
 * directive) and `@` (a mention that notifies someone).
 */
function cleanName(value) {
  return String(value == null ? '' : value)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>#@[\]]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX)
    .trim();
}

/** Is `address` a noreply address of the forge this repo lives on? `forge` = `{ engine, host }`. */
function isForgeNoreply(address, forge) {
  const s = String(address || '');
  if (s.length > ADDRESS_MAX || !ADDRESS_RE.test(s)) return false;
  const domain = s.slice(s.indexOf('@') + 1).toLowerCase();
  const host = String((forge && forge.host) || '').toLowerCase();
  const domains = host ? [`users.noreply.${host}`] : [];
  // GitHub's own domain is accepted whatever the remote URL says: an SSH host alias is not the host.
  if (!forge || forge.engine === 'github') domains.push('users.noreply.github.com');
  else if (host) domains.push(`noreply.${host}`);
  return domains.includes(domain);
}

/** The command's stdout: `{ person: null }`, `{ person, name, address }`, or `{ problem }`. */
function parseReply(stdout) {
  let doc;
  try { doc = JSON.parse(String(stdout || '')); } catch (_) { return { problem: 'the coauthor command did not print JSON' }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !('person' in doc)) {
    return { problem: 'the coauthor command printed no `person` field' };
  }
  if (doc.person === null) return { person: null };
  if (typeof doc.person !== 'string' || !doc.person.trim()) return { problem: '`person` must be null or a non-empty string' };
  return { person: doc.person, name: doc.name, address: doc.address };
}

/**
 * What one known person puts on a branch commit.
 * @returns {{ kind: 'credit', line: string, address: string } | { kind: 'omitted', line: string, name: string }}
 */
function render(reply, forge) {
  const name = cleanName(reply.name);
  if (isForgeNoreply(reply.address, forge)) {
    const login = reply.address.slice(0, reply.address.indexOf('@')).replace(/^\d+\+/, '');
    return { kind: 'credit', line: `Co-authored-by: ${name || cleanName(login)} <${reply.address}>`, address: reply.address };
  }
  const who = name || cleanName(reply.person) || 'unnamed';
  return { kind: 'omitted', name: who, line: `Co-author-omitted: ${who} - no forge noreply address` };
}

/** The `Co-authored-by` lines on these commits that carry a forge noreply address, one per address. */
function creditLines(commits, forge) {
  const seen = new Set();
  const out = [];
  for (const c of commits || []) {
    for (const line of String((c && c.body) || '').split('\n')) {
      const m = CREDIT_RE.exec(line);
      if (!m || !isForgeNoreply(m[1], forge)) continue;
      const key = m[1].toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line.trim());
    }
  }
  return out;
}

/** What the `Co-author-omitted:` markers on these commits say, one entry per distinct value. */
function omittedFrom(commits) {
  const seen = new Set();
  for (const c of commits || []) {
    for (const line of String((c && c.body) || '').split('\n')) {
      const m = OMITTED_RE.exec(line);
      if (m && cleanName(m[1])) seen.add(cleanName(m[1]));
    }
  }
  return [...seen];
}

/**
 * Remove the marker lines: they are a note from the branch to the ship report, never part of the
 * landed message. Text without one comes back exactly as it was.
 */
function stripOmitted(text) {
  const lines = String(text || '').split('\n');
  const kept = lines.filter((l) => !OMITTED_RE.test(l));
  if (kept.length === lines.length) return String(text || '');
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
}

module.exports = { parseConfig, cleanName, isForgeNoreply, parseReply, render, creditLines, omittedFrom, stripOmitted };
