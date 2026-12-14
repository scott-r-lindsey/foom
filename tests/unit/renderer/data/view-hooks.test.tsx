// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  useSettingsView,
  useBoardSettings,
  useBoardSnapshot,
  usePushedView,
  useHostsView,
  useAgentsView,
  useRepositoriesView,
  useSessionsView,
  useWorktreesView,
  useEnvironmentView,
  useConfigView,
  useFontsView,
  useSoundsView,
  useReadinessView,
  useMachineAgentsView,
  useViewState,
} from "../../../../src/renderer/data/view-hooks";
import type { DataView, DataViewApi, DataViews } from "../../../../src/shared/data-views";
import { SidebarControls } from "../../../../src/renderer/board/sidebar-controls";
import { DEFAULT_SETTINGS } from "../../../../src/main/setup/settings";
vi.mock("../../../../src/renderer/sound/web-audio", () => ({
  createAudioSink: () => ({
    configure: vi.fn(),
    silenceAlerts: vi.fn(),
    dispose: vi.fn(),
    alert: vi.fn(),
  }),
}));
afterEach(cleanup);
function fixture() {
  const data: DataViews = {
    settings: { worktreeRoot: "/root", settings: DEFAULT_SETTINGS },
    hosts: { hosts: [], locations: [] },
    agents: { warning: null, agents: [] },
    repositories: [],
    worktrees: [],
    sessions: [],
    environment: {
      lists: { all: [], claude: [], codex: [], agy: [] },
      windows: false,
      secrets: false,
    },
    config: { folder: "/config", available: true, pending: null, rejected: [] },
    fonts: [],
    sounds: [],
    readiness: { git: "ready", platform: "linux", forges: [] },
  };
  const emit = new Map<DataView, () => void>();
  const pages = new Map<number, () => void>();
  let nextOffset: number | undefined;
  let viewRevision: number | undefined;
  let revision = 1;
  let generation = 1;
  let error = false;
  const off = vi.fn();
  const subscribe = vi.fn();
  const api: DataViewApi = {
    subscribeView(view, params, receive) {
      subscribe(view, params);
      const deliver = () => {
        const base = {
          id: "test",
          view,
          params,
          revision,
          generation,
          ...(viewRevision === undefined ? {} : { viewRevision }),
          ...(nextOffset === undefined ? {} : { nextOffset }),
        };
        receive(error ? { ...base, error: "unavailable" } : { ...base, data: data[view] });
      };
      emit.set(view, deliver);
      pages.set(params.offset ?? 0, deliver);
      return off;
    },
  };
  return {
    source: { views: api },
    emit,
    data,
    off,
    subscribe,
    revision: (value: number) => {
      revision = value;
    },
    generation: (value: number) => {
      generation = value;
    },
    page: (
      offset: number,
      rows: DataViews["repositories"],
      next: number | undefined,
      changeRevision: number,
      publication: number,
    ) => {
      data.repositories = rows;
      nextOffset = next;
      viewRevision = changeRevision;
      revision = publication;
      pages.get(offset)?.();
    },
    fail: (value: boolean) => {
      error = value;
    },
  };
}
test("shares subscriptions, drops stale pushes and preserves unchanged data identity", async () => {
  const f = fixture();
  const read = vi.fn(() => Promise.resolve(f.data.settings));
  const first = renderHook(() => useSettingsView(f.source, read));
  const second = renderHook(() => useSettingsView(f.source, read));
  expect(first.result.current.isPending).toBe(true);
  expect(f.subscribe).toHaveBeenCalledTimes(1);
  act(() => f.emit.get("settings")?.());
  await waitFor(() => {
    expect(first.result.current.isSuccess).toBe(true);
  });
  const initial = first.result.current.data;
  const settings = initial?.settings;
  f.revision(2);
  f.data.settings = { ...f.data.settings };
  act(() => f.emit.get("settings")?.());
  expect(first.result.current.data).toBe(initial);
  expect(first.result.current.data?.settings).toBe(settings);
  f.data.settings = { ...f.data.settings, worktreeRoot: "/new" };
  f.revision(1);
  act(() => f.emit.get("settings")?.());
  f.revision(3);
  f.generation(2);
  act(() => f.emit.get("settings")?.());
  expect(first.result.current.data).toBe(initial);
  f.generation(1);
  act(() => f.emit.get("settings")?.());
  await waitFor(() => {
    expect(first.result.current.data?.worktreeRoot).toBe("/new");
  });
  act(() => {
    first.result.current.setData({ ...f.data.settings, worktreeRoot: "/late-write-reply" });
  });
  expect(first.result.current.data?.worktreeRoot).toBe("/new");
  expect(read).not.toHaveBeenCalled();
  first.unmount();
  expect(f.off).not.toHaveBeenCalled();
  second.unmount();
  expect(f.off).toHaveBeenCalledOnce();
});
test("fixed errors reach query state and a later valid push recovers", async () => {
  const f = fixture();
  const hook = renderHook(() => useHostsView(f.source, () => Promise.resolve(f.data.hosts)));
  f.fail(true);
  act(() => f.emit.get("hosts")?.());
  await waitFor(() => {
    expect(hook.result.current.isError).toBe(true);
  });
  f.fail(false);
  f.revision(2);
  act(() => f.emit.get("hosts")?.());
  await waitFor(() => {
    expect(hook.result.current.isSuccess).toBe(true);
  });
});
test("every named hook uses only its own view and normalized parameters", async () => {
  const f = fixture();
  const otherRender = vi.fn();
  const other = renderHook(() => {
    otherRender();
    return useSettingsView(f.source, () => Promise.resolve(f.data.settings));
  });
  const views = renderHook(() => [
    useAgentsView(f.source, () => Promise.resolve(f.data.agents)),
    useRepositoriesView(f.source, () => Promise.resolve([])),
    useWorktreesView(f.source, "/registered", () => Promise.resolve([])),
    useSessionsView(f.source, () => Promise.resolve([])),
    useEnvironmentView(f.source, () => Promise.resolve(f.data.environment)),
    useConfigView(f.source, () => Promise.resolve(f.data.config)),
    useFontsView(f.source, () => Promise.resolve([])),
    useSoundsView(f.source, () => Promise.resolve([])),
    useReadinessView(f.source, () => Promise.resolve(f.data.readiness), false),
  ]);
  expect(f.subscribe).toHaveBeenCalledWith("agents", { machine: "local" });
  expect(f.subscribe).toHaveBeenCalledWith("worktrees", { repository: "/registered" });
  expect(f.emit.has("readiness")).toBe(false);
  act(() => {
    for (const emit of f.emit.values()) emit();
  });
  await waitFor(() => {
    expect(views.result.current[0]?.isSuccess).toBe(true);
  });
  const count = otherRender.mock.calls.length;
  f.revision(2);
  f.data.config = { ...f.data.config, available: false };
  act(() => f.emit.get("config")?.());
  await waitFor(() => {
    expect(views.result.current[5]?.data).toEqual(f.data.config);
  });
  expect(otherRender).toHaveBeenCalledTimes(count);
  other.unmount();
});
test("legacy fixture readers and editable draft adapters share query state", async () => {
  const source = {};
  const initial = { worktreeRoot: "/root", settings: DEFAULT_SETTINGS };
  const hook = renderHook(() =>
    useViewState(
      useSettingsView(source, () => Promise.resolve(initial)),
      initial,
    ),
  );
  await waitFor(() => {
    expect(hook.result.current[0]).toEqual(initial);
  });
  act(() => {
    hook.result.current[1]((old) => ({ ...old, worktreeRoot: "/changed" }));
  });
  await waitFor(() => {
    expect(hook.result.current[0].worktreeRoot).toBe("/changed");
  });
  act(() => {
    hook.result.current[1](initial);
  });
  await waitFor(() => {
    expect(hook.result.current[0].worktreeRoot).toBe("/root");
  });
});

