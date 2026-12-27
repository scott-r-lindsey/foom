import type { ViewSnapshot } from "../../../src/shared/data-views";
import { DEFAULT_SETTINGS } from "../../../src/main/setup/settings";
import { interfaceThemes } from "../../../src/shared/interface-themes";
import { malformedValues, withUndeclaredFields } from "./malformed-values";
import {
  replies,
  worktree,
  setup,
  config,
  requestId,
  previewId,
  theme,
  scan,
  state,
  workspace,
  environment,
} from "./preload-fixtures";
import { BOARD_ACTIONS } from "../../../src/shared/board-commands";
import { createCommands } from "../../../src/main/window/commands";
import { beforeEach, expect, test, vi } from "vitest";
import type { DesktopApi } from "../../../src/shared/desktop";
import type { SetupState } from "../../../src/shared/setup";
const mock = vi.hoisted(() => ({
  expose: vi.fn<(name: string, api: DesktopApi) => void>(),
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  send: vi.fn(),
  on: vi.fn<(channel: string, callback: (event: unknown, ...values: unknown[]) => void) => void>(),
  removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: mock.expose },
  ipcRenderer: mock,
}));
beforeEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mock.invoke.mockImplementation((channel) =>
    Promise.resolve(typeof channel === "string" ? replies[channel] : undefined),
  );
});
async function bridge(keepListeners = false, settings = false) {
  vi.stubGlobal("FOOM_SETTINGS_PRELOAD", settings);
  await import("../../../src/preload/preload");
  const api = mock.expose.mock.calls.at(-1)?.[1];
  if (!api) throw new Error("Missing bridge");
  if (!keepListeners) mock.on.mockClear();
  return api;
}
const settingsBridge = () => bridge(false, true);

test("preload exposes only the role's Settings window capabilities", async () => {
  const board = await bridge();
  expect(typeof board.settingsWindow?.open).toBe("function");
  expect(typeof board.settingsWindow?.close).toBe("undefined");
  expect(typeof board.hosts).toBe("undefined");
  expect(typeof board.saveEnvironment).toBe("undefined");
  expect(typeof board.listThemes).toBe("undefined");
  expect(typeof board.editRepositories).toBe("undefined");
  expect(typeof board.applyRepositories).toBe("function");
  vi.resetModules();
  const settings = await settingsBridge();
  expect(typeof settings.settingsWindow?.close).toBe("function");
  expect(typeof settings.settingsWindow?.open).toBe("undefined");
  expect(typeof settings.create).toBe("undefined");
  expect(typeof settings.previews).toBe("undefined");
  expect(typeof settings.hosts).toBe("function");
  expect(typeof settings.listThemes).toBe("function");
  expect(typeof settings.editRepositories).toBe("function");
  expect(typeof settings.applyRepositories).toBe("undefined");
});

test("starts through the dedicated channel and validates the response", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({ id: "one", title: "bash" });
  await expect(api.create(80, 24)).resolves.toEqual({ id: "one", title: "bash" });
  expect(mock.invoke).toHaveBeenCalledWith("terminal:create", 80, 24);
  mock.invoke.mockResolvedValue({});
  await expect(api.create(80, 24)).rejects.toThrow("Invalid terminal response");
  mock.invoke.mockRejectedValue(new Error("spawn failed"));
  await expect(api.create(80, 24)).rejects.toThrow("spawn failed");
});

test("a new board receives the config launcher request sent before its renderer subscribes", async () => {
  const api = await bridge(true);
  const handler = mock.on.mock.calls.find(
    ([channel]) => channel === "settings:config-launchers",
  )?.[1];
  handler?.({});
  const open = vi.fn();
  const stop = api.settingsWindow?.onConfigLaunchers(open);
  expect(open).toHaveBeenCalledOnce();
  handler?.({});
  handler?.({}, "unexpected");
  expect(open).toHaveBeenCalledTimes(2);
  stop?.();
  const reopened = vi.fn();
  api.settingsWindow?.onConfigLaunchers(reopened);
  expect(reopened).not.toHaveBeenCalled();
});
test("chunks large pastes and forwards resize and flow control", async () => {
  const api = await bridge();
  api.input("one", "x".repeat(65537));
  expect(mock.send.mock.calls).toEqual([
    ["terminal:input", "one", "x".repeat(65536)],
    ["terminal:input", "one", "x"],
  ]);
  api.resize("one", 100, 30);
  api.acknowledge("one", "view", 99);
  expect(mock.send).toHaveBeenCalledWith("terminal:resize", "one", 100, 30);
  expect(mock.send).toHaveBeenCalledWith("terminal:ack", "one", "view", 99);
});
test("strips event objects, validates events, and removes listeners", async () => {
  const api = await bridge();
  const data = vi.fn();
  const exit = vi.fn();
  const offData = api.onData(data);
  const offExit = api.onExit(exit);
  const dataHandler = mock.on.mock.calls[0]?.[1];
  const exitHandler = mock.on.mock.calls[1]?.[1];
  dataHandler?.({}, "one", "view", "hello");
  dataHandler?.({}, "one", "view", "", false);
  dataHandler?.({}, "one", "view", "hello", true);
  dataHandler?.({}, "one", "view", "", "false");
  dataHandler?.({}, null);
  exitHandler?.({}, "one", 0);
  exitHandler?.({}, "bad");
  expect(data.mock.calls).toEqual([
    ["one", "view", "hello"],
    ["one", "view", "", false],
  ]);
  expect(exit.mock.calls).toEqual([["one", 0]]);
  offData();
  offExit();
  expect(mock.removeListener).toHaveBeenCalledWith("terminal:data", dataHandler);
  expect(mock.removeListener).toHaveBeenCalledWith("terminal:exit", exitHandler);
});

test("lifecycle requests and code-point-safe paste chunks", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(undefined);
  await api.attach("one");
  await api.attach("one", "refresh");
  await api.detach("one");
  await api.kill("one");
  expect(mock.invoke.mock.calls).toEqual([
    ["terminal:attach", "one"],
    ["terminal:attach", "one", "refresh"],
    ["terminal:detach", "one"],
    ["terminal:kill", "one"],
  ]);
  api.input("one", "x".repeat(65535) + "😀z");
  expect(mock.send.mock.calls).toEqual([
    ["terminal:input", "one", "x".repeat(65535)],
    ["terminal:input", "one", "😀z"],
  ]);
});

test.each([
  ["emoji across the boundary", "x".repeat(65535) + "😀tail", ["x".repeat(65535), "😀tail"]],
  [
    "emoji ending at the boundary",
    "x".repeat(65534) + "😀tail",
    ["x".repeat(65534) + "😀", "tail"],
  ],
  ["emoji after the boundary", "x".repeat(65536) + "😀", ["x".repeat(65536), "😀"]],
  [
    "successive boundaries",
    "x".repeat(65535) + "😀" + "y".repeat(65533) + "😀",
    ["x".repeat(65535), "😀" + "y".repeat(65533), "😀"],
  ],
  ["lone high surrogate", "x".repeat(65535) + "\ud800z", ["x".repeat(65535) + "\ud800", "z"]],
  [
    "high surrogate followed by BMP text",
    "x".repeat(65535) + "\ud800\ue000",
    ["x".repeat(65535) + "\ud800", "\ue000"],
  ],
  ["empty input", "", []],
])("preserves input with %s", async (_label, input, chunks) => {
  const api = await bridge();
  api.input("one", input);
  expect(mock.send.mock.calls).toEqual(chunks.map((chunk) => ["terminal:input", "one", chunk]));
  expect(chunks.join("")).toBe(input);
  expect(chunks.every((chunk) => chunk.length <= 65536)).toBe(true);
});

test("validates tail replies and activity batches and removes subscriptions", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(["plain text"]);
  await expect(api.tail("one", 40)).resolves.toEqual(["plain text"]);
  expect(mock.invoke).toHaveBeenCalledWith("terminal:tail", "one", 40);
  for (const reply of [null, [3], Array.from({ length: 10001 }, () => "")]) {
    mock.invoke.mockResolvedValue(reply);
    await expect(api.tail("one", 40)).rejects.toThrow("Invalid terminal tail");
  }
  const callback = vi.fn();
  const off = api.onActivity(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "terminal:activity")?.[1];
  if (!listener) throw new Error("Missing listener");
  for (const batch of [
    null,
    [null],
    [1],
    [{}],
    [{ id: 1 }],
    [{ id: "" }],
    [{ id: "one" }],
    [{ id: "one", rate: "1" }],
    [{ id: "one", rate: NaN }],
    [{ id: "one", rate: -1 }],
  ])
    listener({}, batch);
  expect(callback).not.toHaveBeenCalled();
  listener({}, [{ id: "one", rate: 3 }]);
  expect(callback).toHaveBeenCalledWith([{ id: "one", rate: 3 }]);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("terminal:activity", listener);
});

test("workspace requests use their own channels", async () => {
  const api = await bridge();
  await expect(api.workspace()).resolves.toEqual(replies["workspace:snapshot"]);
  await api.addRepository();
  await api.worktrees("/repos/app");
  await api.branches("/repos/app");
  await api.createWorktree("/repos/app", "feature", "root");
  await api.scanAgents(true);
  await api.changeAgentSetup("fixture", "install");
  await api.changeAgyPlugin("install");
  const request = {
    agent: "claude" as const,
    repository: "/r",
    worktree: "/w",
    cols: 80,
    rows: 24,
  };
  await api.launchAgent(request);
  await expect(api.feedback("t1", "v1", "dismissed")).resolves.toBeUndefined();
  expect(mock.invoke.mock.calls).toEqual([
    ["workspace:snapshot"],
    ["workspace:add-repository"],
    ["workspace:worktrees", "/repos/app"],
    ["workspace:branches", "/repos/app"],
    ["workspace:create-worktree", "/repos/app", "feature", "root"],
    ["agents:scan", true],
    ["agents:setup", "fixture", "install"],
    ["agents:agy-plugin", "install"],
    ["agents:launch", request],
    ["terminal:feedback", "t1", "v1", "dismissed"],
  ]);
});
test("setup requests use their own channels and never read a key back", async () => {
  const api = await settingsBridge();
  await expect(api.listTerminalFonts()).resolves.toEqual(replies["setup:terminal-fonts"]);
  await expect(api.listTerminalFonts(true)).resolves.toEqual(replies["setup:terminal-fonts"]);
  await expect(api.listThemes()).resolves.toEqual(replies["theme:list"]);
  await api.openThemesFolder("theme");
  mock.invoke.mockResolvedValue({ settings: setup.settings, worktreeRoot: "/fixture" });
  await expect(api.setupState()).resolves.toEqual({
    settings: setup.settings,
    worktreeRoot: "/fixture",
  });
  await api.saveSetup({ hooks: false });
  await api.editAgent("codex", true);
  const digest = "a".repeat(64);
  await api.saveSetup({ interfaceTheme: "user:custom" }, digest);
  expect(mock.invoke.mock.calls).toEqual([
    ["setup:terminal-fonts", false],
    ["setup:terminal-fonts", true],
    ["theme:list"],
    ["theme:open-folder", "theme"],
    ["setup:state"],
    ["setup:save", { hooks: false }],
    ["setup:edit-agent", "codex", true],
    ["setup:save", { interfaceTheme: "user:custom" }, digest],
  ]);
  expect(Object.keys(api).some((key) => /get.*key|read.*key/i.test(key))).toBe(false);
});
test("environment requests use their own channels and copy import names", async () => {
  const api = await settingsBridge();
  const change = { scope: "all", previous: null, name: "A", value: "1", secret: false } as const;
  const names = ["HTTPS_PROXY"];
  await expect(api.environmentState()).resolves.toEqual(replies["environment:state"]);
  await api.saveEnvironment(change);
  await api.removeEnvironment("codex", "A");
  await api.readShellEnvironment();
  await api.importEnvironment(names);
  expect(mock.invoke.mock.calls).toEqual([
    ["environment:state"],
    ["environment:save", change],
    ["environment:remove", "codex", "A"],
    ["environment:read-shell"],
    ["environment:import", ["HTTPS_PROXY"]],
  ]);
  expect(mock.invoke.mock.calls.at(-1)?.[1]).not.toBe(names);
});
test("code scans report validated progress and use their own channels", async () => {
  const api = await bridge();
  const progress = vi.fn();
  mock.invoke.mockResolvedValueOnce(scan);
  const pending = api.scanCode("s1", "/code", progress);
  expect(mock.invoke).toHaveBeenLastCalledWith("setup:scan-code", "s1", "/code");
  const listener = mock.on.mock.calls.find(([name]) => name === "setup:scan-progress")?.[1];
  if (!listener) throw new Error("Missing listener");
  listener({}, "s1", { folders: 3, repositories: 1 });
  listener({}, "other", { folders: 3, repositories: 1 });
  listener({}, "s1", { folders: "3", repositories: 1 });
  listener({}, "s1", null);
  await expect(pending).resolves.toEqual(scan);
  expect(progress).toHaveBeenCalledExactlyOnceWith({ folders: 3, repositories: 1 });
  expect(mock.removeListener).toHaveBeenCalledWith("setup:scan-progress", listener);
  await api.codeSuggestions();
  await api.applyRepositories(["/code/a"]);
  expect(mock.invoke.mock.calls.slice(-2)).toEqual([
    ["setup:code-suggestions"],
    ["setup:apply-repositories", ["/code/a"]],
  ]);
});
test("setup changes from main are validated and can be unsubscribed", async () => {
  const api = await bridge();
  const callback = vi.fn();
  const off = api.onSetupChange(callback);
  const listener = mock.on.mock.calls.find(([name]) => name === "setup:changed")?.[1];
  if (!listener) throw new Error("Missing listener");
  const state = { settings: setup.settings, worktreeRoot: "/w" };
  for (const value of [state, null, { ...state, settings: null }, { ...state, worktreeRoot: 1 }])
    listener({}, value);
  expect(callback).toHaveBeenCalledExactlyOnceWith(state);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("setup:changed", listener);
});
test("terminal state events are validated and can be unsubscribed", async () => {
  const api = await bridge();
  const callback = vi.fn();
  const off = api.onState(callback);
  const handler = mock.on.mock.calls.find(([channel]) => channel === "terminal:state")?.[1];
  const state = {
    id: "t1",
    verdictId: null,
    state: "needs_input",
    reason: "r",
    signal: "s",
    confidence: 1,
    timestamp: 5,
  };
  handler?.({}, state);
  handler?.(
    {},
    { ...state, verdictId: "v1", attentionKind: "question", inputRevision: 0, outputRevision: 2 },
  );
  handler?.({}, { ...state, attentionKind: "provider" });
  for (const bad of [
    null,
    [],
    { ...state, id: 1 },
    { ...state, verdictId: 2 },
    { ...state, state: "exploded" },
    { ...state, reason: null },
    { ...state, signal: 0 },
    { ...state, confidence: "high" },
    { ...state, timestamp: "now" },
    { ...state, attentionKind: {} },
    { ...state, attentionKind: "authorized" },
    { ...state, inputRevision: -1 },
    { ...state, outputRevision: "1" },
    { ...state, outputRevision: 1.5 },
  ])
    handler?.({}, bad);
  expect(callback.mock.calls).toEqual([
    [state],
    [{ ...state, verdictId: "v1", attentionKind: "question", inputRevision: 0, outputRevision: 2 }],
    [{ ...state, attentionKind: "provider" }],
  ]);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("terminal:state", handler);
});

