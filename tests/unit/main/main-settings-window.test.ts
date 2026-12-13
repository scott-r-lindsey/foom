import { expect, test, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../../src/main/setup/settings";
import { invokeWindow, mock, quitting, start } from "./main-fixture";

const settingsUrl = "app://bundle/settings.html";

test("creates and reuses the Settings owner with a role-specific page and preload", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  await invokeWindow(0, "settings:open", "terminal");
  expect(mock.instances).toHaveLength(2);
  expect(mock.window.loadURL).toHaveBeenLastCalledWith(settingsUrl);
  const options = mock.construct.mock.lastCall?.[0];
  expect(options?.title).toBe("Foom Settings");
  expect(options?.width).toBe(912);
  expect(options?.height).toBe(852);
  expect(options?.webPreferences?.preload).toMatch(/settings\.js$/u);
  expect(options?.webPreferences?.contextIsolation).toBe(true);
  expect(options?.webPreferences?.sandbox).toBe(true);
  expect(options?.webPreferences?.nodeIntegration).toBe(false);
  expect(mock.window.webContents.send).toHaveBeenCalledWith("settings:section", "terminal");
  await expect(invokeWindow(1, "settings:route")).resolves.toBe("terminal");
  await expect(invokeWindow(1, "settings:route", "terminal")).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await invokeWindow(1, "settings:remember-section", "appearance");
  await invokeWindow(0, "settings:open");
  await expect(invokeWindow(1, "settings:route")).resolves.toBe("appearance");
  await expect(invokeWindow(0, "settings:route")).rejects.toThrow("foom-error:operation-failed");
  await expect(invokeWindow(1, "settings:open")).rejects.toThrow("foom-error:operation-failed");
  await expect(invokeWindow(0, "settings:open", "unknown")).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await expect(invokeWindow(1, "settings:remember-section", "unknown")).rejects.toThrow(
    "foom-error:operation-failed",
  );
  expect(mock.instances).toHaveLength(2);
});

test("the Settings window uses its own restored normal geometry", async () => {
  await start();
  mock.window.isMinimized.mockReturnValueOnce(true);
  mock.loadPlacements.mockResolvedValueOnce([
    {
      id: "settings",
      display: 1,
      bounds: { x: 20, y: 80, width: 880, height: 750 },
      maximized: true,
    },
  ]);
  await invokeWindow(0, "settings:open", "hosts");
  expect(mock.loadPlacements).toHaveBeenLastCalledWith("/test/user-data", "settings-window.json");
  expect(mock.construct).toHaveBeenLastCalledWith(
    expect.objectContaining({
      x: 20,
      y: 80,
      width: 880,
      height: 750,
    }),
  );
  expect(mock.instances[1]?.maximize).toHaveBeenCalledOnce();
  expect(mock.window.restore).toHaveBeenCalled();
});

test("a config confirmation queued by Settings cannot start after its document leaves", async () => {
  await start();
  await invokeWindow(0, "settings:open", "config");
  const createConfirmation = mock.attachConfig.mock.lastCall?.[5]?.argumentConfirmation;
  if (!createConfirmation) throw new Error("Missing Settings config confirmation");
  const original = createConfirmation();
  const disclosure = { title: "Allow agent launch arguments?", accept: "Allow" };
  mock.message.mockResolvedValue({ response: 1 });
  await expect(original(disclosure)).resolves.toBe(true);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(mock.instances[1]);
  const signal = mock.confirmSignal.mock.lastCall?.[0];
  const navigation = {
    preventDefault: vi.fn(),
    isMainFrame: true,
    isSameDocument: false,
  };
  contentsEvent("did-navigate")(navigation);
  expect(signal?.aborted).toBe(true);
  await expect(original(disclosure)).resolves.toBe(false);
  const reloaded = createConfirmation();
  await expect(reloaded(disclosure)).resolves.toBe(true);
  ownerEvent("close")({ preventDefault: vi.fn() });
  await expect(reloaded(disclosure)).resolves.toBe(false);
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  });
});

test("section opens fail when the Settings owner commits to close", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  const decision = Promise.withResolvers<undefined>();
  const saving = Promise.withResolvers<undefined>();
  mock.pendingDecision.mockReturnValueOnce(decision.promise);
  mock.savePlacements.mockReturnValueOnce(saving.promise);
  mock.pendingDecision.mockClear();
  const opening = invokeWindow(0, "settings:open", "sound");
  const refused = expect(opening).rejects.toThrow("foom-error:operation-failed");
  const config = mock.attachConfig.mock.lastCall?.[5];
  expect(config?.acceptsDecision()).toBe(true);
  await vi.waitFor(() => {
    expect(mock.pendingDecision).toHaveBeenCalled();
  });
  ownerEvent("close")({ preventDefault: vi.fn() });
  try {
    await vi.waitFor(() => {
      expect(mock.savePlacements).toHaveBeenCalled();
    });
    expect(config?.acceptsDecision()).toBe(false);
    decision.resolve(undefined);
    await refused;
    await expect(invokeWindow(0, "settings:open", "appearance")).rejects.toThrow(
      "foom-error:operation-failed",
    );
    expect(mock.window.webContents.send).not.toHaveBeenCalledWith("settings:section", "sound");
    expect(mock.window.webContents.send).not.toHaveBeenCalledWith("settings:section", "appearance");
  } finally {
    decision.resolve(undefined);
    saving.resolve(undefined);
  }
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  });
});

