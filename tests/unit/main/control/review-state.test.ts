import { describe, expect, it } from "vitest";
import { isReviewState, reviewLabel } from "../../../../src/shared/review-state";
import type { ReviewState } from "../../../../src/shared/review";
import { readSessions } from "../../../../src/main/workspace/session-store";
import { restorePlan } from "../../../../src/main/workspace/session-restore";

const state: ReviewState = {
  authorId: "child",
  rounds: 3,
  round: 0,
  phase: "building",
  agent: "claude",
  postFindings: false,
};
describe("review presentation and safe restore", () => {
  it("shows every phase in words including capacity waits", () => {
    expect(reviewLabel(state)).toBe("Building");
    expect(reviewLabel({ ...state, phase: "waiting-on-parent" })).toBe("Waiting on parent");
    expect(isReviewState({ ...state, phase: "waiting-on-parent", parentWaitMinutes: 180 })).toBe(
      true,
    );
    for (const phase of ["reviewing", "fixing"] as const) {
      expect(reviewLabel({ ...state, phase, round: 2 })).toBe(
        `${phase === "reviewing" ? "Reviewing" : "Fixing"} 2/3`,
      );
      expect(reviewLabel({ ...state, phase, round: 2, waiting: true })).toContain(
        "Waiting for slot",
      );
    }
    expect(reviewLabel({ ...state, phase: "clean" })).toBe("Review clean");
    expect(reviewLabel({ ...state, phase: "escalated", reason: "worktree changed" })).toBe(
      "Escalated: worktree changed",
    );
    expect(reviewLabel({ ...state, phase: "escalated" })).toBe("Escalated: stopped");
  });
  it("shows recovery guidance for a review launch refused by bypass defaults", () => {
    const escalated = { ...state, phase: "escalated", reason: "bypass_default" } as const;
    expect(isReviewState(escalated)).toBe(true);
    expect(reviewLabel(escalated)).toContain("Remove it, or use a permission level.");
  });
  it("validates bounded saved metadata and never automatically restarts a loop participant", () => {
    expect(isReviewState(state)).toBe(true);
    expect(isReviewState({ ...state, implicit: true })).toBe(true);
    expect(isReviewState({ ...state, implicit: false })).toBe(false);
    expect(isReviewState({ ...state, lastVerdict: { verdict: "clean" } })).toBe(true);
    const settled = { ...state, round: 2, phase: "clean", lastVerdict: { verdict: "clean" } };
    expect(isReviewState({ ...settled, lastVerdictRound: 2 })).toBe(true);
    expect(isReviewState({ ...settled, lastVerdictRound: 3 })).toBe(false);
    expect(isReviewState({ ...state, lastVerdictRound: 1 })).toBe(false);
    expect(isReviewState({ ...state, lastVerdict: { verdict: "findings", findings: [] } })).toBe(
      false,
    );
    expect(
      isReviewState({ ...state, phase: "escalated", reason: "restored", waiting: false }),
    ).toBe(true);
    for (const value of [
      null,
      [],
      { ...state, authorId: "../x" },
      { ...state, focus: "" },
      { ...state, focus: 7 },
      { ...state, focus: "é".repeat(2049) },
      { ...state, rounds: 11 },
      { ...state, round: -1 },
      { ...state, round: 4 },
      { ...state, postFindings: 1 },
      { ...state, phase: "evil" },
      { ...state, reason: "arbitrary" },
      { ...state, phase: "escalated" },
      { ...state, waiting: 1 },
      { ...state, extra: true },
      ...[null, 0, 1441, 1.5, "180"].map((parentWaitMinutes) => ({ ...state, parentWaitMinutes })),
      { ...state, phase: "waiting on parent" },
    ])
      expect(isReviewState(value)).toBe(false);
    const saved = {
      id: "child",
      agent: "claude",
      repository: "/repo",
      worktree: "/repo/child",
      branch: "child",
      parentId: "parent",
      running: true,
      conversationId: "conversation",
      review: { ...state, focus: "Check tolerances", implicit: true },
    };
    const restored = readSessions([saved]);
    expect(restored[0]?.review).toMatchObject({
      focus: "Check tolerances",
      implicit: true,
      phase: "escalated",
      reason: "restored",
      waiting: false,
    });
    expect(restorePlan(restored, true)).toEqual([]);
    expect(readSessions([{ ...saved, parentId: undefined }])[0]?.review?.reason).toBe("restored");
    expect(() => readSessions([{ ...saved, review: { ...state, rounds: 11 } }])).toThrow(
      "Invalid review",
    );
  });
});

it("validates saved reviewer selections without granting launch authority", () => {
  expect(isReviewState({ ...state, model: "review/model", effort: "low" })).toBe(true);
  expect(isReviewState({ ...state, model: "--bad" })).toBe(false);
  expect(isReviewState({ ...state, model: "trailing\n" })).toBe(false);
  expect(isReviewState({ ...state, effort: "bad=value" })).toBe(false);
});
