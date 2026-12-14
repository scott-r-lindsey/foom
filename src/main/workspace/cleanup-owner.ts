import { LaunchFailure } from "../../shared/launch-failure";
import { RemovalError } from "../worktree-outcome";
import { removalStatus } from "./worktree-operations";
import type { CheckoutHold, CheckoutHolds } from "./worktree-reservations";
import { basename } from "node:path";
import { conversationId } from "../agents/conversation";
import { CleanupRun, KeptWorktree } from "./cleanup-run";
import type { CleanupCandidate } from "./cleanup-run";
import type { CleanupReason } from "../../shared/cleanup";
import type { BoardPullRequest } from "../../shared/forge";
import type { DialogContent } from "../../shared/confirmation";
import type { ConfirmWorkspace } from "../../shared/confirmation";
import type { Worktree } from "../../shared/worktrees";
import type { WorkspaceTerminal } from "../../shared/workspace";
import type { WorktreeService } from "./worktrees";

/** The full snapshot approved by the main-owned merged cleanup plan. */
export interface ApprovedCleanupSnapshot {
  changes: string;
  read: () => Promise<string>;
}

export interface CleanupOwnerDependencies {
  checkoutHolds: CheckoutHolds;
  worktrees: Pick<
    WorktreeService,
    | "changes"
    | "cleanupChanges"
    | "cleanupStatus"
    | "removalIdentity"
    | "launchIdentity"
    | "removeWorktree"
    | "pendingRemovalIdentity"
    | "retryPlannedRemoval"
    | "removeRepository"
    | "mergedDefault"
    | "mergedFetchTime"
    | "mergedCommit"
    | "deleteMergedBranches"
    | "reviewIdentity"
    | "canAutoRemoveReview"
    | "canAutoRemove"
  >;
  inventory: (repository: string) => Promise<readonly Worktree[]>;
  known: (repository: string) => void;
  withRepository: <T>(repository: string, work: () => Promise<T>) => Promise<T>;
  /** Validate before reserving, with the release kept synchronous after the last await. */
  reserveRepositoryRemoval: (repository: string, validate: () => void) => () => void;
  withWorktreeRemoval: (
    repository: string,
    worktree: string,
    confirm: (
      branch: string,
      changes: string,
      automatic?: boolean,
      fileCount?: number,
    ) => Promise<boolean>,
    revalidate?: () => void | Promise<void>,
    retainBranchLock?: (release: () => void) => void,
    autoApprove?: () => Promise<boolean>,
    approvedSnapshot?: ApprovedCleanupSnapshot,
    parentHold?: CheckoutHold,
    onRemoteRemoval?: ConfirmWorkspace["onRemoval"],
  ) => Promise<boolean>;
  terminals: () => readonly WorkspaceTerminal[];
  running: (id: string) => boolean;
  exitCode: (id: string) => number | undefined;
  stop: (id: string) => Promise<void>;
  exited: (id: string, code: number) => Promise<void>;
  kill: (id: string, remoteHost?: string) => Promise<void>;
  removed: (id: string) => void;
  worktreeRemoved?: (worktree: string) => Promise<void>;
  prepareWorktreeRemoval?: (worktree: string) => Promise<() => void>;
  closed: () => boolean;
  refresh: () => void;
  onChange?: () => void;
  now: () => number;
}

interface MergeEligibilitySnapshot {
  /** An absent plan represents a failed scan. */
  plan: readonly CleanupCandidate[] | undefined;
  fetchedAt: number | undefined;
}

interface MergeEligibility {
  generation: number;
  key: string | undefined;
  count: number;
  expires: number;
  pending?: { promise: Promise<void>; wake: () => void };
  completed: MergeEligibilitySnapshot | undefined;
  result: {
    canDeleteMerged: boolean;
    mergedCount?: number;
    mergedError?: string;
    mergedScanGeneration?: number;
  };
}

/** Main-owned cleanup plans, scans, runs and safe removal coordination. */
export class CleanupOwner {
  private autoRemoveMergedWorktrees = false;
  private readonly reviewOffers = new Set<string>();
  private readonly reviewOfferAbort = new AbortController();
  private readonly reviewOfferRuns = new Set<Promise<void>>();
  private readonly ownedRemovals = new Map<
    string,
    {
      identity: string;
      result: Promise<boolean>;
      reviewing: boolean;
      running: boolean;
      listeners: Set<(pending: boolean) => Promise<void>>;
    }
  >();
  private readonly cleanupRuns = new Map<string, CleanupRun>();
  private readonly dismissedCleanupRuns = new WeakSet<CleanupRun>();
  private readonly keptWorktreeReviews = new Map<string, CleanupRun>();
  private readonly mergeScans = new Map<string, Set<Promise<void>>>();
  private readonly mergeEligibility = new Map<string, MergeEligibility>();
  private mergeGeneration = 0;

