# colab test report - pytest plugin. Format version 1.
#
# WHAT IT DOES. With COLAB_TEST_REPORT_DIR set, writes one JSON line per test file at the end of
# the run: v, runner, repo, run, attempt, job, file, result, duration_ms, setup_ms, retries,
# selection, reason. Unset or empty: nothing is written and no notice is printed. Lines are held
# in memory and written once (temp file in the same folder, then rename). A report never changes
# the job's result: every hook body and the final write are guarded; the first error turns the
# reporter off and prints one `::notice title=test-report::<reason>` line, never a path or message.
#
# TESTED ON: pytest 9.2.0 with pytest-rerunfailures 16.7 and pytest-xdist 3.9.0.
#
# WIRING. Copy this file into the repo as `.github/test-report/colab_test_report.py` and load it
# as a plugin on the pytest command line:
#
#   PYTHONPATH=.github/test-report pytest -p colab_test_report ...
#
# `COLAB_TEST_REPORT_DIR` must be an absolute path to an existing writable folder; the plugin
# never creates it. A job inside `container:` does not see the variable.
#
# WHAT IS NOT MEASURED. `setup_ms` is module import time (outside xdist) plus the setup phases of
# each test; `duration_ms` adds the call and teardown phases too. Under xdist workers import the
# module, so the controller writes setup phases only and duration phases without import. A file
# whose collection fails is `fail` with null times (an import error shows up here); a skipped
# collection is `skip` with the import time where known. A file that neither ran nor produced a
# failed/skipped collection gets no line. Retries count `rerun` outcomes. xdist workers write and
# print nothing. A cancelled or killed job leaves no report. This reporter is not timed on a real
# suite: the handbook has none for pytest.

import errno
import os
import re
import stat as stat_mod
import sys
import time

import pytest

_STATE = None


def _env(name):
    value = os.environ.get(name)
    return value if value else None


def _attempt_value():
    raw = _env("GITHUB_RUN_ATTEMPT")
    if raw is not None and re.fullmatch(r"\d+", raw):
        return int(raw)
    return None


def _clean_part(value):
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", str(value))
    return cleaned if cleaned else "_"


def _error_code(exc):
    raw = None
    if isinstance(exc, OSError) and exc.errno is not None:
        raw = errno.errorcode.get(exc.errno)
    if not raw:
        raw = type(exc).__name__ or "UNKNOWN"
    cleaned = re.sub(r"[^A-Za-z0-9_.-]", "_", raw)[:40]
    return cleaned if cleaned else "UNKNOWN"


def _round_ms(value):
    return int(value + 0.5)


def _new_state(config):
    raw = os.environ.get("COLAB_TEST_REPORT_DIR")
    directory = raw if raw else None
    is_worker = hasattr(config, "workerinput")
    state = {
        "enabled": directory is not None and not is_worker,
        "dir": directory,
        "off": False,
        "fault": None,
        "writeError": None,
        "problem": None,
        "finished": False,
        "root": None,
        "imports": {},
        "files": {},
    }
    if not state["enabled"]:
        return state
    root = None
    for attr in ("rootpath", "rootdir"):
        candidate = getattr(config, attr, None)
        if candidate is not None:
            root = str(candidate)
            break
    if not root:
        root = os.getcwd()
    try:
        state["root"] = os.path.realpath(root)
    except OSError:
        state["root"] = os.path.abspath(root)
    return state


def _fail(state, exc):
    if state is None:
        return
    if state["fault"] is None:
        state["fault"] = _error_code(exc)
    state["off"] = True


def _active(state):
    return state is not None and state["enabled"] and not state["off"]


def _env_or(name, default=None):
    value = os.environ.get(name)
    if value is None or value == "":
        return default
    return value


def _workspace_root():
    base = _env_or("GITHUB_WORKSPACE") or os.getcwd()
    try:
        return os.path.realpath(base)
    except OSError:
        return os.path.abspath(base)


def _relative_file(abs_path, root):
    try:
        real = os.path.realpath(abs_path)
    except OSError:
        real = os.path.abspath(abs_path)
    rel = os.path.relpath(real, root)
    if rel == "" or rel == ".." or rel.startswith(".." + os.sep) or os.path.isabs(rel):
        return None
    return rel.replace(os.sep, "/")


