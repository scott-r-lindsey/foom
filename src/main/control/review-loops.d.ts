import type { Handoff } from "../../shared/handoff";
import type { ReviewState } from "../../shared/review";
import type { WorkspaceTerminal } from "../../shared/workspace";
import type { PullRequest } from "./forge.d";

export interface ReviewSnapshot {
  head: string;
  digest: string;
  /** Present only when main has established clean tracked/untracked Git state. */
  clean?: boolean;
}
export interface ReviewLoopHost {
  row: (id: string) => WorkspaceTerminal | undefined;
  report: (id: string) => Handoff | undefined;
  checks: (id: string) => PullRequest | undefined;
  waitForChecks?: (id: string, settled: () => void) => (() => void) | undefined;
  refreshChecks?: (id: string) => void;
  snapshot: (id: string) => Promise<ReviewSnapshot>;
  /** Reserves capacity and rechecks ownership immediately before spawning. Undefined means wait. */
  step: (
    authorId: string,
    reviewer: boolean,
    prompt: string,
    snapshot: ReviewSnapshot,
  ) => Promise<string | undefined>;
  /** Normal session stop, with ownership checked immediately before signaling. */
  stop: (
    id: string,
    validate: (snapshot: ReviewSnapshot) => boolean,
  ) => Promise<"stopped" | "changed" | "exited">;
  event?: (state: ReviewState, event: string, content?: unknown) => void;
  changed: () => void;
  save: () => Promise<void>;
}
export interface ReviewLoop {
  state: ReviewState;
  currentId: string;
  afterSeq: number;
  stoppingId?: string;
  awaitingExitId?: string;
  checkedAuthorSeq?: number;
  deadline?: {
    key: string;
    at: number;
    timer?: ReturnType<typeof setTimeout>;
    cancelCheckWait?: () => void;
  };
  snapshot?: ReviewSnapshot;
  number?: number;
  prompt?: string;
  busy: boolean;
  again?: boolean;
  unreadAt?: number;
  pressureSince?: number;
  pressureTimer?: ReturnType<typeof setTimeout>;
  parentTimer?: ReturnType<typeof setTimeout>;
  authorPhase?: "building" | "fixing";
}
