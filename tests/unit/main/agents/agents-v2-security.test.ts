import {
  enabledAgentService,
  binding,
  cleanup,
  create,
  launchIdentity,
  listWorktrees,
  prepare,
  request,
  agentFixture,
  versions,
} from "./agents-fixture";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AgyPlugin } from "../../../../src/main/agents/agy-plugin";
import { bundledProvider } from "../../../../src/main/agents/providers/bundled";
import type { AgentProvider } from "../../../../src/main/agents/providers/provider";
import {
  agentProvider,
  replaceConfigProviders,
} from "../../../../src/main/agents/providers/registry";
import { bypassConsentIdentity } from "../../../../src/main/agents/default-arguments";
import codexManifest from "../../../../src/shared/bundled-agents/codex.json";
import { hostRequest } from "../../../../src/shared/terminal-host-protocol";
import { ConfigCatalog } from "../../../../src/main/config/catalog";
import { ConfigFiles } from "../../../../src/main/config/files";
import externalManifest from "../../../fixtures/agent-plugins-v2/external.json";

it("requires human acknowledgement to launch Codex with the bypass alias", async () => {
  const confirm = vi.fn(() => Promise.resolve(false));
  const service = enabledAgentService(
    { listWorktrees, launchIdentity },
    { create },
    undefined,
    undefined,
    new AgyPlugin(),
    confirm,
  );
  agentFixture.service = service;
  service.setHooksEnabled(false);
  const launch = { ...request, agent: "codex", defaultArguments: ["--yolo"] };
  await expect(service.launch(launch)).rejects.toThrow("cancelled");
  expect(confirm).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await expect(service.launch(launch)).resolves.toMatchObject({ bypass: true });
  expect(create.mock.calls[0]?.[0].args).toContain("--yolo");
});

it.each([
  ["opencode", "--auto"],
  ["opencode", "--dangerouslySkipPermissions"],
  ["copilot", "--yolo"],
])(
  "%s bundled launches require current provider consent for inherited config-origin bypass defaults",
  async (id, bypass) => {
    const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
    agentFixture.help += "\n--standalone --session --prompt --auto";
    const provider = agentProvider(id);
    const historical = v2Provider(
      { ...provider.model, executables: ["old-custom-agent"], bypassArguments: [] },
      () => Promise.resolve(),
    );
    const priorIdentity = bypassConsentIdentity(historical);
    const currentIdentity = bypassConsentIdentity(provider);
    if (!priorIdentity || !currentIdentity) throw Error("Missing provider identity");
    const confirm = vi.fn(() => Promise.resolve(false));
    const service = enabledAgentService(
      { listWorktrees, launchIdentity },
      { create },
      undefined,
      undefined,
      new AgyPlugin(),
      confirm,
    );
    const inherited = { ...request, agent: provider.id, defaultArguments: [bypass] };
    service.setHooksEnabled(false);
    service.setBypassIdentities({ [provider.id]: currentIdentity });
    await expect(service.launch({ ...inherited, control: { parentId: "parent" } })).rejects.toThrow(
      "Unattended child bypass is unavailable",
    );
    expect(create).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    service.setBypassIdentities({ [provider.id]: priorIdentity });
    await expect(service.launch(inherited)).rejects.toThrow("cancelled");
    expect(create).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledOnce();
    confirm.mockResolvedValue(true);
    expect(await service.launch(inherited)).toMatchObject({ bypass: true });
    service.release("terminal-id");
    service.setBypassIdentities({ [provider.id]: currentIdentity });
    await service.launch(inherited);
    expect(confirm).toHaveBeenCalledTimes(2);
    service.release("terminal-id");
    service.setBypassIdentities();
    confirm.mockResolvedValue(false);
    await expect(service.launch(inherited)).rejects.toThrow("cancelled");
    expect(confirm).toHaveBeenCalledTimes(3);
    service.dispose();
  },
);