test("workspace notifications invalidate snapshots and unsubscribe", async () => {
  const api = await bridge();
  const callback = vi.fn();
  const off = api.onWorkspaceChange(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "workspace:changed")?.[1];
  listener?.({});
  expect(callback).toHaveBeenCalledOnce();
  listener?.({}, true);
  expect(callback).toHaveBeenLastCalledWith(true);
  listener?.({}, "true");
  expect(callback).toHaveBeenLastCalledWith();
  const delta = {
    cause: "forge",
    repository: "/repo",
    worktree: "/tree",
    generation: 1,
    pullRequest: null,
  };
  listener?.({}, true, delta);
  expect(callback).toHaveBeenLastCalledWith(true, delta);
  listener?.({}, true, { cause: "decisions" });
  expect(callback).toHaveBeenLastCalledWith(true, { cause: "decisions" });
  const before = callback.mock.calls.length;
  listener?.({}, false, { cause: "decisions" });
  listener?.({}, true, { cause: "decisions", repository: "/other" });
  listener?.({}, false, delta);
  listener?.({}, true, { ...delta, pullRequest: { number: -1 } });
  listener?.({}, true, { ...delta, generation: -1 });
  expect(callback).toHaveBeenCalledTimes(before);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("workspace:changed", listener);
});

test("worktree launch and removal have dedicated channels", async () => {
  const api = await bridge();
  const request = {
    repository: "/r",
    branch: "feature",
    run: "shell" as const,
  };
  await api.startWorktree(request);
  await api.removeWorktree("t1");
  await api.sidebarInventory();
  await api.sidebarInventory("local");
  expect(mock.invoke).toHaveBeenCalledWith("workspace:sidebar", "local");
  await api.sidebarCommand({ kind: "stop", id: "t1" });
  expect(mock.invoke).toHaveBeenCalledWith("workspace:start", request);
  expect(mock.invoke).toHaveBeenCalledWith("workspace:remove", "t1");
  expect(mock.invoke).toHaveBeenCalledWith("workspace:sidebar");
  expect(mock.invoke).toHaveBeenCalledWith("workspace:sidebar-command", { kind: "stop", id: "t1" });
});

test("board commands accept only known actions and unsubscribe", async () => {
  const api = await bridge();
  const callback = vi.fn<(command: string) => void>();
  const off = api.onBoardCommand(callback);
  const handler = mock.on.mock.calls[0]?.[1];
  handler?.({}, "sidebar");
  handler?.({}, "toggle-sidebar");
  handler?.({}, "next-waiting");
  handler?.({}, "settings");
  handler?.({}, "foreign");
  handler?.({}, { command: "sidebar" });
  expect(callback.mock.calls).toEqual([
    ["sidebar"],
    ["toggle-sidebar"],
    ["next-waiting"],
    ["settings"],
  ]);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("board:command", handler);
});

test("preserves wheel origin through the bridge", async () => {
  const api = await bridge();
  api.input("one", "\x1b[B", "wheel");
  expect(mock.send).toHaveBeenCalledWith("terminal:input", "one", "\x1b[B", "wheel");
});

test("only known tile commands cross the navigation bridge", async () => {
  const api = await bridge();
  const callback = vi.fn<(command: string) => void>();
  const off = api.onBoardCommand(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "board:command")?.[1];
  const commands = [
    "tile-1",
    "tile-2",
    "tile-3",
    "tile-4",
    "tile-5",
    "tile-6",
    "tile-7",
    "tile-8",
    "tile-9",
    "maximize",
    "left",
    "right",
    "up",
    "down",
    "split-right",
    "split-down",
    "close-tile",
    "hide-session",
  ];
  for (const command of [...commands, "tile-0", "tile-10", {}, null]) listener?.({}, command);
  expect(callback.mock.calls.map(([command]) => command)).toEqual(commands);
  off();
});

test("removal notifications validate IDs and strip event objects", async () => {
  const api = await bridge();
  const removed = vi.fn();
  const off = api.onTerminalAvailability(removed);
  const handler = mock.on.mock.calls.find(([channel]) => channel === "terminal:availability")?.[1];
  for (const ids of [null, 42, [""], ["x".repeat(201)], ["owned", 42]]) handler?.({}, ids, false);
  handler?.({}, ["owned"], false);
  handler?.({}, ["owned"], "invalid");
  handler?.({}, ["owned"], true, true);
  for (const invalid of [-1, 0.5, null, "1"]) handler?.({}, ["owned"], true, true, invalid);
  handler?.({}, ["owned"], false, true, 2);
  handler?.({}, ["owned"], true, false, 2);
  handler?.({}, ["owned"], true, true, 2);
  expect(removed.mock.calls).toEqual([
    ["owned", false],
    ["owned", true, true],
    ["owned", true, true, 2],
  ]);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("terminal:availability", handler);
});

test("view flush acknowledgement runs after callbacks and validates its envelope", async () => {
  await import("../../../src/preload/preload");
  const handler = mock.on.mock.calls.find(([channel]) => channel === "terminal:flush-views")?.[1];
  for (const [ids, token] of [
    [null, 1],
    [[42], 1],
    [["one"], "bad"],
    [["one"], 0],
    [["one"], 1.2],
  ])
    handler?.({}, ids, token);
  handler?.({}, ["one"], 1);
  expect(mock.send).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(mock.send).toHaveBeenCalledExactlyOnceWith("terminal:views-flushed", ["one"], 1);
});

test("confirmation bridge copies only the arm, strips IPC events and never exposes dialog answers", async () => {
  const api = await bridge();
  const receive = vi.fn();
  const off = api.confirmations.subscribe(receive);
  const listener = mock.on.mock.calls[0]?.[1];
  for (const value of [
    undefined,
    {},
    { nonce: 1 },
    { nonce: "n", target: 1 },
    { nonce: "n", target: "t", label: 1 },
  ])
    listener?.({}, value);
  const arm = { nonce: "n", target: "t", label: "Stop" };
  listener?.({}, { ...arm, answer: true });
  listener?.({}, null);
  expect(receive.mock.calls).toEqual([[arm], [null, false]]);
  await api.confirmations.confirm(arm);
  await api.confirmations.cancel();
  expect(mock.invoke).toHaveBeenCalledWith("confirmation:confirm", "n", "t");
  expect(mock.invoke).toHaveBeenCalledWith("confirmation:cancel");
  expect(api.confirmations).not.toHaveProperty("answer");
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("confirmation:armed", listener);
});

test("a trusted dialog opening dismisses the board menu without exposing its answer", async () => {
  const api = await bridge();
  const close = vi.fn();
  const off = api.confirmations.onDialog?.(close);
  const listener = mock.on.mock.calls[0]?.[1];
  listener?.({ sender: "ignored" });
  expect(close).toHaveBeenCalledOnce();
  off?.();
  expect(mock.removeListener).toHaveBeenCalledWith("confirmation:dialog", listener);
});
test.each([false, true])(
  "exposes only the development flag from main's preload arguments (%s)",
  async (development) => {
    vi.spyOn(process, "argv", "get").mockReturnValue(development ? ["--foom-development"] : []);
    expect((await bridge()).isDevelopment).toBe(development);
  },
);

test("sound capabilities send only typed requests and unsubscribe refresh events", async () => {
  const api = await settingsBridge();
  await api.sounds.list();
  const request = { kind: "done", source: "user", file: "bell.wav" } as const;
  await api.sounds.read(request);
  await api.sounds.openFolder();
  await api.sounds.notices();
  expect(mock.invoke.mock.calls).toEqual([
    ["sound:list"],
    ["sound:read", request],
    ["sound:open-folder"],
    ["sound:notices"],
  ]);
  const changed = vi.fn();
  const off = api.sounds.onChange(changed);
  const handler = mock.on.mock.calls.find(([channel]) => channel === "sound:changed")?.[1];
  handler?.({});
  expect(changed).toHaveBeenCalledWith();
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("sound:changed", handler);
});

test("execution transitions validate metadata and unsubscribe without exposing IPC events", async () => {
  const api = await bridge();
  const callback = vi.fn();
  const off = api.onExecution(callback);
  const handler = mock.on.mock.calls[0]?.[1];
  const event = {
    terminalId: "agent",
    launch: 1,
    revision: 2,
    turn: 1,
    from: "working",
    to: "idle",
    phase: "idle",
    source: "hook",
    at: 10,
  };
  handler?.({}, event);
  for (const invalid of [
    null,
    {},
    { ...event, terminalId: "" },
    { ...event, terminalId: "x".repeat(201) },
    { ...event, launch: -1 },
    { ...event, revision: Infinity },
    { ...event, turn: 0.5 },
    { ...event, phase: "fake" },
    { ...event, from: "idle" },
    { ...event, to: "working" },
    { ...event, from: "fake" },
    { ...event, source: "output" },
    { ...event, at: NaN },
  ])
    handler?.({}, invalid);
  expect(callback).toHaveBeenCalledExactlyOnceWith(event);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("agent:execution", handler);
});

test("application menu bridge forwards IDs and strips events from validated session navigation", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue([]);
  await api.appMenu.commands();
  await api.appMenu.shortcuts();
  await api.appMenu.execute("settings");
  expect(mock.invoke).toHaveBeenCalledWith("app-menu:shortcuts");
  await api.appMenu.setView({ available: true, maximized: false, tiles: 1 });
  expect(mock.invoke).toHaveBeenCalledWith("app-menu:execute", "settings");
  const open = vi.fn();
  const session = vi.fn();
  const offOpen = api.appMenu.onOpen(open);
  const offSession = api.appMenu.onSession(session);
  const sheet = vi.fn();
  const offSheet = api.appMenu.onShortcuts(sheet);
  const showing = mock.on.mock.calls.find(([channel]) => channel === "app-menu:shortcuts")?.[1];
  showing?.({}, "ignored payload");
  expect(sheet.mock.calls).toEqual([[]]);
  offSheet();
  expect(mock.removeListener).toHaveBeenCalledWith("app-menu:shortcuts", showing);
  const opening = mock.on.mock.calls.find(([channel]) => channel === "app-menu:open")?.[1];
  const navigate = mock.on.mock.calls.find(([channel]) => channel === "app-menu:session")?.[1];
  opening?.({});
  for (const value of [null, 1, "", "x".repeat(257), "one"]) navigate?.({}, value);
  expect(open.mock.calls).toEqual([[]]);
  expect(session.mock.calls).toEqual([["one"]]);
  navigate?.({}, "child", true);
  navigate?.({}, "normal", "true");
  expect(session.mock.calls).toEqual([["one"], ["child", true]]);
  offOpen();
  offSession();
  expect(mock.removeListener).toHaveBeenCalledWith("app-menu:session", navigate);
});

test("preload accepts menu board commands and rejects unknown values", async () => {
  const api = await bridge();
  const callback = vi.fn();
  const off = api.onBoardCommand(callback);
  const listener = mock.on.mock.calls.find(([name]) => name === "board:command")?.[1];
  for (const command of [
    "new-worktree",
    "add-repository",
    "via-claude",
    "via-codex",
    "via-agy",
    "via-fixturecode",
    "tidy-tiles",
    "action-log",
  ])
    listener?.({}, command);
  listener?.({}, "reload");
  listener?.({}, {});
  listener?.({}, "preset-grid");
  expect(callback).toHaveBeenCalledTimes(8);
  off();
});

test("window capabilities forward IDs and validate view and audio notifications", async () => {
  const api = (await bridge()).windows;
  if (!api?.audio || !api.onSettingsStopping) throw new Error("Missing window capabilities");
  mock.invoke.mockResolvedValue([]);
  await api.sync(["a"]);
  mock.invoke.mockResolvedValueOnce(true);
  await api.select("a");
  await api.popout("a");
  expect(mock.invoke.mock.calls.slice(0, 3)).toEqual([
    ["windows:sync", ["a"]],
    ["windows:select", "a"],
    ["windows:popout", "a"],
  ]);
  const valid = [{ id: "a", window: 2 }];
  mock.invoke.mockResolvedValue(valid);
  await expect(api.snapshot()).resolves.toEqual(valid);
  mock.invoke.mockResolvedValue({});
  await expect(api.snapshot()).resolves.toEqual([]);
  const changed = vi.fn(),
    removed = vi.fn(),
    audio = vi.fn(),
    stopping = vi.fn(),
    refuse = vi.fn();
  const offs = [
    api.onChanged(changed),
    api.onRemoved(removed),
    api.audio.onChanged(audio),
    api.audio.onRefuse(refuse),
    api.onSettingsStopping(stopping),
  ];
  const emit = (channel: string, value?: unknown) =>
    mock.on.mock.calls.find(([name]) => name === channel)?.[1]({}, value);
  emit("windows:changed", valid);
  for (const value of [
    null,
    {},
    Array.from({ length: 8193 }, () => valid[0]),
    [null],
    [{ id: 1, window: 2 }],
    [{ id: "a".repeat(201), window: 2 }],
    [{ id: "a", window: "2" }],
    [{ id: "a", window: 1.5 }],
  ])
    emit("windows:changed", value);
  emit("windows:removed", "a");
  for (const value of [true, "true", {}, false]) emit("windows:settings-stopping", value);
  expect(stopping.mock.calls).toEqual([[true], [false]]);
  for (const value of [null, "", "a".repeat(201)]) emit("windows:removed", value);
  expect(changed.mock.calls).toEqual([[valid]]);
  expect(removed.mock.calls).toEqual([["a"]]);
  for (const state of [
    { enabled: true, focusedId: "a" },
    { enabled: false, focusedId: null },
  ]) {
    emit("windows:audio", state);
    mock.invoke.mockResolvedValue(state);
    await expect(api.audio.state()).resolves.toEqual(state);
  }
  for (const invalid of [
    null,
    {},
    { enabled: "yes", focusedId: null },
    { enabled: true, focusedId: 2 },
    { enabled: true, focusedId: "x".repeat(201) },
  ])
    emit("windows:audio", invalid);
  expect(audio).toHaveBeenCalledTimes(2);
  mock.invoke.mockResolvedValue(null);
  await expect(api.audio.state()).resolves.toEqual({ enabled: false, focusedId: null });
  await api.audio.focus("a");
  await api.audio.refuse();
  emit("windows:refuse");
  expect(refuse).toHaveBeenCalledOnce();
  for (const off of offs) off();
  expect(mock.removeListener).toHaveBeenCalledTimes(5);
});
test("main-generated window arguments scope metadata without exposing paths", async () => {
  const original = process.argv;
  process.argv = [
    ...original,
    "--foom-window-id=window-2",
    "--foom-window-restored=true",
    "--foom-window-number=2",
    "--foom-initial-session=terminal-1",
  ];
  try {
    const api = (await bridge()).windows;
    expect(api?.id).toBe("window-2");
    expect(api?.restored).toBe(true);
    expect(api?.number).toBe(2);
    expect(api?.initialSession).toBe("terminal-1");
  } finally {
    process.argv = original;
  }
});

