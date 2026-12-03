import { randomUUID } from "node:crypto";
import type { WorkspaceTerminal } from "../../shared/workspace";
import type { ReviewState } from "../../shared/review";
import type { HandoffMetadata } from "../../shared/handoff";
import type { AttentionCheckObservation, PullRequest } from "./forge.d";
import { sessionExecution } from "./metadata";
import { ControlError } from "../../shared/control-validation";

export const ATTENTION_STALL_MS = 5 * 60 * 1000;
const HISTORY_LIMIT = 4096;
const PAGE_LIMIT = 100;

interface Observation {
  row: WorkspaceTerminal;
  readHandoff: number;
  handoffs: readonly HandoffMetadata[];
  review?: ReviewState | undefined;
  settledChecks?: (PullRequest & AttentionCheckObservation) | undefined;
}

interface ChildAttention {
  input?: {
    kind: "needs_input" | "permission";
    launch: number | undefined;
    revision: number | undefined;
  };
  report: number;
  lastFailure?: string;
  review: ReviewState["phase"] | undefined;
  stall?: { key: string; due: number; reported: boolean };
}

type EventDetails =
  | {
      kind:
        | "needs_input"
        | "permission"
        | "review_escalated"
        | "review_clean"
        | "waiting_on_parent"
        | "stall"
        | "checks_failed";
      reason: string;
    }
  | { kind: "handoff"; reason: HandoffMetadata["status"]; seq: number };

interface AttentionEvent {
  event: number;
  id: string;
  details: EventDetails;
}

/** One generation's bounded journal. It retains only explicit attention facts. */
export class AttentionEvents {
  private readonly epoch = randomUUID();
  private readonly children = new Map<string, ChildAttention>();
  private events: AttentionEvent[] = [];
  private readonly reportedFailures = new Map<string, string>();
  private sequence = 0;
  private droppedThrough = 0;

  sync(observations: readonly Observation[], now: number): number {
    const visible = new Map(observations.map((observation) => [observation.row.id, observation]));
    let ownershipChanged = false;
    for (const id of this.children.keys()) {
      if (visible.has(id)) continue;
      this.children.delete(id);
      ownershipChanged = true;
    }
    if (ownershipChanged) {
      for (const [key, id] of this.reportedFailures)
        if (!visible.has(id)) this.reportedFailures.delete(key);
    }
    this.events = this.events.filter(({ event, id, details }) => {
      const observation = visible.get(id);
      if (!observation) return false;
      if (details.kind !== "handoff") return true;
      if (details.seq <= observation.readHandoff) return false;
      if (details.seq >= (observation.handoffs[0]?.seq ?? Infinity)) return true;
      this.droppedThrough = Math.max(this.droppedThrough, event);
      return false;
    });
    let due = Infinity;
    for (const observation of observations) due = Math.min(due, this.observe(observation, now));
    return due;
  }

  position(cursor: string | undefined): number {
    if (cursor === undefined) return 0;
    const prefix = `${this.epoch}_`;
    const position = Number(cursor.slice(prefix.length));
    if (
      !cursor.startsWith(prefix) ||
      !Number.isSafeInteger(position) ||
      position < 0 ||
      position > this.sequence ||
      cursor !== `${prefix}${String(position)}`
    )
      throw new ControlError("invalid_request");
    return position;
  }

  read(after: number) {
    const page = this.events.filter(({ event }) => event > after).slice(0, PAGE_LIMIT);
    const position = page.length === PAGE_LIMIT ? (page.at(-1)?.event ?? after) : this.sequence;
    return {
      events: page.map(({ id, details }) => ({ id, ...details })),
      cursor: `${this.epoch}_${String(position)}`,
      overflow: after < this.droppedThrough,
    };
  }

