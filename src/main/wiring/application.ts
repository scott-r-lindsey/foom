import type { HostSuggestion, HostSuggestionResult } from "../../shared/registered-hosts.d";
import type { PendingHostSuggestion } from "./settings-window";
import { buildSettingsWindow } from "./settings-window";
import { SETTINGS_URL } from "../../shared/settings-window";
import type { SettingsSection } from "../../shared/settings-window";
import { viewChanges } from "../data/view-changes";
import { stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { autoUpdater } from "electron";
import { UpdateActivity } from "../update-activity";
import { Updates } from "../updates";
import { prepareLocalUpdate } from "../update-package";
import { getUpdateRelease } from "../update-http";
import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  net,
  protocol,
  safeStorage,
  session,
} from "electron";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { DialogContent, DialogOutcome } from "../../shared/confirmation";
import { interfaceThemeSource, resolveInterfaceTheme } from "../../shared/interface-themes";
import { builtinAgent } from "../../shared/providers/catalog";
import type { Settings } from "../../shared/setup";
import { builtinThemePackages } from "../../shared/builtin-theme-packages";
import { parseBuiltinThemePackage } from "../../shared/theme-files";
import { terminalChoiceForInterface } from "../../shared/terminal-themes";
import { invalidateLoginPath, loginPath } from "../agents/agents";
import { bypassConsentIdentity } from "../agents/default-arguments";
import { providerRevision, replaceConfigProviders } from "../agents/providers/registry";
import { configPart } from "../config/approval";
import { ConfigService } from "../config/service";
import { CONFIRMATION_LOAD_TIMEOUT_MS, TrustedDialog } from "../confirmations/trusted-dialog";
import { Approvals } from "../confirmations/approvals";
import { RemovalPresentations } from "../confirmations/removal-review";
import { ForgeRuntime } from "../control/forge-runtime";
import type { PreviewBroker } from "../control/previews";
import { addTailSecrets } from "../evaluator/terminal-tail";
import { documentWithin } from "../previews/contained-files";
import type { PreviewHost } from "../previews/host";
import type { PreviewPlacement } from "../previews/placement";
import { clearParentHooks, selectProfile, stateRoot } from "../profile";
import { EnvironmentStore, safeStorageCipher } from "../setup/environment";
import { DEFAULT_SETTINGS, SettingsStore } from "../setup/settings";
import type { Setup } from "../setup/setup";
import { LocalDrainError, type attachTerminal } from "../terminals/terminal-ipc";
import { normalizeThemeBitmap } from "../image-decoder";
import {
  ThemeBitmaps,
  ThemeLibrary,
  themeBitmapResponse,
  builtinThemePreviews,
} from "../themes/library";
import type { attachAppMenu } from "../window/app-menu";
import type { Size } from "../window/appearance";
import { updateAttention } from "../window/attention-badge";
import type { Command } from "../window/commands";
import { WindowMoves } from "../window/window-moves";
import { TerminalViews } from "../window/terminal-views";
import { WindowAudio } from "../window/window-audio";
import { WindowIpcRouter } from "../window/window-ipc";
import type { WindowPlacement } from "../window/window-placement";
import { loadPlacements, savePlacements } from "../window/window-placement";
import { loadWindowSize, saveWindowSize } from "../window/window-state";
import type { Workspace } from "../workspace/workspace";
import type { attachWorkspace } from "../workspace/workspace-ipc";
import { WorktreeService } from "../workspace/worktrees";
import type { ApplicationWiring } from "./application-wiring";
import { buildWindow } from "./window";

export let worktrees: WorktreeService;
export let previewHosts: Map<number, PreviewHost>;

const PREVIEW_SHUTDOWN_TIMEOUT_MS = 10_000;