test("scrim subscriptions replay validated visibility received before the renderer subscribes", async () => {
  const api = await bridge(true);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "confirmation:scrim")?.[1];
  listener?.({}, true);
  listener?.({}, { title: "untrusted" });
  const receive = vi.fn();
  const off = api.confirmations.onScrim?.(receive);
  expect(receive.mock.calls).toEqual([[true]]);
  listener?.({}, false);
  listener?.({}, { title: "untrusted" });
  expect(receive.mock.calls).toEqual([[true], [false]]);
  off?.();
  listener?.({}, true);
  listener?.({}, false);
  expect(receive.mock.calls).toEqual([[true], [false]]);
  api.confirmations.onScrim?.(receive);
  expect(receive).toHaveBeenLastCalledWith(false);
  expect(receive).toHaveBeenCalledTimes(3);
});
test("Foom config calls pass fixed channels and status events are validated", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(config);
  await api.configStatus();
  await api.decideConfig("keep", "f".repeat(64));
  await api.openConfigFolder();
  expect(mock.invoke.mock.calls.slice(-3)).toEqual([
    ["config:status"],
    ["config:decide", "keep", "f".repeat(64)],
    ["config:open-folder"],
  ]);
  const callback = vi.fn();
  const off = api.onConfigChange(callback);
  const listener = mock.on.mock.calls.find(([name]) => name === "config:changed")?.[1];
  if (!listener) throw new Error("Missing listener");
  const rejection = { file: "themes/duplicate", fileId: "a".repeat(64), reason: "$: unsafe-file" };
  const status = { folder: "/c", available: true, pending: null, rejected: [rejection] };
  listener({}, { ...status, rejected: [{ ...rejection, fileId: "invalid" }] });
  for (const value of [status, null, { ...status, folder: 1 }, { ...status, rejected: {} }])
    listener({}, value);
  expect(callback).toHaveBeenCalledExactlyOnceWith(status);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("config:changed", listener);
});

test("forwards action log queries and clearing through dedicated capabilities", async () => {
  const api = await bridge();
  const query = { search: "child", action: "reply", status: "indeterminate", offset: 0 };
  mock.invoke.mockResolvedValue({ entries: [], total: 0 });
  expect(await api.actionLog(query)).toEqual({ entries: [], total: 0 });
  await api.clearActionLog();
  expect(mock.invoke.mock.calls).toEqual([
    ["workspace:action-log", query],
    ["workspace:clear-action-log"],
  ]);
});

test("preview placement strips the event, acknowledges only the requested ID and disposes", async () => {
  const api = await bridge(true);
  mock.invoke.mockResolvedValue(undefined);
  const callback = vi.fn(() => Promise.resolve("landing" as const));
  const off = api.previews?.onPlace?.(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "preview:place")?.[1];
  if (!listener || !off) throw new Error("Missing placement bridge");
  const expiresAt = Date.now() + 5000;
  listener({}, requestId(0), "a".repeat(32), expiresAt);
  await vi.waitFor(() => {
    expect(mock.invoke).toHaveBeenCalledWith(
      "preview:placed",
      requestId(0),
      "a".repeat(32),
      "landing",
    );
  });
  expect(callback).toHaveBeenCalledWith("a".repeat(32), expiresAt);
  callback.mockRejectedValueOnce(new Error("renderer"));
  listener({}, requestId(1), "b".repeat(32), expiresAt);
  await Promise.resolve();
  await Promise.resolve();
  expect(mock.invoke).toHaveBeenCalledTimes(1);
  off();
  listener({}, requestId(2), "c".repeat(32), expiresAt);
  await Promise.resolve();
  expect(callback).toHaveBeenCalledTimes(2);
  const next = vi.fn(() => Promise.resolve("empty" as const));
  api.previews?.onPlace?.(next);
  await vi.waitFor(() => {
    expect(next).toHaveBeenCalledWith("c".repeat(32), expiresAt);
  });
});

test("preview network permission forwards only ID and desired state to main", async () => {
  const api = await bridge();
  await api.previews?.popout("preview");
  expect(mock.invoke).toHaveBeenCalledWith("preview:popout", "preview");
  await api.previews?.network("preview", true);
  expect(mock.invoke).toHaveBeenCalledWith("preview:network", "preview", true);
});

test("preview picker sends only the inventory worktree ID; bounds and close send preview IDs", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue("preview");
  await api.previews?.pick("/checkout");
  const bounds = { x: 1, y: 2, width: 300, height: 200, visible: true };
  await api.previews?.bounds("preview", bounds);
  await api.previews?.copyPath?.("preview");
  expect(mock.invoke).toHaveBeenCalledWith("preview:copy-path", "preview");
  await api.previews?.reload("preview");
  await api.previews?.close("preview");
  expect(mock.invoke.mock.calls).toEqual([
    ["preview:pick", "/checkout"],
    ["preview:bounds", "preview", bounds],
    ["preview:copy-path", "preview"],
    ["preview:reload", "preview"],
    ["preview:close", "preview"],
  ]);
  expect(api.previews).not.toHaveProperty("open");
});

test("preview cover and snapshots expose only validated image pixels and geometry", async () => {
  const api = (await bridge()).previews;
  if (!api) throw new Error("Missing preview API");
  mock.invoke.mockResolvedValue(undefined);
  await api.cover(true);
  expect(mock.invoke).toHaveBeenCalledWith("preview:cover", true);
  await api.cover("decisions");
  expect(mock.invoke).toHaveBeenCalledWith("preview:cover", "decisions");
  const callback = vi.fn();
  const off = api.onSnapshots(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "preview:snapshots")?.[1];
  if (!listener) throw new Error("Missing snapshots listener");
  const entry = {
    id: "a".repeat(32),
    bounds: { x: 0, y: 1, width: 2, height: 3, visible: true },
    image: "data:image/png;base64,AA==",
    version: 1,
  };
  listener({}, [entry]);
  expect(callback).toHaveBeenLastCalledWith([entry]);
  await api.painted(entry.id, 1);
  expect(mock.invoke).toHaveBeenLastCalledWith("preview:painted", entry.id, 1);
  callback.mockClear();
  for (const value of [
    null,
    {},
    Array.from({ length: 257 }, () => entry),
    [null],
    [{ ...entry, id: 1 }],
    [{ ...entry, id: "wrong" }],
    [{ ...entry, bounds: null }],
    ...[undefined, "1", 0, -1, 1.5, NaN].map((version) => [{ ...entry, version }]),
    [{ ...entry, image: 1 }],
    [{ ...entry, image: "https://example.com" }],
    ...["x", "y", "width", "height"].flatMap((key) =>
      ["1", NaN].map((n) => [{ ...entry, bounds: { ...entry.bounds, [key]: n } }]),
    ),
    [{ ...entry, bounds: { ...entry.bounds, visible: "true" } }],
  ])
    listener({}, value);
  expect(callback).not.toHaveBeenCalled();
  listener({}, []);
  expect(callback).toHaveBeenCalledWith([]);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("preview:snapshots", listener);
});

test("preview placement waits for board mount, expires stale requests and bounds the startup queue", async () => {
  const api = await bridge(true);
  mock.invoke.mockResolvedValue(undefined);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "preview:place")?.[1];
  if (!listener) throw new Error("Missing placement listener");
  const expiresAt = Date.now() + 5000;
  listener({}, requestId(3), previewId(), Date.now() - 1);
  listener({}, requestId(4), previewId(), Date.now() + 1);
  // Advance the clock without a real delay or a product/test deadline change.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2);
  for (let i = 0; i < 257; i++) listener({}, requestId(i + 10), previewId(i + 10), expiresAt);
  expect(mock.invoke).not.toHaveBeenCalled();
  const callback = vi.fn(() => Promise.resolve("empty" as const));
  const off = api.previews?.onPlace?.(callback);
  await vi.waitFor(() => {
    expect(callback).toHaveBeenCalledTimes(256);
  });
  expect(callback).toHaveBeenNthCalledWith(1, previewId(10), expiresAt);
  expect(callback).toHaveBeenLastCalledWith(previewId(265), expiresAt);
  const next = vi.fn(() => Promise.resolve("landing" as const));
  api.previews?.onPlace?.(next);
  off?.();
  listener({}, requestId(5), previewId(300), expiresAt);
  await vi.waitFor(() => {
    expect(next).toHaveBeenCalledWith(previewId(300), expiresAt);
  });
  now.mockRestore();
});

test("every main board action crosses the preload", async () => {
  const api = await bridge();
  const callback = vi.fn<(command: string) => void>();
  api.onBoardCommand(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "board:command")?.[1];
  const board = vi.fn<(command: string) => void>();
  const commands = createCommands("linux", true, {
    board,
    zoom: vi.fn(),
    // The main-owned Manual action selects its preview before revealing the board.
    native: (id) => {
      if (id === "manual") board("manual");
    },
  });
  for (const command of commands) await command.run();
  const emitted = board.mock.calls.map(([command]) => command);
  expect(new Set(emitted)).toEqual(new Set(BOARD_ACTIONS));
  for (const command of emitted) listener?.({}, command);
  expect(callback.mock.calls.map(([command]) => command)).toEqual(emitted);
  for (const invalid of [
    "via-",
    "via-UPPER",
    "via-a".padEnd(46, "a"),
    "via-a\n",
    "unknown",
    null,
    {},
    1,
  ])
    listener?.({}, invalid);
  expect(callback).toHaveBeenCalledTimes(emitted.length);
});

test("validates bounded application and Electron versions", async () => {
  const api = await bridge();
  for (const value of [
    null,
    {},
    { app: 1 },
    { app: "1" },
    { app: "1", electron: 4 },
    { app: "<script>", electron: "44" },
    { app: "1", electron: "x" },
    { app: "1".repeat(129), electron: "44" },
  ]) {
    mock.invoke.mockResolvedValue(value);
    await expect(api.appMenu.version()).rejects.toThrow("Invalid application version");
  }
  mock.invoke.mockResolvedValue({ app: "0.1.0-nightly.20261021+abc1234", electron: "44.4.5" });
  await expect(api.appMenu.version()).resolves.toEqual({
    app: "0.1.0-nightly.20261021+abc1234",
    electron: "44.4.5",
  });
});

test("readiness only publishes fixed categories and bounded DNS hostnames", async () => {
  const api = await bridge();
  const valid = {
    git: "ready",
    platform: "linux",
    forges: [{ host: "github.com", status: "not-signed-in" }],
  };
  mock.invoke.mockResolvedValue(valid);
  await expect(api.checkReadiness()).resolves.toEqual(valid);
  expect(mock.invoke).toHaveBeenCalledWith("setup:readiness");
  for (const value of [
    null,
    { ...valid, git: "private output" },
    { ...valid, git: ["ready"] },
    { ...valid, platform: ["linux"] },
    { ...valid, forges: [{ host: "github.com", status: ["ready"] }] },
    { ...valid, platform: "freebsd" },
    { ...valid, extra: "secret" },
    { ...valid, forges: [{ host: "bad host", status: "ready" }] },
    { ...valid, forges: [{ host: "github.com", status: "private" }] },
    { ...valid, forges: [{ host: "github.com", status: "ready", stderr: "secret" }] },
    { ...valid, forges: Array(1001).fill({ host: "github.com", status: "ready" }) },
  ]) {
    mock.invoke.mockResolvedValue(value);
    await expect(api.checkReadiness()).rejects.toThrow("Invalid readiness response");
  }
});

test("legal bridge validates fixed IDs, bounded text, notifications and disposal", async () => {
  const api = await bridge();
  for (const id of [null, {}, "../../LICENSE", "github"]) {
    await expect(Reflect.apply(api.appMenu.legal, undefined, [id])).rejects.toThrow(
      "Invalid legal document",
    );
  }
  expect(mock.invoke).not.toHaveBeenCalled();
  for (const value of [null, {}, 1, "", "x".repeat(1_048_577)]) {
    mock.invoke.mockResolvedValue(value);
    await expect(api.appMenu.legal("notices")).rejects.toThrow("Invalid bundled legal text");
  }
  mock.invoke.mockResolvedValue("<script>inert legal text</script>");
  await expect(api.appMenu.legal("licenses")).resolves.toBe("<script>inert legal text</script>");
  expect(mock.invoke).toHaveBeenLastCalledWith("app-menu:legal", "licenses");
  const callback = vi.fn();
  const off = api.appMenu.onLegal(callback);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "app-menu:legal")?.[1];
  for (const id of [null, {}, "../../LICENSE", "licenses", "notices"]) listener?.({}, id);
  expect(callback.mock.calls).toEqual([["licenses"], ["notices"]]);
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("app-menu:legal", listener);
});

test("update status validates and projects fixed local facts", async () => {
  const api = await bridge();
  const changed = vi.fn<(state: SetupState) => void>();
  api.onSetupChange(changed);
  const listener = mock.on.mock.calls.find(([name]) => name === "setup:changed")?.[1];
  for (const updates of [
    { status: "downloaded", runningAgents: 2, readyNotice: true, remote: "release notes" },
    { status: "idle", runningAgents: 0 },
    { status: "idle", runningAgents: 0, installedVersion: "0.2.0-nightly.20261201+abcdef0" },
  ])
    listener?.({}, { settings: setup.settings, worktreeRoot: "/fixture", updates });
  for (const updates of [
    { status: "remote message", runningAgents: 0 },
    { status: "downloaded", runningAgents: -1 },
    { status: "idle", runningAgents: 0.5 },
    { status: "idle", runningAgents: 0, installedVersion: "https://example.com/" },
    { status: "idle", runningAgents: 0, installedVersion: "0.2.0\n" },
    { status: "downloaded", runningAgents: 0, readyNotice: "true" },
    null,
    { status: "error", runningAgents: "3" },
  ])
    listener?.({}, { settings: setup.settings, worktreeRoot: "/fixture", updates });
  expect(changed).toHaveBeenCalledTimes(3);
  expect(changed.mock.calls[0]?.[0].updates).toEqual({
    status: "downloaded",
    runningAgents: 2,
    readyNotice: true,
  });
  await api.dismissUpdateNotice("ready");
  expect(mock.invoke).toHaveBeenCalledWith("setup:dismiss-update-notice", "ready");
});

