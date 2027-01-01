<?php
// colab test report - PHPUnit / Pest extension. Format version 1.
//
// WHAT IT DOES. With COLAB_TEST_REPORT_DIR set, writes one JSON line per test file at the end of
// the run: v, runner, repo, run, attempt, job, file, result, duration_ms, setup_ms, retries,
// selection, reason. Unset or empty: nothing is written and no notice is printed. Lines are held
// in memory and written once (temp file in the same folder, then rename). A report never changes
// the job's result: every hook body and the final write are guarded; the first error turns the
// reporter off and prints one `::notice title=test-report::<reason>` line, never a path or message.
//
// TESTED ON: PHPUnit 11.5.56 with Pest 3.8.7, and PHPUnit 13.4.7 with Pest 5.5.0, on PHP 8.5.
// PHPUnit 12 is not tested.
//
// WIRING. Copy this file into the repo (e.g. `.github/test-report/ColabTestReport.php`), add it
// to Composer's `autoload-dev.files` (and run `composer dump-autoload`), then list the extension
// in `phpunit.xml`:
//
//   "autoload-dev": { "files": [".github/test-report/ColabTestReport.php"] }
//
//   <extensions>
//     <bootstrap class="ColabTestReportExtension"/>
//   </extensions>
//
// `COLAB_TEST_REPORT_DIR` must be an absolute path to an existing writable folder; the extension
// never creates it. A job inside `container:` does not see the variable. It works for Pest too,
// which runs on the same extension API.
//
// WHAT IS NOT MEASURED. A file that fails to load aborts the whole PHPUnit/Pest run: no report is
// written. Parallel PHP runs (`--parallel`) are not supported. `setup_ms` is the class suite
// start to the first test start (which includes setUpBeforeClass/beforeAll) plus each prepared
// test's prepare time. `duration_ms` is the class suite start to the last test's finish; with no
// tests (a before-all failure) it is the class suite's own time. Retries count failed attempts
// on PHPUnit 13 and are null on PHPUnit 11 (and PHPUnit 12, untested). Pest's real file is read
// from the generated class's static `$__filename`. A cancelled or killed job leaves no report.
// This reporter is not timed on a real suite: the handbook has none for PHPUnit/Pest.

final class ColabTestReportTracer implements \PHPUnit\Event\Tracer\Tracer
{
    /** @var array<string, mixed> */
    private array $state;

    /** @var array<string, string> */
    private array $handlers = [];

    /** @var list<array<string, mixed>> */
    private array $stack = [];

    public function __construct()
    {
        $rawDir = getenv('COLAB_TEST_REPORT_DIR');
        $dir = ($rawDir === false || $rawDir === '') ? null : $rawDir;
        $attemptsSupported = class_exists('PHPUnit\\Event\\Test\\AttemptFailed')
            || class_exists('PHPUnit\\Event\\Test\\AttemptErrored');

        $this->state = [
            'enabled' => $dir !== null,
            'dir' => $dir,
            'off' => false,
            'fault' => null,
            'writeError' => null,
            'problem' => null,
            'finished' => false,
            'attemptsSupported' => $attemptsSupported,
            'records' => [],
        ];

        $map = [
            'PHPUnit\\Event\\TestSuite\\Started' => 'onSuiteStarted',
            'PHPUnit\\Event\\TestSuite\\Finished' => 'onSuiteFinished',
            'PHPUnit\\Event\\TestRunner\\Finished' => 'onRunnerFinished',
            'PHPUnit\\Event\\Test\\PreparationStarted' => 'onPrepStarted',
            'PHPUnit\\Event\\Test\\Prepared' => 'onPrepared',
            'PHPUnit\\Event\\Test\\Finished' => 'onTestFinished',
            'PHPUnit\\Event\\Test\\Passed' => 'onPassed',
            'PHPUnit\\Event\\Test\\MarkedIncomplete' => 'onIncomplete',
            'PHPUnit\\Event\\Test\\Failed' => 'onFailed',
            'PHPUnit\\Event\\Test\\Errored' => 'onErrored',
            'PHPUnit\\Event\\Test\\Skipped' => 'onSkipped',
            'PHPUnit\\Event\\Test\\PreparationFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\PreparationErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\BeforeFirstTestMethodErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\BeforeFirstTestMethodFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\BeforeTestMethodErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\BeforeTestMethodFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\AfterTestMethodErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\AfterTestMethodFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\AfterLastTestMethodErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\AfterLastTestMethodFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\PreConditionErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\PreConditionFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\PostConditionErrored' => 'onHookFail',
            'PHPUnit\\Event\\Test\\PostConditionFailed' => 'onHookFail',
            'PHPUnit\\Event\\Test\\AttemptFailed' => 'onAttempt',
            'PHPUnit\\Event\\Test\\AttemptErrored' => 'onAttempt',
        ];
        foreach ($map as $class => $method) {
            if (class_exists($class)) {
                $this->handlers[$class] = $method;
            }
        }
    }