def _read_selection():
    text = None
    unreadable = False
    out_path = _env("GITHUB_OUTPUT")
    if out_path is not None:
        try:
            with open(out_path, "r", encoding="utf-8") as handle:
                text = handle.read()
        except OSError:
            unreadable = True
    any_line = False
    other = False
    if text is not None:
        for raw in text.split("\n"):
            line = raw[:-1] if raw.endswith("\r") else raw
            if line.startswith("selected="):
                any_line = True
                if line[len("selected="):] != "false":
                    other = True
    if any_line and other:
        return "selected", "marked"
    if any_line:
        return "full", "reported"
    if not unreadable and _env("COLAB_SELECT_BASE") is not None:
        return "selected", "base-no-report"
    return "full", "no-report"


def _dir_problem(directory):
    if directory is None:
        return None
    if not os.path.isabs(directory):
        return "folder-relative"
    try:
        st = os.stat(directory)
    except FileNotFoundError:
        return "folder-missing ENOENT"
    except NotADirectoryError:
        return "folder-not-dir ENOTDIR"
    except OSError as exc:
        return "internal-error %s" % _error_code(exc)
    if not stat_mod.S_ISDIR(st.st_mode):
        return "folder-not-dir ENOTDIR"
    if (st.st_mode & 0o222) == 0:
        return "folder-not-writable EACCES"
    return None


def _notice(state, reason):
    try:
        out = sys.__stdout__
        if out is not None:
            out.write("\n::notice title=test-report::%s\n" % reason)
            out.flush()
    except Exception:
        pass


def _nodeid_file(state, nodeid):
    if not nodeid:
        return None
    head = nodeid.split("::", 1)[0]
    if not head:
        return None
    if os.path.isabs(head):
        abs_path = os.path.normpath(head)
    else:
        abs_path = os.path.normpath(os.path.join(state["root"] or os.getcwd(), head))
    return abs_path


def _file_entry(state, abs_path):
    entry = state["files"].get(abs_path)
    if entry is None:
        entry = {
            "reports": 0,
            "failed": False,
            "passed_call": False,
            "retries": 0,
            "total_ms": 0.0,
            "setup_ms": 0.0,
            "collect": None,
        }
        state["files"][abs_path] = entry
    return entry


def _build_rows(state):
    rows = []
    root = _workspace_root()
    selection, reason = _read_selection()
    ids = {
        "repo": _env_or("GITHUB_REPOSITORY"),
        "run": _env_or("GITHUB_RUN_ID"),
        "attempt": _attempt_value(),
        "job": _env_or("GITHUB_JOB"),
    }
    for abs_path in sorted(state["files"].keys()):
        entry = state["files"][abs_path]
        collect = entry["collect"]
        if collect == "failed":
            result = "fail"
            duration = None
            setup = None
            retries = 0
        elif collect == "skipped" and entry["reports"] == 0:
            result = "skip"
            imp = state["imports"].get(abs_path)
            if imp is None:
                duration = None
                setup = None
            else:
                duration = _round_ms(imp)
                setup = duration
            retries = 0
        else:
            if entry["failed"]:
                result = "fail"
            elif entry["passed_call"]:
                result = "pass"
            else:
                result = "skip"
            imp = state["imports"].get(abs_path, 0.0)
            setup_raw = imp + entry["setup_ms"]
            duration_raw = imp + entry["total_ms"]
            setup = _round_ms(setup_raw)
            duration = _round_ms(duration_raw)
            if duration < setup:
                duration = setup
            retries = entry["retries"]
        rel = _relative_file(abs_path, root)
        if rel is None:
            if state["problem"] is None:
                state["problem"] = "outside-workspace"
            continue
        line = (
            '{"v":1,"runner":"pytest","repo":%s,"run":%s,"attempt":%s,"job":%s,'
            '"file":%s,"result":%s,"duration_ms":%s,"setup_ms":%s,"retries":%s,'
            '"selection":%s,"reason":%s}'
        ) % (
            _json(ids["repo"]),
            _json(ids["run"]),
            _json(ids["attempt"]),
            _json(ids["job"]),
            _json(rel),
            _json(result),
            _json(duration),
            _json(setup),
            _json(retries),
            _json(selection),
            _json(reason),
        )
        rows.append((rel, line))
    return rows, ids