export function runApplication() {
  clearParentHooks(process.env);
  selectProfile(app);
  const ownsProfile = app.requestSingleInstanceLock();

  let settings: SettingsStore;
  let firstSetupManualAvailable = false;
  // Seeded from this profile's persisted setup state, then claimed once across all windows.
  function claimSetupManual(): boolean {
    if (!firstSetupManualAvailable) return false;
    firstSetupManualAvailable = false;
    return true;
  }
  const forgeRuntime = new ForgeRuntime(
    () => settings.get(),
    async () => (await loginPath()).path,
  );
  forgeRuntime.onReadinessChanged = () => {
    viewChanges.publish("readiness");
  };
  let environment: EnvironmentStore;
  let themes: ThemeLibrary;
  let config: ConfigService;
  let configRoot: string;
  let disposeThemes = () => {};
  /** A validated config file changed: every window re-applies, including interface size. */
  function configApplied() {
    forgeRuntime.configure();
    const next = settings.get();
    if (initialized) workspace.configure(next);
    for (const entry of windowEntries()) entry.applySettings(next);
    publishSettings();
  }
  /** Each setup owns its scan state; persisted choices are shared. */
  function publishSettings() {
    viewChanges.publish("settings");
    queueMicrotask(() => {
      for (const entry of windowEntries()) {
        entry.updateBackground();
        void entry.setup
          .state()
          .then((state) => {
            if (!entry.window.webContents.isDestroyed() && appPage(entry.window))
              entry.window.webContents.send("setup:changed", state);
          })
          .catch((error: unknown) => {
            console.error("Unable to refresh settings:", error);
          });
      }
    });
  }
  function configStatusChanged() {
    viewChanges.publish("config");
    const status = config.status();
    for (const { window } of windowEntries())
      if (!window.webContents.isDestroyed() && appPage(window))
        window.webContents.send("config:changed", status);
  }
  function applyThemeSettings(next: Settings = settings.get()) {
    const catalog = themes.snapshot();
    nativeTheme.themeSource = interfaceThemeSource(next.interfaceTheme, catalog);
    if (initialized) applyTerminalThemeSettings(next);
  }
  function applyTerminalThemeSettings(next: Settings = settings.get()) {
    const catalog = themes.snapshot();
    terminals.setCursor({
      cursorStyle: next.terminalCursorStyle,
      cursorBlink: next.terminalCursorBlink,
    });
    terminals.setTheme(
      terminalChoiceForInterface(
        next.terminalTheme,
        next.interfaceTheme,
        nativeTheme.shouldUseDarkColors,
        catalog,
      ),
    );
  }
  function themesChanged() {
    viewChanges.publish("settings");
    applyThemeSettings();
    for (const entry of windowEntries()) {
      entry.updateBackground();
      void entry.setup
        .state()
        .then((state) => {
          if (!entry.window.webContents.isDestroyed() && appPage(entry.window))
            entry.window.webContents.send("setup:changed", state);
        })
        .catch(() => {});
    }
  }

  const APP_URL = "app://bundle/index.html";
  registerSchemes();

  const router = new WindowIpcRouter();
  const views = new TerminalViews();
  const moves = new WindowMoves();
  const audio = new WindowAudio();
  const previewPlacements = new Map<number, PreviewPlacement>();
  let agentPreviews: PreviewBroker | undefined;
  previewHosts = new Map<number, PreviewHost>();
  const removingPreviewWorktrees = new Set<string>();
  const previewRemovalShutdown = new AbortController();
  async function validatePreviewPicker(path: string): Promise<void> {
    if (removingPreviewWorktrees.has(path)) throw new Error("Worktree is being removed");
    for (const repository of worktrees.listRepositories()) {
      if ((await worktrees.listWorktrees(repository.path)).some((tree) => tree.path === path)) {
        await worktrees.launchIdentity(repository.path, path);
        if (removingPreviewWorktrees.has(path)) throw new Error("Worktree is being removed");
        return;
      }
    }
    throw new Error("Unknown preview worktree");
  }
  async function validatePreviewRoot(root: string, relativePath: string): Promise<void> {
    if (!(await stat(root)).isDirectory()) throw new Error("Preview directory unavailable");
    const document = path.join(root, relativePath);
    for (const removing of removingPreviewWorktrees)
      if (documentWithin(removing, document)) throw new Error("Worktree is being removed");
  }
  let terminals: ReturnType<typeof attachTerminal>;
  let workspace: Workspace;
  let newWindowCommand: Command | undefined;
  let initialized = false;
  let windowQueue: Promise<unknown> = Promise.resolve();
  let quitting = false;
  let quitPending = false;
  let quitCommitted = false;
  let terminalQuit: "stopped" | "drain-failed" | undefined;
  let savingWindows = Promise.resolve();
  const windows = new Map<
    number,
    {
      window: BrowserWindow;
      placement(): WindowPlacement;
      confirmations: TrustedDialog;
      workspaceIpc: ReturnType<typeof attachWorkspace>;
      setup: Setup;
      prepareToClose(): Promise<void>;
      beginSettingsStopping(): () => void;
      readonly settingsStop: Promise<void> | undefined;
      updateBackground(): void;
      applySettings(next: Settings): void;
      appMenu: ReturnType<typeof attachAppMenu>;
    }
  >();
  let settingsEntry: Awaited<ReturnType<typeof buildSettingsWindow>> | undefined;
  let openingSettings: Promise<Awaited<ReturnType<typeof buildSettingsWindow>>> | undefined;
  const windowEntries = () =>
    settingsEntry ? [...windows.values(), settingsEntry] : [...windows.values()];
  const appPage = (window: BrowserWindow) =>
    !window.webContents.isCrashed() &&
    window.webContents.mainFrame.url ===
      (window === settingsEntry?.window ? SETTINGS_URL : APP_URL);
  let quickSettingsWrite: Promise<unknown> = Promise.resolve();
  const settingsWrites = new Set<Promise<unknown>>();
  function trackSettingsWrite<T>(work: () => Promise<T>): Promise<T> {
    const pending = work().finally(() => {
      settingsWrites.delete(pending);
    });
    settingsWrites.add(pending);
    return pending;
  }
  function serializeSettings<T>(work: () => Promise<T>): Promise<T> {
    const pending = trackSettingsWrite(() => quickSettingsWrite.catch(() => undefined).then(work));
    quickSettingsWrite = pending;
    return pending;
  }
  const drainSettings = () => Promise.allSettled([...settingsWrites]);
  const canOpenSettings = () => initialized && !quitting && !quitPending && !quitCommitted;
  async function suggestHost(fields: HostSuggestion): Promise<HostSuggestionResult> {
    // Never replace an active form or steal focus from a Settings decision.
    if (settingsEntry || openingSettings) return "busy";
    return new Promise<HostSuggestionResult>((finish, reject) => {
      void openSettings(undefined, "hosts", { fields, finish }).catch(reject);
    });
  }
  async function openSettings(
    opener?: BrowserWindow,
    route?: SettingsSection,
    suggestion?: PendingHostSuggestion,
  ): Promise<void> {
    if (!canOpenSettings()) throw new Error("Unable to open Settings");
    openingSettings ??= (async () => {
      // A quit prompt can defer cleanup of a crashed Settings owner.
      await settingsEntry?.closeCrashedWindow();
      if (!canOpenSettings()) throw new Error("Unable to open Settings");
      if (settingsEntry) return settingsEntry;
      const entry = await buildSettingsWindow(wiring, opener, route ?? "general", suggestion);
      if (!entry.window.isDestroyed()) {
        settingsEntry = entry;
        entry.window.once("closed", () => {
          if (settingsEntry === entry) settingsEntry = undefined;
        });
      }
      return entry;
    })().finally(() => {
      // Share owner lookup and creation only. Showing the owner can wait on
      // a decision after that owner has closed.
      openingSettings = undefined;
    });
    const entry = await openingSettings;
    await entry.open(opener, route);
  }
  const publishViews = () => {
    const snapshot = views.snapshot();
    for (const { window } of windows.values())
      if (!window.webContents.isDestroyed() && !window.webContents.isCrashed())
        window.webContents.send(
          "windows:changed",
          snapshot.map((view) => ({
            ...view,
            window: view.window === window.id ? 0 : view.window,
          })),
        );
  };
  const saveWindows = () => {
    const placements = [...windows.values()].map((entry) => entry.placement());
    savingWindows = savingWindows
      .catch(() => undefined)
      .then(() => savePlacements(app.getPath("userData"), placements));
    return savingWindows;
  };
  /** Shows a session in the window that owns its view, or the focused board. */
  const revealSession = (id: string) => {
    if (workspace.isSettingsTerminal(id)) return;
    const entry =
      [...windows.values()].find(({ window }) => window.isFocused()) ??
      windows.values().next().value;
    void (async () => {
      const owner = views.owner(id);
      const target =
        (owner === undefined ? undefined : windows.get(owner)?.window) ?? entry?.window;
      if (!target) {
        await createWindow(undefined, undefined, id);
        return;
      }
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      target.webContents.send("app-menu:session", id);
    })().catch((error: unknown) => {
      console.error("Unable to reveal session:", error);
    });
  };
  const attention = () => {
    const entry =
      [...windows.values()].find(({ window }) => window.isFocused()) ??
      windows.values().next().value;
    if (!newWindowCommand) return;
    const targets = process.platform === "win32" ? [...windows.values()] : [entry];
    const snapshot = workspace.snapshot();
    const board = { ...snapshot, terminals: snapshot.terminals.filter((row) => !row.recipe) };
    if (updates.state(0).status === "downloaded") publishSettings();
    for (const current of targets)
      updateAttention(current?.window, board, newWindowCommand, revealSession);
  };
  /** Keep an actor's pending removals on one board even while its dialog owns focus. */
  const removalPresentations = new RemovalPresentations();
  let approvalDialog: TrustedDialog | undefined;
  const approvalTheme = () =>
    resolveInterfaceTheme(
      settings.get().interfaceTheme,
      nativeTheme.shouldUseDarkColors,
      themes.snapshot(),
    );
  const approvals = new Approvals(async (content, signal, source) => {
    const entry =
      [...windows.values()].find(({ window }) => window.isFocused()) ??
      (source?.windowId === undefined ? undefined : windows.get(source.windowId)) ??
      windows.values().next().value;
    if (!entry) return false;
    if (!approvalDialog || approvalDialog.isDisposed)
      approvalDialog = new TrustedDialog(
        entry.window,
        session.fromPartition("confirmation"),
        approvalTheme,
      );
    else approvalDialog.setApprovalParent(entry.window);
    return approvalDialog.request(content, signal);
  }, approvalTheme);
  /** All boards share one main-owned queue, regardless of the requesting window. */
  async function requestApprovalOutcome(content: DialogContent, signal?: AbortSignal) {
    const cancelled = () => signal?.aborted || quitting || quitPending;
    if (cancelled()) return "cancelled" as const;
    if (!windows.size) await createWindow();
    if (cancelled()) return "cancelled" as const;
    let origin = content.approval;
    if (!origin && content.removal) {
      let actor: unknown;
      try {
        const value: unknown = JSON.parse(content.removal.group);
        if (Array.isArray(value)) actor = value[0];
      } catch {
        /* Background cleanup has no agent principal. */
      }
      const terminal = workspace.snapshot().terminals.find((row) => row.id === actor);
      const windowId = terminal && views.owner(terminal.id);
      origin = {
        kind: "Worktree removal",
        origin: terminal
          ? `${builtinAgent(terminal.agent)?.name ?? terminal.agent} · Tile/session ${terminal.id} · ${terminal.repository}`
          : "Background cleanup",
        ...(windowId === undefined ? {} : { windowId }),
      };
    }
    if (!origin)
      origin = content.pairing
        ? {
            kind: "Credentials",
            origin: `Foom CLI · no tile · ${content.facts?.find((fact) => fact.label === "Repository")?.value ?? content.subject ?? "repository metadata"}`,
          }
        : content.pluginFeed
          ? { kind: "Plugin trust", origin: "Foom · agent setup · global settings · no tile" }
          : {
              kind: "Background",
              origin: `Foom · background · no tile · ${content.subject ?? "application"}`,
            };
    return approvals.requestOutcome({ ...content, approval: origin }, signal);
  }
  async function requestTrusted(content: DialogContent, signal: AbortSignal): Promise<boolean> {
    if (content.userAction) {
      const cancelled = () => signal.aborted || quitting || quitPending;
      if (cancelled()) return false;
      if (!windows.size) await createWindow();
      const entry =
        [...windows.values()].find(({ window }) => window.isFocused()) ??
        windows.values().next().value;
      return !cancelled() && entry ? entry.confirmations.request(content, signal) : false;
    }
    return (await requestApprovalOutcome(content, signal)) === "accepted";
  }
  function requestPairing(
    repository: string,
    code: string,
    signal: AbortSignal,
    expiresAt: number,
  ): Promise<boolean> {
    return requestTrusted(
      {
        title: "Pair this CLI with Foom?",
        accept: "Grant read-only access for 10 minutes",
        glyph: "link",
        pairing: { code, expiresAt },
        facts: [
          { label: "Repository", value: repository, mono: true },
          { label: "Grants", value: "Read-only session metadata for 10 minutes" },
          { label: "Never", value: "Terminal output, or changes to sessions" },
        ],
      },
      signal,
    );
  }
  function createWindow(
    savedSize?: Size,
    saved?: WindowPlacement,
    initialSession?: string,
  ): Promise<BrowserWindow> {
    const next = windowQueue
      .catch(() => undefined)
      .then(() => buildWindow(wiring, savedSize, saved, initialSession));
    windowQueue = next;
    return next;
  }

  const packageInfo: unknown = JSON.parse(
    readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"),
  );
  const activity = new UpdateActivity(app.getPath("userData"));
  const updates = new Updates({
    activityFlags: () => activity.flags(),
    nightlyDate:
      typeof packageInfo === "object" && packageInfo !== null && "foomNightlyDate" in packageInfo
        ? packageInfo.foomNightlyDate
        : undefined,
    packaged: app.isPackaged,
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    updater: autoUpdater,
    getRelease: (url, signal) => getUpdateRelease(app.getVersion(), process.platform, url, signal),
    prepareUpdate: (update, signal) => prepareLocalUpdate(app.getPath("userData"), update, signal),
    quit: () => {
      app.quit();
    },
    exit: () => {
      app.exit(0);
    },
    changed: publishSettings,
    requestQuit,
  });
  let quitRequest: Promise<void> | undefined;
  let quitConfirmation: Promise<DialogOutcome> | undefined;
  let quitError: AbortController | undefined;
  function requestQuit(owner?: BrowserWindow): Promise<void> {
    quitError?.abort();
    quitRequest ??= performQuit(owner).then((failure) => {
      quitRequest = undefined;
      if (failure)
        void reportCloseError(
          quitOwner(failure.owner)?.window ?? settingsEntry?.window,
          "Unable to quit Foom",
          failure.detail,
        );
    });
    return quitRequest;
  }
  function quitOwner(owner?: BrowserWindow) {
    const entries = windowEntries().filter(({ window }) => !window.isDestroyed());
    const focused = BrowserWindow.getFocusedWindow();
    return (
      entries.find(({ window }) => window === owner) ??
      entries.find(({ window }) => window === focused || focused?.getParentWindow() === window) ??
      entries[0]
    );
  }
  async function reportCloseError(
    window: BrowserWindow | undefined,
    title: string,
    detail: string,
  ): Promise<void> {
    if (!window || window.isDestroyed()) {
      console.error(`${title}. ${detail}`);
      return;
    }
    // A parented message box avoids the nested modal loop on macOS. A new
    // quit request dismisses the error before asking for consent again.
    quitError?.abort();
    const controller = new AbortController();
    quitError = controller;
    try {
      if (window.isMinimized()) window.restore();
      if (!window.isVisible()) window.show();
      await dialog.showMessageBox(window, {
        type: "error",
        message: title,
        detail,
        signal: controller.signal,
      });
    } catch (error) {
      console.error(title, error);
    } finally {
      if (quitError === controller) quitError = undefined;
    }
  }
  async function createQuitOwner() {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, CONFIRMATION_LOAD_TIMEOUT_MS);
    try {
      // A windowless attempt creates its own board without joining a previous
      // load in the window queue.
      const window = await buildWindow(wiring, undefined, undefined, undefined, controller.signal);
      return windows.get(window.id);
    } finally {
      clearTimeout(timer);
    }
  }
  function reportOwnerCloseFailure(window: BrowserWindow): void {
    const report = () => {
      if (!window.isDestroyed())
        void reportCloseError(
          window,
          "Unable to close window",
          "Could not stop a Settings repair. Please try again.",
        );
    };
    if (!quitPending) {
      report();
      return;
    }
    const request = quitRequest;
    // A confirmed shutdown owns the terminals. A cancelled prompt returns them to the owner.
    void quitConfirmation?.then(
      async (outcome) => {
        await request;
        if ((outcome === "declined" || outcome === "cancelled") && !quitRequest) report();
      },
      () => {},
    );
  }
  async function performQuit(owner: BrowserWindow | undefined) {
    const unavailable = "The quit confirmation could not be shown. Please try again.";
    let detail = unavailable;
    let launchBlocked = false;
    let restoresPaused = false;
    try {
      if (!initialized) {
        disposeThemes();
        quitting = true;
        app.quit();
        return;
      }
      quitPending = true;
      if (!terminalQuit) {
        const count = terminals.runningCount;
        if (count > 0 || workspace.hasPendingRestores) {
          const entry = quitOwner(owner) ?? (await createQuitOwner());
          if (!entry) return { owner, detail };
          owner = entry.window;
          const snapshot = workspace.snapshot();
          quitConfirmation = entry.confirmations.requestOutcome(
            {
              title: count
                ? `Quit with ${String(count)} ${count === 1 ? "terminal" : "terminals"} running?`
                : "Quit while terminals are starting?",
              accept: "Stop all and quit",
              glyph: "power",
              subject: "Each one is stopped",
              sessions: terminals.runningSessions().map((session) => {
                const entry = snapshot.terminals.find((item) => item.id === session.id);
                return {
                  id: session.id,
                  name: builtinAgent(entry?.agent)?.name ?? path.basename(session.command),
                  location: entry?.config
                    ? "Foom config"
                    : entry
                      ? `${path.basename(entry.repository)} › ${entry.branch ?? entry.worktree}`
                      : session.cwd,
                  state: entry?.state?.state ?? "quiet_ok",
                };
              }),
            },
            undefined,
            // A person asked Foom to quit, possibly from the Dock while another app is frontmost.
            { activate: true },
          );
          const outcome = await quitConfirmation;
          if (outcome === "owner-reloaded") {
            return {
              owner,
              detail: "Quit was cancelled because the window reloaded. Please try again.",
            };
          }
          if (outcome === "unavailable") return { owner, detail };
          if (outcome !== "accepted") return;
        } else {
          // The host counts admitted creates before yielding. Refuse later
          // admissions before an idle quit does any asynchronous close work.
          terminals.setLaunchBlocked(true);
          launchBlocked = true;
          restoresPaused = true;
          workspace.pauseRestoresForQuit();
        }
        detail = "Could not stop all terminals. Please try again.";
        quitCommitted = true;
        // Every owner cancels pending operations before any close work can yield.
        await Promise.all(windowEntries().map((current) => current.prepareToClose()));
        await drainSettings();
        // A windowless quit still drains the placement write from the last close.
        const placementsSaved = windows.size ? saveWindows() : savingWindows.catch(saveWindows);
        await placementsSaved.catch((error: unknown) => {
          console.error("Unable to save windows:", error);
        });
        await settingsEntry?.saveGeometry().catch(() => {
          console.warn("Unable to save Settings window position");
        });
        restoresPaused = true;
        await workspace.prepareQuit();
        const owners = windowEntries();
        const settingsStops = owners.flatMap(({ settingsStop }) =>
          settingsStop ? [settingsStop] : [],
        );
        const finishProgress =
          settingsStops.length || terminals.hasRunningSettingsRecipe
            ? owners.map((board) => board.beginSettingsStopping())
            : [];
        try {
          // A native close may already be stopping and disposing its own recipes.
          await Promise.allSettled(settingsStops);
          await terminals.shutdown();
          terminalQuit = "stopped";
        } catch (error) {
          // Only the persistent host drains last, after the other owners stop.
          if (!(error instanceof LocalDrainError)) throw error;
          terminals.setLaunchBlocked(true);
          launchBlocked = true;
          detail =
            "Hosted shells may still be running. Unlock the keychain or use a compatible version of Foom, then try again.";
          const entry = quitOwner(owner) ?? (await createQuitOwner());
          if (!entry) throw error;
          owner = entry.window;
          quitConfirmation = entry.confirmations.requestOutcome(
            {
              title: "Couldn’t stop hosted shells",
              subject: "Persistent local host",
              detail: "If you quit now, hosted shells will keep running.",
              glyph: "power",
              accept: "Quit anyway",
            },
            undefined,
            { activate: true },
          );
          const outcome = await quitConfirmation;
          if (outcome === "declined" || outcome === "cancelled") return;
          if (outcome !== "accepted") throw error;
          terminalQuit = "drain-failed";
        } finally {
          for (const finish of finishProgress) finish();
        }
        restoresPaused = false;
        terminals.setLaunchBlocked(true);
      }
      const retry =
        terminalQuit === "drain-failed"
          ? "Hosted shells may still be running. New terminals cannot start. Please try quitting again."
          : "Terminals have stopped and new terminals cannot start. Please try quitting again.";
      detail = `Could not finish shutting down previews. ${retry}`;
      await shutdownPreviewsForQuit();
      detail = `Could not finish shutdown. ${retry}`;
      // Agents have stopped. Revoke every hook credential and stop listening.
      await forgeRuntime.close();
      await workspace.dispose();
      await terminals.dispose();
      const board = windows.values().next().value?.window;
      try {
        if (board) await saveWindowSize(app.getPath("userData"), board.getNormalBounds());
      } catch (error) {
        console.error("Unable to save the window size:", error);
      }
      approvalDialog?.dispose();
      for (const current of windowEntries()) current.confirmations.dispose();
      await config.dispose();
      disposeThemes();
      // A resolved shutdown can resume inside a native close callback's microtask
      // checkpoint. Let that cancelled close unwind before closing windows, including
      // the explicit update restart. Keep requestQuit pending until this decision.
      await new Promise<void>((resolve) => setImmediate(resolve));
      quitting = true;
      const restarting = updates.quitting();
      updates.dispose();
      if (!restarting) {
        // All main-owned shutdown work has completed. Persist the board's
        // DOM storage before releasing windows without a renderer unload.
        session.defaultSession.flushStorageData();
        for (const { window: board } of windowEntries()) board.destroy();
        app.quit();
      }
    } catch (error) {
      quitting = false;
      console.error("Unable to quit the application:", error);
      return { owner, detail };
    } finally {
      quitConfirmation = undefined;
      quitPending = false;
      quitCommitted = !!terminalQuit;
      if (launchBlocked && !terminalQuit) terminals.setLaunchBlocked(false);
      if (restoresPaused) workspace.cancelQuit();
    }
  }

  async function shutdownPreviewsForQuit(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.error("Preview shutdown timed out during quit. Some previews may not be restored.");
        resolve();
      }, PREVIEW_SHUTDOWN_TIMEOUT_MS);
    });
    try {
      const saves = Promise.all(
        Array.from(previewHosts, async ([id, host]) => {
          await host.dispose(true);
          previewHosts.delete(id);
        }),
      );
      await Promise.race([saves, deadline]);
      // A cleanup can still be waiting for the same registry queue or for a
      // native view already detached from a host. Let it unwind before disposal.
      previewRemovalShutdown.abort();
    } finally {
      clearTimeout(timer);
    }
  }

  // Mutable bindings stay live across feature callbacks and later window launches.
  const wiring = {
    localCipher: () => safeStorageCipher(safeStorage),
    APP_URL,
    updates,
    get agentPreviews() {
      return agentPreviews;
    },
    set agentPreviews(value: typeof agentPreviews) {
      agentPreviews = value;
    },
    applyThemeSettings,
    applyTerminalThemeSettings,
    attention,
    audio,
    get config() {
      return config;
    },
    set config(value: typeof config) {
      config = value;
    },
    claimSetupManual,
    configApplied,
    get configRoot() {
      return configRoot;
    },
    set configRoot(value: typeof configRoot) {
      configRoot = value;
    },
    configStatusChanged,
    createWindow,
    openSettings,
    suggestHost,
    windowEntries,
    serializeSettings,
    drainSettings,
    trackSettingsWrite,
    get settingsEntry() {
      return settingsEntry;
    },
    set disposeThemes(value: typeof disposeThemes) {
      disposeThemes = value;
    },
    get environment() {
      return environment;
    },
    set environment(value: typeof environment) {
      environment = value;
    },
    forgeRuntime,
    get initialized() {
      return initialized;
    },
    set initialized(value: typeof initialized) {
      initialized = value;
    },
    set newWindowCommand(value: typeof newWindowCommand) {
      newWindowCommand = value;
    },
    previewHosts,
    previewPlacements,
    previewRemovalSignal: previewRemovalShutdown.signal,
    publishSettings,
    publishViews,
    get quitPending() {
      return quitPending;
    },
    get pendingQuit() {
      return quitRequest;
    },
    get quitCommitted() {
      return quitCommitted;
    },
    get quitting() {
      return quitting;
    },
    approvals,
    openApprovals: (window: BrowserWindow) => {
      if (approvals.feed.current().length) approvalDialog?.openApprovals(window);
    },
    refreshApprovals: () => approvalDialog?.refresh(),
    reportOwnerCloseFailure,
    requestApprovalOutcome,
    removingPreviewWorktrees,
    removalPresentations,
    requestPairing,
    requestQuit,
    requestTrusted,
    revealSession,
    router,
    saveWindows,
    get settings() {
      return settings;
    },
    set settings(value: typeof settings) {
      settings = value;
      firstSetupManualAvailable = !value.get().setupComplete;
    },
    get terminals() {
      return terminals;
    },
    set terminals(value: typeof terminals) {
      terminals = value;
    },
    get themes() {
      return themes;
    },
    set themes(value: typeof themes) {
      themes = value;
    },
    themesChanged,
    validatePreviewPicker,
    validatePreviewRoot,
    views,
    moves,
    windows,
    get workspace() {
      return workspace;
    },
    set workspace(value: typeof workspace) {
      workspace = value;
    },
    get worktrees() {
      return worktrees;
    },
    set worktrees(value: typeof worktrees) {
      worktrees = value;
    },
  };

  if (!ownsProfile) {
    // Do not initialize persistence, sessions, IPC, or shutdown writers in the loser.
    app.quit();
  } else {
    const unsubscribePath = viewChanges.subscribe((views) => {
      if (views.has("settings") || views.has("environment")) invalidateLoginPath();
    });
    app.once("will-quit", unsubscribePath);
    app.on("before-quit", (event) => {
      if (!quitting) {
        event.preventDefault();
        void requestQuit();
      }
    });
    app.on("activate", () => {
      if (!windows.size)
        void createWindow().catch((error: unknown) => {
          console.error("Unable to open window:", error);
        });
    });
    app.on("second-instance", () => {
      const window = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === APP_URL,
      );
      if (!window) return; // Startup will show the first window once it has loaded.
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    });
    app
      .whenReady()
      .then(async () => {
        await startApplication(wiring);
      })
      .catch((error: unknown) => {
        console.error("Unable to start the application:", error);
        app.quit();
      });

    app.on("window-all-closed", () => {
      if (!quitting && process.platform !== "darwin") app.quit();
    });
  }

  return wiring;
}