function ownerEvent(name: string) {
  const action = mock.window.on.mock.calls.findLast(([event]) => event === name)?.[1];
  if (!action) throw new Error(`Missing native listener for ${name}`);
  return action;
}

function contentsEvent(name: string) {
  const action = mock.window.webContents.on.mock.calls.findLast(([event]) => event === name)?.[1];
  if (!action) throw new Error(`Missing web contents listener for ${name}`);
  return action;
}

test("Settings retains its bounds, declines navigation and restores its opener after closing", async () => {
  await start();
  const boardListeners = mock.window.once.mock.calls.length;
  await invokeWindow(0, "settings:open");
  const board = mock.instances[0];
  if (!board) throw new Error("Missing board");
  const event = { preventDefault: vi.fn() };
  contentsEvent("will-navigate")(event);
  contentsEvent("will-attach-webview")(event);
  ownerEvent("page-title-updated")(event);
  expect(event.preventDefault).toHaveBeenCalledTimes(3);
  expect(mock.window.webContents.setWindowOpenHandler.mock.lastCall?.[0]()).toEqual({
    action: "deny",
  });
  ownerEvent("resize")(event);
  await invokeWindow(1, "settings:close");
  await vi.waitFor(() => {
    expect(mock.window.close).toHaveBeenCalled();
  });
  ownerEvent("close")(event);
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalled();
  });
  expect(mock.savePlacements).toHaveBeenLastCalledWith(
    "/test/user-data",
    [
      {
        id: "settings",
        display: 1,
        bounds: mock.window.getNormalBounds(),
        maximized: false,
        scale: 120,
        baseContentSize: { width: 900, height: 640 },
      },
    ],
    "settings-window.json",
    true,
  );
  for (const [name, close] of mock.window.once.mock.calls.slice(boardListeners))
    if (name === "closed") close();
  expect(board.webContents.send).toHaveBeenCalledWith("settings:closed");
});

test("Settings waits for a pending decision before showing its restored maximized window", async () => {
  await start();
  mock.window.show.mockClear();
  mock.window.focus.mockClear();
  mock.loadPlacements.mockResolvedValueOnce([
    {
      id: "settings",
      display: 1,
      bounds: { x: 20, y: 80, width: 880, height: 750 },
      maximized: true,
    },
  ]);
  const decision = Promise.withResolvers<undefined>();
  mock.pendingDecision.mockReturnValueOnce(decision.promise);
  const opening = invokeWindow(0, "settings:open");
  await vi.waitFor(() => {
    expect(mock.pendingDecision).toHaveBeenCalled();
  });
  const settings = mock.instances[1];
  expect(settings?.maximize).not.toHaveBeenCalled();
  expect(settings?.show).not.toHaveBeenCalled();
  expect(settings?.focus).not.toHaveBeenCalled();
  decision.resolve(undefined);
  await opening;
  expect(settings?.maximize).toHaveBeenCalledOnce();
  expect(settings?.show).toHaveBeenCalledOnce();
  expect(settings?.focus).toHaveBeenCalledOnce();
});

