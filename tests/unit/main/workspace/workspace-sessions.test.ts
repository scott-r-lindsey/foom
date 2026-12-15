import { ENABLED_AGENTS } from "../../../helpers/enabled-agents";
import { expect, test, vi } from "vitest";
import { WorktreeService } from "../../../../src/main/workspace/worktrees";
import { WorkspaceContext } from "../../../../src/main/workspace/workspace-context";
import { Workspace } from "../../../../src/main/workspace/workspace";
import type { StoredSession } from "../../../../src/main/session-records";
import type { Launched } from "./workspace-fixture";
import {
  agents,
  bound,
  deps,
  evaluated,
  held,
  launched,
  pastedResume,
  repo,
  tree,
} from "./workspace-fixture";

test("missing IDs cannot resume or copy; failed launch keeps the saved row for retry", async () => {
  const workspace = await launched();
  await workspace.exited("t1", 0);
  await expect(
    workspace.sidebarCommand({ kind: "resume", id: "missing" }, () => Promise.resolve(true)),
  ).rejects.toThrow("Unknown");
  await expect(
    workspace.sidebarCommand({ kind: "resume", id: "t1" }, () => Promise.resolve(true)),
  ).rejects.toThrow("Invalid conversation");
  await expect(
    workspace.sidebarCommand({ kind: "copy-session-id", id: "t1" }, () => Promise.resolve(true)),
  ).rejects.toThrow("No conversation");
  agents.launch.mockRejectedValueOnce(new Error("not installed"));
  await expect(
    workspace.sidebarCommand({ kind: "new-conversation", id: "t1" }, () => Promise.resolve(true)),
  ).rejects.toThrow("not installed");
  expect(workspace.snapshot().terminals[0]).toMatchObject({
    id: "t1",
    exited: true,
    dormant: true,
  });
  await workspace.sidebarCommand({ kind: "new-conversation", id: "t1" }, () =>
    Promise.resolve(true),
  );
  expect(vi.mocked(deps.terminals, true).kill.mock.calls).toHaveLength(1);
  expect(workspace.snapshot().terminals[0]?.exited).toBe(false);
  await workspace.dispose();
});

test("restores metadata without PTYs, allows Resume and Close, and drains persistence", async () => {
  const stored = {
    id: "t1",
    kind: "agent" as const,
    agent: "claude" as const,
    repository: repo.path,
    worktree: tree.path,
    branch: tree.branch,
    attention: "evaluator" as const,
    state: null,
    dormant: true,
    exited: true,
    conversationId: "saved-123",
    reviewer: true as const,
  };
  const save = vi.fn(() => Promise.resolve());
  const flush = vi.fn(() => Promise.resolve());
  deps.sessions = {
    load: () => Promise.resolve([stored, { ...stored, id: "foreign", repository: "/unknown" }]),
    save,
    flush,
  };
  const workspace = new Workspace(deps);
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  await workspace.restore();
  expect(workspace.ownsSession("t1")).toBe(true);
  expect(workspace.ownsSession("foreign")).toBe(true);
  expect(workspace.snapshot().terminals).toHaveLength(2);
  expect(agents.launch).not.toHaveBeenCalled();
  await workspace.sidebarCommand({ kind: "resume", id: "t1" }, () => Promise.resolve(true));
  expect(vi.mocked(deps.terminals, true).kill.mock.calls).toHaveLength(0);
  expect(agents.launch).toHaveBeenCalledWith(
    expect.objectContaining({
      conversationId: "saved-123",
      reviewer: true,
    }),
  );
  expect(save).toHaveBeenLastCalledWith(
    [
      expect.objectContaining({ id: "t1", conversationId: "saved-123" }),
      expect.objectContaining({ id: "foreign", exited: true }),
    ],
    undefined,
    expect.any(Function),
  );
  await workspace.exited("t1", 0);
  await workspace.sidebarCommand({ kind: "close", id: "t1" }, () => Promise.resolve(true));
  expect(save).toHaveBeenLastCalledWith(
    [expect.objectContaining({ id: "foreign", exited: true })],
    undefined,
    expect.any(Function),
  );
  await workspace.dispose();
  expect(flush).toHaveBeenCalledOnce();
  const restored = new Workspace(deps);
  restored.configure({ hooks: true, agents: ENABLED_AGENTS });
  await restored.restore();
  vi.mocked(deps.terminals).kill.mockClear();
  vi.mocked(deps.worktrees.reviewIdentity).mockClear();
  await restored.sidebarCommand({ kind: "close", id: "t1" }, () => Promise.resolve(true));
  expect(vi.mocked(deps.worktrees, true).reviewIdentity).toHaveBeenCalledExactlyOnceWith(
    repo.path,
    tree.path,
  );
  expect(vi.mocked(deps.terminals, true).kill.mock.calls).toHaveLength(0);
  await restored.dispose();
});