it("v2 checks final environment bypass on every launch, redacts values, and rejects unattended bypass", async () => {
  const { parseAgentManifest } = await import("../../../../src/shared/agent-plugin-parser");
  const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
  const fixture = await import("../../../fixtures/agent-plugin-v2.json");
  const parsed = parseAgentManifest(
    JSON.stringify({
      ...fixture.default,
      files: [],
      launch: { ...fixture.default.launch, mcp: undefined, toolPermissions: undefined },
    }),
  );
  const validate = vi.fn(() => Promise.resolve());
  replaceConfigProviders([v2Provider(parsed.model, validate)]);
  versions[parsed.model.id] = "fixture 1.2.3";
  agentFixture.help = "--inline --prompt --mcp";
  vi.stubEnv("FIXTURE_BYPASS", "private-bypass-value");
  vi.stubEnv("ProgramFiles(x86)", "C:\\Program Files (x86)");
  const approve = vi.fn(() => Promise.resolve(false));
  const revoke = vi.fn();
  const grant = vi.fn(() => Promise.resolve({ env: {}, bind: vi.fn(), dispose: revoke }));
  agentFixture.service = enabledAgentService(
    { listWorktrees, launchIdentity },
    { create },
    prepare,
    grant,
    new AgyPlugin(),
    approve,
  );
  const v2Request = { ...request, agent: parsed.model.id };
  const scan = await agentFixture.service.scan({ [parsed.model.id]: true });
  expect(scan.agents.find((agent) => agent.id === parsed.model.id)).toMatchObject({
    resume: true,
    restoreControl: false,
    source: "agents/fixture-v2.json",
    resumePaste: [{ command: "fixture-v2", selector: "--resume" }],
  });
  await expect(agentFixture.service.launch(v2Request)).rejects.toThrow("cancelled");
  expect(create).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledOnce();
  expect(JSON.stringify(approve.mock.calls)).toContain("FIXTURE_BYPASS: present-nonempty");
  expect(JSON.stringify(approve.mock.calls)).not.toContain("private-bypass-value");
  approve.mockResolvedValue(true);
  const result = await agentFixture.service.launch(v2Request);
  expect(result).toMatchObject({
    bypass: true,
    providerOrigin: "config",
  });
  const spec = create.mock.calls.at(-1)?.[0];
  expect(spec?.env).not.toHaveProperty("ProgramFiles(x86)");
  expect(hostRequest({ type: "create", request: 1, id: "terminal-id", spec })).toBe(true);
  expect(result.conversationId).toMatch(/^[a-f0-9-]{36}$/u);
  expect(create.mock.calls.at(-1)?.[0].env?.["FIXTURE_BYPASS"]).toBe("private-bypass-value");
  agentFixture.service.release(result.id);
  await agentFixture.service.launch(v2Request);
  expect(approve).toHaveBeenCalledTimes(3);
  agentFixture.service.release(result.id);
  await expect(
    agentFixture.service.launch({ ...v2Request, control: { parentId: "parent" }, prompt: "task" }),
  ).rejects.toThrow("Unattended child");
  expect(approve).toHaveBeenCalledTimes(3);
  vi.stubEnv("FIXTURE_BYPASS", "");
  await expect(
    agentFixture.service.launch({ ...v2Request, defaultArguments: ["--resume=abc"] }),
  ).rejects.toThrow("reserved");
  await expect(
    agentFixture.service.launch({
      ...v2Request,
      defaultArguments: ["--yolo"],
      control: { parentId: "parent" },
    }),
  ).rejects.toThrow("Unattended child");
  await expect(
    agentFixture.service.launch({
      ...v2Request,
      conversationId: "saved",
      control: { role: "orchestrator" },
    }),
  ).rejects.toThrow("without MCP");
  validate.mockRejectedValue(Error("Agent plugin changed"));
  await expect(agentFixture.service.launch(v2Request)).rejects.toThrow("changed");
  validate.mockRejectedValue("private validator detail");
  await expect(agentFixture.service.launch(v2Request)).rejects.toMatchObject({
    reason: "agent-provider-changed",
    message: "Agent plugin changed. Review it again.",
  });
});

