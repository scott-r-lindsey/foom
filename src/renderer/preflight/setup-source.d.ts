import type { GitLabTokenApi } from "../../shared/forge-gitlab";
import type { SoundEdit } from "../../shared/sound-edit";
import type { RepositoryRequirementsApi } from "../../shared/repository-requirements";
import type { DataViewApi } from "../../shared/data-views";
import type { TerminalViewSource } from "../terminal/terminal-view-source.d";
import type { HostsAction, HostsApi } from "../../shared/registered-hosts.d";
import type { ReadinessReport } from "../../shared/readiness";
import type { ThemeKind } from "../../shared/theme-file";
import type { EnvironmentApi } from "../../shared/environment";
import type { AgyPluginAction } from "../../shared/agy-plugin";
import type {
  CodeScan,
  CodeSuggestion,
  LocalAgentInstallState,
  RepositoryUpdate,
  ScanProgress,
  SettingsPatch,
  SetupState,
} from "../../shared/setup";
import type { AgentReport } from "../../shared/workspace";
import type { Repository } from "../../shared/worktrees";
import type { ConfigStatus } from "../../shared/foom-config";
import type { UpdateNotice } from "../../shared/updates";

export type HostTerminalAction = Extract<HostsAction, { action: "recipe" | "trust-origin" }>;

/** What preflight needs from main. Components use this, never the bridge directly. */
export interface SetupSource {
  editAgent?(id: string, enabled: boolean): Promise<SetupState>;
  editArguments?(
    id: string,
    expected: readonly string[],
    args: readonly string[],
  ): Promise<SetupState>;
  editSound?(edit: SoundEdit): Promise<SetupState>;
  views?: DataViewApi;
  /** Embedded recipes started in this Settings window. */
  installs?: {
    sessions(): ReadonlyMap<string, string>;
    hostActions?(): ReadonlyMap<string, HostTerminalAction>;
    hasSessions(): boolean;
    running(): Promise<boolean>;
    close(): Promise<void>;
    /** Release observers on renderer teardown; native quit still owns process shutdown. */
    dispose(): void;
  };
  hostTerminal?: {
    stop?(id: string): Promise<void>;
    createView(): TerminalViewSource;
    observe(id: string, listener: (exit: { exited: boolean; code?: number }) => void): () => void;
  };
  githubSignInSessions?: () => ReadonlyMap<string, boolean>;
  githubSignIn?: HostsApi["githubSignIn"];
  copyHost?: HostsApi["copyHost"];
  hosts?: HostsApi["hosts"];
  repositoryRequirements?: RepositoryRequirementsApi["repositoryRequirements"];
  localAgentInstall?: (id?: string) => Promise<LocalAgentInstallState>;
  restartToUpdate?(): Promise<void>;
  dismissUpdateNotice?(notice: UpdateNotice): Promise<void>;
  checkReadiness?(): Promise<ReadinessReport>;
  listTerminalFonts?(refresh?: boolean): Promise<readonly string[]>;
  openThemesFolder(kind: ThemeKind): Promise<void>;
  state(): Promise<SetupState>;
  save(patch: SettingsPatch, themeDigest?: string): Promise<SetupState>;
  scanAgents(refresh: boolean, agent?: string): Promise<AgentReport>;
  changeAgentSetup?(id: string, action: string): Promise<AgentReport>;
  changeAgyPlugin(action: AgyPluginAction): Promise<AgentReport>;
  repositories(): Promise<readonly Repository[]>;
  suggestions(): Promise<readonly CodeSuggestion[]>;
  /** Null picks a folder with the native picker; resolves null if cancelled. */
  scan(
    id: string,
    folder: string | null,
    onProgress: (progress: ScanProgress) => void,
  ): Promise<CodeScan | null>;
  apply(selected: readonly string[]): Promise<RepositoryUpdate>;
  editRepositories?(paths: readonly string[], registered: boolean): Promise<RepositoryUpdate>;
  /** Settings → Environment; absent where main offers none, such as sample boards. */
  environment?: EnvironmentApi;
  gitLabTokens?: GitLabTokenApi;
  config?: {
    views?: DataViewApi;
    status(): Promise<ConfigStatus>;
    decide: (decision: "allow" | "keep", id: string) => Promise<ConfigStatus>;
    openFolder(): Promise<void>;
    subscribe(listener: (status: ConfigStatus) => void): () => void;
  };
  /** Settings changed in main, for example by a zoom shortcut. */
  subscribe(listener: (state: SetupState) => void): () => void;
}
