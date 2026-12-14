import type { SettingsSection } from "../../../../src/shared/settings-window";
import type { BoardDecision, MessageBoardApi } from "../../../../src/shared/message-board";
import { agent, mock, settle, verdict } from "./app-board-fixture";
// @vitest-environment jsdom
import { act, fireEvent, render, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { Board } from "../../../../src/renderer/board/board-view";
import { App, SettingsApp } from "../../../../src/renderer/app";
import { createAppSource } from "../../../../src/renderer/board/live-board-source";
import { setupState } from "../../../fixtures/setup";
test("board starts empty, launches into a tile, and Settings keeps its view mounted", async () => {
  const screen = render(<App />);
  await settle();
  expect(screen.queryByRole("button", { name: "Preflight" })).toBeNull();
  expect(mock.create).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Local shell" })).toBeNull();
  expect(screen.queryByRole("button", { name: "New worktree" })).toBeNull();
  mock.workspace.mockResolvedValue({ repositories: [], terminals: [agent("a")] });
  act(() => mock.changed?.());
  await settle();
  fireEvent.click(screen.getByRole("treeitem", { name: /Running/ }));
  await settle();
  expect(mock.open).toHaveBeenCalledWith("a");
  const tile = screen.getByRole("region", { name: "Tile 1: Claude Code" });
  fireEvent.keyDown(tile, { key: "Escape" });
  expect(mock.kill).not.toHaveBeenCalled();
  act(() => mock.command?.("settings"));
  await settle();
  expect(mock.openSettings).toHaveBeenCalledWith(undefined);
  expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
  expect(tile.hasAttribute("hidden")).toBe(false);
  expect(mock.dispose).not.toHaveBeenCalled();
  mock.openSettings.mockRejectedValueOnce(new Error("gone"));
  fireEvent.click(screen.container.querySelector(".config-gear") ?? document.body);
  fireEvent.click(screen.getByRole("menuitem", { name: /^Settings/ }));
  await settle();
  expect(screen.getByRole("alert").textContent).toBe("Unable to open Settings.");
  fireEvent.click(screen.getByRole("button", { name: "Copy error text" }));
  await settle();
  expect(mock.sidebarCommand).toHaveBeenCalledWith({
    kind: "copy-error-text",
    error: "unable-to-open-settings",
  });
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("dialog", { name: "Action failed" })).toBeNull();
});
test("feedback failure is visible and retry leaves main in charge of attention", async () => {
  mock.workspace.mockResolvedValue({ repositories: [], terminals: [agent("a", verdict("a"))] });
  const screen = render(<App />);
  await settle();
  fireEvent.click(screen.getByRole("treeitem", { name: /Continue/ }));
  await settle();
  mock.feedback.mockRejectedValueOnce(new Error("disk full"));
  const dismiss = () => screen.getByRole("button", { name: "Dismiss incorrect attention flag" });
  expect(dismiss().textContent).toBe("Dismiss");
  expect(dismiss().title).toContain("false positive");
  fireEvent.click(dismiss());
  await settle();
  expect(screen.getByRole("alert").textContent).toContain("Unable to record feedback");
  fireEvent.click(dismiss());
  await settle();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(dismiss()).toBeTruthy();
});
test("unreadable settings fall back to the empty board; samples require the build flag", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  mock.setupState.mockRejectedValue(new Error("gone"));
  const screen = render(<App />);
  await settle();
  expect(screen.getByRole("main", { name: "Board" })).toBeTruthy();
  expect(error).toHaveBeenCalled();
  screen.unmount();
  mock.setupState.mockResolvedValue(setupState({ setupComplete: true }));
  vi.stubGlobal("FOOM_SAMPLE_BOARD", true);
  const sample = render(<App />);
  await settle();
  expect(sample.container.querySelectorAll('[data-kind="sample"]')).toHaveLength(9);
  vi.unstubAllGlobals();
});
test("first run still performs setup before opening the board, without a Preflight footer button", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  window.desktop.checkReadiness = vi.fn(() =>
    Promise.resolve({
      git: "ready" as const,
      platform: "linux" as const,
      forges: [],
    }),
  );
  mock.setupState.mockResolvedValue(setupState());
  const screen = render(<App />);
  await settle();
  expect(screen.queryByRole("main", { name: "Board" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Start preflight" }));
  await settle();
  for (let step = 0; step < 2; step++) {
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await settle();
  }
  fireEvent.click(screen.getByRole("button", { name: "Launch" }));
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  await settle();
  expect(screen.getByRole("main", { name: "Board" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Preflight" })).toBeNull();
});

test("main's cosmetic scrim follows visibility and unsubscribes when the app unmounts", async () => {
  const showPopover = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "showPopover", {
    configurable: true,
    value: showPopover,
  });
  let receive: (visible: boolean) => void = () => undefined;
  const off = vi.fn();
  Object.defineProperty(window.desktop, "confirmations", {
    configurable: true,
    value: {
      onScrim(callback: (visible: boolean) => void) {
        receive = callback;
        return off;
      },
    },
  });
  const view = render(<App />);
  await settle();
  const input = document.createElement("textarea");
  view.container.append(input);
  input.focus();
  // The board may process preparation and cancellation in one React batch.
  act(() => {
    receive(true);
    receive(false);
    input.blur();
  });
  expect(document.activeElement).toBe(input);
  act(() => {
    receive(false);
    receive(true);
    receive(true);
  });
  input.blur();
  act(() => {
    receive(false);
    receive(true);
  });
  expect(showPopover).toHaveBeenCalledOnce();
  expect(
    view.container.querySelector(".board-confirmation-scrim")?.getAttribute("aria-hidden"),
  ).toBe("true");
  act(() => {
    receive(false);
    // Native popover dismissal can clear focus before React commits removal.
    input.blur();
  });
  expect(view.container.querySelector(".board-confirmation-scrim")).toBeNull();
  expect(document.activeElement).toBe(input);
  act(() => {
    receive(true);
  });
  act(() => {
    receive(false);
  });
  const other = document.createElement("button");
  view.container.append(other);
  other.focus();
  expect(document.activeElement).toBe(other);
  expect(showPopover).toHaveBeenCalled();
  view.unmount();
  Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
  expect(off).toHaveBeenCalledOnce();
});
test("live preview arrivals refresh main-owned inventory before asking the board to place", async () => {
  let listener:
    | ((id: string, expiresAt: number) => Promise<"landing" | "empty" | "sidebar">)
    | undefined;
  const close = vi.fn(() => Promise.resolve());
  const off = vi.fn();
  Object.defineProperty(window.desktop, "previews", {
    configurable: true,
    value: {
      close,
      onPlace: (callback: typeof listener) => {
        listener = callback;
        return off;
      },
    },
  });
  const inventory = vi.spyOn(window.desktop, "sidebarInventory").mockResolvedValue({
    repositories: [],
    shell: "bash",
    previewActions: [{ id: "open", terminalId: "agent", path: "plan.md", at: 100 }],
    previews: [
      {
        id: "preview",
        openedBy: { terminalId: "agent", agent: "claude" },
        relativePath: "plan.md",
        kind: "markdown",
        repository: "/repo",
        worktree: "/tree",
        network: false,
      },
    ],
  });
  const source = createAppSource();
  expect(source.previews?.getHistory?.()).toEqual([]);
  const callback = vi.fn(() => Promise.resolve("empty" as const));
  const dispose = source.previews?.onPlace?.(callback);
  if (!listener || !dispose) throw new Error("Missing preview arrival");
  expect(await listener("preview", 1234)).toBe("empty");
  expect(inventory).toHaveBeenCalled();
  expect(source.previews?.getSnapshot()).toMatchObject([{ id: "preview" }]);
  expect(source.previews?.getHistory?.()).toEqual([
    { id: "open", terminalId: "agent", path: "plan.md", at: 100 },
  ]);
  expect(source.previews?.getSnapshot()[0]?.openedBy).toEqual({
    terminalId: "agent",
    agent: "claude",
  });
  expect(callback).toHaveBeenCalledWith("preview", 1234);
  await source.previews?.close("preview");
  expect(close).toHaveBeenCalledWith("preview");
  dispose();
  expect(off).toHaveBeenCalled();
  delete window.desktop.previews;
});

test("the application owns and disposes preview composition independently of tile mounting", async () => {
  const off = vi.fn();
  const cover = vi.fn(() => Promise.resolve());
  const onSnapshots = vi.fn(() => off);
  window.desktop.previews = {
    reload: vi.fn(async () => {}),
    popout: vi.fn(),
    pick: vi.fn(),
    network: vi.fn(),
    close: vi.fn(),
    bounds: vi.fn(),
    painted: vi.fn(async () => {}),
    cover,
    onSnapshots,
  };
  Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [] });
  const screen = render(<App />);
  await act(async () => {});
  expect(onSnapshots).toHaveBeenCalled();
  screen.unmount();
  expect(off).toHaveBeenCalled();
  expect(cover).toHaveBeenCalledWith(false);
  delete window.desktop.previews;
  Reflect.deleteProperty(document, "getAnimations");
});

test.each([
  ["licenses", "Licenses"],
  ["notices", "Third-party notices"],
] as const)("application re-presents %s above About on every request", async (id, title) => {
  const shown = vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    this.setAttribute("open", "");
  });
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    this.removeAttribute("open");
  });
  let receive: (id: "licenses" | "notices") => void = () => {};
  const off = vi.fn();
  vi.mocked(window.desktop.appMenu.onLegal).mockImplementation((callback) => {
    receive = callback;
    return off;
  });
  const commands = new Set<Parameters<typeof window.desktop.onBoardCommand>[0]>();
  vi.spyOn(window.desktop, "onBoardCommand").mockImplementation((listener) => {
    commands.add(listener);
    return () => {
      commands.delete(listener);
    };
  });
  vi.mocked(window.desktop.appMenu.version).mockResolvedValue({ app: "1", electron: "1" });
  const view = render(<App />);
  await settle();
  act(() => {
    receive(id);
  });
  await settle();
  const first = view.getByRole("dialog", { name: title });
  act(() => {
    for (const command of commands) command("about");
  });
  await settle();
  const about = view.getByRole("dialog", { name: "About Foom" });
  expect(shown.mock.contexts.at(-1)).toBe(about);
  vi.mocked(window.desktop.appMenu.execute).mockImplementation(() => {
    receive(id);
    return Promise.resolve();
  });
  fireEvent.click(view.getByRole("button", { name: title }));
  await settle();
  const reopened = view.getByRole("dialog", { name: title });
  expect(reopened).not.toBe(first);
  expect(shown.mock.contexts.at(-1)).toBe(reopened);
  expect(view.getByText("Bundled legal text")).toBeTruthy();
  fireEvent.click(within(reopened).getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog", { name: title })).toBeNull();
  expect(view.getByRole("dialog", { name: "About Foom" })).toBe(about);
  view.unmount();
  expect(off).toHaveBeenCalledOnce();
});