test("repository pages join one view revision across unrelated publications and release removed pages", async () => {
  const f = fixture();
  const hook = renderHook(() => useRepositoriesView(f.source, () => Promise.resolve([])));
  const a = { path: "/a", name: "a" };
  const b = { path: "/b", name: "b" };
  act(() => {
    f.page(0, [a], 100, 1, 1);
  });
  expect(hook.result.current.data).toBeUndefined();
  expect(f.subscribe).toHaveBeenCalledWith("repositories", { offset: 100, limit: 100 });
  act(() => {
    f.page(100, [b], undefined, 1, 2);
  });
  await waitFor(() => {
    expect(hook.result.current.data).toEqual([a, b]);
  });
  act(() => {
    f.page(0, [b], 100, 3, 3);
  });
  expect(hook.result.current.data).toEqual([a, b]);
  act(() => {
    f.page(100, [a], undefined, 3, 3);
  });
  await waitFor(() => {
    expect(hook.result.current.data).toEqual([b, a]);
  });
  act(() => {
    f.page(0, [a], undefined, 4, 4);
  });
  await waitFor(() => {
    expect(hook.result.current.data).toEqual([a]);
  });
  expect(f.off).toHaveBeenCalledOnce();
  act(() => {
    f.page(100, [b], undefined, 5, 5);
  });
  expect(hook.result.current.data).toEqual([a]);
  f.fail(true);
  act(() => {
    f.page(0, [], undefined, 5, 5);
  });
  await waitFor(() => {
    expect(hook.result.current.isError).toBe(true);
  });
  f.fail(false);
  act(() => {
    f.page(0, [b], undefined, 6, 6);
  });
  await waitFor(() => {
    expect(hook.result.current.data).toEqual([b]);
  });
  act(() => {
    f.page(0, [a], undefined, 5, 5);
  });
  expect(hook.result.current.data).toEqual([b]);
  f.generation(2);
  act(() => {
    f.page(0, [a], undefined, 7, 7);
  });
  expect(hook.result.current.data).toEqual([b]);
  hook.unmount();
  act(() => {
    f.page(0, [a], undefined, 8, 8);
  });
});
test("remote agent views are keyed by registered machine, and active readiness subscribes", () => {
  const f = fixture();
  renderHook(() => [
    useMachineAgentsView(f.source, "host:worker", true),
    useReadinessView(f.source, () => Promise.resolve(f.data.readiness), true),
  ]);
  expect(f.subscribe).toHaveBeenCalledWith("agents", { machine: "host:worker" });
  expect(f.subscribe).toHaveBeenCalledWith("readiness", {});
});

