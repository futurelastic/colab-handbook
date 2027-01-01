'use strict';

// Behavioural tests for the five test-reporter templates (issue #882).
// Real runners are discovered only under COLAB_TEST_REPORT_RUNNERS_DIR; the
// Node reporter always runs with the current node binary. When a runner folder
// is absent the test is skipped locally and fails under
// COLAB_TEST_REPORT_REQUIRE=1 (CI sets it).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEMPLATE_DIR = path.join(REPO_ROOT, 'templates');
const RUNNERS_ROOT = process.env.COLAB_TEST_REPORT_RUNNERS_DIR || '';
const REQUIRE = process.env.COLAB_TEST_REPORT_REQUIRE === '1';

const KEYS = [
  'v',
  'runner',
  'repo',
  'run',
  'attempt',
  'job',
  'file',
  'result',
  'duration_ms',
  'setup_ms',
  'retries',
  'selection',
  'reason',
];
const IDS = { repo: 'acme/shop', run: '123', attempt: 2, job: 'full' };
const MARKER = 'PRIVACY-MARKER-882';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-test-report-'));
let outSeq = 0;
let selSeq = 0;
let mutantSeq = 0;

test.after(() => {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function runnerDir(name) {
  return RUNNERS_ROOT === '' ? '' : path.join(RUNNERS_ROOT, name);
}

function hasRunner(name, rel) {
  if (RUNNERS_ROOT === '') return false;
  return fs.existsSync(path.join(RUNNERS_ROOT, name, rel));
}

function registerMissing(label, runnerName, rel) {
  test(`${label}: local runner ${runnerName} present under COLAB_TEST_REPORT_RUNNERS_DIR`, { skip: !REQUIRE }, () => {
    const where = RUNNERS_ROOT === '' ? '(COLAB_TEST_REPORT_RUNNERS_DIR unset)' : path.join(RUNNERS_ROOT, runnerName, rel);
    assert.fail(`runner not found: ${where}`);
  });
}

function baseEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || key === 'NODE_TEST_WORKER_ID') continue;
    if (key === 'COLAB_TEST_REPORT_DIR' || key === 'COLAB_SELECT_BASE') continue;
    if (key === 'COLAB_TEST_REPORT_TEMPLATE' || key === 'COLAB_TEST_REPORT_REQUIRE') continue;
    if (key === 'GITHUB_OUTPUT') continue;
    if (key.startsWith('GITHUB_')) continue;
    env[key] = value;
  }
  env.GITHUB_REPOSITORY = IDS.repo;
  env.GITHUB_RUN_ID = IDS.run;
  env.GITHUB_RUN_ATTEMPT = String(IDS.attempt);
  env.GITHUB_JOB = IDS.job;
  env.PRIVACY_MARKER = MARKER;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function execute(cmd, args, { cwd, env }) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240000,
  });
  if (res.error) throw new Error(`failed to spawn ${cmd}: ${res.error.message}`);
  return {
    status: res.status,
    signal: res.signal,
    output: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

function mkout(label = 'out') {
  outSeq += 1;
  const dir = path.join(ROOT, 'out', `${String(outSeq).padStart(3, '0')}-${label.replace(/[^A-Za-z0-9_.-]/g, '-')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function selectionFile(label, text) {
  selSeq += 1;
  const file = path.join(ROOT, 'sel', `${String(selSeq).padStart(2, '0')}-${label}.txt`);
  write(file, text);
  return file;
}

function noticeLines(res) {
  return (res.output || '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('::notice title=test-report::'));
}

function reportFiles(outDir) {
  if (!fs.existsSync(outDir)) return [];
  return fs
    .readdirSync(outDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
}

function readReport(outDir) {
  const jsonFiles = reportFiles(outDir);
  const lines = [];
  let contents = '';
  for (const name of jsonFiles) {
    const text = fs.readFileSync(path.join(outDir, name), 'utf8');
    contents += text;
    for (const line of text.split('\n')) {
      if (line.trim() !== '') lines.push(line);
    }
  }
  return {
    jsonFiles,
    allFiles: fs.existsSync(outDir) ? fs.readdirSync(outDir).sort() : [],
    lines,
    contents,
    records: lines.map((line) => {
      const record = JSON.parse(line);
      assert.deepStrictEqual(Object.keys(record), KEYS, 'key order');
      assert.strictEqual(record.v, 1);
      assert.equal(typeof record.file, 'string');
      assert.ok(record.file !== '', 'file is non-empty');
      assert.ok(!path.isAbsolute(record.file), `file is relative: ${record.file}`);
      assert.ok(!record.file.includes('\\'), `file uses /: ${record.file}`);
      if (record.duration_ms !== null) assert.ok(Number.isInteger(record.duration_ms) && record.duration_ms >= 0);
      if (record.setup_ms !== null) assert.ok(Number.isInteger(record.setup_ms) && record.setup_ms >= 0);
      if (record.setup_ms !== null && record.duration_ms !== null) assert.ok(record.setup_ms <= record.duration_ms);
      if (record.retries !== null) assert.ok(Number.isInteger(record.retries) && record.retries >= 0);
      return record;
    }),
  };
}

function byFile(report) {
  const map = new Map();
  for (const record of report.records) {
    assert.ok(!map.has(record.file), `one line per file: ${record.file}`);
    map.set(record.file, record);
  }
  return map;
}

function assertNoMarker(report, res) {
  assert.ok(!report.contents.includes(MARKER), 'report must not contain private test output');
  for (const line of noticeLines(res)) {
    assert.ok(!line.includes(MARKER), 'notice must not contain private test output');
  }
}

function assertIds(record, runner) {
  assert.strictEqual(record.runner, runner);
  assert.strictEqual(record.repo, IDS.repo);
  assert.strictEqual(record.run, IDS.run);
  assert.strictEqual(record.attempt, IDS.attempt);
  assert.strictEqual(record.job, IDS.job);
}

// ---------------------------------------------------------------------------
// Adapters

const baselines = new WeakMap();

function baseline(adapter) {
  if (!baselines.has(adapter)) {
    const pass = adapter.runWith(adapter.passFiles, {});
    const fail = adapter.runWith(adapter.failFiles, {});
    assert.strictEqual(pass.status, 0, `${adapter.label}: baseline pass without reporter is green`);
    assert.notStrictEqual(fail.status, 0, `${adapter.label}: baseline fail without reporter is red`);
    baselines.set(adapter, { pass, fail });
  }
  return baselines.get(adapter);
}

function makeNodeAdapter() {
  const project = path.join(ROOT, 'fixtures', 'node');
  write(path.join(project, 'package.json'), '{"type":"module"}\n');
  write(
    path.join(project, 'tests', 'pass.test.mjs'),
    "import { test } from 'node:test';\ntest('ok', () => {});\n"
  );
  write(
    path.join(project, 'tests', 'fail.test.mjs'),
    `import { test } from 'node:test';\ntest('bad', () => { throw new Error(${JSON.stringify(MARKER)}); });\n`
  );
  write(
    path.join(project, 'tests', 'skip.test.mjs'),
    "import { test } from 'node:test';\ntest.skip('skipped', () => {});\n"
  );
  write(path.join(project, 'tests', 'load.test.mjs'), "throw new Error('load boom');\n");
  write(
    path.join(project, 'tests', 'delay.test.mjs'),
    "import { test } from 'node:test';\nawait new Promise((r) => setTimeout(r, 300));\ntest('slow', () => {});\n"
  );
  const template = path.join(TEMPLATE_DIR, 'test-report-node.mjs');
  return {
    label: 'node',
    runnerFile: 'node',
    runner: 'node',
    project,
    template,
    templateExt: 'mjs',
    passFiles: ['tests/pass.test.mjs'],
    failFiles: ['tests/fail.test.mjs'],
    runWith(files, extraEnv = {}, templateOverride = null) {
      const env = { GITHUB_WORKSPACE: project, ...extraEnv };
      return execute(
        process.execPath,
        ['--test', `--test-reporter=${templateOverride || template}`, ...files],
        { cwd: project, env: baseEnv(env) }
      );
    },
  };
}

function makeVitestAdapter(name, label) {
  const project = path.join(ROOT, 'fixtures', `vitest-${name}`);
  fs.mkdirSync(project, { recursive: true });
  fs.symlinkSync(path.join(RUNNERS_ROOT, name, 'node_modules'), path.join(project, 'node_modules'), 'dir');
  write(path.join(project, 'package.json'), '{"type":"module"}\n');
  write(
    path.join(project, 'tests', 'pass.test.js'),
    "import { test, expect } from 'vitest';\ntest('ok', () => { expect(1).toBe(1); });\n"
  );
  write(
    path.join(project, 'tests', 'fail.test.js'),
    `import { test, expect } from 'vitest';\ntest('bad', () => { throw new Error(${JSON.stringify(MARKER)}); });\n`
  );
  write(
    path.join(project, 'tests', 'skip.test.js'),
    "import { test } from 'vitest';\ntest.skip('skipped', () => {});\n"
  );
  write(
    path.join(project, 'tests', 'load.test.js'),
    "import { test } from 'vitest';\nthis is not valid js !!!\n"
  );
  write(
    path.join(project, 'tests', 'before.test.js'),
    "import { beforeAll, test } from 'vitest';\nbeforeAll(() => { throw new Error('hook boom'); });\ntest('never', () => {});\n"
  );
  write(
    path.join(project, 'tests', 'delay.test.js'),
    "import { test } from 'vitest';\nawait new Promise((r) => setTimeout(r, 300));\ntest('slow', () => {});\n"
  );
  write(
    path.join(project, 'tests', 'retry.test.js'),
    "import { test, expect } from 'vitest';\nlet n = 0;\ntest('flaky', { retry: 1 }, () => { n += 1; expect(n).toBeGreaterThan(1); });\n"
  );
  const template = path.join(TEMPLATE_DIR, 'test-report-vitest.mjs');
  const cli = path.join(RUNNERS_ROOT, name, 'node_modules', 'vitest', 'vitest.mjs');
  return {
    label,
    runnerFile: name,
    runner: 'vitest',
    project,
    template,
    templateExt: 'mjs',
    passFiles: ['tests/pass.test.js'],
    failFiles: ['tests/fail.test.js'],
    runWith(files, extraEnv = {}, templateOverride = null) {
      const env = { GITHUB_WORKSPACE: project, ...extraEnv };
      return execute(process.execPath, [cli, 'run', `--reporter=${templateOverride || template}`, ...files], {
        cwd: project,
        env: baseEnv(env),
      });
    },
  };
}

function makeJestAdapter(name, label) {
  const project = path.join(ROOT, 'fixtures', `jest-${name}`);
  fs.mkdirSync(project, { recursive: true });
  fs.symlinkSync(path.join(RUNNERS_ROOT, name, 'node_modules'), path.join(project, 'node_modules'), 'dir');
  write(
    path.join(project, 'tests', 'pass.test.js'),
    "test('ok', () => { expect(1).toBe(1); });\n"
  );
  write(
    path.join(project, 'tests', 'fail.test.js'),
    `test('bad', () => { throw new Error(${JSON.stringify(MARKER)}); });\n`
  );
  write(path.join(project, 'tests', 'skip.test.js'), "test.skip('skipped', () => {});\n");
  write(path.join(project, 'tests', 'load.test.js'), 'this is not valid js !!!\n');
  write(
    path.join(project, 'tests', 'retry.test.js'),
    "jest.retryTimes(1);\nlet n = 0;\ntest('flaky', () => { n += 1; expect(n).toBeGreaterThan(1); });\n"
  );
  write(
    path.join(project, 'delay', 'delay.test.js'),
    "test('slow', () => { expect(1).toBe(1); });\n"
  );
  write(
    path.join(project, 'delay', 'setup.js'),
    "const cell = new Int32Array(new SharedArrayBuffer(4));\nAtomics.wait(cell, 0, 0, 300);\n"
  );
  const template = path.join(TEMPLATE_DIR, 'test-report-jest.mjs');
  const cli = path.join(RUNNERS_ROOT, name, 'node_modules', 'jest', 'bin', 'jest.js');
  function configFor(templatePath, delay) {
    // Jest 30 resolves the project in cwd by looking for a config with one of
    // the standard names before it reads argv.config, so a non-standard file
    // name fails when cwd is the project itself.
    const file = path.join(project, 'jest.config.cjs');
    const setup = delay ? `, setupFiles: [${JSON.stringify(path.join(project, 'delay', 'setup.js'))}]` : '';
    write(
      file,
      `module.exports = { rootDir: ${JSON.stringify(project)}, testEnvironment: 'node', reporters: ['default', ${JSON.stringify(templatePath)}]${setup} };\n`
    );
    return file;
  }
  return {
    label,
    runnerFile: name,
    runner: 'jest',
    project,
    template,
    templateExt: 'mjs',
    jestName: name,
    passFiles: ['tests/pass.test.js'],
    failFiles: ['tests/fail.test.js'],
    runWith(files, extraEnv = {}, templateOverride = null) {
      const env = { GITHUB_WORKSPACE: project, ...extraEnv };
      return execute(
        process.execPath,
        [cli, '--config', configFor(templateOverride || template, false), ...files],
        { cwd: project, env: baseEnv(env) }
      );
    },
    runDelay(extraEnv = {}) {
      const env = { GITHUB_WORKSPACE: project, ...extraEnv };
      return execute(
        process.execPath,
        [cli, '--config', configFor(template, true), 'delay/delay.test.js'],
        { cwd: project, env: baseEnv(env) }
      );
    },
  };
}

function makePytestAdapter() {
  const project = path.join(ROOT, 'fixtures', 'pytest');
  const pluginDir = path.join(project, 'plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.copyFileSync(path.join(TEMPLATE_DIR, 'test-report-pytest.py'), path.join(pluginDir, 'colab_test_report.py'));
  write(path.join(project, 'tests', 'test_pass.py'), 'def test_ok():\n    assert True\n');
  write(
    path.join(project, 'tests', 'test_fail.py'),
    `def test_bad():\n    assert False, ${JSON.stringify(MARKER)}\n`
  );
  write(
    path.join(project, 'tests', 'test_skip.py'),
    'import pytest\npytestmark = pytest.mark.skip("all")\ndef test_never():\n    assert False\n'
  );
  write(
    path.join(project, 'tests', 'test_modskip.py'),
    'import pytest\npytest.skip("whole module", allow_module_level=True)\n'
  );
  write(
    path.join(project, 'tests', 'test_delay.py'),
    'import time\ntime.sleep(0.3)\ndef test_slow():\n    assert True\n'
  );
  write(
    path.join(project, 'tests', 'test_retry.py'),
    'import pytest\n_n = 0\n@pytest.mark.flaky(reruns=2)\ndef test_flaky():\n    global _n\n    _n += 1\n    assert _n > 1\n'
  );
  write(
    path.join(project, 'tests', 'test_load.py'),
    "raise RuntimeError('load boom')\n"
  );
  const template = path.join(TEMPLATE_DIR, 'test-report-pytest.py');
  const binary = path.join(RUNNERS_ROOT, 'py', 'bin', 'pytest');
  let mutantPluginSeq = 0;
  return {
    label: 'pytest',
    runnerFile: 'py',
    runner: 'pytest',
    project,
    template,
    templateExt: 'py',
    passFiles: ['tests/test_pass.py'],
    failFiles: ['tests/test_fail.py'],
    runWith(files, extraEnv = {}, templateOverride = null) {
      let moduleDir = pluginDir;
      if (templateOverride) {
        mutantPluginSeq += 1;
        moduleDir = path.join(ROOT, 'mutants', `pytest-plugin-${mutantPluginSeq}`);
        fs.mkdirSync(moduleDir, { recursive: true });
        fs.copyFileSync(templateOverride, path.join(moduleDir, 'colab_test_report.py'));
      }
      const env = { GITHUB_WORKSPACE: project, ...extraEnv };
      const merged = baseEnv(env);
      merged.PYTHONPATH = moduleDir;
      return execute(binary, ['-q', '-p', 'colab_test_report', ...files], { cwd: project, env: merged });
    },
    runXdist(files, extraEnv = {}) {
      const env = { GITHUB_WORKSPACE: project, ...extraEnv };
      const merged = baseEnv(env);
      merged.PYTHONPATH = pluginDir;
      return execute(binary, ['-q', '-p', 'colab_test_report', '-n', '2', ...files], {
        cwd: project,
        env: merged,
      });
    },
  };
}

function phpRunnerArgs(project, files, usePest, name) {
  const args = ['--configuration', 'phpunit.xml', '--no-coverage'];
  if (usePest) {
    // Pest resolves its tests directory from the Composer install root, not
    // the process cwd. Point it at this fixture's tests when the runner is shared.
    const testDirectory = path.relative(path.join(RUNNERS_ROOT, name), path.join(project, 'tests'));
    args.push(`--test-directory=${testDirectory}`);
  }
  return [...args, ...files];
}

function makePhpAdapter(name, label, usePest) {
  const project = path.join(ROOT, 'fixtures', `${label}-${name}`);
  const templateName = 'ColabTestReport.php';
  const templatePath = path.join(project, templateName);
  fs.mkdirSync(project, { recursive: true });
  fs.copyFileSync(path.join(TEMPLATE_DIR, 'test-report-phpunit.php'), templatePath);
  write(
    path.join(project, 'bootstrap.php'),
    "<?php\nrequire_once getenv('COLAB_TEST_REPORT_TEMPLATE') ?: __DIR__ . '/ColabTestReport.php';\n"
  );
  write(
    path.join(project, 'phpunit.xml'),
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<phpunit bootstrap="bootstrap.php">\n' +
      '  <testsuites><testsuite name="tests"><directory>tests</directory></testsuite></testsuites>\n' +
      '  <extensions><bootstrap class="ColabTestReportExtension"/></extensions>\n' +
      '</phpunit>\n'
  );
  if (usePest) {
    write(path.join(project, 'tests', 'Pest.php'), "<?php\n");
    write(path.join(project, 'tests', 'PassTest.php'), "<?php\ntest('ok', function () { expect(true)->toBeTrue(); });\n");
    write(
      path.join(project, 'tests', 'FailTest.php'),
      `<?php\ntest('bad', function () { throw new \\RuntimeException(${JSON.stringify(MARKER)}); });\n`
    );
    write(
      path.join(project, 'tests', 'SkipTest.php'),
      "<?php\ntest('skipped', function () { expect(true)->toBeTrue(); })->skip('not here');\n"
    );
    write(
      path.join(project, 'tests', 'DelayTest.php'),
      "<?php\nbeforeAll(function () { usleep(300000); });\ntest('slow', function () { expect(true)->toBeTrue(); });\n"
    );
  } else {
    write(
      path.join(project, 'tests', 'PassTest.php'),
      '<?php\nuse PHPUnit\\Framework\\TestCase;\nfinal class PassTest extends TestCase {\n    public function testOk(): void { $this->assertTrue(true); }\n}\n'
    );
    write(
      path.join(project, 'tests', 'FailTest.php'),
      `<?php\nuse PHPUnit\\Framework\\TestCase;\nfinal class FailTest extends TestCase {\n    public function testBad(): void { throw new \\RuntimeException(${JSON.stringify(MARKER)}); }\n}\n`
    );
    write(
      path.join(project, 'tests', 'SkipTest.php'),
      "<?php\nuse PHPUnit\\Framework\\TestCase;\nfinal class SkipTest extends TestCase {\n    public function testSkip(): void { $this->markTestSkipped('not here'); }\n}\n"
    );
    write(
      path.join(project, 'tests', 'BeforeFailTest.php'),
      "<?php\nuse PHPUnit\\Framework\\TestCase;\nfinal class BeforeFailTest extends TestCase {\n    public static function setUpBeforeClass(): void { throw new \\RuntimeException('hook boom'); }\n    public function testNever(): void { $this->assertTrue(true); }\n}\n"
    );
    write(
      path.join(project, 'tests', 'DelayTest.php'),
      "<?php\nuse PHPUnit\\Framework\\TestCase;\nfinal class DelayTest extends TestCase {\n    public static function setUpBeforeClass(): void { usleep(300000); }\n    public function testSlow(): void { $this->assertTrue(true); }\n}\n"
    );
    if (name === 'php13') {
      write(
        path.join(project, 'tests', 'RetryTest.php'),
        "<?php\nuse PHPUnit\\Framework\\TestCase;\nuse PHPUnit\\Framework\\Attributes\\Retry;\nfinal class RetryTest extends TestCase {\n    private static int $n = 0;\n    #[Retry(3)]\n    public function testFlaky(): void { self::$n += 1; $this->assertGreaterThan(1, self::$n); }\n}\n"
      );
    }
  }
  const binary = path.join(RUNNERS_ROOT, name, 'vendor', 'bin', usePest ? 'pest' : 'phpunit');
  return {
    label,
    runnerFile: name,
    runner: 'phpunit',
    project,
    template: templatePath,
    templateExt: 'php',
    phpVersion: name,
    usePest,
    passFiles: ['tests/PassTest.php'],
    failFiles: ['tests/FailTest.php'],
    runWith(files, extraEnv = {}, templateOverride = null) {
      const env = {
        GITHUB_WORKSPACE: project,
        COLAB_TEST_REPORT_TEMPLATE: templateOverride || templatePath,
        ...extraEnv,
      };
      return execute(binary, phpRunnerArgs(project, files, usePest, name), {
        cwd: project,
        env: baseEnv(env),
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Shared oracle checks (4 selection, 5 directory errors, 7 disabled, 6 faults)

function mutationSource(adapter, kind) {
  const source = fs.readFileSync(adapter.template, 'utf8');
  let next = null;
  if (adapter.runner === 'node') {
    if (kind === 'hook') {
      next = source.replace(
        '  const file = resolveAbs(d.file);',
        "  throw new Error('planted hook');\n  const file = resolveAbs(d.file);"
      );
    } else {
      next = source.replace(
        '  const problem = dirProblem(state.dir);',
        "  throw new Error('planted write');\n  const problem = dirProblem(state.dir);"
      );
    }
  } else if (adapter.runner === 'vitest') {
    if (kind === 'hook') {
      next = source.replace(
        '      recordModules(state, testModules);',
        "      throw new Error('planted hook');\n      recordModules(state, testModules);"
      );
    } else {
      next = source.replace(
        '  const problem = dirProblem(state.dir);',
        "  throw new Error('planted write');\n  const problem = dirProblem(state.dir);"
      );
    }
  } else if (adapter.runner === 'jest') {
    if (kind === 'hook') {
      next = source.replace(
        '      recordResult(state, testResult);',
        "      throw new Error('planted hook');\n      recordResult(state, testResult);"
      );
    } else {
      next = source.replace(
        '  const problem = dirProblem(state.dir);',
        "  throw new Error('planted write');\n  const problem = dirProblem(state.dir);"
      );
    }
  } else if (adapter.runner === 'pytest') {
    if (kind === 'hook') {
      next = source.replace(
        '        entry["reports"] += 1',
        '        raise RuntimeError("planted hook")\n        entry["reports"] += 1'
      );
    } else {
      next = source.replace(
        '    problem = _dir_problem(state["dir"])',
        '    raise RuntimeError("planted write")\n    problem = _dir_problem(state["dir"])'
      );
    }
  } else {
    if (kind === 'hook') {
      next = source.replace(
        '    private function onPassed(\\PHPUnit\\Event\\Event $event): void\n    {',
        "    private function onPassed(\\PHPUnit\\Event\\Event $event): void\n    {\n        throw new \\RuntimeException('planted hook');"
      );
    } else {
      next = source.replace(
        "        $problem = $this->dirProblem((string) $this->state['dir']);",
        "        throw new \\RuntimeException('planted write');\n        $problem = $this->dirProblem((string) $this->state['dir']);"
      );
    }
  }
  assert.notStrictEqual(next, source, `${adapter.label}: ${kind} mutation point found in template`);
  return next;
}

function mutantTemplate(adapter, kind) {
  mutantSeq += 1;
  const file = path.join(
    ROOT,
    'mutants',
    `${adapter.label.replace(/[^A-Za-z0-9_.-]/g, '-')}-${mutantSeq}.${adapter.templateExt}`
  );
  write(file, mutationSource(adapter, kind));
  return file;
}

function registerStandard(adapter) {
  const { label } = adapter;

  test(`${label}: oracle 4 selection table and ids`, () => {
    const base = baseline(adapter);
    const cases = [
      {
        name: 'selected-true',
        env: () => ({ GITHUB_OUTPUT: selectionFile('selected-true', 'selected=true\n') }),
        selection: 'selected',
        reason: 'marked',
      },
      {
        name: 'selected-false',
        env: () => ({
          GITHUB_OUTPUT: selectionFile('selected-false', 'selected=false\r\n'),
          COLAB_SELECT_BASE: 'origin/main',
        }),
        selection: 'full',
        reason: 'reported',
      },
      {
        name: 'base-no-report',
        env: () => ({
          GITHUB_OUTPUT: selectionFile('base-no-report', 'other=1\n'),
          COLAB_SELECT_BASE: 'origin/main',
        }),
        selection: 'selected',
        reason: 'base-no-report',
      },
      {
        name: 'no-report',
        env: () => ({}),
        selection: 'full',
        reason: 'no-report',
      },
      {
        name: 'unreadable-report-with-base',
        env: () => ({
          GITHUB_OUTPUT: path.join(ROOT, 'does-not-exist', `selection-${label}.txt`),
          COLAB_SELECT_BASE: 'origin/main',
        }),
        selection: 'full',
        reason: 'no-report',
      },
    ];
    for (const item of cases) {
      const out = mkout(`sel-${item.name}`);
      const res = adapter.runWith(adapter.passFiles, { COLAB_TEST_REPORT_DIR: out, ...item.env() });
      assert.strictEqual(res.status, base.pass.status, `${item.name}: exit code`);
      const report = readReport(out);
      assert.strictEqual(report.lines.length, 1, `${item.name}: one line`);
      const record = report.records[0];
      assertIds(record, adapter.runner);
      assert.strictEqual(record.selection, item.selection, `${item.name}: selection`);
      assert.strictEqual(record.reason, item.reason, `${item.name}: reason`);
      assert.strictEqual(record.result, 'pass', `${item.name}: result`);
      assert.strictEqual(noticeLines(res).length, 0, `${item.name}: no notice`);
    }
  });

  test(`${label}: oracle 5 folder errors keep exit code, write nothing, one notice`, () => {
    const base = baseline(adapter);

    const missing = path.join(ROOT, 'missing-dirs', `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    assert.strictEqual(fs.existsSync(missing), false);
    for (const [kind, res] of [
      ['pass', adapter.runWith(adapter.passFiles, { COLAB_TEST_REPORT_DIR: missing })],
      ['fail', adapter.runWith(adapter.failFiles, { COLAB_TEST_REPORT_DIR: missing })],
    ]) {
      assert.strictEqual(res.status, base[kind].status, `missing ${kind}: same exit code`);
      assert.strictEqual(fs.existsSync(missing), false, `missing ${kind}: folder is not created`);
      const notices = noticeLines(res);
      assert.strictEqual(notices.length, 1, `missing ${kind}: one notice (${res.output})`);
      assert.match(notices[0], /^::notice title=test-report::folder-missing ENOENT$/);
    }

    const notWritable = mkout('not-writable');
    fs.chmodSync(notWritable, 0o555);
    try {
      for (const [kind, res] of [
        ['pass', adapter.runWith(adapter.passFiles, { COLAB_TEST_REPORT_DIR: notWritable })],
        ['fail', adapter.runWith(adapter.failFiles, { COLAB_TEST_REPORT_DIR: notWritable })],
      ]) {
        assert.strictEqual(res.status, base[kind].status, `not-writable ${kind}: same exit code`);
        assert.deepStrictEqual(fs.readdirSync(notWritable), [], `not-writable ${kind}: no file`);
        const notices = noticeLines(res);
        assert.strictEqual(notices.length, 1, `not-writable ${kind}: one notice (${res.output})`);
        assert.match(notices[0], /^::notice title=test-report::folder-not-writable EACCES$/);
      }
    } finally {
      fs.chmodSync(notWritable, 0o755);
    }

    const relativeOut = `relative-out-${label.replace(/[^A-Za-z0-9-]/g, '-')}`;
    const relative = adapter.runWith(adapter.passFiles, { COLAB_TEST_REPORT_DIR: relativeOut });
    assert.strictEqual(relative.status, base.pass.status, 'relative: same exit code');
    assert.strictEqual(fs.existsSync(path.join(adapter.project, relativeOut)), false, 'relative: nothing created');
    assert.strictEqual(noticeLines(relative).length, 1, 'relative: one notice');
    assert.match(noticeLines(relative)[0], /^::notice title=test-report::folder-relative$/);

    const notDir = path.join(ROOT, 'not-a-dir', `${label}.txt`);
    write(notDir, 'keep\n');
    const notDirRes = adapter.runWith(adapter.passFiles, { COLAB_TEST_REPORT_DIR: notDir });
    assert.strictEqual(notDirRes.status, base.pass.status, 'not-dir: same exit code');
    assert.strictEqual(fs.readFileSync(notDir, 'utf8'), 'keep\n', 'not-dir: file untouched');
    assert.strictEqual(noticeLines(notDirRes).length, 1, 'not-dir: one notice');
    assert.match(noticeLines(notDirRes)[0], /^::notice title=test-report::folder-not-dir ENOTDIR$/);
  });

  test(`${label}: oracle 7 unset and empty folder are silent, no file, same exit code`, () => {
    const base = baseline(adapter);
    for (const [kind, files] of [
      ['pass', adapter.passFiles],
      ['fail', adapter.failFiles],
    ]) {
      for (const mode of ['unset', 'empty']) {
        const res = adapter.runWith(files, mode === 'empty' ? { COLAB_TEST_REPORT_DIR: '' } : {});
        assert.strictEqual(res.status, base[kind].status, `${kind}/${mode}: same exit code`);
        assert.strictEqual(noticeLines(res).length, 0, `${kind}/${mode}: no notice (${res.output})`);
      }
    }
  });

  test(`${label}: oracle 6 a reporter fault keeps exit code, writes no file, one notice`, () => {
    const base = baseline(adapter);
    for (const kind of ['hook', 'write']) {
      const out = mkout(`fault-${kind}`);
      const res = adapter.runWith(adapter.passFiles, { COLAB_TEST_REPORT_DIR: out }, mutantTemplate(adapter, kind));
      assert.strictEqual(res.status, base.pass.status, `${kind}: same exit code`);
      assert.deepStrictEqual(fs.readdirSync(out), [], `${kind}: no file`);
      const notices = noticeLines(res);
      assert.strictEqual(notices.length, 1, `${kind}: one notice (${res.output})`);
      assert.match(notices[0], /^::notice title=test-report::internal-error [A-Za-z0-9_.-]+$/);
    }
  });
}

