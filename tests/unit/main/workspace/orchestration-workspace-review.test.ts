import type { StoredSession } from "../../../../src/main/workspace/session-restore.d";
import * as reviewSnapshots from "../../../../src/main/workspace/review-snapshot";
import type { HostManagement } from "../../../../src/shared/registered-hosts.d";
import { ForgeTracking } from "../../../../src/main/control/forge-tracking";
import { expect, it, vi } from "vitest";
import { object } from "../../../../src/shared/control-validation";
import { Operations } from "../../../../src/main/control/operations";
import {
  repo,
  child,
  deps,
  launch,
  scans,
  orchestrate,
  principal,
  createWorkspace,
} from "./orchestration-workspace-fixture";

it("revalidates a standalone snapshot after preparation through the workspace launch request", async () => {
  const original = { head: "a".repeat(40), digest: "original" };
  const snapshot = vi.spyOn(reviewSnapshots, "reviewSnapshot").mockResolvedValue(original);
  const forge = new ForgeTracking(
    "/unused",
    () => Promise.resolve(undefined),
    () => {},
  );
  vi.spyOn(forge, "track").mockImplementation(() => {});
  vi.spyOn(forge, "bindPullRequest").mockResolvedValue(undefined);
  vi.spyOn(forge, "read").mockReturnValue({
    number: 7,
    headSha: original.head,
    state: "OPEN",
    requiredChecks: "success",
  });
  const workspace = createWorkspace({ ...deps, forge });
  await orchestrate(workspace);
  vi.mocked(deps.worktrees.adoptWorktree).mockResolvedValue({
    path: child.path,
    branch: child.branch,
    identity: "identity",
  });
  const spawned = vi.fn();
  launch.mockImplementationOnce(async (request) => {
    snapshot.mockResolvedValue({ head: "b".repeat(40), digest: "changed" });
    expect(request.prepareSpawn).toBeTypeOf("function");
    await request.prepareSpawn?.();
    request.beforeSpawn?.();
    spawned();
    return { id: "unexpected-reviewer", attention: "evaluator" };
  });
  const operations = new Operations(
    () => Promise.resolve(),
    () => {},
  );
  try {
    await expect(
      workspace.orchestration.call(
        principal(),
        "review",
        { pullRequest: 7, agent: "claude", idempotencyKey: "standalone" },
        operations,
      ),
    ).rejects.toThrow("pr_binding_unresolved");
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(spawned).not.toHaveBeenCalled();
  } finally {
    await workspace.dispose();
  }
});