test("live refetch reconnects the shared stream and rejects callbacks from its previous lifetime", async () => {
  const f = fixture();
  const read = vi.fn(() => Promise.resolve(f.data.settings));
  const first = renderHook(() => useSettingsView(f.source, read));
  const second = renderHook(() => useSettingsView(f.source, read));
  const old = f.emit.get("settings");
  act(() => old?.());
  await waitFor(() => {
    expect(first.result.current.isSuccess).toBe(true);
  });
  await act(async () => {
    await first.result.current.refetch();
  });
  expect(f.off).toHaveBeenCalledOnce();
  expect(f.subscribe).toHaveBeenCalledTimes(2);
  f.data.settings = { ...f.data.settings, worktreeRoot: "/fresh" };
  f.generation(2);
  f.revision(2);
  act(() => old?.());
  expect(first.result.current.data?.worktreeRoot).toBe("/root");
  act(() => f.emit.get("settings")?.());
  await waitFor(() => {
    expect(second.result.current.data?.worktreeRoot).toBe("/fresh");
  });
  expect(read).not.toHaveBeenCalled();
  const refetch = first.result.current.refetch;
  first.unmount();
  await refetch();
  expect(f.subscribe).toHaveBeenCalledTimes(2);
  second.unmount();
  expect(f.off).toHaveBeenCalledTimes(2);
  f.data.settings = { ...f.data.settings, worktreeRoot: "/late" };
  act(() => f.emit.get("settings")?.());
});

