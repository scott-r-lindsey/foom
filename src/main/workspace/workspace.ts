import { LaunchFailure, LocalLaunchRefusal } from "../../shared/launch-failure";
import { join } from "node:path";
import { bundledAgentData } from "../../shared/bundled-agent-data";
import { homeDirectory } from "./home-shell";
import type { RemoteTarget } from "../../shared/remote-host";
import type { SidebarCommandResult } from "../../shared/workspace";
import type { ActionLogPage } from "../../shared/action-log";
import type { AgentEvidence } from "../../shared/agent-detection";
import type { AgyPluginAction } from "../../shared/agy-plugin";
import type { ConfirmWorkspace, DialogContent } from "../../shared/confirmation";
import type { ShellState } from "../../shared/desktop";
import type { VerdictAction } from "../../shared/evaluator";
import type { ExecutionTransition } from "../../shared/execution";
import type { HookSignal } from "../../shared/hooks";
import type { Settings } from "../../shared/setup";
import type {
  AgentReport,
  LaunchRequest,
  McpConnection,
  SidebarCommand,
  SidebarInventory,
  StartWorktreeRequest,
  WorkspaceSnapshot,
} from "../../shared/workspace";
import type { BranchInventory, CreateOutcome, Repository, Worktree } from "../../shared/worktrees";
import type { Orchestration } from "../control/orchestration";
import { WorkspaceContext } from "./workspace-context";
import type { SidebarStartup, WorkspaceDependencies } from "./workspace-types";

/** Main-owned public workspace API; feature capabilities stay inside the coordinator. */
export class Workspace {
  private readonly owner: WorkspaceContext;
  readonly orchestration: Orchestration;
  constructor(deps: WorkspaceDependencies) {
    this.owner = new WorkspaceContext(deps);
    this.orchestration = this.owner.orchestration;
  }
  async startLocalAgentInstall(id: string): Promise<string> {
    if (!bundledAgentData.some((data) => data.id === id) || this.owner.enabled[id] !== true)
      throw new Error("Installer unavailable");
    const directory = this.owner.deps.config?.cliDirectory;
    if (!directory || (process.platform !== "linux" && process.platform !== "darwin"))
      throw new Error("Installer unavailable");
    return this.owner.startShell(
      { home: true, repository: homeDirectory, worktree: homeDirectory, branch: null },
      undefined,
      directory,
      { FOOM_SETTINGS_INSTALL: "1" },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { command: join(directory, "foom"), args: ["--install-agent", id] },
    );
  }
  async startHostRecipe(target: RemoteTarget): Promise<string> {
    return this.owner.startHomeShell(undefined, target);
  }
  async startHostSetupAgent(
    id: string,
    agent: string,
    prompt: string,
    validate: (dispatch?: true) => void,
  ): Promise<void> {
    const { agents } = await this.owner.scanAgents(false).catch((error: unknown) => {
      validate();
      if (error instanceof LocalLaunchRefusal) throw error;
      throw new LocalLaunchRefusal("agent-discovery-failed", "Local agent discovery failed", {
        cause: error,
      });
    });
    validate();
    const installation = agents.find((entry) => entry.id === agent);
    if (!installation?.path) throw new LaunchFailure("agent_unavailable");
    if (!installation.initialPrompt)
      throw new LocalLaunchRefusal(
        "agent-prompt-unsupported",
        "Agent cannot receive a setup brief",
      );
    await this.owner.startMachine(
      null,
      agent,
      undefined,
      undefined,
      undefined,
      undefined,
      validate,
      undefined,
      undefined,
      undefined,
      { id, prompt },
    );
  }
  async initializeControl(): Promise<void> {
    return this.owner.initializeControl();
  }
  get dispatcherHost() {
    return this.owner.dispatcherHost;
  }
  async elevateDispatcher(
    id: string,
    select: Parameters<WorkspaceContext["elevateDispatcher"]>[1],
  ) {
    await this.owner.elevateDispatcher(id, select);
  }
  async demoteDispatcher(id: string) {
    await this.owner.demoteDispatcher(id);
  }
  async messageBoard(method: string, input: unknown, windowId?: number): Promise<unknown> {
    return this.owner.messageBoard(method, input, windowId);
  }

