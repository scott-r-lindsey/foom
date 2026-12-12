import type { TerminalTelemetry } from "../../../src/shared/desktop";
import { EventEmitter } from "node:events";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
const mock = vi.hoisted(() => {
  const events: TerminalTelemetry = {};
  return {
    events,
    create: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    stop: vi.fn(),
    kill: vi.fn(),
    write: vi.fn(),
    childInput: vi.fn(),
    wakeInput: vi.fn(),
    resize: vi.fn(),
    setTheme: vi.fn(),
    setCursor: vi.fn(),
    acknowledge: vi.fn(),
    tail: vi.fn(),
    screen: vi.fn(),
    dispose: vi.fn(),
    shutdown: vi.fn<() => Promise<void>>(),
    onExit: vi.fn<(id: string, code: number) => void>(),
  };
});
// Each simulated process entry shares the runner's actual output streams.
vi.mock("../../../src/shared/stdio-errors", () => ({ guardStandardOutput: vi.fn() }));

vi.mock("../../../src/terminal-host/terminal-manager", () => ({
  TerminalManager: class {
    create = mock.create;
    attach = mock.attach;
    detach = mock.detach;
    stop = mock.stop;
    kill = mock.kill;
    write = mock.write;
    childInput = mock.childInput;
    wakeInput = mock.wakeInput;
    resize = mock.resize;
    setTheme = mock.setTheme;
    setCursor = mock.setCursor;
    acknowledge = mock.acknowledge;
    tail = mock.tail;
    screen = mock.screen;
    dispose = mock.dispose;
    shutdown = mock.shutdown;
    constructor(onExit: (id: string, code: number) => void, events: TerminalTelemetry) {
      mock.events = events;
      mock.onExit.mockImplementation(onExit);
    }
  },
}));
class Port extends EventEmitter {
  postMessage = vi.fn();
}
let port: Port;
const original = Object.getOwnPropertyDescriptor(process, "parentPort");
let exitListener: ((code: number) => void) | undefined;
beforeEach(async () => {
  vi.clearAllMocks();
  mock.shutdown.mockResolvedValue();
  vi.resetModules();
  port = new Port();
  Object.defineProperty(process, "parentPort", { configurable: true, value: port });
  const previous = process.listeners("exit");
  await import("../../../src/terminal-host/terminal-host");
  exitListener = process.listeners("exit").find((listener) => !previous.includes(listener));
});
afterEach(() => {
  if (exitListener) process.removeListener("exit", exitListener);
  if (original) Object.defineProperty(process, "parentPort", original);
  else Reflect.deleteProperty(process, "parentPort");
});
const spec = { command: "/bin/bash", args: ["-l"], cwd: "/tmp", cols: 80, rows: 24 };
async function message(data: unknown) {
  port.emit("message", { data });
  await Promise.resolve();
  await Promise.resolve();
}
test("dispatches validated terminal operations and reports events with IDs", async () => {
  const cursor = { cursorStyle: "bar", cursorBlink: false };
  await message({ type: "create", id: "one", request: 1, spec, cursor });
  expect(mock.create).toHaveBeenCalledWith(spec, "one", undefined, cursor);
  mock.attach.mockImplementation(
    (_id: string, send: (token: string, data: string, blink?: boolean) => void) => {
      send("view", "snapshot");
      send("view", "", false);
    },
  );
  mock.tail.mockResolvedValue(["tail"]);
  for (const operation of [
    { type: "attach", view: "view" },
    { type: "detach" },
    { type: "stop" },
    { type: "theme", dark: true },
    { type: "cursor", cursor },
    { type: "write", data: "input" },
    { type: "resize", cols: 90, rows: 25 },
    { type: "acknowledge", token: "view", count: 8 },
    { type: "tail", lines: 1 },
  ])
    await message({ ...operation, id: "one", request: 2 });
  // A host-accounted reset prefix makes replay atomic in an already open view.
  expect(mock.attach).toHaveBeenCalledWith("one", expect.any(Function), true);
  expect(mock.write).toHaveBeenCalledWith("one", "input");
  expect(mock.setTheme).toHaveBeenCalledWith("one", true);
  expect(mock.setCursor).toHaveBeenCalledWith("one", cursor);
  expect(mock.resize).toHaveBeenCalledWith("one", 90, 25);
  expect(mock.acknowledge).toHaveBeenCalledWith("one", "view", 8);
  expect(port.postMessage).toHaveBeenCalledWith({
    type: "data",
    view: "view",
    id: "one",
    token: "view",
    data: "snapshot",
  });
  expect(port.postMessage).toHaveBeenCalledWith({
    type: "data",
    view: "view",
    id: "one",
    token: "view",
    data: "",
    cursorBlink: false,
  });
  expect(port.postMessage).toHaveBeenCalledWith({
    type: "result",
    id: "one",
    request: 2,
    lines: ["tail"],
  });
  mock.onExit("one", 3);
  expect(port.postMessage).toHaveBeenCalledWith({ type: "exit", id: "one", code: 3 });
  await message({ type: "kill", id: "one", request: 3 });
  expect(mock.kill).toHaveBeenCalledWith("one");
  await message({ type: "kill", id: "one", request: 4 });
  expect(mock.kill).toHaveBeenCalledOnce();
  expect(port.postMessage).toHaveBeenLastCalledWith({
    type: "error",
    id: "one",
    request: 4,
    reason: "unknown-terminal",
  });
});
test("rejects invalid, foreign and duplicate requests; a spawn failure can retry", async () => {
  await message(null);
  expect(port.postMessage).not.toHaveBeenCalled();
  await message({ type: "attach", view: "view", id: "foreign", request: 1 });
  expect(port.postMessage).toHaveBeenLastCalledWith({
    type: "error",
    id: "foreign",
    request: 1,
    reason: "unknown-terminal",
  });
  mock.create.mockImplementationOnce(() => {
    throw new Error("missing binary");
  });
  await message({ type: "create", id: "one", request: 2, spec });
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: "error", id: "one", request: 2 });
  await message({ type: "create", id: "one", request: 3, spec });
  await message({ type: "create", id: "one", request: 4, spec });
  expect(mock.create).toHaveBeenCalledTimes(2);
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: "error", id: "one", request: 4 });
});
test("shutdown waits for PTY exits and reports failure so quitting can retry", async () => {
  await message({ type: "shutdown", id: "host", request: 1 });
  expect(mock.shutdown).toHaveBeenCalledOnce();
  expect(port.postMessage).toHaveBeenLastCalledWith({
    type: "result",
    id: "host",
    request: 1,
    lines: [],
  });
  mock.shutdown.mockRejectedValueOnce(new Error("native exit timed out"));
  await message({ type: "shutdown", id: "host", request: 2 });
  await Promise.resolve();
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: "error", id: "host", request: 2 });
});
test.each([false, true])(
  "dispose exits only after native shutdown settles (failure=%s)",
  async (failure) => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "exit");
    const exit = vi.fn();
    Object.defineProperty(process, "exit", { configurable: true, value: exit });
    try {
      let done: () => void = () => {};
      mock.shutdown.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            done = () => {
              if (failure) reject(new Error("timeout"));
              else resolve();
            };
          }),
      );
      await message("shutdown");
      expect(exit).not.toHaveBeenCalled();
      done();
      await Promise.resolve();
      await Promise.resolve();
      expect(exit).toHaveBeenCalledWith(failure ? 1 : 0);
      exitListener?.(0);
      expect(mock.dispose).toHaveBeenCalledOnce();
    } finally {
      if (descriptor) Object.defineProperty(process, "exit", descriptor);
    }
  },
);

