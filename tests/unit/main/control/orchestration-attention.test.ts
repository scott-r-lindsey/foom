import { join } from "node:path";
import { request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { ATTENTION_STALL_MS, AttentionEvents } from "../../../../src/main/control/attention-events";
import type { ReviewState } from "../../../../src/shared/review";
import type { WorkspaceTerminal } from "../../../../src/shared/workspace";
import {
  AgentEndpoint,
  endpointRequest,
} from "../../../../src/terminal-host/remote/agent-endpoint";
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

function wait(h: Pick<Harness, "call">, cursor?: string, timeoutMs = 0) {
  return h.call("wait_for", {
    mode: "attention",
    timeoutMs,
    ...(cursor ? { cursor } : {}),
  }) as Promise<{ events: { kind: string; id: string }[]; cursor: string; timedOut: boolean }>;
}

function pauseWaitAudit(h: Harness) {
  const entered = Promise.withResolvers<undefined>();
  const audit = Promise.withResolvers<undefined>();
  h.audit.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return audit.promise;
  });
  return {
    entered: entered.promise,
    resume: () => {
      audit.resolve(undefined);
    },
  };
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

  it.each(["success", "pending", "unknown", "none", "stale"] as const)(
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
              : checks === "pending"
                ? "Done author is idle and required checks are still pending"
                : "Done author is idle and required checks are unknown or stale",
        },
      ]);
      expect(await wait(h, next.cursor)).toMatchObject({ events: [], timedOut: true });
      h.orchestration.disposeUnreadChildren();
    },
  );

  it.each(["author", "reviewer"] as const)(
    "wakes an armed wait on an idle %s's stall deadline",
    async (role) => {
      const h = harness();
      const { id: authorId } = await h.child("author");
      const { id } = role === "author" ? { id: authorId } : await h.child("reviewer");
      vi.useFakeTimers();
      try {
        update(h, id, { review: review(authorId, role === "author" ? "building" : "reviewing") });
        const initial = await wait(h);
        h.advance(ATTENTION_STALL_MS - 1);
        expect(await wait(h, initial.cursor)).toMatchObject({ events: [], timedOut: true });
        const pending = wait(h, initial.cursor, 1000);
        h.advance(1);
        await vi.advanceTimersByTimeAsync(1);
        const stalled = await pending;
        expect(stalled).toMatchObject({
          events: [
            {
              id,
              kind: "stall",
              reason:
                role === "author"
                  ? "Author has been idle in the review phase for five minutes"
                  : "Reviewer has been idle without a verdict for five minutes",
            },
          ],
          timedOut: false,
        });
        expect(await wait(h, stalled.cursor)).toMatchObject({ events: [], timedOut: true });
      } finally {
        h.orchestration.disposeUnreadChildren();
        vi.useRealTimers();
      }
    },
  );

  it("alerts on finished red checks only when idle and once per head", async () => {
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
    expect((await wait(h, red.cursor)).events).toEqual([]);
    h.host.forge.read.mockReturnValue({ ...pr, headSha: "b".repeat(40) });
    expect((await wait(h, red.cursor)).events).toMatchObject([{ id, kind: "checks_failed" }]);
  });

  it("signals a gap when unread handoff reports rotate out of storage", async () => {
    const h = harness();
    const { id } = await h.child("rotation");
    const initial = await wait(h);
    const handoff = report(h, id, "rotation");
    await handoff("report-1", "done");
    const beforeRotation = await wait(h, initial.cursor);
    const audit = pauseWaitAudit(h);
    const pending = wait(h, initial.cursor);
    await audit.entered;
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
    audit.resume();
    expect(await pending).toEqual(result);
    expect(await h.call("read_handoff", { id, seq: 2 })).toMatchObject({ seq: 2 });
    h.exit("parent");
    h.grant.dispose();
    expect(await wait(h.launchParent("parent"))).toMatchObject({
      overflow: false,
      events: result.events.slice(1),
    });
  });

  it("replays every retained unread report in sequence after a fresh grant", async () => {
    const h = harness();
    const { id } = await h.child("resume");
    const handoff = report(h, id, "resume");
    await handoff("first", "blocked");
    h.advance(10000);
    await handoff("second", "done");
    const previous = await wait(h);
    h.exit("parent");
    h.grant.dispose();
    const resumed = h.launchParent("parent");
    await expect(wait(resumed, previous.cursor)).rejects.toThrow("invalid_request");
    expect(await wait(resumed)).toMatchObject({
      timedOut: false,
      overflow: false,
      events: [
        { id, kind: "handoff", seq: 1, reason: "blocked" },
        { id, kind: "handoff", seq: 2, reason: "done" },
      ],
    });
  });

  it("keeps waiting when another request reads the selected report during audit", async () => {
    const h = harness();
    const { id } = await h.child("read-during-audit");
    const baseline = await wait(h);
    const handoff = report(h, id, "read-during-audit");
    await handoff("first", "blocked");
    const audit = pauseWaitAudit(h);
    const subscribed = vi.spyOn(h.orchestration.childEvents, "subscribe");
    const pending = wait(h, baseline.cursor, 5000);
    await audit.entered;
    await expect(h.call("read_handoff", { id, seq: 1 })).resolves.toMatchObject({ seq: 1 });
    audit.resume();
    await vi.waitFor(() => {
      expect(subscribed).toHaveBeenCalledTimes(2);
    });
    h.advance(10000);
    await handoff("second", "done");
    expect(await pending).toMatchObject({
      events: [{ id, kind: "handoff", seq: 2 }],
      overflow: false,
      timedOut: false,
    });
  });

  it("keeps the wait armed for owned children after a selected child is taken over during audit", async () => {
    const h = harness();
    const taken = await h.child("taken-during-audit");
    const owned = await h.child("still-owned");
    update(h, taken.id, { state: input(taken.id, "question") });
    const audit = pauseWaitAudit(h);
    const pending = wait(h);
    await audit.entered;
    h.orchestration.takeOver(taken.id);
    update(h, owned.id, { state: input(owned.id, "permission") });
    audit.resume();
    await expect(pending).resolves.toMatchObject({
      events: [{ id: owned.id, kind: "permission" }],
      overflow: false,
      timedOut: false,
    });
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

it.skipIf(process.platform === "win32")(
  "releases hub subscriptions and capacity when remote Unix-socket wait clients disconnect",
  async () => {
    const h = harness();
    const relay = h.grant.remoteCall;
    if (!relay) throw new Error("Missing remote relay");
    const releases = vi.fn();
    const subscribe = h.orchestration.childEvents.subscribe.bind(h.orchestration.childEvents);
    const subscriptions = vi
      .spyOn(h.orchestration.childEvents, "subscribe")
      .mockImplementation((...args) => {
        const unsubscribe = subscribe(...args);
        return () => {
          unsubscribe();
          releases();
        };
      });
    const endpoint = new AgentEndpoint("claude", () => {}, relay);
    const clients = new AbortController();
    try {
      await endpoint.listen();
      const body = JSON.stringify({ method: "wait_for", params: { mode: "attention" } });
      const outstanding = Array.from({ length: 4 }, () => {
        const req = request({
          socketPath: endpoint.socket,
          path: "/call",
          method: "POST",
          signal: clients.signal,
          headers: {
            Host: "localhost",
            Authorization: endpoint.token,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        });
        const closed = new Promise<void>((resolve) => req.once("close", resolve));
        req.on("error", () => {});
        req.end(body);
        return closed;
      });
      await vi.waitFor(() => {
        expect(subscriptions).toHaveBeenCalledTimes(4);
      });
      await expect(relay("whoami", {})).resolves.toMatchObject({ error: "capacity" });
      clients.abort();
      await Promise.all(outstanding);
      await vi.waitFor(() => {
        expect(releases).toHaveBeenCalledTimes(4);
      });
      await expect(
        endpointRequest("/call", { method: "whoami", params: {} }, endpoint.env()),
      ).resolves.toMatchObject({ type: "identity", role: "orchestrator" });
      await expect(relay("wait_for", { mode: "attention" }, clients.signal)).resolves.toMatchObject(
        {
          error: "unavailable",
        },
      );
      expect(subscriptions).toHaveBeenCalledTimes(4);
    } finally {
      clients.abort();
      endpoint.dispose();
      h.service.close();
      h.orchestration.disposeUnreadChildren();
    }
  },
);

it("pages a bounded journal and detects a cursor behind its retained history", async () => {
  const h = harness();
  const { id } = await h.child("journal");
  const row = h.rows.get(id);
  if (!row) throw new Error("missing child");
  const journal = new AttentionEvents();
  const cursor = journal.read(0).cursor;
  for (let seq = 1; seq <= 4097; seq++) {
    const first = { seq: 1, status: "done" as const };
    const handoffs = seq === 1 ? [first] : [first, { seq, status: "done" as const }];
    journal.sync([{ row, readHandoff: 0, handoffs }], 0);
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

it("continues delivering failures when the deduplication history fills", async () => {
  const h = harness();
  const first = await h.child("stable-failure");
  const newest = await h.child("changing-failure");
  const row = h.rows.get(first.id);
  const changing = h.rows.get(newest.id);
  if (!row || !changing) throw new Error("missing child");
  const journal = new AttentionEvents();
  let cursor = journal.read(0).cursor;
  const sync = (head: number) =>
    journal.sync(
      [row, changing].map((child) => ({
        row: child,
        readHandoff: 0,
        handoffs: [],
        settledChecks: {
          number: 7,
          state: "OPEN" as const,
          requiredChecks: "failure" as const,
          headSha: (child === row ? "a" : head.toString(16)).padStart(40, "0"),
        },
      })),
      0,
    );
  for (let head = 1; head < 4096; head++) {
    sync(head);
    cursor = journal.read(journal.position(cursor)).cursor;
  }
  sync(4096);
  const red = journal.read(journal.position(cursor));
  expect(red).toMatchObject({ events: [{ id: newest.id, kind: "checks_failed" }], overflow: true });
  sync(4096);
  expect(journal.read(journal.position(red.cursor))).toMatchObject({ events: [], overflow: false });
  sync(1);
  expect(journal.read(journal.position(red.cursor))).toMatchObject({ events: [], overflow: false });
  sync(4097);
  const latest = journal.read(journal.position(red.cursor));
  expect(latest).toMatchObject({
    events: [{ id: newest.id, kind: "checks_failed" }],
    overflow: true,
  });
  sync(1);
  expect(journal.read(journal.position(latest.cursor))).toMatchObject({
    events: [{ id: newest.id, kind: "checks_failed" }],
    overflow: true,
  });
});
