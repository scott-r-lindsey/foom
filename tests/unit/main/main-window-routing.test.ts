import type { DialogContent } from "../../../src/shared/confirmation";
import {
  forgeUi,
  previewMock,
  mock,
  start,
  quitting,
  invokeWindow,
  newWindow,
} from "./main-fixture";
import type { Settings } from "../../../src/shared/setup";

import { setupState } from "../../fixtures/setup";

import { expect, test, vi } from "vitest";
import type { ShortcutInput } from "./main-fixture";

test.each(["c", "C", "v", "V"])("handles Ctrl+Shift+%s without a menu", async (key) => {
  await start();
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("before-input-event")?.(event, {
    type: "keyDown",
    key,
    code: `Key${key.toUpperCase()}`,
    control: true,
    shift: true,
    alt: false,
    meta: false,
  });
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(mock.window.webContents.copy).toHaveBeenCalledTimes(key.toLowerCase() === "c" ? 1 : 0);
  expect(mock.window.webContents.paste).toHaveBeenCalledTimes(key.toLowerCase() === "v" ? 1 : 0);
});

test.each<Partial<ShortcutInput>>([
  { type: "keyUp" },
  { control: false },
  { shift: false },
  { alt: true },
  { meta: true },
  { key: "w", code: "KeyW" },
])("leaves other keys to the terminal (%j)", async (overrides) => {
  await start();
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("before-input-event")?.(event, {
    type: "keyDown",
    key: "c",
    code: "KeyC",
    control: true,
    shift: true,
    alt: false,
    meta: false,
    ...overrides,
  });
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(mock.window.webContents.copy).not.toHaveBeenCalled();
  expect(mock.window.webContents.paste).not.toHaveBeenCalled();
});

test.each([true, false])("uses the native theme at window creation (dark: %s)", async (dark) => {
  mock.theme.shouldUseDarkColors = dark;
  await start();
  expect(mock.construct.mock.calls[0]?.[0].backgroundColor).toBe(dark ? "#05040a" : "#f3f0fa");
});

test("keeps the native background in sync with theme updates and removes its listener on close", async () => {
  await start();
  const update = mock.theme.on.mock.calls[0]?.[1];
  for (const dark of [true, false]) {
    mock.theme.shouldUseDarkColors = dark;
    update?.();
    expect(mock.window.setBackgroundColor).toHaveBeenLastCalledWith(dark ? "#05040a" : "#f3f0fa");
  }
  mock.readyEvents.get("closed")?.();
  expect(mock.theme.removeListener).toHaveBeenCalledWith("updated", update);
});

test("zoom shortcuts change the interface size instead of reaching the terminal", async () => {
  await start();
  const input = mock.windowEvents.get("before-input-event");
  const key = (overrides: Partial<ShortcutInput>) => {
    const event = { preventDefault: vi.fn() };
    const shortcut: ShortcutInput = {
      type: "keyDown",
      key: "+",
      code: "Equal",
      control: process.platform !== "darwin",
      meta: process.platform === "darwin",
      shift: true,
      alt: false,
      ...overrides,
    };
    input?.(event, shortcut);
    return event.preventDefault;
  };
  expect(key({})).toHaveBeenCalledOnce();
  expect(mock.setupIpc.zoom).toHaveBeenCalledWith("in");
  // Plain Ctrl+- stays with the terminal (readline undo) on Linux and Windows.
  if (process.platform !== "darwin") {
    expect(key({ code: "Minus", key: "-", shift: false })).not.toHaveBeenCalled();
  }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.setupIpc.zoom.mockRejectedValueOnce(new Error("disk full"));
  key({ code: "Digit0", key: "0", shift: process.platform !== "darwin" });
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith("Unable to change interface size:", expect.any(Error));
  });
});

test("main intercepts board chords before terminal input", async () => {
  await start();
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("before-input-event")?.(event, {
    type: "keyDown",
    key: "B",
    code: "KeyB",
    shift: process.platform !== "darwin",
    alt: false,
    control: process.platform !== "darwin",
    meta: process.platform === "darwin",
  });
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(mock.window.webContents.send).toHaveBeenCalledWith("board:command", "toggle-sidebar");
});

test("restores saved dimensions on startup", async () => {
  mock.loadWindowSize.mockResolvedValueOnce({ width: 1400, height: 900 });
  await start();
  expect(mock.construct.mock.calls[0]?.[0]).toMatchObject({ width: 1400, height: 900 });
});

test("saves normal dimensions before quitting", async () => {
  await start();
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.saveWindowSize).toHaveBeenCalledWith("/test/user-data", {
    x: 0,
    y: 0,
    width: 1100,
    height: 800,
  });
});

test("a window size write failure does not prevent quitting", async () => {
  const error = new Error("disk full");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.saveWindowSize.mockRejectedValueOnce(error);
  await start();
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(log).toHaveBeenCalledWith("Unable to save the window size:", error);
});

