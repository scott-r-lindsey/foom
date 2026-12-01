import type { ReviewSnapshot } from "../../../../src/main/control/review-loops.d";
import { remoteOrchestratorControl } from "../../../../src/main/control/remote-control";
import { remotePublicResult } from "../../../../src/shared/remote-agent-protocol";
import { ControlError } from "../../../../src/shared/control-validation";
import { describe, expect, it, vi } from "vitest";
import { AUTHOR_REVIEW_BRIEF } from "../../../../src/main/control/review-loops";
import { harness, other, repo } from "./orchestration-helpers";
import type { Handoff } from "../../../../src/shared/handoff";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeTracking } from "../../../../src/main/control/forge-tracking";
import type { ForgeProviderFactory, ForgeWorktree } from "../../../../src/main/control/forge.d";

it("refuses an explicit PR binding when the owned checkout is at a different commit, before spawning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "review-binding-"));
  const h = harness();
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve({ remote: "https://github.com/o/r", head: "b".repeat(40) }),
    () => {},
    () => ({
      resolve: () =>
        Promise.resolve({ branch: "actual-pr-branch", state: "OPEN", sameRepository: true }),
      lookup: () =>
        Promise.resolve({
          number: 7,
          headSha: "a".repeat(40),
          state: "OPEN",
          requiredChecks: "success",
        }),
    }),
  );
  h.host.forge.track.mockImplementation((tree: ForgeWorktree) => {
    tracker.track(tree);
  });
  h.host.forge.bindPullRequest.mockImplementation((repository, path, number) =>
    tracker.bindPullRequest(repository, path, number),
  );
  try {
    const tree = await h.mutate("create_worktree", { branch: "unrelated-scratch-branch" });
    await expect(
      h.mutate("launch", {
        worktreeId: tree.resultId,
        agent: "claude",
        pullRequest: 7,
        review: {},
      }),
    ).rejects.toThrow("pr_binding_unresolved");
    expect(h.host.launch).not.toHaveBeenCalled();
    expect(h.orchestration.ownedWorktrees("parent")[0]?.state).toBe("unused");
  } finally {
    h.orchestration.disposeUnreadChildren();
    await tracker.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("refuses a one-shot reviewer when HEAD changes after snapshot but before the spawn callback", async () => {
  const original = { head: "a".repeat(40), digest: "original" };
  let checkout = original;
  const snapshot = vi.fn(() => Promise.resolve({ ...checkout }));
  const h = harness({ reviewSnapshot: snapshot });
  h.host.forge.read.mockReturnValue({
    number: 7,
    headSha: original.head,
    state: "OPEN",
    requiredChecks: "success",
  });
  let spawnedAt: string | undefined;
  h.host.launch.mockImplementationOnce(
    async (_parent, _repo, _tree, _identity, _agent, _prompt, step) => {
      checkout = { head: "b".repeat(40), digest: "changed" };
      await step?.validateSnapshot?.();
      step?.validate();
      spawnedAt = checkout.head;
      return "unexpected-reviewer";
    },
  );
  try {
    await expect(h.mutate("review", { pullRequest: 7 })).rejects.toThrow("pr_binding_unresolved");
    expect(spawnedAt).toBeUndefined();
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(h.host.launch.mock.calls[0]?.[6]?.snapshot).toEqual(original);
  } finally {
    h.orchestration.disposeUnreadChildren();
  }
});

function fixture() {
  const snapshot = vi.fn<() => Promise<ReviewSnapshot>>(() =>
    Promise.resolve({ head: "head", digest: "initial" }),
  );
  const h = harness({ reviewSnapshot: snapshot });
  h.host.forge.read.mockReturnValue({
    number: 7,
    headSha: "head",
    state: "OPEN",
    requiredChecks: "success",
  });
  const sync = async () => {
    h.orchestration.childEvents.publish();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const launch = async () => {
    const tree = await h.mutate("create_worktree", { branch: "feature" });
    const launched = await h.mutate("launch", {
      worktreeId: tree.resultId,
      agent: "claude",
      prompt: "Build the feature",
      review: {},
    });
    return launched.resultId ?? "";
  };
  const report = (id: string, review?: Handoff["review"], status: Handoff["status"] = "done") => {
    h.orchestration.handoffs.restore(id, [
      ...h.orchestration.handoffs.entries(id),
      {
        seq: (h.orchestration.handoffs.latest(id)?.seq ?? 0) + 1,
        status,
        summary: "Result",
        links: [],
        timestamp: new Date(0).toISOString(),
        ...(review ? { review } : {}),
      },
    ]);
  };
  return { ...h, snapshot, sync, launch, report };
}

describe("orchestration review authority and reservations", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "advances an authenticated done handoff without further author activity (blocked: %s, natural exit: %s)",
    async (blocked, naturalExit) => {
      const h = fixture();
      try {
        const id = await h.launch();
        const row = h.rows.get(id);
        if (!row) throw new Error("missing author");
        const grant = h.service.prepare(repo, row.worktree, "agent", "parent");
        grant.bind(id);
        const actor = h.service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
        const report = (status: "blocked" | "done") =>
          h.service.call(actor, {
            version: 1,
            instanceId: h.service.instanceId,
            method: "handoff",
            params: { status, summary: "Result", idempotencyKey: status },
          });
        const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
        if (blocked) {
          await report("blocked");
          await settle();
          expect(h.orchestration.reviews.view(id)).toMatchObject({
            phase: "waiting-on-parent",
            round: 0,
          });
          await h.mutate("prompt", { id, text: "Proceed" });
          h.advance(10_000);
        }
        row.state = {
          id,
          verdictId: null,
          state: "done",
          reason: "Turn finished",
          signal: "hook:stop",
          confidence: 1,
          timestamp: 1,
        };
        let release: (() => void) | undefined;
        if (naturalExit)
          h.snapshot.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                release = () => {
                  resolve({ head: "head", digest: "initial" });
                };
              }),
          );
        await report("done");
        // The accepted handoff must wake automation itself, without a manual sync
        // or any later output, hook, PR update, or prompt from the author.
        await settle();
        if (naturalExit) {
          h.exit(id);
          release?.();
          await settle();
        }
        if (!naturalExit) {
          expect(h.host.stop).toHaveBeenCalledExactlyOnceWith(id);
          expect(h.host.launch).toHaveBeenCalledTimes(1);
          await settle();
          expect(h.host.stop).toHaveBeenCalledTimes(1);
          h.exit(id);
          await settle();
        } else expect(h.host.stop).not.toHaveBeenCalled();
        expect(h.orchestration.reviews.view(id)).toMatchObject({ phase: "reviewing", round: 1 });
        expect(h.host.launch).toHaveBeenCalledTimes(2);
      } finally {
        h.orchestration.disposeUnreadChildren();
      }
    },
  );
  it("launches ordinary owned reviewers and resumes the same author without using the PTY input capability", async () => {
    const h = fixture();
    const id = await h.launch();
    const row = h.rows.get(id);
    if (!row) throw new Error("missing author");
    row.conversationId = "author-conversation";
    h.report(id);
    await h.sync();
    expect(h.host.stop).toHaveBeenLastCalledWith(id);
    expect(h.host.launch).toHaveBeenCalledTimes(1);
    h.exit(id);
    await h.sync();
    expect(h.orchestration.reviews.view(id)).toMatchObject({ phase: "reviewing" });
    expect(h.host.place).toHaveBeenLastCalledWith("child-2", "parent");
    expect(h.orchestration.view("child-2")).toEqual({
      role: "child",
      parentId: "parent",
      takenOver: false,
    });
    expect(h.host.launch.mock.calls.at(-1)?.slice(0, 5)).toEqual([
      "parent",
      repo,
      row.worktree,
      "id-feature",
      "claude",
    ]);
    expect(h.host.launch.mock.calls.at(-1)?.[5]).toContain("Review PR #7");
    expect(typeof h.host.launch.mock.calls.at(-1)?.[6]?.validate).toBe("function");
    h.report("child-2", {
      verdict: "findings",
      findings: [{ file: "a.ts", line: 1, summary: "Wrong result", scenario: "Input zero" }],
    });
    await h.sync();
    expect(h.host.stop).toHaveBeenLastCalledWith("child-2");
    expect(h.host.launch).toHaveBeenCalledTimes(2);
    h.exit("child-2");
    await h.sync();
    expect(h.orchestration.reviews.view(id)).toMatchObject({ phase: "fixing" });
    expect(h.host.launch).toHaveBeenLastCalledWith(
      "parent",
      repo,
      row.worktree,
      "id-feature",
      "claude",
      expect.stringContaining("Quoted review notes"),
      expect.objectContaining({ resume: { id, conversationId: "author-conversation" } }),
    );
    expect(h.host.reply).not.toHaveBeenCalled();
    h.report(id);
    h.exit(id);
    await h.sync();
    h.report("child-3", { verdict: "clean" });
    h.exit("child-3");
    await h.sync();
    expect(h.orchestration.reviews.view(id)).toMatchObject({ phase: "clean" });
    expect(h.orchestration.reviewUnreadAt("parent")).toBeDefined();
    h.orchestration.readReviews("parent");
    expect(h.orchestration.reviewUnreadAt("parent")).toBeUndefined();
    expect(h.orchestration.reviewUnreadAt("unknown")).toBeUndefined();
    expect(await h.call("session_state", { id })).toMatchObject({ review: { phase: "clean" } });
    expect(await h.call("sessions")).toMatchObject({
      sessions: [
        {},
        { review: { phase: "clean" } },
        { review: { phase: "clean" } },
        { review: { phase: "clean" } },
      ],
    });
    expect(await h.call("wait_for", { ids: [id], timeoutMs: 0 })).toMatchObject({
      sessions: [{ review: { phase: "clean" } }],
    });
    expect(await h.call("read_handoff", { id: "child-2" })).toMatchObject({
      review: { verdict: "findings" },
      untrusted: true,
    });
    h.orchestration.disposeUnreadChildren();
  });
  it("waits when the configured limit is lowered, counts the reviewer and wakes when capacity is freed", async () => {
    const h = fixture();
    const id = await h.launch();
    const other = await h.child("other");
    h.setLimit(1);
    h.report(id);
    h.exit(id);
    await h.sync();
    expect(h.orchestration.reviews.view(id)).toMatchObject({ phase: "reviewing", waiting: true });
    expect(h.host.launch).toHaveBeenCalledTimes(2);
    h.exit(other.id);
    await h.sync();
    expect(h.host.launch).toHaveBeenCalledTimes(3);
    const tree = await h.mutate("create_worktree", { branch: "no-room" });
    await expect(
      h.mutate("launch", { worktreeId: tree.resultId, agent: "claude" }),
    ).rejects.toThrow("capacity");
    h.orchestration.disposeUnreadChildren();
  });
  it.each(["stop", "takeover", "revoke", "remove", "relaunch"])(
    "cancels automation on %s",
    async (event) => {
      const h = fixture();
      const id = await h.launch();
      h.report(id, undefined, "blocked");
      await h.sync();
      expect(h.orchestration.reviews.view(id)?.phase).toBe("waiting-on-parent");
      if (event === "stop") await h.mutate("stop", { id });
      if (event === "takeover") h.orchestration.takeOver(id);
      if (event === "revoke") h.orchestration.revoke("parent");
      if (event === "remove") h.orchestration.removed(id);
      if (event === "relaunch") h.orchestration.relaunched(id);
      h.report(id);
      h.exit(id);
      await h.sync();
      expect(h.host.launch).toHaveBeenCalledTimes(1);
      if (event === "remove") expect(h.orchestration.reviews.view(id)).toBeUndefined();
      else expect(h.orchestration.reviews.view(id)).toMatchObject({ reason: "stopped" });
      h.orchestration.disposeUnreadChildren();
    },
  );
  it("rechecks cancellation after durable intent and before spawning, refusing stale automation", async () => {
    const h = fixture();
    const id = await h.launch();
    h.persist.mockImplementationOnce(() => {
      h.orchestration.takeOver(id);
      return Promise.resolve();
    });
    h.report(id);
    h.exit(id);
    await h.sync();
    expect(h.host.launch).toHaveBeenCalledTimes(1);
    expect(h.orchestration.reviews.view(id)).toMatchObject({ reason: "stopped" });
    h.orchestration.disposeUnreadChildren();
  });
  it("keeps review opt-in and rejects unsupported reviewers before launching", async () => {
    const h = fixture();
    const normal = await h.child("normal");
    expect(h.orchestration.reviews.view(normal.id)).toBeUndefined();
    const tree = await h.mutate("create_worktree", { branch: "bad" });
    await expect(
      h.mutate("launch", {
        worktreeId: tree.resultId,
        agent: "claude",
        review: { agent: "unknown" },
      }),
    ).rejects.toThrow("invalid_request");
    h.orchestration.stopReviews("parent");
    h.orchestration.stopReviews("unknown");
    h.orchestration.disposeUnreadChildren();
  });
});

