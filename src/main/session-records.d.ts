import type { ReviewOptions } from "../shared/review";
import type { Handoff } from "../shared/handoff";
import type { OrchestrationEntry, WorkspaceTerminal } from "../shared/workspace";

export interface OwnedWorktree {
  path: string;
  identity: string;
  state: "unused" | "used";
  /** Private restore hints. Neither supplies a checkout locator or grants access. */
  remoteHost?: string;
  unlocated?: true;
  reviewer?: boolean;
  pullRequest?: number;
  review?: ReviewOptions;
  closedReviews?: readonly {
    id: string;
    handoffs: readonly Handoff[];
    reviewer?: true;
    verdictRound?: number;
    acceptedReview?: AcceptedReview;
  }[];
}

/** Main-owned baseline for a reviewer borrowing an author's checkout. */
export interface SharedReview {
  /** Stored on the author before reviewer spawn; restores as a checkout hold. */
  intent?: true;
  authorId: string;
  identity: string;
  head: string;
  digest: string;
}

/** Main-owned proof that the loop accepted this exact reviewer report. */
export interface AcceptedReview {
  reviewerId: string;
  seq: number;
  round: number;
}

/** Main-owned, staged cursor for an exact live child relationship. */
export interface HandoffReadCommit {
  id: string;
  parentId: string;
  seq: number;
  validate(): void;
  commit(): void;
}

export interface StoredSession extends WorkspaceTerminal {
  acceptedReview?: AcceptedReview;
  sharedReview?: SharedReview;
  /** Private main-owned locator; never projected to the board. */
  remoteCheckout?: RemoteSavedPlacement;
  /** Transient discovery marker; never persisted or supplied to the renderer. */
  recovered?: true;
  handoffs?: readonly Handoff[];
  /** Private read cursor scoped to the saved parent relationship. */
  readHandoff?: number;
  running?: boolean;
  orchestrator?: {
    identity: string;
    /** This parent tile's checkout identity, distinct from the repository root. */
    worktreeIdentity?: string;
    history: readonly OrchestrationEntry[];
    worktrees?: readonly OwnedWorktree[];
    uncertain?: number;
  };
  parentId?: string;
}

export interface RemoteSavedPlacement {
  repository: string;
  path: string;
  identity: string;
  branch: string;
}
