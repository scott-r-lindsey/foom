import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import { DEFAULT_SETTINGS, SettingsStore } from "../../../../src/main/setup/settings";
import { Setup } from "../../../../src/main/setup/setup";
import { ApplicationError } from "../../../../src/shared/application-errors";
import { ControlError } from "../../../../src/shared/control-validation";
import { LaunchFailure, LocalLaunchRefusal } from "../../../../src/shared/launch-failure";
import { LaunchArgumentSizeError } from "../../../../src/shared/agent-launch-values";
import { AgentArgumentsError } from "../../../../src/shared/providers/arguments";
import { bypassConsentIdentity } from "../../../../src/main/agents/default-arguments";
import { agentProvider } from "../../../../src/main/agents/providers/registry";
import { v2Provider } from "../../../../src/main/agents/providers/v2";
import { legacyBypassIdentities } from "../../../../src/main/agents/providers/bundled";
import type { ReadinessReport } from "../../../../src/shared/readiness";
import { interfaceThemes } from "../../../../src/shared/interface-themes";
import type { SetupDependencies } from "../../../../src/main/setup/setup";
import type { ScanOptions } from "../../../../src/main/setup/code-scan";
import type { Settings, SettingsPatch } from "../../../../src/shared/setup";

let settings: Settings;
const apply = vi.fn<(settings: Settings) => void>();
let deps: SetupDependencies;
const NOW = Date.UTC(2026, 8, 30);
let added: { path: string; name: string }[];
const pick = vi.fn<() => Promise<string | null>>();
const found = (name: string, daysAgo: number | null) => ({
  path: `/code/${name}`,
  name,
  relative: name,
  branch: "main",
  lastActive: daysAgo === null ? null : NOW - daysAgo * 86_400_000,
});
const scanFolder = vi.fn((folder: string, options?: ScanOptions) => {
  options?.onProgress?.({ folders: 4, repositories: 3 });
  return Promise.resolve({
    folder,
    folders: 4,
    truncated: false,
    repositories: [
      found("new", 1),
      found("old", 90),
      found("busy", 5),
      found("broken", 2),
      found("idle", null),
    ],
  });
});

beforeEach(() => {
  added = [
    { path: "/code/busy", name: "busy" },
    { path: "/elsewhere/x", name: "x" },
  ];
  pick.mockReset();
  settings = { ...DEFAULT_SETTINGS };
  vi.clearAllMocks();
  deps = {
    store: {
      get: () => settings,
      editSound: vi.fn(),
      editAgent: vi.fn((id: string, enabled: boolean) => {
        settings = { ...settings, agents: { ...settings.agents, [id]: enabled } };
        return Promise.resolve(settings);
      }),
      update: vi.fn((patch: SettingsPatch) => {
        settings = { ...settings, ...patch };
        return Promise.resolve(settings);
      }),
    },
    worktreeRoot: "/home/me/.foom/worktrees",
    apply,
    code: {
      worktrees: {
        listRepositories: () => [...added],
        addRepository: vi.fn((path: string) => {
          if (path.endsWith("broken"))
            return Promise.reject(new Error("Repository must be a Git work tree"));
          const repository = { path, name: path.split("/").at(-1) ?? path };
          added.push(repository);
          return Promise.resolve(repository);
        }),
        removeRepository: vi.fn((path: string) => {
          if (path.endsWith("busy"))
            return Promise.reject(new Error("Has 1 worktree Foom made; remove it first"));
          added.splice(
            added.findIndex((entry) => entry.path === path),
            1,
          );
          return Promise.resolve();
        }),
      },
      home: "/home/me",
      pickFolder: pick,
      scan: scanFolder,
      now: () => NOW,
    },
  };
});

test("an agent toggle applies the committed settings and returns the new state", async () => {
  const setup = new Setup(deps);
  apply.mockClear();
  await expect(setup.editAgent("codex", true)).resolves.toMatchObject({
    settings: { agents: { codex: true } },
  });
  expect(deps.store.editAgent).toHaveBeenCalledExactlyOnceWith("codex", true);
  expect(apply).toHaveBeenCalledExactlyOnceWith(settings);
});

test("applies stored settings at startup and reports state without key material", async () => {
  const setup = new Setup(deps);
  expect(apply).toHaveBeenCalledExactlyOnceWith(DEFAULT_SETTINGS);
  await expect(setup.state()).resolves.toEqual({
    settings: DEFAULT_SETTINGS,
    worktreeRoot: "/home/me/.foom/worktrees",
  });
});

test("saves validated settings and applies them", async () => {
  const setup = new Setup(deps);
  const state = await setup.save({ hooks: false, setupComplete: true });
  expect(state.settings).toMatchObject({ hooks: false, setupComplete: true });
  expect(apply).toHaveBeenLastCalledWith(state.settings);
  await expect(setup.save({ hooks: "no" })).rejects.toThrow("Invalid settings");
});

test("scanning a code folder marks recent and added repositories and saves the folder", async () => {
  const setup = new Setup(deps);
  const progress = vi.fn();
  await expect(setup.scanCode("/somewhere/else", progress)).rejects.toThrow("Unknown code folder");
  await expect(setup.scanCode(7, progress)).rejects.toThrow("Unknown code folder");
  pick.mockResolvedValueOnce(null);
  await expect(setup.scanCode(null, progress)).resolves.toBeNull();
  pick.mockResolvedValueOnce("/code");
  const scan = await setup.scanCode(null, progress);
  const [folder, options] = scanFolder.mock.lastCall ?? [];
  expect(folder).toBe("/code");
  expect(options).toMatchObject({
    exclude: ["/home/me/.foom/worktrees"],
    onProgress: progress,
  });
  expect(options?.signal).toBeInstanceOf(AbortSignal);
  expect(progress).toHaveBeenCalledWith({ folders: 4, repositories: 3 });
  expect(scan?.repositories.map((repo) => [repo.name, repo.recent, repo.added])).toEqual([
    ["new", true, false],
    ["old", false, false],
    ["busy", true, true],
    ["broken", true, false],
    ["idle", false, false],
  ]);
  expect(settings.codeFolder).toBe("/code");
  // The saved folder can be scanned again without the picker.
  await setup.scanCode("/code", progress);
  expect(pick).toHaveBeenCalledTimes(2);
});