  constructor(private readonly deps: CleanupOwnerDependencies) {}

  configure(autoRemoveMergedWorktrees: boolean): void {
    this.autoRemoveMergedWorktrees = autoRemoveMergedWorktrees;
  }

  /** Existing forge observations offer leftovers once per identity in this app lifetime. */
  offerClosedReviews(
    repository: string,
    trees: readonly Worktree[],
    read: (path: string) => BoardPullRequest | undefined,
    dialog: (content: DialogContent, signal: AbortSignal) => Promise<boolean>,
  ): void {
    if (this.deps.closed() || this.reviewOfferAbort.signal.aborted) return;
    for (const tree of trees) {
      const pr = read(tree.path);
      const identity = this.deps.worktrees.reviewIdentity(repository, tree.path);
      if (
        !identity ||
        !pr ||
        pr.state === "OPEN" ||
        tree.host ||
        tree.path === repository ||
        tree.bare ||
        tree.locked ||
        tree.prunable ||
        this.deps
          .terminals()
          .some(
            (entry) =>
              entry.worktree === tree.path &&
              (this.deps.running(entry.id) || entry.closeState === "closing"),
          )
      )
        continue;
      const key = JSON.stringify([repository, tree.path, identity]);
      if (this.reviewOffers.has(key)) continue;
      this.reviewOffers.add(key);
      let offered = false;
      const validateOffer = () => {
        this.reviewOfferAbort.signal.throwIfAborted();
        this.requireIdleWorktree(tree.path);
        const current = read(tree.path);
        if (
          this.deps.closed() ||
          !current ||
          current.number !== pr.number ||
          current.state === "OPEN" ||
          this.deps.worktrees.reviewIdentity(repository, tree.path) !== identity
        )
          throw new RemovalError("identity_changed");
      };
      const validate = async () => {
        validateOffer();
        if ((await this.deps.worktrees.launchIdentity(repository, tree.path)) !== identity)
          throw new RemovalError("identity_changed");
        validateOffer();
      };
      const run = this.deps
        .withWorktreeRemoval(
          repository,
          tree.path,
          async (branch, changes, _automatic, fileCount) => {
            await validate();
            offered = true;
            return dialog(
              {
                title: "Remove review worktrees?",
                accept: changes ? "Discard changes and remove" : "Remove worktree",
                removal: {
                  group: "retained-review-checkouts",
                  item: {
                    id: key,
                    branch,
                    path: tree.path,
                    changes,
                    pullRequest: pr,
                    ...(fileCount !== undefined ? { fileCount } : {}),
                  },
                },
              },
              this.reviewOfferAbort.signal,
            );
          },
          validate,
        )
        .then(
          () => {
            this.deps.refresh();
          },
          () => {
            // Retry inspection later if no offer could be made. Once presented,
            // never retry a declined or failed removal automatically.
            if (!offered) this.reviewOffers.delete(key);
          },
        )
        .finally(() => {
          this.reviewOfferRuns.delete(run);
        });
      this.reviewOfferRuns.add(run);
    }
  }

  async removeRepository(repository: string, confirm?: () => Promise<boolean>): Promise<void> {
    const checkSessions = () => {
      if (this.deps.terminals().some((entry) => entry.repository === repository))
        throw new Error("Close this repository's sessions first");
    };
    const release = this.deps.reserveRepositoryRemoval(repository, checkSessions);
    try {
      if (confirm && !(await confirm())) return;
      checkSessions();
      await this.deps.worktrees.removeRepository(repository);
      this.cleanupRuns.delete(repository);
      const review = this.keptWorktreeReviews.get(repository);
      this.keptWorktreeReviews.delete(repository);
      review?.stop();
      this.clearMergeEligibility(repository);
      this.deps.refresh();
    } finally {
      release();
    }
  }

