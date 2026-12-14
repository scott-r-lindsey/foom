import type { PluginSetupProgress } from "../../../../src/shared/confirmation";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import { BrowserWindow } from "electron";
import type { Session, BrowserWindowConstructorOptions } from "electron";
import { resolveInterfaceTheme } from "../../../../src/shared/interface-themes";
const mock = vi.hoisted(() => ({
  copy: vi.fn<() => Promise<void>>().mockResolvedValue(),
  autoSize: true,
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  ipc: new Map<string, (...args: unknown[]) => void>(),
  windows: [] as FakeWindow[],
  construct: vi.fn(),
  load: vi.fn<() => Promise<void>>(),
  activate: vi.fn(),
  focusedWindow: vi.fn<() => FakeWindow | null>(),
  app: undefined as EventEmitter | undefined,
  power: undefined as EventEmitter | undefined,
  screen: undefined as EventEmitter | undefined,
}));
class FakeWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "app://confirmation/confirmation.html" },
    send: vi.fn((_channel: string, request: unknown) => {
      if (request && mock.autoSize)
        queueMicrotask(() => {
          resize({ width: 440, height: 240 });
        });
    }),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getZoomFactor: vi.fn(() => 1),
    setZoomFactor: vi.fn(),
    setWindowOpenHandler: vi.fn<(handler: () => { action: string }) => void>(),
  });
  isDestroyed = vi.fn(() => false);
  removeMenu = vi.fn();
  bounds = { x: 0, y: 0, width: 440, height: 240 };
  setBounds = vi.fn((bounds: typeof this.bounds) => {
    this.bounds = bounds;
  });
  getBounds = vi.fn(() => this.bounds);
  getContentBounds = vi.fn(() => this.bounds);
  setBackgroundColor = vi.fn();
  show = vi.fn();
  restore = vi.fn();
  setParentWindow = vi.fn();
  moveTop = vi.fn();
  isVisible = vi.fn(() => true);
  isFocused = vi.fn(() => true);
  isMinimized = vi.fn(() => false);
  hide = vi.fn();
  focus = vi.fn();
  destroy = vi.fn();
  loadURL = mock.load;
  constructor(options: BrowserWindowConstructorOptions) {
    super();
    mock.construct(options);
    mock.windows.push(this);
  }
}
vi.mock("electron", () => ({
  clipboard: { writeText: mock.copy },
  app: {
    focus: mock.activate,
    on: (event: string, listener: () => void) => mock.app?.on(event, listener),
    removeListener: (event: string, listener: () => void) =>
      mock.app?.removeListener(event, listener),
  },
  BrowserWindow: Object.assign(
    vi.fn(function (options: BrowserWindowConstructorOptions) {
      return new FakeWindow(options);
    }),
    { getFocusedWindow: mock.focusedWindow },
  ),
  powerMonitor: {
    on: (event: string, listener: () => void) => mock.power?.on(event, listener),
    removeListener: (event: string, listener: () => void) =>
      mock.power?.removeListener(event, listener),
  },
  screen: {
    getDisplayMatching: () => ({ workArea: mock.workArea }),
    on: (event: string, listener: () => void) => mock.screen?.on(event, listener),
    removeListener: (event: string, listener: () => void) =>
      mock.screen?.removeListener(event, listener),
  },
  ipcMain: {
    on: (channel: string, fn: (...args: unknown[]) => void) => mock.ipc.set(channel, fn),
    removeListener: (channel: string) => mock.ipc.delete(channel),
  },
}));
import { TrustedDialog, CONFIRMATION_URL } from "../../../../src/main/confirmations/trusted-dialog";
import { RemovalPresentations } from "../../../../src/main/confirmations/removal-review";
import { CleanupRun } from "../../../../src/main/workspace/cleanup-run";
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const theme = resolveInterfaceTheme("follow", false);
const parent = Object.assign(new EventEmitter(), {
  isEnabled: () => true,
  setEnabled: vi.fn(),
  isFocusable: vi.fn(() => true),
  isVisible: vi.fn(() => true),
  isFocused: vi.fn(() => false),
  isMinimized: vi.fn(() => false),
  setFocusable: vi.fn(),
  webContents: Object.assign(new EventEmitter(), {
    send: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getZoomFactor: vi.fn(() => 1),
  }),
  getContentBounds: vi.fn(() => ({ x: 10, y: 20, width: 800, height: 600 })),
  isDestroyed: vi.fn(() => false),
  focus: vi.fn(),
});
const content = {
  title: "Remove branch?",
  accept: "Discard 1 change and remove",
  changes: "?? x\0",
};
function setup(platform: NodeJS.Platform = "linux") {
  return new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    platform,
  );
}
function window() {
  const value = mock.windows.at(-1);
  if (!value) throw Error("Missing window");
  return value;
}
function answer(
  id: unknown,
  accepted: unknown,
  event: unknown = { sender: window().webContents, senderFrame: window().webContents.mainFrame },
) {
  mock.ipc.get("confirmation:answer")?.(event, id, accepted);
}
async function shown() {
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalled();
    expect(window().webContents.send.mock.calls.at(-1)?.[1]).toHaveProperty("id");
  });
  const request: unknown = window().webContents.send.mock.calls.at(-1)?.[1];
  if (!request || typeof request !== "object" || !("id" in request)) throw Error("Missing request");
  return request.id;
}
beforeEach(() => {
  vi.clearAllMocks();
  mock.app = new EventEmitter();
  mock.focusedWindow.mockImplementation(() => window());
  mock.power = new EventEmitter();
  mock.screen = new EventEmitter();
  mock.autoSize = true;
  mock.workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  parent.webContents.getZoomFactor.mockReturnValue(1);
  parent.webContents.isDestroyed.mockReturnValue(false);
  parent.getContentBounds.mockReturnValue({ x: 10, y: 20, width: 800, height: 600 });
  mock.windows.length = 0;
  mock.ipc.clear();
  mock.load.mockResolvedValue();
  parent.isDestroyed.mockReturnValue(false);
  parent.removeAllListeners();
  parent.webContents.removeAllListeners();
  parent.isFocusable.mockReturnValue(true);
  parent.isVisible.mockReturnValue(true);
  parent.isMinimized.mockReturnValue(false);
});

test.each([
  "dispose",
  "board closed",
  "board destroyed",
  "board renderer crashed",
  "board navigated",
  "trusted renderer crashed",
  "trusted window destroyed",
  "actor revoked",
] as const)("queued cleanup declines independently when %s", async (cause) => {
  const slots = new RemovalPresentations();
  let release: (answer: boolean) => void = () => undefined;
  const front = slots.run(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    slots,
  );
  const child = window();
  const run = new CleanupRun({
    fetch: () => Promise.resolve("base"),
    remove: () => Promise.resolve(),
    branches: () => Promise.resolve([]),
    changed() {},
  });
  run.ready([]);
  const actor = new AbortController();
  let result: boolean | undefined;
  let reservationHeld = true;
  const queued = dialog
    .request({ title: "Delete merged worktrees", accept: "Delete", feed: run }, actor.signal)
    .then((answer) => {
      result = answer;
    })
    .finally(() => {
      reservationHeld = false;
    });
  if (cause === "dispose") dialog.dispose();
  else if (cause === "board closed") parent.emit("closed");
  else if (cause === "board destroyed") {
    parent.webContents.isDestroyed.mockReturnValue(true);
    parent.webContents.emit("destroyed");
  } else if (cause === "board renderer crashed") parent.webContents.emit("render-process-gone");
  else if (cause === "board navigated") parent.webContents.emit("did-navigate");
  else if (cause === "trusted renderer crashed") child.webContents.emit("render-process-gone");
  else if (cause === "trusted window destroyed") child.emit("closed");
  else actor.abort();
  await new Promise<void>(setImmediate);
  await new Promise<void>(setImmediate);
  const afterAbandonment = { result, reservationHeld };
  const neverShown = child.show.mock.calls.length;
  // Release only after capturing the outcome so a failed regression cannot hang.
  dialog.dispose();
  release(true);
  await front;
  await queued;
  expect(afterAbandonment).toEqual({ result: false, reservationHeld: false });
  expect(neverShown).toBe(0);
  expect(child.show).not.toHaveBeenCalled();
});

test("a board renderer crash leaves an already presented trusted decision usable", async () => {
  const dialog = setup();
  const pending = dialog.request(content);
  const id = await shown();
  parent.webContents.emit("render-process-gone");
  parent.webContents.emit("did-navigate");
  answer(id, true);
  await expect(pending).resolves.toBe(true);
  dialog.dispose();
});

test("blocked navigation, same-document changes and subframe loads preserve queued decisions", async () => {
  const slots = new RemovalPresentations();
  let release: (answer: boolean) => void = () => undefined;
  const front = slots.run(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    slots,
  );
  let result: boolean | undefined;
  const queued = dialog
    .request({
      title: "Remove",
      accept: "Remove",
      removalFeed: { current: () => [], subscribe: () => () => {}, select() {} },
    })
    .then((answer) => {
      result = answer;
    });
  parent.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  parent.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  parent.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await new Promise<void>(setImmediate);
  const beforeDispose = result;
  dialog.dispose();
  release(false);
  await Promise.all([front, queued]);
  expect(beforeDispose).toBeUndefined();
  expect(result).toBe(false);
});