test("fixed interface themes set the native base and exact background, even between two dark themes", async () => {
  let settings = setupState({ interfaceTheme: "deep-field" }).settings;
  vi.spyOn(mock.settingsStore, "get").mockImplementation(() => settings);
  await start();
  expect(mock.theme.themeSource).toBe("dark");
  expect(mock.construct.mock.calls[0]?.[0].backgroundColor).toBe("#080f1e");
  settings = { ...settings, interfaceTheme: "high-contrast" };
  mock.setup.deps?.apply(settings);
  expect(mock.window.setBackgroundColor).toHaveBeenLastCalledWith("#000000");
  settings = { ...settings, interfaceTheme: "moonlight" };
  mock.setup.deps?.apply(settings);
  expect(mock.theme.themeSource).toBe("light");
  expect(mock.window.setBackgroundColor).toHaveBeenLastCalledWith("#f5f7fc");
});

test("session, host and preview copies share main's clipboard capability", async () => {
  await start();
  const { clipboard } = await import("electron");
  await mock.workspace.deps?.copyText?.("saved-session-id");
  await mock.setup.deps?.copyText?.("registered-host");
  await previewMock.copyText?.("/opened/preview.md");
  expect(vi.mocked(clipboard).writeText.mock.calls).toEqual([
    ["saved-session-id"],
    ["registered-host"],
    ["/opened/preview.md"],
  ]);
});

test("window focus refreshes external workspace inventory", async () => {
  await import("../../../src/main/main");
  await start();
  mock.confirmLocalFocusReturn.mockReturnValueOnce(true);
  mock.windowEvents.get("focus")?.({ preventDefault: vi.fn() });
  expect(mock.workspace.refresh).not.toHaveBeenCalled();
  mock.windowEvents.get("focus")?.({ preventDefault: vi.fn() });
  expect(mock.workspace.refresh).toHaveBeenCalledOnce();
  mock.window.webContents.isCrashed.mockReturnValue(true);
  mock.windowEvents.get("focus")?.({ preventDefault: vi.fn() });
  expect(mock.workspace.refresh).toHaveBeenCalledOnce();
});

test("completed host checks refresh workspace inventory immediately", async () => {
  await start();
  mock.workspace.refresh.mockClear();
  mock.setup.deps?.hostsChanged?.();
  expect(mock.workspace.refresh).toHaveBeenCalledOnce();
});

test("host removal confirmation reads current sessions without refreshing remote inventory", async () => {
  await start();
  expect(mock.setup.deps?.hostSessions?.().map((row) => row.id)).toEqual(["t1", "t2"]);
  forgeUi.rows = [];
  expect(mock.setup.deps?.hostSessions?.()).toEqual([]);
  expect(mock.workspace.refresh).not.toHaveBeenCalled();
});

test("new windows share one workspace and route reservations, focus and popout independently", async () => {
  await start();
  await newWindow();
  expect(mock.terminals.addWindow).toHaveBeenCalledOnce();
  expect(mock.openWorktrees).toHaveBeenCalledOnce();
  expect(await invokeWindow(0, "windows:sync", ["t1"])).toEqual(["t1"]);
  expect(await invokeWindow(1, "windows:sync", ["t1", "t2"])).toEqual(["t2"]);
  expect(await invokeWindow(0, "windows:views")).toEqual([
    { id: "t1", window: 0 },
    { id: "t2", window: 2 },
  ]);
  expect(await invokeWindow(1, "windows:select", "t1")).toBe(false);
  expect(mock.window.focus).toHaveBeenCalled();
  expect(mock.allowView({}, "t3")).toBe(false);
  expect(mock.allowView(mock.instances[1]?.webContents, "t1")).toBe(false);
  expect(mock.allowView(mock.instances[1]?.webContents, "t2")).toBe(true);
  await invokeWindow(0, "windows:popout", "t1");
  expect(mock.instances).toHaveLength(3);
  expect(mock.terminals.detachView).toHaveBeenCalledWith("t1", mock.instances[0]?.webContents);
  expect(mock.construct.mock.calls[2]?.[0].webPreferences?.additionalArguments).toContain(
    "--foom-initial-session=t1",
  );
  await invokeWindow(1, "windows:sync", []);
  expect(mock.terminals.detachView).toHaveBeenCalledWith("t2", mock.instances[1]?.webContents);
  expect(await invokeWindow(2, "windows:audio-state")).toMatchObject({ enabled: false });
  await invokeWindow(2, "windows:audio-focus", "t1");
  expect(mock.workspace.focusOrchestrator).toHaveBeenCalledWith("t1");
  mock.workspace.deps?.onChange?.();
  expect(mock.ipc.sendChanged).toHaveBeenCalledTimes(3);
});