test("a Settings open expires while a trusted decision remains pending", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  const settings = mock.instances[1];
  settings?.show.mockClear();
  const decision = Promise.withResolvers<undefined>();
  mock.pendingDecision.mockReturnValue(decision.promise);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const opening = expect(invokeWindow(0, "settings:open")).rejects.toThrow(
      "foom-error:operation-failed",
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await opening;
    expect(settings?.show).not.toHaveBeenCalled();
    mock.pendingDecision.mockReturnValue(undefined);
    decision.resolve(undefined);
    await invokeWindow(0, "settings:open");
    expect(settings?.show).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

test("confirmed quit preserves hidden Settings geometry and rejects the pending open", async () => {
  await start();
  mock.window.show.mockClear();
  mock.terminals.runningCount = 1;
  const loaded = Promise.withResolvers<undefined>();
  mock.window.loadURL.mockReturnValueOnce(loaded.promise);
  const opening = expect(invokeWindow(0, "settings:open")).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await vi.waitFor(() => {
    expect(mock.window.loadURL).toHaveBeenLastCalledWith(settingsUrl);
  });
  const answer = Promise.withResolvers<{ response: number }>();
  mock.message.mockReturnValueOnce(answer.promise);
  mock.savePlacements.mockClear();
  quitting();
  loaded.resolve(undefined);
  answer.resolve({ response: 1 });
  await opening;
  expect(mock.quit).toHaveBeenCalledOnce();
  expect(mock.instances[1]?.show).not.toHaveBeenCalled();
  expect(mock.savePlacements).toHaveBeenCalledOnce();
});

test("closing Settings returns focus to a presented confirmation", async () => {
  await start();
  const boardListeners = mock.window.once.mock.calls.length;
  await invokeWindow(0, "settings:open");
  const board = mock.instances[0];
  if (!board) throw new Error("Missing board");
  board.focus.mockClear();
  board.webContents.focus.mockClear();
  mock.restorePresentedFocus.mockReturnValueOnce(true);
  for (const [name, close] of mock.window.once.mock.calls.slice(boardListeners))
    if (name === "closed") close();
  expect(mock.restorePresentedFocus).toHaveBeenCalledOnce();
  expect(board.focus).not.toHaveBeenCalled();
  expect(board.webContents.focus).not.toHaveBeenCalled();
  expect(board.webContents.send).not.toHaveBeenCalledWith("settings:closed");
});

test("Settings uses native reload and zoom shortcuts while preserving the app window", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  const event = { preventDefault: vi.fn() };
  const shortcut = contentsEvent("before-input-event");
  const mac = process.platform === "darwin";
  const key = (code: string, shift: boolean) => ({
    key: code,
    type: "keyDown" as const,
    alt: false,
    control: !mac,
    meta: mac,
    code,
    shift,
  });
  shortcut(event, key("KeyR", false));
  await vi.waitFor(() => {
    expect(mock.window.webContents.reload).toHaveBeenCalledOnce();
  });
  shortcut(event, key("KeyR", true));
  await vi.waitFor(() => {
    expect(mock.window.webContents.reloadIgnoringCache).toHaveBeenCalledOnce();
  });
  shortcut(event, key("Comma", !mac));
  for (const code of ["Equal", "Minus", "Digit0"]) shortcut(event, key(code, !mac));
  const blocked = { ...event, defaultPrevented: true };
  shortcut(blocked, key("KeyQ", !mac));
  shortcut(event, key("KeyQ", mac));
  expect(mock.quit).not.toHaveBeenCalled();
  shortcut(event, key("KeyQ", !mac));
  expect(mock.quit).toHaveBeenCalledTimes(mac ? 0 : 1);
  expect(mock.setupIpc.zoom.mock.calls).toEqual([["in"], ["out"], ["reset"]]);
  expect(mock.window.destroy).not.toHaveBeenCalled();
});

test("a pending recipe stop decision lets Settings writes continue", async () => {
  await start();
  await invokeWindow(0, "settings:open", "sound");
  mock.workspace.startHostRecipe.mockResolvedValueOnce("t1");
  await mock.setup.deps?.launchHostRecipe?.({
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  });
  const dispatcher = mock.attachSetup.mock.calls[1]?.[4];
  if (!dispatcher) throw new Error("Missing Settings permissions");
  const decision = Promise.withResolvers<{ response: number }>();
  mock.message.mockReturnValueOnce(decision.promise);
  ownerEvent("close")({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(mock.message).toHaveBeenCalledOnce();
  });
  expect(dispatcher.allowed("setup:edit-sound", [{ alertVolume: 0.02 }])).toBe(true);
  expect(dispatcher.allowed("setup:save", [{ terminalFontSize: 18 }])).toBe(true);
  decision.resolve({ response: 0 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(dispatcher.allowed("setup:edit-sound", [{ alertVolume: 0.02 }])).toBe(true);
  expect(mock.terminals.stop).not.toHaveBeenCalled();
});

test("declining a recipe stop keeps Settings open and confirmation cancels enrollment before host exit", async () => {
  await start();
  await invokeWindow(0, "settings:open", "hosts");
  mock.workspace.startHostRecipe.mockResolvedValueOnce("t1");
  await mock.setup.deps?.launchHostRecipe?.({
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  });
  const close = ownerEvent("close");
  const event = { preventDefault: vi.fn() };
  const setup = mock.attachSetup.mock.calls[1]?.[1];
  const dispatcher = mock.attachSetup.mock.calls[1]?.[4];
  if (!setup || !dispatcher) throw new Error("Missing Settings owner");
  const cancelHostTrust = vi.spyOn(setup, "cancelHostTrust");
  const cancelCodeScan = vi.spyOn(setup, "cancelCodeScan");
  close(event);
  await vi.waitFor(() => {
    expect(mock.message).toHaveBeenCalledExactlyOnceWith({
      title: "Stop the install?",
      accept: "Stop",
      cancel: "Keep open",
    });
  });
  expect(mock.terminals.stop).not.toHaveBeenCalled();
  expect(mock.window.destroy).not.toHaveBeenCalled();
  expect(cancelHostTrust).not.toHaveBeenCalled();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await invokeWindow(1, "settings:route");
  const stopping = Promise.withResolvers<boolean>();
  mock.terminals.stop.mockReturnValueOnce(stopping.promise);
  mock.message.mockResolvedValueOnce({ response: 1 });
  close(event);
  await vi.waitFor(() => {
    expect(mock.window.webContents.send).toHaveBeenCalledWith("settings:flush-edits", 1);
  });
  expect(cancelHostTrust).toHaveBeenCalledOnce();
  expect(cancelCodeScan).toHaveBeenCalledOnce();
  expect(mock.terminals.stop).not.toHaveBeenCalled();
  expect(dispatcher.allowed("setup:edit-sound", [{ alertVolume: 0.02 }])).toBe(true);
  expect(dispatcher.allowed("setup:hosts", [{ action: "add", host: "worker" }])).toBe(false);
  await invokeWindow(1, "settings:edits-flushed", 1);
  await vi.waitFor(() => {
    expect(mock.errorBox).not.toHaveBeenCalled();
    expect(mock.terminals.suspendViews).toHaveBeenCalled();
    expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith("t1");
  });
  expect(mock.window.destroy).not.toHaveBeenCalled();
  expect(dispatcher.allowed("setup:edit-sound", [{ alertVolume: 0.02 }])).toBe(false);
  expect(dispatcher.allowed("setup:save", [{ terminalFontSize: 18 }])).toBe(false);
  expect(cancelHostTrust).toHaveBeenCalledBefore(mock.terminals.stop);
  stopping.resolve(true);
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  });
  expect(mock.terminals.kill).toHaveBeenCalledExactlyOnceWith("t1");
});

test.each(["last board close", "app quit"])(
  "%s cancels pending setup and drains Settings Sound before saving geometry",
  async (action) => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    mock.terminals.runningCount = 1;
    await start();
    const closeBoard = ownerEvent("close");
    await invokeWindow(0, "settings:open", "sound");
    await invokeWindow(1, "settings:route");
    const setup = mock.attachSetup.mock.calls[1]?.[1];
    const dispatcher = mock.attachSetup.mock.calls[1]?.[4];
    if (!setup || !dispatcher) throw new Error("Missing Settings owner");
    const cancelHostTrust = vi.spyOn(setup, "cancelHostTrust");
    const cancelCodeScan = vi.spyOn(setup, "cancelCodeScan");
    const confirmation = Promise.withResolvers<{ response: number }>();
    mock.message.mockReturnValueOnce(confirmation.promise);
    const geometry = Promise.withResolvers<undefined>();
    mock.savePlacements.mockClear().mockReturnValueOnce(geometry.promise);
    const alertEdit = { alertVolume: 0.02 };

    if (action === "last board close") closeBoard({ preventDefault: vi.fn() });
    else quitting();
    expect(mock.message).toHaveBeenCalledWith(
      expect.objectContaining({ accept: "Stop all and quit" }),
    );
    expect(cancelHostTrust).not.toHaveBeenCalled();
    expect(cancelCodeScan).not.toHaveBeenCalled();
    expect(dispatcher.allowed("setup:edit-sound", [alertEdit])).toBe(true);
    confirmation.resolve({ response: 1 });
    await vi.waitFor(() => {
      expect(mock.window.webContents.send).toHaveBeenCalledWith("settings:flush-edits", 1);
    });
    expect(cancelHostTrust).toHaveBeenCalledOnce();
    expect(cancelCodeScan).toHaveBeenCalledOnce();
    expect(dispatcher.allowed("setup:edit-sound", [alertEdit])).toBe(true);
    expect(dispatcher.allowed("setup:hosts", [{ action: "add", host: "worker" }])).toBe(false);
    expect(mock.savePlacements).not.toHaveBeenCalled();
    await invokeWindow(1, "settings:edits-flushed", 1);
    await vi.waitFor(() => {
      expect(mock.savePlacements).toHaveBeenCalledOnce();
    });
    expect(dispatcher.allowed("setup:edit-sound", [alertEdit])).toBe(false);
    expect(mock.terminals.shutdown).not.toHaveBeenCalled();
    geometry.resolve(undefined);
    await vi.waitFor(() => {
      expect(mock.quit).toHaveBeenCalledOnce();
    });
  },
);