test("update restart requires transient user activation", async ({ onTestFinished }) => {
  const api = await bridge();
  vi.stubGlobal("navigator", { userActivation: { isActive: false } });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await api.restartToUpdate();
  expect(mock.invoke).not.toHaveBeenCalled();
  vi.stubGlobal("navigator", { userActivation: { isActive: true } });
  await api.restartToUpdate();
  expect(mock.invoke).toHaveBeenCalledWith("setup:restart-update");
});

test("initial and saved setup responses validate update facts too", async () => {
  const api = await settingsBridge();
  mock.invoke.mockResolvedValue({
    settings: setup.settings,
    worktreeRoot: "/fixture",
    updates: { status: "secret", runningAgents: 2 },
  });
  await expect(api.setupState()).rejects.toThrow("Invalid setup response");
  await expect(api.saveSetup({ checkForUpdates: false })).rejects.toThrow("Invalid setup response");
});

const invokeReply: Record<string, (api: DesktopApi) => Promise<unknown>> = {
  "workspace:snapshot": (api) => api.workspace(),
  "workspace:add-repository": (api) => api.addRepository(),
  "workspace:worktrees": (api) => api.worktrees("/repo"),
  "workspace:branches": (api) => api.branches("/repo"),
  "workspace:create-worktree": (api) => api.createWorktree("/repo", "feature"),
  "workspace:sidebar": (api) => api.sidebarInventory(),
  "workspace:start": (api) =>
    api.startWorktree({ repository: "/repo", branch: "feature", run: "codex" }),
  "workspace:remove": (api) => api.removeWorktree("one"),
  "workspace:panel-facts": (api) => api.panelFacts("/repo", "/worktrees/feature"),
  "workspace:action-log": (api) => api.actionLog({ search: "", action: "", status: "", offset: 0 }),
  "agents:scan": (api) => api.scanAgents(false),
  "agents:setup": (api) => api.changeAgentSetup("codex", "update"),
  "agents:agy-plugin": (api) => api.changeAgyPlugin("update"),
  "agents:launch": (api) =>
    api.launchAgent({
      agent: "codex",
      repository: "/repo",
      worktree: "/worktrees/feature",
      cols: 80,
      rows: 24,
    }),
  "setup:state": (api) => api.setupState(),
  "setup:save": (api) => api.saveSetup({}),
  "setup:terminal-fonts": (api) => api.listTerminalFonts(),
  "theme:list": (api) => api.listThemes(),
  "config:status": (api) => api.configStatus(),
  "config:decide": (api) => api.decideConfig("keep", "digest"),
  "environment:state": (api) => api.environmentState(),
  "environment:save": (api) =>
    api.saveEnvironment({
      scope: "all",
      previous: null,
      name: "NO_PROXY",
      value: "localhost",
      secret: false,
    }),
  "environment:remove": (api) => api.removeEnvironment("all", "NO_PROXY"),
  "environment:import": (api) => api.importEnvironment(["HTTPS_PROXY"]),
  "environment:read-shell": (api) => api.readShellEnvironment(),
  "setup:scan-code": (api) => api.scanCode("scan", "/code", vi.fn()),
  "setup:code-suggestions": (api) => api.codeSuggestions(),
  "setup:apply-repositories": (api) => api.applyRepositories(["/repo"]),
  "setup:edit-repositories": (api) => api.editRepositories(["/repo"], false),
  "sound:list": (api) => api.sounds.list(),
  "sound:read": (api) => api.sounds.read({ kind: "done", source: "builtin", file: "bell.ogg" }),
  "sound:notices": (api) => api.sounds.notices(),
  "app-menu:list": (api) => api.appMenu.commands(),
  "app-menu:shortcuts": (api) => api.appMenu.shortcuts(),
  "windows:sync": async (api) => api.windows?.sync(["one"]),
  "windows:select": async (api) => api.windows?.select("one"),
  "preview:pick": async (api) => api.previews?.pick("/worktrees/feature"),
  "preview:describe": async (api) => api.previews?.describe?.("a".repeat(32)),
};

test.each(Object.entries(invokeReply))(
  "%s checks every nested reply field before resolving",
  async (channel, call) => {
    const api = await (channel.startsWith("environment:") ||
    channel === "setup:edit-repositories" ||
    channel === "setup:terminal-fonts" ||
    channel === "theme:list" ||
    channel === "sound:notices"
      ? settingsBridge()
      : bridge());
    const valid = replies[channel];
    mock.invoke.mockResolvedValue(valid);
    await expect(call(api)).resolves.toEqual(valid);
    for (const bad of malformedValues(valid)) {
      mock.invoke.mockResolvedValue(bad.value);
      await expect(call(api), bad.path).rejects.toThrow(/Invalid/);
    }
    mock.invoke.mockResolvedValue(undefined);
    await expect(call(api)).rejects.toThrow(/Invalid/);
    mock.invoke.mockRejectedValue(new Error("Main rejected"));
    await expect(call(api)).rejects.toThrow("Main rejected");
  },
);

test("setup, config and terminal events apply the same complete nested contracts", async () => {
  const api = await bridge();
  for (const [channel, subscribe, valid] of [
    ["setup:changed", (cb: (value: unknown) => void) => api.onSetupChange(cb), setup],
    ["config:changed", (cb: (value: unknown) => void) => api.onConfigChange(cb), config],
    ["terminal:state", (cb: (value: unknown) => void) => api.onState(cb), state],
  ] as const) {
    const callback = vi.fn();
    const off = subscribe(callback);
    const listener = mock.on.mock.calls.find(([name]) => name === channel)?.[1];
    if (!listener) throw Error("Missing event");
    listener({}, valid);
    expect(callback).toHaveBeenCalledExactlyOnceWith(valid);
    callback.mockClear();
    for (const bad of malformedValues(valid)) listener({}, bad.value);
    expect(callback).not.toHaveBeenCalled();
    off();
  }
});

test("placement rejects malformed envelopes before buffering or calling the board", async () => {
  const api = await bridge(true);
  const listener = mock.on.mock.calls.find(([name]) => name === "preview:place")?.[1];
  if (!listener) throw Error("Missing placement listener");
  const valid = [requestId(), previewId(), Date.now() + 5000];
  const invalid = [
    ...[null, {}, "", "request", 1].map((request) => [request, valid[1], valid[2]]),
    ...[null, {}, "", "z".repeat(32), 1].map((id) => [valid[0], id, valid[2]]),
    ...[null, {}, "1", NaN, Infinity, -Infinity, -1, 1.5, Date.now() - 1].map((expiry) => [
      valid[0],
      valid[1],
      expiry,
    ]),
  ];
  for (const envelope of invalid) listener({}, ...envelope);
  const callback = vi.fn(() => Promise.resolve("landing" as const));
  api.previews?.onPlace?.(callback);
  for (const envelope of invalid) listener({}, ...envelope);
  await Promise.resolve();
  expect(callback).not.toHaveBeenCalled();
  expect(mock.invoke).not.toHaveBeenCalled();
  listener({}, ...valid);
  await vi.waitFor(() => {
    expect(callback).toHaveBeenCalledOnce();
  });
});

test("scan progress rejects nonfinite, fractional and negative counts", async () => {
  const api = await bridge();
  const progress = vi.fn();
  const pending = api.scanCode("scan", "/code", progress);
  const listener = mock.on.mock.calls.find(([name]) => name === "setup:scan-progress")?.[1];
  for (const key of ["folders", "repositories"])
    for (const value of [NaN, Infinity, -Infinity, -1, 1.5])
      listener?.({}, "scan", { folders: 1, repositories: 1, [key]: value });
  listener?.({}, "scan", { folders: 0, repositories: 0 });
  await pending;
  expect(progress).toHaveBeenCalledExactlyOnceWith({ folders: 0, repositories: 0 });
});

test("missing required settings and config fields reject both reads and notifications", async () => {
  const api = await bridge();
  const changed = vi.fn();
  const configured = vi.fn();
  api.onSetupChange(changed);
  api.onConfigChange(configured);
  const setupEvent = mock.on.mock.calls.find(([name]) => name === "setup:changed")?.[1];
  const configEvent = mock.on.mock.calls.find(([name]) => name === "config:changed")?.[1];
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    const settings = Object.fromEntries(
      Object.entries(setup.settings).filter(([name]) => name !== key),
    );
    const value = { ...setup, settings };
    mock.invoke.mockResolvedValue(value);
    await expect(api.setupState(), key).rejects.toThrow("Invalid setup response");
    await expect(api.saveSetup({}), key).rejects.toThrow("Invalid setup response");
    setupEvent?.({}, value);
  }
  for (const key of ["folder", "available", "pending", "rejected"]) {
    const value = Object.fromEntries(Object.entries(config).filter(([name]) => name !== key));
    mock.invoke.mockResolvedValue(value);
    await expect(api.configStatus(), key).rejects.toThrow(/Invalid/);
    await expect(api.decideConfig("keep", "digest"), key).rejects.toThrow(/Invalid/);
    configEvent?.({}, value);
  }
  expect(changed).not.toHaveBeenCalled();
  expect(configured).not.toHaveBeenCalled();
});

test("unknown enums and out-of-range settings never enter setup state", async () => {
  const api = await bridge();
  for (const patch of [
    { worktreeLocation: "unknown" },
    { panelColor: "unknown" },
    { interfaceTheme: "unknown" },
    { terminalTheme: "unknown" },
    { terminalCursorStyle: "beam" },
    { terminalCursorBlink: "false" },
    ...[0, 17, 1.5].map((concurrentChildren) => ({ concurrentChildren })),
    ...[0, 11, 1.5].map((reviewRounds) => ({ reviewRounds })),
    ...[0, 366, 1.5].map((recentRepositoryDays) => ({ recentRepositoryDays })),
    ...[-1, 1441, 1.5].map((unreadChildMinutes) => ({ unreadChildMinutes })),
    ...[9, 33, 14.5].map((terminalFontSize) => ({ terminalFontSize })),
    ...[0, 85, 151, 301].map((interfaceScale) => ({ interfaceScale })),
    ...[-0.1, 1.1].map((volume) => ({ sound: { ...setup.settings.sound, volume } })),
    {
      sound: {
        ...setup.settings.sound,
        choices: { ...setup.settings.sound.choices, done: { source: "remote", file: "bell.wav" } },
      },
    },
  ]) {
    mock.invoke.mockResolvedValue({ ...setup, settings: { ...setup.settings, ...patch } });
    await expect(api.setupState()).rejects.toThrow("Invalid setup response");
  }
  mock.invoke.mockResolvedValue({ settings: DEFAULT_SETTINGS, worktreeRoot: "/worktrees" });
  await expect(api.setupState()).resolves.toEqual({
    settings: DEFAULT_SETTINGS,
    worktreeRoot: "/worktrees",
  });
  for (const choice of [
    "user:custom",
    `user:${"a".repeat(99)}𐐀`,
    "eclipse-light",
    "follow",
  ] as const) {
    mock.invoke.mockResolvedValue({
      ...setup,
      settings: { ...setup.settings, interfaceTheme: choice, terminalTheme: "user:custom" },
    });
    await expect(api.setupState()).resolves.toBeDefined();
  }
});

test("setup state rejects fractional bevel widths and projects whole pixels", async () => {
  const api = await bridge();
  for (const bevel of [0, 1, 2]) {
    const settings = { ...setup.settings, interfaceTheme: { ...theme, shape: { bevel } } };
    mock.invoke.mockResolvedValue({ ...setup, settings });
    await expect(api.setupState()).resolves.toMatchObject({ settings });
  }
  mock.invoke.mockResolvedValue({
    ...setup,
    settings: { ...setup.settings, interfaceTheme: { ...theme, shape: { bevel: 1.5 } } },
  });
  await expect(api.setupState()).rejects.toThrow("Invalid setup response");
});

test("nullable replies and alternate union branches remain valid", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(null);
  await expect(api.addRepository()).resolves.toBeNull();
  await expect(
    api.startWorktree({ repository: "/repo", branch: "feature", run: "codex" }),
  ).resolves.toBeNull();
  await expect(
    api.launchAgent({
      repository: "/repo",
      worktree: "/worktree",
      agent: "codex",
      cols: 80,
      rows: 24,
    }),
  ).resolves.toBeNull();
  await expect(api.previews?.pick("/worktree")).resolves.toBeNull();
  await expect(api.scanCode("scan", null, vi.fn())).resolves.toBeNull();
  mock.invoke.mockResolvedValue({ error: "Unavailable" });
  await expect(
    api.sounds.read({ kind: "done", source: "user", file: "bell.wav" }),
  ).resolves.toEqual({ error: "Unavailable" });
  const snapshot = {
    ...workspace,
    terminals: workspace.terminals.map((terminal) => ({
      ...terminal,
      state: null,
      orchestration: { role: "child", parentId: "parent", takenOver: false },
      handoff: {
        ...terminal.handoff,
        seq: 1,
        status: "done",
        summary: "Done",
        links: [],
        timestamp: "now",
        review: { verdict: "clean" },
      },
    })),
  };
  mock.invoke.mockResolvedValue(snapshot);
  await expect(api.workspace()).resolves.toEqual(snapshot);
});

test("rejects sparse arrays and malformed optional event flags", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(new Array(1));

  await expect(api.tail("one", 1)).rejects.toThrow(/Invalid/);
  const changed = vi.fn();
  api.onTerminalAvailability(changed);
  api.appMenu.onSession(changed);
  api.confirmations.subscribe(changed);
  for (const [channel, args] of [
    ["terminal:availability", [["one"], true, "true"]],
    ["app-menu:session", ["one", "true"]],
    ["confirmation:armed", [null, "true"]],
  ] as const)
    mock.on.mock.calls.find(([name]) => name === channel)?.[1]({}, ...args);
  expect(changed).not.toHaveBeenCalled();
});