test("restores window identities and maximization with one shared scale and persists geometry only", async () => {
  mock.loadPlacements.mockResolvedValue([
    {
      id: "first",
      display: 1,
      bounds: { x: 1850, y: 1000, width: 50, height: 50 },
      maximized: true,
      scale: 150,
    },
    {
      id: "second",
      display: 1,
      bounds: { x: 20, y: 30, width: 1200, height: 900 },
      maximized: false,
      scale: 90,
    },
  ]);
  await start();
  await vi.waitFor(() => {
    expect(mock.instances).toHaveLength(2);
  });
  expect(mock.instances[0]?.maximize).toHaveBeenCalledOnce();
  for (const call of mock.construct.mock.calls)
    expect(call[0].webPreferences?.additionalArguments).toContain("--foom-window-restored=true");
  expect(mock.construct.mock.calls[0]?.[0]).toMatchObject({
    x: 840,
    y: 312,
    width: 1080,
    height: 768,
  });
  expect(mock.construct.mock.calls[1]?.[0].webPreferences?.zoomFactor).toBe(1.2);
  const store = mock.setup.deps?.store;
  expect(store).toBe(mock.settingsStore);
  expect(store?.get().interfaceScale).toBe(120);
  mock.setup.deps?.apply({ ...mock.settingsStore.get(), interfaceScale: 140 } as Settings);
  for (const window of mock.instances)
    expect(window.webContents.setZoomFactor).toHaveBeenLastCalledWith(1.4);
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  const persisted = mock.savePlacements.mock.calls[0]?.[1];
  expect(persisted?.map((placement) => placement.id)).toEqual(["first", "second"]);
  for (const placement of persisted ?? []) expect(placement).not.toHaveProperty("scale");
});

test("macOS closing the last window retains app services and activation opens another board", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("close")?.(event);
  expect(event.preventDefault).not.toHaveBeenCalled();
  mock.readyEvents.get("closed")?.();
  expect(mock.terminals.shutdown).not.toHaveBeenCalled();
  expect(mock.workspace.dispose).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(mock.savePlacements).toHaveBeenCalledWith("/test/user-data", []);
  });
  mock.appEvents.get("activate")?.(event);
  await vi.waitFor(() => {
    expect(mock.instances).toHaveLength(2);
  });
  expect(mock.terminals.addWindow).toHaveBeenCalledOnce();
  mock.appEvents.get("activate")?.(event);
  await Promise.resolve();
  expect(mock.instances).toHaveLength(2);
});

test("failed placement saves do not stop quit, and a later save can recover", async () => {
  const error = new Error("Read only profile");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.savePlacements.mockRejectedValueOnce(error);
  await start();
  mock.readyEvents.get("closed")?.();
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith("Unable to save windows:", error);
  });
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.savePlacements).toHaveBeenCalledTimes(2);
  expect(mock.savePlacements).toHaveBeenLastCalledWith("/test/user-data", []);
});

test("reports failed New Window loads and lets a subsequent window open", async () => {
  await start();
  const error = new Error("Unable to load board");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.window.loadURL.mockRejectedValueOnce(error);
  await newWindow();
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledWith("Unable to open window:", error);
  });
  await newWindow();
  expect(mock.terminals.addWindow).toHaveBeenCalledTimes(2);
});

test("app attention reveals the owning board, including minimized and windowless cases", async () => {
  const { updateAttention } = await import("../../../src/main/window/attention-badge");
  await start();
  await newWindow();
  await invokeWindow(1, "windows:sync", ["t1"]);
  const reveal = vi.mocked(updateAttention).mock.lastCall?.[3];
  if (!reveal) throw new Error("Missing attention action");
  mock.window.isMinimized.mockReturnValue(true);
  reveal("t1");
  await vi.waitFor(() => {
    expect(mock.window.webContents.send).toHaveBeenCalledWith("app-menu:session", "t1");
  });
  expect(mock.window.restore).toHaveBeenCalled();
  reveal("unshown");
  await vi.waitFor(() => {
    expect(mock.window.webContents.send).toHaveBeenCalledWith("app-menu:session", "unshown");
  });
  mock.readyEvents.get("closed")?.();
  const reopen = vi.mocked(updateAttention).mock.lastCall?.[3];
  reopen?.("t1");
  await vi.waitFor(() => {
    expect(mock.instances).toHaveLength(3);
  });
  expect(mock.construct.mock.calls[2]?.[0].webPreferences?.additionalArguments).toContain(
    "--foom-initial-session=t1",
  );
});

test("Windows attention refresh updates every live window so prior overlays clear", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const { updateAttention } = await import("../../../src/main/window/attention-badge");
  await start();
  await newWindow();
  vi.mocked(updateAttention).mockClear();
  mock.workspace.deps?.onChange?.();
  expect(vi.mocked(updateAttention).mock.calls.map((call) => call[0])).toEqual(mock.instances);
});

test("windowless About opens a board and dispatches the in-board dialog command", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  mock.readyEvents.get("closed")?.();
  const { Menu } = await import("electron");
  const template = vi.mocked(Menu).buildFromTemplate.mock.lastCall?.[0];
  const about = template
    ?.flatMap((section) => (Array.isArray(section.submenu) ? section.submenu : []))
    .find((item) => item.id === "about");
  if (!about?.click) throw new Error("Missing windowless About");
  about.click({} as Electron.MenuItem, undefined, {});
  await vi.waitFor(() => {
    expect(mock.window.webContents.send).toHaveBeenCalledWith("board:command", "about");
  });
});

