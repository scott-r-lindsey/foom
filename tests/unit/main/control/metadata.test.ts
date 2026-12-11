import { remoteOrchestratorControl } from "../../../../src/main/control/remote-control";
import { remotePublicResult } from "../../../../src/shared/remote-agent-protocol";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ControlService } from "../../../../src/main/control/service";
import { Operations } from "../../../../src/main/control/operations";
import { metadataName, SessionMetadata } from "../../../../src/main/control/metadata";
import type { WorkspaceTerminal } from "../../../../src/shared/workspace";
it("bounds and scopes metadata without leaking reasons, paths, credentials or output", () => {
  const repo = join(tmpdir(), "repo");
  const rows: WorkspaceTerminal[] = Array.from({ length: 102 }, (_, index) => ({
    id: `id${String(index)}`,
    agent: "claude",
    kind: "agent",
    repository: repo,
    worktree: repo,
    branch: "token=supersecret",
    attention: "evaluator",
    state: {
      id: `id${String(index)}`,
      verdictId: null,
      state: "needs_input",
      reason: "private output",
      signal: "private signal",
      timestamp: 123,
      confidence: 1,
    },
  }));
  const first = rows[0];
  if (!first) throw new Error("Missing fixture");
  first.permissionLevel = "full";
  rows.push({ ...first, id: "foreign", repository: join(tmpdir(), "foreign") });
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
    () => rows,
  );
  const grant = service.prepare(repo, repo);
  grant.bind("terminal");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const call = (method: string, params: unknown = {}) =>
    service.dispatch(actor, { version: 1, instanceId: service.instanceId, method, params });
  const result = call("sessions");
  expect(result).toMatchObject({ nextCursor: "id99" });
  expect(call("session_state", { id: "id0" })).toMatchObject({
    permissionLevel: "full",
    name: "[REDACTED CREDENTIAL]",
    reason: "needs_input",
    attentionKind: "unknown",
  });
  expect(JSON.stringify(result)).not.toMatch(/supersecret|private output|private signal|foreign/u);
  expect(call("sessions", { cursor: "id99" })).toMatchObject({ nextCursor: null });
  expect(call("sessions", { limit: 1 })).toMatchObject({ nextCursor: "id0" });
  for (const params of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { limit: "1" },
    { repository: repo },
  ])
    expect(() => call("sessions", params)).toThrow("invalid_request");
  for (const id of ["foreign", "missing"]) {
    expect(() => call("session_state", { id })).toThrow("not_found");
    expect(() => call("sessions", { cursor: id })).toThrow("not_found");
  }
  expect(call("session_state", { id: "id0" })).toMatchObject({ id: "id0" });
  first.exited = true;
  first.state = null;
  first.branch = null;
  expect(call("session_state", { id: "id0" })).toMatchObject({
    state: "exited",
    attentionKind: null,
  });
  first.exited = false;
  expect(call("session_state", { id: "id0" })).toMatchObject({ state: "quiet_ok" });
  expect(metadataName("x".repeat(4097))).toBe("[redacted]");
  expect(metadataName("word ".repeat(100))).toHaveLength(160);
  expect(metadataName("a\u202eb\nc")).toBe("a b c");
});
it("rechecks revocation during metadata collection", () => {
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
    () => {
      grant.dispose();
      return [];
    },
  );
  const grant = service.prepare(tmpdir(), tmpdir());
  grant.bind("terminal");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  expect(() =>
    service.dispatch(actor, {
      version: 1,
      instanceId: service.instanceId,
      method: "sessions",
      params: {},
    }),
  ).toThrow("unauthorized");
});