// ---------------------------------------------------------------------------
// Node

const nodeAdapter = makeNodeAdapter();
registerStandard(nodeAdapter);

test('node: oracle 2 results and times on real node:test output', () => {
  const adapter = nodeAdapter;
  const out = mkout('node-core');
  const res = adapter.runWith(
    [
      'tests/pass.test.mjs',
      'tests/fail.test.mjs',
      'tests/skip.test.mjs',
      'tests/load.test.mjs',
      'tests/delay.test.mjs',
    ],
    { COLAB_TEST_REPORT_DIR: out }
  );
  assert.notStrictEqual(res.status, 0);
  const report = readReport(out);
  assert.strictEqual(report.jsonFiles.length, 1);
  assert.strictEqual(report.lines.length, 5);
  assert.ok(!report.contents.includes(adapter.project), 'no absolute path');
  const records = byFile(report);
  for (const record of records.values()) {
    assertIds(record, 'node');
    assert.strictEqual(record.retries, null);
    assert.strictEqual(record.selection, 'full');
    assert.strictEqual(record.reason, 'no-report');
  }
  const pass = records.get('tests/pass.test.mjs');
  assert.strictEqual(pass.result, 'pass');
  assert.equal(typeof pass.setup_ms, 'number');
  assert.equal(typeof pass.duration_ms, 'number');
  const fail = records.get('tests/fail.test.mjs');
  assert.strictEqual(fail.result, 'fail');
  const skip = records.get('tests/skip.test.mjs');
  assert.strictEqual(skip.result, 'skip');
  const load = records.get('tests/load.test.mjs');
  assert.strictEqual(load.result, 'fail');
  assert.strictEqual(load.setup_ms, null);
  const delay = records.get('tests/delay.test.mjs');
  assert.strictEqual(delay.result, 'pass');
  assert.ok(delay.setup_ms >= 250, `delay setup ${delay.setup_ms}`);
  assert.ok(delay.duration_ms >= delay.setup_ms);
  assertNoMarker(report, res);
  assert.strictEqual(noticeLines(res).length, 0);
});