test("Close forgets a dormant restored session from an unregistered repository without Git", async () => {
  const worktrees = new WorktreeService(tree.path);
  const identity = vi.spyOn(worktrees, "reviewIdentity");
  const removal = vi.spyOn(worktrees, "removeWorktree");
  const save = vi.fn(() => Promise.resolve());
  deps.sessions = {
    load: () =>
      Promise.resolve([
        {
          id: "missing-repo",
          kind: "agent",
          agent: "claude",
          repository: repo.path,
          worktree: tree.path,
          branch: tree.branch,
          attention: "evaluator",
          state: null,
          dormant: true,
          exited: true,
        },
      ]),
    save,
    flush: () => Promise.resolve(),
  };
  const workspace = new Workspace({ ...deps, worktrees });
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  try {
    await workspace.restore();
    expect(workspace.snapshot().terminals).toMatchObject([{ id: "missing-repo", dormant: true }]);
    await workspace.sidebarCommand({ kind: "close", id: "missing-repo" }, () =>
      Promise.resolve(true),
    );
    expect(workspace.ownsSession("missing-repo")).toBe(false);
    expect(workspace.snapshot().terminals).toEqual([]);
    expect(save).toHaveBeenLastCalledWith([], undefined, expect.any(Function));
    expect(identity).not.toHaveBeenCalled();
    expect(removal).not.toHaveBeenCalled();
    expect(vi.mocked(deps.terminals, true).kill.mock.calls).toHaveLength(0);
    expect(agents.launch).not.toHaveBeenCalled();
  } finally {
    await workspace.dispose();
  }
});

test("captures only valid IDs, persists changes once, and keeps IDs out of evaluation", async () => {
  const save = vi.fn(() => Promise.resolve());
  deps.sessions = { load: () => Promise.resolve([]), save, flush: () => Promise.resolve() };
  const workspace = await launched();
  const key = await bound();
  const signal = {
    terminalId: key,
    action: "needs_input" as const,
    signal: "plugin:claude:PermissionRequest" as const,
    conversationId: "saved-123",
  };
  await workspace.hook({ ...signal, conversationId: "--unsafe" });
  expect(workspace.snapshot().terminals[0]?.conversationId).toBeUndefined();
  await workspace.hook(signal);
  await workspace.hook(signal);
  expect(save).toHaveBeenCalledTimes(2);
  expect(evaluated.at(-1)?.hook).toEqual({
    terminalId: "t1",
    action: "needs_input",
    signal: "plugin:claude:PermissionRequest",
  });
  await workspace.dispose();
});

test("reports persistence failures without interrupting a terminal", async () => {
  const error = new Error("disk unavailable");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  deps.sessions = {
    load: () => Promise.resolve([]),
    save: () => Promise.reject(error),
    flush: () => Promise.resolve(),
  };
  const workspace = await launched();
  expect(log).toHaveBeenCalledWith("Unable to save sessions:", error);
  expect(workspace.snapshot().terminals).toHaveLength(1);
  await workspace.dispose();
});

test("reserving an exited row prevents Close or a second launch racing Resume", async () => {
  const workspace = await launched();
  await workspace.exited("t1", 0);
  const pending = held<Launched>();
  agents.launch.mockReturnValueOnce(pending.promise);
  const restart = workspace.sidebarCommand({ kind: "new-conversation", id: "t1" }, () =>
    Promise.resolve(true),
  );
  await vi.waitFor(() => {
    expect(agents.launch).toHaveBeenCalledTimes(2);
  });
  await expect(
    workspace.sidebarCommand({ kind: "close", id: "t1" }, () => Promise.resolve(true)),
  ).rejects.toThrow("foom-error:session-busy");
  await expect(
    workspace.sidebarCommand({ kind: "new-conversation", id: "t1" }, () => Promise.resolve(true)),
  ).rejects.toThrow("Session is busy");
  pending.resolve({ id: "t1", attention: "hooks" });
  await restart;
  expect(workspace.snapshot().terminals[0]?.exited).toBe(false);
  await workspace.dispose();
});