test("unchanged publications keep Settings consumers from rendering again", async () => {
  const f = fixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  let renders = 0;
  try {
    const hook = renderHook(() => {
      renders++;
      return useSettingsView(f.source, () => Promise.resolve(f.data.settings));
    });
    act(() => f.emit.get("settings")?.());
    await waitFor(() => {
      expect(hook.result.current.isSuccess).toBe(true);
    });
    const previous = renders;
    clock.mockReturnValue(200);
    f.revision(2);
    f.data.settings = { ...f.data.settings };
    act(() => f.emit.get("settings")?.());
    expect(renders).toBe(previous);
    clock.mockReturnValue(300);
    f.revision(3);
    f.data.settings = { ...f.data.settings, worktreeRoot: "/changed" };
    act(() => f.emit.get("settings")?.());
    await waitFor(() => {
      expect(hook.result.current.data?.worktreeRoot).toBe("/changed");
    });
    expect(renders).toBeGreaterThan(previous);
  } finally {
    clock.mockRestore();
  }
});

test("subscription-only views wait for pushes and update independently without snapshot readers", () => {
  const f = fixture();
  const hook = renderHook(() => ({
    settings: useSettingsView(f.source).data,
    agents: useAgentsView(f.source).data,
    repositories: useRepositoriesView(f.source).data,
  }));
  expect(hook.result.current).toEqual({
    settings: undefined,
    agents: undefined,
    repositories: undefined,
  });
  act(() => {
    f.emit.get("agents")?.();
    f.emit.get("settings")?.();
    f.page(0, [{ path: "/one", name: "one" }], 100, 1, 1);
  });
  expect(hook.result.current.repositories).toBeUndefined();
  act(() => {
    f.page(100, [{ path: "/two", name: "two" }], undefined, 1, 1);
  });
  const previous = hook.result.current;
  expect(previous.repositories?.map((entry) => entry.name)).toEqual(["one", "two"]);
  f.revision(2);
  f.data.settings = { ...f.data.settings, settings: { ...DEFAULT_SETTINGS, codeFolder: "/new" } };
  act(() => f.emit.get("settings")?.());
  expect(hook.result.current.settings?.settings.codeFolder).toBe("/new");
  expect(hook.result.current.agents).toBe(previous.agents);
  expect(hook.result.current.repositories).toBe(previous.repositories);
  hook.unmount();
  expect(f.off).toHaveBeenCalledTimes(4);
});

test("initial and later repository page errors stay visible until a complete join recovers", () => {
  const f = fixture();
  const hook = renderHook(() => useRepositoriesView(f.source));
  const row = { path: "/one", name: "one" };
  f.fail(true);
  act(() => {
    f.page(0, [], undefined, 1, 1);
  });
  expect(hook.result.current.isError).toBe(true);
  expect(hook.result.current.data).toBeUndefined();
  f.fail(false);
  act(() => {
    f.page(0, [row], undefined, 2, 2);
  });
  expect(hook.result.current.isSuccess).toBe(true);
  act(() => {
    f.page(0, [row], 100, 3, 3);
  });
  f.fail(true);
  act(() => {
    f.page(100, [], undefined, 3, 3);
  });
  expect(hook.result.current.isError).toBe(true);
  expect(hook.result.current.data).toEqual([row]);
  f.fail(false);
  act(() => {
    f.page(100, [{ path: "/two", name: "two" }], undefined, 3, 4);
  });
  expect(hook.result.current.isSuccess).toBe(true);
  expect(hook.result.current.data).toHaveLength(2);
  f.fail(true);
  act(() => {
    f.page(100, [], undefined, 3, 5);
  });
  f.fail(false);
  act(() => {
    f.page(0, [row], 100, 3, 6);
  });
  expect(hook.result.current.isError).toBe(true);
  act(() => {
    f.page(0, [row], undefined, 4, 7);
  });
  expect(hook.result.current.isSuccess).toBe(true);
  expect(hook.result.current.data).toEqual([row]);
});

