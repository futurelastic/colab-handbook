'use strict';
/**
 * The audit's reading of `branches: prune-after` (audit/audit.mjs) — issue #855. Real descriptors
 * through the real audit; the reading itself is `readPruneAfter`, shared with `colab branches prune`
 * and tested case by case in branch-prune.test.js.
 *
 * Run: `node --test tools/lib/audit-prune-after.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const AUDIT = path.resolve(__dirname, '..', '..', 'audit', 'audit.mjs');
const BASE = 'trunk: main\nproduction: null\ndeploy: none\nstack: node\nexposure: self\n';

const TMP = [];
process.on('exit', () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} } });

/** The fail texts of an audit of a repo whose descriptor is BASE + `extra`. */
function fails(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-prune-after-'));
  TMP.push(dir);
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q', '-b', 'main', '.');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'audit test');
  g('config', 'core.hooksPath', path.join(dir, '.nohooks'));
  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.github', 'project.yml'), BASE + extra);
  g('add', '-A');
  g('commit', '-q', '-m', 'chore: fixture');
  let stdout;
  try {
    stdout = execFileSync('node', [AUDIT, '--json', '--local', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    stdout = err.stdout || '';
  }
  return JSON.parse(stdout).results[0].findings.filter((f) => f.level === 'fail').map((f) => f.text);
}

test('#855: the audit accepts the key, an empty block and no block', () => {
  for (const extra of ['', 'branches:\n', 'branches:\n  prune-after: 3d\n', 'branches:\n  prune-after: "1d" # why\n']) {
    const found = fails(extra).filter((t) => /branches|prune|nested|indented/.test(t));
    assert.deepStrictEqual(found, [], JSON.stringify(extra));
  }
});

test('#855: the audit fails a bad value and a typo beside the key', () => {
  for (const extra of ['branches:\n  prune-after: 0d\n', 'branches:\n  prune-after: 3w\n', 'branches:\n  prune_after: 30d\n',
    'branches:\n  prune-after: 3d\n  keep: 1\n', 'prune-after: 3d\n', 'prune_after: 3d\n', 'branches: 3d\n',
    'branches.prune-after: 30d\n', 'release: {prune-after: 30d}\n', 'prune-after = 30d\n', 'branches.prune-after 30d\n']) {
    const found = fails(extra);
    assert.ok(found.some((t) => /^project\.yml line \d+: .*see project\.schema\.md, branches/.test(t)), `${JSON.stringify(extra)}: ${found.join(' | ')}`);
  }
});
