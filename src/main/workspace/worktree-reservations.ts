import type { SharedReview } from "./session-restore.d";
import type { WorkspaceTerminal } from "../../shared/workspace";

/** Named branches share a reservation; detached checkouts reserve only their own path. */
export function worktreeReservation(
  repository: string,
  path: string,
  branch: string | null | undefined,
): string {
  return `${repository}\0${branch ?? `:detached:${path}`}`;
}

/** Closing sessions retain their checkout until cleanup has settled. */
export function closingWorktree(
  sessions: Iterable<WorkspaceTerminal>,
  key: string,
  checkout: string | undefined,
): boolean {
  return [...sessions].some(
    (entry) =>
      entry.closeState === "closing" &&
      // Inventory and session paths are main-owned canonical checkout locators.
      // A branch/HEAD or filesystem identity change cannot release this hold.
      ((checkout !== undefined && entry.worktree === checkout) ||
        worktreeReservation(entry.repository, entry.worktree, entry.branch) === key ||
        `${entry.repository}\0:remote:${entry.worktree}` === key ||
        `${entry.repository}\0${entry.worktree}` === key ||
        `remote-main\0${entry.worktree}` === key),
  );
}

/** Main-only capability. Only a live holder may borrow its checkout reservation. */
export interface CheckoutHold {
  readonly path: string;
  readonly release: () => void;
}

/** Canonical paths, independent of mutable Git branch names and filesystem identity. */
export class CheckoutHolds {
  private readonly reviews = new Map<string, { hold: CheckoutHold; baseline: SharedReview }>();

  review(id: string) {
    return this.reviews.get(id);
  }

  /** Retain the main-owned launch lease until successful Close/Forget, including after exit. */
  retainReview(id: string, hold: CheckoutHold, baseline: SharedReview): void {
    this.reviews.set(id, { hold, baseline });
  }

  /** Transfer a durable launch intent without releasing its checkout. */
  moveReview(from: string, id: string, hold: CheckoutHold, baseline: SharedReview): void {
    this.reviews.delete(from);
    this.retainReview(id, hold, baseline);
  }

  /** Clear a refused launch's saved intent before its caller releases the checkout. */
  async clearReviewIntent(
    id: string,
    hold: CheckoutHold,
    save: () => Promise<void>,
  ): Promise<boolean> {
    const review = this.reviews.get(id);
    if (review?.hold !== hold || !review.baseline.intent) return false;
    this.reviews.delete(id);
    try {
      await save();
      return true;
    } catch {
      this.reviews.set(id, review);
      console.error("Unable to clear refused shared review intent");
      return false;
    }
  }

  releaseReview(id: string): void {
    const review = this.reviews.get(id);
    this.reviews.delete(id);
    review?.hold.release();
  }

  blocksInput(id: string): boolean {
    return [...this.reviews.values()].some((review) => review.baseline.authorId === id);
  }

  private readonly paths = new Map<string, Set<CheckoutHold>>();

  busy(path: string, parent?: CheckoutHold): boolean {
    const holders = this.paths.get(path);
    return holders !== undefined && !(parent?.path === path && holders.has(parent));
  }

  acquire(path: string, parent?: CheckoutHold): CheckoutHold | undefined {
    const current = this.paths.get(path);
    if (parent && (parent.path !== path || !current?.has(parent))) return;
    if (current && !parent) return;
    const holders = current ?? new Set<CheckoutHold>();
    const hold: CheckoutHold = {
      path,
      release: () => {
        if (!holders.delete(hold)) return;
        if (holders.size === 0 && this.paths.get(path) === holders) this.paths.delete(path);
      },
    };
    holders.add(hold);
    this.paths.set(path, holders);
    return hold;
  }
}

/** Branch reservations protect creation; path leases protect every known checkout. */
export function checkoutBusy(
  holds: CheckoutHolds,
  sessions: Iterable<WorkspaceTerminal>,
  key: string,
  checkout: string | undefined,
  parent?: CheckoutHold,
): boolean {
  return (
    (checkout !== undefined && holds.busy(checkout, parent)) ||
    closingWorktree(sessions, key, checkout)
  );
}