def _json(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return "null"
        return str(value)
    text = str(value)
    out = ['"']
    for ch in text:
        code = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif code < 0x20:
            out.append("\\u%04x" % code)
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _write_report(state, rows, ids):
    problem = _dir_problem(state["dir"])
    if problem is not None:
        state["writeError"] = problem
        return
    if not rows:
        return
    directory = state["dir"]
    name = "-".join(
        [
            _clean_part("null" if ids["run"] is None else ids["run"]),
            _clean_part("null" if ids["attempt"] is None else ids["attempt"]),
            _clean_part("null" if ids["job"] is None else ids["job"]),
            "pytest",
            _clean_part(os.getpid()),
            os.urandom(6).hex(),
        ]
    ) + ".jsonl"
    final_path = os.path.join(directory, name)
    temp_path = os.path.join(directory, "." + name + ".tmp")
    try:
        with open(temp_path, "w", encoding="utf-8") as handle:
            handle.write("\n".join(line for _, line in rows) + "\n")
        os.replace(temp_path, final_path)
    except OSError as exc:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        state["writeError"] = "write-failed %s" % _error_code(exc)


def _finalize(state):
    if state is None or not state["enabled"] or state["finished"]:
        return
    state["finished"] = True
    try:
        if state["fault"] is not None:
            _notice(state, "internal-error %s" % state["fault"])
            return
        if state["off"]:
            _notice(state, "internal-error UNKNOWN")
            return
        rows, ids = _build_rows(state)
        rows.sort(key=lambda row: row[0])
        _write_report(state, rows, ids)
        if state["fault"] is not None:
            _notice(state, "internal-error %s" % state["fault"])
        elif state["writeError"] is not None:
            _notice(state, state["writeError"])
        elif state["problem"] is not None:
            _notice(state, state["problem"])
    except Exception as exc:
        if state["fault"] is None:
            state["fault"] = _error_code(exc)
        _notice(state, "internal-error %s" % state["fault"])


def pytest_configure(config):
    global _STATE
    raw = os.environ.get("COLAB_TEST_REPORT_DIR")
    directory = raw if raw else None
    try:
        _STATE = _new_state(config)
    except Exception as exc:
        _STATE = {
            "enabled": directory is not None and not hasattr(config, "workerinput"),
            "dir": directory,
            "off": True,
            "fault": _error_code(exc),
            "writeError": None,
            "problem": None,
            "finished": False,
            "root": None,
            "imports": {},
            "files": {},
        }


@pytest.hookimpl(hookwrapper=True)
def pytest_make_collect_report(collector):
    state = _STATE
    started = None
    try:
        if _active(state):
            started = time.perf_counter()
    except Exception as exc:
        _fail(state, exc)
    outcome = yield
    try:
        if started is None or not _active(state):
            return
        elapsed = (time.perf_counter() - started) * 1000.0
        if type(collector).__name__ == "Module":
            path = getattr(collector, "path", None)
            if path is None:
                path = getattr(collector, "fspath", None)
            if path is not None:
                abs_path = os.path.realpath(str(path))
                state["imports"][abs_path] = state["imports"].get(abs_path, 0.0) + elapsed
    except Exception as exc:
        _fail(state, exc)


def pytest_collectreport(report):
    state = _STATE
    try:
        if not _active(state):
            return
        outcome = getattr(report, "outcome", None)
        if outcome not in ("failed", "skipped"):
            return
        abs_path = _nodeid_file(state, getattr(report, "nodeid", None))
        if abs_path is None or not os.path.isfile(abs_path):
            return
        entry = _file_entry(state, abs_path)
        if outcome == "failed":
            entry["collect"] = "failed"
            entry["failed"] = True
        elif outcome == "skipped" and entry["collect"] is None:
            entry["collect"] = "skipped"
    except Exception as exc:
        _fail(state, exc)


def pytest_runtest_logreport(report):
    state = _STATE
    try:
        if not _active(state):
            return
        abs_path = _nodeid_file(state, getattr(report, "nodeid", None))
        if abs_path is None:
            return
        entry = _file_entry(state, abs_path)
        entry["reports"] += 1
        duration = getattr(report, "duration", None)
        ms = float(duration) * 1000.0 if isinstance(duration, (int, float)) else 0.0
        entry["total_ms"] += ms
        when = getattr(report, "when", None)
        if when == "setup":
            entry["setup_ms"] += ms
        outcome = getattr(report, "outcome", None)
        if outcome == "rerun":
            entry["retries"] += 1
        if outcome == "failed":
            entry["failed"] = True
        if when == "call" and outcome == "passed":
            entry["passed_call"] = True
    except Exception as exc:
        _fail(state, exc)


def pytest_sessionfinish(session, exitstatus):
    try:
        _finalize(_STATE)
    except Exception as exc:
        state = _STATE
        if state is not None and state.get("enabled"):
            _fail(state, exc)
            _notice(state, "internal-error %s" % (state.get("fault") or _error_code(exc)))