test("failed Settings navigation can be retried with a fresh window", async () => {
  await start();
  mock.window.loadURL.mockRejectedValueOnce(new Error("navigation failed"));
  await expect(invokeWindow(0, "settings:open")).rejects.toThrow("foom-error:operation-failed");
  expect(mock.window.destroy).toHaveBeenCalledOnce();
  const closed = mock.window.once.mock.calls.filter(([name]) => name === "closed").at(-1)?.[1];
  closed?.();
  await invokeWindow(0, "settings:open", "terminal");
  expect(mock.instances).toHaveLength(3);
});

test("a lost Settings renderer drains its recipe without opening a stop prompt", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  mock.workspace.startHostRecipe.mockResolvedValueOnce("t1");
  await mock.setup.deps?.launchHostRecipe?.({
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  });
  contentsEvent("render-process-gone")({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(mock.errorBox).not.toHaveBeenCalled();
    expect(mock.terminals.suspendViews).toHaveBeenCalled();
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  });
  expect(mock.message).not.toHaveBeenCalled();
  expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith("t1");
});

test("reopening after a cancelled quit waits for the crashed Settings owner's recipe", async () => {
  await start();
  const boardListeners = mock.window.once.mock.calls.length;
  await invokeWindow(0, "settings:open");
  const settings = mock.instances[1];
  if (!settings) throw new Error("Missing Settings window");
  mock.workspace.startHostRecipe.mockResolvedValueOnce("t1");
  await mock.setup.deps?.launchHostRecipe?.({
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  });
  mock.terminals.runningCount = 1;
  const quitAnswer = Promise.withResolvers<{ response: number }>();
  mock.message.mockReturnValueOnce(quitAnswer.promise);
  quitting();
  await vi.waitFor(() => {
    expect(mock.message).toHaveBeenCalledOnce();
  });
  contentsEvent("render-process-gone")({ preventDefault: vi.fn() });
  expect(mock.terminals.stop).not.toHaveBeenCalled();
  await expect(invokeWindow(0, "settings:open")).rejects.toThrow("foom-error:operation-failed");
  quitAnswer.resolve({ response: 0 });
  await new Promise<void>((resolve) => setImmediate(resolve));

  const stopping = Promise.withResolvers<boolean>();
  mock.terminals.stop.mockReturnValueOnce(stopping.promise);
  settings.destroy.mockImplementationOnce(() => {
    settings.isDestroyed = vi.fn(() => true);
    for (const [name, close] of mock.window.once.mock.calls.slice(boardListeners))
      if (name === "closed") close();
  });
  const opening = invokeWindow(0, "settings:open");
  void opening.catch(() => {});
  await vi.waitFor(() => {
    expect(mock.terminals.stop).toHaveBeenCalledExactlyOnceWith("t1");
  });
  expect(mock.instances).toHaveLength(2);
  expect(mock.window.destroy).not.toHaveBeenCalled();
  const reopening = invokeWindow(0, "settings:open", "appearance");
  stopping.resolve(true);
  await Promise.all([opening, reopening]);
  expect(mock.terminals.kill).toHaveBeenCalledExactlyOnceWith("t1");
  expect(mock.window.destroy).toHaveBeenCalledOnce();
  expect(mock.instances).toHaveLength(3);
});