test("queued cleanup can decline presentation before the dialog renders", async () => {
  const slots = new RemovalPresentations();
  const blocker = Promise.withResolvers<boolean>();
  const front = slots.run(() => blocker.promise);
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    slots,
  );
  const preparePresentation = vi.fn(() => false);
  const current = vi.fn(() => {
    throw new Error("Declined cleanup should not render");
  });
  const queued = dialog.request({
    title: "Kept worktrees",
    accept: "Delete",
    feed: { preparePresentation, current, subscribe: () => () => {}, act() {} },
  });
  try {
    await new Promise<void>(setImmediate);
    expect(preparePresentation).not.toHaveBeenCalled();
  } finally {
    blocker.resolve(false);
  }
  await front;
  await expect(queued).resolves.toBe(false);
  expect(preparePresentation).toHaveBeenCalledOnce();
  expect(current).not.toHaveBeenCalled();
  expect(window().show).not.toHaveBeenCalled();
  dialog.dispose();
});

test("queued ordinary confirmations also cancel without waiting for the active decision", async () => {
  const dialog = setup();
  const first = dialog.request(content);
  const id = await shown();
  const abort = new AbortController();
  let result: boolean | undefined;
  const queued = dialog.request(content, abort.signal).then((answer) => {
    result = answer;
  });
  abort.abort();
  await new Promise<void>(setImmediate);
  const beforeFirstAnswer = result;
  answer(id, true);
  await first;
  await queued;
  expect(beforeFirstAnswer).toBe(false);
  expect(window().show).toHaveBeenCalledOnce();
  dialog.dispose();
});

test("canceled local admissions do not hold the app slot behind an ordinary board dialog", async () => {
  const slots = new RemovalPresentations();
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    slots,
  );
  const first = dialog.request(content);
  const id = await shown();
  const abort = new AbortController();
  const queued = dialog.request(
    {
      title: "Remove",
      accept: "Remove",
      removalFeed: { current: () => [], subscribe: () => () => {}, select() {} },
    },
    abort.signal,
  );
  const other = vi.fn(() => Promise.resolve(true));
  const independent = slots.run(other);
  abort.abort();
  await new Promise<void>(setImmediate);
  const independentBeforeAnswer = other.mock.calls.length;
  answer(id, true);
  await Promise.all([first, queued, independent]);
  expect(independentBeforeAnswer).toBe(1);
  expect(window().show).toHaveBeenCalledOnce();
  dialog.dispose();
});

test("aborting while the hidden page loads releases admission and cannot activate it later", async () => {
  let loaded: () => void = () => undefined;
  mock.load.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        loaded = resolve;
      }),
  );
  const slots = new RemovalPresentations();
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    slots,
  );
  const abort = new AbortController();
  const waiting = dialog.request(
    {
      title: "Remove",
      accept: "Remove",
      removalFeed: { current: () => [], subscribe: () => () => {}, select() {} },
    },
    abort.signal,
  );
  await new Promise<void>(setImmediate);
  const other = vi.fn(() => Promise.resolve(true));
  const independent = slots.run(other);
  abort.abort();
  await new Promise<void>(setImmediate);
  await new Promise<void>(setImmediate);
  const independentBeforeLoad = other.mock.calls.length;
  loaded();
  await Promise.all([waiting, independent]);
  expect(independentBeforeLoad).toBe(1);
  expect(window().show).not.toHaveBeenCalled();
  dialog.dispose();
});

test.each(["snapshot", "subscription"] as const)(
  "cancellation during feed %s cannot show a late review",
  async (during) => {
    const abort = new AbortController();
    const unsubscribe = vi.fn();
    const dialog = setup();
    const result = dialog.request(
      {
        title: "Remove",
        accept: "Remove",
        removalFeed: {
          current: () => {
            if (during === "snapshot") abort.abort();
            return [];
          },
          subscribe: () => {
            if (during === "subscription") abort.abort();
            return unsubscribe;
          },
          select() {},
        },
      },
      abort.signal,
    );
    await expect(result).resolves.toBe(false);
    await new Promise<void>(setImmediate);
    expect(window().show).not.toHaveBeenCalled();
    if (during === "subscription") expect(unsubscribe).toHaveBeenCalledOnce();
    dialog.dispose();
  },
);

test("late failure and crash from an abandoned page cannot cancel its replacement", async () => {
  let fail: (error: Error) => void = () => undefined;
  mock.load.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
  );
  const dialog = setup();
  const old = window();
  old.webContents.emit("render-process-gone");
  const next = dialog.request(content);
  const id = await shown();
  fail(new Error("old page failed"));
  old.webContents.emit("render-process-gone");
  old.emit("closed");
  await Promise.resolve();
  answer(id, true);
  await expect(next).resolves.toBe(true);
  dialog.dispose();
});

test("disposing an owner declines queued actor batches without answering another board", async () => {
  const slots = new RemovalPresentations();
  let release: (answer: boolean) => void = () => undefined;
  const front = slots.run(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    slots,
  );
  let result: boolean | undefined;
  const queued = dialog
    .request({
      title: "Remove",
      accept: "Remove",
      removal: {
        group: "actor",
        item: { id: "tree", branch: "feature", path: "/fixture/tree", changes: "" },
      },
    })
    .then((value) => {
      result = value;
    });
  dialog.dispose();
  await new Promise<void>(setImmediate);
  await new Promise<void>(setImmediate);
  const beforeRelease = result;
  release(true);
  await Promise.all([front, queued]);
  expect(beforeRelease).toBe(false);
  expect(window().show).not.toHaveBeenCalled();
});
test.each(["darwin", "linux", "win32"] as const)(
  "%s trusted window accepts the macOS activating click",
  (platform) => {
    const dialog = setup(platform);
    expect(mock.construct).toHaveBeenCalledWith(
      expect.objectContaining({ acceptFirstMouse: true }),
    );
    dialog.dispose();
  },
);

test("prewarms an isolated sandbox, rejects foreign frames, forged IDs and malformed answers", async () => {
  const dialog = setup();
  expect(window().show).not.toHaveBeenCalled();
  expect(mock.construct).toHaveBeenCalledWith(
    expect.objectContaining({
      modal: false,
      transparent: false,
      frame: false,
      show: false,
      webPreferences: expect.objectContaining({
        sandbox: true,
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
      }) as unknown,
    }),
  );
  const pending = dialog.request(content);
  const id = await shown();
  expect(window().webContents.send).toHaveBeenCalledWith("confirmation:render", {
    ...content,
    id,
    presented: false,
    theme,
  });
  answer(id, true, { sender: {}, senderFrame: window().webContents.mainFrame });
  answer(id, true, {
    sender: window().webContents,
    senderFrame: { url: "app://confirmation/confirmation.html" },
  });
  answer("forged", true);
  answer(id, "yes");
  window().webContents.mainFrame.url = "app://bundle/index.html";
  answer(id, true);
  expect(window().hide).not.toHaveBeenCalled();
  window().webContents.mainFrame.url = "app://confirmation/confirmation.html";
  answer(id, false);
  await expect(pending).resolves.toBe(false);
  answer(id, true);
  expect(window().hide).toHaveBeenCalledOnce();
  expect(parent.focus).toHaveBeenCalledOnce();
  dialog.dispose();
  expect(mock.ipc.size).toBe(0);
});
test("only the board's next focus after a local dialog skips inventory refresh", async () => {
  const dialog = setup();
  const local = dialog.request({ ...content, localOnly: true });
  const id = await shown();
  expect(window().webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty("localOnly");
  expect(dialog.consumeLocalFocusReturn()).toBe(false);
  answer(id, true);
  expect(await local).toBe(true);
  expect(parent.focus).toHaveBeenCalledOnce();
  expect(dialog.consumeLocalFocusReturn()).toBe(true);
  expect(dialog.consumeLocalFocusReturn()).toBe(false);
  dialog.dispose();
});

test("serializes requests, denies navigation, cancels close, and disposes queued work", async () => {
  const dialog = setup();
  const first = dialog.request(content);
  const second = dialog.request(content);
  const id = await shown();
  const preventDefault = vi.fn();
  window().webContents.emit("will-navigate", { preventDefault });
  window().webContents.emit("will-attach-webview", { preventDefault });
  const opener = window().webContents.setWindowOpenHandler.mock.calls[0]?.[0];
  expect(opener?.()).toEqual({ action: "deny" });
  answer(id, true);
  await expect(first).resolves.toBe(true);
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalledTimes(2);
  });
  window().emit("close", { preventDefault });
  await expect(second).resolves.toBe(false);
  expect(preventDefault).toHaveBeenCalledTimes(3);
  const pending = dialog.request(content);
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalledTimes(3);
  });
  parent.isDestroyed.mockReturnValue(true);
  dialog.dispose();
  await expect(pending).resolves.toBe(false);
  await expect(dialog.request(content)).resolves.toBe(false);
});
test("page failures and crashes cancel; a subsequent request prepares a fresh renderer", async () => {
  mock.load.mockRejectedValue(Error("load failed"));
  const dialog = setup();
  await expect(dialog.request(content)).resolves.toBe(false);
  mock.load.mockResolvedValue();
  const pending = dialog.request(content);
  await shown();
  const crashed = window();
  crashed.webContents.emit("render-process-gone");
  await expect(pending).resolves.toBe(false);
  expect(crashed.destroy).toHaveBeenCalledOnce();
  const next = dialog.request(content);
  await vi.waitFor(() => {
    expect(window()).not.toBe(crashed);
  });
  const id = await shown();
  answer(id, true);
  await expect(next).resolves.toBe(true);
  dialog.dispose();
});
test("tracks parent bounds and focus only while pending and restores input on cancellation", async () => {
  const dialog = setup();
  const pending = dialog.request(content);
  await shown();
  expect(parent.setEnabled).not.toHaveBeenCalled();
  window().setBounds.mockClear();
  window().focus.mockClear();
  parent.getContentBounds.mockReturnValue({ x: 30, y: 40, width: 800, height: 600 });
  parent.emit("move");
  parent.emit("resize");
  parent.emit("focus");
  expect(window().setBounds).toHaveBeenCalledOnce();
  expect(window().getBounds()).toEqual({ x: 210, y: 220, width: 440, height: 240 });
  expect(window().focus).toHaveBeenCalledOnce();
  window().emit("close", { preventDefault: vi.fn() });
  await expect(pending).resolves.toBe(false);
  expect(parent.setEnabled).not.toHaveBeenCalled();
  expect(parent.listenerCount("move")).toBe(0);
  expect(parent.listenerCount("resize")).toBe(0);
  expect(parent.listenerCount("focus")).toBe(0);
  parent.emit("resize");
  expect(window().setBounds).toHaveBeenCalledOnce();
  dialog.dispose();
});

