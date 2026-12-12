import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgeMock, mock, start, invokeWindow, newWindow, previewMock } from "./main-fixture";
import { expect, test, vi } from "vitest";

test("wake eligibility follows the focused session and focus changes force a guarded recheck", async () => {
  await start();
  const dependencies = mock.workspace.deps;
  if (!dependencies?.focused) throw new Error("Missing wake focus capability");
  expect(dependencies.focused("wake-parent")).toBe(false);
  mock.terminals.owns.mockReturnValue(true);
  mock.workspace.ownsSession.mockReturnValue(true);
  await invokeWindow(0, "windows:sync", ["wake-parent"]);
  mock.terminals.recheckWake.mockClear();
  await invokeWindow(0, "windows:audio-focus", "wake-parent");
  expect(dependencies.focused("wake-parent")).toBe(true);
  expect(dependencies.focused("another-session")).toBe(false);
  expect(mock.terminals.recheckWake).toHaveBeenCalledWith(true);
  mock.window.isFocused.mockReturnValue(false);
  expect(dependencies.focused("wake-parent")).toBe(false);
  await invokeWindow(0, "windows:audio-focus", null);
  mock.window.isFocused.mockReturnValue(true);
  expect(dependencies.focused("wake-parent")).toBe(false);
});

test("routes terminal events, hook signals and state through the workspace", async () => {
  await start();
  const events = mock.terminalEvents as {
    onQuiet(id: string): void;
    onExit(id: string, code: number): void;
    onInput(id: string): void;
    onRemoved(id: string): void;
  };
  events.onQuiet("a");
  events.onExit("a", 1);
  events.onInput("a");
  events.onRemoved("a");
  expect(mock.workspace.quiet).toHaveBeenCalledWith("a");
  expect(mock.workspace.exited).toHaveBeenCalledWith("a", 1);
  expect(mock.workspace.input).toHaveBeenCalledWith("a");
  expect(mock.workspace.removed).toHaveBeenCalledWith("a");

  expect(mock.shellEnvironment?.()).toEqual({});
  mock.environmentChanged?.();
  const deps = mock.workspace.deps as {
    environment(target: string): unknown;
    receiver(): Promise<unknown>;
    onExecution(event: unknown): void;
    onState(state: unknown): void;
    onChange(): void;
    acknowledgeAgyPluginOffer(): Promise<void>;
  };
  expect(deps.environment("claude")).toEqual([[], []]);
  await deps.acknowledgeAgyPluginOffer();
  deps.onChange();
  expect(mock.ipc.sendChanged).toHaveBeenCalledOnce();
  deps.onExecution({ terminalId: "a" });
  expect(mock.ipc.sendExecution).toHaveBeenCalledWith({ terminalId: "a" });
  deps.onState({ id: "a" });
  expect(mock.ipc.sendState).toHaveBeenCalledWith({ id: "a" });
  mock.window.webContents.isCrashed.mockReturnValue(true);
  deps.onChange();
  deps.onExecution({ terminalId: "a" });
  deps.onState({ id: "a" });
  expect(mock.ipc.sendChanged).toHaveBeenCalledOnce();
  expect(mock.ipc.sendExecution).toHaveBeenCalledOnce();
  expect(mock.ipc.sendState).toHaveBeenCalledOnce();
  mock.window.webContents.isCrashed.mockReturnValue(false);
  mock.listen.mockResolvedValue("receiver");
  await expect(deps.receiver()).resolves.toBe("receiver");
  const onSignal = mock.listen.mock.calls[0]?.[0] as (signal: unknown) => void;
  onSignal({ terminalId: "key" });
  expect(mock.workspace.hook).toHaveBeenCalledWith({ terminalId: "key" });

  const owns = mock.attachWorkspace.mock.calls[0]?.[2] as (id: string) => boolean;
  mock.terminals.owns.mockReturnValue(true);
  expect(owns("a")).toBe(true);
  mock.readyEvents.get("closed")?.();
  expect(mock.ipc.dispose).toHaveBeenCalledOnce();
  expect(mock.workspace.dispose).not.toHaveBeenCalled();
  expect(mock.setupIpc.dispose).toHaveBeenCalledOnce();
});