test("a cancelled folder picker cannot start a repository scan", async () => {
  const setup = new Setup(deps);
  const picked = Promise.withResolvers<string>();
  pick.mockReturnValueOnce(picked.promise);
  const scan = setup.scanCode(null, vi.fn());
  setup.cancelCodeScan();
  picked.resolve("/code");
  await expect(scan).resolves.toBeNull();
  expect(scanFolder).not.toHaveBeenCalled();
  expect(deps.store.update).not.toHaveBeenCalled();
});

test("a repository scan cancelled while its write is queued cannot save the folder", async () => {
  const setup = new Setup(deps);
  const queued = Promise.withResolvers<() => Promise<void>>();
  const drained = Promise.withResolvers<undefined>();
  pick.mockResolvedValueOnce("/code");
  const scan = setup.scanCode(null, vi.fn(), (work) => {
    queued.resolve(work);
    return drained.promise;
  });
  const write = await queued.promise;
  setup.cancelCodeScan();
  await write();
  drained.resolve(undefined);
  await expect(scan).resolves.toBeNull();
  expect(deps.store.update).not.toHaveBeenCalled();
});

test("a newer repository scan supersedes an in-flight scan for the same window", async () => {
  const setup = new Setup(deps);
  const reading = Promise.withResolvers<Awaited<ReturnType<typeof scanFolder>>>();
  const started = Promise.withResolvers<undefined>();
  scanFolder.mockImplementationOnce(() => {
    started.resolve(undefined);
    return reading.promise;
  });
  pick.mockResolvedValueOnce("/old").mockResolvedValueOnce("/code");
  const stale = setup.scanCode(null, vi.fn());
  await started.promise;
  await expect(setup.scanCode(null, vi.fn())).resolves.toMatchObject({ folder: "/code" });
  reading.resolve({ folder: "/old", repositories: [], folders: 1, truncated: false });
  await expect(stale).resolves.toBeNull();
  expect(deps.store.update).toHaveBeenCalledExactlyOnceWith(
    { codeFolder: "/code" },
    expect.any(Function),
  );
});

test("closing Settings cancels a folder save queued behind an earlier Setup save", async () => {
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const setup = new Setup({
    ...deps,
    gitReadiness: async () => {
      started.resolve(undefined);
      await release.promise;
      return { git: "ready", platform: "linux", forges: [] };
    },
  });
  const saving = setup.save({ setupComplete: true });
  await started.promise;
  pick.mockResolvedValueOnce("/code");
  const queued = Promise.withResolvers<undefined>();
  const scan = setup.scanCode(null, vi.fn(), (work) => {
    const writing = work();
    queued.resolve(undefined);
    return writing;
  });
  await queued.promise;
  setup.cancelCodeScan();
  release.resolve(undefined);
  await saving;
  await expect(scan).resolves.toBeNull();
  expect(settings.codeFolder).toBe(DEFAULT_SETTINGS.codeFolder);
});