  private observe(
    { row, handoffs, review, settledChecks, readHandoff }: Observation,
    now: number,
  ): number {
    const id = row.id;
    let child = this.children.get(id);
    if (!child) {
      child = { report: 0, review: undefined };
      this.children.set(id, child);
      const oldest = handoffs[0];
      if (oldest && oldest.seq > readHandoff + 1) this.droppedThrough = ++this.sequence;
    }
    const { current, execution, reported } = sessionExecution(row);
    // Output can invalidate a verdict before its replacement arrives. Keep the
    // observed prompt through that gap. A new prompt waits for its classification.
    if (reported === "needs_input" && current) {
      const kind = row.state?.attentionKind === "permission" ? "permission" : "needs_input";
      const launch = execution?.launch;
      const revision = execution?.revision;
      // A coalesced working-to-blocked transition can leave the prompt kind unchanged.
      if (
        child.input?.kind !== kind ||
        child.input.launch !== launch ||
        child.input.revision !== revision
      ) {
        this.emit(id, {
          kind,
          reason: kind === "permission" ? "Child needs a permission decision" : "Child needs input",
        });
        child.input = { kind, launch, revision };
      }
    } else if (
      current ||
      reported === "working" ||
      reported === "exited" ||
      execution?.phase === "starting"
    ) {
      delete child.input;
    }
    const phase = review?.phase;
    const active =
      phase === "building" ||
      phase === "reviewing" ||
      phase === "fixing" ||
      phase === "waiting-on-parent";
    const handoff = handoffs.at(-1);
    if (!active) {
      for (const handoff of handoffs) {
        if (handoff.seq <= Math.max(child.report, readHandoff)) continue;
        this.emit(id, { kind: "handoff", reason: handoff.status, seq: handoff.seq });
      }
    }
    if (handoff) child.report = handoff.seq;
    const author = review?.authorId === id;
    if (author && phase !== child.review) {
      if (phase === "waiting-on-parent")
        this.emit(id, { kind: "waiting_on_parent", reason: "Author is waiting for its parent" });
      else if (phase === "clean")
        this.emit(id, { kind: "review_clean", reason: "Review approved the changes" });
      else if (phase === "escalated")
        this.emit(id, {
          kind: "review_escalated",
          reason: review.reason ?? "Review needs intervention",
        });
    }
    child.review = phase;
    const idle =
      row.exited ||
      (!child.input && (execution?.phase === "idle" || (!execution && reported !== "working")));
    if (
      idle &&
      (!review || author) &&
      settledChecks?.state === "OPEN" &&
      settledChecks.requiredChecks === "failure"
    ) {
      const key = JSON.stringify([
        id,
        settledChecks.number,
        settledChecks.headSha,
        settledChecks.conclusionSet,
      ]);
      if (child.lastFailure !== key && !this.reportedFailures.has(key)) {
        // Keep delivering new failures as the bounded identity history rolls over.
        const atCapacity = this.reportedFailures.size === HISTORY_LIMIT;
        if (atCapacity) {
          const oldest = this.reportedFailures.keys().next().value;
          if (oldest !== undefined) this.reportedFailures.delete(oldest);
        }
        this.reportedFailures.set(key, id);
        this.emit(id, {
          kind: "checks_failed",
          reason: "PR required checks finished red while the child was idle",
        });
        if (atCapacity) this.droppedThrough = this.sequence;
      }
      child.lastFailure = key;
    }
    const authorStalled = author && (phase === "building" || phase === "fixing");
    const reviewerStalled = !author && phase === "reviewing" && !row.exited && !handoff;
    if (!review || !idle || review.waiting || (!authorStalled && !reviewerStalled)) {
      delete child.stall;
      return Infinity;
    }
    const key = JSON.stringify([
      phase,
      review.round,
      execution?.launch,
      execution?.turn,
      handoff?.seq,
    ]);
    if (child.stall?.key !== key)
      child.stall = { key, due: now + ATTENTION_STALL_MS, reported: false };
    const stall = child.stall;
    if (stall.reported) return Infinity;
    if (now < stall.due) return stall.due;
    stall.reported = true;
    const checks =
      handoff?.status === "done" ? (settledChecks?.requiredChecks ?? "unknown") : undefined;
    this.emit(id, {
      kind: "stall",
      reason: reviewerStalled
        ? "Reviewer has been idle without a verdict for five minutes"
        : checks === "pending"
          ? "Done author is idle and required checks are still pending"
          : checks === "unknown" || checks === "none"
            ? "Done author is idle and required checks are unknown or stale"
            : "Author has been idle in the review phase for five minutes",
    });
    return Infinity;
  }

  private emit(id: string, details: EventDetails): void {
    this.events.push({ event: ++this.sequence, id, details });
    if (this.events.length > HISTORY_LIMIT)
      this.droppedThrough = Math.max(this.droppedThrough, this.events.shift()?.event ?? 0);
  }
}