test("workspace content is routed to the trusted dialog service", async () => {
  await start();
  const request = mock.attachWorkspace.mock.calls[0]?.[3];
  if (typeof request !== "function") throw Error("Missing trusted dialog callback");
  await request({ title: "Remove?", accept: "Remove" });
  expect(mock.message).toHaveBeenCalledWith({ title: "Remove?", accept: "Remove" });
});

test("board-initiated authority stays with its board when another board is focused", async () => {
  await start();
  await newWindow();
  const [requesting, focused] = mock.instances;
  const request = mock.attachWorkspace.mock.calls[0]?.[3];
  if (!requesting || !focused || !request) throw new Error("Missing board confirmation setup");
  mock.window.isFocused.mockReturnValue(false);
  focused.isFocused = vi.fn(() => true);
  const grant = {
    title: "Make Claude Code the Foom orchestrator?",
    accept: "Make orchestrator",
    approval: { kind: "Authority", origin: "Claude Code", key: "grant" },
  } as const;

  await request(grant);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(focused);
  await request({ ...grant, userAction: true });
  expect(mock.confirmParent).toHaveBeenLastCalledWith(requesting);
});

test("bypass defaults use a main-owned, cancel-first disclosure", async () => {
  await start();
  mock.message.mockResolvedValueOnce({ response: 0 });
  expect(await mock.setup.deps?.confirmBypass?.("claude", ["--dangerously-skip-permissions"])).toBe(
    false,
  );
  expect(mock.message).toHaveBeenLastCalledWith(
    expect.objectContaining({
      title: "Save bypass defaults for Claude Code?",
      detail:
        "A worktree is not a sandbox. With these arguments, the agent can act as you anywhere on the machine.",
      accept: "Save bypass defaults",
    }),
  );
  mock.message.mockResolvedValueOnce({ response: 1 });
  expect(await mock.setup.deps?.confirmBypass?.("codex", ["--yolo"])).toBe(true);
});

test("control startup publishes private discovery and binds trusted pairing callbacks", async () => {
  const { ControlRuntime } = await import("../../../src/main/control/runtime");
  const error = new Error("Private profile unavailable");
  const startControl = vi.spyOn(ControlRuntime, "start").mockRejectedValueOnce(error);
  mock.openWorktrees.mockResolvedValue({
    worktreeRoot: "/trees",
    listRepositories: () => [],
  });
  try {
    await start();
    expect(startControl).not.toHaveBeenCalled();
    const control = mock.workspace.deps?.control;
    if (!control) throw new Error("Expected control startup capability");
    await expect(control()).rejects.toBe(error);
    expect(startControl).toHaveBeenCalledExactlyOnceWith(
      "/test/user-data",
      expect.any(Function),
      expect.any(Object),
      // The mocked workspace has no orchestration; production passes Workspace.orchestration.
      undefined,
      expect.any(Function),
      expect.any(Function),
      expect.any(Object),
      expect.any(Function),
      expect.any(Object),
      undefined,
    );
    startControl.mock.calls[0]?.[5]?.();
    expect(mock.workspace.refresh).toHaveBeenCalled();
    expect(startControl.mock.calls[0]?.[1]?.()).toMatchObject([{ id: "t1" }, { id: "t2" }]);
    expect(mock.workspace.initializeControl).toHaveBeenCalled();
    startControl.mock.calls[0]?.[4]?.("t1", "connected");
    expect(mock.workspace.mcpConnectionChanged).toHaveBeenCalledWith("t1", "connected");
    const pairing = startControl.mock.calls[0]?.[2];
    expect(pairing?.repository("/foreign")).toBeUndefined();
    const { worktrees } = await import("../../../src/main/wiring/application");
    vi.spyOn(worktrees, "listRepositories").mockReturnValue([{ path: "/repo", name: "Repo" }]);
    expect(pairing?.repository("/repo")).toBe("/repo");
    expect(startControl.mock.calls[0]?.[7]?.()).toMatchObject([{ name: "repo" }]);
    await pairing?.approve("/repo", "ABCD1234", new AbortController().signal, Date.now() + 60000);
    expect(mock.message).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Pair this CLI with Foom?",
      }),
    );
    await newWindow();
    const second = mock.instances[1];
    if (!second) throw new Error("Missing second board");
    mock.window.isFocused.mockReturnValue(false);
    second.isFocused = vi.fn(() => true);
    await pairing?.approve("/repo", "NEXT1234", new AbortController().signal, Date.now() + 60000);
    expect(mock.confirmParent).toHaveBeenLastCalledWith(second);
    mock.readyEvents.get("closed")?.();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      pairing?.approve("/repo", "STOP1234", cancelled.signal, Date.now() + 60000),
    ).resolves.toBe(false);
    expect(mock.instances).toHaveLength(2);
    await pairing?.approve("/repo", "OPEN1234", new AbortController().signal, Date.now() + 60000);
    expect(mock.instances).toHaveLength(3);
    expect(mock.confirmParent).toHaveBeenLastCalledWith(mock.instances[2]);
    mock.readyEvents.get("closed")?.();
    const opening = new AbortController();
    mock.window.loadURL.mockImplementationOnce(() => {
      opening.abort();
      return Promise.resolve();
    });
    await expect(
      pairing?.approve("/repo", "LATE1234", opening.signal, Date.now() + 60000),
    ).resolves.toBe(false);
    expect(mock.confirmParent).toHaveBeenCalledTimes(3);
  } finally {
    startControl.mockRestore();
  }
});