test("suggestions are folders with repositories in them, counted by a quick scan", async () => {
  const home = await mkdtemp(join(tmpdir(), "foom-home-"));
  try {
    for (const name of ["code", "src", "projects"]) await mkdir(join(home, name));
    const quick = vi.fn((folder: string) => {
      if (folder.endsWith("projects")) return Promise.reject(new Error("EACCES"));
      const many = folder.endsWith("code");
      return Promise.resolve({
        folder,
        folders: 10,
        truncated: many,
        repositories: many ? [found("a", 1), found("b", 2)] : [],
      });
    });
    const setup = new Setup({ ...deps, code: { ...deps.code, home, scan: quick } });
    // An empty folder and an unreadable one aren't suggested.
    await expect(setup.codeSuggestions()).resolves.toEqual([
      { path: join(home, "code"), repositories: 2, more: true },
    ]);
    expect(quick).toHaveBeenCalledWith(join(home, "code"), {
      exclude: ["/home/me/.foom/worktrees"],
      maxFolders: 5000,
    });
    await expect(setup.scanCode(join(home, "src"), vi.fn())).rejects.toThrow("Unknown code folder");
    await expect(setup.scanCode(join(home, "code"), vi.fn())).resolves.toMatchObject({
      folder: join(home, "code"),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("suggested folders can be scanned directly", async () => {
  const setup = new Setup({
    ...deps,
    code: {
      ...deps.code,
      home: "/nonexistent-home",
      scan: (folder) => Promise.resolve({ folder, folders: 0, truncated: false, repositories: [] }),
    },
  });
  await expect(setup.codeSuggestions()).resolves.toEqual([]);
  await expect(setup.scanCode("/nonexistent-home/code", vi.fn())).rejects.toThrow(
    "Unknown code folder",
  );
});

test("applying a selection adds and removes only scanned repositories, reporting refusals", async () => {
  const setup = new Setup(deps);
  await expect(setup.applyRepositories(["/code/new"])).rejects.toThrow(
    "Choose repositories from the latest scan",
  );
  pick.mockResolvedValueOnce("/code");
  await setup.scanCode(null, vi.fn());
  for (const bad of ["/code/new", ["/etc"], [7], null])
    await expect(setup.applyRepositories(bad)).rejects.toThrow("latest scan");
  const update = await setup.applyRepositories(["/code/new", "/code/broken"]);
  expect(update.repositories.map((repo) => repo.path)).toEqual([
    "/code/busy",
    "/elsewhere/x",
    "/code/new",
  ]);
  expect(update.failures).toEqual([
    { path: "/code/busy", message: "Has 1 worktree Foom made; remove it first" },
    { path: "/code/broken", message: "Repository must be a Git work tree" },
  ]);
  // Repositories outside the scan are never touched.
  expect(deps.code.worktrees.removeRepository).not.toHaveBeenCalledWith("/elsewhere/x");
  const again = await setup.applyRepositories(["/code/new", "/code/busy"]);
  // Unselected and not added: nothing is attempted, so nothing fails.
  expect(again.failures).toEqual([]);
});

test("theme selection survives size edits and retired mode patches are rejected", async () => {
  const setup = new Setup(deps);
  expect((await setup.save({ interfaceTheme: "moonlight" })).settings.interfaceTheme).toBe(
    "moonlight",
  );
  expect((await setup.save({ interfaceScale: 110 })).settings.interfaceTheme).toBe("moonlight");
  await expect(setup.save({ colorMode: "dark" })).rejects.toThrow();
});

test("editing scanned repositories uses current registrations and leaves other paths alone", async () => {
  const gitReadiness = vi.fn<NonNullable<SetupDependencies["gitReadiness"]>>();
  const setup = new Setup({ ...deps, gitReadiness });
  await expect(setup.editRepositories(["/code/new"], true)).rejects.toThrow("latest scan");
  pick.mockResolvedValueOnce("/code");
  await setup.scanCode(null, vi.fn());
  const { worktrees } = deps.code;
  for (const paths of ["/code/new", ["/etc"], [7], Array(1)])
    await expect(setup.editRepositories(paths, true)).rejects.toThrow("latest scan");
  await expect(setup.editRepositories(["/code/new"], "true")).rejects.toThrow("latest scan");

  await worktrees.addRepository("/code/old");
  await expect(setup.editRepositories(["/code/old"], true)).resolves.toMatchObject({
    failures: [],
  });
  expect(gitReadiness).not.toHaveBeenCalled();
  gitReadiness.mockResolvedValue({ git: "ready", forges: [], platform: "linux" });
  await expect(setup.editRepositories(["/code/new"], true)).resolves.toMatchObject({
    failures: [],
    repositories: [
      { path: "/code/busy", name: "busy" },
      { path: "/elsewhere/x", name: "x" },
      { path: "/code/old", name: "old" },
      { path: "/code/new", name: "new" },
    ],
  });
  await expect(setup.editRepositories(["/code/new"], false)).resolves.toMatchObject({
    failures: [],
    repositories: [
      { path: "/code/busy", name: "busy" },
      { path: "/elsewhere/x", name: "x" },
      { path: "/code/old", name: "old" },
    ],
  });
  expect(worktrees.removeRepository).toHaveBeenCalledExactlyOnceWith("/code/new");
});

test("confirms bypass once per agent, persists it and serializes concurrent saves", async () => {
  const confirm = vi.fn(() => Promise.resolve(true));
  const setup = new Setup({ ...deps, confirmBypass: confirm });
  const agentArguments = { claude: ["--permission-mode", "bypassPermissions"], codex: [], agy: [] };
  await Promise.all([setup.save({ agentArguments }), setup.save({ agentArguments })]);
  expect(confirm).toHaveBeenCalledExactlyOnceWith("claude", agentArguments.claude);
  expect(settings.agentBypassAcknowledged["claude"]).toBe(true);
  await setup.save({ agentArguments: { claude: [], codex: [], agy: [] } });
  const reopened = new Setup({ ...deps, confirmBypass: confirm });
  await reopened.save({
    agentArguments: { ...agentArguments, agy: ["--dangerously-skip-permissions"] },
  });
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenLastCalledWith("agy", ["--dangerously-skip-permissions"]);
});

test("cannot forge acknowledgement and cancelled disclosure saves nothing", async () => {
  const confirm = vi.fn(() => Promise.resolve(false));
  const setup = new Setup({ ...deps, confirmBypass: confirm });
  await expect(
    setup.save({ agentBypassAcknowledged: { claude: true, codex: true, agy: true } }),
  ).rejects.toThrow("confirmation dialog");
  await expect(setup.save({ agentBypassIdentities: { opencode: "a".repeat(64) } })).rejects.toThrow(
    "confirmation dialog",
  );
  const patch = {
    hooks: false,
    agentArguments: { claude: [], codex: ["--dangerously-bypass-approvals-and-sandbox"], agy: [] },
  };
  await expect(setup.save(patch)).rejects.toThrow("cancelled");
  expect(settings).toEqual(DEFAULT_SETTINGS);
  await expect(new Setup(deps).save(patch)).rejects.toThrow("cancelled");
  await setup.save({ hooks: false });
  expect(settings.hooks).toBe(false);
});

test.each([
  ["opencode", "--auto", false],
  ["opencode", "--auto", true],
  ["copilot", "--yolo", false],
  ["copilot", "--yolo", true],
])(
  "config-provider consent never transfers to a bundled replacement (%s %s, old acknowledgement=%s)",
  async (id, bypass, acknowledged) => {
    const bundled = agentProvider(id);
    const historical = v2Provider(
      { ...bundled.model, executables: ["old-custom-agent"], bypassArguments: [] },
      () => Promise.resolve(),
    );
    const priorIdentity = bypassConsentIdentity(historical);
    if (!priorIdentity) throw Error("Missing prior identity");
    expect(bypassConsentIdentity({ ...bundled, origin: "config" })).not.toBe(
      bypassConsentIdentity(bundled),
    );
    const agentArguments = { ...DEFAULT_SETTINGS.agentArguments, [id]: [bypass] };
    settings = {
      ...DEFAULT_SETTINGS,
      agentArguments,
      agentBypassAcknowledged: {
        ...DEFAULT_SETTINGS.agentBypassAcknowledged,
        [id]: acknowledged,
      },
      ...(acknowledged ? { agentBypassIdentities: { [id]: priorIdentity } } : {}),
    };
    const confirm = vi.fn(() => Promise.resolve(false));
    const setup = new Setup({ ...deps, confirmBypass: confirm });
    await expect(setup.save({ agentArguments })).rejects.toThrow("cancelled");
    expect(settings.agentBypassIdentities?.[id]).not.toBe(bypassConsentIdentity(id));
    confirm.mockResolvedValue(true);
    await setup.save({ agentArguments });
    expect(settings.agentBypassIdentities?.[id]).toBe(bypassConsentIdentity(id));
    await setup.save({ agentArguments });
    expect(confirm).toHaveBeenCalledTimes(2);
    const changedDisclosure = bypassConsentIdentity({
      ...bundled,
      model: { ...bundled.model, bypassArguments: [] },
    });
    if (!changedDisclosure) throw Error("Missing changed identity");
    settings = { ...settings, agentBypassIdentities: { [id]: changedDisclosure } };
    await setup.save({ agentArguments });
    expect(confirm).toHaveBeenCalledTimes(3);
  },
);

test.each(["--approve", "-a"])(
  "Pi %s requires fresh consent for legacy/custom and changed provider identities",
  async (bypass) => {
    const provider = agentProvider("pi");
    const current = bypassConsentIdentity(provider);
    const identities = [
      undefined, // An old profile has only agentBypassAcknowledged.pi=true.
      bypassConsentIdentity({ ...provider, origin: "config" }),
      bypassConsentIdentity({
        ...provider,
        model: { ...provider.model, executables: ["former-pi"] },
      }),
      bypassConsentIdentity({
        ...provider,
        model: { ...provider.model, bypassArguments: [] },
      }),
    ];
    expect(current).toEqual(expect.any(String));
    for (const identity of identities) {
      expect(identity).not.toBe(current);
      const agentArguments = { ...DEFAULT_SETTINGS.agentArguments, pi: [bypass] };
      settings = {
        ...DEFAULT_SETTINGS,
        agentArguments,
        agentBypassAcknowledged: { ...DEFAULT_SETTINGS.agentBypassAcknowledged, pi: true },
        agentBypassIdentities: identity ? { pi: identity } : {},
      };
      const before = settings;
      const confirm = vi.fn(() => Promise.resolve(false));
      const setup = new Setup({ ...deps, confirmBypass: confirm });
      vi.mocked(deps.store.update).mockClear();
      await expect(setup.save({ agentArguments })).rejects.toThrow("cancelled");
      expect(confirm).toHaveBeenCalledExactlyOnceWith("pi", [bypass]);
      expect(deps.store.update).not.toHaveBeenCalled();
      expect(settings).toBe(before);
      // Cancellation leaves stale consent stale on the next save too.
      await expect(setup.save({ agentArguments })).rejects.toThrow("cancelled");
      expect(settings).toBe(before);
      confirm.mockResolvedValue(true);
      await setup.save({ agentArguments });
      expect(settings.agentBypassIdentities?.["pi"]).toBe(current);
      await setup.save({ agentArguments });
      expect(confirm).toHaveBeenCalledTimes(3);
    }
  },
);

test("legacy ID-only acknowledgements require fresh disclosure and unknown IDs cannot grant consent", async () => {
  expect(bypassConsentIdentity("missing-provider")).toBeUndefined();
  settings = {
    ...DEFAULT_SETTINGS,
    agentBypassAcknowledged: { claude: true, codex: true, agy: true },
  };
  const confirm = vi.fn(() => Promise.resolve(true));
  const setup = new Setup({ ...deps, confirmBypass: confirm });
  await setup.save({
    agentArguments: {
      ...DEFAULT_SETTINGS.agentArguments,
      claude: ["--dangerously-skip-permissions"],
    },
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith("claude", ["--dangerously-skip-permissions"]);
});

test("changed built-in manifests require fresh disclosure for historical consent", async () => {
  settings = {
    ...DEFAULT_SETTINGS,
    agentBypassAcknowledged: { claude: true, codex: true, agy: true },
    agentBypassIdentities: legacyBypassIdentities,
  };
  const confirm = vi.fn(() => Promise.resolve(false));
  const setup = new Setup({ ...deps, confirmBypass: confirm });
  const agentArguments = {
    claude: ["--dangerously-skip-permissions"],
    codex: ["--dangerously-bypass-approvals-and-sandbox"],
    agy: ["--dangerously-skip-permissions"],
  };
  await expect(setup.save({ agentArguments })).rejects.toThrow("cancelled");
  expect(settings.agentBypassIdentities).toEqual(legacyBypassIdentities);
  expect(confirm).toHaveBeenCalledExactlyOnceWith("claude", agentArguments.claude);
  confirm.mockResolvedValue(true).mockClear();
  await setup.save({ agentArguments });
  expect(confirm).toHaveBeenCalledTimes(3);
  for (const id of ["claude", "codex", "agy"])
    expect(settings.agentBypassIdentities?.[id]).toBe(bypassConsentIdentity(id));
  await setup.save({ agentArguments });
  expect(confirm).toHaveBeenCalledTimes(3);
});

test("failed persistence does not remember bypass acknowledgement", async () => {
  const confirm = vi.fn(() => Promise.resolve(true));
  const setup = new Setup({ ...deps, confirmBypass: confirm });
  vi.mocked(deps.store.update).mockRejectedValueOnce(new Error("disk full"));
  const patch = {
    agentArguments: { claude: ["--dangerously-skip-permissions"], codex: [], agy: [] },
  };
  await expect(setup.save(patch)).rejects.toThrow("disk full");
  expect(settings.agentBypassAcknowledged["claude"]).toBeUndefined();
  await setup.save(patch);
  expect(confirm).toHaveBeenCalledTimes(2);
});

test("Codex sandbox full access requires the same one-time acknowledgement as its bypass flag", async () => {
  const confirm = vi.fn(() => Promise.resolve(false));
  const setup = new Setup({ ...deps, confirmBypass: confirm });
  const patch = {
    agentArguments: { claude: [], codex: ["--sandbox", "danger-full-access"], agy: [] },
  };
  await expect(setup.save(patch)).rejects.toThrow("cancelled");
  expect(confirm).toHaveBeenCalledExactlyOnceWith("codex", ["--sandbox", "danger-full-access"]);
  expect(settings.agentBypassAcknowledged["codex"]).toBeUndefined();
  confirm.mockResolvedValue(true);
  await setup.save(patch);
  await setup.save({
    agentArguments: { ...patch.agentArguments, codex: ["-c", 'sandbox_mode="danger-full-access"'] },
  });
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(settings.agentBypassAcknowledged["codex"]).toBe(true);
});

test("refresh re-applies stored settings after a config file change", () => {
  const setup = new Setup(deps);
  apply.mockClear();
  setup.refresh();
  expect(apply).toHaveBeenCalledExactlyOnceWith(DEFAULT_SETTINGS);
});

test("host assignments require enabled catalog entries; disabling and absent-provider preferences remain saved", async () => {
  deps.forgeIds = () => ["github", "custom"];
  const setup = new Setup(deps);
  await expect(setup.save({ forgeHosts: { "git.example.org": "missing" } })).rejects.toThrow(
    "enabled forge",
  );
  await expect(setup.save({ forgeHosts: { "git.example.org": "custom" } })).rejects.toThrow(
    "enabled forge",
  );
  await setup.save({
    forges: { github: true, custom: true },
    forgeHosts: { "github.com": "github", "git.example.org": "custom" },
  });
  await setup.save({ forges: { github: true, custom: false } });
  deps.forgeIds = () => ["github"];
  await setup.save({ forgeHosts: { ...settings.forgeHosts, "another.example.org": "github" } });
  expect(settings.forgeHosts["git.example.org"]).toBe("custom");
  await expect(
    setup.save({ forgeHosts: { ...settings.forgeHosts, "new.example.org": "custom" } }),
  ).rejects.toThrow("enabled forge");
  await setup.save({ forgeHosts: { "github.com": "github" } });
  expect(settings.forgeHosts).toEqual({ "github.com": "github" });
});

test("host assignment defaults validate bundled GitHub without a custom catalog", async () => {
  const setup = new Setup(deps);
  await setup.save({ forgeHosts: { "git.example.org": "github" } });
  expect(settings.forgeHosts).toEqual({ "git.example.org": "github" });
});

test("new scans classify activity using the configured recent repository days", async () => {
  settings = { ...DEFAULT_SETTINGS, recentRepositoryDays: 100 };
  pick.mockResolvedValue("/code");
  const setup = new Setup(deps);
  const result = await setup.scanCode(null, () => {});
  expect(result?.repositories.find((repo) => repo.name === "old")?.recent).toBe(true);
  await setup.save({ recentRepositoryDays: 1 });
  pick.mockResolvedValue("/code");
  const narrower = await setup.scanCode(null, () => {});
  expect(narrower?.repositories.find((repo) => repo.name === "busy")?.recent).toBe(false);
  expect(narrower?.repositories.find((repo) => repo.name === "busy")?.added).toBe(true);
});

test("git guards repository selection and completion without forge probes", async () => {
  const gitReadiness = vi.fn(() =>
    Promise.resolve({
      git: "not-installed" as const,
      platform: "linux" as const,
      forges: [],
    }),
  );
  const readiness = vi.fn(() =>
    Promise.resolve({
      git: "ready" as const,
      platform: "linux" as const,
      forges: [],
    }),
  );
  deps.gitReadiness = gitReadiness;
  deps.readiness = readiness;
  const setup = new Setup(deps);
  // This guard only accepts main's last scan.
  pick.mockResolvedValue("/code");
  await setup.scanCode(null, () => {});
  expect(await setup.applyRepositories(["/code/new"])).toMatchObject({
    failures: [{ message: "Git is unavailable. Install Git and recheck on Go / no-go." }],
  });
  await expect(setup.save({ setupComplete: true })).rejects.toThrow("Git is unavailable");
  expect(readiness).not.toHaveBeenCalled();
  await expect(setup.readiness()).resolves.toMatchObject({ git: "ready" });
  delete deps.readiness;
  expect(() => setup.readiness()).toThrow("Readiness unavailable");
});

test("only preflight completion takes the installation reservation", async () => {
  const completePreflight = vi.fn<NonNullable<SetupDependencies["completePreflight"]>>((save) =>
    save(),
  );
  const setup = new Setup({ ...deps, completePreflight });
  await setup.save({ hooks: false });
  expect(completePreflight).not.toHaveBeenCalled();
  await expect(setup.save({ setupComplete: true })).resolves.toMatchObject({
    settings: { setupComplete: true, hooks: false },
  });
  expect(completePreflight).toHaveBeenCalledOnce();
});

test("Setup projects update facts and delegates restart only to the main-owned quit capability", async () => {
  const restart = vi.fn(async () => {});
  const dismiss = vi.fn();
  const setup = new Setup({
    ...deps,
    updates: () => ({ status: "downloaded", runningAgents: 2 }),
    restartToUpdate: restart,
    dismissUpdateNotice: dismiss,
  });
  expect((await setup.state()).updates).toEqual({ status: "downloaded", runningAgents: 2 });
  await setup.restartToUpdate();
  expect(restart).toHaveBeenCalledOnce();
  await new Setup(deps).restartToUpdate();
  setup.dismissUpdateNotice("ready");
  expect(dismiss).toHaveBeenCalledWith("ready");
  new Setup(deps).dismissUpdateNotice("installed");
});

test("host authorizations cannot be written through general settings", async () => {
  const setup = new Setup(deps);
  await expect(
    setup.save({ registeredHosts: [{ host: "worker", codeFolder: "/code" }] }),
  ).rejects.toThrow();
  await expect(setup.hosts({ action: "list" })).rejects.toThrow("Hosts unavailable");
  expect(() =>
    setup.repositoryRequirements({ action: "read", repository: "/fixture/repo" }),
  ).toThrow("Host requirements unavailable");
});

test("host copies require both registered host service and main clipboard capability", async () => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  const hostService = new Hosts(deps.store, () => [], "0.1.0");
  deps.hosts = hostService;
  deps.copyText = vi.fn();
  const resolve = vi.spyOn(hostService, "copyValue").mockReturnValue("worker");
  const setup = new Setup(deps);
  await setup.copyHost({ kind: "copy-host-alias", host: "worker" });
  expect(deps.copyText).toHaveBeenCalledExactlyOnceWith("worker");
  resolve.mockImplementationOnce(() => {
    throw new Error("unknown");
  });
  await expect(setup.copyHost({ kind: "copy-host-alias", host: "unknown" })).rejects.toThrow(
    "unknown",
  );
  delete deps.copyText;
  await expect(setup.copyHost({ kind: "copy-host-alias", host: "worker" })).rejects.toThrow(
    "unavailable",
  );
  hostService.dispose();
});

test("only validated Add requests hand their outcome to the Settings observer", async () => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  const hosts = new Hosts(deps.store, () => [], "0.1.0");
  const outcome = Promise.resolve({ hosts: [], locations: [] });
  vi.spyOn(hosts, "action").mockReturnValue(outcome);
  const trackHostAdd = vi.fn();
  const setup = new Setup({ ...deps, hosts, trackHostAdd });
  const fields = { host: "edited", codeFolder: "~/code" };
  await expect(setup.hosts({ action: "add", ...fields, extra: true })).rejects.toThrow(
    "Invalid host action",
  );
  await setup.hosts({ action: "test", ...fields });
  expect(trackHostAdd).not.toHaveBeenCalled();
  const reply = setup.hosts({ action: "add", ...fields });
  expect(trackHostAdd).toHaveBeenCalledExactlyOnceWith("edited", outcome);
  await reply;
  hosts.dispose();
});

test("completed host checks refresh inventory while saved list/progress reads and rejected actions publish nothing", async () => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  const hosts = new Hosts(deps.store, () => [], "0.1.0");
  const state = { hosts: [], locations: [] };
  const action = vi.spyOn(hosts, "action").mockResolvedValue(state);
  const changed = vi.fn();
  const setup = new Setup({ ...deps, hosts, hostsChanged: changed });
  await expect(setup.hosts({ action: "list" })).resolves.toBe(state);
  expect(changed).not.toHaveBeenCalled();
  await expect(setup.hosts({ action: "progress" })).resolves.toBe(state);
  expect(changed).not.toHaveBeenCalled();
  await expect(
    setup.hosts({ action: "reload", host: "worker", target: { kind: "tool", tool: "git" } }),
  ).resolves.toBe(state);
  expect(changed).not.toHaveBeenCalled();
  await expect(setup.hosts({ action: "refresh", host: "worker" })).resolves.toBe(state);
  expect(changed).toHaveBeenCalledOnce();
  action.mockRejectedValueOnce(new Error("refused"));
  await expect(setup.hosts({ action: "refresh", host: "worker" })).rejects.toThrow("refused");
  expect(changed).toHaveBeenCalledOnce();
  const unsaved = { ...state, preflightSaveFailed: true as const };
  action.mockResolvedValueOnce(unsaved);
  await expect(
    setup.hosts({ action: "preflight", host: "worker", codeFolder: "/code" }),
  ).resolves.toBe(unsaved);
  expect(changed).toHaveBeenCalledOnce();
  hosts.dispose();
});

test("successful nickname updates publish current profile settings; reads and failed saves do not", async () => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  settings.registeredHosts = [{ host: "worker", codeFolder: "~/code" }];
  deps.hosts = new Hosts(
    deps.store,
    () => [],
    "0.1.0",
    () => Promise.resolve({ ok: false, reason: "unreachable" }),
  );
  const setup = new Setup(deps);
  apply.mockClear();
  await setup.hosts({ action: "list" });
  expect(apply).not.toHaveBeenCalled();
  await setup.hosts({ action: "rename", host: "worker", nickname: "Build box" });
  expect(apply).toHaveBeenCalledExactlyOnceWith(settings);
  apply.mockClear();
  await expect(
    setup.hosts({ action: "rename", host: "missing", nickname: "Box" }),
  ).rejects.toThrow();
  expect(apply).not.toHaveBeenCalled();
  deps.hosts.dispose();
});

test("setup agent IPC places the owned tile in the background and reveals it only on request", async () => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  const hosts = new Hosts(deps.store, () => [], "0.1.0");
  vi.spyOn(hosts, "startSetupAgent").mockResolvedValue("setup-id");
  const running = vi.spyOn(hosts, "setupAgentId").mockReturnValue(undefined);
  const place = vi.fn();
  const input = {
    action: "setup-agent",
    host: "worker",
    registrationId: "00000000-0000-4000-8000-000000000001",
    codeFolder: "/code",
    agent: "codex",
    repositories: ["/repo"],
  };
  await expect(new Setup(deps).hosts(input)).resolves.toEqual({
    hosts: [],
    locations: [],
    setupAgentFailure: "setup-unavailable",
  });
  await expect(new Setup({ ...deps, hosts }).hosts(input)).resolves.toMatchObject({
    setupAgentFailure: "setup-unavailable",
  });
  const setup = new Setup({
    ...deps,
    hosts,
    launchHostSetupAgent: vi.fn(),
    placeHostSetupAgent: place,
  });
  await expect(setup.hosts({ ...input, prompt: "untrusted" })).rejects.toThrow(
    "Invalid host action",
  );
  await setup.hosts(input);
  expect(place).toHaveBeenCalledExactlyOnceWith("setup-id", true);
  await setup.hosts({ action: "show-setup-agent", host: "worker", id: "setup-id" });
  expect(place).toHaveBeenCalledTimes(1);
  running.mockReturnValue("setup-id");
  await setup.hosts({ action: "show-setup-agent", host: "worker", id: "stale-id" });
  expect(place).toHaveBeenCalledTimes(1);
  await setup.hosts({ action: "show-setup-agent", host: "worker", id: "setup-id" });
  expect(place).toHaveBeenLastCalledWith("setup-id", false);
});

test.each([
  [new LaunchFailure("agent_disabled"), "agent-disabled"],
  [new LaunchFailure("agent_unavailable"), "agent-missing"],
  [new LaunchFailure("host_busy"), "launch-failed"],
  [
    new LocalLaunchRefusal("agent-provider-changed", "private manifest details"),
    "agent-provider-changed",
  ],
  [
    new LocalLaunchRefusal("agent-bypass-cancelled", "private launch text"),
    "agent-bypass-cancelled",
  ],
  [new ApplicationError("agent-permission-conflict"), "agent-permission-conflict"],
  [new ApplicationError("agent-permission-acknowledgement"), "agent-permission-acknowledgement"],
  [new ApplicationError("agent-permission-unavailable"), "agent-permission-unavailable"],
  [new ControlError("forbidden"), "agent-permission-unavailable"],
  [new ControlError("not_found"), "launch-failed"],
  [new ApplicationError("operation-failed"), "launch-failed"],
  [new AgentArgumentsError("private argv"), "agent-arguments-invalid"],
  [new LaunchArgumentSizeError(), "agent-launch-too-large"],
  [new Error("agent-bypass-cancelled"), "launch-failed"],
  [new Error("/private/path"), "launch-failed"],
])("setup agent sanitizes the launch refusal %#", async (error, reason) => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  const hosts = new Hosts(deps.store, () => [], "0.1.0");
  vi.spyOn(hosts, "startSetupAgent").mockRejectedValue(error);
  const place = vi.fn();
  const setup = new Setup({
    ...deps,
    hosts,
    launchHostSetupAgent: vi.fn(),
    placeHostSetupAgent: place,
  });
  await expect(
    setup.hosts({
      action: "setup-agent",
      host: "worker",
      registrationId: "00000000-0000-4000-8000-000000000001",
      codeFolder: "/code",
      agent: "codex",
      repositories: ["/repo"],
    }),
  ).resolves.toEqual({ ...hosts.state(), setupAgentFailure: reason });
  await expect(setup.hosts({ action: "progress" })).resolves.not.toHaveProperty(
    "setupAgentFailure",
  );
  expect(place).not.toHaveBeenCalled();
});

test("local install delegation has no fallback when the capability is absent", async () => {
  const setup = new Setup(deps);
  expect(() => setup.localAgentInstall(undefined)).toThrow("unavailable");
  const install = vi.fn(() => Promise.resolve({ available: ["claude"] }));
  const configured = new Setup({ ...deps, localAgentInstall: install });
  await configured.localAgentInstall(undefined);
  expect(install).toHaveBeenCalledExactlyOnceWith(undefined);
});

test("GitHub device actions use only the window-owned injected service", async () => {
  const setup = new Setup(deps);
  expect(() => setup.githubSignIn("gh", "open")).toThrow("Sign-in unavailable");
  const state = { phase: "waiting", code: "ABCD-1234", copied: true, opened: true } as const;
  deps.githubSignIn = vi.fn(() => Promise.resolve(state));
  await expect(new Setup(deps).githubSignIn("gh", "read")).resolves.toEqual(state);
  expect(deps.githubSignIn).toHaveBeenCalledExactlyOnceWith("gh", "read");
});

test("host removal lists dormant sessions, cancels safely and sends no remote request", async () => {
  const { Hosts } = await import("../../../../src/main/setup/hosts");
  settings.registeredHosts = [{ host: "worker", codeFolder: "/code" }];
  const remote = vi.fn();
  const hosts = new Hosts(deps.store, () => [], "0.1.0", remote);
  const rows = [
    {
      id: "offline",
      kind: "shell" as const,
      agent: "shell" as const,
      repository: "/repo",
      worktree: "/tree",
      branch: "feature",
      attention: "evaluator" as const,
      state: null,
      dormant: true,
      exited: true,
      remote: true as const,
      placement: { kind: "remote" as const, host: "worker" },
    },
  ];
  const confirm = vi.fn(() => Promise.resolve(false));
  const setup = new Setup({
    ...deps,
    hosts,
    hostSessions: () => rows,
    confirmRemoteSessions: confirm,
  });
  await setup.hosts({ action: "remove", host: "worker" });
  expect(settings.registeredHosts).toHaveLength(1);
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Remove host and forget sessions?",
      sessions: [{ id: "offline", name: "shell", location: "/tree", state: "dormant" }],
    }),
  );
  confirm.mockResolvedValueOnce(true);
  await setup.hosts({ action: "remove", host: "worker" });
  expect(settings.registeredHosts).toEqual([]);
  expect(remote).not.toHaveBeenCalled();
  settings.registeredHosts = [{ host: "worker", codeFolder: "/code" }];
  confirm.mockImplementationOnce(() => {
    rows.pop();
    return Promise.resolve(true);
  });
  await expect(setup.hosts({ action: "remove", host: "worker" })).rejects.toThrow(
    "Host sessions changed",
  );
  expect(settings.registeredHosts).toHaveLength(1);
  hosts.dispose();
});

