import type { BoardPullRequest } from "./forge";
import type { AgentPermissionLevel } from "./agent-permissions";
import type { CopyableErrorId } from "./application-error";

import type { MessageBoardApi } from "./message-board";
import type { LaunchSelection } from "./agents";
import type { ReviewState } from "./review";
import type { Handoff } from "./handoff";
import type { DispatcherView } from "./dispatcher";
import type { PreviewOpenAction } from "./previews";
import type { ActionLogQuery, ActionLogPage } from "./action-log";
import type { CleanupProgress } from "./cleanup";
import type { GitPanelFacts, HomeShellFacts } from "./panel";
import type { AgyPluginAction } from "./agy-plugin";
import type { ExecutionSnapshot, ExecutionTransition } from "./execution";
import type { ConfirmationClient } from "./confirmation";
import type { AgentId, AgentInstallation } from "./agents";
import type { AttentionKind, VerdictAction, VerdictState } from "./evaluator";
import type { BranchInventory, CreateOutcome, Repository, Worktree } from "./worktrees";

/**
 * Main's latest view of a terminal's attention state. `verdictId` is null for user
 * actions and for verdicts that couldn't be stored.
 */
export interface TerminalState {
  /** Main-derived board presentation only; does not alter the evaluator verdict. */
  waitingOn?: number;
  outputRevision?: number;
  inputRevision?: number;
  execution?: ExecutionSnapshot | undefined;
  attentionKind?: AttentionKind;
  id: string;
  verdictId: string | null;
  state: VerdictState;
  reason: string;
  signal: string;
  confidence: number;
  timestamp: number;
}

/** A terminal Foom launched in a managed worktree. Paths identify; the renderer never picks them. */
export type McpConnection = "connecting" | "connected" | "not-connected";

export interface WorkspaceTerminal {
  /** Transient human-owned setup recipe, never replayed. */
  recipe?: boolean;
  /** Phase-2 remote child; never silently relaunched as a local process. */
  remote?: true;
  /** A recovered remote checkout without a registered repository launch target. */
  reattachOnly?: true;
  remoteCleanup?: "unreachable";
  /** Main retains cleanup ownership while the board hides a closing session. */
  closeState?: "closing" | "failed";
  placement?: { kind: "local" } | { kind: "remote"; host: string };
  /** Host-observed foreground process name; never persisted. */
  foregroundProgram?: string;
  outputRevision?: number;
  inputRevision?: number;
  /** Main-observed attachment for this live launch; never persisted. */
  mcpConnection?: McpConnection | undefined;
  execution?: ExecutionSnapshot | undefined;
  attentionKind?: AttentionKind;
  id: string;
  kind: "agent" | "shell";
  agent: AgentId;
  /** Metadata only: preserves unavailable config-agent rows, never launch authority. */
  providerOrigin?: "config" | "bundled";
  repository: string;
  worktree: string;
  branch: string | null;
  attention: "hooks" | "evaluator";
  state: TerminalState | null;
  exited?: boolean;
  conversationId?: string;
  /** No host screen exists for a restored or failed-to-relaunch session. */
  dormant?: boolean;
  /** Changes when an exited terminal is relaunched under the same ID. */
  launchVersion?: number;
  /** Known bypass argument present at launch; does not infer global agent policy. */
  bypass?: boolean;
  /** Arguments Foom applied to this invocation. */
  permissionLevel?: AgentPermissionLevel;
  /** Main-owned reviewer launch provenance retained on resume. */
  reviewer?: true;
  /** Display-only launch provenance, independent of current tile visibility. */
  hiddenByOrchestrator?: true;
  home?: boolean;
  machine?: boolean;
  /** Local agent session started in the profile's source directory. */
  sourceSession?: true;
  dispatcher?: DispatcherView;
  /** Runs in the Foom config folder; `repository` and `worktree` are that folder. */
  config?: boolean;
  /** Transient probe; excluded from saved sessions. */
  probe?: boolean;
  /** Public identity of the config session driving this transient probe. */
  probeOwner?: string;
  probeNote?: boolean;
  startedAt?: number;
  exitCode?: number | undefined;
  launchFlags?: readonly string[];
  /** Requested per-child options, not a claim about the provider's actual model. */
  selection?: LaunchSelection;
  /** Names of the variables Foom set from Environment settings; never values. */
  environment?: readonly string[];
  /** Main-computed orchestration role and visible action history; never persisted. */
  orchestration?: OrchestrationView;
  /** Latest child-authored report, displayed only as inert text and validated links. */
  handoff?: Handoff;
  review?: ReviewState;
  roleNotRestored?: boolean;
}

