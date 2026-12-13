import type { HostSuggestion, HostSuggestionResult } from "../../shared/registered-hosts.d";
import { app, BrowserWindow, nativeTheme, screen, session } from "electron";
import type { BrowserWindowConstructorOptions } from "electron";
import { join } from "node:path";
import { SETTINGS_URL, settingsSection } from "../../shared/settings-window";
import type { SettingsSection } from "../../shared/settings-window";
import type { Settings } from "../../shared/setup";
import { resolveInterfaceTheme } from "../../shared/interface-themes";
import { TrustedDialog } from "../confirmations/trusted-dialog";
import { attachConfig } from "../config/ipc";
import { attachSounds } from "../sounds/ipc";
import { SoundLibrary } from "../sounds/library";
import { attachThemes } from "../themes/ipc";
import { attachAgentSettings } from "../workspace/workspace-ipc";
import { scaledSize } from "../window/appearance";
import type { Size } from "../window/appearance";
import { loadPlacements, placeWindow, savePlacements } from "../window/window-placement";
import { attachWindowScale } from "../window/window-scale";
import { showWindowlessMenu } from "../window/app-menu";
import { windowIcon } from "../window/app-icon";
import { attachWindowSetup } from "./window-setup";
import { openBoardFromMenu } from "./window";
import type { ApplicationWiring } from "./application-wiring";

const geometryFile = "settings-window.json";
const minimum = { width: 540, height: 420 };
const presentationDeadlineMs = 30_000;

async function geometry(
  profile: string,
  scale: number,
  opener: BrowserWindow | undefined,
): Promise<
  BrowserWindowConstructorOptions & {
    maximized: boolean;
    savedScale: number;
    baseContentSize: Size | undefined;
  }
> {
  const preferred =
    opener && !opener.isDestroyed()
      ? screen.getDisplayMatching(opener.getBounds())
      : screen.getPrimaryDisplay();
  const saved = (await loadPlacements(profile, geometryFile))[0];
  const placed = saved && placeWindow(saved, screen.getAllDisplays(), preferred);
  const area = placed ? screen.getDisplayMatching(placed.bounds).workArea : preferred.workArea;
  const savedScale = placed?.scale ?? scale;
  const floor = scaledSize(minimum, savedScale, area);
  const size = scaledSize({ width: 760, height: 710 }, scale, area);
  const width = Math.max(floor.width, placed?.bounds.width ?? size.width);
  const height = Math.max(floor.height, placed?.bounds.height ?? size.height);
  return {
    maximized: placed?.maximized ?? false,
    savedScale,
    baseContentSize: placed?.baseContentSize,
    width,
    height,
    minWidth: floor.width,
    minHeight: floor.height,
    x: placed
      ? Math.min(placed.bounds.x, area.x + area.width - width)
      : area.x + Math.round((area.width - width) / 2),
    y: placed
      ? Math.min(placed.bounds.y, area.y + area.height - height)
      : area.y + Math.round((area.height - height) / 2),
  };
}

export interface PendingHostSuggestion {
  fields: HostSuggestion;
  finish: (result: HostSuggestionResult) => void;
}