test("readiness views share a lazy probe and its self-publication; commands and invalidations recheck", async () => {
  const { viewChanges } = await import("../../../../src/main/data/view-changes");
  const report = { git: "ready", platform: "linux", forges: [] } as const;
  const readiness = vi.fn(() => Promise.resolve(report));
  deps.readiness = readiness;
  const setup = new Setup(deps);
  const first = setup.readinessView();
  expect(setup.readinessView()).toBe(first);
  await first;
  expect(setup.readinessView()).toBe(first);
  expect(readiness).toHaveBeenCalledOnce();
  await setup.readiness();
  expect(readiness).toHaveBeenCalledTimes(2);
  viewChanges.publish("readiness");
  await setup.readinessView();
  expect(readiness).toHaveBeenCalledTimes(3);
});

test("a newer readiness command wins and failed probes can recover", async () => {
  const old = Promise.withResolvers<ReadinessReport>();
  const ready = { git: "ready", platform: "linux", forges: [] } as const;
  const missing = { ...ready, git: "not-installed" } as const;
  const probe = vi
    .fn<NonNullable<SetupDependencies["readiness"]>>()
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(missing)
    .mockRejectedValueOnce(new Error("Unavailable"))
    .mockResolvedValue(ready);
  deps.readiness = probe;
  const setup = new Setup(deps);
  const stale = setup.readinessView();
  await setup.readiness();
  old.resolve(ready);
  await stale;
  await expect(setup.readinessView()).resolves.toEqual(missing);
  await expect(setup.readiness()).rejects.toThrow("Unavailable");
  await expect(setup.readinessView()).resolves.toEqual(ready);
});