/** One orchestrator action. Labels are redacted, bounded metadata, never prompts or output. */
export interface OrchestrationEntry {
  id: string;
  action:
    | "create_worktree"
    | "launch"
    | "stop"
    | "close"
    | "remove_worktree"
    | "prompt"
    | "wake"
    | "send_keys"
    | "board_post"
    | "board_resolve"
    | "reply"
    | "take_over";
  label: string;
  status:
    | "pending_confirmation"
    | "running"
    | "succeeded"
    | "failed"
    | "declined"
    | "cancelled"
    | "indeterminate";
  at: number;
}

export type OrchestrationView =
  | {
      role: "orchestrator";
      active: boolean;
      restoreOnResume?: true;
      children: number;
      history: readonly OrchestrationEntry[];
    }
  | { role: "child"; parentId: string; takenOver: boolean };

export interface WorkspaceSnapshot {
  repositories: readonly Repository[];
  terminals: readonly WorkspaceTerminal[];
}

/** Scan results without the resolved PATH, which the renderer doesn't need. */
export interface AgentReport {
  checkedAt?: number;
  warning: string | null;
  agents: readonly AgentInstallation[];
}

export interface LaunchRequest {
  agent: AgentId;
  repository: string;
  worktree: string;
  cols: number;
  rows: number;
}

export interface StartWorktreeRequest {
  repository: string;
  branch: string;
  run: AgentId;
}

export interface WorkspaceApi {
  onFocusWorktree?(callback: (path: string) => void): () => void;
  messageBoard: MessageBoardApi;
  actionLog(query: ActionLogQuery): Promise<ActionLogPage>;
  clearActionLog(): Promise<void>;
  confirmations: ConfirmationClient;
  panelFacts(repository: string, worktree: string): Promise<GitPanelFacts>;
  sidebarInventory(scope?: "local"): Promise<SidebarInventory>;
  sidebarCommand(command: SidebarCommand, launch?: string): Promise<SidebarCommandResult>;
  cancelSidebarLaunch(id: string): Promise<void>;
  onSidebarLaunchStarted(callback: (id: string) => void): () => void;
  /** Null means the user cancelled the shared-agent confirmation. */
  startWorktree(request: StartWorktreeRequest): Promise<string | null>;
  /** Main confirms removal, including any uncommitted changes. */
  removeWorktree(id: string): Promise<boolean>;
  workspace(): Promise<WorkspaceSnapshot>;
  onWorkspaceChange(callback: (localOnly?: boolean, change?: SidebarChange) => void): () => void;
  /** Main shows the directory picker; resolves null when the user cancels. */
  addRepository(): Promise<Repository | null>;
  worktrees(repository: string): Promise<readonly Worktree[]>;
  /** Local refs for the branch field; never fetches. */
  branches(repository: string): Promise<BranchInventory>;
  /** Create only; nothing launches. Without a location, main uses the configured one. */
  createWorktree(
    repository: string,
    branch: string,
    location?: "root" | "adjacent",
    host?: string,
  ): Promise<Worktree & { outcome: CreateOutcome }>;
  scanAgents(refresh: boolean, agent?: string): Promise<AgentReport>;
  changeAgentSetup(id: string, action: string): Promise<AgentReport>;
  changeAgyPlugin(action: AgyPluginAction): Promise<AgentReport>;
  /** Null means the user cancelled the shared-agent confirmation. */
  launchAgent(
    request: LaunchRequest,
  ): Promise<{ id: string; attention: "hooks" | "evaluator" } | null>;
  /** Pass null only for the current verdict when it couldn't be stored. */
  feedback(id: string, verdictId: string | null, action: VerdictAction): Promise<void>;
  onExecution(callback: (event: ExecutionTransition) => void): () => void;
  onState(callback: (state: TerminalState) => void): () => void;
}