it("rechecks the live grant at the final spawn boundary even if ownership metadata remains", async () => {
  const h = fixture();
  const id = await h.launch();
  let spawned = false;
  h.host.launch.mockImplementationOnce((...args) => {
    // Stand in for asynchronous provider preparation, after the durable intent.
    h.grant.dispose();
    args[6]?.validate();
    spawned = true;
    return Promise.resolve("unexpected");
  });
  h.report(id);
  h.exit(id);
  await h.sync();
  expect(spawned).toBe(false);
  expect(h.orchestration.reviews.view(id)).toMatchObject({ reason: "launch failed" });
  h.orchestration.disposeUnreadChildren();
});

it("refuses a reviewer if known checks turn red during provider preparation", async () => {
  const h = fixture();
  const id = await h.launch();
  let spawned = false;
  h.host.launch.mockImplementationOnce((...args) => {
    h.host.forge.read.mockReturnValue({
      number: 7,
      headSha: "head",
      state: "OPEN",
      requiredChecks: "failure",
    });
    args[6]?.validate();
    spawned = true;
    return Promise.resolve("unexpected");
  });
  h.report(id);
  h.exit(id);
  await h.sync();
  expect(spawned).toBe(false);
  expect(h.orchestration.reviews.view(id)).toMatchObject({ reason: "checks not green" });
  h.orchestration.disposeUnreadChildren();
});