test("readiness invalidation during a probe keeps its new inputs pending", async () => {
  const { viewChanges } = await import("../../../../src/main/data/view-changes");
  const pending = Promise.withResolvers<ReadinessReport>();
  const next: ReadinessReport = { git: "not-installed", platform: "linux", forges: [] };
  const probe = vi
    .fn<NonNullable<SetupDependencies["readiness"]>>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(next);
  deps.readiness = probe;
  const setup = new Setup(deps);
  const stale = setup.readinessView();
  viewChanges.publish("readiness");
  pending.resolve({ ...next, git: "ready" });
  await stale;
  await expect(setup.readinessView()).resolves.toEqual(next);
  expect(probe).toHaveBeenCalledTimes(2);
});

test("repository commit topics invalidate a warm readiness result", async () => {
  const { viewChanges } = await import("../../../../src/main/data/view-changes");
  const initial: ReadinessReport = { git: "ready", platform: "linux", forges: [] };
  const next: ReadinessReport = {
    ...initial,
    forges: [{ host: "new-forge.test", status: "ready" }],
  };
  const probe = vi
    .fn<NonNullable<SetupDependencies["readiness"]>>()
    .mockResolvedValueOnce(initial)
    .mockResolvedValue(next);
  deps.readiness = probe;
  const setup = new Setup(deps);
  await expect(setup.readinessView()).resolves.toEqual(initial);
  viewChanges.publish("repositories", "worktrees");
  await expect(setup.readinessView()).resolves.toEqual(next);
  expect(probe).toHaveBeenCalledTimes(2);
});

