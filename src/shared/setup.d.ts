import type { RepositoryRequirementsApi } from "./repository-requirements";
import type { RegisteredHost, HostsApi } from "./registered-hosts.d";
import type { UpdateNotice, UpdateState } from "./updates";
import type { ReadinessReport } from "./readiness";
import type { ThemeCatalog, ThemeKind } from "./theme-file";
import type { InterfaceThemeChoice } from "./interface-theme";
import type { SoundSettings } from "./sound";
import type { TerminalThemeChoice } from "./terminal-theme";
import type { AgentPermissionSettings } from "./agent-permissions";
import type { AgentValues } from "./agents";
import type { Repository } from "./worktrees";
/** The launch arguments displayed when the user began editing one agent. */
export interface ArgumentBaseline {
  readonly id: string;
  readonly args: readonly string[];
}
/** Everything first-run setup decides. Stored in main; the renderer holds only a copy. */
export interface Settings {
  /** Main-owned host authorizations, never agent-editable config. */
  registeredHosts?: readonly RegisteredHost[];
  setupComplete: boolean;
  /** Profile-only update network opt-out. */
  checkForUpdates: boolean;
  /** The user answered the optional Antigravity plugin offer. */
  agyPluginOfferAnswered: boolean;
  /** Attach Foom's hooks per launch. Off means every agent uses the evaluator. */
  hooks: boolean;
  agentHooks?: Readonly<Record<string, boolean>>;
  restoreSessions: boolean;
  /** Profile preference. Only main supplies the availability projection. */
  persistentShells?: boolean;
  localHostAvailable?: boolean;
  showNewChildren: "always" | "never" | "orchestrator";
  closeFinishedAgents: boolean;
  wakeOrchestrator: boolean;
  wakeIntervalMinutes: number;
  /** Starting, running and stopping children per orchestrator, integer 1–16. */
  concurrentChildren: number;
  reviewRounds: number;
  /** User-chosen provider for omitted orchestration agent parameters; null means require one. */
  defaultAgent: string | null;
  /** Git activity window in days, integer 1–365, default 30. */
  recentRepositoryDays: number;
  /** Minutes before unread child events need the human; 0 disables, integer 0–1440. */
  unreadChildMinutes: number;
  /** Orchestrators may remove their own merged, clean worktrees without review. Profile only. */
  autoRemoveMergedWorktrees: boolean;
  /** Unset until the first GitHub CLI login probe. Profile only. */
  showPullRequests?: boolean;
  /** Display repository paths relative to codeFolder; off by default. Profile only. */
  showNestedRepositoryNames: boolean;
  /** macOS-only, profile preference; selection text remains in renderer memory. */
  middleClickPaste: boolean;
  copyOnSelect: boolean;
  /** Profile-only OSC 52 write consent; off by default. Reads are always refused. */
  terminalClipboardWrites: boolean;
  /** Profile-only forge preferences; consumed by a future provider migration. */
  forges: Readonly<Record<string, boolean>>;
  forgeHosts: Readonly<Record<string, string>>;
  githubTransports: Readonly<Record<string, "auto" | "native" | "cli">>;
  gitlabTransports: Readonly<Record<string, "auto" | "native" | "cli">>;
  agents: AgentValues<boolean>;
  agentArguments: AgentValues<readonly string[]>;
  /** Profile-only launch preferences. Full access carries main-owned consent. */
  agentPermissions?: AgentPermissionSettings;
  /** Main-owned acknowledgement; renderer save requests may not set this. */
  agentBypassAcknowledged: AgentValues<boolean>;
  /** Profile-only main-owned provider/disclosure identities; old ID-only consent grants no trust. */
  agentBypassIdentities?: Readonly<Record<string, string>>;
  /** Default for new worktrees: Foom's folder, or next to the repository. */
  worktreeLocation: "root" | "adjacent";
  panelColor: "vivid" | "subtle" | "plain";
  /** Default (follow) tracks OS appearance live; fixed themes supply their own base. */
  interfaceTheme: InterfaceThemeChoice;
  /** Interface zoom in percent, 80–150 in steps of 10, then 175, 200, 250 and 300. Terminal font size is separate. */
  interfaceScale: number;
  /** Terminal text size in CSS pixels, 10–32 in whole pixels. */
  terminalFontSize: number;
  /** Validated family name; bundled default and monospace always remain fallbacks. */
  terminalFont: string;
  terminalTheme: TerminalThemeChoice;
  terminalCursorStyle: TerminalCursorStyle;
  terminalCursorBlink: boolean;
  sound: SoundSettings;
  /** Where the user keeps their code; preflight scans it for repositories. */
  codeFolder: string | null;
  /** Profile-only canonical working directory for new local agent sessions. */
}