test("bounded sound bytes and window IDs reject malformed data", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({ bytes: new Uint8Array(8 * 1024 * 1024 + 1) });
  await expect(
    api.sounds.read({ kind: "working", source: "user", file: "loop.ogg" }),
  ).rejects.toThrow(/Invalid/);
  const changed = vi.fn();
  api.windows?.onChanged(changed);
  api.windows?.audio?.onChanged(changed);
  const views = mock.on.mock.calls.find(([name]) => name === "windows:changed")?.[1];
  const audio = mock.on.mock.calls.find(([name]) => name === "windows:audio")?.[1];
  views?.({}, [{ id: "", window: 1 }]);
  views?.({}, [{ id: "one", window: -1 }]);
  views?.({}, new Array(1));
  audio?.({}, { enabled: true, focusedId: "" });
  expect(changed).not.toHaveBeenCalled();
});

test("a secret row carrying plaintext cannot cross the environment response boundary", async () => {
  const api = await settingsBridge();
  const value = {
    ...environment,
    lists: {
      ...environment.lists,
      all: [{ name: "HTTPS_PROXY", secret: true, value: "must stay in main" }],
    },
  };
  mock.invoke.mockResolvedValue(value);
  await expect(api.environmentState()).rejects.toThrow(/Invalid/);
});

test("sound replies cannot claim both the byte and error branches", async () => {
  const api = await bridge();
  for (const value of [
    { bytes: new Uint8Array([1]), error: "Unavailable" },
    { bytes: 42, error: "Unavailable" },
    { bytes: undefined, error: "Unavailable" },
    { bytes: new Uint8Array([1]), error: 42 },
    { error: 42 },
  ]) {
    mock.invoke.mockResolvedValue(value);
    await expect(
      api.sounds.read({ kind: "done", source: "user", file: "bell.wav" }),
    ).rejects.toThrow(/Invalid/);
  }
});

test.each(Object.entries(invokeReply))(
  "%s reconstructs validated replies without undeclared nested data",
  async (channel, call) => {
    const api = await (channel.startsWith("environment:") ||
    channel === "setup:edit-repositories" ||
    channel === "setup:terminal-fonts" ||
    channel === "theme:list" ||
    channel === "sound:notices"
      ? settingsBridge()
      : bridge());
    const dictionaries = new Set([
      "$.settings.agentHooks",
      "$.settings.forges",
      "$.settings.forgeHosts",
      "$.settings.githubTransports",
      "$.settings.gitlabTransports",
      "$.settings.agents",
      "$.settings.agentArguments",
      "$.settings.agentBypassAcknowledged",
      "$.lists",
    ]);
    const valid = replies[channel];
    const injected = withUndeclaredFields(valid, dictionaries);
    mock.invoke.mockResolvedValue(injected);
    const published = await call(api);
    expect(published).toStrictEqual(valid);
    if (valid !== null && typeof valid === "object") expect(published).not.toBe(injected);
  },
);

test("reconstructs the error branch of a sound reply", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({ error: "Unavailable", unexpected: {}, ["__proto__"]: {} });
  await expect(
    api.sounds.read({ kind: "done", source: "user", file: "bell.wav" }),
  ).resolves.toStrictEqual({ error: "Unavailable" });
});

test("checks review scope bytes and characters in workspace snapshots", async () => {
  const api = await bridge();
  const terminal = workspace.terminals[0];
  if (!terminal?.review) throw new Error("Missing fixture review");
  const reply = (focus: unknown) =>
    mock.invoke.mockResolvedValue({
      ...workspace,
      terminals: [{ ...terminal, review: { ...terminal.review, focus } }],
    });
  reply("é".repeat(2048));
  expect((await api.workspace()).terminals[0]?.review?.focus).toBe("é".repeat(2048));
  for (const focus of [null, 1, "", "é".repeat(2049), "bad\0", "bad\u202e", " -flag"]) {
    reply(focus);
    await expect(api.workspace()).rejects.toThrow();
  }
});

test("validates requested child selections in session replies", async () => {
  const api = await bridge();
  const terminal = workspace.terminals[0];
  if (!terminal) throw new Error("Missing fixture terminal");
  const selection = { model: "fixture/model", effort: "high" };
  mock.invoke.mockResolvedValue({ ...workspace, terminals: [{ ...terminal, selection }] });
  expect((await api.workspace()).terminals[0]?.selection).toEqual(selection);
  mock.invoke.mockResolvedValue({
    ...workspace,
    terminals: [{ ...terminal, selection: { model: "-bad" } }],
  });
  await expect(api.workspace()).rejects.toThrow();
});

test("terminal selection copy exposes a write-only ID-scoped bridge", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(undefined);
  await api.copyTerminalSelection("one", "selected");
  expect(mock.invoke).toHaveBeenCalledExactlyOnceWith("terminal:copy-selection", "one", "selected");
});

test("Settings alone exposes the explicit recipe selection copy capability", async () => {
  const board = await bridge();
  expect(board).not.toHaveProperty("copyRecipeSelection");
  vi.resetModules();
  const settings = await settingsBridge();
  expect(settings).not.toHaveProperty("appMenu");
  mock.invoke.mockResolvedValue(undefined);
  expect(settings.copyRecipeSelection).toBeTypeOf("function");
  await settings.copyRecipeSelection?.("recipe", "selected");
  expect(mock.invoke).toHaveBeenCalledExactlyOnceWith(
    "terminal:copy-recipe-selection",
    "recipe",
    "selected",
  );
});

test("retired colorMode is not exposed in validated setup replies", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({
    settings: { ...DEFAULT_SETTINGS, colorMode: "dark" },
    worktreeRoot: "/worktrees",
  });
  expect((await api.setupState()).settings).not.toHaveProperty("colorMode");
});

test.each([{ kind: "local" }, { kind: "remote", host: "fixture-alias" }])(
  "projects actual placement across the sandbox bridge: %j",
  async (placement) => {
    const api = await bridge();
    const row = workspace.terminals[0];
    if (!row) throw new Error("Missing fixture row");
    const value = {
      ...workspace,
      terminals: [{ ...row, placement, remoteCleanup: "unreachable" }],
    };
    mock.invoke.mockResolvedValue(value);
    await expect(api.workspace()).resolves.toEqual(value);
    for (const bad of ["-oBad", "host\nprivate", "a".repeat(254), 1]) {
      mock.invoke.mockResolvedValue({
        ...workspace,
        terminals: [{ ...row, placement: { kind: "remote", host: bad } }],
      });
      await expect(api.workspace()).rejects.toThrow("Invalid");
    }
  },
);

test("sidebar repository unavailability is validated and preserved", async () => {
  const api = await bridge();
  const repository = { path: "/missing", name: "Missing", unavailable: true, worktrees: [] };
  mock.invoke.mockResolvedValue({ repositories: [repository], shell: "bash" });
  await expect(api.sidebarInventory()).resolves.toMatchObject({ repositories: [repository] });
  mock.invoke.mockResolvedValue({
    repositories: [{ ...repository, unavailable: "Git output" }],
    shell: "bash",
  });
  await expect(api.sidebarInventory()).rejects.toThrow();
});

const hostRegistrationId = "00000000-0000-4000-8000-000000000001";

test("only the setup-agent reply admits a validated, fixed refusal reason", async () => {
  const api = await settingsBridge();
  const request = {
    action: "setup-agent" as const,
    host: "worker",
    registrationId: hostRegistrationId,
    codeFolder: "/code",
    agent: "claude",
    repositories: ["/repo"],
  };
  const state = { hosts: [], locations: [], viewRevision: 3 };
  for (const setupAgentFailure of ["host-key-changed", "agent-launch-too-large"]) {
    mock.invoke.mockResolvedValue({ ...state, setupAgentFailure, error: "private launch output" });
    await expect(api.hosts(request)).resolves.toEqual({ ...state, setupAgentFailure });
    await expect(api.hosts({ action: "list" })).resolves.toEqual(state);
  }
  mock.invoke.mockResolvedValue({
    ...state,
    viewRevision: -1,
    setupAgentFailure: "host-key-changed",
  });
  await expect(api.hosts(request)).rejects.toThrow("Invalid setup:hosts response");
  for (const setupAgentFailure of [
    "host-key-changed:/private/path",
    "unknown",
    "constructor",
    { code: "host-key-changed" },
    null,
    1,
  ]) {
    mock.invoke.mockResolvedValue({ ...state, setupAgentFailure });
    await expect(api.hosts(request)).rejects.toThrow("Invalid setup:hosts response");
  }
});

test("host bridge validates every nested fact and strips undeclared host data", async () => {
  const api = await settingsBridge();
  const facts = {
    codeFolder: "/home/worker/foom",
    version: "0.1.0-nightly.20261028+abcdef0",
    sessions: 2,
    cores: 8,
    load: [1, 2, 3],
    memoryTotal: 8000,
    memoryAvailable: 4000,
    agents: [{ id: "claude", state: "ready", signIn: "signed-in" }],
    requirements: {
      distro: "darwin",
      libc: "supported",
      packageManager: "brew",
      mac: { commandLineTools: true, staysAwake: false, protectedFolder: true },
    },
    tools: [{ id: "gh", state: "ready", signIn: "signed-out" }],
  };
  const result = { ok: true, facts, checkout: { path: "/home/worker/foom/repo", state: "clean" } };
  const value = {
    viewRevision: 3,
    hosts: [
      {
        host: "worker",
        registrationId: hostRegistrationId,
        nickname: "Build/gpu 👩🏽‍💻",
        codeFolder: facts.codeFolder,
        setupAgent: { id: "setup-id", name: "Codex" },
        result,
        foreignWorktrees: 3,
      },
    ],
    remoteHostsAvailable: false,
    gitOrigins: [{ repository: "/local/repo", host: "forge.test.", protocol: "https", port: 443 }],
    locations: [{ host: "worker", repository: "/local/repo", result }],
    result: { ok: false, reason: "clone-failed" },
  };
  mock.invoke.mockResolvedValue(withUndeclaredFields(value));
  await expect(api.hosts({ action: "list" })).resolves.toEqual(value);
  expect(mock.invoke).toHaveBeenCalledWith("setup:hosts", { action: "list" });
  for (const bad of [
    {},
    { ...value, hosts: value.hosts.map((host) => ({ ...host, registrationId: undefined })) },
    { ...value, hosts: value.hosts.map((host) => ({ ...host, registrationId: "worker" })) },
    ...[-1, 0.5, "3"].map((viewRevision) => ({ ...value, viewRevision })),
    { ...value, result: { ok: false, reason: "secret" } },
    { ...value, remoteHostsAvailable: "false" },
    ...["", "x".repeat(201)].map((id) => ({
      ...value,
      hosts: [
        {
          host: "worker",
          registrationId: hostRegistrationId,
          codeFolder: facts.codeFolder,
          setupAgent: { id, name: "Codex" },
        },
      ],
    })),

    {
      ...value,
      gitOrigins: [{ repository: "/local/repo", host: "forge.test", protocol: "git", port: 22 }],
    },
    {
      ...value,
      gitOrigins: [
        { repository: "/local/repo", host: "git@forge.test", protocol: "ssh", port: 22 },
      ],
    },
    ...["a\u202eb", "a\u200db", "🦖  build", "👩🏽‍💻".repeat(41), `a${"\u0301".repeat(1024)}`].map(
      (nickname) => ({
        ...value,
        hosts: [
          {
            host: "worker",
            registrationId: hostRegistrationId,
            codeFolder: facts.codeFolder,
            nickname,
          },
        ],
      }),
    ),
    {
      ...value,
      hosts: [
        {
          host: "worker",
          registrationId: hostRegistrationId,
          codeFolder: facts.codeFolder,
          result: { ok: true, facts: { ...facts, cores: NaN } },
        },
      ],
    },
    {
      ...value,
      locations: [
        {
          host: "worker",
          repository: "/repo",
          result: { ok: true, facts: { ...facts, agents: [{ id: "claude", state: "unknown" }] } },
        },
      ],
    },
  ]) {
    mock.invoke.mockResolvedValue(bad);
    await expect(api.hosts({ action: "list" })).rejects.toThrow();
  }
});

test("restart, config launch and pasted resume project bounded terminal IDs", async () => {
  const api = await bridge();
  const resume = {
    kind: "resume-id",
    checkout: { repository: "/repo", worktree: "/repo" },
    agent: "claude",
    id: "external",
  } as const;
  for (const command of [
    { kind: "restart", id: "old" },
    { kind: "config-launch", run: "shell" },
    resume,
  ] as const) {
    mock.invoke.mockResolvedValue({ terminalId: "created", extra: "private" });
    await expect(api.sidebarCommand(command)).resolves.toEqual({ terminalId: "created" });
    mock.invoke.mockResolvedValue({ terminalId: "" });
    await expect(api.sidebarCommand(command)).rejects.toThrow(
      "Invalid workspace:sidebar-command response",
    );
  }
  mock.invoke.mockResolvedValue(undefined);
  await expect(api.sidebarCommand(resume)).resolves.toBeUndefined();
});

test("home-shell returns only its validated request-specific terminal ID", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({ terminalId: "home-one", extra: "private" });
  await expect(api.sidebarCommand({ kind: "home-shell" })).resolves.toEqual({
    terminalId: "home-one",
  });
  for (const value of [
    undefined,
    null,
    {},
    { terminalId: "" },
    { terminalId: 1 },
    { terminalId: "x".repeat(201) },
  ]) {
    mock.invoke.mockResolvedValue(value);
    await expect(api.sidebarCommand({ kind: "home-shell" })).rejects.toThrow(
      "Invalid workspace:sidebar-command response",
    );
  }
  mock.invoke.mockResolvedValue({ terminalId: "private" });
  await expect(api.sidebarCommand({ kind: "stop", id: "one" })).resolves.toBeUndefined();
});

test("paste bridge validates closed result kinds and projects only insertion text", async () => {
  const api = await bridge();
  for (const value of [
    { kind: "text", text: "label" },
    { kind: "unsupported" },
    { kind: "empty" },
    { kind: "failed" },
    { kind: "cancelled" },
  ]) {
    mock.invoke.mockResolvedValue({ ...value, bytes: "private" });
    await expect(api.pasteTerminal("one")).resolves.toEqual(value);
  }
  expect(mock.invoke).toHaveBeenCalledWith("terminal:paste", "one");
  for (const value of [null, [], {}, "text", { kind: "text", text: 1 }, { kind: "other" }]) {
    mock.invoke.mockResolvedValue(value);
    await expect(api.pasteTerminal("one")).rejects.toThrow("Invalid paste reply");
  }
});