test("windows share a profile's readiness probe and changed explicit recheck result", async () => {
  const initial: ReadinessReport = { git: "ready", platform: "linux", forges: [] };
  const next: ReadinessReport = {
    ...initial,
    forges: [{ host: "new-forge.test", status: "not-signed-in" }],
  };
  const pending = Promise.withResolvers<ReadinessReport>();
  const probe = vi
    .fn<NonNullable<SetupDependencies["readiness"]>>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(next);
  deps.readiness = probe;
  const a = new Setup(deps);
  const b = new Setup({ ...deps });
  const first = a.readinessView();
  expect(b.readinessView()).toBe(first);
  pending.resolve(initial);
  await first;
  await expect(b.readinessView()).resolves.toEqual(initial);
  await expect(a.readinessView()).resolves.toEqual(initial);
  expect(probe).toHaveBeenCalledOnce();
  await b.readiness();
  await expect(a.readinessView()).resolves.toEqual(next);
  await expect(b.readinessView()).resolves.toEqual(next);
  expect(probe).toHaveBeenCalledTimes(2);
});

test("custom theme saves require a digest for the offered palette", async () => {
  const interfaceTheme = "user:personal";
  const digest = "a".repeat(64);
  deps.themes = () => ({
    interface: [{ id: interfaceTheme, theme: interfaceThemes["eclipse-dark"], digest }],
    terminal: [],
    errors: [],
  });
  const setup = new Setup(deps);
  await expect(setup.save({ interfaceTheme })).rejects.toThrow("theme-selection-changed");
  await expect(setup.save({ interfaceTheme }, "b".repeat(64))).rejects.toThrow(
    "theme-selection-changed",
  );
  expect(deps.store.update).not.toHaveBeenCalled();
  await setup.save({ interfaceTheme }, digest);
  expect(deps.store.update).toHaveBeenCalledWith({ interfaceTheme }, digest);
});