  async removeOwnedTree(
    repository: string,
    worktree: string,
    identity: string,
    confirm: (
      branch: string,
      changes: string,
      automatic?: boolean,
      fileCount?: number,
    ) => Promise<boolean>,
    revalidate: () => void,
    closingId?: string,
    onReview?: (pending: boolean) => Promise<void>,
    parentHold?: CheckoutHold,
  ): Promise<boolean> {
    revalidate();
    const key = JSON.stringify([repository, worktree]);
    const pending = this.ownedRemovals.get(key);
    if (pending) {
      if (pending.identity !== identity) throw new RemovalError("identity_changed");
      if (onReview) {
        pending.listeners.add(onReview);
        if (pending.reviewing || pending.running) await onReview(pending.reviewing);
      }
      return pending.result;
    }
    this.requireNoClosingSession(worktree, closingId);
    const hold = this.deps.checkoutHolds.acquire(worktree, parentHold);
    if (!hold) throw new RemovalError("busy", "This worktree is busy");
    const listeners = new Set<(pending: boolean) => Promise<void>>(onReview ? [onReview] : []);
    const entry = {
      identity,
      result: Promise.resolve(false),
      reviewing: false,
      running: false,
      listeners,
    };
    const result = this.removeOwnedTreeOnce(
      repository,
      worktree,
      identity,
      async (branch, changes, automatic, fileCount) => {
        if (!automatic) {
          entry.reviewing = true;
          entry.running = false;
          await Promise.all([...listeners].map((listener) => listener(true)));
        }
        const accepted = await confirm(branch, changes, automatic, fileCount);
        if (accepted) {
          entry.reviewing = false;
          entry.running = true;
          await Promise.all([...listeners].map((listener) => listener(false)));
        }
        return accepted;
      },
      revalidate,
      closingId,
      hold,
    );
    entry.result = result;
    this.ownedRemovals.set(key, entry);
    try {
      return await result;
    } finally {
      this.ownedRemovals.delete(key);
      hold.release();
    }
  }

  private async removeOwnedTreeOnce(
    repository: string,
    worktree: string,
    identity: string,
    confirm: (
      branch: string,
      changes: string,
      automatic?: boolean,
      fileCount?: number,
    ) => Promise<boolean>,
    revalidate: () => void,
    closingId?: string,
    hold?: CheckoutHold,
  ): Promise<boolean> {
    const review = this.deps.worktrees.reviewIdentity(repository, worktree) !== undefined;
    const outcome = { reviewed: false };
    try {
      const tree = (await this.deps.inventory(repository)).find((item) => item.path === worktree);
      if (!tree) throw new RemovalError("not_found");
      if (tree.path === repository) throw new RemovalError("main_checkout");
      // removeTree holds the branch lock while it calls this, so no launch can slip in.
      const available = async () => {
        this.requireIdleWorktree(worktree, closingId);
        if ((await this.deps.worktrees.launchIdentity(repository, worktree)) !== identity)
          throw new RemovalError("identity_changed", "Worktree has changed");
        this.requireIdleWorktree(worktree, closingId);
        revalidate();
      };
      const removed = await this.deps.withWorktreeRemoval(
        repository,
        worktree,
        async (branch, changes, automatic = false, fileCount) => {
          await available();
          if (!automatic) outcome.reviewed = true;
          const accepted = await confirm(branch, changes, automatic, fileCount);
          if (accepted) await available();
          return accepted;
        },
        available,
        undefined,
        async () => {
          await available();
          if (review) {
            if (
              this.deps
                .terminals()
                .some((entry) => entry.worktree === worktree && entry.id !== closingId)
            )
              return false;
            const eligible = await this.deps.worktrees.canAutoRemoveReview(
              repository,
              worktree,
              identity,
            );
            await available();
            return (
              eligible &&
              !this.deps
                .terminals()
                .some((entry) => entry.worktree === worktree && entry.id !== closingId)
            );
          }
          if (!this.autoRemoveMergedWorktrees) return false;
          const eligible = await this.deps.worktrees.canAutoRemove(repository, worktree, identity);
          await available();
          return eligible && this.autoRemoveMergedWorktrees;
        },
        undefined,
        hold,
      );
      this.deps.refresh();
      return removed;
    } catch (error) {
      // An unavailable proof still gets trusted review. Approval cannot waive
      // a failed identity, membership, active-session or reservation guard.
      if (review && !outcome.reviewed) {
        revalidate();
        await confirm(worktree, "");
      }
      throw error;
    }
  }

  inventory(repository: string, worktrees: readonly Worktree[]) {
    const run = this.cleanupRuns.get(repository);
    return {
      removedWorktrees:
        run?.removedTrees.filter(
          (tree) => !worktrees.some((current) => current.path === tree.path),
        ) ?? [],
      ...this.cachedMergeEligibility(repository, worktrees),
      ...(run?.current().stage === "run" ? { cleanup: run.progress } : {}),
    };
  }