async function startApplication(wiring: ApplicationWiring): Promise<void> {
  const root = stateRoot(app);
  wiring.configRoot = path.join(root, "config");
  wiring.worktrees = await WorktreeService.open(
    app.getPath("userData"),
    path.join(root, "worktrees"),
    [wiring.configRoot],
    wiring.forgeRuntime.provider,
  );
  wiring.settings = await SettingsStore.open(app.getPath("userData"), (hosts) =>
    wiring.forgeRuntime.retireGitLabTokens(hosts),
  );
  await wiring.forgeRuntime.openGitLabTokens(
    app.getPath("userData"),
    safeStorageCipher(safeStorage),
  );
  await wiring.updates.recordLaunch(app.getPath("userData"));
  const placements = await loadPlacements(app.getPath("userData"));
  const legacy = wiring.settings.legacyConfig();
  const migratedScale = legacy?.interfaceScale ?? placements[0]?.scale;
  wiring.environment = await EnvironmentStore.open(
    app.getPath("userData"),
    safeStorageCipher(safeStorage),
  );
  addTailSecrets(wiring.environment.redactions());
  const bitmaps = new ThemeBitmaps(path.join(wiring.configRoot, "themes"), normalizeThemeBitmap);
  const bundledBitmaps = new ThemeBitmaps(
    path.join(app.getAppPath() + (app.isPackaged ? ".unpacked" : ""), "build", "theme-art"),
    normalizeThemeBitmap,
  );
  const builtinThemes = new Map(
    Object.entries(builtinThemePackages).map(([id, { theme, images }]) => [
      id,
      parseBuiltinThemePackage({ ...theme, images }),
    ]),
  );
  wiring.config = new ConfigService({
    builtinThemes,
    root: wiring.configRoot,
    defaults: configPart(DEFAULT_SETTINGS),
    apply: (values) => {
      wiring.settings.setConfig(values);
      wiring.applyThemeSettings();
      wiring.configApplied();
    },
    baseline: {
      get: () => wiring.settings.configDigest(),
      copy: () => wiring.settings.configText(),
      set: (digest, text, theme) => wiring.settings.setConfigBaseline(digest, text, theme),
    },
    themeBaseline: {
      get: (file) => wiring.settings.themeDigest(file),
      set: (file, value) => wiring.settings.setThemeDigest(file, value),
    },
    applyForges: (plugins) => {
      wiring.forgeRuntime.replace(plugins);
    },
    applyPlugins: (providers) => {
      const before = providerRevision();
      replaceConfigProviders(providers);
      if (before !== providerRevision() && wiring.initialized)
        void wiring.workspace
          .scanAgents(true)
          .then(() => {
            wiring.workspace.refresh();
            wiring.publishSettings();
          })
          .catch(() => {
            console.error("Unable to refresh agent plugins");
          });
    },
    confirmArguments: (content) =>
      wiring.requestTrusted({ ...content, userAction: true }, new AbortController().signal),
    acknowledgeBypass: async (agents) => {
      const acknowledged = { ...wiring.settings.get().agentBypassAcknowledged };
      const identities = { ...wiring.settings.get().agentBypassIdentities };
      for (const agent of agents) {
        const identity = bypassConsentIdentity(agent);
        if (!identity) throw new Error("Agent provider changed. Review the arguments again.");
        acknowledged[agent] = true;
        identities[agent] = identity;
      }
      await wiring.settings.update({
        agentBypassAcknowledged: acknowledged,
        agentBypassIdentities: identities,
      });
    },
    onStatus: wiring.configStatusChanged,
    onThemeFilesChanged: () => {
      wiring.themes.filesChanged();
    },
    onActiveThemeChanged: wiring.themesChanged,
    loadThemeBitmaps: (folder, parsed, previous, signal) =>
      bitmaps.load(folder, parsed, previous, signal),
    loadBuiltinThemeBitmaps: (folder, parsed, previous, signal) =>
      bundledBitmaps.loadBuiltin(folder, parsed, previous, signal).catch((error: unknown) => {
        if (!signal.aborted) console.error("Bundled theme artwork refused", folder, error);
        throw error;
      }),
    verifyArtworkWarnings: (folder, sources) => bitmaps.verifyWarnings(folder, sources),
    onArtworkWarningsChanged: () => {
      void wiring.themes.reload();
    },
    deferThemeDecoding: true,
    onThemeDecision: () => {
      void wiring.themes.reload();
    },
  });
  wiring.themes = new ThemeLibrary(
    wiring.configRoot,
    wiring.themesChanged,
    (file, text, theme) => wiring.config.reviewTheme(file, text, theme),
    () => wiring.config.activePalette(),
    { watchFiles: false, builtinBitmaps: () => wiring.config.activeBuiltinBitmaps() },
  );
  wiring.disposeThemes = () => {
    wiring.themes.dispose();
    bitmaps.dispose();
    bundledBitmaps.dispose();
  };
  try {
    // Include the old window scale only in no-clobber initial creation. Never
    // follow initialization with a Settings save: another profile may replace
    // the file while the approved baseline is being persisted.
    const values = await wiring.config.initialize(
      migratedScale === undefined ? legacy : { ...legacy, interfaceScale: migratedScale },
    );
    await wiring.settings.attachConfig(
      (...args) => wiring.config.write(...args),
      values,
      wiring.settings.configDigest(),
    );
  } catch (error) {
    // Settings stay in the profile until the folder is usable.
    console.error("Foom config is unavailable:", error);
  }
  await wiring.themes.initialize();
  wiring.applyThemeSettings();
  const previews = builtinThemePreviews(path.join(__dirname, "../theme-previews.json"));
  attachAssetSecurity((id) => previews.get(id) ?? wiring.config.activeThemeImage(id));
  if (placements.length)
    for (const placement of placements) await wiring.createWindow(undefined, placement);
  else await wiring.createWindow(await loadWindowSize(app.getPath("userData")));
  if (wiring.config.ready)
    void wiring.config.startThemeDecoding().catch(() => {
      console.error("Unable to refresh theme bitmaps");
    });
  wiring.workspace.configure(wiring.settings.get());
  void wiring.workspace
    .restartSaved()
    .then(() => wiring.worktrees.reconcileRemovals(() => wiring.quitPending || wiring.quitting))
    .then(() => {
      if (!wiring.quitPending && !wiring.quitting) wiring.workspace.refresh();
    })
    .catch(() => {
      console.error("Unable to reconcile saved worktree removals");
    });
  wiring.updates.configure(wiring.settings.get().checkForUpdates);
}

