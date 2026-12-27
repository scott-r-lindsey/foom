import { homeDirectory } from "./home-shell";
import { basename } from "node:path";
import { countSidebar } from "../process-spawns";
import type { SidebarChange, SidebarInventory } from "../../shared/workspace";
import { viewChanges } from "../data/view-changes";
import { remoteAgentTarget, remoteSpikeTarget } from "../terminals/remote-bootstrap";
import { CheckoutHolds, worktreeReservation } from "./worktree-reservations";
import type { CheckoutHold } from "./worktree-reservations";
import type { StoredSession } from "../session-records";
import {
  discoverRemoteSessions,
  reattachRemoteSession,
  RemoteSessionExit,
} from "./remote-session-restore";
import type { OrchestrationHost } from "../control/orchestration.d";
import { RemovalError } from "../worktree-outcome";
import { ApplicationError } from "../../shared/application-errors";
import { workspaceFeatureWiring } from "./workspace-feature-wiring";
import { workspaceOrchestrationHost } from "./workspace-orchestration-host";
import * as orchestrationCommands from "./orchestration-commands";
import {
  sourceDirectoryIdentity,
  sourceRepositories,
  sourceRepository,
} from "./source-repositories";
import { canRestoreControl } from "./session-restore";
import { ControlError } from "../../shared/control-validation";

import type { ActionLogPage } from "../../shared/action-log";
import type { AgentHooks, AgentId, AgentLaunch } from "../../shared/agents";
import type { TerminalSpec } from "../../shared/desktop";
import type { ConfirmWorkspace } from "../../shared/confirmation";
import type { ExecutionTransition } from "../../shared/execution";
import type { Settings } from "../../shared/setup";
import type {
  AgentReport,
  McpConnection,
  WorkspaceSnapshot,
  WorkspaceTerminal,
} from "../../shared/workspace";
import type { BranchInventory, Repository, Worktree } from "../../shared/worktrees";
import { AgentService } from "../agents/agents";
import { AgyPlugin } from "../agents/agy-plugin";
import { EMPTY_AGENT_ARGUMENTS } from "../agents/default-arguments";
import type { ProbeHttp } from "../agents/probe-http";
import type { AgentProbes } from "../agents/probes";
import { prepareHookLaunch } from "../agents/providers/hook-launch";
import { agentProviders } from "../agents/providers/registry";
import { flushV2Health } from "../agents/providers/v2-health";
import { Orchestration } from "../control/orchestration";
import type { ControlRuntime } from "../control/runtime";
import { locationId } from "../control/metadata";
import type { ControlLaunch } from "../control-launch";
import { CleanupOwner } from "./cleanup-owner";
import type { ApprovedCleanupSnapshot } from "./cleanup-owner";
import { ExecutionOwner } from "./execution-owner";
import { type homeShellFacts, shellPath } from "./home-shell";
import { SessionLifecycle } from "./session-lifecycle";
import { SessionOwner } from "./session-owner";
import * as sidebarCommands from "./sidebar-commands";
import type { Agents, WorkspaceDependencies, WorkspaceMethods } from "./workspace-types";
import * as worktreeLaunch from "./worktree-launch";

/**
 * Main-process integration: launches agents into managed worktrees, turns quiet events,
 * exits and hook signals into verdicts, and reports state. Terminal IDs are the only
 * identifiers crossing into evaluation; agent text never does.
 */
export class WorkspaceContext {
  private readonly features = workspaceFeatureWiring(this);
  /** Repository orchestrators and their children; the control service delegates here. */
  readonly orchestration: Orchestration;
  private readonly orchestrationHost: OrchestrationHost;
  readonly agents: Agents;
  probes: AgentProbes | undefined;
  readonly probeIds = new Set<string>();
  probeHttp: Promise<ProbeHttp> | undefined;
  readonly configTokens = new Map<string, string>();
  readonly sessions: SessionOwner;
  private readonly unsubscribeHostRemoval: (() => void) | undefined;
  readonly cleanup: CleanupOwner;
  readonly launched = new Map<string, WorkspaceTerminal>();
  readonly executionOwner: ExecutionOwner;
  readonly lifecycle: SessionLifecycle;
  private changeGeneration = 0;
  private inventoryGeneration = 0;
  private previousSidebar: SidebarInventory | undefined;
  private previousDisplayRows = new Map<string, readonly Worktree[]>();
  private readonly dirtyRepositories = new Set<string>();
  private publishedGeneration = -1;
  private sidebarRead: { epoch: number; result: Promise<SidebarInventory> } | undefined;
  readonly agyPlugin = new AgyPlugin();
  readonly hookKeys = new Map<string, string>();
  readonly queues = new Map<string, Promise<void>>();
  control:
    | Promise<
        Pick<ControlRuntime, "prepare" | "close" | "setRole"> &
          Partial<
            Pick<
              ControlRuntime,
              "audit" | "takeOver" | "board" | "humanDecisions" | "decisionPreview" | "dispatcher"
            >
          >
      >
    | undefined;
  receiver: ReturnType<WorkspaceDependencies["receiver"]> | undefined;
  scanned: ReturnType<Agents["scan"]> | undefined;
  agentReport: AgentReport | undefined;
  closed = false;
  readonly launchAbort = new AbortController();
  location: "root" | "adjacent" = "root";
  hooksEnabled = true;
  agentHooks: Readonly<Record<string, boolean>> = {};
  concurrentChildren = 4;
  reviewRounds = 5;
  showNewChildren: Settings["showNewChildren"] = "always";
  defaultAgent: string | null = null;
  codeFolder: string | null = null;
  private dispatcher: ControlRuntime["dispatcher"];
  defaultArguments = EMPTY_AGENT_ARGUMENTS;
  readonly resumeStarts = new Map<string, Promise<string | undefined>>();
  private localOnlyChange = false;
  readonly busySessions = new Set<string>();
  readonly busyWorktrees = new Set<string>();
  readonly checkoutHolds = new CheckoutHolds();
  readonly repositoryOperations = new Map<string, Set<symbol>>();
  readonly removingRepositories = new Set<string>();
  enabled: Readonly<Record<AgentId, boolean>> = {};
  readonly now: () => number;

  /** Publish credential-free discovery for humans even before the first agent launch. */
  async initializeControl(): Promise<void> {
    if (this.closed || !this.deps.control) return;
    this.control ??= this.deps.control().catch((error: unknown) => {
      this.control = undefined;
      throw error;
    });
    this.dispatcher = (await this.control).dispatcher;
  }