test("pairing deadlines dismiss active dialogs and cannot approve queued expired requests", async () => {
  const dialog = setup();
  const controller = new AbortController();
  const pending = dialog.request(content, controller.signal);
  const id = await shown();
  controller.abort();
  answer(id, true);
  expect(await pending).toBe(false);
  expect(await dialog.request(content, controller.signal)).toBe(false);
  dialog.dispose();
});

test("an X11 frame/gravity adjustment cannot turn an unchanged placement into a visible move", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  let mapped = false;
  const child = window();
  const visibleMoves: (typeof child.bounds)[] = [];
  child.show.mockImplementation(() => {
    mapped = true;
  });
  child.hide.mockImplementation(() => {
    mapped = false;
  });
  child.setBounds.mockImplementation((bounds) => {
    // Model a WM interpreting a mapped ConfigureRequest with frame/gravity
    // compensation. Repeating the pre-map coordinates drops the card 20 DIP.
    child.bounds = { ...bounds, y: bounds.y + (mapped ? 20 : 0) };
    if (mapped) visibleMoves.push(child.bounds);
  });
  for (let request = 0; request < 2; request++) {
    const pending = dialog.request(content);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.getBounds()).toEqual({ x: 190, y: 200, width: 440, height: 240 });
    resize({ width: 440, height: 240 });
    parent.emit("resize");
    parent.emit("focus");
    await vi.advanceTimersByTimeAsync(6000);
    expect(visibleMoves).toEqual([]);
    const render: unknown = child.webContents.send.mock.calls.at(-1)?.[1];
    if (!render || typeof render !== "object" || !("id" in render)) throw Error("Missing request");
    answer(render.id, true);
    expect(await pending).toBe(true);
  }
  dialog.dispose();
});

test.each(["linux", "darwin", "win32"] as const)(
  "%s still reapplies bounds when mapping really changes native geometry",
  async (platform) => {
    const dialog = setup(platform);
    const child = window();
    child.show.mockImplementation(() => {
      child.bounds = { ...child.bounds, y: child.bounds.y + 20 };
    });
    const pending = dialog.request(content);
    const id = await shown();
    expect(child.setBounds).toHaveBeenCalledTimes(2);
    expect(child.getBounds()).toEqual({ x: 190, y: 200, width: 440, height: 240 });
    answer(id, true);
    expect(await pending).toBe(true);
    dialog.dispose();
  },
);

function resize(
  value: unknown,
  event: unknown = {
    sender: window().webContents,
    senderFrame: window().webContents.mainFrame,
  },
) {
  mock.ipc.get("confirmation:size")?.(event, value);
}
test("size requires a pending trusted main frame and finite positive dimensions before showing", async () => {
  mock.autoSize = false;
  const dialog = setup();
  resize({ width: 440, height: 240 });
  expect(window().setBounds).not.toHaveBeenCalled();
  const pending = dialog.request(content);
  await vi.waitFor(() => {
    expect(parent.webContents.send).toHaveBeenCalledWith("confirmation:scrim", true);
  });
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", true);
  const valid = { width: 440, height: 240 };
  resize(valid, { sender: parent.webContents, senderFrame: window().webContents.mainFrame });
  resize(valid, {
    sender: window().webContents,
    senderFrame: { url: "app://confirmation/confirmation.html" },
  });
  window().webContents.mainFrame.url = "app://bundle/index.html";
  resize(valid);
  window().webContents.mainFrame.url = "app://confirmation/confirmation.html";
  for (const value of [
    null,
    false,
    {},
    { width: 1 },
    { width: "1", height: 2 },
    { width: 1, height: "2" },
    { width: NaN, height: 2 },
    { width: 1, height: Infinity },
    { width: -1, height: 2 },
    { width: 1, height: 0 },
  ])
    resize(value);
  expect(window().show).not.toHaveBeenCalled();
  expect(window().setBounds).not.toHaveBeenCalled();
  resize(valid);
  await shown();
  expect(window().show).toHaveBeenCalledOnce();
  expect(window().webContents.focus).toHaveBeenCalledOnce();
  expect(window().setBounds).toHaveBeenLastCalledWith({ x: 190, y: 200, width: 440, height: 240 });
  resize({ width: Number.MAX_VALUE, height: Number.MAX_VALUE });
  expect(window().setBounds).toHaveBeenLastCalledWith({ x: 34, y: 44, width: 752, height: 552 });
  mock.workArea = { x: 100, y: 100, width: 600, height: 400 };
  parent.emit("maximize");
  expect(window().setBounds).toHaveBeenLastCalledWith({ x: 100, y: 100, width: 600, height: 400 });
  parent.webContents.getZoomFactor.mockReturnValue(1.25);
  window().webContents.getZoomFactor.mockReturnValue(1.25);
  resize(valid);
  dialog.refresh();
  expect(window().webContents.setZoomFactor).toHaveBeenLastCalledWith(1.25);
  expect(window().setBounds).toHaveBeenLastCalledWith({ x: 135, y: 170, width: 550, height: 300 });
  parent.getContentBounds.mockReturnValue({ x: -1500, y: -1500, width: 800, height: 600 });
  parent.emit("move");
  expect(window().setBounds).toHaveBeenLastCalledWith({ x: 100, y: 100, width: 550, height: 300 });
  window().emit("close", { preventDefault: vi.fn() });
  await expect(pending).resolves.toBe(false);
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  window().setBounds.mockClear();
  resize(valid);
  parent.emit("restore");
  expect(window().setBounds).not.toHaveBeenCalled();
  dialog.dispose();
  dialog.refresh();
  resize(valid);
});

test("live cleanup updates stay in the trusted window; malformed actions cannot start or stop it", async () => {
  const dialog = setup();
  let publish = () => {};
  let stage: "checking" | "ready" | "run" = "checking";
  const action = vi.fn();
  const unsubscribe = vi.fn();
  const feed = {
    current: () => ({
      stage,
      progress: { total: 1, done: 0, phase: "fetch" as const, stopped: false, items: [] },
    }),
    subscribe: (listener: () => void) => {
      publish = listener;
      return unsubscribe;
    },
    act: action,
  };
  const result = dialog.request({ ...content, feed });
  const id = await shown();
  expect(window().webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty("feed");
  answer(id, "true");
  answer("stale", true);
  answer(id, true, { sender: parent.webContents, senderFrame: window().webContents.mainFrame });
  answer(id, true, { sender: window().webContents, senderFrame: { url: CONFIRMATION_URL } });
  expect(action).not.toHaveBeenCalled();
  stage = "ready";
  publish();
  expect(window().webContents.send.mock.calls.at(-1)?.[1]).toMatchObject({
    cleanup: { stage: "ready" },
  });
  answer(id, true);
  expect(action).toHaveBeenCalledOnce();
  stage = "run";
  publish();
  answer(id, true);
  expect(action).toHaveBeenCalledTimes(2);
  answer(id, false);
  expect(await result).toBe(false);
  expect(unsubscribe).toHaveBeenCalledOnce();
  publish();
  expect(action).toHaveBeenCalledTimes(2);
  dialog.dispose();
});

test.each(["hide", "done", "auto-close"] as const)(
  "a cleanup %s only dismisses results when its intent grants dismissal",
  async (intent) => {
    const dialog = setup();
    let phase: "remove" | "finished" = intent === "done" ? "finished" : "remove";
    let publish = () => {};
    const dismissResults = vi.fn();
    const feed = {
      current: () => ({
        stage: "run" as const,
        progress: {
          total: 1,
          done: phase === "finished" ? 1 : 0,
          phase,
          stopped: false,
          items: [
            {
              id: "tree",
              branch: "feature",
              state: phase === "finished" ? ("removed" as const) : ("removing" as const),
            },
          ],
        },
      }),
      subscribe: (listener: () => void) => {
        publish = listener;
        return () => {};
      },
      dismissResults,
      act: vi.fn(),
    };
    const result = dialog.request({ ...content, feed });
    const id = await shown();
    // A finished snapshot can be published before the running card's Hide reaches main.
    phase = "finished";
    publish();
    answer(id, "unknown");
    answer("stale", "done");
    if (intent === "done") answer(id, "auto-close"); // Reopened directly on finished results.
    expect(dismissResults).not.toHaveBeenCalled();
    expect(window().hide).not.toHaveBeenCalled();
    answer(id, intent);
    expect(await result).toBe(false);
    expect(dismissResults).toHaveBeenCalledTimes(intent === "hide" ? 0 : 1);
    dialog.dispose();
  },
);

test("live removal batches reject stale, forged and malformed selections and resolve every item", async () => {
  const dialog = setup();
  const removal = (id: string, group = "actor") => ({
    title: "Remove worktrees?",
    accept: "Approve all",
    removal: {
      group,
      item: { id, branch: id, path: `/trees/${id}`, changes: id === "two" ? "?? file\0" : "" },
    },
  });
  const first = dialog.request(removal("one"));
  const stale = await shown();
  expect(window().webContents.send.mock.calls.at(-1)?.[1]).toMatchObject({
    title: "Remove worktree?",
    accept: "Remove worktree",
    subject: "one",
  });
  answer(stale, ["one"]);
  expect(window().hide).not.toHaveBeenCalled();
  const second = dialog.request(removal("two"));
  const third = dialog.request(removal("three"));
  const foreign = dialog.request(removal("foreign", "other"));
  const id = await shown();
  expect(id).not.toBe(stale);
  const request = window().webContents.send.mock.calls.at(-1)?.[1];
  expect(request).toMatchObject({
    removals: [
      removal("one").removal.item,
      removal("two").removal.item,
      removal("three").removal.item,
    ],
  });
  expect(request).not.toHaveProperty("removalFeed");
  answer(stale, ["one"]);
  answer(id, true);
  answer(id, []);
  answer(id, [1]);
  answer(id, ["foreign"]);
  answer(id, ["one", "one"]);
  answer(id, ["one"], { sender: {}, senderFrame: window().webContents.mainFrame });
  expect(window().hide).not.toHaveBeenCalled();
  answer(id, ["one", "three"]);
  await expect(first).resolves.toBe(true);
  await expect(second).resolves.toBe(false);
  await expect(third).resolves.toBe(true);
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalledTimes(2);
  });
  answer(await shown(), false);
  await expect(foreign).resolves.toBe(false);
  dialog.dispose();
});

