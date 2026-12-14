import { installation, report, setupState } from "../../../fixtures/setup";
// @vitest-environment jsdom
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Board } from "../../../../src/renderer/board/board-view";
import type { PreviewApi } from "../../../../src/shared/previews";
import type {
  PreviewSummary,
  SidebarChange,
  SidebarInventory,
} from "../../../../src/shared/workspace";
import { agent, mock, settle } from "./app-board-fixture";
import { createAppSource } from "../../../../src/renderer/board/live-board-source";

const preview: PreviewSummary = {
  id: "d".repeat(32),
  repository: "/code/app",
  worktree: "/code/app",
  relativePath: "picked.md",
  kind: "markdown",
  network: false,
};
const base: SidebarInventory = {
  shell: "bash",
  repositories: [
    {
      path: "/code/app",
      name: "app",
      worktrees: [
        {
          path: "/code/app",
          branch: "main",
          head: "abc",
          bare: false,
          locked: false,
          prunable: false,
          managed: false,
        },
      ],
    },
  ],
  previews: [],
};
const withPreview: SidebarInventory = { ...base, previews: [preview] };
const named = (name: string): SidebarInventory => ({
  ...base,
  repositories: base.repositories.map((repository) => ({ ...repository, name })),
});
const closePreview = vi.fn(async () => {});
let place: Parameters<NonNullable<PreviewApi["onPlace"]>>[0] | undefined;

