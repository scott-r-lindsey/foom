import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterAll, expect, test, vi } from "vitest";
import { agyPluginFiles } from "../../../../src/main/agents/agy-observer";
import { HookReceiver } from "../../../../src/main/agents/hook-receiver";
import type { HookSignal } from "../../../../src/shared/hooks";
import { windowsObserver } from "../../../helpers/observer-process";
import { nativeDeadline } from "../../../helpers/native-test-policy";
import { UNREACHABLE_PROXY } from "../../../helpers/unreachable-proxy";

const directories: string[] = [];
const supervisors: Promise<Error | null>[] = [];
// A job owns every Windows worker from birth, including workers whose command
// line is already unavailable during exit. Join supervisors before deleting cwd.
afterAll(async () => {
  const started = performance.now();
  const failures = (await Promise.all(supervisors)).filter((error) => error !== null);
  if (failures.length > 0) throw new AggregateError(failures, "Observer cleanup failed");
  for (const dir of directories) await rm(dir, { recursive: true, force: true });
  console.info(`Observer cleanup total: ${String(Math.round(performance.now() - started))}ms`);
}, nativeDeadline(15000));
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "foom agy's $observer-"));
  directories.push(dir);
  await mkdir(dir, { recursive: true });
  for (const [name, source] of Object.entries(agyPluginFiles(process.platform)))
    await writeFile(join(dir, name), source);
  await writeFile(join(dir, "order"), "0");
  return dir;
}
async function run(
  dir: string,
  env: NodeJS.ProcessEnv,
  event: string,
  input?: string,
  counterFailure?: "FOOM_HOOK_ORDER" | "missing file" | "lock" | "invalid" | "maximum",
) {
  const observerEnv = {
    ...env,
    FOOM_HOOK_ORDER: counterFailure === "FOOM_HOOK_ORDER" ? undefined : join(dir, "order"),
  };
  let result: { stdout: string; stderr: string; elapsed: number };
  if (process.platform === "win32") {
    const observer = windowsObserver(dir, observerEnv, event, input);
    supervisors.push(observer.closed);
    const parent = await observer.result;
    console.info(
      `Observer ${event} lifetime: ${String(Math.round(parent.elapsed))}ms; script: ${String(Math.round(parent.scriptElapsed))}ms; supervisor observation: ${String(Math.round(parent.observedElapsed))}ms`,
    );
    // Counter failure specifically checks that the script delegates without
    // waiting for stdin. The live transport cases still measure cold startup.
    result = counterFailure ? { ...parent, elapsed: parent.scriptElapsed } : parent;
  } else {
    const started = performance.now();
    result = await new Promise<{ stdout: string; stderr: string; elapsed: number }>(
      (resolve, reject) => {
        const child = execFile(
          "sh",
          ["./observer.sh", event],
          {
            cwd: dir,
            env: observerEnv,
            timeout: nativeDeadline(5000),
          },
          (error, stdout, stderr) => {
            if (error) reject(new Error("Observer failed", { cause: error }));
            else resolve({ stdout, stderr, elapsed: performance.now() - started });
          },
        );
        if (input !== undefined) child.stdin?.end(input);
      },
    );
  }
  console.info(`Observer ${event} parent exit: ${String(Math.round(result.elapsed))}ms`);
  // This product deadline is intentionally NOT platform-scaled.
  expect(result.elapsed).toBeLessThan(3000);
  return { stdout: result.stdout, stderr: result.stderr };
}

test("static plugin installs only observer events on both native shells", () => {
  for (const platform of ["linux", "win32"] as const) {
    const files = agyPluginFiles(platform);
    expect(files["hooks.json"]).not.toMatch(/Permission|continue|FOOM_TOKEN/u);
    expect(files["hooks.json"]).toContain(
      platform === "win32" ? "powershell.exe" : "sh ./observer.sh",
    );
    expect(files["hooks.json"]).toContain('"timeout":3');
    expect(files["plugin.json"]).toContain('"foomObserverVersion":6');
  }
});

test.each(["FOOM_HOOK_URL", "FOOM_SESSION", "FOOM_TOKEN"])(
  "inert without %s even when stdin remains open",
  { timeout: nativeDeadline(15000) },
  async (missing) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FOOM_HOOK_URL: "http://127.0.0.1:1/hooks",
      FOOM_SESSION: "session",
      FOOM_TOKEN: "token",
    };
    env[missing] = undefined;
    expect(await run(await fixture(), env, "Stop")).toEqual({
      stdout: process.platform === "win32" ? "{}\r\n" : "{}\n",
      stderr: "",
    });
  },
);