test("abort cancels a batch even after new arrivals changed its confirmation ID", async () => {
  const dialog = setup();
  const abort = new AbortController();
  const request = (id: string) =>
    dialog.request(
      {
        title: "Remove?",
        accept: "Approve all",
        removal: { group: "actor", item: { id, branch: id, path: id, changes: "" } },
      },
      abort.signal,
    );
  const first = request("one");
  await shown();
  const second = request("two");
  const stale = await shown();
  abort.abort();
  answer(stale, ["one", "two"]);
  await expect(first).resolves.toBe(false);
  await expect(second).resolves.toBe(false);
  dialog.dispose();
});

test("a removal arriving after decline gets its own review before the old promise settles", async () => {
  const dialog = setup();
  const request = (id: string) =>
    dialog.request({
      title: "Remove?",
      accept: "Approve all",
      removal: { group: "actor", item: { id, branch: id, path: id, changes: "" } },
    });
  const first = request("one");
  answer(await shown(), false);
  const next = request("two");
  await expect(first).resolves.toBe(false);
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalledTimes(2);
  });
  answer(await shown(), true);
  await expect(next).resolves.toBe(true);
  dialog.dispose();
});

test("one aborted removal rotates the answer ID while peers stay under review", async () => {
  const dialog = setup();
  const abort = new AbortController();
  const request = (id: string, signal?: AbortSignal) =>
    dialog.request(
      {
        title: "Remove?",
        accept: "Approve all",
        removal: { group: "actor", item: { id, branch: id, path: id, changes: "" } },
      },
      signal,
    );
  const first = request("one", abort.signal);
  await shown();
  const second = request("two");
  const stale = await shown();
  abort.abort();
  await expect(first).resolves.toBe(false);
  const fresh = await shown();
  expect(fresh).not.toBe(stale);
  answer(stale, ["one", "two"]);
  expect(window().hide).not.toHaveBeenCalled();
  answer(fresh, true);
  await expect(second).resolves.toBe(true);
  dialog.dispose();
});

test("restoring an already presented confirmation raises and focuses it without activating the app", async () => {
  const dialog = setup("darwin");
  expect(dialog.restorePresentedFocus()).toBe(false);
  const pending = dialog.request(content, undefined, { activate: true });
  const id = await shown();
  mock.activate.mockClear();
  // Cocoa can report the child as key before it is ordered above the board.
  expect(dialog.restorePresentedFocus()).toBe(true);
  expect(window().moveTop).toHaveBeenCalledTimes(2);
  expect(window().focus).toHaveBeenCalledTimes(2);
  expect(window().webContents.focus).toHaveBeenCalledTimes(2);
  expect(mock.activate).not.toHaveBeenCalled();
  answer(id, false);
  await expect(pending).resolves.toBe(false);
  expect(dialog.restorePresentedFocus()).toBe(false);
  dialog.dispose();
});

test("waiting for a pending decision also waits for a queued confirmation", async () => {
  const dialog = setup();
  expect(dialog.pendingDecision).toBeUndefined();
  const first = dialog.request(content);
  const firstDecision = dialog.pendingDecision;
  expect(firstDecision).toBeDefined();
  const second = dialog.request(content);
  const queuedDecision = dialog.pendingDecision;
  expect(queuedDecision).not.toBe(firstDecision);
  answer(await shown(), false);
  await expect(first).resolves.toBe(false);
  expect(dialog.pendingDecision).toBe(queuedDecision);
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalledTimes(2);
  });
  answer(await shown(), true);
  await expect(queuedDecision).resolves.toBe(true);
  await expect(second).resolves.toBe(true);
  expect(dialog.pendingDecision).toBeUndefined();
  dialog.dispose();
});

test("an on-demand owner creates its trusted child on the first request", async () => {
  const dialog = new TrustedDialog(
    parent as unknown as BrowserWindow,
    {} as Session,
    () => theme,
    "linux",
    undefined,
    false,
  );
  expect(mock.construct).not.toHaveBeenCalled();
  const pending = dialog.request(content);
  const id = await shown();
  expect(mock.construct).toHaveBeenCalledOnce();
  answer(id, false);
  await expect(pending).resolves.toBe(false);
  dialog.dispose();
});

test("macOS blocks board input and native focus without a disabling sheet, then restores them", async () => {
  parent.isFocusable.mockReturnValue(false);
  const dialog = setup("darwin");
  const pending = dialog.request(content);
  const id = await shown();
  expect(parent.setEnabled).not.toHaveBeenCalled();
  expect(parent.setFocusable).toHaveBeenLastCalledWith(false);
  const event = { preventDefault: vi.fn() };
  parent.webContents.emit("before-input-event", event, { type: "keyUp" });
  parent.webContents.emit("before-mouse-event", event, { type: "mouseMove" });
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(window().setParentWindow).toHaveBeenCalledWith(parent);
  expect(window().moveTop).toHaveBeenCalledOnce();
  answer(id, false);
  expect(await pending).toBe(false);
  expect(parent.setEnabled).not.toHaveBeenCalled();
  expect(parent.setFocusable).toHaveBeenLastCalledWith(false);
  parent.webContents.emit("before-input-event", event, { type: "keyUp" });
  parent.webContents.emit("before-mouse-event", event, { type: "mouseMove" });
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  dialog.dispose();
});

for (const target of ["child", "parent"] as const) {
  for (const event of ["hide", "minimize", ...(target === "child" ? ["closed"] : [])]) {
    test(`${target} ${event} cancels safely and releases the scrim and board input`, async () => {
      const dialog = setup();
      const pending = dialog.request(content);
      await shown();
      const native = target === "child" ? window() : parent;
      if (event === "hide") native.isVisible.mockReturnValue(false);
      if (event === "minimize") native.isMinimized.mockReturnValue(true);
      native.emit(event);
      expect(await pending).toBe(false);
      expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
      expect(parent.setEnabled).not.toHaveBeenCalled();
      expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
      dialog.dispose();
    });
  }
}

test.each(["isVisible", "isFocused"] as const)(
  "a failed %s reorders once, then cancels without leaving the board blocked",
  async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dialog = setup();
    const result = dialog.request(content);
    await vi.advanceTimersByTimeAsync(0);
    window()[failure].mockReturnValue(false);
    window().show.mockImplementation(() => {
      parent.emit("focus");
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(window().show).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toBe(false);
    expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
    expect(parent.setEnabled).not.toHaveBeenCalled();
    dialog.dispose();
  },
);

test("a single native reorder can recover focus and leave the request available for human consent", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  window().isFocused.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(window().show).toHaveBeenCalledTimes(2);
  window().isFocused.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(window().hide).not.toHaveBeenCalled();
  const request: unknown = window().webContents.send.mock.calls.at(-1)?.[1];
  if (!request || typeof request !== "object" || !("id" in request)) throw Error("Missing request");
  answer(request.id, true);
  expect(await pending).toBe(true);
  dialog.dispose();
  vi.useRealTimers();
});

test("a renderer that never measures its card cancels instead of stranding the scrim", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mock.autoSize = false;
  const dialog = setup();
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toBe(false);
  expect(window().show).not.toHaveBeenCalled();
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  dialog.dispose();
  vi.useRealTimers();
});

test("disposing a pending dialog after board destruction does not access its native webContents getter", async () => {
  const contents = parent.webContents;
  vi.spyOn(parent, "webContents", "get").mockImplementation(() => {
    if (parent.isDestroyed()) throw Error("Object has been destroyed");
    return contents;
  });
  const dialog = setup();
  const pending = dialog.request(content);
  await shown();
  parent.isDestroyed.mockReturnValue(true);
  dialog.dispose();
  expect(await pending).toBe(false);
  expect(contents.listenerCount("before-input-event")).toBe(0);
  expect(contents.listenerCount("before-mouse-event")).toBe(0);
});

test("late native hide/minimize notifications cannot cancel a visible reused child", async () => {
  const dialog = setup();
  const first = dialog.request(content);
  const old = await shown();
  answer(old, false);
  expect(await first).toBe(false);
  const next = dialog.request(content);
  await vi.waitFor(() => {
    expect(window().show).toHaveBeenCalledTimes(2);
  });
  const id = await shown();
  window().emit("hide");
  window().emit("minimize");
  parent.emit("hide");
  parent.emit("minimize");
  expect(window().hide).toHaveBeenCalledOnce();
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", true);
  answer(id, true);
  expect(await next).toBe(true);
  dialog.dispose();
});