const rendererDirectory = path.join(__dirname, "../../renderer");
const assets = new Map([
  ["/index.html", "index.html"],
  ["/settings.html", "settings.html"],
  ["/confirmation.html", "confirmation.html"],
  ["/confirmation.js", "confirmation.js"],
  ["/confirmation.css", "confirmation.css"],
  ["/styles.css", "styles.css"],
  ["/tokens.css", "tokens.css"],
  ["/fonts/archivo-black.ttf", "fonts/archivo-black.ttf"],
  ["/fonts/courier-prime.ttf", "fonts/courier-prime.ttf"],
  ["/fonts/geist.ttf", "fonts/geist.ttf"],
  ["/fonts/geist-mono.ttf", "fonts/geist-mono.ttf"],
  ["/fonts/crimson-pro.woff2", "fonts/crimson-pro.woff2"],
  ["/fonts/oswald.woff2", "fonts/oswald.woff2"],
  ["/fonts/chivo-mono.woff2", "fonts/chivo-mono.woff2"],
  ["/fonts/HackNerdFontMono-Regular.woff2", "fonts/HackNerdFontMono-Regular.woff2"],
  ["/fonts/HackNerdFontMono-Bold.woff2", "fonts/HackNerdFontMono-Bold.woff2"],
  ["/art/singularity.png", "art/singularity.png"],
  ["/art/emission.png", "art/emission.png"],
  ["/art/lens.png", "art/lens.png"],
  ["/renderer.js", "renderer.js"],
  ["/renderer.css", "renderer.css"],
]);

