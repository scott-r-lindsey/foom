import { cleanupReady } from "../../../helpers/cleanup-feed";
import { CheckoutHolds } from "../../../../src/main/workspace/worktree-reservations";
import { expect, it, vi } from "vitest";
import { CleanupOwner } from "../../../../src/main/workspace/cleanup-owner";
import { RemovalPresentations } from "../../../../src/main/confirmations/removal-review";
import { remoteRemovalStatus } from "../../../../src/main/workspace/worktree-operations";
import type { CleanupOwnerDependencies } from "../../../../src/main/workspace/cleanup-owner";
import type { CleanupFeed } from "../../../../src/shared/cleanup";
import type { BoardPullRequest } from "../../../../src/shared/forge";
import type { DialogContent } from "../../../../src/shared/confirmation";
import type { ConfirmWorkspace } from "../../../../src/shared/confirmation";
import type { Worktree } from "../../../../src/shared/worktrees";
import type { WorkspaceTerminal } from "../../../../src/shared/workspace";

const repository = "/repo";
const tree = (branch = "feature", extra: Partial<Worktree> = {}): Worktree => ({
  path: `/trees/${branch}`,
  branch,
  head: "abc",
  bare: false,
  locked: false,
  prunable: false,
  managed: false,
  ...extra,
});
const row = (id = "session", extra: Partial<WorkspaceTerminal> = {}): WorkspaceTerminal => ({
  id,
  repository,
  worktree: tree().path,
  branch: "feature",
  agent: "shell",
  kind: "shell",
  attention: "evaluator",
  state: null,
  exited: true,
  ...extra,
});
const accept = () => Promise.resolve(true);
function fixture() {
  let trees = [tree()];
  let rows: WorkspaceTerminal[] = [];
  let closed = false;
  let time = 1000;
  const locks = new Set<string>();
  let repositoryReserved = false;
  const releaseRepository = vi.fn(() => {
    repositoryReserved = false;
  });
  const events: string[] = [];
  const changes = vi.fn<CleanupOwnerDependencies["worktrees"]["changes"]>(() =>
    Promise.resolve(""),
  );
  const worktrees = {
    changes,
    cleanupStatus: vi.fn<CleanupOwnerDependencies["worktrees"]["cleanupStatus"]>(
      (repo, path, identity) => changes(repo, path, identity),
    ),
    cleanupChanges: vi.fn<CleanupOwnerDependencies["worktrees"]["cleanupChanges"]>(() =>
      Promise.reject(new Error("unsafe")),
    ),
    removalIdentity: vi.fn<CleanupOwnerDependencies["worktrees"]["removalIdentity"]>(() =>
      Promise.resolve("identity"),
    ),
    launchIdentity: vi.fn(() => Promise.resolve("identity")),
    removeWorktree: vi.fn<CleanupOwnerDependencies["worktrees"]["removeWorktree"]>(() => {
      events.push("remove");
      return Promise.resolve();
    }),
    pendingRemovalIdentity: vi.fn(),
    retryPlannedRemoval: vi.fn(async () => {}),
    removeRepository: vi.fn(async () => {}),
    mergedDefault: vi.fn(() => Promise.resolve("base")),
    mergedFetchTime: vi.fn(() => 500),
    mergedCommit: vi.fn<CleanupOwnerDependencies["worktrees"]["mergedCommit"]>(() =>
      Promise.resolve(true),
    ),
    deleteMergedBranches: vi.fn<CleanupOwnerDependencies["worktrees"]["deleteMergedBranches"]>(() =>
      Promise.resolve([]),
    ),
    reviewIdentity: vi.fn<CleanupOwnerDependencies["worktrees"]["reviewIdentity"]>(() => undefined),
    canAutoRemoveReview: vi.fn<CleanupOwnerDependencies["worktrees"]["canAutoRemoveReview"]>(() =>
      Promise.resolve(false),
    ),
    canAutoRemove: vi.fn(() => Promise.resolve(true)),
  };
  const acquireWorktree = vi.fn((_repository: string, branch: string | null) => {
    const key = branch ?? "";
    if (locks.has(key)) throw new Error("This worktree is busy");
    locks.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      locks.delete(key);
    };
  });
  const deps = {
    checkoutHolds: new CheckoutHolds(),
    worktrees,
    inventory: vi.fn(() => Promise.resolve(trees)),
    known: vi.fn(),
    withRepository: <T>(_repository: string, work: () => Promise<T>) => work(),
    reserveRepositoryRemoval: vi.fn((_repository: string, validate: () => void) => {
      if (repositoryReserved) throw new Error("Repository is busy");
      validate();
      repositoryReserved = true;
      return releaseRepository;
    }),
    withWorktreeRemoval: async (
      ...[
        repository,
        worktree,
        confirm,
        revalidate,
        retainBranchLock,
        autoApprove,
        approvedSnapshot,
      ]: Parameters<CleanupOwnerDependencies["withWorktreeRemoval"]>
    ): Promise<boolean> => {
      const branch = trees.find((tree) => tree.path === worktree)?.branch ?? null;
      const release = acquireWorktree(repository, branch ?? worktree);
      let removed = false;
      try {
        removed = await owner.removeReservedTree(
          repository,
          worktree,
          branch,
          confirm,
          revalidate,
          autoApprove,
          approvedSnapshot,
        );
        return removed;
      } finally {
        if (retainBranchLock && removed) retainBranchLock(release);
        else release();
      }
    },
    terminals: () => rows,
    running: vi.fn(() => false),
    exitCode: vi.fn<CleanupOwnerDependencies["exitCode"]>(() => 0),
    stop: vi.fn(() => {
      events.push("stop");
      return Promise.resolve();
    }),
    exited: vi.fn(() => {
      events.push("exit");
      return Promise.resolve();
    }),
    kill: vi.fn(() => {
      events.push("kill");
      return Promise.resolve();
    }),
    removed: vi.fn((id: string) => {
      events.push("forget");
      rows = rows.filter((entry) => entry.id !== id);
    }),
    prepareWorktreeRemoval: vi.fn(() => {
      events.push("prepare");
      return Promise.resolve(() => {
        events.push("release");
      });
    }),
    closed: () => closed,
    refresh: vi.fn(),
    onChange: vi.fn(),
    now: () => time,
  } satisfies CleanupOwnerDependencies;
  const owner = new CleanupOwner(deps);
  const startCleanup = (confirm: ConfirmWorkspace) =>
    owner.deleteMerged(repository, confirm, { startNew: true });
  const inventory = () => owner.inventory(repository, trees);
  const scan = async () => {
    const calls = deps.onChange.mock.calls.length;
    inventory();
    await vi.waitFor(() => {
      expect(deps.onChange.mock.calls.length).toBeGreaterThan(calls);
    });
    return inventory();
  };
  const run = async (during?: (feed: CleanupFeed) => void | Promise<void>) => {
    await startCleanup(async (request) => {
      if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
      const feed = request.feed;
      await vi.waitFor(() => {
        expect(feed.current().stage).not.toBe("checking");
      });
      // A dialog action arrives on a later event-loop turn, after plan publication.
      await new Promise<void>((resolve) => setImmediate(resolve));
      feed.act();
      await during?.(feed);
      return false; // Hide, retaining run results after workers finish.
    });
  };
  return {
    owner,
    startCleanup,
    acquireWorktree,
    releaseRepository,
    deps,
    worktrees,
    locks,
    events,
    inventory,
    scan,
    run,
    trees: (value: Worktree[]) => {
      trees = value;
    },
    rows: (value: WorkspaceTerminal[]) => {
      rows = value;
    },
    close: () => {
      closed = true;
    },
    advance: () => {
      time += 60_000;
    },
  };
}

