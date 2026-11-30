import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const checkExitOrder = `import os, select, sys

def exited(pid):
    try:
        descriptor = os.pidfd_open(int(pid))
    except ProcessLookupError:
        return True
    try:
        return bool(select.select([descriptor], [], [], 0)[0])
    finally:
        os.close(descriptor)

runner, app = sys.argv[1:]
if not exited(runner):
    sys.exit("runner still running before SIGKILL")
if exited(app):
    sys.exit("detached app had already exited before SIGKILL")
`;

const registerProbe = `import os, sys

registry, probe = sys.argv[1:3]
del sys.argv[1:3]
os.symlink(str(os.getpid()), os.path.join(registry, "probe"))
exec(probe)
`;

const fixtureProcesses = ["late", "app", "runner", "probe"];
const timeout = 10000;

const instrumentSupervisor = `import os, runpy, signal, subprocess, sys, time
from pathlib import Path

supervisor, registry, runner_exits, late_fork, probe, check = sys.argv[1:7]
sys.argv = [supervisor, *sys.argv[7:]]
registry = Path(registry)
kill = os.kill

def intercept(pid, sig):
    global runner_exits, late_fork
    if sig == signal.SIGTERM and late_fork == "true":
        late_fork = "false"
        (registry / "fork").touch()
        while not (registry / "signal-ready").exists():
            time.sleep(0.01)
    if sig == signal.SIGKILL and runner_exits == "true":
        runner_exits = "false"
        result = subprocess.run(
            [sys.executable, "-I", "-c", probe, str(registry), check,
             os.readlink(registry / "runner"), os.readlink(registry / "app")],
            capture_output=True, text=True, pass_fds=(3,),
        )
        if result.returncode:
            raise RuntimeError(result.stderr)
    kill(pid, sig)

def assert_reaped():
    # Check inside the subreaper before exiting would reparent its children.
    # Reap any leftover zombies so a failing test does not leave them behind.
    unreaped = []
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break
        if pid == 0:
            raise RuntimeError("capture supervisor left a live child")
        unreaped.append(pid)
    if unreaped:
        raise RuntimeError(f"capture supervisor left unreaped children: {unreaped}")

os.kill = intercept
try:
    runpy.run_path(supervisor, run_name="__main__")
except SystemExit as result:
    if result.code == 0:
        assert_reaped()
    raise
`;

