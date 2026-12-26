import { controlErrorBody } from "../../shared/control-errors";
import { mcpToolFailure, controlTools } from "./mcp";
import type { LocalRead, LocalReply } from "../../shared/terminal-host-local-policy";
import { ControlError, exact, object } from "../../shared/control-validation";
import { negotiateMcpVersion } from "../../shared/mcp-protocol";
import { MCP_ID_LIMIT, mcpToolResponse } from "../../node-common/mcp-response";
import type { Principal } from "./types";
import type { ControlService } from "./service";

const actions = [
  "create_worktree",
  "launch",
  "review",
  "stop",
  "close",
  "remove_worktree",
  "prompt",
  "send_keys",
  "operation_status",
];
const readOnly = "Read-only. No actions are available.";
function invalid(): never {
  throw new ControlError("invalid_request");
}

// Host owns the session handshake and readiness. Never transfer extension
// fields into control arguments, or use tool annotations as authorization.
async function mcp(
  input: LocalRead["input"],
  allowed: string[],
  lacksRole: (name: string) => boolean,
  read: (name: unknown, args: unknown) => unknown,
  service: ControlService,
  effects: boolean,
): Promise<LocalReply> {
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
      instructions: effects
        ? "Use operation_status after a lost reply. Never retry an uncertain operation with a new key."
        : readOnly,
    });
  }
  if (id === undefined) return { status: 202 };
  if (method === "ping") return result({});
  if (method === "tools/list") {
    if (params["cursor"] !== undefined && typeof params["cursor"] !== "string") invalid();
    const tools = controlTools(service)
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
      return { status: 200, body: mcpToolResponse(id, await read(name, args)) };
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
  effect?: (actor: Principal, method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  return async ({ launch, adapter, input }: LocalRead): Promise<LocalReply> => {
    let release: (() => void) | undefined;
    try {
      const actor = resolve(launch);
      release = service.reserve(actor);
      // session_state marks children read. The asynchronous call path
      // refreshes host inventories and can dispatch mutations.
      const granted = service.capabilities(actor);
      const allowed = granted.filter(
        (name) =>
          ["whoami", "manual", "sessions"].includes(name) || (effect && actions.includes(name)),
      );
      function read(method: unknown, params: unknown) {
        if (typeof method !== "string" || !allowed.includes(method))
          throw new ControlError("forbidden");
        if (effect && actions.includes(method)) return effect(actor, method, object(params));
        const value = service.dispatch(actor, {
          version: 1,
          instanceId: service.instanceId,
          method,
          params,
        });
        if (method !== "whoami") return value;
        return {
          ...object(value),
          guidance: effect ? "Query operation_status to reconcile lost replies." : readOnly,
          capabilities: allowed,
          tools: allowed.map((name) => ({ name, cli: "foom " + name.replaceAll("_", "-") })),
        };
      }
      if (adapter === "control") {
        exact(input, ["version", "instanceId", "method", "params"]);
        if (input["version"] !== 1 || input["instanceId"] !== launch.epoch) invalid();
      }
      const response =
        adapter === "control"
          ? { status: 200 as const, body: { result: await read(input["method"], input["params"]) } }
          : await mcp(
              input,
              allowed,
              (name) => !granted.includes(name) && service.listed(actor).includes(name),
              read,
              service,
              !!effect,
            );
      if (effect) resolve(launch);
      service.assertActive(actor);
      return response;
    } catch (error) {
      if (error instanceof ControlError) {
        if (effect && error.code !== "unauthorized" && error.code !== "unavailable")
          return {
            status: error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 400,
            body: controlErrorBody(error),
          };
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
