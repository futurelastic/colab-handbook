'use strict';
/**
 * #847: a label the repo declares under `holds:` stops a merge as well as a start
 * (docs/adr/847-declared-hold-stops-a-merge.md). PURE — tracker answers in, verdict out; every read
 * stays in the CLI, the same split as `lib/refs-brake.js`.
 *
 * THE INCIDENT. A hold was put on an issue after its branch was finished, with a `Hold:` line saying
 * the branch must not merge. `colab ship --dry` answered READY: the `holds:` list reached only the
 * `--refs` reminder, and no precondition read it.
 *
 * The rule:
 *   - an issue the merge would CLOSE, wearing a declared hold label → refused (one already closed
 *     is not one it would close);
 *   - an issue the ship only references → warning (parking it is the recommended way to keep it
 *     open, #385);
 *   - a `Hold:` line for a label the issue still wears and the repo does not declare → warning only:
 *     a name is never guessed;
 *   - labels that could not be read → refused while the repo declares any hold ("unread" is not
 *     "not held").
 * Only the label coming off clears a refusal. There is no door argument here on purpose.
 */

const { NEEDS_DECISION_LABEL } = require('./labels');

const SHIP_HOLD_ROW = 'no declared hold on closing issues (#847)';
const SHIP_HOLD_WARN_ROW = 'holds that do not stop this merge (advisory, #847)';

/** Longest slice of a `Hold:` line quoted back: it is comment text from anyone who can comment. */
const LINE_MAX = 200;

/** `Hold: <label>` as written; looser than codec/hold.js's HOLD_RE on purpose — this only quotes. */
const HOLD_LINE_RE = /^Hold:[ \t]+(\S+)/;

/** Outside text made safe to print: no control bytes (terminal escapes), bounded length. */
function printable(line) {
  // eslint-disable-next-line no-control-regex
  const clean = String(line).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return clean.length > LINE_MAX ? `${clean.slice(0, LINE_MAX)}…` : clean;
}

/** label → its newest `Hold:` line across the comments (given oldest first, as the trackers do). */
function holdLines(comments) {
  const out = new Map();
  for (const c of comments || []) {
    for (const raw of String((c && c.body) || '').split('\n')) {
      const m = HOLD_LINE_RE.exec(raw);
      if (m) out.set(m[1].replace(/[,;.]+$/, ''), printable(raw));
    }
  }
  return out;
}

/**
 * The verdict over every issue read.
 *
 * In:  `declaredHolds` — the descriptor's `holds:` list;
 *      `reads` — `[{ issue, closing, info }]`, `info` = `{ url, labels, comments }` or null when the
 *      tracker did not answer. `closing` = this merge would close it.
 * Out: `{ ok, class: null|'human-gated'|'self-clearing', detail, holds, unread, warnings }`.
 *      `holds` are the refusing findings `{ issue, url, label, line }`; `warnings` are sentences.
 */
function shipHoldVerdict({ reads = [], declaredHolds = [] } = {}) {
  const declared = new Set((Array.isArray(declaredHolds) ? declaredHolds : []).map(String));
  const holds = [];
  const unread = [];
  const warnings = [];
  for (const { issue, closing, info } of reads) {
    if (!info || !Array.isArray(info.labels)) {
      if (closing && declared.size) unread.push(issue);
      else warnings.push(`#${issue} could not be read from the tracker — a hold on it would not have been seen`);
      continue;
    }
    if (String(info.state || '').toUpperCase() === 'CLOSED') continue; // nothing left for the merge to close
    const lines = holdLines(info.comments);
    for (const l of info.labels) {
      const label = String(l && typeof l === 'object' ? l.name : l);
      const line = lines.get(label) || null;
      const said = line ? ` — "${line}"` : ' — no `Hold:` line on the issue';
      if (declared.has(label)) {
        if (closing) holds.push({ issue, url: info.url || null, label, line });
        else warnings.push(`#${issue} is only referenced and wears the declared hold \`${label}\`${said}. It stays open and held; the merge is not refused`);
      } else if (line && label !== NEEDS_DECISION_LABEL) { // needs-decision has its own refusing row (#695)
        warnings.push(`#${issue} wears \`${label}\`${said}. project.yml \`holds:\` does not declare that label, so it does not stop this merge`);
      }
    }
  }

  const parts = holds.map((h) => `#${h.issue}${h.url ? ` (${h.url})` : ''} wears the declared hold \`${h.label}\`` +
    (h.line ? ` — "${h.line}"` : ' — no `Hold:` line on the issue') +
    `; it clears only when the label is taken off #${h.issue} (no flag and no human door passes it)`);
  if (unread.length) parts.push(`could not read ${unread.map((n) => '#' + n).join(' ')} from the tracker — a declared hold cannot be ruled out; re-run. ` +
    'A number that is no issue here comes from a closing keyword in a commit message: reword that commit');
  const ok = !holds.length && !unread.length;
  return {
    ok,
    class: ok ? null : (holds.length ? 'human-gated' : 'self-clearing'),
    detail: ok ? 'no issue this merge closes wears a label declared under holds:' : parts.join('; '),
    holds, unread, warnings,
  };
}

module.exports = { SHIP_HOLD_ROW, SHIP_HOLD_WARN_ROW, LINE_MAX, holdLines, shipHoldVerdict };