  async actionLog(query: unknown): Promise<ActionLogPage> {
    return this.owner.actionLog(query);
  }
  async clearActionLog(): Promise<void> {
    return this.owner.clearActionLog();
  }
  configure(
    settings: Pick<Settings, "hooks" | "agents"> &
      Partial<
        Pick<
          Settings,
          | "worktreeLocation"
          | "agentArguments"
          | "agentBypassIdentities"
          | "agentPermissions"
          | "agentHooks"
          | "showNewChildren"
          | "closeFinishedAgents"
          | "restoreSessions"
          | "defaultAgent"
          | "codeFolder"
          | "concurrentChildren"
          | "reviewRounds"
          | "wakeOrchestrator"
          | "wakeIntervalMinutes"
          | "unreadChildMinutes"
          | "autoRemoveMergedWorktrees"
          | "showPullRequests"
        >
      >,
  ): void {
    this.owner.configure(settings);
  }
  async restore(): Promise<void> {
    return this.owner.restore();
  }
  isSettingsTerminal(id: string): boolean {
    return this.owner.launched.get(id)?.recipe === true;
  }
  ownsSession(id: string): boolean {
    return this.owner.ownsSession(id);
  }
  get hasPendingRestores(): boolean {
    return this.owner.sessions.hasPendingRestores;
  }
  pauseRestoresForQuit(): void {
    this.owner.sessions.pauseRestoresForQuit();
  }
  async prepareQuit(): Promise<void> {
    return this.owner.prepareQuit();
  }
  cancelQuit(): void {
    this.owner.cancelQuit();
  }
  restartSaved(): Promise<void> {
    return this.owner.restartSaved();
  }
  mcpConnectionChanged(id: string, state: McpConnection | undefined): void {
    this.owner.mcpConnectionChanged(id, state);
  }
  snapshot(): WorkspaceSnapshot {
    return this.owner.snapshot();
  }
  async addRepository(path: string): Promise<Repository> {
    return this.owner.addRepository(path);
  }
  focusOrchestrator(id: string): void {
    this.owner.focusOrchestrator(id);
  }
  forgeChanged(repository: string, worktree: string): void {
    this.owner.forgeChanged(repository, worktree);
  }

  invalidateInventory(repository: string): void {
    this.owner.invalidateInventory(repository);
  }

  refresh(repository?: string): void {
    this.owner.refresh(repository);
  }
  async removeRepository(repository: string, confirm?: () => Promise<boolean>): Promise<void> {
    return this.owner.removeRepository(repository, confirm);
  }
  async worktrees(repository: string, display = false): Promise<readonly Worktree[]> {
    return this.owner.worktrees(repository, display);
  }
  async branches(repository: string): Promise<BranchInventory> {
    return this.owner.branches(repository);
  }
  async createWorktree(
    repository: string,
    branch: string,
    location?: "root" | "adjacent",
    host?: string,
  ): Promise<Worktree & { outcome: CreateOutcome }> {
    return host === undefined
      ? this.owner.createWorktree(repository, branch, location)
      : this.owner.createWorktree(repository, branch, location, host);
  }
  async scanAgents(refresh: boolean, agent?: string): Promise<AgentReport> {
    return agent === undefined
      ? this.owner.scanAgents(refresh)
      : this.owner.scanAgents(refresh, agent);
  }
  async changeAgentSetup(
    id: string,
    action: string,
    confirm: (content: DialogContent) => Promise<boolean>,
  ): Promise<AgentReport> {
    return this.owner.changeAgentSetup(id, action, confirm);
  }
  async changeAgyPlugin(
    action: AgyPluginAction,
    confirm?: () => Promise<boolean>,
  ): Promise<AgentReport> {
    return this.owner.changeAgyPlugin(action, confirm);
  }
  async launch(
    request: LaunchRequest,
    confirm?: ConfirmWorkspace,
  ): Promise<{ id: string; attention: "hooks" | "evaluator" } | null> {
    return this.owner.launch(request, confirm);
  }
  async startWorktree(
    request: StartWorktreeRequest,
    confirm?: ConfirmWorkspace,
  ): Promise<string | null> {
    return this.owner.startWorktree(request, confirm);
  }
  async removeWorktree(
    id: string,
    confirm: (branch: string, changes: string) => Promise<boolean>,
  ): Promise<boolean> {
    return this.owner.removeWorktree(id, confirm);
  }
  panelFacts(repository: string, worktree: string) {
    return this.owner.panelFacts(repository, worktree);
  }
  async sidebarInventory(scope?: "local"): Promise<SidebarInventory> {
    return this.owner.sidebarInventory(scope);
  }
  async cancelStartup(id: string): Promise<void> {
    return this.owner.cancelStartup(id);
  }
  async sidebarCommand(
    command: Exclude<SidebarCommand, { kind: "open-handoff-link" }>,
    confirm: ConfirmWorkspace,
    startup?: SidebarStartup,
  ): Promise<SidebarCommandResult> {
    return this.owner.sidebarCommand(command, confirm, undefined, startup?.signal, startup);
  }
  subscribeExecution(listener: (event: ExecutionTransition) => void): () => void {
    return this.owner.subscribeExecution(listener);
  }
  foreground(id: string, name: string): void {
    this.owner.foreground(id, name);
  }
  shellState(id: string, state: ShellState): void {
    this.owner.shellState(id, state);
  }
  output(id: string): void {
    this.owner.output(id);
  }
  evidence(id: string, evidence: AgentEvidence, initial?: boolean): Promise<void> {
    return this.owner.evidence(id, evidence, initial);
  }
  quiet(id: string): Promise<void> {
    return this.owner.quiet(id);
  }
  hook(signal: HookSignal): Promise<void> {
    return this.owner.hook(signal);
  }
  exited(id: string, code: number): Promise<void> {
    return this.owner.exited(id, code);
  }
  removed(id: string): void {
    this.owner.removed(id);
  }
  input(id: string): void {
    this.owner.input(id);
  }
  feedback(id: string, verdictId: string | null, action: VerdictAction): Promise<void> {
    return this.owner.feedback(id, verdictId, action);
  }
  async dispose(): Promise<void> {
    return this.owner.dispose();
  }
}