it("reserves the review brief before accepting a UTF-8 task prompt at the launch boundary", async () => {
  const h = fixture();
  const tree = await h.mutate("create_worktree", { branch: "boundary" });
  const bytes = 16384 - Buffer.byteLength(`${AUTHOR_REVIEW_BRIEF}\n\n`);
  const prompt = "é".repeat(Math.floor(bytes / 2)) + "a".repeat(bytes % 2);
  for (const oversized of [prompt + "a", "a".repeat(16384)]) {
    await expect(
      h.mutate("launch", {
        worktreeId: tree.resultId,
        agent: "claude",
        prompt: oversized,
        review: {},
      }),
    ).rejects.toThrow("invalid_request");
  }
  expect(h.host.launch).not.toHaveBeenCalled();
  const launched = await h.mutate("launch", {
    worktreeId: tree.resultId,
    agent: "claude",
    prompt,
    review: {},
  });
  expect(launched.status).toBe("succeeded");
  expect(Buffer.byteLength(h.host.launch.mock.calls[0]?.[5] ?? "")).toBe(16384);
  const normal = await h.mutate("create_worktree", { branch: "normal-boundary" });
  expect(
    (
      await h.mutate("launch", {
        worktreeId: normal.resultId,
        agent: "claude",
        prompt: "a".repeat(16384),
      })
    ).status,
  ).toBe("succeeded");
  h.orchestration.disposeUnreadChildren();
});

it("resumes blocked authors only after a successful owning-parent prompt, never keys or human input", async () => {
  const h = fixture();
  const id = await h.launch();
  h.report(id, undefined, "blocked");
  await h.sync();
  const foreign = h.launchParent("foreign-parent", other);
  await expect(foreign.mutate("prompt", { id, text: "Foreign answer" })).rejects.toThrow(
    "not_found",
  );
  // Workspace/human input invalidations carry no parent-prompt capability.
  await h.sync();
  expect(h.orchestration.reviews.view(id)?.phase).toBe("waiting-on-parent");
  await h.mutate("send_keys", { id, keys: ["enter"] });
  await h.sync();
  expect(h.orchestration.reviews.view(id)?.phase).toBe("waiting-on-parent");
  h.host.reply.mockRejectedValueOnce(new Error("delivery failed"));
  await h.mutate("prompt", { id, text: "Answer" });
  await h.sync();
  expect(h.orchestration.reviews.view(id)?.phase).toBe("waiting-on-parent");
  await h.mutate("prompt", { id, text: "Proceed" });
  expect(h.orchestration.reviews.view(id)?.phase).toBe("building");
  h.report(id);
  h.exit(id);
  await h.sync();
  expect(h.orchestration.reviews.view(id)).toMatchObject({ phase: "reviewing", round: 1 });
  expect(h.host.reply).toHaveBeenCalledTimes(3);
  h.orchestration.disposeUnreadChildren();
});

it.each(["takeover", "revoke", "grant", "exit"])(
  "rechecks ownership after %s during prompt delivery",
  async (event) => {
    const h = fixture();
    const id = await h.launch();
    h.report(id, undefined, "blocked");
    await h.sync();
    h.host.reply.mockImplementationOnce(() => {
      if (event === "takeover") h.orchestration.takeOver(id);
      if (event === "revoke") h.orchestration.revoke("parent");
      if (event === "grant") h.grant.dispose();
      if (event === "exit") {
        h.report(id);
        h.exit(id);
      }
      return Promise.resolve();
    });
    const delivery = h.mutate("prompt", { id, text: "Proceed" });
    if (event === "grant") await expect(delivery).rejects.toThrow("unauthorized");
    else await delivery;
    await h.sync();
    if (event === "exit") expect(h.orchestration.reviews.view(id)?.phase).toBe("reviewing");
    else expect(h.orchestration.reviews.view(id)?.phase).not.toBe("building");
    h.orchestration.disposeUnreadChildren();
  },
);

it("rechecks the live grant before stopping a participant after its asynchronous snapshot", async () => {
  const h = fixture();
  const id = await h.launch();
  h.snapshot.mockImplementationOnce(() => {
    h.grant.dispose();
    return Promise.resolve({ head: "head", digest: "initial" });
  });
  h.report(id);
  await h.sync();
  expect(h.host.stop).not.toHaveBeenCalled();
  expect(h.orchestration.reviews.view(id)).toMatchObject({
    phase: "escalated",
    reason: "launch failed",
  });
  h.orchestration.disposeUnreadChildren();
});

it("cancels a completion stop when takeover races durable intent, and audits host stop failures", async () => {
  const h = fixture();
  const id = await h.launch();
  h.persist.mockImplementationOnce(() => {
    h.orchestration.takeOver(id);
    return Promise.resolve();
  });
  h.report(id);
  await h.sync();
  expect(h.host.stop).not.toHaveBeenCalled();
  expect(h.orchestration.reviews.view(id)?.reason).toBe("stopped");
  h.orchestration.disposeUnreadChildren();
  const f = fixture();
  const author = await f.launch();
  f.host.stop.mockRejectedValueOnce(new Error("host unavailable"));
  f.report(author);
  await f.sync();
  expect(f.orchestration.reviews.view(author)?.reason).toBe("launch failed");
  expect(f.persist.mock.calls.at(-1)?.[0].operation).toMatchObject({
    action: "stop",
    status: "indeterminate",
    targetId: author,
  });
  f.orchestration.disposeUnreadChildren();
});

it.each(["snapshot", "intent"])(
  "keeps a newly blocked author alive when done is superseded during %s",
  async (boundary) => {
    const h = fixture();
    const id = await h.launch();
    const replace = () => {
      h.report(id, undefined, "blocked");
    };
    if (boundary === "snapshot")
      h.snapshot.mockImplementationOnce(() => {
        replace();
        return Promise.resolve({ head: "head", digest: "initial" });
      });
    else
      h.persist.mockImplementationOnce(() => {
        replace();
        return Promise.resolve();
      });
    h.report(id);
    await h.sync();
    expect(h.host.stop).not.toHaveBeenCalled();
    expect(h.orchestration.reviews.view(id)?.phase).toBe("waiting-on-parent");
    expect(h.rows.get(id)?.exited).not.toBe(true);
    await h.mutate("prompt", { id, text: "Proceed" });
    expect(h.orchestration.reviews.view(id)?.phase).toBe("building");
    h.orchestration.disposeUnreadChildren();
  },
);

