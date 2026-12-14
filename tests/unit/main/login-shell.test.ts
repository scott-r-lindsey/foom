import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getEventListeners, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";
import { readLoginShell } from "../../../src/main/login-shell";

const run = promisify(execFile);
const nodeGuard = resolve("tests/fixtures/login-shell/guard.cjs");
const holdNode = `require(${JSON.stringify(nodeGuard)}).holdFixture();`;
// Share the same directory lifetime across Bash startup, metadata, and PTY input waits.
const bashGuard = `fixture_deadline=$((SECONDS + 30))
fixture_alive() {
  [ -d "$HOME" ] && [ "$SECONDS" -lt "$fixture_deadline" ]
}
# Open both ends before announcing readiness. This keeps open nonblocking
# and lets the guarded read replace a fork of /bin/sleep every 10 ms per shell.
fixture_wait() {
  exec 3<> "$HOME/release" || exit 1
  echo $$ >> "$HOME/$1" || exit 1
  fixture_read <&3 || exit 1
  exec 3>&-
}
fixture_read() {
  local started
  while fixture_alive; do
    started=$SECONDS
    # Bash 3.2 requires a whole-second timeout.
    if IFS= read -r -t 1 unused; then return 0; fi
    if [ "$SECONDS" -eq "$started" ]; then return 1; fi
  done
}
`;

function nodeArgs(...args: string[]) {
  return ["--require", nodeGuard, ...args];
}

let directory = "";
let cleanupDetachedRead: (() => Promise<void>) | undefined;
afterEach(async () => {
  // A timed-out hook can finish after the next test starts.
  const fixtureDirectory = directory;
  const cleanup = cleanupDetachedRead;
  directory = "";
  cleanupDetachedRead = undefined;
  try {
    await cleanup?.();
  } finally {
    if (fixtureDirectory) await rm(fixtureDirectory, { recursive: true, force: true });
  }
});

async function fixtureAt(directory: string) {
  const shell = join(directory, "fixture-shell");
  const rc = join(directory, "rc");
  await writeFile(join(directory, "guard.sh"), bashGuard);
  await writeFile(rc, "# Isolated interactive startup\n");
  await writeFile(
    shell,
    `#!/bin/sh\nexec /bin/bash --noprofile --norc -ilc '. "$HOME/guard.sh" && . "$HOME/rc" && eval "$1"' fixture "$2" "$3"\n`,
    { mode: 0o700 },
  );
  return {
    shell,
    options: {
      encoding: "utf8" as const,
      cwd: directory,
      env: { HOME: directory, PATH: "/usr/bin:/bin" },
      timeout: 5000,
      maxBuffer: 256 * 1024,
    },
  };
}

async function fixture() {
  directory = await mkdtemp(join(tmpdir(), "foom-login-shell-"));
  return fixtureAt(directory);
}