test('node: oracle 9 no-isolation emits one notice instead of unreliable lines', () => {
  const adapter = nodeAdapter;
  const out = mkout('node-no-isolation');
  const res = adapter.runWith(
    ['--experimental-test-isolation=none', 'tests/pass.test.mjs', 'tests/fail.test.mjs'],
    { COLAB_TEST_REPORT_DIR: out }
  );
  assert.strictEqual(reportFiles(out).length, 0);
  const notices = noticeLines(res);
  assert.strictEqual(notices.length, 1, res.output);
  assert.match(notices[0], /^::notice title=test-report::no-isolation$/);
});

// ---------------------------------------------------------------------------
// Vitest

function registerVitest(name, label) {
  const rel = 'node_modules/vitest/vitest.mjs';
  if (!hasRunner(name, rel)) {
    registerMissing(label, name, rel);
    return;
  }
  const adapter = makeVitestAdapter(name, label);
  registerStandard(adapter);

  test(`${label}: oracle 2 results, times and retries`, () => {
    const out = mkout(`${label}-core`);
    const res = adapter.runWith(
      [
        'tests/pass.test.js',
        'tests/fail.test.js',
        'tests/skip.test.js',
        'tests/load.test.js',
        'tests/before.test.js',
        'tests/delay.test.js',
        'tests/retry.test.js',
      ],
      { COLAB_TEST_REPORT_DIR: out }
    );
    assert.notStrictEqual(res.status, 0);
    const report = readReport(out);
    assert.strictEqual(report.jsonFiles.length, 1);
    assert.strictEqual(report.lines.length, 7);
    assert.ok(!report.contents.includes(adapter.project), 'no absolute path');
    const records = byFile(report);
    for (const record of records.values()) {
      assertIds(record, 'vitest');
      assert.strictEqual(record.selection, 'full');
      assert.strictEqual(record.reason, 'no-report');
    }
    const pass = records.get('tests/pass.test.js');
    assert.strictEqual(pass.result, 'pass');
    assert.strictEqual(pass.retries, 0);
    assert.equal(typeof pass.setup_ms, 'number');
    assert.equal(typeof pass.duration_ms, 'number');
    assert.strictEqual(records.get('tests/fail.test.js').result, 'fail');
    assert.strictEqual(records.get('tests/skip.test.js').result, 'skip');
    const load = records.get('tests/load.test.js');
    assert.strictEqual(load.result, 'fail');
    assert.strictEqual(load.duration_ms, null);
    assert.strictEqual(load.setup_ms, null);
    assert.strictEqual(load.retries, 0);
    assert.strictEqual(records.get('tests/before.test.js').result, 'fail');
    const delay = records.get('tests/delay.test.js');
    assert.strictEqual(delay.result, 'pass');
    assert.ok(delay.setup_ms >= 250, `delay setup ${delay.setup_ms}`);
    assert.ok(delay.duration_ms >= delay.setup_ms);
    const retry = records.get('tests/retry.test.js');
    assert.strictEqual(retry.result, 'pass');
    assert.strictEqual(retry.retries, 1);
    assertNoMarker(report, res);
    assert.strictEqual(noticeLines(res).length, 0);
  });
}