test.each(["linux", "win32"] as const)("%s never steals app activation", async (platform) => {
  const dialog = setup(platform);
  const pending = dialog.request(content);
  const id = await shown();
  expect(mock.activate).not.toHaveBeenCalled();
  answer(id, false);
  expect(await pending).toBe(false);
  dialog.dispose();
});

test.each([true, false])(
  "macOS activation success=%s preserves the consent boundary",
  async (activates) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mock.autoSize = false;
    let active = false;
    const dialog = setup("darwin");
    window().isFocused.mockReturnValue(false);
    mock.activate.mockImplementation(() => {
      active = activates;
      if (active) parent.emit("focus");
    });
    window().focus.mockImplementation(() => {
      window().isFocused.mockReturnValue(active);
      if (active) window().emit("focus");
    });
    expect(mock.activate).not.toHaveBeenCalled();
    const pending = dialog.request(content, undefined, { activate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.activate).not.toHaveBeenCalled();
    resize({ width: 440, height: 240 });
    await vi.advanceTimersByTimeAsync(100);
    expect(mock.activate).toHaveBeenCalledWith({ steal: true });
    expect(window().isFocused()).toBe(activates);
    await vi.advanceTimersByTimeAsync(2000);
    if (activates) {
      expect(window().hide).not.toHaveBeenCalled();
      expect(window().show).toHaveBeenCalledOnce();
      const request: unknown = window().webContents.send.mock.calls.at(-1)?.[1];
      if (!request || typeof request !== "object" || !("id" in request))
        throw Error("Missing request");
      answer(request.id, true);
      expect(await pending).toBe(true);
    } else {
      expect(await pending).toBe(false);
      expect(parent.setFocusable).toHaveBeenLastCalledWith(true);
      expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
    }
    mock.activate.mockClear();
    parent.emit("focus");
    expect(mock.activate).not.toHaveBeenCalled();
    dialog.dispose();
  },
);

test("macOS requests no person started never steal activation and still fail closed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mock.autoSize = false;
  const dialog = setup("darwin");
  window().isFocused.mockReturnValue(false);
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  resize({ width: 440, height: 240 });
  expect(mock.activate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(await pending).toBe(false);
  expect(mock.activate).not.toHaveBeenCalled();
  dialog.dispose();
});

test("macOS occlusion reporting cannot dismiss a currently key child", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup("darwin");
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  window().isVisible.mockReturnValue(false);
  window().emit("hide");
  await vi.advanceTimersByTimeAsync(2000);
  expect(window().show).toHaveBeenCalledOnce();
  expect(window().hide).not.toHaveBeenCalled();
  const request: unknown = window().webContents.send.mock.calls.at(-1)?.[1];
  if (!request || typeof request !== "object" || !("id" in request)) throw Error("Missing request");
  answer(request.id, true);
  expect(await pending).toBe(true);
  dialog.dispose();
});

test("macOS hiding a child that lost key focus cancels and restores native board focusability", async () => {
  const dialog = setup("darwin");
  const pending = dialog.request(content);
  await shown();
  window().isVisible.mockReturnValue(false);
  window().isFocused.mockReturnValue(false);
  window().emit("hide");
  expect(await pending).toBe(false);
  expect(parent.setFocusable).toHaveBeenLastCalledWith(true);
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  dialog.dispose();
});

test("macOS hide followed by native key loss cancels before recovery can show the child again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup("darwin");
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(100);
  window().isVisible.mockReturnValue(false);
  window().emit("hide");
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", true);
  // Cocoa may report key focus until the subsequent native blur notification.
  window().isFocused.mockReturnValue(false);
  window().emit("blur");
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  expect(await pending).toBe(false);
  await vi.advanceTimersByTimeAsync(6000);
  expect(window().show).toHaveBeenCalledOnce();
  window().isVisible.mockReturnValue(true);
  window().isFocused.mockReturnValue(true);
  const next = dialog.request(content);
  await vi.advanceTimersByTimeAsync(100);
  const id = await shown();
  window().isFocused.mockReturnValue(false);
  window().emit("blur");
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", true);
  answer(id, false);
  expect(await next).toBe(false);
  dialog.dispose();
});

test("native occlusion events during reparent/show do not cancel the request being presented", async () => {
  const dialog = setup();
  window().show.mockImplementation(() => {
    window().isVisible.mockReturnValue(false);
    window().isFocused.mockReturnValue(false);
    parent.isVisible.mockReturnValue(false);
    window().emit("hide");
    parent.emit("hide");
    window().isVisible.mockReturnValue(true);
    window().isFocused.mockReturnValue(true);
    parent.isVisible.mockReturnValue(true);
  });
  const pending = dialog.request(content);
  const id = await shown();
  expect(window().hide).not.toHaveBeenCalled();
  answer(id, true);
  expect(await pending).toBe(true);
  dialog.dispose();
});

for (const platform of ["linux", "darwin"] as const) {
  for (const target of ["child", "parent"] as const) {
    for (const event of ["hide", "minimize"] as const) {
      test(`${platform} ${target} ${event} during presentation declines before enabling consent and permits reuse`, async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const dialog = setup(platform);
        const native = target === "child" ? window() : parent;
        window().webContents.focus.mockImplementationOnce(() => {
          if (event === "hide") native.isVisible.mockReturnValue(false);
          else native.isMinimized.mockReturnValue(true);
          window().isFocused.mockReturnValue(false);
          native.emit(event);
        });
        const pending = dialog.request(content);
        await vi.advanceTimersByTimeAsync(100);
        expect(await pending).toBe(false);
        expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
        expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
        expect(parent.webContents.listenerCount("before-mouse-event")).toBe(0);
        expect(window().webContents.send).not.toHaveBeenCalledWith(
          "confirmation:render",
          expect.objectContaining({ presented: true }),
        );
        await vi.advanceTimersByTimeAsync(6000);
        expect(window().show).toHaveBeenCalledOnce();
        window().isFocused.mockReturnValue(true);
        native.isVisible.mockReturnValue(true);
        native.isMinimized.mockReturnValue(false);
        const next = dialog.request(content);
        await vi.advanceTimersByTimeAsync(100);
        const id = await shown();
        answer(id, false);
        expect(await next).toBe(false);
        dialog.dispose();
      });
    }
  }
}

test.each(["win32", "linux"] as const)("%s preserves native enabled state", async (platform) => {
  const dialog = setup(platform);
  const result = dialog.request(content);
  const id = await shown();
  if (platform === "win32") expect(parent.setEnabled).toHaveBeenLastCalledWith(false);
  else expect(parent.setEnabled).not.toHaveBeenCalled();
  answer(id, false);
  expect(await result).toBe(false);
  if (platform === "win32") expect(parent.setEnabled).toHaveBeenLastCalledWith(true);
  dialog.dispose();
});

test.each([
  { x: -9000, y: 200, width: 440, height: 240 },
  { x: 190, y: 200, width: 0, height: 240 },
  { x: 190, y: 200, width: 440, height: 0 },
  { x: 190, y: 200, width: 1, height: 1 },
  { x: 1910, y: 1070, width: 440, height: 240 },
])("focused mapped geometry %j cannot approve", async (bounds) => {
  const dialog = setup();
  const result = dialog.request(content);
  const id = await shown();
  window().getBounds.mockReturnValue(bounds);
  answer(id, true);
  expect(await result).toBe(false);
  dialog.dispose();
});

test.each(["isFocused", "isVisible", "isMinimized"] as const)(
  "lost %s cannot authorize cleanup or a removal selection",
  async (state) => {
    const dialog = setup();
    const act = vi.fn();
    const pending = dialog.request({
      ...content,
      feed: {
        current: () => ({
          stage: "ready",
          progress: { total: 0, done: 0, phase: "fetch", stopped: false, items: [] },
        }),
        subscribe: () => () => {},
        act,
      },
    });
    const id = await shown();
    window()[state].mockReturnValue(state === "isMinimized");
    answer(id, true);
    expect(await pending).toBe(false);
    expect(act).not.toHaveBeenCalled();
    dialog.dispose();
  },
);

test("blocked board clicks and focus re-present instead of only focusing an invisible child", async () => {
  const dialog = setup();
  const result = dialog.request(content);
  const id = await shown();
  const preventDefault = vi.fn();
  parent.webContents.emit("before-mouse-event", { preventDefault }, { type: "mouseDown" });
  parent.webContents.emit("before-input-event", { preventDefault }, { type: "keyDown" });
  parent.emit("focus");
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(window().show).toHaveBeenCalledTimes(4);
  expect(window().moveTop).toHaveBeenCalledTimes(4);
  answer(id, false);
  expect(await result).toBe(false);
  dialog.dispose();
});

test("resume, unlock, display changes and parent show/restore repair presentation and dispose listeners", async () => {
  const dialog = setup();
  const result = dialog.request(content);
  const id = await shown();
  for (const event of ["resume", "unlock-screen"]) mock.power?.emit(event);
  for (const event of ["display-metrics-changed", "display-removed"]) mock.screen?.emit(event);
  for (const event of ["show", "restore"]) parent.emit(event);
  expect(window().show).toHaveBeenCalledTimes(7);
  answer(id, false);
  expect(await result).toBe(false);
  for (const event of ["resume", "unlock-screen"]) expect(mock.power?.listenerCount(event)).toBe(0);
  for (const event of ["display-metrics-changed", "display-removed"])
    expect(mock.screen?.listenerCount(event)).toBe(0);
  for (const event of ["show", "restore"]) expect(parent.listenerCount(event)).toBe(0);
  dialog.dispose();
});

