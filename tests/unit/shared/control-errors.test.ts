import { expect, it } from "vitest";
import {
  controlErrorBody,
  formatControlError,
  legacyLaunchRefusalResult,
  readControlErrorDetails,
  validControlErrorDetails,
} from "../../../src/shared/control-errors";
import { ControlError } from "../../../src/shared/control-validation";

it.each([
  ["conflict", "state-changed", "refresh-state"],
  ["conflict", "idempotency-key-reused", "use-new-key"],
  ["conflict", "operation-state-changed", "check-operation-status"],
  ["conflict", "review-in-progress", "wait-for-review-or-stop"],
  ["conflict", "session-running", "stop-first"],
  ["conflict", "session-starting", "wait-for-start"],
  ["conflict", "session-exited", undefined],
  ["conflict", "worktree-in-use", "wait-for-worktree"],
  ["conflict", "author-not-ready", "check-author-state"],
  ["conflict", "repository-changed", "refresh-state"],
  ["conflict", "decision-closed", "refresh-state"],
  ["conflict", "thread-resolved", "refresh-state"],
  ["unavailable", "service-unavailable", undefined],
  ["unavailable", "feature-unavailable", undefined],
  ["unavailable", "storage-unavailable", undefined],
  ["unavailable", "output-unavailable", undefined],
  ["unavailable", "request-cancelled", undefined],
  ["capacity", "busy", "retry-after"],
] as const)("round-trips %s / %s using fixed fields", (error, reason, hint) => {
  const body = controlErrorBody(new ControlError(error, reason));
  expect(body).toEqual({
    error,
    reason,
    ...(hint ? { hint } : {}),
    ...(reason === "busy" ? { retryAfterMs: 1000 } : {}),
  });
  expect(validControlErrorDetails(body)).toBe(true);
  expect(formatControlError(body)).toMatch(new RegExp(`^${error}: ${reason}\\.`));
});

it("formats the named empty repository refusal with fixed guidance", () => {
  const body = controlErrorBody(new ControlError("no-commits"));
  const message =
    "This repository has no commits yet. Make an initial commit on the default branch first.";
  expect(body).toEqual({ error: "no-commits", message });
  expect(validControlErrorDetails(body)).toBe(true);
  expect(validControlErrorDetails({ ...body, message: "Git subprocess output" })).toBe(false);
  expect(formatControlError(body)).toBe(`no-commits: ${message}`);
});

it("keeps misses private and handles legacy responses", () => {
  for (const code of ["not_found", "forbidden", "unauthorized"] as const)
    expect(controlErrorBody(new ControlError(code, "review-in-progress", 2))).toEqual({
      error: code,
    });
  expect(validControlErrorDetails({ error: "unavailable" })).toBe(true);
  expect(controlErrorBody(new ControlError("unavailable"))).toEqual({
    error: "unavailable",
    reason: "service-unavailable",
  });
  expect(controlErrorBody(new ControlError("conflict"))).toEqual({ error: "conflict" });
  expect(formatControlError({ error: "not_found" })).toBe("not_found");
});

it("validates review rounds, ignores free text and regenerates retry hints", () => {
  const body = controlErrorBody(new ControlError("conflict", "review-in-progress", 2));
  expect(body.reviewRound).toBe(2);
  expect(formatControlError(body)).toBe(
    "conflict: review-in-progress (round 2). Retry when the review ends, or use stop to cancel it.",
  );
  for (const reviewRound of [0, -1, 1.5, 11, Infinity, "2", "private-path"]) {
    expect(validControlErrorDetails({ ...body, reviewRound })).toBe(false);
    expect(readControlErrorDetails({ ...body, reviewRound })).not.toHaveProperty("reviewRound");
  }
  expect(validControlErrorDetails({ ...body, hint: "private-path" })).toBe(false);
  expect(formatControlError({ ...body, hint: "private-path" })).not.toContain("private-path");
  expect(validControlErrorDetails({ ...body, reason: "private-path" })).toBe(false);
  const busy = controlErrorBody(new ControlError("capacity", "busy"));
  expect(validControlErrorDetails({ ...busy, retryAfterMs: 1e9 })).toBe(false);
  expect(readControlErrorDetails({ ...busy, retryAfterMs: 1e9 }).retryAfterMs).toBe(1000);
  expect(formatControlError(busy)).toBe("capacity: busy. Retry after 1000 ms.");
});

it("negotiates recorded launch refusals independently of no-commits", () => {
  const failed = {
    action: "launch",
    status: "failed",
    reason: "conflict",
    detail: "fixed",
  };
  const legacy = { action: "launch", status: "failed", reason: "refused" };
  expect(legacyLaunchRefusalResult(failed, true, false)).toEqual(legacy);
  expect(legacyLaunchRefusalResult(failed, false, true)).toEqual(failed);
  expect(legacyLaunchRefusalResult({ ...failed, reason: "no-commits" }, false, true)).toEqual(
    legacy,
  );
  const close = { ...failed, action: "close" };
  expect(legacyLaunchRefusalResult(close)).toEqual(close);
  const discovery = {
    launchReasons: { "no-commits": "empty", conflict: "busy", bypass_default: "policy" },
  };
  expect(legacyLaunchRefusalResult(discovery, true, false)).toEqual({
    launchReasons: { "no-commits": "empty", bypass_default: "policy" },
  });
  expect(legacyLaunchRefusalResult(discovery, false, true)).toEqual({
    launchReasons: { conflict: "busy", bypass_default: "policy" },
  });
});

it("directs an over-limit review request to the General setting", () => {
  expect(
    formatControlError(controlErrorBody(new ControlError("review_rounds_exceeded"))),
  ).toContain("General → Review rounds");
});