test("the board loses preflight edits when setup completes while Settings keeps its scoped controls", async () => {
  const preferences = mock.settingsStore.get();
  const profile = vi.spyOn(mock.settingsStore, "get").mockReturnValue({
    ...preferences,
    setupComplete: false,
  });
  await start();
  await invokeWindow(0, "settings:open");
  const board = mock.attachSetup.mock.calls[0]?.[4];
  const settings = mock.attachSetup.mock.calls[1]?.[4];
  if (!board || !settings) throw new Error("Missing permission rule for window");
  expect(board.allowed("setup:state", [])).toBe(true);
  expect(board.allowed("setup:edit-sound", [{ muted: true }])).toBe(true);
  expect(board.allowed("setup:save", [null])).toBe(false);
  expect(board.allowed("setup:save", [{ setupComplete: false }])).toBe(false);
  expect(board.allowed("setup:save", [{ agents: { codex: true }, setupComplete: true }])).toBe(
    true,
  );
  expect(board.allowed("setup:save", [{ terminalFontSize: 18 }])).toBe(false);
  expect(board.allowed("setup:save", [{ panelColor: "plain" }])).toBe(true);
  expect(board.allowed("setup:edit-repositories", [])).toBe(false);
  expect(board.allowed("setup:apply-repositories", [])).toBe(true);
  expect(board.allowed("setup:hosts", [{ action: "list" }])).toBe(false);
  expect(board.allowed("setup:edit-arguments", [])).toBe(true);
  expect(board.allowed("setup:edit-agent", [])).toBe(true);
  expect(settings.allowed("setup:save", [{ setupComplete: true }])).toBe(false);
  expect(settings.allowed("setup:save", [{ terminalFontSize: 18 }])).toBe(true);
  expect(settings.allowed("setup:hosts", [{ action: "list" }])).toBe(true);
  expect(settings.allowed("setup:edit-repositories", [])).toBe(true);
  expect(settings.allowed("setup:apply-repositories", [])).toBe(false);
  profile.mockReturnValue({ ...preferences, setupComplete: true });
  expect(board.allowed("setup:edit-arguments", [])).toBe(false);
  expect(board.allowed("setup:edit-agent", [])).toBe(false);
  expect(board.allowed("setup:save", [{ agents: { codex: true } }])).toBe(false);
  expect(board.allowed("setup:save", [{ interfaceScale: 110 }])).toBe(true);
  expect(board.allowed("setup:save", [{ panelColor: "plain" }])).toBe(false);
});

test("Settings actions and terminal placement use the originating owners", async () => {
  await start();
  await invokeWindow(0, "settings:open", "agents");
  const settings = mock.instances[1];
  const board = mock.instances[0];
  const setup = mock.setup.deps;
  if (!settings || !board || !setup) throw new Error("Missing Settings or its opener");
  mock.message.mockResolvedValue({ response: 1 });
  for (const [scope, subject] of [
    ["global", "All machines"],
    ["local", "This computer"],
    ["host:worker", "worker"],
  ] as const) {
    await expect(setup.confirmBypass?.("codex", ["--fixture"], scope)).resolves.toBe(true);
    expect(mock.message).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Allow Full access for Codex?", subject }),
    );
  }
  await expect(setup.confirmBypass?.("codex", ["--fixture"])).resolves.toBe(true);
  expect(mock.message).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "Save bypass defaults for Codex?" }),
  );
  expect(mock.confirmParent).toHaveBeenLastCalledWith(settings);
  await expect(
    setup.confirmHostKey?.(
      { title: "Trust host key?", accept: "Trust host key" },
      new AbortController().signal,
    ),
  ).resolves.toBe("accepted");
  expect(mock.confirmParent).toHaveBeenLastCalledWith(settings);
  await expect(
    setup.confirmRemoteSessions?.(
      { title: "Remove host?", accept: "Remove" },
      new AbortController().signal,
    ),
  ).resolves.toBe(true);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(settings);
  setup.placeHostSetupAgent?.("ordinary-agent", true);
  await vi.waitFor(() => {
    expect(board.webContents.send).toHaveBeenCalledWith("app-menu:session", "ordinary-agent", true);
  });
  await invokeWindow(1, "settings:config-launchers");
  expect(board.webContents.send).toHaveBeenCalledWith("settings:config-launchers");
  await expect(invokeWindow(0, "settings:config-launchers")).rejects.toThrow(
    "foom-error:operation-failed",
  );
});