test("only the Settings confirmation can authorize Full access for a scope", async () => {
  const confirmBypass = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const setup = new Setup({ ...deps, confirmBypass });
  const choice = { agentPermissions: { global: { codex: { level: "full" } } } };
  await expect(
    setup.save({
      agentPermissions: { global: { codex: { level: "full", identity: "a".repeat(64) } } },
    }),
  ).rejects.toThrow("Choose one");
  await expect(setup.save({ ...choice, hooks: false })).rejects.toThrow("Choose one");
  await expect(
    setup.save({ agentPermissions: { "host:unknown": { codex: { level: "ask" } } } }),
  ).rejects.toThrow("no longer registered");
  await expect(
    setup.save({ agentPermissions: { global: { claude: { level: "ask" } } } }),
  ).rejects.toThrow("does not declare");
  await expect(setup.save(choice)).rejects.toThrow("Full access was not saved");
  expect(settings.agentPermissions).toBeUndefined();
  await expect(setup.save(choice)).resolves.toMatchObject({
    settings: {
      agentPermissions: {
        global: { codex: { level: "full", identity: bypassConsentIdentity("codex", true) } },
      },
    },
  });
  expect(confirmBypass).toHaveBeenLastCalledWith(
    "codex",
    ["--sandbox", "danger-full-access", "--ask-for-approval", "never"],
    "global",
  );
  await expect(
    setup.save({ agentPermissions: { global: { codex: null } } }),
  ).resolves.toBeDefined();
});