registerVitest('vitest3', 'vitest3');
registerVitest('vitest5', 'vitest5');

// ---------------------------------------------------------------------------
// Jest

function registerJest(name, label) {
  const rel = 'node_modules/jest/bin/jest.js';
  if (!hasRunner(name, rel)) {
    registerMissing(label, name, rel);
    return;
  }
  const adapter = makeJestAdapter(name, label);
  registerStandard(adapter);

  test(`${label}: oracle 2 results, times and retries`, () => {
    const out = mkout(`${label}-core`);
    const res = adapter.runWith(
      [
        'tests/pass.test.js',
        'tests/fail.test.js',
        'tests/skip.test.js',
        'tests/load.test.js',
        'tests/retry.test.js',
      ],
      { COLAB_TEST_REPORT_DIR: out }
    );
    assert.notStrictEqual(res.status, 0);
    const report = readReport(out);
    assert.strictEqual(report.jsonFiles.length, 1);
    assert.strictEqual(report.lines.length, 5);
    assert.ok(!report.contents.includes(adapter.project), 'no absolute path');
    const records = byFile(report);
    for (const record of records.values()) {
      assertIds(record, 'jest');
      assert.strictEqual(record.selection, 'full');
      assert.strictEqual(record.reason, 'no-report');
    }
    const pass = records.get('tests/pass.test.js');
    assert.strictEqual(pass.result, 'pass');
    assert.equal(typeof pass.duration_ms, 'number');
    if (name === 'jest29') assert.strictEqual(pass.setup_ms, null);
    else assert.equal(typeof pass.setup_ms, 'number');
    assert.strictEqual(records.get('tests/fail.test.js').result, 'fail');
    assert.strictEqual(records.get('tests/skip.test.js').result, 'skip');
    const load = records.get('tests/load.test.js');
    assert.strictEqual(load.result, 'fail');
    assert.strictEqual(load.duration_ms, null);
    assert.strictEqual(load.setup_ms, null);
    const retry = records.get('tests/retry.test.js');
    assert.strictEqual(retry.result, 'pass');
    assert.strictEqual(retry.retries, 1);
    assertNoMarker(report, res);
    assert.strictEqual(noticeLines(res).length, 0);

    const delayOut = mkout(`${label}-delay`);
    const delayRes = adapter.runDelay({ COLAB_TEST_REPORT_DIR: delayOut });
    assert.strictEqual(delayRes.status, 0, delayRes.output);
    const delayReport = readReport(delayOut);
    assert.strictEqual(delayReport.lines.length, 1);
    const delay = delayReport.records[0];
    assert.strictEqual(delay.result, 'pass');
    assert.ok(delay.duration_ms >= 250, `delay duration ${delay.duration_ms}`);
    if (name === 'jest29') assert.strictEqual(delay.setup_ms, null);
    else {
      assert.equal(typeof delay.setup_ms, 'number');
      assert.ok(delay.setup_ms >= 250, `delay setup ${delay.setup_ms}`);
      assert.ok(delay.duration_ms >= delay.setup_ms);
    }
  });
}

