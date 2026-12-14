import type { WakeInput } from "../../../../src/shared/agent-wake";
import type { DialogContent } from "../../../../src/shared/confirmation";
import type { ChildInput } from "../../../../src/shared/child-input";
import type { TerminalHostClient } from "../../../../src/main/terminals/terminal-host-client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import type { TerminalTelemetry, TerminalSpec } from "../../../../src/shared/desktop";
import type { BrowserWindow, WebContents, IpcMainEvent, IpcMainInvokeEvent } from "electron";
const mock = vi.hoisted(() => ({
  handle:
    vi.fn<
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void
    >(),
  on: vi.fn<
    (channel: string, handler: (event: IpcMainEvent, ...args: unknown[]) => void) => void
  >(),
  removeHandler: vi.fn(),
  removeListener: vi.fn(),
  app: {
    isPackaged: false,
    on: vi.fn<(name: string, callback: (event: { preventDefault(): void }) => void) => void>(),
    removeListener: vi.fn(),
    quit: vi.fn(),
  },
  spawn: vi.fn(),
  clipboard: { writeText: vi.fn() },
  readPaste: vi.fn(),
  shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
  normalize: vi.fn(),
  imagePut: vi.fn(),
  imageClose: vi.fn(),
  imageDiscard: vi.fn(),
  imagePath: vi.fn(),
  imagePasteStatus: vi.fn<TerminalHostClient["imagePasteStatus"]>(),
  recheckWake: vi.fn(),
}));
vi.mock("../../../../src/main/terminals/image-clipboard", () => ({ readPaste: mock.readPaste }));
vi.mock("../../../../src/main/image-decoder", () => ({ normalizeImage: mock.normalize }));
vi.mock("../../../../src/main/terminals/image-files", () => ({
  ImageFiles: class {
    start() {
      return Promise.resolve("/private");
    }
    put = mock.imagePut;
    close = mock.imageClose;
    discard = mock.imageDiscard;
    dispose() {
      return Promise.resolve();
    }
  },
}));
vi.mock("electron", () => ({
  app: mock.app,
  ipcMain: mock,
  clipboard: mock.clipboard,
  shell: mock.shell,
}));
vi.mock("node-pty", () => ({ spawn: mock.spawn }));
vi.mock("../../../../src/main/terminals/terminal-host-client", async () => {
  const { TerminalManager } = await import("../../../../src/terminal-host/terminal-manager");
  return {
    TerminalHostClient: class {
      private manager: TerminalManager;
      constructor(onExit: (id: string, code: number) => void, events: TerminalTelemetry) {
        this.manager = new TerminalManager(onExit, events);
      }
      initializeShells = () => Promise.resolve(new Map([["recovered", "/shell"]]));
      resumeShells = vi.fn();
      imagePath = mock.imagePath;
      imagePasteStatus = mock.imagePasteStatus;
      create(spec: TerminalSpec) {
        return this.manager.create(spec);
      }
      attach(id: string, send: (token: string, data: string) => void) {
        return this.manager.attach(id, send);
      }
      tail(id: string, lines: number) {
        return this.manager.tail(id, lines);
      }
      screen(id: string) {
        return this.manager.screen(id);
      }
      detach(id: string) {
        this.manager.detach(id);
      }
      write(id: string, data: string) {
        this.manager.write(id, data);
      }
      async reply(id: string, data: string) {
        this.manager.write(id, data);
        await Promise.resolve();
      }
      recheckWake = mock.recheckWake;
      wakeInput(id: string, input: WakeInput, eligible: () => boolean) {
        return this.manager.wakeInput(id, input, eligible);
      }
      async childInput(id: string, data: ChildInput) {
        this.manager.childInput(id, data);
        await Promise.resolve();
      }
      resize(id: string, cols: number, rows: number) {
        this.manager.resize(id, cols, rows);
      }
      acknowledge(id: string, token: string, count: number) {
        this.manager.acknowledge(id, token, count);
      }
      stop(id: string) {
        return this.manager.stop(id);
      }
      kill(id: string) {
        this.manager.kill(id);
      }
      get runningCount() {
        return this.manager.runningCount;
      }
      get hasPendingExits() {
        return this.manager.hasPendingExits;
      }
      shutdown() {
        return this.manager.shutdown();
      }
      waitForExit() {
        return this.manager.waitForExit();
      }
      dispose() {
        this.manager.dispose();
        return Promise.resolve();
      }
    },
  };
});
import { attachTerminal } from "../../../../src/main/terminals/terminal-ipc";
import { TerminalManager } from "../../../../src/terminal-host/terminal-manager";
function fakePty() {
  const exits = new Set<(event: { exitCode: number }) => void>();
  const emitExit = () => {
    for (const listener of exits) listener({ exitCode: 0 });
  };
  return {
    emitExit,
    write: vi.fn(),
    resize: vi.fn(),
    process: "bash",
    pause: vi.fn(),
    resume: vi.fn(),
    kill: vi.fn(emitExit),
    onData: vi
      .fn<(callback: (data: string) => void) => { dispose: () => void }>()
      .mockReturnValue({ dispose: vi.fn() }),
    onExit: vi
      .fn<(callback: (event: { exitCode: number }) => void) => { dispose: () => void }>()
      .mockImplementation((callback) => {
        exits.add(callback);
        return {
          dispose: vi.fn(() => {
            exits.delete(callback);
          }),
        };
      }),
  };
}
let ptys: ReturnType<typeof fakePty>[];
const frame = { url: "app://bundle/index.html" };
const contents = {
  getURL: () => frame.url,
  isCrashed: vi.fn(() => false),
  isDestroyed: () => false,
  mainFrame: frame,
  send: vi.fn(),
  on: vi.fn<(name: string, callback: (...args: never[]) => void) => void>(),
  removeListener: vi.fn(),
};
const window = {
  get webContents() {
    return contents;
  },
  once: vi.fn<(name: string, callback: () => void) => void>(),
};
// Minimal platform fixtures exercise identity checks without a display.
const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent &
  IpcMainEvent;
function invoke(channel: string, args: unknown[] = [], sender = event) {
  const handler = mock.handle.mock.calls.find(([name]) => name === `terminal:${channel}`)?.[1];
  if (!handler) throw new Error("Missing handler");
  return handler(sender, ...args);
}
function send(channel: string, args: unknown[], sender = event) {
  mock.on.mock.calls.find(([name]) => name === `terminal:${channel}`)?.[1](sender, ...args);
}
async function create() {
  const result = await invoke("create", [80, 24]);
  if (typeof result !== "object" || !result || !("id" in result) || typeof result.id !== "string")
    throw new Error("Missing ID");
  return result.id;
}
function pty(index = 0) {
  const value = ptys[index];
  if (!value) throw new Error("Missing PTY");
  return value;
}
function output(data: string, index = 0) {
  pty(index).onData.mock.calls[0]?.[0](data);
}
const spec = { command: "/bin/bash", args: ["-l"], cwd: "/tmp", cols: 80, rows: 24 };
let manager: TerminalManager;
let terminalControl: ReturnType<typeof attachTerminal>;
const exited = vi.fn();
const removed = vi.fn();
const ownsRecipe = vi.fn<(id: string) => boolean>(() => false);
beforeEach(() => {
  vi.clearAllMocks();
  mock.imagePasteStatus.mockReturnValue("available");
  contents.isCrashed.mockReturnValue(false);
  ptys = [];
  mock.app.isPackaged = false;
  contents.send.mockImplementation((channel: string, ids: unknown, token: unknown) => {
    if (channel === "terminal:flush-views") send("views-flushed", [ids, token]);
  });
  mock.spawn.mockImplementation(() => {
    const next = fakePty();
    ptys.push(next);
    return next;
  });
  terminalControl = attachTerminal(
    window as unknown as BrowserWindow,
    { onRemoved: removed },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    ownsRecipe,
  );
  manager = new TerminalManager(exited);
});
afterEach(async () => {
  for (const terminal of ptys) terminal.emitExit();
  manager.dispose();
  window.once.mock.calls[0]?.[1]();
  await manager.waitForExit();
  await terminalControl.dispose();
  vi.unstubAllEnvs();
});

test("passes main-owned launch environment additions to the PTY", () => {
  manager.create({
    ...spec,
    env: { PATH: "/login/bin", FOOM_SESSION: "launch", FOOM_TOKEN: "token" },
  });
  const options: unknown = mock.spawn.mock.calls[0]?.[2];
  if (typeof options !== "object" || !options || !("env" in options))
    throw new Error("Missing environment");
  expect(options.env).toMatchObject({
    PATH: "/login/bin",
    FOOM_SESSION: "launch",
    FOOM_TOKEN: "token",
    TERM_PROGRAM: "Foom",
  });
});

test("renderer-created shells receive main's Environment layer, not renderer input", async () => {
  await terminalControl.dispose();
  mock.handle.mockClear();
  terminalControl = attachTerminal(
    window as unknown as BrowserWindow,
    {},
    () => true,
    () => ({ HTTPS_PROXY: "http://proxy:1" }),
  );
  await create();
  const options: unknown = mock.spawn.mock.calls.at(-1)?.[2];
  if (typeof options !== "object" || !options || !("env" in options))
    throw new Error("Missing environment");
  expect(options.env).toMatchObject({ HTTPS_PROXY: "http://proxy:1", TERM_PROGRAM: "Foom" });
});

test("the idle quit launch barrier covers IPC and main-owned terminal creation", async () => {
  terminalControl.setLaunchBlocked(true);
  await expect(create()).rejects.toThrow("Terminals are shutting down");
  await expect(terminalControl.create(spec)).rejects.toThrow("Terminals are shutting down");
  expect(mock.spawn).not.toHaveBeenCalled();

  terminalControl.setLaunchBlocked(false);
  await create();
  expect(mock.spawn).toHaveBeenCalledOnce();
});

test("detached output continuously updates real headless screen and scrollback", async () => {
  const id = manager.create(spec);
  for (let i = 0; i < 5000; i++) output(`line ${String(i)} ${"x".repeat(60)}\r\n`);
  expect((await manager.tail(id, 3)).join("\n")).toContain("line 4999");
  expect(pty().pause).toHaveBeenCalledOnce();
  expect(pty().resume).toHaveBeenCalledOnce();
  const data = vi.fn();
  await manager.attach(id, data);
  expect(data.mock.calls[0]?.[1]).toContain("line 4999");
  output("live");
  await manager.tail(id, 1);
  expect(data).toHaveBeenLastCalledWith(expect.any(String), "live");
  manager.resize(id, 100, 30);
  manager.write(id, "hello");
  expect(pty().resize).toHaveBeenCalledWith(100, 30);
  expect(pty().write).toHaveBeenCalledWith("hello");
});

test("exited cursor-row content survives shrink, grow and reattach", async () => {
  const id = manager.create({ ...spec, cols: 140 });
  const prompt = String.raw`PS C:\Users\runneradmin\AppData\Local\Temp\foom-tests-bW5FZf\foom-profile-u5o8i1\shell-fixture> `;
  output(`\x1b[2J\x1b[H${prompt}`);
  expect((await manager.tail(id, 40)).join("")).toBe(prompt);
  pty().emitExit();
  manager.resize(id, 68, 24);
  expect((await manager.tail(id, 40)).join("")).toBe(prompt);
  expect((await manager.screen(id)).lines.join("")).toBe(prompt);
  manager.resize(id, 140, 24);
  expect((await manager.tail(id, 40)).join("")).toBe(prompt);
  manager.detach(id);
  const restored = new Terminal({ cols: 140, rows: 24, allowProposedApi: true });
  try {
    const snapshot: string[] = [];
    await manager.attach(id, (_token, data) => snapshot.push(data));
    await new Promise<void>((resolve) => {
      restored.write(snapshot.join(""), resolve);
    });
    expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe(prompt);
  } finally {
    restored.dispose();
  }
});