test("a permission choice accepts default arguments for an MCP server named permissions", async () => {
  const setup = new Setup(deps);
  const codex = ["-c", 'mcp_servers.permissions.command="/fixture/no-op"'];
  await setup.save({ agentArguments: { codex } });
  await expect(
    setup.save({ agentPermissions: { global: { codex: { level: "workspace" } } } }),
  ).resolves.toMatchObject({
    settings: { agentPermissions: { global: { codex: { level: "workspace" } } } },
  });
});

test("a queued host addition does not discard a permission downgrade", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foom-setup-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = await SettingsStore.open(root);
  await store.update({ registeredHosts: [{ host: "worker", codeFolder: "/code" }] });
  const setup = new Setup({ ...deps, store, confirmBypass: () => Promise.resolve(true) });
  const save = (level: "full" | "workspace") =>
    setup.save({ agentPermissions: { "host:worker": { codex: { level } } } });
  await save("full");
  const registeredHosts = [
    ...(store.get().registeredHosts ?? []),
    { host: "other", codeFolder: "/code" },
  ];
  await Promise.all([store.update({ registeredHosts }), save("workspace")]);
  expect((await SettingsStore.open(root)).get()).toMatchObject({
    registeredHosts,
    agentPermissions: { "host:worker": { codex: { level: "workspace" } } },
  });
});

test("refreshing the selected host observation keeps a pending permission confirmation current", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foom-setup-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = await SettingsStore.open(root);
  const worker = {
    host: "worker",
    codeFolder: "/code",
    observation: {
      checkedAt: 1,
      preflight: {
        ssh: { state: "pass" },
        platform: { state: "not-checked" },
        artifact: { state: "not-checked" },
        result: { ok: false, reason: "facts-unavailable" },
        repositories: [],
      },
    },
  } as const;
  const refreshed = { ...worker, observation: { ...worker.observation, checkedAt: 2 } };
  await store.update({ registeredHosts: [worker] });
  const setup = new Setup({
    ...deps,
    store,
    confirmBypass: async () => {
      await store.update({ registeredHosts: [refreshed] });
      return true;
    },
  });
  await setup.save({ agentPermissions: { "host:worker": { codex: { level: "full" } } } });
  expect((await SettingsStore.open(root)).get()).toMatchObject({
    registeredHosts: [refreshed],
    agentPermissions: { "host:worker": { codex: { level: "full" } } },
  });
});

test.for(["is removed and re-enrolled", "changes code folder and changes it back"])(
  "a permission save visibly fails if its host %s during confirmation",
  async (change, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "foom-setup-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const store = await SettingsStore.open(root);
    const registeredHosts = [{ host: "worker", codeFolder: "/code" }];
    await store.update({ registeredHosts });
    const setup = new Setup({
      ...deps,
      store,
      confirmBypass: async () => {
        await store.update({
          registeredHosts:
            change === "is removed and re-enrolled"
              ? []
              : [{ host: "worker", codeFolder: "/other" }],
        });
        await store.update({ registeredHosts });
        return true;
      },
    });
    await expect(
      setup.save({ agentPermissions: { "host:worker": { codex: { level: "full" } } } }),
    ).rejects.toThrow("Machine registration changed");
    expect(
      (await SettingsStore.open(root)).get().agentPermissions?.["host:worker"],
    ).toBeUndefined();
  },
);