registerJest('jest29', 'jest29');
registerJest('jest30', 'jest30');

// ---------------------------------------------------------------------------
// pytest

function registerPytest() {
  const rel = 'bin/pytest';
  if (!hasRunner('py', rel)) {
    registerMissing('pytest', 'py', rel);
    return;
  }
  const adapter = makePytestAdapter();
  registerStandard(adapter);

  test('pytest: oracle 2 results, times and retries', () => {
    const out = mkout('pytest-core');
    const res = adapter.runWith(
      [
        'tests/test_pass.py',
        'tests/test_fail.py',
        'tests/test_skip.py',
        'tests/test_modskip.py',
        'tests/test_delay.py',
        'tests/test_retry.py',
      ],
      { COLAB_TEST_REPORT_DIR: out }
    );
    assert.notStrictEqual(res.status, 0);
    const report = readReport(out);
    assert.strictEqual(report.jsonFiles.length, 1);
    assert.strictEqual(report.lines.length, 6);
    assert.ok(!report.contents.includes(adapter.project), 'no absolute path');
    const records = byFile(report);
    for (const record of records.values()) {
      assertIds(record, 'pytest');
      assert.strictEqual(record.selection, 'full');
      assert.strictEqual(record.reason, 'no-report');
    }
    const pass = records.get('tests/test_pass.py');
    assert.strictEqual(pass.result, 'pass');
    assert.equal(typeof pass.setup_ms, 'number');
    assert.equal(typeof pass.duration_ms, 'number');
    assert.strictEqual(pass.retries, 0);
    assert.strictEqual(records.get('tests/test_fail.py').result, 'fail');
    assert.strictEqual(records.get('tests/test_skip.py').result, 'skip');
    assert.strictEqual(records.get('tests/test_modskip.py').result, 'skip');
    const delay = records.get('tests/test_delay.py');
    assert.strictEqual(delay.result, 'pass');
    assert.ok(delay.setup_ms >= 250, `delay setup ${delay.setup_ms}`);
    assert.ok(delay.duration_ms >= delay.setup_ms);
    const retry = records.get('tests/test_retry.py');
    assert.strictEqual(retry.result, 'pass');
    assert.strictEqual(retry.retries, 1);
    assertNoMarker(report, res);
    assert.strictEqual(noticeLines(res).length, 0);
  });

  test('pytest: oracle 2 load failure gives one fail line and interrupts the session', () => {
    const out = mkout('pytest-load');
    const res = adapter.runWith(['tests/test_load.py', 'tests/test_pass.py'], { COLAB_TEST_REPORT_DIR: out });
    assert.notStrictEqual(res.status, 0);
    const report = readReport(out);
    assert.strictEqual(report.lines.length, 1);
    const load = byFile(report).get('tests/test_load.py');
    assert.ok(load, 'load line present');
    assertIds(load, 'pytest');
    assert.strictEqual(load.result, 'fail');
    assert.strictEqual(load.duration_ms, null);
    assert.strictEqual(load.setup_ms, null);
    assert.strictEqual(load.retries, 0);
    assert.strictEqual(byFile(report).has('tests/test_pass.py'), false, 'session interrupted');
  });

  test('pytest: oracle 3 xdist writes one file and one line per test file', () => {
    const out = mkout('pytest-xdist');
    const res = adapter.runXdist(
      ['tests/test_pass.py', 'tests/test_fail.py', 'tests/test_skip.py'],
      { COLAB_TEST_REPORT_DIR: out }
    );
    assert.notStrictEqual(res.status, 0);
    const report = readReport(out);
    assert.strictEqual(report.jsonFiles.length, 1);
    assert.strictEqual(report.lines.length, 3);
    const records = byFile(report);
    for (const file of ['tests/test_pass.py', 'tests/test_fail.py', 'tests/test_skip.py']) {
      assert.ok(records.has(file), `xdist line for ${file}`);
    }
    assert.strictEqual(records.get('tests/test_pass.py').result, 'pass');
    assert.strictEqual(records.get('tests/test_fail.py').result, 'fail');
    assert.strictEqual(records.get('tests/test_skip.py').result, 'skip');
    assert.ok(!report.contents.includes(adapter.project), 'no absolute path');
  });
}