it("v2 revokes launch on approval races, disposal and failed version/help probes", async () => {
  const { parseAgentManifest } = await import("../../../../src/shared/agent-plugin-parser");
  const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
  const fixture = await import("../../../fixtures/agent-plugin-v2.json");
  const parsed = parseAgentManifest(
    JSON.stringify({
      ...fixture.default,
      files: [],
      launch: { ...fixture.default.launch, mcp: undefined, toolPermissions: undefined },
    }),
  );
  let changed = false;
  const validate = () =>
    changed ? Promise.reject(Error("Agent plugin changed")) : Promise.resolve();
  replaceConfigProviders([v2Provider(parsed.model, validate)]);
  versions[parsed.model.id] = "fixture 1.2.3";
  agentFixture.help = "--inline --prompt";
  const approve = vi.fn(() => {
    changed = true;
    return Promise.resolve(true);
  });
  agentFixture.service = enabledAgentService(
    { listWorktrees, launchIdentity },
    { create },
    undefined,
    undefined,
    new AgyPlugin(),
    approve,
  );
  await agentFixture.service.scan({ [parsed.model.id]: true });
  const v2Request = { ...request, agent: parsed.model.id, defaultArguments: ["--yolo"] };
  await expect(agentFixture.service.launch(v2Request)).rejects.toThrow("changed");
  expect(create).not.toHaveBeenCalled();
  changed = false;
  approve.mockImplementation(() => {
    agentFixture.service.dispose();
    return Promise.resolve(true);
  });
  await expect(agentFixture.service.launch(v2Request)).rejects.toThrow("disposed");
  agentFixture.service = enabledAgentService({ listWorktrees, launchIdentity }, { create });
  agentFixture.failed = "--help";
  const scan = await agentFixture.service.scan({ [parsed.model.id]: true });
  expect(scan.agents.find((agent) => agent.id === parsed.model.id)).toMatchObject({
    hooks: false,
    mcp: false,
    version: "fixture 1.2.3",
  });
  await expect(
    agentFixture.service.launch({ ...request, agent: parsed.model.id, prompt: "task" }),
  ).rejects.toThrow("cannot take");
});