test.each(["PreInvocation", "PreToolUse", "PostToolUse", "Stop"])(
  "native shell delivers literal untrusted %s data and returns an empty result",
  { timeout: nativeDeadline(15000) },
  async (event) => {
    const signals: HookSignal[] = [];
    const receiver = await HookReceiver.listen((signal) => signals.push(signal));
    try {
      const dir = await fixture();
      // Exercise persisted sequence advancement across a decimal-width change.
      await writeFile(join(dir, "order"), "9");
      const launch = receiver.register("terminal", "agy");
      const result = await run(
        dir,
        { ...process.env, ...UNREACHABLE_PROXY, ...launch.env },
        event,
        JSON.stringify({
          conversationId: "session",
          terminationReason: "model_stop",
          fullyIdle: true,
          output: "$(touch no) `no` é 🌑",
        }),
      );
      expect(JSON.parse(result.stdout)).toEqual(
        event === "PreToolUse" ? { decision: "allow" } : {},
      );
      expect(result.stderr).toBe("");
      expect(await readFile(join(dir, "order"), "utf8")).toBe("10");
      await vi.waitFor(
        () => {
          expect(signals.at(-1)?.signal).toBe(
            `plugin:agy:${event === "Stop" ? "stop-idle" : event}`,
          );
        },
        {
          timeout: nativeDeadline(3000),
        },
      );
    } finally {
      await receiver.close();
    }
  },
);

test("native shell returns an empty result after the receiver is gone", {
  timeout: nativeDeadline(10000),
}, async () => {
  const receiver = await HookReceiver.listen(() => undefined);
  const launch = receiver.register("terminal", "agy");
  await receiver.close();
  expect(
    JSON.parse(
      (
        await run(
          await fixture(),
          { ...process.env, ...UNREACHABLE_PROXY, ...launch.env },
          "Stop",
          "{}",
        )
      ).stdout,
    ),
  ).toEqual({});
});

