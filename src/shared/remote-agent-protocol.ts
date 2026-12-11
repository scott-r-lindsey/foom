import {
  controlErrorBody,
  controlErrorDetailFields,
  legacyLaunchRefusalResult,
  readControlErrorDetails,
  validControlErrorDetails,
} from "./control-errors";
import { agentPermissionLevel } from "./agent-permission-arguments";
import { CHILD_GUIDANCE } from "./control-guidance";
import { isChildInput } from "./child-input";
import {
  boundedWaitTimeout,
  ControlError,
  object as controlObject,
  exact as controlExact,
} from "./control-validation";
import { manualParams, readOption } from "./control-read-options";
import { MCP_RESPONSE_LIMIT } from "./mcp-protocol";
import { handoffRequest } from "./handoff-validation";
import type {
  RemoteAgentReady,
  RemoteAgentSpec,
  RemoteControlResult,
  RemoteReviewSnapshot,
} from "./remote-agent";
import type { HookSignal } from "./hooks";
import { conversationId } from "./conversation";

export const REMOTE_PHASE_2_REASON =
  "Remote phase 2 permits only handoff, manual and sanitized identity; filesystem preview and fleet/repository tools are unavailable to remote children.";
export const REMOTE_AGENT_BYTES = 65536;
// The relay carries the same escaped JSON text as MCP, without the structured copy.
export const REMOTE_ORCHESTRATOR_RESPONSE_LIMIT = MCP_RESPONSE_LIMIT;