it("discovery reports changed manifest bytes for enabled agents and skips disabled manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-discovery-manifest-"));
  try {
    const files = new ConfigFiles({ root });
    await mkdir(files.path("agents"));
    const path = files.path(`agents/${externalManifest.id}.json`);
    await writeFile(path, JSON.stringify(externalManifest));
    const catalog = new ConfigCatalog(files, new Map(), () => false, {
      applyPlugins: replaceConfigProviders,
    });
    await catalog.scanPlugins();
    await writeFile(path, JSON.stringify({ ...externalManifest, name: "Edited fixture" }));
    const service = enabledAgentService({ listWorktrees, launchIdentity }, { create }, prepare);
    agentFixture.service = service;
    await expect(service.scan({ [externalManifest.id]: true })).rejects.toMatchObject({
      reason: "agent-provider-changed",
    });
    const report = await service.scan({ codex: true, [externalManifest.id]: false });
    expect(report.agents.find((agent) => agent.id === "codex")?.version).toBe(versions.codex);
    expect(report.agents.find((agent) => agent.id === externalManifest.id)?.version).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("v2 identifies saved defaults that exceed the launch argument limit", async () => {
  const defaults = Array.from({ length: 17 }, () => "x".repeat(4096));
  await expect(
    agentFixture.service.launch({ ...request, defaultArguments: defaults }),
  ).rejects.toMatchObject({ message: "Default arguments exceed the launch size limit." });
  expect(create).not.toHaveBeenCalled();
  await expect(agentFixture.service.launch(request)).resolves.toHaveProperty("id", "terminal-id");
});

it("v2 keeps argument size failures without defaults distinct from oversized defaults", async () => {
  const { parseAgentManifest } = await import("../../../../src/shared/agent-plugin-parser");
  const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
  const { model } = parseAgentManifest(JSON.stringify(externalManifest));
  replaceConfigProviders([
    v2Provider(
      {
        ...model,
        launch: {
          ...model.launch,
          arguments: {
            arguments: Array.from({ length: 17 }, () => "x".repeat(4096)),
            when: undefined,
          },
        },
      },
      () => Promise.resolve(),
    ),
  ]);
  const service = enabledAgentService({ listWorktrees, launchIdentity }, { create }, prepare);
  agentFixture.service = service;
  await expect(service.launch({ ...request, agent: model.id })).rejects.toThrow(
    "Expanded launch arguments exceed limits",
  );
  expect(create).not.toHaveBeenCalled();
});

it("v2 classifies a config manifest edit during hook preparation as a provider change", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-launch-manifest-"));
  const manifest = {
    ...externalManifest,
    launch: { ...externalManifest.launch, prompt: { arguments: ["--prompt", "{prompt}"] } },
  };
  const hooks = Promise.withResolvers<typeof binding>();
  const preparing = Promise.withResolvers<undefined>();
  try {
    const files = new ConfigFiles({ root });
    const path = files.path(`agents/${manifest.id}.json`);
    await mkdir(files.path("agents"));
    await writeFile(path, JSON.stringify(manifest));
    const catalog = new ConfigCatalog(files, new Map(), () => false, {
      applyPlugins: replaceConfigProviders,
    });
    await catalog.scanPlugins();
    versions[manifest.id] = "fixture 1.2.3";
    const service = enabledAgentService({ listWorktrees, launchIdentity }, { create }, () => {
      preparing.resolve(undefined);
      return hooks.promise;
    });
    agentFixture.service = service;
    await service.scan({ [manifest.id]: true });
    const launch = service.launch({ ...request, agent: manifest.id, prompt: "Set up host" });
    const refused = expect(launch).rejects.toMatchObject({ reason: "agent-provider-changed" });
    await Promise.race([preparing.promise, launch]);
    await writeFile(path, JSON.stringify({ ...manifest, name: "Edited fixture" }));
    hooks.resolve(binding);
    await refused;
    expect(cleanup).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  } finally {
    hooks.resolve(binding);
    await rm(root, { recursive: true, force: true });
  }
});

it("v2 revokes control credentials before removing launch resources on release, early exit and spawn failure", async () => {
  const { parseAgentManifest } = await import("../../../../src/shared/agent-plugin-parser");
  const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
  const fixture = await import("../../../fixtures/agent-plugin-v2.json");
  const parsed = parseAgentManifest(
    JSON.stringify({
      ...fixture.default,
      files: [],
      launch: { ...fixture.default.launch, mcp: undefined, toolPermissions: undefined },
    }),
  );
  const provider = v2Provider(parsed.model, () => Promise.resolve());
  let revoked = false;
  const dispose = vi.fn(() => {
    expect(revoked).toBe(true);
  });
  const guarded: AgentProvider = {
    ...provider,
    prepareLaunch: async (...args) => {
      const prepared = await provider.prepareLaunch(...args);

      return {
        ...prepared,
        dispose: () => {
          dispose();
          prepared.dispose();
        },
      };
    },
  };
  replaceConfigProviders([guarded]);
  versions[parsed.model.id] = "fixture 1.2.3";
  agentFixture.help = "--inline --prompt";
  const grant = () =>
    Promise.resolve({
      env: {},
      bind: () => undefined,
      dispose: () => {
        revoked = true;
      },
    });
  agentFixture.service = enabledAgentService(
    { listWorktrees, launchIdentity },
    { create },
    undefined,
    grant,
  );
  const v2Request = { ...request, agent: parsed.model.id };
  for (const mode of ["release", "early", "failure"]) {
    revoked = false;
    create.mockImplementation(() => {
      if (mode === "failure") throw Error("spawn failed");
      if (mode === "early") agentFixture.service.release("terminal-id");
      return "terminal-id";
    });
    if (mode === "failure")
      await expect(agentFixture.service.launch(v2Request)).rejects.toThrow("spawn failed");
    else {
      const result = await agentFixture.service.launch(v2Request);
      if (mode === "release") agentFixture.service.release(result.id);
    }
  }
  expect(dispose).toHaveBeenCalledTimes(3);
});