it("tracks current execution and changes revisions on relaunch, attention and exit", () => {
  const repo = tmpdir();
  const execution = {
    terminalId: "terminal",
    launch: 1,
    revision: 1,
    turn: 1,
    phase: "working" as const,
  };
  const row: WorkspaceTerminal = {
    id: "terminal",
    kind: "agent",
    agent: "codex",
    repository: repo,
    worktree: repo,
    branch: null,
    attention: "evaluator",
    execution,
    state: {
      id: "terminal",
      state: "done",
      execution: { ...execution, revision: 0 },
      timestamp: 1,
      verdictId: null,
      reason: "private",
      signal: "private",
      confidence: 1,
    },
  };
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
    () => [row],
  );
  const grant = service.prepare(repo, repo);
  grant.bind("terminal");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const call = () =>
    service.dispatch(actor, {
      version: 1,
      instanceId: service.instanceId,
      method: "session_state",
      params: { id: "terminal" },
    });
  const working = call();
  expect(working).toMatchObject({ state: "working" });
  expect(call()).toEqual(working);
  row.execution = { ...execution, phase: "blocked", revision: 2 };
  expect(call()).toMatchObject({ state: "needs_input" });
  expect(call()).not.toEqual(working);
  row.execution = { ...execution, phase: "idle" };
  expect(call()).toMatchObject({ state: "quiet_ok" });
  if (!row.state) throw new Error("Expected verdict");
  row.state = { ...row.state, execution: row.execution, state: "working" };
  expect(call()).toMatchObject({ state: "quiet_ok" });
  row.state.state = "done";
  expect(call()).toMatchObject({ state: "done" });
  row.execution = { ...row.execution, phase: "starting" };
  expect(call()).toMatchObject({ state: "done" });
  row.exited = true;
  expect(call()).toMatchObject({ state: "exited" });
});

it("reports only fixed provider metadata while the verdict is current", () => {
  const repo = tmpdir();
  const row: WorkspaceTerminal = {
    id: "child",
    kind: "agent",
    agent: "codex",
    repository: repo,
    worktree: repo,
    branch: null,
    attention: "evaluator",
    outputRevision: 1,
    state: {
      id: "child",
      verdictId: "v1",
      state: "needs_input",
      attentionKind: "provider",
      reason: "private provider output",
      signal: "private signal",
      confidence: 1,
      timestamp: 1,
      outputRevision: 1,
    },
  };
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
    () => [row],
  );
  const grant = service.prepare(repo, repo);
  grant.bind("parent");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const call = () =>
    service.dispatch(actor, {
      version: 1,
      instanceId: service.instanceId,
      method: "session_state",
      params: { id: "child" },
    });
  const stalled = call();
  expect(stalled).toMatchObject({
    state: "needs_input",
    reason: "provider_unavailable",
    attentionKind: "provider",
  });
  expect(JSON.stringify(stalled)).not.toMatch(/private provider output|private signal/);
  row.outputRevision = 2;
  expect(call()).toMatchObject({ reason: "quiet_ok", attentionKind: null, verdictId: null });
  row.exited = true;
  expect(call()).toMatchObject({ reason: "exited", attentionKind: null });
});

it("projects one fresh repository-scoped snapshot for a batch of ten wait targets", () => {
  const repo = tmpdir();
  const rows: WorkspaceTerminal[] = Array.from({ length: 10 }, (_, index) => ({
    id: `child-${String(index)}`,
    agent: "claude",
    kind: "agent",
    repository: repo,
    worktree: repo,
    branch: "main",
    attention: "evaluator",
    state: null,
  }));
  const source = vi.fn(() => rows);
  const metadata = new SessionMetadata(source);
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
    source,
  );
  const grant = service.prepare(repo, repo);
  grant.bind("parent");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const ids = rows.map((row) => row.id).reverse();
  const before = metadata.states(actor, ids);
  expect(source).toHaveBeenCalledTimes(1);
  expect(before.map((row) => row.id)).toEqual(ids);
  source.mockClear();
  expect(before).toEqual(ids.map((id) => metadata.read(actor, "session_state", { id })));
  expect(source).toHaveBeenCalledTimes(10);
  const first = rows[0];
  if (!first) throw new Error("Missing fixture");
  first.outputRevision = 1;
  const after = metadata.states(actor, ids);
  expect(after.at(-1)?.revision).not.toBe(before.at(-1)?.revision);
  first.repository = join(repo, "foreign");
  expect(() => metadata.states(actor, [first.id])).toThrow("not_found");
  expect(() => metadata.states(actor, ["missing"])).toThrow("not_found");
});

it("exposes requested selections alongside handoff metadata", () => {
  const row: WorkspaceTerminal = {
    id: "child",
    agent: "claude",
    kind: "agent",
    repository: "/repo",
    worktree: "/tree",
    branch: "child",
    attention: "hooks",
    state: null,
    selection: { model: "requested", effort: "high" },
  };
  const metadata = new SessionMetadata(() => [row]);
  expect(
    metadata.states(
      {
        role: "orchestrator",
        terminalId: "parent",
        parentId: null,
        repository: "/repo",
        worktree: "/repo",
        generation: "g",
        sessionId: "s",
        grantedAt: "now",
      },
      ["child"],
    )[0],
  ).toMatchObject({ selection: row.selection });
});

