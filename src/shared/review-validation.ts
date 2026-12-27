import type { ReviewOptions, ReviewVerdict } from "./review";
import { validAgentId } from "./providers/catalog";
import { controlText, ControlError, exact, object, selectionInput } from "./control-validation";

export function resolveReviewRounds(value: unknown, limit: number): number {
  if (value === undefined) return limit;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new ControlError("invalid_request");
  if (value > limit) throw new ControlError("review_rounds_exceeded");
  return value;
}

export function reviewFocus(value: unknown): string {
  return controlText(value, 4096);
}

export function reviewInput(
  value: unknown,
): Omit<ReviewOptions, "agent" | "rounds"> & { agent?: string; rounds?: number } {
  const data = object(value);
  exact(data, ["focus", "rounds", "agent", "postFindings", "parentWaitMinutes", "model", "effort"]);
  const rounds = data["rounds"];
  const agent = data["agent"];
  const postFindings = data["postFindings"] === undefined ? false : data["postFindings"];
  if (
    (rounds !== undefined &&
      (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 0 || rounds > 10)) ||
    (agent !== undefined && !validAgentId(agent)) ||
    typeof postFindings !== "boolean" ||
    (data["parentWaitMinutes"] !== undefined &&
      (typeof data["parentWaitMinutes"] !== "number" ||
        !Number.isInteger(data["parentWaitMinutes"]) ||
        data["parentWaitMinutes"] < 1 ||
        data["parentWaitMinutes"] > 1440))
  )
    throw new ControlError("invalid_request");
  return {
    ...selectionInput(data),
    ...(data["focus"] === undefined ? {} : { focus: reviewFocus(data["focus"]) }),
    ...(rounds === undefined ? {} : { rounds }),
    ...(agent === undefined ? {} : { agent }),
    postFindings,
    ...(data["parentWaitMinutes"] === undefined
      ? {}
      : { parentWaitMinutes: data["parentWaitMinutes"] }),
  };
}

/** Resolve only an omitted parameter; explicit invalid values never use the default. */
export function orchestrationAgent(
  value: unknown,
  fallback: string | null | undefined,
  review = false,
): string {
  const agent = value === undefined ? fallback : value;
  if (value === undefined && (agent === undefined || agent === null))
    throw new ControlError(review ? "review_agent_required" : "agent_required");
  if (!validAgentId(agent)) throw new ControlError("invalid_request");
  return agent;
}

export function reviewOptions(value: unknown, fallback?: string | null): ReviewOptions {
  const input = reviewInput(value);
  if (input.rounds === 0) throw new ControlError("invalid_request");
  return {
    ...input,
    rounds: input.rounds ?? 5,
    agent: orchestrationAgent(input.agent, fallback, true),
  };
}

function note(value: unknown, bytes: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    new TextEncoder().encode(value).length > bytes ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  )
    throw new ControlError("invalid_request");
  return value;
}

export function reviewVerdict(value: unknown): ReviewVerdict {
  const data = object(value);
  exact(data, data["verdict"] === "clean" ? ["verdict"] : ["verdict", "findings"]);
  if (data["verdict"] === "clean") return { verdict: "clean" };
  const findings = data["findings"];
  if (
    data["verdict"] !== "findings" ||
    !Array.isArray(findings) ||
    findings.length < 1 ||
    findings.length > 10 ||
    new TextEncoder().encode(JSON.stringify(data)).length > 8192
  )
    throw new ControlError("invalid_request");
  return {
    verdict: "findings",
    findings: findings.map((value: unknown) => {
      const item = object(value);
      exact(item, ["file", "line", "summary", "scenario"]);
      const file = note(item["file"], 512);
      const line = item["line"];
      if (
        file.startsWith("/") ||
        file.includes(":") ||
        file.includes("\\") ||
        file.split("/").includes("..") ||
        typeof line !== "number" ||
        !Number.isSafeInteger(line) ||
        line < 1
      )
        throw new ControlError("invalid_request");
      return {
        file,
        line,
        summary: note(item["summary"], 1024),
        scenario: note(item["scenario"], 2048),
      };
    }),
  };
}
