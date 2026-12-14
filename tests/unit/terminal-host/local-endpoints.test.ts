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
const observe = vi.fn();
const invocation = {
  agent: "claude",
  channels: new Map(agentProvider("claude").model.hooks?.channels.map((c) => [c.id, c])),
  observe,
};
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
    expect(observe).toHaveBeenCalledWith(
      launch,
      expect.objectContaining({ terminalId: "one", action: "working" }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toContain(event.prompt);
    expect((await send("/hooks", { ...event, session_id: "changed" })).status).toBe(400);
    expect((await send("/hooks", { ...event, hook_event_name: "Ignored" })).status).toBe(204);
    expect(observe).toHaveBeenCalledOnce();
    const next = vi.fn<LocalPolicy>().mockResolvedValue({ status: 200 });
    const back = host.connect({ ...client, policy: next });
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
    app.revokeInvocation(launch);
    expect((await control()).status).toBe(401);
    expect(existsSync(binding.directory)).toBe(true);
    manager.exit("one", 0);
    expect(existsSync(binding.directory)).toBe(false);
    app.close(launch);
    app.bindInvocation(app.create("one", spec), invocation);
    expect((await send("/hooks", event)).status).toBe(401);
    expect(observe).not.toHaveBeenCalled();
    expect(policy).toHaveBeenCalledOnce();
    await app.shutdown();
    expect(existsSync(other.directory)).toBe(false);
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
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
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
    expect(observe).not.toHaveBeenCalled();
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
    expect(observe).not.toHaveBeenCalled();
  });
});