it.each(["checks", "head"])(
  "does not signal when completion %s change during durable stop intent",
  async (change) => {
    const h = fixture();
    const id = await h.launch();
    h.persist.mockImplementationOnce(() => {
      if (change === "checks")
        h.host.forge.read.mockReturnValue({
          number: 7,
          headSha: "head",
          state: "OPEN",
          requiredChecks: "failure",
        });
      else h.snapshot.mockResolvedValue({ head: "new-head", digest: "new-digest" });
      return Promise.resolve();
    });
    h.report(id);
    await h.sync();
    expect(h.host.stop).not.toHaveBeenCalled();
    expect(h.orchestration.reviews.view(id)?.reason).toBe("checks not green");
    h.orchestration.disposeUnreadChildren();
  },
);

it.each([
  ["author", "snapshot"],
  ["reviewer", "snapshot"],
  ["author", "intent"],
  ["reviewer", "intent"],
  ["author", "mutated"],
  ["reviewer", "mutated"],
] as const)(
  "preserves a natural nonzero %s exit during %s instead of exempting it",
  async (participant, boundary) => {
    const h = fixture();
    const author = await h.launch();
    let id = author;
    if (participant === "reviewer") {
      h.report(author);
      h.exit(author);
      await h.sync();
      id = "child-2";
    }
    const exit = () => {
      const row = h.rows.get(id);
      if (!row) throw new Error("missing participant");
      if (boundary === "mutated") {
        row.exited = true;
        row.exitCode = 1;
      } else h.rows.set(id, { ...row, exited: true, exitCode: 1 });
      h.orchestration.exited(id);
    };
    if (boundary === "intent")
      h.persist.mockImplementationOnce(() => {
        exit();
        return Promise.resolve();
      });
    else
      h.snapshot.mockImplementationOnce(() => {
        exit();
        return Promise.resolve({ head: "head", digest: "initial" });
      });
    h.report(id, participant === "reviewer" ? { verdict: "clean" } : undefined);
    await h.sync();
    expect(h.host.stop).not.toHaveBeenCalled();
    expect(h.orchestration.reviews.view(author)?.reason).toBe(`${participant} failed`);
    h.orchestration.disposeUnreadChildren();
  },
);

it.each(["author", "reviewer"])(
  "waits without polling when the host observes a natural %s exit before main",
  async (participant) => {
    const h = fixture();
    const author = await h.launch();
    let id = author;
    if (participant === "reviewer") {
      h.report(author);
      h.exit(author);
      await h.sync();
      id = "child-2";
    }
    h.host.stop.mockResolvedValueOnce(false);
    h.report(id, participant === "reviewer" ? { verdict: "clean" } : undefined);
    await h.sync();
    // No self-sustaining retry loop while the host's exit notification is in flight.
    expect(h.host.stop).toHaveBeenCalledTimes(1);
    const row = h.rows.get(id);
    if (!row) throw new Error("missing participant");
    h.rows.set(id, { ...row, exited: true, exitCode: 1 });
    h.orchestration.exited(id);
    await h.sync();
    expect(h.orchestration.reviews.view(author)?.reason).toBe(`${participant} failed`);
    h.orchestration.disposeUnreadChildren();
  },
);

it("continues an owned checkout only after all prior rows are closed, retaining PR and review settings", async () => {
  const h = fixture();
  const tree = await h.mutate("create_worktree", { branch: "continue" });
  const first = await h.mutate("launch", {
    worktreeId: tree.resultId,
    agent: "claude",
    pullRequest: 7,
    review: { rounds: 2 },
  });
  const id = first.resultId ?? "";
  h.exit(id);
  await expect(h.mutate("launch", { worktreeId: tree.resultId, agent: "claude" })).rejects.toThrow(
    "conflict",
  );
  h.orchestration.removed(id);
  h.rows.delete(id);
  const next = await h.mutate("launch", { worktreeId: tree.resultId, agent: "claude" });
  expect(next.status).toBe("succeeded");
  expect(next.resultId).not.toBe(id);
  expect(h.orchestration.reviews.view(next.resultId ?? "")).toMatchObject({
    rounds: 2,
    pullRequest: 7,
    phase: "building",
  });
  expect(h.host.forge.bindPullRequest).toHaveBeenLastCalledWith(
    repo,
    h.rows.get(next.resultId ?? "")?.worktree,
    7,
  );
  const saved = h.orchestration.ownedWorktrees("parent")[0];
  expect(saved).toMatchObject({ pullRequest: 7, review: { rounds: 2 } });
  h.orchestration.disposeUnreadChildren();
});

it("refuses an unresolved explicit binding before spawning and preserves the worktree for retry", async () => {
  const h = fixture();
  const tree = await h.mutate("create_worktree", { branch: "scratch" });
  h.host.forge.bindPullRequest.mockRejectedValueOnce(new ControlError("pr_binding_unresolved"));
  await expect(
    h.mutate("launch", { worktreeId: tree.resultId, agent: "claude", pullRequest: 7, review: {} }),
  ).rejects.toThrow("pr_binding_unresolved");
  expect(h.host.launch).not.toHaveBeenCalled();
  expect(h.orchestration.ownedWorktrees("parent")[0]?.state).toBe("unused");
  const launched = await h.mutate("launch", {
    worktreeId: tree.resultId,
    agent: "claude",
    pullRequest: 7,
    review: {},
  });
  expect(h.orchestration.reviews.view(launched.resultId ?? "")?.pullRequest).toBe(7);
  h.orchestration.disposeUnreadChildren();
});

it("runs one detached scoped review without changing the author's loop and deduplicates the composite operation", async () => {
  const h = fixture();
  const author = await h.launch();
  const before = h.orchestration.reviews.view(author);
  const params = {
    pullRequest: 7,
    since: "a".repeat(40),
    focus: "Check zero",
    idempotencyKey: "one-shot",
  };
  const operation = await h.call("review", params);
  expect(operation).toMatchObject({ status: "succeeded", resultId: "child-2" });
  expect(await h.call("review", params)).toEqual(operation);
  expect(h.host.adoptWorktree).toHaveBeenCalledWith(
    repo,
    7,
    expect.any(Array),
    expect.any(Function),
    true,
    undefined,
  );
  const launch = h.host.launch.mock.calls.at(-1);
  expect(launch?.[5]).toContain("Do not edit files");
  expect(launch?.[5]).toContain("changes since commit " + "a".repeat(40));
  expect(launch?.[5]).toContain('"Check zero"');
  expect(launch?.[5]).toContain("Do not post a PR comment");
  expect(h.orchestration.reviews.view(author)).toEqual(before);
  expect(h.orchestration.reviews.view("child-2")).toBeUndefined();
  h.report("child-2", { verdict: "clean" });
  h.exit("child-2");
  h.orchestration.removed("child-2");
  h.rows.delete("child-2");
  expect(await h.call("read_handoff", { id: "child-2" })).toMatchObject({
    review: { verdict: "clean" },
  });
  h.orchestration.disposeUnreadChildren();
});