test("silent geometry loss after the first successful check is repaired by the periodic guard", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  const result = dialog.request(content);
  await vi.advanceTimersByTimeAsync(1000);
  window().bounds.x = -9000;
  await vi.advanceTimersByTimeAsync(5000);
  expect(window().show).toHaveBeenCalledTimes(2);
  expect(window().bounds.x).toBe(190);
  await vi.advanceTimersByTimeAsync(1000);
  dialog.dispose();
  expect(await result).toBe(false);
});

test("native presentation exceptions decline and release every input guard", async () => {
  const dialog = setup();
  window().show.mockImplementation(() => {
    throw Error("native failure");
  });
  expect(await dialog.request(content)).toBe(false);
  expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
  expect(mock.power?.listenerCount("resume")).toBe(0);
  dialog.dispose();
});

test("sizes converge in the hidden viewport before presenting, and equal reports do not delay show", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mock.autoSize = false;
  const dialog = setup();
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  resize({ width: 548, height: 280 });
  expect(window().webContents.send).toHaveBeenLastCalledWith(
    "confirmation:render",
    expect.objectContaining({ presented: false }),
  );
  expect(window().getBounds()).toEqual({ x: 136, y: 180, width: 548, height: 280 });
  parent.emit("focus");
  await vi.advanceTimersByTimeAsync(60);
  resize({ width: 540, height: 240 });
  await vi.advanceTimersByTimeAsync(60);
  expect(window().show).not.toHaveBeenCalled();
  resize({ width: 540, height: 240 });
  await vi.advanceTimersByTimeAsync(40);
  expect(window().show).toHaveBeenCalledOnce();
  expect(window().getBounds()).toEqual({ x: 140, y: 200, width: 540, height: 240 });
  expect(window().webContents.send).toHaveBeenLastCalledWith(
    "confirmation:render",
    expect.objectContaining({ presented: true }),
  );
  resize({ width: 540, height: 240 });
  await vi.advanceTimersByTimeAsync(2000);
  expect(window().show).toHaveBeenCalledOnce();
  dialog.dispose();
  expect(await pending).toBe(false);
});

test("cancellation clears a pending presentation and a native sizing error fails closed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  const controller = new AbortController();
  const pending = dialog.request(content, controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await vi.advanceTimersByTimeAsync(2000);
  expect(window().show).not.toHaveBeenCalled();
  expect(await pending).toBe(false);
  window().setBounds.mockImplementation(() => {
    throw Error("native failure");
  });
  const next = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  resize({ width: 500, height: 300 });
  await vi.advanceTimersByTimeAsync(2000);
  expect(await next).toBe(false);
  dialog.dispose();
});

test("a first measurement at 911 ms withdraws the hidden quit request before it can settle", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mock.autoSize = false;
  const dialog = setup();
  const pending = dialog.requestOutcome({ ...content, accept: "Stop all and quit" });
  await vi.advanceTimersByTimeAsync(911);
  resize({ width: 540, height: 226 });
  await vi.advanceTimersByTimeAsync(89);
  await expect(pending).resolves.toBe("unavailable");
  expect(window().webContents.send).toHaveBeenLastCalledWith("confirmation:render", null);
  await vi.advanceTimersByTimeAsync(100);
  expect(window().show).not.toHaveBeenCalled();
  dialog.dispose();
});

test("unsettled consent is declined and layout churn cannot extend the one-second deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mock.autoSize = false;
  const dialog = setup();
  const early = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  resize({ width: 540, height: 280 });
  const request: unknown = window().webContents.send.mock.calls.at(-1)?.[1];
  if (!request || typeof request !== "object" || !("id" in request)) throw Error("Missing request");
  answer(request.id, true);
  expect(await early).toBe(false);
  const pending = dialog.request(content);
  await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 11; index++) {
    resize({ width: 540, height: 280 + index });
    await vi.advanceTimersByTimeAsync(90);
  }
  await vi.advanceTimersByTimeAsync(100);
  expect(await pending).toBe(false);
  expect(window().show).not.toHaveBeenCalled();
  dialog.dispose();
});

test.each([true, false])(
  "deliberate dismissal restores native and web input focus (answer %s)",
  async (accepted) => {
    const dialog = setup();
    const pending = dialog.request(content);
    const id = await shown();
    parent.webContents.focus.mockImplementationOnce(() => {
      expect(parent.webContents.send).not.toHaveBeenCalledWith("confirmation:scrim", false);
    });
    answer(id, accepted);
    await expect(pending).resolves.toBe(accepted);
    expect(parent.focus).toHaveBeenCalledOnce();
    expect(parent.webContents.focus).toHaveBeenCalledOnce();
    dialog.dispose();
  },
);

test.each(["abort", "answer", "unavailable", "dispose"])(
  "%s after focus moves elsewhere never activates the board",
  async (reason) => {
    const dialog = setup();
    const controller = new AbortController();
    const pending = dialog.request(content, controller.signal);
    const id = await shown();
    window().isFocused.mockReturnValue(false);
    if (reason === "abort") controller.abort();
    else if (reason === "answer") answer(id, false);
    else if (reason === "unavailable") {
      window().isVisible.mockReturnValue(false);
      window().emit("hide");
    } else dialog.dispose();
    await expect(pending).resolves.toBe(false);
    expect(parent.focus).not.toHaveBeenCalled();
    expect(parent.webContents.focus).not.toHaveBeenCalled();
    dialog.dispose();
  },
);

test("availability rejection does not restore even if the child still reports key focus", async () => {
  const dialog = setup();
  const pending = dialog.request(content);
  await shown();
  parent.isMinimized.mockReturnValue(true);
  parent.emit("minimize");
  await expect(pending).resolves.toBe(false);
  expect(parent.focus).not.toHaveBeenCalled();
  expect(parent.webContents.focus).not.toHaveBeenCalled();
  dialog.dispose();
});

test("Windows releases native input and focuses web contents before dismissing the scrim", async () => {
  const dialog = setup("win32");
  const pending = dialog.request(content);
  const id = await shown();
  parent.webContents.send.mockImplementationOnce((channel: unknown, visible: unknown) => {
    expect(channel).toBe("confirmation:scrim");
    expect(visible).toBe(false);
    expect(parent.setEnabled).toHaveBeenLastCalledWith(true);
    expect(parent.webContents.focus).toHaveBeenCalledOnce();
  });
  answer(id, false);
  await expect(pending).resolves.toBe(false);
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  dialog.dispose();
});

test("copying a removal path requires this presented request and trusted frame, never answers it", async () => {
  const dialog = setup();
  const pending = dialog.request({
    title: "Remove?",
    accept: "Remove",
    worktreePath: "/tree",
    changes: "R  new.txt\0old.txt\0",
  });
  const id = await shown();
  const contents = window().webContents;
  const trusted = { sender: contents, senderFrame: contents.mainFrame };
  const copy = (...args: unknown[]) => mock.ipc.get("confirmation:copy-path")?.(trusted, ...args);
  for (const [target, expected] of [
    ["worktree", "/tree"],
    ["change:0", "new.txt"],
    ["change:1", "old.txt"],
  ]) {
    copy(id, target, 1);
    await Promise.resolve();
    expect(mock.copy).toHaveBeenLastCalledWith(expected);
    expect(contents.send).toHaveBeenLastCalledWith("confirmation:copy-result", 1, true);
  }
  mock.copy.mockClear();
  for (const args of [
    ["stale", "worktree", 2],
    [id, "unknown", 2],
  ]) {
    copy(...args);
    expect(contents.send).toHaveBeenLastCalledWith("confirmation:copy-result", 2, false);
  }
  for (const args of [[], [id, "worktree"], [id, "worktree", -1], [id, "worktree", 1, "arbitrary"]])
    copy(...args);
  for (const event of [
    { sender: {}, senderFrame: contents.mainFrame },
    { sender: contents, senderFrame: null },
    { sender: contents, senderFrame: { url: CONFIRMATION_URL } },
  ])
    mock.ipc.get("confirmation:copy-path")?.(event, id, "worktree", 3);
  expect(mock.copy).not.toHaveBeenCalled();
  mock.copy.mockImplementationOnce(() => {
    throw new Error("clipboard");
  });
  copy(id, "worktree", 4);
  expect(contents.send).toHaveBeenLastCalledWith("confirmation:copy-result", 4, false);
  mock.copy.mockRejectedValueOnce(new Error("clipboard"));
  copy(id, "worktree", 4);
  await Promise.resolve();
  expect(contents.send).toHaveBeenLastCalledWith("confirmation:copy-result", 4, false);
  answer(id, false);
  await expect(pending).resolves.toBe(false);
  copy(id, "worktree", 5);
  expect(contents.send).toHaveBeenLastCalledWith("confirmation:copy-result", 5, false);
  dialog.dispose();
});

test("plugin consent retains the window, rejects running close, and dismisses the receipt", async () => {
  const dialog = setup();
  let progress: PluginSetupProgress | undefined;
  let update = () => {};
  const accept = vi.fn(() => {
    progress = {
      phase: "running",
      steps: [],
      commands: [],
      location: "~/.gemini/config/plugins/foom",
    };
    update();
  });
  const off = vi.fn();
  const result = dialog.request({
    title: "Install plugin?",
    accept: "Install",
    pluginFeed: {
      current: () => progress,
      subscribe: (listener) => {
        update = listener;
        return off;
      },
      accept,
    },
  });
  const id = await shown();
  answer(id, true);
  expect(accept).toHaveBeenCalledOnce();
  const child = window();
  expect(child.webContents.send.mock.calls.at(-1)?.[1]).toMatchObject({
    id,
    title: "Install plugin",
    pluginSetup: { phase: "running" },
  });
  expect(child.webContents.send.mock.calls.at(-1)?.[1]).not.toHaveProperty("pluginFeed");
  answer(id, false);
  child.emit("close", { preventDefault: vi.fn() });
  expect(child.hide).not.toHaveBeenCalled();
  if (!progress) throw Error("Missing progress");
  progress = { ...progress, phase: "success", receipt: "Installed v5" };
  update();
  answer(id, false);
  await expect(result).resolves.toBe(false);
  expect(off).toHaveBeenCalledOnce();
  dialog.dispose();
});

