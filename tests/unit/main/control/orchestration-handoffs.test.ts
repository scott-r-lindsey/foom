import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HandoffReadCommit } from "../../../../src/main/workspace/session-restore.d";

import { harness, repo } from "./orchestration-helpers";

describe("child handoff ownership and waits", () => {
  async function setup() {
    const h = harness();
    const child = await h.child("reports");
    const grant = h.service.prepare(repo, join(repo, "trees", "reports"), "agent", "parent");
    grant.bind(child.id);
    const actor = h.service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
    const report = (params: Record<string, unknown> = {}) =>
      h.service.call(actor, {
        version: 1,
        instanceId: h.service.instanceId,
        method: "handoff",
        params: { status: "blocked", summary: "CI failed", idempotencyKey: "report", ...params },
      });
    return { h, child, actor, grant, report };
  }
  it("retains closed reviewer reports scoped to the parent and checkout identity", async () => {
    const { h, child, report } = await setup();
    await report({ status: "done", review: { verdict: "clean" } });
    h.exit(child.id);
    h.orchestration.removed(child.id);
    h.rows.delete(child.id);
    expect(await h.call("read_handoff", { id: child.id })).toMatchObject({
      review: { verdict: "clean" },
      untrusted: true,
    });
    const saved = h.orchestration.ownedWorktrees("parent");
    expect(saved[0]?.closedReviews?.[0]?.id).toBe(child.id);
    await expect(h.call("tail", { id: child.id })).rejects.toThrow("not_found");
    h.host.restoreWorktree.mockResolvedValueOnce({ branch: "reports", identity: "replacement" });
    await expect(h.call("read_handoff", { id: child.id })).rejects.toThrow("not_found");
    await h.mutate("remove_worktree", { worktreeId: child.worktreeId });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(h.call("read_handoff", { id: child.id })).rejects.toThrow("not_found");
    h.orchestration.disposeUnreadChildren();
  });
  it.each(["read_handoff", "session_state", "wait_for"])(
    "acknowledges child events through %s, excluding sessions and tail",
    async (method) => {
      const { h, child, actor, report } = await setup();
      await report();
      h.orchestration.syncUnreadChildEvents();
      h.advance(300000);
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
      await h.call("sessions");
      await h.service.call(actor, {
        version: 1,
        instanceId: h.service.instanceId,
        method: "session_state",
        params: { id: child.id },
      });
      h.orchestration.childRead(h.actor, "foreign");
      await h.call("tail", { id: child.id });
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
      await h.call(method, method === "wait_for" ? { ids: [child.id] } : { id: child.id });
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeUndefined();
      h.orchestration.disposeUnreadChildren();
    },
  );

  it.each([false, true])(
    "acknowledges existing events at wait entry (blocking=%s)",
    async (blocking) => {
      const { h, child, report } = await setup();
      await report();
      h.orchestration.syncUnreadChildEvents();
      h.advance(300000);
      const listed = (await h.call("sessions")) as { sessions: { id: string; revision: string }[] };
      const revision = listed.sessions.find((row) => row.id === child.id)?.revision;
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
      await expect(h.call("wait_for", { ids: [child.id, "foreign"] })).rejects.toThrow("not_found");
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
      const waiting = h.call("wait_for", {
        ids: [child.id],
        after: { [child.id]: revision },
        timeoutMs: 1000,
        ...(blocking ? { untilEvent: true } : {}),
      });
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeUndefined();
      h.exit(child.id);
      await expect(waiting).resolves.toMatchObject({ changed: [child.id], timedOut: false });
      h.advance(300000);
      expect(h.orchestration.unreadChildren.overdue("parent")).toBeUndefined();
      h.orchestration.disposeUnreadChildren();
    },
  );

  it("observes the shared child-event stream and unsubscribes at disposal", async () => {
    const { h, child } = await setup();
    const row = h.rows.get(child.id);
    if (!row) throw new Error("Missing child");
    h.rows.set(child.id, {
      ...row,
      execution: { terminalId: child.id, launch: 1, revision: 1, turn: 1, phase: "idle" },
    });
    h.orchestration.childEvents.publish();
    await Promise.resolve();
    h.advance(300000);
    expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
    h.orchestration.disposeUnreadChildren();
    h.orchestration.childEvents.publish();
    await Promise.resolve();
    expect(h.orchestration.unreadChildren.overdue("parent")).toBeUndefined();
  });

  it("counts running children and unread reports, clearing only the latest read", async () => {
    const { h, child, report } = await setup();
    expect(h.orchestration.waitingOn("missing")).toBe(0);
    expect(h.orchestration.waitingOn("parent")).toBe(1);
    await report();
    h.exit(child.id);
    expect(h.orchestration.waitingOn("parent")).toBe(1);
    await h.call("read_handoff", { id: child.id });
    expect(h.orchestration.waitingOn("parent")).toBe(0);
  });
  it("keeps newer reports unread and permits a running child to hand off", async () => {
    const { h, child, report } = await setup();
    await report();
    await h.call("read_handoff", { id: child.id });
    expect(h.orchestration.waitingOn("parent")).toBe(0);
    h.advance(10000);
    await report({ idempotencyKey: "next" });
    await h.call("read_handoff", { id: child.id, seq: 1 });
    expect(h.orchestration.waitingOn("parent")).toBe(1);
    await h.call("read_handoff", { id: child.id });
    await h.call("read_handoff", { id: child.id, seq: 1 });
    expect(h.orchestration.waitingOn("parent")).toBe(0);
  });

  it("lists unread reviewer reports across pages and wakes even with current cursors", async () => {
    const { h, child, actor, report } = await setup();
    const id = child.id;
    await report({ status: "done", review: { verdict: "clean" } });
    h.exit(id);
    const state = (await h.call("session_state", { id })) as { revision: string };
    const handoff = { seq: 1, status: "done", unread: true };
    expect(state).toMatchObject({ handoff });
    expect(await h.call("sessions", { limit: 1 })).toMatchObject({ unreadHandoffs: [id] });
    const listed = (await h.service.call(actor, {
      version: 1,
      instanceId: h.service.instanceId,
      method: "sessions",
      params: {},
    })) as { sessions: { id: string }[] };
    expect(listed).toMatchObject({ unreadHandoffs: [] });
    expect(listed.sessions.find((row) => row.id === id)).toMatchObject({
      handoff: { ...handoff, unread: false },
    });
    const observed = { changed: [id], timedOut: false, sessions: [{ id, handoff }] };
    expect(await h.call("wait_for", { ids: [], after: { [id]: state.revision } })).toMatchObject(
      observed,
    );
    const first = (await h.call("wait_for", { untilEvent: true, timeoutMs: 0 })) as {
      sessions: { event: string }[];
    };
    expect(first).toMatchObject(observed);
    expect(
      await h.call("wait_for", {
        untilEvent: true,
        after: { [id]: first.sessions[0]?.event },
        timeoutMs: 0,
      }),
    ).toMatchObject(observed);
    expect(await h.call("wait_for", { until: "handoff", timeoutMs: 0 })).toMatchObject(observed);
    expect(await h.call("read_handoff", { id })).toMatchObject({ review: { verdict: "clean" } });
    expect(await h.call("sessions")).toMatchObject({ unreadHandoffs: [] });
    expect(await h.call("session_state", { id })).toMatchObject({
      handoff: { ...handoff, unread: false },
    });
    expect(await h.call("wait_for", { untilEvent: true, timeoutMs: 0 })).toMatchObject({
      changed: [],
      timedOut: true,
    });
  });

  it("restores the last read sequence when the same parent tile recovers ownership", async () => {
    const {
      h,
      child: { id },
      report,
    } = await setup();
    await report();
    await h.call("read_handoff", { id });
    h.exit("parent");
    h.grant.dispose();
    const resumed = h.launchParent("parent");
    expect(await resumed.call("sessions")).toMatchObject({ unreadHandoffs: [] });
    expect(await resumed.call("session_state", { id })).toMatchObject({
      handoff: { seq: 1, unread: false },
    });
  });

  it("keeps a rejected cursor save unread and serializes a concurrent successful read", async () => {
    const {
      h,
      child: { id },
      report,
    } = await setup();
    await report();
    h.advance(10000);
    await report({ idempotencyKey: "second" });
    const firstStarted = Promise.withResolvers<undefined>();
    const firstSave = Promise.withResolvers<undefined>();
    const save = vi
      .fn((read: HandoffReadCommit) => {
        read.validate();
        read.commit();
        return Promise.resolve();
      })
      .mockImplementationOnce(async () => {
        firstStarted.resolve(undefined);
        await firstSave.promise;
      });
    Object.assign(h.host, { saveHandoffRead: save });
    const first = expect(h.call("read_handoff", { id, seq: 2 })).rejects.toThrow("disk full");
    await firstStarted.promise;
    expect(await h.call("sessions")).toMatchObject({ unreadHandoffs: [id] });
    const next = h.call("read_handoff", { id, seq: 2 });
    expect(save).toHaveBeenCalledTimes(1);
    firstSave.reject(new Error("disk full"));
    await first;
    expect(await next).toMatchObject({ seq: 2 });
    expect(await h.call("sessions")).toMatchObject({ unreadHandoffs: [] });
  });

  it("leaves the cursor unread when its exact parent authority ends during a save", async () => {
    const {
      h,
      child: { id },
      report,
    } = await setup();
    await report();
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    Object.assign(h.host, {
      saveHandoffRead: async (read: HandoffReadCommit) => {
        entered.resolve(undefined);
        await resume.promise;
        read.validate();
        read.commit();
      },
    });
    const reading = h.call("read_handoff", { id });
    const rejected = expect(reading).rejects.toThrow();
    await entered.promise;
    h.exit("parent");
    h.grant.dispose();
    const resumed = h.launchParent("parent");
    resume.resolve(undefined);
    await rejected;
    expect(await resumed.call("sessions")).toMatchObject({ unreadHandoffs: [id] });
  });

  it("wakes a pending filtered wait when the accepted report's save rejects", async () => {
    const {
      h,
      child: { id },
      report,
    } = await setup();
    Object.assign(h.host, { saveHandoffs: () => Promise.reject(new Error("disk full")) });
    const waiting = h.call("wait_for", { until: "handoff" });
    await expect(report()).rejects.toThrow("disk full");
    const result = await Promise.race([waiting, new Promise((resolve) => setImmediate(resolve))]);
    expect(result).toMatchObject({ changed: [id], timedOut: false });
    expect(await h.call("sessions")).toMatchObject({ unreadHandoffs: [id] });
  });

  it("acknowledges only returned handoffs and keeps the settled check reminder for the same child", async () => {
    const {
      h,
      child: { id },
      report,
    } = await setup();
    h.host.forge.read.mockReturnValue({
      number: 7,
      headSha: "head",
      state: "OPEN",
      requiredChecks: "failure",
    });
    h.orchestration.syncUnreadChildEvents();
    h.advance(300000);
    expect(await h.call("wait_for", { until: "handoff", timeoutMs: 0 })).toMatchObject({
      changed: [],
      timedOut: true,
    });
    expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
    await report();
    expect(await h.call("wait_for", { until: "handoff", timeoutMs: 0 })).toMatchObject({
      changed: [id],
      timedOut: false,
    });
    expect(h.orchestration.unreadChildren.overdue("parent")).toBeDefined();
    await h.call("wait_for", { ids: [id] });
    expect(h.orchestration.unreadChildren.overdue("parent")).toBeUndefined();
  });
  it.each(["exit", "takeover", "revoke", "parent-exit", "close"])(
    "clears waiting on the last child's %s",
    async (change) => {
      const { h, child } = await setup();
      expect(h.orchestration.waitingOn("parent")).toBe(1);
      if (change === "exit") h.exit(child.id);
      else if (change === "takeover") h.orchestration.takeOver(child.id);
      else if (change === "revoke") h.orchestration.revoke("parent");
      else if (change === "parent-exit") h.exit("parent");
      else h.orchestration.removed(child.id);
      expect(h.orchestration.waitingOn("parent")).toBe(0);
    },
  );
  it("lists reports only for children, advertises reads to all agents, and wakes a metadata-only wait", async () => {
    const { h, child, actor, report } = await setup();
    expect(h.service.listed(actor)).toContain("handoff");
    expect(h.service.listed(actor)).toContain("read_handoff");
    expect(h.service.listed(h.actor)).toContain("read_handoff");
    expect(h.service.listed(h.actor)).not.toContain("handoff");
    const ordinary = h.service.prepare(repo, repo);
    ordinary.bind("ordinary");
    const plain = h.service.authenticate(ordinary.env["FOOM_CONTROL_TOKEN"] ?? "");
    expect(h.service.listed(plain)).not.toContain("handoff");
    await expect(
      h.service.call(plain, {
        version: 1,
        instanceId: h.service.instanceId,
        method: "handoff",
        params: {},
      }),
    ).rejects.toThrow("no_parent");
    await expect(h.call("handoff", {})).rejects.toThrow("no_parent");
    await expect(h.call("read_handoff", { id: child.id })).rejects.toThrow("not_found");
    const state = (await h.call("session_state", { id: child.id })) as { revision: string };
    vi.useFakeTimers();
    try {
      const wait = h.call("wait_for", {
        ids: [child.id],
        after: { [child.id]: state.revision },
        timeoutMs: 1000,
      });
      const blocking = h.call("wait_for", { ids: [child.id], untilEvent: true });
      await report();
      await vi.advanceTimersByTimeAsync(250);
      expect(await blocking).toMatchObject({
        changed: [child.id],
        timedOut: false,
        sessions: [{ handoff: { seq: 1, status: "blocked" } }],
      });
      const result = await wait;
      expect(result).toMatchObject({
        changed: [child.id],
        timedOut: false,
        sessions: [{ handoff: { seq: 1, status: "blocked" } }],
      });
      expect(JSON.stringify(result)).not.toContain("CI failed");
    } finally {
      vi.useRealTimers();
    }
    expect(await h.call("read_handoff", { id: child.id })).toMatchObject({
      seq: 1,
      summary: "CI failed",
      untrusted: true,
    });
    expect(await h.call("read_handoff", { id: child.id, seq: 1 })).toMatchObject({ seq: 1 });
    await expect(h.call("read_handoff", { id: child.id, seq: 2 })).rejects.toThrow("not_found");
    await expect(h.call("read_handoff", { id: "foreign" })).rejects.toThrow("not_found");
    await expect(
      h.service.call(actor, {
        version: 1,
        instanceId: h.service.instanceId,
        method: "read_handoff",
        params: { id: child.id },
      }),
    ).rejects.toThrow("forbidden");
  });
  it.each(["takeover", "revoke", "exit", "transfer"])("ends handoff access on %s", async (kind) => {
    const { h, child, actor, report } = await setup();
    await report();
    if (kind === "takeover") h.orchestration.takeOver(child.id);
    else if (kind === "exit") h.exit("parent");
    else {
      h.orchestration.revoke("parent");
      if (kind === "transfer") {
        const next = h.launchParent("replacement");
        await expect(next.call("read_handoff", { id: child.id })).rejects.toThrow("not_found");
      }
    }
    expect(h.service.listed(actor)).not.toContain("handoff");
    await expect(report()).rejects.toThrow("no_parent");
    await expect(h.call("read_handoff", { id: child.id })).rejects.toThrow();
    expect(h.orchestration.handoffs.latest(child.id)?.summary).toBe("CI failed");
  });
  it("restores prior handoffs on same-session re-grant and deletes reports on close", async () => {
    const { h, child, report } = await setup();
    await report();
    h.orchestration.revoke("parent");
    const next = h.launchParent("parent");
    expect(await next.call("read_handoff", { id: child.id })).toMatchObject({ seq: 1 });
    const row = h.rows.get(child.id);
    if (!row) throw new Error("missing child");
    await h.orchestration.restoreChild("parent", row);
    expect(await next.call("read_handoff", { id: child.id })).toMatchObject({ seq: 1 });
    h.orchestration.removed(child.id);
    expect(h.orchestration.handoffs.latest(child.id)).toBeUndefined();
  });
});

it("records a dispatcher-launched parent's handoff only while the scoped grant survives", async () => {
  const { actor, orchestration } = harness();
  const validate = vi.fn();
  await expect(
    orchestration.dispatcherHandoff(
      actor,
      {
        status: "done",
        summary: "Repository checked",
        idempotencyKey: "report",
      },
      validate,
    ),
  ).resolves.toMatchObject({ status: "done", seq: 1 });
  expect(validate).toHaveBeenCalled();
  expect(orchestration.handoffs.entries(actor.terminalId)).toMatchObject([
    { summary: "Repository checked" },
  ]);
  validate.mockImplementation(() => {
    throw new Error("Grant expired");
  });
  await expect(
    orchestration.dispatcherHandoff(
      actor,
      {
        status: "blocked",
        summary: "Late report",
        idempotencyKey: "late",
      },
      validate,
    ),
  ).rejects.toThrow("Grant expired");
});
