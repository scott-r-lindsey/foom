import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ATTENTION_STALL_MS, AttentionEvents } from "../../../../src/main/control/attention-events";
import type { ReviewState } from "../../../../src/shared/review";
import type { WorkspaceTerminal } from "../../../../src/shared/workspace";
import { harness, other, repo } from "./orchestration-helpers";

type Harness = ReturnType<typeof harness>;
function update(h: Harness, id: string, change: Partial<WorkspaceTerminal>) {
  const row = h.rows.get(id);
  if (!row) throw new Error("missing child");
  h.rows.set(id, { ...row, ...change });
  h.orchestration.childEvents.publish();
}

function review(authorId: string, phase: ReviewState["phase"], round = 1): ReviewState {
  return { authorId, phase, round, rounds: 3, agent: "claude", postFindings: false };
}

function wait(h: Harness, cursor?: string, timeoutMs = 0) {
  return h.call("wait_for", {
    mode: "attention",
    timeoutMs,
    ...(cursor ? { cursor } : {}),
  }) as Promise<{ events: { kind: string; id: string }[]; cursor: string; timedOut: boolean }>;
}

function report(h: Harness, id: string, branch: string) {
  const grant = h.service.prepare(repo, join(repo, "trees", branch), "agent", "parent");
  grant.bind(id);
  const actor = h.service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  return (idempotencyKey: string, status: "done" | "blocked" | "failed") =>
    h.service.call(actor, {
      version: 1,
      instanceId: h.service.instanceId,
      method: "handoff",
      params: {
        status,
        summary: "private report text",
        links: ["https://example.com/private"],
        idempotencyKey,
      },
    });
}

const input = (id: string, attentionKind: "question" | "permission") => ({
  id,
  state: "needs_input" as const,
  attentionKind,
  reason: "private terminal reason",
  signal: "private screen content",
  confidence: 1,
  timestamp: 1,
  verdictId: null,
});

