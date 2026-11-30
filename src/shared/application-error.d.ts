import type { copyableErrorText } from "./application-errors";
/** Closed vocabulary for errors crossing a desktop capability boundary. */
export type ApplicationErrorCode =
  | "origin-auth"
  | "origin-host-key"
  | "origin-unreachable"
  | "timed-out"
  | "checkout-invalid"
  | "remote-host-unavailable"
  | "launch-cancel-incomplete"
  | "preview-file-unreadable"
  | "preview-image-invalid"
  | "settings-edit-conflict"
  | "operation-failed"
  | "session-has-children"
  | "agent-permission-conflict"
  | "agent-permission-acknowledgement"
  | "agent-permission-unavailable"
  | "theme-selection-changed"
  | "settings-busy"
  | "preflight-installer-running"
  | "settings-lock-corrupt"
  | "settings-lock-unsupported"
  | "session-busy"
  | "session-running"
  | "session-remote-unreachable"
  | "worktree-prunable"
  | "worktree-locked"
  | "worktree-missing"
  | "worktree-main"
  | "worktree-removal-incomplete"
  | "prune-unsafe";

export type CopyableErrorId = keyof typeof copyableErrorText;
