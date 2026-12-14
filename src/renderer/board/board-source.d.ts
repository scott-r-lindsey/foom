import type { DataViewApi } from "../../shared/data-views";
import type { RegisteredHost } from "../../shared/registered-hosts.d";
import type { SidebarMachine } from "../../shared/workspace";
import type { MessageBoardApi } from "../../shared/message-board";
import type { SidebarCommandResult } from "../../shared/workspace";
import type { PreviewOpenAction } from "../../shared/previews";
import type { PreviewApi, PreviewBounds } from "../../shared/previews";
import type { PreviewSummary } from "../../shared/workspace";
import type { ActionLogApi } from "../../shared/action-log";
import type { GitPanelFacts, HomeShellFacts } from "../../shared/panel";
import type { WindowsApi } from "../../shared/windows";
import type { AppMenuApi } from "../../shared/app-menu";
import type { ConfirmationClient } from "../../shared/confirmation";
import type { BoardCommand } from "../../shared/board-command";
import type { SidebarRepository } from "./sidebar.d";
import type { SidebarCommand } from "../../shared/workspace";
import type { BoardRow } from "./board.d";
import type { TerminalViewSource } from "../terminal/terminal-view-source.d";
import type { TerminalActivity } from "../../shared/desktop";
import type { ConfigStatus } from "../../shared/foom-config";

import type { AgentInstallation, AgentId } from "../../shared/agents";
import type { BranchInventory, CreateOutcome, Repository, Worktree } from "../../shared/worktrees";
export interface LaunchOptions {
  registeredHosts?: readonly RegisteredHost[];
  codeFolder?: string | null;
  showNestedRepositoryNames?: boolean;
  repositories: readonly Repository[];
  agents: readonly AgentInstallation[];
  enabled: Readonly<Record<AgentId, boolean>>;
  hooks: boolean;
}
export interface WorktreeSource {
  confirmations?: ConfirmationClient;
  views?: DataViewApi;
  primeLocal?(options: LaunchOptions): void;
  /** In-memory sample sources only. */
  load?(): Promise<LaunchOptions>;
  subscribe?(listener: () => void): () => void;
  addRepository(): Promise<Repository | null>;
  /** Local refs for the branch field. */
  branches(repository: string): Promise<BranchInventory>;
  /** Create only; resolves once the sidebar lists the worktree. */
  create(
    repository: string,
    branch: string,
    host?: string,
  ): Promise<Worktree & { outcome: CreateOutcome }>;
  remove(id: string): Promise<boolean>;
}
export interface BackgroundErrorReporter {
  report(operation: string, message: string, row?: string): void;
  clear(operation: string): void;
}
/** Samples and the live source share rows, verdicts and activity batches. */
export interface BoardSource {
  onFocusWorktree?: (callback: (path: string) => void) => () => void;
  previews?: {
    /** False until the first successful inventory; unknown previews must not be pruned. */
    isReady?(): boolean;
    getSnapshot(): readonly PreviewSummary[];
    getHistory?(): readonly PreviewOpenAction[];
    copyPath?(id: string): Promise<void>;
    popout?(id: string): Promise<void>;
    network?(id: string, enabled: boolean): Promise<void>;
    reload?(id: string): Promise<void>;
    pick(worktree: string): Promise<string | null>;
    bounds(id: string, bounds: PreviewBounds): Promise<void>;
    close(id: string): Promise<void>;
    onPlace?: PreviewApi["onPlace"];
    navigation?: PreviewApi["navigation"];
    travel?: PreviewApi["travel"];
    onNavigation?: PreviewApi["onNavigation"];
  };
  messageBoard?: MessageBoardApi;
  actionLog?: ActionLogApi;
  windows?: WindowsApi;
  appMenu?: AppMenuApi;
  confirmations?: ConfirmationClient;
  readonly isDevelopment?: boolean;
  isReady?: () => boolean;
  /** False until the first successful sidebar inventory; unknown locations must not be pruned. */
  isSidebarReady?: () => boolean;
  connect?: (errors?: BackgroundErrorReporter) => () => void;
  createView?: () => TerminalViewSource;
  /** Settings/preflight recipe IDs come from main before board inventory exists. */
  createHostView?: () => TerminalViewSource;
  /** Close a Settings install and reconcile rows before pending navigation resumes. */
  closeHostSession?: (id: string) => Promise<void>;
  getMachines?: () => readonly SidebarMachine[];
  getSidebar?: () => SidebarRepository[] | readonly SidebarRepository[];
  sidebarCommand?: (
    command: SidebarCommand,
    startup?: { id: string; started: () => void },
  ) => Promise<SidebarCommandResult> | Promise<void>;
  cancelSidebarLaunch?: (id: string) => Promise<void>;
  discardStartup?: (id: string) => Promise<void>;
  panelFacts?: (repository: string, worktree: string) => Promise<GitPanelFacts>;
  homeShell?: () => HomeShellFacts | undefined;
  shellName?: () => string;
  config?: {
    status(): Promise<ConfigStatus>;
    decide?: (decision: "allow" | "keep", id: string) => Promise<ConfigStatus>;
    subscribe(listener: (status: ConfigStatus) => void): () => void;
    openFolder(): Promise<void>;
  };

  getSnapshot: () => readonly BoardRow[];
  getRepositories?: () => readonly string[];
  subscribeCommands?: (listener: (command: BoardCommand) => void) => () => void;
  subscribe: (listener: () => void) => () => void;
  subscribeActivity(listener: (batch: readonly TerminalActivity[]) => void): () => void;
  markSeen(id: string): void;
  resolve(id: string, reason: string): void | Promise<void>;
  worktrees?: WorktreeSource;
  shell?: { restart(): Promise<void> };
}