async function liveDetachedFixtureProcesses(marker: string, env: NodeJS.ProcessEnv) {
  const ps = spawn("/bin/ps", ["-axww", "-o", "pid=,stat=,command="], {
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const live: string[] = [];
  // Stream the process table and retain only matching PIDs.
  const lines = createInterface({ input: ps.stdout });
  lines.on("line", (line) => {
    if (!line.trimEnd().endsWith(` ${marker}`)) return;
    const [, pid, state] = /^\s*(\d+)\s+(\S+)\s/.exec(line) ?? [];
    if (pid && state && !state.startsWith("Z")) live.push(pid);
  });
  const code = await new Promise<number | null>((resolveClose, rejectClose) => {
    ps.once("close", resolveClose);
    ps.once("error", rejectClose);
  });
  expect(code, "ps exit status").toBe(0);
  return live;
}

type DetachedFixtureMode = "timeout" | "stdout" | "stderr" | "exit" | "cleanup";

async function prepareDetachedProgram(directory: string, mode: DetachedFixtureMode) {
  const descendant = join(directory, "wait.cjs");
  await writeFile(
    descendant,
    `const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
process.on("SIGTERM", () => {});
require(${JSON.stringify(nodeGuard)}).holdFixture(join(__dirname, "stop"));
writeFileSync(join(__dirname, "descendant"), process.pid + "\\n");
`,
  );
  // Keep the descendant in the detached read's group and holding the output pipes.
  const overflow =
    mode === "stdout" || mode === "stderr"
      ? `printf '%8192s' '' ${mode === "stderr" ? ">&2" : ""}`
      : "";
  const waitForDescendant =
    mode === "timeout" || mode === "cleanup"
      ? ""
      : `until [ -s "$HOME/descendant" ]; do
  fixture_alive || exit 0
  kill -0 "$!" 2>/dev/null || exit 1
  /bin/sleep 0.01
done`;
  return `set +m
trap '' TERM
echo $$ > "$HOME/parent" || exit 1
"$FIXTURE_NODE" --require "$FIXTURE_NODE_GUARD" "$HOME/wait.cjs" "$2" &
${waitForDescendant}
${overflow}
${mode === "exit" ? "exit 0" : "wait"}`;
}

async function detachedFixture(mode: DetachedFixtureMode) {
  const lifetime: { closed: boolean; cleanupRead?: () => Promise<void> } = { closed: false };
  cleanupDetachedRead = async () => {
    lifetime.closed = true;
    await lifetime.cleanupRead?.();
  };
  const directory = await mkdtemp(join(tmpdir(), "foom-login-shell-café-"));
  try {
    const { shell, options } = await fixtureAt(directory);
    const program = await prepareDetachedProgram(directory, mode);
    // A timed-out test can resume setup after afterEach has run.
    if (lifetime.closed) throw new Error("Detached fixture closed before spawn");

    // ps can replace non-ASCII path characters in its command output.
    const marker = randomUUID();
    const liveProcesses = () => liveDetachedFixtureProcesses(marker, options.env);
    const result = readLoginShell(shell, ["-ilc", program, marker], {
      ...options,
      env: { ...options.env, FIXTURE_NODE: process.execPath, FIXTURE_NODE_GUARD: nodeGuard },
      timeout: mode === "timeout" ? 200 : 5000,
      maxBuffer: 4096,
    });
    const settled = result.catch(() => undefined);
    lifetime.cleanupRead = async () => {
      try {
        // Only this fixture reads the stop file. Its old numeric PGID may belong to
        // another session by the time the hook runs.
        await writeFile(join(directory, "stop"), "");
        await settled;
        await expect
          .poll(liveProcesses, { message: "live processes after fixture cleanup" })
          .toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    };
    return { directory, result, liveProcesses };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function foregroundFixture(mode: "login" | "probe") {
  const { shell, options } = await fixture();
  await run("mkfifo", [join(directory, "release")], { env: options.env });
  await writeFile(join(directory, "rc"), "fixture_wait login\n");
  const bundled = join(directory, "reader.cjs");
  await build({
    entryPoints: [mode === "probe" ? "src/main/agents/probe-launch.ts" : "src/main/login-shell.ts"],
    outfile: bundled,
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  if (mode === "probe") {
    // Keep the real scratchRepository spawn and wait for its exit, without
    // putting the macOS system Git launcher on the PTY test's critical path.
    // probe-launch.test.ts verifies repository creation with real Git.
    await writeFile(
      join(directory, "git"),
      `#!/bin/sh
[ "$3" = init ] || exit 1
# A detached probe must have no controlling terminal.
if ( : </dev/tty ) 2>/dev/null; then exit 1; fi
echo "git init detached" >> "$HOME/progress"
`,
      { mode: 0o700 },
    );
    await writeFile(
      join(directory, "draft.json"),
      await readFile("tests/fixtures/agent-plugins-v2/copilot.json"),
    );
    await writeFile(
      join(directory, "copilot"),
      `#!/bin/bash
if [ "$1" = "--version" ] || [ "$1" = "--help" ]; then
  exec /bin/bash --noprofile --norc -ic '
    . "$HOME/guard.sh" || exit 1
    if [ "$1" = "--version" ]; then fixture_wait metadata; fi
    echo "GitHub Copilot CLI 1.0.95. --interactive"
  ' fixture "$1"
fi
. "$HOME/guard.sh" || exit 1
printf 'FIXTURE_CLI_'
printf 'SCREEN\\r\\n'
echo "waiting for PTY input" >> "$HOME/progress"
fixture_read && echo "received PTY input" >> "$HOME/progress"
`,
      { mode: 0o700 },
    );
  }
  const args = nodeArgs(
    resolve("tests/fixtures/login-shell/foreground.js"),
    bundled,
    shell,
    mode === "probe" ? resolve("tests/fixtures/login-shell/probe.js") : "",
  );
  const env = {
    ...options.env,
    PATH: mode === "probe" ? `${directory}:${options.env.PATH}` : options.env.PATH,
    TMPDIR: directory,
    FIXTURE_PTY: resolve("node_modules/node-pty"),
  };
  return { args, options: { ...options, env } };
}

it.skipIf(process.platform === "win32")(
  "rejects a probe that completes preparation without releasing the metadata cohort",
  async () => {
    // Test foreground.js's barrier independently of the full PTY probe below.
    // Share one FIFO read across the login cohort, then finish every metadata
    // preparation without announcing a single metadata reader.
    const { options } = await fixture();
    await run("mkfifo", [join(directory, "release")], { env: options.env });
    const probe = join(directory, "unreleased.cjs");
    await writeFile(
      probe,
      String.raw`const { appendFileSync } = require("node:fs");
const { open } = require("node:fs/promises");
const fifo = open("release", "r+");
const released = fifo.then(async (file) => {
  try {
    await file.read(Buffer.alloc(1));
    return { stdout: "fixture-value" };
  } finally {
    await file.close();
  }
});
exports.readLoginShell = async () => {
  await fifo;
  appendFileSync("login", process.pid + "\n");
  return released;
};
exports.complete = (concurrentReads, trace) =>
  concurrentReads("metadata", async () => ({ dispose: () => trace("disposed") }));
`,
    );
    const args = nodeArgs(resolve("tests/fixtures/login-shell/foreground.js"), probe);
    const result = run(process.execPath, args, options);
    await expect(result).rejects.toHaveProperty("code", 1);
    await expect(result).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("metadata finished without releasing 24 readers"),
    );
    await expect(result).rejects.toHaveProperty("stdout", expect.not.stringContaining("COMPLETE"));
    expect(await readFile(join(directory, "progress"), "utf8")).toBe(
      "login\nlogin released\nmetadata\n" + "disposed\n".repeat(24),
    );
  },
);

it.skipIf(process.platform === "win32").each(["login", "probe"] as const)(
  "%s concurrent interactive reads never stop the foreground PTY process group",
  async (mode) => {
    const { args, options } = await foregroundFixture(mode);
    const pty = await import("node-pty");
    const terminal = pty.spawn(
      "/bin/bash",
      [
        "--noprofile",
        "--norc",
        "-ic",
        '. "$HOME/guard.sh" || exit 1; "$@"; result=$?; if [ "$result" -eq 0 ]; then exit 0; fi; fixture_read',
        "supervisor",
        process.execPath,
        ...args,
      ],
      {
        cwd: directory,
        env: options.env,
      },
    );
    let output = "";
    const state = { exited: false };
    terminal.onData((data) => {
      output += data;
    });
    terminal.onExit(() => {
      state.exited = true;
    });
    const pids = new Set<number>([terminal.pid]);
    let stopped = "";
    let live: string[][] = [];
    try {
      const deadline = Date.now() + 4000;
      while (!state.exited && Date.now() < deadline) {
        const { stdout } = await run("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat="], {
          env: options.env,
        });
        const rows = stdout
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+/));
        // Include descendants that bash moved into their own job-control groups.
        for (;;) {
          const before = pids.size;
          for (const [pid, parent] of rows) if (pids.has(Number(parent))) pids.add(Number(pid));
          if (pids.size === before) break;
        }
        live = rows.filter(([pid]) => pids.has(Number(pid)));
        stopped = live
          .filter(([, , , state]) => state?.includes("T"))
          .map((row) => row.join(" "))
          .join("\n");
        if (stopped) break;
        await new Promise((resolvePoll) => setTimeout(resolvePoll, 10));
      }
      const snapshot = { output, exited: state.exited };
      expect(stopped, `stopped processes; output=${snapshot.output}`).toBe("");
      expect(snapshot.output).not.toContain("Stopped");
      let diagnostics = "";
      if (!snapshot.exited || !snapshot.output.includes("COMPLETE")) {
        const [progress, login, metadata] = await Promise.all(
          ["progress", "login", "metadata"].map((name) =>
            readFile(join(directory, name), "utf8").catch(() => ""),
          ),
        );
        diagnostics = JSON.stringify({
          ...snapshot,
          progress,
          login,
          metadata,
          live,
        });
      }
      expect(snapshot.output, diagnostics).toContain("READY:");
      expect(snapshot.output, diagnostics).toContain("COMPLETE");
      if (mode === "probe") {
        expect(snapshot.output).toContain("FIXTURE_CLI_SCREEN");
        expect(await readFile(join(directory, "progress"), "utf8")).toContain(
          "prepare repository\ngit init detached\nmetadata\n",
        );
      }
      expect(snapshot.exited, diagnostics).toBe(true);
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* Already exited. */
        }
      }
      terminal.kill("SIGKILL");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "preserves output and rejects shell failures and missing executables",
  async () => {
    const { shell, options } = await fixture();
    expect(
      await readLoginShell(shell, ["-ilc", "printf 'a\\000b'; printf err >&2"], options),
    ).toMatchObject({ stdout: "a\0b" });
    await expect(readLoginShell(shell, ["-ilc", "exit 3"], options)).rejects.toThrow("failed");
    await expect(readLoginShell(join(directory, "absent"), [], options)).rejects.toThrow();
  },
);

it.skipIf(process.platform === "win32").each(["timeout", "stdout", "stderr", "exit"] as const)(
  "kills the detached shell and descendants on %s",
  async (mode) => {
    const { directory, result, liveProcesses } = await detachedFixture(mode);
    if (mode === "timeout") {
      // The deadline can expire before either startup PID file is written.
      await expect(result).rejects.toThrow("timed out");
    } else {
      if (mode === "exit") await expect(result).resolves.toMatchObject({ stdout: "" });
      else await expect(result).rejects.toThrow("output limit");
      for (const name of ["parent", "descendant"]) {
        expect(await readFile(join(directory, name), "utf8")).toMatch(/^[1-9]\d*\n$/);
      }
    }
    expect(await liveProcesses()).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "stops the live fixture without signaling a recycled process group",
  async ({ onTestFinished }) => {
    const { directory, result, liveProcesses } = await detachedFixture("cleanup");
    await expect.poll(liveProcesses).toHaveLength(2);

    const unrelated = spawn(
      process.execPath,
      nodeArgs("-e", "process.stdin.resume();"),
      // The enclosing run directory outlives detached fixture cleanup.
      { cwd: dirname(directory), detached: true, env: {}, stdio: ["pipe", "ignore", "ignore"] },
    );
    const closed = new Promise<void>((resolveClose) => unrelated.once("close", resolveClose));
    onTestFinished(async () => {
      // afterEach has already run. EOF lets the independent process exit normally.
      unrelated.stdin.end();
      await closed;
      expect(unrelated.exitCode).toBe(0);
      await expect(result).resolves.toMatchObject({ stdout: "" });
    });
    await once(unrelated, "spawn");
    // Stand in for a recycled PGID without allocating a specific kernel PID.
    await writeFile(join(directory, "parent"), `${String(unrelated.pid)}\n`);
  },
);

it("bounds reads and reports output, exit and spawn errors on every platform", async () => {
  directory = await mkdtemp(join(tmpdir(), "foom-login-node-"));
  const options = { encoding: "utf8" as const, cwd: directory, timeout: 5000, maxBuffer: 4096 };
  expect(
    await readLoginShell(
      process.execPath,
      nodeArgs("-e", "process.stdout.write('out'); process.stderr.write('err')"),
      options,
    ),
  ).toEqual({ stdout: "out", stderr: "err" });
  await expect(
    readLoginShell(process.execPath, nodeArgs("-e", "process.exit(2)"), options),
  ).rejects.toThrow("failed");
  await expect(readLoginShell(join(directory, "missing"), [], options)).rejects.toThrow();
  await expect(
    readLoginShell(process.execPath, nodeArgs("-e", holdNode), {
      ...options,
      timeout: 100,
    }),
  ).rejects.toThrow("timed out");
  for (const stream of ["stdout", "stderr"]) {
    await expect(
      readLoginShell(
        process.execPath,
        nodeArgs("-e", `process.${stream}.write('x'.repeat(8192))`),
        options,
      ),
    ).rejects.toThrow("output limit");
  }
});

it.skipIf(process.platform === "win32")(
  "cancellation kills a detached read and revokes its abort listener",
  async () => {
    const { options } = await fixture();
    const abort = new AbortController();
    const script = join(directory, "fixture-read.js");
    await writeFile(
      script,
      `${holdNode} require('node:fs').writeFileSync(process.argv[2], 'ready');`,
    );
    const ready = join(directory, "ready");
    const work = readLoginShell(process.execPath, nodeArgs(script, ready), {
      ...options,
      signal: abort.signal,
    });
    await expect.poll(() => readFile(ready, "utf8").catch(() => "")).toBe("ready");
    abort.abort();
    await expect(work).rejects.toThrow("cancelled");
    expect(getEventListeners(abort.signal, "abort")).toEqual([]);
    await expect(
      readLoginShell(process.execPath, nodeArgs(script, ready), {
        ...options,
        signal: abort.signal,
      }),
    ).rejects.toThrow("cancelled");
  },
);

it("accepts nonzero help exits without accepting timeout, overflow or signal termination", async () => {
  directory = await mkdtemp(join(tmpdir(), "foom-help-read-"));
  const options = {
    encoding: "utf8" as const,
    cwd: directory,
    timeout: 5000,
    maxBuffer: 4096,
    allowNonzeroExit: true,
  };
  expect(
    await readLoginShell(
      process.execPath,
      nodeArgs(
        "-e",
        "process.stdout.write('usage'); process.stderr.write('--prompt-interactive'); process.exitCode = 2",
      ),
      options,
    ),
  ).toEqual({ stdout: "usage", stderr: "--prompt-interactive" });
  await expect(
    readLoginShell(process.execPath, nodeArgs("-e", holdNode), {
      ...options,
      timeout: 100,
    }),
  ).rejects.toThrow("timed out");
  for (const stream of ["stdout", "stderr"]) {
    await expect(
      readLoginShell(
        process.execPath,
        nodeArgs("-e", `process.${stream}.write('x'.repeat(8192))`),
        options,
      ),
    ).rejects.toThrow("output limit");
  }
  if (process.platform !== "win32") {
    await expect(
      readLoginShell(
        process.execPath,
        nodeArgs("-e", "process.kill(process.pid, 'SIGKILL')"),
        options,
      ),
    ).rejects.toThrow("failed");
  }
});

it.each(["stdout", "stderr"])(
  "strict reads reject malformed %s without changing default decoding",
  async (stream) => {
    directory = await mkdtemp(join(tmpdir(), "foom-invalid-help-"));
    const options = { encoding: "utf8" as const, cwd: directory, timeout: 5000, maxBuffer: 4096 };
    const args = nodeArgs(
      "-e",
      `process.${stream}.write(Buffer.from([255])); process.stderr.write(' --prompt-interactive'); process.exitCode = 2`,
    );
    await expect(
      readLoginShell(process.execPath, args, {
        ...options,
        allowNonzeroExit: true,
        fatalUtf8: true,
      }),
    ).rejects.toThrow("Invalid login shell output");
    const legacy = await readLoginShell(
      process.execPath,
      nodeArgs("-e", `process.${stream}.write(Buffer.from([255]))`),
      options,
    );
    expect(legacy[stream === "stdout" ? "stdout" : "stderr"]).toBe("\ufffd");
  },
);