test("live cursor-row resizing leaves redraw and subsequent writes to the PTY", async () => {
  const id = manager.create({ ...spec, cols: 139 });
  output("P".repeat(96));
  await manager.tail(id, 40);
  manager.resize(id, 68, 24);
  manager.resize(id, 139, 24);
  output("Z");
  expect((await manager.tail(id, 40)).join("")).toBe("P".repeat(67) + "Z");
});

test.each(["before", "after"])(
  "initial prompt output %s the attach barrier reaches the view exactly once",
  async (order) => {
    const id = manager.create(spec);
    const view = new Terminal({ cols: spec.cols, rows: spec.rows, allowProposedApi: true });
    const delivered: string[] = [];
    try {
      if (order === "before") output("fixture$ ");
      const attaching = manager.attach(id, (token, data) => {
        delivered.push(data);
        view.write(data, () => {
          manager.acknowledge(id, token, data.length);
        });
      });
      if (order === "after") output("fixture$ ");
      await attaching;
      output("live");
      expect(await manager.tail(id, 1)).toEqual(["fixture$ live"]);
      await new Promise<void>((resolve) => {
        view.write("", resolve);
      });
      expect(view.buffer.active.getLine(0)?.translateToString(true)).toBe("fixture$ live");
      expect(delivered.join("").match(/fixture\$/g)).toHaveLength(1);
    } finally {
      view.dispose();
    }
  },
);

test("backpressure only affects attached views and old view acknowledgements are ignored", async () => {
  const id = manager.create(spec);
  const data = vi.fn();
  await manager.attach(id, data);
  const token: unknown = data.mock.calls[0]?.[0];
  if (typeof token !== "string") throw new Error("Missing token");
  output("x".repeat(270000));
  await manager.tail(id, 1);
  expect(pty().pause).toHaveBeenCalledOnce();
  for (const count of [0, -1, 1.2, Infinity, 999999]) manager.acknowledge(id, token, count);
  manager.acknowledge(id, "foreign", 270000);
  expect(pty().resume).not.toHaveBeenCalled();
  manager.acknowledge(id, token, 1);
  expect(pty().resume).not.toHaveBeenCalled();
  manager.acknowledge(id, token, 269999);
  expect(pty().resume).toHaveBeenCalledOnce();
  output("y".repeat(270000));
  await manager.tail(id, 1);
  manager.detach(id);
  expect(pty().resume).toHaveBeenCalledTimes(2);
  manager.acknowledge(id, token, 1);
  const next = vi.fn();
  await manager.attach(id, next);
  const nextToken: unknown = next.mock.calls[0]?.[0];
  expect(nextToken).not.toBe(token);
  manager.acknowledge(id, token, 270000);
  expect(pty().resume).toHaveBeenCalledTimes(2);
});

test("independent terminals retain final output and exit state until killed", async () => {
  const first = manager.create(spec);
  const second = manager.create(spec);
  output("first");
  output("second", 1);
  expect(await manager.tail(first, 1)).toEqual(["first"]);
  expect(await manager.tail(second, 1)).toEqual(["second"]);
  manager.write(second, "input");
  expect(pty().write).not.toHaveBeenCalled();
  pty().onExit.mock.calls[0]?.[0]({ exitCode: 3 });
  await manager.tail(first, 1);
  expect(exited).toHaveBeenCalledWith(first, 3);
  manager.write(first, "ignored");
  manager.resize(first, 90, 25);
  expect(pty().write).not.toHaveBeenCalled();
  expect(pty().resize).not.toHaveBeenCalled();
  await manager.attach(first, vi.fn());
  manager.kill(first);
  expect(pty().kill).not.toHaveBeenCalled();
  expect(() => {
    manager.write(first, "stale");
  }).toThrow("Unknown terminal ID");
  expect(await manager.tail(second, 1)).toEqual(["second"]);
});

test("cancels in-flight attachments and safely drains callbacks on kill", async () => {
  const id = manager.create(spec);
  const data = vi.fn();
  output("queued");
  const attaching = manager.attach(id, data);
  manager.detach(id);
  await attaching;
  expect(data).not.toHaveBeenCalled();
  output("last");
  pty().onExit.mock.calls[0]?.[0]({ exitCode: 0 });
  const pending = manager.attach(id, data);
  manager.kill(id);
  await pending;
  expect(exited).not.toHaveBeenCalled();
  expect(data).not.toHaveBeenCalled();
  for (const lines of [0, -1, 10001, 1.2])
    await expect(manager.tail(id, lines)).rejects.toThrow("Invalid tail length");
});

test("IPC isolates IDs, validates input and cleans up", async () => {
  const id = await create();
  const second = await create();
  expect(id).not.toBe(second);
  await invoke("attach", [id]);
  output("hello");
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:data", id, expect.any(String), "hello");
  });
  send("input", [id, "ls\r"]);
  send("resize", [id, 100, 30]);
  expect(pty().write).toHaveBeenCalledWith("ls\r");
  expect(pty().resize).toHaveBeenCalledWith(100, 30);
  const token: unknown = contents.send.mock.calls[0]?.[2];
  send("ack", [id, token, 5]);
  send("ack", [id, null, 5]);
  send("ack", [id, token, null]);
  send("input", [id, null]);
  send("input", [id, "x".repeat(65537)]);
  for (const invalid of [null, "unknown", second + "foreign"]) {
    for (const op of ["attach", "detach", "kill"])
      await expect(invoke(op, [invalid])).rejects.toThrow("Unknown or foreign");
    send("input", [invalid, "bad"]);
    send("resize", [invalid, 80, 24]);
    send("ack", [invalid, "view", 1]);
  }
  expect(pty().write).toHaveBeenCalledOnce();
  await invoke("detach", [id]);
  await invoke("kill", [id]);
  send("input", [id, "stale"]);
  expect(pty().kill).toHaveBeenCalledOnce();
  pty(1).onExit.mock.calls[0]?.[0]({ exitCode: 2 });
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:exit", second, 2);
  });
});

test("refresh replays only a retained attachment and is harmless after detach, close or revocation", async () => {
  const id = await create();
  const foreign = manager.create(spec);
  for (const candidate of [id, foreign, "removed"]) {
    contents.send.mockClear();
    await invoke("attach", [candidate, "refresh"]);
    expect(contents.send).not.toHaveBeenCalled();
  }
  await invoke("attach", [id]);
  pty().onExit.mock.calls[0]?.[0]({ exitCode: 0 });
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:exit", id, 0);
  });
  contents.send.mockClear();
  await invoke("attach", [id, "refresh"]);
  expect(contents.send).toHaveBeenCalledWith(
    "terminal:data",
    id,
    expect.any(String),
    expect.any(String),
  );
  terminalControl.setClosing(id, true);
  contents.send.mockClear();
  await invoke("attach", [id, "refresh"]);
  expect(contents.send).not.toHaveBeenCalled();
  terminalControl.setClosing(id, false);
  await invoke("detach", [id]);
  contents.send.mockClear();
  await invoke("attach", [id, "refresh"]);
  expect(contents.send).not.toHaveBeenCalled();
  await terminalControl.kill(id);
  contents.send.mockClear();
  await invoke("attach", [id, "refresh"]);
  expect(contents.send).not.toHaveBeenCalled();
  await expect(invoke("attach", [id])).rejects.toThrow("Unknown or foreign");
  for (const candidate of [null, 1, "", "x".repeat(257)])
    await expect(invoke("attach", [candidate, "refresh"])).rejects.toThrow("Invalid terminal ID");
  for (const mode of [null, true, {}, "other"])
    await expect(invoke("attach", [id, mode])).rejects.toThrow("Invalid terminal attachment mode");
  await expect(invoke("attach", [id, "refresh"], { ...event, senderFrame: null })).rejects.toThrow(
    "Untrusted IPC sender",
  );
});

test("a failed optional refresh retains its attachment capability for snapshot retry", async () => {
  const id = await create();
  output("retained output");
  await invoke("attach", [id]);
  pty().onExit.mock.calls[0]?.[0]({ exitCode: 0 });
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:exit", id, 0);
  });
  const serialize = vi.spyOn(SerializeAddon.prototype, "serialize").mockImplementationOnce(() => {
    throw new Error("Incompatible snapshot");
  });
  try {
    await expect(invoke("attach", [id, "refresh"])).rejects.toThrow("Unable to snapshot terminal");
    await expect(invoke("tail", [id, 1])).resolves.toEqual(["retained output"]);
    contents.send.mockClear();
    await invoke("attach", [id, "refresh"]);
    expect(contents.send).toHaveBeenCalledWith(
      "terminal:data",
      id,
      expect.any(String),
      expect.stringContaining("retained output"),
    );
  } finally {
    serialize.mockRestore();
  }
});

test("rejects malformed dimensions and untrusted frames on every channel", async () => {
  const id = await create();
  for (const pair of [
    [null, 24],
    [80, "24"],
    [1, 24],
    [501, 24],
    [80, 1],
    [80, 301],
    [80.5, 24],
    [80, 24.5],
  ]) {
    await expect(invoke("create", pair)).rejects.toThrow("Invalid terminal size");
    send("resize", [id, ...pair]);
  }
  for (const sender of [
    { sender: {}, senderFrame: frame },
    { sender: contents, senderFrame: null },
    { sender: contents, senderFrame: { url: frame.url } },
  ]) {
    const invalid = sender as unknown as typeof event;
    await expect(invoke("create", [80, 24], invalid)).rejects.toThrow("Untrusted IPC sender");
    for (const op of ["attach", "detach", "kill"])
      await expect(invoke(op, [id], invalid)).rejects.toThrow("Untrusted IPC sender");
    send("input", [id, "bad"], invalid);
    send("resize", [id, 80, 24], invalid);
    send("ack", [id, "view", 1], invalid);
  }
  frame.url = "https://evil.example";
  await expect(create()).rejects.toThrow("Untrusted IPC sender");
  frame.url = "app://bundle/index.html";
  expect(pty().write).not.toHaveBeenCalled();
  expect(pty().resize).not.toHaveBeenCalled();
});

test.each(["win32", "linux"])(
  "selects the %s shell, scrubs environment and retries spawn failure",
  async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform as NodeJS.Platform);
    vi.stubEnv("SHELL", "");
    vi.stubEnv("npm_secret", "secret");
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    vi.stubEnv("FOOM_CONTROL_TOKEN", "parent-control");
    vi.stubEnv("foom_token", "parent-hook");
    vi.stubEnv("CLAUDECODE", "parent");
    mock.app.isPackaged = true;
    mock.spawn.mockImplementationOnce(() => {
      throw new Error("missing shell");
    });
    await expect(create()).rejects.toThrow("missing shell");
    await create();
    expect(mock.spawn).toHaveBeenLastCalledWith(
      platform === "win32" ? "powershell.exe" : "/bin/bash",
      expect.any(Array),
      expect.objectContaining({
        useConptyDll: true,
      }),
    );
    const options: unknown = mock.spawn.mock.calls[1]?.[2];
    if (typeof options !== "object" || !options || !("env" in options))
      throw new Error("Missing environment");
    expect(options.env).not.toHaveProperty("FOOM_CONTROL_TOKEN");
    expect(options.env).not.toHaveProperty("foom_token");
    expect(options.env).not.toHaveProperty("CLAUDECODE");
    expect(options.env).not.toHaveProperty("npm_secret");
    expect(options.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
  },
);

test("renderer loss detaches paused views without terminating the PTY", async () => {
  const id = await create();
  await invoke("attach", [id]);
  output("x".repeat(270000));
  await vi.waitFor(() => {
    expect(pty().pause).toHaveBeenCalledOnce();
  });
  contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
  await vi.waitFor(() => {
    expect(pty().resume).toHaveBeenCalledOnce();
  });
  expect(pty().kill).not.toHaveBeenCalled();
  await invoke("attach", [id]);
  const navigation = contents.on.mock.calls.find(([name]) => name === "did-start-navigation")?.[1];
  // Use Reflect to simulate Electron's native event signature on the minimal fixture.
  if (!navigation) throw new Error("Missing navigation listener");
  Reflect.apply(navigation, undefined, [{}, "app://bundle/index.html", false, false]);
  Reflect.apply(navigation, undefined, [{}, "app://bundle/index.html", false, true]);
  const foreign = manager.create(spec);
  await expect(invoke("attach", [foreign])).rejects.toThrow("Unknown or foreign");
});

