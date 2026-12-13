import type { BrowserWindow } from "electron";
import { app, clipboard, dialog, screen, shell } from "electron";
import type { Settings } from "../../shared/setup";
import { ApplicationError } from "../../shared/application-errors";
import type { TrustedDialog } from "../confirmations/trusted-dialog";
import type { WindowIpc } from "../window/window-ipc";
import type { WindowScale } from "../window/window-scale";
import { GithubSignIn } from "../setup/github-sign-in";
import { createViewReader } from "../data/view-readers";
import { listTerminalFonts } from "../fonts/terminal-fonts";
import { attachViews } from "../data/view-ipc";
import { parseAgentManifest } from "../../shared/agent-plugin-parser";
import type { RemoteTarget } from "../../shared/remote-host";
import { bundledAgentData } from "../../shared/bundled-agent-data";
import { hostsForStore } from "../setup/hosts";
import { checkReadiness } from "../setup/readiness";
import { builtinAgent } from "../../shared/providers/catalog";
import { addTailSecrets } from "../evaluator/terminal-tail";
import { attachEnvironment } from "../setup/environment-ipc";
import { Setup, type SetupDependencies, repositoryRequirementsForProfile } from "../setup/setup";
import { attachGitLabTokens, attachSetup } from "../setup/setup-ipc";
import type { SoundLibrary } from "../sounds/library";
import type { ApplicationWiring } from "./application-wiring";

interface LocalInstaller {
  localAgent: string;
  session?: string;
  orphaned?: boolean;
  retrying?: boolean;
}

const localHostMutations = new WeakMap<object, LocalInstaller | "preflight">();