export async function buildSettingsWindow(
  wiring: ApplicationWiring,
  opener: BrowserWindow | undefined,
  initial: SettingsSection,
  suggestion?: PendingHostSuggestion,
) {
  const profile = app.getPath("userData");
  const scale = wiring.settings.get().interfaceScale;
  const { maximized, savedScale, baseContentSize, ...options } = await geometry(
    profile,
    scale,
    opener,
  );
  if (wiring.quitting || wiring.quitPending) throw new Error("Foom is quitting");
  const palette = () =>
    resolveInterfaceTheme(
      wiring.settings.get().interfaceTheme,
      nativeTheme.shouldUseDarkColors,
      wiring.themes.snapshot(),
    );
  const window = new BrowserWindow({
    ...options,
    title: "Foom Settings",
    backgroundColor: palette().colors.bg,
    show: false,
    acceptFirstMouse: true,
    autoHideMenuBar: true,
    ...windowIcon(process.platform, join(__dirname, "../..")),
    webPreferences: {
      backgroundThrottling: false,
      zoomFactor: scale / 100,
      preload: join(__dirname, "../../preload/settings.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
      webviewTag: false,
    },
  });
  const contents = window.webContents;
  let transition: Promise<void> | undefined;
  let leaveWrites: Promise<void> | undefined;
  let rendererLost = false;
  const rendererAvailable = () => !rendererLost;
  let editsRendererReady = false;
  let editsFlushSequence = 0;
  let editsFlush: { token: number; promise: Promise<void>; finish(): void } | undefined;
  const acceptsActions = (channel?: string) => {
    // These editors may already have a follow-up write queued in the renderer.
    if (
      channel === "setup:edit-sound" ||
      channel === "environment:save" ||
      channel === "environment:remove"
    )
      return (
        editsFlush !== undefined || (!leaveWrites && !wiring.quitCommitted && !wiring.quitting)
      );
    return !leaveWrites && !wiring.quitPending && !wiring.quitting;
  };
  const flushEdits = () => {
    if (editsFlush) return editsFlush.promise;
    if (!editsRendererReady || rendererLost || contents.isDestroyed()) return Promise.resolve();
    const token = ++editsFlushSequence;
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const finish = () => {
      clearTimeout(timer);
      editsFlush = undefined;
      resolve();
    };
    // A hung renderer must not prevent native close, reload or quit.
    const timer = setTimeout(finish, 3000);
    editsFlush = { token, promise, finish };
    contents.send("settings:flush-edits", token);
    return promise;
  };
  const ipc = wiring.router.forWindow(contents, SETTINGS_URL);
  // Settings frequently opens just to edit a preference. Load its trusted page
  // on the first request that needs it.
  const confirmations = new TrustedDialog(
    window,
    session.fromPartition("confirmation"),
    palette,
    process.platform,
    undefined,
    false,
  );
  const updateBackground = () => {
    window.setBackgroundColor(palette().colors.bg);
    confirmations.refresh();
  };
  nativeTheme.on("updated", updateBackground);
  const windowScale = attachWindowScale(
    window,
    (bounds) => screen.getDisplayMatching(bounds).workArea,
    savedScale,
    minimum,
    baseContentSize,
  );
  windowScale.apply(scale, baseContentSize !== undefined);
  let shown = false;
  let appliedScale = scale;
  const applySettings = (next: Settings) => {
    updateBackground();
    if (next.interfaceScale === appliedScale) return;
    appliedScale = next.interfaceScale;
    windowScale.apply(appliedScale);
    contents.setZoomFactor(appliedScale / 100);
  };
  const sounds = new SoundLibrary(
    join(__dirname, "../../sounds"),
    join(wiring.configRoot, "sounds"),
  );
  const disposeSounds = attachSounds(
    window,
    sounds,
    join(__dirname, "../../sounds/NOTICES.txt"),
    ipc,
    SETTINGS_URL,
  );
  const disposeThemes = attachThemes(window, wiring.themes, ipc, SETTINGS_URL);
  let configDocument = new AbortController();
  const disposeConfig = attachConfig(window, wiring.config, ipc, undefined, SETTINGS_URL, {
    acceptsDecision: acceptsActions,
    write: wiring.trackSettingsWrite,
    argumentConfirmation: () => {
      // Capture the initiating document before the decision enters the config queue.
      const { signal } = configDocument;
      return (content) =>
        !signal.aborted && acceptsActions()
          ? confirmations.request(content, signal, { activate: true })
          : Promise.resolve(false);
    },
  });
  const disposeAgents = attachAgentSettings(
    window,
    wiring.workspace,
    (content) => (acceptsActions() ? confirmations.request(content) : Promise.resolve(false)),
    ipc,
    SETTINGS_URL,
    acceptsActions,
  );
  const openers = opener ? [opener] : [];
  const returnBoard = () =>
    openers.find((board) => !board.isDestroyed()) ?? [...wiring.windows.values()].at(-1)?.window;
  const placeHostSetupAgent = (id: string, background?: boolean) => {
    void (async () => {
      const board = returnBoard() ?? (await wiring.createWindow());
      board.webContents.send("app-menu:session", id, background);
      if (background !== true) board.focus();
    })().catch(() => {
      console.warn("Unable to show setup agent");
    });
  };
  const owner = attachWindowSetup(
    wiring,
    window,
    ipc,
    confirmations,
    sounds,
    windowScale,
    applySettings,
    "settings",
    SETTINGS_URL,
    placeHostSetupAgent,
    undefined,
    acceptsActions,
    (host, outcome) => {
      // Once Add starts, only its main-process outcome can settle this suggestion.
      // Section changes and document teardown can still discard an unsubmitted draft.
      const pending = suggestion;
      if (!pending) return;
      suggestion = undefined;
      void outcome.then(
        ({ hosts }) => {
          pending.finish(hosts.some((row) => row.host === host) ? "added" : "failed");
        },
        () => {
          pending.finish("failed");
        },
      );
    },
  );
  const owns = (id: string) => wiring.views.ownsSettings(id, window.id);
  wiring.terminals.addWindow(window, owns, SETTINGS_URL, true);
  wiring.terminals.setLinkConfirmation(contents, (content, signal) =>
    confirmations.request(content, signal),
  );
  const channels = [
    "settings:host-suggestion",
    "settings:host-result",
    "settings:route",
    "settings:edits-flushed",
    "settings:close",
    "settings:recipes",
    "settings:remember-section",
    "settings:config-launchers",
  ] as const;
  let section = initial;
  const finishSuggestion = (code: HostSuggestionResult) => {
    suggestion?.finish(code);
    suggestion = undefined;
  };
  ipc.handle("settings:host-suggestion", (_event, ...args) => {
    if (args.length) throw new Error("Invalid suggestion request");
    return suggestion?.fields;
  });
  ipc.handle("settings:host-result", (_event, ...args) => {
    const [code] = args;
    if (args.length !== 1 || (code !== "cancelled" && code !== "failed"))
      throw new Error("Invalid suggestion result");
    finishSuggestion(code);
  });
  ipc.handle("settings:route", (_event, ...args) => {
    if (args.length) throw new Error("Invalid Settings route request");
    editsRendererReady = true;
    return section;
  });
  ipc.handle("settings:edits-flushed", (_event, ...args: unknown[]) => {
    if (args.length !== 1 || typeof args[0] !== "number" || !Number.isSafeInteger(args[0]))
      throw new Error("Invalid Settings sound acknowledgement");
    if (editsFlush?.token === args[0]) editsFlush.finish();
  });
  ipc.handle("settings:remember-section", (_event, ...args) => {
    if (args.length !== 1 || !settingsSection(args[0])) throw new Error("Invalid Settings section");
    section = args[0];
    if (section !== "hosts") finishSuggestion("cancelled");
  });
  ipc.handle("settings:close", (_event, ...args) => {
    if (args.length) throw new Error("Invalid Settings close request");
    setImmediate(() => {
      if (!window.isDestroyed()) window.close();
    });
  });
  ipc.handle("settings:config-launchers", async (_event, ...args) => {
    if (args.length) throw new Error("Invalid Settings command");
    const board = returnBoard() ?? (await wiring.createWindow());
    if (board.isMinimized()) board.restore();
    board.show();
    board.focus();
    board.webContents.send("settings:config-launchers");
  });
  ipc.handle("settings:recipes", (_event, ...args) => {
    if (args.length) throw new Error("Invalid Settings recipe request");
    const snapshot = wiring.workspace.snapshot();
    return {
      repositories: snapshot.repositories,
      terminals: snapshot.terminals.filter(({ id }) => owns(id)),
    };
  });
  let placementWrite: Promise<void> = Promise.resolve();
  let placementTimer: ReturnType<typeof setTimeout> | undefined;
  const saveGeometry = () => {
    clearTimeout(placementTimer);
    if (!shown) return placementWrite;
    const bounds = window.getNormalBounds();
    const placement = {
      id: "settings",
      display: screen.getDisplayMatching(bounds).id,
      bounds,
      maximized: windowScale.maximized,
      scale: windowScale.normalScale,
      baseContentSize: windowScale.baseContentSize,
    };
    placementWrite = placementWrite
      .catch(() => undefined)
      .then(() => savePlacements(profile, [placement], geometryFile, true));
    return placementWrite;
  };
  const saveAfterMove = () => {
    clearTimeout(placementTimer);
    placementTimer = setTimeout(() => {
      if (!window.isDestroyed())
        void saveGeometry().catch(() => {
          console.warn("Unable to save Settings window position");
        });
    }, 200);
  };
  window.on("move", saveAfterMove);
  window.on("resize", saveAfterMove);
  window.on("maximize", saveAfterMove);
  window.on("unmaximize", saveAfterMove);
  const closed = new AbortController();
  window.once("closed", () => {
    finishSuggestion("cancelled");
    closed.abort();
    clearTimeout(placementTimer);
  });
  const available = () => !window.isDestroyed() && !wiring.quitPending && !wiring.quitting;
  const leaveCommitted = () => leaveWrites !== undefined;
  const presentationBlockers = () =>
    [
      wiring.pendingQuit,
      ...wiring.windowEntries().map((entry) => entry.confirmations.pendingDecision),
    ].filter((blocker) => blocker !== undefined);
  const waitToPresent = async (initialBlockers: ReturnType<typeof presentationBlockers>) => {
    let blockers = initialBlockers;
    let stopWaiting = () => {};
    const interrupted = new Promise<false>((resolve) => {
      stopWaiting = () => {
        resolve(false);
      };
    });
    closed.signal.addEventListener("abort", stopWaiting, { once: true });
    const timer = setTimeout(stopWaiting, presentationDeadlineMs);
    try {
      while (blockers.length && !window.isDestroyed()) {
        const settled = await Promise.race([
          Promise.allSettled(blockers).then(() => true),
          interrupted,
        ]);
        if (!settled) throw new Error("Unable to open Settings");
        blockers = presentationBlockers();
      }
    } finally {
      clearTimeout(timer);
      closed.signal.removeEventListener("abort", stopWaiting);
    }
  };
  const prepareToClose = () => leaveWrites ?? owner.prepareToClose(flushEdits);
  const leave = (reload?: "normal" | "force") => {
    if (transition || !available()) return transition;
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    transition = promise;
    const finish = () => {
      if (transition !== promise) return;
      window.removeListener("closed", finish);
      transition = undefined;
      leaveWrites = undefined;
      configDocument = new AbortController();
      resolve();
    };
    window.once("closed", finish);
    configDocument.abort();
    confirmations.cancelOwnerActions(reload ? "owner-reloaded" : "cancelled");
    const proceed = async () => {
      if (wiring.pendingQuit) await wiring.pendingQuit;
      if (!available()) return;
      if (rendererAvailable() && reload === "normal") contents.reload();
      else if (rendererAvailable() && reload === "force") contents.reloadIgnoringCache();
      else {
        await saveGeometry().catch(() => {
          console.warn("Unable to save Settings window position");
        });
        if (wiring.pendingQuit) await wiring.pendingQuit;
        if (available()) window.destroy();
      }
    };
    const afterStop = () => {
      void proceed().then(finish, finish);
    };
    void (async () => {
      if (rendererAvailable() && owner.runningRecipes()) {
        const stop = await confirmations.request(
          { title: "Stop the install?", accept: "Stop", cancel: "Keep open" },
          undefined,
          { activate: true },
        );
        if (!stop && rendererAvailable()) {
          finish();
          return;
        }
      }
      // Quit can be queued behind Stop on this same dialog. Leave that decision
      // intact. If quit leaves Settings alive, resume the confirmed owner close.
      if (wiring.pendingQuit) await wiring.pendingQuit;
      if (!available()) {
        finish();
        return;
      }
      leaveWrites = prepareToClose();
      await leaveWrites;
      await wiring.drainSettings();
      const stopping = owner.stopRecipes(afterStop, finish);
      if (!stopping) afterStop();
    })().catch(finish);
    return promise;
  };
  window.on("close", (event) => {
    if (wiring.quitting) return;
    event.preventDefault();
    void leave();
  });
  contents.on("render-process-gone", () => {
    rendererLost = true;
    editsFlush?.finish();
    confirmations.cancelOwnerActions();
    owner.setup.cancelHostTrust();
    void leave();
  });
  window.once("closed", () => {
    editsFlush?.finish();
    nativeTheme.removeListener("updated", updateBackground);
    disposeAgents();
    disposeConfig();
    disposeSounds();
    disposeThemes();
    confirmations.dispose();
    for (const channel of channels) ipc.removeHandler(channel);
    wiring.views.close(window.id);
    if (wiring.quitting || wiring.quitPending) return;
    const board = returnBoard();
    if (!board) return;
    if (board.isMinimized()) board.restore();
    // A pending trusted decision owns input and can make its board nonfocusable.
    if (wiring.windows.get(board.id)?.confirmations.restorePresentedFocus()) return;
    board.focus();
    board.webContents.focus();
    board.webContents.send("settings:closed");
  });
  window.on("page-title-updated", (event) => {
    event.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  window.on("focus", () => {
    if (process.platform === "darwin")
      showWindowlessMenu(
        (about) => {
          openBoardFromMenu(wiring, about);
        },
        () => wiring.openSettings(),
        true,
      );
  });
  let navigated = false;
  contents.on("did-navigate", () => {
    if (navigated) finishSuggestion("cancelled");
    navigated = true;
    configDocument.abort();
    if (!transition) configDocument = new AbortController();
    editsRendererReady = false;
    editsFlush?.finish();
    confirmations.cancelOwnerActions("owner-reloaded");
    owner.setup.cancelHostTrust();
  });
  contents.on("before-input-event", (event, input) => {
    if (event.defaultPrevented) return;
    if (
      !app.isPackaged &&
      input.type === "keyDown" &&
      !input.alt &&
      (process.platform === "darwin"
        ? input.meta && !input.control
        : input.control && !input.meta) &&
      input.code === "KeyR"
    ) {
      event.preventDefault();
      void leave(input.shift ? "force" : "normal");
      return;
    }
    if (input.type !== "keyDown" || input.alt) return;
    if (process.platform === "darwin" ? !input.meta || input.control : !input.control || input.meta)
      return;
    if (process.platform === "darwin" && input.code === "KeyW" && !input.shift) {
      event.preventDefault();
      window.close();
      return;
    }
    if (
      input.shift !== (process.platform !== "darwin") &&
      !(process.platform === "darwin" && input.code === "Equal")
    )
      return;
    if (input.code === "KeyQ" && process.platform !== "darwin") {
      event.preventDefault();
      app.quit();
    } else if (input.code === "KeyC" && process.platform !== "darwin") {
      event.preventDefault();
      contents.copy();
    } else if (input.code === "Comma") {
      event.preventDefault();
      if (!presentationBlockers().length) window.focus();
    } else {
      const direction =
        input.code === "Equal" || input.code === "NumpadAdd"
          ? "in"
          : input.code === "Minus" || input.code === "NumpadSubtract"
            ? "out"
            : input.code === "Digit0" || input.code === "Numpad0"
              ? "reset"
              : undefined;
      if (!direction) return;
      event.preventDefault();
      void owner.setupIpc.zoom(direction).catch(() => {
        console.warn("Unable to change interface size");
      });
    }
  });
  const loaded = window.loadURL(SETTINGS_URL).catch((error: unknown) => {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  });
  return {
    window,
    setup: owner.setup,
    confirmations,
    beginSettingsStopping: owner.beginSettingsStopping,
    get settingsStop() {
      return owner.settingsStop;
    },
    applySettings,
    updateBackground,
    saveGeometry,
    prepareToClose,
    async closeCrashedWindow() {
      if (!rendererLost) return;
      await leave();
      if (!window.isDestroyed()) throw new Error("Unable to close crashed Settings window");
    },
    async open(from: BrowserWindow | undefined, target: SettingsSection | undefined) {
      if (leaveCommitted()) throw new Error("Unable to open Settings");
      if (from && !from.isDestroyed()) {
        const previous = openers.indexOf(from);
        if (previous >= 0) openers.splice(previous, 1);
        openers.unshift(from);
      }
      if (target && target !== "hosts") finishSuggestion("cancelled");
      if (target) section = target;
      await loaded;
      // A decision can have started while Settings was loading, or while waiting
      // for an earlier decision. Keep the window hidden until all have settled.
      const blockers = presentationBlockers();
      if (blockers.length && !window.isDestroyed()) await waitToPresent(blockers);
      if (leaveCommitted() || !available()) throw new Error("Unable to open Settings");
      if (rendererLost) throw new Error("Settings renderer unavailable");
      if (target) contents.send("settings:section", target);
      // Native maximize can make a hidden window visible.
      if (!shown && maximized) window.maximize();
      shown = true;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      contents.focus();
    },
  };
}
