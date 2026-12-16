import { mcpToolFailure } from "./mcp";
import type { LocalRead, LocalReader } from "../../shared/terminal-host-local-policy";
import { ControlError, exact, object } from "../../shared/control-validation";
import { mcpTools } from "../../shared/control-tools";
import { negotiateMcpVersion } from "../../shared/mcp-protocol";
import { MCP_ID_LIMIT, mcpToolResponse } from "../../node-common/mcp-response";
import type { Principal } from "./types";
import type { ControlService } from "./service";

function invalid(): never {
  throw new ControlError("invalid_request");
}

// Host owns the session handshake and readiness. Never transfer extension
// fields into control arguments, or use tool annotations as authorization.
function mcp(
  input: LocalRead["input"],
  allowed: string[],
  lacksRole: (name: string) => boolean,
  read: (name: unknown, args: unknown) => unknown,
): ReturnType<LocalReader> {
  const { id, method } = input;
  if (
    input["jsonrpc"] !== "2.0" ||
    typeof method !== "string" ||
    (id !== undefined &&
      !Number.isSafeInteger(id) &&
      !(typeof id === "string" && id.length <= MCP_ID_LIMIT))
  )
    invalid();
  const params = object(input["params"] === undefined ? {} : input["params"]);
  const result = (value: unknown) => ({
    status: 200 as const,
    body: { jsonrpc: "2.0", id, result: value },
  });
  if (method === "initialize") {
    const version = params["protocolVersion"];
    const client = object(params["clientInfo"]);
    object(params["capabilities"]);
    if (
      id === undefined ||
      typeof version !== "string" ||
      typeof client["name"] !== "string" ||
      typeof client["version"] !== "string"
    )
      invalid();
    return result({
      protocolVersion: negotiateMcpVersion(version),
      capabilities: { tools: {} },
      serverInfo: { name: "foom", version: "1.0.0" },
      instructions: "Read-only. No actions are available.",
    });
  }
  if (id === undefined) return { status: 202 };
  if (method === "ping") return result({});
  if (method === "tools/list") {
    if (params["cursor"] !== undefined && typeof params["cursor"] !== "string") invalid();
    const tools = mcpTools(0, [])
      .filter((tool) => allowed.includes(tool.name))
      .map((tool) =>
        tool.name === "sessions"
          ? { ...tool, description: "Repository session metadata. No host refresh." }
          : tool,
      );
    return result({ tools });
  }
  if (method === "tools/call") {
    const name = params["name"];
    if (typeof name !== "string" || params["task"] !== undefined) invalid();
    const args = params["arguments"] === undefined ? {} : object(params["arguments"]);
    try {
      return { status: 200, body: mcpToolResponse(id, read(name, args)) };
    } catch (error) {
      if (!(error instanceof ControlError) || error.code === "unauthorized") throw error;
      return result(mcpToolFailure(error, error.code === "forbidden" && lacksRole(name)));
    }
  }
  return {
    status: 200,
    body: { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } },
  };
}

export function localReads(
  service: ControlService,
  resolve: (launch: LocalRead["launch"]) => Principal,
): LocalReader {
  return ({ launch, adapter, input }) => {
    let release: (() => void) | undefined;
    try {
      const actor = resolve(launch);
      release = service.reserve(actor);
      // session_state marks children read. The asynchronous call path
      // refreshes host inventories and can dispatch mutations.
      const granted = service.capabilities(actor);
      const allowed = granted.filter((name) => ["whoami", "manual", "sessions"].includes(name));
      function read(method: unknown, params: unknown) {
        if (typeof method !== "string" || !allowed.includes(method))
          throw new ControlError("forbidden");
        const value = service.dispatch(actor, {
          version: 1,
          instanceId: service.instanceId,
          method,
          params,
        });
        if (method !== "whoami") return value;
        return {
          ...object(value),
          guidance: "Read-only. No actions are available.",
          capabilities: allowed,
          tools: allowed.map((name) => ({ name, cli: "foom " + name })),
        };
      }
      if (adapter === "control") {
        exact(input, ["version", "instanceId", "method", "params"]);
        if (input["version"] !== 1 || input["instanceId"] !== launch.epoch) invalid();
      }
      const response =
        adapter === "control"
          ? { status: 200 as const, body: { result: read(input["method"], input["params"]) } }
          : mcp(
              input,
              allowed,
              (name) => !granted.includes(name) && service.listed(actor).includes(name),
              read,
            );
      service.assertActive(actor);
      return response;
    } catch (error) {
      if (error instanceof ControlError) {
        if (error.code === "invalid_request")
          return { status: 400, body: { error: "invalid_request" } };
        if (error.code === "forbidden") return { status: 403, body: { error: "forbidden" } };
      }
      return { status: 503, body: { error: "unavailable" } };
    } finally {
      release?.();
    }
  };
}