test("terminal clipboard permission reads the current copy-on-select preference", async () => {
  const settings = mock.settingsStore.get();
  let enabled = false;
  vi.spyOn(mock.settingsStore, "get").mockImplementation(() => ({
    ...settings,
    copyOnSelect: enabled,
  }));
  await start();
  expect(mock.copyOnSelect()).toBe(false);
  enabled = true;
  expect(mock.copyOnSelect()).toBe(true);
  enabled = false;
  expect(mock.copyOnSelect()).toBe(false);
});

test("install recipes stay with their owner and native exit refreshes their rows once", async () => {
  await start();
  const off = vi.fn();
  mock.terminals.onExit.mockReturnValue(off);
  const finished = vi.fn();
  const launch = mock.setup.deps?.launchHostRecipe;
  const id = await launch?.(
    {
      host: "worker",
      human: true,
      recipe: { tool: "git", action: "install", distro: "debian", digest: "a".repeat(64) },
    },
    finished,
  );
  expect(id).toBe("recipe");
  expect(mock.window.webContents.send).not.toHaveBeenCalledWith("app-menu:session", "recipe");
  mock.workspace.isSettingsTerminal.mockImplementation((id) => id === "recipe");
  expect(mock.allowView(mock.window.webContents, "recipe")).toBe(true);
  expect(mock.ownsInitialRecipe("recipe")).toBe(true);
  expect(mock.ownsInitialRecipe("unregistered")).toBe(false);
  await newWindow();
  const addedBoard = mock.instances[1];
  const registration = mock.terminals.addWindow.mock.calls.find(
    ([window]) => window === addedBoard,
  );
  expect(registration?.[1]("recipe")).toBe(false);
  expect(mock.allowView(addedBoard?.webContents, "recipe")).toBe(false);
  const listener = mock.terminals.onExit.mock.calls.at(-1)?.[0];
  listener?.("other", 0);
  expect(finished).not.toHaveBeenCalled();
  listener?.("recipe", 17);
  expect(finished).toHaveBeenCalledOnce();
  expect(off).toHaveBeenCalledOnce();
});

test("host setup routes ordinary tile placement through its window and observes native exit", async () => {
  await start();
  const { Hosts } = await import("../../../src/main/setup/hosts");
  const exited = vi.spyOn(Hosts.prototype, "setupAgentExited").mockResolvedValue(undefined);
  try {
    const validate = vi.fn();
    await mock.setup.deps?.launchHostSetupAgent?.("setup-id", "codex", "Fixed brief", validate);
    expect(mock.workspace.startHostSetupAgent).toHaveBeenCalledWith(
      "setup-id",
      "codex",
      "Fixed brief",
      validate,
    );
    mock.setup.deps?.placeHostSetupAgent?.("setup-id", true);
    expect(mock.window.webContents.send).toHaveBeenLastCalledWith(
      "app-menu:session",
      "setup-id",
      true,
    );
    mock.terminals.onExit.mock.calls[0]?.[0]("setup-id", 0);
    expect(exited).toHaveBeenCalledWith("setup-id", true);
  } finally {
    exited.mockRestore();
  }
});

test.each([
  { trustOrigin: "git@forge.test:team/project.git" },
  { recipe: { tool: "agy", action: "install-plugin", distro: "debian", digest: "a".repeat(64) } },
  { recipe: { tool: "codex", action: "sign-in", distro: "debian", digest: "a".repeat(64) } },
] as const)("returns the owning Settings window’s terminal ID for %j", async (action) => {
  await start();
  const target = { host: "worker", human: true, ...action } as const;
  const id = await mock.setup.deps?.launchHostRecipe?.(target);
  expect(id).toBe("recipe");
  expect(mock.workspace.startHostRecipe).toHaveBeenCalledExactlyOnceWith(target);
  expect(mock.window.webContents.send).not.toHaveBeenCalledWith("app-menu:session", "recipe");
});

test("a Settings recipe launched during window closure is stopped before it can be reserved", async () => {
  await start();
  mock.window.isDestroyed.mockReturnValueOnce(true);
  await expect(
    mock.setup.deps?.launchHostRecipe?.({
      host: "worker",
      human: true,
      trustOrigin: "git@forge.test:team/project.git",
    }),
  ).rejects.toThrow("Settings window closed");
  expect(mock.terminals.kill).toHaveBeenCalledWith("recipe");
  expect(mock.workspace.removed).toHaveBeenCalledWith("recipe");
});

