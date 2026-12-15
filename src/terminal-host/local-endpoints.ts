import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { LocalHookEvidence } from "./local-hook-evidence";
import type { ManifestChannel } from "../shared/agent-manifest-v2";
import { object } from "../shared/control-validation";
import { MCP_RESPONSE_LIMIT, MCP_VERSIONS, negotiateMcpVersion } from "../shared/mcp-protocol";
import { fileIdentity } from "../shared/terminal-host-local";

type Launch = { epoch: string; id: string; generation: string };
export type Invocation = {
  agent: string;
  channels: ReadonlyMap<string, ManifestChannel>;
  launchFacts?: Readonly<Record<string, unknown>>;
};
type Call = {
  launch: Launch;
  adapter: "control" | "mcp";
  input: Record<string, unknown>;
  signal: AbortSignal;
};
// Trusted adapter. Main must validate the request, resolve current authority by
// launch and recheck cancellation immediately before any effect.
export type LocalPolicy = (call: Call) => Promise<{ status: number; body?: unknown }>;
type Grant = {
  launch: Launch;
  invocation: Invocation;
  evidence: LocalHookEvidence;
  hooks: Buffer;
  control: Buffer;
  revoked: AbortController;
  calls: number;
  protocol?: { id: string; version: string; ready: boolean };
};

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

function receiveBody(
  request: IncomingMessage,
  end: (status: number) => void,
  deliver: (value: unknown) => void,
) {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    end(415);
    return;
  }
  if (Number(request.headers["content-length"]) > 65536) {
    end(413);
    return;
  }
  let size = 0;
  const chunks: Buffer[] = [];
  request.on("error", () => {
    chunks.length = 0;
  });
  request.on("data", (chunk: Buffer) => {
    if (size > 65536) return;
    size += chunk.length;
    if (size > 65536) {
      chunks.length = 0;
      end(413);
    } else chunks.push(chunk);
  });
  request.on("end", () => {
    if (size > 65536) return;
    try {
      const input: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      );
      chunks.length = 0;
      deliver(input);
    } catch {
      end(400);
    }
  });
}

// Only protocol state lives here. The policy adapter validates tool schemas
// and permissions independently on every call, including after reconnect.
function validateMcp(
  input: Record<string, unknown>,
  actor: Grant,
  protocol: Grant["protocol"],
  id: unknown,
) {
  const method = input["method"];
  const requestId = input["id"];
  const params = object(input["params"] === undefined ? {} : input["params"]);
  if (
    actor.protocol !== protocol ||
    input["jsonrpc"] !== "2.0" ||
    typeof method !== "string" ||
    (requestId !== undefined &&
      !Number.isSafeInteger(requestId) &&
      !(typeof requestId === "string" && requestId.length <= 200))
  )
    throw new Error("Invalid MCP request");
  if (params["_meta"] !== undefined) {
    const progress = object(params["_meta"])["progressToken"];
    if (
      requestId !== undefined &&
      progress !== undefined &&
      typeof progress !== "string" &&
      !Number.isFinite(progress)
    )
      throw new Error("Invalid progress token");
  }
  if (method === "initialize") {
    const client = object(params["clientInfo"]);
    object(params["capabilities"]);
    const version = params["protocolVersion"];
    if (
      id !== undefined ||
      requestId === undefined ||
      typeof client["name"] !== "string" ||
      typeof client["version"] !== "string" ||
      typeof version !== "string"
    )
      throw new Error("Invalid initialization");
    return { version: negotiateMcpVersion(version) };
  }
  if (method === "server/discover" && requestId !== undefined) return;
  if (!protocol || protocol.id !== id) throw new Error("Invalid session");
  if (method === "notifications/initialized" && requestId === undefined) {
    protocol.ready = true;
    return "ready";
  }
  if (!protocol.ready && method !== "ping") throw new Error("Session not ready");
  return;
}