export interface SidebarMachine {
  host: string | null;
  name: string;
  available: boolean;
  agents: readonly { id: AgentId; name: string }[];
  repositories?: readonly string[];
}

export type SidebarChange =
  | { cause: "decisions" }
  | { cause: "git"; repository: string; generation: number }
  | {
      cause: "forge";
      repository: string;
      worktree: string;
      generation: number;
      pullRequest: BoardPullRequest | null;
    };

export interface SidebarInventory {
  generation?: number;
  machines?: readonly SidebarMachine[];
  previewActions?: readonly PreviewOpenAction[];
  previews?: readonly PreviewSummary[];
  repositories: readonly (Repository & {
    /** Display only: membership is unknown; never authorizes launch or removal. */
    unavailable?: boolean;
    worktrees: readonly Worktree[];
    cleanup?: CleanupProgress | undefined;
    canDeleteMerged?: boolean;
    mergedCount?: number;
    mergedError?: string;
    /** Most recently completed eligibility scan, including failures. */
    mergedScanGeneration?: number;
  })[];
  shell: string;
  home?: HomeShellFacts;
}
export type SidebarCommand =
  | { kind: "copy-error-text"; error: CopyableErrorId }
  | { kind: "open-handoff-link"; id: string; seq: number; index: number }
  | { kind: "home-shell" }
  | { kind: "repository-launch"; repository: string; host: string | null; run: AgentId }
  | { kind: "machine-launch"; host: string | null; run: AgentId }
  | { kind: "copy-home-path" }
  | { kind: "config-launch"; run: AgentId }
  | { kind: "copy-config-path" }
  | { kind: "open-pull-request"; repository: string; worktree: string }
  | { kind: "copy-default-branch"; repository: string; worktree: string }
  | { kind: "copy-worktree-branch"; repository: string; worktree: string }
  | { kind: "copy-worktree-head"; repository: string; worktree: string }
  | { kind: "copy-pull-request-number"; repository: string; worktree: string }
  | { kind: "copy-pull-request-url"; repository: string; worktree: string }
  | { kind: "copy-remote-url"; repository: string; worktree: string }
  | { kind: "copy-foom-session-id"; id: string }
  | { kind: "copy-parent-id"; id: string }
  | { kind: "copy-child-id"; id: string; child: string }
  | { kind: "copy-handoff-summary"; id: string; seq: number }
  | { kind: "copy-worktree-path"; repository: string; worktree: string }
  | { kind: "launch"; repository: string; worktree: string; run: AgentId }
  | { kind: "remove-worktree"; repository: string; worktree: string; attempt?: string }
  | { kind: "cleanup-worktree"; repository: string; worktree: string }
  | { kind: "prune-worktree"; repository: string; worktree: string }
  | {
      kind: "delete-merged-worktrees";
      repository: string;
      startNew?: true;
      cleanupId?: string;
    }
  | { kind: "review-kept-worktrees"; repository: string }
  | { kind: "remove-repository"; repository: string }
  | { kind: "stop"; id: string }
  | { kind: "close"; id: string }
  | { kind: "forget"; id: string }
  | { kind: "restart"; id: string }
  | { kind: "resume"; id: string }
  | {
      kind: "resume-id";
      checkout: { repository: string; worktree: string };
      agent: AgentId;
      id: string;
    }
  | { kind: "new-conversation"; id: string }
  | { kind: "copy-session-id"; id: string }
  | { kind: "make-orchestrator"; id: string }
  | { kind: "revoke-orchestrator"; id: string }
  | { kind: "elevate-dispatcher"; id: string }
  | { kind: "demote-dispatcher"; id: string }
  | { kind: "take-over"; id: string };

/** Main-owned display facts. An opaque ID grants no filesystem capability. */
export interface PreviewSummary {
  openedBy?: { terminalId: string; agent: string };
  network: boolean;
  id: string;
  repository: string;
  worktree: string;
  relativePath: string;
  kind: "markdown" | "html" | "image";
}

/** Human launch commands return their request-specific terminal identity. */
export type SidebarCommandResult = { terminalId: string } | undefined;