test("window moves validate and project tokens, destinations and placement events", async () => {
  const moveRequest = requestId();
  const movePreviewId = previewId();
  const api = (await bridge()).windows?.moves;
  if (!api) throw new Error("Missing moves");
  mock.invoke.mockResolvedValue([
    { id: 2, label: "Lovelace", repositories: ["foom"], secret: "discard" },
  ]);
  await expect(api.list()).resolves.toEqual([{ id: 2, label: "Lovelace", repositories: ["foom"] }]);
  mock.invoke.mockResolvedValue([{ id: 2, label: "Lovelace", repositories: [12] }]);
  await expect(api.list()).rejects.toThrow();
  await api.reportRepositories(["repo"]);
  expect(mock.invoke).toHaveBeenCalledWith("windows:tile-repositories", ["repo"]);
  mock.invoke.mockResolvedValue([{ id: NaN, label: "bad" }]);
  await expect(api.list()).rejects.toThrow();
  mock.invoke.mockResolvedValue(moveRequest);
  await expect(api.beginDrag({ kind: "terminal", id: "one" }, moveRequest)).resolves.toBe(
    moveRequest,
  );
  mock.invoke.mockResolvedValue("forged");
  await expect(api.beginDrag({ kind: "terminal", id: "one" }, moveRequest)).rejects.toThrow();
  await api.endDrag(moveRequest);
  await api.drop(moveRequest, { tile: "tile", zone: "up" });
  await api.move({ kind: "preview", id: movePreviewId }, 2);
  await api.ready(moveRequest, true);
  expect(mock.invoke).toHaveBeenCalledWith("windows:end-drag", moveRequest);
  expect(mock.invoke).toHaveBeenCalledWith("windows:drop", moveRequest, {
    tile: "tile",
    zone: "up",
  });
  expect(mock.invoke).toHaveBeenCalledWith(
    "windows:move",
    { kind: "preview", id: movePreviewId },
    2,
  );
  expect(mock.invoke).toHaveBeenCalledWith("windows:move-ready", moveRequest, true);
  const drag = vi.fn(),
    prepare = vi.fn(),
    finish = vi.fn();
  const ended = vi.fn();
  const off = [
    api.onDrag(drag),
    api.onDragEnded(ended),
    api.onPrepare(prepare),
    api.onFinish(finish),
  ];
  const emit = (name: string, ...values: unknown[]) =>
    mock.on.mock.calls.find(([channel]) => channel === name)?.[1]({}, ...values);
  emit("windows:drag", moveRequest);
  emit("windows:drag", null);
  emit("windows:drag-ended", moveRequest);
  emit("windows:prepare-move", moveRequest, null);
  emit("windows:prepare-move", moveRequest, { tile: "t", zone: "right", secret: true });
  emit("windows:finish-move", moveRequest, null);
  emit("windows:finish-move", moveRequest, { kind: "preview", id: movePreviewId, secret: true });
  for (const bad of [undefined, {}, "forged", "", 1]) {
    emit("windows:drag", bad);
    emit("windows:drag-ended", bad);
    emit("windows:prepare-move", bad, null);
    emit("windows:finish-move", bad, null);
  }
  emit("windows:prepare-move", moveRequest, { tile: "t", zone: "outside" });
  emit("windows:finish-move", moveRequest, { kind: "unknown", id: "a" });
  expect(drag.mock.calls).toEqual([[moveRequest], [null]]);
  expect(ended).toHaveBeenCalledExactlyOnceWith(moveRequest);
  expect(prepare.mock.calls).toEqual([
    [moveRequest, null],
    [moveRequest, { tile: "t", zone: "right" }],
  ]);
  expect(finish.mock.calls).toEqual([
    [moveRequest, null],
    [moveRequest, { kind: "preview", id: movePreviewId }],
  ]);
  for (const dispose of off) dispose();
  expect(mock.removeListener).toHaveBeenCalledWith("windows:drag", expect.any(Function));
  expect(mock.removeListener).toHaveBeenCalledWith("windows:drag-ended", expect.any(Function));
  expect(mock.removeListener).toHaveBeenCalledWith("windows:prepare-move", expect.any(Function));
  expect(mock.removeListener).toHaveBeenCalledWith("windows:finish-move", expect.any(Function));
});

test("host copies discard reply contents and expose no clipboard text capability", async () => {
  const api = await settingsBridge();
  mock.invoke.mockResolvedValueOnce({ secret: "must not escape" });
  await expect(api.copyHost({ kind: "copy-host-alias", host: "worker" })).resolves.toBeUndefined();
  expect(mock.invoke).toHaveBeenCalledWith("setup:copy-host", {
    kind: "copy-host-alias",
    host: "worker",
  });
});

test("projects board records and rejects malformed board replies", async () => {
  const api = await bridge();
  const thread = {
    id: "t",
    title: "Release",
    repository: "a",
    to: ["b"],
    state: "waiting-human",
    createdAt: "now",
    updatedAt: "now",
  };
  const post = {
    id: "p",
    thread: "t",
    author: "orchestrator:a",
    kind: "decision-needed",
    text: "Approve?",
    links: ["#973"],
    timestamp: "now",
  };
  const list = {
    repositories: [{ id: "a", name: "App" }],
    threads: [thread],
    next: null,
    untrusted: true,
    notice: "Data",
  };
  mock.invoke.mockResolvedValue({
    ...list,
    secret: "omit",
    threads: [{ ...thread, token: "omit" }],
  });
  expect(await api.messageBoard.threads({})).toEqual(list);
  const read = { thread, posts: [post], next: null, untrusted: true, notice: "Data" };
  mock.invoke.mockResolvedValue({ ...read, posts: [{ ...post, token: "omit" }] });
  expect(await api.messageBoard.read({ thread: "t" })).toEqual(read);
  for (const author of ["human", "orchestrator:a"]) {
    mock.invoke.mockResolvedValue({ ...read, posts: [{ ...post, author }] });
    await expect(api.messageBoard.read({ thread: "t" })).resolves.toMatchObject({
      posts: [{ author }],
    });
  }
  for (const value of [
    null,
    {},
    { ...read, posts: [{ ...post, author: "child:a" }] },
    { ...read, posts: [{ ...post, kind: "execute" }] },
    { ...read, thread: { ...thread, state: "bad" } },
  ]) {
    mock.invoke.mockResolvedValue(value);
    await expect(api.messageBoard.read({ thread: "t" })).rejects.toThrow();
  }
  mock.invoke.mockResolvedValue({ thread: "t", post: "p", author: "omit" });
  expect(
    await api.messageBoard.post({
      thread: "t",
      kind: "answer",
      text: "Yes",
      links: [],
      idempotencyKey: "k",
    }),
  ).toEqual({ thread: "t", post: "p" });
  mock.invoke.mockResolvedValue({ thread: "t", post: null });
  expect(await api.messageBoard.resolve({ thread: "t", idempotencyKey: "r" })).toEqual({
    thread: "t",
    post: null,
  });
  mock.invoke.mockResolvedValue({ threads: [] });
  await expect(api.messageBoard.threads({})).rejects.toThrow();
  await expect(api.messageBoard.resolve({ thread: "t", idempotencyKey: "r" })).rejects.toThrow();
});

test.each([
  "version-mismatch",
  "provider-invalid",
  "configuration-changed",
  "invalid-reply",
  "cancelled",
  "origin-auth",
  "origin-host-key",
  "origin-unreachable",
  "timed-out",
  "checkout-invalid",
])("host bridge preserves the fixed %s failure reason", async (reason) => {
  const api = await settingsBridge();
  const value = { hosts: [], locations: [], result: { ok: false, reason } };
  mock.invoke.mockResolvedValue(withUndeclaredFields(value));
  await expect(api.hosts({ action: "list" })).resolves.toEqual(value);
});

test("preflight bridge validates and rebuilds every partial observation", async () => {
  const api = await settingsBridge();
  const result = { ok: false, reason: "folder-refused" };
  const check = { state: "fail", reason: "artifact-unavailable" };
  const value = {
    hosts: [{ host: "worker", registrationId: hostRegistrationId, codeFolder: "~/code" }],
    locations: [],
    preflight: {
      ssh: { state: "pass" },
      sshRevision: 2,
      platform: { state: "not-checked" },
      artifact: check,
      result,
      repositories: [
        { repository: "/repo", origin: { state: "fail", reason: "origin-auth" }, checkout: result },
      ],
    },
  };
  mock.invoke.mockResolvedValue(withUndeclaredFields(value));
  await expect(
    api.hosts({ action: "preflight", host: "worker", codeFolder: "~/code" }),
  ).resolves.toEqual(value);
  const legacy = { ...value.preflight, sshRevision: undefined };
  const saved = { ...value.hosts[0], observation: { checkedAt: 1, preflight: legacy } };
  mock.invoke.mockResolvedValue({ hosts: [saved], locations: [] });
  await expect(api.hosts({ action: "list" })).resolves.toMatchObject({ hosts: [saved] });
  mock.invoke.mockResolvedValue({
    hosts: [{ ...saved, checklist: { preflight: legacy } }],
    locations: [],
  });
  await expect(api.hosts({ action: "list" })).rejects.toThrow();
  for (const bad of [
    legacy,
    { ...value.preflight, ssh: { state: "raw" } },
    { ...value.preflight, sshRevision: -1 },
    { ...value.preflight, artifact: { state: "fail", reason: "secret" } },
    {
      ...value.preflight,
      repositories: [
        {
          repository: "/repo",
          origin: { state: "pass" },
          checkout: { ok: false, reason: "secret" },
        },
      ],
    },
  ]) {
    mock.invoke.mockResolvedValue({ ...value, preflight: bad });
    await expect(api.hosts({ action: "list" })).rejects.toThrow();
  }
});

test.each([undefined, "false", "yes"])(
  "window restore hint rejects absent or nontrue values (%s)",
  async (value) => {
    const original = process.argv;
    process.argv =
      value === undefined ? original : [...original, `--foom-window-restored=${value}`];
    try {
      expect((await bridge()).windows?.restored).toBe(false);
    } finally {
      process.argv = original;
    }
  },
);

test("machine inventory and session markers are validated and projected without undeclared data", async () => {
  const api = await bridge();
  const machine = {
    host: "worker",
    name: "worker",
    available: false,
    agents: [{ id: "claude", name: "Claude Code" }],
    repositories: ["/repo"],
  };
  mock.invoke.mockResolvedValue({
    repositories: [],
    shell: "bash",
    machines: [{ ...machine, command: "/private" }],
  });
  await expect(api.sidebarInventory()).resolves.toEqual({
    repositories: [],
    shell: "bash",
    machines: [machine],
  });
  for (const invalid of [
    { ...machine, host: "-oCommand=private" },
    { ...machine, available: "private" },
    { ...machine, agents: [{ id: "claude", name: false }] },
    { ...machine, repositories: [false] },
  ]) {
    mock.invoke.mockResolvedValue({ repositories: [], shell: "bash", machines: [invalid] });
    await expect(api.sidebarInventory()).rejects.toThrow();
  }
  mock.invoke.mockResolvedValue({ terminalId: "machine-one", secret: "private" });
  await expect(
    api.sidebarCommand({ kind: "machine-launch", host: "worker", run: "claude" }),
  ).resolves.toEqual({ terminalId: "machine-one" });
  await expect(
    api.sidebarCommand({
      kind: "repository-launch",
      host: "worker",
      repository: "/repo",
      run: "claude",
    }),
  ).resolves.toEqual({ terminalId: "machine-one" });
  mock.invoke.mockResolvedValue(undefined);
  await expect(
    api.sidebarCommand({
      kind: "repository-launch",
      host: null,
      repository: "/repo",
      run: "claude",
    }),
  ).resolves.toBeUndefined();
  await expect(
    api.sidebarCommand({ kind: "machine-launch", host: "worker", run: "claude" }),
  ).rejects.toThrow();
});

test("host progress is projected and rejects malformed steps and observations", async () => {
  const api = await settingsBridge();
  const progress = {
    host: "worker",
    phase: "origin",
    repository: "/repo",
    result: { ok: false, reason: "folder-missing" },
    repositories: [
      {
        repository: "/repo",
        origin: { state: "pass" },
        checkout: { ok: false, reason: "checkout-refused" },
      },
      { repository: "/next" },
    ],
  };
  const value = { hosts: [], locations: [], progress: [progress, { ...progress, host: "second" }] };
  mock.invoke.mockResolvedValue(withUndeclaredFields(value));
  await expect(api.hosts({ action: "progress" })).resolves.toEqual(value);
  for (const bad of [
    { ...progress, phase: "raw" },
    { ...progress, host: "-oProxyCommand" },
    {
      ...progress,
      repositories: [{ repository: "/repo", origin: { state: "fail", reason: "raw" } }],
    },
    { ...progress, result: { ok: false, reason: "raw" } },
  ]) {
    mock.invoke.mockResolvedValue({ ...value, progress: [bad] });
    await expect(api.hosts({ action: "progress" })).rejects.toThrow();
  }
});

test("worktree replies validate and preserve the optional persisted-removal failure flag", async () => {
  const api = await bridge();
  const trees = [worktree];
  mock.invoke.mockResolvedValue(trees);
  expect(await api.worktrees("/repo")).toEqual(trees);
  for (const removalFailed of [false, true]) {
    const value = trees.map((tree) => ({ ...tree, removalFailed }));
    mock.invoke.mockResolvedValue(value);
    expect(await api.worktrees("/repo")).toEqual(value);
  }
  mock.invoke.mockResolvedValue(trees.map((tree) => ({ ...tree, removalFailed: "true" })));
  await expect(api.worktrees("/repo")).rejects.toThrow();
});

test("launch presentation events validate operation IDs and launch replies project terminal identities", async () => {
  const api = await bridge();
  const callback = vi.fn();
  const off = api.onSidebarLaunchStarted(callback);
  const listener = mock.on.mock.calls.find(
    ([channel]) => channel === "workspace:launch-started",
  )?.[1];
  if (!listener) throw new Error("Missing launch listener");
  for (const value of [undefined, null, 3, {}, "", "x".repeat(201), "bad id"]) listener({}, value);
  expect(callback).not.toHaveBeenCalled();
  listener({}, "launch_one");
  expect(callback).toHaveBeenCalledWith("launch_one");
  off();
  expect(mock.removeListener).toHaveBeenCalledWith("workspace:launch-started", listener);
  mock.invoke.mockResolvedValue({ terminalId: "new-terminal", private: "discard" });
  await expect(
    api.sidebarCommand(
      { kind: "launch", repository: "/repo", worktree: "/repo", run: "shell" },
      "launch_one",
    ),
  ).resolves.toEqual({ terminalId: "new-terminal" });
  expect(mock.invoke).toHaveBeenLastCalledWith(
    "workspace:sidebar-command",
    { kind: "launch", repository: "/repo", worktree: "/repo", run: "shell" },
    "launch_one",
  );
  await api.cancelSidebarLaunch("launch_one");
  expect(mock.invoke).toHaveBeenLastCalledWith("workspace:cancel-launch", "launch_one");
  mock.invoke.mockResolvedValue(undefined);
  await expect(
    api.sidebarCommand({ kind: "launch", repository: "/repo", worktree: "/repo", run: "shell" }),
  ).resolves.toBeUndefined();
});

