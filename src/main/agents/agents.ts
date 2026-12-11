import { countSpawn } from "../process-spawns";
import { ApplicationError } from "../../shared/application-errors";
import { imagePasteRecipient } from "../../shared/image-paste";
import {
  LaunchFailure,
  LocalLaunchRefusal,
  validateLaunchProvider,
} from "../../shared/launch-failure";
import { ControlError } from "../../shared/control-validation";
import { remoteAgentTarget } from "../terminals/remote-bootstrap";
import { launchRemoteChild, type RemoteHooks } from "./remote-launch";
import { selectedArguments } from "../../node-common/launch-selection";
import { agentCapabilities } from "../../shared/agent-capabilities";
import type { DialogContent } from "../../shared/confirmation";
import type { PreparedLaunch } from "./providers/provider";
import { matchesArguments, bypassEnvironment } from "../../shared/agent-launch-values";
import {
  agentProvider,
  agentProviders,
  knownAgentId,
  providerRevision,
} from "./providers/registry";
import { AgyPlugin } from "./agy-plugin";
import type { ControlLaunch, McpAttachment } from "../control-launch";
import { hasBypassArgument, parseAgentArguments } from "./default-arguments";
import {
  availablePermissionLevels,
  checkPermissionConflicts,
  sandboxBypassMatchers,
} from "../../shared/agent-permission-arguments";
import type { AgentPermissionSettings } from "../../shared/agent-permissions";
import { bypassConsentIdentity } from "./default-arguments";
import { buildLaunchEnvironment } from "../launch-environment";
import { inheritedEnvironment } from "../inherited-environment";
import { randomUUID } from "node:crypto";
import { readLoginShell } from "../login-shell";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type {
  AgentHooks,
  AgentId,
  AgentInstallation,
  AgentLaunch,
  AgentLaunched,
  AgentScan,
} from "../../shared/agents";
import type { TerminalSpec } from "../../shared/desktop";
import type { Worktree } from "../../shared/worktrees";

const probeOptions = { encoding: "utf8", timeout: 5000, maxBuffer: 256 * 1024 } as const;

type LoginPath = { path: string; warning: string | null };
let cachedPath: { key: string; expires: number; result: Promise<LoginPath> } | undefined;

export function invalidateLoginPath(): void {
  cachedPath = undefined;
}

/** Fixed shell program only. The bounded probe belongs to main, so one cancelled
 * waiter cannot cancel a host check or discovery scan sharing the same shell. */
export async function loginPath(signal?: AbortSignal): Promise<LoginPath> {
  const inherited = process.env["PATH"] ?? "";
  if (process.platform === "win32") return { path: inherited, warning: null };
  const fallback = {
    path: inherited,
    warning: "Login shell PATH unavailable; using the inherited PATH.",
  };
  if (signal?.aborted) return fallback;
  try {
    const shell = userInfo().shell;
    if (!shell || !isAbsolute(shell)) return fallback;
    const cwd = homedir();
    const key = JSON.stringify([shell, cwd, inherited, process.env["SHELL"]]);
    if (!cachedPath || cachedPath.key !== key || cachedPath.expires <= Date.now()) {
      countSpawn("login-PATH");
      const result = readLoginShell(
        shell,
        ["-ilc", 'printf "\\000FOOM_PATH\\000%s\\000" "$PATH"'],
        {
          ...probeOptions,
          cwd,
        },
      )
        .then(({ stdout }) => {
          const path = stdout.split("\0FOOM_PATH\0")[1]?.split("\0")[0];
          return path ? { path, warning: null } : fallback;
        })
        .catch(() => fallback);
      cachedPath = { key, expires: Date.now() + 60_000, result };
      void result.then((value) => {
        if (value.warning && cachedPath?.result === result) invalidateLoginPath();
      });
    }
    const result = cachedPath.result;
    if (!signal) return await result;
    return await new Promise<LoginPath>((resolve) => {
      const abort = () => {
        resolve(fallback);
      };
      signal.addEventListener("abort", abort, { once: true });
      void result.then((value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      });
    });
  } catch {
    return fallback;
  }
}

