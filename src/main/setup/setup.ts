import type { GithubSignInState, HostsState } from "../../shared/registered-hosts.d";
import { viewChanges } from "../data/view-changes";
import type { WorkspaceTerminal } from "../../shared/workspace";
import { hostsAction } from "../../shared/registered-hosts";
import type { RemoteTarget } from "../../shared/remote-host";
import type { DialogContent, DialogOutcome, PlainDialogContent } from "../../shared/confirmation";
import type { RepositoryRequirementsStore } from "./repository-requirements";
import { type Hosts, HostSetupRefusal } from "./hosts";
import { LaunchFailure, LocalLaunchRefusal } from "../../shared/launch-failure";
import { LaunchArgumentSizeError } from "../../shared/agent-launch-values";
import { AgentArgumentsError, parseAgentDefaults } from "../../shared/providers/arguments";
import type { HostSetupFailureReason } from "../../shared/registered-hosts.d";
import type { UpdateNotice, UpdateState } from "../../shared/updates";
import type { ReadinessReport } from "../../shared/readiness";
import { ApplicationError } from "../../shared/application-errors";
import { ControlError } from "../../shared/control-validation";
import { isUserThemeId } from "../../shared/theme-validation";
import type { ThemeCatalog } from "../../shared/theme-file";
import { checkPermissionConflicts } from "../../shared/agent-permission-arguments";
import { agentProviders } from "../agents/providers/registry";
import { bypassConsentIdentity, hasBypassArgument } from "../agents/default-arguments";
import type { AgentId } from "../../shared/agents";
import { isRecent, scanCodeFolder, suggestCodeFolders } from "./code-scan";
import { verifyArgumentBaseline } from "../../shared/providers/arguments";
import { hostRegistrationIdentity, parseSettingsPatch } from "./settings";
import type { SettingsStore } from "./settings";
import type { ArgumentBaseline } from "../../shared/setup";
import { applySoundEdit } from "../../shared/sound-edit";
import type {
  CodeScan,
  CodeSuggestion,
  LocalAgentInstallState,
  RepositoryUpdate,
  ScanProgress,
  Settings,
  SettingsPatch,
  SetupState,
} from "../../shared/setup";
import type { Repository } from "../../shared/worktrees";

export { repositoryRequirementsForProfile } from "./repository-requirements";

export interface SetupDependencies {
  githubSignIn?: (id: unknown, action: unknown) => Promise<GithubSignInState>;
  hosts?: Hosts;
  repositoryRequirements?: RepositoryRequirementsStore;
  hostsChanged?: () => void;
  trackHostAdd?: (host: string, outcome: Promise<HostsState>) => void;
  hostSessions?: () => readonly WorkspaceTerminal[];
  localAgentInstall?: (id: unknown) => Promise<LocalAgentInstallState>;
  launchHostRecipe?: (target: RemoteTarget, finished?: () => void) => Promise<unknown>;
  launchHostSetupAgent?: Parameters<Hosts["startSetupAgent"]>[1];
  placeHostSetupAgent?: (id: string, background: boolean) => void;
  copyText?: (value: string) => void | Promise<void>;
  confirmHostKey?: (content: PlainDialogContent, signal: AbortSignal) => Promise<DialogOutcome>;
  confirmRemoteSessions?: (content: DialogContent, signal?: AbortSignal) => Promise<boolean>;
  updates?: () => UpdateState;
  restartToUpdate?: () => Promise<void>;
  completePreflight?: (save: () => Promise<SetupState>) => Promise<SetupState>;
  dismissUpdateNotice?: (notice: UpdateNotice) => void;
  gitReadiness?: () => Promise<ReadinessReport>;
  readiness?: () => Promise<ReadinessReport>;
  themes?: () => ThemeCatalog;
  /** IDs from the validated main-owned catalog, never manifest host declarations. */
  forgeIds?: () => readonly string[];
  store: Pick<SettingsStore, "get" | "update" | "editSound" | "editAgent">;
  worktreeRoot: string;
  /** Pushes hook and agent settings into the running services. */
  apply(settings: Settings): void;
  confirmBypass?: (
    agent: AgentId,
    args: readonly string[],
    permissionScope?: string,
  ) => Promise<boolean>;
  code: {
    worktrees: {
      listRepositories: () => readonly Repository[];
      addRepository: (path: string) => Promise<Repository>;
      removeRepository: (path: string) => Promise<void>;
    };
    /** The native folder picker; null when cancelled. */
    pickFolder(): Promise<string | null>;
    home: string;
    scan?: typeof scanCodeFolder;
    now?: () => number;
  };
}