test("closing the independent Settings window restores the original terminal input", async () => {
  mock.workspace.mockResolvedValue({ repositories: [], terminals: [agent("a")] });
  const screen = render(<App />);
  await settle();
  fireEvent.click(screen.getByRole("treeitem", { name: /Running/ }));
  await settle();
  const input = document.createElement("textarea");
  input.className = "xterm-helper-textarea";
  screen.container.querySelector(".tile-terminal")?.append(input);
  act(() => {
    input.focus();
  });
  act(() => mock.command?.("settings"));
  await settle();
  input.blur();
  act(() => mock.settingsClosed?.());
  await settle();
  expect(document.activeElement).toBe(input);
});

test("the amber approval count opens the trusted queue without moving focus on arrival", async () => {
  let receive: (count: number) => void = () => {};
  const open = vi.fn<() => Promise<void>>().mockResolvedValue();
  const off = vi.fn();
  const source = createAppSource();
  source.confirmations = {
    subscribe: () => () => {},
    confirm: () => Promise.resolve(),
    cancel: () => Promise.resolve(),
    onApprovals: (callback) => {
      receive = callback;
      return off;
    },
    openApprovals: open,
  };
  const screen = render(<Board source={source} />);
  await settle();
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  act(() => {
    receive(2);
  });
  expect(document.activeElement).toBe(input);
  const waiting = screen.getByRole("button", { name: "2 approvals waiting" });
  expect(waiting.className).toBe("approvals-waiting");
  fireEvent.click(waiting);
  expect(open).toHaveBeenCalledOnce();
  open.mockRejectedValueOnce(Error("closed"));
  fireEvent.click(waiting);
  await settle();
  act(() => {
    receive(1);
  });
  expect(screen.getByRole("button", { name: "1 approval waiting" })).toBeTruthy();
  act(() => {
    receive(0);
  });
  expect(screen.queryByRole("button", { name: /approvals? waiting/ })).toBeNull();
  screen.unmount();
  expect(off).toHaveBeenCalled();
  input.remove();
});