/** One optional loopback listener per host. No management operation exposes it yet. */
export class LocalEndpoints {
  private readonly grants = new Map<string, Grant>();
  private readonly unknown = digest(randomBytes(32).toString("hex"));
  private readonly accepted = new WeakMap<Socket, AbortController>();
  private lease?: { policy: LocalPolicy; controller: AbortController };
  private origin = "";
  private readonly server = createServer(
    { maxHeaderSize: 8192, connectionsCheckingInterval: 1000 },
    (req, res) => {
      this.receive(req, res);
    },
  );

  private constructor(private readonly root: string) {
    this.server.maxConnections = 32;
    this.server.maxRequestsPerSocket = 1;
    this.server.headersTimeout = 5000;
    this.server.requestTimeout = 5000;
    this.server.timeout = 5000;
    // Pin at accept, before even a partial header can straddle a takeover.
    this.server.on("connection", (socket) => {
      if (this.lease) this.accepted.set(socket, this.lease.controller);
    });
  }

  static async listen(root: string) {
    const info = lstatSync(root);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o700 ||
      realpathSync(root) !== root
    )
      throw new Error("Unsafe launch root");
    const endpoints = new LocalEndpoints(root);
    await new Promise<void>((resolve, reject) => {
      endpoints.server.once("error", reject);
      endpoints.server.listen(0, "127.0.0.1", () => {
        endpoints.server.off("error", reject);
        resolve();
      });
    });
    const address = endpoints.server.address();
    if (!address || typeof address === "string") throw new Error("Listener unavailable");
    endpoints.origin = "http://127.0.0.1:" + String(address.port);
    return endpoints;
  }

  replace(policy?: LocalPolicy) {
    const previous = this.lease;
    delete this.lease;
    previous?.controller.abort();
    if (policy) this.lease = { policy, controller: new AbortController() };
  }

  close() {
    this.replace();
    this.server.close();
    this.server.closeAllConnections();
  }

  bind(launch: Launch, invocation: Invocation) {
    const session = randomUUID();
    const hooks = randomBytes(32).toString("hex");
    const control = randomBytes(32).toString("hex");
    const directory = mkdtempSync(join(this.root, "launch-"));
    const identity = fileIdentity(lstatSync(directory, { bigint: true }));
    const grant: Grant = {
      launch,
      invocation,
      evidence: new LocalHookEvidence(invocation.launchFacts),
      hooks: digest(hooks),
      control: digest(control),
      revoked: new AbortController(),
      calls: 0,
    };
    this.grants.set(session, grant);
    return {
      directory,
      env: {
        FOOM_SESSION: session,
        FOOM_TOKEN: hooks,
        FOOM_HOOK_URL: this.origin + "/hooks",
        FOOM_CONTROL_URL: this.origin + "/control/v1",
        FOOM_CONTROL_TOKEN: control,
        FOOM_CONTROL_INSTANCE: launch.epoch,
      },
      read: (after: number) => {
        const active = this.grants.get(session);
        if (!active) throw new Error("Invocation unavailable");
        return active.evidence.read(after);
      },
      revoke: () => {
        const active = this.grants.get(session);
        this.grants.delete(session);
        active?.revoked.abort();
      },
      cleanup: () => {
        const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
        if (!current) return;
        if (!current.isDirectory() || fileIdentity(current) !== identity)
          throw new Error("Launch directory changed");
        rmSync(directory, { recursive: true });
      },
    };
  }

  // Normalize synchronous adapter failures to the same fixed transport error.
  private async dispatch(policy: LocalPolicy, call: Call) {
    return policy(call);
  }

  private receive(req: IncomingMessage, res: ServerResponse) {
    const end = (status: number, body?: unknown, session?: string): void => {
      if (res.writableEnded || res.destroyed) return;
      const data = JSON.stringify(body);
      if (data && Buffer.byteLength(data) > MCP_RESPONSE_LIMIT) {
        unavailable();
        return;
      }
      res.writeHead(status, {
        Connection: "close",
        "Cache-Control": "no-store",
        "Content-Type": "application/json",
        ...(session ? { "Mcp-Session-Id": session } : {}),
      });
      res.end(data);
    };
    function unavailable(): void {
      end(503, { error: "unavailable" });
    }
    const h = req.headers;
    if (
      req.socket.remoteAddress !== "127.0.0.1" ||
      h.host !== this.origin.slice(7) ||
      h.origin !== undefined ||
      req.headersDistinct["host"]?.length !== 1 ||
      (req.headersDistinct["authorization"]?.length ?? 0) > 1
    ) {
      end(403);
      return;
    }
    const hook = req.url === "/hooks";
    const mcp = req.url === "/mcp";
    if (!mcp && ((!hook && req.url !== "/control/v1") || req.method !== "POST")) {
      end(404);
      return;
    }
    const auth = h.authorization ?? "";
    if (hook) {
      const grant = this.grants.get(String(h["x-foom-session"]));
      if (!timingSafeEqual(digest(auth), grant?.hooks ?? this.unknown) || !grant) {
        end(401);
        return;
      }
      receiveBody(req, end, (input) => {
        if (grant.revoked.signal.aborted) {
          end(401);
          return;
        }
        const { channels, agent } = grant.invocation;
        const name = h["x-foom-channel"];
        const channel =
          name === undefined
            ? [...channels.values()].find((c) => c.observer.protocol === "ordered-v2")
            : channels.get(String(name));
        if (!channel) {
          end(400);
          return;
        }
        grant.evidence.receive(
          channel,
          grant.launch.id,
          agent,
          input,
          h["x-foom-event"],
          h["x-foom-sequence"],
        );
        end(204);
      });
      return;
    }
    const token = digest(auth.startsWith("Bearer ") ? auth.slice(7) : "");
    let grant: Grant | undefined;
    for (const candidate of this.grants.values())
      if (timingSafeEqual(candidate.control, token)) grant = candidate;
    if (!grant) {
      end(401, { error: "unauthorized" });
      return;
    }
    const lease = this.lease;
    if (!lease || this.accepted.get(req.socket) !== lease.controller) {
      unavailable();
      return;
    }
    if (grant.calls >= 4) {
      end(429, { error: "capacity" });
      return;
    }
    const actor = grant;
    const protocol = actor.protocol;
    const id = h["mcp-session-id"];
    const version = h["mcp-protocol-version"];
    if (mcp) {
      if ((id !== undefined || req.method !== "POST") && (!protocol || protocol.id !== id)) {
        end(404);
        return;
      }
      if (
        version !== undefined &&
        (typeof version !== "string" ||
          !MCP_VERSIONS.includes(version) ||
          (id && version !== protocol?.version))
      ) {
        end(400);
        return;
      }
      if (req.method === "DELETE") {
        delete actor.protocol;
        end(204);
        return;
      }
      if (req.method !== "POST") {
        end(405);
        return;
      }
      if (!h.accept?.includes("application/json") || !h.accept.includes("text/event-stream")) {
        end(406);
        return;
      }
    }
    actor.calls++;
    const disconnected = new AbortController();
    const signal = AbortSignal.any([
      lease.controller.signal,
      actor.revoked.signal,
      disconnected.signal,
    ]);
    signal.addEventListener("abort", unavailable, { once: true });
    const timer = setTimeout(() => {
      disconnected.abort();
    }, 65000);
    res.once("close", () => {
      clearTimeout(timer);
      actor.calls--;
      disconnected.abort();
    });
    receiveBody(req, end, (value) => {
      if (signal.aborted || res.destroyed) return;
      const input = object(value);
      if (!mcp && (input["version"] !== 1 || input["instanceId"] !== actor.launch.epoch)) {
        end(400);
        return;
      }
      const requested = mcp ? validateMcp(input, actor, protocol, id) : undefined;
      if (requested === "ready") {
        end(202);
        return;
      }
      req.socket.setTimeout(65000);
      void this.dispatch(lease.policy, {
        launch: { ...actor.launch },
        adapter: mcp ? "mcp" : "control",
        input,
        signal,
      })
        .then(({ status, body }) => {
          if (signal.aborted) return;
          if (requested && status === 200) {
            if (actor.protocol !== protocol) {
              unavailable();
              return;
            }
            const session = randomUUID();
            actor.protocol = {
              id: session,
              version: requested.version,
              ready: false,
            };
            end(status, body, session);
            return;
          }
          end(status, body);
        })
        .catch(unavailable);
    });
  }
}