function hostSetupFailure(error: unknown): HostSetupFailureReason {
  if (error instanceof HostSetupRefusal || error instanceof LocalLaunchRefusal) return error.reason;
  if (error instanceof LaunchArgumentSizeError) return "agent-launch-too-large";
  if (error instanceof LaunchFailure) {
    if (error.reason === "agent_disabled") return "agent-disabled";
    if (error.reason === "agent_unavailable") return "agent-missing";
  }
  // For this human-owned local launch, the permission gate refuses unsupported Workspace access.
  if (error instanceof ControlError && error.code === "forbidden")
    return "agent-permission-unavailable";
  if (error instanceof ApplicationError) {
    switch (error.code) {
      case "agent-permission-conflict":
      case "agent-permission-acknowledgement":
      case "agent-permission-unavailable":
        return error.code;
    }
  }
  return error instanceof AgentArgumentsError ? "agent-arguments-invalid" : "launch-failed";
}

/** How far the quick scan behind a suggestion's count looks. */
const QUICK_SCAN_FOLDERS = 5000;

interface ReadinessCache {
  revision: number;
  repositoriesRevision: number;
  report: Promise<ReadinessReport>;
}
interface ReadinessOwner {
  cache: ReadinessCache | undefined;
}
// All windows using one profile store share the same probe and published result.
const readinessOwners = new WeakMap<SetupDependencies["store"], ReadinessOwner>();

export class Setup {
  private saving: Promise<unknown> = Promise.resolve();
  private suggested: readonly string[] = [];
  /** Paths from the latest scan: the only ones the renderer may add or remove. */
  private scanned = new Set<string>();
  private codeScan: AbortController | undefined;

  private readonly readinessOwner: ReadinessOwner;
  constructor(private readonly deps: SetupDependencies) {
    this.readinessOwner = readinessOwners.get(deps.store) ?? { cache: undefined };
    readinessOwners.set(deps.store, this.readinessOwner);
    deps.apply(deps.store.get());
  }

  /** Re-applies stored settings, for example after a validated config file change. */
  refresh(): void {
    this.deps.apply(this.deps.store.get());
  }

