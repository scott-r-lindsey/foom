import { LaunchFailure } from "../../../../src/shared/launch-failure";
import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { WindowIpc } from "../../../../src/main/window/window-ipc";
import { ENABLED_AGENTS } from "../../../helpers/enabled-agents";
import { restartedBrewHost } from "./hosts-saved-fixture";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registeredHosts } from "../../../../src/shared/registered-hosts";
import type {
  RemoteInventoryResult,
  RemoteSessionInfo,
  RemoteTarget,
} from "../../../../src/shared/remote-host";
import type { probeHostSsh } from "../../../../src/main/terminals/remote-bootstrap";
import type * as remoteTransport from "../../../../src/main/terminals/remote-transport";

import {
  agentProvider,
  replaceConfigProviders,
} from "../../../../src/main/agents/providers/registry";
import type * as childProcess from "node:child_process";
import { beforeEach, expect, expectTypeOf, test, vi } from "vitest";
import { DEFAULT_SETTINGS, SettingsStore } from "../../../../src/main/setup/settings";
import type { Settings } from "../../../../src/shared/setup";
import type {
  HostFailure,
  HostManagement,
  HostResult,
} from "../../../../src/shared/registered-hosts.d";
const mock = vi.hoisted(() => ({
  execute:
    vi.fn<
      (
        file: string,
        args: readonly string[],
        options: { cwd: string; signal: AbortSignal },
      ) => Promise<{ stdout: string }>
    >(),
  remote: vi.fn<typeof remoteTransport.remoteManagement>(),
  inventory: vi.fn<typeof remoteTransport.remoteInventory>(),
  close: vi.fn(),
}));
vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("../../../../src/main/agents/agents", () => ({
  loginPath: () => Promise.resolve({ path: "/fixture-login" }),
}));
vi.mock("../../../../src/main/control/forge-process", () => ({
  resolveForgeExecutable: () => Promise.resolve({ executable: "git" }),
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof childProcess>();
  const fn = Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: mock.execute });
  return { ...actual, execFile: fn };
});
vi.mock("../../../../src/main/terminals/remote-transport", () => ({
  remoteManagement: mock.remote,
  remoteInventory: mock.inventory,
  RemoteCheckConnection: class {
    constructor(
      private readonly target: { host: string },
      private readonly version: string,
      private readonly signal: AbortSignal,
    ) {}
    manage(request: HostManagement) {
      return mock.remote(this.target, this.version, request, this.signal);
    }
    inventory(request: Parameters<typeof remoteTransport.remoteInventory>[2]) {
      return mock.inventory(this.target, this.version, request, this.signal);
    }
    close() {
      mock.close();
    }
  },
}));
import { Setup } from "../../../../src/main/setup/setup";
import { attachSetup } from "../../../../src/main/setup/setup-ipc";
import { Hosts, hostsForStore } from "../../../../src/main/setup/hosts";
import { UncertainEffect } from "../../../../src/main/worktree-creation-error";
let settings: Settings;
const store = {
  editSound: vi.fn(),
  get: () => settings,
  update: vi.fn((patch: Partial<Settings>) => {
    settings = { ...settings, ...patch };
    return Promise.resolve(settings);
  }),
};
const facts = {
  codeFolder: "/home/worker/code",
  version: "0.1.0",
  sessions: 3,
  cores: 8,
  load: [1, 2, 3],
  memoryTotal: 8000,
  memoryAvailable: 4000,
  agents: [],
};
let hosts: Hosts;
let repositories = [{ path: "/local/repo", name: "repo" }];
const run = vi.fn<(host: string, request: HostManagement) => Promise<HostResult>>();
const checkSetupSsh = vi.fn<typeof probeHostSsh>();
beforeEach(() => {
  vi.clearAllMocks();
  settings = {
    ...DEFAULT_SETTINGS,
    agents: ENABLED_AGENTS,
  };
  repositories = [{ path: "/local/repo", name: "repo" }];
  run.mockReset().mockResolvedValue({ ok: true, facts });
  mock.execute.mockReset().mockResolvedValue({ stdout: "git@forge.test:me/repo.git\n" });
  checkSetupSsh.mockReset().mockResolvedValue({ state: "pass" });
  hosts = new Hosts(store, () => repositories, "0.1.0", run, undefined, undefined, checkSetupSsh);
});

function setupTarget() {
  const entry = hosts.state().hosts.find(({ host }) => host === "worker");
  if (!entry) throw new Error("Missing fixture registration");
  const { host, registrationId, codeFolder } = entry;
  return { host, registrationId, codeFolder };
}

test("a setup brief uses registered origins and rechecks exactly once even on an immediate exit", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const input = {
    action: "setup-agent" as const,
    ...setupTarget(),
    agent: "codex",
    repositories: ["/local/repo"],
  };
  const start = Promise.withResolvers<undefined>();
  const spawned = Promise.withResolvers<string>();
  const launch = vi.fn((id: string, agent: string, prompt: string, validate: () => void) => {
    expect(agent).toBe("codex");
    expect(prompt).toContain('"host":"worker"');
    expect(prompt).toContain('"origin":"git@forge.test:me/repo.git"');
    expect(prompt).not.toContain("/local/repo");
    validate();
    spawned.resolve(id);
    return start.promise;
  });
  const starting = hosts.startSetupAgent(input, launch);
  await expect(hosts.startSetupAgent(input, launch)).rejects.toMatchObject({
    reason: "setup-running",
  });
  const id = await spawned.promise;
  expect(hosts.setupAgentId("worker")).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  const exiting = hosts.setupAgentExited(id, true);
  start.resolve(undefined);
  await exiting;
  await expect(starting).resolves.toBe(id);
  expect(hosts.state().hosts[0]?.setupAgent).toBeUndefined();
  expect(settings.registeredHosts[0]?.observation?.checkedAt).toBeGreaterThan(0);
  const calls = run.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  await hosts.setupAgentExited(id, true);
  expect(run).toHaveBeenCalledTimes(calls);
});

test("setup refuses stale selections and unsafe origins and releases failed starts", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const input = {
    action: "setup-agent" as const,
    ...setupTarget(),
    agent: "codex",
    repositories: ["/local/repo"],
  };
  const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>().mockResolvedValue(undefined);
  await expect(
    hosts.startSetupAgent({ ...input, repositories: ["/other"] }, launch),
  ).rejects.toMatchObject({ reason: "repositories-changed" });
  await expect(
    hosts.startSetupAgent({ ...input, agent: "no-provider" }, launch),
  ).rejects.toMatchObject({ reason: "agent-provider-changed" });
  mock.execute.mockResolvedValueOnce({ stdout: "https://secret@forge.test/me/repo.git\n" });
  await expect(hosts.startSetupAgent(input, launch)).rejects.toMatchObject({
    reason: "origin-unavailable",
  });
  expect(launch).not.toHaveBeenCalled();
  launch.mockRejectedValueOnce(new Error("Spawn failed"));
  await expect(hosts.startSetupAgent(input, launch)).rejects.toThrow("Spawn failed");
  const id = await hosts.startSetupAgent(input, launch);
  expect(hosts.setupAgentId("worker")).toBe(id);
  expect(hosts.state().hosts[0]?.setupAgent).toEqual({ id, name: "Codex" });
  await hosts.setupAgentExited(id, false);
  expect(run).not.toHaveBeenCalled();
});

test("setup distinguishes an invalid host, disabled agent, cancellation and oversized brief", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const input = {
    action: "setup-agent" as const,
    ...setupTarget(),
    agent: "codex",
    repositories: ["/local/repo"],
  };
  const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>();
  await expect(
    hosts.startSetupAgent({ ...input, host: "unregistered" }, launch),
  ).rejects.toMatchObject({
    reason: "host-changed",
  });
  await expect(hosts.startSetupAgent(input, launch, AbortSignal.abort())).rejects.toMatchObject({
    reason: "setup-cancelled",
  });
  settings.agents = { ...settings.agents, codex: false };
  await expect(hosts.startSetupAgent(input, launch)).rejects.toMatchObject({
    reason: "agent-disabled",
  });
  settings.agents = ENABLED_AGENTS;
  repositories[0] = { path: "/local/repo", name: "x".repeat(16384) };
  await expect(hosts.startSetupAgent(input, launch)).rejects.toMatchObject({
    reason: "brief-too-long",
  });
  expect(checkSetupSsh).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

test.each([
  ["host-key-unknown", "host-key-unknown"],
  ["login-rejected", "ssh-login-rejected"],
  ["unreachable", "ssh-unreachable"],
] as const)("setup maps SSH failure %s to %s", async (reason, code) => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  checkSetupSsh.mockResolvedValueOnce({ state: "fail", reason });
  const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>();
  await expect(
    hosts.startSetupAgent(
      { action: "setup-agent", ...setupTarget(), agent: "codex", repositories: ["/local/repo"] },
      launch,
    ),
  ).rejects.toMatchObject({ reason: code });
  expect(launch).not.toHaveBeenCalled();
});

const changedKey = {
  ok: false,
  reason: "host-key-changed",
  connection: {
    ssh: { state: "fail", reason: "host-key-changed" },
    platform: { state: "not-checked" },
    artifact: { state: "not-checked" },
  },
} as const;

test.each([true, false])(
  "fresh SSH alone authorizes setup despite a saved result and late inventory (fresh passes: %s)",
  async (connects) => {
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    const pass = { state: "pass" } as const;
    const refusal = changedKey.connection.ssh;
    if (connects) run.mockResolvedValueOnce(changedKey);
    await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
    expect(settings.registeredHosts[0]?.observation?.preflight.ssh).toEqual(
      connects ? refusal : pass,
    );

    const reading = Promise.withResolvers<undefined>();
    const stale = Promise.withResolvers<HostResult>();
    run.mockImplementationOnce(() => {
      reading.resolve(undefined);
      return stale.promise;
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
    const older = hosts.inventory("worker");
    now.mockRestore();
    await reading.promise;

    const probing = Promise.withResolvers<undefined>();
    const fresh = Promise.withResolvers<Awaited<ReturnType<typeof probeHostSsh>>>();
    checkSetupSsh.mockImplementationOnce(() => {
      probing.resolve(undefined);
      return fresh.promise;
    });
    const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>().mockResolvedValue(undefined);
    const starting = hosts.startSetupAgent(
      { action: "setup-agent", ...setupTarget(), agent: "codex", repositories: ["/local/repo"] },
      launch,
    );
    await probing.promise;
    expect(checkSetupSsh).toHaveBeenCalledExactlyOnceWith("worker", expect.any(AbortSignal));
    expect(launch).not.toHaveBeenCalled();

    // The older attempt finishes while the new launch is waiting for its own SSH result.
    stale.resolve(connects ? changedKey : { ok: true, facts });
    await older;
    const displayed = () => {
      const row = hosts.state(undefined, true).hosts[0];
      return row?.checklist?.preflight.ssh ?? row?.observation?.preflight.ssh;
    };
    expect(displayed()).toEqual(connects ? refusal : pass);
    expect(launch).not.toHaveBeenCalled();

    if (connects) {
      fresh.resolve(pass);
      await expect(starting).resolves.toBeTypeOf("string");
      expect(launch).toHaveBeenCalledTimes(1);
    } else {
      const rejected = expect(starting).rejects.toMatchObject({ reason: "host-key-changed" });
      fresh.resolve(refusal);
      await rejected;
      expect(launch).not.toHaveBeenCalled();
      expect(hosts.state().hosts[0]?.setupAgent).toBeUndefined();
    }
    expect(displayed()).toEqual(refusal);
  },
);

test("a launch SSH refusal remains visible and retries saving the completed row", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  const checkedAt = settings.registeredHosts[0]?.observation?.checkedAt;
  checkSetupSsh.mockResolvedValueOnce(changedKey.connection.ssh);
  store.update.mockRejectedValueOnce(new Error("fixture SSH row write failure"));
  await expect(
    hosts.startSetupAgent(
      { action: "setup-agent", ...setupTarget(), agent: "codex", repositories: ["/local/repo"] },
      () => Promise.reject(new Error("unexpected launch")),
    ),
  ).rejects.toMatchObject({ reason: "host-key-changed" });
  expect(hosts.state(undefined, true).hosts[0]?.checklist).toMatchObject({
    preflight: { ssh: changedKey.connection.ssh },
    saveFailed: true,
  });
  await hosts.action({ action: "list" });
  expect(settings.registeredHosts[0]?.observation).toMatchObject({
    checkedAt,
    preflight: { ssh: changedKey.connection.ssh },
  });
  expect(hosts.state(undefined, true).hosts[0]?.checklist).toBeUndefined();
  expect(checkSetupSsh).toHaveBeenCalledTimes(1);
});

test("a restored key reaches the checklist only when the repository checks finish", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const input = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
  run.mockResolvedValueOnce(changedKey);
  await hosts.action(input);
  run.mockResolvedValueOnce({ ok: true, facts });
  const checkingOrigin = Promise.withResolvers<undefined>();
  const origin = Promise.withResolvers<HostResult>();
  run.mockImplementationOnce(() => {
    checkingOrigin.resolve(undefined);
    return origin.promise;
  });
  const checking = hosts.action(input);
  await checkingOrigin.promise;
  const row = hosts.state(undefined, true).hosts[0];
  expect(row?.checklist?.preflight.ssh ?? row?.observation?.preflight.ssh).toEqual(
    changedKey.connection.ssh,
  );
  origin.resolve({ ok: true, facts });
  await expect(checking).resolves.toMatchObject({ preflight: { ssh: { state: "pass" } } });
});

test("destroying the IPC sender cancels setup SSH and prevents agent dispatch", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const probing = Promise.withResolvers<AbortSignal>();
  const ssh = Promise.withResolvers<Awaited<ReturnType<typeof probeHostSsh>>>();
  checkSetupSsh.mockImplementationOnce((_host, signal) => {
    probing.resolve(signal);
    return ssh.promise;
  });
  const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>().mockResolvedValue(undefined);
  const place = vi.fn();
  const setup = new Setup({
    store: { ...store, editAgent: vi.fn() },
    hosts,
    apply: () => undefined,
    launchHostSetupAgent: launch,
    placeHostSetupAgent: place,
    worktreeRoot: "/fixture/worktrees",
    code: {
      home: "/fixture",
      pickFolder: () => Promise.resolve(null),
      worktrees: {
        listRepositories: () => repositories,
        addRepository: vi.fn(),
        removeRepository: vi.fn(),
      },
    },
  });
  const frame = { url: "app://bundle/index.html" };
  const contents = Object.assign(new EventEmitter(), { mainFrame: frame });
  const window = { webContents: contents } as unknown as BrowserWindow;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const handle = vi.fn<WindowIpc["handle"]>();
  const attachment = attachSetup(window, setup, undefined, { handle, removeHandler: vi.fn() });
  try {
    const invoke = handle.mock.calls.find(([channel]) => channel === "setup:hosts")?.[1];
    if (!invoke) throw new Error("Missing setup host handler");
    const launching = invoke(event, {
      action: "setup-agent",
      ...setupTarget(),
      agent: "codex",
      repositories: ["/local/repo"],
    });
    const signal = await probing.promise;
    contents.emit("destroyed");
    ssh.resolve({ state: "pass" });
    await expect(launching).resolves.toMatchObject({ setupAgentFailure: "setup-cancelled" });
    expect(signal.aborted).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
    expect(hosts.setupAgentId("worker")).toBeUndefined();
  } finally {
    attachment.dispose();
  }
});

test("setup cancellation during Git origin discovery stops the remaining lookups and releases the slot", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  repositories.push({ path: "/local/second", name: "second" });
  const window = new AbortController();
  const reading = Promise.withResolvers<AbortSignal>();
  const lateOrigin = Promise.withResolvers<{ stdout: string }>();
  mock.execute.mockImplementationOnce((_git, _args, options: { signal: AbortSignal }) => {
    reading.resolve(options.signal);
    return lateOrigin.promise;
  });
  const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>().mockResolvedValue(undefined);
  const input = {
    action: "setup-agent",
    ...setupTarget(),
    agent: "codex",
    repositories: ["/local/repo", "/local/second"],
  } as const;
  const starting = hosts.startSetupAgent(input, launch, window.signal);
  const signal = await reading.promise;
  window.abort();
  await expect(starting).rejects.toMatchObject({ reason: "setup-cancelled" });
  expect(signal.aborted).toBe(true);
  expect(checkSetupSsh).not.toHaveBeenCalled();

  const replacement = await hosts.startSetupAgent(
    { ...input, repositories: ["/local/repo"] },
    launch,
  );
  lateOrigin.resolve({ stdout: "git@forge.test:me/late.git\n" });
  expect(hosts.setupAgentId("worker")).toBe(replacement);
  expect(launch).toHaveBeenCalledOnce();
  expect(checkSetupSsh).toHaveBeenCalledOnce();
  expect(mock.execute.mock.calls.map(([, , options]) => options.cwd)).toEqual([
    "/local/repo",
    "/local/repo",
  ]);
});

test("closing the setup window releases the reservation while scanAgents is still pending", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const window = new AbortController();
  const scanning = Promise.withResolvers<undefined>();
  const scanAgents = Promise.withResolvers<undefined>();
  const finished = Promise.withResolvers<undefined>();
  const dispatch = vi.fn();
  const first: Parameters<Hosts["startSetupAgent"]>[1] = async (id, _agent, _prompt, validate) => {
    scanning.resolve(undefined);
    await scanAgents.promise;
    try {
      validate();
      dispatch(id);
    } finally {
      finished.resolve(undefined);
    }
  };
  const input = {
    action: "setup-agent",
    ...setupTarget(),
    agent: "codex",
    repositories: ["/local/repo"],
  } as const;
  const starting = hosts.startSetupAgent(input, first, window.signal);
  await scanning.promise;
  window.abort();
  await expect(starting).rejects.toMatchObject({ reason: "setup-cancelled" });

  const replacement = await hosts.startSetupAgent(input, (id, _agent, _prompt, validate) => {
    validate(true);
    dispatch(id);
    return Promise.resolve();
  });
  scanAgents.resolve(undefined);
  await finished.promise;
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(replacement);
  expect(hosts.setupAgentId("worker")).toBe(replacement);
});

test("a replacement registration can start setup before the removed host's tile exits", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const input = {
    action: "setup-agent" as const,
    ...setupTarget(),
    agent: "codex",
    repositories: ["/local/repo"],
  };
  const launch = () => Promise.resolve();
  const id = await hosts.startSetupAgent(input, launch);
  await hosts.action({ action: "remove", host: "worker" });
  await hosts.action({ action: "add", host: "worker", codeFolder: facts.codeFolder });
  expect(hosts.setupAgentId("worker")).toBeUndefined();
  expect(hosts.state().hosts[0]?.setupAgent).toBeUndefined();
  mock.execute.mockClear();
  checkSetupSsh.mockClear();
  await expect(hosts.startSetupAgent(input, launch)).rejects.toMatchObject({
    reason: "host-changed",
  });
  expect(mock.execute).not.toHaveBeenCalled();
  expect(checkSetupSsh).not.toHaveBeenCalled();
  const replacement = await hosts.startSetupAgent({ ...input, ...setupTarget() }, launch);
  expect(replacement).not.toBe(id);
  run.mockClear();
  await hosts.setupAgentExited(id, true);
  expect(run).not.toHaveBeenCalled();
  expect(hosts.state().hosts[0]?.setupAgent?.id).toBe(replacement);
  await hosts.setupAgentExited(replacement, true);
  expect(run).toHaveBeenCalledWith("worker", expect.objectContaining({ agentDetails: true }));
});