test("the tile and Board footer share decisions and Hide retains the draft", async () => {
  const row: BoardDecision = {
    repository: "repo-id",
    post: "q",
    index: 0,
    status: "open",
    question: {
      title: "Proceed with this plan?",
      options: [
        { id: "go", label: "Proceed" },
        { id: "hold", label: "Hold" },
      ],
    },
  };
  const decide = vi.fn<NonNullable<MessageBoardApi["decisions"]>>(({ repository, watch }) =>
    Promise.resolve({
      counts: { "repo-id": 1 },
      orchestrators: { a: "repo-id" },
      questions: repository || watch.length ? [row] : [],
    }),
  );
  const api = {
    decisions: decide,
    threads: vi.fn(() =>
      Promise.resolve({ repositories: [{ id: "repo-id", name: "app" }], threads: [], next: null }),
    ),
  };
  Object.defineProperty(window.desktop, "messageBoard", { configurable: true, value: api });
  mock.workspace.mockResolvedValue({
    repositories: [],
    terminals: [
      {
        ...agent("a"),
        orchestration: { role: "orchestrator", active: true, children: 0, history: [] },
      },
    ],
  });
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    this.setAttribute("open", "");
  });
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    this.removeAttribute("open");
  });
  const screen = render(<App />);
  await settle();
  const divider = screen.getByRole("separator", { name: "Sidebar width" });
  fireEvent.keyDown(divider, { key: "Home" });
  expect(divider.getAttribute("aria-valuenow")).toBe("240");
  const sidebar = screen.getByRole("treeitem", { name: /1 decision/ });
  fireEvent.click(sidebar);
  await settle();
  const pill = () => screen.getByRole("button", { name: "1 decision needed from you" });
  expect(screen.getByRole("button", { name: "Open message board, 1 decision" }).textContent).toBe(
    "Board ◇ 1",
  );
  expect(screen.getByText(/1 need you ·/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open message board, 1 decision" }));
  await settle();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof decide>>>();
  decide.mockReturnValueOnce(pending.promise);
  const queue = screen.getByRole("button", { name: /app · 1 decision/ });
  fireEvent.click(queue);
  expect(decide).toHaveBeenLastCalledWith({ repository: "repo-id", watch: [] });
  fireEvent.keyDown(queue, { key: "Escape" });
  pending.resolve({ counts: { "repo-id": 1 }, questions: [row] });
  await settle();
  expect(screen.queryByRole("dialog", { name: / · decisions/ })).toBeNull();
  decide.mockRejectedValueOnce(new Error("Board unavailable"));
  fireEvent.click(pill());
  await settle();
  expect(screen.queryByRole("dialog", { name: / · decisions/ })).toBeNull();
  pill().focus();
  fireEvent.click(pill());
  await settle();
  expect(screen.queryByRole("button", { name: "1 decision needed from you" })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Proceed" }));
  fireEvent.click(
    within(screen.getByRole("dialog", { name: / · decisions/ })).getByRole("button", {
      name: "Hide",
    }),
  );
  act(() => {
    vi.advanceTimersByTime(16);
  });
  expect(document.activeElement).toBe(pill());
  fireEvent.click(screen.getByRole("button", { name: "Open message board, 1 decision" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /app · 1 decision/ }));
  await settle();
  expect(screen.getByRole("radio", { name: "Proceed" })).toHaveProperty("checked", true);
  fireEvent.click(
    within(screen.getByRole("dialog", { name: / · decisions/ })).getByRole("button", {
      name: "Hide",
    }),
  );
});

function settingsBridge() {
  const route = vi.fn<() => Promise<SettingsSection>>(() => Promise.resolve("general"));
  const close = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const rememberSection = vi.fn<(_name: SettingsSection) => Promise<void>>(() => Promise.resolve());
  const openConfigLaunchers = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const off = vi.fn();
  let select: ((name: SettingsSection) => void) | undefined;
  window.desktop.settingsWindow = {
    open: mock.openSettings,
    onClose: () => off,
    onEditsFlush: () => off,
    section: route,
    hostSuggestion: () => Promise.resolve(undefined),
    hostResult: () => Promise.resolve(),
    close,
    rememberSection,
    openConfigLaunchers,
    onSection: (listener) => {
      select = listener;
      return off;
    },
    onConfigLaunchers: () => off,
  };
  window.desktop.confirmations = {
    onScrim: () => off,
    confirm: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => Promise.resolve()),
    subscribe: () => off,
  };
  return {
    route,
    close,
    rememberSection,
    openConfigLaunchers,
    off,
    select: (name: SettingsSection) => select?.(name),
  };
}

