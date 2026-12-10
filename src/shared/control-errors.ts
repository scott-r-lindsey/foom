import { isLaunchRefusal, launchRefusals } from "./launch-failure";
import { builtinAgent, validAgentId } from "./providers/catalog";
import type { ControlError } from "./control-validation";

export const CONTROL_ERROR_DETAILS_HEADER = "foom-control-error-details";
export const CONTROL_LAUNCH_REFUSALS_HEADER = "foom-control-launch-refusals";
export const CONTROL_NO_COMMITS_HEADER = "foom-control-no-commits";

const reasons = {
  "state-changed": ["conflict", "refresh-state"],
  "idempotency-key-reused": ["conflict", "use-new-key"],
  "operation-state-changed": ["conflict", "check-operation-status"],
  "review-in-progress": ["conflict", "wait-for-review-or-stop"],
  "session-running": ["conflict", "stop-first"],
  "session-starting": ["conflict", "wait-for-start"],
  "session-exited": ["conflict"],
  "worktree-in-use": ["conflict", "wait-for-worktree"],
  "author-not-ready": ["conflict", "check-author-state"],
  "repository-changed": ["conflict", "refresh-state"],
  "decision-closed": ["conflict", "refresh-state"],
  "thread-resolved": ["conflict", "refresh-state"],
  "service-unavailable": ["unavailable"],
  "feature-unavailable": ["unavailable"],
  "storage-unavailable": ["unavailable"],
  "output-unavailable": ["unavailable"],
  "request-cancelled": ["unavailable"],
  busy: ["capacity", "retry-after"],
} as const;

const hints = {
  "refresh-state": "Refresh the current state before trying again.",
  "use-new-key": "Use a new idempotency key for a different request.",
  "check-operation-status": "Check operation-status for the current outcome.",
  "wait-for-review-or-stop": "Retry when the review ends, or use stop to cancel it.",
  "stop-first": "Stop the session before retrying.",
  "wait-for-start": "Wait for the session to finish starting.",
  "wait-for-worktree": "Wait for the checkout to become available.",
  "check-author-state": "Check the author session and wait for it to become idle or exit.",
  "retry-after": "Retry after the suggested delay.",
} as const;

export type ControlErrorReason = keyof typeof reasons;

type ControlErrorDetails = {
  reason?: ControlErrorReason;
  hint?: keyof typeof hints;
  reviewRound?: number;
  agent?: string;
  message?: (typeof launchRefusals)["no-commits"];
  retryAfterMs?: number;
};

export const controlErrorDetailFields = [
  "reason",
  "hint",
  "reviewRound",
  "retryAfterMs",
  "agent",
  "message",
] as const;

function errorDetails(code: string, reason: unknown, numericDetail: unknown): ControlErrorDetails {
  const known = Object.keys(reasons).find((key): key is ControlErrorReason => key === reason);
  if (!known) return {};
  const [expected, hint] = reasons[known];
  if (expected !== code) return {};
  return {
    reason: known,
    ...(hint ? { hint } : {}),
    ...(known === "review-in-progress" &&
    typeof numericDetail === "number" &&
    Number.isInteger(numericDetail) &&
    numericDetail >= 1 &&
    numericDetail <= 5
      ? { reviewRound: numericDetail }
      : {}),
    ...(known === "busy" ? { retryAfterMs: 1000 } : {}),
  };
}

/** Rebuild the public fields from fixed vocabulary, including when reading a wire error. */
export function readControlErrorDetails(value: Record<string, unknown>): ControlErrorDetails {
  const code = value["error"];
  if (typeof code !== "string") return {};
  if (code === "no-commits") return { message: launchRefusals[code] };
  const agent = value["agent"];
  if (code === "bypass_default" && validAgentId(agent)) return { agent };
  const details = errorDetails(code, value["reason"], value["reviewRound"]);
  if (details.reason) return details;
  if (code === "unavailable") return errorDetails(code, "service-unavailable", undefined);
  return {};
}

/** Accept legacy errors without details and reject inconsistent or unbounded wire fields. */
export function validControlErrorDetails(value: Record<string, unknown>): boolean {
  if (controlErrorDetailFields.every((field) => !(field in value))) return true;
  const details = readControlErrorDetails(value);
  return controlErrorDetailFields.every((field) => value[field] === details[field]);
}

export function controlErrorBody(error: ControlError) {
  return {
    error: error.code,
    ...readControlErrorDetails({
      error: error.code,
      reason: error.reason,
      reviewRound: error.reviewRound,
      agent: error.agent,
    }),
  };
}

export function formatControlError(value: Record<string, unknown>): string {
  const code = String(value["error"]);
  const { reason, hint, reviewRound, retryAfterMs, agent } = readControlErrorDetails(value);
  if (isLaunchRefusal(code)) {
    const message =
      code === "bypass_default" && agent
        ? launchRefusals[code].replace(
            "Settings › Agents",
            `Settings › Agents › ${builtinAgent(agent)?.name ?? agent}`,
          )
        : launchRefusals[code];
    return `${code}: ${message}`;
  }
  if (!reason) return code;
  const round = reviewRound === undefined ? "" : ` (round ${String(reviewRound)})`;
  const action =
    retryAfterMs === undefined
      ? hint
        ? ` ${hints[hint]}`
        : ""
      : ` Retry after ${String(retryAfterMs)} ms.`;
  return `${code}: ${reason}${round}.${action}`;
}

/** Keep the legacy result vocabulary for clients without the empty-repository diagnostic. */
export function legacyLaunchRefusalResult(result: unknown): unknown {
  if (typeof result !== "object" || result === null) return result;
  if (
    "launchReasons" in result &&
    typeof result.launchReasons === "object" &&
    result.launchReasons !== null
  ) {
    const launchReasons: Record<string, unknown> = { ...result.launchReasons };
    delete launchReasons["no-commits"];
    return { ...result, launchReasons };
  }
  if (!("reason" in result) || result.reason !== "no-commits" || !("action" in result))
    return result;
  const legacy: Record<string, unknown> = { ...result };
  delete legacy["detail"];
  if (result.action === "launch") return { ...legacy, reason: "refused" };
  return { ...legacy, reason: legacy["status"] === "indeterminate" ? "uncertain" : "error" };
}