  readonly dispatcherHost: NonNullable<Parameters<typeof ControlRuntime.start>[9]> = {
    directoryIdentity: sourceDirectoryIdentity,
    repository: (directory, path) =>
      sourceRepository(() => this.deps.worktrees.listRepositories(), directory, path),
    repositories: (directory, page) =>
      sourceRepositories(() => this.deps.worktrees.listRepositories(), directory, page),
    validateHost: (host) => {
      if (!this.deps.hosts?.repositoryTarget) throw new ControlError("host_unavailable");
      this.deps.hosts.registered(host);
    },
    agentName: (id) => agentProviders().find((provider) => provider.id === id)?.name,
    launch: async (request, repository, dispatcher, verify, active, lifecycle) => {
      await verify();
      if (!this.deps.worktrees.listRepositories().some(({ path }) => path === repository.path))
        throw new ControlError("conflict");
      const host = request.host;
      const hosts = this.deps.hosts;
      let remote: AgentLaunch["remoteOrchestrator"];
      let scope = active;
      if (host !== undefined) {
        if (!hosts?.repositoryTarget) throw new ControlError("host_unavailable");
        const registration = hosts.registered(host);
        await hosts.requireAgent(host, request.agent);
        scope = () => {
          active();
          hosts.registered(host, registration.codeFolder);
        };
        const validate = async () => {
          await verify();
          scope();
        };
        const target = await hosts.repositoryTarget(host, repository.path, validate);
        const placement = target.machine?.repository;
        const folder = target.machine?.codeFolder;
        if (!placement || folder !== registration.codeFolder)
          throw new ControlError("host_unavailable");
        remote = {
          target,
          path: `${folder}/${placement.directory}`,
          origin: placement.origin,
          validate,
        };
      }
      const id = await orchestrationCommands.launchOrchestrator.call(
        this.features.orchestrationCommands,
        request,
        repository,
        verify,
        scope,
        lifecycle,
        remote && {
          ...remote,
          worktree: `/foom-remote/${locationId(JSON.stringify([host, remote.path]))}`,
        },
      );
      this.deps.placeChild?.(id, dispatcher);
      return id;
    },
    prompt: (id, input) =>
      this.orchestrationHost.reply?.(id, input) ?? Promise.reject(new ControlError("unavailable")),
    stop: async (id) => {
      if (!(await this.orchestrationHost.stop(id))) throw new ControlError("conflict");
    },
    handoffs: (id) => this.orchestration.handoffs.entries(id),
  };

  async elevateDispatcher(
    id: string,
    select: Parameters<NonNullable<ControlRuntime["dispatcher"]>["elevate"]>[1],
  ) {
    await this.initializeControl();
    const control = await this.control;
    if (!control?.dispatcher || this.sessions.isRestoring(id))
      throw new ControlError("unavailable");
    const validate = () => {
      if (!this.codeFolder || this.launched.get(id)?.worktree !== this.codeFolder)
        throw new ControlError("not_found");
    };
    await control.dispatcher.elevate(id, select, control.setRole.bind(control), validate);
  }

  async demoteDispatcher(id: string) {
    const control = await this.control;
    if (!control?.dispatcher) throw new ControlError("unavailable");
    await control.dispatcher.demote(id, control.setRole.bind(control));
  }
  async messageBoard(method: string, input: unknown, windowId?: number): Promise<unknown> {
    await this.initializeControl();
    const runtime = await this.control;
    const board = runtime?.board;
    if (!board) throw new Error("Board unavailable");
    if (method === "threads") return board.threads(input);
    if (method === "read") return board.read(input);
    if (method === "post") return board.append("human", "human", input);
    if (method === "decisions") return runtime.humanDecisions?.(input);
    if (method === "answer") return runtime.dispatcher?.answer(input) ?? board.answer(input);
    if (method === "preview") {
      const request = board.preview(input);
      return request ? ((await runtime.decisionPreview?.(request)) ?? null) : null;
    }
    if (method === "open-preview") {
      const request = board.preview(input);
      return Boolean(
        request && windowId !== undefined && (await runtime.decisionPreview?.(request, windowId)),
      );
    }
    if (method === "resolve") return board.resolve("human", input);
    throw new Error("Invalid board method");
  }

  /** Cancellation removes only the newly created session, never its checkout. */
  async cancelStartup(id: string): Promise<void> {
    const entry = this.launched.get(id);
    if (!entry) return;
    const host = entry.placement?.kind === "remote" ? entry.placement.host : undefined;
    await this.deps.terminals.kill(id, host);
    if (this.launched.get(id) === entry) this.removed(id);
  }

  async actionLog(query: unknown): Promise<ActionLogPage> {
    await this.initializeControl();
    const audit = (await this.control)?.audit;
    if (!audit) throw new Error("Action log unavailable");
    return audit.read(query);
  }

  async clearActionLog(): Promise<void> {
    await this.initializeControl();
    const audit = (await this.control)?.audit;
    if (!audit) throw new Error("Action log unavailable");
    await audit.clearAudit();
  }

  auditHuman: WorkspaceMethods["auditHuman"] = orchestrationCommands.auditHuman.bind(
    this.features.orchestrationCommands,
  );