    public function trace(\PHPUnit\Event\Event $event): void
    {
        try {
            if (!$this->state['enabled']) {
                return;
            }
            $class = get_class($event);
            if ($class === 'PHPUnit\\Event\\TestRunner\\Finished') {
                if (!$this->state['off'] && $this->state['fault'] === null) {
                    try {
                        $this->finalize();
                    } catch (\Throwable $error) {
                        $this->fail($error);
                        $this->emitFaultNotice();
                    }
                } else {
                    if (!$this->state['finished']) {
                        $this->state['finished'] = true;
                        $this->emitFaultNotice();
                    }
                }
                return;
            }
            if ($this->state['off'] || $this->state['fault'] !== null) {
                return;
            }
            if (!isset($this->handlers[$class])) {
                return;
            }
            try {
                $method = $this->handlers[$class];
                $this->$method($event);
            } catch (\Throwable $error) {
                $this->fail($error);
            }
        } catch (\Throwable $error) {
            $this->fail($error);
            if (!$this->state['finished']) {
                $this->state['finished'] = true;
                $this->emitFaultNotice();
            }
        }
    }

    private function fail(\Throwable $error): void
    {
        if ($this->state['fault'] === null) {
            $this->state['fault'] = $this->errorCode($error);
        }
        $this->state['off'] = true;
    }

    private function errorCode(\Throwable $error): string
    {
        $raw = $error->getCode();
        if (is_int($raw)) {
            $raw = $raw === 0 ? '' : (string) $raw;
        }
        if (!is_string($raw) || $raw === '') {
            $class = get_class($error);
            $pos = strrpos($class, '\\');
            $raw = $pos === false ? $class : substr($class, $pos + 1);
        }
        $clean = preg_replace('/[^A-Za-z0-9_.-]/', '_', $raw);
        if (!is_string($clean) || $clean === '') {
            return 'UNKNOWN';
        }
        return substr($clean, 0, 40);
    }

    private function emitFaultNotice(): void
    {
        if ($this->state['fault'] !== null) {
            $this->notice('internal-error ' . $this->state['fault']);
        } else {
            $this->notice('internal-error UNKNOWN');
        }
    }

    private function notice(string $reason): void
    {
        try {
            if (defined('STDOUT')) {
                fwrite(STDOUT, "\n::notice title=test-report::" . $reason . "\n");
                fflush(STDOUT);
            }
        } catch (\Throwable $ignored) {
        }
    }

    private function envOrNull(string $name): ?string
    {
        $value = getenv($name);
        if ($value === false || $value === '') {
            return null;
        }
        return $value;
    }

    private function attemptValue(): ?int
    {
        $raw = $this->envOrNull('GITHUB_RUN_ATTEMPT');
        if ($raw !== null && preg_match('/^\d+$/', $raw) === 1) {
            return (int) $raw;
        }
        return null;
    }

    private function eventTime(\PHPUnit\Event\Event $event): ?float
    {
        if (!method_exists($event, 'telemetryInfo')) {
            return null;
        }
        $info = $event->telemetryInfo();
        if (!is_object($info) || !method_exists($info, 'time')) {
            return null;
        }
        $time = $info->time();
        if (!is_object($time) || !method_exists($time, 'seconds') || !method_exists($time, 'nanoseconds')) {
            return null;
        }
        return (float) $time->seconds() + ((float) $time->nanoseconds() / 1e9);
    }

    private function activeClassIndex(): ?int
    {
        for ($i = count($this->stack) - 1; $i >= 0; $i--) {
            if (!empty($this->stack[$i]['isClass'])) {
                return $i;
            }
        }
        return null;
    }