it("keeps retained verdict contents within the live owning parent's output authority", async () => {
  const h = fixture();
  const id = await h.launch();
  h.report(id);
  h.exit(id);
  await h.sync();
  const reviewerId = [...h.rows.keys()].find((child) => child !== id && child !== "parent") ?? "";
  h.report(reviewerId, { verdict: "clean" });
  h.exit(reviewerId);
  await h.sync();
  expect(await h.call("session_state", { id })).toHaveProperty("review.lastVerdict", {
    verdict: "clean",
  });
  const listed = await h.call("sessions");
  expect(JSON.stringify(listed)).not.toContain("lastVerdict");
  const grant = h.service.prepare(repo, repo, "agent");
  grant.bind("ordinary");
  const actor = h.service.authenticate(grant.env["FOOM_CONTROL_TOKEN"] ?? "");
  const request = {
    version: 1,
    instanceId: h.service.instanceId,
    method: "session_state",
    params: { id },
  };
  expect(await h.service.call(actor, request)).not.toHaveProperty("review.lastVerdict");
  h.orchestration.takeOver(id);
  expect(await h.call("session_state", { id })).not.toHaveProperty("review.lastVerdict");
  h.orchestration.disposeUnreadChildren();
});

it("rechecks authority after asynchronous PR binding and does not spawn after revocation", async () => {
  const h = fixture();
  const tree = await h.mutate("create_worktree", { branch: "scratch" });
  h.host.forge.bindPullRequest.mockImplementationOnce(() => {
    h.orchestration.revoke("parent");
    return Promise.resolve(undefined);
  });
  await expect(
    h.mutate("launch", { worktreeId: tree.resultId, agent: "claude", pullRequest: 7 }),
  ).rejects.toThrow("forbidden");
  expect(h.host.launch).not.toHaveBeenCalled();
  h.orchestration.disposeUnreadChildren();
});

it("keeps a failed continuation used and refuses a session that appears before spawn", async () => {
  const h = fixture();
  const first = await h.child("continue");
  h.exit(first.id);
  h.orchestration.removed(first.id);
  h.rows.delete(first.id);
  h.host.launch.mockRejectedValueOnce(new Error("spawn failed"));
  expect(await h.mutate("launch", { worktreeId: first.worktreeId, agent: "claude" })).toMatchObject(
    { status: "failed" },
  );
  expect(h.orchestration.ownedWorktrees("parent")[0]?.state).toBe("used");
  h.host.launch.mockImplementationOnce(
    (_parent, _repo, worktree, _identity, _agent, _prompt, step) => {
      const parent = h.rows.get("parent");
      if (!parent) throw new Error("Missing parent");
      h.rows.set("human", { ...parent, id: "human", worktree, exited: true });
      step?.validate();
      return Promise.resolve("unexpected");
    },
  );
  await expect(
    h.mutate("launch", { worktreeId: first.worktreeId, agent: "claude" }),
  ).rejects.toThrow("conflict");
  expect(h.orchestration.ownedWorktrees("parent")[0]?.state).toBe("used");
  h.orchestration.disposeUnreadChildren();
});

it.each([
  { pullRequest: 0 },
  { pullRequest: 1, since: "HEAD" },
  { pullRequest: 1, postFindings: "yes" },
  { pullRequest: 1, focus: "bad\0" },
  { pullRequest: 1, unknown: true },
])("refuses malformed standalone scope before creation: %j", async (params) => {
  const h = fixture();
  await expect(h.mutate("review", params)).rejects.toThrow("invalid_request");
  expect(h.host.adoptWorktree).not.toHaveBeenCalled();
  h.orchestration.disposeUnreadChildren();
});

it.each(["moved-head", "snapshot-unavailable", "late-head", "failed-spawn"])(
  "refuses standalone review with %s without launching stale review",
  async (mode) => {
    const h = fixture();
    if (mode === "moved-head")
      h.snapshot.mockResolvedValue({ head: "different", digest: "initial" });
    if (mode === "snapshot-unavailable") h.snapshot.mockRejectedValue(new Error("unavailable"));
    if (mode === "late-head")
      h.host.launch.mockImplementationOnce(
        (_parent, _repo, _worktree, _identity, _agent, _prompt, step) => {
          h.host.forge.read.mockReturnValue(undefined);
          step?.validate();
          return Promise.resolve("unexpected");
        },
      );
    if (mode === "failed-spawn") h.host.launch.mockRejectedValueOnce(new Error("failed spawn"));
    if (mode === "moved-head" || mode === "late-head")
      await expect(h.mutate("review", { pullRequest: 7 })).rejects.toThrow("pr_binding_unresolved");
    else await expect(h.mutate("review", { pullRequest: 7 })).rejects.toThrow("unavailable");
    if (mode === "moved-head" || mode === "snapshot-unavailable")
      expect(h.host.launch).not.toHaveBeenCalled();
    h.orchestration.disposeUnreadChildren();
  },
);

it.each([null, 0, "7", 1.5])(
  "rejects malformed explicit launch binding %j before spawn",
  async (pullRequest) => {
    const h = fixture();
    const tree = await h.mutate("create_worktree", { branch: "invalid-binding" });
    await expect(
      h.mutate("launch", { worktreeId: tree.resultId, agent: "claude", pullRequest }),
    ).rejects.toThrow("invalid_request");
    expect(h.host.launch).not.toHaveBeenCalled();
    h.orchestration.disposeUnreadChildren();
  },
);

it("standalone review preserves host_busy facts on its outer launch operation", async () => {
  const h = fixture();
  const { LaunchFailure } = await import("../../../../src/shared/launch-failure");
  h.host.launch.mockRejectedValueOnce(new LaunchFailure("host_busy", { measured: false }));
  try {
    await expect(h.mutate("review", { pullRequest: 7 })).resolves.toMatchObject({
      status: "failed",
      reason: "host_busy",
      pressure: { measured: false },
    });
  } finally {
    h.orchestration.disposeUnreadChildren();
  }
});