const runs: {
  resumeFails: boolean;
  remote: boolean;
  fault?:
    | "disconnect"
    | "identity"
    | "branch"
    | "missing"
    | "head"
    | "takeover"
    | "forge"
    | "capacity";
}[] = [
  { resumeFails: false, remote: false },
  { resumeFails: true, remote: false },
  { resumeFails: false, remote: true },
  { resumeFails: true, remote: true },
  ...(
    [
      "disconnect",
      "identity",
      "branch",
      "missing",
      "head",
      "takeover",
      "forge",
      "capacity",
    ] as const
  ).map((fault) => ({ remote: true, resumeFails: false, fault })),
];
it.each(runs)(
  "runs review steps through launches and author resume %j",
  async ({ resumeFails, remote, fault }) => {
    const snapshot = vi
      .spyOn(reviewSnapshots, "reviewSnapshot")
      .mockResolvedValue({ head: "head", digest: "same" });
    const forge = new ForgeTracking(
      "/unused",
      () => Promise.resolve(undefined),
      () => {},
    );
    vi.spyOn(forge, "track").mockImplementation(() => {});
    const forgeRead = vi.spyOn(forge, "read").mockReturnValue({
      number: 7,
      headSha: "head",
      state: "OPEN",
      requiredChecks: "success",
    });
    scans.current = {
      ...scans.current,
      agents: scans.current.agents.map((agent) => ({ ...agent, resume: true })),
    };
    const hostTree = {
      repository: "/code/repository-fixture",
      path: "/code/.foom-worktree-fixture",
      sourceOrigin: "https://forge.test/o/r",
      branch: "feature",
      identity: "a".repeat(64),
      changes: "",
      head: "head",
      snapshot: { head: "head", digest: "same" },
    };
    let invalidate = false;
    const snapshotGate = Promise.withResolvers<undefined>();
    const snapshotEntered = vi.fn();
    const hosts = {
      registered: vi.fn(() => ({ host: "worker", codeFolder: "/code" })),
      worktree: vi.fn(
        (
          _host: string,
          _repo: string,
          action: { operation: HostManagement["operation"]; branch?: string; path?: string },
        ) => {
          if (action.branch === "blocking" || action.path?.endsWith("blocking")) {
            return Promise.resolve({
              ...hostTree,
              path: "/code/.foom-worktree-blocking",
              branch: "blocking",
            });
          }
          if (invalidate && action.operation === "snapshot-worktree") {
            if (fault === "capacity") {
              snapshotEntered();
              return snapshotGate.promise.then(() => ({ ...hostTree }));
            }
            if (fault === "disconnect") return Promise.reject(new Error("Unreachable"));
            if (fault === "takeover") workspace.orchestration.takeOver("child-1");
            if (fault === "forge") forgeRead.mockReturnValue(undefined);
            if (fault === "missing") {
              return Promise.resolve({
                repository: hostTree.repository,
                path: hostTree.path,
                sourceOrigin: hostTree.sourceOrigin,
                branch: hostTree.branch,
                identity: hostTree.identity,
                changes: hostTree.changes,
                head: hostTree.head,
              });
            }
            return Promise.resolve({
              ...hostTree,
              ...(fault === "identity" ? { identity: "changed" } : {}),
              ...(fault === "branch" ? { branch: "other" } : {}),
              ...(fault === "head" ? { head: "other" } : {}),
            });
          }
          return Promise.resolve({ ...hostTree });
        },
      ),
      requireAgent: vi.fn(() => Promise.resolve()),
      fleet: vi.fn(() => Promise.resolve([])),
    };
    const workspace = createWorkspace({ ...deps, forge, ...(remote ? { hosts } : {}) });
    await orchestrate(workspace);
    workspace.configure({
      hooks: false,
      agents: { claude: true, codex: true, agy: true },
      defaultAgent: "claude",
    });
    let next = 0;
    launch.mockImplementation((request) => {
      request.beforeSpawn?.();
      return Promise.resolve({
        id: request.terminalId ?? `child-${String(++next)}`,
        attention: "evaluator",
        ...(remote ? { remote: true, placement: { kind: "remote", host: "worker" } } : {}),
        conversationId: request.conversationId ?? "author-conversation",
      });
    });
    const actor = principal();
    const operations = new Operations(
      () => Promise.resolve(),
      () => {},
    );
    const call = (method: string, params: Record<string, unknown>) =>
      workspace.orchestration.call(actor, method, params, operations);
    const tree = await call("create_worktree", {
      branch: "feature",
      idempotencyKey: "tree",
      ...(remote ? { host: "worker" } : {}),
    });
    if (typeof tree !== "object" || tree === null || !("resultId" in tree))
      throw new Error("missing tree");
    await call("launch", {
      worktreeId: tree.resultId,
      agent: "claude",
      prompt: "Build",
      review: {},
      idempotencyKey: "launch",
    });
    const report = (
      id: string,
      seq: number,
      review?:
        | { verdict: "clean" }
        | {
            verdict: "findings";
            findings: { file: string; line: number; summary: string; scenario: string }[];
          },
    ) => {
      workspace.orchestration.handoffs.restore(id, [
        ...workspace.orchestration.handoffs.entries(id),
        {
          seq,
          status: "done",
          summary: "Result",
          links: [],
          timestamp: new Date(0).toISOString(),
          ...(review ? { review } : {}),
        },
      ]);
    };
    expect(workspace.snapshot().terminals.find((row) => row.id === "child-1")?.review?.phase).toBe(
      "building",
    );
    invalidate = fault !== undefined;
    report("child-1", 1);
    await workspace.exited("child-1", 0);
    if (fault === "capacity") {
      await vi.waitFor(() => {
        expect(snapshotEntered).toHaveBeenCalled();
      });
      workspace.configure({
        hooks: false,
        agents: { claude: true, codex: true, agy: true },
        concurrentChildren: 1,
      });
      const blocker = object(
        await call("create_worktree", {
          host: "worker",
          branch: "blocking",
          idempotencyKey: "blocking-tree",
        }),
      );
      await call("launch", {
        worktreeId: blocker["resultId"],
        agent: "claude",
        idempotencyKey: "blocking-launch",
      });
      snapshotGate.resolve(undefined);
      await vi.waitFor(() => {
        expect(workspace.orchestration.reviews.view("child-1")).toMatchObject({
          phase: "reviewing",
          waiting: true,
        });
      });
      expect(launch.mock.calls.filter(([request]) => request.worktree !== repo.path)).toHaveLength(
        2,
      );
      await workspace.exited("child-2", 0);
      await vi.waitFor(() => {
        expect(workspace.orchestration.reviews.view("child-1")).toMatchObject({
          phase: "reviewing",
          waiting: false,
        });
      });
      expect(launch.mock.calls.at(-1)?.[0].remoteCheckout?.reviewSnapshot).toEqual(
        hostTree.snapshot,
      );
      workspace.orchestration.disposeUnreadChildren();
      return;
    }
    if (fault) {
      await vi.waitFor(() => {
        expect(workspace.orchestration.reviews.view("child-1")?.phase).toBe("escalated");
      });
      expect(launch.mock.calls.filter(([request]) => request.worktree !== repo.path)).toHaveLength(
        1,
      );
      workspace.orchestration.disposeUnreadChildren();
      return;
    }
    await vi.waitFor(() => {
      expect(workspace.orchestration.reviews.view("child-1")).toMatchObject({
        phase: "reviewing",
        waiting: false,
      });
    });
    if (remote) {
      expect(snapshot).not.toHaveBeenCalled();
      expect(hosts.worktree).toHaveBeenCalledWith(
        "worker",
        repo.path,
        expect.objectContaining({ operation: "snapshot-worktree", identity: hostTree.identity }),
      );
      expect(launch.mock.calls.at(-1)?.[0]).toMatchObject({
        remoteCheckout: {
          target: { host: "worker" },
          worktree: hostTree.path,
          reviewSnapshot: hostTree.snapshot,
        },
        loop: { phase: "reviewing" },
        control: { parentId: "parent" },
      });
    } else {
      const snapshotCall = snapshot.mock.calls[0];
      expect(snapshotCall?.slice(1)).toEqual([repo.path, child.path, "identity"]);
      const snapshotService = snapshotCall?.[0];
      if (!snapshotService) throw new Error("missing snapshot capability");
      await expect(snapshotService.launchIdentity(repo.path, child.path)).resolves.toBe("identity");
      expect(deps.worktrees.launchIdentity).toHaveBeenLastCalledWith(repo.path, child.path);
    }
    expect(deps.placeChild).toHaveBeenLastCalledWith("child-2", "parent");
    workspace.configure({
      hooks: false,
      agents: { claude: true, codex: true, agy: true },
      showNewChildren: false,
    });
    vi.mocked(deps.placeChild)?.mockClear();
    if (resumeFails) launch.mockRejectedValueOnce(new Error("Resume failed"));
    report("child-2", 1, {
      verdict: "findings",
      findings: [{ file: "a.ts", line: 1, summary: "Wrong", scenario: "Zero" }],
    });
    await workspace.exited("child-2", 0);
    if (resumeFails) {
      await vi.waitFor(() => {
        expect(workspace.orchestration.reviews.view("child-1")?.phase).toBe("escalated");
      });
      expect(workspace.snapshot().terminals.find((row) => row.id === "child-1")).toMatchObject({
        exited: true,
        dormant: true,
        review: { reason: "launch failed" },
      });
      workspace.orchestration.disposeUnreadChildren();
      snapshot.mockRestore();
      return;
    }
    await vi.waitFor(() => {
      expect(workspace.orchestration.reviews.view("child-1")).toMatchObject({
        phase: "fixing",
        waiting: false,
      });
    });
    expect(launch.mock.calls.at(-1)?.[0]).toMatchObject({
      terminalId: "child-1",
      conversationId: "author-conversation",
    });
    expect(launch.mock.calls.at(-1)?.[0].prompt).toContain("Quoted review notes");
    expect(workspace.orchestration.handoffs.entries("child-1")).toHaveLength(1);
    report("child-1", 2);
    await workspace.exited("child-1", 0);
    await vi.waitFor(() => {
      expect(workspace.orchestration.reviews.view("child-1")).toMatchObject({
        phase: "reviewing",
        waiting: false,
      });
    });
    expect(deps.placeChild).not.toHaveBeenCalled();
    report("child-3", 1, { verdict: "clean" });
    await workspace.exited("child-3", 0);
    await vi.waitFor(() => {
      expect(workspace.orchestration.reviews.view("child-1")?.phase).toBe("clean");
    });
    expect(workspace.snapshot().terminals.find((row) => row.id === "parent")?.state).toMatchObject({
      state: "needs_input",
      reason: "Review clean",
    });
    workspace.focusOrchestrator("parent");
    expect(workspace.orchestration.reviewUnreadAt("parent")).toBeUndefined();
    workspace.orchestration.disposeUnreadChildren();
    snapshot.mockRestore();
  },
);