async function findExecutable(id: string, path: string): Promise<string | null> {
  const suffixes = process.platform === "win32" ? [".exe", ".com", ""] : [""];
  for (const directory of path.split(delimiter)) {
    // Never discover an executable in an implicit current/worktree directory.
    if (!isAbsolute(directory)) continue;
    for (const suffix of suffixes) {
      const candidate = join(directory, id + suffix);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {
        // Keep looking past missing or non-executable PATH entries.
      }
    }
  }
  return null;
}

async function detect(id: AgentId, path: string, probeEnabled = true): Promise<AgentInstallation> {
  const provider = agentProvider(id);
  const validate = () => validateLaunchProvider(() => provider.validate?.());
  if (probeEnabled) await validate();
  let executable: string | null = null;
  for (const name of provider.executableNames) {
    executable = await findExecutable(name, path);
    if (executable) break;
  }
  if (!executable || !probeEnabled)
    return {
      id,
      ...(provider.model.permissionLevels
        ? { permissionLevels: availablePermissionLevels(provider.model.permissionLevels) }
        : {}),
      path: executable,
      version: null,
      hooks: false,
      reason: executable ? "Turned off" : "Not found on PATH.",
    };
  const options = { ...probeOptions, cwd: homedir(), env: { ...process.env, PATH: path } };
  const probe = async (flag: "--version" | "--help"): Promise<string> => {
    await validate();
    if (agentProvider(id) !== provider)
      throw new LocalLaunchRefusal("agent-provider-changed", "Agent plugins changed. Scan again.");
    try {
      const output = await readLoginShell(executable, [flag], {
        ...options,
        allowNonzeroExit: flag === "--help",
        fatalUtf8: flag === "--help",
      });
      return flag === "--help" ? `${output.stdout}\n${output.stderr}` : output.stdout;
    } catch {
      return "";
    }
  };
  const version = (await probe("--version")).trim();
  const help = await probe("--help");
  await validate();
  if (agentProvider(id) !== provider)
    throw new LocalLaunchRefusal("agent-provider-changed", "Agent plugins changed. Scan again.");
  return provider.discover(executable, version, help);
}

/** Main-only service. No agent config files are written. */
export class AgentService {
  private scanResult: AgentScan | undefined;
  private scannedRevision = -1;
  private enabled: Readonly<Record<string, boolean>> = {};
  private hooksEnabled = true;
  private agentHooks: Readonly<Record<string, boolean>> = {};
  private bypassIdentities: Readonly<Record<string, string>> = {};
  private permissions: AgentPermissionSettings = {};
  private closed = false;
  private readonly occupied = new Set<string>();
  private readonly launched = new Map<string, string>();
  private readonly mcpBindings = new Map<string, { dispose(): void }>();
  private readonly manuals = new Map<string, McpAttachment>();
  private readonly controls = new Map<string, ControlLaunch>();
  private readonly earlyExits = new Set<string>();
  private starting = 0;
  private readonly bindings = new Map<string, AgentHooks>();

  constructor(
    private readonly listenForManual: () => Promise<McpAttachment>,
    private readonly worktrees: {
      listWorktrees(repository: string): Promise<readonly Worktree[]>;
      launchIdentity(repository: string, worktree: string): Promise<string>;
    },
    private readonly terminals: {
      create(
        spec: TerminalSpec,
        revalidateAfterPause?: () => Promise<void>,
      ): string | Promise<string>;
    },
    private readonly prepareHooks?: (agent: AgentId) => Promise<AgentHooks>,
    private readonly prepareControl?: (
      repository: string,
      worktree: string,
      sessionId?: string,
      control?: AgentLaunch["control"],
      source?: true,
    ) => Promise<ControlLaunch>,
    private readonly agyPlugin = new AgyPlugin(),
    private readonly confirmLaunchBypass?: (content: DialogContent) => Promise<boolean>,
    private readonly remoteHooks?: RemoteHooks,
  ) {}