it("stops exited terminal resources, removes Git worktree, then revokes capabilities; dormant rows need no PTY", async () => {
  const f = fixture();
  f.rows([row(), row("saved", { dormant: true })]);
  await expect(f.owner.removeIdleTree(repository, tree().path, accept)).resolves.toBe(true);
  expect(f.events).toEqual([
    "stop",
    "exit",
    "prepare",
    "remove",
    "release",
    "kill",
    "forget",
    "forget",
  ]);
  expect(f.worktrees.removeWorktree).toHaveBeenCalledWith(
    repository,
    tree().path,
    false,
    "identity",
    expect.any(Function),
  );
  expect(f.locks.size).toBe(0);
});

it.each(["cancel", "dirty", "running", "stop", "prepare", "remove", "kill"] as const)(
  "retains rows and releases the shared branch lock after %s interruption",
  async (failure) => {
    const f = fixture();
    f.rows([row()]);
    const confirm = vi.fn(() => {
      if (failure === "dirty") f.worktrees.changes.mockResolvedValue("changed");
      if (failure === "running") f.deps.running.mockReturnValue(true);
      return Promise.resolve(failure !== "cancel");
    });
    if (failure === "stop") f.deps.stop.mockRejectedValueOnce(new Error("stop"));
    if (failure === "prepare")
      f.deps.prepareWorktreeRemoval.mockRejectedValueOnce(new Error("prepare"));
    if (failure === "remove") f.worktrees.removeWorktree.mockRejectedValueOnce(new Error("remove"));
    if (failure === "kill") f.deps.kill.mockRejectedValueOnce(new Error("kill"));
    const operation = f.owner.removeIdleTree(repository, tree().path, confirm);
    if (failure === "cancel") await expect(operation).resolves.toBe(false);
    else await expect(operation).rejects.toThrow();
    expect(f.locks.size).toBe(0);
    expect(f.deps.removed).not.toHaveBeenCalled();
    if (failure === "remove") expect(f.events).toContain("release");
    if (["cancel", "dirty", "running"].includes(failure))
      expect(f.deps.stop).not.toHaveBeenCalled();
  },
);

