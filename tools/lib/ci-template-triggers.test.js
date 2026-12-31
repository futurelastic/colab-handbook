'use strict';
/**
 * The CI templates' trigger + concurrency block (#384).
 *
 * Run: `node --test tools/lib/*.test.js` — the existing CI glob picks this file up.
 *
 * actionlint checks the block's schema; it cannot check what the block MEANS. These tests read
 * each template's `on:` through the same parser the audit and `colab ship --batch` use
 * (workflow-triggers.js), and evaluate its `cancel-in-progress` expression for the refs that
 * matter, so the three copies cannot drift apart or quietly lose the property the issue is about:
 *
 *   - a push to ANY branch runs CI — a session's branch gets a run of its own before the merge,
 *     and `ship-batch/**` (the batch-landing opt-in) is covered without a separate entry;
 *   - a tag push does NOT (a branches-only filter never fires on tags — unchanged from before);
 *   - a superseded run on the same branch is cancelled, a TRUNK run never is: every trunk sha
 *     keeps a completed run of its own, which is what the merge gate reads (#92);
 *   - a same-repo PR commit gets ONE run, not a push run plus a pull_request run (#512): the
 *     templates carry no pull_request trigger, and every trunk commit has a concurrency group of
 *     its own so GitHub cannot drop a pending trunk run in favour of a newer commit's;
 *   - that group is keyed by the commit sha, never by a run-identity field (#761): Forgejo 15.0.6
 *     evaluated `github.run_id` as empty in a group, so every trunk run shared one group and queued
 *     behind a stale run forever. ci-call.yml carries the same block and is held to it below.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseWorkflowOn, workflowFiresOnBranchPush, workflowFiresOnTag } = require('./workflow-triggers.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEMPLATES = ['ci-node.yml', 'ci-laravel.yml', 'ci-python.yml'];
const read = (f) => fs.readFileSync(path.join(REPO_ROOT, 'templates', f), 'utf8');

// The top-level `concurrency:` block, as { group, cancel } strings (no YAML dependency here).
function concurrencyOf(text) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^concurrency\s*:/.test(l));
  if (at === -1) return null;
  const out = {};
  for (let i = at + 1; i < lines.length && /^\s/.test(lines[i]); i++) {
    const m = lines[i].match(/^\s+(group|cancel-in-progress)\s*:\s*(.*)$/);
    if (m) out[m[1] === 'group' ? 'group' : 'cancel'] = m[2].trim();
  }
  return out;
}

// Evaluate the one expression shape the templates use: `${{ github.ref != '<r>' && … }}`.
// Anything else throws — a reshaped expression must be re-pinned here deliberately, not
// silently read as "true".
function evalCancel(expr, ref) {
  const m = expr.match(/^\$\{\{\s*(.*?)\s*\}\}$/);
  if (!m) throw new Error(`not an expression: ${expr}`);
  const terms = m[1].split(/\s*&&\s*/);
  const protectedRefs = terms.map((t) => {
    const tm = t.match(/^github\.ref\s*!=\s*'([^']+)'$/);
    if (!tm) throw new Error(`unexpected term in cancel-in-progress: ${t}`);
    return tm[1];
  });
  return { value: protectedRefs.every((r) => r !== ref), protectedRefs };
}

// Evaluate the group expression: `ci-${{ github.ref }}${{ (<ref terms joined by ||>) && format('-{0}', github.sha) || '' }}`.
// Throws on any other shape, for the same reason evalCancel does — a group keyed by
// `github.run_id` (the pre-#761 shape) is rejected here, not read as equivalent.
function evalGroup(expr, ref, sha) {
  const m = expr.match(/^ci-\$\{\{ github\.ref \}\}\$\{\{ \((.*)\) && format\('-\{0\}', github\.sha\) \|\| '' \}\}$/);
  if (!m) throw new Error(`unexpected group expression: ${expr}`);
  const trunkRefs = m[1].split(/\s*\|\|\s*/).map((t) => {
    const tm = t.match(/^github\.ref == '([^']+)'$/);
    if (!tm) throw new Error(`unexpected term in group: ${t}`);
    return tm[1];
  });
  return { group: `ci-${ref}${trunkRefs.includes(ref) ? `-${sha}` : ''}`, trunkRefs };
}