  async dispose(): Promise<void> {
    this.reviewOfferAbort.abort();
    for (const run of this.cleanupRuns.values()) run.stop();
    await Promise.all([
      ...this.reviewOfferRuns,
      ...[...this.cleanupRuns.values()].map((run) => run.settled()),
    ]);
    this.cleanupRuns.clear();
    this.keptWorktreeReviews.clear();
    for (const repository of this.mergeEligibility.keys()) this.clearMergeEligibility(repository);
  }
  private requireNoClosingSession(worktree: string, closingId?: string): void {
    if (
      this.deps
        .terminals()
        .some(
          (entry) =>
            entry.worktree === worktree && entry.closeState === "closing" && entry.id !== closingId,
        )
    )
      throw new RemovalError("busy", "This worktree is busy: a session is closing");
  }

  private requireIdleWorktree(worktree: string, closingId?: string): void {
    this.requireNoClosingSession(worktree, closingId);
    if (
      this.deps
        .terminals()
        .some((entry) => entry.worktree === worktree && this.deps.running(entry.id))
    )
      throw new RemovalError("busy", "A session is running in this worktree");
  }

  async removeIdleTree(
    repository: string,
    worktree: string,
    confirm: (branch: string, changes: string) => Promise<boolean>,
    onRemoteRemoval?: ConfirmWorkspace["onRemoval"],
  ): Promise<boolean> {
    this.requireIdleWorktree(worktree);
    return this.deps.withWorktreeRemoval(
      repository,
      worktree,
      (name, changes) => {
        this.requireIdleWorktree(worktree);
        return confirm(name, changes);
      },
      () => {
        this.requireIdleWorktree(worktree);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      onRemoteRemoval,
    );
  }

  /** Called with the shared branch reservation held by Workspace. */
  async removeReservedTree(
    repository: string,
    worktree: string,
    branch: string | null,
    confirm: (
      branch: string,
      changes: string,
      automatic?: boolean,
      fileCount?: number,
    ) => Promise<boolean>,
    revalidate?: () => void | Promise<void>,
    autoApprove?: () => Promise<boolean>,
    approvedSnapshot?: ApprovedCleanupSnapshot,
  ): Promise<boolean> {
    const entry = { repository, worktree, branch };
    const review = this.deps.worktrees.reviewIdentity(repository, worktree) !== undefined;
    const identity = await this.deps.worktrees.removalIdentity(entry.repository, entry.worktree);
    const readChanges =
      approvedSnapshot?.read ??
      (() => this.deps.worktrees.changes(repository, worktree, identity, "latin1"));
    let changes = approvedSnapshot?.changes ?? (await readChanges());
    let automatic = changes === "" && (await autoApprove?.()) === true;
    const present = (automatic = false) => {
      const name = entry.branch ?? entry.worktree;
      if (approvedSnapshot) return confirm(name, changes);
      const status = removalStatus(changes);
      return confirm(name, status.changes, automatic, status.fileCount);
    };
    if (!(await present(automatic))) return false;
    if (approvedSnapshot && (await readChanges()) !== changes)
      throw new KeptWorktree("worktree changed");
    await revalidate?.();
    if (!approvedSnapshot && !automatic && (await readChanges()) !== changes)
      throw new RemovalError("changes_changed");
    const entries = this.deps.terminals().filter((item) => item.worktree === entry.worktree);
    // Merge proof can await a forge lookup. Check again before stopping sessions.
    if (approvedSnapshot && entries.length > 0 && (await readChanges()) !== changes)
      throw new KeptWorktree("worktree changed");
    for (const item of entries) {
      if (item.remote) {
        const host = item.placement?.kind === "remote" ? item.placement.host : undefined;
        try {
          if (!host) throw new LaunchFailure("remote_host_unreachable");
          await this.deps.kill(item.id, host);
        } catch {
          item.remoteCleanup = "unreachable";
          this.deps.refresh();
          console.error("Remote child removal failed: remote_host_unreachable");
          throw new LaunchFailure("remote_host_unreachable");
        }
        continue;
      }
      if (item.dormant) continue;
      await this.deps.stop(item.id);
      await this.deps.exited(item.id, -1);
    }
    // Group cleanup already checked the approved snapshot before stopping
    // sessions. Repeat that pass if there was session work to settle.
    const recheckAfterSessions = !approvedSnapshot || entries.length > 0;
    if (recheckAfterSessions) {
      await revalidate?.();
      if (!automatic && (await readChanges()) !== changes)
        throw new RemovalError("changes_changed");
    }
    // Automatic approval awaits another policy check below. Ordinary confirmation
    // has no intervening work before the final revalidation, so do it only once.
    if (automatic) await revalidate?.();
    if (automatic && !(await autoApprove?.())) {
      automatic = false;
      changes = await readChanges();
      if (!(await present())) return false;
      await revalidate?.();
      if ((await readChanges()) !== changes) throw new RemovalError("changes_changed");
    }
    if (recheckAfterSessions) await revalidate?.();
    const release = await this.deps.prepareWorktreeRemoval?.(entry.worktree);
    try {
      await this.deps.worktrees.removeWorktree(
        entry.repository,
        entry.worktree,
        approvedSnapshot
          ? changes.split("\0").some((entry) => entry.startsWith("?? "))
          : changes.length > 0,
        identity,
        async () => {
          // Preview shutdown and the service's identity check both await external
          // work. Validate the approved snapshot after them, next to Git removal.
          await revalidate?.();
          if (automatic && review && !(await autoApprove?.())) {
            automatic = false;
            changes = await readChanges();
            if (!(await present())) throw new RemovalError("changes_changed");
            await revalidate?.();
          }
          if ((await readChanges()) !== changes) throw new RemovalError("changes_changed");
        },
      );
    } finally {
      release?.();
    }
    await this.deps.worktreeRemoved?.(entry.worktree);
    for (const item of entries) {
      if (!item.remote && !item.dormant) await this.deps.kill(item.id);
      this.deps.removed(item.id);
    }
    return true;
  }

  private sessionSkip(worktree: string): CleanupReason | undefined {
    const sessions = this.deps.terminals().filter((item) => item.worktree === worktree);
    if (sessions.some((item) => item.closeState === "closing")) return "unavailable";
    if (sessions.some((item) => this.deps.exitCode(item.id) === undefined)) return "running";
    if (sessions.some((item) => item.kind === "agent" && conversationId(item.conversationId)))
      return "resumable conversation";
    return undefined;
  }

  private async mergedPlan(repository: string, refresh: boolean, inventory?: readonly Worktree[]) {
    const trees = inventory ?? (await this.deps.inventory(repository));
    if (!trees.some((tree) => tree.path !== repository && !tree.bare))
      return { plan: [], fetchedAt: undefined };
    const base = await this.deps.worktrees.mergedDefault(repository, refresh);
    const fetchedAt = this.deps.worktrees.mergedFetchTime(repository);
    const plan = await Promise.all(
      trees.map(async (tree) => {
        let reason: CleanupReason | undefined;
        if (tree.removalFailed) {
          const retryIdentity = this.deps.worktrees.pendingRemovalIdentity(repository, tree.path);
          return retryIdentity
            ? { tree, reason: this.sessionSkip(tree.path), retryIdentity }
            : { tree, reason: "worktree changed" as const };
        }
        if (tree.path === repository || tree.bare) reason = "main checkout";
        else if (tree.host || tree.locked || tree.prunable) reason = "unavailable";
        else reason = this.sessionSkip(tree.path);
        let changes = "";
        if (!reason) {
          try {
            changes = await this.deps.worktrees.cleanupStatus(
              repository,
              tree.path,
              undefined,
              tree.head,
            );
            if (
              changes
                .split("\0")
                .some((entry) => entry && !entry.startsWith("?? ") && !entry.startsWith("!! "))
            )
              reason = "uncommitted changes";
            else if (tree.branch === null || changes) {
              // Existing clean branch cleanup keeps its established policy.
              if (
                (await this.deps.worktrees.cleanupChanges(
                  repository,
                  tree.path,
                  undefined,
                  tree.head,
                )) !== changes
              )
                reason = "worktree changed";
            }
            if (!reason && !(await this.deps.worktrees.mergedCommit(repository, tree, base)))
              reason = "not merged";
          } catch {
            reason = changes ? "uncommitted changes" : "unavailable";
          }
        }
        if (reason) return { tree, reason };
        try {
          return {
            tree,
            reason,
            changes,
            identity: await this.deps.worktrees.removalIdentity(repository, tree.path),
          };
        } catch {
          return { tree, reason: "unavailable" as const };
        }
      }),
    );
    return { plan, fetchedAt };
  }

  private registered(repository: string): boolean {
    if (this.deps.closed()) return false;
    try {
      this.deps.known(repository);
      return true;
    } catch {
      return false;
    }
  }

  private dismissResults(repository: string, run: CleanupRun): void {
    this.dismissedCleanupRuns.add(run);
    // A preparation failure still owns this slot until it can restore its predecessor.
    if (run.approved && this.cleanupRuns.get(repository) === run) {
      this.cleanupRuns.delete(repository);
      this.deps.refresh();
    }
  }

  async deleteMerged(
    repository: string,
    confirm: ConfirmWorkspace,
    { startNew, cleanupId }: { startNew?: true; cleanupId?: string } = {},
  ): Promise<void> {
    this.deps.known(repository);
    const existing = this.cleanupRuns.get(repository);
    if (
      existing &&
      (startNew ? existing.pending || !existing.approved : existing.id === cleanupId)
    ) {
      await confirm({
        kind: "merged-worktrees",
        subject: basename(repository),
        worktrees: [],
        feed: existing,
      });
      return;
    }
    if (!startNew) return;
    return this.deps.withRepository(repository, async () => {
      const releases = new Set<() => void>();
      let reserved = true;
      const current = (): boolean =>
        this.cleanupRuns.get(repository) === run && this.registered(repository);
      const requireReservation = () => {
        if (!reserved || this.cleanupRuns.get(repository) !== run)
          throw new KeptWorktree("unavailable");
        this.deps.known(repository);
      };
      const run = new CleanupRun({
        isCurrent: (): boolean => current() && !run.canceled && (reserved || !run.pending),
        dismissResults: () => {
          this.dismissResults(repository, run);
        },
        checkingCount: this.mergeEligibility.get(repository)?.count,
        fetchedAt: () => this.deps.worktrees.mergedFetchTime(repository),
        fetch: async () => {
          // Windows cannot remove a checkout while a background Git process uses it as cwd.
          // Include superseded scans too: their publication is discarded, but they still run.
          await Promise.all([...(this.mergeScans.get(repository) ?? [])]);
          requireReservation();
          const base = await this.deps.worktrees.mergedDefault(repository, true);
          requireReservation();
          return base;
        },
        changed: () => {
          this.deps.refresh();
        },
        branches: async (removed) => {
          try {
            requireReservation();
            return await this.deps.worktrees.deleteMergedBranches(
              repository,
              removed.flatMap(({ tree }) =>
                tree.branch && tree.head ? [{ branch: tree.branch, head: tree.head }] : [],
              ),
            );
          } finally {
            for (const release of releases) release();
            releases.clear();
          }
        },
        remove: async ({ tree, identity, changes = "", retryIdentity }, base) => {
          requireReservation();
          if (tree.removalFailed) {
            // The prior approved removal grants only the persisted identity-bound exception.
            // Do not route an unregistered folder through Git-based removal authorization.
            if (!retryIdentity) throw new KeptWorktree("worktree changed");
            const validateRetry = () => {
              if (
                this.deps.worktrees.pendingRemovalIdentity(repository, tree.path) !== retryIdentity
              )
                throw new KeptWorktree("worktree changed");
              this.requireIdleWorktree(tree.path);
              if (this.deps.terminals().some((entry) => entry.worktree === tree.path))
                throw new KeptWorktree("unavailable");
            };
            validateRetry();
            const hold = this.deps.checkoutHolds.acquire(tree.path);
            if (!hold) throw new KeptWorktree("unavailable");
            try {
              const release = await this.deps.prepareWorktreeRemoval?.(tree.path);
              try {
                requireReservation();
                validateRetry();
                await this.deps.worktrees.retryPlannedRemoval(retryIdentity);
                await this.deps.worktreeRemoved?.(tree.path);
              } finally {
                release?.();
              }
            } finally {
              hold.release();
            }
            return;
          }
          const readSnapshot = async () => {
            const status = await (tree.branch === null || changes
              ? this.deps.worktrees.cleanupChanges(repository, tree.path, identity, tree.head)
              : this.deps.worktrees.cleanupStatus(repository, tree.path, identity, tree.head));
            requireReservation();
            return status;
          };
          const revalidate = async () => {
            const current = (await this.deps.inventory(repository)).find(
              (item) => item.path === tree.path,
            );
            requireReservation();
            if (
              !current ||
              current.branch !== tree.branch ||
              current.head !== tree.head ||
              (await this.deps.worktrees.removalIdentity(repository, tree.path)) !== identity
            )
              throw new KeptWorktree("worktree changed");
            requireReservation();
            const reason = this.sessionSkip(tree.path);
            if (reason) throw new KeptWorktree(reason);
            // Re-read forge hints and local evidence; the displayed plan alone
            // never authorizes a later deletion.
            if (!(await this.deps.worktrees.mergedCommit(repository, current, base)))
              throw new KeptWorktree("not merged");
            requireReservation();
            const latestReason = this.sessionSkip(tree.path);
            if (latestReason) throw new KeptWorktree(latestReason);
          };
          await this.deps.withWorktreeRemoval(
            repository,
            tree.path,
            // The trusted checklist already approved the captured snapshot.
            () => Promise.resolve(true),
            revalidate,
            tree.branch === null
              ? undefined
              : (release) => {
                  releases.add(release);
                },
            undefined,
            { changes, read: readSnapshot },
          );
        },
      });
      this.cleanupRuns.set(repository, run);
      const cached = this.mergeEligibility.get(repository);
      const plan =
        cached && !cached.pending && this.deps.now() < cached.expires
          ? cached.completed?.plan
          : undefined;
      // Open checking right away. Observe both the plan and dialog even if either rejects.
      const prepare = plan
        ? Promise.resolve()
        : this.mergedPlan(repository, true).then(
            ({ plan }) => {
              if (run.isCurrent()) run.ready(plan);
            },
            () => {
              if (run.isCurrent()) run.failed();
            },
          );
      if (plan) run.ready(plan);
      try {
        const answer = confirm({
          kind: "merged-worktrees",
          subject: basename(repository),
          worktrees: [],
          feed: run,
        }).then((accepted) => {
          if (!accepted) run.cancelBeforeApproval();
          return accepted;
        });
        const [, accepted] = await Promise.all([prepare, answer]);
        if (accepted) run.act();
      } finally {
        // A queued board may still have the feed. Revoke approval before awaiting settlement.
        run.cancelBeforeApproval();
        try {
          try {
            await prepare;
          } finally {
            await run.settled();
          }
        } finally {
          reserved = false;
          if (this.cleanupRuns.get(repository) === run && !run.approved) {
            if (existing && !this.dismissedCleanupRuns.has(existing) && this.registered(repository))
              this.cleanupRuns.set(repository, existing);
            else this.cleanupRuns.delete(repository);
            this.deps.refresh();
          }
        }
      }
    });
  }

  refreshMergeEligibility(repository: string): void {
    const cached = this.mergeEligibility.get(repository);
    if (cached && this.deps.now() >= cached.expires) this.deps.refresh();
  }

  async reviewMerged(repository: string, confirm: ConfirmWorkspace): Promise<void> {
    this.deps.known(repository);
    if (this.keptWorktreeReviews.has(repository)) return;
    const cached = this.mergeEligibility.get(repository);
    // Null denotes a review that is still checking. Undefined is a completed empty review.
    let displayed: MergeEligibilitySnapshot | undefined | null = null;
    const current = (): boolean =>
      this.keptWorktreeReviews.get(repository) === review && this.registered(repository);
    let following = false;
    const show = (snapshot: MergeEligibilitySnapshot | undefined) => {
      displayed = snapshot;
      if (snapshot && !snapshot.plan) review.failed();
      else review.ready(snapshot?.plan ?? []);
    };
    const followEligibility = async (refreshExpired = false) => {
      if (following) return;
      following = true;
      try {
        let entry = this.mergeEligibility.get(repository);
        if (
          refreshExpired &&
          (!entry || this.deps.now() >= entry.expires) &&
          !this.cleanupRuns.get(repository)?.pending
        ) {
          entry = this.startMergeEligibility(repository);
        }
        while (current() && entry?.pending) {
          // A replacement wakes readers before the superseded scan finishes.
          await entry.pending.promise;
          entry = this.mergeEligibility.get(repository);
        }
        if (current() && displayed !== entry?.completed) show(entry?.completed);
      } catch {
        if (current()) review.failed();
      } finally {
        following = false;
      }
    };
    const review = new CleanupRun({
      reviewOnly: true,
      checkingCount: cached?.count,
      fetchedAt: () => displayed?.fetchedAt,
      changed: () => {},
      isCurrent: current,
      waitForPresentation: async () => {
        // Reuse a completed snapshot while its refresh runs. On a cold request,
        // wait for that first result before handing off to the trusted window.
        if (!cached?.completed) await initial;
      },
      preparePresentation: () => {
        const entry = this.mergeEligibility.get(repository);
        const snapshot = entry?.completed;
        if (!snapshot || snapshot.plan?.some((item) => !item.reason)) return false;
        if (snapshot !== displayed) show(snapshot);
        if (entry.pending) void followEligibility();
        return true;
      },
    });
    this.keptWorktreeReviews.set(repository, review);
    let initial: Promise<void>;
    try {
      initial = followEligibility(true);
      const answer = confirm({
        kind: "merged-worktrees",
        subject: basename(repository),
        worktrees: [],
        feed: review,
      });
      await answer;
    } finally {
      if (this.keptWorktreeReviews.get(repository) === review)
        this.keptWorktreeReviews.delete(repository);
    }
  }

  /** Never let remote discovery hold up local inventory or session publication. */
  private cachedMergeEligibility(repository: string, worktrees: readonly Worktree[]) {
    if (this.cleanupRuns.get(repository)?.pending)
      return this.mergeEligibility.get(repository)?.result ?? { canDeleteMerged: false };
    if (this.deps.closed() || !worktrees.some((tree) => tree.path !== repository && !tree.bare)) {
      this.clearMergeEligibility(repository);
      return { canDeleteMerged: false };
    }
    const key = this.mergeEligibilityKey(worktrees);
    const cached = this.mergeEligibility.get(repository);
    if (cached?.key === key && this.deps.now() < cached.expires) return cached.result;
    return this.startMergeEligibility(repository, { worktrees, key }).result;
  }

  private mergeEligibilityKey(worktrees: readonly Worktree[]): string {
    return JSON.stringify(worktrees.map((tree) => [tree, this.sessionSkip(tree.path)]));
  }

  private clearMergeEligibility(repository: string): void {
    this.mergeEligibility.get(repository)?.pending?.wake();
    this.mergeEligibility.delete(repository);
  }

  private startMergeEligibility(
    repository: string,
    inventory?: { worktrees: readonly Worktree[]; key: string },
  ): MergeEligibility {
    const cached = this.mergeEligibility.get(repository);
    let wake = () => {};
    const promise = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const entry: MergeEligibility = {
      generation: ++this.mergeGeneration,
      key: inventory?.key,
      count: inventory?.worktrees.length ?? cached?.count ?? 0,
      expires: Number.POSITIVE_INFINITY,
      pending: { promise, wake },
      completed: cached?.completed,
      // Keep publishing the completed result until the replacement scan settles.
      result: cached?.result ?? { canDeleteMerged: false },
    };
    this.mergeEligibility.set(repository, entry);
    cached?.pending?.wake();
    const isCurrent = () =>
      this.mergeEligibility.get(repository)?.generation === entry.generation &&
      this.registered(repository);
    const publish = (result: MergeEligibility["result"]) => {
      entry.result = { ...result, mergedScanGeneration: entry.generation };
      entry.expires = this.deps.now() + 60_000;
      this.deps.onChange?.();
    };
    const readPlan = async () => {
      if (inventory) return this.mergedPlan(repository, false, inventory.worktrees);
      const worktrees = await this.deps.inventory(repository);
      if (!isCurrent()) return { plan: [], fetchedAt: undefined };
      this.deps.known(repository);
      if (!worktrees.some((tree) => tree.path !== repository && !tree.bare)) {
        this.clearMergeEligibility(repository);
        return { plan: [], fetchedAt: undefined };
      }
      entry.key = this.mergeEligibilityKey(worktrees);
      entry.count = worktrees.length;
      return this.mergedPlan(repository, false, worktrees);
    };
    const scans = this.mergeScans.get(repository) ?? new Set<Promise<void>>();
    this.mergeScans.set(repository, scans);
    const scan: Promise<void> = readPlan()
      .then(
        ({ plan, fetchedAt }) => {
          if (!isCurrent()) return;
          entry.completed = { plan, fetchedAt };
          publish({
            canDeleteMerged: plan.some((item) => !item.reason),
            mergedCount: plan.filter((item) => !item.reason).length,
          });
        },
        (error: unknown) => {
          if (!isCurrent()) return;
          entry.completed = { plan: undefined, fetchedAt: undefined };
          publish({
            canDeleteMerged: false,
            mergedError: error instanceof Error ? error.message : String(error),
          });
        },
      )
      .finally(() => {
        delete entry.pending;
        wake();
        scans.delete(scan);
        if (scans.size === 0) this.mergeScans.delete(repository);
      });
    scans.add(scan);
    return entry;
  }
}