  constructor(readonly deps: WorkspaceDependencies) {
    this.now = deps.now ?? Date.now;
    deps.watcher?.sync(deps.worktrees.listRepositories());
    const prepare = async (agent: AgentId): Promise<AgentHooks> => {
      // A receiver that failed to start is retried on the next launch.
      this.receiver ??= deps.receiver().catch((error: unknown) => {
        this.receiver = undefined;
        throw error;
      });
      const binding = await prepareHookLaunch(
        await this.receiver,
        agent,
        (key, terminalId) => {
          if (terminalId) {
            this.hookKeys.set(key, terminalId);
            this.executionOwner.attachHooks(terminalId, binding.v2?.runtime);
          } else this.hookKeys.delete(key);
        },
        undefined,
        undefined,
        undefined,
        this.deps.agentPluginDirectory,
      );
      return binding;
    };
    const startControl = deps.control;
    const prepareControl = startControl
      ? async (
          repository: string,
          worktree: string,
          sessionId?: string,
          role?: AgentLaunch["control"],
          source?: true,
        ): Promise<ControlLaunch> => {
          await this.initializeControl();
          const control = await this.control;
          if (!control) throw new Error("Control service unavailable");
          if (role === undefined)
            return source
              ? control.prepare(repository, worktree, sessionId, "agent", null, source)
              : control.prepare(repository, worktree, sessionId);
          if ("parentId" in role)
            return control.prepare(repository, worktree, sessionId, "agent", role.parentId);
          const grant = control.prepare(repository, worktree, sessionId, "orchestrator");
          const beforeBind = role.beforeBind;
          return beforeBind
            ? {
                ...grant,
                bind(id, mcp) {
                  beforeBind(id);
                  grant.bind(id, mcp);
                },
              }
            : grant;
        }
      : undefined;
    this.orchestrationHost = workspaceOrchestrationHost(this.features.orchestrationHost);
    this.orchestration = new Orchestration(
      this.orchestrationHost,
      this.now,
      () => this.concurrentChildren,
      () => this.reviewRounds,
    );
    this.lifecycle = new SessionLifecycle({
      release: (id) => {
        this.revokeConfig(id);
        void this.probes?.exited(id).catch(() => undefined);
        this.agents.release(id);
      },
      observed: (id) => {
        this.orchestration.exited(id);
      },
      evaluate: (id, code) => this.executionOwner.exited(id, code),
      inventorySettled: () => {
        this.persist();
      },
    });
    this.executionOwner = new ExecutionOwner({
      wakeEligibilityChanged: () => deps.terminals.recheckWake?.(),
      terminal: (id) => this.launched.get(id),
      tail: (id, lines) => deps.terminals.tail(id, lines),
      verdicts: deps.verdicts,
      enqueue: (id, work) => this.enqueue(id, work),
      closed: () => this.closed,
      refresh: () => {
        this.refresh();
      },
      recheck: (id) => {
        const entry = this.launched.get(id);
        if (entry?.kind === "agent") deps.forge?.recheck(entry.worktree);
      },
      exited: (id) => {
        this.lifecycle.inventorySettled(id);
      },
      reset: (id) => {
        this.lifecycle.reset(id);
      },
      publishChildEvents: () => {
        this.orchestration.childEvents.publish();
      },
      waitingOn: (id) => this.orchestration.waitingOn(id),
      reviewReason: (id) => this.orchestration.reviewAttentionReason(id),
      unreadAt: (id) =>
        this.orchestration.reviewUnreadAt(id) ?? this.orchestration.unreadChildren.overdue(id),
      onExecution: (event) => {
        if (event.to === "working") {
          const token = this.configTokens.get(event.terminalId);
          if (token) this.probes?.dismiss(token);
        }
        deps.onExecution?.(event);
      },
      onState: (state) => {
        deps.onState(this.probeState(state.id, state) ?? state);
      },
      now: this.now,
    });
    const prepareWorktreeRemoval = deps.prepareWorktreeRemoval?.bind(deps);
    this.cleanup = new CleanupOwner({
      checkoutHolds: this.checkoutHolds,
      worktrees: deps.worktrees,
      inventory: (repository) => this.worktrees(repository),
      known: (repository) => {
        this.known(repository);
      },
      withRepository: (repository, work) => this.withRepository(repository, work),
      reserveRepositoryRemoval: (repository, validate) =>
        this.reserveRepositoryRemoval(repository, validate),
      withWorktreeRemoval: (...args) =>
        this.withRepository(args[0], () => this.removeTree(...args)),
      terminals: () => [...this.launched.values()],
      running: (id) =>
        this.sessions.isRestoring(id) ||
        (!this.launched.get(id)?.dormant && this.executionOwner.view(id).exitCode === undefined),
      exitCode: (id) => this.executionOwner.view(id).exitCode,
      stop: async (id) => {
        await deps.terminals.stop(id);
      },
      exited: (id, code) => this.exited(id, code),
      kill: (id, host) =>
        host === undefined ? deps.terminals.kill(id) : deps.terminals.kill(id, host),
      removed: (id) => {
        this.removed(id);
      },
      worktreeRemoved: (worktree) => this.orchestration.worktreeRemoved(worktree),
      ...(prepareWorktreeRemoval ? { prepareWorktreeRemoval } : {}),
      closed: () => this.closed,
      refresh: () => {
        this.refresh();
      },
      onChange: () => deps.onChange?.(),
      now: this.now,
    });
    const registeredHosts = deps.hosts;
    this.sessions = new SessionOwner({
      ...(registeredHosts
        ? {
            registeredHost: (host) => {
              try {
                registeredHosts.registered(host);
                return true;
              } catch {
                // Explicit developer overrides retain metadata for manual cleanup,
                // but never register a host or grant reattachment authority.
                try {
                  return (
                    host === remoteAgentTarget(process.argv)?.target.host ||
                    host === remoteSpikeTarget(process.argv)?.host
                  );
                } catch {
                  return false;
                }
              }
            },
            sessionHosts: () => registeredHosts.sessionHosts?.(),
            discover: (host) => discoverRemoteSessions(registeredHosts, host),
            checkoutHost: (path) => registeredHosts.placement?.(path)?.host,
            rememberRemote: (entry: StoredSession) => {
              if (entry.remoteCheckout && entry.placement?.kind === "remote")
                registeredHosts.rememberPlacement?.(
                  entry.repository,
                  entry.worktree,
                  entry.placement.host,
                  entry.remoteCheckout,
                );
            },
          }
        : {}),
      ...(deps.sessions ? { store: deps.sessions } : {}),
      ...(deps.config ? { configRoot: deps.config.root } : {}),
      orchestration: this.orchestration,
      sharedReview: (id) => this.checkoutHolds.review(id)?.baseline,
      restoreSharedReview: (entry) => {
        if (!entry.sharedReview || this.checkoutHolds.review(entry.id)) return;
        const hold = this.checkoutHolds.acquire(entry.worktree);
        if (!hold) throw new Error("Shared review checkout is busy");
        this.checkoutHolds.retainReview(entry.id, hold, entry.sharedReview);
      },
      terminals: () => this.snapshot().terminals,
      terminal: (id) => this.launched.get(id),
      removeRow: (id) => {
        const previous = this.localOnlyChange;
        this.localOnlyChange = true;
        try {
          this.removed(id);
        } finally {
          this.localOnlyChange = previous;
        }
      },
      restoreRow: (row) => {
        this.launched.set(row.id, row);
        this.executionOwner.markExited(row.id, -1);
      },
      failed: (id, error) => {
        this.executionOwner.markExited(id, error instanceof RemoteSessionExit ? error.code : -1);
      },
      busy: (id, value) => {
        if (value) this.busySessions.add(id);
        else this.busySessions.delete(id);
      },
      closed: () => this.closed,
      identity: (repository) => deps.worktrees.launchIdentity(repository, repository),
      agents: async () => (await this.scanAgents(false)).agents,
      launch: async (entry, control, identity) => {
        const replacement = {
          id: entry.id,
          ...(entry.conversationId === undefined ? {} : { conversationId: entry.conversationId }),
        };
        const confirm: ConfirmWorkspace = () => Promise.resolve(false);
        if (entry.remote && registeredHosts) {
          this.executionOwner.reset(entry.id);
          const result = await reattachRemoteSession(
            entry,
            registeredHosts,
            { create: this.createTerminal.bind(this) },
            (request) => this.agents.launch(request),
            control,
            control && "parentId" in control
              ? this.orchestration.remoteParentGuard(control.parentId)
              : undefined,
          );
          const row = {
            ...entry,
            ...result,
            ...(entry.permissionLevel === "full" ? { bypass: true } : {}),
            ...this.replacementVersion(entry.id),
            dormant: false,
            exited: false,
            state: null,
          };
          delete row.running;
          delete row.recovered;
          delete row.remoteCheckout;
          delete row.parentId;
          delete row.orchestrator;
          this.launched.set(entry.id, row);
          this.executionOwner.launched(entry.id);
          if (entry.recovered) deps.placeChild?.(entry.id, entry.id);
          this.refresh();
          return entry.id;
        }
        if (entry.machine) {
          return this.startMachine(
            null,
            entry.agent,
            entry.sourceSession
              ? {
                  id: entry.id,
                  onRestore: async (id, installation) => {
                    if (!canRestoreControl(entry, installation)) return;
                    const runtime = await this.control;
                    await runtime?.dispatcher?.revive(
                      id,
                      entry.conversationId,
                      runtime.setRole.bind(runtime),
                    );
                  },
                }
              : entry.id,
            undefined,
            entry.conversationId,
          );
        }
        if (entry.home) {
          await this.startHomeShell(entry.id);
          return undefined;
        }
        if (entry.config) {
          await this.startConfig(entry.agent, replacement);
          return undefined;
        }
        return this.startExisting(
          entry.repository,
          entry.worktree,
          entry.agent,
          confirm,
          replacement,
          control,
          true,
          identity,
        );
      },
      onChange: (localOnly) => deps.onChange?.(localOnly),
    });
    this.agents = deps.agents
      ? deps.agents(prepare, prepareControl)
      : new AgentService(
          deps.listenForManual,
          deps.worktrees,
          { create: this.createTerminal.bind(this) },
          prepare,
          prepareControl,
          this.agyPlugin,
          async (content) => {
            const approved = await deps.dialog?.(
              { ...content, userAction: true },
              this.launchAbort.signal,
            );
            return approved === true && !this.closed;
          },
          {
            bind: (key, id, runtime) => {
              this.hookKeys.set(key, id);
              this.executionOwner.attachHooks(id, runtime);
            },
            signal: (signal) => this.hook(signal),
            revoke: (key) => {
              this.hookKeys.delete(key);
            },
          },
        );
    this.unsubscribeHostRemoval = registeredHosts?.onRemoved?.((host) => {
      this.agents.forgetHostPermissions(host);
      return this.sessions.pruneHosts(host);
    });
  }