test("pasted resumes retain IDs on exit and reuse the resume path with current defaults", async () => {
  const copy = vi.fn(async () => {});
  deps.copyText = copy;
  const workspace = new Workspace(deps);
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  await workspace.sidebarCommand(pastedResume, () => Promise.resolve(true));
  expect(agents.launch).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: "claude",
      conversationId: "external-123",
      worktree: tree.path,
      checkoutIdentity: "identity",
    }),
  );
  expect(workspace.snapshot().terminals[0]).toMatchObject({ conversationId: "external-123" });
  await workspace.exited("t1", 1);
  await workspace.sidebarCommand({ kind: "copy-session-id", id: "t1" }, () =>
    Promise.resolve(true),
  );
  expect(copy).toHaveBeenCalledWith("external-123");
  await workspace.sidebarCommand({ kind: "resume", id: "t1" }, () => Promise.resolve(true));
  expect(agents.launch).toHaveBeenLastCalledWith(
    expect.objectContaining({ conversationId: "external-123", terminalId: "t1" }),
  );
  await workspace.dispose();
});

test("concurrent pasted resumes focus one live conversation, including from another checkout", async () => {
  deps.reveal = vi.fn();
  const workspace = new Workspace(deps);
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  const results = await Promise.all([
    workspace.sidebarCommand(pastedResume, () => Promise.resolve(true)),
    workspace.sidebarCommand(
      { ...pastedResume, checkout: { repository: repo.path, worktree: "/other" } },
      () => Promise.resolve(true),
    ),
  ]);
  expect(agents.launch).toHaveBeenCalledOnce();
  expect(results).toEqual([{ terminalId: "t1" }, { terminalId: "t1" }]);
  expect(deps.reveal).toHaveBeenCalledWith("t1");
  await workspace.dispose();
});

test("pasted resumes reject unavailable agents, invalid IDs and stale checkouts", async () => {
  const workspace = new Workspace(deps);
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  await expect(
    workspace.sidebarCommand({ ...pastedResume, id: "--last" }, () => Promise.resolve(true)),
  ).rejects.toThrow();
  await expect(
    workspace.sidebarCommand({ ...pastedResume, agent: "agy" }, () => Promise.resolve(true)),
  ).rejects.toThrow("unavailable");
  vi.mocked(deps.worktrees.launchIdentity).mockRejectedValueOnce(new Error("stale checkout"));
  await expect(workspace.sidebarCommand(pastedResume, () => Promise.resolve(true))).rejects.toThrow(
    "stale checkout",
  );
  expect(agents.launch).not.toHaveBeenCalled();
  await workspace.dispose();
});

test("pasted resumes honor shared-checkout cancellation and release failed launch locks", async () => {
  const workspace = new Workspace(deps);
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  await workspace.sidebarCommand(pastedResume, () => Promise.resolve(true));
  const confirm = vi.fn(() => Promise.resolve(false));
  await workspace.sidebarCommand({ ...pastedResume, id: "another" }, confirm);
  expect(confirm).toHaveBeenCalledWith({ kind: "shared-agent" });
  expect(agents.launch).toHaveBeenCalledOnce();
  agents.launch.mockRejectedValueOnce(new Error("spawn failed"));
  await expect(
    workspace.sidebarCommand({ ...pastedResume, id: "another" }, () => Promise.resolve(true)),
  ).rejects.toThrow("spawn failed");
  await workspace.sidebarCommand({ ...pastedResume, id: "another" }, () => Promise.resolve(true));
  expect(agents.launch).toHaveBeenCalledTimes(3);
  await workspace.dispose();
});

test("explicit remote spike routes only home shells and sends no local environment values", async () => {
  const original = process.argv;
  process.argv = [
    ...original,
    "--remote-shell-spike=fixture-cloud",
    "--remote-host-artifact=/fixture/foom-host",
  ];
  const workspace = new Workspace(deps);
  workspace.configure({ hooks: true, agents: ENABLED_AGENTS });
  try {
    await workspace.sidebarCommand({ kind: "home-shell" }, () => Promise.resolve(true));
    expect(vi.mocked(deps.terminals, true).create.mock.calls[0]?.[0]).toMatchObject({
      remote: { host: "fixture-cloud", artifact: "/fixture/foom-host" },
      command: "ssh fixture-cloud",
      env: {},
    });
    expect(workspace.snapshot().terminals[0]?.home).toBe(true);
  } finally {
    process.argv = original;
    await workspace.dispose();
  }
});