    private function onSuiteStarted(\PHPUnit\Event\Event $event): void
    {
        $suite = method_exists($event, 'testSuite') ? $event->testSuite() : null;
        $isClass = false;
        if (is_object($suite) && method_exists($suite, 'isForTestClass')) {
            $isClass = $suite->isForTestClass() === true;
        }
        if (!$isClass) {
            $this->stack[] = ['isClass' => false];
            return;
        }
        $now = $this->eventTime($event);
        $className = null;
        if (method_exists($suite, 'className')) {
            $candidate = $suite->className();
            if (is_string($candidate) && $candidate !== '') {
                $className = $candidate;
            }
        }
        $file = $this->resolveClassFile($suite, $className);
        $this->stack[] = [
            'isClass' => true,
            'start' => $now,
            'firstPrepStart' => null,
            'prepStart' => null,
            'prepareSum' => 0.0,
            'lastTestFinish' => null,
            'ran' => false,
            'failed' => false,
            'retries' => 0,
            'file' => $file,
        ];
    }

    private function resolveClassFile(object $suite, ?string $className): ?string
    {
        if ($className !== null && class_exists($className)) {
            try {
                $reflection = new \ReflectionClass($className);
                if ($reflection->hasProperty('__filename')) {
                    $property = $reflection->getProperty('__filename');
                    if (method_exists($property, 'setAccessible')) {
                        try {
                            $property->setAccessible(true);
                        } catch (\Throwable $ignored) {
                        }
                    }
                    if ($property->isStatic()) {
                        $value = $property->getValue();
                        if (is_string($value) && $value !== '') {
                            return $value;
                        }
                    }
                }
            } catch (\Throwable $ignored) {
            }
        }
        if (method_exists($suite, 'file')) {
            $file = $suite->file();
            if (is_string($file) && $file !== '') {
                return $file;
            }
        }
        return null;
    }

    private function onSuiteFinished(\PHPUnit\Event\Event $event): void
    {
        $entry = array_pop($this->stack);
        if (!is_array($entry) || empty($entry['isClass'])) {
            return;
        }
        $file = $entry['file'];
        if (!is_string($file) || $file === '') {
            return;
        }
        $end = $this->eventTime($event);
        $start = $entry['start'];
        $lastFinish = $entry['lastTestFinish'];
        $durationRaw = null;
        if ($start !== null) {
            if ($lastFinish !== null) {
                $durationRaw = $lastFinish - $start;
            } elseif ($end !== null) {
                $durationRaw = $end - $start;
            }
        }
        $setupRaw = null;
        if ($start !== null && $entry['firstPrepStart'] !== null) {
            $setupRaw = ($entry['firstPrepStart'] - $start) + $entry['prepareSum'];
        }
        $duration = $durationRaw === null ? null : max(0, (int) round($durationRaw * 1000));
        $setup = $setupRaw === null ? null : max(0, (int) round($setupRaw * 1000));
        if ($duration !== null && $setup !== null && $duration < $setup) {
            $duration = $setup;
        }
        $failed = $entry['failed'];
        $result = $failed ? 'fail' : ($entry['ran'] ? 'pass' : 'skip');
        $retries = $this->state['attemptsSupported'] ? (int) $entry['retries'] : null;
        $this->state['records'][] = [
            'file' => $file,
            'result' => $result,
            'duration_ms' => $duration,
            'setup_ms' => $setup,
            'retries' => $retries,
        ];
    }

    private function onRunnerFinished(\PHPUnit\Event\Event $event): void
    {
        $this->finalize();
    }

    private function onPrepStarted(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $now = $this->eventTime($event);
        if ($now === null) {
            return;
        }
        if ($this->stack[$idx]['firstPrepStart'] === null) {
            $this->stack[$idx]['firstPrepStart'] = $now;
        }
        $this->stack[$idx]['prepStart'] = $now;
    }

    private function onPrepared(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $now = $this->eventTime($event);
        if ($now === null || $this->stack[$idx]['prepStart'] === null) {
            return;
        }
        $this->stack[$idx]['prepareSum'] += max(0.0, $now - $this->stack[$idx]['prepStart']);
        $this->stack[$idx]['prepStart'] = null;
    }

    private function onTestFinished(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $now = $this->eventTime($event);
        if ($now === null) {
            return;
        }
        $this->stack[$idx]['lastTestFinish'] = $now;
    }