  localAgentInstall(id: unknown) {
    if (!this.deps.localAgentInstall) throw new Error("Installer unavailable");
    return this.deps.localAgentInstall(id);
  }
  repositoryRequirements(input: unknown) {
    if (!this.deps.repositoryRequirements) throw new Error("Host requirements unavailable");
    return this.deps.repositoryRequirements.settings(input);
  }
  async copyHost(input: unknown): Promise<void> {
    if (!this.deps.hosts || !this.deps.copyText) throw new Error("Copy unavailable");
    await this.deps.copyText(this.deps.hosts.copyValue(input));
  }
  githubSignIn(id: unknown, action: unknown) {
    if (!this.deps.githubSignIn) throw new Error("Sign-in unavailable");
    return this.deps.githubSignIn(id, action);
  }
  private hostTrust = new AbortController();
  cancelHostTrust(): void {
    this.hostTrust.abort();
    this.hostTrust = new AbortController();
  }
  async hosts(input: unknown) {
    if (!hostsAction(input)) throw new Error("Invalid host action");
    if (input.action === "cancel-trust") this.cancelHostTrust();
    if (input.action === "setup-agent") {
      const { hosts, launchHostSetupAgent: launch } = this.deps;
      if (!hosts || !launch)
        return {
          ...(hosts?.state() ?? { hosts: [], locations: [] }),
          setupAgentFailure: "setup-unavailable" as const,
        };
      let id: string;
      try {
        id = await hosts.startSetupAgent(input, launch, this.hostTrust.signal);
      } catch (error) {
        return { ...hosts.state(), setupAgentFailure: hostSetupFailure(error) };
      }
      this.deps.placeHostSetupAgent?.(id, true);
      return hosts.state();
    }
    if (!this.deps.hosts) throw new Error("Hosts unavailable");
    if (input.action === "show-setup-agent") {
      const id = this.deps.hosts.setupAgentId(input.host);
      if (id === input.id) this.deps.placeHostSetupAgent?.(id, false);
      return this.deps.hosts.state();
    }
    if (input.action === "remove") {
      const sessions = () =>
        (this.deps.hostSessions?.() ?? []).filter(
          (row) =>
            row.placement?.kind === "remote" &&
            row.placement.host === input.host &&
            (row.exited || row.dormant) &&
            !row.closeState,
        );
      const rows = sessions();
      if (rows.length) {
        if (
          !(await this.deps.confirmRemoteSessions?.({
            title: "Remove host and forget sessions?",
            accept: "Remove and forget",
            subject: input.host,
            detail:
              "Forgets these saved sessions on this computer. No request is sent to the host; remote processes may still be running. Worktrees and files are kept.",
            sessions: rows.map((row) => ({
              id: row.id,
              name: row.agent,
              location: row.worktree,
              state: "dormant",
            })),
          }))
        )
          return this.deps.hosts.state();
        const current = sessions();
        if (
          current.length !== rows.length ||
          current.some(
            (row) =>
              !rows.some(
                (approved) =>
                  approved.id === row.id && approved.launchVersion === row.launchVersion,
              ),
          )
        )
          throw new Error("Host sessions changed");
      }
    }
    const outcome = this.deps.hosts.action(
      input,
      this.deps.confirmRemoteSessions,
      this.deps.launchHostRecipe,
      this.hostTrust.signal,
      this.deps.confirmHostKey,
    );
    if (input.action === "add") this.deps.trackHostAdd?.(input.host, outcome);
    return outcome.then((state) => {
      if (state.preflightSaveFailed) return state;
      if (input.action === "rename") this.refresh();
      if (!["progress", "cancel-trust", "list", "reload"].includes(input.action))
        this.deps.hostsChanged?.();
      return state;
    });
  }

  readinessView(): Promise<ReadinessReport> {
    const cache = this.readinessOwner.cache;
    return cache?.revision === viewChanges.current("readiness") &&
      cache.repositoriesRevision === viewChanges.current("repositories")
      ? cache.report
      : this.readiness();
  }
  readiness() {
    if (!this.deps.readiness) throw new Error("Readiness unavailable");
    const owner = this.readinessOwner;
    const cache: ReadinessCache = {
      revision: viewChanges.current("readiness"),
      repositoriesRevision: viewChanges.current("repositories"),
      report: this.deps
        .readiness()
        .then((report) => {
          if (
            owner.cache === cache &&
            (cache.revision !== viewChanges.current("readiness") ||
              cache.repositoriesRevision !== viewChanges.current("repositories"))
          )
            owner.cache = undefined;
          if (owner.cache === cache) {
            viewChanges.publish("readiness");
            cache.revision = viewChanges.current("readiness");
          }
          return report;
        })
        .catch((error: unknown) => {
          if (owner.cache === cache) owner.cache = undefined;
          throw error;
        }),
    };
    owner.cache = cache;
    return cache.report;
  }

  restartToUpdate(): Promise<void> {
    return this.deps.restartToUpdate?.() ?? Promise.resolve();
  }

  dismissUpdateNotice(notice: UpdateNotice): void {
    this.deps.dismissUpdateNotice?.(notice);
  }