test("typed readiness failure is unavailable without aborting the caller", async () => {
  const load = Promise.withResolvers<undefined>();
  mock.load.mockReturnValueOnce(load.promise);
  const dialog = setup();
  const abort = new AbortController();
  const decision = dialog.requestOutcome(content, abort.signal);
  await Promise.resolve();
  load.reject(new Error("renderer failed"));
  await expect(decision).resolves.toBe("unavailable");
  expect(abort.signal.aborted).toBe(false);
  expect(window().show).not.toHaveBeenCalled();
  dialog.dispose();
});

test("a stalled page fails only its waiting admission and late activity cannot answer the next", async () => {
  vi.useFakeTimers();
  const stalledLoad = Promise.withResolvers<undefined>();
  mock.load.mockReturnValueOnce(stalledLoad.promise);
  const dialog = setup();
  const stalledChild = window();
  stalledChild.destroy.mockImplementation(() => {
    stalledChild.emit("closed");
  });
  const signal = new AbortController().signal;
  const stalled = dialog.requestOutcome(content, signal);
  const next = dialog.requestOutcome({ ...content, title: "Next decision" });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(stalledChild.destroy).not.toHaveBeenCalled();
  expect(stalledChild.webContents.send).not.toHaveBeenCalled();
  expect(parent.webContents.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(101);
  await expect(stalled).resolves.toBe("unavailable");
  expect(signal.aborted).toBe(false);
  expect(stalledChild.destroy).toHaveBeenCalledOnce();
  const replacement = window();
  expect(replacement).not.toBe(stalledChild);
  const id = await shown();
  expect(replacement.webContents.send.mock.calls.at(-1)?.[1]).toMatchObject({
    title: "Next decision",
  });
  stalledLoad.resolve(undefined);
  stalledChild.webContents.emit("render-process-gone");
  const staleClose = { preventDefault: vi.fn() };
  stalledChild.emit("close", staleClose);
  expect(staleClose.preventDefault).not.toHaveBeenCalled();
  answer(id, true, {
    sender: stalledChild.webContents,
    senderFrame: stalledChild.webContents.mainFrame,
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(replacement.hide).not.toHaveBeenCalled();
  answer(id, false);
  await vi.advanceTimersByTimeAsync(1);
  await expect(next).resolves.toBe("declined");
  dialog.dispose();
});

test("a slow first page can still be presented after loading within the deadline", async () => {
  vi.useFakeTimers();
  const load = Promise.withResolvers<undefined>();
  mock.load.mockReturnValueOnce(load.promise);
  const dialog = setup();
  const child = window();
  const decision = dialog.requestOutcome(content);
  await vi.advanceTimersByTimeAsync(9_999);
  load.resolve(undefined);
  await vi.advanceTimersByTimeAsync(101);
  expect(window()).toBe(child);
  expect(child.destroy).not.toHaveBeenCalled();
  answer(await shown(), true);
  await vi.advanceTimersByTimeAsync(1);
  await expect(decision).resolves.toBe("accepted");
  dialog.dispose();
});

test("an idle prewarm has no destruction deadline until a decision needs it", async () => {
  vi.useFakeTimers();
  const load = Promise.withResolvers<undefined>();
  mock.load.mockReturnValueOnce(load.promise);
  const dialog = setup();
  const child = window();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(child.destroy).not.toHaveBeenCalled();

  const decision = dialog.requestOutcome(content);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(child.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(decision).resolves.toBe("unavailable");
  expect(child.destroy).toHaveBeenCalledOnce();
  dialog.dispose();
});

test("typed presentation exceptions are unavailable without aborting the caller", async () => {
  const dialog = setup();
  const abort = new AbortController();
  window().show.mockImplementation(() => {
    throw new Error("native failure");
  });
  await expect(dialog.requestOutcome(content, abort.signal)).resolves.toBe("unavailable");
  expect(abort.signal.aborted).toBe(false);
  expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
  dialog.dispose();
});

test("typed exhausted reachability is unavailable without aborting the caller", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  const abort = new AbortController();
  window().isFocused.mockReturnValue(false);
  const result = dialog.requestOutcome(content, abort.signal);
  await vi.advanceTimersByTimeAsync(2100);
  await expect(result).resolves.toBe("unavailable");
  expect(abort.signal.aborted).toBe(false);
  expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
  dialog.dispose();
});

test.each(["answer", "native-close", "abort"] as const)(
  "typed deliberate %s is distinct from unavailable",
  async (cause) => {
    const dialog = setup();
    const abort = new AbortController();
    const result = dialog.requestOutcome(content, abort.signal);
    const id = await shown();
    if (cause === "answer") answer(id, false);
    else if (cause === "native-close") window().emit("close", { preventDefault: vi.fn() });
    else abort.abort();
    await expect(result).resolves.toBe(cause === "abort" ? "cancelled" : "declined");
    dialog.dispose();
  },
);

test("typed acceptance and pre-cancelled or disposed requests preserve their distinct outcomes", async () => {
  const dialog = setup();
  const accepted = dialog.requestOutcome(content);
  answer(await shown(), true);
  await expect(accepted).resolves.toBe("accepted");
  const abort = new AbortController();
  abort.abort();
  await expect(dialog.requestOutcome(content, abort.signal)).resolves.toBe("cancelled");
  dialog.dispose();
  await expect(dialog.requestOutcome(content)).resolves.toBe("unavailable");
});

test.each(["linux", "darwin", "win32"] as const)(
  "%s user confirmation waits outside Foom and recovers when any Foom window gains focus",
  async (platform) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dialog = setup(platform);
    const pending = dialog.request(content, undefined, { activate: true });
    await vi.advanceTimersByTimeAsync(1000);
    const id = await shown();
    const shows = window().show.mock.calls.length;
    const activations = mock.activate.mock.calls.length;
    window().isFocused.mockReturnValue(false);
    mock.focusedWindow.mockReturnValue(null);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(window().show).toHaveBeenCalledTimes(shows);
    expect(window().hide).not.toHaveBeenCalled();
    expect(mock.activate).toHaveBeenCalledTimes(activations);
    mock.focusedWindow.mockReturnValue(window());
    window().focus.mockImplementation(() => {
      window().isFocused.mockReturnValue(true);
      mock.app?.emit("browser-window-focus");
    });
    mock.app?.emit("browser-window-focus");
    expect(window().show).toHaveBeenCalledTimes(shows + 1);
    await vi.advanceTimersByTimeAsync(1000);
    answer(id, true);
    expect(await pending).toBe(true);
    expect(mock.app?.listenerCount("browser-window-focus")).toBe(0);
    dialog.dispose();
  },
);

test.each([
  "inactive answer",
  "another Foom window",
  "return without recovery",
  "non-user request",
])("%s still fails closed after a successful initial reachability check", async (failure) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  const pending = dialog.request(content, undefined, { activate: failure !== "non-user request" });
  await vi.advanceTimersByTimeAsync(1000);
  const id = await shown();
  window().isFocused.mockReturnValue(false);
  if (failure !== "another Foom window") mock.focusedWindow.mockReturnValue(null);
  if (failure === "inactive answer") answer(id, true);
  else {
    if (failure === "return without recovery") {
      await vi.advanceTimersByTimeAsync(35_000);
      mock.focusedWindow.mockReturnValue(window());
      mock.app?.emit("browser-window-focus");
    }
    await vi.advanceTimersByTimeAsync(7000);
  }
  expect(await pending).toBe(false);
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  dialog.dispose();
});

test("switching apps during the final periodic recovery check pauses its cancellation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dialog = setup();
  const pending = dialog.request(content, undefined, { activate: true });
  await vi.advanceTimersByTimeAsync(1000);
  const id = await shown();
  window().isFocused.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(window().show).toHaveBeenCalledTimes(2);
  mock.focusedWindow.mockReturnValue(null);
  await vi.advanceTimersByTimeAsync(35_000);
  expect(window().show).toHaveBeenCalledTimes(2);
  expect(window().hide).not.toHaveBeenCalled();
  answer(id, false);
  expect(await pending).toBe(false);
  dialog.dispose();
});

test.each(["linux", "darwin", "win32"] as const)(
  "%s typed SSH trust stays pending while paused and distinguishes recovery from real failure",
  async (platform) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const failure of [false, true]) {
      const dialog = setup(platform);
      const abort = new AbortController();
      const resolved = vi.fn();
      const pending = dialog.requestOutcome(
        { title: "Trust host key?", accept: "Trust host key" },
        abort.signal,
        { activate: true },
      );
      void pending.then(resolved);
      await vi.advanceTimersByTimeAsync(1000);
      const id = await shown();
      const child = window();
      const shows = child.show.mock.calls.length;
      child.isFocused.mockReturnValue(false);
      mock.focusedWindow.mockReturnValue(null);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(resolved).not.toHaveBeenCalled();
      expect(abort.signal.aborted).toBe(false);
      expect(child.show).toHaveBeenCalledTimes(shows);
      expect(child.hide).not.toHaveBeenCalled();
      mock.focusedWindow.mockReturnValue(child);
      if (failure)
        child.show.mockImplementation(() => {
          throw new Error("native presentation failed after pause");
        });
      else child.focus.mockImplementation(() => child.isFocused.mockReturnValue(true));
      mock.app?.emit("browser-window-focus");
      if (!failure) {
        await vi.advanceTimersByTimeAsync(1000);
        answer(id, true);
      }
      await expect(pending).resolves.toBe(failure ? "unavailable" : "accepted");
      expect(abort.signal.aborted).toBe(false);
      expect(mock.app?.listenerCount("browser-window-focus")).toBe(0);
      dialog.dispose();
    }
  },
);