  private ensureOpen(): void {
    if (this.closed) throw new LocalLaunchRefusal("setup-cancelled", "Agent service is disposed");
  }

  setHooksEnabled(enabled: boolean, preferences: Readonly<Record<string, boolean>> = {}): void {
    this.hooksEnabled = enabled;
    this.agentHooks = preferences;
  }

  setBypassIdentities(identities: Readonly<Record<string, string>> = {}): void {
    this.bypassIdentities = { ...identities };
  }

  setPermissionLevels(settings: AgentPermissionSettings = {}): void {
    this.permissions = settings;
  }

  forgetHostPermissions(host: string): void {
    const permissions = { ...this.permissions };
    delete permissions[`host:${host}`];
    this.permissions = permissions;
  }

  /** Resolve in main, once for this placement. A later check prevents stale consent at dispatch. */
  permissionForLaunch(
    agent: AgentId,
    host: string | undefined,
    defaults: readonly string[],
    reviewer = false,
  ) {
    const provider = agentProvider(agent);
    const resolve = () => {
      const machine = host === undefined ? "local" : `host:${host}`;
      const scope = this.permissions[machine]?.[agent] ? machine : "global";
      return { scope, choice: this.permissions[scope]?.[agent] ?? undefined };
    };
    const { scope, choice } = resolve();
    const level = reviewer && choice?.level === "full" ? "workspace" : choice?.level;
    if (reviewer && matchesArguments(provider.model.bypassArguments, defaults))
      throw new ControlError("forbidden");
    if (choice) {
      checkPermissionConflicts(provider.model, defaults);
      if (level === "workspace" && !provider.model.permissionLevels?.workspace)
        throw new ControlError("forbidden");
      if (level === "full") {
        if (!choice.identity || choice.identity !== bypassConsentIdentity(provider, true))
          throw new ApplicationError("agent-permission-acknowledgement");
      }
    }
    return {
      level,
      validate: () => {
        const current = resolve();
        if (
          agentProvider(agent) !== provider ||
          current.choice?.level !== choice?.level ||
          (level === "full" && current.choice?.identity !== choice?.identity) ||
          (choice !== undefined && current.scope !== scope)
        )
          throw new LocalLaunchRefusal(
            "agent-permission-changed",
            "Agent permission settings changed. Try again.",
          );
      },
    };
  }

  setEnabled(enabled: Readonly<Record<string, boolean>>): void {
    if (JSON.stringify(this.enabled) !== JSON.stringify(enabled)) this.scanResult = undefined;
    this.enabled = { ...enabled };
  }

  async scan(enabled: Readonly<Record<string, boolean>>, selected?: string): Promise<AgentScan> {
    this.setEnabled(enabled);
    const preferences = this.enabled;
    const resolved = await loginPath();
    const revision = providerRevision();
    const agents = await Promise.all(
      agentProviders().map(async (provider) =>
        (selected && provider.id !== selected
          ? Promise.resolve(
              (this.scannedRevision === revision
                ? this.scanResult?.agents.find((agent) => agent.id === provider.id)
                : undefined) ?? (await detect(provider.id, resolved.path, false)),
            )
          : preferences[provider.id] !== true
            ? detect(provider.id, resolved.path, false)
            : provider.enrich(await detect(provider.id, resolved.path), this.agyPlugin)
        ).then((agent) => ({
          ...agent,
          name: provider.name,
          mark: provider.mark,
          command: provider.executableNames[0] ?? provider.id,
          resume: Boolean(provider.model.launch.resume),
          attentionSignal: !agentCapabilities({
            model: provider.model,
          }).warnings.includes("No attention signal"),
          ...(provider.origin === "bundled" ? {} : { source: `agents/${provider.id}.json` }),
          resumePaste: provider.model.resumePaste,
          restoreControl: agent.restoreControl ?? provider.model.conversation.restoreControl,
        })),
      ),
    );
    if (revision !== providerRevision()) {
      this.scanResult = undefined;
      throw new LocalLaunchRefusal("agent-provider-changed", "Agent plugins changed. Scan again.");
    }
    const result = Object.freeze({
      ...(selected
        ? this.scanResult?.checkedAt === undefined
          ? {}
          : { checkedAt: this.scanResult.checkedAt }
        : { checkedAt: Date.now() }),
      ...resolved,
      agents: Object.freeze(agents.map((agent) => Object.freeze(agent))),
    });
    this.scanResult = result;
    this.scannedRevision = revision;
    return result;
  }