test("setup refuses the original destination after a code folder changes away and back", async () => {
  const root = await mkdtemp(join(tmpdir(), "host-setup-destination-"));
  const persisted = await SettingsStore.open(root);
  const owner = new Hosts(
    persisted,
    () => repositories,
    "0.1.0",
    run,
    undefined,
    undefined,
    checkSetupSsh,
  );
  try {
    const host = "worker";
    const { codeFolder } = facts;
    await persisted.update({ agents: ENABLED_AGENTS, registeredHosts: [{ host, codeFolder }] });
    const row = () => owner.state().hosts.find((entry) => entry.host === host);
    const registrationId = row()?.registrationId;
    if (!registrationId) throw new Error("Missing fixture destination");
    await owner.action({ action: "rename", host, nickname: "Worker" });
    expect(row()?.registrationId).toBe(registrationId);
    const otherFolder = "/home/worker/other";
    run.mockResolvedValue({ ok: true, facts: { ...facts, codeFolder: otherFolder } });
    await owner.action({ action: "change-folder", host, codeFolder: otherFolder });
    run.mockResolvedValue({ ok: true, facts });
    await owner.action({ action: "change-folder", host, codeFolder });
    expect(row()?.codeFolder).toBe(codeFolder);
    const launch = vi.fn<Parameters<Hosts["startSetupAgent"]>[1]>().mockResolvedValue(undefined);
    await expect(
      owner.startSetupAgent(
        {
          action: "setup-agent",
          host,
          codeFolder,
          registrationId,
          agent: "codex",
          repositories: ["/local/repo"],
        },
        launch,
      ),
    ).rejects.toMatchObject({ reason: "host-changed" });
    expect(checkSetupSsh).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  } finally {
    owner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("setup exit checks the code folder committed by an in-flight change", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const id = await hosts.startSetupAgent(
    { action: "setup-agent", ...setupTarget(), agent: "codex", repositories: ["/local/repo"] },
    () => Promise.resolve(),
  );
  const codeFolder = "/home/worker/new-folder";
  const started = Promise.withResolvers<undefined>();
  const changeResult = Promise.withResolvers<HostResult>();
  run.mockImplementationOnce(() => {
    started.resolve(undefined);
    return changeResult.promise;
  });
  const change = hosts.action({ action: "change-folder", host: "worker", codeFolder });
  await started.promise;
  const exiting = hosts.setupAgentExited(id, true);
  const result = { ok: true, facts: { ...facts, codeFolder } } as const;
  run.mockResolvedValue(result);
  changeResult.resolve(result);
  await Promise.all([change, exiting]);
  expect(run).toHaveBeenCalledWith(
    "worker",
    expect.objectContaining({ operation: "inspect", agentDetails: true, codeFolder }),
  );
  expect(settings.registeredHosts[0]?.observation?.preflight.result).toMatchObject({
    ok: true,
    facts: { codeFolder },
  });
});
const forgeEndpoint = { host: "forge.test", protocol: "ssh", port: null } as const;
test("Hosts projects current registered origin endpoints without probing a host", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  repositories = [
    { path: "/local/ssh", name: "ssh" },
    { path: "/local/https", name: "https" },
    { path: "/local/invalid", name: "invalid" },
    { path: "/local/port", name: "port" },
    { path: "/local/ip", name: "ip" },
    { path: "/local/absolute-dns", name: "absolute-dns" },
  ];
  mock.execute
    .mockResolvedValueOnce({ stdout: "ssh://git@GitLab.com:2222/team/repo.git\n" })
    .mockResolvedValueOnce({ stdout: "https://GitHub.com/team/repo.git\n" })
    .mockResolvedValueOnce({ stdout: "https://token@forge.test/team/repo.git\n" })
    .mockResolvedValueOnce({ stdout: "https://forge.test:99999/team/repo.git\n" })
    .mockResolvedValueOnce({ stdout: "git@192.0.2.42:team/repo.git\n" })
    .mockResolvedValueOnce({ stdout: "ssh://git@forge.test.:2222/team/repo.git\n" });
  await Promise.all([hosts.prepareView(), hosts.prepareView()]);
  expect(mock.execute).toHaveBeenCalledTimes(repositories.length);
  const endpoints = [
    { repository: "/local/ssh", host: "gitlab.com", protocol: "ssh", port: 2222 },
    { repository: "/local/https", host: "github.com", protocol: "https", port: 443 },
    { repository: "/local/port", host: "forge.test", protocol: "https", port: 99999 },
    { repository: "/local/ip", host: "192.0.2.42", protocol: "ssh", port: null },
    { repository: "/local/absolute-dns", host: "forge.test.", protocol: "ssh", port: 2222 },
  ];
  expect(hosts.state().gitOrigins).toEqual(endpoints);
  repositories = repositories.slice(1);
  expect(hosts.state().gitOrigins).toEqual(endpoints.slice(1));
  expect(run).not.toHaveBeenCalled();
});

test("test does not authorize, add records enrollment, refresh replaces stale facts, removal never kills", async () => {
  const { viewRevision, ...state } = await hosts.action({ action: "list" });
  expect(typeof viewRevision).toBe("number");
  expect(state).toEqual({ hosts: [], locations: [] });
  expect(
    (await hosts.action({ action: "test", host: "worker", codeFolder: "~/code" })).hosts,
  ).toEqual([]);
  expect(store.update).not.toHaveBeenCalled();
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(settings.registeredHosts).toEqual([{ host: "worker", codeFolder: facts.codeFolder }]);
  expect(run).toHaveBeenCalledWith(
    "worker",
    expect.objectContaining({
      operation: "inspect",
      agents: run.mock.calls[0]?.[1].agents,
    }),
  );
  await expect(
    hosts.action({ action: "add", host: "worker", codeFolder: "~/code" }),
  ).rejects.toThrow();
  run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
  expect((await hosts.action({ action: "refresh", host: "worker" })).hosts[0]?.result).toEqual({
    ok: false,
    reason: "unreachable",
  });
  const calls = run.mock.calls.length;
  await hosts.action({ action: "remove", host: "worker" });
  expect(settings.registeredHosts).toEqual([]);
  expect(run.mock.calls.length).toBe(calls);
  await expect(hosts.action({ action: "refresh", host: "worker" })).rejects.toThrow(
    "not registered",
  );
});
test("untrusted selectors, failed connections, malformed remote facts and write failures never grant authority", async () => {
  await expect(
    hosts.action({ action: "add", host: "-oCommand", codeFolder: "~/code" }),
  ).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  run.mockRejectedValueOnce(new Error("raw host secret"));
  expect(
    (await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" })).result,
  ).toEqual({ ok: false, reason: "unreachable" });
  expect(settings.registeredHosts).toEqual([{ host: "worker", codeFolder: "~/code" }]);
  await hosts.action({ action: "remove", host: "worker" });
  run.mockResolvedValueOnce({ ok: true, facts: { ...facts, cores: -1 } });
  expect(
    (await hosts.action({ action: "test", host: "worker", codeFolder: "~/code" })).result,
  ).toEqual({ ok: false, reason: "invalid-reply" });
  store.update.mockRejectedValueOnce(new Error("write failed"));
  await expect(
    hosts.action({ action: "add", host: "worker", codeFolder: "~/code" }),
  ).rejects.toThrow();
  expect(settings.registeredHosts).toEqual([]);
  settings = {
    ...settings,
    registeredHosts: Array.from({ length: 32 }, (_, n) => ({
      host: `host${String(n)}`,
      codeFolder: "/code",
    })),
  };
  await expect(
    hosts.action({ action: "add", host: "extra", codeFolder: "~/code" }),
  ).rejects.toThrow("limit");
});
test("repository locations and clone use only registered repositories' own origin and approved host folders", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  run.mockResolvedValue({
    ok: true,
    facts,
    checkout: { path: "/home/worker/code/repo", state: "absent" },
  });
  expect((await hosts.action({ action: "locations" })).locations).toHaveLength(1);
  expect(mock.execute).toHaveBeenCalledWith(
    "git",
    ["--no-optional-locks", "config", "--local", "--get", "remote.origin.url"],
    expect.objectContaining({ cwd: "/local/repo", shell: false, timeout: 5000 }),
  );
  expect(run).toHaveBeenLastCalledWith(
    "worker",
    expect.objectContaining({
      operation: "repository",
      codeFolder: facts.codeFolder,
      origin: "git@forge.test:me/repo.git",
    }),
  );
  run.mockResolvedValueOnce({ ok: false, reason: "clone-failed" });
  expect(
    (await hosts.action({ action: "clone", host: "worker", repository: "/local/repo" })).locations,
  ).toEqual([
    { repository: "/local/repo", host: "worker", result: { ok: false, reason: "clone-failed" } },
  ]);
  await expect(
    hosts.action({ action: "clone", host: "worker", repository: "/foreign" }),
  ).rejects.toThrow("not registered");
  for (const origin of ["https://user:secret@host/repo", "/local/path"]) {
    mock.execute.mockResolvedValueOnce({ stdout: origin });
    expect((await hosts.action({ action: "locations" })).locations[0]?.result).toEqual({
      ok: false,
      reason: "origin-unavailable",
    });
  }
  mock.execute.mockRejectedValueOnce(new Error("raw secret"));
  expect(
    (await hosts.action({ action: "clone", host: "worker", repository: "/local/repo" }))
      .locations[0]?.result,
  ).toEqual({ ok: false, reason: "origin-unavailable" });
  repositories = [];
  expect(hosts.state().locations).toEqual([]);
  await hosts.action({ action: "remove", host: "worker" });
  expect(hosts.state().locations).toEqual([]);
});
test("windows share the same serialized registration owner and production transport", async () => {
  const shared = hostsForStore(store, () => repositories, "0.1.0");
  expect(hostsForStore(store, () => repositories, "0.1.0")).toBe(shared);
  mock.remote.mockResolvedValue({ ok: true, facts });
  await shared.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(mock.remote).toHaveBeenCalledWith(
    { host: "worker" },
    "0.1.0",
    expect.objectContaining({ type: "manage" }),
    expect.any(AbortSignal),
  );
  expect(new Hosts(store, () => repositories, "0.1.0").state().hosts).toHaveLength(1);
});

test("listing saved hosts performs no remote reads and refresh rejects foreign paths", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  await hosts.action({ action: "list" });
  await hosts.action({ action: "list" });
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValueOnce({ ok: true, facts: { ...facts, codeFolder: "/foreign" } });
  expect((await hosts.action({ action: "refresh", host: "worker" })).hosts[0]?.result).toEqual({
    ok: false,
    reason: "invalid-reply",
  });
  expect((await hosts.action({ action: "locations" })).locations[0]?.result).toEqual({
    ok: false,
    reason: "checkout-refused",
  });
});

test("one shared host owner registers quit cancellation once", async () => {
  const isolated = { ...store };
  const quit = vi.fn<(dispose: () => void) => void>();
  const service = hostsForStore(isolated, () => repositories, "0.1.0", quit);
  expect(hostsForStore(isolated, () => repositories, "0.1.0", quit)).toBe(service);
  expect(quit).toHaveBeenCalledOnce();
  mock.remote.mockResolvedValue({ ok: false, reason: "unreachable" });
  await service.action({ action: "test", host: "worker", codeFolder: "~/foom" });
  quit.mock.calls[0]?.[0]();
  const signal: unknown = mock.remote.mock.calls.at(-1)?.[3];
  expect(signal instanceof AbortSignal && signal.aborted).toBe(true);
});

test("host inventory is projected onto Foom-selected enabled manifests, with missing replies unable to check", async () => {
  settings = {
    ...settings,
    agents: { claude: true, codex: true, agy: false, copilot: false, opencode: false, pi: false },
  };
  run.mockResolvedValueOnce({
    ok: true,
    facts: {
      ...facts,
      agents: [
        { id: "claude", state: "ready" },
        { id: "host-invented", state: "ready" },
      ],
    },
  });
  const state = await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(state.result).toMatchObject({
    ok: true,
    facts: {
      agents: [
        { id: "claude", state: "ready" },
        { id: "codex", state: "unable" },
      ],
    },
  });
  expect(JSON.stringify(state)).not.toContain("host-invented");
  expect(JSON.stringify(run.mock.calls[0]?.[1].agents)).not.toContain("agy");
});

test("fleet inventory uses registered hosts, shares in-flight probes, and refuses cached missing agents before preparation", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  const pending = Promise.withResolvers<HostResult>();
  run.mockReturnValueOnce(pending.promise);
  const first = hosts.requireAgent("worker", "codex");
  const second = hosts.inventory("worker");
  pending.resolve({ ok: true, facts: { ...facts, agents: [{ id: "codex", state: "missing" }] } });
  await expect(first).rejects.toMatchObject({ reason: "remote_agent_unavailable" });
  await second;
  await expect(hosts.requireAgent("worker", "codex")).rejects.toMatchObject({
    reason: "remote_agent_unavailable",
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(await hosts.fleet()).toHaveLength(1);
  await expect(hosts.requireAgent("unregistered", "claude")).rejects.toMatchObject({
    code: "not_found",
  });
  expect(run).toHaveBeenCalledTimes(1);
  settings = { ...settings, agents: { ...settings.agents, claude: false } };
  await expect(hosts.requireAgent("worker", "claude")).rejects.toMatchObject({
    reason: "agent_disabled",
  });
});

test.each([true, false])(
  "late background inventory cannot replace a newer explicit host check (%s)",
  async (ok) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
      repositories = [];
      const older = Promise.withResolvers<HostResult>();
      const latest: HostResult = ok
        ? { ok: true, facts: { ...facts, agents: [{ id: "claude", state: "missing" }] } }
        : { ok: false, reason: "unreachable" };
      run.mockReturnValueOnce(older.promise).mockResolvedValue(latest);
      const pending = hosts.inventory("worker");
      await vi.waitFor(() => {
        expect(run).toHaveBeenCalledTimes(1);
      });
      now.mockReturnValue(2000);
      await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
      const checked = (await hosts.fleet(false))[0]?.result;
      expect(checked).toMatchObject({ ok });
      if (checked?.ok)
        expect(checked.facts.agents).toContainEqual(
          expect.objectContaining({ id: "claude", state: "missing" }),
        );
      now.mockReturnValue(70_000);
      older.resolve({ ok: true, facts: { ...facts, agents: [{ id: "claude", state: "ready" }] } });
      await expect(pending).resolves.toEqual(checked);
      await expect(hosts.requireAgent("worker", "claude")).rejects.toMatchObject({
        reason: ok ? "remote_agent_unavailable" : "remote_host_unreachable",
      });
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  },
);

test("stale, missing, failed and changed-enabled inventories are probed rather than guessed", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    run.mockResolvedValue({
      ok: true,
      facts: { ...facts, agents: [{ id: "codex", state: "ready" }] },
    });
    await hosts.requireAgent("worker", "codex");
    await hosts.requireAgent("worker", "codex");
    expect(run).toHaveBeenCalledTimes(1);
    now.mockReturnValue(61000);
    run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
    await expect(hosts.requireAgent("worker", "codex")).rejects.toMatchObject({
      reason: "remote_host_unreachable",
    });
    await hosts.requireAgent("worker", "codex");
    expect(run).toHaveBeenCalledTimes(3);
    settings = { ...settings, agents: { ...settings.agents, agy: false } };
    await hosts.inventory("worker");
    expect(run).toHaveBeenCalledTimes(4);
    now.mockReturnValue(0);
    await hosts.inventory("worker");
    expect(run).toHaveBeenCalledTimes(5);
  } finally {
    now.mockRestore();
  }
});

test("registration revocation or a manifest-selection change during inventory cannot authorize launch", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  run.mockImplementationOnce(() => {
    settings = { ...settings, agents: { ...settings.agents, codex: false } };
    return Promise.resolve({ ok: true, facts });
  });
  expect((await hosts.inventory("worker")).ok).toBe(true);
  expect(run).toHaveBeenCalledTimes(2);
  settings = { ...settings, agents: { ...settings.agents, codex: true } };
  run.mockImplementationOnce(() => {
    settings = { ...settings, registeredHosts: [] };
    return Promise.resolve({ ok: true, facts });
  });
  await expect(hosts.inventory("worker")).rejects.toMatchObject({ code: "not_found" });
});

test("remote worktree commands reuse existing checkouts and use the registered origin and approved folder", async () => {
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  const origin = "git@forge.test:me/repo.git";
  const { createHash } = await import("node:crypto");
  const directory = `repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
  const tree = {
    path: `${facts.codeFolder}/.foom-worktree-fixture`,
    branch: "feature",
    identity: "a".repeat(64),
    changes: "",
  };
  run
    .mockResolvedValueOnce({
      ok: true,
      facts,
      checkout: { path: `${facts.codeFolder}/${directory}`, state: "clean" },
    })
    .mockResolvedValueOnce({ ok: true, facts, worktree: tree });
  expect(
    await hosts.worktree("worker", "/local/repo", {
      operation: "create-worktree",
      branch: "feature",
    }),
  ).toEqual({ repository: `${facts.codeFolder}/${directory}`, ...tree, sourceOrigin: origin });
  expect(run.mock.calls.map((call) => call[1].operation)).toEqual([
    "repository",
    "create-worktree",
  ]);
  expect(run.mock.calls[1]?.[1]).toMatchObject({
    origin,
    directory,
    codeFolder: facts.codeFolder,
    branch: "feature",
  });
  await expect(
    hosts.worktree("worker", "/foreign", { operation: "create-worktree", branch: "feature" }),
  ).rejects.toMatchObject({ code: "not_found" });
  run.mockResolvedValueOnce({
    ok: true,
    facts,
    checkout: { path: `${facts.codeFolder}/${directory}`, state: "absent" },
  });
  await expect(
    hosts.worktree("worker", "/local/repo", { operation: "create-worktree", branch: "feature" }),
  ).rejects.toMatchObject({ reason: "remote_worktree_unavailable" });
  for (const result of [
    { ok: false, reason: "checkout-refused" } as const,
    { ok: true, facts } as const,
    { ok: true, facts, worktree: { ...tree, branch: "unexpected" } } as const,
    { ok: true, facts, worktree: { ...tree, path: "/outside" } } as const,
    { ok: true, facts, worktree: { ...tree, path: `${tree.path}/child` } } as const,
  ]) {
    run
      .mockResolvedValueOnce({
        ok: true,
        facts,
        checkout: { path: `${facts.codeFolder}/${directory}`, state: "clean" },
      })
      .mockResolvedValueOnce(result);
    await expect(
      hosts.worktree("worker", "/local/repo", { operation: "create-worktree", branch: "feature" }),
    ).rejects.toBeInstanceOf(UncertainEffect);
  }
  run.mockResolvedValueOnce({ ok: true, facts, worktree: tree });
  await expect(
    hosts.worktree("worker", "/local/repo", {
      operation: "inspect-worktree",
      path: tree.path,
      identity: "b".repeat(64),
    }),
  ).rejects.toMatchObject({ reason: "remote_worktree_unavailable" });
});

test.each(["inspect-worktree", "snapshot-worktree", "remove-worktree"] as const)(
  "%s validates the canonical checkout in one management connection",
  async (operation) => {
    settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
    hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
    const origin = "git@forge.test:me/repo.git";
    const { createHash } = await import("node:crypto");
    const directory = `repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
    const snapshot = { head: "a".repeat(40), digest: "b".repeat(64) };
    const tree = {
      path: `${facts.codeFolder}/.foom-worktree-fixture`,
      branch: "feature",
      identity: "a".repeat(64),
      changes: "",
      head: snapshot.head,
      origin,
      ...(operation === "snapshot-worktree" ? { snapshot } : {}),
    };
    run.mockResolvedValueOnce({ ok: true, facts, worktree: tree });
    await expect(
      hosts.worktree("worker", "/local/repo", {
        operation,
        path: tree.path,
        identity: tree.identity,
        ...(operation === "remove-worktree" ? { changes: "" } : {}),
      }),
    ).resolves.toMatchObject({
      repository: `${facts.codeFolder}/${directory}`,
      ...tree,
      sourceOrigin: origin,
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "worker",
      expect.objectContaining({
        operation,
        directory,
        origin,
        codeFolder: facts.codeFolder,
        profile: "a".repeat(32),
        path: tree.path,
        identity: tree.identity,
      }),
    );
  },
);

test("profile inventories project only counts to Settings and End confirms exact session incarnations", async () => {
  const profile = "a".repeat(32);
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  hosts = new Hosts(store, () => repositories, "0.1.0", run, profile);
  const snapshot: RemoteInventoryResult = {
    type: "inventory-result",
    own: [{ id: "mine" }],
    foreign: [{ id: "foreign", generation: "b".repeat(32) }],
  };
  mock.inventory.mockResolvedValue(snapshot);
  expect(await hosts.sessions()).toEqual([{ host: "worker", session: { id: "mine" } }]);
  expect(hosts.state().hosts[0]).toMatchObject({ foreignSessions: 1 });
  expect(hosts.state(undefined, true).hosts[0]?.foreignSessions).toBeUndefined();
  expect(hosts.state(undefined, true, true).hosts[0]).toMatchObject({ foreignSessions: 1 });
  await hosts.action({ action: "refresh", host: "worker" });
  expect(hosts.state().hosts[0]?.result).toMatchObject({ ok: true, facts: { sessions: 2 } });
  mock.inventory.mockResolvedValueOnce({
    ...snapshot,
    foreign: [{ id: "foreign", generation: "b".repeat(32), count: 3 }],
  });
  await hosts.sessions();
  expect(hosts.state().hosts[0]).toMatchObject({
    foreignSessions: 3,
    result: { facts: { sessions: 4 } },
  });
  expect(JSON.stringify(hosts.state())).not.toContain('foreign"');
  const decline = vi.fn().mockResolvedValue(false);
  await hosts.action({ action: "end", host: "worker" }, decline);
  expect(decline).toHaveBeenCalledWith(
    expect.objectContaining({ title: "End remote sessions?", accept: "End sessions" }),
  );
  expect(mock.inventory.mock.calls.filter((call) => call[2].type === "end-sessions")).toHaveLength(
    0,
  );
  const confirm = vi.fn().mockResolvedValue(true);
  mock.inventory
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce({ type: "inventory-result", own: [{ id: "mine" }], foreign: [] });
  await hosts.action({ action: "end", host: "worker" }, confirm);
  expect(mock.inventory).toHaveBeenLastCalledWith(
    { host: "worker" },
    "0.1.0",
    { type: "end-sessions", profile, ids: snapshot.foreign },
    expect.any(AbortSignal),
  );
  expect(hosts.state().hosts[0]).toMatchObject({ foreignSessions: 0 });
  expect(hosts.state(undefined, true, true).hosts[0]).toMatchObject({ foreignSessions: 0 });
  mock.inventory.mockResolvedValueOnce({ type: "inventory-result", own: [], foreign: [] });
  confirm.mockClear();
  await hosts.action({ action: "end", host: "worker" }, confirm);
  expect(confirm).not.toHaveBeenCalled();
  mock.inventory.mockRejectedValue(new Error("private network detail"));
  expect(await hosts.sessions()).toEqual([]);
  const inventoryCalls = mock.inventory.mock.calls.length;
  run.mockResolvedValueOnce({ ok: false, reason: "facts-unavailable" });
  const unavailable = await hosts.action({ action: "refresh", host: "worker" });
  expect(unavailable.hosts[0]?.factsRefreshFailure).toBe("facts-unavailable");
  expect(mock.inventory.mock.calls).toHaveLength(inventoryCalls + 1);
  expect(run.mock.lastCall?.[1].operation).toBe("list-worktrees");
  run.mockResolvedValueOnce({ ok: false, reason: "host-key-changed" });
  const changed = await hosts.action({ action: "refresh", host: "worker" });
  expect(changed.hosts[0]?.factsRefreshFailure).toBe("host-key-changed");
  expect(mock.inventory.mock.calls).toHaveLength(inventoryCalls + 1);
  await expect(hosts.action({ action: "refresh", host: "worker" })).rejects.toThrow();
  expect(hosts.state().hosts[0]?.factsRefreshFailure).toBeUndefined();
});

test("refresh updates both inventories when scoped facts require a daemon update", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const profile = "a".repeat(32);
  hosts = new Hosts(store, () => [], "0.1.0", run, profile);
  run.mockImplementation((_host, request) =>
    Promise.resolve(
      request.operation === "list-worktrees"
        ? { ok: true, facts, inventory: { own: [], other: 4 } }
        : { ok: false, reason: "facts-unavailable" },
    ),
  );
  mock.inventory
    .mockResolvedValueOnce({ type: "inventory-result", own: [], foreign: [] })
    .mockResolvedValueOnce({
      type: "inventory-result",
      own: [],
      foreign: [{ id: "foreign", generation: "b".repeat(32), count: 3 }],
    });
  await hosts.sessions();
  expect(hosts.state().hosts[0]?.foreignSessions).toBe(0);

  const refreshed = await hosts.action({ action: "refresh", host: "worker" });
  expect(refreshed.hosts[0]).toMatchObject({
    factsRefreshFailure: "facts-unavailable",
    foreignSessions: 3,
    foreignWorktrees: 4,
  });
  expect(run.mock.calls.map(([, request]) => request.operation)).toEqual([
    "inspect",
    "list-worktrees",
  ]);
});

