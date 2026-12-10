import type { readControlErrorDetails } from "./control-errors";
import type { AgentPermissionLevel } from "./agent-permissions";
import type { HostPressure } from "./host-pressure.d";
/** Bounded host evidence; contains no file content or process authority. */
export interface RemoteReviewSnapshot {
  head: string;
  digest: string;
  /** Missing on older hosts: never assume a checkout is clean without evidence. */
  clean?: boolean;
}
import type { HookSignal } from "./hooks";
/** Main-only mapping; paths authorize nothing without the selected local checkout. */
export interface RemoteAgentSpec {
  /** Registered main checkout with this exact credential-free origin. */
  orchestratorOrigin?: string;
  reviewer?: true;
  childPressure?: true;
  agent: string;
  repository: string;
  worktree: string;
  defaults: string[];
  prompt?: string;
  conversationId?: string;
  hooks: boolean;
  permissionLevel?: AgentPermissionLevel;
  checkoutIdentity?: string;
  reviewSnapshot?: RemoteReviewSnapshot;
}
export type RemoteControlResult =
  | { type: "identity"; alias: string; role: "child" | "orchestrator"; capabilities: string[] }
  | { type: "orchestrator-result"; payload: string }
  | ({ type: "orchestrator-error"; error: string } & ReturnType<typeof readControlErrorDetails>)
  | { type: "handoff"; seq: number; status: "done" | "blocked" | "failed"; timestamp: string }
  | {
      type: "manual";
      value:
        | { sections: { id: string; title: string; summary: string }[] }
        | { id: string; title: string; text: string; page: number; nextPage?: number };
    }
  | {
      type: "error";
      error:
        | "phase_2_restricted"
        | "invalid_request"
        | "unavailable"
        | "no_parent"
        | "unauthorized";
    };
export interface RemoteAgentReady {
  channels?: string[];
  hooks: boolean;
  permissionLevel?: AgentPermissionLevel;
  mcp: boolean;
  conversationId?: string;
}
/** Main-only callbacks. Never serialized to a host or accepted through IPC. */
export interface RemoteAgentBinding {
  /** Installed by the main transport; opens the remote relay after grant binding. */
  activate?(): void;
  pressure?: (value: HostPressure) => void;
  spec: RemoteAgentSpec;
  authorize(): Promise<void>;
  /** Recheck captured parent/operation authority synchronously before agent-start. */
  start(): void;
  call(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    launchRefusals?: boolean,
    launchRefusalReceipts?: boolean,
  ): Promise<RemoteControlResult>;
  hook(signal: HookSignal): void | Promise<void>;
  ready(value: RemoteAgentReady): void;
}