test("routes output, evidence and shell state into app-owned workspace", async () => {
  await start();
  const events = mock.terminalEvents as {
    onOutput(id: string): void;
    onEvidence(id: string, evidence: unknown): void;
    onForeground(id: string, name: string): void;
    onShellState(id: string, state: unknown): void;
  };
  events.onOutput("t1");
  events.onEvidence("t1", { text: "untrusted" });
  events.onForeground("t1", "vim");
  expect(mock.workspace.foreground).toHaveBeenCalledWith("t1", "vim");
  events.onShellState("t1", "ready");
  expect(mock.workspace.output).toHaveBeenCalledWith("t1");
  expect(mock.workspace.evidence).toHaveBeenCalledWith("t1", { text: "untrusted" });
  expect(mock.workspace.shellState).toHaveBeenCalledWith("t1", "ready");
});

test("a new queue presentation prefers the focused board, then the requesting board", async () => {
  await start();
  await newWindow();
  const firstBoard = mock.instances[0];
  const second = mock.instances[1];
  if (!firstBoard || !second) throw Error("Missing second board");
  mock.window.isFocused.mockReturnValue(false);
  second.isFocused = vi.fn(() => true);
  const request = mock.workspace.deps?.dialog;
  if (!request) throw Error("Missing trusted dialog");
  const content = (id: string, group = "actor") => ({
    title: "Remove?",
    accept: "Approve all",
    removal: { group, item: { id, branch: id, path: `/trees/${id}`, changes: "" } },
  });
  let resolve: (value: { response: number }) => void = () => undefined;
  mock.message.mockImplementationOnce(
    () =>
      new Promise((answer) => {
        resolve = answer;
      }),
  );
  const initial = request(content("one"), new AbortController().signal);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(second);
  await invokeWindow(0, "approval:open");
  expect(mock.openApprovals).toHaveBeenLastCalledWith(firstBoard);
  await invokeWindow(1, "approval:open");
  expect(mock.openApprovals).toHaveBeenLastCalledWith(second);
  resolve({ response: 0 });
  await initial;
  second.isFocused = vi.fn(() => false);
  mock.window.isFocused.mockReturnValue(true);
  const fromSecond = {
    ...content("two"),
    approval: { kind: "Worktree removal" as const, origin: "second board", windowId: second.id },
  };
  await request(fromSecond, new AbortController().signal);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(firstBoard);
  mock.window.isFocused.mockReturnValue(false);
  await request(fromSecond, new AbortController().signal);
  expect(mock.confirmParent).toHaveBeenLastCalledWith(second);
  await invokeWindow(1, "windows:sync", ["t1"]);
  await request(
    content("three", JSON.stringify(["t1", "generation"])),
    new AbortController().signal,
  );
  expect(mock.confirmParent).toHaveBeenLastCalledWith(second);
});

