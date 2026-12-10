import { randomUUID } from "node:crypto";
import type { WorkspaceTerminal } from "../../shared/workspace";
import type { ReviewState } from "../../shared/review";
import type { Operations } from "./operations";
import type { Operation, Principal } from "./types";
import type { OrchestrationHost } from "./orchestration.d";
import type { AuthorizedChild, FinishedChildAuthority } from "./orchestration-automation.d";
import type { ForgeTracking } from "./forge-tracking";
import type { ReviewLoops } from "./review-loops";

/** One-shot, durable closing from settled exit observations; never retries failures. */
export class FinishedChildCloser {
  private closeFinished = true;
  private readonly automation = new Map<string, { actor: Principal; operations: Operations }>();
  private readonly closing = new Set<string>();
  private readonly exitObservations = new Map<string, number>();
  private readonly observationWaits = new Set<() => void>();

  constructor(
    private readonly authority: FinishedChildAuthority,
    private readonly host: Pick<OrchestrationHost, "terminals" | "starting" | "close"> & {
      forge?: Partial<Pick<ForgeTracking, "revision" | "readSettled" | "waitForRead">>;
    },
    private readonly reviews: Pick<
      ReviewLoops,
      "keepsStateAfterClose" | "verdictRecorded" | "unread"
    >,
    private readonly reviewMetadata: (row: WorkspaceTerminal) => ReviewState | undefined,
    private readonly unreadHandoff: (actor: Principal, id: string) => boolean = () => false,
  ) {}

  observeExit(id: string): void {
    const revision = this.host.forge?.revision?.();
    if (revision !== undefined && !this.exitObservations.has(id))
      this.exitObservations.set(id, revision);
  }

  resumed(id: string): void {
    this.exitObservations.delete(id);
  }
  removed(id: string): void {
    this.closing.delete(id);
    this.exitObservations.delete(id);
    this.automation.delete(id);
  }
  retire(id: string): void {
    this.automation.delete(id);
  }
  dispose(): void {
    this.clearObservationWaits();
  }

  configure(enabled: boolean): void {
    this.closeFinished = enabled;
  }

  /** Only the service binds a live, main-granted parent identity (including restore). */
  bind(actor: Principal, operations: Operations): void {
    if (actor.role === "orchestrator") this.automation.set(actor.terminalId, { actor, operations });
  }

  private finishedChild(
    actor: Principal,
    owned: AuthorizedChild,
    id: string,
    allowClosing = false,
  ) {
    const rows = this.host.terminals();
    const row = rows.find((entry) => entry.id === id);
    const review = row && this.reviewMetadata(row);
    // An abandoned default that never reached a review round has no reviewer evidence to retain.
    const endedBeforeReview =
      review?.implicit &&
      review.authorId === id &&
      review.phase === "escalated" &&
      review.round === 0;
    const after = this.exitObservations.get(id);
    return this.closeFinished &&
      owned.active() &&
      owned.exited() &&
      row?.exited === true &&
      (row.closeState === undefined || (allowClosing && row.closeState === "closing")) &&
      row.kind === "agent" &&
      !this.host.starting?.(id) &&
      row.state?.state !== "needs_input" &&
      row.execution?.phase !== "blocked" &&
      (!review || endedBeforeReview || this.reviews.keepsStateAfterClose(id, this.closing)) &&
      (!(row.reviewer || (review && review.authorId !== id)) || !this.unreadHandoff(actor, id)) &&
      (review && review.authorId !== id
        ? this.reviews.verdictRecorded(id)
        : (!review || review.phase === "clean" || review.phase === "escalated") &&
          (endedBeforeReview || this.reviews.unread(id) === undefined) &&
          after !== undefined &&
          (!review ||
            !rows.some(
              (other) =>
                other.id !== id &&
                other.exited &&
                this.reviews.verdictRecorded(other.id) &&
                this.reviewMetadata(other)?.authorId === id &&
                this.unreadHandoff(actor, other.id),
            )) &&
          ["MERGED", "CLOSED"].includes(this.finishedPullRequest(row, after)?.state ?? ""))
      ? row
      : undefined;
  }

