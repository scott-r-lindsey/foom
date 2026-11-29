import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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

const fixtureProcesses = ["app", "runner", "probe"];

async function stopFixtureProcesses(registry, directory, env = process.env) {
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
    { env, stdio: ["ignore", "ignore", "pipe"] },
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

function fixture(context, { normal = false, runnerExits = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "foom-capture-signal-test-"));
  const registry = join(directory, "pids");
  mkdirSync(registry);
  const runner = join(directory, "runner.cjs");
  const exitOrder = join(directory, "exit-order");
  const app = `
    require('node:fs').symlinkSync(String(process.pid), ${JSON.stringify(join(registry, "app"))});
    process.on('SIGTERM', () => {});
    process.send('ready');
    setInterval(() => {}, 1000);
  `;
  writeFileSync(
    runner,
    `
    const {mkdirSync, symlinkSync} = require('node:fs');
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
      const app = spawn(process.execPath, ['-e', ${JSON.stringify(app)}],
        {detached:true,stdio:['ignore','ignore','ignore','ipc',3]});
      app.once('message', () => ready(app.pid));
      setInterval(()=>{},1000);
    }
  `,
  );
  const driver = join(directory, "driver.mjs");
  writeFileSync(
    driver,
    `
    import {spawn, spawnSync} from 'node:child_process';
    import {readlinkSync, writeFileSync} from 'node:fs';
    import {runCapture} from ${JSON.stringify(new URL("./capture-session.mjs", import.meta.url).href)};
    process.exitCode = await runCapture({cwd:${JSON.stringify(directory)},
      launch: (_command, _args, options) => {
        const runner = spawn(process.execPath, [${JSON.stringify(runner)}],
          {...options, stdio:['inherit','inherit','inherit',3]});
        if (${runnerExits}) {
          const kill = process.kill.bind(process);
          let recorded = false;
          process.kill = (pid, signal) => {
            if (signal === 'SIGKILL' && !recorded) {
              // Observe both processes at escalation so watcher scheduling
              // cannot hide which one was alive before forced termination.
              recorded = true;
              const app = readlinkSync(${JSON.stringify(join(registry, "app"))});
              const result = spawnSync('python3', [
                '-I', '-c', ${JSON.stringify(registerProbe)},
                ${JSON.stringify(registry)}, ${JSON.stringify(checkExitOrder)}, String(runner.pid), app,
              ], {encoding: 'utf8', stdio:['ignore','pipe','pipe',3]});
              writeFileSync(${JSON.stringify(exitOrder)}, JSON.stringify({
                status: result.status,
                diagnostic: result.error?.message ?? result.stderr,
              }));
            }
            return kill(pid, signal);
          };
        }
        return runner;
      }});
  `,
  );
  const child = spawn(process.execPath, [driver], {
    cwd: directory,
    env: { ...process.env, TMPDIR: directory },
    // Every fixture inherits this pipe's write end. The driver's close event
    // waits for them to release it, even if no Python process can start.
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  child.stdio[3].resume();
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  context.after(async () => {
    try {
      // Publishing a PID is one atomic operation. Once sealed, any process
      // still starting fails registration before doing anything else.
      const sealed = join(directory, "pids-closing");
      renameSync(registry, sealed);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      try {
        await stopFixtureProcesses(sealed, directory);
      } finally {
        await closed;
      }
    } finally {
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
  return { child, closed, ready, directory, registry, exitOrder, stderr: () => stderr };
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
    timeout: 10000,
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
    if (runnerExits) {
      const { status, diagnostic } = JSON.parse(readFileSync(run.exitOrder, "utf8"));
      assert.equal(status, 0, diagnostic);
    }
  });
}

test("normal capture exit also removes its entire temporary root", {
  skip: process.platform !== "linux",
  timeout: 10000,
}, async (context) => {
  const run = fixture(context, { normal: true });
  const { root } = await run.ready;
  assert.deepEqual(await run.closed, [0, null], run.stderr());
  assert.equal(existsSync(root), false);
});

test("fixture teardown exits detached processes when Python cannot start", {
  skip: process.platform !== "linux",
  timeout: 10000,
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
