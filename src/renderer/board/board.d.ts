import type { AgentPermissionLevel } from "../../shared/agent-permissions";
import type { WorkspaceTerminal } from "../../shared/workspace";
import type { ReviewState } from "../../shared/review";
import type { Handoff } from "../../shared/handoff";
import type { McpConnection } from "../../shared/workspace";
import type { ExecutionSnapshot } from "../../shared/execution";
import type { OrchestrationView } from "../../shared/workspace";
export type BoardState = "waiting" | "working" | "needs_input" | "done" | "failed" | "quiet_ok";
export interface BoardRow {
  /** Transient human-owned setup recipe, never replayed. */
  recipe?: boolean;
  /** Window-local launch presentation; it grants no terminal capability. */
  startup?: {
    label: string;
    remote: boolean;
    since: number;
    error?: string;
    pending?: boolean;
  };
  waitingOn?: number | undefined;
  /** Host-observed foreground process name; never persisted. */
  foregroundProgram?: string;
  execution?: ExecutionSnapshot | undefined;
  id: string;
  managed?: boolean;
  home?: boolean;
  machine?: boolean;
  sourceSession?: boolean;
  dispatcher?: WorkspaceTerminal["dispatcher"];
  placement?: WorkspaceTerminal["placement"];
  /** Runs in the Foom config folder and nests under the Foom config row. */
  config?: boolean;
  probe?: boolean;
  /** Public identity of the config session driving this transient probe. */
  probeOwner?: string;
  probeNote?: boolean;
  startedAt?: number | undefined;
  exitCode?: number | undefined;
  launchFlags?: readonly string[] | undefined;
  /** Names of the variables Foom set from Environment settings; never values. */
  environment?: readonly string[] | undefined;
  repositoryPath?: string;
  worktree?: string;
  exited?: boolean;
  conversationId?: string | undefined;
  /** No host screen exists for a restored or failed-to-relaunch session. */
  dormant?: boolean;
  unavailable?: boolean;
  /** Changes when an exited terminal is relaunched under the same ID. */
  launchVersion?: number;
  worktreeRemoved?: boolean;
  reattachOnly?: boolean;
  /** Known bypass argument present at launch; does not infer global agent policy. */
  bypass?: boolean;
  permissionLevel?: AgentPermissionLevel;
  /** Main's orchestrator role and action history, or a child's parent and takeover. */
  mcpConnection?: McpConnection | undefined;
  hiddenByOrchestrator?: true | undefined;
  orchestration?: OrchestrationView | undefined;
  handoff?: Handoff | undefined;
  review?: ReviewState | undefined;
  roleNotRestored?: boolean | undefined;
  closeFailed?: boolean | undefined;
  kind: "sample" | "shell" | "agent";
  repository: string;
  branch: string;
  agent: string;
  state: BoardState;
  reason: string;
  rate: number;
  waitingSince: number;
  seen: boolean;
  tail: string[];
  verdictId?: string | null;
}