  async launch(request: AgentLaunch): Promise<AgentLaunched> {
    this.ensureOpen();
    if (!knownAgentId(request.agent))
      throw new LocalLaunchRefusal("agent-provider-changed", "Unknown agent");
    if (
      ![request.cols, request.rows].every(
        (value) => Number.isInteger(value) && value >= 2 && value <= 500,
      )
    )
      throw new Error("Invalid terminal dimensions");
    if (!isAbsolute(request.worktree) || request.worktree.includes("\0"))
      throw new Error("Invalid worktree path");
    if (this.occupied.has(request.worktree) && !request.sharedCheckout)
      throw new Error("An agent is already running in this worktree");
    this.occupied.add(request.worktree);
    this.starting++;
    try {
      return await this.start(request);
    } catch (error) {
      if (![...this.launched.values()].includes(request.worktree))
        this.occupied.delete(request.worktree);
      throw error;
    } finally {
      this.starting--;
      if (this.starting === 0) this.earlyExits.clear();
    }
  }

  private async start(request: AgentLaunch): Promise<AgentLaunched> {
    const provider = agentProvider(request.agent);
    const validateProvider = () => validateLaunchProvider(() => provider.validate?.());
    await validateProvider();
    const defaults = selectedArguments(
      provider.model,
      parseAgentArguments(request.agent, request.defaultArguments ?? []),
      request.selection,
    );
    if (request.conversationId !== undefined) provider.resume(request.conversationId);
    const config = request.configCli;
    if (
      request.humanHome &&
      (request.repository !== homedir() ||
        request.worktree !== homedir() ||
        request.control ||
        request.remoteCheckout ||
        config !== undefined)
    )
      throw new Error("Invalid human home launch");
    if (
      request.humanSource &&
      (request.humanHome ||
        !isAbsolute(request.worktree) ||
        request.repository !== request.worktree ||
        !request.localOnly ||
        request.control ||
        request.remoteCheckout ||
        config !== undefined)
    )
      throw new Error("Invalid source directory launch");
    const gitCheckout =
      config === undefined &&
      !request.remoteCheckout &&
      !request.remoteOrchestrator &&
      !request.humanHome &&
      !request.humanSource;
    if (gitCheckout) {
      const trees = await this.worktrees.listWorktrees(request.repository);
      if (
        !trees.some(
          (tree) => tree.path === request.worktree && !tree.bare && !tree.prunable && !tree.locked,
        )
      )
        throw new Error("Worktree is missing, bare, locked, or prunable");
    }
    const checkoutIdentity = gitCheckout
      ? (request.checkoutIdentity ??
        (await this.worktrees.launchIdentity(request.repository, request.worktree)))
      : undefined;
    const remoteParent = request.remoteOrchestrator;
    if (
      remoteParent &&
      (request.localOnly ||
        request.remoteCheckout ||
        !request.automated ||
        !request.control ||
        !("role" in request.control))
    )
      throw new Error("Invalid registered orchestrator launch");
    const remote = request.localOnly
      ? undefined
      : remoteParent
        ? {
            target: remoteParent.target,
            repository: remoteParent.path,
            worktree: remoteParent.path,
          }
        : (request.remoteCheckout ?? remoteAgentTarget(process.argv, request.worktree));
    const permission = request.reattach
      ? undefined
      : this.permissionForLaunch(
          request.agent,
          remote?.target.host,
          request.defaultArguments ?? [],
          request.reviewer,
        );
    if (remote) {
      if (request.loop && !request.remoteCheckout)
        throw new ControlError("remote_review_unsupported");
      if (provider.origin !== "bundled") throw new LaunchFailure("remote_agent_unsupported");
      if (hasBypassArgument(request.agent, defaults))
        throw new LocalLaunchRefusal(
          "agent-bypass-cancelled",
          "Unattended child bypass is unavailable",
        );
      if (!request.control || (!remoteParent && !("parentId" in request.control)))
        throw new Error("Remote phase 2 requires a local-orchestrator-owned child");
      if (!request.beforeSpawn) throw new Error("Remote parent authority is unavailable");
      const control = await this.prepareControl?.(
        request.repository,
        request.worktree,
        undefined,
        request.control,
      );
      if (!control) throw new Error("Remote control is unavailable");
      let launched: Awaited<ReturnType<typeof launchRemoteChild>> | undefined;
      try {
        launched = await launchRemoteChild(
          request,
          remote,
          defaults,
          this.hooksEnabled && this.agentHooks[request.agent] !== false,
          this.terminals,
          control,
          async () => {
            this.ensureOpen();
            await provider.validate?.();
            if (agentProvider(request.agent) !== provider)
              throw new Error("Worktree or provider changed");
            await request.prepareSpawn?.();
            if (remoteParent) await remoteParent.validate();
            else if (request.remoteCheckout) await request.remoteCheckout.validate();
            else if (
              (await this.worktrees.launchIdentity(request.repository, request.worktree)) !==
              checkoutIdentity
            )
              throw new Error("Worktree or provider changed");
          },
          this.remoteHooks,
          permission,
        );
        if (this.earlyExits.has(launched.result.id)) {
          launched.dispose();
          if (![...this.launched.values()].includes(request.worktree))
            this.occupied.delete(request.worktree);
        } else {
          this.ensureOpen();
          this.launched.set(launched.result.id, request.worktree);
          this.mcpBindings.set(launched.result.id, launched);
        }
        return launched.result;
      } catch (error) {
        launched?.dispose();
        control.dispose();
        throw error;
      }
    }
    const scan =
      this.scannedRevision === providerRevision() && this.scanResult
        ? this.scanResult
        : await this.scan(this.enabled);
    const agent = scan.agents.find((entry) => entry.id === request.agent);
    if (!agent?.path) throw new LaunchFailure("agent_unavailable");
    const attach =
      this.hooksEnabled && this.agentHooks[agent.id] !== false && agent.hooks && this.prepareHooks;
    const suppliedBinding = attach
      ? await attach(agent.id).catch((error: unknown) => {
          throw new LocalLaunchRefusal(
            "agent-hooks-conflict",
            error instanceof Error ? error.message : "Unable to prepare agent hooks",
            { cause: error },
          );
        })
      : undefined;
    let bindingDisposed = false;
    const binding = suppliedBinding
      ? {
          ...suppliedBinding,
          get env() {
            return suppliedBinding.env;
          },
          dispose: () => {
            if (bindingDisposed) return;
            bindingDisposed = true;
            suppliedBinding.dispose();
          },
        }
      : undefined;
    let control: ControlLaunch | undefined;
    let manual: McpAttachment | undefined;
    let manualEnvironment: Readonly<Record<string, string>> = {};
    let prepared: PreparedLaunch | undefined;
    try {
      // Config sessions get no repository-scoped control grant.
      control =
        config === undefined && !request.humanHome
          ? await this.prepareControl?.(
              request.repository,
              request.worktree,
              binding?.env["FOOM_SESSION"],
              request.control,
              ...(request.humanSource ? [true as const] : []),
            )
          : undefined;
      if (config !== undefined && agent.mcp) {
        manual = await this.listenForManual();
        // Stdio plugin launchers need an identity and the packaged CLI, but this
        // credential still reaches only the dedicated manual endpoint.
        manualEnvironment = {
          ...manual.env,
          FOOM_SESSION: randomUUID(),
          FOOM_CLI_DIRECTORY: config,
        };
      }
      this.ensureOpen();
      if (
        gitCheckout &&
        (await this.worktrees.launchIdentity(request.repository, request.worktree)) !==
          checkoutIdentity
      )
        throw new Error("Worktree has changed. Select it and try again.");
      if (request.control !== undefined && "role" in request.control && !control)
        throw new Error("Orchestration needs control credentials");
      prepared = await provider.prepareLaunch(
        agent,
        request,
        defaults,
        control ?? manual,
        config !== undefined,
        this.hooksEnabled && this.agentHooks[agent.id] !== false,
        binding,
        permission?.level,
      );
      const replacement = [...(binding?.v2?.channels.values() ?? [])].find(
        (channel) => channel.disclosure,
      );
      if (provider.origin === "bundled" && replacement?.disclosure)
        throw new LocalLaunchRefusal("agent-hooks-conflict", replacement.disclosure.text);
      if (
        request.control &&
        "role" in request.control &&
        !prepared.mcp &&
        !(request.conversationId === undefined && provider.model.launch.guidance)
      )
        throw new Error("This launch cannot restore orchestration without MCP");
      const args = prepared.args;
      const baseEnvironment = inheritedEnvironment();
      const environment = buildLaunchEnvironment({
        layers: [...(request.environment ?? []), prepared.environment ?? []],
        base: baseEnvironment,
        path: scan.path,
        pathFirst: [config ?? control?.env["FOOM_CLI_DIRECTORY"]]
          .filter((value): value is string => typeof value === "string" && value.length > 0)
          .join(process.platform === "win32" ? ";" : ":"),
        foom: {
          ...control?.env,
          ...manualEnvironment,
          ...binding?.env,
          ...request.configEnvironment,
        },
      });
      const finalEnvironment = { ...baseEnvironment, ...environment.env };
      // The host inherits OS names such as ProgramFiles(x86) itself. IPC accepts
      // portable names only; freeze inspected inherited bypass names in that surface.
      const launchEnvironment =
        provider.origin !== "bundled"
          ? Object.fromEntries(
              Object.entries(finalEnvironment).filter(([name]) =>
                /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name),
              ),
            )
          : environment.env;
      const environmentMatches = bypassEnvironment(
        provider.model,
        finalEnvironment,
        process.platform === "win32",
      );
      const bypassMatchers =
        permission?.level === "workspace"
          ? sandboxBypassMatchers(provider.model)
          : provider.model.bypassArguments;
      const argumentMatches = bypassMatchers
        .filter((matcher) => matchesArguments([matcher], args))
        .map((matcher) => JSON.stringify(matcher));
      const argumentBypass = argumentMatches.length > 0;
      const bypass = argumentBypass || environmentMatches.length > 0;
      if (permission?.level && environmentMatches.length)
        throw new LocalLaunchRefusal(
          "agent-environment-conflict",
          "A bypass environment conflicts with the selected permission level.",
        );
      if (bypass && permission?.level !== "full") {
        if (
          request.automated ||
          request.reviewer ||
          (request.control && "parentId" in request.control)
        )
          throw new LocalLaunchRefusal(
            "agent-bypass-cancelled",
            "Unattended child bypass is unavailable",
          );
        if (
          (provider.origin !== "bundled" ||
            environmentMatches.length > 0 ||
            this.bypassIdentities[agent.id] !== bypassConsentIdentity(agent.id)) &&
          !(await this.confirmLaunchBypass?.({
            title: `Launch ${provider.name} with bypass?`,
            glyph: "shield",
            subject: "This invocation",
            accept: "Launch with bypass",
            detail:
              "This agent can act as you anywhere on the machine. A worktree is not a sandbox. Manifest validation does not approve bypass for this launch.",
            sections: [
              {
                label: "Argument bypass matchers",
                arguments: true,
                items: argumentMatches.length ? argumentMatches : ["(none)"],
              },
              {
                label: "Environment bypass (names and predicates only)",
                items: environmentMatches.length ? environmentMatches : ["(none)"],
              },
            ],
          }))
        )
          throw new LocalLaunchRefusal("agent-bypass-cancelled", "Bypass launch was cancelled");
      }
      const validateCheckout = async () => {
        await validateProvider();
        if (
          gitCheckout &&
          (await this.worktrees.launchIdentity(request.repository, request.worktree)) !==
            checkoutIdentity
        )
          throw new Error("Worktree has changed. Select it and try again.");
        if (
          request.humanSource &&
          ((await realpath(request.worktree).catch(() => undefined)) !== request.worktree ||
            !(await stat(request.worktree).catch(() => undefined))?.isDirectory())
        )
          throw new Error("Source directory is unavailable.");
      };
      const validateSpawn = () => {
        if (!knownAgentId(request.agent) || agentProvider(request.agent) !== provider)
          throw new LocalLaunchRefusal(
            "agent-provider-changed",
            "Agent plugin changed. Review it again.",
          );
        this.ensureOpen();
        permission?.validate();
        request.beforeSpawn?.();
      };
      await validateCheckout();
      await request.prepareSpawn?.();
      validateSpawn();
      const spec: TerminalSpec = {
        ...(request.terminalId === undefined ? {} : { id: request.terminalId }),
        ...(provider.origin === "bundled" && imagePasteRecipient(request.agent)
          ? { imagePaste: true }
          : {}),
        command: agent.path,
        args,
        cwd: request.worktree,
        cols: request.cols,
        rows: request.rows,
        env: launchEnvironment,
      };
      const id = await (spec.id === undefined
        ? this.terminals.create(spec)
        : this.terminals.create(spec, async () => {
            await validateCheckout();
            validateSpawn();
          }));
      this.ensureOpen();
      if (this.earlyExits.has(id)) {
        if (![...this.launched.values()].includes(request.worktree))
          this.occupied.delete(request.worktree);
        manual?.dispose();
        control?.dispose();
        binding?.dispose();
        prepared.dispose();
        return {
          id,
          ...(provider.origin ? { providerOrigin: provider.origin } : {}),
          ...(request.selection ? { launchFlags: defaults } : {}),
          attention: binding ? "hooks" : "evaluator",
          ...(prepared.conversationId ? { conversationId: prepared.conversationId } : {}),
          bypass,
          ...(permission?.level ? { permissionLevel: permission.level } : {}),
          ...(environment.names.length ? { environment: environment.names } : {}),
        };
      }
      this.launched.set(id, request.worktree);
      this.mcpBindings.set(id, prepared);
      if (manual) this.manuals.set(id, manual);
      if (control) {
        control.bind(id, prepared.mcp);
        this.controls.set(id, control);
      }
      if (binding) {
        this.bindings.set(id, binding);
        binding.bind?.(id);
      }
      return {
        id,
        ...(provider.origin ? { providerOrigin: provider.origin } : {}),
        ...(request.selection ? { launchFlags: defaults } : {}),
        attention: binding ? "hooks" : "evaluator",
        ...(prepared.conversationId ? { conversationId: prepared.conversationId } : {}),
        bypass,
        ...(permission?.level ? { permissionLevel: permission.level } : {}),
        ...(environment.names.length ? { environment: environment.names } : {}),
      };
    } catch (error) {
      manual?.dispose();
      control?.dispose();
      binding?.dispose();
      prepared?.dispose();
      throw error;
    }
  }

  /** Call on terminal exit/kill. Revokes this launch's receiver credentials. */
  release(id: string): void {
    const worktree = this.launched.get(id);
    if (!worktree && this.starting > 0) this.earlyExits.add(id);
    this.manuals.get(id)?.dispose();
    this.manuals.delete(id);
    this.controls.get(id)?.dispose();
    this.controls.delete(id);
    this.mcpBindings.get(id)?.dispose();
    this.mcpBindings.delete(id);
    this.launched.delete(id);
    if (worktree && ![...this.launched.values()].includes(worktree)) this.occupied.delete(worktree);
    const binding = this.bindings.get(id);
    this.bindings.delete(id);
    binding?.dispose();
  }

  dispose(): void {
    this.closed = true;
    for (const id of this.launched.keys()) this.release(id);
  }
}