test.each(["preflight", "reload"] as const)(
  "a failed %s write publishes the actual SSH result and retains the saved observation",
  async (action) => {
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    const check = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
    await hosts.action(check);
    const saved = settings.registeredHosts[0]?.observation;
    expect(saved?.preflight.ssh.state).toBe("pass");
    run.mockResolvedValueOnce({
      ok: false,
      reason: "host-key-changed",
      connection: {
        ssh: { state: "fail", reason: "host-key-changed" },
        platform: { state: "not-checked" },
        artifact: { state: "not-checked" },
      },
    });
    store.update.mockRejectedValueOnce(new Error("fixture settings write failure"));

    const checked = await hosts.action(
      action === "preflight"
        ? check
        : {
            action: "reload",
            host: "worker",
            target: { kind: "ssh" },
          },
    );
    if (action === "preflight") expect(checked.preflightSaveFailed).toBe(true);
    expect(checked.preflight?.ssh).toEqual({ state: "fail", reason: "host-key-changed" });
    expect(checked.preflight?.sshRevision).toBeGreaterThan(saved?.preflight.sshRevision ?? 0);
    expect(checked.hosts[0]?.observation).toEqual(saved);
    expect(settings.registeredHosts[0]?.observation).toEqual(saved);
    expect(hosts.state(undefined, true, true).hosts[0]).toMatchObject({
      observation: saved,
      checklist: { preflight: checked.preflight, saveFailed: true },
    });
    expect(checked.hosts[0]?.rowFailures).toBeUndefined();
    const refreshed = await hosts.action({ action: "refresh", host: "worker" });
    expect(refreshed.hosts[0]?.checklist).toEqual(checked.hosts[0]?.checklist);

    const recovered = await hosts.action({
      action: "reload",
      host: "worker",
      target: { kind: "ssh" },
    });
    expect(recovered.preflight?.ssh).toEqual({ state: "pass" });
    expect(recovered.preflight?.sshRevision).toBeGreaterThan(checked.preflight?.sshRevision ?? 0);
    expect(recovered.hosts[0]?.observation?.preflight.sshRevision).toBe(
      recovered.preflight?.sshRevision,
    );
    expect(recovered.hosts[0]?.observation?.checkedAt).toBe(saved?.checkedAt);
    expect(recovered.hosts[0]?.checklist?.saveFailed).toBeUndefined();
  },
);