it.each(["claude", "codex", "agy", "copilot", "opencode", "pi"])(
  "uses the chosen default for launch, review and review loops: %s",
  async (agent) => {
    const h = fixture();
    try {
      h.host.blockAgyDelegation.mockReturnValue(false);
      h.host.defaultAgent.mockReturnValue(agent);
      const tree = await h.mutate("create_worktree", { branch: "default-agent" });
      const launched = await h.mutate("launch", { worktreeId: tree.resultId, review: {} });
      expect(h.host.launch.mock.calls.at(-1)?.[4]).toBe(agent);
      expect(h.orchestration.reviews.view(launched.resultId ?? "")?.agent).toBe(agent);
      await h.mutate("review", { pullRequest: 7 });
      expect(h.host.launch.mock.calls.at(-1)?.[4]).toBe(agent);
    } finally {
      h.orchestration.disposeUnreadChildren();
    }
  },
);

it("refuses unset and unavailable defaults before effects and never substitutes a provider", async () => {
  const h = fixture();
  try {
    h.host.defaultAgent.mockReturnValue(null);
    const tree = await h.mutate("create_worktree", { branch: "no-default" });
    await expect(h.mutate("launch", { worktreeId: tree.resultId })).rejects.toThrow(
      "agent_required",
    );
    await expect(h.mutate("review", { pullRequest: 7 })).rejects.toThrow("agent_required");
    await expect(
      h.mutate("launch", { worktreeId: tree.resultId, agent: "codex", review: {} }),
    ).rejects.toThrow("review_agent_required");
    expect(h.host.adoptWorktree).not.toHaveBeenCalled();
    expect(h.host.launch).not.toHaveBeenCalled();
    h.host.defaultAgent.mockReturnValue("not-installed");
    await expect(h.mutate("launch", { worktreeId: tree.resultId })).rejects.toThrow(
      "invalid_request",
    );
    await expect(h.mutate("review", { pullRequest: 7 })).rejects.toThrow("invalid_request");
    await expect(h.mutate("review", { pullRequest: 7, agent: null })).rejects.toThrow(
      "invalid_request",
    );
    await h.mutate("launch", {
      worktreeId: tree.resultId,
      agent: "codex",
      review: { agent: "codex" },
    });
    expect(h.host.launch.mock.calls.at(-1)?.[4]).toBe("codex");
  } finally {
    h.orchestration.disposeUnreadChildren();
  }
});

it.each(["claude", "codex", "agy", "copilot", "opencode", "pi"])(
  "explicit one-shot %s overrides an unavailable default",
  async (agent) => {
    const h = fixture();
    try {
      h.host.defaultAgent.mockReturnValue("not-installed");
      h.host.blockAgyDelegation.mockReturnValue(false);
      await h.mutate("review", { pullRequest: 7, agent });
      expect(h.host.launch.mock.calls.at(-1)?.[4]).toBe(agent);
    } finally {
      h.orchestration.disposeUnreadChildren();
    }
  },
);

it.each(["idle", "exited"])(
  "reviews an owned %s author in place without creating a checkout or changing its loop",
  async (phase) => {
    const h = fixture();
    const authorId = await h.launch();
    const author = h.rows.get(authorId);
    if (!author) throw new Error("Missing author");
    if (phase === "exited") h.exit(authorId);
    else
      author.state = {
        id: authorId,
        verdictId: null,
        state: "done",
        reason: "Idle",
        signal: "test",
        confidence: 1,
        timestamp: 0,
      };
    h.snapshot.mockResolvedValue({ head: "head", digest: "initial", clean: true });
    await h.sync();
    const before = h.orchestration.reviews.view(authorId);
    const params = { pullRequest: 7, authorId, agent: "codex", idempotencyKey: "in-place" };
    const result = await h.call("review", params);
    expect(result).toMatchObject({ status: "succeeded", resultId: "child-2" });
    expect(await h.call("review", params)).toEqual(result);
    expect(h.host.adoptWorktree).not.toHaveBeenCalled();
    expect(h.host.launch.mock.calls.at(-1)).toMatchObject({
      2: author.worktree,
      4: "codex",
      6: { authorId, snapshot: { clean: true } },
    });
    expect(h.orchestration.reviews.view(authorId)).toEqual(before);
    h.orchestration.disposeUnreadChildren();
  },
);

it.each([
  "working",
  "unknown",
  "taken-over",
  "other-session",
  "dirty",
  "stale-head",
  "missing-snapshot",
  "pending-launch",
  "working-execution",
  "blocked-execution",
  "stale-input",
  "stale-output",
])("refuses in-place review with %s without a separate-checkout fallback", async (fault) => {
  const h = fixture();
  const authorId = await h.launch();
  const row = h.rows.get(authorId);
  if (!row) throw new Error("Missing author");
  row.state = {
    id: authorId,
    verdictId: null,
    state: fault === "working" ? "working" : "quiet_ok",
    reason: "State",
    signal: "test",
    confidence: 1,
    timestamp: 0,
  };
  h.snapshot.mockResolvedValue({
    head: fault === "stale-head" ? "stale" : "head",
    digest: "initial",
    clean: fault !== "dirty",
  });
  if (fault === "stale-input") row.inputRevision = 1;
  if (fault === "stale-output") row.outputRevision = 1;
  if (fault === "working-execution" || fault === "blocked-execution")
    row.execution = {
      terminalId: authorId,
      launch: 1,
      revision: 1,
      turn: 1,
      phase: fault === "working-execution" ? "working" : "blocked",
    };
  if (fault === "taken-over") h.orchestration.takeOver(authorId);
  if (fault === "other-session")
    h.rows.set("shell", { ...row, id: "shell", kind: "shell", agent: "shell" });
  if (fault === "missing-snapshot") h.snapshot.mockRejectedValue(new Error("Unavailable"));
  if (fault === "pending-launch") row.closeState = "closing";
  await expect(
    h.mutate("review", { pullRequest: 7, authorId: fault === "unknown" ? "missing" : authorId }),
  ).rejects.toThrow();
  expect(h.host.adoptWorktree).not.toHaveBeenCalled();
  expect(h.host.launch).toHaveBeenCalledTimes(1);
  h.orchestration.disposeUnreadChildren();
});

it("rechecks author state and blocks parent input across shared-review preparation", async () => {
  const h = fixture();
  const authorId = await h.launch();
  const row = h.rows.get(authorId);
  if (!row) throw new Error("Missing author");
  row.state = {
    id: authorId,
    verdictId: null,
    state: "done",
    reason: "Idle",
    signal: "test",
    confidence: 1,
    timestamp: 0,
  };
  h.snapshot.mockResolvedValue({ head: "head", digest: "initial", clean: true });
  h.snapshot.mockImplementationOnce(async () => {
    await expect(h.mutate("prompt", { id: authorId, text: "resume" })).rejects.toThrow("conflict");
    await expect(h.mutate("send_keys", { id: authorId, keys: ["y"] })).rejects.toThrow("conflict");
    if (row.state) row.state = { ...row.state, state: "working" };
    return { head: "head", digest: "initial", clean: true };
  });
  await expect(h.mutate("review", { pullRequest: 7, authorId })).rejects.toThrow("conflict");
  expect(h.host.reply).not.toHaveBeenCalled();
  h.orchestration.disposeUnreadChildren();
});

