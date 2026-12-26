import { LocalLedger } from "../../../src/main/control/local-ledger";
import { object } from "../../../src/shared/control-validation";
import { harness, other } from "../main/control/orchestration-helpers";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { TLSSocket } from "node:tls";
import type { LocalReader } from "../../../src/shared/terminal-host-local-policy";
import { ControlService } from "../../../src/main/control/service";
import { Operations } from "../../../src/main/control/operations";
import { manageLocalSessions } from "../../../src/main/terminals/local-inventory-client";
import { localInventoryServer } from "../../../src/terminal-host/local-inventory";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { agentProvider } from "../../../src/main/agents/providers/registry";
import { LocalEndpoints, type LocalPolicy } from "../../../src/terminal-host/local-endpoints";
import { LocalSessions } from "../../../src/terminal-host/local-sessions";

const manager = vi.hoisted(() => ({
  create: vi.fn(),
  detach: vi.fn(),
  kill: vi.fn(),
  shutdown: vi.fn(),
  exit: vi.fn<(id: string, code: number) => void>(),
}));
vi.mock("../../../src/terminal-host/terminal-manager", () => ({
  TerminalManager: function (exit: (id: string, code: number) => void) {
    manager.exit.mockImplementation(exit);
    return manager;
  },
}));

const client = { exit: vi.fn(), output: vi.fn(() => true), dropped: vi.fn() };
const spec = { command: "/fixture", cwd: "/", args: [], cols: 80, rows: 24 };
function mapping(agent: "claude" | "codex" | "agy") {
  return {
    agent,
    channels: new Map(agentProvider(agent).model.hooks?.channels.map((c) => [c.id, c])),
  };
}
const invocation = mapping("claude");
const policy = vi.fn<LocalPolicy>();
const event = {
  session_id: "conversation",
  hook_event_name: "UserPromptSubmit",
  prompt: "do not forward",
};
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    clientInfo: { name: "fixture", version: "1" },
    capabilities: {},
  },
};
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };

describe.skipIf(process.platform === "win32")("host-owned invocation endpoints", () => {
  const idle = vi.fn();
  let root: string;
  let endpoints: LocalEndpoints;
  let host: LocalSessions;
  let app: ReturnType<LocalSessions["connect"]>;
  let launch: ReturnType<typeof app.create>;
  let binding: ReturnType<typeof app.bindInvocation>;
  beforeEach(async () => {
    vi.clearAllMocks();
    policy.mockResolvedValue({ status: 200, body: { result: "ok" } });
    root = realpathSync(mkdtempSync(join(tmpdir(), "foom-invocation-")));
    endpoints = await LocalEndpoints.listen(root);
    host = new LocalSessions(idle, endpoints);
    app = host.connect({ ...client, policy });
    launch = app.create("one", spec);
    binding = app.bindInvocation(launch, invocation);
  });
  afterEach(() => {
    vi.useRealTimers();
    endpoints.close();
    rmSync(root, { recursive: true, force: true });
  });
  function headers(path: string) {
    const env = binding.env;
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: path === "/hooks" ? env.FOOM_TOKEN : "Bearer " + env.FOOM_CONTROL_TOKEN,
      "x-foom-session": env.FOOM_SESSION,
      "x-foom-channel": "lifecycle",
    };
  }
  function send(path: string, input: unknown, extra: Record<string, string> = {}, method = "POST") {
    return fetch(new URL(path, binding.env.FOOM_HOOK_URL), {
      method,
      headers: { ...headers(path), ...extra },
      ...(method === "POST" ? { body: JSON.stringify(input) } : {}),
    });
  }
  function control() {
    return send("/control/v1", {
      version: 1,
      instanceId: launch.epoch,
      method: "whoami",
      params: {},
    });
  }
  async function start() {
    const response = await send("/mcp", initialize);
    expect(response.status).toBe(200);
    const session = response.headers.get("mcp-session-id");
    if (!session) throw new Error("Missing session");
    return { "mcp-session-id": session };
  }
  test("only a live bearer can submit a ledger-backed operation and recover it over MCP", async () => {
    const profileId = randomBytes(16).toString("hex");
    const secret = randomBytes(32);
    const socket = join(root, "s");
    const server = localInventoryServer(host, profileId, secret, "e".repeat(64));
    const peers = new Set<TLSSocket>();
    server.on("secureConnection", (peer: TLSSocket) => peers.add(peer));
    let secretText = "";
    const ledger = await LocalLedger.open(root, host.epoch, [launch], "new-host", {
      supported: () => true,
      available: () => true,
      encrypt: (value) => {
        secretText = value;
        return randomBytes(32);
      },
      decrypt: () => secretText,
    });
    const h = harness();
    const { grant } = h.launchParent(launch.id, other);
    const policy = h.service.localEffects(ledger, [
      { launch, token: grant.env["FOOM_CONTROL_TOKEN"] ?? "" },
    ]);
    server.listen(socket);
    try {
      await once(server, "listening");
      const lease = await manageLocalSessions(
        { socket, profileId, secret },
        host.epoch,
        new Set(),
        false,
        policy,
      );
      const params = { idempotencyKey: "wire", branch: "fixture" };
      const request = { version: 1, instanceId: host.epoch, method: "create_worktree", params };
      expect(
        (await send("/control/v1", request, { authorization: "Bearer " + "f".repeat(64) })).status,
      ).toBe(401);
      expect(h.host.createWorktree).not.toHaveBeenCalled();
      const first = await send("/control/v1", request);
      expect(first.status).toBe(200);
      const receipt = object(await first.json())["result"];
      expect(receipt).toMatchObject({ action: "create_worktree", status: "succeeded" });
      const session = await start();
      await send("/mcp", initialized, session);
      const call = {
        ...list,
        method: "tools/call",
        params: { name: "create_worktree", arguments: params },
      };
      expect(await (await send("/mcp", call, session)).json()).toMatchObject({
        result: { structuredContent: receipt },
      });
      lease.disconnect();
      // Only the reconnect inventory can tell main about this new launch.
      const interim = host.connect(client);
      const fresh = interim.create("parent", spec);
      const freshBinding = interim.bindInvocation(fresh, invocation);
      interim.disconnect();
      const renewed = await manageLocalSessions(
        { socket, profileId, secret },
        host.epoch,
        new Set(),
        false,
        h.service.localEffects(ledger, [
          { launch, token: grant.env["FOOM_CONTROL_TOKEN"] ?? "" },
          { launch: fresh, token: h.grant.env["FOOM_CONTROL_TOKEN"] ?? "" },
        ]),
      );
      expect(object(await (await send("/control/v1", request)).json())["result"]).toEqual(receipt);
      grant.dispose();
      expect((await send("/control/v1", request)).status).toBe(503);
      expect(h.host.createWorktree).toHaveBeenCalledOnce();
      binding = freshBinding;
      expect(await (await control()).json()).toMatchObject({ result: { role: "orchestrator" } });
      renewed.disconnect();
    } finally {
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      await ledger.close();
    }
  });
  test("leases only synchronous reads over authenticated management and rechecks the exact grant", async () => {
    const profileId = randomBytes(16).toString("hex");
    const secret = randomBytes(32);
    const socket = join(root, "s");
    const server = localInventoryServer(host, profileId, secret, "f".repeat(64));
    const service = new ControlService(
      new Operations(
        () => Promise.resolve(),
        () => undefined,
      ),
    );
    const grant = service.prepare(root, root, "orchestrator");
    grant.bind(launch.id);
    const token = grant.env["FOOM_CONTROL_TOKEN"] ?? "";
    const reader = vi.fn(service.localReader([{ launch, token }]));
    const open = (policy?: LocalReader) =>
      manageLocalSessions({ socket, profileId, secret }, host.epoch, new Set(), false, policy);
    server.listen(socket);
    await once(server, "listening");
    const peers = new Set<TLSSocket>();
    server.on("secureConnection", (peer: TLSSocket) => peers.add(peer));
    try {
      await expect(
        manageLocalSessions(
          { socket, profileId, secret: randomBytes(32) },
          host.epoch,
          new Set(),
          false,
          reader,
        ),
      ).rejects.toThrow("unavailable");
      const lease = await open(reader);
      const session = await start();
      expect((await send("/mcp", initialized, session)).status).toBe(202);
      const [rows, identity, tools] = await Promise.all([
        lease.list(),
        control(),
        send("/mcp", list, session),
      ]);
      expect(rows).toEqual([launch]);
      expect(await identity.json()).toMatchObject({
        result: { role: "orchestrator", capabilities: ["whoami", "sessions", "manual"] },
      });
      expect(await tools.json()).toMatchObject({
        result: { tools: [{ name: "manual" }, { name: "whoami" }, { name: "sessions" }] },
      });
      const tool = (name: string) =>
        send("/mcp", { ...list, method: "tools/call", params: { name } }, session);
      expect(await (await tool("sessions")).json()).toMatchObject({
        result: { structuredContent: { sessions: [] } },
      });
      for (const method of [
        "launch",
        "handoff",
        "prompt",
        "session_state",
        "operation_status",
        "release_cli",
        "open_preview",
        "board_read",
        "unknown",
      ]) {
        const refused = await tool(method);
        expect(refused.status).toBe(200);
        expect(await refused.json()).toEqual({
          jsonrpc: "2.0",
          id: list.id,
          result: { isError: true, content: [{ type: "text", text: "forbidden" }] },
        });
        expect(
          (await send("/control/v1", { version: 1, instanceId: launch.epoch, method, params: {} }))
            .status,
        ).toBe(403);
      }
      const old = await open();
      expect((await control()).status).toBe(503);
      expect((await tool("sessions")).status).toBe(503);
      const count = reader.mock.calls.length;
      const replacement = await open(reader);
      expect(await replacement.list()).toEqual([launch]);
      expect(reader).toHaveBeenCalledTimes(count);
      expect(old.closed()).toBe(true);
      service.setRole(launch.id, "agent");
      expect(await (await tool("whoami")).json()).toMatchObject({
        result: { structuredContent: { role: "agent" } },
      });
      grant.dispose();
      const other = service.prepare(root, root);
      other.bind(launch.id);
      expect((await control()).status).toBe(503);
      reader.mockResolvedValueOnce({ status: 200, body: { result: "a".repeat(300000) } });
      expect((await control()).status).toBe(503);
      expect(
        (await send("/mcp", { jsonrpc: "2.0", method: "notifications/foo" }, session)).status,
      ).toBe(503);
      other.dispose();
      replacement.disconnect();
    } finally {
      grant.dispose();
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  });
  test("keeps the original grant, protocol and private files through app loss and discards absent calls", async () => {
    const file = join(binding.directory, "observer");
    writeFileSync(file, "fixture", { mode: 0o600 });
    expect(statSync(binding.directory).mode & 0o777).toBe(0o700);
    const session = await start();
    expect((await send("/mcp", initialized, session)).status).toBe(202);
    app.disconnect();
    expect(existsSync(file)).toBe(true);
    for (const response of [await control(), await send("/mcp", list, session)]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "unavailable" });
    }
    expect((await send("/hooks", event)).status).toBe(204);
    expect((await send("/hooks", { ...event, session_id: "changed" })).status).toBe(400);
    expect((await send("/hooks", { ...event, hook_event_name: "Ignored" })).status).toBe(204);
    expect(() => app.hookEvidence(launch, 0)).toThrow("Stale");
    const next = vi.fn<LocalPolicy>().mockResolvedValue({ status: 200 });
    const back = host.connect({ ...client, policy: next });
    expect(back.inventory()).toEqual([launch]);
    const evidence = back.hookEvidence(launch, 0);
    expect(evidence).toMatchObject({
      launch,
      through: 1,
      events: [{ sequence: 1, signal: { terminalId: "one", action: "working" } }],
    });
    expect(JSON.stringify(evidence)).not.toContain(event.prompt);
    expect(policy).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
    expect((await send("/mcp", list, session)).status).toBe(200);
    expect((await control()).status).toBe(200);
    expect(next.mock.calls.map(([call]) => [call.launch, call.adapter])).toEqual([
      [launch, "mcp"],
      [launch, "control"],
    ]);
    back.disconnect();
    manager.exit("one", 7);
    expect(existsSync(file)).toBe(false);
    expect(host.connect(client).inventory()).toEqual([{ ...launch, code: 7 }]);
    expect((await send("/hooks", event)).status).toBe(401);
    await host.connect(client).shutdown();
  });

  test("refuses foreign credentials, protocol sessions, stale generations and revoked calls before policy", async () => {
    const session = await start();
    const other = app.bindInvocation(app.create("other", spec), {
      ...invocation,
      launchFacts: { hooksEnabled: true },
    });
    expect(() => app.bindInvocation(launch, invocation)).toThrow("unavailable");
    expect(() => {
      app.revokeInvocation({ ...launch, generation: "wrong" });
    }).toThrow("Unknown");
    for (const token of [launch.id, other.env.FOOM_TOKEN, binding.env.FOOM_CONTROL_TOKEN]) {
      expect((await send("/hooks", event, { authorization: token })).status).toBe(401);
    }
    expect(
      (
        await send("/mcp", list, {
          ...session,
          authorization: "Bearer " + other.env.FOOM_CONTROL_TOKEN,
        })
      ).status,
    ).toBe(404);
    expect(
      (await send("/mcp", initialize, { authorization: "Bearer " + binding.env.FOOM_TOKEN }))
        .status,
    ).toBe(401);
    expect((await send("/control/v1", { version: 1, instanceId: "foreign" })).status).toBe(400);
    expect((await send("/hooks", event)).status).toBe(204);
    expect(app.hookEvidence(launch, 0).through).toBe(1);
    app.revokeInvocation(launch);
    expect(() => app.hookEvidence(launch, 0)).toThrow("unavailable");
    expect((await control()).status).toBe(401);
    expect(existsSync(binding.directory)).toBe(true);
    manager.exit("one", 0);
    expect(existsSync(binding.directory)).toBe(false);
    app.close(launch);
    const replacement = app.create("one", spec);
    app.bindInvocation(replacement, invocation);
    expect((await send("/hooks", event)).status).toBe(401);
    expect(() => app.hookEvidence(launch, 0)).toThrow("Unknown");
    expect(app.hookEvidence(replacement, 0)).toMatchObject({ through: 0, events: [] });
    expect(policy).toHaveBeenCalledOnce();
    await app.shutdown();
    expect(existsSync(other.directory)).toBe(false);
  });

  test("only the current lease reads a live generation, and a read never consumes or mutates evidence", async () => {
    const shell = app.create("shell", spec);
    expect(() => app.hookEvidence(shell, 0)).toThrow("unavailable");
    expect(app.hookEvidence(launch, 0)).toMatchObject({
      through: 0,
      events: [],
      continuity: "contiguous",
    });
    for (const invalid of [-1, 0.5, NaN, Infinity, 1, Number.MAX_SAFE_INTEGER + 1])
      expect(() => app.hookEvidence(launch, invalid)).toThrow("cursor");
    expect((await send("/hooks", event)).status).toBe(204);
    const before = app.hookEvidence(launch, 0);
    if (before.continuity !== "contiguous" || !before.latest || !before.events[0])
      throw new Error("Missing signal");
    before.latest.action = "failed";
    before.events[0].signal.action = "failed";
    before.launch.id = "changed";
    const back = host.connect(client);
    expect(() => app.hookEvidence(launch, 0)).toThrow("Stale");
    for (const foreign of [
      { ...launch, epoch: "other" },
      { ...launch, generation: shell.generation },
    ])
      expect(() => back.hookEvidence(foreign, 0)).toThrow("Unknown");
    expect(back.hookEvidence(launch, 0)).toMatchObject({
      launch,
      latest: { action: "working" },
      events: [{ sequence: 1, signal: { action: "working" } }],
    });
    expect((await send("/hooks", { ...event, hook_event_name: "PermissionRequest" })).status).toBe(
      204,
    );
    expect(back.hookEvidence(launch, before.through)).toMatchObject({
      through: 2,
      latest: { action: "needs_input" },
      events: [{ sequence: 2, signal: { action: "needs_input" } }],
    });
    expect(back.hookEvidence(launch, 2)).toMatchObject({
      events: [],
      latest: { action: "needs_input" },
    });
    manager.exit(launch.id, 17);
    expect(() => back.hookEvidence(launch, 0)).toThrow("unavailable");
    expect(back.inventory()).toContainEqual({ ...launch, code: 17 });
  });

  test("reports an unknown interval after overflow, preserving the exact retained boundary", async () => {
    app.disconnect();
    for (let i = 0; i < 64; i++) expect((await send("/hooks", event)).status).toBe(204);
    const back = host.connect(client);
    const full = back.hookEvidence(launch, 0);
    if (full.continuity !== "contiguous") throw new Error("Early overflow");
    expect(full.events).toHaveLength(64);
    expect((await send("/hooks", { ...event, hook_event_name: "Stop" })).status).toBe(204);
    const lost = back.hookEvidence(launch, 0);
    expect(lost).toMatchObject({
      through: 65,
      continuity: "unknown",
      overflow: true,
      sourceGap: false,
      latest: { action: "classify" },
    });
    expect(lost).not.toHaveProperty("events");
    const retained = back.hookEvidence(launch, 1);
    if (retained.continuity !== "contiguous") throw new Error("Missing boundary");
    expect(retained.events.map((e) => e.sequence)).toEqual(
      Array.from({ length: 64 }, (_, i) => i + 2),
    );
    expect(back.hookEvidence(launch, 0)).toEqual(lost);
  });

  test("ordered source gaps and delayed Stops never create a replayable completion", async () => {
    const stop = {
      conversationId: "agy1",
      fullyIdle: true,
      terminationReason: "model_stop",
      tool_input: "private",
    };
    async function post(sequence: number, name: string) {
      return (
        await send("/hooks", stop, { "x-foom-event": name, "x-foom-sequence": String(sequence) })
      ).status;
    }
    const first = app.create("first-gap", spec);
    binding = app.bindInvocation(first, mapping("agy"));
    expect(await post(2, "PreInvocation")).toBe(204);
    expect(app.hookEvidence(first, 0)).toMatchObject({
      through: 1,
      continuity: "unknown",
      sourceGap: true,
    });
    const ordered = app.create("ordered", spec);
    binding = app.bindInvocation(ordered, mapping("agy"));
    expect(await post(0, "Stop")).toBe(400);
    expect(await post(1, "PreInvocation")).toBe(204);
    expect(await post(2, "PreToolUse")).toBe(204);
    expect(app.hookEvidence(ordered, 0)).toMatchObject({ through: 2, continuity: "contiguous" });
    expect(await post(4, "Stop")).toBe(204);
    expect(await post(3, "Stop")).toBe(204);
    expect(await post(4, "PreToolUse")).toBe(204);
    const lost = app.hookEvidence(ordered, 2);
    expect(lost).toMatchObject({
      through: 3,
      continuity: "unknown",
      sourceGap: true,
      overflow: false,
      latest: { action: "classify", fullyIdle: true, terminationReason: "model_stop" },
    });
    expect(lost).not.toHaveProperty("events");
    expect(JSON.stringify(lost)).not.toContain("private");
    expect(await post(5, "PreToolUse")).toBe(204);
    expect(app.hookEvidence(ordered, 2)).toMatchObject({
      continuity: "unknown",
      latest: { action: "working" },
    });
    expect(app.hookEvidence(ordered, 3)).toMatchObject({
      continuity: "contiguous",
      events: [{ sequence: 4, signal: { action: "working" } }],
    });
    expect(app.hookEvidence(launch, 0)).toMatchObject({ through: 0, events: [] });
  });

  test("one host sequence spans channels and omits duplicate notify payloads", async () => {
    const codex = app.create("codex", spec);
    binding = app.bindInvocation(codex, mapping("codex"));
    expect(
      (await send("/hooks", { ...event, turn_id: "turn-private" }, { "x-foom-sequence": "57" }))
        .status,
    ).toBe(204);
    const notify = {
      type: "agent-turn-complete",
      "turn-id": "turn-private",
      "thread-id": "conversation",
      "input-messages": ["sensitive"],
    };
    for (let i = 0; i < 2; i++)
      expect((await send("/hooks", notify, { "x-foom-channel": "notify" })).status).toBe(204);
    const read = app.hookEvidence(codex, 0);
    expect(read).toMatchObject({
      through: 2,
      continuity: "contiguous",
      events: [
        { sequence: 1, signal: { channel: "lifecycle", action: "working" } },
        { sequence: 2, signal: { channel: "notify", action: "classify" } },
      ],
    });
    expect(JSON.stringify(read)).not.toMatch(/turn-private|sensitive|do not forward/u);
  });

  test("limits requests and aborts in-flight work on replacement, revocation and policy failure", async () => {
    const pending = Promise.withResolvers<{ status: number }>();
    policy.mockReturnValue(pending.promise);
    const calls = Array.from({ length: 4 }, control);
    await vi.waitFor(() => {
      expect(policy).toHaveBeenCalledTimes(4);
    });
    expect((await control()).status).toBe(429);
    const next = host.connect({ ...client, policy });
    app.disconnect();
    for (const response of await Promise.all(calls)) expect(response.status).toBe(503);
    for (const [call] of policy.mock.calls) expect(call.signal.aborted).toBe(true);
    pending.resolve({ status: 200 });
    policy.mockRejectedValueOnce(new Error("private"));
    expect(await (await control()).json()).toEqual({ error: "unavailable" });
    policy.mockResolvedValueOnce({ status: 200, body: "x".repeat(262144) });
    expect((await control()).status).toBe(503);
    policy.mockReturnValueOnce(new Promise(() => {}));
    const last = control();
    await vi.waitFor(() => {
      expect(policy).toHaveBeenCalledTimes(7);
    });
    next.revokeInvocation(launch);
    expect((await last).status).toBe(503);
    expect(policy.mock.calls.at(-1)?.[0].signal.aborted).toBe(true);
  });

  test("rejects invalid protocol, transport and body data", async () => {
    for (const [path, input, extra, status] of [
      ["/hooks", event, { origin: "null" }, 403],
      ["/hooks?x", event, {}, 404],
      ["/hooks", event, { "content-type": "text/plain" }, 415],
      ["/hooks", "x".repeat(65536), {}, 413],
      ["/hooks", event, { "x-foom-channel": "wrong" }, 400],
      ["/mcp", initialize, { accept: "application/json" }, 406],
      ["/mcp", {}, {}, 400],
      [
        "/mcp",
        { ...initialize, params: { ...initialize.params, _meta: { progressToken: false } } },
        {},
        400,
      ],
      ["/mcp", { ...list, id: {} }, {}, 400],
      ["/mcp", list, {}, 400],
      ["/mcp", initialize, { "mcp-protocol-version": "unknown" }, 400],
    ] as const)
      expect((await send(path, input, extra)).status).toBe(status);
    expect(policy).not.toHaveBeenCalled();
    const session = await start();
    expect((await send("/mcp", initialize, session)).status).toBe(400);
    expect((await send("/mcp", list, session)).status).toBe(400);
    expect(
      (await send("/mcp", list, { ...session, "mcp-protocol-version": "2025-03-26" })).status,
    ).toBe(400);
    expect((await send("/mcp", list, session, "GET")).status).toBe(405);
    expect((await send("/mcp", list, session, "DELETE")).status).toBe(204);
    expect((await send("/mcp", list, session)).status).toBe(404);
    expect(policy).toHaveBeenCalledOnce();
  });

  test("a missing launch directory needs no removal and a retired app cannot revoke", async () => {
    const next = host.connect(client);
    expect(() => {
      app.revokeInvocation(launch);
    }).toThrow("Stale");
    expect((await send("/hooks", event)).status).toBe(204);
    expect((await control()).status).toBe(503);
    rmSync(binding.directory, { recursive: true });
    manager.exit("one", 0);
    await next.shutdown();
  });

  test("fails closed on private directory replacement and retries cleanup on shutdown", async () => {
    const alias = join(root, "alias");
    symlinkSync(binding.directory, alias);
    await expect(LocalEndpoints.listen(alias)).rejects.toThrow("Unsafe");
    const original = join(root, "original");
    renameSync(binding.directory, original);
    renameSync(mkdtempSync(join(root, "other-")), binding.directory);
    manager.exit("one", 0);
    vi.useFakeTimers();
    const stopping = app.shutdown();
    await vi.advanceTimersByTimeAsync(100);
    expect(idle).not.toHaveBeenCalled();
    expect(existsSync(binding.directory)).toBe(true);
    rmSync(binding.directory, { recursive: true });
    renameSync(original, binding.directory);
    await vi.advanceTimersByTimeAsync(100);
    await stopping;
    expect(idle).toHaveBeenCalledOnce();
    expect(existsSync(binding.directory)).toBe(false);
  });

  test("ownerless expiry finishes after bounded cleanup failures without touching a replacement", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const close = vi.spyOn(endpoints, "close");
    renameSync(binding.directory, join(root, "original"));
    renameSync(mkdtempSync(join(root, "replacement-")), binding.directory);
    const marker = join(binding.directory, "untouched");
    writeFileSync(marker, "fixture");
    vi.useFakeTimers();
    app.disconnect();
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    expect((await send("/hooks", event)).status).toBe(204);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(manager.shutdown).toHaveBeenCalledOnce();
    expect(idle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(idle).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([["Launch directories left after shutdown", 1]]);
    expect(existsSync(marker)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a failed native shutdown restores policy for the live invocation", async () => {
    manager.shutdown.mockRejectedValueOnce(new Error("native stop failed"));
    await expect(app.shutdown()).rejects.toThrow("native stop failed");
    expect((await control()).status).toBe(200);
    expect(policy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ launch, adapter: "control" }),
    );
    await app.shutdown();
    expect(idle).toHaveBeenCalledOnce();
  });

  test("a partial upload never crosses a lease or survives grant revocation", async () => {
    function upload(path: string, change: () => void) {
      return new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          new URL(path, binding.env.FOOM_HOOK_URL),
          { method: "POST", headers: { ...headers(path), expect: "100-continue" } },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", reject);
        req.once("continue", () => {
          change();
          req.end(
            JSON.stringify(
              path === "/hooks"
                ? event
                : { version: 1, instanceId: launch.epoch, method: "whoami", params: {} },
            ),
          );
        });
        req.flushHeaders();
      });
    }
    expect(
      await upload("/control/v1", () => {
        app = host.connect({ ...client, policy });
      }),
    ).toBe(503);
    expect(
      await upload("/hooks", () => {
        app.revokeInvocation(launch);
      }),
    ).toBe(401);
    expect(policy).not.toHaveBeenCalled();
    expect(() => app.hookEvidence(launch, 0)).toThrow("unavailable");
  });

  test("bounds a stalled policy call even with a live app", async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    policy.mockImplementationOnce(({ signal }) => {
      entered.resolve(signal);
      return new Promise(() => {});
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = control();
      const signal = await entered.promise;
      vi.advanceTimersByTime(65000);
      expect(signal.aborted).toBe(true);
      expect((await response).status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });

  test("caps chunked uploads and rejects malformed UTF-8", async () => {
    function chunks(data: Buffer) {
      return new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          binding.env.FOOM_HOOK_URL,
          { method: "POST", headers: headers("/hooks") },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", reject);
        req.write(data);
        req.end();
      });
    }
    expect(await chunks(Buffer.alloc(65537))).toBe(413);
    expect(await chunks(Buffer.from([255]))).toBe(400);
    expect(app.hookEvidence(launch, 0)).toMatchObject({ through: 0, events: [] });
  });
});