/** A repository found in the code folder. */
export interface FoundRepository {
  path: string;
  name: string;
  /** Path relative to the code folder, for display. */
  relative: string;
  branch: string | null;
  /** Latest git activity (ms since epoch), from reflog, index and HEAD file times. */
  lastActive: number | null;
  /** Active within recentRepositoryDays at scan time. */
  recent: boolean;
  /** Already added to Foom. */
  added: boolean;
}

export interface CodeScan {
  folder: string;
  repositories: readonly FoundRepository[];
  /** Folders looked at. */
  folders: number;
  /** The scan stopped at its folder limit before finishing. */
  truncated: boolean;
}

/** A common code folder that exists, with how many repositories a quick look found. */
export interface CodeSuggestion {
  path: string;
  repositories: number;
  /** The quick look stopped at its limit; there may be more. */
  more: boolean;
}

export interface ScanProgress {
  folders: number;
  repositories: number;
}

/** After applying a selection: what's added now, and anything refused. */
export interface RepositoryUpdate {
  repositories: readonly Repository[];
  failures: readonly { path: string; message: string }[];
}

export type TerminalCursorStyle = "block" | "bar" | "underline";
export type TerminalCursor = { cursorStyle: TerminalCursorStyle; cursorBlink: boolean };

export type SettingsPatch = Partial<Settings>;

export interface SetupState {
  updates?: UpdateState;
  themes?: ThemeCatalog;
  settings: Settings;
  worktreeRoot: string;
}

export interface LocalAgentInstallState {
  available: readonly string[];
  recipeSession?: string;
  activeInstall?: { agent: string; session: string };
}

export interface SetupApi extends HostsApi, RepositoryRequirementsApi {
  localAgentInstall(id?: string): Promise<LocalAgentInstallState>;
  restartToUpdate(): Promise<void>;
  dismissUpdateNotice(notice: UpdateNotice): Promise<void>;
  checkReadiness(): Promise<ReadinessReport>;
  listTerminalFonts(refresh?: boolean): Promise<readonly string[]>;
  listThemes(): Promise<ThemeCatalog>;
  openThemesFolder(kind: ThemeKind): Promise<void>;
  setupState(): Promise<SetupState>;
  saveSetup(patch: SettingsPatch, themeDigest?: string): Promise<SetupState>;
  /** Persisted settings after a save or a main-process zoom shortcut. */
  onSetupChange(callback: (state: SetupState) => void): () => void;
  /** Common code folders under the home folder, such as ~/code, that hold repositories. */
  codeSuggestions(): Promise<readonly CodeSuggestion[]>;
  /**
   * Scans a code folder. `folder` must be a suggestion or the saved code folder; null
   * shows the folder picker. Resolves null if the picker is cancelled.
   */
  scanCode(
    id: string,
    folder: string | null,
    onProgress: (progress: ScanProgress) => void,
  ): Promise<CodeScan | null>;
  /**
   * Preflight makes the added repositories among the last scan's results exactly `selected`.
   * Paths must come from that scan.
   */
  applyRepositories(selected: readonly string[]): Promise<RepositoryUpdate>;
  /** Settings adds or removes only the given paths from its latest scan. */
  editRepositories(paths: readonly string[], registered: boolean): Promise<RepositoryUpdate>;
}