test("window closure releases views but retains app-owned sessions", async () => {
  await create();
  vi.spyOn(window, "webContents", "get").mockImplementation(() => {
    throw new Error("Object has been destroyed");
  });
  expect(() => window.once.mock.calls[0]?.[1]()).not.toThrow();
  expect(pty().kill).not.toHaveBeenCalled();
  expect(terminalControl.runningCount).toBe(1);
  expect(contents.removeListener).toHaveBeenCalledWith("render-process-gone", expect.any(Function));
  expect(mock.removeHandler).not.toHaveBeenCalled();
});

test("snapshot failure rejects attachment without leaving a partial live view", async () => {
  const id = manager.create(spec);
  const data = vi.fn();
  const serialize = vi.spyOn(SerializeAddon.prototype, "serialize").mockImplementationOnce(() => {
    throw new Error("Incompatible snapshot");
  });
  await expect(manager.attach(id, data)).rejects.toThrow("Unable to snapshot terminal");
  output("still running");
  expect(await manager.tail(id, 1)).toEqual(["still running"]);
  expect(data).not.toHaveBeenCalled();
  serialize.mockRestore();
  await manager.attach(id, data);
  expect(data).toHaveBeenCalledOnce();
});

test("alternate-screen snapshots restore fullscreen state and preserve the normal screen", async () => {
  const id = manager.create(spec);
  output("normal screen");
  output("\x1b[?1049h\x1b[Hfullscreen marker");
  expect(await manager.tail(id, 1)).toEqual(["fullscreen marker"]);
  const data = vi.fn();
  await manager.attach(id, data);
  expect(data.mock.calls[0]?.[1]).toContain("\x1b[?1049h");
  expect(data.mock.calls[0]?.[1]).toContain("fullscreen marker");
  output("\x1b[?1049l");
  expect(await manager.tail(id, 1)).toEqual(["normal screen"]);
});

test.each(["", "\x1b[?1049h"])(
  "tails include lower populated rows after cursor home (%j)",
  async (screen) => {
    const id = manager.create(spec);
    output(`${screen}\x1b[Hheader\x1b[20;1HProceed? (y/n)\x1b[H`);
    const tail = await manager.tail(id, 40);
    expect(tail).toHaveLength(20);
    expect(tail[0]).toBe("header");
    expect(tail[19]).toBe("Proceed? (y/n)");
    expect(await manager.tail(id, 1)).toEqual(["Proceed? (y/n)"]);
    expect(await manager.tail(id, 2)).toEqual(["", "Proceed? (y/n)"]);
  },
);

test("tails trim blank suffixes while preserving interior blank rows and scrollback", async () => {
  const id = manager.create(spec);
  expect(await manager.tail(id, 40)).toEqual([]);
  for (let i = 0; i < 50; i++) output(`line ${String(i)}\r\n`);
  output("\r\nlast\r\n   \r\n\x1b[H");
  expect(await manager.tail(id, 3)).toEqual(["line 49", "", "last"]);
  expect(await manager.tail(id, 100)).toHaveLength(52);
  output("\x1b[2J");
  expect((await manager.tail(id, 1))[0]).toMatch(/^line /);
});

test("main answers protocol queries through attachment transitions and ignores replies after exit", async () => {
  const id = manager.create(spec);
  for (const attached of [false, true, false, true]) {
    if (attached) await manager.attach(id, vi.fn());
    else manager.detach(id);
    pty().write.mockClear();
    output("\x1b[3;7H\x1b[6n");
    await manager.tail(id, 1);
    expect(pty().write.mock.calls).toEqual([["\x1b[3;7R"]]);
  }
  pty().onExit.mock.calls[0]?.[0]({ exitCode: 0 });
  pty().write.mockClear();
  output("\x1b[6n");
  await manager.tail(id, 1);
  expect(pty().write).not.toHaveBeenCalled();
});

test("detaching cannot bypass parser backpressure, and a drained parser cannot bypass view backpressure", async () => {
  const id = manager.create(spec);
  await manager.attach(id, vi.fn());
  output("x".repeat(270000));
  manager.detach(id);
  expect(pty().pause).toHaveBeenCalledOnce();
  expect(pty().resume).not.toHaveBeenCalled();
  await manager.tail(id, 1);
  expect(pty().resume).toHaveBeenCalledOnce();
  const send = vi.fn();
  await manager.attach(id, send);
  output("y".repeat(270000));
  await manager.tail(id, 1);
  expect(pty().pause).toHaveBeenCalledTimes(2);
  expect(pty().resume).toHaveBeenCalledOnce();
  manager.detach(id);
  expect(pty().resume).toHaveBeenCalledTimes(2);
});