it("rejects context-selected bundled disclosures without a consent mechanism", async () => {
  const data = structuredClone(codexManifest);
  data.id = "codex-revised";
  const notify = data.hooks.channels.find((channel) => channel.id === "notify");
  if (!notify) throw new Error("Missing notify channel");
  Object.assign(notify, {
    disclosure: {
      id: "replacement",
      text: "Channel replacement disclosure",
      acknowledgement: "profile",
    },
  });
  notify.when.all.push({ field: "control", op: "eq", value: true });
  const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  replaceConfigProviders([bundledProvider(data, data.id, digest)]);
  const dispose = vi.fn();
  agentFixture.service = enabledAgentService(
    { listWorktrees, launchIdentity },
    { create },
    prepare,
    () =>
      Promise.resolve({
        env: { FOOM_CONTROL_URL: "http://127.0.0.1:1234/control/v1" },
        bind: vi.fn(),
        dispose,
      }),
  );
  await expect(agentFixture.service.launch({ ...request, agent: data.id })).rejects.toThrow(
    "Channel replacement disclosure",
  );
  expect(create).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
});

it("checks manifest environment after layering and rejects its bypass for children", async () => {
  const { parseAgentManifest } = await import("../../../../src/shared/agent-plugin-parser");
  const { v2Provider } = await import("../../../../src/main/agents/providers/v2");
  const fixture = await import("../../../fixtures/agent-plugin-v2.json");
  const parsed = parseAgentManifest(
    JSON.stringify({
      ...fixture.default,
      files: [],
      launch: {
        ...fixture.default.launch,
        mcp: undefined,
        toolPermissions: undefined,
        environment: [{ name: "FIXTURE_BYPASS", value: "manifest-value" }],
      },
    }),
  );
  replaceConfigProviders([v2Provider(parsed.model, () => Promise.resolve())]);
  versions[parsed.model.id] = "fixture 1.2.3";
  agentFixture.help = "--inline --prompt";
  vi.stubEnv("FIXTURE_BYPASS", "");
  const approve = vi.fn(() => Promise.resolve(true));
  agentFixture.service = enabledAgentService(
    { listWorktrees, launchIdentity },
    { create },
    prepare,
    undefined,
    new AgyPlugin(),
    approve,
  );
  const result = await agentFixture.service.launch({
    ...request,
    agent: parsed.model.id,
    environment: [[{ name: "FIXTURE_BYPASS", value: "user-value" }]],
  });
  expect(result.bypass).toBe(true);
  expect(result.environment).toContain("FIXTURE_BYPASS");
  expect(create.mock.calls.at(-1)?.[0].env?.["FIXTURE_BYPASS"]).toBe("manifest-value");
  expect(JSON.stringify(approve.mock.calls)).toContain("FIXTURE_BYPASS: present-nonempty");
  expect(JSON.stringify(approve.mock.calls)).not.toContain("manifest-value");
  agentFixture.service.release(result.id);
  await expect(
    agentFixture.service.launch({
      ...request,
      agent: parsed.model.id,
      control: { parentId: "parent" },
      prompt: "task",
    }),
  ).rejects.toThrow("Unattended child");
});