test("Forget removes only unavailable dormant remote metadata without terminal or Git requests", async () => {
  const saved = {
    id: "offline",
    kind: "agent" as const,
    agent: "claude" as const,
    repository: repo.path,
    worktree: tree.path,
    branch: tree.branch,
    attention: "evaluator" as const,
    state: null,
    exited: true,
    dormant: true,
    remote: true as const,
    placement: { kind: "remote" as const, host: "worker" },
    closeState: "failed" as const,
  };
  const fleet = vi.fn(() =>
    Promise.resolve([
      { host: "worker", result: { ok: false as const, reason: "unreachable" as const } },
    ]),
  );
  deps.hosts = {
    fleet,
    registered: () => ({ host: "worker", codeFolder: "/code" }),
    worktree: vi.fn(),
    requireAgent: vi.fn(),
  };
  const save = vi.fn(() => Promise.resolve());
  deps.sessions = { load: () => Promise.resolve([saved]), save, flush: vi.fn() };
  deps.dialog = vi.fn(() => Promise.resolve(true));
  const changed = vi.fn<(localOnly?: boolean) => void>();
  deps.onChange = changed;
  const workspace = new Workspace(deps);
  await workspace.restore();
  changed.mockClear();
  await workspace.sidebarCommand({ kind: "forget", id: saved.id }, () => Promise.resolve(true));
  expect(workspace.snapshot().terminals).toEqual([]);
  expect(save).toHaveBeenLastCalledWith([], undefined, expect.any(Function));
  expect(fleet.mock.calls).toEqual([[false], [false], [false]]);
  expect(vi.mocked(deps.terminals, true).kill.mock.calls).toHaveLength(0);
  expect(vi.mocked(deps.terminals, true).stop.mock.calls).toHaveLength(0);
  expect(vi.mocked(deps.terminals, true).create.mock.calls).toHaveLength(0);
  expect(vi.mocked(deps.worktrees, true).reviewIdentity.mock.calls).toHaveLength(0);
  expect(vi.mocked(deps.worktrees, true).removeWorktree.mock.calls).toHaveLength(0);
  expect(vi.mocked(deps.hosts, true).worktree.mock.calls).toHaveLength(0);
  expect(changed.mock.calls.every(([localOnly]) => localOnly === true)).toBe(true);
  await workspace.dispose();
});

test("Forget refuses local, live and missing rows, preserves cancelled and failed writes", async () => {
  const saved = {
    id: "offline",
    kind: "shell" as const,
    agent: "shell" as const,
    repository: repo.path,
    worktree: tree.path,
    branch: tree.branch,
    attention: "evaluator" as const,
    state: null,
    exited: true,
    dormant: true,
    remote: true as const,
    placement: { kind: "remote" as const, host: "worker" },
  };
  const save = vi.fn(() => Promise.resolve());
  const local: StoredSession = { ...saved, id: "local" };
  delete local.remote;
  delete local.placement;
  deps.sessions = {
    load: () => Promise.resolve([saved, local]),
    save,
    flush: vi.fn(),
  };
  deps.dialog = vi.fn(() => Promise.resolve(false));
  const workspace = new Workspace(deps);
  await workspace.restore();
  const forget = (id: string) =>
    workspace.sidebarCommand({ kind: "forget", id }, () => Promise.resolve(true));
  await expect(forget("local")).rejects.toThrow("session-busy");
  await expect(forget("missing")).rejects.toThrow("session-busy");
  await forget("offline");
  expect(workspace.ownsSession("offline")).toBe(true);
  vi.mocked(deps.dialog).mockResolvedValue(true);
  save.mockRejectedValueOnce(new Error("disk full"));
  await expect(forget("offline")).rejects.toThrow("disk full");
  expect(workspace.ownsSession("offline")).toBe(true);
  await workspace.sidebarCommand({ kind: "restart", id: "local" }, () => Promise.resolve(true));
  await expect(forget("local")).rejects.toThrow("session-busy");
  await workspace.dispose();
});