test("forwards activity batches and quiet IDs from the host meter", () => {
  mock.events.onActivity?.([{ id: "one", rate: 42 }]);
  mock.events.onOutput?.("one");
  expect(port.postMessage).toHaveBeenCalledWith({ type: "output", id: "one" });
  mock.events.onQuiet?.("one");
  expect(port.postMessage).toHaveBeenCalledWith({
    type: "activity",
    entries: [{ id: "one", rate: 42 }],
  });
  expect(port.postMessage).toHaveBeenCalledWith({ type: "quiet", id: "one" });
});

test("forwards terminal-scoped shell lifecycle events", () => {
  mock.events.onForeground?.("one", "vim");
  expect(port.postMessage).toHaveBeenCalledWith({ type: "foreground", id: "one", name: "vim" });
  mock.events.onShellState?.("one", { phase: "running" });
  expect(port.postMessage).toHaveBeenCalledWith({
    type: "shell-state",
    id: "one",
    state: { phase: "running" },
  });
});

test("forwards parsed title and progress evidence with the terminal ID", () => {
  const evidence = { title: "codex", progress: null };
  mock.events.onEvidence?.("t", evidence);
  expect(port.postMessage).toHaveBeenCalledWith({ type: "evidence", id: "t", evidence });
});

test("dispatches only valid logical child input to owned terminals", async () => {
  await message({ type: "create", id: "child", request: 1, spec });
  const input = { kind: "keys", keys: ["y", "enter"] };
  await message({ type: "child-input", id: "child", request: 2, input });
  expect(mock.childInput).toHaveBeenCalledExactlyOnceWith("child", input);
  await message({
    type: "child-input",
    id: "child",
    request: 3,
    input: { kind: "keys", keys: ["y", "bad"] },
  });
  await message({ type: "child-input", id: "unknown", request: 4, input });
  expect(mock.childInput).toHaveBeenCalledTimes(1);
});

