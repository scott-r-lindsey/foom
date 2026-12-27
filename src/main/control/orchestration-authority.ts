import { OrchestratorWake } from "./orchestrator-wake";
import { basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { BoardAnswerNotice, MessageBoard } from "./message-board";
import { FinishedChildCloser } from "./finished-child-closer";
import { ReviewEffects } from "./review-effects";
import { OrchestrationAutomation } from "./orchestration-automation";
import type { AuthorizedChild } from "./orchestration-automation.d";
import { reviewLabel } from "../../shared/review-state";
import { ReviewLoops } from "./review-loops";
import type { ChildPlacement } from "./orchestration.d";
import type { ReviewOptions } from "../../shared/review";
import { UnreadChildEvents } from "./unread-child-events";
import { AttentionEvents } from "./attention-events";
import { ChildEvents } from "./child-events";
import { Handoffs } from "./handoffs";
import type { OwnedWorktree, StoredSession } from "../session-records";
import type {
  OrchestrationEntry,
  OrchestrationView,
  WorkspaceTerminal,
} from "../../shared/workspace";
import { locationId, metadataName, SessionMetadata } from "./metadata";
import type { Operations } from "./operations";
import type { Operation, Principal } from "./types";
import { ControlError } from "../../shared/control-validation";
import { isLaunchRefusal, LaunchFailure, type launchRefusals } from "../../shared/launch-failure";
import type {
  Child,
  ChildTail,
  Parent,
  ParentIdentity,
  OrchestrationHost,
} from "./orchestration.d";
import { RECOVERED_TAIL_LINES } from "../../shared/terminal-tail";
import { prepareTail } from "../evaluator/terminal-tail";
import { WORKTREE_LIMIT } from "./orchestration-limits";

const HISTORY = 20;
const TAIL_BYTES = 16384;

function bounded(lines: readonly string[]): { lines: string[]; truncated: boolean } {
  const result = [...lines];
  let truncated = false;
  while (result.length > 1 && Buffer.byteLength(result.join("\n")) > TAIL_BYTES) {
    result.shift();
    truncated = true;
  }
  const only = result[0];
  if (only !== undefined && Buffer.byteLength(only) > TAIL_BYTES) {
    // Keep the end of an oversized line, cut on a UTF-8 code point boundary.
    const bytes = Buffer.from(only);
    let start = bytes.length - TAIL_BYTES;
    while (((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
    result[0] = bytes.subarray(start).toString("utf8");
    truncated = true;
  }
  return { lines: result, truncated };
}

function restoreWorktreeFailure(error: unknown): "unavailable" | undefined {
  if (error instanceof LaunchFailure)
    return error.reason === "remote_host_unreachable" || error.reason === "timed-out"
      ? "unavailable"
      : undefined;
  // execFile marks a killed Git probe (including its deadline) on the error.
  return error instanceof Error && "killed" in error && error.killed === true
    ? "unavailable"
    : undefined;
}

/**
 * Repository orchestrators and their children. Slots are reserved synchronously
 * before async work; authority ends with the parent's exit, children stay for the human.
 */
export class OrchestrationAuthority {
  protected board: MessageBoard | undefined;
  private readonly boardPrs = new Map<string, string>();
  setBoard(board: MessageBoard): void {
    this.board = board;
  }
  protected recordChild(
    id: string,
    event: string,
    content: unknown,
    key: string = randomUUID(),
    links: string[] = [],
  ): Promise<void> {
    if (!this.board) return Promise.resolve();
    const saved = this.board.childThreads().find((row) => row.child?.id === id);
    const row = this.host.terminals().find((row) => row.id === id);
    const parent = [...this.parents.values()].find((parent) => parent.children.has(id));
    const child = parent?.children.get(id);
    const repository = saved?.repository ?? (row ? locationId(row.repository) : undefined);
    const worktreeId = saved?.child?.worktreeId ?? child?.worktreeId;
    if (!repository || !worktreeId) return Promise.resolve();
    return this.board.childEvent(
      repository,
      { id, worktreeId },
      saved?.title ?? row?.branch ?? (row ? basename(row.worktree) : id),
      event,
      content,
      key,
      links,
    );
  }
  async worktreeRemoved(worktree: string): Promise<void> {
    if (!this.board) return;
    const worktreeId = locationId(worktree);
    await this.board.worktreeRemoved(worktreeId, new Date(this.now()).toISOString());
  }

  readonly reviews: ReviewLoops;
  private readonly reviewEffects: ReviewEffects;
  private readonly finishedChildren: FinishedChildCloser;
  private readonly checkoutAutomation = new Map<string, Promise<void>>();
  readonly handoffs = new Handoffs();
  readonly wake: OrchestratorWake;
  readonly unreadChildren: UnreadChildEvents;
  readonly childEvents = new ChildEvents();
  private readonly attention = new WeakMap<Parent, AttentionEvents>();
  private attentionTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly resumable = new Map<string, Parent>();
  // Only a human grant shown the current disclosure opts into manual Resume.
  // This consent is deliberately not inferred from roles restored from disk.
  private readonly resumeConsent = new Set<string>();
  private readonly parentResumes = new Map<string, { exited: boolean }>();
  private readonly slots = new Map<string, Parent>();
  private readonly pendingWorktreeProofs = new WeakMap<Parent, Map<string, OwnedWorktree>>();
  private readonly parents = new Map<string, Parent>();
  protected readonly early = new Set<string>();
  protected readonly metadata: SessionMetadata;
  private readonly automation: OrchestrationAutomation;

  constructor(
    protected readonly host: OrchestrationHost,
    protected readonly now: () => number = Date.now,
    readonly childLimit: () => number = () => 4,
  ) {
    this.reviewEffects = new ReviewEffects(
      {
        authorize: (actor, id) => this.authorizeChild(actor, id),
        withCheckout: (path, work) => this.withCheckout(path, work),
        capacity: (actor) => {
          const parent = this.parent(actor);
          return this.running(parent) + parent.starting < this.childLimit();
        },
        reserve: (actor, id) => this.reserveReview(actor, id),
        changed: () => {
          this.changed();
        },
        released: () => {
          this.childEvents.publish();
          this.clearEarlyExits();
        },
        resumed: (id) => {
          this.finishedChildren.resumed(id);
        },
      },
      host,
      () => this.reviews,
      (id, event, content) => this.recordChild(id, event, content),
    );
    this.reviews = new ReviewLoops(
      {
        row: (id) => host.terminals().find((row) => row.id === id),
        report: (id) => this.handoffs.latest(id),
        checks: (id) => {
          const row = host.terminals().find((row) => row.id === id);
          const forge = host.forge;
          if (row && forge)
            return forge.readSettled
              ? forge.readSettled(row.repository, row.worktree)
              : this.pullRequest(row);
          return undefined;
        },
        waitForChecks: (id, settled) => {
          const row = host.terminals().find((row) => row.id === id);
          return row && host.forge?.waitForRead?.(row.repository, row.worktree, -1, settled);
        },
        refreshChecks: (id) => {
          const row = host.terminals().find((row) => row.id === id);
          if (row) host.forge?.recheck?.(row.worktree);
        },
        snapshot: (id) => this.reviewEffects.snapshot(id),
        stop: (id, validate) => this.reviewEffects.stop(id, validate),
        step: (id, reviewer, prompt, snapshot) =>
          this.reviewEffects.step(id, reviewer, prompt, snapshot),
        changed: () => {
          this.changed();
        },
        event: (state, event, content) => {
          void this.recordChild(state.authorId, event, { ...state, content });
        },
        save: async () => {
          await this.board?.flushChildren();
          await host.saveHandoffs?.();
        },
      },
      now,
    );
    this.wake = new OrchestratorWake(
      host,
      (actor, childId) => {
        try {
          const parent = this.parent(actor);
          return childId === undefined || this.own(parent, childId) !== undefined;
        } catch {
          return false;
        }
      },
      (actor, record) => {
        const parent = this.parents.get(actor.terminalId);
        if (parent?.active) this.note(parent, this.entry(record, "Orchestrator events"));
      },
      now,
    );
    this.unreadChildren = new UnreadChildEvents(
      () => {
        this.changed();
      },
      now,
      (row) => {
        this.wake.event(row.parentId, row.id);
      },
    );
    this.finishedChildren = new FinishedChildCloser(
      {
        children: () =>
          [...this.parents.values()].flatMap((parent) =>
            parent.terminalId === null
              ? []
              : [...parent.children.keys()].map((id) => ({ parentId: parent.terminalId, id })),
          ),
        authorize: (actor, id) => this.authorizeChild(actor, id),
        withCheckout: (path, work) => this.withCheckout(path, work),
      },
      host,
      this.reviews,
      (row) => this.reviewMetadata(row),
      (actor, id) =>
        this.canReadReview(actor, id) &&
        (this.handoffs.latest(id)?.seq ?? 0) > (this.handoffReadCursor(actor.terminalId, id) ?? 0),
    );
    this.automation = new OrchestrationAutomation(
      this.childEvents,
      () => {
        this.syncAttention();
        this.syncUnreadChildEvents();
        this.syncBoardPrs();
        this.wake.sync();
        this.reviews.sync();
        this.finishedChildren.sync();
      },
      () => {
        this.wake.dispose();
        this.finishedChildren.dispose();
        this.reviewEffects.dispose();
        this.unreadChildren.dispose();
        clearTimeout(this.attentionTimer);
      },
    );
    this.metadata = new SessionMetadata(
      () => host.terminals(),
      (row) => this.pullRequest(row),
      (row, actor) => this.handoffMetadata(row, actor),
      (row) => this.reviewMetadata(row),
      (row, actor) => this.canReadReview(actor, row.id),
    );
  }

  disposeUnreadChildren(): void {
    this.automation.dispose();
  }

  configureWake(enabled: boolean, minutes: number): void {
    this.wake.configure(enabled, minutes);
  }

  configureCloseFinished(enabled: boolean): void {
    this.finishedChildren.configure(enabled);
    this.childEvents.publish();
  }

  /** Review launches and automatic Close share the workspace checkout lease. */
  private async withCheckout<T>(path: string, work: () => Promise<T>): Promise<T> {
    const previous = this.checkoutAutomation.get(path) ?? Promise.resolve();
    const result = previous.then(work);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.checkoutAutomation.set(path, settled);
    try {
      return await result;
    } finally {
      if (this.checkoutAutomation.get(path) === settled) this.checkoutAutomation.delete(path);
    }
  }

  /** Only the service binds a live, main-granted parent identity (including restore). */
  bindAutomation(actor: Principal, operations: Operations): void {
    this.finishedChildren.bind(actor, operations);
    this.wake.bind(actor, operations);
  }

  protected attentionFor(parent: Parent): AttentionEvents {
    let events = this.attention.get(parent);
    if (!events) {
      events = new AttentionEvents();
      this.attention.set(parent, events);
    }
    return events;
  }

  protected syncAttention(): void {
    const rows = new Map(this.host.terminals().map((row) => [row.id, row]));
    const forge = this.host.forge;
    let due = Infinity;
    for (const parent of this.parents.values()) {
      if (!parent.active) continue;
      const observations = [...parent.children].flatMap(([id, child]) => {
        const row = rows.get(id);
        if (!row || child.takenOver || row.repository !== parent.repository) return [];
        return [
          {
            row,
            readHandoff: child.readHandoff ?? 0,
            handoffs: this.handoffs.entries(id),
            review: this.reviewMetadata(row),
            settledChecks: forge?.readAttentionChecks?.(row.repository, row.worktree),
          },
        ];
      });
      due = Math.min(due, this.attentionFor(parent).sync(observations, this.now()));
    }
    clearTimeout(this.attentionTimer);
    if (Number.isFinite(due)) {
      this.attentionTimer = setTimeout(
        () => {
          this.childEvents.publish();
        },
        Math.max(0, due - this.now()),
      );
      this.attentionTimer.unref();
    }
  }

  syncUnreadChildEvents(): void {
    const rows = this.host.terminals();
    this.unreadChildren.sync(
      [...this.parents].flatMap(([parentId, parent]) =>
        parent.active
          ? [...parent.children].flatMap(([id, child]) => {
              const row = rows.find((entry) => entry.id === id);
              return child.takenOver || !row
                ? []
                : [
                    {
                      id,
                      parentId,
                      execution: row.execution,
                      exited: child.exited,
                      handoff: this.handoffMetadata(row),
                      pullRequest: this.pullRequest(row),
                    },
                  ];
            })
          : [],
      ),
    );
  }

  boardAnswered(answers: readonly BoardAnswerNotice[]): void {
    for (const [id, parent] of this.parents) {
      if (!parent.active) continue;
      const repository = locationId(parent.repository);
      for (const answer of answers)
        if (answer.repository === repository) this.wake.boardEvent(id, answer.post);
    }
  }

  boardAnswerRead(actor: Principal, posts: readonly string[]): void {
    this.wake.boardRead(this.parent(actor).terminalId ?? actor.terminalId, posts);
  }

  childRead(actor: Principal, id: string): void {
    if (actor.role !== "orchestrator") return;
    const parent = this.parent(actor);
    if (!this.own(parent, id)) return;
    this.wake.read(actor.terminalId, id);
    this.reviews.read(id);
    this.syncUnreadChildEvents();
    if (this.unreadChildren.read(actor.terminalId, id)) this.changed();
  }

  protected filteredChildRead(
    actor: Principal,
    id: string,
    handoff: boolean,
    review: boolean,
  ): void {
    if (review) this.reviews.read(id);
    if (handoff) {
      this.syncUnreadChildEvents();
      if (this.unreadChildren.read(actor.terminalId, id, "handoff")) this.changed();
    }
  }

  private syncBoardPrs(): void {
    if (this.board)
      for (const parent of this.parents.values())
        for (const id of parent.children.keys()) {
          const row = this.host.terminals().find((row) => row.id === id);
          const pr = row && this.pullRequest(row);
          const link = pr
            ? pr.url && Buffer.byteLength(pr.url) <= 2048
              ? pr.url
              : `#${String(pr.number)}`
            : undefined;
          if (pr && link && this.boardPrs.get(id) !== link) {
            this.boardPrs.set(id, link);
            void this.recordChild(
              id,
              "pull request",
              { number: pr.number },
              `pr-${createHash("sha256").update(link).digest("hex")}`,
              [link],
            );
          }
        }
  }

  protected changed(): void {
    this.host.recheckWakes?.();
    this.syncBoardPrs();
    this.childEvents.publish();
    this.host.changed();
  }

  pullRequest(row: WorkspaceTerminal) {
    return this.host.forge?.read(row.repository, row.worktree);
  }

  canReadReview(actor: Principal, id: string): boolean {
    if (actor.role !== "orchestrator") return false;
    try {
      return this.own(this.parent(actor), id) !== undefined;
    } catch {
      return false;
    }
  }

  reviewMetadata(row: WorkspaceTerminal) {
    return this.reviews.view(row.id) ?? row.review;
  }

  acceptedReview(id: string) {
    return this.reviews.acceptedReview(id);
  }

  handoffMetadata(row: WorkspaceTerminal, actor?: Principal) {
    const latest = this.handoffs.latest(row.id);
    if (!latest) return undefined;
    const unread =
      actor !== undefined &&
      this.canReadReview(actor, row.id) &&
      latest.seq > (this.handoffReadCursor(actor.terminalId, row.id) ?? 0);
    return { seq: latest.seq, status: latest.status, unread };
  }

  handoffReadCursor(parentId: string, childId: string): number | undefined {
    const parent = this.parents.get(parentId);
    return parent && this.own(parent, childId)?.readHandoff;
  }

  canHandoff(actor: Principal): boolean {
    const parent = actor.parentId === null ? undefined : this.parents.get(actor.parentId);
    const child = parent?.children.get(actor.terminalId);
    return (
      actor.role === "agent" &&
      parent?.active === true &&
      parent.repository === actor.repository &&
      child !== undefined &&
      !child.takenOver &&
      !child.exited &&
      parent.worktrees.get(child.worktreeId)?.path === actor.worktree
    );
  }

  /** Check before transferring away the current role: unsettled effects cannot be recovered. */
  checkRecovery(id: string, identity?: ParentIdentity): void {
    const parent = this.parents.get(id);
    if (
      parent &&
      (parent.identity?.repository !== identity?.repository ||
        parent.identity?.worktree !== identity?.worktree)
    )
      throw new Error("Repository identity changed before re-grant");
    if (parent && (parent.starting > 0 || parent.creating > 0)) throw new ControlError("conflict");
  }

  identity(id: string): ParentIdentity | undefined {
    return this.parents.get(id)?.identity;
  }

  /** One parent per canonical repository; a live duplicate returns the existing parent's ID. */
  reserve(
    repository: string,
    recovering?: string,
    allowResume = false,
    identity?: ParentIdentity,
  ):
    | { existing: string }
    | {
        bind(terminalId: string): void;
        isCurrent: (followRecovery?: boolean) => boolean;
        release(): void;
      } {
    if (recovering !== undefined) this.checkRecovery(recovering, identity);
    const current = this.slots.get(repository);
    if (current) {
      if (current.terminalId !== null) return { existing: current.terminalId };
      throw new Error("An orchestrator is already starting in this repository");
    }
    const parent: Parent = {
      repository,
      ...(identity ? { identity: Object.freeze({ ...identity }) } : {}),
      terminalId: null,
      generation: null,
      active: true,
      starting: 0,
      creating: 0,
      uncertain: 0,
      refusedWorktrees: new Set(),
      unverifiedWorktrees: new Map(),
      children: new Map(),
      worktrees: new Map(),
      history: [],
      aborts: new Set(),
    };
    this.slots.set(repository, parent);
    return {
      bind: (terminalId) => {
        if (this.slots.get(repository) !== parent || parent.terminalId !== null) return;
        // A human re-grant (or verified same-tile resume) recovers this session only.
        const previous = this.parents.get(terminalId);
        this.checkRecovery(terminalId, identity);
        parent.terminalId = terminalId;
        if (previous && previous !== parent && previous.repository === repository) {
          for (const [id, child] of previous.children)
            parent.children.set(id, {
              worktreeId: child.worktreeId,
              ...(child.reviewer ? { reviewer: true } : {}),
              exited: child.exited,
              takenOver: child.takenOver,
              tailAt: 0,
              ...(child.readHandoff === undefined ? {} : { readHandoff: child.readHandoff }),
            });
          for (const [id, tree] of previous.worktrees) parent.worktrees.set(id, { ...tree });
          // Only a verified same-tile recovery may continue startup proofs.
          // Share their reservation, never put pending trees in live ownership.
          const pending = this.pendingWorktreeProofs.get(previous);
          if (
            identity &&
            pending &&
            (recovering === terminalId || this.resumable.get(terminalId) === previous)
          ) {
            this.pendingWorktreeProofs.set(parent, pending);
            for (const [id, tree] of previous.unverifiedWorktrees)
              parent.unverifiedWorktrees.set(id, tree);
          }
          parent.uncertain = previous.uncertain;
          for (const id of previous.refusedWorktrees) parent.refusedWorktrees.add(id);
          parent.history.push(...previous.history.slice(-HISTORY));
          this.retire(previous);
        }
        for (const [id, candidate] of this.resumable)
          if (candidate.repository === repository) this.resumable.delete(id);
        this.parents.set(terminalId, parent);
        if (allowResume) this.resumeConsent.add(terminalId);
        else this.resumeConsent.delete(terminalId);
        if (
          this.parentResumes.get(terminalId)?.exited ||
          (recovering === undefined && this.early.delete(terminalId))
        )
          this.retire(parent);
        this.changed();
      },
      isCurrent: (followRecovery = false) => {
        const current = this.slots.get(repository);
        const pending = this.pendingWorktreeProofs.get(parent);
        return (
          parent.terminalId !== null &&
          (current === parent ||
            (followRecovery &&
              current?.terminalId === parent.terminalId &&
              pending !== undefined &&
              this.pendingWorktreeProofs.get(current) === pending))
        );
      },
      release: () => {
        if (this.slots.get(repository) === parent && parent.terminalId === null)
          this.slots.delete(repository);
      },
    };
  }

  /** Restore main-owned history without carrying an old principal or pending work. */
  restoreHistory(id: string, history: readonly OrchestrationEntry[]): void {
    const parent = this.parents.get(id);
    if (parent) parent.history.push(...history.slice(-HISTORY));
  }

  ownedWorktrees(id: string): OwnedWorktree[] {
    return [...(this.parents.get(id)?.worktrees.values() ?? [])].map((tree) => ({
      path: tree.path,
      identity: tree.identity,
      state: tree.state === "unused" ? "unused" : "used",
      ...(tree.reviewer ? { reviewer: true } : {}),
      ...(tree.pullRequest === undefined ? {} : { pullRequest: tree.pullRequest }),
      ...(tree.review ? { review: tree.review } : {}),
      ...(tree.closedReviews ? { closedReviews: tree.closedReviews } : {}),
    }));
  }

  uncertainWorktrees(id: string): number {
    return this.parents.get(id)?.uncertain ?? 0;
  }

  /** Keep the original identities for the next startup, outside live ownership. */
  savedWorktrees(id: string): OwnedWorktree[] {
    const parent = this.parents.get(id);
    if (!parent) return [];
    const saved = this.unprovenWorktrees(parent);
    for (const tree of this.ownedWorktrees(id)) {
      const host = tree.path.startsWith("/foom-remote/") && this.host.worktreeHost?.(tree.path);
      saved.set(tree.path, host ? { ...tree, remoteHost: host } : tree);
    }
    return [...saved.values()];
  }

  /** Host removal invalidates even a queued proof. Legacy opaque paths
   * without a host cannot safely survive an ambiguous removal. */
  forgetRemoteProofs(host: string): void {
    for (const [id, parent] of this.parents) {
      for (const tree of this.savedWorktrees(id)) {
        if (!tree.path.startsWith("/foom-remote/") || (tree.remoteHost && tree.remoteHost !== host))
          continue;
        const key = locationId(tree.path);
        if (parent.worktrees.get(key)?.state === "used") continue;
        parent.refusedWorktrees.add(key);
        this.pendingWorktreeProofs.get(parent)?.delete(tree.path);
        parent.unverifiedWorktrees.delete(key);
        if (parent.worktrees.get(key)?.state === "unused") parent.worktrees.delete(key);
      }
    }
  }

  private unprovenWorktrees(parent: Parent): Map<string, OwnedWorktree> {
    const saved = new Map(this.pendingWorktreeProofs.get(parent));
    for (const tree of parent.unverifiedWorktrees.values()) saved.set(tree.path, tree);
    return saved;
  }

  /** Saved identity must still match; invalid entries never grant capabilities. */
  async restoreWorktrees(
    id: string,
    trees: readonly OwnedWorktree[],
    uncertain = 0,
    deferRemote?: (path: string, verify: () => Promise<void>) => void,
  ): Promise<void> {
    const parent = this.parents.get(id);
    if (!parent?.active) return;
    parent.uncertain = uncertain;
    // A quit snapshot can precede the remaining identity checks. Keep their
    // original proof in persistence while live authority still requires validation.
    const pending = new Map<string, OwnedWorktree>();
    let available = WORKTREE_LIMIT - this.unused(parent) - parent.creating;
    for (const saved of trees) {
      if (saved.state === "unused") {
        if (available <= 0) continue;
        available--;
      }
      pending.set(saved.path, saved);
    }
    this.pendingWorktreeProofs.set(parent, pending);
    // Reserve the full budget now, but let local launches finish before SSH.
    if (deferRemote) {
      trees = trees.filter((tree) => {
        if (!tree.path.startsWith("/foom-remote/")) return true;
        deferRemote(tree.path, () => this.verifyWorktrees(parent, [tree], pending));
        return false;
      });
    }
    await this.verifyWorktrees(parent, trees, pending);
  }

  private async verifyWorktrees(
    parent: Parent,
    trees: readonly OwnedWorktree[],
    pending: Map<string, OwnedWorktree>,
  ): Promise<void> {
    const currentParent = () => {
      const current = this.slots.get(parent.repository);
      return current && this.pendingWorktreeProofs.get(current) === pending ? current : undefined;
    };
    for (const saved of trees) {
      const tree = currentParent()
        ? await this.host
            .restoreWorktree(parent.repository, saved.path, saved.remoteHost)
            .catch(restoreWorktreeFailure)
        : undefined;
      const current = currentParent();
      const reserved = pending.delete(saved.path);
      const key = locationId(saved.path);
      if (!current) {
        // No live grant can accept this result. Release its budget and
        // prevent a later re-grant treating the child as a legacy checkout.
        const retired = parent.terminalId && this.parents.get(parent.terminalId);
        if (retired && this.pendingWorktreeProofs.get(retired) === pending)
          retired.refusedWorktrees.add(key);
        continue;
      }
      parent = current;
      if (parent.refusedWorktrees.has(key)) continue;
      const keepUnused = () =>
        this.unused(parent) + (reserved ? 0 : parent.creating) < WORKTREE_LIMIT;
      const owned = parent.worktrees.get(key);
      if (owned && owned.identity !== saved.identity) {
        parent.refusedWorktrees.add(key);
        continue;
      }
      // Allow one more startup to locate an unused tree. An absent inventory
      // must not reserve one of the four creation slots indefinitely.
      if (tree === "unavailable" || tree === null) {
        if (saved.unlocated) parent.refusedWorktrees.add(key);
        else if (!owned && (saved.state === "used" || keepUnused()))
          parent.unverifiedWorktrees.set(
            key,
            tree === null && saved.state === "unused" ? { ...saved, unlocated: true } : saved,
          );
        continue;
      }
      parent.unverifiedWorktrees.delete(key);
      if (!tree || tree.identity !== saved.identity) {
        parent.refusedWorktrees.add(key);
        continue;
      }
      if (owned) continue;
      if (saved.state === "unused" && !keepUnused()) continue;
      parent.worktrees.set(key, { ...tree, ...saved });
      this.host.forge?.track({ repository: parent.repository, path: saved.path, ...tree });
    }
    this.changed();
  }

  /** An unavailable proof returns a grant check for persistence only. */
  async restoreChild(
    parentId: string,
    entry: StoredSession,
    eligible: () => boolean = () => true,
  ): Promise<boolean | { parentStillActive: () => boolean }> {
    const parent = this.parents.get(parentId);
    if (!parent?.active || !eligible()) return false;
    const existing = parent.children.get(entry.id);
    if (existing) return !existing.takenOver;
    const worktreeId = locationId(entry.worktree);
    if (
      parent.repository !== entry.repository ||
      parent.refusedWorktrees.has(worktreeId) ||
      (!entry.exited && this.running(parent) >= this.childLimit())
    )
      return false;
    const parentStillActive = () => parent.active && this.parents.get(parentId) === parent;
    const unverified = parent.unverifiedWorktrees.get(worktreeId);
    const identity = parent.worktrees.get(worktreeId)?.identity;
    const worktreeUnchanged = () =>
      !parent.refusedWorktrees.has(worktreeId) &&
      parent.unverifiedWorktrees.get(worktreeId) === unverified &&
      parent.worktrees.get(worktreeId)?.identity === identity;
    const pending = { parentStillActive: () => parentStillActive() && worktreeUnchanged() };
    if (unverified || this.pendingWorktreeProofs.get(parent)?.has(entry.worktree)) return pending;
    const tree = await this.host
      .restoreWorktree(parent.repository, entry.worktree)
      .catch(restoreWorktreeFailure);
    if (
      !parentStillActive() ||
      !eligible() ||
      !worktreeUnchanged() ||
      (!entry.exited && this.running(parent) >= this.childLimit())
    )
      return false;
    if (tree === "unavailable" || tree === null) return pending;
    if (!tree) return false;
    const owned = parent.worktrees.get(worktreeId);
    if (owned && owned.identity !== tree.identity) return false;
    if (owned?.state === "used") {
      // Restoring another child does not replace the checkout ownership that
      // an in-flight archived handoff read is verifying.
      owned.branch = tree.branch;
    } else {
      parent.worktrees.set(worktreeId, { ...owned, ...tree, path: entry.worktree, state: "used" });
    }
    this.host.forge?.track({ repository: parent.repository, path: entry.worktree, ...tree });
    parent.children.set(entry.id, {
      worktreeId,
      ...(entry.reviewer || (entry.review && entry.review.authorId !== entry.id)
        ? { reviewer: true }
        : {}),
      exited: entry.exited === true,
      takenOver: false,
      tailAt: 0,
      ...(entry.readHandoff === undefined ? {} : { readHandoff: entry.readHandoff }),
    });
    if (entry.exited) this.finishedChildren.observeExit(entry.id);
    if (entry.review) this.reviews.restore(entry.id, entry.review, entry.acceptedReview);
    this.changed();
    return true;
  }

  /** The live orchestrator's session in a repository, if any. */
  active(repository: string): string | undefined {
    const parent = this.slots.get(repository);
    return parent?.active && parent.terminalId !== null ? parent.terminalId : undefined;
  }

  /** Human remote resume must retain the exact live parent, never a replacement. */
  remoteParentGuard(id: string): () => void {
    const parent = this.parents.get(id);
    if (!parent?.active) throw new ControlError("forbidden");
    const generation = parent.generation;
    return () => {
      if (this.parents.get(id) !== parent || !parent.active || parent.generation !== generation)
        throw new ControlError("forbidden");
    };
  }

  /** Scope host exits to this tile's current Resume, including revoke during spawn. */
  observeParentResume(id: string): () => void {
    const invocation = { exited: false };
    this.parentResumes.set(id, invocation);
    return () => {
      if (this.parentResumes.get(id) === invocation) this.parentResumes.delete(id);
    };
  }

  /** Only a same-tile Resume with current disclosure consent may use this exit provenance. */
  resumeGuard(id: string, repository: string): (() => void) | undefined {
    const parent = this.resumable.get(id);
    if (!parent || parent.repository !== repository || this.active(repository)) return undefined;
    return () => {
      if (this.resumable.get(id) !== parent || this.parents.get(id) !== parent)
        throw new ControlError("forbidden");
      if (parent.starting > 0 || parent.creating > 0) throw new ControlError("conflict");
    };
  }

  /** The human revoked the role: authority ends as on exit, and the session keeps running. */
  revoke(id: string): void {
    this.resumeConsent.delete(id);
    const pending = this.resumable.delete(id);
    const parent = this.parents.get(id);
    if (parent?.active) this.retire(parent);
    else if (pending) this.changed();
  }

  /** Exit revokes the parent's authority; children keep running under human control. */
  exited(id: string): void {
    this.childEvents.publish();
    const parent = this.parents.get(id);
    if (parent) {
      if (parent.active && this.resumeConsent.has(id)) this.resumable.set(id, parent);
      const invocation = this.parentResumes.get(id);
      if (invocation) invocation.exited = true;
      this.retire(parent);
      return;
    }
    const child = this.child(id);
    if (child) {
      void this.recordChild(id, "exit", { status: "exited" });
      this.finishedChildren.observeExit(id);
      child.exited = true;
      this.retainExitTail(id, child);
      this.changed();
    } else if (this.launching()) {
      this.finishedChildren.observeExit(id);
      this.early.add(id);
    }
  }

  protected async readChildTail(id: string): Promise<ChildTail | undefined> {
    try {
      // Redact before line and byte truncation; oversize input fails closed.
      return bounded(prepareTail(await this.host.tail(id, RECOVERED_TAIL_LINES)).split("\n"));
    } catch {
      return undefined;
    }
  }

  private retainExitTail(id: string, child: Child): void {
    if (!child.takenOver && !this.handoffs.latest(id)) child.finalTail ??= this.readChildTail(id);
  }

  protected retainEarlyExit(parent: Parent, id: string): void {
    const child = this.own(parent, id);
    if (child?.exited) this.retainExitTail(id, child);
  }

  /** The session left the board. A parent's history goes with its row. */
  removed(id: string): void {
    this.resumeConsent.delete(id);
    this.resumable.delete(id);
    void this.recordChild(id, "close", { status: "closed" });
    this.childEvents.publish();
    const review = this.reviews.view(id);
    for (const entry of this.parents.values()) {
      const child = this.own(entry, id);
      const tree = child && entry.worktrees.get(child.worktreeId);
      if (tree && review?.authorId === id && review.pullRequest !== undefined)
        tree.pullRequest = review.pullRequest;
    }
    const acceptedReview = this.reviews.acceptedReview(id);
    if (!acceptedReview) this.reviews.stop(id);
    this.reviews.forget(id);
    this.finishedChildren.removed(id);
    for (const entry of this.parents.values()) {
      const child = this.own(entry, id);
      const tree = child && entry.worktrees.get(child.worktreeId);
      const reports = this.handoffs.entries(id);
      if (tree && (child.reviewer || reports.some((report) => report.review !== undefined))) {
        tree.closedReviews = [
          ...(tree.closedReviews ?? []),
          {
            id,
            handoffs: reports,
            ...(child.reviewer ? { reviewer: true } : {}),
            ...(acceptedReview ? { acceptedReview } : {}),
          },
        ];
      }
    }
    this.handoffs.remove(id);
    const parent = this.parents.get(id);
    if (parent) {
      this.retire(parent);
      this.parents.delete(id);
    }
    this.reviewEffects.removed(id);
    for (const entry of this.parents.values()) entry.children.delete(id);
  }

  /** Shared-review close validates evidence and reports drift without repairing files. */
  async checkSharedReview(
    id: string,
    repository: string,
    worktree: string,
    baseline: { identity: string; head: string; digest: string },
  ): Promise<void> {
    const current = await this.host
      .reviewSnapshot?.(repository, worktree, baseline.identity)
      .catch(() => undefined);
    if (!current || current.head !== baseline.head || current.digest !== baseline.digest) {
      await this.recordChild(id, "review worktree changed", {
        reason: "HEAD or tracked/untracked state changed; files retained",
      });
      this.changed();
      throw new ControlError("review_worktree_changed");
    }
  }

  /** Local human relaunch drops ownership; phase-2 remote resume retains a main-validated parent. */
  relaunched(id: string, remoteParentId?: string, resumeParent = false): void {
    this.early.delete(id);
    if (!resumeParent) {
      this.resumeConsent.delete(id);
      this.resumable.delete(id);
    }
    if (remoteParentId !== undefined) {
      const parent = this.parents.get(remoteParentId);
      const child = parent?.children.get(id);
      if (
        !parent?.active ||
        !child ||
        child.takenOver ||
        !child.exited ||
        this.running(parent) >= this.childLimit()
      )
        throw new ControlError("forbidden");
      child.exited = false;
      delete child.finalTail;
      this.finishedChildren.resumed(id);
      this.reviews.stop(id);
      this.childEvents.publish();
      return;
    }
    this.finishedChildren.resumed(id);
    this.reviews.stop(id);
    this.childEvents.publish();
    for (const parent of this.parents.values()) parent.children.delete(id);
  }

  takeOver(id: string): void {
    this.reviews.stop(id);
    this.childEvents.publish();
    for (const parent of this.parents.values()) {
      const child = parent.children.get(id);
      if (!child) continue;
      if (child.takenOver) return;
      child.takenOver = true;
      delete child.finalTail;
      this.note(parent, {
        id: `takeover-${id}`,
        action: "take_over",
        label: this.label(id),
        status: "succeeded",
        at: this.now(),
      });
      this.changed();
      return;
    }
    throw new Error("This session has no orchestrator");
  }

  /** Owned children still running without a read handoff, or with a newer unread report. */
  waitingOn(id: string): number {
    const parent = this.parents.get(id);
    if (!parent?.active) return 0;
    let count = 0;
    for (const [childId, child] of parent.children) {
      if (child.takenOver) continue;
      const latest = this.handoffs.latest(childId);
      if (latest ? latest.seq > (child.readHandoff ?? 0) : !child.exited) count++;
    }
    return count;
  }

  view(id: string): OrchestrationView | undefined {
    const parent = this.parents.get(id);
    if (parent)
      return {
        role: "orchestrator",
        active: parent.active,
        ...(this.resumable.get(id) === parent ? { restoreOnResume: true as const } : {}),
        children: this.running(parent),
        history: [...parent.history],
      };
    for (const [parentId, entry] of this.parents) {
      const child = entry.children.get(id);
      if (child) return { role: "child", parentId, takenOver: child.takenOver };
    }
    return undefined;
  }
  protected startReview(
    id: string,
    options: ReviewOptions,
    actor: Principal,
    operations: Operations,
    implicit: boolean,
    placement: ChildPlacement,
  ): void {
    this.reviewEffects.bind(id, actor, operations, placement);
    const parent = this.parent(actor);
    const child = this.own(parent, id);
    this.reviews.start(
      id,
      options,
      child ? parent.worktrees.get(child.worktreeId)?.pullRequest : undefined,
      implicit,
    );
  }

  readReviews(parentId: string): void {
    const parent = this.parents.get(parentId);
    if (parent) for (const id of parent.children.keys()) this.reviews.read(id);
  }

  stopReviews(id: string): void {
    this.reviews.stop(id);
    const parent = this.parents.get(id);
    if (parent) for (const childId of parent.children.keys()) this.reviews.stop(childId);
  }

  reviewAttentionReason(parentId: string): string | undefined {
    const parent = this.parents.get(parentId);
    if (!parent?.active) return undefined;
    for (const [id, child] of parent.children) {
      if (child.takenOver) continue;
      const state = this.reviews.view(id);
      if (state && this.reviews.unread(id) !== undefined)
        return state.reason === "restored" ? "Child report unread" : reviewLabel(state);
    }
    return undefined;
  }

  reviewUnreadAt(parentId: string): number | undefined {
    const parent = this.parents.get(parentId);
    if (!parent?.active) return undefined;
    const times = [...parent.children].flatMap(([id, child]) => {
      if (child.takenOver) return [];
      const at = this.reviews.unread(id);
      return at === undefined ? [] : [at];
    });
    return times.length ? Math.min(...times) : undefined;
  }

  /** Captures exact identities; the closure rechecks them after durable intent. */
  private authorizeChild(actor: Principal, id: string): AuthorizedChild {
    const parent = this.parent(actor);
    const child = this.own(parent, id);
    if (!child) throw new ControlError("forbidden");
    const label = this.label(id);
    const valid = () => this.parent(actor) === parent && this.own(parent, id) === child;
    return {
      repository: parent.repository,
      tree: parent.worktrees.get(child.worktreeId),
      valid,
      closeScope: () => this.closeScope(actor, id),
      exited: () => child.exited,
      active: () => parent.active,
      validate: () => {
        if (!valid()) throw new ControlError("conflict");
      },
      note: (record) => {
        this.note(parent, this.entry(record, label));
      },
    };
  }

  protected closeScope(actor: Principal, id: string) {
    const parent = this.parent(actor);
    const child = this.own(parent, id);
    if (!child) throw new ControlError("forbidden");
    const abort = new AbortController();
    parent.aborts.add(abort);
    const unsubscribe = this.childEvents.subscribe(() => {
      try {
        if (this.parent(actor) !== parent || this.own(parent, id) !== child) abort.abort();
      } catch {
        abort.abort();
      }
    });
    return {
      signal: abort.signal,
      release: () => {
        unsubscribe();
        parent.aborts.delete(abort);
      },
    };
  }

  /** Authority alone mutates launch reservations and owned-child identities. */
  private reserveReview(actor: Principal, id: string) {
    const parent = this.parent(actor);
    const child = this.own(parent, id);
    if (!child) throw new ControlError("forbidden");
    if (this.running(parent) + parent.starting >= this.childLimit()) return undefined;
    parent.starting++;
    return {
      release: () => {
        parent.starting--;
      },
      exited: (exited: boolean) => {
        child.exited = exited;
        if (!exited) delete child.finalTail;
      },
      attach: (nextId: string, reviewer: boolean) => {
        if (reviewer)
          parent.children.set(nextId, {
            worktreeId: child.worktreeId,
            reviewer: true,
            exited: this.early.delete(nextId),
            takenOver: false,
            tailAt: 0,
          });
        else child.exited ||= this.early.delete(nextId);
        this.retainEarlyExit(parent, nextId);
      },
    };
  }

  protected parent(actor: Principal): Parent {
    if (actor.role !== "orchestrator") throw new ControlError("forbidden");
    const parent = this.parents.get(actor.terminalId);
    if (!parent?.active || parent.repository !== actor.repository)
      throw new ControlError("forbidden");
    parent.generation ??= actor.generation;
    if (parent.generation !== actor.generation) throw new ControlError("forbidden");
    return parent;
  }

  protected own(parent: Parent, id: string): Child | undefined {
    const child = parent.children.get(id);
    return child && !child.takenOver ? child : undefined;
  }

  private child(id: string): Child | undefined {
    for (const parent of this.parents.values()) {
      const child = parent.children.get(id);
      if (child) return child;
    }
    return undefined;
  }

  protected running(parent: Parent): number {
    return [...parent.children.values()].filter((child) => !child.exited).length;
  }

  protected unused(parent: Parent): number {
    const unproven = this.unprovenWorktrees(parent);
    let unused = parent.uncertain;
    for (const tree of parent.worktrees.values()) {
      unproven.delete(tree.path);
      if (tree.state === "unused" || tree.state === "starting") unused++;
    }
    for (const tree of unproven.values()) if (tree.state === "unused") unused++;
    return unused;
  }

  protected launching(): boolean {
    return [...this.parents.values(), ...this.slots.values()].some(
      (parent) => parent.starting > 0 || parent.terminalId === null,
    );
  }

  protected clearEarlyExits(): void {
    if (this.launching()) return;
    for (const id of this.early) this.finishedChildren.resumed(id);
    this.early.clear();
  }

  private retire(parent: Parent): void {
    if (!parent.active) return;
    parent.active = false;
    this.attention.delete(parent);
    if (parent.terminalId !== null) this.finishedChildren.retire(parent.terminalId);
    for (const id of parent.children.keys()) this.reviews.stop(id);
    if (this.slots.get(parent.repository) === parent) this.slots.delete(parent.repository);
    for (const abort of parent.aborts) abort.abort();
    this.changed();
  }

  protected label(id: string): string {
    const row = this.host.terminals().find((entry) => entry.id === id);
    return metadataName(row?.branch ?? id);
  }

  protected entry(operation: Operation, label: string): OrchestrationEntry {
    if (
      operation.targetId &&
      ["stop", "close", "remove_worktree"].includes(operation.action) &&
      !["running", "pending_confirmation"].includes(operation.status)
    ) {
      const content = { status: operation.status, reason: operation.reason };
      if (operation.action === "remove_worktree" && this.board) {
        for (const thread of this.board.childThreads())
          if (thread.child?.worktreeId === operation.targetId) {
            if (operation.status === "succeeded") {
              void this.board.worktreeRemoved(
                thread.child.worktreeId,
                new Date(this.now()).toISOString(),
              );
              break;
            }
            void this.board.childEvent(
              thread.repository,
              thread.child,
              thread.title,
              "worktree removal",
              content,
              `${operation.operationId}-${operation.status}`,
            );
          }
      } else
        void this.recordChild(
          operation.targetId,
          operation.action,
          content,
          `${operation.operationId}-${operation.status}`,
        );
    }
    return {
      id: operation.operationId,
      action: operation.action,
      label,
      status: operation.status,
      at: this.now(),
    };
  }

  protected note(parent: Parent, entry: OrchestrationEntry): void {
    const index = parent.history.findIndex((item) => item.id === entry.id);
    if (index >= 0) parent.history.splice(index, 1);
    parent.history.push(entry);
    if (parent.history.length > HISTORY) parent.history.splice(0, parent.history.length - HISTORY);
    this.changed();
  }

  protected async finish(
    actor: Principal,
    parent: Parent,
    operations: Operations,
    operation: Operation,
    label: string,
    status: "succeeded" | "failed" | "indeterminate" | "declined",
    resultId: string | null = null,
  ): Promise<Operation> {
    const record = await operations.finish(
      actor,
      operation.operationId,
      status,
      status === "succeeded"
        ? "completed"
        : status === "failed"
          ? "error"
          : status === "declined"
            ? "user_declined"
            : "uncertain",
      resultId,
    );
    this.note(parent, this.entry(record, label));
    return record;
  }

  /** Limits and foreign targets are recorded, then rejected; retries see the same record. */
  protected async refuse(
    actor: Principal,
    parent: Parent,
    operations: Operations,
    operation: Operation,
    label: string,
    failure: ControlError["code"] | ControlError,
    reasonOverride?: keyof typeof launchRefusals,
  ): Promise<never> {
    const error = typeof failure === "string" ? new ControlError(failure) : failure;
    const code = error.code;
    const reason =
      reasonOverride ??
      (operation.action === "remove_worktree"
        ? code === "not_found"
          ? "not_owned"
          : "busy"
        : operation.action === "launch" && isLaunchRefusal(code)
          ? code
          : "refused");
    if (operation.action === "launch") console.error(`Agent launch failed: ${reason}`);
    const record = await operations.finish(actor, operation.operationId, "failed", reason);
    this.note(parent, this.entry(record, label));
    throw error;
  }
}