export const REMOTE_ORCHESTRATOR_METHODS = [
  "manual",
  "whoami",
  "sessions",
  "session_state",
  "operation_status",
  "create_worktree",
  "launch",
  "review",
  "stop",
  "close",
  "remove_worktree",
  "prompt",
  "send_keys",
  "read_handoff",
  "handoff",
  "tail",
  "wait_for",
  "board_threads",
  "board_read",
  "board_post",
  "board_resolve",
];
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !/[^\P{Cc}\n\t]/u.test(value);
}
export function remotePath(value: unknown): value is string {
  return (
    text(value, 4096) &&
    value.startsWith("/") &&
    !/\p{Cc}/u.test(value) &&
    !value.split("/").some((part) => part === "." || part === "..")
  );
}
export function remoteReviewEvidence(value: unknown): value is RemoteReviewSnapshot {
  return (
    record(value) &&
    keys(value, ["head", "digest", "clean"]) &&
    (value["clean"] === undefined || typeof value["clean"] === "boolean") &&
    typeof value["head"] === "string" &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value["head"]) &&
    typeof value["digest"] === "string" &&
    /^[a-f0-9]{64}$/u.test(value["digest"])
  );
}
export function remoteAgentSpec(value: unknown): value is RemoteAgentSpec {
  return (
    record(value) &&
    keys(value, [
      "agent",
      "repository",
      "worktree",
      "defaults",
      "prompt",
      "conversationId",
      "hooks",
      "checkoutIdentity",
      "reviewSnapshot",
      "childPressure",
      "orchestratorOrigin",
      "permissionLevel",
      "reviewer",
    ]) &&
    (value["orchestratorOrigin"] === undefined ||
      (text(value["orchestratorOrigin"], 2048) &&
        value["orchestratorOrigin"].length > 0 &&
        !/\s/u.test(value["orchestratorOrigin"]) &&
        value["repository"] === value["worktree"] &&
        value["checkoutIdentity"] === undefined &&
        value["reviewSnapshot"] === undefined)) &&
    (value["permissionLevel"] === undefined || agentPermissionLevel(value["permissionLevel"])) &&
    (value["reviewer"] === undefined || value["reviewer"] === true) &&
    (value["childPressure"] === undefined || value["childPressure"] === true) &&
    (value["checkoutIdentity"] === undefined ||
      (typeof value["checkoutIdentity"] === "string" &&
        /^[a-f0-9]{64}$/u.test(value["checkoutIdentity"]))) &&
    (value["reviewSnapshot"] === undefined ||
      (value["checkoutIdentity"] !== undefined && remoteReviewEvidence(value["reviewSnapshot"]))) &&
    typeof value["agent"] === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/u.test(value["agent"]) &&
    remotePath(value["repository"]) &&
    remotePath(value["worktree"]) &&
    Array.isArray(value["defaults"]) &&
    value["defaults"].length <= 256 &&
    value["defaults"].every((arg: unknown) => text(arg, 20480)) &&
    (value["prompt"] === undefined ||
      (value["orchestratorOrigin"] !== undefined
        ? isChildInput({ kind: "prompt", text: value["prompt"] })
        : text(value["prompt"], 16384) &&
          value["prompt"].length > 0 &&
          !value["prompt"].trimStart().startsWith("-"))) &&
    (value["conversationId"] === undefined || conversationId(value["conversationId"])) &&
    typeof value["hooks"] === "boolean" &&
    new TextEncoder().encode(JSON.stringify(value)).length <= REMOTE_AGENT_BYTES
  );
}
export function withLegacyValidationGuidance(spec: RemoteAgentSpec): RemoteAgentSpec {
  if (spec.orchestratorOrigin || !remoteAgentSpec(spec)) return spec;
  const guidance =
    "This host's daemon has no bundled validation wrapper. Check foom-slot in this session's PATH. If absent, wait for your orchestrator's shared host validation schedule or wrapper.";
  const prompt = spec.prompt ? `${guidance}\n\n${spec.prompt}` : guidance;
  const enriched = { ...spec, prompt };
  // Preserve the caller's prompt if the extra guidance would exceed the old
  // daemon's wire limits. The same fallback is in the repository and manual.
  return remoteAgentSpec(enriched) ? enriched : spec;
}
export function remoteAgentReady(value: unknown): value is RemoteAgentReady {
  return (
    record(value) &&
    keys(value, ["hooks", "mcp", "conversationId", "channels", "permissionLevel"]) &&
    (value["permissionLevel"] === undefined || agentPermissionLevel(value["permissionLevel"])) &&
    typeof value["hooks"] === "boolean" &&
    typeof value["mcp"] === "boolean" &&
    (value["channels"] === undefined ||
      (Array.isArray(value["channels"]) &&
        value["channels"].length <= 16 &&
        value["channels"].every(
          (id: unknown) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(id),
        ))) &&
    (value["conversationId"] === undefined || conversationId(value["conversationId"]))
  );
}
export function remoteHook(value: unknown): value is HookSignal {
  return (
    record(value) &&
    keys(value, [
      "terminalId",
      "action",
      "signal",
      "conversationId",
      "channel",
      "caseId",
      "endsTurn",
      "recoverTurn",
      "terminationReason",
      "fullyIdle",
    ]) &&
    typeof value["terminalId"] === "string" &&
    /^[A-Za-z0-9_-]{1,200}$/u.test(value["terminalId"]) &&
    ["classify", "needs_input", "working", "ready", "failed"].includes(String(value["action"])) &&
    typeof value["signal"] === "string" &&
    /^plugin:[a-z][a-z0-9-]{0,63}:[A-Za-z0-9_-]{1,64}$/u.test(value["signal"]) &&
    conversationId(value["conversationId"]) &&
    typeof value["channel"] === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/u.test(value["channel"]) &&
    typeof value["caseId"] === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/u.test(value["caseId"]) &&
    ["endsTurn", "recoverTurn", "fullyIdle"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    ) &&
    (value["terminationReason"] === undefined ||
      (typeof value["terminationReason"] === "string" &&
        ["model_stop", "max_steps_exceeded", "error"].includes(value["terminationReason"])))
  );
}
function manual(value: unknown): boolean {
  if (!record(value)) return false;
  if ("sections" in value)
    return (
      keys(value, ["sections"]) &&
      Array.isArray(value["sections"]) &&
      value["sections"].length <= 100 &&
      value["sections"].every(
        (entry: unknown) =>
          record(entry) &&
          keys(entry, ["id", "title", "summary"]) &&
          text(entry["id"], 200) &&
          text(entry["title"], 200) &&
          text(entry["summary"], 160),
      )
    );
  return (
    keys(value, ["id", "title", "text", "page", "nextPage"]) &&
    text(value["id"], 200) &&
    text(value["title"], 200) &&
    text(value["text"], 4096) &&
    typeof value["page"] === "number" &&
    Number.isSafeInteger(value["page"]) &&
    value["page"] >= 0 &&
    (value["nextPage"] === undefined ||
      (typeof value["nextPage"] === "number" &&
        Number.isSafeInteger(value["nextPage"]) &&
        value["nextPage"] === value["page"] + 1))
  );
}
export function remoteControlResult(value: unknown): value is RemoteControlResult {
  if (!record(value)) return false;
  const limit =
    value["type"] === "orchestrator-result"
      ? REMOTE_ORCHESTRATOR_RESPONSE_LIMIT
      : REMOTE_AGENT_BYTES;
  if (new TextEncoder().encode(JSON.stringify(value)).length > limit) return false;
  switch (value["type"]) {
    case "identity":
      return (
        keys(value, ["type", "alias", "role", "capabilities"]) &&
        typeof value["alias"] === "string" &&
        /^[a-f0-9-]{36}$/u.test(value["alias"]) &&
        Array.isArray(value["capabilities"]) &&
        (value["role"] === "child"
          ? value["capabilities"].length === 3 &&
            value["capabilities"].every(
              (method: unknown) =>
                typeof method === "string" && ["whoami", "manual", "handoff"].includes(method),
            )
          : value["role"] === "orchestrator" &&
            value["capabilities"].length <= REMOTE_ORCHESTRATOR_METHODS.length &&
            value["capabilities"].includes("whoami") &&
            value["capabilities"].includes("sessions") &&
            value["capabilities"].includes("session_state") &&
            value["capabilities"].every(
              (method: unknown) =>
                typeof method === "string" && REMOTE_ORCHESTRATOR_METHODS.includes(method),
            )) &&
        new Set(value["capabilities"]).size === value["capabilities"].length
      );
    case "orchestrator-result":
      if (!keys(value, ["type", "payload"]) || !text(value["payload"], limit)) return false;
      try {
        return record(JSON.parse(value["payload"]));
      } catch {
        return false;
      }
    case "orchestrator-error":
      return (
        keys(value, ["type", "error", ...controlErrorDetailFields]) &&
        typeof value["error"] === "string" &&
        /^[a-z_]{1,64}$/u.test(value["error"]) &&
        validControlErrorDetails(value)
      );
    case "handoff":
      return (
        keys(value, ["type", "seq", "status", "timestamp"]) &&
        typeof value["seq"] === "number" &&
        Number.isSafeInteger(value["seq"]) &&
        value["seq"] > 0 &&
        ["done", "blocked", "failed"].includes(String(value["status"])) &&
        typeof value["timestamp"] === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value["timestamp"])
      );
    case "manual":
      return keys(value, ["type", "value"]) && manual(value["value"]);
    case "error":
      return (
        keys(value, ["type", "error"]) &&
        [
          "phase_2_restricted",
          "invalid_request",
          "unavailable",
          "no_parent",
          "unauthorized",
        ].includes(String(value["error"]))
      );
    default:
      return false;
  }
}
/** Result projections are finite and contain no transport/session metadata. */
export function remotePublicResult(result: RemoteControlResult, launchRefusals = true): unknown {
  if (result.type === "orchestrator-error" && result.error === "no_commits")
    return launchRefusals
      ? controlErrorBody(new ControlError("no-commits"))
      : { error: "not_found" };
  if (result.type === "manual") return result.value;
  if (result.type === "orchestrator-result") {
    const value: unknown = JSON.parse(result.payload);
    return legacyLaunchRefusalResult(value, launchRefusals, launchRefusals);
  }
  if (result.type === "identity")
    return {
      alias: result.alias,
      role: result.role,
      capabilities: result.capabilities,
      guidance:
        result.role === "child"
          ? CHILD_GUIDANCE
          : "Use the advertised tools for your repository. For CLI access use foom call METHOD --params JSON.",
    };
  if (result.type === "handoff")
    return { seq: result.seq, status: result.status, timestamp: result.timestamp };
  return {
    error: result.error,
    ...readControlErrorDetails(result),
    ...(result.type === "error" && result.error === "phase_2_restricted"
      ? { reason: REMOTE_PHASE_2_REASON }
      : {}),
  };
}

/** Validate and normalize allowed tool payloads on the host before SSH relay. */
export function remoteControlParams(method: string, input: unknown): Record<string, unknown> {
  const params = controlObject(input);
  if (method === "wait_for") {
    const timeoutMs = boundedWaitTimeout(params);
    if (timeoutMs !== undefined && params["timeoutMs"] === undefined)
      return { ...params, timeoutMs };
  }
  if (method === "handoff") return handoffRequest(params);
  if (method === "manual") return manualParams(params);
  if (method === "mcp_connected") controlExact(params, []);
  if (method === "whoami") {
    controlExact(params, ["errors"]);
    readOption(params, "errors");
  }
  if (method === "session_state") readOption(params, "includeHosts");
  return params;
}