test("returns only the host screen and title through the ID-scoped response", async () => {
  await message({ type: "create", id: "probe", request: 1, spec });
  mock.screen.mockResolvedValue({ lines: ["visible"], title: "title" });
  await message({ type: "screen", id: "probe", request: 2 });
  expect(mock.screen).toHaveBeenCalledWith("probe");
  expect(port.postMessage).toHaveBeenCalledWith({
    type: "result",
    id: "probe",
    request: 2,
    lines: ["visible"],
    title: "title",
  });
});

test.each([true, false])(
  "stop reports whether the host signaled the participant: %s",
  async (signaled) => {
    await message({ type: "create", id: "one", request: 1, spec });
    mock.stop.mockResolvedValueOnce(signaled);
    await message({ type: "stop", id: "one", request: 2 });
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "result",
      id: "one",
      request: 2,
      lines: [],
      signaled,
    });
  },
);

test("answers liveness probes while an attachment parser barrier is still pending", async () => {
  await message({ type: "create", id: "one", request: 1, spec });
  let release = () => {};
  mock.attach.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await message({ type: "attach", id: "one", request: 2, view: "view" });
  await message({ type: "ping", id: "foreign", request: 3 });
  expect(port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ request: 3 }));
  await message({ type: "ping", id: "host", request: 4 });
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: "pong", id: "host", request: 4 });
  expect(port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ request: 2 }));
  release();
  await Promise.resolve();
  expect(port.postMessage).toHaveBeenLastCalledWith({
    type: "result",
    id: "one",
    request: 2,
    lines: [],
  });
});

test("guarded wake input is validated and the acceptance result is returned", async () => {
  const { wakeLine } = await import("../../../src/shared/agent-wake");
  await message({ type: "create", id: "parent", request: 1, spec });
  const input = {
    policy: { cancelKeys: ["esc"], composer: ["❯"], contains: [], reject: ["permission"] },
    step: "submit",
    line: wakeLine(["child"]),
  };
  mock.wakeInput.mockResolvedValue(true);
  await message({
    type: "wake-input",
    id: "parent",
    request: 2,
    input,
    guard: { path: "/fixture", nonce: "a".repeat(32) },
  });
  expect(mock.wakeInput).toHaveBeenCalledWith("parent", input, expect.any(Function));
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ signaled: true }));
  await message({ type: "wake-input", id: "parent", request: 3, input: { ...input, line: "bad" } });
  expect(mock.wakeInput).toHaveBeenCalledOnce();
});