for (const file of TEMPLATES) {
  const text = read(file);

  test(`${file}: push fires on every branch, trunk and session branches alike (#384)`, () => {
    const on = parseWorkflowOn(text);
    assert.ok(on.found && on.events.has('push'), 'push trigger present');
    assert.deepStrictEqual(on.pushBranches, ['**']);
    for (const branch of ['main', 'dev', 'feat/onboard-redesign-23', 'ada/box-a/fix/import-fixes-115-114',
      'ship-batch/abc1234']) {
      assert.ok(workflowFiresOnBranchPush(on, branch), `fires on a push to ${branch}`);
    }
  });

  test(`${file}: a tag push does not run CI (branches-only filter)`, () => {
    const on = parseWorkflowOn(text);
    assert.strictEqual(workflowFiresOnTag(on, 'v1.2.0'), false);
    assert.strictEqual(workflowFiresOnTag(on, 'v1.2.0-rc.1'), false);
  });

  test(`${file}: no pull_request trigger — a same-repo PR commit gets one run, not two (#512)`, () => {
    const on = parseWorkflowOn(text);
    assert.deepStrictEqual([...on.events].sort(), ['push', 'workflow_dispatch']);
    assert.ok(!on.events.has('pull_request') && !on.events.has('pull_request_target'));
    // The way back for a copy that went to trunk-only push (#355) is told where the trigger was.
    assert.match(text, /restore `pull_request: branches: \[<trunk>\]`/);
  });

  test(`${file}: superseded branch runs are cancelled, trunk runs never are`, () => {
    const c = concurrencyOf(text);
    assert.ok(c, 'top-level concurrency block present');
    const g = evalGroup(c.group, 'refs/heads/main', 'a1');
    assert.deepStrictEqual(g.trunkRefs.sort(), ['refs/heads/dev', 'refs/heads/main'], 'group names the same trunk refs');
    assert.strictEqual(evalGroup(c.group, 'refs/heads/feat/x-384', 'a1').group, evalGroup(c.group, 'refs/heads/feat/x-384', 'b2').group,
      'two pushes on one branch share a group, so the newer cancels the older');
    assert.notStrictEqual(evalGroup(c.group, 'refs/heads/feat/x-384', 'a1').group, evalGroup(c.group, 'refs/heads/feat/y-385', 'a1').group,
      'two branches never supersede each other');
    for (const trunk of ['refs/heads/main', 'refs/heads/dev']) {
      assert.notStrictEqual(evalGroup(c.group, trunk, 'a1').group, evalGroup(c.group, trunk, 'b2').group,
        `${trunk}: each trunk commit has a group of its own, so a pending run is never replaced by a later merge's`);
      // #761, the accepted cost: two runs on ONE trunk sha (push + dispatch, a re-dispatch) share a
      // group. The newer tests the same sha and is the one readers judge, so the sha keeps its verdict.
      assert.strictEqual(evalGroup(c.group, trunk, 'a1').group, evalGroup(c.group, trunk, 'a1').group,
        `${trunk}: two runs on one sha share a group (the documented #761 tradeoff)`);
    }
    const { protectedRefs } = evalCancel(c.cancel, 'refs/heads/main');
    assert.deepStrictEqual(protectedRefs.sort(), ['refs/heads/dev', 'refs/heads/main']);
    assert.strictEqual(evalCancel(c.cancel, 'refs/heads/main').value, false, 'main never cancelled');
    assert.strictEqual(evalCancel(c.cancel, 'refs/heads/dev').value, false, 'dev never cancelled');
    assert.strictEqual(evalCancel(c.cancel, 'refs/heads/feat/x-384').value, true, 'a session branch is');
    assert.strictEqual(evalCancel(c.cancel, 'refs/heads/ship-batch/abc1234').value, true,
      'a force-replaced batch ref supersedes its own earlier run');
    assert.strictEqual(evalCancel(c.cancel, 'refs/pull/7/merge').value, true, 'a PR merge ref is');
  });
}