test("board catch-up includes an inventory publication during mount without replacing unchanged rows", () => {
  let ready = false;
  let publish = () => {};
  const off = vi.fn();
  const source = {
    subscribe(listener: () => void) {
      ready = true;
      publish = listener;
      return off;
    },
  };
  let name = "Local";
  const read = () => ({
    ready,
    rows: [{ id: "session" }],
    machines: [{ name }],
    repositories: Array.from({ length: 3001 }, (_, index) => ({ path: String(index) })),
  });
  const board = renderHook(() => useBoardSnapshot(source, read));
  const first = board.result.current;
  expect(first.ready).toBe(true);
  expect(first.repositories.at(-1)?.path).toBe("3000");
  name = "Builder";
  act(publish);
  expect(board.result.current.machines[0]?.name).toBe("Builder");
  expect(board.result.current.rows).toBe(first.rows);
  expect(board.result.current.repositories).toBe(first.repositories);
  board.unmount();
  expect(off).toHaveBeenCalledOnce();
});

test("a window ownership push supersedes the bootstrap read and late notifications after disposal", async () => {
  const initial = Promise.withResolvers<{ id: string; window: number }[]>();
  const source = {};
  let push = (_entries: { id: string; window: number }[]) => {};
  const off = vi.fn();
  const subscribe = (receive: typeof push) => {
    push = receive;
    return off;
  };
  const hook = renderHook(() =>
    usePushedView(source, "window-views", () => initial.promise, subscribe),
  );
  act(() => {
    push([{ id: "one", window: 2 }]);
  });
  await act(async () => {
    initial.resolve([]);
    await initial.promise;
  });
  expect(hook.result.current).toEqual([{ id: "one", window: 2 }]);
  hook.unmount();
  expect(off).toHaveBeenCalledOnce();
  push([{ id: "obsolete", window: 1 }]);
  const next = renderHook(() => usePushedView(source, "window-views", undefined, subscribe));
  expect(next.result.current).toBeUndefined();
});

test("settings consumers share the desktop subscription and ignore stale command replies", () => {
  const f = fixture();
  const source = {
    ...f.source,
    state: vi.fn(() => Promise.resolve(f.data.settings)),
    subscribe: vi.fn(() => () => {}),
  };
  const board = renderHook(() => useBoardSettings(source));
  const launcher = renderHook(() => useSettingsView(f.source));
  expect(f.subscribe).toHaveBeenCalledOnce();
  expect(source.state).not.toHaveBeenCalled();
  expect(source.subscribe).not.toHaveBeenCalled();
  act(() => f.emit.get("settings")?.());
  act(() => {
    board.result.current.setData({ ...f.data.settings, worktreeRoot: "/stale" });
  });
  expect(board.result.current.data).toBe(launcher.result.current.data);
  expect(board.result.current.data?.worktreeRoot).toBe("/root");
  board.unmount();
  expect(f.off).not.toHaveBeenCalled();
  launcher.unmount();
  expect(f.off).toHaveBeenCalledOnce();
});

function liveFooter() {
  const f = fixture();
  const save = vi.fn(() => Promise.resolve(f.data.settings));
  const source = { ...f.source, save, state: vi.fn(), subscribe: vi.fn() };
  const view = render(<SidebarControls source={source} />);
  let revision = 0;
  const push = (
    interfaceScale: number,
    failed = false,
    sound = DEFAULT_SETTINGS.sound,
    deliver = f.emit.get("settings"),
  ) => {
    f.data.settings = {
      ...f.data.settings,
      settings: { ...DEFAULT_SETTINGS, interfaceScale, sound },
    };
    f.revision(++revision);
    f.fail(failed);
    act(() => deliver?.());
  };
  const zoom = async () => {
    await act(async () => {
      await Promise.resolve();
      fireEvent.click(view.getByRole("button", { name: "Zoom in" }));
    });
  };
  return { f, view, zoom, save, push };
}