test("the macOS menu opens Settings without a board and quit only saves Settings geometry", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  mock.readyEvents.get("closed")?.();
  const { Menu } = await import("electron");
  const menu = vi.mocked(Menu).buildFromTemplate.mock.lastCall?.[0];
  const foom = menu?.find((entry) => entry.label === "Foom");
  const settings = Array.isArray(foom?.submenu)
    ? foom.submenu.find((entry) => entry.id === "settings")
    : undefined;
  if (!settings?.click) throw new Error("The windowless menu has no Settings command");
  Reflect.apply(settings.click, undefined, []);
  await vi.waitFor(() => {
    expect(mock.window.loadURL).toHaveBeenLastCalledWith(settingsUrl);
    expect(mock.window.show).toHaveBeenCalledTimes(2);
  });
  expect(mock.instances).toHaveLength(2);
  quitting();
  await vi.waitFor(() => {
    expect(mock.quit).toHaveBeenCalledOnce();
  });
  expect(mock.saveWindowSize).not.toHaveBeenCalled();
  expect(mock.savePlacements).toHaveBeenLastCalledWith(
    "/test/user-data",
    [
      {
        id: "settings",
        display: 1,
        bounds: mock.window.getNormalBounds(),
        maximized: false,
        scale: 120,
        baseContentSize: { width: 900, height: 640 },
      },
    ],
    "settings-window.json",
    true,
  );
});

test("applying Settings theme and zoom updates both windows without changing their roles", async () => {
  await start();
  await invokeWindow(0, "settings:open", "appearance");
  const setup = mock.setup.deps;
  if (!setup) throw new Error("Missing settings apply callback");
  mock.window.setBackgroundColor.mockClear();
  const settings = {
    ...DEFAULT_SETTINGS,
    setupComplete: true,
    interfaceTheme: "eclipse-dark" as const,
    interfaceScale: 130,
  };
  setup.apply(settings);
  expect(mock.window.webContents.setZoomFactor).toHaveBeenCalledTimes(2);
  expect(mock.window.webContents.setZoomFactor).toHaveBeenLastCalledWith(1.3);
  expect(mock.theme.themeSource).toBe("dark");
  expect(mock.window.setBackgroundColor).toHaveBeenCalledTimes(2);
  setup.apply(settings);
  expect(mock.window.webContents.setZoomFactor).toHaveBeenCalledTimes(2);
});

test("Settings keeps its window usable if a geometry save fails and retries on the next move", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mock.savePlacements.mockRejectedValueOnce(new Error("disk busy"));
  const event = { preventDefault: vi.fn() };
  ownerEvent("move")(event);
  await vi.waitFor(() => {
    expect(warn).toHaveBeenCalledWith("Unable to save Settings window position");
  });
  const moved = { x: 30, y: 60, width: 710, height: 630 };
  mock.window.getNormalBounds.mockReturnValueOnce(moved);
  ownerEvent("resize")(event);
  await vi.waitFor(() => {
    expect(mock.savePlacements).toHaveBeenLastCalledWith(
      "/test/user-data",
      [
        {
          id: "settings",
          display: 1,
          bounds: moved,
          maximized: false,
          scale: 120,
          baseContentSize: { width: 900, height: 640 },
        },
      ],
      "settings-window.json",
      true,
    );
  });
  expect(mock.window.destroy).not.toHaveBeenCalled();
});

test("Settings refuses unused native input and honors the macOS window close shortcut", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  await invokeWindow(0, "settings:open");
  const event = { preventDefault: vi.fn() };
  const shortcut = contentsEvent("before-input-event");
  const meta = {
    key: "w",
    code: "KeyW",
    type: "keyDown" as const,
    control: false,
    meta: true,
    shift: false,
    alt: false,
  };
  shortcut(event, { ...meta, type: "keyUp" });
  shortcut(event, { ...meta, alt: true });
  shortcut(event, { ...meta, control: true });
  shortcut(event, { ...meta, shift: true });
  expect(event.preventDefault).not.toHaveBeenCalled();
  shortcut(event, meta);
  expect(mock.window.close).toHaveBeenCalledOnce();
  shortcut(event, { ...meta, key: "+", code: "Equal", shift: true });
  expect(mock.setupIpc.zoom).toHaveBeenCalledExactlyOnceWith("in");
});