test("native close waits for starting Settings repairs and remains retryable after a failed stop", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  const launch = Promise.withResolvers<string>();
  mock.workspace.startHostRecipe.mockReturnValueOnce(launch.promise);
  const target = {
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  } as const;
  const starting = mock.setup.deps?.launchHostRecipe?.(target);
  const event = { preventDefault: vi.fn() };
  mock.windowEvents.get("close")?.(event);
  mock.windowEvents.get("close")?.(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(mock.window.webContents.send).toHaveBeenCalledWith("windows:settings-stopping", true);
  expect(mock.terminals.stop).not.toHaveBeenCalled();
  await expect(mock.setup.deps?.launchHostRecipe?.(target)).rejects.toThrow(
    "Settings window closing",
  );
  mock.terminals.stop.mockRejectedValueOnce(new Error("Stop failed"));
  launch.resolve("recipe");
  await starting;
  await vi.waitFor(() => {
    expect(mock.quitError).toHaveBeenCalledWith(
      mock.instances[0],
      expect.objectContaining({
        message: "Unable to close window",
        detail: "Could not stop a Settings repair. Please try again.",
      }),
    );
  });
  expect(mock.window.close).not.toHaveBeenCalled();
  expect(mock.window.webContents.send).toHaveBeenCalledWith("windows:settings-stopping", false);
  expect(mock.workspace.removed).not.toHaveBeenCalled();
  expect(mock.terminals.kill).not.toHaveBeenCalled();
  mock.windowEvents.get("close")?.(event);
  await vi.waitFor(() => {
    expect(mock.window.close).toHaveBeenCalledOnce();
  });
  expect(
    mock.window.webContents.send.mock.calls.filter(
      ([channel, value]) => channel === "windows:settings-stopping" && value === false,
    ),
  ).toHaveLength(2);
  expect(mock.terminals.stop).toHaveBeenCalledTimes(2);
  expect(mock.terminals.kill).toHaveBeenCalledExactlyOnceWith("recipe");
  expect(mock.workspace.removed).toHaveBeenCalledExactlyOnceWith("recipe");
});