test("Forget rechecks host availability after consent and refuses busy or quitting sessions", async () => {
  const saved = {
    id: "offline",
    kind: "shell" as const,
    agent: "shell" as const,
    repository: repo.path,
    worktree: tree.path,
    branch: tree.branch,
    attention: "evaluator" as const,
    state: null,
    exited: true,
    dormant: true,
    remote: true as const,
    placement: { kind: "remote" as const, host: "worker" },
  };
  const offline = {
    host: "worker",
    result: { ok: false as const, reason: "unreachable" as const },
  };
  const online = {
    host: "worker",
    result: {
      ok: true as const,
      facts: {
        codeFolder: "/code",
        version: "0.1.0",
        sessions: 1,
        cores: 4,
        load: [0, 0, 0],
        memoryTotal: 8000,
        memoryAvailable: 4000,
        agents: [],
      },
    },
  };
  const fleet = vi.fn<NonNullable<typeof deps.hosts>["fleet"]>(() => Promise.resolve([online]));
  deps.hosts = {
    fleet,
    registered: () => ({ host: "worker", codeFolder: "/code" }),
    worktree: vi.fn(),
    requireAgent: vi.fn(),
  };
  deps.sessions = {
    load: () => Promise.resolve([saved]),
    save: vi.fn(() => Promise.resolve()),
    flush: vi.fn(() => Promise.resolve()),
  };
  deps.dialog = vi.fn(() => Promise.resolve(true));
  const workspace = new Workspace(deps);
  await workspace.restore();
  const forget = () =>
    workspace.sidebarCommand({ kind: "forget", id: saved.id }, () => Promise.resolve(true));
  await expect(forget()).rejects.toThrow("session-busy");
  expect(deps.dialog).not.toHaveBeenCalled();
  fleet.mockResolvedValueOnce([offline]);
  await expect(forget()).rejects.toThrow("session-busy");
  expect(workspace.ownsSession(saved.id)).toBe(true);
  fleet.mockResolvedValue([offline]);
  const writing = Promise.withResolvers<undefined>();
  const write = Promise.withResolvers<undefined>();
  vi.mocked(deps.sessions.save).mockImplementationOnce(() => {
    writing.resolve(undefined);
    return write.promise;
  });
  const forgetting = forget();
  await writing.promise;
  fleet.mockResolvedValue([online]);
  write.resolve(undefined);
  await expect(forgetting).rejects.toThrow("session-busy");
  expect(workspace.ownsSession(saved.id)).toBe(true);
  expect(deps.sessions.save).toHaveBeenLastCalledWith(
    [expect.objectContaining({ id: saved.id })],
    undefined,
    expect.any(Function),
  );
  expect(fleet.mock.calls.every(([refresh]) => refresh === false)).toBe(true);
  fleet.mockResolvedValue([offline]);
  vi.mocked(deps.dialog).mockImplementationOnce(async () => {
    await workspace.prepareQuit();
    return true;
  });
  await expect(forget()).rejects.toThrow("session-busy");
  workspace.cancelQuit();
  await workspace.prepareQuit();
  await expect(forget()).rejects.toThrow("session-busy");
  await workspace.dispose();
});

test("Forget also handles an unavailable local exit without restarting Foom, while refusing a live session", async () => {
  const result = {
    id: "t1",
    attention: "evaluator" as const,
    remote: true as const,
    placement: { kind: "remote" as const, host: "worker" },
  };
  agents.launch.mockResolvedValueOnce(result);
  deps.hosts = {
    fleet: vi.fn(() =>
      Promise.resolve([
        { host: "worker", result: { ok: false as const, reason: "unreachable" as const } },
      ]),
    ),
    registered: () => ({ host: "worker", codeFolder: "/code" }),
    worktree: vi.fn(),
    requireAgent: vi.fn(),
  };
  deps.dialog = vi.fn(() => Promise.resolve(true));
  const workspace = await launched();
  const forget = () =>
    workspace.sidebarCommand({ kind: "forget", id: "t1" }, () => Promise.resolve(true));
  await expect(forget()).rejects.toThrow("session-busy");
  expect(deps.dialog).not.toHaveBeenCalled();
  await workspace.exited("t1", -1);
  expect(workspace.snapshot().terminals[0]?.dormant).not.toBe(true);
  await forget();
  expect(workspace.ownsSession("t1")).toBe(false);
  expect(vi.mocked(deps.terminals, true).kill.mock.calls).toHaveLength(0);
  expect(vi.mocked(deps.terminals, true).stop.mock.calls).toHaveLength(0);
  await workspace.dispose();
});