test("Settings handles native Linux copy and all three keypad zoom shortcuts", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await start();
  await invokeWindow(0, "settings:open");
  const event = { preventDefault: vi.fn() };
  const shortcut = contentsEvent("before-input-event");
  const input = {
    type: "keyDown" as const,
    control: true,
    meta: false,
    shift: true,
    alt: false,
  };
  shortcut(event, { ...input, key: "c", code: "KeyC", shift: false });
  expect(event.preventDefault).not.toHaveBeenCalled();
  shortcut(event, { ...input, key: "C", code: "KeyC" });
  expect(mock.window.webContents.copy).toHaveBeenCalledOnce();
  shortcut(event, { ...input, key: "+", code: "NumpadAdd" });
  shortcut(event, { ...input, key: "-", code: "NumpadSubtract" });
  shortcut(event, { ...input, key: "0", code: "Numpad0" });
  expect(mock.setupIpc.zoom.mock.calls).toEqual([["in"], ["out"], ["reset"]]);
  expect(event.preventDefault).toHaveBeenCalledTimes(4);
});

test("a failed recipe stop leaves Settings open and the same owner can retry", async () => {
  await start();
  await invokeWindow(0, "settings:open", "hosts");
  const setup = mock.setup.deps;
  if (!setup) throw new Error("Missing Settings owner");
  mock.workspace.startHostRecipe.mockResolvedValueOnce("t1");
  const recipe = await setup.launchHostRecipe?.({
    host: "worker",
    human: true,
    trustOrigin: "git@forge.test:team/project.git",
  });
  expect(recipe).toBe("t1");
  await expect(invokeWindow(1, "settings:recipes")).resolves.toMatchObject({
    terminals: [{ id: "t1" }],
  });
  await expect(invokeWindow(1, "settings:recipes", "other-owner")).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await expect(invokeWindow(1, "settings:close", true)).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await expect(invokeWindow(1, "settings:config-launchers", true)).rejects.toThrow(
    "foom-error:operation-failed",
  );
  mock.message.mockResolvedValue({ response: 1 });
  mock.terminals.stop.mockRejectedValueOnce(new Error("Fixture exit failed"));
  const event = { preventDefault: vi.fn() };
  const close = ownerEvent("close");
  close(event);
  await vi.waitFor(() => {
    expect(mock.quitError).toHaveBeenCalledWith(
      mock.instances[1],
      expect.objectContaining({
        message: "Unable to close window",
        detail: "Could not stop a Settings repair. Please try again.",
      }),
    );
  });
  expect(mock.window.destroy).not.toHaveBeenCalled();
  expect(mock.terminals.kill).not.toHaveBeenCalled();
  close(event);
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalledOnce();
    expect(mock.terminals.kill).toHaveBeenCalledExactlyOnceWith("t1");
  });
});

test("Settings waits for accepted writes and a failed queued write does not block the next", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  const dispatcher = mock.attachSetup.mock.calls[1]?.[4];
  if (!dispatcher) throw new Error("Missing Settings dispatcher");
  const writing = Promise.withResolvers<string>();
  const started = vi.fn();
  const first = dispatcher.serialize(() => writing.promise);
  const second = dispatcher.serialize(() => {
    started();
    return Promise.resolve("saved");
  });
  expect(started).not.toHaveBeenCalled();
  const close = ownerEvent("close");
  close({ preventDefault: vi.fn() });
  await expect(Promise.resolve().then(() => mock.window.destroy.mock.calls.length)).resolves.toBe(
    0,
  );
  writing.reject(new Error("Fixture write failed"));
  await expect(first).rejects.toThrow("Fixture write failed");
  await expect(second).resolves.toBe("saved");
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  });
});