    private function onPassed(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $this->stack[$idx]['ran'] = true;
    }

    private function onIncomplete(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $this->stack[$idx]['ran'] = true;
    }

    private function onFailed(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $this->stack[$idx]['failed'] = true;
        $this->stack[$idx]['ran'] = true;
    }

    private function onErrored(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $this->stack[$idx]['failed'] = true;
        $this->stack[$idx]['ran'] = true;
    }

    private function onSkipped(\PHPUnit\Event\Event $event): void
    {
    }

    private function onHookFail(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $this->stack[$idx]['failed'] = true;
    }

    private function onAttempt(\PHPUnit\Event\Event $event): void
    {
        $idx = $this->activeClassIndex();
        if ($idx === null) {
            return;
        }
        $this->stack[$idx]['retries']++;
    }

    private function workspaceRoot(): string
    {
        $base = $this->envOrNull('GITHUB_WORKSPACE');
        if ($base === null) {
            $cwd = getcwd();
            $base = is_string($cwd) ? $cwd : '.';
        }
        $real = @realpath($base);
        return is_string($real) && $real !== '' ? $real : $base;
    }

    private function relativeFile(string $absolute, string $root): ?string
    {
        $real = @realpath($absolute);
        if (!is_string($real) || $real === '') {
            $real = $absolute;
        }
        $base = rtrim($root, DIRECTORY_SEPARATOR);
        if ($base === '') {
            $base = DIRECTORY_SEPARATOR;
        }
        $prefix = $base === DIRECTORY_SEPARATOR ? DIRECTORY_SEPARATOR : $base . DIRECTORY_SEPARATOR;
        if ($real === $base || strpos($real, $prefix) !== 0) {
            return null;
        }
        $rel = substr($real, strlen($prefix));
        if ($rel === '') {
            return null;
        }
        return str_replace('\\', '/', $rel);
    }

    /** @return array{0: string, 1: string} */
    private function readSelection(): array
    {
        $text = null;
        $unreadable = false;
        $outPath = $this->envOrNull('GITHUB_OUTPUT');
        if ($outPath !== null) {
            $content = @file_get_contents($outPath);
            if ($content === false) {
                $unreadable = true;
            } else {
                $text = $content;
            }
        }
        $any = false;
        $other = false;
        if ($text !== null) {
            foreach (explode("\n", $text) as $rawLine) {
                $line = str_ends_with($rawLine, "\r") ? substr($rawLine, 0, -1) : $rawLine;
                if (str_starts_with($line, 'selected=')) {
                    $any = true;
                    if (substr($line, strlen('selected=')) !== 'false') {
                        $other = true;
                    }
                }
            }
        }
        if ($any && $other) {
            return ['selected', 'marked'];
        }
        if ($any) {
            return ['full', 'reported'];
        }
        if (!$unreadable && $this->envOrNull('COLAB_SELECT_BASE') !== null) {
            return ['selected', 'base-no-report'];
        }
        return ['full', 'no-report'];
    }

    private function dirProblem(string $dir): ?string
    {
        if ($dir === '') {
            return null;
        }
        $absolute = $dir[0] === '/' || preg_match('#^[A-Za-z]:[\\\\/]#', $dir) === 1;
        if (!$absolute) {
            return 'folder-relative';
        }
        $st = @stat($dir);
        if ($st === false) {
            if (!@file_exists($dir)) {
                return 'folder-missing ENOENT';
            }
            if (!@is_dir($dir)) {
                return 'folder-not-dir ENOTDIR';
            }
            return 'internal-error UNKNOWN';
        }
        if (!@is_dir($dir)) {
            return 'folder-not-dir ENOTDIR';
        }
        if (((int) $st['mode'] & 0o222) === 0) {
            return 'folder-not-writable EACCES';
        }
        return null;
    }

    private function cleanPart(string $value): string
    {
        $clean = preg_replace('/[^A-Za-z0-9._-]/', '_', $value);
        if (!is_string($clean) || $clean === '') {
            return '_';
        }
        return $clean;
    }

