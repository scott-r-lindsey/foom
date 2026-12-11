import { ManualMcp } from "../../../../src/main/control/manual-mcp";
import { ENABLED_AGENTS } from "../../../helpers/enabled-agents";
import {
  enabledAgentService,
  create,
  launchIdentity,
  listWorktrees,
  prepare,
  request,
  root,
  agentFixture,
  versions,
} from "./agents-fixture";
import { BUILTIN_AGENTS } from "../../../../src/shared/providers/catalog";
import { ChildProcess, execFile } from "node:child_process";
import { statSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PluginSetup } from "../../../../src/main/agents/plugin-setup";
import { AgentService, invalidateLoginPath, loginPath } from "../../../../src/main/agents/agents";
import { replaceConfigProviders } from "../../../../src/main/agents/providers/registry";
import { v2Provider } from "../../../../src/main/agents/providers/v2";
import { parseAgentManifest } from "../../../../src/shared/agent-plugin-parser";
import pluginFixture from "../../../fixtures/agent-plugin.json";

describe("detection", () => {
  it("preserves full versions and probes help before advertising hooks", async () => {
    const scan = await agentFixture.service.scan(ENABLED_AGENTS);
    expect(scan.path).toBe(root);
    expect(scan.agents.map((agent) => [agent.id, agent.version, agent.hooks])).toEqual(
      BUILTIN_AGENTS.map(({ id }) => [id, versions[id] ?? null, id === "claude" || id === "codex"]),
    );
    expect(Object.isFrozen(scan.agents[0])).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      expect.stringContaining("codex"),
      ["--help"],
      expect.objectContaining({ timeout: 5000, maxBuffer: 262144 }),
      expect.any(Function),
    );
  });
  it.each([
    ["2.1.284 (Claude Code)", "codex-cli 0.155.1", true],
    ["2.1.285 (Claude Code)", "codex-cli 0.155.2", true],
    ["2.2.0 (Claude Code)", "codex-cli 0.156.0", true],
    ["3.0.0 (Claude Code)", "codex-cli 1.0.0", true],
    ["2.1.284", "codex-cli 99.0.0", true],
    ["2.1.283 (Claude Code)", "codex-cli 0.155.0", false],
    ["2.0.999 (Claude Code)", "codex-cli 0.154.999", false],
    ["1.99.999 (Claude Code)", "codex-cli 0.1.999", false],
    ["2.1.284-beta.1 (Claude Code)", "codex-cli 0.155.1-rc.1", false],
    ["3.0.0+custom (Claude Code)", "codex-cli 1.0.0+custom", false],
    ["garbage", "codex-cli unknown", false],
    ["02.1.284 (Claude Code)", "codex-cli 00.155.1", false],
    ["999999999999999999.0.0", "codex-cli 999999999999999999.0.0", false],
  ])("gates stable releases %s / %s", async (claude, codex, hooks) => {
    const previous = { ...versions };
    try {
      versions.claude = claude;
      versions.codex = codex;
      const scan = await agentFixture.service.scan(ENABLED_AGENTS);
      expect(scan.agents.slice(0, 2).map((agent) => agent.hooks)).toEqual([hooks, hooks]);
      expect(scan.agents[0]?.version).toBe(claude);
      await expect(agentFixture.service.launch(request)).resolves.toHaveProperty(
        "attention",
        hooks ? "hooks" : "evaluator",
      );
    } finally {
      Object.assign(versions, previous);
    }
  });
  it.each(["--other", "--settings-file -config", "prefix--settings prefix-c"])(
    "requires complete help flags (%s)",
    async (text) => {
      agentFixture.help = text;
      expect(
        (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every((agent) => !agent.hooks),
      ).toBe(true);
    },
  );
  it("reports missing executables and rescans without retaining stale results", async () => {
    vi.mocked(access).mockRejectedValue(new Error("missing"));
    expect(
      (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every(
        (agent) => agent.path === null,
      ),
    ).toBe(true);
    await expect(agentFixture.service.launch(request)).rejects.toThrow("not installed");
    vi.mocked(access).mockResolvedValue();
    expect(
      (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every(
        (agent) => agent.path !== null,
      ),
    ).toBe(true);
    await expect(agentFixture.service.launch(request)).resolves.toMatchObject({
      id: "terminal-id",
      attention: "hooks",
    });
  });
  it("does not treat directories as executables", async () => {
    vi.mocked(stat).mockResolvedValue(
      Object.assign(statSync(process.execPath, { bigint: true }), { isFile: () => false }),
    );
    expect(
      (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every(
        (agent) => agent.path === null,
      ),
    ).toBe(true);
  });
  it("falls back for failed probes, empty versions, and unsupported help", async () => {
    agentFixture.failed = "--help";
    expect(
      (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every(
        (agent) => !agent.hooks && agent.version,
      ),
    ).toBe(true);
    agentFixture.failed = "--version";
    expect(
      (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every(
        (agent) => !agent.hooks && agent.version === null,
      ),
    ).toBe(true);
    agentFixture.failed = "";
    const previous = versions.claude;
    versions.claude = "";
    agentFixture.help = "--other";
    expect(
      (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every((agent) => !agent.hooks),
    ).toBe(true);
    versions.claude = previous;
  });
  it("keeps unknown versions on evaluator fallback", async () => {
    const previous = versions.codex;
    versions.codex = "codex-cli unknown";
    expect((await agentFixture.service.scan(ENABLED_AGENTS)).agents[1]?.hooks).toBe(false);
    versions.codex = previous;
    await agentFixture.service.launch({ ...request, agent: "codex" });
    expect(prepare).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform === "win32")(
    "shares a bounded PATH probe across cancellable callers and invalidates it",
    async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        const cancelled = new AbortController();
        const first = loginPath(cancelled.signal);
        const survivor = loginPath(new AbortController().signal);
        cancelled.abort();
        expect((await first).warning).toBeTruthy();
        expect((await survivor).warning).toBeNull();
        expect((await loginPath(cancelled.signal)).warning).toBeTruthy();
        await loginPath();
        expect(execFile).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(61_001);
        await loginPath();
        vi.stubEnv("PATH", "/changed");
        await loginPath();
        invalidateLoginPath();
        await loginPath();
        expect(execFile).toHaveBeenCalledTimes(4);
      } finally {
        clock.mockRestore();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "recovers from login-shell failure and ignores relative PATH entries",
    async () => {
      agentFixture.failed = "-ilc";
      vi.stubEnv("PATH", ":relative:");
      expect(await loginPath()).toEqual({
        path: ":relative:",
        warning: "Login shell PATH unavailable; using the inherited PATH.",
      });
      expect(
        (await agentFixture.service.scan(ENABLED_AGENTS)).agents.every(
          (agent) => agent.path === null,
        ),
      ).toBe(true);
      expect(access).not.toHaveBeenCalled();
      vi.stubEnv("PATH", undefined);
      expect((await loginPath()).path).toBe("");
    },
  );
  it.skipIf(process.platform === "win32")(
    "rejects an invalid shell and empty or malformed shell output",
    async () => {
      vi.mocked(userInfo).mockReturnValueOnce({
        uid: 1,
        gid: 1,
        username: "test",
        homedir: "/home/test",
        shell: null,
      });
      expect((await loginPath()).warning).not.toBeNull();
      vi.mocked(userInfo).mockReturnValueOnce({
        uid: 1,
        gid: 1,
        username: "test",
        homedir: "/home/test",
        shell: "relative",
      });
      expect((await loginPath()).warning).not.toBeNull();
      vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, callback) => {
        if (typeof callback === "function") callback(null, "no marker", "");
        return new ChildProcess();
      });
      expect((await loginPath()).warning).not.toBeNull();
      expect(homedir).toHaveBeenCalled();
    },
  );
});

it("discards a discovery result when a loaded plugin changes during probing", async () => {
  const manifest = parseAgentManifest(JSON.stringify(pluginFixture)).model;
  const changed = v2Provider(manifest, () => Promise.resolve());
  const original = v2Provider(manifest, () => {
    replaceConfigProviders([changed]);
    return Promise.resolve();
  });
  replaceConfigProviders([original]);
  await expect(
    agentFixture.service.scan({ ...ENABLED_AGENTS, [manifest.id]: true }),
  ).rejects.toThrow("Agent plugins changed. Scan again.");
  replaceConfigProviders([]);
  expect(
    (await agentFixture.service.scan(ENABLED_AGENTS)).agents.some((agent) => agent.id === "claude"),
  ).toBe(true);
});

it("v2 preserves successful discovery data when only the independent version probe fails", async () => {
  const { parseAgentManifest } = await import("../../../../src/shared/agent-plugin-parser");
  const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
  const fixture = await import("../../../fixtures/agent-plugin-v2.json");
  const parsed = parseAgentManifest(
    JSON.stringify({
      ...fixture.default,
      files: [],
      discovery: { facts: fixture.default.discovery.facts },
      launch: { ...fixture.default.launch, mcp: undefined, toolPermissions: undefined },
    }),
  );
  replaceConfigProviders([v2Provider(parsed.model, () => Promise.resolve())]);
  agentFixture.help = "--inline --prompt";
  agentFixture.failed = "--version";
  agentFixture.service = enabledAgentService({ listWorktrees, launchIdentity }, { create });
  const scan = await agentFixture.service.scan({ [parsed.model.id]: true });
  expect(scan.agents.find((agent) => agent.id === parsed.model.id)?.version).toBeNull();
  const result = await agentFixture.service.launch({
    ...request,
    agent: parsed.model.id,
    prompt: "a supported task",
  });
  expect(create.mock.calls.at(-1)?.[0].args.at(-1)).toContain("a supported task");
  agentFixture.service.release(result.id);
});

it("disabled agents retain card identity but run no discovery or setup probes, and enabling probes again", async () => {
  const scan = await agentFixture.service.scan(
    Object.fromEntries(BUILTIN_AGENTS.map(({ id }) => [id, false])),
  );
  expect(scan.agents.map((agent) => [agent.id, agent.path, agent.reason])).toEqual(
    BUILTIN_AGENTS.map(({ id, command }) => [
      id,
      join(root, command + (process.platform === "win32" ? ".exe" : "")),
      "Turned off",
    ]),
  );
  expect(scan.agents[0]?.name).toBe("Claude Code");
  expect(execFile).not.toHaveBeenCalledWith(
    expect.stringContaining("claude"),
    expect.anything(),
    expect.anything(),
    expect.anything(),
  );
  expect(execFile).not.toHaveBeenCalledWith(
    expect.stringContaining("codex"),
    expect.anything(),
    expect.anything(),
    expect.anything(),
  );
  expect(execFile).not.toHaveBeenCalledWith(
    expect.stringContaining("agy"),
    expect.anything(),
    expect.anything(),
    expect.anything(),
  );
  expect(
    (await agentFixture.service.scan({ claude: true, codex: false, agy: false })).agents[0]?.path,
  ).not.toBeNull();
});

it("a selected refresh probes only that CLI and retains other observations, including before a full scan", async () => {
  const first = await agentFixture.service.scan(ENABLED_AGENTS, "claude");
  expect(first.checkedAt).toBeUndefined();
  const baseline = await agentFixture.service.scan(ENABLED_AGENTS);
  vi.mocked(execFile).mockClear();
  const next = await agentFixture.service.scan(ENABLED_AGENTS, "claude");
  expect(next.checkedAt).toBeTypeOf("number");
  expect(next.agents.find((agent) => agent.id === "codex")).toEqual(
    baseline.agents.find((agent) => agent.id === "codex"),
  );
  expect(vi.mocked(execFile).mock.calls.filter((call) => call[0].endsWith("codex"))).toHaveLength(
    0,
  );
});

it("an empty enablement map retains catalog cards without running provider probes", async () => {
  const scan = await agentFixture.service.scan({});
  expect(scan.agents).toHaveLength(BUILTIN_AGENTS.length);
  expect(
    scan.agents.every((agent) => agent.reason === "Turned off" && agent.version === null),
  ).toBe(true);
  expect(execFile).toHaveBeenCalledTimes(1); // Only the fixture login PATH query.
});

it.each([{}, { codex: false }])(
  "registry-triggered launch rescans only saved enabled providers (%j)",
  async (disabled) => {
    const enabled = { claude: true, agy: false, ...disabled };
    await agentFixture.service.scan(enabled);
    // A caller changing its map cannot enable another provider in the saved snapshot.
    enabled.agy = true;
    replaceConfigProviders([
      v2Provider(parseAgentManifest(JSON.stringify(pluginFixture)).model, () => Promise.resolve()),
    ]);
    const setup = vi.spyOn(PluginSetup.prototype, "status");
    vi.mocked(execFile).mockClear();
    await expect(agentFixture.service.launch(request)).resolves.toHaveProperty("id", "terminal-id");
    const probes = vi
      .mocked(execFile)
      .mock.calls.filter(([, args]) => args?.[0] === "--version" || args?.[0] === "--help")
      .map(([file, args]) => [basename(file).replace(/\.exe$/u, ""), args]);
    expect(probes).toEqual([
      ["claude", ["--version"]],
      ["claude", ["--help"]],
    ]);
    expect(setup).not.toHaveBeenCalled();
    agentFixture.service.release("terminal-id");
    setup.mockRestore();
  },
);

it("a launch before explicit configuration runs no provider probes", async () => {
  const service = new AgentService(
    () => ManualMcp.listen(),
    { listWorktrees, launchIdentity },
    { create },
    prepare,
  );
  await service.launch(request);
  expect(
    vi
      .mocked(execFile)
      .mock.calls.filter(([, args]) => args?.[0] === "--version" || args?.[0] === "--help"),
  ).toEqual([]);
  expect(prepare).not.toHaveBeenCalled();
  service.dispose();
});

it("saved settings replace previous scan enablement before the next launch", async () => {
  await agentFixture.service.scan(ENABLED_AGENTS);
  agentFixture.service.setEnabled({ claude: true });
  vi.mocked(execFile).mockClear();
  await agentFixture.service.launch(request);
  const probes = vi
    .mocked(execFile)
    .mock.calls.filter(([, args]) => args?.[0] === "--version" || args?.[0] === "--help")
    .map(([file, args]) => [basename(file).replace(/\.exe$/u, ""), args]);
  expect(probes).toEqual([
    ["claude", ["--version"]],
    ["claude", ["--help"]],
  ]);
  agentFixture.service.release("terminal-id");
});