describe("attention waits", () => {
  it("tracks the live child set, includes reviewers and excludes closed, taken-over and foreign rows", async () => {
    const h = harness();
    const initial = await wait(h);
    const pending = wait(h, initial.cursor, 5000);
    const author = await h.child("author");
    const reviewer = await h.child("reviewer");
    update(h, reviewer.id, {
      review: review(author.id, "reviewing"),
      state: input(reviewer.id, "permission"),
    });
    const next = await pending;
    expect(next).toMatchObject({
      events: [{ kind: "permission", id: reviewer.id }],
      timedOut: false,
    });
    expect(JSON.stringify(next)).not.toMatch(/private|reviewer/iu);
    update(h, author.id, { state: input(author.id, "question") });
    await Promise.resolve();
    const third = await h.child("closing");
    update(h, third.id, { state: input(third.id, "question") });
    await Promise.resolve();
    h.orchestration.removed(third.id);
    h.orchestration.takeOver(reviewer.id);
    expect(() => {
      h.orchestration.finishAttention(h.actor, next);
    }).toThrow("not_found");
    const stranger = h.launchParent("other-parent", other);
    await expect(
      stranger.call("wait_for", { mode: "attention", cursor: initial.cursor }),
    ).rejects.toThrow("invalid_request");
    expect(await stranger.call("wait_for", { mode: "attention", timeoutMs: 0 })).toMatchObject({
      events: [],
      timedOut: true,
    });
    const result = await wait(h, next.cursor);
    expect(result.events).toEqual([
      { id: author.id, kind: "needs_input", reason: "Child needs input" },
    ]);
    expect(await wait(h, result.cursor)).toMatchObject({ events: [], timedOut: true });
  });

  it("keeps a permission episode through output-only verdict invalidation", async () => {
    const h = harness();
    const { id } = await h.child("permission");
    const state = input(id, "permission");
    update(h, id, { state });
    const pending = await wait(h);
    expect(pending.events).toMatchObject([{ id, kind: "permission" }]);
    update(h, id, { outputRevision: 1 });
    expect((await wait(h, pending.cursor)).events).toEqual([]);
    update(h, id, { state: { ...state, outputRevision: 1 } });
    expect((await wait(h, pending.cursor)).events).toEqual([]);
    update(h, id, { state: { ...state, state: "quiet_ok", outputRevision: 1 } });
    await Promise.resolve();
    update(h, id, { state: { ...state, outputRevision: 1 } });
    expect((await wait(h, pending.cursor)).events).toMatchObject([{ id, kind: "permission" }]);
  });

  it("delivers each unread sequence once with a cursor and honors reads across calls", async () => {
    const h = harness();
    const { id } = await h.child("reports");
    const handoff = report(h, id, "reports");
    await handoff("first", "blocked");
    const first = await wait(h);
    expect(first.events).toEqual([{ id, kind: "handoff", reason: "blocked", seq: 1 }]);
    expect(JSON.stringify(first)).not.toMatch(/private|summary|links/u);
    expect(await wait(h, first.cursor)).toMatchObject({ events: [], timedOut: true });
    h.advance(10000);
    await handoff("second", "done");
    await h.call("read_handoff", { id, seq: 1 });
    const second = await wait(h);
    expect(second.events).toEqual([{ id, kind: "handoff", reason: "done", seq: 2 }]);
    await h.call("read_handoff", { id });
    expect(await wait(h)).toMatchObject({ events: [], timedOut: true });
  });

  it("stays silent for routine transitions and reports review outcomes and parent waits", async () => {
    const h = harness();
    const { id } = await h.child("author");
    update(h, id, { review: review(id, "building") });
    await report(h, id, "author")("routine", "done");
    const baseline = await wait(h);
    for (const phase of ["reviewing", "fixing"] as const) {
      update(h, id, { review: review(id, phase) });
      expect(await wait(h, baseline.cursor)).toMatchObject({ events: [], timedOut: true });
    }
    update(h, id, { review: review(id, "waiting-on-parent") });
    await Promise.resolve();
    update(h, id, { review: { ...review(id, "escalated"), reason: "round cap" } });
    const next = await wait(h, baseline.cursor);
    expect(next.events).toEqual([
      { id, kind: "waiting_on_parent", reason: "Author is waiting for its parent" },
      { id, kind: "review_escalated", reason: "round cap" },
    ]);
    update(h, id, { review: { ...review(id, "clean"), lastVerdict: { verdict: "clean" } } });
    expect((await wait(h, next.cursor)).events).toEqual([
      { id, kind: "review_clean", reason: "Review approved the changes" },
    ]);
    h.orchestration.disposeUnreadChildren();
  });

  it.each(["success", "unknown", "none", "stale"] as const)(
    "reports a stall only after five minutes with %s checks",
    async (checks) => {
      const h = harness();
      const { id } = await h.child("stall");
      update(h, id, { review: review(id, "fixing") });
      const pr = {
        number: 7,
        headSha: "a".repeat(40),
        state: "OPEN" as const,
        requiredChecks: checks === "stale" ? ("success" as const) : checks,
      };
      h.host.forge.read.mockReturnValue(pr);
      if (checks === "stale") h.host.forge.readSettled.mockReturnValue(undefined);
      await report(h, id, "stall")("done", "done");
      const initial = await wait(h);
      h.advance(ATTENTION_STALL_MS - 1);
      expect(await wait(h, initial.cursor)).toMatchObject({ events: [], timedOut: true });
      h.advance(1);
      const next = await wait(h, initial.cursor);
      expect(next.events).toEqual([
        {
          id,
          kind: "stall",
          reason:
            checks === "success"
              ? "Author has been idle in the review phase for five minutes"
              : "Done author is idle and required checks are unknown or stale",
        },
      ]);
      expect(await wait(h, next.cursor)).toMatchObject({ events: [], timedOut: true });
      h.orchestration.disposeUnreadChildren();
    },
  );

  it("wakes an already armed wait when the stall deadline expires without new terminal events", async () => {
    const h = harness();
    const { id } = await h.child("stall-timer");
    vi.useFakeTimers();
    try {
      update(h, id, { review: review(id, "building") });
      const initial = await wait(h);
      h.advance(ATTENTION_STALL_MS - 1);
      const pending = wait(h, initial.cursor, 1000);
      h.advance(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ events: [{ id, kind: "stall" }], timedOut: false });
    } finally {
      h.orchestration.disposeUnreadChildren();
      vi.useRealTimers();
    }
  });

  it("alerts on finished red checks only when idle and re-arms on a rerun", async () => {
    const h = harness();
    const { id } = await h.child("checks");
    const execution = {
      terminalId: id,
      launch: 1,
      turn: 1,
      revision: 1,
      phase: "working" as const,
    };
    update(h, id, { execution });
    const pr = {
      number: 7,
      headSha: "a".repeat(40),
      state: "OPEN" as const,
      requiredChecks: "failure" as const,
    };
    h.host.forge.read.mockReturnValue(pr);
    const initial = await wait(h);
    expect(initial.events).toEqual([]);
    update(h, id, { execution: { ...execution, phase: "idle" } });
    const red = await wait(h, initial.cursor);
    expect(red.events).toMatchObject([{ id, kind: "checks_failed" }]);
    expect((await wait(h, red.cursor)).events).toEqual([]);
    h.host.forge.read.mockReturnValue({ ...pr, requiredChecks: "pending" });
    expect((await wait(h, red.cursor)).events).toEqual([]);
    h.host.forge.read.mockReturnValue(pr);
    expect((await wait(h, red.cursor)).events).toMatchObject([{ id, kind: "checks_failed" }]);
  });

  it("signals a gap when unread handoff reports rotate out of storage", async () => {
    const h = harness();
    const { id } = await h.child("rotation");
    const initial = await wait(h);
    const handoff = report(h, id, "rotation");
    await handoff("report-1", "done");
    const beforeRotation = await wait(h, initial.cursor);
    for (let seq = 2; seq <= 21; seq++) {
      h.advance(10000);
      await handoff(`report-${String(seq)}`, "done");
    }
    const result = await wait(h, initial.cursor);
    expect(result).toMatchObject({
      overflow: true,
      events: Array.from({ length: 20 }, (_, index) => ({ id, kind: "handoff", seq: index + 2 })),
    });
    expect(await wait(h, beforeRotation.cursor)).toMatchObject({
      overflow: false,
      events: result.events,
    });
    expect(h.orchestration.finishAttention(h.actor, beforeRotation)).toMatchObject({
      overflow: true,
      events: [],
    });
    expect(await h.call("read_handoff", { id, seq: 2 })).toMatchObject({ seq: 2 });
  });

  it("watches more than sixteen retained children without an ID list", async () => {
    const h = harness();
    for (let i = 0; i < 17; i++) {
      const { id } = await h.child(`child-${String(i)}`);
      await report(h, id, `child-${String(i)}`)("result", "failed");
      h.exit(id);
    }
    expect((await wait(h)).events).toHaveLength(17);
  });

  it.each([
    { ids: [] },
    { after: {} },
    { untilEvent: true },
    { cursor: "foreign" },
    { timeoutMs: 30001 },
    { timeoutMs: "1" },
    { timeoutMs: null },
    { boardAfter: "/" },
    { mode: "unknown" },
  ])("rejects invalid attention parameters %o", async (params) => {
    await expect(harness().call("wait_for", { mode: "attention", ...params })).rejects.toThrow(
      "invalid_request",
    );
  });
});

it("pages a bounded journal and detects a cursor behind its retained history", async () => {
  const h = harness();
  const { id } = await h.child("journal");
  const row = h.rows.get(id);
  if (!row) throw new Error("missing child");
  const journal = new AttentionEvents();
  const cursor = journal.read(0).cursor;
  for (let seq = 1; seq <= 4097; seq++) {
    journal.sync([{ row, readHandoff: 0, oldestHandoff: 1, handoff: { seq, status: "done" } }], 0);
  }
  const first = journal.read(journal.position(cursor));
  expect(first.overflow).toBe(true);
  expect(first.events).toHaveLength(100);
  expect(first.events.at(0)).toMatchObject({ seq: 2 });
  expect(first.events.at(-1)).toMatchObject({ seq: 101 });
  const second = journal.read(journal.position(first.cursor));
  expect(second.overflow).toBe(false);
  expect(second.events.at(0)).toMatchObject({ seq: 102 });
  expect(() => journal.position(`${cursor}0`)).toThrow("invalid_request");
  expect(() => journal.position(`${cursor.slice(0, -1)}5000`)).toThrow("invalid_request");
});