test("terminal link bridge exposes only ID-scoped void open and copy capabilities", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({ unexpected: "private main data" });
  await expect(api.copyTerminalLink("one", "https://example.com/Case")).resolves.toBeUndefined();
  expect(mock.invoke).toHaveBeenLastCalledWith(
    "terminal:copy-link",
    "one",
    "https://example.com/Case",
  );
  await expect(api.openTerminalLink("one", "https://example.com/")).resolves.toBeUndefined();
  expect(mock.invoke).toHaveBeenLastCalledWith("terminal:open-link", "one", "https://example.com/");
});

test("host row failures are validated and projected without raw errors", async () => {
  const api = await settingsBridge();
  const value = {
    hosts: [
      {
        host: "worker",
        registrationId: hostRegistrationId,
        codeFolder: "~/code",
        rowFailures: [
          { target: { kind: "tool", tool: "gh" }, reason: "save-failed" },
          { target: { kind: "sign-in", tool: "gh" }, reason: "check-failed" },
          { target: { kind: "folder" }, reason: "save-failed" },
          { target: { kind: "checkout", repository: "/repo" }, reason: "save-failed" },
        ],
      },
    ],
    locations: [],
  };
  mock.invoke.mockResolvedValue(withUndeclaredFields(value));
  await expect(api.hosts({ action: "list" })).resolves.toEqual(value);
  for (const row of [
    { target: { kind: "arbitrary" }, reason: "save-failed" },
    { target: { kind: "tool", tool: "bad id" }, reason: "save-failed" },
    { target: { kind: "folder" }, reason: "raw EACCES detail" },
  ]) {
    mock.invoke.mockResolvedValue({
      hosts: [
        {
          host: "worker",
          registrationId: hostRegistrationId,
          codeFolder: "~/code",
          rowFailures: [row],
        },
      ],
      locations: [],
    });
    await expect(api.hosts({ action: "list" })).rejects.toThrow();
  }
});

test("agent display details are bounded, copied and never expose undeclared metadata", async () => {
  const api = await settingsBridge();
  const details = {
    path: "/usr/bin/agy",
    version: "1.4.12",
    capabilities: ["Resume"],
    plugin: "not-installed",
  };
  const facts = {
    codeFolder: "/code",
    version: "0.1.0",
    sessions: 0,
    cores: 4,
    load: [0, 0, 0],
    memoryTotal: 1000,
    memoryAvailable: 500,
    agents: [{ id: "agy", state: "ready", details }],
  };
  const result = { ok: true, facts };
  const value = {
    hosts: [
      {
        host: "worker",
        registrationId: hostRegistrationId,
        codeFolder: "/code",
        recipes: [{ tool: "agy", install: false, signIn: false, pluginInstall: true }],
      },
    ],
    locations: [],
    result,
  };
  mock.invoke.mockResolvedValue(withUndeclaredFields(value));
  await expect(api.hosts({ action: "list" })).resolves.toEqual(value);
  for (const invalid of [
    { ...details, path: "relative" },
    { ...details, version: "x\n" },
    { ...details, version: "x".repeat(129) },
    { ...details, plugin: "other" },
    { ...details, capabilities: ["Execute"] },
    { ...details, capabilities: Array.from({ length: 5 }, () => "Hooks") },
  ]) {
    mock.invoke.mockResolvedValue({
      ...value,
      result: {
        ok: true,
        facts: { ...facts, agents: [{ id: "agy", state: "ready", details: invalid }] },
      },
    });
    await expect(api.hosts({ action: "list" })).rejects.toThrow();
  }
  mock.invoke.mockResolvedValue({
    ...value,
    hosts: [
      {
        host: "worker",
        registrationId: hostRegistrationId,
        codeFolder: "/code",
        recipes: [{ tool: "agy", install: false, signIn: false, pluginInstall: "invalid" }],
      },
    ],
  });
  await expect(api.hosts({ action: "list" })).rejects.toThrow();
});

test("host setup validates fixed host failure reasons and bounded recipe IDs", async () => {
  const api = await settingsBridge();
  const host = {
    host: "worker",
    registrationId: hostRegistrationId,
    codeFolder: "/code",
    hostKeyTrustFailure: "askpass-prompt-rejected",
    factsRefreshFailure: "facts-unavailable",
  };
  mock.invoke.mockResolvedValue({ hosts: [host], locations: [], recipeSession: "recipe" });
  await expect(api.hosts({ action: "list" })).resolves.toMatchObject({
    hosts: [host],
    recipeSession: "recipe",
  });
  for (const invalid of [
    { ...host, hostKeyTrustFailure: "raw SSH prompt" },
    { ...host, hostKeyTrustFailure: 1 },
    { ...host, factsRefreshFailure: "raw refresh error" },
  ]) {
    mock.invoke.mockResolvedValue({ hosts: [invalid], locations: [] });
    await expect(api.hosts({ action: "list" })).rejects.toThrow();
  }
  for (const recipeSession of ["", "x".repeat(201), 1]) {
    mock.invoke.mockResolvedValue({ hosts: [], locations: [], recipeSession });
    await expect(api.hosts({ action: "list" })).rejects.toThrow();
  }
});

test("OSC 52 has a void terminal-ID-scoped bridge without reads", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue(undefined);
  await api.writeTerminalClipboard("one", "c;aGk=");
  expect(mock.invoke).toHaveBeenCalledExactlyOnceWith("terminal:write-clipboard", "one", "c;aGk=");
});

test("local installer bridge validates availability and terminal IDs", async () => {
  const api = await bridge();
  mock.invoke.mockResolvedValue({ available: ["claude"] });
  await expect(api.localAgentInstall()).resolves.toEqual({ available: ["claude"] });
  expect(mock.invoke).toHaveBeenLastCalledWith("setup:local-agent-install", undefined);
  mock.invoke.mockResolvedValue({ available: ["claude"], recipeSession: "fixture-install" });
  await expect(api.localAgentInstall("claude")).resolves.toMatchObject({
    recipeSession: "fixture-install",
  });
  mock.invoke.mockResolvedValue({ available: [], secret: "no" });
  await expect(api.localAgentInstall()).resolves.toEqual({ available: [] });
  const activeInstall = { agent: "claude", session: "fixture-install" };
  mock.invoke.mockResolvedValue({
    available: [],
    activeInstall: { ...activeInstall, secret: "no" },
  });
  await expect(api.localAgentInstall()).resolves.toEqual({ available: [], activeInstall });
  for (const reply of [
    {},
    { available: [3] },
    { available: [], recipeSession: 3 },
    { available: [], activeInstall: { agent: "claude", session: "" } },
    { available: [], activeInstall: { session: "fixture-install" } },
  ]) {
    mock.invoke.mockResolvedValue(reply);
    await expect(api.localAgentInstall()).rejects.toThrow();
  }
});

test("GitHub sign-in bridge projects ephemeral fields and rejects malformed replies", async () => {
  const api = await settingsBridge();
  const state = { phase: "waiting", code: "ABCD-1234", copied: true, opened: false };
  mock.invoke.mockResolvedValue({ ...state, url: "https://evil.test/", token: "private" });
  await expect(api.githubSignIn("gh", "copy")).resolves.toEqual(state);
  expect(mock.invoke).toHaveBeenLastCalledWith("setup:github-sign-in", "gh", "copy");
  for (const invalid of [
    {},
    { ...state, phase: "other" },
    { ...state, code: "abc" },
    { ...state, copied: "yes" },
    { ...state, opened: 1 },
    { ...state, exitCode: Infinity },
  ]) {
    mock.invoke.mockResolvedValue(invalid);
    await expect(api.githubSignIn("gh", "read")).rejects.toThrow();
  }
});

test("data subscriptions project snapshots, acknowledge delivery and reject stale generations/revisions", async () => {
  const api = await bridge();
  const receive = vi.fn<(snapshot: ViewSnapshot<"settings">) => void>();
  const off = api.subscribeView("settings", {}, receive);
  const request = mock.invoke.mock.calls.find(([name]) => name === "data:subscribe")?.[1];
  if (typeof request !== "object" || request === null) throw new Error("Missing subscription");
  const id: unknown = Reflect.get(request, "id");
  const event = mock.on.mock.calls.find(([name]) => name === "data:snapshot")?.[1];
  if (!event) throw new Error("Missing snapshot listener");
  const snapshot = {
    id,
    view: "settings",
    params: {},
    generation: 1,
    revision: 1,
    data: withUndeclaredFields(
      setup,
      new Set([
        "$.settings.agentHooks",
        "$.settings.forges",
        "$.settings.forgeHosts",
        "$.settings.githubTransports",
        "$.settings.gitlabTransports",
        "$.settings.agents",
        "$.settings.agentArguments",
        "$.settings.agentBypassAcknowledged",
      ]),
    ),
  };
  event({}, snapshot);
  expect(receive).toHaveBeenCalledOnce();
  expect(receive.mock.calls[0]?.[0].data).toEqual(setup);
  expect(mock.invoke).toHaveBeenCalledWith("data:ack", id, 1, 1);
  for (const change of [
    { revision: 0 },
    { revision: 1 },
    { generation: 2, revision: 2 },
    { id: "foreign", revision: 2 },
    { params: { unexpected: true }, revision: 2 },
    { data: {}, revision: 2 },
    { revision: NaN },
    { view: "sql", revision: 2 },
  ])
    event({}, { ...snapshot, ...change });
  expect(receive).toHaveBeenCalledOnce();
  event({}, { id, view: "settings", params: {}, generation: 1, revision: 2, error: "unavailable" });
  expect(receive).toHaveBeenCalledTimes(2);
  off();
  event({}, { ...snapshot, revision: 3 });
  expect(receive).toHaveBeenCalledTimes(2);
  expect(mock.invoke).toHaveBeenCalledWith("data:unsubscribe", id);
});

test("view subscription requests reject malformed params and failed admission is a fixed error", async () => {
  const api = await bridge();
  const receive = vi.fn();
  for (const [view, params] of [
    ["sql", {}],
    ["settings", { unexpected: true }],
    ["settings", null],
    ["repositories", { offset: -1 }],
    ["repositories", { limit: 101 }],
    ["agents", { machine: "unknown" }],
    ["worktrees", {}],
    ["worktrees", { repository: "" }],
  ])
    expect(() => {
      void Reflect.apply(api.subscribeView.bind(api), api, [view, params, receive]);
    }).toThrow("Invalid view");
  mock.invoke.mockRejectedValueOnce(new Error("private failure"));
  const off = api.subscribeView("settings", {}, receive);
  await Promise.resolve();
  expect(receive).toHaveBeenCalledWith(
    expect.objectContaining({ error: "unavailable", generation: 0 }),
  );
  off();
  const gone = api.subscribeView("fonts", {}, receive);
  gone();
  await Promise.resolve();
});

test.each(["claude", "codex", "agy", "copilot", "opencode", "pi", "custom-agent"])(
  "bridge accepts settings and Environment containing only %s",
  async (id) => {
    const api = await settingsBridge();
    const settings = {
      ...setup.settings,
      agents: { [id]: true },
      agentArguments: { [id]: [] },
      agentBypassAcknowledged: {},
    };
    mock.invoke.mockResolvedValue({ ...setup, settings });
    await expect(api.setupState()).resolves.toEqual({ ...setup, settings });
    const state = {
      lists: { all: [], [id]: [{ name: "TOKEN", value: null, secret: true }] },
      windows: false,
      secrets: true,
    };
    mock.invoke.mockResolvedValue(state);
    await expect(api.environmentState()).resolves.toEqual(state);
    mock.invoke.mockResolvedValue({ ...state, lists: { all: [] } });
    await expect(api.environmentState()).resolves.toEqual({ ...state, lists: { all: [] } });
  },
);
test("approvals expose only a validated count and opening capability, with stale initial reads ignored", async () => {
  const api = await bridge();
  const receive = vi.fn();
  mock.invoke.mockResolvedValueOnce(2);
  const off = api.confirmations.onApprovals?.(receive);
  const listener = mock.on.mock.calls.at(-1)?.[1];
  for (const value of [-1, 1.5, "2", null, NaN]) listener?.({}, value);
  listener?.({}, 3);
  await Promise.resolve();
  expect(receive.mock.calls).toEqual([[3]]);
  await api.confirmations.openApprovals?.();
  expect(mock.invoke).toHaveBeenCalledWith("approval:open");
  off?.();
  expect(mock.removeListener).toHaveBeenCalledWith("approval:count", listener);
  mock.invoke.mockResolvedValueOnce(4);
  const initial = vi.fn();
  const offInitial = api.confirmations.onApprovals?.(initial);
  await Promise.resolve();
  expect(initial).toHaveBeenCalledWith(4);
  offInitial?.();
});

test("readiness view snapshots cross the projected bridge with bounded fixed facts", async () => {
  const api = await bridge();
  const receive = vi.fn<(snapshot: ViewSnapshot<"readiness">) => void>();
  const off = api.subscribeView("readiness", {}, receive);
  const request = mock.invoke.mock.calls.find(([name]) => name === "data:subscribe")?.[1];
  if (typeof request !== "object" || request === null) throw new Error("Missing subscription");
  const id: unknown = Reflect.get(request, "id");
  const event = mock.on.mock.calls.find(([name]) => name === "data:snapshot")?.[1];
  if (!event) throw new Error("Missing snapshot listener");
  const data = {
    git: "ready",
    platform: "linux",
    forges: [{ host: "forge.test", status: "not-signed-in" }],
  };
  event({}, { id, view: "readiness", params: {}, generation: 1, revision: 1, data });
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ data }));
  expect(receive.mock.calls[0]?.[0].data).not.toBe(data);
  event(
    {},
    {
      id,
      view: "readiness",
      params: {},
      generation: 1,
      revision: 2,
      data: { ...data, private: "no" },
    },
  );
  expect(receive).toHaveBeenCalledOnce();
  off();
});