test("returns the saved shell to startup after a failed manual Restart", async () => {
  const saved: StoredSession = {
    id: "saved-shell",
    kind: "shell",
    agent: "shell",
    repository: repo.path,
    worktree: tree.path,
    branch: tree.branch,
    attention: "evaluator",
    state: null,
    dormant: true,
    exited: true,
    running: true,
  };
  deps.sessions = {
    load: () => Promise.resolve([saved]),
    save: vi.fn(() => Promise.resolve()),
    flush: vi.fn(() => Promise.resolve()),
  };
  const workspace = new Workspace(deps);
  await workspace.restore();
  const terminals = vi.mocked(deps.terminals, true);
  terminals.create
    .mockRejectedValueOnce(new Error("shell startup refused"))
    .mockResolvedValueOnce(saved.id);
  await expect(
    workspace.sidebarCommand({ kind: "restart", id: saved.id }, () => Promise.resolve(true)),
  ).rejects.toThrow("shell startup refused");
  await workspace.restartSaved();
  expect(terminals.create.mock.calls).toHaveLength(2);
  expect(terminals.create.mock.lastCall?.[0]).toMatchObject({ id: saved.id, launchVersion: 1 });
  expect(workspace.snapshot().terminals).toMatchObject([{ id: saved.id, exited: false }]);
  await workspace.dispose();
});

test("revalidates a prepared spawn after each quit pause", async () => {
  const context = new WorkspaceContext(deps);
  const first = Promise.withResolvers<undefined>();
  const second = Promise.withResolvers<undefined>();
  vi.spyOn(context.sessions, "restoreSpawnPause")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const verified = Promise.withResolvers<undefined>();
  const revalidate = vi.fn(() => Promise.resolve());
  revalidate.mockImplementationOnce(() => {
    verified.resolve(undefined);
    return Promise.resolve();
  });
  const create = vi.spyOn(deps.terminals, "create");
  revalidate.mockRejectedValueOnce(new Error("Checkout replaced"));
  const spawn = context.createTerminal(
    {
      id: "saved",
      command: "claude",
      args: [],
      cwd: tree.path,
      cols: 80,
      rows: 24,
      env: {},
    },
    revalidate,
  );
  const rejected = expect(spawn).rejects.toThrow("Checkout replaced");
  first.resolve(undefined);
  await verified.promise;
  expect(create).not.toHaveBeenCalled();
  second.resolve(undefined);
  await rejected;
  expect(revalidate).toHaveBeenCalledTimes(2);
  expect(create).not.toHaveBeenCalled();
  await context.dispose();
});

test.each([true, false])(
  "host inventory precedes saved shell restore with restart preference %s",
  async (restoreSessions) => {
    const saved: StoredSession = {
      id: "live",
      agent: "shell",
      kind: "shell",
      repository: repo.path,
      worktree: tree.path,
      branch: tree.branch,
      attention: "evaluator",
      state: null,
      dormant: true,
      exited: true,
      running: true,
    };
    const workspace = new Workspace({
      ...deps,
      terminals: {
        ...deps.terminals,
        recoveredShells: () =>
          new Map([
            ["live", tree.path],
            ["unsaved", "/other"],
          ]),
      },
      sessions: { load: () => Promise.resolve([saved]), save: vi.fn(), flush: vi.fn() },
    });
    workspace.configure({ hooks: true, agents: ENABLED_AGENTS, restoreSessions });
    await workspace.restore();
    await workspace.restartSaved();
    expect(workspace.snapshot().terminals).toMatchObject([
      { id: "live", worktree: tree.path, exited: false },
      { id: "unsaved", home: true, exited: false },
    ]);
    expect(vi.mocked(deps.terminals, true).create.mock.calls).toHaveLength(0);
    await workspace.dispose();
  },
);

test.each([true, false])(
  "detached exits and unresolved host recovery suppress duplicate launch (%s)",
  async (verified) => {
    const saved: StoredSession = {
      id: "gone",
      kind: "shell",
      agent: "shell",
      repository: repo.path,
      worktree: tree.path,
      branch: tree.branch,
      attention: "evaluator",
      state: null,
      dormant: true,
      exited: true,
      running: true,
    };
    const workspace = new Workspace({
      ...deps,
      terminals: {
        ...deps.terminals,
        recoveredShells: () => (verified ? new Map([["gone", 7]]) : null),
      },
      sessions: { load: () => Promise.resolve([saved]), save: vi.fn(), flush: vi.fn() },
    });
    await workspace.restore();
    await workspace.restartSaved();
    expect(workspace.snapshot().terminals[0]).toMatchObject({
      id: "gone",
      exited: true,
      exitCode: verified ? 7 : -1,
    });
    expect(vi.mocked(deps.terminals, true).create.mock.calls).toHaveLength(0);
    await workspace.dispose();
  },
);