test("approval queues stay hidden without blocking the board, open explicitly, and validate row answers", async () => {
  vi.useFakeTimers();
  const approve = vi.fn();
  const presented = vi.fn();
  let publish = () => {};
  const row = {
    kind: "Worktree removal" as const,
    origin: "Claude · Tile 1 · repo",
    repeats: 1,
    request: { ...content, id: "row", presented: true, theme },
  };
  const dialog = setup();
  const abort = new AbortController();
  const result = dialog.request(
    {
      title: "Approvals",
      accept: "Approve",
      approvalFeed: {
        current: () => [row],
        subscribe: (listener) => {
          publish = listener;
          return vi.fn();
        },
        answer: approve,
        presented,
      },
    },
    abort.signal,
  );
  await vi.advanceTimersByTimeAsync(200);
  expect(window().show).not.toHaveBeenCalled();
  expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
  expect(parent.webContents.send).not.toHaveBeenCalledWith("confirmation:scrim", true);
  const event = { sender: window().webContents, senderFrame: window().webContents.mainFrame };
  dialog.openApprovals();
  const id = await shown();
  expect(presented).toHaveBeenCalledWith(true);
  expect(window().getBounds().y).toBe(44);
  window().emit("move");
  await vi.advanceTimersByTimeAsync(900);
  answer("row", true, { ...event, senderFrame: { url: CONFIRMATION_URL } });
  answer("unknown", true);
  answer("row", ["row"]);
  expect(approve).not.toHaveBeenCalled();
  answer("row", true);
  answer(id, ["row"]);
  answer(id, [42]);
  expect(approve.mock.calls).toEqual([
    ["row", true],
    [id, ["row"]],
  ]);
  approve.mockClear();
  parent.getContentBounds.mockReturnValue({ x: 10, y: 20, width: 1000, height: 800 });
  parent.emit("resize");
  window().emit("resize");
  const revision: unknown = window().webContents.send.mock.calls.at(-1)?.[1];
  if (!revision || typeof revision !== "object" || !("geometryRevision" in revision))
    throw Error("Missing native geometry revision");
  expect(typeof revision.geometryRevision).toBe("number");
  answer("row", true);
  answer("row", false);
  answer(id, ["row"]);
  expect(approve).not.toHaveBeenCalled();
  // Wall-clock changes and repeated native notifications cannot shorten or extend the guard.
  vi.setSystemTime(Date.now() + 100000);
  await vi.advanceTimersByTimeAsync(899);
  window().emit("move");
  window().emit("resize");
  answer("row", true);
  expect(approve).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  answer("row", true);
  answer(id, ["row"]);
  expect(approve).toHaveBeenCalledTimes(2);
  mock.autoSize = false;
  // Native events may arrive after input. Even a one-DIP change within the
  // existing reachability tolerance must revoke approval before the event.
  for (const field of ["x", "y", "width", "height"] as const) {
    approve.mockClear();
    window().bounds = { ...window().bounds, [field]: window().bounds[field] + 1 };
    answer("row", true);
    expect(approve).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(899);
    window().emit(field === "x" || field === "y" ? "move" : "resize");
    answer("row", false);
    expect(approve).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    answer("row", true);
    expect(approve).toHaveBeenCalledOnce();
  }
  answer(id, ["row"]);
  window().isFocused.mockReturnValue(false);
  answer("row", true);
  expect(approve).toHaveBeenCalledTimes(2);
  publish();
  const hide = mock.ipc.get("confirmation:hide-approvals");
  hide?.({ ...event, senderFrame: { url: CONFIRMATION_URL } });
  expect(window().hide).not.toHaveBeenCalled();
  hide?.(event);
  expect(window().hide).toHaveBeenCalledOnce();
  expect(presented).toHaveBeenLastCalledWith(false);
  window().emit("hide");
  window().isVisible.mockReturnValue(false);
  window().emit("minimize");
  expect(presented).toHaveBeenLastCalledWith(false);
  window().isVisible.mockReturnValue(true);
  const closing = { preventDefault: vi.fn() };
  window().emit("close", closing);
  expect(closing.preventDefault).toHaveBeenCalled();
  abort.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toBe(false);
  dialog.dispose();
});

test("an explicitly opened queue fails closed when its trusted page never becomes ready", async () => {
  vi.useFakeTimers();
  mock.autoSize = false;
  const dialog = setup();
  const presented = vi.fn();
  const result = dialog.request({
    title: "Approvals",
    accept: "Approve",
    approvalFeed: { current: () => [], subscribe: () => () => {}, answer: vi.fn(), presented },
  });
  await vi.advanceTimersByTimeAsync(0);
  window().isMinimized.mockReturnValue(true);
  dialog.openApprovals();
  expect(window().restore).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1001);
  expect(await result).toBe(false);
  expect(window().show).not.toHaveBeenCalled();
  dialog.dispose();
});

test("moving the visible queue releases the former board and revokes decision readiness", async () => {
  vi.useFakeTimers();
  const approve = vi.fn();
  const presented = vi.fn();
  const row = {
    kind: "Background" as const,
    origin: "Fixture",
    repeats: 1,
    request: { ...content, id: "row", presented: true, theme },
  };
  const second = new BrowserWindow();
  const secondMock = window();
  secondMock.getContentBounds.mockReturnValue(parent.getContentBounds());
  const dialog = setup();
  // Identical bounds still require a new decision delay when the owner changes.
  const result = dialog.request({
    title: "Approvals",
    accept: "Approve",
    approvalFeed: {
      current: () => [row],
      subscribe: () => () => {},
      answer: approve,
      presented,
    },
  });
  dialog.openApprovals();
  await vi.advanceTimersByTimeAsync(1200);
  expect(parent.webContents.listenerCount("before-input-event")).toBe(1);
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", true);
  parent.webContents.send.mockClear();
  parent.webContents.emit("did-finish-load");
  expect(parent.webContents.send.mock.calls).toEqual([["confirmation:scrim", true]]);
  dialog.openApprovals(second);
  expect(mock.windows).toHaveLength(2);
  expect(window().setParentWindow).toHaveBeenLastCalledWith(second);
  expect(parent.webContents.listenerCount("before-input-event")).toBe(0);
  expect(parent.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  expect(secondMock.webContents.listenerCount("before-input-event")).toBe(1);
  expect(secondMock.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", true);
  parent.webContents.send.mockClear();
  parent.webContents.emit("did-finish-load");
  expect(parent.webContents.send).not.toHaveBeenCalled();
  secondMock.webContents.send.mockClear();
  secondMock.webContents.emit("render-process-gone");
  secondMock.webContents.emit("did-finish-load");
  expect(secondMock.webContents.send.mock.calls).toEqual([["confirmation:scrim", true]]);
  parent.emit("closed");
  expect(dialog.isDisposed).toBe(false);
  answer("row", true);
  expect(approve).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(900);
  answer("row", true);
  expect(approve).toHaveBeenCalledWith("row", true);
  second.emit("closed");
  expect(dialog.isDisposed).toBe(true);
  expect(secondMock.webContents.listenerCount("before-input-event")).toBe(0);
  expect(secondMock.webContents.send).toHaveBeenLastCalledWith("confirmation:scrim", false);
  secondMock.webContents.send.mockClear();
  secondMock.webContents.emit("did-finish-load");
  expect(secondMock.webContents.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0);
  await expect(result).resolves.toBe(false);
});

test("dispatcher elevation accepts only a unique selection displayed by the trusted dialog", async () => {
  const dialog = setup();
  const selectDispatcherRepositories = vi.fn();
  const elevation = {
    title: "Elevate to dispatcher",
    accept: "Elevate",
    dispatcherRepositories: [
      { path: "/fixture/source/team/project", name: "team/project", running: true },
    ],
    selectDispatcherRepositories,
  };
  const approved = dialog.request(elevation);
  const firstId = await shown();
  for (const invalid of [
    true,
    ["missing"],
    ["/fixture/source/team/project", "/fixture/source/team/project"],
    [null],
  ]) {
    answer(firstId, invalid);
  }
  expect(selectDispatcherRepositories).not.toHaveBeenCalled();
  answer(firstId, ["/fixture/source/team/project"], { sender: parent.webContents });
  expect(selectDispatcherRepositories).not.toHaveBeenCalled();
  answer(firstId, ["/fixture/source/team/project"]);
  await expect(approved).resolves.toBe(true);
  expect(selectDispatcherRepositories).toHaveBeenCalledExactlyOnceWith([
    "/fixture/source/team/project",
  ]);
  const declined = dialog.request({ ...elevation, title: "Elevate another session" });
  await vi.waitFor(() => {
    expect(window().webContents.send.mock.calls.at(-1)?.[1]).toHaveProperty(
      "title",
      "Elevate another session",
    );
  });
  answer(await shown(), false);
  await expect(declined).resolves.toBe(false);
  expect(selectDispatcherRepositories).toHaveBeenCalledTimes(1);
  dialog.dispose();
});
