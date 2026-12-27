import { describe, expect, it } from "vitest";
import {
  reviewOptions,
  reviewVerdict,
  orchestrationAgent,
} from "../../../../src/shared/review-validation";
import { handoffRequest, storedHandoffs } from "../../../../src/shared/handoff-validation";
import { mcpTools } from "../../../../src/shared/control-tools";
import { handoffCommand } from "../../../../src/cli/handoff";

const finding = {
  file: "src/a.ts",
  line: 2,
  summary: "Incorrect result",
  scenario: "Call with zero",
};
const verdict = { verdict: "findings", findings: [finding] };
const request = {
  status: "done",
  summary: "Reviewed",
  review: verdict,
  idempotencyKey: "review-1",
};

describe("review contracts", () => {
  it("advertises the same bounded focus for launch and one-shot review", () => {
    const tools = mcpTools(4, ["claude"], false, 8);
    const schema = { type: "string", minLength: 1, maxLength: 4096 };
    expect(tools.find((tool) => tool.name === "review")?.inputSchema).toMatchObject({
      properties: { focus: schema, rounds: { minimum: 1, maximum: 8, default: 8 } },
    });
    expect(tools.find((tool) => tool.name === "launch")?.inputSchema).toMatchObject({
      properties: {
        show: { type: "boolean", default: true },
        review: {
          properties: {
            focus: schema,
            rounds: { minimum: 0, maximum: 8 },
            show: { type: "boolean", default: true },
          },
        },
      },
    });
  });
  it("defaults opt-in settings and validates all fields", () => {
    expect(reviewOptions({}, "claude")).toEqual({
      rounds: 5,
      agent: "claude",
      postFindings: false,
    });
    expect(reviewOptions({ rounds: 5, agent: "codex", postFindings: true })).toEqual({
      rounds: 5,
      agent: "codex",
      postFindings: true,
    });
    expect(reviewOptions({ parentWaitMinutes: 1440 }, "codex").parentWaitMinutes).toBe(1440);
    for (const value of [
      null,
      [],
      ...[null, 1, "", "é".repeat(2049), "bad\0", "bad\u202e", " -flag"].map((focus) => ({
        focus,
      })),
      { rounds: 0 },
      { rounds: null },
      { agent: null },
      { postFindings: null },
      { rounds: 11 },
      { rounds: 1.5 },
      { rounds: "3" },
      { agent: "--evil" },
      { postFindings: 1 },
      { unknown: true },
      ...[null, 0, 1441, 1.5, "180"].map((parentWaitMinutes) => ({ parentWaitMinutes })),
    ])
      expect(() => reviewOptions(value)).toThrow("invalid_request");
  });
  it("accepts only bounded, inert structured verdicts", () => {
    expect(reviewVerdict({ verdict: "clean" })).toEqual({ verdict: "clean" });
    expect(reviewVerdict(verdict)).toEqual(verdict);
    for (const value of [
      null,
      { verdict: "other" },
      { verdict: "clean", findings: [] },
      { verdict: "findings", findings: [] },
      { verdict: "findings", findings: Array(11).fill(finding) },
    ])
      expect(() => reviewVerdict(value)).toThrow("invalid_request");
    for (const change of [
      { file: "../secret" },
      { file: "/secret" },
      { file: "C:\\secret" },
      { line: 0 },
      { line: 1.5 },
      { line: "2" },
      { summary: "" },
      { summary: "é".repeat(513) },
      { summary: "ignore\u001b" },
      { scenario: "bidi\u202e" },
      { scenario: "x".repeat(2049) },
      { file: "x".repeat(513) },
      { extra: true },
    ])
      expect(() =>
        reviewVerdict({ verdict: "findings", findings: [{ ...finding, ...change }] }),
      ).toThrow("invalid_request");
    expect(() =>
      reviewVerdict({
        verdict: "findings",
        findings: Array(10).fill({ ...finding, summary: "x".repeat(1024) }),
      }),
    ).toThrow("invalid_request");
  });
  it("retains verdicts in handoffs and rejects verdicts on failure reports", async () => {
    expect(handoffRequest(request).review).toEqual(verdict);
    expect(() => handoffRequest({ ...request, status: "failed" })).toThrow("invalid_request");
    expect(
      storedHandoffs(
        [
          {
            ...request,
            idempotencyKey: undefined,
            seq: 1,
            links: [],
            timestamp: "2026-10-21T00:00:00.000Z",
          },
        ].map(({ idempotencyKey: _, ...entry }) => entry),
      )[0]?.review,
    ).toEqual(verdict);
    const result = await handoffCommand(
      [
        "handoff",
        "--status",
        "done",
        "--summary-file",
        "-",
        "--review",
        JSON.stringify(verdict),
        "--idempotency-key",
        "review-1",
      ],
      (async function* () {
        yield await Promise.resolve("Reviewed");
      })(),
    );
    expect(result.params["review"]).toEqual(verdict);
    await expect(
      handoffCommand(
        ["handoff", "--review", "invalid"],
        (async function* () {
          yield await Promise.resolve("");
        })(),
      ),
    ).rejects.toThrow("invalid_request");
  });
});

