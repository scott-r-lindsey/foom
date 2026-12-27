import { ControlError } from "../../../../src/shared/control-validation";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
const mock = vi.hoisted(() => ({
  read: vi.fn(),
  socket: vi.fn(),
  spawn: vi.fn(),
  serve: vi.fn(),
  path: vi.fn(),
  check: vi.fn(),
  observe: vi.fn(),
  cli: vi.fn(),
  mcp: vi.fn(),
  stage: vi.fn(),
  recipe: vi.fn(),
  trust: vi.fn(),
  guarded: [] as unknown[],
}));
vi.mock("../../../../src/shared/stdio-errors", () => ({
  guardStandardOutput: (...args: unknown[]) => mock.guarded.push(args),
}));
vi.mock("../../../../src/terminal-host/remote/agent-helper", () => ({
  observeRemote: mock.observe,
  remoteCli: mock.cli,
  remoteMcp: mock.mcp,
}));
vi.mock("../../../../src/terminal-host/remote/agent-launch", () => ({
  stageRemotePlugin: mock.stage,
}));
vi.mock("../../../../src/terminal-host/remote/host-recipe", () => ({
  runHostRecipe: mock.recipe,
  runOriginTrust: mock.trust,
}));
vi.mock("node:sea", () => ({ isSea: () => false }));
vi.mock("node:fs", () => ({ readFileSync: mock.read }));
vi.mock("node:net", () => ({ createConnection: mock.socket, Socket: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mock.spawn }));
vi.mock("node:os", () => ({ homedir: () => "/fixture" }));
vi.mock("../../../../src/terminal-host/remote/daemon", () => ({
  serveHost: mock.serve,
  remoteShell: () => "/fixture/shell",
}));
vi.mock("../../../../src/terminal-host/remote/private-path", () => ({
  hostSocket: mock.path,
  checkSocket: mock.check,
}));
import { runHost } from "../../../../src/terminal-host/remote/main";
class Socket extends EventEmitter {
  destroy = vi.fn();
  pipe = vi.fn();
}
let socket: Socket;
let server: EventEmitter;
const close = vi.fn();
const unref = vi.fn();
let signals: Record<string, Set<unknown>>;
const exitCode = process.exitCode;
let stdinEnd: Set<unknown>;
let stdoutError: Set<unknown>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mock.observe.mockResolvedValue(undefined);
  mock.mcp.mockResolvedValue(undefined);
  mock.cli.mockResolvedValue({ alias: "opaque" });
  mock.stage.mockResolvedValue("/fixture/plugin-assets");
  socket = new Socket();
  server = new EventEmitter();
  mock.read.mockReset().mockReturnValue(Buffer.from("artifact"));
  mock.path.mockReturnValue("/fixture/socket");
  mock.check.mockReturnValue(undefined);
  mock.socket.mockImplementation(() => {
    socket = new Socket();
    return socket;
  });
  mock.serve.mockReturnValue({ server, close });
  close.mockResolvedValue(undefined);
  mock.spawn.mockReturnValue({ on: vi.fn(), unref });
  vi.spyOn(process, "umask").mockReturnValue(0o22);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(process.stdin, "pipe").mockImplementation((destination) => destination);
  signals = {
    SIGTERM: new Set(process.listeners("SIGTERM")),
    SIGINT: new Set(process.listeners("SIGINT")),
  };
  stdinEnd = new Set(
    process.stdin
      .listeners("end")
      .filter(
        (listener): listener is (...args: unknown[]) => void => typeof listener === "function",
      ),
  );
  stdoutError = new Set(
    process.stdout
      .listeners("error")
      .filter(
        (listener): listener is (...args: unknown[]) => void => typeof listener === "function",
      ),
  );
});
afterEach(() => {
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    for (const listener of process.listeners(signal))
      if (!signals[signal]?.has(listener)) process.removeListener(signal, listener);
  for (const listener of process.stdin
    .listeners("end")
    .filter((listener): listener is (...args: unknown[]) => void => typeof listener === "function"))
    if (!stdinEnd.has(listener)) process.stdin.removeListener("end", listener);
  for (const listener of process.stdout
    .listeners("error")
    .filter((listener): listener is (...args: unknown[]) => void => typeof listener === "function"))
    if (!stdoutError.has(listener)) process.stdout.removeListener("error", listener);
  process.exitCode = exitCode;
  vi.useRealTimers();
});
test("the relay does not initialize daemon modules", async () => {
  vi.resetModules();
  vi.doMock("../../../../src/terminal-host/remote/daemon", () => {
    throw new Error("The relay must not initialize the daemon");
  });
  try {
    const { runHost: relay } = await import("../../../../src/terminal-host/remote/main");
    await relay(["node", "host", "--connect"]);
    expect(mock.serve).not.toHaveBeenCalled();
    expect(mock.socket).toHaveBeenCalledOnce();
  } finally {
    vi.doMock("../../../../src/terminal-host/remote/daemon", () => ({
      serveHost: mock.serve,
      remoteShell: () => "/fixture/shell",
    }));
    vi.resetModules();
  }
});
async function freshHost() {
  vi.resetModules();
  mock.guarded.length = 0;
  const host = await import("../../../../src/terminal-host/remote/main");
  const [stdout, stderr, fail] = mock.guarded[0] as [unknown, unknown, () => void];
  expect([stdout, stderr]).toEqual([process.stdout, process.stderr]);
  return { runHost: host.runHost, fail };
}
test("failed host output stays nonzero without crashing on the stream error", async () => {
  const host = await freshHost();
  process.exitCode = 0;
  host.fail();
  expect(process.exitCode).toBe(1);
  process.exitCode = 2;
  host.fail();
  expect(process.exitCode).toBe(2);
});
test("a successful recipe cannot erase an earlier output failure", async () => {
  const host = await freshHost();
  mock.recipe.mockResolvedValueOnce(0);
  host.fail();
  await host.runHost(["node", "host", "--recipe", "install-plugin"]);
  await vi.waitFor(() => {
    expect(mock.recipe).toHaveBeenCalled();
  });
  await Promise.resolve();
  expect(process.exitCode).toBe(1);
  mock.recipe.mockResolvedValueOnce(5);
  await host.runHost(["node", "host", "--recipe", "install-plugin"]);
  await vi.waitFor(() => {
    expect(process.exitCode).toBe(5);
  });
});
test("an output failure after a recipe resolves still fails the process", async () => {
  const host = await freshHost();
  mock.recipe.mockResolvedValueOnce(0);
  await host.runHost(["node", "host", "--recipe", "install-plugin"]);
  await vi.waitFor(() => {
    expect(process.exitCode).toBe(0);
  });
  host.fail();
  expect(process.exitCode).toBe(1);
});
test("daemon shutdown after an output failure exits nonzero", async () => {
  const host = await freshHost();
  await host.runHost(["node", "host", "--daemon"]);
  host.fail();
  const term = process.listeners("SIGTERM").at(-1);
  if (!term) throw new Error("No signal handler");
  term("SIGTERM");
  await Promise.resolve();
  expect(close).toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
test("cli replies keep their own failure status, and success becomes failure, after output fails", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const host = await freshHost();
    process.exitCode = 0;
    host.fail();
    mock.cli.mockResolvedValueOnce({ error: "no_parent" });
    await host.runHost(["host", "entry", "--cli", "whoami"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(process.exitCode).toBe(3);
    process.exitCode = 0;
    mock.cli.mockResolvedValueOnce({ error: "denied" });
    await host.runHost(["host", "entry", "--cli", "whoami"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(process.exitCode).toBe(1);
  } finally {
    output.mockRestore();
  }
});
test("invalid argv never starts a daemon or relay", async () => {
  for (const argv of [
    ["host"],
    ["host", "file", "--unknown"],
    ["host", "file", "--daemon", "extra"],
  ]) {
    await runHost(argv);
    expect(process.exitCode).toBe(2);
  }
  expect(mock.serve).not.toHaveBeenCalled();
  expect(mock.read).not.toHaveBeenCalled();
});
test("daemon errors and signal cleanup have fixed exit status", async () => {
  await runHost(["node", "host", "--daemon"]);
  expect(mock.read).toHaveBeenCalledExactlyOnceWith(process.execPath);
  expect(mock.serve).toHaveBeenCalledWith(
    createHash("sha256").update("artifact").digest("hex"),
    0o22,
  );
  server.emit("error", new Error("busy"));
  expect(process.exitCode).toBe(1);
  const term = process.listeners("SIGTERM").at(-1);
  if (!term) throw new Error("No signal handler");
  term("SIGTERM");
  await Promise.resolve();
  expect(close).toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
  close.mockRejectedValueOnce(new Error("shutdown failed"));
  const interrupt = process.listeners("SIGINT").at(-1);
  if (!interrupt) throw new Error("No interrupt handler");
  interrupt("SIGINT");
  await Promise.resolve();
  expect(process.exitCode).toBe(1);
});
test("daemon refuses startup when its executable cannot be hashed", async () => {
  mock.read.mockImplementationOnce(() => {
    throw new Error("unreadable executable");
  });
  await expect(runHost(["node", "host", "--daemon"])).rejects.toThrow("unreadable executable");
  expect(mock.serve).not.toHaveBeenCalled();
  expect(mock.socket).not.toHaveBeenCalled();
});
test("relay validates the socket twice and pipes only stdio", async () => {
  mock.read.mockImplementationOnce(() => {
    throw new Error("Executable read must not be needed by the relay");
  });
  await runHost(["node", "host", "--connect"]);
  socket.emit("connect");
  expect(mock.read).not.toHaveBeenCalled();
  expect(mock.check).toHaveBeenCalledTimes(2);
  expect(socket.pipe).toHaveBeenCalledWith(process.stdout);
  const end = process.stdin.listeners("end").at(-1);
  end?.();
  const error = process.stdout.listeners("error").at(-1);
  error?.();
  expect(socket.destroy).toHaveBeenCalledTimes(2);
});
test("missing daemon starts detached once; startup retries are bounded and stale sockets are refused", async () => {
  mock.check.mockImplementation(() => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  await runHost(["node", "host", "--connect"]);
  socket.emit("error", { code: "ENOENT" });
  expect(mock.spawn).toHaveBeenCalledWith(
    process.execPath,
    ["--daemon"],
    expect.objectContaining({ detached: true, stdio: "ignore" }),
  );
  expect(unref).toHaveBeenCalled();
  for (let i = 0; i < 100; i++) {
    await vi.advanceTimersByTimeAsync(20);
    socket.emit("error", { code: "ECONNREFUSED" });
  }
  expect(mock.spawn).toHaveBeenCalledTimes(1);
  expect(process.exitCode).toBe(1);
  await runHost(["node", "host", "--connect"]);
  socket.emit("error", { code: "ECONNREFUSED" });
  expect(mock.spawn).toHaveBeenCalledTimes(1);
});
test("unsafe sockets and failed detached starts fail closed", async () => {
  mock.check.mockImplementationOnce(() => {
    throw new Error("unsafe");
  });
  await expect(runHost(["node", "host", "--connect"])).rejects.toThrow("unsafe");
  await runHost(["node", "host", "--connect"]);
  mock.check.mockImplementationOnce(() => {
    throw new Error("replaced");
  });
  socket.emit("connect");
  expect(socket.destroy).toHaveBeenCalled();
  const child = new EventEmitter();
  mock.spawn.mockReturnValueOnce(Object.assign(child, { unref }));
  await runHost(["node", "host", "--connect"]);
  socket.emit("error", { code: "ENOENT" });
  child.emit("error", new Error("spawn"));
  expect(process.exitCode).toBe(1);
});

test.each([{ flags: ["--attention"] }, { flags: ["--until", "handoff"] }])(
  "remote waits keep the console result envelope and exit codes (%j)",
  async ({ flags }) => {
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const args = ["host", "entry", "--cli", "wait-for", ...flags, "--json"];
    for (const timedOut of [true, false]) {
      const value = { result: { cursor: "cursor", timedOut } };
      mock.cli.mockResolvedValueOnce(value);
      await runHost(args);
      expect(output).toHaveBeenLastCalledWith(`${JSON.stringify(value)}\n`);
      expect(process.exitCode).toBe(timedOut ? 5 : 0);
    }
    mock.cli.mockRejectedValueOnce(new ControlError("invalid_request"));
    await runHost(args);
    expect(errors).toHaveBeenLastCalledWith('{"error":"invalid_request"}\n');
    expect(process.exitCode).toBe(2);
    mock.cli.mockResolvedValueOnce({ error: "forbidden" });
    await runHost(args);
    expect(errors).toHaveBeenLastCalledWith('{"error":"forbidden"}\n');
    expect(process.exitCode).toBe(3);
    mock.cli.mockRejectedValueOnce(new Error("private failure"));
    await runHost(args);
    expect(errors).toHaveBeenLastCalledWith(
      '{"error":"unavailable","reason":"service-unavailable"}\n',
    );
    expect(process.exitCode).toBe(4);
  },
);

test("remote CLI transport failures emit fixed reason fields without exception text", async () => {
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const args = ["host", "entry", "--cli", "call", "session_state", "--params", '{"id":"child"}'];
  mock.cli.mockRejectedValueOnce(new Error("private path"));
  await runHost([...args, "--json"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(errors).toHaveBeenLastCalledWith(
    '{"error":"unavailable","reason":"service-unavailable"}\n',
  );
  expect(process.exitCode).toBe(1);

  mock.cli.mockRejectedValueOnce(new ControlError("capacity", "busy"));
  await runHost(args);
  await vi.advanceTimersByTimeAsync(0);
  expect(errors).toHaveBeenLastCalledWith("capacity: busy. Retry after 1000 ms.\n");
});

test("remote helpers never connect to the terminal daemon and emit only fixed diagnostics on failure", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await runHost(["host", "entry", "--observe", "lifecycle", "stdin", "silent", "unordered"]);
  await runHost(["host", "entry", "--mcp"]);
  await runHost(["host", "entry", "--cli", "whoami", "--json"]);
  await runHost(["host", "entry", "--stage-plugin", "agy"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(mock.observe).toHaveBeenCalledWith(["lifecycle", "stdin", "silent", "unordered"]);
  expect(mock.mcp).toHaveBeenCalledOnce();
  expect(mock.cli).toHaveBeenCalledWith(["whoami", "--json"]);
  expect(mock.stage).toHaveBeenCalledWith("agy", "/fixture");
  expect(mock.socket).not.toHaveBeenCalled();
  expect(mock.read).not.toHaveBeenCalled();
  expect(output).toHaveBeenCalledWith('{"alias":"opaque"}\n');
  expect(output).toHaveBeenCalledWith("/fixture/plugin-assets\n");
  mock.mcp.mockRejectedValueOnce(new Error("never print this"));
  await runHost(["host", "entry", "--mcp"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(errors).toHaveBeenCalledWith("Remote launch request unavailable\n");
  expect(process.exitCode).toBe(1);
  mock.stage.mockRejectedValueOnce(new Error("private path"));
  await runHost(["host", "entry", "--stage-plugin", "agy"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(errors).toHaveBeenCalledWith("Remote plugin staging unavailable\n");
  output.mockRestore();
});

test("recipe mode returns only the helper exit code or a fixed failure", async () => {
  mock.recipe.mockResolvedValueOnce(7);
  await runHost(["node", "host", "--recipe", "git", "install", "debian", "a".repeat(64)]);
  await vi.waitFor(() => {
    expect(process.exitCode).toBe(7);
  });
  expect(mock.recipe).toHaveBeenLastCalledWith(["git", "install", "debian", "a".repeat(64)]);
  mock.recipe.mockRejectedValueOnce(new Error("PRIVATE"));
  await runHost(["node", "host", "--recipe"]);
  await vi.waitFor(() => {
    expect(process.exitCode).toBe(1);
  });
});

test("trust-origin selects the interactive helper without starting a daemon", async () => {
  mock.trust.mockResolvedValue(0);
  await runHost(["host", "host", "--trust-origin", "git@forge.test:repo"]);
  await vi.waitFor(() => {
    expect(mock.trust).toHaveBeenCalledWith(["git@forge.test:repo"]);
  });
  expect(mock.serve).not.toHaveBeenCalled();
});

test("SEA entry refuses startup with a fixed diagnostic on initialization failure", async () => {
  vi.resetModules();
  vi.doMock("node:sea", () => ({ isSea: () => true }));
  const errors = vi.spyOn(process.stderr, "write");
  const argv = process.argv;
  process.argv = ["node", "host", "--connect"];
  mock.check.mockImplementationOnce(() => {
    throw new Error("PRIVATE");
  });
  try {
    await import("../../../../src/terminal-host/remote/main");
    await vi.waitFor(() => {
      expect(errors).toHaveBeenCalledWith("Host startup unavailable\n");
      expect(process.exitCode).toBe(1);
    });
  } finally {
    process.argv = argv;
    vi.doMock("node:sea", () => ({ isSea: () => false }));
    vi.resetModules();
  }
});

test("a detached inventory fixture has independent startup and orphan deadlines", async () => {
  vi.stubGlobal("LOCAL_FIXTURE", true);
  const stop = vi.fn();
  const drain = Promise.withResolvers<undefined>();
  const terminate = vi.fn();
  const daemon = vi.fn().mockResolvedValue({ close: stop, terminate, idle: drain.promise });
  vi.doMock("../../../../src/terminal-host/local-daemon", () => ({ localDaemon: daemon }));
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  try {
    const running = runHost(["node", "host", "--local-fixture"]);
    await vi.dynamicImportSettled();
    vi.advanceTimersByTime(5000);
    expect(daemon).toHaveBeenCalledWith(process.execPath, expect.anything(), 4);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(55000);
    expect(terminate).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(process.listeners("SIGTERM")).toContain(terminate);
    drain.resolve(undefined);
    await expect(running).rejects.toThrow("exit");
    expect(stop).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    stop.mockImplementation(() => {
      throw new Error("replaced socket");
    });
    await expect(runHost(["node", "host", "--local-fixture"])).rejects.toThrow("exit");
    expect(exit).toHaveBeenLastCalledWith(1);
    // Check the deadline before a readiness failure leaves its startup timer armed.
    const readiness = Promise.withResolvers<never>();
    daemon.mockClear().mockReturnValueOnce(readiness.promise);
    exit.mockClear();
    const starting = runHost(["node", "host", "--local-fixture"]);
    try {
      await vi.dynamicImportSettled();
      expect(daemon).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(4999);
      expect(exit).not.toHaveBeenCalled();
      expect(() => vi.advanceTimersByTime(1)).toThrow("exit");
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      // The mocked process.exit throws in the timer, leaving runHost awaiting readiness.
      readiness.reject(new Error("readiness failed"));
      await expect(starting).rejects.toThrow("exit");
    }
    daemon.mockRejectedValueOnce(new Error("readiness failed"));
    await expect(runHost(["node", "host", "--local-fixture"])).rejects.toThrow("exit");
    expect(exit).toHaveBeenLastCalledWith(1);
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("../../../../src/terminal-host/local-daemon");
  }
});
