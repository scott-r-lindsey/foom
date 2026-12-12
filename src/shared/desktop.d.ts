import type { HostSuggestion, HostSuggestionResult } from "./registered-hosts.d";
import type { GitLabTokenApi } from "./forge-gitlab";
import type { SoundEdit } from "./sound-edit";
import type { SetupState } from "./setup";
import type { SettingsSection } from "./settings-window";
import type { DataViewApi } from "./data-views";
import type { TerminalPaste } from "./image-paste.d";
import type { RemoteTarget } from "./remote-host";
import type { PreviewApi } from "./previews";
import type { EnvironmentApi } from "./environment";
import type { WindowsApi } from "./windows";
import type { SoundApi } from "./sound";
import type { AppMenuApi } from "./app-menu";
import type { AgentEvidence } from "./agent-detection";
import type { BoardCommand } from "./board-command";
export interface TerminalActivity {
  id: string;
  rate: number;
}
export type ShellState = { phase: "running" } | { phase: "prompt"; exitCode: number };
export interface TerminalTelemetry {
  onForeground?(id: string, name: string): void;
  onEvidence?(id: string, evidence: AgentEvidence): void;
  onShellState?(id: string, state: ShellState): void;
  onOutput?(id: string): void;
  onActivity?(batch: TerminalActivity[]): void;
  onQuiet?(id: string): void;
}
export interface TerminalSpec {
  /** Main-only startup cancellation, removed before host serialization. */
  signal?: AbortSignal;
  /** Measured bundled recipient capability, main-only; shells/config providers omit it. */
  imagePaste?: boolean;
  /** Main-only development spike; never copied from renderer payloads. */
  remote?: RemoteTarget;
  /** Main-selected ID when replacing an exited session. Never accepted from renderer launch data. */
  id?: string;
  /** Main opts interactive shells into invocation-scoped lifecycle integration. */
  shellIntegration?: boolean;
  /** Main-only probes supply a complete, inspected login environment. */
  replaceEnvironment?: boolean;
  /** Fixed Settings recipe can need time after SIGHUP to clean its private files. */
  settingsRecipe?: boolean;
  command: string;
  args: readonly string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: Readonly<Record<string, string>>;
}
import type { SetupApi } from "./setup";
import type { ConfigApi } from "./foom-config";
import type { WorkspaceApi } from "./workspace";

export interface DesktopApi
  extends WorkspaceApi,
    SetupApi,
    ConfigApi,
    EnvironmentApi,
    DataViewApi,
    GitLabTokenApi {
  editAgent(id: string, enabled: boolean): Promise<SetupState>;
  editArguments(
    id: string,
    expected: readonly string[],
    args: readonly string[],
  ): Promise<SetupState>;
  editSound(edit: SoundEdit): Promise<SetupState>;
  settingsWindow?: {
    open(section?: SettingsSection): Promise<void>;
    close(): Promise<void>;
    openConfigLaunchers(): Promise<void>;
    onConfigLaunchers: (callback: () => void) => () => void;
    hostSuggestion(): Promise<HostSuggestion | undefined>;
    hostResult(code: Extract<HostSuggestionResult, "cancelled" | "failed">): Promise<void>;
    section(): Promise<SettingsSection>;
    rememberSection(section: SettingsSection): Promise<void>;
    onSection(callback: (section: SettingsSection) => void): () => void;
    onEditsFlush: (callback: () => void | Promise<void>) => () => void;
    onClose(callback: () => void): () => void;
  };
  previews?: PreviewApi;
  windows?: WindowsApi;
  sounds: SoundApi;
  readonly isDevelopment: boolean;
  readonly appMenu: AppMenuApi;
  create(cols: number, rows: number): Promise<{ id: string; title: string }>;
  attach(id: string, mode?: "refresh"): Promise<void>;
  detach(id: string): Promise<void>;
  kill(id: string): Promise<void>;
  copyTerminalSelection(id: string, text: string): Promise<void>;
  copyRecipeSelection?: (id: string, text: string) => Promise<void>;
  writeTerminalClipboard(id: string, payload: string): Promise<void>;
  openTerminalLink(id: string, url: string): Promise<void>;
  copyTerminalLink(id: string, url: string): Promise<void>;
  pasteTerminal(id: string): Promise<TerminalPaste>;
  input(id: string, data: string, origin?: "wheel"): void;
  resize(id: string, cols: number, rows: number): void;
  acknowledge(id: string, token: string, count: number): void;
  tail(id: string, lines: number): Promise<string[]>;
  onBoardCommand(callback: (command: BoardCommand) => void): () => void;
  onActivity(callback: (batch: TerminalActivity[]) => void): () => void;
  onData(
    callback: (id: string, token: string, data: string, cursorBlink?: boolean) => void,
  ): () => void;
  onTerminalAvailability(
    callback: (id: string, available: boolean, reset?: boolean, launchVersion?: number) => void,
  ): () => void;
  onExit(callback: (id: string, code: number) => void): () => void;
}