test("the focused Settings menu can open the manual and keeps Settings available", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await start();
  await invokeWindow(0, "settings:open");
  ownerEvent("focus")({ preventDefault: vi.fn() });
  const { Menu } = await import("electron");
  const sections = vi.mocked(Menu).buildFromTemplate.mock.lastCall?.[0] ?? [];
  const items = sections.flatMap(({ submenu }) => (Array.isArray(submenu) ? submenu : []));
  const click = (id: string) => {
    const item = items.find((item) => item.id === id);
    if (!item?.click) throw new Error(`Missing menu item ${id}`);
    Reflect.apply(item.click, undefined, []);
  };
  click("settings");
  await vi.waitFor(() => {
    expect(mock.window.focus.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
  expect(mock.instances).toHaveLength(2);
  const { PreviewPlacement } = await import("../../../src/main/previews/placement");
  const place = vi.spyOn(PreviewPlacement.prototype, "place").mockResolvedValue("empty");
  click("manual");
  await vi.waitFor(() => {
    expect(place).toHaveBeenCalledWith("f".repeat(32));
  });
  expect(mock.instances).toHaveLength(3);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const unavailable = new Error("Board renderer unavailable");
  mock.window.loadURL.mockRejectedValueOnce(unavailable);
  click("about");
  await vi.waitFor(() => {
    expect(error).toHaveBeenCalledWith("Unable to open window:", unavailable);
  });
});

test("Settings uses its trusted dialog for terminal links and handles native zoom failure", async () => {
  await start();
  await invokeWindow(0, "settings:open");
  const confirm = mock.terminals.setLinkConfirmation.mock.lastCall?.[1];
  const settings = mock.instances[1];
  if (!confirm || !settings) throw new Error("Missing Settings terminal confirmation");
  mock.message.mockResolvedValueOnce({ response: 1 });
  await expect(
    confirm({ title: "Open link?", accept: "Open link" }, new AbortController().signal),
  ).resolves.toBe(true);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(settings);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mock.setupIpc.zoom.mockRejectedValueOnce(new Error("No display"));
  const mac = process.platform === "darwin";
  const event = { preventDefault: vi.fn(), isMainFrame: true, isSameDocument: false };
  contentsEvent("did-navigate")(event);
  contentsEvent("before-input-event")(event, {
    type: "keyDown",
    key: "=",
    code: "Equal",
    control: !mac,
    meta: mac,
    shift: !mac,
    alt: false,
  });
  await vi.waitFor(() => {
    expect(warn).toHaveBeenCalledWith("Unable to change interface size");
  });
});

test("native close drains queued sound without allowing unrelated Settings actions", async () => {
  await start();
  await invokeWindow(0, "settings:open", "sound");
  await invokeWindow(1, "settings:route");
  ownerEvent("close")({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(mock.window.webContents.send).toHaveBeenCalledWith("settings:flush-edits", 1);
  });
  const setup = mock.attachSetup.mock.calls[1]?.[4];
  if (!setup) throw new Error("Missing Settings permissions");
  expect(setup.allowed("setup:edit-sound", [{ alertVolume: 0.02 }])).toBe(true);
  expect(setup.allowed("setup:save", [{ terminalFontSize: 18 }])).toBe(false);
  await expect(invokeWindow(0, "settings:edits-flushed", 1)).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await expect(invokeWindow(1, "settings:edits-flushed", "1")).rejects.toThrow(
    "foom-error:operation-failed",
  );
  await invokeWindow(1, "settings:edits-flushed", 2);
  expect(mock.window.destroy).not.toHaveBeenCalled();
  await invokeWindow(1, "settings:edits-flushed", 1);
  await vi.waitFor(() => {
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  });
});

test("a Settings renderer that stops answering cannot prevent native close", async () => {
  await start();
  await invokeWindow(0, "settings:open", "sound");
  await invokeWindow(1, "settings:route");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    ownerEvent("close")({ preventDefault: vi.fn() });
    expect(mock.window.webContents.send).toHaveBeenCalledWith("settings:flush-edits", 1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mock.window.destroy).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

async function suggestionFixture() {
  await start();
  const { ManualMcp } = await import("../../../src/main/control/manual-mcp");
  const listen = vi.spyOn(ManualMcp, "listen");
  const attachment = await mock.workspace.deps?.listenForManual();
  attachment?.dispose();
  const suggest = listen.mock.lastCall?.[0];
  if (!suggest) throw Error("Missing host proposal capability");
  const fields = { host: "worker", codeFolder: "~/code" };
  const result = suggest(fields);
  await expect(suggest(fields)).resolves.toBe("busy");
  await vi.waitFor(() => {
    expect(mock.instances).toHaveLength(2);
  });
  return { result, fields, suggest };
}

test("config suggestions belong to one Settings document and never replace an open draft", async () => {
  const { result, fields, suggest } = await suggestionFixture();
  await expect(invokeWindow(1, "settings:route")).resolves.toBe("hosts");
  await expect(invokeWindow(0, "settings:host-suggestion")).rejects.toThrow();
  await expect(invokeWindow(1, "settings:host-suggestion", fields)).rejects.toThrow();
  await expect(invokeWindow(1, "settings:host-suggestion")).resolves.toEqual(fields);
  await expect(invokeWindow(1, "settings:host-result", "private SSH output")).rejects.toThrow();
  await expect(invokeWindow(0, "settings:host-result", "added")).rejects.toThrow();
  await invokeWindow(1, "settings:remember-section", "general");
  await expect(result).resolves.toBe("cancelled");
  await expect(invokeWindow(1, "settings:host-result", "added")).rejects.toThrow();
  await invokeWindow(1, "settings:host-result", "cancelled");
  await expect(invokeWindow(1, "settings:host-suggestion")).resolves.toBeUndefined();
  await expect(suggest(fields)).resolves.toBe("busy");
});

test.each(["added", "refused", "rejected"])(
  "navigation waits for a delayed %s Add outcome",
  async (outcome) => {
    const { result } = await suggestionFixture();
    const track = mock.setup.deps?.trackHostAdd;
    if (!track) throw Error("Missing Add observer");
    let release: () => void = () => {
      throw Error("Missing Add reply");
    };
    const reply = new Promise<void>((resolve) => {
      release = () => {
        resolve();
      };
    });
    const row = {
      host: "edited",
      codeFolder: "/code",
      registrationId: "00000000-0000-4000-8000-000000000001",
    };
    track(
      row.host,
      reply.then(() => {
        if (outcome === "rejected") throw Error("private");
        return { hosts: outcome === "added" ? [row] : [], locations: [] };
      }),
    );
    const settled = vi.fn();
    void result.then(settled);
    await invokeWindow(1, "settings:remember-section", "general");
    await invokeWindow(0, "settings:open", "agents");
    await invokeWindow(1, "settings:host-result", "cancelled");
    expect(settled).not.toHaveBeenCalled();
    release();
    await expect(result).resolves.toBe(outcome === "added" ? "added" : "failed");
  },
);