async function stopFixtureProcesses(registry, directory, env = process.env, signal) {
  // The runner and app each own a one-process group. Use pidfds to signal
  // every registered process, including the probe, and wait for its exit.
  const cleanup = spawn(
    "python3",
    [
      "-I",
      "-c",
      `import os, select, signal, sys

registry, directory, *names = sys.argv[1:]
for name in names:
    try:
        pid = int(os.readlink(os.path.join(registry, name)))
        descriptor = os.pidfd_open(pid)
    except (FileNotFoundError, ProcessLookupError):
        continue
    try:
        # A PID in the registry may have been reaped and reused.
        if not os.path.samefile(f"/proc/{pid}/cwd", directory):
            continue
        signal.pidfd_send_signal(descriptor, signal.SIGKILL)
        select.select([descriptor], [], [])
    except (FileNotFoundError, ProcessLookupError):
        pass
    finally:
        os.close(descriptor)
`,
      registry,
      directory,
      ...fixtureProcesses,
    ],
    { env, signal, killSignal: "SIGKILL", stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  cleanup.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    assert.deepEqual(await once(cleanup, "close"), [0, null], stderr);
  } catch (error) {
    killRegisteredProcesses(registry, directory);
    if (error.code !== "ENOENT") throw error;
  }
}

function killRegisteredProcesses(registry, directory) {
  const owner = statSync(directory);
  for (const name of fixtureProcesses) {
    try {
      const pid = Number(readlinkSync(join(registry, name)));
      assert.ok(Number.isSafeInteger(pid) && pid > 1, `invalid fixture PID for ${name}`);
      const cwd = statSync(`/proc/${pid}/cwd`);
      if (cwd.dev === owner.dev && cwd.ino === owner.ino) process.kill(pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
    }
  }
}

function fixture(context, { normal = false, runnerExits = false, lateFork = false } = {}) {
  const deadline = performance.now() + timeout;
  const directory = mkdtempSync(join(tmpdir(), "foom-capture-signal-test-"));
  const registry = join(directory, "pids");
  mkdirSync(registry);
  const runner = join(directory, "runner.cjs");
  const app = (name) => `
    require('node:fs').symlinkSync(String(process.pid), ${JSON.stringify(join(registry, name))});
    process.on('SIGTERM', () => {});
    process.send('ready');
    setInterval(() => {}, 1000);
  `;
  writeFileSync(
    runner,
    `
    const {existsSync, mkdirSync, symlinkSync, writeFileSync} = require('node:fs');
    const {join} = require('node:path');
    const {spawn} = require('node:child_process');
    symlinkSync(String(process.pid), ${JSON.stringify(join(registry, "runner"))});
    const root = process.env.TMPDIR;
    const paths = ['home', 'profile', 'fixture', 'isolation', 'entry'].map(name => join(root,name));
    for (const path of paths) mkdirSync(path);
    const ready = (pid) => console.log(JSON.stringify({root,paths,pid:process.pid,app:pid}));
    if (${normal}) { ready(null); process.exit(0); }
    else {
      process.on('SIGTERM', () => {
        if (${runnerExits}) {
          process.exit(0);
        }
      });
      // Like Playwright's Electron, the app owns a separate process group.
      const app = spawn(process.execPath, ['-e', ${JSON.stringify(app("app"))}],
        {detached:true,stdio:['ignore','ignore','ignore','ipc']});
      app.once('message', () => ready(app.pid));
      if (${lateFork}) {
        const request = setInterval(() => {
          if (!existsSync(${JSON.stringify(join(registry, "fork"))})) return;
          clearInterval(request);
          const late = spawn(process.execPath, ['-e', ${JSON.stringify(app("late"))}],
            {detached:true,stdio:['ignore','ignore','ignore','ipc']});
          late.once('message', () => writeFileSync(${JSON.stringify(join(registry, "late-ready"))}, ''));
        }, 10);
      }
      setInterval(()=>{},1000);
    }
  `,
  );
  const driver = join(directory, "driver.mjs");
  writeFileSync(
    driver,
    `
    import {spawn} from 'node:child_process';
    import {runCapture} from ${JSON.stringify(new URL("./capture-session.mjs", import.meta.url).href)};
    process.exitCode = await runCapture({cwd:${JSON.stringify(directory)},
      launch: (command, [isolated, supervisor], options) => spawn(command, [
        isolated, '-c', ${JSON.stringify(instrumentSupervisor)}, supervisor,
        ${JSON.stringify(registry)}, '${runnerExits}', '${lateFork}',
        ${JSON.stringify(registerProbe)}, ${JSON.stringify(checkExitOrder)},
        process.execPath, ${JSON.stringify(runner)},
      ], {...options, stdio: [...options.stdio, 3]})});
  `,
  );
  const child = spawn(process.execPath, [driver], {
    cwd: directory,
    detached: true,
    env: { ...process.env, TMPDIR: directory },
    // The escalation probe inherits fd 3. A blocked probe must not hang teardown.
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  child.stdio[3].resume();
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  context.after(async () => {
    const sealed = join(directory, "pids-closing");
    const cleanup = new AbortController();
    let timer;
    try {
      // Publishing a PID is atomic. Sealing prevents registration after cleanup.
      renameSync(registry, sealed);
      child.kill("SIGTERM");
      await Promise.race([
        (async () => {
          await stopFixtureProcesses(sealed, directory, process.env, cleanup.signal);
          await closed;
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("capture fixture teardown timed out")),
            Math.max(0, deadline - performance.now()),
          );
        }),
      ]);
    } catch (error) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (killError) {
        if (killError.code !== "ESRCH") throw killError;
      } finally {
        cleanup.abort();
        for (const stream of child.stdio) stream?.destroy();
        child.unref();
        killRegisteredProcesses(sealed, directory);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const ready = new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("\n")) {
        resolve(JSON.parse(output.split("\n")[0]));
      }
    });
    child.once("error", reject);
    child.once("exit", () => {
      if (!output.includes("\n")) reject(new Error(stderr));
    });
  });
  return { child, closed, ready, directory, registry, stderr: () => stderr };
}

