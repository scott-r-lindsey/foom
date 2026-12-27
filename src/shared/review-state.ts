import { launchRefusals } from "./launch-failure";
import { reviewFocus, reviewVerdict } from "./review-validation";
import { conversationId } from "./conversation";
import { validAgentId } from "./providers/catalog";
import type { ReviewState } from "./review";

/** Validated presentation metadata grants no authority or automatic restore. */
export function isReviewState(value: unknown): value is ReviewState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const data: Record<string, unknown> = { ...value };
  try {
    if (data["focus"] !== undefined) reviewFocus(data["focus"]);
    if (data["lastVerdict"] !== undefined) reviewVerdict(data["lastVerdict"]);
  } catch {
    return false;
  }
  return (
    Object.keys(data).every((key) =>
      [
        "authorId",
        "implicit",
        "lastVerdict",
        "lastVerdictRound",
        "pullRequest",
        "round",
        "phase",
        "focus",
        "model",
        "effort",
        "rounds",
        "agent",
        "postFindings",
        "parentWaitMinutes",
        "reason",
        "waiting",
      ].includes(key),
    ) &&
    ["model", "effort"].every(
      (key) =>
        data[key] === undefined ||
        (typeof data[key] === "string" &&
          data[key].trim() === data[key] &&
          /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,63}$/u.test(data[key])),
    ) &&
    (data["pullRequest"] === undefined ||
      (typeof data["pullRequest"] === "number" &&
        Number.isSafeInteger(data["pullRequest"]) &&
        data["pullRequest"] > 0)) &&
    conversationId(data["authorId"]) &&
    (data["implicit"] === undefined || data["implicit"] === true) &&
    validAgentId(data["agent"]) &&
    typeof data["rounds"] === "number" &&
    Number.isInteger(data["rounds"]) &&
    data["rounds"] >= 1 &&
    data["rounds"] <= 10 &&
    typeof data["round"] === "number" &&
    Number.isInteger(data["round"]) &&
    data["round"] >= 0 &&
    data["round"] <= data["rounds"] &&
    (data["lastVerdictRound"] === undefined ||
      (data["lastVerdict"] !== undefined &&
        typeof data["lastVerdictRound"] === "number" &&
        Number.isInteger(data["lastVerdictRound"]) &&
        data["lastVerdictRound"] >= 1 &&
        data["lastVerdictRound"] <= data["round"])) &&
    typeof data["postFindings"] === "boolean" &&
    (data["parentWaitMinutes"] === undefined ||
      (typeof data["parentWaitMinutes"] === "number" &&
        Number.isInteger(data["parentWaitMinutes"]) &&
        data["parentWaitMinutes"] >= 1 &&
        data["parentWaitMinutes"] <= 1440)) &&
    typeof data["phase"] === "string" &&
    ["building", "reviewing", "fixing", "waiting-on-parent", "clean", "escalated"].includes(
      data["phase"],
    ) &&
    (data["waiting"] === undefined || typeof data["waiting"] === "boolean") &&
    (data["phase"] === "escalated"
      ? typeof data["reason"] === "string" &&
        [
          "round cap",
          "author blocked",
          "author failed",
          "reviewer blocked",
          "reviewer failed",
          "missing handoff",
          "missing verdict",
          "exit not observed",
          "checks not green",
          "worktree changed",
          "launch failed",
          "bypass_default",
          "resume unavailable",
          "stopped",
          "restored",
        ].includes(data["reason"])
      : data["reason"] === undefined)
  );
}

export function reviewLabel(state: ReviewState): string {
  switch (state.phase) {
    case "building":
      return "Building";
    case "reviewing":
      return `Reviewing ${String(state.round)}/${String(state.rounds)}${state.waiting ? " · Waiting for slot" : ""}`;
    case "fixing":
      return `Fixing ${String(state.round)}/${String(state.rounds)}${state.waiting ? " · Waiting for slot" : ""}`;
    case "waiting-on-parent":
      return "Waiting on parent";
    case "clean":
      return "Review clean";
    case "escalated":
      if (state.reason === "bypass_default") return launchRefusals.bypass_default;
      return `Escalated: ${state.reason ?? "stopped"}`;
  }
}