test("child placement targets the parent's board or current board without focusing it", async () => {
  await start();
  await newWindow();
  await invokeWindow(1, "windows:sync", ["t1"]);
  const place = mock.workspace.deps?.placeChild;
  if (!place) throw new Error("Missing placement callback");
  mock.window.focus.mockClear();
  mock.window.show.mockClear();
  place("child", "t1");
  expect(mock.window.webContents.send).toHaveBeenCalledWith("app-menu:session", "child", true);
  place("hidden-child", "hidden-parent");
  expect(mock.window.webContents.send).toHaveBeenCalledWith(
    "app-menu:session",
    "hidden-child",
    true,
  );
  mock.window.isFocused.mockReturnValue(false);
  place("fallback-child", "hidden-parent");
  expect(mock.window.webContents.send).toHaveBeenCalledWith(
    "app-menu:session",
    "fallback-child",
    true,
  );
  expect(mock.window.focus).not.toHaveBeenCalled();
  expect(mock.window.show).not.toHaveBeenCalled();
});

test("background approvals carry main-owned attribution while user actions retain the local lane", async () => {
  await start();
  const request = mock.workspace.deps?.dialog;
  if (!request) throw Error("Missing trusted routing");
  for (const [id, name] of [
    ["t1", "Claude Code"],
    ["t2", "shell"],
  ] as const) {
    await request(
      {
        title: "Remove?",
        accept: "Remove",
        removal: {
          group: JSON.stringify([id, "generation"]),
          item: { id: "operation", branch: "feature", path: "/tree", changes: "" },
        },
      },
      new AbortController().signal,
    );
    expect(mock.message).toHaveBeenLastCalledWith(
      expect.objectContaining({
        approval: { kind: "Worktree removal", origin: `${name} · Tile/session ${id} · /repo` },
      }),
    );
  }
  await request(
    {
      title: "Cleanup",
      accept: "Remove",
      removal: {
        group: "{}",
        item: { id: "cleanup", branch: "feature", path: "/tree", changes: "" },
      },
    },
    new AbortController().signal,
  );
  expect(mock.message).toHaveBeenLastCalledWith(
    expect.objectContaining({
      approval: { kind: "Worktree removal", origin: "Background cleanup" },
    }),
  );
  await request(
    {
      title: "Trust",
      accept: "Trust",
      approval: { kind: "Host trust", origin: "Foom · host · no tile", key: "host" },
    },
    new AbortController().signal,
  );
  expect(mock.message).toHaveBeenLastCalledWith(
    expect.objectContaining({
      approval: { kind: "Host trust", origin: "Foom · host · no tile", key: "host" },
    }),
  );
  await expect(invokeWindow(0, "approval:count")).resolves.toBe(0);
  await expect(invokeWindow(0, "approval:open")).resolves.toBeUndefined();
  await expect(invokeWindow(0, "approval:count", "extra")).rejects.toThrow();
  await expect(invokeWindow(0, "approval:open", true)).rejects.toThrow();
  await request(
    {
      title: "Install",
      accept: "Install",
      pluginFeed: { current: () => undefined, subscribe: () => () => {}, accept: vi.fn() },
    },
    new AbortController().signal,
  );
  expect(mock.message).toHaveBeenLastCalledWith(
    expect.objectContaining({
      approval: { kind: "Plugin trust", origin: "Foom · agent setup · global settings · no tile" },
    }),
  );
  for (const subject of ["repo", undefined]) {
    await request(
      { title: "Background", accept: "Continue", ...(subject ? { subject } : {}) },
      new AbortController().signal,
    );
    expect(mock.message).toHaveBeenLastCalledWith(
      expect.objectContaining({
        approval: {
          kind: "Background",
          origin: `Foom · background · no tile · ${subject ?? "application"}`,
        },
      }),
    );
  }
  mock.theme.on.mock.calls[0]?.[1]?.();
  mock.message.mockClear();
  const abort = new AbortController();
  abort.abort();
  expect(
    await request({ title: "User action", accept: "Continue", userAction: true }, abort.signal),
  ).toBe(false);
  expect(mock.message).not.toHaveBeenCalled();
});