test("a recipe that exits during startup still refreshes its rows", async () => {
  await start();
  forgeUi.rows = [
    {
      id: "recipe",
      kind: "shell",
      agent: "shell",
      repository: "/home",
      worktree: "/home",
      branch: null,
      attention: "evaluator",
      state: null,
      exited: true,
    },
  ];
  const finished = vi.fn();
  await mock.setup.deps?.launchHostRecipe?.(
    {
      host: "worker",
      human: true,
      recipe: { tool: "git", action: "install", distro: "debian", digest: "a".repeat(64) },
    },
    finished,
  );
  expect(finished).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "recipe exits before launch settles retain their code (classification fails: %s)",
  async (fails) => {
    await start();
    const off = vi.fn();
    mock.terminals.onExit.mockReturnValue(off);
    mock.workspace.startHostRecipe.mockImplementationOnce(() => {
      const exit = mock.terminals.onExit.mock.calls.at(-1)?.[0];
      for (let index = 0; index < 260; index++) exit?.(`other-${String(index)}`, 1);
      exit?.("recipe", 0);
      return Promise.resolve("recipe");
    });
    if (fails)
      mock.workspace.exited.mockImplementationOnce(() =>
        Promise.reject(new Error("classification failed")),
      );
    const finished = vi.fn();
    await mock.setup.deps?.launchHostRecipe?.(
      {
        host: "worker",
        human: true,
        recipe: { tool: "git", action: "install", distro: "debian", digest: "a".repeat(64) },
      },
      finished,
    );
    expect(mock.workspace.exited).toHaveBeenCalledExactlyOnceWith("recipe", 0);
    expect(finished).toHaveBeenCalledOnce();
    expect(off).toHaveBeenCalledOnce();
  },
);

test("a refused recipe launch releases its exit subscription", async () => {
  await start();
  const off = vi.fn();
  mock.terminals.onExit.mockReturnValue(off);
  mock.workspace.startHostRecipe.mockRejectedValueOnce(new Error("launch refused"));
  await expect(
    mock.setup.deps?.launchHostRecipe?.({ host: "worker", human: true }, vi.fn()),
  ).rejects.toThrow("launch refused");
  expect(off).toHaveBeenCalledOnce();
});

test("terminal link review uses its owning board's trusted dialog and attachment cancellation signal", async () => {
  await start();
  await newWindow();
  await vi.waitFor(() => {
    expect(mock.terminals.setLinkConfirmation).toHaveBeenCalledTimes(2);
  });
  const content: DialogContent = {
    title: "Open this link?",
    accept: "Open in browser",
    subject: "actual.example.test",
  };
  const signal = new AbortController().signal;
  for (const [contents, confirm] of mock.terminals.setLinkConfirmation.mock.calls) {
    const owner = mock.instances.find((window) => window.webContents === contents);
    if (!owner) throw new Error("Missing owning board");
    mock.message.mockResolvedValueOnce({ response: 1 });
    await expect(confirm(content, signal)).resolves.toBe(true);
    expect(mock.confirmParent).toHaveBeenLastCalledWith(owner);
    expect(mock.confirmSignal).toHaveBeenLastCalledWith(signal);
    expect(mock.message).toHaveBeenLastCalledWith(content);
    mock.message.mockResolvedValueOnce({ response: 0 });
    await expect(confirm(content, signal)).resolves.toBe(false);
  }
});

test("OSC 52 permission reads the live main-owned profile setting", async () => {
  const settings = mock.settingsStore.get();
  let enabled = false;
  vi.spyOn(mock.settingsStore, "get").mockImplementation(() => ({
    ...settings,
    terminalClipboardWrites: enabled,
  }));
  await start();
  expect(mock.clipboardWrites()).toBe(false);
  enabled = true;
  expect(mock.clipboardWrites()).toBe(true);
  enabled = false;
  expect(mock.clipboardWrites()).toBe(false);
});

test("local install clicks enforce bundled enablement, serialize launch and refresh just that agent", async () => {
  await start();
  const install = mock.setup.deps?.localAgentInstall;
  if (!install) throw new Error("Missing Settings installer");
  const available = await install(undefined);
  if (process.platform === "win32") {
    expect(available.available).toEqual([]);
    await expect(install("claude")).rejects.toThrow("unavailable");
    return;
  }
  expect(available.available).toContain("claude");
  for (const id of ["unknown", { id: "claude" }, "claude;id"])
    await expect(install(id)).rejects.toThrow("unavailable");
  mock.workspace.startLocalAgentInstall.mockRejectedValueOnce(new Error("fixture failure"));
  const failed = expect(install("claude")).rejects.toThrow("fixture failure");
  const recovering = install(undefined);
  await failed;
  expect((await recovering).activeInstall).toBeUndefined();
  expect((await install("claude")).recipeSession).toBe("local-install");
  await expect(install("codex")).rejects.toThrow("already running");
  expect(mock.window.webContents.send).not.toHaveBeenCalledWith(
    "app-menu:session",
    "local-install",
  );
  const listener = mock.terminals.onExit.mock.calls.at(-1)?.[0];
  listener?.("local-install", 7);
  expect(mock.workspace.scanAgents).toHaveBeenLastCalledWith(true, "claude");
  expect((await install("codex")).recipeSession).toBe("local-install");
});

test.skipIf(process.platform === "win32")(
  "local installation and preflight completion exclude each other for their full lifetime",
  async () => {
    await start();
    const install = mock.setup.deps?.localAgentInstall;
    const complete = mock.setup.deps?.completePreflight;
    if (!install || !complete) throw new Error("Missing setup capabilities");

    const launch = Promise.withResolvers<string>();
    mock.workspace.startLocalAgentInstall.mockReturnValueOnce(launch.promise);
    const installing = install("claude");
    const recovering = install(undefined);
    const state = setupState({ setupComplete: true });
    const save = vi.fn(() => Promise.resolve(state));
    await expect(complete(save)).rejects.toThrow("foom-error:preflight-installer-running");
    launch.resolve("local-install");
    await installing;
    await expect(recovering).resolves.toMatchObject({
      activeInstall: { agent: "claude", session: "local-install" },
    });
    await expect(complete(save)).rejects.toThrow("foom-error:preflight-installer-running");
    expect(save).not.toHaveBeenCalled();
    const listener = mock.terminals.onExit.mock.calls.at(-1)?.[0];
    listener?.("local-install", 0);
    expect((await install(undefined)).activeInstall).toBeUndefined();

    const write = Promise.withResolvers<typeof state>();
    const completing = complete(() => write.promise);
    await expect(complete(save)).rejects.toThrow("foom-error:settings-busy");
    await expect(install("codex")).rejects.toThrow("foom-error:settings-busy");
    const failed = expect(completing).rejects.toThrow("Save failed");
    write.reject(new Error("Save failed"));
    await failed;
    await expect(complete(save)).resolves.toEqual(state);
    await expect(install("codex")).resolves.toMatchObject({ recipeSession: "local-install" });
  },
);

test.skipIf(process.platform === "win32")(
  "a crashed board drains its pending installer and holds the profile lock until exit",
  async () => {
    await start();
    const install = mock.setup.deps?.localAgentInstall;
    if (!install) throw new Error("Missing installer");
    const gone = mock.windowEvents.get("render-process-gone");
    const navigate = mock.windowEvents.get("did-navigate");
    await newWindow();
    const other = mock.setup.deps;
    const launch = Promise.withResolvers<string>();
    mock.workspace.startLocalAgentInstall.mockReturnValueOnce(launch.promise);
    const installing = install("claude");
    const exit = mock.terminals.onExit.mock.calls.at(-1)?.[0];
    const event = { preventDefault: vi.fn() };
    navigate?.(event);
    mock.windowEvents.get("render-process-gone")?.(event);
    expect((await other?.localAgentInstall?.(undefined))?.activeInstall).toBeUndefined();
    expect(mock.terminals.stop).not.toHaveBeenCalled();
    const stopped = Promise.withResolvers<boolean>();
    mock.terminals.stop.mockReturnValueOnce(stopped.promise);
    gone?.(event);
    launch.resolve("local-install");
    await installing;
    await vi.waitFor(() => {
      expect(mock.terminals.stop).toHaveBeenCalledWith("local-install");
    });
    const save = vi.fn(() => Promise.resolve(setupState({ setupComplete: true })));
    await expect(other?.completePreflight?.(save)).rejects.toThrow("preflight-installer-running");
    await expect(other?.localAgentInstall?.("codex")).rejects.toThrow("already running");
    expect(mock.terminals.kill).not.toHaveBeenCalled();
    exit?.("local-install", 1);
    stopped.resolve(true);
    await vi.waitFor(() => {
      expect(mock.workspace.removed).toHaveBeenCalledWith("local-install");
    });
    expect(mock.window.close).not.toHaveBeenCalled();
    await other?.completePreflight?.(save);
    expect(save).toHaveBeenCalledOnce();
  },
);

test.skipIf(process.platform === "win32").each(["navigation", "destroy"] as const)(
  "an installer stops on owner %s even without a native close request",
  async (loss) => {
    await start();
    const install = mock.setup.deps?.localAgentInstall;
    if (!install) throw new Error("Missing installer");
    await install("claude");
    const event = { preventDefault: vi.fn() };
    mock.windowEvents.get("did-navigate")?.(event);
    expect((await install(undefined)).activeInstall?.session).toBe("local-install");
    expect(mock.terminals.stop).not.toHaveBeenCalled();
    if (loss === "destroy") {
      mock.window.isDestroyed.mockReturnValue(true);
      mock.readyEvents.get("closed")?.();
      await Promise.resolve();
      mock.window.isDestroyed.mockReturnValue(false);
    } else {
      vi.spyOn(mock.window.webContents, "getURL").mockReturnValue("about:blank");
      mock.windowEvents.get("did-navigate")?.(event);
    }
    await vi.waitFor(() => {
      expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith("local-install");
      expect(mock.workspace.removed).toHaveBeenCalledWith("local-install");
    });
  },
);

test
  .skipIf(process.platform === "win32")
  .each([
    "destroy during creation",
    "destroy",
    "navigation",
    "failed load",
    "crash",
    "reservation error",
  ] as const)(
  "failed installer stop after %s retains the lock and retries by ID until exit",
  async (loss) => {
    await start();
    const install = mock.setup.deps?.localAgentInstall;
    if (!install) throw new Error("Missing installer");
    const closed = mock.readyEvents.get("closed");
    const events = new Map(mock.windowEvents);
    await newWindow();
    const other = mock.setup.deps;
    const launch = Promise.withResolvers<string>();
    mock.workspace.startLocalAgentInstall.mockReturnValueOnce(launch.promise);
    const unsubscribe = vi.fn();
    mock.terminals.onExit.mockReturnValueOnce(unsubscribe);
    if (loss === "reservation error") {
      const { TerminalViews } = await import("../../../src/main/window/terminal-views");
      vi.spyOn(TerminalViews.prototype, "reserveSettings").mockImplementationOnce(() => {
        throw new Error("Reservation failed");
      });
    }
    const installing = install("claude");
    const exit = mock.terminals.onExit.mock.calls.at(-1)?.[0];
    if (loss !== "destroy during creation" && loss !== "reservation error") {
      launch.resolve("local-install");
      await installing;
    }
    const stopped = Promise.withResolvers<boolean>();
    mock.terminals.stop.mockRejectedValueOnce(new Error("Stop failed"));
    if (loss === "destroy during creation") {
      mock.terminals.stop.mockResolvedValueOnce(true);
      mock.terminals.kill.mockRejectedValueOnce(new Error("Removal failed"));
    } else mock.terminals.stop.mockRejectedValueOnce(new Error("Still running"));
    mock.terminals.stop.mockReturnValueOnce(stopped.promise);
    const event = { preventDefault: vi.fn() };
    mock.window.loadURL.mockClear();
    vi.useFakeTimers();
    try {
      if (loss === "destroy" || loss === "destroy during creation") {
        mock.window.isDestroyed.mockReturnValue(true);
        closed?.();
      } else if (loss === "navigation") {
        vi.spyOn(mock.window.webContents, "getURL").mockReturnValue("about:blank");
        events.get("did-navigate")?.(event);
      } else if (loss === "failed load") {
        const failed = events.get("did-fail-load");
        if (!failed) throw new Error("Missing load listener");
        Reflect.apply(failed, undefined, [event, -2, "failed", "app://bundle/index.html", true]);
      } else if (loss === "reservation error") {
        launch.resolve("local-install");
        await expect(installing).rejects.toThrow("Reservation failed");
      } else {
        mock.window.webContents.isCrashed.mockReturnValue(true);
        events.get("render-process-gone")?.(event);
      }
      if (loss === "destroy during creation") {
        launch.resolve("local-install");
        await installing;
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith("local-install");
      if (loss.startsWith("destroy")) expect(mock.window.loadURL).not.toHaveBeenCalled();
      else {
        expect(mock.window.loadURL).toHaveBeenCalledExactlyOnceWith("app://bundle/index.html");
        expect((await install(undefined)).activeInstall?.session).toBe("local-install");
      }
      const save = vi.fn(() => Promise.resolve(setupState({ setupComplete: true })));
      await expect(other?.completePreflight?.(save)).rejects.toThrow("preflight-installer-running");
      await expect(other?.localAgentInstall?.("codex")).rejects.toThrow("already running");
      await vi.advanceTimersByTimeAsync(2000);
      expect(mock.terminals.stop.mock.calls).toEqual([
        ["local-install"],
        ["local-install"],
        ["local-install"],
      ]);
      expect(mock.workspace.startLocalAgentInstall).toHaveBeenCalledOnce();
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(mock.workspace.removed).not.toHaveBeenCalled();
      await expect(other?.completePreflight?.(save)).rejects.toThrow("preflight-installer-running");
      exit?.("local-install", 1);
      stopped.resolve(true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(mock.workspace.removed).toHaveBeenCalledExactlyOnceWith("local-install");
      await other?.completePreflight?.(save);
      expect(save).toHaveBeenCalledOnce();
    } finally {
      mock.window.isDestroyed.mockReturnValue(false);
      vi.useRealTimers();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "reconciled installer removal after exit leaves no retry timer or close barrier",
  async () => {
    await start();
    const install = mock.setup.deps?.localAgentInstall;
    if (!install) throw new Error("Missing installer");
    const close = mock.windowEvents.get("close");
    const crash = mock.windowEvents.get("render-process-gone");
    await newWindow();
    await install("claude");
    const exit = mock.terminals.onExit.mock.calls.at(-1)?.[0];
    mock.terminals.stop.mockImplementationOnce(() => {
      exit?.("local-install", 129);
      return Promise.resolve(true);
    });
    mock.terminals.kill.mockRejectedValueOnce(new Error("Terminal host request timed out"));
    vi.useFakeTimers();
    try {
      crash?.({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      expect(mock.workspace.removed).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(mock.workspace.removed).toHaveBeenCalledExactlyOnceWith("local-install");
      expect(vi.getTimerCount()).toBe(0);
      const event = { preventDefault: vi.fn() };
      if (!close) throw new Error("Missing owner close handler");
      close(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(mock.terminals.removeRecipe).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("gh sign-in stays in its Settings window and binds output, clipboard and fixed browser effects", async () => {
  await start();
  const { shell, clipboard } = await import("electron");
  mock.terminals.screen.mockResolvedValue({
    lines: ["! First copy your one-time code: ABCD-1234", "Open https://evil.test/"],
    title: "Recipe",
  });
  const finished = vi.fn();
  const id = await mock.setup.deps?.launchHostRecipe?.(
    {
      host: "worker",
      human: true,
      recipe: { tool: "gh", action: "sign-in", distro: "debian", digest: "a".repeat(64) },
    },
    finished,
  );
  expect(id).toBe("recipe");
  expect(mock.window.webContents.send).not.toHaveBeenCalledWith("app-menu:session", "recipe");
  await vi.waitFor(() => {
    expect(vi.mocked(clipboard).writeText.mock.calls).toContainEqual(["ABCD-1234"]);
  });
  expect(vi.mocked(shell).openExternal.mock.calls).toContainEqual([
    "https://github.com/login/device",
  ]);
  await expect(mock.setup.deps?.githubSignIn?.("foreign", "open")).rejects.toThrow(
    "Sign-in unavailable",
  );
  expect(await mock.setup.deps?.githubSignIn?.("recipe", "read")).toMatchObject({
    phase: "waiting",
    copied: true,
    opened: true,
  });
  const output = mock.terminals.onOutput.mock.calls.at(-1)?.[0];
  const reads = mock.terminals.screen.mock.calls.length;
  output?.("other");
  expect(mock.terminals.screen).toHaveBeenCalledTimes(reads);
  output?.("recipe");
  await vi.waitFor(() => {
    expect(mock.terminals.screen).toHaveBeenCalledTimes(reads + 1);
  });
  mock.terminals.onExit.mock.calls.at(-1)?.[0]("recipe", 0);
  await vi.waitFor(async () => {
    expect(await mock.setup.deps?.githubSignIn?.("recipe", "read")).toMatchObject({
      phase: "done",
      code: undefined,
    });
  });
  expect(finished).toHaveBeenCalledOnce();
});

test("gh Cancel retains its session after a refused stop and clears only its own clipboard code on retry", async () => {
  await start();
  const { clipboard } = await import("electron");
  mock.terminals.screen.mockResolvedValue({
    lines: ["! First copy your one-time code: ABCD-1234"],
    title: "Recipe",
  });
  vi.mocked(clipboard).readText.mockResolvedValue("ABCD-1234");
  const id = await mock.setup.deps?.launchHostRecipe?.(
    {
      host: "worker",
      human: true,
      recipe: { tool: "gh", action: "sign-in", distro: "debian", digest: "a".repeat(64) },
    },
    vi.fn(),
  );
  expect(id).toBe("recipe");
  await vi.waitFor(() => {
    expect(vi.mocked(clipboard).writeText.mock.calls).toContainEqual(["ABCD-1234"]);
  });
  mock.terminals.stop.mockResolvedValueOnce(false);
  await expect(mock.setup.deps?.githubSignIn?.("recipe", "cancel")).rejects.toThrow(
    "Unable to stop sign-in",
  );
  expect(vi.mocked(clipboard).clear.mock.calls).toHaveLength(0);
  await expect(mock.setup.deps?.githubSignIn?.("recipe", "cancel")).resolves.toMatchObject({
    phase: "cancelled",
    code: undefined,
  });
  expect(mock.terminals.stop).toHaveBeenCalledTimes(2);
  expect(vi.mocked(clipboard).clear.mock.calls).toHaveLength(1);
});