test("observer exits before an unresponsive HTTP receiver finishes", {
  timeout: nativeDeadline(10000),
}, async () => {
  const payload = JSON.stringify({ conversationId: "session", output: "é 🌑 $(exit 99) `exit`" });
  let received: string | undefined;
  let disconnected = false;
  const server = createServer((request) => {
    request.socket.on("close", () => {
      disconnected = true;
    });
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received = Buffer.concat(chunks).toString("utf8");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  try {
    const result = await run(
      await fixture(),
      {
        ...process.env,
        FOOM_HOOK_URL: `http://127.0.0.1:${String(address.port)}/hooks`,
        FOOM_SESSION: "session",
        FOOM_TOKEN: "token",
      },
      "PreInvocation",
      payload,
    );
    expect(JSON.parse(result.stdout)).toEqual({});
    await vi.waitFor(
      () => {
        expect(received).toBe(payload);
      },
      { timeout: nativeDeadline(3000) },
    );
    expect(disconnected).toBe(false);
    // The parent has returned while the server still has not sent any response.
    expect(result.stderr).toBe("");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
});

test.skipIf(process.platform !== "win32")(
  "parent lifetime includes shell startup but excludes delayed supervisor observation",
  { timeout: nativeDeadline(15000) },
  async () => {
    const dir = await fixture();
    // Keep the child alive long enough to verify that actual runtime is counted.
    await writeFile(
      join(dir, "observer.ps1"),
      "Start-Sleep -Milliseconds 200; [Console]::Out.WriteLine('{}')",
    );
    const observer = windowsObserver(dir, process.env, "Stop", "{}", 3200);
    supervisors.push(observer.closed);
    const result = await observer.result;
    expect(JSON.parse(result.stdout)).toEqual({});
    expect(result.scriptElapsed).toBeGreaterThanOrEqual(200);
    expect(result.elapsed).toBeGreaterThanOrEqual(result.scriptElapsed);
    expect(result.elapsed).toBeLessThan(3000);
    expect(result.observedElapsed - result.elapsed).toBeGreaterThanOrEqual(3000);
    expect(await observer.closed).toBeNull();
  },
);

test.skipIf(process.platform !== "win32")(
  "supervisor waits for detached workers after publishing the parent result",
  { timeout: nativeDeadline(15000) },
  async () => {
    const dir = await fixture();
    await writeFile(
      join(dir, "send.ps1"),
      "Start-Sleep -Milliseconds 1500; [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'finished'), 'done')",
    );
    const observer = windowsObserver(
      dir,
      {
        ...process.env,
        FOOM_HOOK_URL: "http://127.0.0.1:1/hooks",
        FOOM_SESSION: "session",
        FOOM_TOKEN: "token",
        FOOM_HOOK_ORDER: join(dir, "order"),
      },
      "Stop",
      "{}",
    );
    supervisors.push(observer.closed);
    expect(JSON.parse((await observer.result).stdout)).toEqual({});
    await expect(readFile(join(dir, "finished"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await observer.closed).toBeNull();
    expect(await readFile(join(dir, "finished"), "utf8")).toBe("done");
  },
);

test.skipIf(process.platform !== "win32")(
  "supervisor failures reject the result and remain visible to cleanup",
  { timeout: nativeDeadline(15000) },
  async () => {
    const dir = await fixture();
    await writeFile(join(dir, "observer.ps1"), "exit 7");
    const observer = windowsObserver(dir, process.env, "Stop", "{}");
    await expect(observer.result).rejects.toThrow("Observer supervisor failed");
    expect(await observer.closed).toBeInstanceOf(Error);
  },
);

test.skipIf(process.platform !== "win32")(
  "drain failure reports fixed phases and owned survivors without observer data",
  { timeout: nativeDeadline(15000) },
  async () => {
    const dir = await fixture();
    await writeFile(
      join(dir, "send.ps1"),
      "[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot 'worker-pid'), [string]$PID); Start-Sleep -Seconds 60",
    );
    const observer = windowsObserver(
      dir,
      {
        ...process.env,
        FOOM_HOOK_URL: "http://127.0.0.1:1/hooks",
        FOOM_SESSION: "private-session-909",
        FOOM_TOKEN: "private-token-909",
        FOOM_HOOK_ORDER: join(dir, "order"),
      },
      "Stop",
      '{"output":"private-payload-909"}',
    );
    expect(JSON.parse((await observer.result).stdout)).toEqual({});
    // This failure is expected and joined here rather than in afterAll.
    const failure = await observer.closed;
    expect(failure).toBeInstanceOf(Error);
    const message = failure?.message ?? "";
    const phases = [...message.matchAll(/observer-phase timestamp=(\S+) phase=(\S+)/gu)];
    expect(phases.map((match) => match[2])).toEqual([
      "parent-start",
      "parent-exit",
      "parent-result",
      "drain-start",
      "drain-failed",
    ]);
    for (const match of phases) expect(Number.isFinite(Date.parse(match[1] ?? ""))).toBe(true);
    const pid = await readFile(join(dir, "worker-pid"), "utf8");
    expect(message).toMatch(/observer-job active=[1-9]\d* total=\d+ terminated=\d+/u);
    expect(message).toContain(`observer-member pid=${pid} exited=false`);
    expect(message).toMatch(/observer-parent pid=\d+ exited=true exitCode=0 exitTime=\S+/u);
    expect(message).not.toMatch(/private-session-909|private-token-909|private-payload-909/u);
    expect(message).not.toContain(dir);
  },
);

test.each(["FOOM_HOOK_ORDER", "missing file", "lock", "invalid", "maximum"] as const)(
  "pre-tool delegates on %s failure without consuming open stdin",
  { timeout: nativeDeadline(15000) },
  async (failure) => {
    const dir = await fixture();
    if (failure === "lock") await mkdir(join(dir, "order.lock"));
    if (failure === "invalid") await writeFile(join(dir, "order"), "invalid");
    if (failure === "maximum") await writeFile(join(dir, "order"), "2147483647");
    // A missing credential is already covered above; exercise counter failures
    // with every transport credential present and an intentionally open pipe.
    if (failure === "missing file") await rm(join(dir, "order"));
    expect(
      await run(
        dir,
        {
          ...process.env,
          FOOM_HOOK_URL: "http://127.0.0.1:1/hooks",
          FOOM_SESSION: "fixture-session",
          FOOM_TOKEN: "fixture-token",
        },
        "PreToolUse",
        undefined,
        failure,
      ),
    ).toEqual({
      stdout: process.platform === "win32" ? '{"decision":"allow"}\r\n' : '{"decision":"allow"}\n',
      stderr: "",
    });
  },
);

test("pre-tool delegates and exits within its deadline when credentialed stdin stays open", {
  timeout: nativeDeadline(15000),
}, async () => {
  expect(
    await run(
      await fixture(),
      {
        ...process.env,
        FOOM_HOOK_URL: "http://127.0.0.1:1/hooks",
        FOOM_SESSION: "fixture-session",
        FOOM_TOKEN: "fixture-token",
      },
      "PreToolUse",
    ),
  ).toEqual({
    stdout: process.platform === "win32" ? '{"decision":"allow"}\r\n' : '{"decision":"allow"}\n',
    stderr: "",
  });
});