test("a coalesced zoom supersedes the acknowledged footer edit and determines the next step", async () => {
  const { view, zoom, save, push } = liveFooter();
  push(100);
  await zoom();
  expect(save).toHaveBeenLastCalledWith({ interfaceScale: 110 });
  expect(view.getByText("110%")).toBeTruthy();
  push(120);
  expect(view.getByText("120%")).toBeTruthy();
  await zoom();
  expect(save).toHaveBeenLastCalledWith({ interfaceScale: 130 });
});

test("an earlier refresh cannot retire an in-flight or queued local zoom", async () => {
  const { f, view, zoom, save, push } = liveFooter();
  push(100);
  await zoom();
  const second = Promise.withResolvers<DataViews["settings"]>();
  save.mockReturnValueOnce(second.promise);
  await zoom();
  push(110);
  expect(view.getByText("120%")).toBeTruthy();
  await zoom();
  push(120);
  expect(view.getByText("130%")).toBeTruthy();
  await act(async () => {
    second.resolve(f.data.settings);
    await second.promise;
  });
  expect(save).toHaveBeenLastCalledWith({ interfaceScale: 130 });
  expect(view.getByText("130%")).toBeTruthy();
  push(140);
  expect(view.getByText("140%")).toBeTruthy();
});

test("a matching publication before acknowledgement needs no new subscription", async () => {
  const { f, view, zoom, save, push } = liveFooter();
  push(100);
  save.mockImplementationOnce(() => {
    push(110);
    return Promise.resolve(f.data.settings);
  });
  await zoom();
  expect(f.subscribe).toHaveBeenCalledTimes(1);
  push(120);
  expect(view.getByText("120%")).toBeTruthy();
});

test("live footer waits for ordered settings and retains failed recovery edits without losing newer zooms", async () => {
  const { f, view, zoom, save, push } = liveFooter();
  push(100);
  await zoom();
  expect(view.getByText("110%")).toBeTruthy();
  const earlier = f.emit.get("settings");
  await zoom();
  push(110, false, DEFAULT_SETTINGS.sound, earlier);
  expect(view.getByText("120%")).toBeTruthy();
  push(120);
  push(100);
  expect(view.getByText("100%")).toBeTruthy();
  const previous = f.emit.get("settings");
  save.mockRejectedValueOnce(Error("disk"));
  await zoom();
  expect(f.emit.get("settings")).not.toBe(previous);
  push(100, true);
  expect(view.getByText("110%")).toBeTruthy();
  push(100);
  expect(view.getByText("100%")).toBeTruthy();
  save.mockRejectedValueOnce(Error("disk"));
  await zoom();
  const recovery = f.emit.get("settings");
  await zoom();
  push(100, false, DEFAULT_SETTINGS.sound, recovery);
  expect(view.getByText("120%")).toBeTruthy();
  push(120);
  const mute = f.emit.get("settings");
  await act(async () => {
    await Promise.resolve();
    fireEvent.click(view.getByRole("button", { name: "Mute" }));
    fireEvent.change(view.getByRole("slider"), { target: { value: "40" } });
  });
  push(120, false, { ...DEFAULT_SETTINGS.sound, muted: true }, mute);
  expect(view.getByRole("slider")).toHaveProperty("value", "40");
  expect(view.getByRole("button", { name: "Mute" })).toBeTruthy();
  push(120, false, { ...DEFAULT_SETTINGS.sound, volume: 0.4 });
  push(120, false, { ...DEFAULT_SETTINGS.sound, volume: 0.8, muted: true });
  expect(view.getByRole("slider")).toHaveProperty("value", "80");
  expect(view.getByRole("button", { name: "Unmute" })).toBeTruthy();
});