test("list drops an older SSH retry while a newer changed key is being saved", async () => {
  repositories = [];
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const check = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
  await hosts.action(check);
  store.update.mockRejectedValueOnce(new Error("fixture SSH row write failed"));
  const trusted = await hosts.action({ action: "reload", host: "worker", target: { kind: "ssh" } });
  expect(trusted.hosts[0]?.checklist?.saveFailed).toBe(true);

  const failed: HostResult = {
    ok: false,
    reason: "host-key-changed",
    connection: {
      ssh: { state: "fail", reason: "host-key-changed" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
    },
  };
  run.mockResolvedValueOnce(failed);
  const writing = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  store.update.mockImplementationOnce(async (patch) => {
    writing.resolve(undefined);
    await release.promise;
    settings = { ...settings, ...patch };
    return settings;
  });
  const checking = hosts.action(check);
  await writing.promise;
  const listing = hosts.action({ action: "list" });
  const waiting = Symbol("waiting on the older retry");
  const listed = await Promise.race([
    listing,
    new Promise<typeof waiting>((resolve) => setImmediate(resolve, waiting)),
  ]);
  release.resolve(undefined);
  const checked = await checking;
  await listing;
  if (typeof listed === "symbol") throw new Error("List waited for the obsolete SSH write");
  expect(listed.hosts[0]?.checklist?.preflight.ssh).toEqual(failed.connection?.ssh);
  expect(listed.hosts[0]?.rowFailures).toBeUndefined();
  const reopened = new Hosts(store, () => [], "0.1.0", run);
  expect((await reopened.action({ action: "list" })).hosts[0]?.observation?.preflight).toEqual(
    checked.preflight,
  );
});

test("an SSH retry already in the profile write queue cannot save after a newer observation", async () => {
  repositories = [];
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const check = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
  await hosts.action(check);
  store.update.mockRejectedValueOnce(new Error("fixture SSH row write failed"));
  const old = await hosts.action({ action: "reload", host: "worker", target: { kind: "ssh" } });
  expect(old.hosts[0]?.checklist?.saveFailed).toBe(true);
  store.update.mockClear();

  const writing = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  store.update.mockImplementationOnce(async (patch) => {
    writing.resolve(undefined);
    await release.promise;
    settings = { ...settings, ...patch };
    return settings;
  });
  const renaming = hosts.action({ action: "rename", host: "worker", nickname: "Build host" });
  await writing.promise;
  const listing = hosts.action({ action: "list" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  run.mockResolvedValueOnce({
    ok: false,
    reason: "host-key-changed",
    connection: {
      ssh: { state: "fail", reason: "host-key-changed" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
    },
  });
  const checking = hosts.action(check);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const newest = hosts.state().hosts[0]?.checklist?.preflight;
  release.resolve(undefined);
  await Promise.all([renaming, listing, checking]);

  expect(newest?.ssh).toEqual({ state: "fail", reason: "host-key-changed" });
  expect(
    store.update.mock.calls.some(
      ([patch]) =>
        patch.registeredHosts?.[0]?.observation?.preflight.sshRevision ===
        old.preflight?.sshRevision,
    ),
  ).toBe(false);
  const reopened = new Hosts(store, () => [], "0.1.0", run);
  expect(reopened.state(undefined, true).hosts[0]?.observation?.preflight).toEqual(newest);
});

test("a folder reload saves the first checklist at the same SSH revision", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  store.update.mockRejectedValueOnce(new Error("fixture first checklist write failed"));
  const check = await hosts.action({
    action: "preflight",
    host: "worker",
    codeFolder: facts.codeFolder,
  });
  run.mockResolvedValueOnce({ ok: false, reason: "folder-missing" });
  const scoped = await hosts.action({
    action: "reload",
    host: "worker",
    target: { kind: "folder" },
  });
  expect(scoped.preflight?.result).toMatchObject({
    ok: true,
    facts: { folder: { state: "fail", reason: "folder-missing" } },
  });
  expect(scoped.preflight?.sshRevision).toBe(check.preflight?.sshRevision);
  expect(scoped.hosts[0]?.observation?.preflight).toEqual(scoped.preflight);
  expect(hosts.state(undefined, true).hosts[0]?.checklist).toBeUndefined();
});

test("a staged trusted retry cannot replace the saved changed key when the newest save fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "host-ssh-commit-"));
  const persisted = await SettingsStore.open(root);
  const owner = new Hosts(persisted, () => [], "0.1.0", run);
  const check = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
  const reload = { action: "reload", host: "worker", target: { kind: "ssh" } } as const;
  const changed: HostResult = {
    ok: false,
    reason: "host-key-changed",
    connection: {
      ssh: { state: "fail", reason: "host-key-changed" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
    },
  };
  const release = Promise.withResolvers<undefined>();
  try {
    await persisted.update({ registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] });
    run.mockResolvedValueOnce(changed);
    const before = await owner.action(check);
    const save = persisted.update.bind(persisted);
    const entered = Promise.withResolvers<undefined>();
    vi.spyOn(persisted, "update")
      .mockRejectedValueOnce(new Error("trusted row write failed"))
      .mockImplementationOnce(async (patch, canCommit) => {
        entered.resolve(undefined);
        await release.promise;
        return save(patch, canCommit);
      })
      .mockRejectedValueOnce(new Error("new changed-key write failed"));
    await owner.action(reload);
    const retrying = owner.action({ action: "list" });
    await entered.promise;
    run.mockResolvedValueOnce(changed);
    const checking = owner.action(check);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(owner.state().hosts[0]?.checklist?.preflight.ssh).toEqual(changed.connection?.ssh);
    release.resolve(undefined);
    await retrying;
    expect((await checking).hosts[0]?.checklist?.saveFailed).toBe(true);
    const reopened = await SettingsStore.open(root);
    expect(reopened.get().registeredHosts?.[0]?.observation).toEqual(before.hosts[0]?.observation);
  } finally {
    release.resolve(undefined);
    owner.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("reopening Hosts reports repeated SSH row write failures without an SSH classification", async () => {
  repositories = [];
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  const before = settings.registeredHosts[0]?.observation;
  const reload = { action: "reload", host: "worker", target: { kind: "ssh" } } as const;
  run.mockResolvedValue({ ok: false, reason: "invalid-reply" });
  store.update.mockRejectedValueOnce(new Error("row write failed"));
  await expect(hosts.action(reload)).rejects.toThrow("Unable to save host row");
  store.update.mockRejectedValueOnce(new Error("recheck write failed"));
  const listed = await hosts.action({ action: "list" });
  expect(listed.hosts[0]?.observation).toEqual(before);
  expect(listed.hosts[0]?.rowFailures).toEqual([{ target: reload.target, reason: "save-failed" }]);
});

test("an SSH-only reload without a durable checklist keeps the save warning", async () => {
  repositories = [];
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const check = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
  store.update.mockRejectedValueOnce(new Error("first checklist write failed"));
  await hosts.action(check);
  store.update.mockClear();
  const reload = await hosts.action({ action: "reload", host: "worker", target: { kind: "ssh" } });
  expect(reload.hosts[0]?.checklist?.saveFailed).toBe(true);
  expect(reload.hosts[0]?.observation).toBeUndefined();
  expect(store.update).not.toHaveBeenCalled();
  const saved = await hosts.action(check);
  expect(saved.hosts[0]?.checklist?.saveFailed).toBeUndefined();
  expect(saved.hosts[0]?.observation?.preflight.sshRevision).toBe(saved.preflight?.sshRevision);
});

test("a full check held on repository work cannot replace a newer SSH observation", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const check = { action: "preflight", host: "worker", codeFolder: facts.codeFolder } as const;
  await hosts.action(check);
  store.update.mockRejectedValueOnce(new Error("fixture folder write failed"));
  await expect(
    hosts.action({ action: "reload", host: "worker", target: { kind: "folder" } }),
  ).rejects.toThrow("Unable to save host row");
  const folderStarted = Promise.withResolvers<undefined>();
  const folder = Promise.withResolvers<HostResult>();
  const originStarted = Promise.withResolvers<undefined>();
  const origin = Promise.withResolvers<HostResult>();
  run.mockImplementation((_host, request) => {
    if (request.operation === "inspect" && request.target?.kind === "folder") {
      folderStarted.resolve(undefined);
      return folder.promise;
    }
    if (request.operation === "origin") {
      originStarted.resolve(undefined);
      return origin.promise;
    }
    return Promise.resolve({ ok: true, facts });
  });
  const listing = hosts.action({ action: "list" });
  await folderStarted.promise;
  const checking = hosts.action(check);
  await originStarted.promise;
  const priorRow = hosts.state().hosts[0];
  const trusted = priorRow?.checklist?.preflight ?? priorRow?.observation?.preflight;
  folder.resolve({
    ok: false,
    reason: "host-key-changed",
    connection: {
      ssh: { state: "fail", reason: "host-key-changed" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
    },
  });
  const changed = await listing;
  origin.resolve({ ok: true, facts });
  const checked = await checking;
  const newest = changed.hosts[0]?.observation?.preflight;
  expect(trusted?.ssh.state).toBe("pass");
  expect(newest?.sshRevision).toBeGreaterThan(trusted?.sshRevision ?? 0);
  expect(newest?.ssh).toEqual({ state: "fail", reason: "host-key-changed" });
  expect(checked.preflight?.sshRevision).toBe(newest?.sshRevision);
  expect(checked.preflight?.ssh).toEqual(newest?.ssh);
  expect(settings.registeredHosts[0]?.observation?.preflight).toEqual(newest);
});

test("recovery placements are profile-owned, registered, and bound to the hashed host/path checkout key", async () => {
  const { locationId } = await import("../../../../src/main/control/metadata");
  const host = "worker";
  const path = `${facts.codeFolder}/.foom-worktree-topic`;
  const key = `/foom-remote/${locationId(JSON.stringify([host, path]))}`;
  settings = { ...settings, registeredHosts: [{ host, codeFolder: facts.codeFolder }] };
  const session = {
    id: "mine",
    context: { repository: "/local/repo", worktree: key, branch: "topic", agent: "claude" },
    checkout: { repository: `${facts.codeFolder}/repo`, path, identity: "c".repeat(64) },
  };
  mock.inventory.mockResolvedValue({ type: "inventory-result", own: [session], foreign: [] });
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  await hosts.sessions();
  expect(hosts.placement(key)).toMatchObject({
    host,
    path,
    localRepository: "/local/repo",
    identity: "c".repeat(64),
  });
  expect(hosts.placement(key, "/local/repo")?.localRepository).toBe("/local/repo");
  expect(hosts.placement(key, "/local/other")).toBeUndefined();
  expect(hosts.placement("unknown")).toBeUndefined();
  repositories = [];
  expect(hosts.placement(key)).toBeUndefined();
  repositories = [{ path: "/local/repo", name: "repo" }];
  const withoutContext: RemoteSessionInfo = { id: session.id, checkout: session.checkout };
  const withoutCheckout: RemoteSessionInfo = { id: session.id, context: session.context };
  for (const changed of [
    withoutContext,
    withoutCheckout,
    { ...session, context: { ...session.context, worktree: "/forged" } },
    { ...session, checkout: { ...session.checkout, path: `${path}/nested` } },
  ]) {
    mock.inventory.mockResolvedValueOnce({ type: "inventory-result", own: [changed], foreign: [] });
    await hosts.sessions();
    expect(hosts.placement(key)).toBeUndefined();
  }
  await hosts.action({ action: "remove", host });
  expect(hosts.placement(key)).toBeUndefined();
  const untagged = new Hosts(store, () => repositories, "0.1.0", run);
  settings = { ...settings, registeredHosts: [{ host, codeFolder: facts.codeFolder }] };
  await expect(untagged.action({ action: "end", host })).rejects.toThrow("Profile unavailable");
});

test("saved locators survive expired daemon tombstones but never authorize a different folder, host or repository", async () => {
  const { locationId } = await import("../../../../src/main/control/metadata");
  const path = `${facts.codeFolder}/.foom-worktree-topic`;
  const key = `/foom-remote/${locationId(JSON.stringify(["worker", path]))}`;
  const value = {
    repository: `${facts.codeFolder}/repo`,
    path,
    branch: "topic",
    identity: "a".repeat(64),
  };
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  hosts.rememberPlacement("/local/repo", key, "worker", value);
  expect(hosts.placement(key)).toMatchObject({ host: "worker", path, identity: value.identity });
  expect(hosts.placement(key, "/local/repo")?.localRepository).toBe("/local/repo");
  expect(hosts.placement(key, "/local/other")).toBeUndefined();
  for (const badPath of ["/outside/.foom-worktree-topic", `${path}/nested`]) {
    const badKey = `/foom-remote/${locationId(JSON.stringify(["worker", badPath]))}`;
    hosts.rememberPlacement("/local/repo", badKey, "worker", { ...value, path: badPath });
    expect(hosts.placement(badKey)).toBeUndefined();
  }
  for (const [repository, worktree, host, location] of [
    ["/foreign", "/unknown", "worker", value],
    ["/local/repo", "/unknown", "missing", value],
    ["/local/repo", "/unknown", "worker", value],
    ["/local/repo", "/unknown", "worker", { ...value, path: `${path}/nested` }],
  ] as const) {
    hosts.rememberPlacement(repository, worktree, host, location);
    expect(hosts.placement(worktree)).toBeUndefined();
  }
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: "/different" }] };
  expect(hosts.placement(key)).toBeUndefined();
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  await hosts.action({ action: "remove", host: "worker" });
  expect(hosts.placement(key)).toBeUndefined();
});

test("forge inspection binds registered host, folder, checkout identity, branch, HEAD and unchanged local and remote origins", async () => {
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  const origin = "git@forge.test:me/repo.git";
  const { createHash } = await import("node:crypto");
  const repository = `${facts.codeFolder}/repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
  const binding = {
    host: "worker",
    codeFolder: facts.codeFolder,
    repository,
    path: `${facts.codeFolder}/.foom-worktree-fixture`,
    origin,
  };
  const tree = {
    repository: "/local/repo",
    path: "/opaque",
    branch: "feature",
    identity: "a".repeat(64),
    remoteCheckout: binding,
  };
  const worktree = {
    path: binding.path,
    branch: tree.branch,
    identity: tree.identity,
    head: "b".repeat(40),
    origin,
    changes: "",
  };
  settings = {
    ...settings,
    registeredHosts: [{ host: binding.host, codeFolder: facts.codeFolder }],
  };
  run.mockImplementation((_host, request) =>
    Promise.resolve(
      request.operation === "repository"
        ? { ok: true, facts, checkout: { path: repository, state: "clean" } }
        : { ok: true, facts, worktree },
    ),
  );
  expect(await hosts.inspectForge(tree)).toEqual({ remote: origin, head: worktree.head });
  expect(
    await hosts.inspectForge({
      repository: tree.repository,
      path: tree.path,
      branch: tree.branch,
      identity: tree.identity,
    }),
  ).toBeUndefined();
  for (const patch of [
    { branch: "changed" },
    { origin: "git@other.test:me/repo.git" },
    { head: "" },
  ]) {
    run.mockImplementation((_host, request) =>
      Promise.resolve(
        request.operation === "repository"
          ? { ok: true, facts, checkout: { path: repository, state: "clean" } }
          : { ok: true, facts, worktree: { ...worktree, ...patch } },
      ),
    );
    expect(await hosts.inspectForge(tree)).toBeUndefined();
  }
  mock.execute.mockResolvedValueOnce({ stdout: "git@other.test:me/repo.git" });
  expect(await hosts.inspectForge(tree)).toBeUndefined();
  expect(await hosts.inspectForge({ ...tree, identity: "c".repeat(64) })).toBeUndefined();
  settings = { ...settings, registeredHosts: [] };
  await expect(hosts.inspectForge(tree)).rejects.toMatchObject({ code: "not_found" });
});

test("unsupported remote providers refuse with a fixed listed reason before SSH inventory", async () => {
  settings.agents = { ...settings.agents, custom: true };
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  await expect(hosts.requireAgent("worker", "custom")).rejects.toMatchObject({
    reason: "remote_agent_unsupported",
  });
  expect(run).not.toHaveBeenCalled();
});

test("a config provider cannot appear ready from a remote installation probe", async () => {
  settings.agents = { ...settings.agents, custom: true };
  const base = agentProvider("claude");
  replaceConfigProviders([
    { ...base, id: "custom", origin: "config", model: { ...base.model, id: "custom" } },
  ]);
  try {
    run.mockResolvedValue({
      ok: true,
      facts: { ...facts, agents: [{ id: "custom", state: "ready" }] },
    });
    const result = await hosts.action({ action: "test", host: "worker", codeFolder: "~/code" });
    if (!result.result?.ok) throw new Error("No inventory");
    expect(result.result.facts.agents).toContainEqual({
      id: "custom",
      state: "unable",
      signIn: "unknown",
    });
  } finally {
    replaceConfigProviders([]);
  }
});

test("host copy resolves registrations and cached checkout paths without contacting a host", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(hosts.copyValue({ kind: "copy-host-alias", host: "worker" })).toBe("worker");
  expect(hosts.copyValue({ kind: "copy-host-code-folder", host: "worker" })).toBe(facts.codeFolder);
  expect(
    hosts.copyValue({ kind: "copy-checkout-path", host: null, repository: "/local/repo" }),
  ).toBe("/local/repo");
  expect(() =>
    hosts.copyValue({ kind: "copy-checkout-path", host: "worker", repository: "/local/repo" }),
  ).toThrow();
  const { createHash } = await import("node:crypto");
  const checkout = `${facts.codeFolder}/repository-${createHash("sha256").update("git@forge.test:me/repo.git").digest("hex").slice(0, 24)}`;
  run.mockResolvedValueOnce({ ok: true, facts, checkout: { path: checkout, state: "clean" } });
  await hosts.action({ action: "locations" });
  run.mockClear();
  expect(
    hosts.copyValue({ kind: "copy-checkout-path", host: "worker", repository: "/local/repo" }),
  ).toBe(checkout);
  expect(run).not.toHaveBeenCalled();
  for (const input of [
    null,
    {},
    { kind: "unknown", host: "worker" },
    { kind: "copy-host-alias", host: "unknown" },
    { kind: "copy-host-code-folder", host: "worker", value: "secret" },
    { kind: "copy-checkout-path", host: "worker", repository: "/unknown" },
    { kind: "copy-checkout-path", host: 1, repository: "/local/repo" },
    { kind: "copy-checkout-path", host: "unknown", repository: "/local/repo" },
  ])
    expect(() => hosts.copyValue(input)).toThrow();
  repositories = [];
  expect(() =>
    hosts.copyValue({ kind: "copy-checkout-path", host: "worker", repository: "/local/repo" }),
  ).toThrow();
  await hosts.action({ action: "remove", host: "worker" });
  for (const kind of ["copy-host-alias", "copy-host-code-folder"])
    expect(() => hosts.copyValue({ kind, host: "worker" })).toThrow();
});

test.each([
  "valid",
  "missing",
  "head",
  "remote-origin",
  "local-origin",
  "repository",
  "registration",
])("review snapshots bind host evidence and recheck local authorization: %s", async (mode) => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  const origin = "git@forge.test:me/repo.git";
  const snapshot = { head: "b".repeat(40), digest: "c".repeat(64) };
  const tree = {
    path: `${facts.codeFolder}/.foom-worktree-review`,
    branch: "feature",
    identity: "a".repeat(64),
    changes: "",
    head: mode === "head" ? "d".repeat(40) : snapshot.head,
    origin: mode === "remote-origin" ? "https://other.test/o/r" : origin,
    ...(mode === "missing" ? {} : { snapshot }),
  };
  run.mockImplementationOnce(() => {
    if (mode === "local-origin")
      mock.execute.mockResolvedValue({ stdout: "git@other.test:me/repo.git" });
    if (mode === "repository") repositories = [];
    if (mode === "registration") settings = { ...settings, registeredHosts: [] };
    return Promise.resolve({ ok: true, facts, worktree: tree });
  });
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  const result = hosts.worktree("worker", "/local/repo", {
    operation: "snapshot-worktree",
    path: tree.path,
    identity: tree.identity,
  });
  if (mode === "valid") await expect(result).resolves.toMatchObject({ snapshot });
  else await expect(result).rejects.toThrow();
});
test("tagged inventory survives a new hub owner, last-row absence and re-registration without adopting a foreign clone", async () => {
  const { createHash } = await import("node:crypto");
  const { locationId } = await import("../../../../src/main/control/metadata");
  const origin = "git@forge.test:me/repo.git";
  const directory = `repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
  const tree = {
    repository: `${facts.codeFolder}/${directory}`,
    path: `${facts.codeFolder}/.foom-worktree-orphan`,
    origin,
    branch: "unused",
    identity: "a".repeat(64),
  };
  const key = `/foom-remote/${locationId(JSON.stringify(["worker", tree.path]))}`;
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const profile = "a".repeat(32);
  const inventory = { ok: true, facts, inventory: { own: [tree], other: 3 } } as const;
  run.mockResolvedValue(inventory);
  const fresh = () => new Hosts(store, () => repositories, "0.1.0", run, profile);
  hosts = fresh();
  const recovered = await hosts.worktrees("/local/repo");
  expect(recovered).toMatchObject([
    { path: key, host: "worker", branch: "unused", managed: false },
  ]);
  expect(hosts.placement(key)).toMatchObject({
    ...tree,
    localRepository: "/local/repo",
    host: "worker",
  });
  repositories = [{ path: "/local/second", name: "second" }, ...repositories];
  await hosts.worktrees("/local/second");
  expect(hosts.placement(key)?.localRepository).toBe("/local/second");
  expect(hosts.placement(key, "/local/repo")?.localRepository).toBe("/local/repo");
  expect(hosts.placement(key, "/local/second")?.localRepository).toBe("/local/second");
  expect(hosts.placement(key, "/local/unknown")).toBeUndefined();
  repositories = repositories.filter((repo) => repo.path !== "/local/second");
  expect(hosts.state().hosts[0]).toMatchObject({ foreignWorktrees: 3 });
  expect(hosts.state(undefined, true).hosts[0]?.foreignWorktrees).toBeUndefined();
  expect(hosts.state(undefined, true, true).hosts[0]).toMatchObject({ foreignWorktrees: 3 });
  expect(JSON.stringify(hosts.state())).not.toContain(tree.path);
  expect(
    run.mock.calls.every(
      ([, request]) => request.operation === "list-worktrees" && request.profile === profile,
    ),
  ).toBe(true);
  hosts = fresh();
  expect(hosts.placement(key)).toBeUndefined();
  expect(await hosts.worktrees("/local/repo")).toEqual(recovered);
  await hosts.action({ action: "remove", host: "worker" });
  expect(hosts.placement(key)).toBeUndefined();
  expect(await hosts.worktrees("/local/repo")).toEqual([]);
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  expect(await fresh().worktrees("/local/repo")).toEqual(recovered);
  run.mockResolvedValue({
    ...inventory,
    inventory: {
      own: [
        { ...tree, repository: "/foreign/clone" },
        { ...tree, path: "/outside" },
      ],
      other: 3,
    },
  });
  expect(await fresh().worktrees("/local/repo")).toEqual([]);
  run.mockResolvedValue(inventory);
  mock.execute.mockResolvedValue({ stdout: "git@other.test:other/repo.git" });
  expect(await fresh().worktrees("/local/repo")).toEqual([]);
  mock.execute.mockResolvedValue({ stdout: origin });
  run.mockResolvedValue({ ...inventory, inventory: { own: [tree, tree], other: 3 } });
  expect(await fresh().worktrees("/local/repo")).toEqual([]);
  run.mockResolvedValue({ ok: false, reason: "unreachable" });
  hosts = fresh();
  expect(await hosts.worktrees("/local/repo")).toEqual([]);
  expect(hosts.state().hosts[0]?.foreignWorktrees).toBeUndefined();
});

test("a lost create reply reconciles tagged inventory without replaying creation or returning success", async () => {
  const { createHash } = await import("node:crypto");
  const origin = "git@forge.test:me/repo.git";
  const repository = `${facts.codeFolder}/repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
  const tree = {
    repository,
    origin,
    path: `${facts.codeFolder}/.foom-worktree-lost`,
    branch: "lost",
    identity: "a".repeat(64),
  };
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  run.mockImplementation((_host, request) => {
    if (request.operation === "repository")
      return Promise.resolve({ ok: true, facts, checkout: { path: repository, state: "clean" } });
    if (request.operation === "create-worktree")
      return Promise.resolve({ ok: false, reason: "unreachable" });
    if (request.operation === "list-worktrees")
      return Promise.resolve({ ok: true, facts, inventory: { own: [tree], other: 0 } });
    throw new Error("Unexpected operation");
  });
  await expect(
    hosts.worktree("worker", "/local/repo", { operation: "create-worktree", branch: "lost" }),
  ).rejects.toBeInstanceOf(UncertainEffect);
  expect(run.mock.calls.map(([, request]) => request.operation)).toEqual([
    "repository",
    "create-worktree",
    "list-worktrees",
  ]);
  expect(await hosts.worktrees("/local/repo")).toMatchObject([{ branch: "lost" }]);
  expect(
    run.mock.calls.filter(([, request]) => request.operation === "create-worktree"),
  ).toHaveLength(1);
});

test.each([
  ["create", "before"],
  ["create", "after"],
  ["lost-create", "before"],
  ["lost-create", "after"],
  ["remove", "before"],
  ["remove", "after"],
] as const)(
  "%s discards a pending pre-mutation inventory resolving %s the fresh response",
  async (mutation, staleOrder) => {
    const { createHash } = await import("node:crypto");
    const origin = "git@forge.test:me/repo.git";
    const repository = `${facts.codeFolder}/repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`;
    const tree = {
      repository,
      origin,
      path: `${facts.codeFolder}/.foom-worktree-race`,
      branch: "race",
      identity: "a".repeat(64),
    };
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
    const stale = Promise.withResolvers<HostResult>();
    const fresh = Promise.withResolvers<HostResult>();
    let reads = 0;
    run.mockImplementation((_host, request) => {
      if (request.operation === "repository")
        return Promise.resolve({ ok: true, facts, checkout: { path: repository, state: "clean" } });
      if (request.operation === "list-worktrees")
        return ++reads === 1 ? stale.promise : fresh.promise;
      if (request.operation === "create-worktree" || request.operation === "remove-worktree")
        return Promise.resolve(
          mutation === "lost-create"
            ? { ok: false, reason: "unreachable" }
            : {
                ok: true,
                facts,
                worktree: {
                  path: tree.path,
                  branch: tree.branch,
                  identity: tree.identity,
                  changes: "",
                },
              },
        );
      throw new Error("Unexpected operation");
    });
    const oldInventory = hosts.worktrees("/local/repo");
    await vi.waitFor(() => {
      expect(reads).toBe(1);
    });
    const action =
      mutation === "remove"
        ? ({ operation: "remove-worktree", path: tree.path, identity: tree.identity } as const)
        : ({ operation: "create-worktree", branch: tree.branch } as const);
    const result = hosts.worktree("worker", "/local/repo", action).catch((error: unknown) => error);
    if (mutation === "lost-create")
      await vi.waitFor(() => {
        expect(reads).toBe(2);
      });
    else expect(await result).toMatchObject({ path: tree.path });
    const newInventory = hosts.worktrees("/local/repo");
    await vi.waitFor(() => {
      expect(reads).toBe(2);
    });
    const staleResult = {
      ok: true,
      facts,
      inventory: { own: mutation === "remove" ? [tree] : [], other: 7 },
    } as const;
    const freshResult = {
      ok: true,
      facts,
      inventory: { own: mutation === "remove" ? [] : [tree], other: 2 },
    } as const;
    if (staleOrder === "before") stale.resolve(staleResult);
    fresh.resolve(freshResult);
    const expected = mutation === "remove" ? [] : [expect.objectContaining({ branch: "race" })];
    expect(await newInventory).toEqual(expected);
    if (staleOrder === "after") stale.resolve(staleResult);
    expect(await oldInventory).toEqual(expected);
    if (mutation === "lost-create") expect(await result).toBeInstanceOf(UncertainEffect);
    expect(await hosts.worktrees("/local/repo")).toEqual(expected);
    expect(hosts.state().hosts[0]?.foreignWorktrees).toBe(2);
    expect(reads).toBe(2);
    expect(
      run.mock.calls.filter(([, request]) => request.operation === action.operation),
    ).toHaveLength(1);
  },
);

test.each([
  ["debian", "apt", "7e3bc2e59909c5227052034b2fc31f21ebc7f18456b44955a725f02f72f72a8e"],
  ["arch", "pacman", "4dd9fb838dadc95e6373ef1798490c89a1c877c1febfe2b2e3f79679f553cbf6"],
] as const)(
  "%s recipe clicks select pinned main-owned data and recheck registrations",
  async (distro, packageManager, digest) => {
    hosts = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
    const enriched = {
      ...facts,
      requirements: {
        distro,
        libc: "supported" as const,
        packageManager,
      },
    };
    run.mockResolvedValue({ ok: true, facts: enriched });
    await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
    const launch = vi.fn(() => Promise.resolve("fixture-recipe"));
    const state = await hosts.action(
      { action: "recipe", host: "worker", tool: "git", operation: "install" },
      undefined,
      launch,
    );
    expect(state.hosts[0]?.recipes).toContainEqual({ tool: "git", install: true, signIn: false });
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      {
        host: "worker",
        profile: "f".repeat(32),
        human: true,
        recipe: {
          tool: "git",
          distro,
          action: "install",
          digest,
        },
      },
      expect.any(Function),
    );
    expect(run).toHaveBeenLastCalledWith("worker", expect.objectContaining({ readOnly: true }));
    expect(
      (
        await hosts.action(
          { action: "recipe", host: "worker", tool: "codex", operation: "install" },
          undefined,
          launch,
        )
      ).recipeFailure,
    ).toBeUndefined();
    expect(
      (await hosts.action({ action: "recipe", host: "worker", tool: "gh", operation: "sign-in" }))
        .recipeFailure,
    ).toBe("recipe-unavailable");
    settings.agents = { ...settings.agents, codex: false };
    expect(
      (
        await hosts.action(
          { action: "recipe", host: "worker", tool: "codex", operation: "sign-in" },
          undefined,
          launch,
        )
      ).recipeFailure,
    ).toBe("recipe-unavailable");
    await expect(
      hosts.action(
        { action: "recipe", host: "worker", tool: "git", operation: "install", argv: ["id"] },
        undefined,
        launch,
      ),
    ).rejects.toThrow("Invalid");
    run.mockResolvedValue({ ok: false, reason: "unreachable" });
    expect(
      (
        await hosts.action(
          { action: "recipe", host: "worker", tool: "git", operation: "install" },
          undefined,
          launch,
        )
      ).recipeFailure,
    ).toBe("recipe-unavailable");
    expect(launch).toHaveBeenCalledTimes(2);
  },
);

test.each([
  ["facts-unavailable", "remote_host_facts_unavailable"],
  ["libc-too-old", "remote_host_libc_too_old"],
  ["libc-unsupported", "remote_host_libc_unsupported"],
  ["unsupported", "remote_artifact_mismatch"],
] as const)(
  "unsupported inventory %s retains a specific launch reason",
  async (reason, launchReason) => {
    await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
    hosts = new Hosts(store, () => repositories, "0.1.0", run);
    run.mockResolvedValue({ ok: false, reason });
    await expect(hosts.requireAgent("worker", "codex")).rejects.toMatchObject({
      reason: launchReason,
    });
  },
);

test("remote home shells require a current registration and profile tag", async () => {
  expect(() => hosts.shellTarget("unknown")).toThrow();
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(() => hosts.shellTarget("worker")).toThrow();
  const tagged = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
  expect(tagged.shellTarget("worker")).toEqual({
    host: "worker",
    profile: "f".repeat(32),
    human: true,
  });
});

test("preflight collects repository origin and checkout observations despite a missing folder", async () => {
  run.mockImplementation((_host, request) =>
    Promise.resolve(
      request.operation === "inspect"
        ? {
            ok: true,
            facts: {
              ...facts,
              folder: { state: "fail", reason: "folder-missing" },
              tools: [{ id: "git", state: "ready", signIn: "unknown" }],
            },
          }
        : { ok: false, reason: request.operation === "origin" ? "origin-auth" : "folder-refused" },
    ),
  );
  const state = await hosts.action({
    action: "draft-preflight",
    host: "worker",
    codeFolder: "~/code",
  });
  expect(state.preflight).toMatchObject({
    ssh: { state: "pass" },
    platform: { state: "pass" },
    artifact: { state: "pass" },
    result: { ok: true, facts: { folder: { state: "fail", reason: "folder-missing" } } },
    repositories: [
      {
        repository: "/local/repo",
        origin: { state: "fail", reason: "origin-auth" },
        checkout: { ok: false, reason: "folder-refused" },
      },
    ],
  });
  expect(run.mock.calls.map(([, request]) => request.operation)).toEqual([
    "inspect",
    "origin",
    "repository",
  ]);
  expect(store.update).not.toHaveBeenCalled();
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(settings.registeredHosts).toEqual([{ host: "worker", codeFolder: facts.codeFolder }]);
  run.mockResolvedValue({ ok: true, facts });
  await hosts.action({ action: "create-folder", host: "worker" });
  expect(run.mock.lastCall?.[1].operation).toBe("create-folder");
  await hosts.action({ action: "change-folder", host: "worker", codeFolder: "~/different" });
  expect(run.mock.lastCall?.[1]).toMatchObject({
    operation: "inspect",
    readOnly: true,
    partial: true,
  });
});

test.each([
  "unreachable",
  "artifact-unavailable",
  "unsupported",
  "libc-too-old",
  "facts-unavailable",
] as const)("incomplete enrollment retains %s and can be retried", async (reason) => {
  run.mockResolvedValue({ ok: false, reason });
  const state = await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  expect(state.hosts[0]).toMatchObject({
    host: "worker",
    codeFolder: "~/code",
    result: { ok: false, reason },
  });
  run.mockResolvedValue({ ok: true, facts });
  await hosts.action({ action: "refresh", host: "worker" });
  expect(settings.registeredHosts).toEqual([{ host: "worker", codeFolder: facts.codeFolder }]);
});

test("preflight preserves bootstrap observations and leaves dependent origins unrun", async () => {
  run.mockResolvedValue({
    ok: false,
    reason: "artifact-unavailable",
    connection: {
      ssh: { state: "pass" },
      platform: { state: "fail", reason: "libc-too-old" },
      artifact: { state: "fail", reason: "artifact-unavailable" },
    },
  });
  mock.execute.mockRejectedValue(new Error("raw local origin"));
  const state = await hosts.action({
    action: "draft-preflight",
    host: "worker",
    codeFolder: "~/code",
  });
  expect(state.preflight).toMatchObject({
    ssh: { state: "pass" },
    platform: { state: "fail", reason: "libc-too-old" },
    artifact: { state: "fail", reason: "artifact-unavailable" },
    repositories: [
      {
        origin: { state: "not-checked" },
        checkout: { ok: false, reason: "artifact-unavailable" },
      },
    ],
  });
  expect(mock.execute).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
  expect(JSON.stringify(state)).not.toContain("raw");
});

test("opening Hosts retains pending folders without remote reads", async () => {
  settings = {
    ...settings,
    registeredHosts: [
      { host: "worker", codeFolder: "~/code" },
      { host: "other", codeFolder: "/other/code" },
    ],
  };
  run.mockImplementation((_host, request) =>
    Promise.resolve({
      ok: true,
      facts: {
        ...facts,
        codeFolder: request.codeFolder.startsWith("~/") ? facts.codeFolder : request.codeFolder,
      },
    }),
  );
  const state = await hosts.action({ action: "list" });
  expect(state.hosts.map(({ host, codeFolder }) => ({ host, codeFolder }))).toEqual([
    { host: "worker", codeFolder: "~/code" },
    { host: "other", codeFolder: "/other/code" },
  ]);
  expect(run).not.toHaveBeenCalled();
});

test("preflight refreshes registered facts without running origin Git when Git is missing", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: "~/code" }] };
  run.mockImplementation((_host, request) =>
    Promise.resolve(
      request.operation === "inspect"
        ? {
            ok: true,
            facts: { ...facts, tools: [{ id: "git", state: "missing", signIn: "unknown" }] },
          }
        : { ok: false, reason: "folder-refused" },
    ),
  );
  const state = await hosts.action({ action: "preflight", host: "worker", codeFolder: "~/code" });
  expect(state.preflight?.repositories[0]?.origin).toEqual({ state: "not-checked" });
  expect(state.hosts[0]?.codeFolder).toBe(facts.codeFolder);
  expect(state.hosts[0]?.result).toMatchObject({
    ok: true,
    facts: { tools: [{ id: "git", state: "missing" }] },
  });
  expect(run.mock.calls.map(([, request]) => request.operation)).toEqual(["inspect", "repository"]);
});

test("refresh recovers an incomplete host with profile session inventory before its folder is expanded", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: "~/code" }] };
  mock.inventory.mockResolvedValue({ type: "inventory-result", own: [], foreign: [] });
  const service = new Hosts(store, () => [], "0.1.0", run, "f".repeat(32));
  await service.action({ action: "refresh", host: "worker" });
  expect(mock.inventory.mock.lastCall?.[2]).toEqual({ type: "inventory", profile: "f".repeat(32) });
  expect(settings.registeredHosts).toEqual([{ host: "worker", codeFolder: facts.codeFolder }]);
  service.dispose();
});

test("sidebar location reads share a freshness cache and host mutations invalidate it", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const first = hosts.locationsForSidebar();
  expect(hosts.locationsForSidebar()).toBe(first);
  await first;
  await hosts.action({ action: "progress" });
  expect(hosts.locationsForSidebar()).toBe(first);
  const before = run.mock.calls.length;
  await hosts.locationsForSidebar();
  expect(run.mock.calls).toHaveLength(before);
  await hosts.action({ action: "remove", host: "worker" });
  expect(hosts.locationsForSidebar()).not.toBe(first);
  await hosts.locationsForSidebar();
});

test("sidebar locations refresh after repository additions and removals within the cache lifetime", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  run.mockImplementation((_host, request) =>
    Promise.resolve({
      ok: true,
      facts,
      ...(request.operation === "repository"
        ? {
            checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "clean" as const },
          }
        : {}),
    }),
  );
  try {
    const first = hosts.locationsForSidebar();
    expect((await first).locations.map((location) => location.repository)).toEqual(["/local/repo"]);
    expect(hosts.locationsForSidebar()).toBe(first);

    repositories.push({ path: "/local/added", name: "added" });
    const added = hosts.locationsForSidebar();
    expect(added).not.toBe(first);
    expect(hosts.locationsForSidebar()).toBe(added);
    expect((await added).locations.map((location) => location.repository)).toEqual([
      "/local/repo",
      "/local/added",
    ]);
    const probes = run.mock.calls.length;
    repositories = [...repositories].reverse().map((repo) => ({ ...repo, name: "renamed" }));
    expect(hosts.locationsForSidebar()).toBe(added);
    expect(run.mock.calls).toHaveLength(probes);

    repositories = repositories.filter((repo) => repo.path !== "/local/repo");
    const removed = hosts.locationsForSidebar();
    expect(removed).not.toBe(added);
    expect((await removed).locations.map((location) => location.repository)).toEqual([
      "/local/added",
    ]);
    expect(run.mock.calls).toHaveLength(probes + 1);
    expect(hosts.locationsForSidebar()).toBe(removed);

    now.mockReturnValue(61_001);
    const expired = hosts.locationsForSidebar();
    expect(expired).not.toBe(removed);
    await expired;
    expect(run.mock.calls).toHaveLength(probes + 2);
  } finally {
    now.mockRestore();
  }
});

test("repository human launch targets require an approved registration and checked clone", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  run.mockImplementation((_host, request) =>
    Promise.resolve({
      ok: true,
      facts,
      ...(request.operation === "repository"
        ? {
            checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "clean" as const },
          }
        : {}),
    }),
  );
  const target = await hosts.repositoryTarget("worker", "/local/repo");
  expect(target).toMatchObject({
    host: "worker",
    human: true,
    profile: "a".repeat(32),
    machine: { codeFolder: facts.codeFolder, repository: { origin: "git@forge.test:me/repo.git" } },
  });
  expect(target.machine?.repository?.directory).toMatch(/^repository-[a-f0-9]{24}$/);
  await expect(hosts.repositoryTarget("unregistered", "/local/repo")).rejects.toThrow();
  await expect(hosts.repositoryTarget("worker", "/foreign")).rejects.toThrow();
  run.mockResolvedValue({ ok: false, reason: "unreachable" });
  await expect(hosts.repositoryTarget("worker", "/local/repo")).rejects.toThrow();
  run.mockResolvedValue({ ok: true, facts });
  await expect(hosts.repositoryTarget("worker", "/local/repo")).rejects.toThrow();
});

test("rename is profile-only, rejects collisions and preserves labels across folder updates", async () => {
  settings.registeredHosts = [
    { host: "worker", codeFolder: "~/code" },
    { host: "other", codeFolder: "~/code", nickname: "Other box" },
  ];
  await expect(
    hosts.action({ action: "rename", host: "missing", nickname: "Box" }),
  ).rejects.toThrow();
  await expect(
    hosts.action({ action: "rename", host: "worker", nickname: "ＯＴＨＥＲ BOX" }),
  ).rejects.toThrow("Name already used");
  await expect(
    hosts.action({ action: "rename", host: "worker", nickname: "a\u202eb" }),
  ).rejects.toThrow();
  const renamed = await hosts.action({ action: "rename", host: "worker", nickname: "Build box" });
  expect(renamed.hosts[0]).toMatchObject({ host: "worker", nickname: "Build box" });
  expect(run).not.toHaveBeenCalled();
  expect(mock.remote).not.toHaveBeenCalled();
  expect(mock.execute).not.toHaveBeenCalled();
  await hosts.action({ action: "preflight", host: "worker", codeFolder: "~/code" });
  expect(settings.registeredHosts[0]?.nickname).toBe("Build box");
  await hosts.action({ action: "change-folder", host: "worker", codeFolder: "~/new" });
  expect(settings.registeredHosts[0]?.nickname).toBe("Build box");
  expect(JSON.stringify(run.mock.calls)).not.toContain("Build box");
  await hosts.action({ action: "rename", host: "worker", nickname: "" });
  expect(settings.registeredHosts[0]).toMatchObject({
    host: "worker",
    codeFolder: facts.codeFolder,
  });
  expect(settings.registeredHosts[0]?.nickname).toBeUndefined();
});

test("enrollment cannot introduce a default label that collides with an existing nickname", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: "~/code", nickname: "Dozer" }];
  await expect(
    hosts.action({ action: "add", host: "me@dozer.local", codeFolder: "~/code" }),
  ).rejects.toThrow("Name already used");
  expect(run).not.toHaveBeenCalled();
});

test("a colliding nickname reset leaves the profile valid and survives reopening", async () => {
  const directory = await mkdtemp(join(tmpdir(), "host-nickname-reset-"));
  const persisted = await SettingsStore.open(directory);
  const service = new Hosts(persisted, () => [], "0.1.0", run);
  const nickname = "Build/gpu 👩🏽‍💻";
  try {
    await persisted.update({ setupComplete: true, hooks: false });
    for (const host of ["one.local", "two.local"])
      await service.action({ action: "add", host, codeFolder: "~/code" });
    await service.action({ action: "rename", host: "one.local", nickname });
    await service.action({ action: "rename", host: "two.local", nickname: "ONE" });
    expect(registeredHosts(persisted.get().registeredHosts)).toBe(true);
    const before = await readFile(join(directory, "settings.json"), "utf8");
    await expect(
      service.action({ action: "rename", host: "one.local", nickname: "" }),
    ).rejects.toThrow("Name already used");
    expect(await readFile(join(directory, "settings.json"), "utf8")).toBe(before);
    const reopened = await SettingsStore.open(directory);
    expect(reopened.get()).toEqual(persisted.get());
    expect(reopened.get()).toMatchObject({
      setupComplete: true,
      hooks: false,
      registeredHosts: [
        { host: "one.local", nickname },
        { host: "two.local", nickname: "ONE" },
      ],
    });
    expect(registeredHosts(reopened.get().registeredHosts)).toBe(true);
  } finally {
    service.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("local progress reads bypass the mutation queue and retain completed repository checks", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  repositories = [
    { path: "/local/repo", name: "repo" },
    { path: "/local/next", name: "next" },
  ];
  const held: { release?: (result: HostResult) => void } = {};
  run.mockImplementation((_host, request) =>
    request.operation === "origin"
      ? new Promise((resolve) => {
          held.release = resolve;
        })
      : Promise.resolve({ ok: true, facts }),
  );
  const pending = hosts.action({
    action: "preflight",
    host: "worker",
    codeFolder: facts.codeFolder,
  });
  await vi.waitFor(() => {
    expect(held.release).toBeDefined();
  });
  const calls = run.mock.calls.length;
  const snapshot = await hosts.action({ action: "progress" });
  expect(run).toHaveBeenCalledTimes(calls);
  expect(snapshot.progress?.[0]).toMatchObject({
    host: "worker",
    phase: "origin",
    repository: "/local/repo",
    repositories: [{ repository: "/local/repo" }, { repository: "/local/next" }],
  });
  const finish = (result: HostResult) => {
    held.release?.(result);
    delete held.release;
  };
  finish({ ok: false, reason: "origin-auth" });
  await vi.waitFor(() => {
    expect(held.release).toBeDefined();
  });
  expect((await hosts.action({ action: "progress" })).progress?.[0]).toMatchObject({
    phase: "origin",
    repository: "/local/next",
    repositories: [
      {
        repository: "/local/repo",
        origin: { state: "fail", reason: "origin-auth" },
        checkout: { ok: false, reason: "checkout-refused" },
      },
      { repository: "/local/next" },
    ],
  });
  expect(snapshot.progress?.[0]?.repositories[0]?.origin).toBeUndefined();
  finish({ ok: true, facts });
  await pending;
  expect((await hosts.action({ action: "progress" })).progress).toBeUndefined();
});

test("Trust host key re-reads registered origin and launches a human terminal with no renderer command", async () => {
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  const launch = vi.fn((_target: unknown, _finished?: () => void) => Promise.resolve("trust"));
  const state = await hosts.action(
    { action: "trust-origin", host: "worker", repository: "/local/repo", endpoint: forgeEndpoint },
    undefined,
    launch,
  );
  expect(state.recipeSession).toBe("trust");
  expect(launch).toHaveBeenCalledExactlyOnceWith(
    {
      host: "worker",
      profile: "f".repeat(32),
      human: true,
      trustOrigin: "git@forge.test:me/repo.git",
    },
    expect.any(Function),
  );
  run.mockClear();
  await hosts.action({ action: "list" });
  expect(run).not.toHaveBeenCalled();
  launch.mock.calls[0]?.[1]?.();
  await hosts.action({ action: "list" });
  expect(run.mock.calls.map(([, request]) => request.operation)).toEqual(["origin", "repository"]);
  await expect(
    hosts.action(
      {
        action: "trust-origin",
        host: "worker",
        repository: "/unregistered",
        endpoint: forgeEndpoint,
      },
      undefined,
      launch,
    ),
  ).rejects.toThrow("not registered");
  mock.execute.mockResolvedValue({ stdout: "ssh://git@forge.test:22/me/repo.git" });
  await expect(
    hosts.action(
      {
        action: "trust-origin",
        host: "worker",
        repository: "/local/repo",
        endpoint: forgeEndpoint,
      },
      undefined,
      launch,
    ),
  ).resolves.toMatchObject({ recipeFailure: "recipe-unavailable" });
  mock.execute.mockResolvedValue({ stdout: "https://forge.test/me/repo.git" });
  expect(
    (
      await hosts.action(
        {
          action: "trust-origin",
          host: "worker",
          repository: "/local/repo",
          endpoint: forgeEndpoint,
        },
        undefined,
        launch,
      )
    ).recipeFailure,
  ).toBe("recipe-unavailable");
  expect(launch).toHaveBeenCalledTimes(1);
});

test("session metadata can read cached fleet observations without waiting for stale or unavailable SSH", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  expect(await hosts.fleet(false)).toEqual([
    { host: "worker", result: { ok: false, reason: "facts-unavailable" } },
  ]);
  expect(run).not.toHaveBeenCalled();
  const cached = await hosts.inventory("worker");
  run.mockClear();
  settings = { ...settings, agents: { ...settings.agents, codex: false } };
  expect(await hosts.fleet(false)).toEqual([{ host: "worker", result: cached }]);
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
  await hosts.fleet();
  run.mockClear();
  expect(await hosts.fleet(false)).toEqual([
    { host: "worker", result: { ok: false, reason: "unreachable" } },
  ]);
  expect(run).not.toHaveBeenCalled();
  settings = { ...settings, registeredHosts: [] };
  expect(await hosts.fleet(false)).toEqual([]);
});

test("saved full checks survive restart as display data, list makes no SSH reads and remove deletes them", async () => {
  const root = await mkdtemp(join(tmpdir(), "host-observation-"));
  const profile = "a".repeat(32);
  try {
    const persisted = await SettingsStore.open(root);
    await persisted.update({ registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] });
    mock.inventory.mockResolvedValue({
      type: "inventory-result",
      own: [{ id: "private-own-id" }],
      foreign: [{ id: "private-other-id", generation: "b".repeat(32) }],
    });
    const first = new Hosts(persisted, () => repositories, "0.1.0", run, profile);
    const checked = await first.action({
      action: "preflight",
      host: "worker",
      codeFolder: facts.codeFolder,
    });
    const observation = checked.hosts[0]?.observation;
    expect(observation?.preflight.repositories[0]?.originEndpoint).toEqual(forgeEndpoint);
    expect(observation?.checkedAt).toBeGreaterThan(0);
    expect(observation?.foreignSessions).toBe(1);
    expect(mock.inventory).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.some(([, request]) => request.operation === "list-worktrees")).toBe(true);
    first.dispose();
    run.mockClear();
    mock.inventory.mockClear();
    const reopened = await SettingsStore.open(root);
    const second = new Hosts(reopened, () => repositories, "0.1.0", run, profile);
    const listed = await second.action({ action: "list" });
    expect(listed.hosts[0]?.observation).toEqual(observation);
    expect(listed.hosts[0]?.result).toEqual(checked.hosts[0]?.result);
    expect(listed.hosts[0]?.result).toMatchObject({ facts: { sessions: 2 } });
    expect(listed.hosts[0]?.foreignSessions).toBe(1);
    expect(run).not.toHaveBeenCalled();
    expect(mock.inventory).not.toHaveBeenCalled();
    const disk = await readFile(join(root, "settings.json"), "utf8");
    expect(disk).not.toContain("private-own-id");
    expect(disk).not.toContain("private-other-id");
    mock.inventory.mockResolvedValueOnce({
      type: "inventory-result",
      own: [{ id: "private-own-id" }],
      foreign: [],
    });
    await second.sessions();
    expect(second.state(undefined, true, true).hosts[0]).toMatchObject({
      observation,
      foreignSessions: 0,
      result: { ok: true, facts: { sessions: 1 } },
    });
    await second.action({ action: "remove", host: "worker" });
    expect(await readFile(join(root, "settings.json"), "utf8")).not.toContain("observation");
    second.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("list bypasses a pending remote check without starting session or worktree inventory", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  let finish: ((result: HostResult) => void) | undefined;
  run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = hosts.action({
    action: "preflight",
    host: "worker",
    codeFolder: facts.codeFolder,
  });
  await vi.waitFor(() => {
    expect(run).toHaveBeenCalledTimes(1);
  });
  expect((await hosts.action({ action: "list" })).hosts).toHaveLength(1);
  expect(run).toHaveBeenCalledTimes(1);
  expect(mock.inventory).not.toHaveBeenCalled();
  finish?.({ ok: false, reason: "unreachable" });
  await pending;
  expect((await hosts.action({ action: "list" })).hosts[0]?.observation?.preflight.result).toEqual({
    ok: false,
    reason: "unreachable",
  });
});

test("a saved ready result cannot authorize an agent launch after restart", async () => {
  const result: HostResult = {
    ok: true,
    facts: { ...facts, agents: [{ id: "claude", state: "ready" }] },
  };
  settings.registeredHosts = [
    {
      host: "worker",
      codeFolder: facts.codeFolder,
      observation: {
        checkedAt: Date.now(),
        preflight: {
          result,
          ssh: { state: "pass" },
          platform: { state: "pass" },
          artifact: { state: "pass" },
          repositories: [],
        },
      },
    },
  ];
  expect((await hosts.action({ action: "list" })).hosts[0]?.result).toEqual(result);
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
  await expect(hosts.requireAgent("worker", "claude")).rejects.toMatchObject({
    reason: "remote_host_unreachable",
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect((await hosts.action({ action: "list" })).hosts[0]?.result).toEqual(result);
});

test("saved Brew recipes survive a new owner without remote reads but cannot authorize actions", async () => {
  const fixture = await restartedBrewHost();
  try {
    const listed = await fixture.hosts.action({ action: "list" });
    expect(listed.hosts[0]?.recipes).toEqual(fixture.checked.hosts[0]?.recipes);
    for (const recipe of [
      { tool: "git", install: true, signIn: false },
      { tool: "gh", install: true, signIn: true },
      { tool: "codex", install: true, signIn: true },
    ])
      expect(listed.hosts[0]?.recipes).toContainEqual(recipe);
    expect(fixture.run).not.toHaveBeenCalled();
    expect(mock.inventory).not.toHaveBeenCalled();
    const launch = vi.fn(() => Promise.resolve());
    fixture.run.mockResolvedValue({ ok: false, reason: "unreachable" });
    for (const [tool, operation] of [
      ["git", "install"],
      ["gh", "sign-in"],
      ["codex", "sign-in"],
    ] as const) {
      expect(
        (
          await fixture.hosts.action(
            { action: "recipe", host: "mac-fixture", tool, operation },
            undefined,
            launch,
          )
        ).recipeFailure,
      ).toBe("recipe-unavailable");
    }
    expect(fixture.run).toHaveBeenCalledTimes(3);
    expect(fixture.run).toHaveBeenLastCalledWith(
      "mac-fixture",
      expect.objectContaining({ operation: "inspect", readOnly: true, partial: true }),
    );
    expect(launch).not.toHaveBeenCalled();
    expect((await fixture.hosts.action({ action: "list" })).hosts[0]?.recipes).toEqual(
      listed.hosts[0]?.recipes,
    );
  } finally {
    await fixture.dispose();
  }
});

test.each([undefined, { distro: "unknown", libc: "supported", packageManager: "none" }] as const)(
  "older or unsupported saved requirements %j expose no recipes",
  async (requirements) => {
    settings.registeredHosts = [
      {
        host: "worker",
        codeFolder: facts.codeFolder,
        observation: {
          checkedAt: 1,
          preflight: {
            ssh: { state: "pass" },
            platform: { state: "pass" },
            artifact: { state: "pass" },
            repositories: [],
            result: { ok: true, facts: { ...facts, ...(requirements ? { requirements } : {}) } },
          },
        },
      },
    ];
    const listed = await hosts.action({ action: "list" });
    expect(listed.hosts[0]?.recipes?.every((recipe) => !recipe.install && !recipe.signIn)).toBe(
      true,
    );
    expect(run).not.toHaveBeenCalled();
  },
);

test("malformed saved requirements are rejected on reload without remote reads", async () => {
  const fixture = await restartedBrewHost();
  try {
    const registrations = fixture.store.get().registeredHosts?.map((entry) => ({
      ...entry,
      observation: entry.observation && {
        ...entry.observation,
        preflight: {
          ...entry.observation.preflight,
          result: {
            ok: true,
            facts: {
              ...facts,
              requirements: {
                distro: "darwin",
                libc: "supported",
                packageManager: "run-this-command",
              },
            },
          },
        },
      },
    }));
    await writeFile(
      join(fixture.root, "settings.json"),
      JSON.stringify({ version: 1, settings: { registeredHosts: registrations } }),
    );
    const reopened = await SettingsStore.open(fixture.root);
    const owner = new Hosts(reopened, () => [], "0.1.0", fixture.run);
    try {
      expect((await owner.action({ action: "list" })).hosts).toEqual([]);
      expect(fixture.run).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
    }
  } finally {
    await fixture.dispose();
  }
});

test("repository reload and clone preserve all other rows and the full-check timestamp", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  repositories.push({ path: "/local/other", name: "other" });
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  const before = settings.registeredHosts?.[0]?.observation;
  run.mockClear().mockResolvedValue({ ok: false, reason: "origin-auth" });
  const origin = await hosts.action({
    action: "reload",
    host: "worker",
    target: { kind: "origin", repository: "/local/repo" },
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.lastCall?.[1].operation).toBe("origin");
  expect(origin.preflight?.repositories[0]?.originEndpoint).toEqual(forgeEndpoint);
  expect(origin.preflight?.repositories[0]?.origin).toEqual({
    state: "fail",
    reason: "origin-auth",
  });
  expect(origin.preflight?.repositories[1]).toEqual(before?.preflight.repositories[1]);
  expect(origin.preflight?.result).toEqual(before?.preflight.result);
  run.mockClear();
  await hosts.action({
    action: "reload",
    host: "worker",
    target: { kind: "checkout", repository: "/local/repo" },
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.lastCall?.[1].operation).toBe("repository");
  run.mockClear();
  await hosts.action({ action: "clone", host: "worker", repository: "/local/repo" });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.lastCall?.[1].operation).toBe("clone");
  expect(settings.registeredHosts?.[0]?.observation?.checkedAt).toBe(before?.checkedAt);
  mock.execute.mockRejectedValue(new Error("origin missing"));
  run.mockClear();
  const unavailable = await hosts.action({
    action: "reload",
    host: "worker",
    target: { kind: "origin", repository: "/local/repo" },
  });
  expect(run).not.toHaveBeenCalled();
  expect(unavailable.preflight?.repositories[0]?.origin).toEqual({
    state: "fail",
    reason: "origin-unavailable",
  });
  run.mockResolvedValue({ ok: true, facts });
  await hosts.action({ action: "change-folder", host: "worker", codeFolder: facts.codeFolder });
  expect(
    settings.registeredHosts?.[0]?.observation?.preflight.repositories.every(
      (repo) => repo.origin.state === "not-checked" && repo.checkout.ok && !repo.checkout.checkout,
    ),
  ).toBe(true);
});
test("Git install refuses a duplicate before inspection completes and until its recipe exits", async () => {
  const fixture = await restartedBrewHost();
  try {
    const input = { action: "recipe", host: "mac-fixture", tool: "git", operation: "install" };
    const missing = fixture.checked.preflight?.result;
    if (!missing?.ok) throw new Error("Missing fixture facts");
    const inspection = Promise.withResolvers<HostResult>();
    fixture.run.mockReturnValueOnce(inspection.promise);
    const launch = vi.fn((_target: RemoteTarget, _finished?: () => void) =>
      Promise.resolve("git-install"),
    );
    const first = fixture.hosts.action(input, undefined, launch);
    await vi.waitFor(() => {
      expect(fixture.run).toHaveBeenCalledOnce();
    });
    const duplicate = fixture.hosts.action(input, undefined, launch);
    inspection.resolve(missing);
    await expect(first).resolves.toMatchObject({ recipeSession: "git-install" });
    await expect(duplicate).resolves.toMatchObject({ recipeFailure: "recipe-unavailable" });
    await expect(fixture.hosts.action(input, undefined, launch)).resolves.toMatchObject({
      recipeFailure: "recipe-unavailable",
    });
    expect(fixture.run).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledOnce();
    const finish = launch.mock.calls[0]?.[1];
    expect(finish).toBeTypeOf("function");
    finish?.();
    await fixture.hosts.action({ action: "list" });
    await expect(fixture.hosts.action(input, undefined, launch)).resolves.toMatchObject({
      recipeSession: "git-install",
    });
  } finally {
    await fixture.dispose();
  }
});

test("an incompatible agent installer requests a host update and releases the recipe slot", async () => {
  const fixture = await restartedBrewHost();
  try {
    const input = { action: "recipe", host: "mac-fixture", tool: "codex", operation: "install" };
    const launch = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new LaunchFailure("remote_artifact_mismatch"))
      .mockResolvedValueOnce("agent-install");
    await expect(fixture.hosts.action(input, undefined, launch)).resolves.toMatchObject({
      recipeFailure: "host-update-required",
    });
    await expect(fixture.hosts.action(input, undefined, launch)).resolves.toMatchObject({
      recipeSession: "agent-install",
    });
  } finally {
    await fixture.dispose();
  }
});

test("a rejected recipe launch releases the slot for another Git install", async () => {
  const fixture = await restartedBrewHost();
  try {
    const input = { action: "recipe", host: "mac-fixture", tool: "git", operation: "install" };
    const launch = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("Fixture rejected launch"))
      .mockResolvedValueOnce("git-install");
    await expect(fixture.hosts.action(input, undefined, launch)).rejects.toThrow(
      "Fixture rejected launch",
    );
    await expect(fixture.hosts.action(input, undefined, launch)).resolves.toMatchObject({
      recipeSession: "git-install",
    });
    expect(launch).toHaveBeenCalledTimes(2);
  } finally {
    await fixture.dispose();
  }
});

test("an unsaved capability check drives recipes in the reply and Hosts snapshot", async () => {
  const fixture = await restartedBrewHost();
  try {
    const saved = fixture.checked.hosts[0]?.observation;
    const result = saved?.preflight.result;
    if (!result?.ok || !result.facts.requirements) throw new Error("Missing fixture requirements");
    const requirements = { ...result.facts.requirements, packageManager: "none" as const };
    fixture.run.mockResolvedValueOnce({
      ok: true,
      facts: { ...result.facts, requirements },
    });
    vi.spyOn(fixture.store, "update").mockRejectedValueOnce(new Error("Fixture refused save"));

    const reply = await fixture.hosts.action({
      action: "preflight",
      host: "mac-fixture",
      codeFolder: result.facts.codeFolder,
    });
    const snapshot = fixture.hosts.state(undefined, true, true);
    expect(reply.preflightSaveFailed).toBe(true);
    expect(snapshot.hosts[0]?.checklist).toMatchObject({
      saveFailed: true,
      preflight: { result: { ok: true, facts: { requirements } } },
    });
    expect(snapshot.hosts[0]?.observation).toEqual(saved);
    expect(reply.viewRevision).toBe(snapshot.viewRevision);
    expect(reply.hosts[0]?.recipes).toEqual(snapshot.hosts[0]?.recipes);
    expect(reply.hosts[0]?.recipes).toContainEqual({
      tool: "git",
      install: false,
      signIn: false,
      installReason: "recipe-unavailable",
    });
  } finally {
    await fixture.dispose();
  }
});

test("a Git reload reply uses the same recipes as the Hosts snapshot after a failed install inspection", async () => {
  const fixture = await restartedBrewHost();
  try {
    const host = "mac-fixture";
    fixture.run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
    await expect(
      fixture.hosts.action({ action: "recipe", host, tool: "git", operation: "install" }),
    ).resolves.toMatchObject({ recipeFailure: "recipe-unavailable" });

    const reply = await fixture.hosts.action({
      action: "reload",
      host,
      target: { kind: "tool", tool: "git" },
    });
    const snapshot = fixture.hosts.state(undefined, true, true);
    expect(reply.preflight?.result.ok).toBe(true);
    expect(reply.viewRevision).toBe(snapshot.viewRevision);
    expect(reply.hosts[0]?.recipes).toEqual(snapshot.hosts[0]?.recipes);
    expect(reply.hosts[0]?.recipes).toContainEqual({ tool: "git", install: true, signIn: false });
  } finally {
    await fixture.dispose();
  }
});

test("freshly ready Git skips every recipe step and saves the observed tool row", async () => {
  const fixture = await restartedBrewHost();
  try {
    const missing = fixture.checked.preflight?.result;
    if (!missing?.ok) throw new Error("Missing fixture facts");
    fixture.run.mockResolvedValueOnce({
      ok: true,
      facts: {
        ...missing.facts,
        tools: [{ id: "git", state: "ready", signIn: "unknown" }],
      },
    });
    const launch = vi.fn(() => Promise.resolve("unexpected-install"));
    const result = await fixture.hosts.action(
      { action: "recipe", host: "mac-fixture", tool: "git", operation: "install" },
      undefined,
      launch,
    );
    expect(result.recipeSession).toBeUndefined();
    expect(result.recipeFailure).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
    const saved = await fixture.hosts.action({ action: "list" });
    expect(fixture.run).toHaveBeenCalledOnce();
    const observation = saved.hosts[0]?.observation;
    expect(observation?.checkedAt).toBe(fixture.checked.hosts[0]?.observation?.checkedAt);
    const resultAfterInstall = observation?.preflight.result;
    expect(
      resultAfterInstall?.ok && resultAfterInstall.facts.tools?.find((tool) => tool.id === "git"),
    ).toEqual({ id: "git", state: "ready", signIn: "unknown" });
  } finally {
    await fixture.dispose();
  }
});

test("an already-ready Git install fails when the scoped result cannot update the checklist", async () => {
  const fixture = await restartedBrewHost();
  try {
    const entry = fixture.checked.hosts[0];
    const inspected = entry?.observation?.preflight.result;
    if (!entry || !inspected?.ok) throw new Error("Missing fixture facts");
    fixture.run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
    const failed = await fixture.hosts.action({
      action: "preflight",
      host: entry.host,
      codeFolder: entry.codeFolder,
    });
    expect(failed.preflight?.result.ok).toBe(false);
    fixture.run.mockResolvedValueOnce({
      ok: true,
      facts: {
        ...inspected.facts,
        tools: [{ id: "git", state: "ready", signIn: "unknown" }],
      },
    });

    const launch = vi.fn(() => Promise.resolve("unexpected-install"));
    await expect(
      fixture.hosts.action(
        { action: "recipe", host: entry.host, tool: "git", operation: "install" },
        undefined,
        launch,
      ),
    ).rejects.toThrow("Unable to update host tool");
    expect(launch).not.toHaveBeenCalled();
    expect(fixture.store.get().registeredHosts?.[0]?.observation).toEqual(
      failed.hosts[0]?.observation,
    );
  } finally {
    await fixture.dispose();
  }
});

test.each(["failed", "absent"])(
  "an already-ready Git install saves the newest checklist when the saved check is %s",
  async (savedCheck) => {
    const fixture = await restartedBrewHost();
    try {
      const entry = fixture.checked.hosts[0];
      const inspected = entry?.observation?.preflight.result;
      if (!entry || !inspected?.ok) throw new Error("Missing fixture facts");
      const check = { action: "preflight", host: entry.host, codeFolder: entry.codeFolder };
      if (savedCheck === "failed") {
        fixture.run.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
        const failed = await fixture.hosts.action(check);
        expect(failed.hosts[0]?.observation?.preflight.result.ok).toBe(false);
      } else {
        await fixture.store.update({
          registeredHosts: [{ host: entry.host, codeFolder: entry.codeFolder }],
        });
      }
      const savedBefore = fixture.store.get().registeredHosts?.[0]?.observation;
      vi.spyOn(fixture.store, "update").mockRejectedValueOnce(new Error("Fixture refused save"));
      fixture.run.mockResolvedValueOnce(inspected);
      const checked = await fixture.hosts.action(check);
      const live = checked.hosts[0]?.checklist;
      expect(live).toMatchObject({ saveFailed: true, preflight: { result: { ok: true } } });
      expect(checked.hosts[0]?.observation).toEqual(savedBefore);

      const ready = { id: "git", state: "ready", signIn: "unknown" } as const;
      fixture.run.mockResolvedValueOnce({
        ok: true,
        facts: { ...inspected.facts, tools: [ready] },
      });
      const launch = vi.fn(() => Promise.resolve("unexpected-install"));
      const reply = await fixture.hosts.action(
        { action: "recipe", host: entry.host, tool: "git", operation: "install" },
        undefined,
        launch,
      );

      expect(reply.recipeFailure).toBeUndefined();
      expect(reply.recipeSession).toBeUndefined();
      expect(launch).not.toHaveBeenCalled();
      const reopened = await SettingsStore.open(fixture.root);
      const saved = reopened.get().registeredHosts?.[0]?.observation;
      expect(saved?.preflight).toMatchObject({
        sshRevision: live?.preflight.sshRevision,
        result: { ok: true, facts: { tools: [ready, inspected.facts.tools?.[1]] } },
      });
      expect(reply.hosts[0]?.observation).toEqual(saved);
      expect(reply.hosts[0]?.checklist).toBeUndefined();
      if (savedBefore) expect(saved?.checkedAt).toBe(savedBefore.checkedAt);
    } finally {
      await fixture.dispose();
    }
  },
);

test("an already-ready Git install rejects when the profile writer skips the row", async () => {
  const fixture = await restartedBrewHost();
  try {
    const entry = fixture.checked.hosts[0];
    const inspected = entry?.observation?.preflight.result;
    if (!entry || !inspected?.ok) throw new Error("Missing fixture facts");
    fixture.run.mockResolvedValueOnce({
      ok: true,
      facts: {
        ...inspected.facts,
        tools: [{ id: "git", state: "ready", signIn: "unknown" }],
      },
    });
    vi.spyOn(fixture.store, "update").mockResolvedValueOnce(fixture.store.get());
    await expect(
      fixture.hosts.action({
        action: "recipe",
        host: entry.host,
        tool: "git",
        operation: "install",
      }),
    ).rejects.toThrow("Unable to update host tool");
    expect(fixture.store.get().registeredHosts?.[0]?.observation).toEqual(entry.observation);
  } finally {
    await fixture.dispose();
  }
});

test.each(["before", "during"])(
  "a newer unsaved full check supersedes a queued ready Git result %s its retry",
  async (ordering) => {
    const fixture = await restartedBrewHost();
    const release = Promise.withResolvers<undefined>();
    const gitState = (result: HostResult | undefined) =>
      result?.ok ? result.facts.tools?.find((tool) => tool.id === "git")?.state : undefined;
    try {
      const entry = fixture.checked.hosts[0];
      const missing = entry?.observation?.preflight.result;
      if (!entry || !missing?.ok) throw new Error("Missing fixture facts");
      const save = fixture.store.update.bind(fixture.store);
      const writes = vi.spyOn(fixture.store, "update");
      writes.mockRejectedValueOnce(new Error("Fixture refused the ready row"));
      fixture.run.mockResolvedValueOnce({
        ok: true,
        facts: {
          ...missing.facts,
          tools: [{ id: "git", state: "ready", signIn: "unknown" }],
        },
      });
      await expect(
        fixture.hosts.action({
          action: "recipe",
          host: entry.host,
          tool: "git",
          operation: "install",
        }),
      ).rejects.toThrow("Unable to update host tool");

      const entered = Promise.withResolvers<undefined>();
      const list = () => fixture.hosts.action({ action: "list" });
      const startRetry = async () => {
        writes.mockImplementationOnce(async (patch, canCommit) => {
          entered.resolve(undefined);
          await release.promise;
          return save(patch, canCommit);
        });
        return list();
      };
      const retrying = ordering === "during" ? startRetry() : undefined;
      if (retrying) await entered.promise;

      writes.mockRejectedValueOnce(new Error("Fixture refused the newer full check"));
      const checking = fixture.hosts.action({
        action: "preflight",
        host: entry.host,
        codeFolder: entry.codeFolder,
      });
      if (retrying) {
        await vi.waitFor(() => {
          expect(gitState(fixture.hosts.state().hosts[0]?.checklist?.preflight.result)).toBe(
            "missing",
          );
        });
        release.resolve(undefined);
        await retrying;
      }
      const checked = await checking;
      expect(checked.preflightSaveFailed).toBe(true);
      expect(gitState(checked.preflight?.result)).toBe("missing");

      fixture.run.mockClear();
      writes.mockClear();
      const listed = await list();
      expect(fixture.run).not.toHaveBeenCalled();
      expect(listed.hosts[0]?.rowFailures).toBeUndefined();
      expect(listed.hosts[0]?.checklist).toEqual(checked.hosts[0]?.checklist);
      expect(listed.hosts[0]?.observation).toEqual(entry.observation);
      expect(writes).not.toHaveBeenCalled();
    } finally {
      release.resolve(undefined);
      await fixture.dispose();
    }
  },
);

test("an already-ready Codex install preserves saved approvals and details from the prior check", async () => {
  const fixture = await restartedBrewHost();
  try {
    const entry = fixture.checked.hosts[0];
    const observation = entry?.observation;
    const inspected = observation?.preflight.result;
    if (!entry || !observation || !inspected?.ok) throw new Error("Missing fixture facts");
    const codex = {
      id: "codex",
      state: "ready",
      signIn: "signed-out",
      codexApprovals: "may-prompt",
      details: { path: "/fixture/codex", version: "0.1.0", capabilities: ["Hooks"] },
    } as const;
    await fixture.store.update({
      registeredHosts: [
        {
          ...entry,
          observation: {
            ...observation,
            preflight: {
              ...observation.preflight,
              result: { ok: true, facts: { ...inspected.facts, agents: [codex] } },
            },
          },
        },
      ],
    });
    fixture.run.mockResolvedValueOnce(inspected);
    const launch = vi.fn(() => Promise.resolve("unexpected-install"));
    await fixture.hosts.action(
      { action: "recipe", host: entry.host, tool: "codex", operation: "install" },
      undefined,
      launch,
    );
    expect(launch).not.toHaveBeenCalled();
    expect(fixture.run).toHaveBeenCalledOnce();
    const listed = await fixture.hosts.action({ action: "list" });
    const saved = listed.hosts[0]?.observation?.preflight.result;
    expect(saved?.ok && saved.facts.agents).toContainEqual(codex);
    const reloaded = await fixture.hosts.action({
      action: "reload",
      host: entry.host,
      target: { kind: "tool", tool: "codex" },
    });
    expect(reloaded.viewRevision).toBeGreaterThan(listed.viewRevision ?? 0);
    const refreshed = reloaded.preflight?.result;
    expect(refreshed?.ok && refreshed.facts.agents).toContainEqual({
      ...codex,
      codexApprovals: "unknown",
    });
  } finally {
    await fixture.dispose();
  }
});

test("returning from recipes refreshes only the selected tool and sign-in without advancing Last checked", async () => {
  const fixture = await restartedBrewHost();
  try {
    const before = fixture.checked.hosts[0]?.observation;
    const launch = vi.fn(() => Promise.resolve());
    await fixture.hosts.action(
      { action: "recipe", host: "mac-fixture", tool: "git", operation: "install" },
      undefined,
      launch,
    );
    expect(launch).toHaveBeenCalledTimes(1);
    fixture.run.mockClear();
    const listed = await fixture.hosts.action({ action: "list" });
    expect(
      fixture.run.mock.calls.map(([, request]) =>
        request.operation === "inspect" ? request.target : request.operation,
      ),
    ).toEqual([{ kind: "tool", tool: "git" }]);
    expect(listed.hosts[0]?.observation?.checkedAt).toBe(before?.checkedAt);
    fixture.run.mockClear();
    await fixture.hosts.action({ action: "list" });
    expect(fixture.run).not.toHaveBeenCalled();
  } finally {
    await fixture.dispose();
  }
});

test("explicit full checks supply sidebar locations without a second repository inspection", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  const checked = await hosts.action({
    action: "preflight",
    host: "worker",
    codeFolder: facts.codeFolder,
  });
  run.mockClear();
  const sidebar = await hosts.locationsForSidebar();
  expect(sidebar.locations).toEqual(
    checked.preflight?.repositories.map((repo) => ({
      host: "worker",
      repository: repo.repository,
      result: repo.checkout,
    })),
  );
  expect(run).not.toHaveBeenCalled();
});

test("a seeded sidebar cache notices repository registration during a host check", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  let added = false;
  run.mockImplementation((_host, request) => {
    if (request.operation === "origin" && !added) {
      added = true;
      repositories.push({ path: "/local/new", name: "new" });
    }
    return Promise.resolve({ ok: true, facts });
  });
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  run.mockClear();
  await hosts.locationsForSidebar();
  expect(run.mock.calls.filter(([, request]) => request.operation === "repository")).toHaveLength(
    2,
  );
});

test.each(["preflight", "refresh", "change-folder", "create-folder", "reload"] as const)(
  "rename saves while %s is pending and survives its reply",
  async (action) => {
    settings.registeredHosts = [{ host: "worker", codeFolder: "~/code" }];
    if (action === "reload") {
      run.mockResolvedValueOnce({
        ok: true,
        facts: { ...facts, tools: [{ id: "git", state: "ready", signIn: "unknown" }] },
      });
      await hosts.action({ action: "preflight", host: "worker", codeFolder: "~/code" });
    }
    let finish: ((result: HostResult) => void) | undefined;
    run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const check = hosts.action({
      action,
      host: "worker",
      ...(action === "preflight" || action === "change-folder" ? { codeFolder: "~/code" } : {}),
      ...(action === "reload" ? { target: { kind: "tool", tool: "git" } } : {}),
    });
    await vi.waitFor(() => {
      expect(finish).toBeDefined();
    });
    await hosts.action({ action: "rename", host: "worker", nickname: "During check" });
    expect(settings.registeredHosts[0]?.nickname).toBe("During check");
    finish?.({ ok: true, facts });
    const reply = await check;
    expect(reply.hosts[0]?.nickname).toBe("During check");
    expect(settings.registeredHosts[0]?.nickname).toBe("During check");
  },
);

test("enrollment validates optional nicknames and saves them only with enrollment", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code", nickname: "" });
  expect(settings.registeredHosts?.[0]?.nickname).toBeUndefined();
  await hosts.action({
    action: "add",
    host: "second",
    codeFolder: "~/code",
    nickname: "Build box",
  });
  expect(settings.registeredHosts?.[1]?.nickname).toBe("Build box");
  const calls = run.mock.calls.length;
  await expect(
    hosts.action({ action: "add", host: "third", codeFolder: "~/code", nickname: "BUILD BOX" }),
  ).rejects.toThrow("Name already used");
  await expect(
    hosts.action({ action: "add", host: "third", codeFolder: "~/code", nickname: " bad " }),
  ).rejects.toThrow("Invalid host action");
  expect(run).toHaveBeenCalledTimes(calls);
  run.mockResolvedValueOnce({ ok: false, reason: "invalid-reply" });
  await hosts.action({ action: "add", host: "third", codeFolder: "~/code", nickname: "Third" });
  expect(settings.registeredHosts).toHaveLength(2);
});

test("enrollment revalidates a nickname claimed during inspection and preserves concurrent renames", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: "~/code" }];
  let finish: ((result: HostResult) => void) | undefined;
  run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const add = hosts.action({
    action: "add",
    host: "second",
    codeFolder: "~/code",
    nickname: "Claimed",
  });
  const rejected = expect(add).rejects.toThrow("Name already used");
  await vi.waitFor(() => {
    expect(finish).toBeDefined();
  });
  await hosts.action({ action: "rename", host: "worker", nickname: "Claimed" });
  finish?.({ ok: true, facts });
  await rejected;
  expect(settings.registeredHosts).toEqual([
    { host: "worker", codeFolder: "~/code", nickname: "Claimed" },
  ]);
});

test("stale queued tool rows do not fail list or discard another host's queued rows", async () => {
  const fixture = await restartedBrewHost();
  try {
    await fixture.store.update({
      registeredHosts: [
        ...(fixture.store.get().registeredHosts ?? []),
        { host: "other", codeFolder: "/Users/fixture/foom" },
      ],
    });
    const launch = vi.fn(() => Promise.resolve());
    for (const [host, tool] of [
      ["mac-fixture", "codex"],
      ["other", "gh"],
    ])
      await fixture.hosts.action(
        { action: "recipe", host, tool, operation: "install" },
        undefined,
        launch,
      );
    expect(launch).toHaveBeenCalledTimes(2);
    await fixture.store.update({ agents: { ...fixture.store.get().agents, codex: false } });
    fixture.run.mockClear();
    const listed = await fixture.hosts.action({ action: "list" });
    expect(listed.hosts).toHaveLength(2);
    expect(
      fixture.run.mock.calls.map(([host, request]) => ({
        host,
        target: request.operation === "inspect" ? request.target : undefined,
      })),
    ).toEqual([
      { host: "other", target: { kind: "tool", tool: "gh" } },
      { host: "other", target: { kind: "sign-in", tool: "gh" } },
    ]);
    fixture.run.mockClear();
    await fixture.hosts.action({ action: "list" });
    expect(fixture.run).not.toHaveBeenCalled();
  } finally {
    await fixture.dispose();
  }
});

test("removed repositories drop queued trust rows without failing list", async () => {
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  await hosts.action({ action: "add", host: "worker", codeFolder: facts.codeFolder });
  const launch = vi.fn(() => Promise.resolve());
  await hosts.action(
    { action: "trust-origin", host: "worker", repository: "/local/repo", endpoint: forgeEndpoint },
    undefined,
    launch,
  );
  expect(launch).toHaveBeenCalledTimes(1);
  repositories = [];
  run.mockClear();
  const listed = await hosts.action({ action: "list" });
  expect(listed.hosts).toHaveLength(1);
  expect(run).not.toHaveBeenCalled();
});

test.each(["preflight", "change-folder", "create-folder", "clone"] as const)(
  "%s cannot prime a partial sidebar cache that hides another host's checkout",
  async (action) => {
    run.mockImplementation((host, request) =>
      Promise.resolve({
        ok: true,
        facts: { ...facts, codeFolder: `/home/${host}/code` },
        ...(request.operation === "repository" || request.operation === "clone"
          ? {
              checkout: {
                path: `/home/${host}/code/${request.directory}`,
                state: "clean" as const,
              },
            }
          : {}),
      }),
    );
    for (const host of ["worker", "other"])
      await hosts.action({ action: "add", host, codeFolder: `/home/${host}/code` });
    await hosts.action({
      action,
      host: "worker",
      ...(action === "preflight" || action === "change-folder"
        ? { codeFolder: "/home/worker/code" }
        : {}),
      ...(action === "clone" ? { repository: "/local/repo" } : {}),
    });
    run.mockClear();
    const sidebar = await hosts.locationsForSidebar();
    const other = sidebar.locations.find(
      (entry) => entry.host === "other" && entry.repository === "/local/repo",
    );
    expect(other?.result.ok).toBe(true);
    if (!other?.result.ok) throw new Error("Expected the other host's checkout");
    expect(other.result.checkout?.path).toMatch(/^\/home\/other\/code\/repository-/u);
    expect(other.result.checkout?.state).toBe("clean");
    expect(
      run.mock.calls.some(
        ([host, request]) => host === "other" && request.operation === "repository",
      ),
    ).toBe(true);
  },
);

test("a cold clone seed cannot hide the acting host's other repositories", async () => {
  repositories.push({ path: "/local/two", name: "two" });
  run.mockImplementation((_host, request) =>
    Promise.resolve({
      ok: true,
      facts,
      ...(request.operation === "clone" || request.operation === "repository"
        ? {
            checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "clean" as const },
          }
        : {}),
    }),
  );
  await hosts.action({ action: "add", host: "worker", codeFolder: facts.codeFolder });
  await hosts.action({ action: "clone", host: "worker", repository: "/local/repo" });
  run.mockClear();
  const sidebar = await hosts.locationsForSidebar();
  expect(sidebar.locations.map((entry) => entry.repository)).toEqual(["/local/repo", "/local/two"]);
  expect(run.mock.calls.filter(([, request]) => request.operation === "repository")).toHaveLength(
    2,
  );
});

test.each(["same-host", "other-host"])(
  "a clone seed cannot renew untouched %s location data",
  async (scenario) => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      if (scenario === "same-host") repositories.push({ path: "/local/two", name: "two" });
      run.mockImplementation((host, request) =>
        Promise.resolve({
          ok: true,
          facts: { ...facts, codeFolder: `/home/${host}/code` },
          ...(request.operation === "clone" || request.operation === "repository"
            ? {
                checkout: {
                  path: `/home/${host}/code/${request.directory}`,
                  state: "clean" as const,
                },
              }
            : {}),
        }),
      );
      for (const host of scenario === "other-host" ? ["worker", "other"] : ["worker"])
        await hosts.action({ action: "add", host, codeFolder: `/home/${host}/code` });
      await hosts.locationsForSidebar();
      now = 3_600_000;
      await hosts.action({ action: "clone", host: "worker", repository: "/local/repo" });
      run.mockClear();
      await hosts.locationsForSidebar();
      expect(
        run.mock.calls.some(
          ([host, request]) =>
            request.operation === "repository" &&
            (scenario === "other-host" ? host === "other" : true),
        ),
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  },
);

test("a queued row profile write failure is visible and saves its known result on retry", async () => {
  const fixture = await restartedBrewHost();
  try {
    await fixture.hosts.action(
      { action: "recipe", host: "mac-fixture", tool: "gh", operation: "install" },
      undefined,
      () => Promise.resolve(),
    );
    const failure = new Error("fixture profile write refused");
    const update = vi.spyOn(fixture.store, "update").mockRejectedValueOnce(failure);
    fixture.run.mockClear();
    const listed = await fixture.hosts.action({ action: "list" });
    expect(listed.hosts[0]?.rowFailures).toEqual([
      { target: { kind: "tool", tool: "gh" }, reason: "save-failed" },
    ]);
    update.mockRestore();
    fixture.run.mockClear();
    await fixture.hosts.action({ action: "list" });
    expect(fixture.run).not.toHaveBeenCalled();
    expect((await fixture.hosts.action({ action: "list" })).hosts[0]?.rowFailures).toBeUndefined();
  } finally {
    await fixture.dispose();
  }
});

test.skipIf(process.platform === "win32")(
  "read-only queued saves keep saved hosts readable and reuse known row results",
  async () => {
    const fixture = await restartedBrewHost();
    try {
      const original = fixture.store.get().registeredHosts?.[0];
      if (!original) throw new Error("Missing fixture host");
      await fixture.store.update({ registeredHosts: [original, { ...original, host: "other" }] });
      for (const [host, tool] of [
        ["mac-fixture", "gh"],
        ["other", "git"],
      ])
        await fixture.hosts.action(
          { action: "recipe", host, tool, operation: "install" },
          undefined,
          () => Promise.resolve(),
        );
      await chmod(fixture.root, 0o555);
      fixture.run.mockClear();
      for (let attempt = 0; attempt < 4; attempt++) {
        const state = await fixture.hosts.action({ action: "list" });
        expect(state.hosts).toHaveLength(2);
        expect(state.hosts[0]?.observation).toEqual(original.observation);
      }
      expect(
        fixture.run.mock.calls.map(([host, request]) => ({
          host,
          target: request.operation === "inspect" ? request.target : undefined,
        })),
      ).toEqual([
        { host: "mac-fixture", target: { kind: "tool", tool: "gh" } },
        { host: "mac-fixture", target: { kind: "sign-in", tool: "gh" } },
        { host: "other", target: { kind: "tool", tool: "git" } },
      ]);
      await chmod(fixture.root, 0o700);
      fixture.run.mockClear();
      await fixture.hosts.action({ action: "list" });
      expect(fixture.run).not.toHaveBeenCalled();
    } finally {
      await chmod(fixture.root, 0o700);
      await fixture.dispose();
    }
  },
);

test("a folder's Not checked locations do not stand in for real sidebar checkout reads", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: facts.codeFolder });
  run.mockResolvedValue({ ok: true, facts: { ...facts, codeFolder: "/home/worker/new" } });
  run.mockClear();
  await hosts.action({ action: "change-folder", host: "worker", codeFolder: "/home/worker/new" });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.lastCall?.[1].operation).toBe("inspect");
  run.mockImplementation((_host, request) =>
    Promise.resolve({
      ok: true,
      facts: { ...facts, codeFolder: "/home/worker/new" },
      ...(request.operation === "repository"
        ? { checkout: { path: `/home/worker/new/${request.directory}`, state: "clean" as const } }
        : {}),
    }),
  );
  run.mockClear();
  const sidebar = await hosts.locationsForSidebar();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.lastCall?.[1].operation).toBe("repository");
  const location = sidebar.locations[0]?.result;
  expect(location?.ok && location.checkout?.state).toBe("clean");
});

test("consecutive recipes merge and deduplicate pending rows on the same host", async () => {
  const fixture = await restartedBrewHost();
  try {
    for (const tool of ["gh", "git", "gh"])
      await fixture.hosts.action(
        { action: "recipe", host: "mac-fixture", tool, operation: "install" },
        undefined,
        () => Promise.resolve(),
      );
    fixture.run.mockClear();
    await fixture.hosts.action({ action: "list" });
    expect(
      fixture.run.mock.calls.map(([, request]) =>
        request.operation === "inspect" ? request.target : request.operation,
      ),
    ).toEqual([
      { kind: "tool", tool: "gh" },
      { kind: "sign-in", tool: "gh" },
      { kind: "tool", tool: "git" },
    ]);
  } finally {
    await fixture.dispose();
  }
});

test("an unsaved queued observation is dropped if its tool becomes disabled before retry", async () => {
  const fixture = await restartedBrewHost();
  try {
    await fixture.hosts.action(
      { action: "recipe", host: "mac-fixture", tool: "codex", operation: "install" },
      undefined,
      () => Promise.resolve(),
    );
    const update = vi
      .spyOn(fixture.store, "update")
      .mockRejectedValueOnce(new Error("fixture disk refused"));
    const failed = await fixture.hosts.action({ action: "list" });
    expect(failed.hosts[0]?.rowFailures).toHaveLength(1);
    update.mockRestore();
    await fixture.store.update({ agents: { ...fixture.store.get().agents, codex: false } });
    fixture.run.mockClear();
    const retried = await fixture.hosts.action({ action: "list" });
    expect(retried.hosts[0]?.rowFailures).toBeUndefined();
    expect(fixture.run).not.toHaveBeenCalled();
  } finally {
    await fixture.dispose();
  }
});

test.skipIf(process.platform === "win32")(
  "a newer explicit reload failure supersedes older queued persistence",
  async () => {
    const fixture = await restartedBrewHost();
    try {
      await fixture.hosts.action(
        { action: "recipe", host: "mac-fixture", tool: "gh", operation: "install" },
        undefined,
        () => Promise.resolve(),
      );
      await chmod(fixture.root, 0o555);
      await fixture.hosts.action({ action: "list" });
      const original = fixture.checked.preflight?.result;
      if (!original?.ok) throw new Error("Missing fixture facts");
      fixture.run.mockResolvedValue({
        ok: true,
        facts: {
          ...original.facts,
          tools: (original.facts.tools ?? []).map((tool) =>
            tool.id === "gh" ? { ...tool, state: "missing" as const } : tool,
          ),
        },
      });
      await expect(
        fixture.hosts.action({
          action: "reload",
          host: "mac-fixture",
          target: { kind: "tool", tool: "gh" },
        }),
      ).rejects.toThrow();
      await chmod(fixture.root, 0o700);
      fixture.run.mockClear();
      const retried = await fixture.hosts.action({ action: "list" });
      const result = retried.hosts[0]?.observation?.preflight.result;
      expect(result?.ok && result.facts.tools?.find((tool) => tool.id === "gh")?.state).toBe(
        "missing",
      );
      expect(
        fixture.run.mock.calls.map(([, request]) =>
          request.operation === "inspect" ? request.target : request.operation,
        ),
      ).toEqual([{ kind: "tool", tool: "gh" }]);
      expect(retried.hosts[0]?.rowFailures).toBeUndefined();
      expect(retried.hosts[0]?.observation?.checkedAt).toBe(
        fixture.checked.hosts[0]?.observation?.checkedAt,
      );
      fixture.run.mockClear();
      await fixture.hosts.action({ action: "list" });
      expect(fixture.run).not.toHaveBeenCalled();
    } finally {
      await chmod(fixture.root, 0o700);
      await fixture.dispose();
    }
  },
);

test("a failed explicit check preserves the last successful agent facts for display only", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  const previous = settings.registeredHosts?.[0]?.observation;
  run.mockResolvedValue({ ok: false, reason: "unreachable" });
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  expect(settings.registeredHosts?.[0]?.observation?.lastAgents).toEqual({
    checkedAt: previous?.checkedAt,
    result: previous?.preflight.result,
  });
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  expect(settings.registeredHosts?.[0]?.observation?.lastAgents?.checkedAt).toBe(
    previous?.checkedAt,
  );
  run.mockResolvedValue({ ok: true, facts });
  await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  expect(settings.registeredHosts?.[0]?.observation?.lastAgents).toBeUndefined();
});

test("remote plugin mutation requires its own trusted confirmation and never installs silently", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  const launch = vi.fn();
  const confirm = vi.fn(() => Promise.resolve(false));
  const action = {
    action: "recipe",
    host: "worker",
    tool: "agy",
    operation: "install-plugin",
  } as const;
  const owner = new Hosts(store, () => repositories, "0.1.0", run, "profile");
  await owner.action(action, confirm, launch);
  expect(launch).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Install Foom plugin on host?", subject: "worker" }),
  );
  confirm.mockResolvedValue(true);
  run.mockResolvedValue({
    ok: true,
    facts: {
      ...facts,
      requirements: { distro: "debian", libc: "supported", packageManager: "apt" },
    },
  });
  const installed = await owner.action(action, confirm, launch);
  expect(installed.hosts[0]?.recipes?.find((recipe) => recipe.tool === "agy")?.pluginInstall).toBe(
    true,
  );
  expect(launch.mock.calls).toMatchObject([
    [{ host: "worker", recipe: { tool: "agy", action: "install-plugin" } }, expect.any(Function)],
  ]);
});

test("registered preflight refuses removed hosts at dispatch without remote inspection", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  await hosts.action({ action: "remove", host: "worker" });
  run.mockClear();
  await expect(
    hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(run).not.toHaveBeenCalled();
});

test("a queued registered preflight rechecks registration after removal", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  const removal = hosts.action({ action: "remove", host: "worker" });
  const check = hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
  await expect(check).rejects.toMatchObject({ code: "not_found" });
  await removal;
  expect(run).not.toHaveBeenCalled();
});

test("first-use launch and worktree creation share one absent checkout preparation", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  const clone = Promise.withResolvers<HostResult>();
  let directory = "";
  run.mockImplementation((_host, request) => {
    if (request.operation === "repository") {
      directory = request.directory;
      return Promise.resolve({
        ok: true,
        facts,
        checkout: { path: `${facts.codeFolder}/${directory}`, state: "absent" },
      });
    }
    if (request.operation === "clone") return clone.promise;
    if (request.operation === "create-worktree")
      return Promise.resolve({
        ok: true,
        facts,
        worktree: {
          path: `${facts.codeFolder}/.foom-worktree-new`,
          branch: "new",
          identity: "a".repeat(64),
          changes: "",
        },
      });
    throw new Error("Unexpected request");
  });
  const target = hosts.repositoryTarget("worker", "/local/repo");
  const tree = hosts.worktree("worker", "/local/repo", {
    operation: "create-worktree",
    branch: "new",
  });
  await vi.waitFor(() => {
    expect(run.mock.calls.filter(([, request]) => request.operation === "clone")).toHaveLength(1);
  });
  clone.resolve({
    ok: true,
    facts,
    checkout: { path: `${facts.codeFolder}/${directory}`, state: "clean" },
  });
  expect((await target).machine?.repository?.directory).toBe(directory);
  expect((await tree).branch).toBe("new");
  expect(run.mock.calls.filter(([, request]) => request.operation === "clone")).toHaveLength(1);
});

test.each([
  "origin-auth",
  "origin-host-key",
  "origin-unreachable",
  "timed-out",
  "checkout-invalid",
] as const)(
  "automatic clone reports %s to launch and worktree callers without dispatching creation",
  async (reason) => {
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
    run.mockImplementation((_host, request) =>
      Promise.resolve(
        request.operation === "repository"
          ? {
              ok: true,
              facts,
              checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "absent" },
            }
          : { ok: false, reason },
      ),
    );
    await expect(hosts.repositoryTarget("worker", "/local/repo")).rejects.toMatchObject({ reason });
    await expect(
      hosts.worktree("worker", "/local/repo", { operation: "create-worktree", branch: "new" }),
    ).rejects.toMatchObject({ reason });
    expect(run.mock.calls.every(([, request]) => request.operation !== "create-worktree")).toBe(
      true,
    );
  },
);

test.each(["origin", "repository", "folder"] as const)(
  "first-use preparation rechecks %s before cloning and after its reply",
  async (change) => {
    for (const phase of ["inspect", "clone"] as const) {
      repositories = [{ path: "/local/repo", name: "repo" }];
      settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
      mock.execute.mockResolvedValue({ stdout: "git@forge.test:me/repo.git" });
      hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
      const held = Promise.withResolvers<HostResult>();
      let directory = "";
      run.mockReset().mockImplementation((_host, request) => {
        if (request.operation !== "repository" && request.operation !== "clone")
          throw new Error("Unexpected mutation");
        directory = request.directory;
        if (
          (phase === "inspect" && request.operation === "repository") ||
          (phase === "clone" && request.operation === "clone")
        )
          return held.promise;
        return Promise.resolve({
          ok: true,
          facts,
          checkout: { path: `${facts.codeFolder}/${directory}`, state: "absent" },
        });
      });
      const result = hosts.worktree("worker", "/local/repo", {
        operation: "create-worktree",
        branch: "new",
      });
      const rejected = expect(result).rejects.toThrow();
      await vi.waitFor(() => {
        expect(
          run.mock.calls.some(
            ([, request]) => request.operation === (phase === "inspect" ? "repository" : "clone"),
          ),
        ).toBe(true);
      });
      if (change === "origin")
        mock.execute.mockResolvedValue({ stdout: "git@forge.test:other/repo.git" });
      if (change === "repository") repositories = [];
      if (change === "folder")
        settings.registeredHosts = [{ host: "worker", codeFolder: "/changed" }];
      held.resolve({
        ok: true,
        facts,
        checkout: {
          path: `${facts.codeFolder}/${directory}`,
          state: phase === "inspect" ? "absent" : "clean",
        },
      });
      await rejected;
      expect(run.mock.calls.filter(([, request]) => request.operation === "clone")).toHaveLength(
        phase === "inspect" ? 0 : 1,
      );
      hosts.dispose();
    }
  },
);

test("native recipe completion automatically rechecks only its tool", async () => {
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
  run.mockResolvedValue({
    ok: true,
    facts: {
      ...facts,
      requirements: { distro: "debian", libc: "supported", packageManager: "apt" },
    },
  });
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  let finished = () => {};
  const state = await hosts.action(
    { action: "recipe", host: "worker", tool: "git", operation: "install" },
    undefined,
    (_target, callback) => {
      finished = callback ?? (() => {});
      return Promise.resolve("recipe");
    },
  );
  expect(state.recipeSession).toBe("recipe");
  run.mockClear();
  finished();
  await hosts.action({ action: "list" });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[1]).toMatchObject({
    operation: "inspect",
    target: { kind: "tool", tool: "git" },
  });
});

test("a second recipe exit during a row refresh retains its newly queued targets", async () => {
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
  const result = {
    ok: true as const,
    facts: {
      ...facts,
      requirements: {
        distro: "debian" as const,
        libc: "supported" as const,
        packageManager: "apt" as const,
      },
    },
  };
  run.mockResolvedValue(result);
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  const completions: (() => void)[] = [];
  const launch = (_target: unknown, finished?: () => void) => {
    if (finished) completions.push(finished);
    return Promise.resolve("recipe");
  };
  await hosts.action(
    { action: "recipe", host: "worker", tool: "git", operation: "install" },
    undefined,
    launch,
  );
  await hosts.action(
    { action: "recipe", host: "worker", tool: "gh", operation: "sign-in" },
    undefined,
    launch,
  );
  let release = () => {};
  run.mockClear();
  run.mockImplementationOnce(
    () =>
      new Promise<HostResult>((resolve) => {
        release = () => {
          resolve(result);
        };
      }),
  );
  completions[0]?.();
  await vi.waitFor(() => {
    expect(run).toHaveBeenCalledOnce();
  });
  completions[1]?.();
  release();
  await hosts.action({ action: "list" });
  await vi.waitFor(() => {
    expect(run).toHaveBeenCalledTimes(2);
  });
  expect(
    run.mock.calls.map((call) => (call[1].operation === "inspect" ? call[1].target : undefined)),
  ).toEqual([
    { kind: "tool", tool: "git" },
    { kind: "sign-in", tool: "gh" },
  ]);
});

test.each(["folder", "host", "repository", "authority"] as const)(
  "clone dispatch rechecks %s after origin reads and provider preparation",
  async (change) => {
    const origin = "git@forge.test:me/repo.git";
    for (const phase of ["third-origin", "fourth-origin", "providers"] as const) {
      repositories = [{ path: "/local/repo", name: "repo" }];
      settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
      hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
      const reading = Promise.withResolvers<{ stdout: string }>();
      const preparing = Promise.withResolvers<undefined>();
      let reads = 0;
      let validations = 0;
      mock.execute.mockReset().mockImplementation(() => {
        reads++;
        return reads === (phase === "third-origin" ? 3 : phase === "fourth-origin" ? 4 : -1)
          ? reading.promise
          : Promise.resolve({ stdout: origin });
      });
      settings.agents = { ...settings.agents, "guard-fixture": true };
      const base = agentProvider("claude");
      replaceConfigProviders([
        {
          ...base,
          id: "guard-fixture",
          origin: "config",
          model: { ...base.model, id: "guard-fixture" },
          validate: () => {
            validations++;
            return phase === "providers" && validations === 2
              ? preparing.promise
              : Promise.resolve();
          },
        },
      ]);
      run.mockReset().mockImplementation((_host, request) =>
        Promise.resolve(
          request.operation === "repository"
            ? {
                ok: true,
                facts,
                checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "absent" },
              }
            : { ok: false, reason: "origin-auth" },
        ),
      );
      try {
        let authorized = true;
        const authorize = async () => {
          await Promise.resolve();
          if (!authorized) throw new Error("Checkout proof changed");
        };
        const pending = hosts
          .repositoryTarget("worker", "/local/repo", change === "authority" ? authorize : undefined)
          .catch(() => undefined);
        await vi.waitFor(() => {
          expect(phase === "providers" ? validations : reads).toBe(
            phase === "third-origin" ? 3 : phase === "fourth-origin" ? 4 : 2,
          );
        });
        if (change === "folder")
          settings.registeredHosts = [{ host: "worker", codeFolder: "/approved-new" }];
        if (change === "host") settings.registeredHosts = [];
        if (change === "repository") repositories = [];
        if (change === "authority") authorized = false;
        reading.resolve({ stdout: origin });
        preparing.resolve(undefined);
        expect(await pending).toBeUndefined();
        expect(run.mock.calls.filter(([, request]) => request.operation === "clone")).toHaveLength(
          0,
        );
      } finally {
        reading.resolve({ stdout: origin });
        preparing.resolve(undefined);
        replaceConfigProviders([]);
        hosts.dispose();
      }
    }
  },
);

test("clone dispatch refuses an origin changed by its final asynchronous read", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  let reads = 0;
  mock.execute.mockImplementation(() =>
    Promise.resolve({
      stdout: ++reads === 4 ? "git@forge.test:other/repo.git" : "git@forge.test:me/repo.git",
    }),
  );
  run.mockImplementation((_host, request) =>
    Promise.resolve(
      request.operation === "repository"
        ? {
            ok: true,
            facts,
            checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "absent" },
          }
        : { ok: false, reason: "origin-auth" },
    ),
  );
  await expect(hosts.repositoryTarget("worker", "/local/repo")).rejects.toThrow();
  expect(run.mock.calls.filter(([, request]) => request.operation === "clone")).toHaveLength(0);
});

test("host removal awaits session inventory repair after forgetting registration and supports unsubscribe", async () => {
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  const gate = Promise.withResolvers<undefined>();
  const repair = vi.fn((host: string) => {
    expect(host).toBe("worker");
    expect(settings.registeredHosts).toEqual([]);
    return gate.promise;
  });
  const unsubscribe = hosts.onRemoved(repair);
  const removal = hosts.action({ action: "remove", host: "worker" });
  await vi.waitFor(() => {
    expect(repair).toHaveBeenCalledOnce();
  });
  let settled = false;
  void removal.then(() => {
    settled = true;
  });
  expect(settled).toBe(false);
  gate.resolve(undefined);
  await removal;
  unsubscribe();
  await hosts.action({ action: "add", host: "worker", codeFolder: "~/code" });
  await hosts.action({ action: "remove", host: "worker" });
  expect(repair).toHaveBeenCalledOnce();
});

test.each(["sign-in", "install-sign-in"] as const)(
  "gh %s selects from fresh platform requirements, preserving every saved row",
  async (operation) => {
    const saved = {
      host: "mac-fixture",
      codeFolder: "/Users/fixture/foom",
      observation: {
        checkedAt: 1700000000000,
        preflight: {
          ssh: { state: "pass" },
          platform: { state: "pass" },
          artifact: { state: "pass" },
          repositories: [],
          result: {
            ok: true,
            facts: {
              ...facts,
              codeFolder: "/Users/fixture/foom",
              requirements: { distro: "darwin", libc: "supported", packageManager: "brew" },
              tools: [{ id: "gh", state: "ready", signIn: "signed-out" }],
            },
          },
        },
      },
    } as const;
    settings = { ...DEFAULT_SETTINGS, registeredHosts: [saved] };
    hosts = new Hosts(store, () => [], "0.1.0", run, "f".repeat(32));
    const launch = vi.fn(() => Promise.resolve("gh-device"));
    run.mockImplementation((_host, request) =>
      Promise.resolve({
        ok: true,
        facts: {
          ...facts,
          codeFolder: saved.codeFolder,
          ...(request.operation === "inspect" && request.target?.kind === "platform"
            ? {
                requirements: {
                  distro: "darwin",
                  libc: "supported",
                  packageManager: "brew",
                } as const,
              }
            : {}),
        },
      }),
    );
    const before = await hosts.action({ action: "list" });
    const reply = await hosts.action(
      { action: "recipe", host: saved.host, tool: "gh", operation },
      undefined,
      launch,
    );
    expect(reply.recipeSession).toBe("gh-device");
    expect(reply.hosts).toEqual(before.hosts);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toMatchObject({
      operation: "inspect",
      readOnly: true,
      target: { kind: "platform" },
    });
    expect(launch).toHaveBeenCalledOnce();
  },
);

test.each(["origin", "checkout"] as const)(
  "%s reload invalidates dependent observations on a transport failure after verification",
  async (kind) => {
    await hosts.action({ action: "add", host: "worker", codeFolder: facts.codeFolder });
    await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
    const checkedAt = settings.registeredHosts?.[0]?.observation?.checkedAt;
    run.mockResolvedValue({
      ok: false,
      reason: "unreachable",
      connection: {
        ssh: { state: "pass" },
        platform: { state: "pass" },
        artifact: { state: "pass" },
      },
    });
    const row = await hosts.action({
      action: "reload",
      host: "worker",
      target: { kind, repository: "/local/repo" },
    });
    expect(row.preflight?.artifact).toEqual({ state: "fail", reason: "unreachable" });
    expect(row.preflight?.result.ok).toBe(false);
    expect(row.preflight?.repositories[0]?.origin).toEqual({ state: "not-checked" });
    expect(settings.registeredHosts?.[0]?.observation?.checkedAt).toBe(checkedAt);
    const full = await hosts.action({
      action: "preflight",
      host: "worker",
      codeFolder: facts.codeFolder,
    });
    for (const stage of ["ssh", "platform", "artifact", "result"] as const)
      expect(row.preflight?.[stage]).toEqual(full.preflight?.[stage]);
  },
);

test.each(["origin", "checkout"] as const)(
  "%s row-local origin authentication failure preserves a healthy daemon",
  async (kind) => {
    await hosts.action({ action: "add", host: "worker", codeFolder: facts.codeFolder });
    await hosts.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
    run.mockResolvedValue({ ok: false, reason: "origin-auth" });
    const row = await hosts.action({
      action: "reload",
      host: "worker",
      target: { kind, repository: "/local/repo" },
    });
    expect(row.preflight?.result.ok).toBe(true);
    expect(row.preflight?.artifact).toEqual({ state: "pass" });
    expect(row.preflight?.repositories[0]).toMatchObject(
      kind === "origin"
        ? { origin: { state: "fail", reason: "origin-auth" } }
        : { checkout: { ok: false, reason: "origin-auth" } },
    );
  },
);

test("four host checks run independently, release slots after failure, and keep per-host progress", async () => {
  const names = ["slow", "offline", "fast", "fourth", "fifth"];
  settings.registeredHosts = names.map((host) => ({ host, codeFolder: facts.codeFolder }));
  repositories = [];
  const held = new Map<string, (result: HostResult) => void>();
  run.mockImplementation((host) => new Promise((resolve) => held.set(host, resolve)));
  const checks = names.map((host) =>
    hosts.action({ action: "preflight", host, codeFolder: facts.codeFolder }),
  );
  await vi.waitFor(() => {
    expect([...held.keys()]).toEqual(names.slice(0, 4));
  });
  const before = await hosts.action({ action: "progress" });
  expect(before.progress?.map(({ host }) => host)).toEqual(names.slice(0, 4));
  held.get("offline")?.({
    ok: false,
    reason: "unreachable",
    connection: {
      ssh: { state: "fail", reason: "unreachable" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
    },
  });
  await checks[1];
  await vi.waitFor(() => {
    expect(held.has("fifth")).toBe(true);
  });
  held.get("fast")?.({ ok: true, facts });
  await checks[2];
  const during = await hosts.action({ action: "progress" });
  expect(during.progress?.map(({ host }) => host)).toEqual(["slow", "fourth", "fifth"]);
  expect(before.progress).toHaveLength(4);
  for (const host of ["slow", "fourth", "fifth"]) held.get(host)?.({ ok: true, facts });
  await Promise.all(checks);
  expect((await hosts.action({ action: "progress" })).progress).toBeUndefined();
  expect(settings.registeredHosts.every((host) => host.observation)).toBe(true);
});

test("checks on the same host serialize while another host can complete", async () => {
  settings.registeredHosts = ["slow", "fast"].map((host) => ({
    host,
    codeFolder: facts.codeFolder,
  }));
  repositories = [];
  let release: ((result: HostResult) => void) | undefined;
  run.mockImplementation((host) =>
    host === "slow"
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve({ ok: true, facts }),
  );
  const first = hosts.action({ action: "preflight", host: "slow", codeFolder: facts.codeFolder });
  const second = hosts.action({ action: "preflight", host: "slow", codeFolder: facts.codeFolder });
  await hosts.action({ action: "preflight", host: "fast", codeFolder: facts.codeFolder });
  expect(run.mock.calls.filter(([host]) => host === "slow")).toHaveLength(1);
  release?.({ ok: false, reason: "unreachable" });
  await first;
  await vi.waitFor(() => {
    expect(run.mock.calls.filter(([host]) => host === "slow")).toHaveLength(2);
  });
  release?.({ ok: true, facts });
  await second;
});

test("a production full check shares its transport with repositories and profile inventories", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  mock.remote.mockImplementation((_target, _version, request: HostManagement) => {
    return Promise.resolve({
      ok: true,
      facts,
      ...("directory" in request
        ? { checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "absent" } }
        : {}),
    });
  });
  mock.inventory.mockResolvedValue({ type: "inventory-result", own: [], foreign: [] });
  const owner = new Hosts(store, () => repositories, "0.1.0", undefined, "f".repeat(32));
  const checked = await owner.action({
    action: "preflight",
    host: "worker",
    codeFolder: facts.codeFolder,
  });
  expect(checked.preflight?.result.ok).toBe(true);
  expect(mock.remote.mock.calls.map((call) => call[2].operation)).toEqual([
    "inspect",
    "origin",
    "repository",
    "list-worktrees",
  ]);
  expect(mock.inventory).toHaveBeenCalledTimes(1);
  expect(mock.close).toHaveBeenCalledTimes(1);
});

test("a slow global locations read does not queue another host's capability check", async () => {
  settings.registeredHosts = ["slow", "fast"].map((host) => ({
    host,
    codeFolder: facts.codeFolder,
  }));
  let release: ((result: HostResult) => void) | undefined;
  run.mockImplementation((host) =>
    host === "slow"
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve({ ok: true, facts }),
  );
  const locations = hosts.action({ action: "locations" });
  await vi.waitFor(() => {
    expect(release).toBeDefined();
  });
  const checked = await hosts.action({
    action: "preflight",
    host: "fast",
    codeFolder: facts.codeFolder,
  });
  expect(checked.preflight?.result.ok).toBe(true);
  release?.({ ok: false, reason: "unreachable" });
  const refreshed = await locations;
  expect(refreshed.locations.filter((entry) => entry.host === "fast")).toHaveLength(1);
  expect(refreshed.locations.find((entry) => entry.host === "fast")).toBe(
    checked.locations.find((entry) => entry.host === "fast"),
  );
});

test.each([
  ["unreachable", "remote_host_unreachable"],
  ["timed-out", "timed-out"],
  ["checkout-refused", "remote_worktree_unavailable"],
] as const)("reports %s distinctly during remote worktree inspection", async (reason, expected) => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  run.mockResolvedValueOnce({ ok: false, reason });
  await expect(
    hosts.worktree("worker", "/local/repo", {
      operation: "inspect-worktree",
      path: `${facts.codeFolder}/.foom-worktree-fixture`,
      identity: "a".repeat(64),
    }),
  ).rejects.toMatchObject({ reason: expected });
});

test("fleet backs off per host across failed probes and version mismatches, then resets on success", async () => {
  settings = { ...settings, registeredHosts: [{ host: "worker", codeFolder: facts.codeFolder }] };
  const now = vi.spyOn(Date, "now");
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    let at = 1000;
    run.mockResolvedValue({ ok: false, reason: "version-mismatch" });
    run.mockRejectedValueOnce(new Error("offline"));
    for (const [index, delay] of [5000, 10000, 20000, 40000, 80000, 150000, 150000].entries()) {
      now.mockReturnValue(at);
      const result = await hosts.fleet();
      expect(result[0]?.result).toMatchObject({
        ok: false,
        reason: index === 0 ? "unreachable" : "version-mismatch",
      });
      at += delay;
      now.mockReturnValue(at - 1);
      expect(await hosts.fleet()).toEqual(result);
      expect(run).toHaveBeenCalledTimes(index + 1);
    }
    now.mockReturnValue(at);
    run.mockResolvedValueOnce({ ok: true, facts });
    expect((await hosts.fleet())[0]?.result.ok).toBe(true);
    random.mockReturnValue(0.5);
    now.mockReturnValue(at + 60000);
    await hosts.fleet();
    now.mockReturnValue(at + 67499);
    await hosts.fleet();
    expect(run).toHaveBeenCalledTimes(9);
    now.mockReturnValue(at + 67500);
    await hosts.fleet();
    expect(run).toHaveBeenCalledTimes(10);
  } finally {
    now.mockRestore();
    random.mockRestore();
  }
});

test.each([
  ["worktrees", "version-mismatch"],
  ["locations", "version-mismatch"],
  ["worktrees", "folder-missing"],
  ["locations", "folder-refused"],
] as const)(
  "a %s failure (%s) suppresses dependent background SSH but explicit checks run immediately",
  async (source, reason) => {
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    const service = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
    run.mockResolvedValue({ ok: false, reason });
    if (source === "locations") await service.locationsForSidebar();
    else await service.worktrees("/local/repo");
    await service.locationsForSidebar();
    await service.worktrees("/local/repo");
    expect((await service.fleet())[0]?.result).toMatchObject({
      ok: false,
      reason,
    });
    expect(run).toHaveBeenCalledOnce();
    await service.action({ action: "locations" });
    expect(run).toHaveBeenCalledTimes(2);
    await service.action({ action: "preflight", host: "worker", codeFolder: facts.codeFolder });
    expect(run).toHaveBeenCalledTimes(3);
    await service.fleet();
    expect(run).toHaveBeenCalledTimes(3);
    service.dispose();
  },
);

test("a failed sidebar checkout stays cached on its own row without blocking host inventory", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  repositories.unshift({ path: "/local/broken", name: "broken" });
  mock.execute.mockResolvedValueOnce({ stdout: "git@forge.test:me/broken.git" });
  const service = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const { createHash } = await import("node:crypto");
  const origin = "git@forge.test:me/repo.git";
  run.mockResolvedValueOnce({ ok: false, reason: "checkout-invalid" });
  run.mockImplementation((_host, request) => {
    if (request.operation === "repository")
      return Promise.resolve({
        ok: true,
        facts,
        checkout: { path: `${facts.codeFolder}/${request.directory}`, state: "clean" },
      });
    if (request.operation === "list-worktrees") {
      const tree = {
        origin,
        repository: `${facts.codeFolder}/repository-${createHash("sha256").update(origin).digest("hex").slice(0, 24)}`,
        path: `${facts.codeFolder}/.foom-worktree-feature`,
        branch: "feature",
        identity: "a".repeat(64),
      };
      return Promise.resolve({ ok: true, facts, inventory: { own: [tree], other: 0 } });
    }
    return Promise.resolve({ ok: true, facts });
  });
  try {
    const first = await service.locationsForSidebar();
    expect(first.locations).toMatchObject([
      { repository: "/local/broken", result: { ok: false, reason: "checkout-invalid" } },
      { repository: "/local/repo", result: { ok: true, checkout: { state: "clean" } } },
    ]);
    expect((await service.fleet())[0]?.result.ok).toBe(true);
    expect(await service.worktrees("/local/repo")).toMatchObject([{ branch: "feature" }]);
    now.mockReturnValue(60999);
    expect((await service.locationsForSidebar()).locations).toEqual(first.locations);
    expect(run.mock.calls.map(([, request]) => request.operation)).toEqual([
      "repository",
      "repository",
      "inspect",
      "list-worktrees",
    ]);
  } finally {
    now.mockRestore();
    service.dispose();
  }
});

test("a sidebar timeout with a failed SSH check still backs off the whole host", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  run.mockResolvedValueOnce({
    ok: false,
    reason: "timed-out",
    connection: {
      ssh: { state: "fail", reason: "unreachable" },
      platform: { state: "not-checked" },
      artifact: { state: "not-checked" },
    },
  });
  await hosts.locationsForSidebar();
  expect((await hosts.fleet())[0]?.result).toMatchObject({ ok: false, reason: "timed-out" });
  expect(run).toHaveBeenCalledOnce();
});

const retryCases = [
  ["unreachable", "host"],
  ["host-key-unknown", "host"],
  ["host-key-changed", "host"],
  ["login-rejected", "host"],
  ["version-mismatch", "host"],
  ["provider-invalid", "none"],
  ["configuration-changed", "none"],
  ["invalid-reply", "host"],
  ["cancelled", "none"],
  ["facts-unavailable", "host"],
  ["libc-too-old", "host"],
  ["libc-unsupported", "host"],
  ["unsupported", "host"],
  ["artifact-unavailable", "host"],
  ["folder-missing", "host"],
  ["folder-refused", "host"],
  ["unsafe-folder", "host"],
  ["origin-unavailable", "none"],
  ["origin-auth", "inventory"],
  ["origin-host-key", "inventory"],
  ["origin-unreachable", "inventory"],
  ["timed-out", "inventory"],
  ["checkout-invalid", "inventory"],
  ["clone-failed", "inventory"],
  ["checkout-refused", "inventory"],
] as const;

test.each(retryCases)(
  "background reads apply the %s retry policy by scope",
  async (reason, scope) => {
    expectTypeOf<(typeof retryCases)[number][0]>().toEqualTypeOf<HostFailure>();
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    for (const source of ["fleet", "locations", "worktrees"]) {
      const service = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
      const listingOnly = source === "worktrees" && reason === "checkout-refused";
      const backoff =
        scope === "host" || (scope === "inventory" && source !== "locations" && !listingOnly);
      run
        .mockClear()
        .mockResolvedValue({ ok: true, facts })
        .mockResolvedValueOnce({ ok: false, reason });
      try {
        if (source === "locations") await service.locationsForSidebar();
        else if (source === "worktrees") await service.worktrees("/local/repo");
        else await service.fleet();
        expect(run, source).toHaveBeenCalledOnce();
        expect((await service.fleet())[0]?.result, source).toMatchObject(
          backoff ? { ok: false, reason } : { ok: true },
        );
        await service.worktrees("/local/repo");
        await service.locationsForSidebar();
        // A second sidebar read can reuse its own cached location.
        const uncachedReads = source === "locations" || listingOnly ? 3 : 4;
        expect(run, source).toHaveBeenCalledTimes(backoff ? 1 : uncachedReads);
      } finally {
        service.dispose();
      }
    }
  },
);

test("a missing local Git origin does not suppress SSH inventory", async () => {
  settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
  mock.execute.mockRejectedValueOnce(new Error("missing origin"));
  expect((await hosts.locationsForSidebar()).locations[0]?.result).toEqual({
    ok: false,
    reason: "origin-unavailable",
  });
  expect(run).not.toHaveBeenCalled();
  expect((await hosts.fleet())[0]?.result.ok).toBe(true);
});

test("scoped daemon discovery distinguishes failed inventory from an empty host", async () => {
  settings.registeredHosts = ["offline", "empty"].map((host) => ({
    host,
    codeFolder: facts.codeFolder,
  }));
  hosts = new Hosts(store, () => repositories, "0.1.0", run, "a".repeat(32));
  expect(hosts.sessionHosts()).toEqual(["offline", "empty"]);
  mock.inventory
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ type: "inventory-result", own: [], foreign: [] });
  await expect(hosts.sessions("offline")).rejects.toThrow("offline");
  expect(await hosts.sessions("empty")).toEqual([]);
});

test.each(["inspect", "list-worktrees"] as const)(
  "keeps the %s retry ceiling across other successful reads",
  async (operation) => {
    settings.registeredHosts = [{ host: "worker", codeFolder: facts.codeFolder }];
    const service = new Hosts(store, () => repositories, "0.1.0", run, "f".repeat(32));
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      run.mockImplementation((_host, request) =>
        Promise.resolve(
          request.operation === operation
            ? { ok: false, reason: operation === "inspect" ? "unreachable" : "checkout-refused" }
            : { ok: true, facts, inventory: { own: [], other: 0 } },
        ),
      );
      const read = async () => {
        await service.worktrees("/local/repo");
        expect((await service.inventory("worker", operation === "list-worktrees")).ok).toBe(
          operation !== "inspect",
        );
      };
      const attempts = () =>
        run.mock.calls.filter(([, request]) => request.operation === operation).length;
      if (operation === "inspect") await service.inventory("worker");
      else await read();
      now.mockReturnValue(6000);
      await read();
      expect(attempts()).toBe(2);
      now.mockReturnValue(15999);
      await read();
      expect(attempts()).toBe(2);
      now.mockReturnValue(16000);
      await read();
      expect(attempts()).toBe(3);
    } finally {
      now.mockRestore();
      random.mockRestore();
      service.dispose();
    }
  },
);