  state(): Promise<SetupState> {
    return Promise.resolve({
      ...(this.deps.themes ? { themes: this.deps.themes() } : {}),
      ...(this.deps.updates ? { updates: this.deps.updates() } : {}),
      settings: this.deps.store.get(),
      worktreeRoot: this.deps.worktreeRoot,
    });
  }

  editArguments(id: unknown, expected: unknown, args: unknown): Promise<SetupState> {
    if (typeof id !== "string") throw new Error("Invalid agent");
    const current = parseAgentDefaults({ [id]: expected })[id];
    if (!current) throw new Error("Invalid prior arguments");
    return this.save({ agentArguments: { [id]: args } }, undefined, { id, args: current });
  }

  editSound(edit: unknown, masterOnly?: boolean): Promise<SetupState> {
    return this.queueSave(async () => {
      const settings = await this.deps.store.editSound((current) =>
        applySoundEdit(current, edit, masterOnly),
      );
      this.deps.apply(settings);
      return this.state();
    });
  }

  editAgent(id: string, enabled: boolean): Promise<SetupState> {
    return this.queueSave(async () => {
      this.deps.apply(await this.deps.store.editAgent(id, enabled));
      return this.state();
    });
  }

  async save(
    value: unknown,
    themeDigest?: unknown,
    baseline?: ArgumentBaseline,
  ): Promise<SetupState> {
    const patch = parseSettingsPatch(value);
    if (
      patch.registeredHosts !== undefined ||
      patch.agentBypassAcknowledged !== undefined ||
      patch.agentBypassIdentities !== undefined
    )
      throw new Error("Bypass acknowledgement belongs to Foom's confirmation dialog.");
    if (patch.agentPermissions) {
      const edits = Object.values(patch.agentPermissions);
      if (
        Object.keys(patch).length !== 1 ||
        edits.length !== 1 ||
        Object.values(edits[0] ?? {}).length !== 1 ||
        Object.values(edits[0] ?? {}).some((choice) => choice?.identity !== undefined)
      )
        throw new Error("Choose one agent permission level in Settings.");
    }
    const save = () => this.savePatch(patch, themeDigest, baseline);
    const complete = patch.setupComplete === true ? this.deps.completePreflight : undefined;
    return this.queueSave(() => (complete ? complete(save) : save()));
  }

  private queueSave<T>(work: () => Promise<T>): Promise<T> {
    const saving = this.saving.catch(() => undefined).then(work);
    this.saving = saving;
    return saving;
  }