test("Settings follows main's section links and asks its native owner to close", async () => {
  const bridge = settingsBridge();
  const screen = render(<SettingsApp />);
  await settle();
  expect(screen.getByRole("heading", { name: /^General$/ })).toBeTruthy();
  act(() => bridge.select("appearance"));
  await settle();
  expect(screen.getByRole("heading", { name: /^Appearance$/ })).toBeTruthy();
  fireEvent.click(
    within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", {
      name: /^General$/,
    }),
  );
  expect(bridge.rememberSection).toHaveBeenCalledWith("general");
  act(() => bridge.select("appearance"));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^config agent$/ }));
  expect(bridge.openConfigLaunchers).toHaveBeenCalledOnce();
  bridge.close.mockRejectedValueOnce(new Error("refused"));
  fireEvent.click(screen.getByRole("button", { name: "Close settings (Esc)" }));
  await settle();
  expect(bridge.close).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toBe("Unable to close Settings.");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("alert")).toBeNull();
  screen.unmount();
  expect(bridge.off).toHaveBeenCalled();
});

test("Settings shows a failure when main cannot provide initial state", async () => {
  settingsBridge().route.mockRejectedValueOnce(new Error("unavailable"));
  const screen = render(<SettingsApp />);
  await settle();
  expect(screen.getByRole("alert").textContent).toBe("Unable to open Settings.");
  expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
});

test("Settings reports a failed settings query independently of the initial section", async () => {
  settingsBridge();
  mock.setupState.mockRejectedValue(new Error("unavailable"));
  const screen = render(<SettingsApp />);
  await settle();
  expect(screen.getByRole("alert").textContent).toBe("Unable to open Settings.");
  expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
});