it.each(["head", "digest", "missing"])(
  "reports shared-review %s drift and refuses close without cleaning files",
  async (fault) => {
    const h = fixture();
    const authorId = await h.launch();
    h.exit(authorId);
    h.snapshot.mockResolvedValue({ head: "head", digest: "initial", clean: true });
    await h.mutate("review", { pullRequest: 7, authorId });
    if (fault === "missing") h.snapshot.mockRejectedValue(new Error("Unavailable"));
    else
      h.snapshot.mockResolvedValue({
        head: fault === "head" ? "changed" : "head",
        digest: fault === "digest" ? "changed" : "initial",
      });
    await expect(
      h.orchestration.checkSharedReview("child-2", repo, "/tree", {
        identity: "id",
        head: "head",
        digest: "initial",
      }),
    ).rejects.toThrow("review_worktree_changed");
    expect(h.host.remove).not.toHaveBeenCalled();
    expect(h.host.close).not.toHaveBeenCalled();
    h.orchestration.disposeUnreadChildren();
  },
);

it("does not change an author's existing PR binding for shared review", async () => {
  const h = fixture();
  const tree = await h.mutate("create_worktree", { branch: "feature" });
  const author = await h.mutate("launch", { worktreeId: tree.resultId, pullRequest: 7 });
  h.exit(author.resultId ?? "");
  h.snapshot.mockResolvedValue({ head: "head", digest: "initial", clean: true });
  await expect(h.mutate("review", { authorId: author.resultId, pullRequest: 8 })).rejects.toThrow(
    "pr_binding_unresolved",
  );
  expect(h.host.forge.bindPullRequest).toHaveBeenCalledTimes(1);
  h.orchestration.disposeUnreadChildren();
});

describe.each([undefined, "fixture-host"])("Antigravity delegation (host %s)", (host) => {
  it.each([true, false, undefined])(
    "guards both launch selectors (setting %s)",
    async (setting) => {
      const reviewAvailable = vi.fn(() => Promise.resolve(true));
      const h = harness({ worktreeHost: () => host, reviewAvailable });
      h.host.blockAgyDelegation.mockReturnValue(setting);
      try {
        for (const params of [{ agent: "agy" }, { agent: "claude", review: { agent: "agy" } }]) {
          const tree = await h.mutate("create_worktree", { branch: params.agent, host });
          const request = { worktreeId: tree.resultId, host, ...params };
          const result = await h.mutate("launch", request);
          if (setting === false) {
            expect(result.status).toBe("succeeded");
            expect(h.host.launch.mock.calls.at(-1)?.[4]).toBe(params.agent);
          } else {
            expect(result).toMatchObject({
              status: "failed",
              reason: "agent_delegation_disabled",
            });
            expect(result.detail).toContain("Orchestrators may not delegate to agy");
            expect(h.host.launch).not.toHaveBeenCalled();
            expect(reviewAvailable).not.toHaveBeenCalled();
            expect(
              h.orchestration.ownedWorktrees("parent").every((tree) => tree.state === "unused"),
            ).toBe(true);
          }
        }
      } finally {
        h.orchestration.disposeUnreadChildren();
      }
    },
  );
});

it.each([true, false, undefined])(
  "guards one-shot review before checkout adoption (setting %s)",
  async (setting) => {
    const h = fixture();
    h.host.defaultAgent.mockReturnValue("agy");
    h.host.blockAgyDelegation.mockReturnValue(setting);
    try {
      const result = await h.mutate("review", { pullRequest: 7 });
      if (setting === false) {
        expect(result.status).toBe("succeeded");
        expect(h.host.adoptWorktree).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject({ status: "failed", reason: "agent_delegation_disabled" });
        expect(h.host.adoptWorktree).not.toHaveBeenCalled();
        expect(h.host.launch).not.toHaveBeenCalled();
      }
    } finally {
      h.orchestration.disposeUnreadChildren();
    }
  },
);

it("advertises the live policy to remote orchestrators and refuses their launch calls", async () => {
  const h = harness();
  const remote = remoteOrchestratorControl(h.service, () => h.actor);
  const whoami = async () => remotePublicResult(await remote("whoami", { delegationAgents: true }));
  try {
    expect(await remote("whoami", {})).toMatchObject({ type: "identity" });
    expect(await remote("whoami", {})).not.toHaveProperty("delegationAgents");
    expect(await remote("whoami", { delegationAgents: false })).toEqual({
      type: "orchestrator-error",
      error: "invalid_request",
    });
    expect(await whoami()).toMatchObject({
      role: "orchestrator",
      delegationAgents: ["claude", "codex", "copilot", "opencode", "pi"],
    });
    const tree = await h.mutate("create_worktree", { branch: "remote-parent-child" });
    const result = await remote("launch", {
      idempotencyKey: "remote-blocked",
      worktreeId: tree.resultId,
      agent: "agy",
    });
    expect(remotePublicResult(result)).toMatchObject({
      status: "failed",
      reason: "agent_delegation_disabled",
    });
    expect(h.host.launch).not.toHaveBeenCalled();
    h.host.blockAgyDelegation.mockReturnValue(false);
    expect(await whoami()).toMatchObject({
      delegationAgents: ["claude", "codex", "agy", "copilot", "opencode", "pi"],
    });
  } finally {
    h.orchestration.disposeUnreadChildren();
  }
});

it("preserves a refusal when the preference changes before checkout adoption", async () => {
  const h = fixture();
  h.host.blockAgyDelegation.mockReturnValue(false);
  h.host.adoptWorktree.mockImplementationOnce((_repository, _number, _unused, revalidate) => {
    h.host.blockAgyDelegation.mockReturnValue(true);
    revalidate();
    throw new Error("A refused review must not reach checkout creation");
  });
  try {
    expect(await h.mutate("review", { pullRequest: 7, agent: "agy" })).toMatchObject({
      status: "failed",
      reason: "agent_delegation_disabled",
    });
    expect(h.host.launch).not.toHaveBeenCalled();
    expect(h.orchestration.ownedWorktrees("parent")).toEqual([]);
  } finally {
    h.orchestration.disposeUnreadChildren();
  }
});