// #761: no run-identity field in any light template's concurrency group — the caller (ci-call.yml)
// included, which the per-stack loop above does not cover. Forgejo 15.0.6 evaluated `github.run_id`
// as empty in a group; `run_number` and `run_attempt` are the same class of field.
test('#761 no light template keys its concurrency group on a run-identity field', () => {
  for (const file of [...TEMPLATES, 'ci-call.yml']) {
    const c = concurrencyOf(read(file));
    assert.ok(c && c.group, `${file}: top-level concurrency group present`);
    assert.doesNotMatch(c.group, /github\.run_(id|number|attempt)/, `${file}: group carries a run-identity field`);
    const g = evalGroup(c.group, 'refs/heads/main', 'a1');
    assert.strictEqual(g.group, 'ci-refs/heads/main-a1', `${file}: a trunk run's group is per commit`);
    assert.strictEqual(evalGroup(c.group, 'refs/heads/feat/x-761', 'a1').group, 'ci-refs/heads/feat/x-761',
      `${file}: a branch run's group is per ref`);
  }
});

test('the three templates carry one identical trigger + concurrency block', () => {
  const block = (t) => {
    const lines = t.split(/\r?\n/);
    const from = lines.findIndex((l) => /^on\s*:/.test(l));
    const to = lines.findIndex((l, i) => i > from && /^(env|permissions|jobs)\s*:/.test(l));
    return lines.slice(from, to).join('\n');
  };
  const [first, ...rest] = TEMPLATES.map((f) => block(read(f)));
  for (const [i, b] of rest.entries()) assert.strictEqual(b, first, `${TEMPLATES[i + 1]} drifted from ${TEMPLATES[0]}`);
});

// #514: the fork-PR opt-in. Every suite job carries the term, so uncommenting `pull_request:`
// skips a same-repo PR's run (its push run tests that head) and tests a fork PR's run.
const FORK_TERM = "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name != github.repository)";
// #724: the light templates are callers, so the suite jobs carrying the term are the reusable light lane's.
const LIGHT = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci-light.yml'), 'utf8');
for (const file of TEMPLATES) {
  test(`${file}: fork-PR opt-in — trigger commented, every job the call runs behind its gate carries the fork term (#514)`, () => {
    const text = read(file);
    const on = parseWorkflowOn(text);
    assert.ok(!on.events.has('pull_request'), 'pull_request stays opt-in (commented) in the template');
    assert.match(text, /^  # pull_request:\n  #   branches: \['\*\*'\]$/m);
    assert.match(text, /^    uses: [^\n]*\/\.github\/workflows\/ci-light\.yml@/m, 'the suite jobs are the call\'s');
    const ifs = [...LIGHT.matchAll(/^    needs: dedupe\n    if: (.*)$/gm)].map((m) => m[1]);
    assert.ok(ifs.length >= 2, `expected the suite jobs, got ${ifs.length}`);
    for (const cond of ifs) assert.ok(cond.includes(`&& ${FORK_TERM} }}`), cond);
    // The term, evaluated: true on push and on a fork PR, false on a same-repo PR.
    const evalFork = (event, head, repo) => event !== 'pull_request' || head !== repo;
    assert.strictEqual(evalFork('push', undefined, 'o/r'), true);
    assert.strictEqual(evalFork('pull_request', 'fork/r', 'o/r'), true);
    assert.strictEqual(evalFork('pull_request', 'o/r', 'o/r'), false);
  });
}

// #574: this handbook's own `ci.yml` is the one copy that has TAKEN the opt-in — unlike the
// templates, `pull_request` is live here (this repo is public and takes fork PRs, and a push to a
// fork runs no workflow in the base repo). Every suite job carries the fork term, so a fork PR's
// run executes the suite, while a same-repo PR's run skips every job and concludes `skipped`,
// because its push run already tested that head — neutral to every reader. Pin the four suite jobs
// by count so a fifth added without the term fails here, and the term by exact text so it cannot
// drift from the templates' (#514).
test('#574: ci.yml keeps pull_request live and carries the fork term on every suite job', () => {
  const text = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const on = parseWorkflowOn(text);
  assert.ok(on.events.has('pull_request'), 'pull_request is live in this repo, not commented out');
  assert.ok(on.events.has('push') && on.events.has('workflow_dispatch'));
  const ifs = [...text.matchAll(/^    needs: dedupe\n    if: (.*)$/gm)].map((m) => m[1]);
  assert.strictEqual(ifs.length, 4, `expected the four suite jobs (gitleaks, actionlint, instruction-files, self-check), got ${ifs.length}`);
  for (const cond of ifs) assert.ok(cond.includes(`&& ${FORK_TERM} }}`), cond);
});