  private async savePatch(
    patch: SettingsPatch,
    themeDigest: unknown,
    baseline?: ArgumentBaseline,
  ): Promise<SetupState> {
    const before = this.deps.store.get();
    if (baseline) verifyArgumentBaseline(before.agentArguments, baseline);
    if (isUserThemeId(patch.interfaceTheme) && patch.interfaceTheme !== before.interfaceTheme) {
      const offered = this.deps.themes?.().interface.find(({ id }) => id === patch.interfaceTheme);
      if (typeof themeDigest !== "string" || offered?.digest !== themeDigest)
        throw new ApplicationError("theme-selection-changed");
    }
    if (
      patch.setupComplete === true &&
      this.deps.gitReadiness &&
      (await this.deps.gitReadiness()).git !== "ready"
    )
      throw new Error("Git is unavailable. Install Git and recheck on Go / no-go.");
    if (patch.forgeHosts) {
      const enabled = patch.forges ?? before.forges;
      const ids = this.deps.forgeIds?.() ?? ["github"];
      for (const [host, id] of Object.entries(patch.forgeHosts)) {
        if (before.forgeHosts[host] === id) continue;
        if (!ids.includes(id) || enabled[id] !== true)
          throw new Error("Choose an enabled forge for each host.");
      }
    }
    let machineCurrent: (() => boolean) | undefined;
    for (const [scope, choices] of Object.entries(patch.agentPermissions ?? {})) {
      const matchesScope = ({ host }: { host: string }) => scope === `host:${host}`;
      const registration = before.registeredHosts?.find(matchesScope);
      if (scope.startsWith("host:") && !registration)
        throw new Error("Machine is no longer registered.");
      if (registration) {
        const identity = hostRegistrationIdentity(registration);
        machineCurrent = () => {
          const current = this.deps.store.get().registeredHosts?.find(matchesScope);
          if (!current || hostRegistrationIdentity(current) !== identity)
            throw new Error("Machine registration changed. Save the permission level again.");
          return true;
        };
      }
      for (const [agent, choice] of Object.entries(choices)) {
        if (!choice) continue;
        const provider = agentProviders().find(({ id }) => id === agent);
        if (
          !provider?.model.permissionLevels?.[choice.level] ||
          (registration && provider.origin !== "bundled")
        )
          throw new Error("This agent does not declare permission levels for this machine.");
        checkPermissionConflicts(provider.model, before.agentArguments[agent] ?? []);
        if (choice.level !== "full") continue;
        const identity = bypassConsentIdentity(provider, true);
        if (
          !identity ||
          !(await this.deps.confirmBypass?.(agent, provider.model.permissionLevels.full, scope))
        )
          throw new Error("Full access was not saved.");
        if (bypassConsentIdentity(agent, true) !== identity)
          throw new Error("Agent plugin changed. Review it again.");
        choice.identity = identity;
      }
    }
    if (patch.agentArguments) {
      const acknowledged: Record<string, boolean> = {};
      const identities: Record<string, string> = {};
      for (const [agent, args] of Object.entries(patch.agentArguments)) {
        const identity = bypassConsentIdentity(agent);
        if (
          identity &&
          hasBypassArgument(agent, args) &&
          before.agentBypassIdentities?.[agent] !== identity
        ) {
          if (!(await this.deps.confirmBypass?.(agent, args)))
            throw new Error("Default arguments were not saved. Bypass disclosure was cancelled.");
          acknowledged[agent] = true;
          identities[agent] = identity;
        }
      }
      if (Object.keys(acknowledged).length) patch.agentBypassAcknowledged = acknowledged;
      if (Object.keys(identities).length) patch.agentBypassIdentities = identities;
    }
    if (baseline) verifyArgumentBaseline(this.deps.store.get().agentArguments, baseline);
    const settings =
      machineCurrent && patch.agentPermissions
        ? await this.deps.store.update({ agentPermissions: patch.agentPermissions }, machineCurrent)
        : baseline
          ? await this.deps.store.update(patch, undefined, baseline)
          : await this.deps.store.update(
              patch,
              ...(typeof themeDigest === "string" ? [themeDigest] : []),
            );
    this.deps.apply(settings);
    return this.state();
  }

  /**
   * Common code folders that hold repositories, each with a count from a quick scan
   * (the same scan, stopped sooner). Folders without any aren't suggested.
   */
  async codeSuggestions(): Promise<readonly CodeSuggestion[]> {
    const folders = await suggestCodeFolders(this.deps.code.home);
    const scan = this.deps.code.scan ?? scanCodeFolder;
    const found = await Promise.all(
      folders.map((path) =>
        scan(path, { exclude: [this.deps.worktreeRoot], maxFolders: QUICK_SCAN_FOLDERS }).then(
          (result) => ({
            path,
            repositories: result.repositories.length,
            more: result.truncated,
          }),
          () => ({ path, repositories: 0, more: false }),
        ),
      ),
    );
    const suggestions = found.filter((suggestion) => suggestion.repositories > 0);
    this.suggested = suggestions.map((suggestion) => suggestion.path);
    return suggestions;
  }

  cancelCodeScan(): void {
    this.codeScan?.abort();
    this.codeScan = undefined;
  }