export function attachWindowSetup(
  wiring: ApplicationWiring,
  window: BrowserWindow,
  ipc: WindowIpc,
  confirmations: TrustedDialog,
  soundLibrary: SoundLibrary,
  windowScale: WindowScale,
  applySettings: (next: Settings) => void,
  role: "board" | "settings",
  url: string,
  placeHostSetupAgent: (id: string, background?: boolean) => void,
  setupCompleted: () => void = () => undefined,
  acceptsActions: (channel?: string) => boolean = () => true,
  trackHostAdd?: SetupDependencies["trackHostAdd"],
) {
  const preflight = () => !wiring.settings.get().setupComplete;
  const allowSetup = (channel: string, args: unknown[]) => {
    const acceptsSetup =
      role === "settings"
        ? acceptsActions(channel)
        : !wiring.quitCommitted && !wiring.quitting && !settingsStop;
    if (channel !== "setup:state" && !acceptsSetup) return false;
    if (role === "settings") {
      if (channel === "setup:apply-repositories") return false;
      const patch = args[0];
      return (
        channel !== "setup:save" ||
        typeof patch !== "object" ||
        patch === null ||
        !("setupComplete" in patch)
      );
    }
    switch (channel) {
      case "setup:state":
      case "setup:restart-update":
      case "setup:dismiss-update-notice":
      case "setup:edit-sound":
      case "setup:zoom":
        return true;
      case "setup:save": {
        const patch = args[0];
        if (typeof patch !== "object" || patch === null) return false;
        if ("setupComplete" in patch && patch.setupComplete !== true) return false;
        return Object.keys(patch).every((key) =>
          (preflight()
            ? [
                "agents",
                "hooks",
                "interfaceTheme",
                "interfaceScale",
                "panelColor",
                "codeFolder",
                "recentRepositoryDays",
                "setupComplete",
                "showPullRequests",
                "forges",
                "forgeHosts",
                "githubTransports",
                "gitlabTransports",
              ]
            : ["interfaceScale"]
          ).includes(key),
        );
      }
      case "setup:edit-arguments":
      case "setup:edit-agent":
      case "setup:local-agent-install":
      case "setup:readiness":
      case "setup:code-suggestions":
      case "setup:scan-code":
      case "setup:apply-repositories":
        return preflight();
      default:
        return false;
    }
  };
  const githubSignIn = new GithubSignIn({
    observe: (id, listener) =>
      wiring.terminals.onOutput((changed) => {
        if (changed === id) listener();
      }),
    screen: (id) => wiring.terminals.screen(id),
    copy: (code) => clipboard.writeText(code),
    clipboard: () => clipboard.readText(),
    clear: () => {
      clipboard.clear();
    },
    open: () => shell.openExternal("https://github.com/login/device"),
    stop: async (id) => {
      if (!(await wiring.terminals.stop(id))) throw new Error("Unable to stop sign-in");
    },
  });
  window.once("closed", () => {
    githubSignIn.dispose();
  });
  const contents = window.webContents;
  const canNotify = () => !window.isDestroyed() && !window.webContents.isCrashed();
  const settingsLaunches = new Set<Promise<string>>();
  // A board can recover this recipe across trusted reloads, even while the PTY starts.
  let localInstaller: { target: LocalInstaller; launch: Promise<string> } | undefined;
  let settingsStop: Promise<void> | undefined;
  let settingsStopping = 0;
  // An owner close and a confirmed app quit can both be waiting on this board.
  const beginSettingsStopping = () => {
    settingsStopping++;
    if (settingsStopping === 1 && canNotify())
      window.webContents.send("windows:settings-stopping", true);
    return () => {
      settingsStopping--;
      if (settingsStopping === 0 && canNotify())
        window.webContents.send("windows:settings-stopping", false);
    };
  };
  const startRecipe = async (target: RemoteTarget | LocalInstaller, finished?: () => void) => {
    let id: string | undefined;
    // Creation and exit can share one host frame, before the launch promise settles.
    const earlyExits = new Map<string, number>();
    const off: (() => void) | undefined = finished
      ? wiring.terminals.onExit((exitedId, code) => {
          if (id === undefined) {
            earlyExits.set(exitedId, code);
            if (earlyExits.size > 256) {
              const oldest = earlyExits.keys().next().value;
              if (oldest !== undefined) earlyExits.delete(oldest);
            }
          } else if (exitedId === id) {
            off?.();
            void githubSignIn.finish(exitedId, code);
            finished();
            if (canNotify()) window.webContents.send("workspace:changed");
          }
        })
      : undefined;
    try {
      id =
        "localAgent" in target
          ? await wiring.workspace.startLocalAgentInstall(target.localAgent)
          : await wiring.workspace.startHostRecipe(target);
      // Record creation before touching the window. Its close handler drains
      // pending launches, even if the view reservation is already gone.
      if ("localAgent" in target) target.session = id;
      if (!window.isDestroyed()) wiring.views.reserveSettings(id, window.id);
      else if (!("localAgent" in target)) {
        await wiring.terminals.removeRecipe(id);
        throw new Error("Settings window closed");
      }
      const gh =
        "recipe" in target &&
        target.recipe.tool === "gh" &&
        ["sign-in", "install-sign-in"].includes(target.recipe.action);
      if (gh) githubSignIn.start(id);
      const code = earlyExits.get(id);
      earlyExits.clear();
      if (finished && code !== undefined) {
        off?.();
        try {
          await wiring.workspace.exited(id, code);
        } catch {
          console.warn("Unable to settle recipe exit");
        }
        await githubSignIn.finish(id, code);
        finished();
      } else if (
        finished &&
        wiring.workspace.snapshot().terminals.find((row) => row.id === id)?.exited
      ) {
        off?.();
        await githubSignIn.finish(
          id,
          wiring.workspace.snapshot().terminals.find((row) => row.id === id)?.exitCode ?? -1,
        );
        finished();
      }
      return id;
    } catch (error) {
      if (!("localAgent" in target) || !target.session) off?.();
      throw error;
    }
  };
  const launchRecipe: typeof startRecipe = (target, finished) => {
    if (settingsStop || !acceptsActions())
      return Promise.reject(new Error("Settings window closing"));
    const launch = startRecipe(target, finished).finally(() => {
      settingsLaunches.delete(launch);
    });
    settingsLaunches.add(launch);
    return launch;
  };
  const setup = new Setup({
    ...(trackHostAdd ? { trackHostAdd } : {}),
    completePreflight: async (save) => {
      const active = localHostMutations.get(wiring.settings);
      if (typeof active === "object") throw new ApplicationError("preflight-installer-running");
      if (active === "preflight") throw new ApplicationError("settings-busy");
      localHostMutations.set(wiring.settings, "preflight");
      try {
        return await save();
      } finally {
        localHostMutations.delete(wiring.settings);
      }
    },
    hostSessions: () => wiring.workspace.snapshot().terminals,
    hostsChanged: () => {
      wiring.workspace.refresh();
    },
    localAgentInstall: async (id) => {
      const available =
        process.platform === "linux" || process.platform === "darwin"
          ? bundledAgentData
              .map((data) => parseAgentManifest(JSON.stringify(data), "bundled").model)
              .filter(
                (data) => data.hostSetup?.script && wiring.settings.get().agents[data.id] === true,
              )
              .map((data) => data.id)
          : [];
      if (id === undefined) {
        const installer = role === "board" ? localInstaller : undefined;
        if (installer) {
          const session = await installer.launch.catch(() => installer.target.session);
          if (session && localInstaller === installer)
            return { available, activeInstall: { agent: installer.target.localAgent, session } };
        }
        return { available };
      }
      if (typeof id !== "string" || !available.includes(id))
        throw new Error("Installer unavailable");
      const active = localHostMutations.get(wiring.settings);
      if (typeof active === "object") throw new Error("Installer already running");
      if (active === "preflight") throw new ApplicationError("settings-busy");
      const target: LocalInstaller = { localAgent: id };
      localHostMutations.set(wiring.settings, target);
      const release = () => {
        if (localHostMutations.get(wiring.settings) !== target) return;
        localInstaller = undefined;
        localHostMutations.delete(wiring.settings);
      };
      const launch = launchRecipe(target, () => {
        release();
        void wiring.workspace.scanAgents(true, id).catch(() => {
          console.warn("Installer row refresh failed");
        });
      });
      localInstaller = { target, launch };
      try {
        return { available, recipeSession: await launch };
      } catch (error) {
        // Only a failed creation has no PTY to wait for. Once assigned, the
        // session's exit listener exclusively owns release of this reservation.
        if (!target.session) release();
        else stopOrphanedInstaller();
        throw error;
      }
    },
    githubSignIn: (id, action) => githubSignIn.action(id, action),
    launchHostRecipe: launchRecipe,
    launchHostSetupAgent: (id, agent, prompt, validate) =>
      wiring.workspace.startHostSetupAgent(id, agent, prompt, validate),
    placeHostSetupAgent,
    copyText: (text) => clipboard.writeText(text),
    confirmHostKey: (content, signal) =>
      acceptsActions()
        ? confirmations.requestOutcome(content, signal, { activate: true })
        : Promise.resolve("cancelled"),
    confirmRemoteSessions: (content, signal) =>
      acceptsActions()
        ? confirmations.request(content, signal, { activate: true })
        : Promise.resolve(false),
    repositoryRequirements: repositoryRequirementsForProfile(
      app.getPath("userData"),
      wiring.worktrees,
    ),
    hosts: hostsForStore(
      wiring.settings,
      wiring.worktrees.listRepositories.bind(wiring.worktrees),
      app.getVersion(),
    ),
    updates: () =>
      wiring.updates.state(
        wiring.workspace
          .snapshot()
          .terminals.filter(
            (terminal) => terminal.kind === "agent" && !terminal.exited && !terminal.dormant,
          ).length,
      ),
    restartToUpdate: () => wiring.updates.restartToUpdate(),
    dismissUpdateNotice: (notice) => {
      wiring.updates.dismissNotice(notice);
    },
    readiness: () =>
      checkReadiness(
        wiring.worktrees.listRepositories().map((repo) => repo.path),
        (host) => wiring.forgeRuntime.hostStatus(host),
      ),
    gitReadiness: () => checkReadiness([], (host) => wiring.forgeRuntime.hostStatus(host)),
    themes: () => wiring.themes.snapshot(),
    forgeIds: () =>
      (wiring.config.status().forgePlugins ?? [])
        .filter((entry) => !entry.reason)
        .map((entry) => entry.id),
    store: wiring.settings,
    confirmBypass: async (agent, args, permissionScope) => {
      if (!acceptsActions()) return false;
      if (permissionScope) {
        const subject =
          permissionScope === "global"
            ? "All machines"
            : permissionScope === "local"
              ? "This computer"
              : permissionScope.slice(5);
        return confirmations.request({
          title: `Allow Full access for ${builtinAgent(agent)?.name ?? agent}?`,
          glyph: "shield",
          subject,
          arguments: args,
          detail:
            "Future launches, including children, can act as you anywhere with no sandbox or permission prompts. A worktree is not a sandbox.",
          accept: "Allow Full access",
        });
      }
      return confirmations.request({
        title: `Save bypass defaults for ${builtinAgent(agent)?.name ?? agent}?`,
        glyph: "shield",
        subject: "Future launches from Foom",
        arguments: args,
        detail:
          "A worktree is not a sandbox. With these arguments, the agent can act as you anywhere on the machine.",
        accept: "Save bypass defaults",
      });
    },
    worktreeRoot: wiring.worktrees.worktreeRoot,
    code: {
      worktrees: {
        listRepositories: () => wiring.worktrees.listRepositories(),
        addRepository: (path) => wiring.workspace.addRepository(path),
        removeRepository: (path) => wiring.workspace.removeRepository(path),
      },
      home: app.getPath("home"),
      pickFolder: async () => {
        const result = await dialog.showOpenDialog(window, {
          title: "Where do you keep your code?",
          defaultPath: app.getPath("home"),
          properties: ["openDirectory"],
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
    },
    apply: (next) => {
      wiring.updates.configure(next.checkForUpdates);
      if (next.setupComplete) setupCompleted();
      wiring.forgeRuntime.configure();
      wiring.workspace.configure(next);
      wiring.applyThemeSettings(next);
      // Resize before zooming, including windows other than the requesting one.
      applySettings(next);
      for (const entry of wiring.windowEntries())
        if (entry.window !== window) entry.applySettings(next);
      wiring.publishSettings();
    },
  });
  // A click on + or − grows the window from the pointer, so the button stays under it.
  const setupIpc = attachSetup(
    window,
    setup,
    (active) => {
      windowScale.anchorAt(active ? screen.getCursorScreenPoint() : undefined);
    },
    ipc,
    {
      url,
      board: role === "board",
      allowed: allowSetup,
      serialize: wiring.serializeSettings,
      track: wiring.trackSettingsWrite,
    },
  );
  const disposeDataViews = attachViews(
    window,
    ipc,
    createViewReader({
      settings: () => setup.state(),
      prepareHosts: () =>
        hostsForStore(
          wiring.settings,
          wiring.worktrees.listRepositories.bind(wiring.worktrees),
          app.getVersion(),
        ).prepareView(),
      hosts: () =>
        // Settings follows current inventory counts; legacy saved-only lists do not.
        hostsForStore(
          wiring.settings,
          wiring.worktrees.listRepositories.bind(wiring.worktrees),
          app.getVersion(),
        ).state(undefined, true, true),
      agents: () => wiring.workspace.scanAgents(false),
      repositories: () => wiring.worktrees.listRepositories(),
      worktrees: (repository) => wiring.workspace.worktrees(repository, true),
      sessions: () =>
        wiring.workspace
          .snapshot()
          .terminals.filter((row) =>
            role === "board"
              ? !row.recipe || wiring.views.ownsSettings(row.id, window.id)
              : wiring.views.ownsSettings(row.id, window.id),
          ),
      environment: () => wiring.environment.state(role === "settings"),
      config: () => wiring.config.status(),
      fonts: () => listTerminalFonts(),
      sounds: () => soundLibrary.list(),
      readiness: () => setup.readinessView(),
    }),
    url,
    (request) =>
      role === "settings"
        ? !["sessions", "worktrees"].includes(request.view)
        : request.view !== "environment" &&
          request.view !== "hosts" &&
          request.view !== "fonts" &&
          (request.params.machine === undefined || request.params.machine === "local") &&
          (request.view !== "readiness" || preflight()),
  );
  const environmentIpc =
    role === "settings"
      ? attachEnvironment(
          window,
          wiring.environment,
          () => {
            addTailSecrets(wiring.environment.redactions());
          },
          ipc,
          url,
          wiring.trackSettingsWrite,
          acceptsActions,
        )
      : undefined;
  const disposeGitLabTokens =
    role === "settings"
      ? attachGitLabTokens(
          ipc,
          wiring.forgeRuntime,
          (channel) =>
            !window.isDestroyed() &&
            window.webContents.mainFrame.url === url &&
            acceptsActions(channel),
          wiring.trackSettingsWrite,
        )
      : undefined;
  const runningRecipes = () =>
    settingsLaunches.size > 0 ||
    wiring.workspace
      .snapshot()
      .terminals.some((row) => wiring.views.ownsSettings(row.id, window.id) && !row.exited);
  const prepareToClose = (flushWrites = () => Promise.resolve()) => {
    // Revoke authority before yielding to a late inspection or scan result.
    setup.cancelHostTrust();
    setup.cancelCodeScan();
    confirmations.cancelOwnerActions();
    return flushWrites();
  };
  // Neither a view reservation nor a surviving BrowserWindow is required
  // to retry a failed stop. Never start a new installer from this path.
  const recoverInstaller = (target: LocalInstaller) => {
    const id = target.session;
    if (!id || target.retrying || wiring.quitting) return;
    target.retrying = true;
    const retry = () => {
      // Committed quit owns PTY shutdown. Resume only if that shutdown fails.
      if (wiring.quitting) return;
      if (wiring.quitCommitted) {
        void wiring.pendingQuit?.then(() => {
          if (!wiring.quitCommitted) retry();
        });
        return;
      }
      void wiring.terminals.removeRecipe(id).catch(() => {
        setTimeout(retry, 1000).unref();
      });
    };
    setTimeout(retry, 1000).unref();
    if (role === "board" && !window.isDestroyed()) {
      void window.loadURL(url).catch(() => {
        console.warn("Unable to restore installer board");
      });
    }
  };
  // A native close can arrive while renderer-loss cleanup is already in flight.
  let afterStop: { proceed: () => void; failed: (() => void) | undefined } | undefined;
  const stopRecipes = (proceed?: () => void, onFailure?: () => void) => {
    if (settingsStop) {
      if (proceed) afterStop ??= { proceed, failed: onFailure };
      return true;
    }
    const installer = localInstaller?.target;
    const settingsSessions = wiring.views.settingsSessions(window.id);
    if (!installer && !settingsSessions.length && !settingsLaunches.size) return false;
    if (proceed) afterStop = { proceed, failed: onFailure };
    const finishProgress = beginSettingsStopping();
    settingsStop = (async () => {
      // Forced destruction also drops the window's view reservations.
      await Promise.allSettled(settingsLaunches);
      const destroyed = window.isDestroyed();
      const ids = destroyed ? settingsSessions : wiring.views.settingsSessions(window.id);
      if (installer?.session && !ids.includes(installer.session)) ids.push(installer.session);
      if (ids.length) {
        const resume = destroyed
          ? undefined
          : await wiring.terminals.suspendViews(window.webContents, ids);
        try {
          for (const id of ids) await wiring.terminals.removeRecipe(id);
        } finally {
          resume?.();
        }
      }
    })().finally(finishProgress);
    void settingsStop.then(
      () => {
        // Let the intercepted native close unwind. A pending quit owns the outcome.
        setImmediate(() => {
          settingsStop = undefined;
          const next = afterStop;
          afterStop = undefined;
          if (!window.isDestroyed() && (role === "settings" || !wiring.quitPending))
            next?.proceed();
        });
      },
      () => {
        settingsStop = undefined;
        const next = afterStop;
        afterStop = undefined;
        next?.failed?.();
        if (installer && (installer.orphaned || window.isDestroyed() || contents.isCrashed()))
          recoverInstaller(installer);
        wiring.reportOwnerCloseFailure(window);
      },
    );
    return true;
  };
  const stopOrphanedInstaller = () => {
    const installer = localInstaller?.target;
    if (!installer || wiring.quitting || installer.retrying) return;
    installer.orphaned = true;
    stopRecipes();
  };
  // Settings handles crashes through its own close/quit sequence. Only a board
  // reloading its trusted document can recover the installer's Stop control.
  if (role === "board") contents.on("render-process-gone", stopOrphanedInstaller);
  contents.on("did-navigate", () => {
    if (role === "settings" || contents.getURL() !== url) stopOrphanedInstaller();
  });
  contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
    // ERR_ABORTED can just mean another navigation superseded this one.
    if (mainFrame && code !== -3) stopOrphanedInstaller();
  });
  window.once("closed", () => {
    stopOrphanedInstaller();
    disposeDataViews();
    setupIpc.dispose();
    environmentIpc?.dispose();
    disposeGitLabTokens?.();
  });
  return {
    setup,
    setupIpc,
    prepareToClose,
    beginSettingsStopping,
    stopRecipes,
    runningRecipes,
    get settingsStop() {
      return settingsStop;
    },
  };
}