test("preview history bridge validates navigation facts and forwards ID-scoped travel", async () => {
  const api = (await bridge()).previews;
  if (!api) throw new Error("Missing preview bridge");
  const state = { id: "a".repeat(32), back: true, forward: false };
  mock.invoke.mockResolvedValue(state);
  await expect(api.navigation?.(state.id)).resolves.toEqual(state);
  await api.travel?.(state.id, "back");
  expect(mock.invoke).toHaveBeenCalledWith("preview:travel", state.id, "back");
  const receive = vi.fn();
  const off = api.onNavigation?.(receive);
  const listener = mock.on.mock.calls.find(([channel]) => channel === "preview:navigation")?.[1];
  if (!listener) throw new Error("Missing navigation listener");
  for (const value of [
    null,
    {},
    { ...state, id: "wrong" },
    { ...state, back: 1 },
    { ...state, forward: null },
  ])
    listener({}, value);
  expect(receive).not.toHaveBeenCalled();
  listener({}, state);
  expect(receive).toHaveBeenCalledExactlyOnceWith(state);
  off?.();
  expect(mock.removeListener).toHaveBeenCalledWith("preview:navigation", listener);
});

test("validates and projects recorded host requirements", async () => {
  const api = await settingsBridge();
  const action = { action: "read", repository: "/fixture/repo" } as const;
  const note = {
    markdown: "# Requirements",
    revision: "13d2354c-75d5-4771-8d2a-f0179896e640",
    agent: "Codex",
    host: "worker",
    recordedAt: 1700000000000,
  };
  mock.invoke.mockResolvedValue({ ...note, extra: "discarded" });
  await expect(api.repositoryRequirements(action)).resolves.toEqual(note);
  expect(mock.invoke).toHaveBeenCalledWith("setup:repository-requirements", action);
  mock.invoke.mockResolvedValue(null);
  await expect(api.repositoryRequirements(action)).resolves.toBeNull();
  for (const patch of [
    { revision: "/path" },
    { recordedAt: 0.5 },
    { editedAt: Infinity },
    { host: "x\u202e" },
    { markdown: "  " },
    { markdown: "é".repeat(8193) },
    { markdown: "x\u0000" },
  ]) {
    mock.invoke.mockResolvedValue({ ...note, ...patch });
    await expect(api.repositoryRequirements(action)).rejects.toThrow(
      "Invalid setup:repository-requirements response",
    );
  }
});

test("projects decision facts and accepts only a bounded PNG preview response", async () => {
  await import("../../../src/preload/preload");
  const api = mock.expose.mock.calls[0]?.[1].messageBoard;
  if (!api?.decisions || !api.answer || !api.preview || !api.openPreview)
    throw new Error("Missing board capabilities");
  const address = { post: "q", index: 0 };
  const result = {
    counts: { repo: 1 },
    orchestrators: { terminal: "repo" },
    questions: [
      {
        ...address,
        repository: "repo",
        status: "open",
        question: { title: "Proceed?", options: [{ id: "go", label: "Go", injected: true }] },
      },
    ],
  };
  mock.invoke.mockResolvedValueOnce(result);
  const read = await api.decisions({ repository: "repo", watch: [] });
  expect(read.questions[0]?.question.options[0]).toEqual({ id: "go", label: "Go" });
  const movedHead = "b".repeat(40);
  const withHead = (head: string) => ({
    ...result,
    questions: result.questions.map((question) => ({
      ...question,
      status: "stale",
      movedHead: head,
    })),
  });
  mock.invoke.mockResolvedValueOnce(withHead(movedHead));
  expect((await api.decisions({ watch: [address] })).questions[0]?.movedHead).toBe(movedHead);
  mock.invoke.mockResolvedValueOnce(withHead("<script>"));
  await expect(api.decisions({ watch: [address] })).rejects.toThrow();
  mock.invoke.mockResolvedValueOnce({ thread: "t", post: "p" });
  const answer = { answers: [{ ...address, option: "go" }], idempotencyKey: "key" };
  expect(await api.answer(answer)).toEqual({ thread: "t", post: "p" });
  expect(mock.invoke).toHaveBeenLastCalledWith("workspace:message-board", "answer", answer);
  for (const payload of [null, "data:image/png;base64,AA=="]) {
    mock.invoke.mockResolvedValueOnce(payload);
    expect(await api.preview(address)).toBe(payload);
  }
  mock.invoke.mockResolvedValueOnce(true);
  await expect(api.openPreview(address)).resolves.toBe(true);
  expect(mock.invoke).toHaveBeenLastCalledWith("workspace:message-board", "open-preview", address);
  mock.invoke.mockResolvedValueOnce("preview");
  await expect(api.openPreview(address)).rejects.toThrow();
  for (const payload of [
    "data:text/html,evil",
    "data:image/png;base64,!",
    "A".repeat(2 * 1024 * 1024 + 1),
    8,
  ]) {
    mock.invoke.mockResolvedValueOnce(payload);
    await expect(api.preview(address)).rejects.toThrow();
  }
});

test("theme bitmap projection copies only fixed paint fields and rejects arbitrary sources", async () => {
  const api = await bridge();
  const paint = {
    id: "d".repeat(64),
    opacity: 0.25,
    blend: "normal",
    fit: "contain",
    anchor: "top-left",
  };
  const accent = { ...paint, fit: "none", size: 25, blend: "screen" };
  const activeBitmaps = {
    theme: "user:gallery",
    slots: {
      empty: [{ ...paint, file: "/private.png", png: Uint8Array.of(1) }, accent],
      terminal: paint,
    },
  };
  const themes = { interface: [], terminal: [], errors: [], activeBitmaps };
  mock.invoke.mockResolvedValue({ ...setup, themes });
  expect((await api.setupState()).themes?.activeBitmaps).toEqual({
    theme: activeBitmaps.theme,
    slots: { empty: [paint, accent] },
  });
  for (const patch of [
    { id: "https://example.invalid/secret" },
    { id: "0".repeat(63) },
    { opacity: 1 },
    { blend: "overlay" },
    { blend: undefined },
    { anchor: "1px 1px" },
    { fit: "scale-down" },
    { size: 25 },
    { fit: "none", size: 4 },
    { fit: "none", size: 101 },
  ]) {
    mock.invoke.mockResolvedValue({
      ...setup,
      themes: {
        ...themes,
        activeBitmaps: {
          theme: activeBitmaps.theme,
          slots: { empty: [{ ...paint, ...patch }] },
        },
      },
    });
    await expect(api.setupState()).rejects.toThrow("Invalid setup response");
  }
  for (const empty of [[], Array.from({ length: 9 }, () => paint), paint]) {
    mock.invoke.mockResolvedValue({
      ...setup,
      themes: { ...themes, activeBitmaps: { ...activeBitmaps, slots: { empty } } },
    });
    await expect(api.setupState()).rejects.toThrow("Invalid setup response");
  }
});

test("theme catalog accepts only a validated user theme ID for the active interface theme", async () => {
  const api = await settingsBridge();
  const themes = { interface: [], terminal: [], errors: [] };
  mock.invoke.mockResolvedValueOnce({ ...themes, activeInterfaceTheme: "user:gallery" });
  expect((await api.listThemes()).activeInterfaceTheme).toBe("user:gallery");
  for (const activeInterfaceTheme of [
    "eclipse-dark",
    "user:",
    "user:folder/other",
    "user:folder.",
    "user:flat.json",
    1,
    `user:${"a".repeat(101)}`,
    `user:${"a".repeat(100)}𐐀`,
  ]) {
    mock.invoke.mockResolvedValueOnce({ ...themes, activeInterfaceTheme });
    await expect(api.listThemes()).rejects.toThrow();
  }
});

test("theme sound replies accept direct audio names and folder sources only", async () => {
  const api = await settingsBridge();
  const file = "Café bell.WAV";
  const source = "user:Quiet Room";
  const catalog = (file: string, id = source, choiceSource = "user") => ({
    interface: [
      {
        id,
        theme: { ...theme, version: 2, sounds: { done: { source: choiceSource, file } } },
      },
    ],
    terminal: [],
    errors: [],
  });
  const settings = (file: string, source: string) => ({
    ...setup.settings,
    sound: {
      ...setup.settings.sound,
      choices: { ...setup.settings.sound.choices, done: { source, file } },
    },
  });
  const nested = catalog(file);
  mock.invoke
    .mockResolvedValueOnce(nested)
    .mockResolvedValueOnce({ ...setup, settings: settings(file, source) });
  await expect(api.listThemes()).resolves.toEqual(nested);
  expect((await api.setupState()).settings.sound.choices.done).toEqual({ source, file });

  for (const invalidFile of [
    "/tmp/bell.wav",
    "../bell.wav",
    "dir\\bell.wav",
    "CON.wav",
    "bell.exe",
    "",
    `${"a".repeat(97)}.wav`,
  ]) {
    mock.invoke.mockResolvedValueOnce(catalog(invalidFile));
    await expect(api.listThemes()).rejects.toThrow();
    mock.invoke.mockResolvedValueOnce({ ...setup, themes: catalog(invalidFile) });
    await expect(api.setupState()).rejects.toThrow("Invalid setup response");
    mock.invoke.mockResolvedValueOnce({ ...setup, settings: settings(invalidFile, source) });
    await expect(api.setupState()).rejects.toThrow("Invalid setup response");
  }
  for (const invalidSource of ["user:flat.json", "user:flat.JSoN", "user:other/folder"]) {
    mock.invoke.mockResolvedValueOnce(catalog(file, invalidSource));
    await expect(api.listThemes()).rejects.toThrow();
    mock.invoke.mockResolvedValueOnce(catalog(file, source, invalidSource));
    await expect(api.listThemes()).rejects.toThrow();
    mock.invoke.mockResolvedValueOnce({ ...setup, settings: settings(file, invalidSource) });
    await expect(api.setupState()).rejects.toThrow("Invalid setup response");
  }
});

test("theme catalog validates and projects full warning counts", async () => {
  const api = await settingsBridge();
  const entry = { id: "user:gallery", theme: interfaceThemes.graphite };
  const response = (warningCount: unknown) => ({
    interface: [{ ...entry, warningCount }],
    terminal: [],
    errors: [],
  });
  mock.invoke.mockResolvedValueOnce(response(227));
  expect((await api.listThemes()).interface[0]?.warningCount).toBe(227);
  for (const count of ["227", 0, -1, 100.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    mock.invoke.mockResolvedValueOnce(response(count));
    await expect(api.listThemes()).rejects.toThrow();
  }
});

test("theme catalog validates scan identities and folder diagnostics", async () => {
  const api = await settingsBridge();
  const response = (fileId: unknown, folder?: unknown) => ({
    interface: [],
    terminal: [],
    errors: [{ kind: "theme", file: "bad.json", path: "$", reason: "unsafe-file", fileId, folder }],
  });
  for (const fileId of ["0", "511", "active", "511-17", "active-0"]) {
    mock.invoke.mockResolvedValueOnce(response(fileId));
    expect((await api.listThemes()).errors[0]?.fileId).toBe(fileId);
  }
  mock.invoke.mockResolvedValueOnce(response(undefined, true));
  expect((await api.listThemes()).errors[0]?.folder).toBe(true);
  for (const invalid of [1, "bad.json", "1000", "0-100", "0-01", "active-art.png"]) {
    mock.invoke.mockResolvedValueOnce(response(invalid));
    await expect(api.listThemes()).rejects.toThrow();
  }
  mock.invoke.mockResolvedValueOnce(response(undefined, "true"));
  await expect(api.listThemes()).rejects.toThrow();
});

test("the Settings preload accepts only fixed section names in replies and notifications", async () => {
  const { settingsWindow } = await settingsBridge();
  if (!settingsWindow) throw new Error("Missing Settings routes");
  mock.invoke.mockResolvedValueOnce("appearance");
  await expect(settingsWindow.section()).resolves.toBe("appearance");
  mock.invoke.mockResolvedValueOnce("arbitrary");
  await expect(settingsWindow.section()).rejects.toThrow();
  const receive = vi.fn();
  const remove = settingsWindow.onSection(receive);
  const handler = mock.on.mock.lastCall?.[1];
  handler?.({}, "terminal");
  handler?.({}, "constructor");
  handler?.({}, { name: "hosts" });
  expect(receive).toHaveBeenCalledExactlyOnceWith("terminal");
  remove();
  expect(mock.removeListener).toHaveBeenCalledWith("settings:section", handler);
});

test("the Settings preload acknowledges the edit flush after queued work settles", async () => {
  const { settingsWindow } = await settingsBridge();
  if (!settingsWindow) throw new Error("Missing Settings routes");
  const pending = Promise.withResolvers<undefined>();
  const flush = vi.fn(() => pending.promise);
  const remove = settingsWindow.onEditsFlush(flush);
  const handler = mock.on.mock.lastCall?.[1];
  if (!handler) throw new Error("Missing edit flush listener");
  handler({}, "1");
  handler({}, 1.5);
  await Promise.resolve();
  expect(flush).not.toHaveBeenCalled();
  handler({}, 1);
  await Promise.resolve();
  expect(flush).toHaveBeenCalledOnce();
  expect(mock.invoke).not.toHaveBeenCalled();
  pending.resolve(undefined);
  await vi.waitFor(() => {
    expect(mock.invoke).toHaveBeenCalledExactlyOnceWith("settings:edits-flushed", 1);
  });
  remove();
  expect(mock.removeListener).toHaveBeenCalledWith("settings:flush-edits", handler);
});
test("only Settings can receive a validated host suggestion and report a code", async () => {
  const { settingsWindow } = await settingsBridge();
  if (!settingsWindow) throw Error("Missing Settings");
  const fields = { host: "alias", codeFolder: "~/code" };
  mock.invoke
    .mockResolvedValueOnce(fields)
    .mockResolvedValueOnce({ ...fields, host: "-bad" })
    .mockResolvedValueOnce(undefined);
  await expect(settingsWindow.hostSuggestion()).resolves.toEqual(fields);
  await expect(settingsWindow.hostSuggestion()).rejects.toThrow();
  await settingsWindow.hostResult("cancelled");
  expect(mock.invoke).toHaveBeenCalledWith("settings:host-result", "cancelled");
});

test("removal progress exposes only a bounded attempt ID", async () => {
  const api = await bridge();
  const receive = vi.fn();
  const off = api.confirmations.onRemovalAccepted?.(receive);
  const listener = mock.on.mock.calls.find(
    ([name]) => name === "confirmation:removal-accepted",
  )?.[1];
  for (const value of [null, true, {}, "", "bad id", "x".repeat(201)]) listener?.({}, value);
  listener?.({ sender: "ignored" }, "attempt-2");
  expect(receive.mock.calls).toEqual([["attempt-2"]]);
  off?.();
  expect(mock.removeListener).toHaveBeenCalledWith("confirmation:removal-accepted", listener);
});