function watchFixtureExit(context, pids) {
  // The fixture has one process in each group. Neither is a child of this
  // test worker, so hold Linux process descriptors before sending the signal.
  // They become readable when the corresponding process exits, even if its
  // parent exits first or the kernel has not reaped it yet.
  const observer = spawn(
    "python3",
    [
      "-I",
      "-u",
      "-c",
      `import os, select, sys

descriptors = [os.pidfd_open(int(pid)) for pid in sys.argv[1:]]
if select.select(descriptors, [], [], 0)[0]:
    sys.exit("capture fixture exited before cancellation")
print("ready")
for descriptor in descriptors:
    select.select([descriptor], [], [])
`,
      ...pids.map(String),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  observer.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(observer, "close");
  context.after(() => {
    observer.kill();
    return closed;
  });
  const ready = Promise.race([
    once(observer.stdout, "data"),
    closed.then(() => assert.fail(`could not watch capture fixture exits: ${stderr}`)),
  ]);
  return {
    ready,
    async exited() {
      assert.deepEqual(await closed, [0, null], stderr);
    },
  };
}

for (const { signal, code, runnerExits } of [
  { signal: "SIGINT", code: 130 },
  { signal: "SIGTERM", code: 143 },
  { signal: "SIGHUP", code: 129 },
  { signal: "SIGTERM", code: 143, runnerExits: true },
]) {
  const scenario = runnerExits ? " (runner exits first)" : "";
  test(`capture ${signal} kills detached app groups and removes every disposable directory${scenario}`, {
    skip: process.platform !== "linux",
    timeout,
  }, async (context) => {
    const run = fixture(context, { runnerExits });
    const { root, paths, pid, app } = await run.ready;
    assert.ok(existsSync(root));
    assert.ok(paths.every(existsSync));
    const exit = watchFixtureExit(context, [pid, app]);
    await exit.ready;
    assert.ok(run.child.kill(signal));
    assert.deepEqual(await run.closed, [code, null], run.stderr());
    assert.equal(existsSync(root), false);
    assert.ok(paths.every((path) => !existsSync(path)));
    await exit.exited();
  });
}

test("capture cancels a detached child forked after its first process scan", {
  skip: process.platform !== "linux",
  timeout,
}, async (context) => {
  const run = fixture(context, { lateFork: true, runnerExits: true });
  const { root, pid, app } = await run.ready;
  const exit = watchFixtureExit(context, [pid, app]);
  await exit.ready;
  assert.ok(run.child.kill("SIGTERM"));
  while (!existsSync(join(run.registry, "late-ready"))) {
    await delay(20, undefined, { signal: context.signal });
  }
  const late = Number(readlinkSync(join(run.registry, "late")));
  const lateExit = watchFixtureExit(context, [late]);
  await lateExit.ready;
  writeFileSync(join(run.registry, "signal-ready"), "");
  assert.deepEqual(await run.closed, [143, null], run.stderr());
  await lateExit.exited();
  assert.equal(existsSync(root), false);
  await exit.exited();
});

test("normal capture exit also removes its entire temporary root", {
  skip: process.platform !== "linux",
  timeout,
}, async (context) => {
  const run = fixture(context, { normal: true });
  const { root } = await run.ready;
  assert.deepEqual(await run.closed, [0, null], run.stderr());
  assert.equal(existsSync(root), false);
});

test("fixture teardown exits detached processes when Python cannot start", {
  skip: process.platform !== "linux",
  timeout,
}, async (context) => {
  const run = fixture(context);
  const { pid, app } = await run.ready;
  const exit = watchFixtureExit(context, [pid, app]);
  await exit.ready;
  // Force ENOENT only in the helper. The fixture's normal teardown can still
  // stop both processes if this regression fails.
  await stopFixtureProcesses(run.registry, run.directory, { ...process.env, PATH: run.directory });
  await exit.exited();
});
