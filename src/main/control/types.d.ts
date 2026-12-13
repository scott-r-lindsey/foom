import type { HostPressure } from "../../shared/host-pressure.d";
import type { LaunchReason, launchRefusals } from "../../shared/launch-failure";
import type { WorkspaceTerminal } from "../../shared/workspace";
import type { RemovalReason } from "../worktree-outcome";
export type Role = "agent" | "orchestrator" | "dispatcher" | "cli";
export interface RepositoryPage {
  after: string | undefined;
  take: number;
  signal: AbortSignal | undefined;
}

export interface Principal {
  /** ISO timestamp when the current role was granted; refreshed on role changes. */
  readonly grantedAt: string;
  readonly generation: string;
  readonly sessionId: string;
  readonly repository: string;
  readonly worktree: string;
  readonly terminalId: string;
  readonly parentId: string | null;
  readonly role: Role;
  readonly source?: true;
}
export type Action =
  | "wake"
  | "create_worktree"
  | "launch"
  | "stop"
  | "close"
  | "remove_worktree"
  | "prompt"
  | "send_keys"
  | "board_post"
  | "board_resolve"
  | "reply";
export type Status =
  | "pending_confirmation"
  | "running"
  | "succeeded"
  | "failed"
  | "declined"
  | "cancelled"
  | "indeterminate";
export type Reason =
  | "intent"
  | "completed"
  | "refused"
  | "revoked"
  | "uncertain"
  | "error"
  | "dispatcher_capacity"
  | RemovalReason
  | LaunchReason
  | keyof typeof launchRefusals;
export interface Operation {
  readonly operationId: string;
  readonly action: Action;
  readonly targetId: string | null;
  readonly resultId: string | null;
  readonly status: Status;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reason: Reason;
  readonly pressure?: HostPressure;
  readonly boardPlacement?: "board" | "sidebar";
  readonly placement?: WorkspaceTerminal["placement"];
  /** Previous public reason for a launch whose underlying refusal is now recorded. */
  readonly legacyLaunchReason?: LaunchReason | "refused";
  readonly detail?: string;
  readonly proposal?: string;
  readonly inputHash?: string;
}
export interface StoredOperation {
  readonly actor: Principal;
  readonly key: string;
  readonly fingerprint: string;
  readonly operation: Operation;
}

export interface PairingOptions {
  repository(path: string): string | undefined;
  approve(
    repository: string,
    code: string,
    signal: AbortSignal,
    expiresAt: number,
  ): Promise<boolean>;
}