  /** Setup's choices apply to later launches; running agents keep theirs. */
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
    this.inventoryGeneration++;
    this.previousSidebar = undefined;
    this.previousDisplayRows.clear();
    this.dirtyRepositories.clear();
    this.deps.forge?.setEnabled(settings.showPullRequests === true);
    this.sessions.configure(settings.restoreSessions ?? true);
    this.concurrentChildren = settings.concurrentChildren ?? 4;
    this.reviewRounds = settings.reviewRounds ?? 5;
    this.showNewChildren = settings.showNewChildren ?? "always";
    this.defaultAgent = settings.defaultAgent ?? null;
    this.codeFolder = settings.codeFolder ?? null;
    this.orchestration.configureWake(
      settings.wakeOrchestrator ?? false,
      settings.wakeIntervalMinutes ?? 3,
    );
    this.orchestration.configureCloseFinished(settings.closeFinishedAgents ?? true);
    const reminderChanged = this.orchestration.unreadChildren.configure(
      settings.unreadChildMinutes ?? 5,
    );
    this.cleanup.configure(settings.autoRemoveMergedWorktrees ?? false);
    this.agents.setEnabled(settings.agents);
    this.agents.setBypassIdentities(settings.agentBypassIdentities);
    this.agents.setPermissionLevels(settings.agentPermissions);
    if (settings.agentHooks) this.agents.setHooksEnabled(settings.hooks, settings.agentHooks);
    else this.agents.setHooksEnabled(settings.hooks);
    this.agentHooks = settings.agentHooks ?? {};
    this.hooksEnabled = settings.hooks;
    this.defaultArguments = settings.agentArguments ?? EMPTY_AGENT_ARGUMENTS;
    if (JSON.stringify(this.enabled) !== JSON.stringify(settings.agents)) this.scanned = undefined;
    this.enabled = settings.agents;
    this.location = settings.worktreeLocation ?? "root";
    if (reminderChanged) this.refresh();
  }

  async restore(): Promise<void> {
    const shells = this.deps.terminals.recoveredShells?.();
    await this.sessions.restore(shells);
    for (const [id, cwd] of shells ?? []) {
      const saved = this.launched.get(id);
      if (typeof cwd === "number") {
        if (saved) this.executionOwner.markExited(id, cwd);
        continue;
      }
      this.launched.set(
        id,
        saved?.kind === "shell" && !saved.remote && saved.worktree === cwd
          ? { ...saved, dormant: false, exited: false }
          : {
              id,
              kind: "shell",
              agent: "shell",
              repository: homeDirectory,
              worktree: homeDirectory,
              branch: null,
              home: true,
              attention: "evaluator",
              state: null,
            },
      );
      this.executionOwner.reset(id);
      this.executionOwner.ensure(id);
    }
  }

  ownsSession(id: string): boolean {
    return this.launched.has(id);
  }

  persist(): void {
    this.sessions.persist();
  }

  async createTerminal(
    spec: TerminalSpec,
    revalidateAfterPause?: () => Promise<void>,
  ): Promise<string> {
    let pause = this.sessions.restoreSpawnPause(spec.id);
    while (pause) {
      await pause;
      if (this.closed) break;
      await revalidateAfterPause?.();
      pause = this.sessions.restoreSpawnPause(spec.id);
    }
    if (this.closed) throw new Error("Workspace is closed");
    return this.deps.terminals.create(
      spec.id && this.launched.has(spec.id)
        ? { ...spec, ...this.replacementVersion(spec.id) }
        : spec,
    );
  }

  /** Freeze the pre-shutdown state, before stopping PTYs reports their exits. */
  async prepareQuit(): Promise<void> {
    await this.sessions.prepareQuit();
    this.dispatcher?.prepareQuit();
  }

  cancelQuit(): void {
    this.dispatcher?.cancelQuit();
    this.sessions.cancelQuit();
  }

  /** Called only after all saved windows have been shown. */
  restartSaved(): Promise<void> {
    return this.sessions.restartSaved();
  }

  readonly mcpConnections = new Map<string, McpConnection>();

  mcpConnectionChanged(id: string, state: McpConnection | undefined): void {
    if (state === undefined) this.mcpConnections.delete(id);
    else this.mcpConnections.set(id, state);
    this.refresh();
  }

  probeState: WorkspaceMethods["probeState"] = sidebarCommands.probeState.bind(
    this.features.configLaunch,
  );
  snapshot(): WorkspaceSnapshot {
    const terminals: WorkspaceTerminal[] = [...this.launched.values()].map((entry) => {
      const view = this.executionOwner.view(entry.id);
      const exit = this.lifecycle.exit(entry.id);
      // Dormant restored/failed launches have no host observation in this process.
      const exitCode = exit && exit.phase !== "host-observed" ? exit.code : view.exitCode;
      return {
        ...entry,
        ...(view.execution ? { execution: view.execution } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        foregroundProgram: exitCode === undefined ? (view.foregroundProgram ?? "") : "",
        state: this.probeState(entry.id, this.executionOwner.currentState(entry.id)),
        outputRevision: view.outputRevision,
        inputRevision: view.inputRevision,
        exited:
          !this.sessions.isRestoring(entry.id) &&
          (entry.dormant === true || exitCode !== undefined),
        ...this.orchestrationView(entry.id),
        ...(this.sessions.roleNotRestored(entry.id) ? { roleNotRestored: true } : {}),
        mcpConnection: this.mcpConnections.get(entry.id),
      };
    });
    if (this.dispatcher) {
      for (const row of terminals) {
        if (!row.sourceSession) continue;
        const dispatcher = this.dispatcher.view(row.id, terminals);
        if (dispatcher) row.dispatcher = dispatcher;
      }
    }
    return { repositories: this.deps.worktrees.listRepositories(), terminals };
  }

  async addRepository(path: string): Promise<Repository> {
    const repository = await this.deps.worktrees.addRepository(path);
    this.refresh();
    return repository;
  }

  focusOrchestrator(id: string): void {
    this.orchestration.readReviews(id);
    this.orchestration.syncUnreadChildEvents();
    if (this.orchestration.unreadChildren.read(id)) this.refresh();
  }

  forgeChanged(repository: string, worktree: string): void {
    const { forge, dialog } = this.deps;
    if (
      this.closed ||
      !forge ||
      !this.deps.worktrees.listRepositories().some((repo) => repo.path === repository)
    )
      return;
    const pullRequest = forge.readBoard(repository, worktree) ?? null;
    const change: SidebarChange = {
      cause: "forge",
      repository,
      worktree,
      generation: ++this.changeGeneration,
      pullRequest,
    };
    this.deps.onChange?.(true, change);
    if (
      pullRequest &&
      pullRequest.state !== "OPEN" &&
      dialog &&
      this.deps.worktrees.reviewIdentity(repository, worktree)
    ) {
      void this.deps.worktrees
        .displayWorktrees(repository)
        .then((trees) => {
          this.cleanup.offerClosedReviews(
            repository,
            trees.filter((tree) => tree.path === worktree),
            (path) => forge.readBoard(repository, path),
            dialog,
          );
        })
        .catch(() => {});
    }
  }

  invalidateInventory(repository?: string): void {
    this.inventoryGeneration++;
    if (repository) this.dirtyRepositories.add(repository);
    else {
      this.previousSidebar = undefined;
      this.previousDisplayRows.clear();
      this.dirtyRepositories.clear();
    }
  }

  refresh(repository?: string): void {
    this.deps.terminals.recheckWake?.();
    if (this.closed) return;
    if (!this.localOnlyChange) this.invalidateInventory(repository);
    this.orchestration.syncUnreadChildEvents();
    this.orchestration.childEvents.publish();
    this.deps.watcher?.sync(this.deps.worktrees.listRepositories());
    viewChanges.publish("sessions", "worktrees");
    if (repository)
      this.deps.onChange?.(false, {
        cause: "git",
        repository,
        generation: ++this.changeGeneration,
      });
    else this.deps.onChange?.(this.localOnlyChange || undefined);
  }

  known(repository: string): void {
    if (!this.deps.worktrees.listRepositories().some((entry) => entry.path === repository))
      throw new Error("Repository has not been added");
  }

  /** Reserve registration before any async work; independent launches can still overlap. */
  async withRepository<T>(repository: string, work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Workspace is closed");
    this.known(repository);
    if (this.removingRepositories.has(repository))
      throw new Error("Repository removal is in progress");
    const operations = this.repositoryOperations.get(repository) ?? new Set<symbol>();
    const operation = Symbol();
    operations.add(operation);
    this.repositoryOperations.set(repository, operations);
    try {
      return await work();
    } finally {
      operations.delete(operation);
      if (operations.size === 0) this.repositoryOperations.delete(repository);
    }
  }

  /** Used by both sidebar confirmation and Settings repository selection. */
  async removeRepository(repository: string, confirm?: () => Promise<boolean>): Promise<void> {
    return this.cleanup.removeRepository(repository, confirm);
  }

  reserveRepositoryRemoval(repository: string, validate: () => void): () => void {
    if (this.closed) throw new Error("Workspace is closed");
    this.known(repository);
    if (this.removingRepositories.has(repository) || this.repositoryOperations.has(repository))
      throw new Error("Repository is busy. Try again when its current operation finishes.");
    validate();
    this.removingRepositories.add(repository);
    return () => {
      this.removingRepositories.delete(repository);
    };
  }

  async worktrees(
    repository: string,
    display = false,
    recordDisplayRows?: (rows: readonly Worktree[]) => void,
  ): Promise<readonly Worktree[]> {
    this.known(repository);
    if (display) await this.deps.watcher?.whenSettled(repository);
    const local = display
      ? await this.deps.worktrees.displayWorktrees(
          repository,
          !this.deps.watcher?.isHealthy(repository),
        )
      : await this.deps.worktrees.listWorktrees(repository);
    if (display) recordDisplayRows?.(local);
    const discovered = await this.deps.hosts?.worktrees?.(repository);
    const retained = [
      ...new Map(
        [...this.launched.values()]
          .filter(
            (row) =>
              row.repository === repository &&
              !row.reattachOnly &&
              row.placement?.kind === "remote" &&
              row.worktree.startsWith("/foom-remote/"),
          )
          .map((row) => [
            row.worktree,
            {
              path: row.worktree,
              ...(row.placement?.kind === "remote" ? { host: row.placement.host } : {}),
              branch: row.branch,
              head: null,
              bare: false,
              locked: false,
              prunable: false,
              managed: false,
            },
          ]),
      ).values(),
    ];
    const remote = new Map<string, Worktree>(
      retained
        .filter(
          (tree) =>
            discovered === undefined ||
            tree.branch === "Main checkout" ||
            this.deps.hosts
              ?.state?.()
              .hosts.some((host) => host.host === tree.host && host.result?.ok === false),
        )
        .map((tree) => [tree.path, tree]),
    );
    for (const tree of discovered ?? []) remote.set(tree.path, tree);
    return [...local, ...remote.values()];
  }

  async branches(repository: string): Promise<BranchInventory> {
    this.known(repository);
    return this.deps.worktrees.branches(repository);
  }

  /** Create only: nothing launches. Without a location, the configured one applies. */
  createWorktree: WorkspaceMethods["createWorktree"] = sidebarCommands.createWorktree.bind(
    this.features.repositoryOperations,
  );

  addWorktree: WorkspaceMethods["addWorktree"] = sidebarCommands.addWorktree.bind(
    this.features.repositoryOperations,
  );

  scannedProviders = -1;
  scanAgents: WorkspaceMethods["scanAgents"] = worktreeLaunch.scanAgents.bind(
    this.features.agentSetup,
  );
  changeAgentSetup: WorkspaceMethods["changeAgentSetup"] = worktreeLaunch.changeAgentSetup.bind(
    this.features.agentSetup,
  );

  changeAgyPlugin: WorkspaceMethods["changeAgyPlugin"] = worktreeLaunch.changeAgyPlugin.bind(
    this.features.agentSetup,
  );

  confirmAgentLaunch: WorkspaceMethods["confirmAgentLaunch"] =
    worktreeLaunch.confirmAgentLaunch.bind(this.features.worktreeLaunch);

  launch: WorkspaceMethods["launch"] = worktreeLaunch.launch.bind(this.features.worktreeLaunch);

  launchAgent: WorkspaceMethods["launchAgent"] = worktreeLaunch.launchAgent.bind(
    this.features.worktreeLaunch,
  );

  startWorktree: WorkspaceMethods["startWorktree"] = worktreeLaunch.startWorktree.bind(
    this.features.worktreeLaunch,
  );

  removeWorktree: WorkspaceMethods["removeWorktree"] = sidebarCommands.removeWorktree.bind(
    this.features.repositoryOperations,
  );

  /** Shared launch/removal reservation; cleanup owns the removal sequence. */
  async removeTree(
    repository: string,
    worktree: string,
    confirm: (
      branch: string,
      changes: string,
      automatic?: boolean,
      fileCount?: number,
    ) => Promise<boolean>,
    revalidate?: () => void | Promise<void>,
    retainBranchLock?: (release: () => void) => void,
    autoApprove?: () => Promise<boolean>,
    approvedSnapshot?: ApprovedCleanupSnapshot,
    parentHold?: CheckoutHold,
    onRemoteRemoval?: ConfirmWorkspace["onRemoval"],
  ): Promise<boolean> {
    if (worktree.startsWith("/foom-remote/")) {
      const tree = this.deps.hosts?.placement?.(worktree, repository);
      if (!tree || tree.localRepository !== repository)
        throw new Error("Remote worktree unavailable");
      const removed = await this.orchestrationHost.remove(
        repository,
        worktree,
        tree.identity,
        async (branch, changes) => {
          onRemoteRemoval?.("remote-review");
          const approved = await this.deps.dialog?.(
            {
              userAction: true,
              title: "Remove remote worktree?",
              accept: changes ? "Discard changes and remove" : "Remove worktree",
              glyph: "trash",
              subject: `${tree.host}:${tree.path}`,
              removal: {
                group: `remote-human-${worktree}`,
                item: { id: worktree, branch, path: `${tree.host}:${tree.path}`, changes },
              },
            },
            this.launchAbort.signal,
          );
          if (approved === true) onRemoteRemoval?.("accepted");
          return approved === true;
        },
        () => {
          if (this.closed) throw new Error("Workspace closed");
          this.known(repository);
        },
      );
      if (removed) await this.orchestration.worktreeRemoved(worktree);
      return removed;
    }
    const hold = this.checkoutHolds.acquire(worktree, parentHold);
    if (!hold) throw new RemovalError("busy", "This worktree is busy");
    let reservedKey: string | undefined;
    // This capability belongs to this acquisition, not to whichever operation
    // happens to own the same branch key when a delayed release runs.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (reservedKey !== undefined) this.busyWorktrees.delete(reservedKey);
      hold.release();
    };
    let removed = false;
    try {
      // Confirmation and the branch lock both refer to the checkout observed under this lease.
      const trees = await this.deps.worktrees.listWorktrees(repository);
      const tree = trees.find((row) => row.path === worktree);
      if (!tree) throw new RemovalError("not_found");
      const key = worktreeReservation(repository, worktree, tree.branch);
      if (this.busyWorktrees.has(key)) throw new RemovalError("busy", "This worktree is busy");
      this.busyWorktrees.add(key);
      reservedKey = key;
      removed = await this.cleanup.removeReservedTree(
        repository,
        worktree,
        tree.branch,
        confirm,
        revalidate,
        autoApprove,
        approvedSnapshot,
      );
      return removed;
    } finally {
      if (retainBranchLock && removed) retainBranchLock(release);
      else release();
    }
  }

  /** Forget unavailable dormant or locally exited metadata without a remote request. */
  async forgetSession(id: string): Promise<void> {
    const entry = this.launched.get(id);
    const validate = (reserved = false) => {
      if (
        this.closed ||
        this.sessions.isQuitting ||
        this.launched.get(id) !== entry ||
        !entry?.remote ||
        (!entry.dormant && this.executionOwner.view(id).exitCode === undefined) ||
        entry.placement?.kind !== "remote" ||
        (!reserved && this.busySessions.has(id)) ||
        this.sessions.isRestoring(id)
      )
        throw new ApplicationError("session-busy");
    };
    validate();
    const unavailable = async () => {
      const fleet = await this.deps.hosts?.fleet(false);
      return !fleet?.some(
        ({ host, result }) =>
          entry?.placement?.kind === "remote" && host === entry.placement.host && result.ok,
      );
    };
    if (!(await unavailable())) throw new ApplicationError("session-busy");
    if (
      !(await this.deps.dialog?.(
        {
          userAction: true,
          localOnly: true,
          title: "Forget session?",
          accept: "Forget",
          subject: id,
          detail:
            "Removes saved session metadata from Foom on this computer and discards any retained screen. No request is sent to the host. The remote process may still be running.",
          note: "If the host returns, a live daemon session can be recovered as human-owned, without its previous orchestrator or parent authority. Worktrees and files are kept.",
        },
        new AbortController().signal,
      ))
    )
      return;
    validate();
    if (!(await unavailable())) throw new ApplicationError("session-busy");
    validate();
    this.busySessions.add(id);
    try {
      await this.sessions.forget(id, async () => {
        validate(true);
        if (!(await unavailable())) throw new ApplicationError("session-busy");
        validate(true);
      });
    } finally {
      this.busySessions.delete(id);
    }
  }

  /** Publish acceptance before filesystem or SSH work, retaining the session until settlement. */
  async closeSession(
    entry: WorkspaceTerminal,
    cleanup: (hold?: CheckoutHold) => Promise<void>,
    parentHold?: CheckoutHold,
  ): Promise<void> {
    if (this.sessions.isQuitting) throw new Error("Workspace is quitting");
    const checkout = !entry.home && !entry.config;
    const hold = checkout ? this.checkoutHolds.acquire(entry.worktree, parentHold) : undefined;
    if (checkout && !hold) throw new ApplicationError("session-busy");
    try {
      this.busySessions.add(entry.id);
      this.sessions.claim(entry.id);
      entry.closeState = "closing";
      this.deps.terminals.setClosing?.(entry.id, true);
      this.refresh();
      // Persist the interrupted-cleanup marker before any destructive effect.
      await this.sessions.save();
      await cleanup(hold);
      if (this.launched.get(entry.id) === entry) delete entry.closeState;
    } catch (error) {
      if (this.launched.get(entry.id) === entry) entry.closeState = "failed";
      throw error;
    } finally {
      this.busySessions.delete(entry.id);
      hold?.release();
      this.deps.terminals.setClosing?.(entry.id, false);
      this.persist();
      this.refresh();
    }
  }

  homeFacts: ReturnType<typeof homeShellFacts> | undefined;
  panelFacts(repository: string, worktree: string) {
    this.known(repository);
    if (repository === worktree) this.cleanup.refreshMergeEligibility(repository);
    return this.deps.worktrees.panelFacts(repository, worktree);
  }

  /** Shells get the All sessions layer only; `pathFirst` stays ahead of its PATH entries. */
  shellEnvironment: WorkspaceMethods["shellEnvironment"] = worktreeLaunch.shellEnvironment.bind(
    this.features.worktreeLaunch,
  );

  /**
   * Reusing a terminal ID resets the renderer's row and advances its launch version.
   * Advance main's too, or the renderer treats every later snapshot of the row as stale.
   */
  replacementVersion(id: string | undefined): Pick<WorkspaceTerminal, "launchVersion"> {
    return id === undefined
      ? {}
      : { launchVersion: (this.launched.get(id)?.launchVersion ?? 0) + 1 };
  }

  /** Shared shell launch path; callers validate their location before spawning. */
  startShell: WorkspaceMethods["startShell"] = worktreeLaunch.startShell.bind(
    this.features.worktreeLaunch,
  );

  startMachine: WorkspaceMethods["startMachine"] = worktreeLaunch.startMachine.bind(
    this.features.worktreeLaunch,
  );

  startHomeShell: WorkspaceMethods["startHomeShell"] = worktreeLaunch.startHomeShell.bind(
    this.features.worktreeLaunch,
  );

  revokeConfig: WorkspaceMethods["revokeConfig"] = sidebarCommands.revokeConfig.bind(
    this.features.configLaunch,
  );
  bindConfig(id: string, token: string): void {
    this.configTokens.set(id, token);
    if (this.lifecycle.exit(id) || this.executionOwner.view(id).exitCode !== undefined)
      this.revokeConfig(id);
  }
  ensureProbeOpen: WorkspaceMethods["ensureProbeOpen"] = sidebarCommands.ensureProbeOpen.bind(
    this.features.configLaunch,
  );
  configCredential: WorkspaceMethods["configCredential"] = sidebarCommands.configCredential.bind(
    this.features.configLaunch,
  );

  /** Config sessions have no worktree or repository grants. */
  startConfig: WorkspaceMethods["startConfig"] = sidebarCommands.startConfig.bind(
    this.features.configLaunch,
  );

  sidebarInventory: WorkspaceMethods["sidebarInventory"] = (scope) => {
    if (this.closed)
      return Promise.resolve({
        shell: this.previousSidebar?.shell ?? "Shell",
        repositories: this.deps.worktrees
          .listRepositories()
          .map((repository) => ({ ...repository, worktrees: [], canDeleteMerged: false })),
      });
    // This provisional view never publishes remote membership, cleanup or forge state.
    if (scope === "local") {
      const repositories = this.deps.worktrees.listRepositories();
      return Promise.all(
        repositories.map(async (repo) => {
          try {
            const worktrees = await this.deps.worktrees.displayWorktrees(
              repo.path,
              !this.deps.watcher?.isHealthy(repo.path),
            );
            return { ...repo, worktrees };
          } catch {
            return { ...repo, unavailable: true, worktrees: [] };
          }
        }),
      ).then((rows) => ({ repositories: rows, shell: basename(shellPath()) }));
    }
    const closingRepositories = new Set(
      [...this.launched.values()]
        .filter(
          (entry) =>
            entry.closeState === "closing" && !entry.remote && !entry.home && !entry.config,
        )
        .map((entry) => entry.repository),
    );
    // Git may change under a closing checkout before the filesystem watcher delivers the event.
    if (closingRepositories.size && this.sidebarRead?.epoch === this.inventoryGeneration)
      this.inventoryGeneration++;
    const epoch = this.inventoryGeneration;
    if (this.sidebarRead?.epoch === epoch) {
      countSidebar("joined");
      return this.sidebarRead.result;
    }
    const generation = this.changeGeneration;
    const previousDisplayRows = this.previousDisplayRows;
    const current = () => this.inventoryGeneration === epoch && !this.closed;
    const read = async () => {
      countSidebar("started");
      try {
        const displayRows = new Map<string, readonly Worktree[]>();
        const inventory = await sidebarCommands.sidebarInventory.call(
          this.features.sidebarCommands,
          current,
          closingRepositories,
          async (repository) => {
            const previous = previousDisplayRows.get(repository);
            if (
              !previous ||
              !this.deps.watcher?.isHealthy(repository) ||
              !(await this.deps.worktrees.validateDisplaySnapshot(repository, previous))
            )
              return false;
            displayRows.set(repository, previous);
            return true;
          },
          displayRows,
          this.dirtyRepositories.size
            ? this.previousSidebar?.repositories.filter(
                (row) => !row.unavailable && !this.dirtyRepositories.has(row.path),
              )
            : undefined,
        );
        if (current()) {
          this.previousSidebar = { ...inventory, generation };
          this.previousDisplayRows = displayRows;
          this.publishedGeneration = epoch;
          this.dirtyRepositories.clear();
          countSidebar("published");
          return this.previousSidebar;
        }
      } catch (error) {
        if (current()) throw error;
      }
      if (this.closed) throw new Error("Workspace closed");
      countSidebar("superseded");
      if (this.publishedGeneration === this.inventoryGeneration && this.previousSidebar)
        return this.previousSidebar;
      if (this.sidebarRead?.epoch === this.inventoryGeneration) return this.sidebarRead.result;
      return this.sidebarInventory();
    };
    const pending = read();
    this.sidebarRead = { epoch, result: pending };
    const clear = () => {
      if (this.sidebarRead?.result === pending) this.sidebarRead = undefined;
    };
    void pending.then(clear, clear);
    return pending;
  };

  sidebarCommand: WorkspaceMethods["sidebarCommand"] = sidebarCommands.sidebarCommand.bind(
    this.features.sidebarCommands,
  );

  resumeId: WorkspaceMethods["resumeId"] = worktreeLaunch.resumeId.bind(
    this.features.worktreeLaunch,
  );

  startExisting: WorkspaceMethods["startExisting"] = worktreeLaunch.startExisting.bind(
    this.features.worktreeLaunch,
  );

  orchestrationView: WorkspaceMethods["orchestrationView"] =
    orchestrationCommands.orchestrationView.bind(this.features.orchestrationCommands);

  /**
   * The session menu's Make orchestrator: main swaps the running session's grant, so no
   * relaunch or reconnect is needed. One orchestrator per repository; another active one
   * is revoked once the human accepts the transfer, and its children stay with the human.
   */
  makeOrchestrator: WorkspaceMethods["makeOrchestrator"] =
    orchestrationCommands.makeOrchestrator.bind(this.features.orchestrationCommands);

  /** Ends orchestration as exit does; the session keeps running as an ordinary agent. */
  revokeOrchestrator: WorkspaceMethods["revokeOrchestrator"] =
    orchestrationCommands.revokeOrchestrator.bind(this.features.orchestrationCommands);

  /** A new branch and worktree for an orchestrator child, under the same branch lock. */
  createChildWorktree: WorkspaceMethods["createChildWorktree"] =
    orchestrationCommands.createChildWorktree.bind(this.features.orchestrationCommands);

  /** An ordinary child with a read-only grant, no bypass defaults and no confirmation prompts. */
  launchChild: WorkspaceMethods["launchChild"] = orchestrationCommands.launchChild.bind(
    this.features.orchestrationCommands,
  );

  subscribeExecution(listener: (event: ExecutionTransition) => void): () => void {
    return this.executionOwner.subscribeExecution(listener);
  }

  /** Evaluations remain ordered across invocations reusing the same terminal ID. */
  enqueue: WorkspaceMethods["enqueue"] = orchestrationCommands.enqueue.bind(
    this.features.executionEvents,
  );

  foreground: WorkspaceMethods["foreground"] = orchestrationCommands.foreground.bind(
    this.features.executionEvents,
  );
  shellState: WorkspaceMethods["shellState"] = orchestrationCommands.shellState.bind(
    this.features.executionEvents,
  );
  output: WorkspaceMethods["output"] = orchestrationCommands.output.bind(
    this.features.executionEvents,
  );
  evidence: WorkspaceMethods["evidence"] = orchestrationCommands.evidence.bind(
    this.features.executionEvents,
  );
  quiet: WorkspaceMethods["quiet"] = orchestrationCommands.quiet.bind(
    this.features.executionEvents,
  );

  /** Resolve per-launch capabilities and persist validated conversation identity here. */
  hook: WorkspaceMethods["hook"] = orchestrationCommands.hook.bind(this.features.executionEvents);

  exited: WorkspaceMethods["exited"] = orchestrationCommands.exited.bind(
    this.features.executionEvents,
  );

  removed(id: string): void {
    this.sessions.claim(id);
    orchestrationCommands.removed.call(this.features.executionEvents, id);
  }

  input: WorkspaceMethods["input"] = orchestrationCommands.input.bind(
    this.features.executionEvents,
  );
  feedback: WorkspaceMethods["feedback"] = orchestrationCommands.feedback.bind(
    this.features.executionEvents,
  );

  /** Call after terminals have stopped. Revokes every launch and closes the receiver. */
  async dispose(): Promise<void> {
    if (this.closed) return;
    this.unsubscribeHostRemoval?.();
    this.closed = true;
    this.sessions.finishQuit();
    await this.dispatcher?.finishQuit().catch(() => {
      console.error("Unable to save dispatcher restart authority");
    });
    this.launchAbort.abort();
    await (await this.probeHttp?.catch(() => undefined))?.close();
    await this.cleanup.dispose();
    this.executionOwner.disposeSubscriptions();
    this.orchestration.disposeUnreadChildren();
    this.deps.watcher?.dispose();
    this.executionOwner.forgetVerdicts();
    this.agents.dispose();
    await this.deps.forge?.close();
    try {
      await (await this.control?.catch(() => undefined))?.close();
    } finally {
      this.hookKeys.clear();
      const receiver = this.receiver;
      this.receiver = undefined;
      try {
        if (receiver) await (await receiver.catch(() => undefined))?.close();
      } finally {
        await this.sessions.flush();
        await flushV2Health();
      }
    }
  }
}
