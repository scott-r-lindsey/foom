import type { CleanupDialog, CleanupFeed } from "./cleanup";
import type { InterfaceTheme } from "./interface-theme";
import type { DispatcherRepository } from "./dispatcher";
export interface ArmedConfirmation {
  nonce: string;
  target: string;
  label: string;
}
export interface ConfirmationClient {
  onApprovals?(callback: (count: number) => void): () => void;
  openApprovals?(): Promise<void>;
  onScrim?(callback: (visible: boolean) => void): () => void;
  onRemovalAccepted?(callback: (attempt: string) => void): () => void;
  onDialog?(callback: () => void): () => void;
  subscribe(callback: (arm: ArmedConfirmation | null, accepted?: boolean) => void): () => void;
  confirm(arm: ArmedConfirmation): Promise<void>;
  cancel(): Promise<void>;
}
export interface RemovalItem {
  id: string;
  branch: string;
  path: string;
  changes: string;
  /** Main-owned count of distinct Git paths before display decoding. */
  fileCount?: number;
  pullRequest?: { number: number; state: "OPEN" | "CLOSED" | "MERGED" };
}
export interface RemovalFeed {
  current(): readonly RemovalItem[];
  subscribe(listener: () => void): () => void;
  select(ids: readonly string[]): void;
}
export interface DialogSummaryLine {
  text: string;
  /** Main-owned full text for the tooltip and accessible summary name. */
  title?: string;
}
/** Display-only facts produced by plugin setup in main. */
export interface PluginSetupProgress {
  phase: "running" | "success" | "failure";
  steps: readonly {
    id: "check" | "verify" | "uninstall" | "recheck" | "install" | "enable" | "remove" | "confirm";
    label: string;
    state: "pending" | "running" | "done" | "failed";
  }[];
  commands: readonly {
    command: string;
    title?: string;
    exit: number | null;
    durationMs: number;
  }[];
  receipt?: string;
  location: string;
}
export interface PluginSetupFeed {
  current(): PluginSetupProgress | undefined;
  subscribe(listener: () => void): () => void;
  accept(): void;
}
export type ApprovalKind =
  | "Worktree removal"
  | "Authority"
  | "Plugin trust"
  | "Host trust"
  | "Credentials"
  | "Background";
export interface ApprovalRow {
  origin: string;
  kind: ApprovalKind;
  repeats: number;
  request: Omit<DialogRequest, "approvals">;
}
/** Main-only queue capability, never exposed to either renderer. */
export interface ApprovalFeed {
  current(): readonly ApprovalRow[];
  subscribe(listener: () => void): () => void;
  answer(id: string, accepted: boolean | readonly string[]): void;
  presented(visible: boolean): void;
}
export interface DialogContent {
  /** Main-only provenance: a confirmation answering the human’s current action. */
  userAction?: true;
  /** Restoring focus after this local action skips the board's remote refresh. */
  localOnly?: true;
  approvalFeed?: ApprovalFeed;
  approvals?: readonly ApprovalRow[];
  /** Main-owned attribution and semantic identity, stripped before rendering. */
  approval?: { kind: ApprovalKind; origin: string; key?: string; windowId?: number };
  /** Main-only lifecycle; stripped before rendering. */
  pluginFeed?: PluginSetupFeed;
  pluginSetup?: PluginSetupProgress;
  /** Main-only grouping key and removal snapshot. */
  removal?: { group: string; item: RemovalItem };
  /** Main-only live review. */
  removalFeed?: RemovalFeed;
  removals?: readonly RemovalItem[];
  dispatcherRepositories?: readonly DispatcherRepository[];
  /** Main-only callback. The trusted dialog validates the selected repository paths. */
  selectDispatcherRepositories?: (paths: readonly string[]) => void;
  reply?: { context: string; text: string };
  cleanup?: CleanupDialog;
  /** Main-only; stripped before rendering. */
  feed?: CleanupFeed;
  title: string;
  accept: string;
  cancel?: "Not now" | "Keep open";
  detail?: string;
  quiet?: string;
  subject?: string;
  glyph?: "trash" | "branch" | "power" | "orbit" | "dispatcher" | "link" | "shield" | "bell";
  note?: string;
  sections?: readonly {
    label: string;
    items: readonly string[];
    arguments?: boolean;
    /** Main-authored summary; its presence makes the full section collapsible. */
    summary?: readonly DialogSummaryLine[];
  }[];
  facts?: readonly { label: string; value: string; mono?: boolean }[];
  arguments?: readonly string[];
  pairing?: { code: string; expiresAt: number };
  worktrees?: readonly { branch: string; reason?: string }[];
  worktreePath?: string;
  changes?: string;
  discardCount?: number;
  omittedChanges?: number;
  sessions?: readonly { id: string; name: string; location: string; state: string }[];
}
export interface DialogRequest
  extends Omit<
    DialogContent,
    | "feed"
    | "removal"
    | "removalFeed"
    | "pluginFeed"
    | "approvalFeed"
    | "approval"
    | "userAction"
    | "localOnly"
    | "selectDispatcherRepositories"
  > {
  id: string;
  /** Main-owned revision of the queue window’s native bounds. */
  geometryRevision?: number;
  /** Main has completed the native presentation attempt for this request. */
  presented: boolean;
  theme: InterfaceTheme;
}
export type CleanupDismissIntent = "hide" | "done" | "auto-close";

export interface ConfirmationWindowApi {
  render(callback: (request: DialogRequest | null) => void): () => void;
  hideApprovals(): void;
  copyPath(id: string, pathId: string): Promise<void>;
  size(value: { width: number; height: number }): void;
  answer(id: string, accepted: boolean | readonly string[] | CleanupDismissIntent): void;
}

/** Main-only requests: click-again is misclick protection, not a trust boundary. */
export type WorkspaceConfirmation =
  | { kind: "remove" | "stop" | "shared-agent" }
  | {
      kind: "merged-worktrees";
      feed?: CleanupFeed;
      worktrees: readonly { branch: string; reason?: string }[];
      subject?: string;
    }
  | { kind: "dirty-worktree"; title: string; branch?: string; path?: string; changes: string }
  | {
      kind: "orchestrator";
      /** Captured principal/checkout identity; main-only queue deduplication. */
      approvalKey: string;
      restoreOnResume?: true;
      agent: string;
      subject?: string;
      replacing?: string;
    };
export interface ConfirmWorkspace {
  (request: WorkspaceConfirmation): Promise<boolean>;
  /** Main-only presentation observer. Its return value never authorizes removal. */
  onRemoval?: (phase: "remote-review" | "accepted") => void;
}

/** Main-only outcome; never supplied by a renderer or sent over IPC. */
export type DialogOutcome =
  | "accepted"
  | "declined"
  | "cancelled"
  | "owner-reloaded"
  | "unavailable";
/** Item removals retain the existing batching/boolean request API. */
export type PlainDialogContent = Omit<DialogContent, "removal"> & { removal?: never };