  private finishedPullRequest(row: WorkspaceTerminal, after: number) {
    const pr = this.host.forge?.readSettled?.(row.repository, row.worktree, after);
    if (!pr) {
      const cancel = this.host.forge?.waitForRead?.(row.repository, row.worktree, after);
      if (cancel) this.observationWaits.add(cancel);
    }
    return pr;
  }

  private clearObservationWaits(): void {
    for (const cancel of this.observationWaits) cancel();
    this.observationWaits.clear();
  }

  /** Existing metadata invalidations only; one close attempt per eligible session. */
  sync(): void {
    // Rebuild interest from live eligibility, retiring revoked/resumed/removed sessions.
    this.clearObservationWaits();
    // Reserve eligible reviewers first so the author can carry the remaining review record.
    const children = this.authority
      .children()
      .sort(
        (a, b) =>
          Number(this.reviews.verdictRecorded(b.id)) - Number(this.reviews.verdictRecorded(a.id)),
      );
    for (const { parentId, id } of children) {
      const run = parentId === null ? undefined : this.automation.get(parentId);
      if (!run || this.closing.has(id)) continue;
      let owned: AuthorizedChild;
      try {
        owned = this.authority.authorize(run.actor, id);
      } catch {
        continue;
      }
      const row = this.finishedChild(run.actor, owned, id);
      if (!row) continue;
      const { worktree } = row;
      this.closing.add(id);
      void this.authority.withCheckout(worktree, () =>
        this.closeFinishedChild(owned, id, worktree, run.actor, run.operations),
      );
    }
  }

  private async closeFinishedChild(
    owned: AuthorizedChild,
    id: string,
    worktree: string,
    actor: Principal,
    operations: Operations,
  ): Promise<void> {
    let operation: Operation | undefined;
    let scope: ReturnType<AuthorizedChild["closeScope"]> | undefined;
    try {
      scope = owned.closeScope();
      operation = await operations.begin(
        actor,
        "close",
        `finished-${randomUUID()}`,
        JSON.stringify([id]),
        id,
      );
      operations.lookup(actor, { operationId: operation.operationId });
      if (!owned.valid() || this.finishedChild(actor, owned, id)?.worktree !== worktree) {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "cancelled",
          "completed",
          id,
        );
        owned.note(record);
        this.closing.delete(id);
        return;
      }
      const closeOperation = operation;
      const closed = await this.host.close(
        id,
        () => {
          if (!owned.valid() || this.finishedChild(actor, owned, id, true)?.worktree !== worktree)
            throw new Error("Child close eligibility changed");
        },
        scope.signal,
        async (reviewing) => {
          owned.note(
            reviewing
              ? await operations.reviewRemoval(actor, closeOperation.operationId)
              : await operations.finish(actor, closeOperation.operationId, "running", "intent"),
          );
        },
      );
      await this.finish(
        owned,
        actor,
        operations,
        operation,
        !closed ? "declined" : "succeeded",
        id,
      );
    } catch {
      if (operation)
        await this.finish(owned, actor, operations, operation, "failed", id).catch(() => undefined);
      // Authority may have disappeared before this checkout reached its turn.
      if (!scope) this.closing.delete(id);
      // Retain the final screen on failure, without a self-sustaining retry loop.
    } finally {
      scope?.release();
    }
  }

  private async finish(
    owned: AuthorizedChild,
    actor: Principal,
    operations: Operations,
    operation: Operation,
    status: "succeeded" | "failed" | "declined",
    id: string,
  ): Promise<void> {
    const record = await operations.finish(
      actor,
      operation.operationId,
      status,
      status === "succeeded" ? "completed" : status === "declined" ? "user_declined" : "error",
      id,
    );
    owned.note(record);
  }
}