it("host filters and metadata keep identical remote paths distinct and attach fleet facts only for orchestrators", async () => {
  const repository = join(tmpdir(), "fleet");
  const row: WorkspaceTerminal = {
    id: "local",
    agent: "claude",
    kind: "agent",
    repository,
    worktree: repository,
    branch: "main",
    attention: "evaluator",
    state: null,
    placement: { kind: "local" },
  };
  const rows = [
    row,
    { ...row, id: "remote", placement: { kind: "remote" as const, host: "worker" } },
  ];
  const hosts = vi.fn(() =>
    Promise.resolve([
      { host: "worker", resources: { cores: 8 }, agents: [{ id: "codex", state: "missing" }] },
    ]),
  );
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => {},
    ),
    () => rows,
    { call: vi.fn(), hosts },
  );
  const grant = service.prepare(repository, repository, "orchestrator");
  grant.bind("parent");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const call = (method: string, params = {}) =>
    service.call(actor, { version: 1, instanceId: service.instanceId, method, params });
  expect(await call("sessions", { host: "worker" })).toMatchObject({
    sessions: [{ id: "remote", host: "worker" }],
    hosts: [{ host: "worker" }],
  });
  expect(hosts).toHaveBeenLastCalledWith(true);
  hosts.mockClear();
  const state = await call("session_state", { id: "local" });
  expect(state).not.toHaveProperty("hosts");
  expect(await call("session_state", { id: "local", includeHosts: false })).toEqual(state);
  for (const includeHosts of ["true", 1, null])
    await expect(call("session_state", { id: "local", includeHosts })).rejects.toThrow(
      "invalid_request",
    );
  expect(hosts).not.toHaveBeenCalled();
  expect(await call("session_state", { id: "local", includeHosts: true })).toMatchObject({
    host: null,
    placement: { kind: "local" },
    hosts: [{ host: "worker" }],
  });
  expect(hosts).toHaveBeenLastCalledWith(false);
  const remote = remoteOrchestratorControl(service, () => actor);
  expect(remotePublicResult(await remote("session_state", { id: "local" }))).toEqual(state);
  expect(
    remotePublicResult(await remote("session_state", { id: "local", includeHosts: true })),
  ).toMatchObject({
    hosts: [{ host: "worker" }],
  });
  const identity = remotePublicResult(await remote("whoami", {}));
  expect(identity).not.toHaveProperty("launchReasons");
  const catalog = remotePublicResult(await remote("whoami", { errors: true }));
  expect(catalog).toMatchObject({
    role: "orchestrator",
  });
  expect(catalog).toHaveProperty("launchReasons.no-commits");
  expect(catalog).toHaveProperty("removalReasons.not_found");
  expect(catalog).not.toHaveProperty("terminalId");
  expect(catalog).not.toHaveProperty("generation");
  await expect(call("session_state", { id: "remote", host: "other" })).rejects.toThrow("not_found");
  await expect(call("sessions", { host: "-evil" })).rejects.toThrow("invalid_request");
  hosts.mockClear();
  service.setRole("parent", "agent");
  const ordinary = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  expect(
    await service.call(ordinary, {
      version: 1,
      instanceId: service.instanceId,
      method: "session_state",
      params: { id: "local", includeHosts: true },
    }),
  ).not.toHaveProperty("hosts");
  expect(hosts).not.toHaveBeenCalled();
  service.close();
});

it("closing inventory remains truthful and changes revision through cleanup failure", () => {
  const rows: WorkspaceTerminal[] = [
    {
      id: "child",
      kind: "agent",
      agent: "claude",
      repository: "/repo",
      worktree: "/tree",
      branch: "feature",
      attention: "evaluator",
      state: null,
      exited: true,
      closeState: "closing",
    },
  ];
  const service = new ControlService(
    new Operations(
      () => Promise.resolve(),
      () => undefined,
    ),
    () => rows,
  );
  const grant = service.prepare("/repo", "/tree");
  grant.bind("parent");
  const actor = service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const call = () =>
    service.dispatch(actor, {
      version: 1,
      instanceId: service.instanceId,
      method: "session_state",
      params: { id: "child" },
    });
  const before = call();
  expect(before).toMatchObject({ id: "child", state: "exited", closeState: "closing" });
  const row = rows[0];
  if (!row) throw new Error("Missing child");
  row.closeState = "failed";
  expect(call()).toMatchObject({ closeState: "failed" });
  expect(call()).not.toEqual(before);
});