it.each([false, true])(
  "discards review options and the PR binding when the final policy check refuses a launch (forge invalidated: %s)",
  async (invalidate) => {
    const directory = await mkdtemp(join(tmpdir(), "refused-review-binding-"));
    const h = harness();
    const head = "a".repeat(40);
    const inspect = () => Promise.resolve({ remote: "https://github.com/o/r", head });
    const provider: ForgeProviderFactory = () => ({
      binding: "fixture",
      resolve: () => Promise.resolve({ branch: "pr-branch", state: "OPEN", sameRepository: true }),
      lookup: (branch: string, number?: number) =>
        Promise.resolve(
          branch === "pr-branch" && number === 7
            ? { number, headSha: head, state: "OPEN", requiredChecks: "success" }
            : undefined,
        ),
    });
    const tracker = new ForgeTracking(directory, inspect, () => {}, provider);
    const reopened = new ForgeTracking(directory, inspect, () => {}, provider);
    h.host.forge.track.mockImplementation((tree: ForgeWorktree) => {
      tracker.track(tree);
    });
    h.host.forge.bindPullRequest.mockImplementation((...args) => tracker.bindPullRequest(...args));
    h.host.blockAgyDelegation.mockReturnValue(false);
    h.host.launch.mockImplementationOnce(
      (_parent, repository, path, _identity, _agent, _prompt, step) => {
        expect(tracker.read(repository, path)?.number).toBe(7);
        if (invalidate) tracker.invalidate();
        h.host.blockAgyDelegation.mockReturnValue(true);
        step?.validate();
        throw new Error("A refused launch must not spawn");
      },
    );
    try {
      const tree = await h.mutate("create_worktree", { branch: "feature" });
      const checkout = h.orchestration.ownedWorktrees("parent")[0];
      const result = await h.mutate("launch", {
        worktreeId: tree.resultId,
        agent: "claude",
        pullRequest: 7,
        review: { agent: "agy" },
      });
      expect(result).toMatchObject({ status: "failed", reason: "agent_delegation_disabled" });
      expect(h.orchestration.ownedWorktrees("parent")).toEqual([checkout]);
      expect(checkout && tracker.read(repo, checkout.path)).toBeUndefined();
      const saved = await readFile(join(directory, "forge.json"), "utf8");
      // Read and poll a new tracker without letting the original flush on close.
      await reopened.load();
      await reopened.poll();
      expect(checkout && reopened.read(repo, checkout.path)).toBeUndefined();
      expect(saved).not.toContain('"number":7');
      expect(saved).not.toContain('"binding":');
      expect(
        await h.mutate("launch", { worktreeId: tree.resultId, agent: "claude" }),
      ).toMatchObject({
        status: "succeeded",
      });
      expect(h.host.forge.bindPullRequest).toHaveBeenCalledOnce();
    } finally {
      h.orchestration.disposeUnreadChildren();
      await reopened.close();
      await tracker.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.each(["unchanged", "changed", "unavailable"])(
  "cleans up a refused detached review only when its new checkout is safe to remove (%s)",
  async (checkout) => {
    const h = fixture();
    const path = join(repo, "trees", "detached-review");
    h.host.blockAgyDelegation.mockReturnValue(false);
    h.host.adoptWorktree.mockImplementationOnce((_repository, _number, _unused, revalidate) => {
      revalidate();
      return Promise.resolve({ path, branch: "review", identity: "fresh-review" });
    });
    h.host.launch.mockImplementationOnce(
      (_parent, _repo, _path, _identity, _agent, _prompt, step) => {
        h.host.blockAgyDelegation.mockReturnValue(true);
        step?.validate();
        throw new Error("A refused review must not spawn");
      },
    );
    h.host.remove.mockImplementationOnce((_repository, _path, _identity, confirm, revalidate) => {
      if (checkout === "unavailable") throw new Error("Unable to verify checkout");
      revalidate();
      return confirm("review", checkout === "changed" ? "?? notes" : "", checkout === "unchanged");
    });
    try {
      expect(await h.mutate("review", { pullRequest: 7, agent: "agy" })).toMatchObject({
        status: "failed",
        reason: "agent_delegation_disabled",
        resultId: null,
      });
      expect(h.host.remove).toHaveBeenCalledExactlyOnceWith(
        repo,
        path,
        "fresh-review",
        expect.any(Function),
        expect.any(Function),
      );
      expect(h.orchestration.ownedWorktrees("parent")).toEqual(
        checkout === "unchanged" ? [] : [expect.objectContaining({ path, state: "unused" })],
      );
    } finally {
      h.orchestration.disposeUnreadChildren();
    }
  },
);

it("replays a stored policy refusal before checking reviewer availability", async () => {
  const reviewAvailable = vi.fn(() => Promise.resolve(false));
  const h = harness({ reviewAvailable });
  try {
    const tree = await h.mutate("create_worktree", { branch: "feature" });
    const request = {
      worktreeId: tree.resultId,
      agent: "claude",
      review: { agent: "agy" },
      idempotencyKey: "policy-refused",
    };
    const refused = await h.call("launch", request);
    expect(refused).toMatchObject({ status: "failed", reason: "agent_delegation_disabled" });
    h.host.blockAgyDelegation.mockReturnValue(false);
    await expect(h.call("launch", request)).resolves.toEqual(refused);
    await expect(
      h.call("operation_status", { idempotencyKey: request.idempotencyKey }),
    ).resolves.toEqual(refused);
    await expect(h.call("launch", { ...request, prompt: "changed" })).rejects.toThrow("conflict");
    expect(reviewAvailable).not.toHaveBeenCalled();
    await expect(h.call("launch", { ...request, idempotencyKey: "new" })).rejects.toThrow(
      "invalid_request",
    );
    expect(reviewAvailable).toHaveBeenCalledOnce();
    expect(h.host.launch).not.toHaveBeenCalled();
  } finally {
    h.orchestration.disposeUnreadChildren();
  }
});

it.each(["unavailable", "probe error"])(
  "replays a policy refusal recorded during a reviewer probe that reports %s",
  async (outcome) => {
    const probe = Promise.withResolvers<boolean>();
    const probing = Promise.withResolvers<boolean>();
    const h = harness({
      reviewAvailable: () => {
        probing.resolve(true);
        return probe.promise;
      },
    });
    h.host.blockAgyDelegation.mockReturnValue(false);
    try {
      const tree = await h.mutate("create_worktree", { branch: "feature" });
      const request = {
        worktreeId: tree.resultId,
        agent: "claude",
        review: { agent: "agy" },
        idempotencyKey: "policy-race",
      };
      const first = h.call("launch", request);
      await probing.promise;
      h.host.blockAgyDelegation.mockReturnValue(true);
      const refused = await h.call("launch", request);
      expect(refused).toMatchObject({ status: "failed", reason: "agent_delegation_disabled" });
      h.host.blockAgyDelegation.mockReturnValue(false);
      if (outcome === "probe error") probe.reject(new ControlError("unavailable"));
      else probe.resolve(false);
      await expect(first).resolves.toEqual(refused);
      expect(h.host.launch).not.toHaveBeenCalled();
    } finally {
      h.orchestration.disposeUnreadChildren();
    }
  },
);