  /**
   * Scans a suggested folder, the saved one, or (for null) one the user picks.
   * Only the latest live scan may save its folder and authorize repository paths.
   */
  async scanCode(
    folder: unknown,
    onProgress: (progress: ScanProgress) => void,
    commit: (work: () => Promise<void>) => Promise<void> = (work) => work(),
  ): Promise<CodeScan | null> {
    this.cancelCodeScan();
    const controller = new AbortController();
    this.codeScan = controller;
    const { signal } = controller;
    try {
      let target: string;
      if (folder === null) {
        const picked = await this.deps.code.pickFolder();
        if (picked === null || signal.aborted) return null;
        target = picked;
      } else if (
        typeof folder === "string" &&
        (this.suggested.includes(folder) || folder === this.deps.store.get().codeFolder)
      )
        target = folder;
      else throw new Error("Unknown code folder");
      const scan = await (this.deps.code.scan ?? scanCodeFolder)(target, {
        exclude: [this.deps.worktreeRoot],
        onProgress,
        signal,
      });
      signal.throwIfAborted();
      await commit(async () => {
        if (signal.aborted) return;
        await this.queueSave(async () => {
          signal.throwIfAborted();
          const settings = await this.deps.store.update(
            { codeFolder: scan.folder },
            () => !signal.aborted,
          );
          this.deps.apply(settings);
        });
      });
      signal.throwIfAborted();
      this.scanned = new Set(scan.repositories.map((repository) => repository.path));
      const added = new Set(this.deps.code.worktrees.listRepositories().map((entry) => entry.path));
      const now = (this.deps.code.now ?? Date.now)();
      return {
        folder: scan.folder,
        folders: scan.folders,
        truncated: scan.truncated,
        repositories: scan.repositories.map((repository) => ({
          ...repository,
          recent: isRecent(repository.lastActive, now, this.deps.store.get().recentRepositoryDays),
          added: added.has(repository.path),
        })),
      };
    } catch (error: unknown) {
      if (signal.aborted) return null;
      throw error;
    } finally {
      if (this.codeScan === controller) this.codeScan = undefined;
    }
  }

  /** Adds and removes scanned repositories so that exactly `selected` are added. */
  async applyRepositories(selected: unknown): Promise<RepositoryUpdate> {
    if (!this.scannedPaths(selected)) throw new Error("Choose repositories from the latest scan");
    const wanted = new Set(selected);
    return this.updateRepositories(this.scanned, wanted, selected);
  }

  async editRepositories(paths: unknown, registered: unknown): Promise<RepositoryUpdate> {
    if (typeof registered !== "boolean" || !this.scannedPaths(paths))
      throw new Error("Choose repositories from the latest scan");
    const targets = new Set(paths);
    const current = new Set(this.deps.code.worktrees.listRepositories().map((entry) => entry.path));
    const additions = registered ? [...targets].filter((path) => !current.has(path)) : [];
    return this.updateRepositories(targets, registered ? targets : new Set(), additions);
  }

  private scannedPaths(paths: unknown): paths is string[] {
    return (
      Array.isArray(paths) &&
      Array.from(paths).every((path: unknown) => typeof path === "string" && this.scanned.has(path))
    );
  }

  private async updateRepositories(
    paths: Iterable<string>,
    wanted: ReadonlySet<string>,
    additions: readonly string[],
  ): Promise<RepositoryUpdate> {
    if (additions.length && this.deps.gitReadiness) {
      const report = await this.deps.gitReadiness();
      if (report.git !== "ready")
        return {
          repositories: this.deps.code.worktrees.listRepositories(),
          failures: additions.map((path) => ({
            path,
            message: "Git is unavailable. Install Git and recheck on Go / no-go.",
          })),
        };
    }
    const { worktrees } = this.deps.code;
    const added = new Set(worktrees.listRepositories().map((entry) => entry.path));
    const failures: { path: string; message: string }[] = [];
    for (const path of paths) {
      try {
        if (wanted.has(path) && !added.has(path)) await worktrees.addRepository(path);
        else if (!wanted.has(path) && added.has(path)) await worktrees.removeRepository(path);
      } catch (error) {
        failures.push({ path, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { repositories: worktrees.listRepositories(), failures };
  }
}