test("decision status and preview roots come from configured forge and registered local checkouts", async ({
  onTestFinished,
}) => {
  const { ControlRuntime } = await import("../../../src/main/control/runtime");
  const { locationId } = await import("../../../src/main/control/metadata");
  const startControl = vi
    .spyOn(ControlRuntime, "start")
    .mockRejectedValueOnce(new Error("fixture"));
  const headSha = "a".repeat(40);
  const readDecision = vi.fn(() => ({ headSha, requiredChecks: "success" }));
  const watchDecisions = vi.fn();
  forgeMock.open.mockResolvedValueOnce({
    track: vi.fn(),
    read: vi.fn(),
    close: vi.fn(),
    pause: vi.fn(),
    invalidate: vi.fn(),
    revision: () => 3,
    readDecision,
    watchDecisions,
  });
  const forgeRemote = vi.fn(() => Promise.resolve("https://github.com/o/r"));
  const listWorktrees = vi.fn(() => Promise.resolve([{ path: "/tree" }]));
  let repository = "/repo";
  mock.openWorktrees.mockResolvedValue({
    worktreeRoot: "/trees",
    listRepositories: () => [{ path: repository, name: "Repo" }],
    listWorktrees,
    forgeRemote,
  });
  previewMock.hosts.length = 0;
  await start();
  const control = mock.workspace.deps?.control;
  if (!control) throw new Error("Missing control startup");
  await expect(control()).rejects.toThrow("fixture");
  const options = startControl.mock.calls[0]?.[8];
  if (!options) throw new Error("Missing board decision options");
  const repo = locationId("/repo");
  const worktree = locationId("/tree");
  expect(options.forgeRevision()).toBe(3);
  expect(options.forge(repo, 7, 3)).toEqual({ headSha, checks: "success" });
  expect(readDecision).toHaveBeenCalledWith(repo, 7, 3);
  const subjects = [{ repository: repo, number: 7, after: 3 }];
  options.subjectsChanged?.(subjects);
  expect(watchDecisions).toHaveBeenCalledWith(subjects);
  const remote = forgeMock.open.mock.calls[0]?.[4];
  expect(await remote?.(repo)).toBe("https://github.com/o/r");
  expect(await remote?.("foreign")).toBeUndefined();
  expect(forgeRemote).toHaveBeenCalledWith("/repo");
  const request = { repository: repo, worktree, path: "file.html" };
  expect(await options.preview({ ...request, repository: "foreign" })).toBeNull();
  expect(await options.preview({ ...request, relativeTo: "repository" })).toBeNull();
  expect(await options.preview(request)).toBeNull();
  expect(listWorktrees).toHaveBeenCalledWith("/repo");
  expect(await options.preview({ ...request, worktree: "foreign" })).toBeNull();
  listWorktrees.mockRejectedValueOnce(new Error("unavailable"));
  expect(await options.preview(request)).toBeNull();

  const root = await realpath(await mkdtemp(join(tmpdir(), "foom-decision-placement-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested", "file.html"), "<p>Different preview root</p>");
  await writeFile(join(root, "file.html"), "<p>Decision preview</p>");
  repository = root;
  const scoped = { ...request, repository: locationId(root), relativeTo: "repository" } as const;
  const host = previewMock.hosts[0];
  const id = "b".repeat(32);
  if (!host) throw new Error("Missing preview host");
  expect(await options.preview(scoped, 99)).toBeNull();
  expect(await options.preview({ ...scoped, path: "nested/file.html" }, 1)).toBeNull();
  for (let index = 0; index < 256; index++) {
    const other = String(index);
    host.records.set(other, {
      id: other,
      worktree: root,
      relativePath: "other.html",
      network: false,
    });
  }
  expect(await options.preview(scoped, 1)).toBeNull();
  host.records.clear();
  vi.mocked(host.open).mockResolvedValueOnce(id);
  const place = async (placement = "empty") => {
    mock.window.webContents.send.mockClear();
    const opening = options.preview(scoped, 1);
    await vi.waitFor(() => {
      expect(mock.window.webContents.send).toHaveBeenCalledWith(
        "preview:place",
        expect.any(String),
        id,
        expect.any(Number),
      );
    });
    const token: unknown = mock.window.webContents.send.mock.calls.find(
      ([name]) => name === "preview:place",
    )?.[1];
    await invokeWindow(0, "preview:placed", token, id, placement);
    expect(await opening).toBe(placement === "sidebar" ? null : id);
  };
  await place();
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: root }),
    "file.html",
    "decision",
  );
  vi.mocked(host.decisionEntry).mockReturnValue(id);
  await place("existing");
  await place("sidebar");
  expect(host.open).toHaveBeenCalledOnce();
});