    private function finalize(): void
    {
        if ($this->state['finished']) {
            return;
        }
        $this->state['finished'] = true;
        if ($this->state['fault'] !== null) {
            $this->emitFaultNotice();
            return;
        }
        if ($this->state['off']) {
            $this->notice('internal-error UNKNOWN');
            return;
        }
        $root = $this->workspaceRoot();
        [$selection, $reason] = $this->readSelection();
        $repo = $this->envOrNull('GITHUB_REPOSITORY');
        $run = $this->envOrNull('GITHUB_RUN_ID');
        $attempt = $this->attemptValue();
        $job = $this->envOrNull('GITHUB_JOB');
        $rows = [];
        foreach ($this->state['records'] as $record) {
            $rel = $this->relativeFile($record['file'], $root);
            if ($rel === null) {
                if ($this->state['problem'] === null) {
                    $this->state['problem'] = 'outside-workspace';
                }
                continue;
            }
            $row = [
                'v' => 1,
                'runner' => 'phpunit',
                'repo' => $repo,
                'run' => $run,
                'attempt' => $attempt,
                'job' => $job,
                'file' => $rel,
                'result' => $record['result'],
                'duration_ms' => $record['duration_ms'],
                'setup_ms' => $record['setup_ms'],
                'retries' => $record['retries'],
                'selection' => $selection,
                'reason' => $reason,
            ];
            $line = json_encode($row, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
            if (!is_string($line)) {
                throw new \RuntimeException('json');
            }
            $rows[] = [$rel, $line];
        }
        usort($rows, function (array $a, array $b): int {
            return strcmp($a[0], $b[0]);
        });

        $problem = $this->dirProblem((string) $this->state['dir']);
        if ($problem !== null) {
            $this->state['writeError'] = $problem;
            $this->notice($problem);
            return;
        }
        if (count($rows) === 0) {
            if ($this->state['problem'] !== null) {
                $this->notice($this->state['problem']);
            }
            return;
        }
        $name = implode('-', [
            $this->cleanPart($run === null ? 'null' : $run),
            $this->cleanPart($attempt === null ? 'null' : (string) $attempt),
            $this->cleanPart($job === null ? 'null' : $job),
            'phpunit',
            $this->cleanPart((string) getmypid()),
            bin2hex(random_bytes(6)),
        ]) . '.jsonl';
        $dir = (string) $this->state['dir'];
        $finalPath = rtrim($dir, '/') . '/' . $name;
        $tempPath = rtrim($dir, '/') . '/.' . $name . '.tmp';
        $content = '';
        foreach ($rows as $row) {
            $content .= $row[1] . "\n";
        }
        try {
            $written = @file_put_contents($tempPath, $content, LOCK_EX);
            if ($written === false) {
                throw new \RuntimeException('write');
            }
            $renamed = @rename($tempPath, $finalPath);
            if (!$renamed) {
                throw new \RuntimeException('rename');
            }
        } catch (\Throwable $error) {
            @unlink($tempPath);
            $this->state['writeError'] = 'write-failed ' . $this->errorCode($error);
            $this->notice($this->state['writeError']);
            return;
        }
        if ($this->state['problem'] !== null) {
            $this->notice($this->state['problem']);
        }
    }
}

final class ColabTestReportExtension implements \PHPUnit\Runner\Extension\Extension
{
    public function bootstrap(
        \PHPUnit\TextUI\Configuration\Configuration $configuration,
        \PHPUnit\Runner\Extension\Facade $facade,
        \PHPUnit\Runner\Extension\ParameterCollection $parameters
    ): void {
        try {
            $facade->registerTracer(new ColabTestReportTracer());
        } catch (\Throwable $error) {
            // The extension must never change the run's result. Report the fault once when the
            // switch is on; a disabled reporter stays silent.
            $raw = getenv('COLAB_TEST_REPORT_DIR');
            if ($raw === false || $raw === '') {
                return;
            }
            $code = $error->getCode();
            if (is_int($code)) {
                $code = $code === 0 ? '' : (string) $code;
            }
            if (!is_string($code) || $code === '') {
                $class = get_class($error);
                $pos = strrpos($class, '\\');
                $code = $pos === false ? $class : substr($class, $pos + 1);
            }
            $clean = preg_replace('/[^A-Za-z0-9_.-]/', '_', $code);
            if (!is_string($clean) || $clean === '') {
                $clean = 'UNKNOWN';
            }
            $clean = substr($clean, 0, 40);
            if (defined('STDOUT')) {
                fwrite(STDOUT, "\n::notice title=test-report::internal-error " . $clean . "\n");
                fflush(STDOUT);
            }
        }
    }
}