registerPytest();

// ---------------------------------------------------------------------------
// PHPUnit and Pest

function registerPhp(name, label, usePest) {
  const rel = `vendor/bin/${usePest ? 'pest' : 'phpunit'}`;
  if (!hasRunner(name, rel)) {
    registerMissing(label, name, rel);
    return;
  }
  const adapter = makePhpAdapter(name, label, usePest);
  registerStandard(adapter);

  test(`${label}: oracle 2 results and times`, () => {
    const out = mkout(`${label}-core`);
    const files = ['tests/PassTest.php', 'tests/FailTest.php', 'tests/SkipTest.php', 'tests/DelayTest.php'];
    if (!usePest) files.push('tests/BeforeFailTest.php');
    if (!usePest && name === 'php13') files.push('tests/RetryTest.php');
    const res = adapter.runWith(files, { COLAB_TEST_REPORT_DIR: out });
    assert.notStrictEqual(res.status, 0);
    const report = readReport(out);
    assert.strictEqual(report.jsonFiles.length, 1);
    assert.strictEqual(report.lines.length, files.length);
    assert.ok(!report.contents.includes(adapter.project), 'no absolute path');
    const records = byFile(report);
    for (const record of records.values()) {
      assertIds(record, 'phpunit');
      assert.strictEqual(record.selection, 'full');
      assert.strictEqual(record.reason, 'no-report');
    }
    const pass = records.get('tests/PassTest.php');
    assert.strictEqual(pass.result, 'pass');
    assert.equal(typeof pass.setup_ms, 'number');
    assert.equal(typeof pass.duration_ms, 'number');
    if (usePest && name === 'php13') assert.strictEqual(pass.retries, 0);
    else if (usePest || name === 'php11') assert.strictEqual(pass.retries, null);
    else assert.equal(typeof pass.retries, 'number');
    assert.strictEqual(records.get('tests/FailTest.php').result, 'fail');
    assert.strictEqual(records.get('tests/SkipTest.php').result, 'skip');
    const delay = records.get('tests/DelayTest.php');
    assert.strictEqual(delay.result, 'pass');
    assert.ok(delay.setup_ms >= 250, `delay setup ${delay.setup_ms}`);
    assert.ok(delay.duration_ms >= delay.setup_ms);
    if (!usePest) {
      assert.strictEqual(records.get('tests/BeforeFailTest.php').result, 'fail');
      if (name === 'php13') {
        const retry = records.get('tests/RetryTest.php');
        assert.strictEqual(retry.result, 'pass');
        assert.strictEqual(retry.retries, 1);
      }
    }
    assertNoMarker(report, res);
    assert.strictEqual(noticeLines(res).length, 0);
  });

  test(`${label}: oracle 2 load failure keeps the never-red rule`, () => {
    const broken = path.join(ROOT, 'fixtures', `broken-${label}-${name}`);
    fs.cpSync(adapter.project, broken, { recursive: true });
    write(path.join(broken, 'tests', 'BrokenTest.php'), "<?php\nthrow new \\RuntimeException('load boom');\n");
    const brokenAdapter = {
      ...adapter,
      project: broken,
      runWith(files, extraEnv = {}) {
        const env = {
          GITHUB_WORKSPACE: broken,
          COLAB_TEST_REPORT_TEMPLATE: path.join(broken, 'ColabTestReport.php'),
          ...extraEnv,
        };
        const binaryName = usePest ? 'pest' : 'phpunit';
        return execute(
          path.join(RUNNERS_ROOT, name, 'vendor', 'bin', binaryName),
          phpRunnerArgs(broken, files, usePest, name),
          { cwd: broken, env: baseEnv(env) }
        );
      },
    };
    const files = ['tests/BrokenTest.php', 'tests/PassTest.php'];
    const plain = brokenAdapter.runWith(files, {});
    const out = mkout(`${label}-load`);
    const withReporter = brokenAdapter.runWith(files, { COLAB_TEST_REPORT_DIR: out });
    assert.notStrictEqual(plain.status, 0, 'load failure without reporter is red');
    assert.strictEqual(withReporter.status, plain.status, 'reporter keeps load-failure exit code');
    assert.strictEqual(reportFiles(out).length, 0, 'no report file on aborted run');
    assert.strictEqual(noticeLines(withReporter).length, 0, 'no notice on clean abort');
  });
}

registerPhp('php11', 'phpunit11', false);
registerPhp('php13', 'phpunit13', false);
registerPhp('php11', 'pest11', true);
registerPhp('php13', 'pest13', true);

// ---------------------------------------------------------------------------
// Oracle 1: the documented example is the real record format.

test('docs: ci-lanes example record has the exact key order', () => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'docs', 'ci-lanes.md'), 'utf8');
  const line = doc
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('{"v":1,"runner":"'));
  assert.ok(line, 'example JSON line present in tools/docs/ci-lanes.md');
  const record = JSON.parse(line);
  assert.deepStrictEqual(Object.keys(record), KEYS);
  assert.strictEqual(record.v, 1);
  assert.equal(typeof record.file, 'string');
  assert.ok(!path.isAbsolute(record.file));
});
