export type CleanupReason =
  | "main checkout"
  | "unavailable"
  | "running"
  | "resumable conversation"
  | "uncommitted changes"
  | "not merged"
  | "worktree changed"
  | "not started"
  | "removal failed"
  | "fetch failed"
  | "branch kept";
export interface CleanupItem {
  id: string;
  path: string;
  branch: string;
  state: "queued" | "removing" | "removed" | "kept" | "error";
  reason?: CleanupReason;
  /** Bounded untracked and ignored paths reviewed before force removal. */
  changes?: string;
  omittedChanges?: number;
}
export interface CleanupProgress {
  id?: string;
  total: number;
  done: number;
  phase: "fetch" | "remove" | "finished";
  stopped: boolean;
  items: readonly CleanupItem[];
}
export interface CleanupDialog {
  reviewOnly?: true;
  checkingCount?: number;
  fetchedAt?: number;
  error?: "fetch failed";
  stage: "checking" | "ready" | "run";
  progress: Omit<CleanupProgress, "items"> & { items: readonly Omit<CleanupItem, "path">[] };
}
/** Main-only capability, never sent over IPC. */
export interface CleanupFeed {
  /** A cold eligibility review waits for its first scan before IPC opens a dialog. */
  waitForPresentation?(): Promise<void>;
  isCurrent?(): boolean;
  dismissResults?(): void;
  /** Recheck a queued review before its first render. False skips the dialog. */
  preparePresentation?(): boolean;
  current(): CleanupDialog;
  subscribe(listener: () => void): () => void;
  act(): void;
}