function registerSchemes() {
  protocol.registerSchemesAsPrivileged([
    { scheme: "foom-theme", privileges: { standard: true, secure: true } },
    { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: "foom-preview", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

function attachAssetSecurity(themeImage: (id: string) => Uint8Array | undefined) {
  // Serve only known local assets; arbitrary filesystem access is never exposed.
  const assetHandler = (request: Request) => {
    const url = new URL(request.url);
    const confirmationAsset = [
      "/confirmation.html",
      "/confirmation.js",
      "/confirmation.css",
    ].includes(url.pathname);
    const allowed =
      url.host === "bundle"
        ? !confirmationAsset
        : url.host === "confirmation" &&
          (confirmationAsset ||
            url.pathname === "/tokens.css" ||
            url.pathname.startsWith("/fonts/"));
    const asset = allowed && assets.get(url.pathname);
    if (request.method !== "GET" || !asset) {
      return new Response("Not found", { status: 404 });
    }
    return net.fetch(pathToFileURL(path.join(rendererDirectory, asset)).href);
  };
  protocol.handle("app", assetHandler);
  protocol.handle("foom-theme", (request) => themeBitmapResponse(request, themeImage));
  const confirmationSession = session.fromPartition("confirmation");
  confirmationSession.protocol.handle("app", assetHandler);
  confirmationSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  confirmationSession.setPermissionCheckHandler(() => false);

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}