it("checks running/restoring sessions before confirmation and dirty status again after stopping", async () => {
  const f = fixture();
  f.rows([row()]);
  f.deps.running.mockReturnValue(true);
  await expect(f.owner.removeIdleTree(repository, tree().path, accept)).rejects.toThrow("running");
  expect(f.acquireWorktree).not.toHaveBeenCalled();
  f.deps.running.mockReturnValue(false);
  f.deps.stop.mockImplementationOnce(() => {
    f.worktrees.changes.mockResolvedValue("new file");
    return Promise.resolve();
  });
  await expect(f.owner.removeIdleTree(repository, tree().path, accept)).rejects.toThrow(
    "changes have changed",
  );
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it("keeps shared branch reservations across confirmation and allows retry after rejection", async () => {
  const f = fixture();
  const answer = Promise.withResolvers<boolean>();
  const confirm = vi.fn(() => answer.promise);
  const first = f.owner.removeIdleTree(repository, tree().path, confirm);
  await vi.waitFor(() => {
    expect(confirm).toHaveBeenCalledOnce();
  });
  await expect(f.owner.removeIdleTree(repository, tree().path, accept)).rejects.toThrow("busy");
  answer.resolve(false);
  await first;
  await expect(f.owner.removeIdleTree(repository, tree().path, accept)).resolves.toBe(true);
});

it("rechecks repository sessions around confirmation and clears eligibility only on successful forgetting", async () => {
  const f = fixture();
  await f.scan();
  f.rows([row()]);
  await expect(f.owner.removeRepository(repository)).rejects.toThrow("sessions first");
  f.rows([]);
  await f.owner.removeRepository(repository, () => Promise.resolve(false));
  expect(f.worktrees.removeRepository).not.toHaveBeenCalled();
  await expect(
    f.owner.removeRepository(repository, () => {
      f.rows([row()]);
      return Promise.resolve(true);
    }),
  ).rejects.toThrow("sessions first");
  f.rows([]);
  f.worktrees.removeRepository.mockRejectedValueOnce(new Error("storage"));
  await expect(f.owner.removeRepository(repository)).rejects.toThrow("storage");
  expect(f.inventory().canDeleteMerged).toBe(true);
  await f.owner.removeRepository(repository);
  expect(f.deps.refresh).toHaveBeenCalledOnce();
  expect(f.inventory().canDeleteMerged).toBe(false);
  await f.scan();
});

it.each(["missing", "main", "identity", "revoked", "running"] as const)(
  "refuses owned-worktree removal when %s",
  async (failure) => {
    const f = fixture();
    if (failure === "missing") f.trees([]);
    if (failure === "main") f.trees([tree("feature", { path: repository })]);
    if (failure === "identity") f.worktrees.launchIdentity.mockResolvedValue("replacement");
    if (failure === "running") {
      f.rows([row()]);
      f.deps.running.mockReturnValue(true);
    }
    await expect(
      f.owner.removeOwnedTree(
        repository,
        failure === "main" ? repository : tree().path,
        "identity",
        accept,
        () => {
          if (failure === "revoked") throw new Error("revoked");
        },
      ),
    ).rejects.toThrow();
    expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
    expect(f.locks.size).toBe(0);
  },
);

it.each(["disabled", "eligible", "ineligible", "policy changed", "dirty", "cancel"] as const)(
  "uses current automatic-removal policy (%s) and rechecks before deleting",
  async (mode) => {
    const f = fixture();
    f.owner.configure(mode !== "disabled");
    if (mode === "ineligible") f.worktrees.canAutoRemove.mockResolvedValue(false);
    if (mode === "policy changed")
      f.worktrees.canAutoRemove.mockImplementationOnce(() => {
        // Policy changes after automatic approval, requiring ordinary confirmation.
        f.worktrees.canAutoRemove.mockResolvedValue(false);
        return Promise.resolve(true);
      });
    if (mode === "dirty") f.worktrees.changes.mockResolvedValue("dirty");
    const confirm = vi.fn((_branch: string, _changes: string, _automatic?: boolean) =>
      Promise.resolve(mode !== "cancel"),
    );
    const result = await f.owner.removeOwnedTree(
      repository,
      tree().path,
      "identity",
      confirm,
      () => {},
    );
    expect(result).toBe(mode !== "cancel");
    expect(confirm.mock.calls[0]?.[2]).toBe(
      ["eligible", "policy changed", "cancel"].includes(mode),
    );
    if (mode === "policy changed")
      expect(confirm.mock.calls.map((call) => call[2])).toEqual([true, false]);
    if (mode === "dirty")
      expect(f.worktrees.removeWorktree).toHaveBeenCalledWith(
        repository,
        tree().path,
        true,
        "identity",
        expect.any(Function),
      );
    expect(f.locks.size).toBe(0);
  },
);

it("discovers eligibility without blocking inventory, shares scans, expires results, and reports errors", async () => {
  const f = fixture();
  const fetch = Promise.withResolvers<string>();
  f.worktrees.mergedDefault.mockReturnValueOnce(fetch.promise);
  expect(f.inventory().canDeleteMerged).toBe(false);
  expect(f.inventory().canDeleteMerged).toBe(false);
  expect(f.worktrees.mergedDefault).toHaveBeenCalledOnce();
  fetch.resolve("base");
  await vi.waitFor(() => {
    expect(f.inventory()).toMatchObject({ canDeleteMerged: true, mergedCount: 1 });
  });
  f.advance();
  f.worktrees.mergedDefault.mockRejectedValueOnce(new Error("offline"));
  expect((await f.scan()).mergedError).toBe("offline");
  expect(f.worktrees.mergedDefault).toHaveBeenCalledTimes(2);
});

it("keeps the completed zero count visible until a replacement scan finishes", async () => {
  const f = fixture();
  f.worktrees.mergedCommit.mockResolvedValueOnce(false);
  expect((await f.scan()).mergedCount).toBe(0);
  const fetch = Promise.withResolvers<string>();
  f.worktrees.mergedDefault.mockReturnValueOnce(fetch.promise);
  f.advance();
  expect(f.inventory().mergedCount).toBe(0);
  fetch.resolve("base");
  await vi.waitFor(() => {
    expect(f.inventory().mergedCount).toBe(1);
  });
});

it("reviews kept worktrees without deletion authority and reuses a fresh eligibility plan", async () => {
  const f = fixture();
  f.trees([tree("dirty"), tree("unmerged"), tree("eligible")]);
  f.worktrees.changes.mockResolvedValueOnce(" M tracked.txt\0");
  f.worktrees.mergedCommit.mockResolvedValueOnce(false);
  expect((await f.scan()).mergedCount).toBe(1);
  f.owner.refreshMergeEligibility(repository);
  expect(f.deps.refresh).not.toHaveBeenCalled();

  await f.owner.reviewMerged(repository, async (request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing review");
    const feed = request.feed;
    await vi.waitFor(() => {
      expect(feed.current()).toMatchObject({
        reviewOnly: true,
        stage: "ready",
        progress: {
          total: 0,
          items: [
            { branch: "dirty", state: "kept", reason: "uncommitted changes" },
            { branch: "unmerged", state: "kept", reason: "not merged" },
          ],
        },
      });
    });
    feed.act();
    expect(feed.current().stage).toBe("ready");
    return true;
  });
  expect(f.worktrees.mergedDefault).toHaveBeenCalledOnce();
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
  expect(f.worktrees.deleteMergedBranches).not.toHaveBeenCalled();
});

it("shares a kept-worktree review while it is queued or open", async () => {
  const f = fixture();
  f.worktrees.mergedCommit.mockResolvedValue(false);
  await f.scan();
  const presentations = new RemovalPresentations();
  const blocker = Promise.withResolvers<boolean>();
  const blocked = presentations.run(() => blocker.promise);
  const opened = Promise.withResolvers<undefined>();
  const close = Promise.withResolvers<boolean>();
  const confirm = vi.fn<ConfirmWorkspace>(() =>
    presentations.run(() => {
      opened.resolve(undefined);
      return close.promise;
    }),
  );
  const review = f.owner.reviewMerged(repository, confirm);
  const duplicate = vi.fn<ConfirmWorkspace>(() => Promise.resolve(false));
  try {
    await f.owner.reviewMerged(repository, duplicate);
    expect(confirm).toHaveBeenCalledOnce();
    expect(duplicate).not.toHaveBeenCalled();
    blocker.resolve(false);
    await opened.promise;
    await f.owner.reviewMerged(repository, duplicate);
    expect(duplicate).not.toHaveBeenCalled();
  } finally {
    blocker.resolve(false);
    close.resolve(false);
    await Promise.all([blocked, review]);
  }
  await f.owner.reviewMerged(repository, duplicate);
  expect(duplicate).toHaveBeenCalledOnce();
});

it.each(["still kept", "eligible", "pending", "failed", "removed", "no snapshot"] as const)(
  "checks the completed eligibility scan when a queued kept review opens (%s)",
  async (outcome) => {
    const f = fixture();
    f.worktrees.changes.mockResolvedValue(" M tracked.txt\0");
    expect((await f.scan()).mergedCount).toBe(0);

    const presentations = new RemovalPresentations();
    const firstDialog = Promise.withResolvers<boolean>();
    const first = presentations.run(() => firstDialog.promise);
    const presented = vi.fn<(snapshot: ReturnType<CleanupFeed["current"]>) => void>();
    const enqueued = Promise.withResolvers<CleanupFeed>();
    const pendingStatus = Promise.withResolvers<string>();
    const review = f.owner.reviewMerged(repository, (request) => {
      if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing review");
      const feed = request.feed;
      enqueued.resolve(feed);
      return presentations.run(() => {
        if (feed.preparePresentation?.() === false) return Promise.resolve(false);
        presented(feed.current());
        return Promise.resolve(false);
      });
    });
    try {
      const feed = await enqueued.promise;
      expect(feed.current()).toMatchObject({
        stage: "ready",
        fetchedAt: 500,
        progress: { items: [{ branch: "feature", reason: "uncommitted changes" }] },
      });
      if (outcome === "removed") {
        f.worktrees.removeRepository.mockImplementationOnce(() => {
          f.deps.known.mockImplementation(() => {
            throw new Error("Repository has not been added");
          });
          return Promise.resolve();
        });
        await f.owner.removeRepository(repository);
      } else if (outcome === "no snapshot") {
        f.trees([]);
        expect(f.inventory().mergedCount).toBeUndefined();
      } else {
        f.worktrees.changes.mockResolvedValue("");
        f.worktrees.mergedCommit.mockResolvedValue(outcome === "eligible");
        f.worktrees.mergedFetchTime.mockReturnValue(61_000);
        if (outcome === "failed")
          f.worktrees.mergedDefault.mockRejectedValueOnce(new Error("offline"));
        f.advance();
        const scan = await f.scan();
        if (outcome === "failed") expect(scan.mergedError).toBe("offline");
        else expect(scan.mergedCount).toBe(outcome === "eligible" ? 1 : 0);
      }
      if (outcome === "pending") {
        f.worktrees.cleanupStatus.mockReturnValueOnce(pendingStatus.promise);
        f.worktrees.mergedFetchTime.mockReturnValue(121_000);
        f.advance();
        f.inventory();
        await vi.waitFor(() => {
          expect(f.worktrees.mergedFetchTime).toHaveBeenCalledTimes(3);
        });
      }
      expect(presented).not.toHaveBeenCalled();
    } finally {
      firstDialog.resolve(false);
      try {
        await Promise.all([first, review]);
      } finally {
        pendingStatus.resolve("");
      }
    }

    if (outcome === "removed" || outcome === "no snapshot") {
      expect(presented).not.toHaveBeenCalled();
    } else if (outcome === "eligible") {
      expect(presented).not.toHaveBeenCalled();
      expect(f.inventory().mergedCount).toBe(1);
    } else if (outcome === "failed") {
      expect(presented).toHaveBeenCalledOnce();
      const snapshot = presented.mock.calls[0]?.[0];
      expect(snapshot).toMatchObject({
        error: "fetch failed",
        progress: { items: [] },
      });
      expect(snapshot).not.toHaveProperty("fetchedAt");
    } else {
      expect(presented).toHaveBeenCalledOnce();
      expect(presented.mock.calls[0]?.[0]).toMatchObject({
        stage: "ready",
        fetchedAt: 61_000,
        progress: {
          items: [{ branch: "feature", reason: "not merged" }],
        },
      });
    }
    expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
  },
);

it("updates an open kept review when the scan pending at admission completes", async () => {
  const f = fixture();
  f.worktrees.changes.mockResolvedValue(" M tracked.txt\0");
  expect((await f.scan()).mergedCount).toBe(0);
  f.advance();
  f.worktrees.mergedFetchTime.mockReturnValue(61_000);

  const presentations = new RemovalPresentations();
  const blocker = Promise.withResolvers<boolean>();
  const first = presentations.run(() => blocker.promise);
  const enqueued = Promise.withResolvers<CleanupFeed>();
  const opened = Promise.withResolvers<undefined>();
  const close = Promise.withResolvers<boolean>();
  const status = Promise.withResolvers<string>();
  const replacementStarted = Promise.withResolvers<undefined>();
  const updated = vi.fn();
  const review = f.owner.reviewMerged(repository, (request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing review");
    const feed = request.feed;
    enqueued.resolve(feed);
    return presentations.run(async () => {
      if (feed.preparePresentation?.() === false) return false;
      const unsubscribe = feed.subscribe(updated);
      opened.resolve(undefined);
      try {
        return await close.promise;
      } finally {
        unsubscribe();
      }
    });
  });
  try {
    const feed = await enqueued.promise;
    await vi.waitFor(() => {
      expect(feed.current()).toMatchObject({
        stage: "ready",
        fetchedAt: 61_000,
        progress: { items: [{ branch: "feature", reason: "uncommitted changes" }] },
      });
    });

    f.trees([tree("replacement")]);
    f.worktrees.mergedFetchTime.mockReturnValue(61_500);
    f.worktrees.cleanupStatus.mockImplementationOnce(() => {
      replacementStarted.resolve(undefined);
      return status.promise;
    });
    f.worktrees.mergedCommit.mockResolvedValueOnce(false);
    f.inventory();
    await replacementStarted.promise;
    blocker.resolve(false);
    await opened.promise;
    expect(feed.current().fetchedAt).toBe(61_000);

    status.resolve("");
    await vi.waitFor(() => {
      expect(updated).toHaveBeenCalledOnce();
      expect(feed.current()).toMatchObject({
        stage: "ready",
        fetchedAt: 61_500,
        progress: { items: [{ branch: "replacement", reason: "not merged" }] },
      });
    });
  } finally {
    blocker.resolve(false);
    status.resolve("");
    close.resolve(false);
    await Promise.all([first, review]);
  }
});

it("discards a kept review's delayed inventory after newer eligibility is published", async () => {
  const f = fixture();
  const locked = tree("locked", { locked: true });
  f.trees([locked]);
  expect((await f.scan()).mergedCount).toBe(0);

  const started = Promise.withResolvers<undefined>();
  const inventory = Promise.withResolvers<Worktree[]>();
  f.deps.inventory.mockImplementationOnce(() => {
    started.resolve(undefined);
    return inventory.promise;
  });
  f.advance();
  await f.owner.reviewMerged(repository, async (request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing review");
    const feed = request.feed;
    await started.promise;
    expect(feed.current().stage).toBe("checking");
    f.trees([locked, tree("newly-locked", { locked: true }), tree("eligible")]);
    expect((await f.scan()).mergedCount).toBe(1);
    inventory.resolve([locked]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.deps.onChange).toHaveBeenCalledTimes(2);
    expect(f.inventory().mergedCount).toBe(1);
    expect(feed.current()).toMatchObject({
      stage: "ready",
      progress: {
        items: [
          { branch: "locked", reason: "unavailable" },
          { branch: "newly-locked", reason: "unavailable" },
        ],
      },
    });
    return false;
  });
});

it("shows the newest eligibility before the kept review's superseded scan settles", async () => {
  const f = fixture();
  const locked = tree("locked", { locked: true });
  const dirty = tree("dirty");
  f.trees([locked, dirty]);
  f.worktrees.changes.mockImplementation((_repository, path) =>
    Promise.resolve(path === dirty.path ? " M tracked.txt\0" : ""),
  );
  expect((await f.scan()).mergedCount).toBe(0);

  const started = Promise.withResolvers<undefined>();
  const status = Promise.withResolvers<string>();
  f.worktrees.cleanupStatus.mockImplementationOnce(() => {
    started.resolve(undefined);
    return status.promise;
  });
  f.advance();
  await f.owner.reviewMerged(repository, async (request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing review");
    const feed = request.feed;
    await started.promise;
    expect(feed.current().stage).toBe("checking");
    f.trees([{ ...locked, locked: false }, dirty]);
    expect((await f.scan()).mergedCount).toBe(1);
    try {
      await vi.waitFor(() => {
        expect(feed.current().stage).toBe("ready");
      });
    } finally {
      status.resolve(" M tracked.txt\0");
    }
    expect(feed.current().progress.items).toMatchObject([
      { branch: "dirty", reason: "uncommitted changes" },
    ]);
    return false;
  });
});

it.each(["success", "failure", "inventory failure", "no linked worktrees"] as const)(
  "refreshes expired eligibility for the panel and kept review (%s)",
  async (outcome) => {
    const f = fixture();
    f.worktrees.mergedCommit.mockResolvedValueOnce(false);
    expect((await f.scan()).mergedCount).toBe(0);
    f.advance();
    f.owner.refreshMergeEligibility(repository);
    expect(f.deps.refresh).toHaveBeenCalledOnce();
    if (outcome === "failure")
      f.worktrees.mergedDefault.mockRejectedValueOnce(new Error("offline"));
    if (outcome === "inventory failure")
      f.deps.inventory.mockRejectedValueOnce(new Error("unavailable"));
    if (outcome === "no linked worktrees") f.trees([tree("main", { path: repository })]);
    await f.owner.reviewMerged(repository, async (request) => {
      if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing review");
      const feed = request.feed;
      expect(feed.current().stage).toBe("checking");
      await vi.waitFor(() => {
        expect(feed.current()).toMatchObject(
          outcome === "success" || outcome === "no linked worktrees"
            ? { stage: "ready", progress: { items: [], total: 0 } }
            : { error: "fetch failed" },
        );
      });
      return false;
    });
    if (outcome === "success") expect(f.inventory().mergedCount).toBe(1);
    if (outcome === "failure") expect(f.inventory().mergedError).toBe("offline");
    if (outcome === "no linked worktrees") {
      expect(f.inventory().mergedCount).toBeUndefined();
      expect(f.worktrees.mergedDefault).toHaveBeenCalledOnce();
    }
  },
);

it.each(["inventory", "main only", "repository removed", "shutdown"] as const)(
  "discards late scan publication after %s",
  async (change) => {
    const f = fixture();
    const fetch = Promise.withResolvers<string>();
    f.worktrees.mergedDefault.mockReturnValueOnce(fetch.promise);
    f.inventory();
    if (change === "inventory") {
      f.trees([tree("new")]);
      await f.scan();
    }
    if (change === "main only") {
      f.trees([tree("main", { path: repository })]);
      f.inventory();
    }
    if (change === "repository removed") await f.owner.removeRepository(repository);
    if (change === "shutdown") {
      f.close();
      await f.owner.dispose();
    }
    const calls = f.deps.onChange.mock.calls.length;
    fetch.resolve("base");
    await vi.waitFor(() => {
      expect(f.worktrees.mergedCommit).toHaveBeenCalled();
    });
    // Drain promise publication without an elapsed-time delay.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.deps.onChange).toHaveBeenCalledTimes(calls);
  },
);

it("plans fixed skip reasons for protected and unavailable checkouts", async () => {
  const f = fixture();
  f.trees([
    tree("main", { path: repository }),
    tree("bare", { bare: true }),
    tree("locked", { locked: true }),
    tree("prunable", { prunable: true }),
    tree("detached", { branch: null }),
    tree("running"),
    tree("resume"),
    tree("dirty"),
    tree("unmerged"),
    tree("status-error"),
    tree("identity-error"),
    tree("ok"),
  ]);
  f.rows([
    row("running", { worktree: tree("running").path }),
    row("resume", { worktree: tree("resume").path, kind: "agent", conversationId: "conversation" }),
  ]);
  f.deps.exitCode.mockImplementation((id) => (id === "running" ? undefined : 0));
  f.worktrees.changes.mockImplementation((_repo, path) =>
    path === tree("status-error").path
      ? Promise.reject(new Error("status"))
      : Promise.resolve(path === tree("dirty").path ? "dirty" : ""),
  );
  f.worktrees.mergedCommit.mockImplementation((_repo, candidate) =>
    Promise.resolve(candidate.branch !== "unmerged"),
  );
  f.worktrees.removalIdentity.mockImplementation((_repo, path) =>
    path === tree("identity-error").path
      ? Promise.reject(new Error("identity"))
      : Promise.resolve("identity"),
  );
  await f.scan();
  const confirm: ConfirmWorkspace = (request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
    expect(request.feed.current().progress.items.map((item) => item.reason)).toEqual([
      "main checkout",
      "main checkout",
      "unavailable",
      "unavailable",
      "unavailable",
      "running",
      "resumable conversation",
      "uncommitted changes",
      "not merged",
      "unavailable",
      "unavailable",
      undefined,
    ]);
    return Promise.resolve(false);
  };
  await f.startCleanup(confirm);
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it("reuses a fresh plan, fetches on approval, retains locks through branch deletion, and reopens hidden results", async () => {
  const f = fixture();
  await f.scan();
  const branches = Promise.withResolvers<readonly string[]>();
  f.worktrees.deleteMergedBranches.mockReturnValueOnce(branches.promise);
  const work = f.run(async () => {
    await vi.waitFor(() => {
      expect(f.worktrees.deleteMergedBranches).toHaveBeenCalledOnce();
    });
    expect(f.locks.has("feature")).toBe(true);
    expect(f.worktrees.mergedDefault).toHaveBeenCalledTimes(2); // background plus approval
    f.trees([]);
    expect(f.inventory().removedWorktrees).toMatchObject([{ branch: "feature", removed: true }]);
    expect(f.inventory().cleanup?.phase).toBe("remove");
    // Hide before the transaction finishes, preserving the completion checklist.
    setImmediate(() => {
      branches.resolve([]);
    });
  });
  await work;
  expect(f.locks.size).toBe(0);
  const fetches = f.worktrees.mergedDefault.mock.calls.length;
  const cleanupId = f.inventory().cleanup?.id;
  if (!cleanupId) throw new Error("Missing cleanup ID");
  await f.owner.deleteMerged(
    repository,
    (request) => {
      if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
      expect(request.feed.current().progress.phase).toBe("finished");
      request.feed.dismissResults?.();
      return Promise.resolve(true);
    },
    { cleanupId },
  );
  expect(f.worktrees.mergedDefault).toHaveBeenCalledTimes(fetches);
  expect(f.inventory().cleanup).toBeUndefined();
});

it("ignores a board's stale cleanup results after another board dismisses the run", async () => {
  const f = fixture();
  await f.run();
  const cleanupId = f.inventory().cleanup?.id;
  if (!cleanupId) throw new Error("Missing cleanup ID");
  const boardB = { cleanupId };
  let feed: CleanupFeed | undefined;
  const boardA = vi.fn<ConfirmWorkspace>((request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
    expect(request.feed.current().progress.phase).toBe("finished");
    feed = request.feed;
    expect(feed.preparePresentation?.()).toBe(true);
    feed.dismissResults?.();
    return Promise.resolve(true);
  });
  await f.owner.deleteMerged(repository, boardA, { cleanupId });
  expect(boardA).toHaveBeenCalledOnce();
  expect(feed?.preparePresentation?.()).toBe(false);
  expect(f.inventory().cleanup).toBeUndefined();

  const stale = vi.fn<ConfirmWorkspace>(() => Promise.resolve(false));
  const fetches = f.worktrees.mergedDefault.mock.calls.length;
  await f.owner.deleteMerged(repository, stale, boardB);
  expect(stale).not.toHaveBeenCalled();
  expect(f.worktrees.mergedDefault).toHaveBeenCalledTimes(fetches);
  await f.run();
  const replacement = f.inventory().cleanup?.id;
  expect(replacement).toBeDefined();
  await f.owner.deleteMerged(repository, stale, boardB);
  expect(stale).not.toHaveBeenCalled();
  expect(f.inventory().cleanup?.id).toBe(replacement);
});

function cleanupPresentation() {
  const opened = Promise.withResolvers<CleanupFeed>();
  const answer = Promise.withResolvers<boolean>();
  const confirm: ConfirmWorkspace = (request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
    opened.resolve(request.feed);
    return answer.promise;
  };
  return { opened: opened.promise, answer, confirm };
}

it("revokes a queued replacement approval before releasing the repository", async () => {
  const f = fixture();
  await f.startCleanup(() => Promise.resolve(true));
  const previous = f.inventory().cleanup?.id;
  const replacement = cleanupPresentation();
  const preparing = f.startCleanup(replacement.confirm);
  await cleanupReady(await replacement.opened);

  const queued = cleanupPresentation();
  const reopening = f.startCleanup(queued.confirm);
  const stale = await queued.opened;
  replacement.answer.resolve(false);
  await preparing;

  const fetches = f.worktrees.mergedDefault.mock.calls.length;
  stale.act();
  queued.answer.resolve(true);
  await reopening;
  expect(stale.preparePresentation?.()).toBe(false);
  expect(f.worktrees.mergedDefault).toHaveBeenCalledTimes(fetches);
  expect(f.worktrees.removeWorktree).toHaveBeenCalledOnce();
  expect(stale.current().progress.stopped).toBe(true);
  expect(f.inventory().cleanup?.id).toBe(previous);
});

it("restores the previous checklist after a replacement fetch fails before approval", async () => {
  const f = fixture();
  await f.startCleanup(() => Promise.resolve(true));
  const previous = f.inventory().cleanup;
  const fetch = Promise.withResolvers<string>();
  f.worktrees.mergedDefault.mockReturnValueOnce(fetch.promise);
  const dialog = cleanupPresentation();
  const replacing = f.startCleanup(dialog.confirm);
  const feed = await dialog.opened;
  const failed = Promise.withResolvers<undefined>();
  const unsubscribe = feed.subscribe(() => {
    if (feed.current().error) failed.resolve(undefined);
  });
  fetch.reject(new Error("offline"));
  await failed.promise;
  unsubscribe();
  feed.dismissResults?.();
  dialog.answer.resolve(false);
  await replacing;

  expect(previous?.phase).toBe("finished");
  expect(f.inventory().cleanup).toEqual(previous);
  expect(f.worktrees.removeWorktree).toHaveBeenCalledOnce();
});

it("records Done for the exact checklist while a replacement owns the repository", async () => {
  const f = fixture();
  await f.startCleanup(() => Promise.resolve(true));
  const cleanupId = f.inventory().cleanup?.id;
  if (!cleanupId) throw new Error("Missing results");
  const results = cleanupPresentation();
  const reviewing = f.owner.deleteMerged(repository, results.confirm, { cleanupId });
  const previous = await results.opened;
  expect(previous.preparePresentation?.()).toBe(true);
  const replacement = cleanupPresentation();
  const preparing = f.startCleanup(replacement.confirm);
  await cleanupReady(await replacement.opened);

  previous.dismissResults?.();
  results.answer.resolve(false);
  await reviewing;
  replacement.answer.resolve(false);
  await preparing;
  expect(f.inventory().cleanup).toBeUndefined();
});

it.each([
  "branch",
  "head",
  "missing",
  "identity",
  "running",
  "dirty",
  "unmerged",
  "remove",
  "branches",
] as const)(
  "revalidates approved plans and releases retained locks on %s failure",
  async (failure) => {
    const f = fixture();
    await f.scan();
    if (failure === "branch") f.trees([tree("other", { path: tree().path })]);
    if (failure === "head") f.trees([tree("feature", { head: "changed" })]);
    if (failure === "missing") f.trees([]);
    if (failure === "identity") f.worktrees.removalIdentity.mockResolvedValue("changed");
    if (failure === "running") {
      f.rows([row()]);
      f.deps.exitCode.mockReturnValue(undefined);
    }
    if (failure === "dirty") f.worktrees.changes.mockResolvedValue("dirty");
    if (failure === "unmerged") f.worktrees.mergedCommit.mockResolvedValue(false);
    if (failure === "remove") f.worktrees.removeWorktree.mockRejectedValueOnce(new Error("remove"));
    if (failure === "branches")
      f.worktrees.deleteMergedBranches.mockRejectedValueOnce(new Error("refs"));
    await f.run();
    const item = f.inventory().cleanup?.items[0];
    expect(item).toMatchObject(
      failure === "branches"
        ? { state: "removed", reason: "branch kept" }
        : failure === "remove"
          ? { state: "error", reason: "removal failed" }
          : { state: "kept" },
    );
    expect(f.locks.size).toBe(0);
  },
);

it("drains superseded scans before deletion, suppresses new scans while pending, and drains active runs at shutdown", async () => {
  const f = fixture();
  const old = Promise.withResolvers<string>();
  f.worktrees.mergedDefault.mockReturnValueOnce(old.promise);
  f.inventory();
  f.trees([tree("feature", { head: "new" })]);
  await f.scan();
  const remove = Promise.withResolvers<undefined>();
  f.worktrees.removeWorktree.mockReturnValueOnce(remove.promise);
  const work = f.run(async (feed) => {
    expect(feed.current().progress.phase).toBe("fetch");
    const fetches = f.worktrees.mergedDefault.mock.calls.length;
    f.advance();
    f.inventory();
    expect(f.worktrees.mergedDefault).toHaveBeenCalledTimes(fetches);
    await f.startCleanup((request) => {
      expect(request.kind === "merged-worktrees" && request.feed).toBe(feed);
      return Promise.resolve(false);
    });
    expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
    old.resolve("old");
    await vi.waitFor(() => {
      expect(f.worktrees.removeWorktree).toHaveBeenCalledOnce();
    });
    f.close();
    let disposed = false;
    const disposing = f.owner.dispose().then(() => {
      disposed = true;
    });
    expect(disposed).toBe(false);
    expect(feed.current().progress.stopped).toBe(true);
    remove.resolve(undefined);
    await disposing;
    expect(disposed).toBe(true);
  });
  await work;
  expect(f.inventory().cleanup).toBeUndefined();
  expect(f.locks.size).toBe(0);
});

it.each(["preparation", "approval"] as const)(
  "refuses cleanup after %s fetch failure",
  async (stage) => {
    const f = fixture();
    if (stage === "approval") await f.scan();
    f.worktrees.mergedDefault.mockRejectedValueOnce(new Error("offline"));
    await f.startCleanup(async (request) => {
      if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
      await vi.waitFor(() => {
        expect(request.feed?.current().stage).not.toBe("checking");
      });
      return true;
    });
    expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
    expect(f.locks.size).toBe(0);
  },
);

it("holds repository reservation during confirmation and releases it after cancellation or failed persistence", async () => {
  const f = fixture();
  const answer = Promise.withResolvers<boolean>();
  const confirm = vi.fn(() => answer.promise);
  const first = f.owner.removeRepository(repository, confirm);
  await vi.waitFor(() => {
    expect(confirm).toHaveBeenCalledOnce();
  });
  await expect(f.owner.removeRepository(repository)).rejects.toThrow("busy");
  expect(f.releaseRepository).not.toHaveBeenCalled();
  answer.resolve(false);
  await first;
  expect(f.releaseRepository).toHaveBeenCalledOnce();
  f.worktrees.removeRepository.mockRejectedValueOnce(new Error("storage"));
  await expect(f.owner.removeRepository(repository)).rejects.toThrow("storage");
  expect(f.releaseRepository).toHaveBeenCalledTimes(2);
  await f.owner.removeRepository(repository);
  expect(f.releaseRepository).toHaveBeenCalledTimes(3);
});

it("reviews bounded untracked paths and removes detached candidates with the new guards", async () => {
  const f = fixture();
  f.trees([
    tree("review-a", { branch: null }),
    tree("review-b", { branch: null }),
    tree("screenshots"),
  ]);
  const changes = Array.from(
    { length: 60 },
    (_, index) => `?? screenshot-${String(index)}.png\0`,
  ).join("");
  f.worktrees.changes.mockImplementation((_repo, path) =>
    Promise.resolve(path.endsWith("screenshots") ? changes : ""),
  );
  f.worktrees.cleanupChanges.mockImplementation((_repo, path) =>
    Promise.resolve(path.endsWith("screenshots") ? changes : ""),
  );
  await f.run((feed) => {
    const reviewed = feed.current().progress.items.find((item) => item.branch === "screenshots");
    expect(reviewed?.changes?.split("\0")).toHaveLength(50);
    expect(reviewed?.changes).toContain("screenshot-49.png");
    expect(reviewed?.changes).not.toContain("screenshot-50.png");
  });
  expect(f.worktrees.removeWorktree).toHaveBeenCalledTimes(3);
  expect(f.worktrees.removeWorktree).toHaveBeenCalledWith(
    repository,
    "/trees/screenshots",
    true,
    "identity",
    expect.any(Function),
  );
  expect(f.worktrees.cleanupChanges).toHaveBeenCalled();
  expect(f.locks.size).toBe(0);
  expect(f.worktrees.deleteMergedBranches).toHaveBeenCalledWith(repository, [
    { branch: "screenshots", head: "abc" },
  ]);
});

it("refuses an untracked snapshot that changes before group approval", async () => {
  const f = fixture();
  f.worktrees.changes.mockResolvedValue("?? first.png\0");
  f.worktrees.cleanupChanges.mockResolvedValue("?? first.png\0");
  await f.scan();
  await f.startCleanup((request) => {
    if (request.kind !== "merged-worktrees" || !request.feed) throw new Error("Missing feed");
    f.worktrees.changes.mockResolvedValue("?? second.png\0");
    f.worktrees.cleanupChanges.mockResolvedValue("?? second.png\0");
    return Promise.resolve(true);
  });
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it.each(["idle", "exited session", "changed during preview shutdown"])(
  "checks the approved group cleanup snapshot at each removal boundary: %s",
  async (scenario) => {
    const f = fixture();
    if (scenario === "exited session") f.rows([row()]);
    await f.scan();
    f.worktrees.cleanupStatus.mockClear();
    if (scenario === "changed during preview shutdown") {
      f.deps.prepareWorktreeRemoval.mockImplementationOnce(() => {
        f.worktrees.cleanupStatus.mockResolvedValue(" M saved.txt\0");
        return Promise.resolve(() => {});
      });
    }
    const deleted = vi.fn();
    f.worktrees.removeWorktree.mockImplementation(
      async (_repo, _path, _force, _identity, beforeRemove) => {
        await beforeRemove?.();
        deleted();
      },
    );
    await f.run();
    expect(f.worktrees.cleanupStatus).toHaveBeenCalledTimes(scenario === "exited session" ? 4 : 2);
    expect(f.deps.stop).toHaveBeenCalledTimes(scenario === "exited session" ? 1 : 0);
    if (scenario === "changed during preview shutdown") {
      expect(deleted).not.toHaveBeenCalled();
      expect(f.inventory().cleanup?.items[0]).toMatchObject({ state: "error" });
    } else {
      expect(deleted).toHaveBeenCalledOnce();
      expect(f.inventory().cleanup?.items[0]).toMatchObject({ state: "removed" });
    }
  },
);

it("keeps an exited session when the approved checkout changes during merge proof", async () => {
  const f = fixture();
  f.rows([row()]);
  await f.scan();
  f.worktrees.mergedCommit.mockImplementationOnce(() => {
    f.worktrees.cleanupStatus.mockResolvedValue(" M saved.txt\0");
    return Promise.resolve(true);
  });
  await f.run();
  expect(f.deps.stop).not.toHaveBeenCalled();
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
  expect(f.inventory().cleanup?.items[0]).toMatchObject({
    state: "kept",
    reason: "worktree changed",
  });
});

it.each([
  "clean",
  "other-session",
  "new-session",
  "busy-operation",
  "running",
  "identity",
  "missing",
  "unavailable",
  "lost-proof",
  "resource-release",
])("review exception remains narrow: %s", async (mode) => {
  const f = fixture();
  // Review failures must still ask when ordinary merged cleanup would approve.
  f.owner.configure(true);
  f.worktrees.reviewIdentity.mockReturnValue("identity");
  f.worktrees.canAutoRemoveReview.mockResolvedValue(true);
  f.rows([row("reviewer")]);
  if (mode === "other-session") f.rows([row("reviewer"), row("other")]);
  if (mode === "new-session")
    f.worktrees.canAutoRemoveReview.mockImplementation(() => {
      f.rows([row("reviewer"), row("other")]);
      return Promise.resolve(true);
    });
  if (mode === "busy-operation") f.locks.add("feature");
  if (mode === "running") f.deps.running.mockReturnValue(true);
  if (mode === "identity") f.worktrees.launchIdentity.mockResolvedValue("replacement");
  if (mode === "missing") f.trees([]);
  if (mode === "unavailable")
    f.worktrees.canAutoRemoveReview.mockRejectedValue(new Error("cannot inspect"));
  if (mode === "lost-proof")
    f.worktrees.canAutoRemoveReview.mockResolvedValueOnce(true).mockResolvedValue(false);
  if (mode === "resource-release")
    f.deps.prepareWorktreeRemoval.mockImplementation(() => {
      f.worktrees.canAutoRemoveReview.mockResolvedValue(false);
      return Promise.resolve(() => {});
    });
  // Exercise the service's final callback after resource release, before deletion.
  const deleted = vi.fn();
  f.worktrees.removeWorktree.mockImplementation(
    async (_repo, _path, _force, _identity, beforeRemove) => {
      await beforeRemove?.();
      deleted();
    },
  );
  const trusted = vi.fn((_branch: string, _changes: string) => Promise.resolve(false));
  const result = await f.owner
    .removeOwnedTree(
      repository,
      tree().path,
      "identity",
      (branch, changes, automatic) =>
        automatic ? Promise.resolve(true) : trusted(branch, changes),
      () => {},
      "reviewer",
    )
    .catch(() => false);
  expect(f.worktrees.canAutoRemove).not.toHaveBeenCalled();
  if (mode === "clean") {
    expect(result).toBe(true);
    expect(trusted).not.toHaveBeenCalled();
    expect(deleted).toHaveBeenCalledOnce();
  } else {
    expect(result).toBe(false);
    expect(trusted).toHaveBeenCalledOnce();
    expect(deleted).not.toHaveBeenCalled();
  }
});

it("removes a dormant remote child's process before deleting its local worktree", async () => {
  const f = fixture();
  f.rows([
    row("remote", {
      agent: "claude",
      kind: "agent",
      remote: true,
      dormant: true,
      placement: { kind: "remote", host: "saved-host" },
    }),
  ]);
  expect(await f.owner.removeIdleTree(repository, tree().path, accept)).toBe(true);
  expect(f.deps.kill).toHaveBeenCalledWith("remote", "saved-host");
  expect(f.events.indexOf("kill")).toBeLessThan(f.events.indexOf("remove"));
});
it.each([true, false])(
  "retains a dormant remote row and its checkout when cleanup cannot be established (saved alias: %s)",
  async (alias) => {
    const f = fixture();
    const remote = row("remote", {
      agent: "claude",
      kind: "agent",
      remote: true,
      dormant: true,
      ...(alias ? { placement: { kind: "remote" as const, host: "saved-host" } } : {}),
    });
    f.rows([remote]);
    f.deps.kill.mockRejectedValueOnce(new Error("private stderr"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(f.owner.removeIdleTree(repository, tree().path, accept)).rejects.toMatchObject({
      reason: "remote_host_unreachable",
    });
    expect(remote.remoteCleanup).toBe("unreachable");
    expect(f.events).not.toContain("remove");
    expect(f.events).not.toContain("forget");
    expect(log).toHaveBeenCalledWith("Remote child removal failed: remote_host_unreachable");
    log.mockRestore();
  },
);

it("joins owned removals before review, rejects another identity, and releases failures for retry", async () => {
  const f = fixture();
  const inventory = Promise.withResolvers<Worktree[]>();
  f.deps.inventory.mockReturnValueOnce(inventory.promise);
  const answer = Promise.withResolvers<boolean>();
  const confirm = vi.fn(() => answer.promise);
  const reviewing = vi.fn(async () => {});
  const first = f.owner.removeOwnedTree(repository, tree().path, "identity", confirm, () => {});
  expect(f.deps.checkoutHolds.busy(tree().path)).toBe(true);
  const joined = f.owner.removeOwnedTree(
    repository,
    tree().path,
    "identity",
    confirm,
    () => {},
    undefined,
    reviewing,
  );
  await expect(
    f.owner.removeOwnedTree(repository, tree().path, "replacement", confirm, () => {}),
  ).rejects.toMatchObject({ reason: "identity_changed" });
  inventory.resolve([tree()]);
  await vi.waitFor(() => {
    expect(confirm).toHaveBeenCalledOnce();
  });
  expect(reviewing).toHaveBeenCalledOnce();
  f.worktrees.removeWorktree.mockRejectedValueOnce(new Error("git failed"));
  const results = Promise.allSettled([first, joined]);
  answer.resolve(true);
  expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(f.deps.checkoutHolds.busy(tree().path)).toBe(false);
  expect(f.worktrees.removeWorktree).toHaveBeenCalledOnce();
  expect(await f.owner.removeOwnedTree(repository, tree().path, "identity", accept, () => {})).toBe(
    true,
  );
  expect(f.worktrees.removeWorktree).toHaveBeenCalledTimes(2);
});

it.each(["confirmation", "post-confirmation", "final deletion"])(
  "idle removal rechecks closing state at %s",
  async (stage) => {
    const f = fixture();
    const entry = row();
    f.rows([entry]);
    const close = () => {
      entry.closeState = "closing";
    };
    const effect = vi.fn();
    f.worktrees.removeWorktree.mockImplementation(
      async (_repo, _path, _force, _identity, validate) => {
        await validate?.();
        effect();
      },
    );
    if (stage === "confirmation")
      f.worktrees.changes.mockImplementationOnce(() => {
        close();
        return Promise.resolve("");
      });
    if (stage === "final deletion")
      f.deps.prepareWorktreeRemoval.mockImplementationOnce(() => {
        close();
        return Promise.resolve(() => {});
      });
    const confirm = vi.fn(() => {
      if (stage === "post-confirmation") close();
      return Promise.resolve(true);
    });
    await expect(f.owner.removeIdleTree(repository, tree().path, confirm)).rejects.toMatchObject({
      reason: "busy",
    });
    expect(effect).not.toHaveBeenCalled();
    if (stage === "confirmation") expect(confirm).not.toHaveBeenCalled();
  },
);
it.each([true, false])(
  "batches retained review checkout offers after closed PRs (approve: %s)",
  async (approved) => {
    const f = fixture();
    const one = tree("review-one", { branch: null });
    const two = tree("review-two", { branch: null });
    f.trees([one, two]);
    f.worktrees.reviewIdentity.mockReturnValue("identity");
    f.worktrees.changes.mockResolvedValue("?? review.png\0");
    // The real reservation key for a detached checkout is its path.
    const { RemovalReview } = await import("../../../../src/main/confirmations/removal-review");
    const pending = Promise.withResolvers<boolean>();
    const contents: DialogContent[] = [];
    const review = new RemovalReview(async (content) => {
      contents.push(content);
      await pending.promise;
      const feed = content.removalFeed;
      if (!feed) throw new Error("Missing removal feed");
      feed.select(feed.current().map((item) => item.id));
      return approved;
    });
    const dialog = vi.fn<NonNullable<Parameters<CleanupOwner["offerClosedReviews"]>[3]>>(
      (content, signal) => {
        if (!content.removal) throw new Error("Missing removal item");
        return review.request(content.removal.group, content.removal.item, signal);
      },
    );
    const pr = { number: 1115, state: "CLOSED" as const, checks: null };
    const offer = () => {
      f.owner.offerClosedReviews(repository, [one, two], () => pr, dialog);
    };
    offer();
    await vi.waitFor(() => {
      expect(dialog).toHaveBeenCalledTimes(2);
    });
    expect(contents).toHaveLength(1);
    expect(contents[0]?.removalFeed?.current()).toHaveLength(2);
    expect(contents[0]?.removalFeed?.current()[0]?.changes).toBe("?? review.png\0");
    offer();
    expect(dialog).toHaveBeenCalledTimes(2);
    pending.resolve(approved);
    await vi.waitFor(() => {
      expect(f.locks.size).toBe(0);
    });
    expect(f.worktrees.removeWorktree).toHaveBeenCalledTimes(approved ? 2 : 0);
    offer();
    expect(dialog).toHaveBeenCalledTimes(2);
    await f.owner.dispose();
  },
);

it.each([
  "open",
  "missing-pr",
  "ordinary",
  "running",
  "locked",
  "prunable",
  "bare",
  "main",
  "remote",
  "disposed",
])("does not offer retained review cleanup: %s", async (mode) => {
  const f = fixture();
  f.worktrees.reviewIdentity.mockReturnValue(mode === "ordinary" ? undefined : "identity");
  const candidate = tree("review", {
    ...(mode === "main" ? { path: repository } : {}),
    ...(mode === "locked" ? { locked: true } : {}),
    ...(mode === "prunable" ? { prunable: true } : {}),
    ...(mode === "bare" ? { bare: true } : {}),
    ...(mode === "remote" ? { host: "worker" } : {}),
  });
  f.rows(mode === "running" ? [row("live", { worktree: candidate.path })] : []);
  f.deps.running.mockReturnValue(true);
  if (mode === "disposed") await f.owner.dispose();
  const dialog = vi.fn(accept);
  f.owner.offerClosedReviews(
    repository,
    [candidate],
    () =>
      mode === "missing-pr"
        ? undefined
        : { number: 1, state: mode === "open" ? "OPEN" : "MERGED", checks: null },
    dialog,
  );
  await f.owner.dispose();
  expect(dialog).not.toHaveBeenCalled();
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it.each([
  "reopen",
  "missing-pr",
  "different-pr",
  "identity",
  "provenance",
  "session",
  "shutdown",
  "snapshot",
  "final-snapshot",
])("retained review approval revalidates before deletion: %s", async (mode) => {
  const f = fixture();
  f.worktrees.reviewIdentity.mockReturnValue("identity");
  let pr: BoardPullRequest | undefined = {
    number: 1,
    state: "MERGED",
    checks: null,
  };
  const dialog = vi.fn(() => {
    if (mode === "reopen") pr = { number: 1, state: "OPEN", checks: null };
    if (mode === "missing-pr") pr = undefined;
    if (mode === "different-pr") pr = { number: 2, state: "CLOSED", checks: null };
    if (mode === "identity") f.worktrees.launchIdentity.mockResolvedValue("replacement");
    if (mode === "provenance") f.worktrees.reviewIdentity.mockReturnValue(undefined);
    if (mode === "session") {
      f.rows([row()]);
      f.deps.running.mockReturnValue(true);
    }
    if (mode === "shutdown") f.close();
    if (mode === "snapshot") f.worktrees.changes.mockResolvedValue("?? late\0");
    return Promise.resolve(true);
  });
  if (mode === "final-snapshot")
    f.worktrees.removeWorktree.mockImplementation(
      async (_repo, _path, _force, _identity, validate) => {
        f.worktrees.changes.mockResolvedValue("?? late\0");
        await expect(validate?.()).rejects.toThrow("changes_changed");
        throw new Error("Removal refused");
      },
    );
  f.owner.offerClosedReviews(repository, [tree()], () => pr, dialog);
  await vi.waitFor(() => {
    expect(dialog).toHaveBeenCalledOnce();
  });
  await vi.waitFor(() => {
    expect(f.locks.size).toBe(0);
  });
  expect(f.worktrees.removeWorktree).toHaveBeenCalledTimes(mode === "final-snapshot" ? 1 : 0);
  await f.owner.dispose();
});

it("counts distinct raw paths and refuses a byte-only status change at the final removal check", async () => {
  const f = fixture();
  const snapshot = "D  file-\x80\0?? file-\x80\0?? file-\x81\0";
  f.worktrees.changes.mockResolvedValue(snapshot);
  const confirm = vi.fn(accept);
  f.worktrees.removeWorktree.mockImplementation(
    async (_repo, _path, _force, _identity, validate) => {
      f.worktrees.changes.mockResolvedValue(snapshot.replace("\x81", "\x82"));
      await validate?.();
    },
  );
  await expect(
    f.owner.removeReservedTree(repository, tree().path, "feature", confirm),
  ).rejects.toMatchObject({ reason: "changes_changed" });
  expect(confirm).toHaveBeenCalledWith("feature", "D  file-�\0?? file-�\0?? file-�\0", false, 2);
  expect(f.worktrees.changes).toHaveBeenLastCalledWith(
    repository,
    tree().path,
    "identity",
    "latin1",
  );
});

it("counts remote Git paths before display decoding and preserves rename records", () => {
  const status = [
    'R  "old -> name" -> "file-\\200"',
    ' D "file-\\200"',
    '?? "file-\\201"',
    '?? "tab\\tname"',
    "?? regular",
  ].join("\n");
  expect(remoteRemovalStatus(status, (path) => path)).toEqual({
    fileCount: 4,
    changes: "R  file-�\0old -> name\0 D file-�\0?? file-�\0?? tab\tname\0?? regular\0",
  });
  expect(() => remoteRemovalStatus('R  "unterminated', (path) => path)).toThrow(
    "Invalid remote worktree status",
  );
});

it("cancels pending retained-review offers on disposal and drains their reservations", async () => {
  const f = fixture();
  f.worktrees.reviewIdentity.mockReturnValue("identity");
  let signal: AbortSignal | undefined;
  const dialog = vi.fn((_content: DialogContent, current: AbortSignal) => {
    signal = current;
    return new Promise<boolean>((resolve) => {
      current.addEventListener(
        "abort",
        () => {
          resolve(false);
        },
        { once: true },
      );
    });
  });
  f.owner.offerClosedReviews(
    repository,
    [tree()],
    () => ({ number: 1, state: "CLOSED", checks: null }),
    dialog,
  );
  await vi.waitFor(() => {
    expect(dialog).toHaveBeenCalledOnce();
  });
  await f.owner.dispose();
  expect(signal?.aborted).toBe(true);
  expect(f.locks.size).toBe(0);
  expect(f.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it("retries unavailable inspection before an offer, but never a failed approved removal", async () => {
  const f = fixture();
  f.worktrees.reviewIdentity.mockReturnValue("identity");
  f.worktrees.launchIdentity.mockRejectedValueOnce(new Error("offline"));
  const dialog = vi.fn(accept);
  const offer = () => {
    f.owner.offerClosedReviews(
      repository,
      [tree()],
      () => ({ number: 1, state: "CLOSED", checks: null }),
      dialog,
    );
  };
  offer();
  await vi.waitFor(() => {
    expect(f.locks.size).toBe(0);
  });
  expect(dialog).not.toHaveBeenCalled();
  f.worktrees.removeWorktree.mockRejectedValue(new Error("failed removal"));
  offer();
  await vi.waitFor(() => {
    expect(dialog).toHaveBeenCalledOnce();
  });
  await vi.waitFor(() => {
    expect(f.locks.size).toBe(0);
  });
  offer();
  expect(dialog).toHaveBeenCalledOnce();
  await f.owner.dispose();
});