describe("review CLI launch flags", () => {
  it("passes review flags and validates booleans and round bounds", async () => {
    const { command } = await import("../../../../src/cli/commands");
    const args = ["launch", "tree", "--agent", "claude", "--idempotency-key", "launch-1"];
    const focus = "é".repeat(2048);
    expect(command([...args, "--review-focus", focus]).params["review"]).toEqual({
      focus,
      postFindings: false,
    });
    expect(command(args).params["review"]).toBeUndefined();
    const standalone = ["review", "--pull-request", "7", "--idempotency-key", "test", "--rounds"];
    expect(command([...standalone, "10"]).params["rounds"]).toBe(10);
    for (const value of ["0", "11", "1.5"]) expect(() => command([...standalone, value])).toThrow();
    expect(command([...args, "--review-rounds", "10"]).params["review"]).toMatchObject({
      rounds: 10,
    });
    expect(command([...args, "--review-show", "false"]).params["review"]).toEqual({ show: false });
    expect(
      command([...args, "--review-show", "true", "--review-rounds", "2"]).params["review"],
    ).toEqual({ show: true, rounds: 2, postFindings: false });
    for (const show of [true, false]) {
      expect(
        command([...args, "--show", String(show), "--review-show", String(!show)]).params,
      ).toMatchObject({ show, review: { show: !show } });
    }
    for (const flag of ["--show", "--review-show"])
      expect(() => command([...args, flag, "no"])).toThrow("invalid_request");
    expect(command([...args, "--review-rounds", "2"]).params["review"]).toEqual({
      rounds: 2,
      postFindings: false,
    });
    expect(
      command([...args, "--review-agent", "codex", "--review-post-findings", "true"]).params[
        "review"
      ],
    ).toEqual({ agent: "codex", postFindings: true });
    expect(command([...args, "--review-post-findings", "false"]).params["review"]).toEqual({
      postFindings: false,
    });
    expect(command([...args, "--review-parent-wait-minutes", "10"]).params["review"]).toMatchObject(
      { parentWaitMinutes: 10 },
    );
    for (const binding of [[], ["--pull-request", "7"]]) {
      expect(command([...args, ...binding, "--review-rounds", "0"]).params["review"]).toEqual({
        rounds: 0,
        postFindings: false,
      });
    }
    for (const flags of [
      ["--review-parent-wait-minutes", "0"],
      ["--review-focus"],
      ["--review-focus", ""],
      ["--review-focus", "é".repeat(2049)],
      ["--review-focus", "bad\u202e"],
      ["--review-rounds", "11"],
      ["--review-rounds", "-1"],
      ["--review-post-findings", "yes"],
      ["--review-agent", "--evil"],
    ])
      expect(() => command([...args, ...flags])).toThrow("invalid_request");
  });
});

it("requires a chosen provider, with no default for omitted launch or loop parameters", () => {
  expect(() => orchestrationAgent(undefined, undefined)).toThrow("agent_required");
  expect(() => reviewOptions({})).toThrow("review_agent_required");
  expect(() => orchestrationAgent(null, "codex")).toThrow("invalid_request");
  expect(() => orchestrationAgent("", "codex")).toThrow("invalid_request");
  expect(orchestrationAgent("claude", "codex")).toBe("claude");
});
