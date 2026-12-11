import type { RemoteControlResult } from "../shared/remote-agent";

/** Provider attachment data alone carries no workspace authority. */
export interface McpAttachment {
  readonly toolNames?: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Idempotent; preparation and the owning service may both revoke on failure. */
  dispose(): void;
}
export interface ControlLaunch extends McpAttachment {
  /** Main-only relay, retaining the local grant and never exposing its token. */
  remoteCall?: (
    method: string,
    params: unknown,
    signal?: AbortSignal,
    launchRefusals?: boolean,
    launchRefusalReceipts?: boolean,
  ) => Promise<RemoteControlResult>;
  bind: (terminalId: string, mcp?: boolean) => void;
}
