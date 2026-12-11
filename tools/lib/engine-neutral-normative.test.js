'use strict';
/**
 * #779: CONVENTIONS.md names no issue-engine command. scripts/check-engine-neutral.mjs scans it
 * with the normative rules; each rule is shown firing on a fixture, the Glossary section is shown
 * exempt, and the live document is shown clean.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const load = () => import(path.join(ROOT, 'scripts', 'check-engine-neutral.mjs'));

function fixture(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-neutral-'));
  const file = path.join(dir, 'CONVENTIONS.md');
  fs.writeFileSync(file, body);
  return file;
}

test('a planted gh command fails with engine-command', async () => {
  const { scanNormative } = await load();
  const found = scanNormative(fixture('# T\n\n## 5. Claiming\n\ngh issue edit 5 --add-label x\n'));
  assert.deepStrictEqual(found.map((f) => [f.line, f.rule]), [[5, 'engine-command']]);
});

test('the API surface and the carrier name each fail', async () => {
  const { scanNormative } = await load();
  const found = scanNormative(fixture('## 5.\nuses subIssuesSummary\nPOST /issues/1/dependencies/blocked_by\nan edge named blocked_by\n'));
  assert.deepStrictEqual(found.map((f) => f.rule).sort(), ['carrier-name', 'carrier-name', 'engine-api', 'engine-api']);
});

test('the parent/child carrier words fail with carrier-name, singular and plural', async () => {
  const { scanNormative } = await load();
  const found = scanNormative(fixture("## 5.\na decision issue, attached as a sub-issue\nan epic is a container for sub-issues\nit reads the issue's native parent\n"));
  assert.deepStrictEqual(found.map((f) => [f.line, f.rule]), [[2, 'carrier-name'], [3, 'carrier-name'], [4, 'carrier-name']]);
});

test('the Glossary section is exempt, and the exemption ends at the next section', async () => {
  const { scanNormative } = await load();
  const found = scanNormative(fixture('## Glossary\n| depends on | x | a `blocked_by` relationship |\n\n## 2. Tiers\n\nblocked_by again\n'));
  assert.deepStrictEqual(found.map((f) => f.line), [6]);
});

test('the live CONVENTIONS.md names no engine command', async () => {
  const { scanNormative } = await load();
  assert.deepStrictEqual(scanNormative(path.join(ROOT, 'CONVENTIONS.md')), []);
});
