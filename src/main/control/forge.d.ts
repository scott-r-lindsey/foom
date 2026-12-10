import type { ForgeSampleContext } from "./forge-lifecycle-types";
import type { BoardPullRequest } from "../../shared/forge";
export interface PullRequest {
  number: number;
  requestLabel?: "Merge request";
  numberPrefix?: "!";
  headSha: string;
  mergeCommit?: string;
  squashCommit?: string;
  checksMeaning?: "required" | "head-pipeline" | "commit-status";
  title?: string;
  url?: string;
  sourceName?: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  requiredChecks: "pending" | "success" | "failure" | "none" | "unknown";
}
export interface AdoptionHead {
  branch: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  sameRepository: boolean;
}
export interface ForgeMatch {
  branch: string;
  number?: number;
}
export interface AttentionCheckObservation {
  /** Opaque identity of the terminal conclusions. Main only. */
  conclusionSet?: string;
}
export interface ForgeObservation extends PullRequest, AttentionCheckObservation {
  board: BoardPullRequest;
}
export interface ForgeProvider {
  /** Main-owned host selected by routing, never derived from display output. */
  routedHost?: string;
  /** Stable manifest/remote provenance for durable numeric bindings. */
  binding?: string;
  /** Explicitly compatible bundled provenance for the same assigned host and project. */
  compatibleBinding?: string;
  acceptLegacyBinding?: boolean;
  available?(): Promise<boolean>;
  /** Regular polling floor; discovery binding follow-ups keep their one-second cadence. */
  minimumIntervalMs?: number;
  /** Main-owned request sizing; never executes commands. */
  batchSize?(matches: readonly ForgeMatch[]): number;
  /** Bound reads verify configured policy before authorizing green. */
  readsRequiredCheckPolicy?: boolean;
  batch?(
    matches: readonly ForgeMatch[],
  ): Promise<ReadonlyMap<string, ForgeObservation> | undefined>;
  resolve?(number: number): Promise<AdoptionHead | undefined>;
  /** Explicit subject lookup, including same-repository PRs from the default branch. */
  lookupNumber?(number: number): Promise<PullRequest | undefined>;
  /** Branch lookup is also reusable by PR-aware worktree creation (#337). */
  lookup(branch: string, number?: number, state?: "open" | "all"): Promise<PullRequest | undefined>;
}
export interface RemoteForgeCheckout {
  host: string;
  codeFolder: string;
  repository: string;
  path: string;
  origin: string;
}
export interface ForgeInspection {
  remote: string;
  head: string;
}
export interface ForgeWorktree {
  remoteCheckout?: RemoteForgeCheckout;
  repository: string;
  path: string;
  identity: string;
  branch: string;
}

export interface ForgeResponse {
  code: number;
  stdout: string;
  stderr: string;
}
/** Main supplies bounded execFile-style execution; the interpreter never spawns. */
export type ForgeTransport = (
  argv: readonly string[],
  optional?: boolean | "check-identity",
) => Promise<ForgeResponse>;
export interface ForgeRemote {
  host: string;
  project: string;
}
export interface ForgeBindings extends ForgeRemote {
  branch?: string;
  number?: number;
  nodeId?: string;
  query?: string;
  projectOwner?: string;
  projectName?: string;
}

export type ForgeProviderFactory = (
  remote: string,
  context?: () => Promise<ForgeSampleContext>,
) => ForgeProvider | undefined | Promise<ForgeProvider | undefined>;
