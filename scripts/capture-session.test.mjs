import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function fixture(context, { normal = false, runnerExits = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "foom-capture-signal-test-"));
  const owned = [];
  context.after(() => {
    for (const pid of owned) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const runner = join(directory, "runner.cjs");
  const appPid = join(directory, "app-pid");
  const exitOrder = join(directory, "exit-order");
  writeFileSync(
    runner,
    `
    const {mkdirSync, writeFileSync} = require('node:fs');
    const {join} = require('node:path');
    const {spawn} = require('node:child_process');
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
      const app = spawn(process.execPath, ['-e',
        "process.on('SIGTERM',()=>{}); process.send('ready'); setInterval(()=>{},1000)"],
        {detached:true,stdio:['ignore','ignore','ignore','ipc']});
      app.once('message', () => {
        if (${runnerExits}) writeFileSync(${JSON.stringify(appPid)}, String(app.pid));
        ready(app.pid);
      });
      setInterval(()=>{},1000);
    }
  `,
  );
  const driver = join(directory, "driver.mjs");
  writeFileSync(
    driver,
    `
    import {spawn, spawnSync} from 'node:child_process';
    import {readFileSync, writeFileSync} from 'node:fs';
    import {runCapture} from ${JSON.stringify(new URL("./capture-session.mjs", import.meta.url).href)};
    process.exitCode = await runCapture({cwd:${JSON.stringify(directory)},
      launch: (_command, _args, options) => {
        const runner = spawn(process.execPath, [${JSON.stringify(runner)}], options);
        if (${runnerExits}) {
          const kill = process.kill.bind(process);
          let recorded = false;
          process.kill = (pid, signal) => {
            if (signal === 'SIGKILL' && !recorded) {
              // Observe both processes at escalation so watcher scheduling
              // cannot hide which one was alive before forced termination.
              recorded = true;
              const app = readFileSync(${JSON.stringify(appPid)}, 'utf8');
              const result = spawnSync('python3', [
                '-I', '-c', ${JSON.stringify(checkExitOrder)}, String(runner.pid), app,
              ], {encoding: 'utf8'});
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
    env: { ...process.env, TMPDIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  owned.push(child.pid);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  context.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const ready = new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("\n")) {
        const record = JSON.parse(output.split("\n")[0]);
        for (const pid of [record.pid, record.app]) if (pid) owned.push(pid);
        resolve(record);
      }
    });
    child.once("error", reject);
    child.once("exit", () => {
      if (!output.includes("\n")) reject(new Error(stderr));
    });
  });
  return { child, closed, ready, exitOrder, stderr: () => stderr };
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