it("holds an author's checkout until shared-review close, reports drift and never removes the checkout", async () => {
  const original = { head: "a".repeat(40), digest: "b".repeat(64), clean: true };
  const snapshot = vi.spyOn(reviewSnapshots, "reviewSnapshot").mockResolvedValue(original);
  const forge = new ForgeTracking(
    "/unused",
    () => Promise.resolve(undefined),
    () => {},
  );
  vi.spyOn(forge, "track").mockImplementation(() => {});
  vi.spyOn(forge, "bindPullRequest").mockResolvedValue(undefined);
  vi.spyOn(forge, "read").mockReturnValue({
    number: 7,
    headSha: original.head,
    state: "OPEN",
    requiredChecks: "success",
  });
  let next = 0;
  launch.mockImplementation(async (request) => {
    await request.prepareSpawn?.();
    request.beforeSpawn?.();
    return { id: next++ === 0 ? "parent" : `participant-${String(next)}`, attention: "evaluator" };
  });
  const childInput = vi.fn(async () => {});
  const workspace = createWorkspace({
    ...deps,
    forge,
    terminals: { ...deps.terminals, childInput },
  });
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => {},
  );
  let key = 0;
  const call = (method: string, params: Record<string, unknown>) =>
    workspace.orchestration.call(
      principal(),
      method,
      { ...params, idempotencyKey: `shared-${String(++key)}` },
      operations,
    );
  const tree = object(await call("create_worktree", { branch: "feature" }));
  const author = object(await call("launch", { worktreeId: tree["resultId"], agent: "claude" }));
  const authorId = author["resultId"];
  if (typeof authorId !== "string") throw new Error("Missing author");
  vi.spyOn(deps.verdicts, "classify").mockResolvedValue({
    id: "idle-author",
    terminalId: authorId,
    timestamp: new Date(0).toISOString(),
    verdict: { state: "done", reason: "Idle", signal: "test", confidence: 1 },
  });
  await workspace.quiet(authorId);
  expect(workspace.snapshot().terminals.find((row) => row.id === authorId)?.state?.state).toBe(
    "done",
  );
  const result = object(await call("review", { pullRequest: 7, authorId, agent: "claude" }));
  const reviewerId = result["resultId"];
  if (typeof reviewerId !== "string") throw new Error("Missing reviewer");
  expect(launch.mock.calls.at(-1)?.[0]).toMatchObject({
    worktree: child.path,
    sharedCheckout: true,
  });
  expect(deps.worktrees.adoptWorktree).not.toHaveBeenCalled();
  await expect(
    workspace.sidebarCommand(
      { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
      () => Promise.resolve(true),
    ),
  ).rejects.toThrow("busy");
  await expect(call("review", { pullRequest: 7, authorId, agent: "claude" })).rejects.toThrow(
    "conflict",
  );
  await expect(call("prompt", { id: authorId, text: "resume" })).rejects.toThrow("conflict");
  await expect(call("send_keys", { id: authorId, keys: ["y"] })).rejects.toThrow("conflict");
  expect(childInput).not.toHaveBeenCalled();
  expect(await call("prompt", { id: reviewerId, text: "continue read-only review" })).toMatchObject(
    { status: "succeeded" },
  );
  await workspace.exited(reviewerId, 0);
  await expect(call("prompt", { id: authorId, text: "resume" })).rejects.toThrow("conflict");
  snapshot.mockResolvedValue({ ...original, digest: "changed" });
  await expect(call("close", { id: reviewerId })).rejects.toThrow("review_worktree_changed");
  expect(workspace.snapshot().terminals.some((row) => row.id === reviewerId)).toBe(true);
  snapshot.mockResolvedValue(original);
  expect(await call("close", { id: reviewerId })).toMatchObject({ status: "succeeded" });
  expect(workspace.snapshot().terminals.some((row) => row.id === authorId)).toBe(true);
  expect(await call("prompt", { id: authorId, text: "resume" })).toMatchObject({
    status: "succeeded",
  });
  await workspace.exited(authorId, 0);
  await workspace.sidebarCommand(
    { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
    () => Promise.resolve(true),
  );
});

it.each([false, true])(
  "restores shared-review leases or intents without resuming participants (intent=%s)",
  async (intent) => {
    const baseline = {
      authorId: "author",
      identity: "identity",
      head: "a".repeat(40),
      digest: "b".repeat(64),
    };
    vi.spyOn(reviewSnapshots, "reviewSnapshot").mockResolvedValue({ ...baseline });
    const row = {
      kind: "agent" as const,
      agent: "claude",
      repository: repo.path,
      worktree: child.path,
      branch: child.branch,
      attention: "evaluator" as const,
      state: null,
      exited: true,
      dormant: true,
      running: true,
      conversationId: "conversation",
    };
    const sessions = {
      load: vi.fn(() =>
        Promise.resolve([
          ...(intent
            ? [{ ...row, id: "author", sharedReview: { ...baseline, intent: true as const } }]
            : [
                { ...row, id: "author" },
                { ...row, id: "reviewer", sharedReview: baseline },
              ]),
        ]),
      ),
      save: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
    };
    const workspace = createWorkspace({ ...deps, sessions });
    await workspace.restore();
    await workspace.restartSaved();
    expect(launch).not.toHaveBeenCalled();
    expect(
      workspace.snapshot().terminals.find((row) => row.id === (intent ? "author" : "reviewer")),
    ).not.toHaveProperty("sharedReview");
    await expect(
      workspace.sidebarCommand(
        { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
        () => Promise.resolve(true),
      ),
    ).rejects.toThrow("busy");
    if (intent) {
      await workspace.sidebarCommand({ kind: "close", id: "author" }, () => Promise.resolve(true));
      await workspace.sidebarCommand(
        { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
        () => Promise.resolve(true),
      );
      expect(launch).toHaveBeenCalledTimes(1);
      return;
    }
    await workspace.sidebarCommand({ kind: "close", id: "reviewer" }, () => Promise.resolve(true));
    expect(workspace.snapshot().terminals.some((row) => row.id === "author")).toBe(true);
    await workspace.sidebarCommand(
      { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
      () => Promise.resolve(true),
    );
    expect(launch).toHaveBeenCalledTimes(1);
  },
);

it.each(["intent", "lease", "none", "policy", "policy cleanup failure"])(
  "settles the shared-review intent for %s",
  async (failure) => {
    const refusedByPolicy = failure === "policy" || failure === "policy cleanup failure";
    const original = { head: "a".repeat(40), digest: "b".repeat(64), clean: true };
    vi.spyOn(reviewSnapshots, "reviewSnapshot").mockResolvedValue(original);
    const forge = new ForgeTracking(
      "/unused",
      () => Promise.resolve(undefined),
      () => {},
    );
    vi.spyOn(forge, "track").mockImplementation(() => {});
    vi.spyOn(forge, "bindPullRequest").mockResolvedValue(undefined);
    vi.spyOn(forge, "read").mockReturnValue({
      number: 7,
      headSha: original.head,
      state: "OPEN",
      requiredChecks: "success",
    });
    let next = 0;
    launch.mockImplementation(async (request) => {
      await request.prepareSpawn?.();
      request.beforeSpawn?.();
      return {
        id: next++ === 0 ? "parent" : `participant-${String(next)}`,
        attention: "evaluator",
        conversationId: "fixture-conversation",
      };
    });
    const childInput = vi.fn(async () => {});
    let persisted: readonly StoredSession[] = [];
    const sessions = {
      load: vi.fn(() => Promise.resolve([...persisted])),
      save: vi.fn((entries: readonly StoredSession[]) => {
        if (
          failure === "policy cleanup failure" &&
          persisted.some((entry) => entry.sharedReview?.intent) &&
          !entries.some((entry) => entry.sharedReview)
        )
          return Promise.reject(new Error("fixture disk failure"));
        if (
          entries.some(
            (entry) =>
              entry.sharedReview &&
              (failure === "intent" || (failure === "lease" && !entry.sharedReview.intent)),
          )
        )
          return Promise.reject(new Error("fixture disk failure"));
        persisted = structuredClone(entries);
        return Promise.resolve();
      }),
      flush: vi.fn(async () => {}),
    };
    const workspace = createWorkspace({
      sessions,
      ...deps,
      forge,
      terminals: { ...deps.terminals, childInput },
    });
    if (refusedByPolicy)
      workspace.configure({
        hooks: false,
        agents: { claude: true, agy: true },
        blockAgyDelegation: false,
      });
    await orchestrate(workspace);
    const operations = new Operations(
      () => Promise.resolve(),
      () => {},
    );
    let key = 0;
    const call = (method: string, params: Record<string, unknown>) =>
      workspace.orchestration.call(
        principal(),
        method,
        { ...params, idempotencyKey: `shared-${String(++key)}` },
        operations,
      );
    const tree = object(await call("create_worktree", { branch: "feature" }));
    const author = object(await call("launch", { worktreeId: tree["resultId"], agent: "claude" }));
    const authorId = author["resultId"];
    if (typeof authorId !== "string") throw new Error("Missing author");
    vi.spyOn(deps.verdicts, "classify").mockResolvedValue({
      id: "idle-author",
      terminalId: authorId,
      timestamp: new Date(0).toISOString(),
      verdict: { state: "done", reason: "Idle", signal: "test", confidence: 1 },
    });
    await workspace.quiet(authorId);
    expect(workspace.snapshot().terminals.find((row) => row.id === authorId)?.state?.state).toBe(
      "done",
    );
    const before = launch.mock.calls.length;
    const intentSnapshots: (readonly StoredSession[])[] = [];
    const launchImplementation = launch.getMockImplementation();
    if (!launchImplementation) throw new Error("Missing launcher");
    launch.mockImplementation(async (request) => {
      intentSnapshots.push(structuredClone(persisted));
      if (refusedByPolicy)
        workspace.configure({
          hooks: false,
          agents: { claude: true, agy: true },
          blockAgyDelegation: true,
        });
      return launchImplementation(request);
    });
    const review = call("review", {
      pullRequest: 7,
      authorId,
      agent: refusedByPolicy ? "agy" : "claude",
    });
    if (refusedByPolicy) {
      try {
        expect(await review).toMatchObject({
          status: "failed",
          reason: "agent_delegation_disabled",
        });
        expect(
          intentSnapshots[0]?.find((entry) => entry.id === authorId)?.sharedReview,
        ).toMatchObject({
          intent: true,
        });
        expect(workspace.snapshot().terminals.map(({ id }) => id)).toEqual(["parent", authorId]);
        const prompt = call("prompt", { id: authorId, text: "resume" });
        expect(persisted.some((entry) => entry.sharedReview)).toBe(
          failure === "policy cleanup failure",
        );
        if (failure === "policy") {
          expect(await prompt).toMatchObject({ status: "succeeded" });
          expect(childInput).toHaveBeenCalledOnce();
        } else {
          await expect(prompt).rejects.toThrow("conflict");
          expect(childInput).not.toHaveBeenCalled();
        }
      } finally {
        await workspace.dispose();
      }
      return;
    }
    if (failure === "none") {
      expect(await review).toMatchObject({ status: "succeeded" });
      expect(persisted.some((entry) => entry.sharedReview && !entry.sharedReview.intent)).toBe(
        true,
      );
    } else {
      await expect(review).rejects.toThrow();
    }
    expect(launch).toHaveBeenCalledTimes(before + (failure === "intent" ? 0 : 1));
    if (failure === "intent") {
      expect(persisted.some((entry) => entry.sharedReview)).toBe(false);
    } else {
      expect(
        intentSnapshots[0]?.find((entry) => entry.id === authorId)?.sharedReview,
      ).toMatchObject({ intent: true });
      const restored = createWorkspace({ ...deps, forge, sessions });
      await restored.restore();
      const prior = launch.mock.calls.length;
      await restored.restartSaved();
      expect(
        launch.mock.calls.slice(prior).every(([request]) => request.worktree !== child.path),
      ).toBe(true);
      await expect(
        restored.sidebarCommand(
          { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
          () => Promise.resolve(true),
        ),
      ).rejects.toThrow("busy");
    }
    await expect(call("prompt", { id: authorId, text: "resume" })).rejects.toThrow("conflict");
    workspace.orchestration.takeOver(authorId);
    await expect(
      workspace.sidebarCommand({ kind: "make-orchestrator", id: authorId }, () =>
        Promise.resolve(true),
      ),
    ).rejects.toThrow("busy");
  },
);
