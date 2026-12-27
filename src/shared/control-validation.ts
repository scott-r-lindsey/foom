import type { ControlErrorReason } from "./control-errors";
import type { LaunchSelection } from "./agents";

export const ATTENTION_WAIT_DEFAULT_MS = 25000;

export function isWaitFilter(value: unknown): value is "handoff" | "attention" {
  return value === "handoff" || value === "attention";
}

export function boundedWaitTimeout(params: Record<string, unknown>): unknown {
  return params["timeoutMs"] === undefined &&
    (params["mode"] === "attention" || isWaitFilter(params["until"]))
    ? ATTENTION_WAIT_DEFAULT_MS
    : params["timeoutMs"];
}

export class ControlError extends Error {
  constructor(
    readonly code:
      | "unsupported"
      | "invalid_request"
      | "agent_required"
      | "review_agent_required"
      | "review_rounds_exceeded"
      | "unauthorized"
      | "forbidden"
      | "no_parent"
      | "not_found"
      | "no-commits"
      | "host_unavailable"
      | "conflict"
      | "capacity"
      | "unavailable"
      | "bypass_default"
      | "pr_head_mismatch"
      | "pr_binding_unresolved"
      | "review_worktree_changed"
      | "forge_unavailable"
      | "pr_not_open"
      | "pr_from_fork"
      | "default_branch"
      | "invalid_branch"
      | "branch_in_use"
      | "branch_diverged"
      | "remote_review_unsupported",
    readonly reason?: ControlErrorReason,
    readonly reviewRound?: number,
    readonly agent?: string,
  ) {
    super(code);
  }
}
export function controlText(value: unknown, bytes: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    new TextEncoder().encode(value).length > bytes ||
    // Prompts may span lines; other control and bidi formatting characters are refused.
    /[^\P{Cc}\n\t]|\p{Cf}/u.test(value) ||
    value.trimStart().startsWith("-")
  )
    throw new ControlError("invalid_request");
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new ControlError("invalid_request");
  return value;
}
export function exact(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new ControlError("invalid_request");
}
export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/u.test(value))
    throw new ControlError("invalid_request");
  return value;
}

export function isAttentionWaitCommand(args: readonly string[]): boolean {
  return args[0] === "wait-for" && args.includes("--attention");
}

export function isRemoteWaitCommand(args: readonly string[]): boolean {
  return args[0] === "wait-for" && (args.includes("--attention") || args.includes("--until"));
}

/** Parse bounded wait flags shared by the attention command and registered-host console. */
export function attentionWaitFlags(
  words: readonly string[],
  allowFilter = false,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (let index = 0; index < words.length; index++) {
    const flag = words[index];
    if (flag === "--attention" && params["mode"] === undefined) {
      params["mode"] = "attention";
      continue;
    }
    const value = words[++index];
    if (flag === "--cursor" && params["cursor"] === undefined) {
      params["cursor"] = identifier(value);
    } else if (
      flag === "--until" &&
      allowFilter &&
      params["until"] === undefined &&
      isWaitFilter(value)
    ) {
      params["until"] = value;
    } else if (flag === "--board-after" && params["boardAfter"] === undefined) {
      params["boardAfter"] = identifier(value);
    } else if (
      (flag === "--timeout" || flag === "--timeout-ms") &&
      params["timeoutMs"] === undefined
    ) {
      const multiplier = flag === "--timeout" ? 1000 : 1;
      const timeoutMs = Number(value) * multiplier;
      if (value === undefined || !/^(0|[1-9][0-9]*)$/u.test(value) || timeoutMs > 30000)
        throw new ControlError("invalid_request");
      params["timeoutMs"] = timeoutMs;
    } else throw new ControlError("invalid_request");
  }
  if (
    (params["mode"] === undefined && params["until"] === undefined) ||
    (params["until"] !== undefined &&
      (params["mode"] !== undefined || params["cursor"] !== undefined))
  )
    throw new ControlError("invalid_request");
  return params;
}

/** Transport input is data, never argv, a shell fragment or a config expression. */
export function selectionInput(data: Record<string, unknown>): LaunchSelection {
  const result: LaunchSelection = {};
  for (const field of ["model", "effort"] as const) {
    const value = data[field];
    if (value === undefined) continue;
    if (
      typeof value !== "string" ||
      value.trim() !== value ||
      !/^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,63}$/u.test(value)
    )
      throw new ControlError("invalid_request");
    result[field] = value;
  }
  return result;
}