test("tracks killed PTYs until their exit callbacks and bounds stalled shutdown", async () => {
  vi.useFakeTimers();
  try {
    const id = manager.create(spec);
    pty().kill.mockImplementation(() => {});
    manager.kill(id);
    expect(manager.hasPendingExits).toBe(true);
    const pending = manager.waitForExit();
    const rejected = expect(pending).rejects.toThrow("Terminal shutdown timed out");
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(manager.hasPendingExits).toBe(true);
    pty().emitExit();
    await manager.waitForExit();
    expect(manager.hasPendingExits).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(exited).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("quit waits for native exits, including previously removed terminals, and deduplicates requests", async () => {
  const id = await create();
  await create();
  for (const terminal of ptys) terminal.kill.mockImplementation(() => {});
  await invoke("kill", [id]);
  const willQuit = mock.app.on.mock.calls.find(([name]) => name === "will-quit")?.[1];
  if (!willQuit) throw new Error("Missing quit barrier");
  const event = { preventDefault: vi.fn() };
  willQuit(event);
  willQuit(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(mock.app.quit).not.toHaveBeenCalled();
  for (const terminal of ptys) expect(terminal.kill).toHaveBeenCalledOnce();
  pty().emitExit();
  await Promise.resolve();
  expect(mock.app.quit).not.toHaveBeenCalled();
  pty(1).emitExit();
  await vi.waitFor(() => {
    expect(mock.app.quit).toHaveBeenCalledOnce();
  });
  expect(mock.app.removeListener).toHaveBeenCalledWith("will-quit", willQuit);
  willQuit(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
});

test("failed quit reports the timeout and allows a later request to retry", async () => {
  vi.useFakeTimers();
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await create();
    pty().kill.mockImplementation(() => {});
    const willQuit = mock.app.on.mock.calls.find(([name]) => name === "will-quit")?.[1];
    if (!willQuit) throw new Error("Missing quit barrier");
    const event = { preventDefault: vi.fn() };
    willQuit(event);
    // The closed-window cleanup must also preserve the quit barrier on failure.
    window.once.mock.calls[0]?.[1]();
    await vi.advanceTimersByTimeAsync(5000);
    expect(diagnostic).toHaveBeenCalledWith(
      "Unable to finish terminal shutdown:",
      expect.any(Error),
    );
    expect(mock.app.quit).not.toHaveBeenCalled();
    expect(mock.app.removeListener).not.toHaveBeenCalled();
    willQuit(event);
    pty().emitExit();
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.app.quit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

function exitPty(index = 0) {
  pty(index).emitExit();
}

test("shutdown counts only live PTYs and waits for all exits before disposal", async () => {
  const first = manager.create(spec);
  manager.create(spec);
  manager.create(spec);
  expect(manager.runningCount).toBe(3);
  exitPty(2);
  expect(manager.runningCount).toBe(2);
  await manager.attach(first, vi.fn());
  output("x".repeat(270000));
  await manager.tail(first, 1);
  for (const terminal of ptys) terminal.kill.mockImplementation(() => {});
  const stopped = vi.fn();
  const shutdown = manager.shutdown().then(stopped);
  expect(() => manager.create(spec)).toThrow("shutting down");
  expect(pty().resume).toHaveBeenCalledOnce();
  expect(pty().kill).toHaveBeenCalledOnce();
  expect(pty(1).kill).toHaveBeenCalledOnce();
  expect(pty(2).kill).not.toHaveBeenCalled();
  output("x".repeat(270000));
  await manager.tail(first, 1);
  expect(pty().pause).toHaveBeenCalledOnce();
  exitPty();
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  exitPty(1);
  await shutdown;
  expect(manager.runningCount).toBe(0);
  expect(() => {
    manager.write(first, "stale");
  }).toThrow("Unknown terminal ID");
});

test.each([
  { platform: "linux", settingsRecipe: false, grace: 1000 },
  { platform: "linux", settingsRecipe: true, grace: 5000 },
  { platform: "win32", settingsRecipe: true, grace: 1000 },
] as const)(
  "shutdown escalation on $platform gives Settings recipe=$settingsRecipe a $grace ms grace",
  async ({ platform, settingsRecipe, grace }) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.useFakeTimers();
    try {
      manager.create({ ...spec, settingsRecipe });
      pty().kill.mockImplementation(() => {});
      const shutdown = manager.shutdown();
      await vi.advanceTimersByTimeAsync(grace - 1);
      expect(pty().kill).toHaveBeenCalledExactlyOnceWith();
      await vi.advanceTimersByTimeAsync(1);
      if (platform === "win32") expect(pty().kill).toHaveBeenCalledExactlyOnceWith();
      else expect(pty().kill).toHaveBeenLastCalledWith("SIGKILL");
      exitPty();
      await shutdown;
      const subscription = pty().onExit.mock.results[1];
      if (subscription?.type !== "return") throw new Error("Missing exit subscription");
      expect(subscription.value.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["graceful", "force", "timeout"])(
  "shutdown reports %s failure and can be retried",
  async (failure) => {
    vi.useFakeTimers();
    try {
      const id = manager.create(spec);
      pty().kill.mockImplementation(() => {});
      const error = new Error("kill failed");
      if (failure === "graceful")
        pty().kill.mockImplementationOnce(() => {
          throw error;
        });
      if (failure === "force")
        pty()
          .kill.mockImplementationOnce(() => {})
          .mockImplementationOnce(() => {
            throw error;
          });
      const shutdown = manager.shutdown();
      const rejected = expect(shutdown).rejects.toThrow(
        failure === "timeout" ? "did not exit" : "Unable to stop terminal",
      );
      await vi.advanceTimersByTimeAsync(5000);
      await rejected;
      const subscription = pty().onExit.mock.results[1];
      if (subscription?.type !== "return") throw new Error("Missing exit subscription");
      expect(subscription.value.dispose).toHaveBeenCalledOnce();
      expect(manager.runningCount).toBe(1);
      manager.write(id, "still usable");
      expect(pty().write).toHaveBeenCalledWith("still usable");
      manager.create(spec);
      const retry = manager.shutdown();
      exitPty();
      exitPty(1);
      await retry;
      expect(manager.runningCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("confirmed shutdown waits for a previously removed PTY before completing", async () => {
  const removed = manager.create(spec);
  pty().kill.mockImplementation(() => {});
  manager.kill(removed);
  expect(manager.runningCount).toBe(0);
  const stopped = vi.fn();
  const shutdown = manager.shutdown().then(stopped);
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  expect(manager.hasPendingExits).toBe(true);
  pty().emitExit();
  await shutdown;
  expect(stopped).toHaveBeenCalledOnce();
  expect(manager.hasPendingExits).toBe(false);
});

test("confirmed shutdown can retry when a removed PTY's exit times out", async () => {
  vi.useFakeTimers();
  try {
    const removed = manager.create(spec);
    pty().kill.mockImplementation(() => {});
    manager.kill(removed);
    const shutdown = manager.shutdown();
    const rejected = expect(shutdown).rejects.toThrow("did not exit");
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    pty().emitExit();
    await manager.shutdown();
    expect(manager.hasPendingExits).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("shutdown revokes terminal IPC capabilities before late renderer events", async () => {
  const id = await create();
  expect(terminalControl.runningCount).toBe(1);
  await invoke("attach", [id]);
  await terminalControl.shutdown();
  expect(terminalControl.runningCount).toBe(0);
  expect(() => {
    send("ack", [id, "old-attachment", 1]);
    send("input", [id, "late input"]);
    send("resize", [id, 80, 24]);
    contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
  }).not.toThrow();
  for (const operation of ["attach", "detach", "kill"]) {
    await expect(invoke(operation, [id])).rejects.toThrow("Unknown or foreign terminal ID");
  }
});

test("theme updates reset host overrides, synchronize snapshots, and ignore removed sessions", async () => {
  const id = manager.create(spec);
  output("\x1b]11;#123456\x07");
  await manager.tail(id, 1);
  manager.setTheme(id, true);
  output("\x1b]11;?\x07");
  await manager.tail(id, 1);
  expect(pty().write).toHaveBeenLastCalledWith("\x1b]11;rgb:0505/0404/0a0a\x1b\\");
  const data = vi.fn();
  await manager.attach(id, data);
  expect(data.mock.calls[0]?.[1]).toContain("#f4efff;#05040a;#9b6bff");
  manager.setTheme(id, false);
  await manager.tail(id, 1);
  expect(data.mock.calls.at(-1)?.[1]).toContain("#14101f;#f3f0fa;#5b2bd9");
  manager.setTheme(id, true);
  manager.kill(id);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  expect(() => {
    manager.setTheme(id, false);
  }).toThrow("Unknown terminal");
});

test("removed ConPTYs are drained without closing their native handle twice", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.useFakeTimers();
  try {
    const id = manager.create(spec);
    pty().kill.mockImplementation(() => {});
    manager.kill(id);
    const shutdown = manager.shutdown();
    const rejected = expect(shutdown).rejects.toThrow("did not exit");
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(pty().kill).toHaveBeenCalledExactlyOnceWith();
    const retry = manager.shutdown();
    expect(pty().kill).toHaveBeenCalledExactlyOnceWith();
    pty().emitExit();
    await retry;
    expect(manager.hasPendingExits).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed ConPTY termination request stays retryable after removal", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const id = manager.create(spec);
  pty().kill.mockImplementationOnce(() => {
    throw new Error("close failed");
  });
  expect(() => {
    manager.kill(id);
  }).toThrow("close failed");
  expect(manager.hasPendingExits).toBe(true);
  await manager.shutdown();
  expect(pty().kill).toHaveBeenCalledTimes(2);
  expect(manager.hasPendingExits).toBe(false);
});

test("tail IPC checks ownership, sender and bounds before returning parsed plain text", async () => {
  const id = await create();
  output("\x1b[31mhello\x1b[0m\r\nContinue?");
  await expect(invoke("tail", [id, 2])).resolves.toEqual(["hello", "Continue?"]);
  await expect(invoke("tail", ["foreign", 1])).rejects.toThrow("foreign");
  await expect(invoke("tail", [id, 1], { ...event, senderFrame: null })).rejects.toThrow(
    "Untrusted",
  );
  for (const lines of [null, 0, 10001, 1.5])
    await expect(invoke("tail", [id, lines])).rejects.toThrow("tail length");
});

test("detached terminals emit activity, but navigation, foreign IDs and destroyed contents cannot receive it", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const destroyed = vi.spyOn(contents, "isDestroyed");
  try {
    const id = await create();
    output("Continue?");
    await invoke("tail", [id, 1]);
    vi.advanceTimersByTime(100);
    expect(contents.send).toHaveBeenCalledWith("terminal:activity", [
      expect.objectContaining({ id }),
    ]);
    contents.send.mockClear();
    frame.url = "https://example.com";
    vi.advanceTimersByTime(100);
    expect(contents.send).not.toHaveBeenCalled();
    frame.url = "app://bundle/index.html";
    destroyed.mockReturnValue(true);
    vi.advanceTimersByTime(100);
    expect(contents.send).not.toHaveBeenCalled();
  } finally {
    frame.url = "app://bundle/index.html";
    destroyed.mockRestore();
    for (const terminal of ptys) terminal.emitExit();
    vi.useRealTimers();
  }
});

test("blank scrollback is scanned only after output settles, not for each chunk", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const writes = vi.spyOn(Terminal.prototype, "write");
  const quiet = vi.fn();
  manager.dispose();
  manager = new TerminalManager(exited, { onQuiet: quiet });
  try {
    const id = manager.create(spec);
    output("\r\n".repeat(10024));
    await manager.screen(id);
    const screen = writes.mock.contexts[0];
    if (!(screen instanceof Terminal)) throw new Error("Missing headless screen");
    expect(screen.buffer.active.length).toBe(10024);
    const reads = vi.spyOn(screen.buffer.active, "getLine");
    for (let chunk = 0; chunk < 5; chunk++) {
      output("\r\n");
      await new Promise<void>((resolve) => {
        screen.write("", resolve);
      });
      vi.advanceTimersByTime(100);
    }
    expect(reads).not.toHaveBeenCalled();
    vi.advanceTimersByTime(399);
    expect(reads).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reads).toHaveBeenCalledTimes(10024);
    expect(quiet).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(quiet).toHaveBeenCalledExactlyOnceWith(id);
    expect(reads).toHaveBeenCalledTimes(10024);
    reads.mockRestore();
  } finally {
    writes.mockRestore();
    manager.dispose();
    vi.useRealTimers();
  }
});

test("quiet detection reads parsed headless tails and stops on exit without an attached view", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const quiet = vi.fn();
  manager.dispose();
  manager = new TerminalManager(exited, { onQuiet: quiet });
  try {
    const id = manager.create(spec);
    output("\x1b[31mContinue?\x1b[0m");
    await manager.tail(id, 1);
    vi.advanceTimersByTime(500);
    expect(quiet).toHaveBeenCalledWith(id);
    output("again?");
    pty().emitExit();
    await manager.tail(id, 1);
    vi.advanceTimersByTime(3000);
    expect(quiet).toHaveBeenCalledTimes(1);
  } finally {
    manager.dispose();
    vi.useRealTimers();
  }
});

test("reports quiet, input, exit and removal for owned terminals and grants main launches", async () => {
  {
    const events = {
      onOutput: vi.fn(),
      onQuiet: vi.fn(),
      onExit: vi.fn(),
      onInput: vi.fn(),
      onRemoved: vi.fn(),
    };
    const handles = mock.handle.mock.calls.length;
    const listeners = mock.on.mock.calls.length;
    const control = attachTerminal(window as unknown as BrowserWindow, events);
    const latest = (channel: string) =>
      mock.handle.mock.calls.slice(handles).find(([name]) => name === `terminal:${channel}`)?.[1];
    const latestSend = (channel: string) =>
      mock.on.mock.calls.slice(listeners).find(([name]) => name === `terminal:${channel}`)?.[1];

    const id = await control.create({ ...spec, env: { FOOM_TOKEN: "t" } });
    expect(control.owns(id)).toBe(true);
    expect(control.owns("other")).toBe(false);
    const index = ptys.length - 1;
    output("Continue? (y/n) ", index);
    expect(events.onOutput).toHaveBeenCalledWith(id);
    await expect(control.tail(id, 1)).resolves.toEqual(["Continue? (y/n) "]);
    // A trailing y/n prompt goes quiet after 500 ms of silence.
    await vi.waitFor(
      () => {
        expect(events.onQuiet).toHaveBeenCalledWith(id);
      },
      { timeout: 3000 },
    );

    // Focus reports reach the PTY but aren't a reply.
    latestSend("input")?.(event, id, "\x1b[O");
    expect(pty(index).write).toHaveBeenCalledWith("\x1b[O");
    expect(events.onInput).not.toHaveBeenCalled();
    latestSend("input")?.(event, id, "\x1b[B", "wheel");
    expect(pty(index).write).toHaveBeenCalledWith("\x1b[B");
    expect(events.onInput).not.toHaveBeenCalled();
    const writes = pty(index).write.mock.calls.length;
    latestSend("input")?.(event, id, "x", "invalid");
    latestSend("input")?.(event, "foreign", "\x1b[B", "wheel");
    expect(pty(index).write).toHaveBeenCalledTimes(writes);
    latestSend("input")?.(event, id, "\x1b[B");
    latestSend("input")?.(event, "foreign", "y");
    expect(events.onInput).toHaveBeenCalledExactlyOnceWith(id);

    pty(index).emitExit();
    await vi.waitFor(() => {
      expect(events.onExit).toHaveBeenCalledWith(id, 0);
    });
    await latest("kill")?.(event, id);
    expect(events.onRemoved).toHaveBeenCalledWith(id);
    expect(control.owns(id)).toBe(false);
    expect(window.webContents.send).toHaveBeenCalledWith("terminal:availability", [id], false);
    const internalId = await control.create({ ...spec, launchVersion: 3 });
    expect(window.webContents.send).toHaveBeenCalledWith(
      "terminal:availability",
      [internalId],
      true,
      true,
      3,
    );
    await control.kill(internalId);
    expect(control.owns(internalId)).toBe(false);
    expect(events.onRemoved).not.toHaveBeenCalledWith(internalId);
    window.once.mock.calls.at(-1)?.[1]();
  }
});

test("a pending UI Stop shares removal with owner cleanup and a failed attempt is retryable", async () => {
  const { TerminalHostClient } = await import(
    "../../../../src/main/terminals/terminal-host-client"
  );
  const id = await terminalControl.create({ ...spec, settingsRecipe: true });
  const pending = Promise.withResolvers<undefined>();
  const kill = vi.spyOn(TerminalHostClient.prototype, "kill").mockReturnValueOnce(pending.promise);
  const stop = vi.spyOn(TerminalHostClient.prototype, "stop");
  ownsRecipe.mockReturnValueOnce(true);
  const manual = invoke("kill", [id]);
  contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
  const cleanup = terminalControl.removeRecipe(id);
  expect(kill).toHaveBeenCalledExactlyOnceWith(id);
  expect(stop).not.toHaveBeenCalled();
  pending.reject(new Error("Termination failed"));
  await expect(manual).rejects.toThrow("Termination failed");
  await expect(cleanup).rejects.toThrow("Termination failed");
  expect(terminalControl.owns(id)).toBe(true);
  expect(removed).not.toHaveBeenCalled();
  const retry = terminalControl.removeRecipe(id);
  await Promise.all([retry, terminalControl.removeRecipe(id)]);
  await terminalControl.removeRecipe(id);
  expect(stop).toHaveBeenCalledExactlyOnceWith(id);
  expect(kill).toHaveBeenCalledTimes(2);
  expect(removed).toHaveBeenCalledExactlyOnceWith(id);
  expect(terminalControl.owns(id)).toBe(false);
});

test("stopping publishes the exit before returning and retains an owned readable terminal", async () => {
  const id = await terminalControl.create(spec);
  const exited = vi.fn();
  terminalControl.onExit(exited);
  const index = ptys.length - 1;
  output("preserved screen", index);
  pty(index).kill.mockImplementation(() => {});
  const stopped = vi.fn();
  const stopping = terminalControl.stop(id).then(stopped);
  await Promise.resolve();
  expect(stopped).not.toHaveBeenCalled();
  expect(terminalControl.owns(id)).toBe(true);
  exitPty(index);
  expect(await stopping).toBeUndefined();
  expect(stopped).toHaveBeenCalledWith(true);
  expect(exited).toHaveBeenCalledExactlyOnceWith(id, 0);
  expect(await terminalControl.stop(id)).toBe(false);
  expect(await terminalControl.tail(id, 1)).toEqual(["preserved screen"]);
  await terminalControl.stop(id);
  expect(pty(index).kill).toHaveBeenCalledOnce();
});

test("the headless host applies cursor preferences to startup, live output and exited replay", async () => {
  const id = manager.create(spec, "cursor", false, { cursorStyle: "bar", cursorBlink: false });
  output("\x1bP$q q\x1b\\");
  await manager.tail(id, 1);
  expect(pty().write).toHaveBeenLastCalledWith("\x1bP1$r6 q\x1b\\");
  const data = vi.fn();
  await manager.attach(id, data);
  expect(data.mock.calls[0]?.[1]).toContain("\x1b[?12l");
  const first = "\x1b[3";
  const second = "1mcolored";
  output(first);
  manager.setCursor(id, { cursorStyle: "underline", cursorBlink: true });
  output(second);
  output("\x1bP$q q\x1b\\");
  await manager.tail(id, 1);
  expect(pty().write).toHaveBeenLastCalledWith("\x1bP1$r3 q\x1b\\");
  const token: unknown = data.mock.calls[0]?.[0];
  expect(data.mock.calls.slice(1, 4)).toEqual([
    [token, first],
    [token, "", true],
    [token, second],
  ]);
  expect(await manager.tail(id, 1)).toEqual(["colored"]);
  exitPty(0);
  manager.setCursor(id, { cursorStyle: "block", cursorBlink: true });
  const replay = vi.fn();
  await manager.attach(id, replay);
  expect(replay.mock.calls[0]?.[1]).toContain("\x1b[?12l");
});

test("a detached host answers foreground, background and palette queries with the chosen theme", async () => {
  const { terminalThemes } = await import("../../../../src/shared/terminal-themes");
  const id = manager.create(spec, "theme-test", terminalThemes.dracula);
  output("\x1b]10;?\x07\x1b]11;?\x07\x1b]4;1;?\x07");
  await manager.tail(id, 1);
  expect(pty().write.mock.calls.slice(-3)).toEqual([
    ["\x1b]10;rgb:f8f8/f8f8/f2f2\x1b\\"],
    ["\x1b]11;rgb:2828/2a2a/3636\x1b\\"],
    ["\x1b]4;1;rgb:ffff/5555/5555\x1b\\"],
  ]);
  manager.setTheme(id, terminalThemes["solarized-light"]);
  output("\x1b]11;?\x07");
  await manager.tail(id, 1);
  expect(pty().write).toHaveBeenLastCalledWith("\x1b]11;rgb:fdfd/f6f6/e3e3\x1b\\");
  const data = vi.fn();
  await manager.attach(id, data);
  expect(data.mock.calls[0]?.[1]).toContain("#657b83;#fdf6e3;#586e75");
});

test("owned Bash lifecycle markers cross the terminal bridge; arbitrary OSC payloads do not", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const onForeground = vi.fn();
  const onShellState = vi.fn();
  terminalControl = attachTerminal(window as unknown as BrowserWindow, {
    onShellState,
    onForeground,
  });
  const id = await terminalControl.create({ ...spec, shellIntegration: true });
  const args: unknown = mock.spawn.mock.calls.at(-1)?.[1];
  if (!Array.isArray(args) || typeof args[1] !== "string")
    throw new Error("Missing Bash startup file");
  const { readFileSync } = await import("node:fs");
  const token = /633;([a-f0-9-]+);prompt/.exec(readFileSync(args[1], "utf8"))?.[1];
  if (!token) throw new Error("Missing integration token");
  pty().process = "vim";
  output(`\x1b]633;${token};running\x07`);
  await terminalControl.tail(id, 1);
  expect(onForeground).toHaveBeenCalledWith(id, "vim");
  expect(onShellState).toHaveBeenCalledWith(id, { phase: "running" });
  output("\x1b]633;foreign;running\x07");
  await terminalControl.tail(id, 1);
  expect(onShellState).toHaveBeenCalledTimes(1);
});

test("failed Bash spawn removes the private startup directory", () => {
  mock.spawn.mockImplementationOnce(() => {
    throw new Error("spawn failed");
  });
  expect(() => manager.create({ ...spec, shellIntegration: true })).toThrow("spawn failed");
});

test("tile hide, close and layout detach sequences leave every PTY consuming output", async () => {
  const first = await create();
  const second = await create();
  await invoke("attach", [first]);
  await invoke("attach", [second]);
  await invoke("detach", [first]);
  output("first hidden\r\n", 0);
  output("second visible\r\n", 1);
  await invoke("detach", [second]);
  await invoke("attach", [first]);
  await invoke("detach", [first]);
  output("first still running\r\n", 0);
  output("second still running\r\n", 1);
  expect(await invoke("tail", [first, 40])).toContain("first still running");
  expect(await invoke("tail", [second, 40])).toContain("second still running");
  for (const index of [0, 1]) {
    expect(pty(index).kill).not.toHaveBeenCalled();
    expect(pty(index).pause).not.toHaveBeenCalled();
  }
});

test("failed shutdown restores availability without revoking ownership", async () => {
  const id = await create();
  pty().kill.mockImplementationOnce(() => {
    throw new Error("kill refused");
  });
  await expect(terminalControl.shutdown()).rejects.toThrow("Unable to stop terminal");
  expect(contents.send).toHaveBeenCalledWith("terminal:availability", [id], false);
  expect(contents.send).toHaveBeenCalledWith("terminal:availability", [id], true);
  expect(terminalControl.owns(id)).toBe(true);
  await terminalControl.shutdown();
});

test("shutdown flush validates its sender and envelope before stopping native processes", async () => {
  const id = await create();
  contents.send.mockImplementation(() => {});
  const closing = terminalControl.shutdown();
  expect(contents.send).toHaveBeenCalledWith("terminal:flush-views", [id], 1);
  send("views-flushed", [[id], 1], { ...event, senderFrame: null });
  send("views-flushed", [[id], 2]);
  send("views-flushed", [null, 1]);
  send("views-flushed", [[], 1]);
  send("views-flushed", [["foreign"], 1]);
  expect(pty().kill).not.toHaveBeenCalled();
  send("views-flushed", [[id], 1]);
  await closing;
  expect(pty().kill).toHaveBeenCalledOnce();
  send("views-flushed", [[id], 1]);
});
test("window close suspends its Settings views and restores only surviving terminal capabilities", async () => {
  const first = await create();
  const second = await create();
  contents.send.mockImplementation(() => {});
  const owner = contents as unknown as WebContents;
  const suspended = terminalControl.suspendViews(owner, [first]);
  const queued = terminalControl.suspendViews(owner, [second]);
  expect(contents.send).toHaveBeenCalledWith("terminal:availability", [first], false);
  expect(contents.send).toHaveBeenCalledWith("terminal:flush-views", [first], 1);
  await expect(invoke("attach", [first])).rejects.toThrow("Session is closing");
  expect(contents.send).not.toHaveBeenCalledWith("terminal:flush-views", [second], 2);
  send("views-flushed", [[first], 1]);
  const resumeFirst = await suspended;
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:flush-views", [second], 2);
  });
  send("views-flushed", [[second], 2]);
  const resumeSecond = await queued;
  await terminalControl.kill(first);
  contents.send.mockClear();
  resumeFirst();
  resumeSecond();
  expect(contents.send).toHaveBeenCalledExactlyOnceWith("terminal:availability", [second], true);
  expect(terminalControl.owns(first)).toBe(false);
  expect(terminalControl.owns(second)).toBe(true);
});

test("an unresponsive renderer cannot block native shutdown indefinitely", async () => {
  vi.useFakeTimers();
  try {
    await create();
    contents.send.mockImplementation(() => {});
    const closing = terminalControl.shutdown();
    await vi.advanceTimersByTimeAsync(3000);
    await closing;
    expect(pty().kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test("renderer loss releases an in-flight flush and a crashed board needs no acknowledgement", async () => {
  const first = await create();
  expect(terminalControl.runningSessions()).toEqual([expect.objectContaining({ id: first })]);
  contents.send.mockImplementation(() => {});
  const closing = terminalControl.shutdown();
  contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
  await closing;
  expect(terminalControl.runningSessions()).toEqual([]);
});
test("a crashed board is skipped until a completed reload", async () => {
  await create();
  contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
  contents.send.mockClear();
  await terminalControl.shutdown();
  expect(contents.send.mock.calls.some(([name]) => name === "terminal:flush-views")).toBe(false);
});
test("a reloaded board resumes the view acknowledgement protocol", async () => {
  await create();
  contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
  contents.on.mock.calls.find(([name]) => name === "did-finish-load")?.[1]();
  contents.send.mockImplementation((channel: string, ids: unknown, token: unknown) => {
    if (channel === "terminal:flush-views") send("views-flushed", [ids, token]);
  });
  await terminalControl.shutdown();
  expect(contents.send.mock.calls.some(([name]) => name === "terminal:flush-views")).toBe(true);
});

test("headless titles and progress reach main only after parsing, without a view", async () => {
  const onEvidence = vi.fn();
  terminalControl = attachTerminal(window as unknown as BrowserWindow, { onEvidence });
  const id = await terminalControl.create(spec);
  output("\x1b]0;⠋ codex\x07\x1b]9;4;1;50\x07screen");
  await terminalControl.tail(id, 1);
  expect(onEvidence).toHaveBeenLastCalledWith(id, {
    title: "⠋ codex",
    progress: { state: 1, value: 50 },
  });
  output("\x1b]2;Action Required\x07\x1b]9;4;0\x07");
  await terminalControl.tail(id, 1);
  expect(onEvidence).toHaveBeenLastCalledWith(id, {
    title: "Action Required",
    progress: { state: 0, value: null },
  });
  const count = onEvidence.mock.calls.length;
  output("\x1b]2;Action Required\x07\x1b]9;4;0\x07\x1b]9;garbage\x07");
  await terminalControl.tail(id, 1);
  expect(onEvidence).toHaveBeenCalledTimes(count);
  output("\x1b]9;4;1;60\x07");
  await terminalControl.tail(id, 1);
  expect(onEvidence).toHaveBeenLastCalledWith(id, {
    title: "Action Required",
    progress: { state: 1, value: 60 },
  });
  output("\x1b]9;4;1;61\x07");
  await terminalControl.tail(id, 1);
  expect(onEvidence).toHaveBeenLastCalledWith(id, {
    title: "Action Required",
    progress: { state: 1, value: 61 },
  });
});

test.each(["notification", "crash-state"])(
  "activity ignores disposed frames via %s and resumes after reload",
  async (signal) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const restoreFrame = () => {
      Object.defineProperty(frame, "url", {
        configurable: true,
        writable: true,
        value: "app://bundle/index.html",
      });
    };
    try {
      const id = await create();
      output("Still running after the board crashes");
      await invoke("tail", [id, 1]);
      if (signal === "notification")
        contents.on.mock.calls.find(([name]) => name === "render-process-gone")?.[1]();
      else contents.isCrashed.mockReturnValue(true);
      Object.defineProperty(frame, "url", {
        configurable: true,
        get() {
          throw new Error("Render frame was disposed");
        },
      });
      contents.send.mockClear();
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(contents.send).not.toHaveBeenCalled();
      restoreFrame();
      contents.isCrashed.mockReturnValue(false);
      contents.on.mock.calls.find(([name]) => name === "did-finish-load")?.[1]();
      vi.advanceTimersByTime(100);
      expect(contents.send).toHaveBeenCalledWith("terminal:activity", [
        expect.objectContaining({ id }),
      ]);
    } finally {
      restoreFrame();
      for (const terminal of ptys) terminal.emitExit();
      vi.useRealTimers();
    }
  },
);

test("two windows share app terminals but cannot steal, resize, type into or detach another view", async () => {
  const secondFrame = { url: "app://bundle/index.html" };
  const secondContents = {
    ...contents,
    mainFrame: secondFrame,
    send: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const secondWindow = {
    webContents: secondContents,
    once: vi.fn<(name: string, callback: () => void) => void>(),
  };
  const secondEvent = {
    sender: secondContents,
    senderFrame: secondFrame,
  } as unknown as IpcMainInvokeEvent & IpcMainEvent;
  const recipes = new Set<string>();
  terminalControl.addWindow(secondWindow as unknown as BrowserWindow, (id) => recipes.has(id));
  expect(() => {
    terminalControl.addWindow(secondWindow as unknown as BrowserWindow);
  }).toThrow("already registered");
  const a = await create();
  const b = await terminalControl.create(spec);
  await invoke("attach", [a]);
  await invoke("attach", [b], secondEvent);
  await expect(invoke("attach", [a], secondEvent)).rejects.toThrow("another window");
  await expect(invoke("attach", [a, "refresh"], secondEvent)).resolves.toBeUndefined();
  const writes = pty().write.mock.calls.length;
  const resizes = pty().resize.mock.calls.length;
  send("input", [a, "foreign"], secondEvent);
  send("resize", [a, 99, 33], secondEvent);
  send("ack", [a, "token", 1], secondEvent);
  await invoke("detach", [a], secondEvent);
  expect(pty().write).toHaveBeenCalledTimes(writes);
  expect(pty().resize).toHaveBeenCalledTimes(resizes);
  output("first window still receives output");
  await terminalControl.tail(a, 1);
  expect(contents.send).toHaveBeenCalledWith(
    "terminal:data",
    a,
    expect.any(String),
    expect.stringContaining("first window"),
  );
  const recipe = await terminalControl.create({ ...spec, settingsRecipe: true });
  expect(contents.send).not.toHaveBeenCalledWith("terminal:availability", [recipe], true, true);
  expect(secondContents.send).not.toHaveBeenCalledWith(
    "terminal:availability",
    [recipe],
    true,
    true,
  );
  await expect(invoke("attach", [recipe], secondEvent)).rejects.toThrow("foreign terminal ID");
  recipes.add(recipe);
  await expect(invoke("attach", [recipe])).rejects.toThrow("foreign terminal ID");
  await expect(invoke("attach", [recipe], secondEvent)).resolves.toBeUndefined();
  pty(2).emitExit();
  await vi.waitFor(() => {
    expect(secondContents.send).toHaveBeenCalledWith("terminal:exit", recipe, 0);
  });
  expect(contents.send).not.toHaveBeenCalledWith("terminal:exit", recipe, 0);
  secondWindow.once.mock.calls[0]?.[1]();
  expect(terminalControl.runningCount).toBe(2);
  expect(pty(1).kill).not.toHaveBeenCalled();
  await expect(invoke("attach", [b], secondEvent)).rejects.toThrow("Untrusted");
  await invoke("attach", [b]);
  terminalControl.detachView(b, secondContents as unknown as WebContents);
  output("still attached", 1);
  await terminalControl.tail(b, 1);
  expect(contents.send).toHaveBeenCalledWith(
    "terminal:data",
    b,
    expect.any(String),
    "still attached",
  );
  terminalControl.detachView(b, contents as unknown as WebContents);
});

test("a failed snapshot releases the view for a different window", async () => {
  const id = await create();
  const serialize = vi.spyOn(SerializeAddon.prototype, "serialize").mockImplementationOnce(() => {
    throw new Error("snapshot failed");
  });
  await expect(invoke("attach", [id])).rejects.toThrow();
  serialize.mockRestore();
  const secondFrame = { url: "app://bundle/index.html" };
  const secondContents = { ...contents, mainFrame: secondFrame };
  terminalControl.addWindow({
    webContents: secondContents,
    once: vi.fn(),
  } as unknown as BrowserWindow);
  const secondEvent = {
    sender: secondContents,
    senderFrame: secondFrame,
  } as unknown as IpcMainInvokeEvent & IpcMainEvent;
  await expect(invoke("attach", [id], secondEvent)).resolves.toBeUndefined();
});

test("ConPTY ignores queued native operations after kill while preserving final output", async () => {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    const id = manager.create(spec);
    pty().kill.mockImplementation(() => {});
    const stopping = manager.stop(id);
    pty().write.mockClear();
    pty().resize.mockClear();
    pty().pause.mockClear();
    pty().resume.mockClear();
    manager.resize(id, 100, 30);
    manager.write(id, "late input");
    output("final output\x1b[5n\x1b]10;?\x07");
    manager.detach(id);
    expect((await manager.tail(id, 5)).join("\n")).toContain("final output");
    expect(pty().write).not.toHaveBeenCalled();
    expect(pty().resize).not.toHaveBeenCalled();
    expect(pty().pause).not.toHaveBeenCalled();
    expect(pty().resume).not.toHaveBeenCalled();
    pty().emitExit();
    await stopping;
  } finally {
    platform.mockRestore();
  }
});

test("the main-only child input capability checks terminal ownership and submits text", async () => {
  const id = await create();
  await expect(
    terminalControl.childInput("unknown", { kind: "prompt", text: "answer" }),
  ).rejects.toThrow("Unknown terminal");
  await terminalControl.childInput(id, { kind: "prompt", text: "answer" });
  expect(ptys[0]?.write).toHaveBeenCalledWith("answer\r");
});

test("child input uses host paste mode, validates before writing, and refuses exited terminals", async () => {
  const id = manager.create(spec);
  output("\x1b[?2004h");
  await manager.tail(id, 1);
  manager.childInput(id, { kind: "prompt", text: "line\nline" });
  expect(pty().write).toHaveBeenLastCalledWith("\x1b[200~line\rline\x1b[201~\r");
  manager.childInput(id, { kind: "keys", keys: ["y", "enter"] });
  expect(pty().write).toHaveBeenLastCalledWith("y\r");
  const count = pty().write.mock.calls.length;
  expect(() => {
    manager.childInput(id, { kind: "prompt", text: "\x1b" });
  }).toThrow("Invalid child input");
  expect(pty().write).toHaveBeenCalledTimes(count);
  pty().emitExit();
  expect(() => {
    manager.childInput(id, { kind: "keys", keys: ["enter"] });
  }).toThrow("Terminal unavailable");
});

test("the main-only probe screen capability checks ownership", async () => {
  await expect(terminalControl.screen("unknown")).rejects.toThrow("Unknown terminal");
  const id = await terminalControl.create({
    command: "fixture",
    args: [],
    cwd: "/tmp",
    cols: 80,
    rows: 24,
  });
  const screen = await terminalControl.screen(id);
  expect(screen.lines).toHaveLength(24);
  expect(screen.title).toBe("");
  expect(mock.handle.mock.calls.some(([channel]) => channel === "terminal:screen")).toBe(false);
});

test("probe raw input remains separate from validated orchestrator child input", async () => {
  const id = await create();
  await expect(terminalControl.reply("unknown", "y\r")).rejects.toThrow("Unknown terminal");
  await terminalControl.reply(id, "y\r");
  expect(ptys[0]?.write).toHaveBeenCalledExactlyOnceWith("y\r");
  await expect(terminalControl.childInput(id, { kind: "prompt", text: "\x1b" })).rejects.toThrow(
    "Invalid child input",
  );
  expect(ptys[0]?.write).toHaveBeenCalledTimes(1);
});

test("remote replay reset belongs to the host's counted snapshot and releases view pressure", async () => {
  const id = manager.create(spec);
  vi.spyOn(SerializeAddon.prototype, "serialize").mockReturnValueOnce("x".repeat(270000));
  const data = vi.fn<(token: string, data: string) => void>();
  await manager.attach(id, data, true);
  const frame = data.mock.calls[0];
  if (!frame) throw new Error("Missing replay");
  expect(frame[1].startsWith("\x1bc")).toBe(true);
  expect(pty().pause).toHaveBeenCalledOnce();
  manager.acknowledge(id, frame[0], frame[1].length);
  expect(pty().resume).toHaveBeenCalledOnce();
  output("LIVE_AFTER_REPLAY");
  expect((await manager.tail(id, 1)).join("")).toContain("LIVE_AFTER_REPLAY");
});

test("snapshot budgets include reset, colors and token while preserving retained host history", async () => {
  const id = manager.create({ ...spec, cols: 20, rows: 8 });
  let budget = 0;
  await manager.attach(
    id,
    (token, data) => {
      budget = JSON.stringify({ token, data }).length + 300;
    },
    true,
  );
  manager.detach(id);
  for (let i = 0; i < 100; i++) output(`line ${String(i)}\r\n`);
  const expected = await manager.screen(id);
  const fits = vi.fn(
    (token: string, data: string) => JSON.stringify({ token, data }).length <= budget,
  );
  const send = vi.fn<(token: string, data: string) => void>();
  await manager.attach(id, send, true, fits);
  const replay = send.mock.calls[0];
  if (!replay) throw new Error("Missing replay");
  expect(fits.mock.results.some((result) => result.type === "return" && !result.value)).toBe(true);
  expect(
    fits.mock.calls.every(([token, data]) => token === replay[0] && data.startsWith("\x1bc")),
  ).toBe(true);
  expect(JSON.stringify({ token: replay[0], data: replay[1] }).length).toBeLessThanOrEqual(budget);
  const view = new Terminal({ cols: 20, rows: 8, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => {
      view.write(replay[1], resolve);
    });
    expect(view.buffer.normal.baseY).toBe(0);
    expect(
      Array.from({ length: 8 }, (_, y) => view.buffer.active.getLine(y)?.translateToString(true)),
    ).toEqual(expected.lines);
    expect(await manager.tail(id, 100)).toHaveLength(100);
    manager.acknowledge(id, replay[0], replay[1].length);
  } finally {
    view.dispose();
  }
});

test.each(["linux", "darwin", "win32"] as const)(
  "selection copying validates sender, attached ownership, payload and preference on %s",
  async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const id = await create();
    await expect(invoke("copy-selection", [id, "text"])).rejects.toThrow("unattached");
    await invoke("attach", [id]);
    await invoke("copy-selection", [id, "disabled"]);
    expect(mock.clipboard.writeText).not.toHaveBeenCalled();
    await terminalControl.dispose();
    mock.handle.mockClear();
    let enabled = true;
    terminalControl = attachTerminal(
      window as unknown as BrowserWindow,
      {},
      undefined,
      undefined,
      () => enabled,
    );
    const next = await create();
    await invoke("attach", [next]);
    for (const value of [null, {}, 12, "", "x".repeat(65_537)])
      await expect(invoke("copy-selection", [next, value])).rejects.toThrow(
        "Invalid terminal selection",
      );
    await expect(invoke("copy-selection", ["foreign", "text"])).rejects.toThrow("unattached");
    await expect(
      invoke("copy-selection", [next, "text"], { ...event, senderFrame: null }),
    ).rejects.toThrow("Untrusted");
    await expect(
      invoke("copy-selection", [next, "text"], { ...event, sender: {} } as IpcMainInvokeEvent &
        IpcMainEvent),
    ).rejects.toThrow("Untrusted");
    await expect(
      invoke("copy-selection", [next, "text"], {
        ...event,
        senderFrame: { url: "app://bundle/index.html" },
      } as IpcMainInvokeEvent & IpcMainEvent),
    ).rejects.toThrow("Untrusted");
    await invoke("copy-selection", [next, "x".repeat(65_536)]);
    if (platform === "linux") expect(mock.clipboard.writeText).not.toHaveBeenCalled();
    else expect(mock.clipboard.writeText).toHaveBeenCalledExactlyOnceWith("x".repeat(65_536));
    enabled = false;
    await invoke("copy-selection", [next, "off"]);
    await invoke("detach", [next]);
    await expect(invoke("copy-selection", [next, "hidden"])).rejects.toThrow("unattached");
    expect(mock.clipboard.writeText).toHaveBeenCalledTimes(platform === "linux" ? 0 : 1);
  },
);

test("explicit recipe copy is limited to the attached Settings owner and bounded text", async () => {
  const url = "app://bundle/settings.html";
  const frame = { url };
  const settingsContents = {
    ...contents,
    getURL: () => url,
    mainFrame: frame,
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const settingsWindow = { webContents: settingsContents, once: vi.fn() };
  const settingsEvent = {
    ...event,
    sender: settingsContents,
    senderFrame: frame,
  } as unknown as typeof event;
  const id = await terminalControl.create({ ...spec, settingsRecipe: true });
  terminalControl.addWindow(
    settingsWindow as unknown as BrowserWindow,
    (owned) => owned === id,
    url,
    true,
  );
  const copy = (...args: unknown[]) => invoke("copy-recipe-selection", args, settingsEvent);
  await expect(invoke("copy-recipe-selection", [id, "text"])).rejects.toThrow("Untrusted");
  await expect(copy(id, "text")).rejects.toThrow("unattached");
  await invoke("attach", [id], settingsEvent);
  await expect(copy("another", "text")).rejects.toThrow("unattached");
  await expect(copy(id, "text", true)).rejects.toThrow("Invalid terminal selection");
  await expect(copy(id, "x".repeat(65_537))).rejects.toThrow("Invalid terminal selection");
  expect(mock.clipboard.writeText).not.toHaveBeenCalled();
  await copy(id, "selected");
  await invoke("detach", [id], settingsEvent);
  await expect(copy(id, "hidden")).rejects.toThrow("unattached");
  expect(mock.clipboard.writeText).toHaveBeenCalledExactlyOnceWith("selected");
});

test("shared paste authorizes attached sender, keeps text precedence, and gates shells/agents", async () => {
  const id = await terminalControl.create({ ...spec, imagePaste: true });
  expect(() => invoke("paste", [id])).toThrow("unattached");
  await invoke("attach", [id]);
  expect(() => invoke("paste", [id], { ...event, senderFrame: null })).toThrow("Untrusted");
  mock.readPaste.mockResolvedValue({ kind: "text", text: " \n " });
  expect(await invoke("paste", [id])).toEqual({ kind: "text", text: " \n " });
  expect(mock.normalize).not.toHaveBeenCalled();
  mock.readPaste.mockResolvedValue({ kind: "empty" });
  expect(await invoke("paste", [id])).toEqual({ kind: "empty" });
  mock.readPaste.mockResolvedValue({ kind: "image", bytes: new Uint8Array([1]) });
  const png = new Uint8Array([1, 2]);
  mock.normalize.mockResolvedValue(png);
  mock.imagePath.mockResolvedValue(undefined);
  mock.imagePut.mockResolvedValue("/private/a b's/image.png");
  expect(await invoke("paste", [id])).toEqual({
    kind: "text",
    text:
      process.platform === "win32"
        ? "[pasted image '/private/a b''s/image.png'] "
        : "[pasted image '/private/a b'\\''s/image.png'] ",
  });
  expect(mock.imagePut).toHaveBeenCalledWith(expect.any(String), png, expect.any(AbortSignal));
  mock.imagePath.mockResolvedValue("/remote/image.png");
  expect(await invoke("paste", [id])).toEqual({
    kind: "text",
    text: "[pasted image '/remote/image.png'] ",
  });
  mock.normalize.mockRejectedValueOnce(new Error("decoder"));
  expect(await invoke("paste", [id])).toEqual({ kind: "failed" });
  for (const imagePaste of [undefined, false]) {
    const unsupported = await terminalControl.create({
      ...spec,
      ...(imagePaste === undefined ? {} : { imagePaste }),
    });
    await invoke("attach", [unsupported]);
    expect(await invoke("paste", [unsupported])).toEqual({ kind: "unsupported" });
  }
});
test.each([
  { status: "unsupported", kind: "unsupported" },
  { status: "unavailable", kind: "failed" },
] as const)(
  "a remote terminal with $status image paste still accepts text and returns $kind for images",
  async ({ status, kind }) => {
    const id = await terminalControl.create({ ...spec, imagePaste: true });
    await invoke("attach", [id]);
    mock.imagePasteStatus.mockReturnValue(status);
    mock.readPaste.mockResolvedValueOnce({ kind: "text", text: "visible" });
    expect(await invoke("paste", [id])).toEqual({ kind: "text", text: "visible" });
    mock.readPaste.mockResolvedValueOnce({ kind: "image", bytes: new Uint8Array([1]) });
    expect(await invoke("paste", [id])).toEqual({ kind });
    expect(mock.normalize).not.toHaveBeenCalled();
    expect(mock.imagePath).not.toHaveBeenCalled();
    expect(mock.imagePut).not.toHaveBeenCalled();
  },
);

test("terminal exit contains image cleanup failure and emits only a fixed diagnostic", async () => {
  const id = await terminalControl.create({ ...spec, imagePaste: true });
  await invoke("attach", [id]);
  mock.imageClose.mockRejectedValueOnce(new Error("private image path must not be logged"));
  const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    pty().emitExit();
    await vi.waitFor(() => {
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith("Image paste cleanup failed");
    });
    expect(mock.imageClose).toHaveBeenCalledWith(expect.any(String));
    expect(contents.send).toHaveBeenCalledWith("terminal:exit", id, 0);
  } finally {
    diagnostic.mockRestore();
  }
});

test("switching attachments aborts queued paste and releases unused local files", async () => {
  const id = await terminalControl.create({ ...spec, imagePaste: true });
  await invoke("attach", [id]);
  let finish: ((value: unknown) => void) | undefined;
  mock.readPaste.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const first = invoke("paste", [id]);
  const second = invoke("paste", [id]);
  await invoke("detach", [id]);
  finish?.({ kind: "text", text: "late" });
  expect(await first).toEqual({ kind: "cancelled" });
  expect(await second).toEqual({ kind: "cancelled" });
  await invoke("attach", [id]);
  mock.readPaste.mockResolvedValue({ kind: "image", bytes: new Uint8Array([1]) });
  mock.normalize.mockClear();
  mock.normalize.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const decoding = invoke("paste", [id]);
  await vi.waitFor(() => {
    expect(mock.normalize).toHaveBeenCalled();
  });
  await invoke("detach", [id]);
  finish?.(new Uint8Array([2]));
  expect(await decoding).toEqual({ kind: "cancelled" });
  await invoke("attach", [id]);
  mock.normalize.mockResolvedValue(new Uint8Array([2]));
  mock.imagePath.mockResolvedValue(undefined);
  mock.imagePut.mockImplementationOnce(async () => {
    await invoke("detach", [id]);
    return "/private/unused.png";
  });
  expect(await invoke("paste", [id])).toEqual({ kind: "cancelled" });
  expect(mock.imageDiscard).toHaveBeenCalled();
  await invoke("attach", [id]);
  mock.readPaste.mockRejectedValueOnce(new Error("clipboard"));
  expect(await invoke("paste", [id])).toEqual({ kind: "failed" });
  pty().emitExit();
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:exit", id, 0);
  });
  expect(await invoke("paste", [id])).toEqual({ kind: "cancelled" });
});

test("queued paste preserves each gesture's text snapshot and bounds the FIFO", async () => {
  const id = await terminalControl.create(spec);
  await invoke("attach", [id]);
  let finish: ((value: unknown) => void) | undefined;
  mock.readPaste.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const first = invoke("paste", [id]);
  const rest: unknown[] = [];
  for (let n = 1; n < 16; n++) {
    mock.readPaste.mockResolvedValueOnce({ kind: "text", text: String(n) });
    rest.push(invoke("paste", [id]));
  }
  expect(await invoke("paste", [id])).toEqual({ kind: "failed" });
  finish?.({ kind: "text", text: "0" });
  expect(await first).toEqual({ kind: "text", text: "0" });
  expect(await Promise.all(rest)).toEqual(
    Array.from({ length: 15 }, (_, n) => ({ kind: "text", text: String(n + 1) })),
  );
});

test("main recipe exit subscriptions observe native exit and dispose independently", async () => {
  const listener = vi.fn();
  const off = terminalControl.onExit(listener);
  const first = await terminalControl.create(spec);
  ptys[0]?.emitExit();
  await vi.waitFor(() => {
    expect(listener).toHaveBeenCalledWith(first, 0);
  });
  off();
  const second = await terminalControl.create(spec);
  ptys[1]?.emitExit();
  await manager.tail(second, 1).catch(() => []);
  expect(listener).toHaveBeenCalledOnce();
});

test("terminal link capabilities revalidate sender, attachment, URL; copy is exact", async () => {
  const id = await create();
  for (const operation of ["open-link", "copy-link"]) {
    await expect(invoke(operation, [id, "https://example.com"])).rejects.toThrow("unattached");
  }
  await invoke("attach", [id]);
  for (const operation of ["open-link", "copy-link"]) {
    await expect(
      invoke(operation, [id, "https://example.com"], { ...event, senderFrame: null }),
    ).rejects.toThrow("Untrusted");
    await expect(invoke(operation, ["foreign", "https://example.com"])).rejects.toThrow(
      "unattached",
    );
    for (const value of [
      null,
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://x.test/\n",
      "https://a.test/\u061cpath",
      "https://x.test/" + "a".repeat(16384),
    ])
      await expect(invoke(operation, [id, value])).rejects.toThrow("Invalid terminal link");
  }
  const url = "https://example.com/?case=Case%2f" + "x".repeat(2100);
  await invoke("copy-link", [id, url]);
  expect(mock.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(url);
  await invoke("open-link", [id, url]);
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
  await invoke("open-link", [id, url]);
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
});

test("all terminal links confirm on their owning board and recheck the attachment lease", async () => {
  const id = await create();
  await invoke("attach", [id]);
  const confirm = vi
    .fn<(content: DialogContent, signal: AbortSignal) => Promise<boolean>>()
    .mockResolvedValue(false);
  expect(() => {
    terminalControl.setLinkConfirmation({} as WebContents, confirm);
  }).toThrow("Unknown terminal window");
  terminalControl.setLinkConfirmation(contents as unknown as WebContents, confirm);
  const url = "https://actual.test/" + "x".repeat(2100);
  await invoke("open-link", [id, url]);
  expect(confirm.mock.calls[0]?.[0]).toMatchObject({
    subject: "actual.test",
    facts: [
      { label: "Host", value: "actual.test" },
      { label: "URL", value: url },
    ],
  });
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await invoke("open-link", [id, url]);
  expect(mock.shell.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  mock.shell.openExternal.mockClear();
  const pending = Promise.withResolvers<boolean>();
  confirm.mockReturnValue(pending.promise);
  const opening = invoke("open-link", [id, url]);
  await invoke("open-link", [id, url]);
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
  const signal = confirm.mock.calls.at(-1)?.[1];
  await invoke("detach", [id]);
  expect(signal?.aborted).toBe(true);
  pending.resolve(true);
  await opening;
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
});

test("normal exit keeps link gestures available on the attached output while paste stays cancelled", async () => {
  const id = await create();
  await invoke("attach", [id]);
  pty().emitExit();
  await vi.waitFor(() => {
    expect(contents.send).toHaveBeenCalledWith("terminal:exit", id, 0);
  });
  terminalControl.setLinkConfirmation(
    contents as unknown as WebContents,
    vi.fn().mockResolvedValue(true),
  );
  const url = "https://example.test/exited";
  await invoke("open-link", [id, url]);
  expect(mock.shell.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  expect(await invoke("paste", [id])).toEqual({ kind: "cancelled" });
});

test("browser failures report fixed text and release the pending link without exposing the target", async () => {
  const id = await create();
  await invoke("attach", [id]);
  terminalControl.setLinkConfirmation(
    contents as unknown as WebContents,
    vi.fn().mockResolvedValue(true),
  );
  const url = "https://example.test/?private=fixture";
  mock.shell.openExternal.mockRejectedValueOnce(new Error(url));
  await expect(invoke("open-link", [id, url])).rejects.toThrow("Unable to open terminal link");
  await invoke("open-link", [id, url]);
  expect(mock.shell.openExternal).toHaveBeenCalledTimes(2);
});

test("noncanonical, userinfo, look-alike and invisible targets refuse before confirmation", async () => {
  const id = await create();
  await invoke("attach", [id]);
  const confirm = vi.fn().mockResolvedValue(true);
  terminalControl.setLinkConfirmation(contents as unknown as WebContents, confirm);
  for (const url of [
    "https://good.example\u2215login.evil.test/",
    "https://evil.test\\.good.example/",
    "https://good.example/\u200bpath",
    "https://good.example/\u00adpath",
    "https://good.example/\u034fpath",
    "HTTPS://Example.com/",
    "https://good.example@evil.test/",
    "https://good.example%2Flogin@evil.test/",
    "https://user:password@evil.test/",
    "https://:password@evil.test/",
  ]) {
    for (const operation of ["open-link", "copy-link"])
      await expect(invoke(operation, [id, url])).rejects.toThrow("Invalid terminal link");
  }
  expect(confirm).not.toHaveBeenCalled();
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
  expect(mock.clipboard.writeText).not.toHaveBeenCalled();
});

test("a long canonical ASCII OAuth target always confirms with the complete target", async () => {
  const id = await create();
  await invoke("attach", [id]);
  const confirm = vi
    .fn<(content: DialogContent, signal: AbortSignal) => Promise<boolean>>()
    .mockResolvedValue(false);
  terminalControl.setLinkConfirmation(contents as unknown as WebContents, confirm);
  const url =
    "https://login.example/oauth?redirect_uri=https%3A%2F%2Fapp.example%2Fcallback&scope=openid%20profile&state=" +
    "x".repeat(2100);
  await invoke("open-link", [id, url]);
  expect(confirm).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0]?.[0].facts).toContainEqual({ label: "URL", value: url, mono: true });
  expect(mock.shell.openExternal).not.toHaveBeenCalled();
});

test("OSC 52 main capability revalidates consent, payload and attached main frame", async () => {
  const id = await create();
  await invoke("attach", [id]);
  await invoke("write-clipboard", [id, "c;aGk="]);
  expect(mock.clipboard.writeText).not.toHaveBeenCalled();
  await terminalControl.dispose();
  mock.handle.mockClear();
  let enabled = true;
  terminalControl = attachTerminal(
    window as unknown as BrowserWindow,
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    () => enabled,
  );
  const next = await create();
  await expect(invoke("write-clipboard", [next, "c;aGk="])).rejects.toThrow("unattached");
  await invoke("attach", [next]);
  for (const payload of [
    null,
    {},
    "c;?",
    "p;aGk=",
    "c;!",
    "c;/w==",
    `c;${Buffer.from("x".repeat(65_537)).toString("base64")}`,
  ])
    await expect(invoke("write-clipboard", [next, payload])).rejects.toThrow(
      "Invalid terminal clipboard",
    );
  await expect(invoke("write-clipboard", ["foreign", "c;aGk="])).rejects.toThrow("unattached");
  await expect(
    invoke("write-clipboard", [next, "c;aGk="], { ...event, senderFrame: null }),
  ).rejects.toThrow("Untrusted");
  for (const sender of [
    { sender: {}, senderFrame: frame },
    { sender: contents, senderFrame: { url: frame.url } },
  ]) {
    await expect(
      invoke("write-clipboard", [next, "c;aGk="], sender as unknown as typeof event),
    ).rejects.toThrow("Untrusted");
  }
  frame.url = "https://evil.example";
  await expect(invoke("write-clipboard", [next, "c;aGk="])).rejects.toThrow("Untrusted");
  frame.url = "app://bundle/index.html";
  await invoke("write-clipboard", [next, "c;aGk="]);
  expect(mock.clipboard.writeText).toHaveBeenCalledExactlyOnceWith("hi");
  enabled = false;
  await invoke("write-clipboard", [next, "c;aGk="]);
  await invoke("detach", [next]);
  await expect(invoke("write-clipboard", [next, "c;aGk="])).rejects.toThrow("unattached");
  expect(mock.clipboard.writeText).toHaveBeenCalledTimes(1);
});

test("headless snapshots consume OSC 52 and never retain writes or answer queries", async () => {
  const id = manager.create(spec);
  for (const data of [
    "\x1b]52;c;aGk=\x07",
    "\x1b]52;c;?\x1b\\",
    "\x1b]52;p;?\x07",
    "\x1b]52;c;",
    "aGk=\x07screen text",
  ])
    output(data);
  expect(await manager.tail(id, 1)).toEqual(["screen text"]);
  expect(pty().write).not.toHaveBeenCalled();
  const replay = vi.fn();
  await manager.attach(id, replay);
  expect(replay).toHaveBeenCalledOnce();
  expect(replay.mock.calls[0]?.[1]).not.toContain("\x1b]52;");
  expect(mock.clipboard.writeText).not.toHaveBeenCalled();
});

test("closing sessions reject attachment and every input path until cleanup settles", async () => {
  const id = await create();
  await invoke("attach", [id]);
  terminalControl.setClosing(id, true);
  send("input", [id, "must not arrive"]);
  expect(pty().write).not.toHaveBeenCalled();
  await expect(invoke("attach", [id])).rejects.toThrow("closing");
  await expect(invoke("kill", [id])).rejects.toThrow("closing");
  await expect(terminalControl.reply(id, "reply")).rejects.toThrow("closing");
  await expect(terminalControl.childInput(id, { kind: "keys", keys: ["enter"] })).rejects.toThrow(
    "closing",
  );
  await invoke("detach", [id]);
  terminalControl.setClosing(id, false);
  await invoke("attach", [id]);
  send("input", [id, "allowed"]);
  expect(pty().write).toHaveBeenCalledWith("allowed");
});

test("main recipe output observers receive owned output and unsubscribe independently", async () => {
  const listener = vi.fn();
  const off = terminalControl.onOutput(listener);
  const id = await terminalControl.create(spec);
  output("device sign-in fixture\r\n");
  expect(listener).toHaveBeenCalledWith(id);
  const count = listener.mock.calls.length;
  off();
  output("later output\r\n");
  expect(listener).toHaveBeenCalledTimes(count);
});
test("wake host guard checks the live cursor composer, cancels separately and submits once", async () => {
  const { wakeLine } = await import("../../../../src/shared/agent-wake");
  const id = manager.create(spec);
  const policy = {
    cancelKeys: ["esc" as const],
    composer: ["❯"],
    contains: ["────"],
    reject: ["permission", "working"],
  };
  const input = { policy, step: "check" as const, line: wakeLine(["child"]) };
  output("\x1b[2J\x1b[H────\r\n❯");
  expect(await manager.wakeInput(id, input, () => true)).toBe(true);
  expect(pty().write).not.toHaveBeenCalled();
  expect(await manager.wakeInput(id, { ...input, step: "cancel" }, () => true)).toBe(true);
  expect(pty().write).toHaveBeenLastCalledWith("\x1b");
  expect(await manager.wakeInput(id, { ...input, step: "submit" }, () => true)).toBe(true);
  expect(pty().write).toHaveBeenLastCalledWith(input.line + "\r");
  output("\x1b[2J\x1b[Hpermission\r\n────\r\n❯");
  expect(await manager.wakeInput(id, input, () => true)).toBe(false);
  expect(pty().write).toHaveBeenCalledTimes(2);
  await expect(manager.wakeInput(id, { ...input, line: "arbitrary\r" })).rejects.toThrow(
    "Invalid wake input",
  );
  pty().emitExit();
  expect(await manager.wakeInput(id, input, () => true)).toBe(false);
});

test("main wake capability refuses unknown/closing IDs and delegates guarded writes only", async () => {
  const { wakeLine } = await import("../../../../src/shared/agent-wake");
  const input = {
    policy: { cancelKeys: ["esc" as const], composer: ["❯"], contains: [], reject: ["permission"] },
    step: "cancel" as const,
    line: wakeLine(["child"]),
  };
  expect(await terminalControl.wakeInput("unknown", input)).toBe(false);
  const id = await create();
  output("\x1b[2J\x1b[H❯");
  expect(await terminalControl.wakeInput(id, input, () => true)).toBe(true);
  terminalControl.setClosing(id, true);
  expect(mock.recheckWake).toHaveBeenCalled();
  expect(await terminalControl.wakeInput(id, input, () => true)).toBe(false);
});

test.each(["cancel", "submit"] as const)(
  "deferred %s parser callback checks current eligibility before any bytes",
  async (step) => {
    const { wakeLine } = await import("../../../../src/shared/agent-wake");
    const id = manager.create(spec);
    output("\x1b[2J\x1b[H────\r\n❯");
    await manager.screen(id);
    let eligible = true;
    const pending = manager.wakeInput(
      id,
      {
        policy: {
          cancelKeys: ["esc"],
          composer: ["❯"],
          contains: ["────"],
          reject: ["permission"],
        },
        step,
        line: wakeLine(["child"]),
      },
      () => eligible,
    );
    eligible = false;
    expect(await pending).toBe(false);
    expect(pty().write).not.toHaveBeenCalled();
  },
);

test.each(["cancel", "submit"] as const)(
  "%s final validation and PTY write share one synchronous host tick",
  async (step) => {
    const { wakeLine } = await import("../../../../src/shared/agent-wake");
    const id = manager.create(spec);
    output("\x1b[2J\x1b[H────\r\n❯");
    await manager.screen(id);
    const order: string[] = [];
    let eligible = true;
    let revokeLater: Promise<void> | undefined;
    pty().write.mockImplementationOnce(() => {
      expect(eligible).toBe(true);
      order.push("write");
    });
    const accepted = await manager.wakeInput(
      id,
      {
        policy: {
          cancelKeys: ["esc"],
          composer: ["❯"],
          contains: ["────"],
          reject: ["permission"],
        },
        step,
        line: wakeLine(["child"]),
      },
      () => {
        order.push("validate");
        queueMicrotask(() => {
          eligible = false;
          order.push("microtask revocation");
        });
        revokeLater = new Promise((resolve) => {
          setTimeout(() => {
            eligible = false;
            order.push("macrotask revocation");
            resolve();
          }, 0);
        });
        return eligible;
      },
    );
    await revokeLater;
    expect(accepted).toBe(true);
    expect(order).toEqual(["validate", "write", "microtask revocation", "macrotask revocation"]);
    expect(pty().write).toHaveBeenCalledTimes(1);
  },
);

test.each(["cancel", "submit"] as const)(
  "%s refuses microtask and macrotask revocations that land before final validation",
  async (step) => {
    const { wakeLine } = await import("../../../../src/shared/agent-wake");
    const id = manager.create(spec);
    output("\x1b[2J\x1b[H────\r\n❯");
    await manager.screen(id);
    for (const schedule of [queueMicrotask, (callback: () => void) => setTimeout(callback, 0)]) {
      let eligible = true;
      const order: string[] = [];
      const barrier = vi
        .spyOn(Terminal.prototype, "write")
        .mockImplementationOnce((_, callback) => {
          schedule(() => {
            eligible = false;
            order.push("revocation");
            callback?.();
          });
        });
      const accepted = await manager.wakeInput(
        id,
        {
          policy: {
            cancelKeys: ["esc"],
            composer: ["❯"],
            contains: ["────"],
            reject: ["permission"],
          },
          step,
          line: wakeLine(["child"]),
        },
        () => {
          order.push("validate");
          return eligible;
        },
      );
      barrier.mockRestore();
      expect(accepted).toBe(false);
      expect(order).toEqual(["revocation", "validate"]);
      expect(pty().write).not.toHaveBeenCalled();
    }
  },
);

test("a recovered local shell regains its existing validated capability", async () => {
  await terminalControl.initializeShells({
    profile: "/fixture",
    version: "1",
    cipher: { supported: () => true, available: () => true, encrypt: vi.fn(), decrypt: vi.fn() },
    available: vi.fn(),
    enabled: () => false,
  });
  terminalControl.resumeShells();
  expect(terminalControl.recoveredShells()?.get("recovered")).toBe("/shell");
  expect(terminalControl.owns("recovered")).toBe(true);
  expect(terminalControl.runningSessions()).toEqual([
    { id: "recovered", cwd: "/shell", command: "Shell" },
  ]);
});