beforeEach(() => {
  place = undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  mock.sidebarInventory.mockResolvedValue(base);
  window.desktop.previews = {
    describe: vi.fn(() => Promise.resolve({ ...preview, repository: "" })),
    pick: vi.fn(() => Promise.resolve(preview.id)),
    onPlace: (callback) => {
      place = callback;
      return () => {};
    },
    reload: vi.fn(),
    network: vi.fn(),
    popout: vi.fn(),
    close: closePreview,
    bounds: vi.fn(async () => {}),
    painted: vi.fn(),
    cover: vi.fn(),
    onSnapshots: vi.fn(() => () => {}),
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test("picker publishes its ID while a newer inventory read is still pending", async () => {
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  const own = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(own.promise).mockReturnValueOnce(newer.promise);
  const picked = source.previews?.pick(preview.worktree);
  await settle();
  mock.changed?.();
  await settle();
  own.resolve(withPreview);
  try {
    await expect(picked).resolves.toBe(preview.id);
    expect(source.previews?.getSnapshot()).toContainEqual(preview);
    newer.resolve(base);
    await settle();
    expect(source.previews?.getSnapshot()).toContainEqual(preview);
  } finally {
    newer.resolve(withPreview);
    await settle();
    off?.();
  }
});

test("a picked tile survives overlapping reads and a later workspace row update", async () => {
  mock.workspace.mockResolvedValue({
    repositories: [{ path: "/code/app", name: "app" }],
    terminals: [{ ...agent("a"), worktree: "/code/app" }],
  });
  window.desktop.panelFacts = () => new Promise(() => {});
  const source = createAppSource();
  const view = render(<Board source={source} />);
  await settle();
  const own = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  const last = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory
    .mockReturnValueOnce(own.promise)
    .mockReturnValueOnce(newer.promise)
    .mockReturnValueOnce(last.promise);
  try {
    fireEvent.click(view.getByRole("button", { name: "Actions for Main checkout" }));
    fireEvent.click(view.getByRole("menuitem", { name: "Preview file…" }));
    await settle();
    act(() => {
      mock.changed?.();
    });
    await settle();
    own.resolve(withPreview);
    await settle();
    act(() => {
      mock.changed?.();
    });
    await settle();
    newer.resolve(withPreview);
    last.resolve(withPreview);
    await settle();
    expect(view.container.querySelectorAll('[data-preview-id="' + preview.id + '"]')).toHaveLength(
      1,
    );
    expect(source.previews?.getSnapshot()).toContainEqual(preview);
    expect(closePreview).not.toHaveBeenCalled();
    expect(view.queryByRole("alertdialog")).toBeNull();
  } finally {
    own.resolve(withPreview);
    newer.resolve(withPreview);
    last.resolve(withPreview);
    await settle();
    view.unmount();
  }
});

test.each(["available", "unavailable", "mismatched"])(
  "a discarded picker read never returns an unpublished ID (description: %s)",
  async (description) => {
    const api = window.desktop.previews;
    if (!api) throw new Error("Missing preview bridge");
    if (description === "unavailable") delete api.describe;
    if (description === "mismatched")
      api.describe = vi.fn(() => Promise.resolve({ ...preview, id: "e".repeat(32) }));
    const source = createAppSource();
    const off = source.connect?.();
    await settle();
    const own = Promise.withResolvers<SidebarInventory>();
    const newer = Promise.withResolvers<SidebarInventory>();
    mock.sidebarInventory.mockReturnValueOnce(own.promise).mockReturnValueOnce(newer.promise);
    const picked = source.previews?.pick(preview.worktree);
    await settle();
    mock.changed?.();
    await settle();
    newer.resolve(base);
    await settle();
    own.resolve(withPreview);
    try {
      const id = await picked;
      expect(id).toBe(description === "available" ? preview.id : null);
      if (id) expect(source.previews?.getSnapshot().some((entry) => entry.id === id)).toBe(true);
    } finally {
      off?.();
    }
  },
);

test("a picker read still publishes sidebar recovery when its record is unavailable", async () => {
  const api = window.desktop.previews;
  if (!api) throw new Error("Missing preview bridge");
  delete api.describe;
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  const listener = vi.fn();
  source.subscribe(listener);
  mock.sidebarInventory.mockResolvedValueOnce(named("Recovered"));
  await expect(source.previews?.pick(preview.worktree)).resolves.toBeNull();
  expect(source.getSidebar?.()[0]?.name).toBe("Recovered");
  expect(listener).toHaveBeenCalled();
  off?.();
});

test("a superseded picker read refreshes owned facts even if a newer inventory included its ID", async () => {
  const api = window.desktop.previews;
  if (!api) throw new Error("Missing preview bridge");
  api.describe = vi.fn(() => Promise.resolve({ ...preview, network: true }));
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  const own = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(own.promise).mockReturnValueOnce(newer.promise);
  const picked = source.previews?.pick(preview.worktree);
  await settle();
  mock.changed?.();
  await settle();
  newer.resolve(withPreview);
  await settle();
  own.resolve(base);
  await expect(picked).resolves.toBe(preview.id);
  expect(source.previews?.getSnapshot()).toContainEqual({ ...preview, network: true });
  off?.();
});

test.each(["pending", "failed"])(
  "startup applies a successful read when a newer human read is %s",
  async (state) => {
    const first = Promise.withResolvers<SidebarInventory>();
    const newer = Promise.withResolvers<SidebarInventory>();
    mock.sidebarInventory.mockReturnValueOnce(first.promise).mockReturnValueOnce(newer.promise);
    const source = createAppSource();
    const off = source.connect?.();
    await settle();
    const command = source.sidebarCommand?.({ kind: "copy-foom-session-id", id: "a" });
    await settle();
    if (state === "failed") {
      const rejected = expect(command).rejects.toThrow("read failed");
      newer.reject(new Error("read failed"));
      await rejected;
    }
    first.resolve(named("Recovered"));
    await settle();
    try {
      expect(source.isSidebarReady?.()).toBe(true);
      expect(source.getSidebar?.()[0]?.name).toBe("Recovered");
    } finally {
      newer.resolve(base);
      if (state === "pending") await command;
      off?.();
    }
  },
);

test("a newer background read does not discard an older successful startup read", async () => {
  const first = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(first.promise).mockReturnValueOnce(newer.promise);
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  mock.changed?.();
  await settle();
  first.resolve(named("Recovered"));
  await settle();
  try {
    expect(source.isSidebarReady?.()).toBe(true);
    expect(source.getSidebar?.()[0]?.name).toBe("Recovered");
  } finally {
    newer.resolve(base);
    await settle();
    off?.();
  }
});

test("an older reply cannot replace a newer successful inventory already applied", async () => {
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  const older = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const command = source.sidebarCommand?.({ kind: "copy-foom-session-id", id: "a" });
  await settle();
  mock.changed?.();
  await settle();
  newer.resolve(named("Newest"));
  await settle();
  older.resolve(named("Older"));
  await command;
  expect(source.getSidebar?.()[0]?.name).toBe("Newest");
  off?.();
});

test.each([false, true])(
  "human recovery clears the sidebar error (overlapping background success: %s)",
  async (overlap) => {
    mock.sidebarInventory.mockRejectedValueOnce(new Error("offline"));
    const marks = new Set<string>();
    const source = createAppSource();
    const off = source.connect?.({
      report: (operation) => {
        marks.add(operation);
      },
      clear: (operation) => {
        marks.delete(operation);
      },
    });
    await settle();
    expect(marks.has("sidebar-refresh")).toBe(true);
    const background = Promise.withResolvers<SidebarInventory>();
    const human = Promise.withResolvers<SidebarInventory>();
    if (overlap) {
      mock.sidebarInventory.mockReturnValueOnce(background.promise);
      mock.changed?.();
      await settle();
    }
    mock.sidebarInventory.mockReturnValueOnce(human.promise);
    const command = source.sidebarCommand?.({ kind: "copy-foom-session-id", id: "a" });
    await settle();
    background.resolve(base);
    await settle();
    human.resolve(base);
    await command;
    await settle();
    expect(source.isSidebarReady?.()).toBe(true);
    expect(marks.has("sidebar-refresh")).toBe(false);
    off?.();
  },
);

test("older good inventory still publishes facts while retaining a locally placed preview", async () => {
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  source.previews?.onPlace?.(() => Promise.resolve("empty"));
  const older = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const command = source.sidebarCommand?.({ kind: "copy-foom-session-id", id: "a" });
  await settle();
  mock.changed?.();
  await settle();
  const placement = place;
  if (!placement) throw new Error("Missing placement subscription");
  await placement(preview.id, Date.now() + 5000);
  older.resolve(named("Recovered"));
  await command;
  try {
    expect(source.getSidebar?.()[0]?.name).toBe("Recovered");
    expect(source.previews?.getSnapshot().some((entry) => entry.id === preview.id)).toBe(true);
  } finally {
    newer.resolve(withPreview);
    await settle();
    off?.();
  }
});

test("only a successful read begun after publication can remove a locally placed preview", async () => {
  const source = createAppSource();
  const off = source.connect?.();
  await settle();
  source.previews?.onPlace?.(() => Promise.resolve("empty"));
  const older = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const command = source.sidebarCommand?.({ kind: "copy-foom-session-id", id: "a" });
  await settle();
  mock.changed?.();
  await settle();
  const placement = place;
  if (!placement) throw new Error("Missing placement subscription");
  await placement(preview.id, Date.now() + 5000);
  older.resolve(withPreview);
  await command;
  newer.resolve(base);
  await settle();
  try {
    expect(source.previews?.getSnapshot().some((entry) => entry.id === preview.id)).toBe(true);
    mock.changed?.();
    await settle();
    expect(source.previews?.getSnapshot()).toEqual([]);
  } finally {
    off?.();
  }
});

test("a picker recovers its opened record when the newest inventory read fails", async () => {
  mock.workspace.mockResolvedValue({
    repositories: [{ path: "/code/app", name: "app" }],
    terminals: [{ ...agent("a"), worktree: "/code/app" }],
  });
  window.desktop.panelFacts = () => new Promise(() => {});
  const source = createAppSource();
  const view = render(<Board source={source} />);
  await settle();
  mock.sidebarInventory.mockRejectedValueOnce(new Error("inventory offline"));
  try {
    fireEvent.click(view.getByRole("button", { name: "Actions for Main checkout" }));
    fireEvent.click(view.getByRole("menuitem", { name: "Preview file…" }));
    await settle();
    expect(source.previews?.getSnapshot()).toContainEqual(preview);
    expect(view.container.querySelectorAll('[data-preview-id="' + preview.id + '"]')).toHaveLength(
      1,
    );
    expect(view.queryByRole("alertdialog")).toBeNull();
    mock.sidebarInventory.mockResolvedValue(withPreview);
    act(() => mock.changed?.());
    await settle();
    expect(view.container.querySelectorAll('[data-preview-id="' + preview.id + '"]')).toHaveLength(
      1,
    );
    expect(closePreview).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

test("older successful inventory applies data without clearing a newer failure", async () => {
  const older = Promise.withResolvers<SidebarInventory>();
  const newer = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const marks = new Set<string>();
  const source = createAppSource();
  const off = source.connect?.({
    report: (operation) => {
      marks.add(operation);
    },
    clear: (operation) => {
      marks.delete(operation);
    },
  });
  await settle();
  mock.changed?.();
  await settle();
  newer.reject(new Error("newer inventory offline"));
  await settle();
  expect(marks.has("sidebar-refresh")).toBe(true);
  older.resolve(named("OLDER"));
  await settle();
  try {
    expect(source.isSidebarReady?.()).toBe(true);
    expect(source.getSidebar?.()[0]?.name).toBe("OLDER");
    expect(marks.has("sidebar-refresh")).toBe(true);
    mock.sidebarInventory.mockResolvedValueOnce(named("RECOVERED"));
    await source.sidebarCommand?.({ kind: "copy-foom-session-id", id: "a" });
    expect(source.getSidebar?.()[0]?.name).toBe("RECOVERED");
    expect(marks.has("sidebar-refresh")).toBe(false);
  } finally {
    off?.();
  }
});

test("three windows apply forge deltas without listings and preserve them across an older inventory", async () => {
  const listeners: Parameters<typeof window.desktop.onWorkspaceChange>[0][] = [];
  window.desktop.onWorkspaceChange = (listener) => {
    listeners.push(listener);
    return () => {};
  };
  const pending = Promise.withResolvers<SidebarInventory>();
  mock.sidebarInventory.mockReturnValue(pending.promise);
  const sources = Array.from({ length: 3 }, () => createAppSource());
  const disconnect = sources.map((source) => source.connect?.());
  try {
    await settle();
    const requests = mock.sidebarInventory.mock.calls.length;
    const snapshots = mock.workspace.mock.calls.length;
    expect(requests).toBe(3);
    for (const [index, source] of sources.entries()) {
      const notify = vi.fn();
      const off = source.subscribe(notify);
      listeners[index]?.(true, { cause: "decisions" });
      expect(notify).toHaveBeenCalledOnce();
      off();
    }
    const change: SidebarChange = {
      cause: "forge",
      generation: 2,
      repository: "/code/app",
      worktree: "/code/app",
      pullRequest: { number: 12, state: "OPEN", checks: null },
    };
    for (const listener of listeners) listener(true, change);
    pending.resolve({ ...base, generation: 1 });
    await settle();
    for (const source of sources)
      expect(source.getSidebar?.()[0]?.worktrees[0]?.pullRequest?.number).toBe(12);
    for (const listener of listeners) {
      listener(true, { ...change, generation: 3, pullRequest: null });
      listener(true, change);
    }
    for (const source of sources)
      expect(source.getSidebar?.()[0]?.worktrees[0]?.pullRequest).toBeUndefined();
    expect(mock.sidebarInventory).toHaveBeenCalledTimes(requests);
    expect(mock.workspace).toHaveBeenCalledTimes(snapshots);
  } finally {
    pending.resolve(base);
    for (const off of disconnect) off?.();
  }
});

function liveLaunchers() {
  const deliveries = new Map<string, (data?: unknown) => void>();
  Object.defineProperty(window.desktop, "subscribeView", {
    configurable: true,
    value: (view: string, params: object, receive: (snapshot: unknown) => void) => {
      let revision = 0;
      deliveries.set(view, (data) => {
        const envelope = { view, id: view, params, generation: 1, revision: ++revision };
        receive(data ? { ...envelope, data } : { ...envelope, error: "unavailable" });
      });
      return () => deliveries.delete(view);
    },
  });
  const source = createAppSource();
  const view = render(<Board source={source} />);
  const settings = (enabled: boolean) =>
    setupState({
      codeFolder: "/code",
      registeredHosts: [{ host: "worker", codeFolder: "/code" }],
      agents: { claude: enabled },
    });
  const push = (name: string, data?: unknown) => {
    act(() => {
      deliveries.get(name)?.(data);
    });
  };
  return { view, source, push, settings, deliveries };
}

test("launcher failures are independent, recover in place and never require registration pages", async () => {
  const { view, push, settings, deliveries } = liveLaunchers();
  await settle();
  expect([...deliveries.keys()].sort()).toEqual(["agents", "config", "settings"]);
  push("config");
  expect(view.getByText("Unable to load Foom config.")).toBeTruthy();
  push("config", await mock.configStatus());
  expect(view.queryByRole("button", { name: "Show failure" })).toBeNull();
  push("agents");
  push("settings", settings(true));
  expect(view.getByText("Unable to load local agents.")).toBeTruthy();
  expect(view.getByRole("treeitem", { name: "Source directory /code" })).toBeTruthy();
  push("agents", report(installation("claude")));
  expect(view.queryByRole("button", { name: "Show failure" })).toBeNull();
  fireEvent.click(view.container.querySelector(".config-gear") ?? document.body);
  const choice = () => view.queryByRole("menuitem", { name: "Via Claude Code" });
  expect(choice()).toBeTruthy();
  push("settings");
  expect(choice()).toBeNull();
  expect(view.getByText("Unable to load launcher settings.")).toBeTruthy();
  push("agents");
  push("settings", settings(true));
  expect(view.queryByText("Unable to load launcher settings.")).toBeNull();
  expect(view.getByText("Unable to load local agents.")).toBeTruthy();
  expect(choice()).toBeNull();
  push("agents", report(installation("claude")));
  expect(choice()).toBeTruthy();
  expect(view.queryByRole("button", { name: "Show failure" })).toBeNull();
});

test("open fleet menus derive local installations and refresh remote eligibility after re-enable", async () => {
  const local = { host: null, name: "Local", available: true, agents: [] };
  const worker = {
    host: "worker",
    name: "Worker",
    available: true,
    agents: [{ id: "claude", name: "Claude Code" }],
  };
  mock.sidebarInventory.mockResolvedValue({ ...base, machines: [local, worker] });
  const { view, source, push, settings } = liveLaunchers();
  await settle();
  expect(source.isSidebarReady?.()).toBe(true);
  push("settings", settings(true));
  push("agents", report(installation("claude")));
  const choice = () => view.queryByRole("menuitem", { name: "New Claude Code" });
  const toggle = (name: string) =>
    fireEvent.click(view.getByRole("button", { name: "Actions for " + name }));
  toggle("Local");
  expect(choice()).toBeTruthy();
  push("agents", report(installation("claude", false)));
  expect(choice()).toBeNull();
  push("agents", report(installation("claude")));
  expect(choice()).toBeTruthy();
  toggle("Local");
  toggle("Worker");
  expect(choice()).toBeTruthy();
  push("settings", settings(false));
  expect(choice()).toBeNull();
  // An inventory read while disabled omits the ready remote provider.
  mock.sidebarInventory.mockResolvedValueOnce({
    ...base,
    machines: [local, { ...worker, agents: [] }],
  });
  mock.changed?.();
  await settle();
  const reads = mock.sidebarInventory.mock.calls.length;
  push("settings", settings(true));
  await settle();
  expect(mock.sidebarInventory).toHaveBeenCalledTimes(reads + 1);
  expect(choice()).toBeTruthy();
});

test("open repository and remote checkout menus drop disabled launchers without an inventory event", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  window.desktop.panelFacts = () => new Promise(() => {});
  const local = { host: null, name: "Local", available: true, agents: [] };
  const worker = {
    host: "worker",
    name: "Worker",
    available: true,
    agents: [{ id: "claude", name: "Claude Code" }],
  };
  mock.sidebarInventory.mockResolvedValue({
    ...base,
    machines: [local, worker],
    repositories: base.repositories.map((repo) => ({
      ...repo,
      worktrees: repo.worktrees.map((tree) => ({ ...tree, host: "worker" })),
    })),
  });
  const { view, push, settings } = liveLaunchers();
  await settle();
  push("settings", settings(true));
  push("agents", report(installation("claude")));
  const repository = view.getByRole("button", { name: "Actions for app" });
  fireEvent.click(repository);
  fireEvent.click(view.getByRole("menuitem", { name: "New agent" }));
  for (const name of ["Local", "Worker"])
    expect(view.getByRole("menuitem", { name }).hasAttribute("disabled")).toBe(false);
  push("settings", settings(false));
  for (const name of ["Local", "Worker"])
    expect(view.getByRole("menuitem", { name }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(repository);
  push("settings", settings(true));
  await settle();
  fireEvent.click(view.getByRole("button", { name: "Actions for Main checkout" }));
  expect(view.getByRole("menuitem", { name: "Claude Code" })).toBeTruthy();
  push("settings", settings(false));
  expect(view.queryByRole("menuitem", { name: "Claude Code" })).toBeNull();
  expect(view.getByRole("menuitem", { name: "Shell" })).toBeTruthy();
});
