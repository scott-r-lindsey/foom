"""Supervise the private Linux screenshot process tree."""

import ctypes
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time


PR_SET_CHILD_SUBREAPER = 36
TERM_GRACE = 1
KILL_DRAIN = 1


def children(pid):
    # Children can be forked by any thread, including Chromium worker threads.
    for task in Path(f"/proc/{pid}/task").glob("*"):
        try:
            yield from map(int, (task / "children").read_text().split())
        except (FileNotFoundError, ProcessLookupError):
            continue


def descendants(pid):
    for child in children(pid):
        yield from descendants(child)
        yield child


def send(pid, sig):
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass


def drained(runner):
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return True
        if pid == 0:
            return False
        if pid == runner.pid:
            runner.returncode = os.waitstatus_to_exitcode(status)


def stop(runner):
    # Signal detached descendants as well as the runner's entire group.
    # The subreaper keeps any child that forks during this scan in our tree.
    deadline = time.monotonic() + TERM_GRACE
    signaled = set()
    signal_group = runner.returncode is None
    while True:
        pids = set(descendants(os.getpid()))
        for pid in pids - signaled - {runner.pid}:
            send(pid, signal.SIGTERM)
        if signal_group:
            send(-runner.pid, signal.SIGTERM)
            signal_group = False
        signaled.update(pids)
        if drained(runner):
            return
        if time.monotonic() >= deadline:
            break
        time.sleep(0.02)

    # Killing a direct child makes its remaining descendants our children.
    # Only ECHILD proves there is nothing left that can fork or be adopted.
    deadline = time.monotonic() + KILL_DRAIN
    while True:
        for pid in children(os.getpid()):
            send(pid, signal.SIGKILL)
        if drained(runner):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError("capture processes survived forced shutdown")
        time.sleep(0.02)


def main(command):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))

    # The Node driver owns cancellation. Terminal-generated signals can also
    # reach this process directly, so only the driver's pipe controls shutdown.
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, lambda *_: None)

    root = tempfile.mkdtemp(prefix="foom-capture-")
    env = dict(os.environ, TMPDIR=root, TMP=root, TEMP=root, FOOM_ELECTRON_SHARD="")
    try:
        runner = subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        shutil.rmtree(root)
        raise

    cancelled = False
    while not drained(runner):
        cancelled = bool(select.select([sys.stdin], [], [], 0.02)[0])
        if cancelled or runner.returncode is not None:
            stop(runner)
            break
    shutil.rmtree(root)
    if cancelled:
        return 0
    code = runner.returncode
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
