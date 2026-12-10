import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { clipboard, app, BrowserWindow, ipcMain, powerMonitor, screen } from "electron";
import type {
  Session,
  IpcMainEvent,
  Event,
  Input,
  MouseInputEvent,
  Rectangle,
  WebContents,
} from "electron";
import type {
  DialogContent,
  DialogRequest,
  DialogOutcome,
  PlainDialogContent,
} from "../../shared/confirmation";
import type { InterfaceTheme } from "../../shared/interface-theme";

import {
  removalCopyPaths,
  RemovalPresentations,
  RemovalReview,
  removalContent,
  declineOnAbort,
} from "./removal-review";

interface Admission {
  controller: AbortController;
  active: boolean;
  outcome: DialogOutcome;
}

export const CONFIRMATION_URL = "app://confirmation/confirmation.html";
export const CONFIRMATION_LOAD_TIMEOUT_MS = 10_000;
// A board can have a local confirmation while it owns the shared approval queue.
const scrims = new WeakMap<WebContents, number>();
function restoreBoardScrim(this: WebContents): void {
  if (!this.isDestroyed()) this.send("confirmation:scrim", true);
}

/** Dedicated session and origin prevent process sharing or board access to this page. */
export class TrustedDialog {
  private window: BrowserWindow | undefined;
  private ready: Promise<boolean> | undefined;
  private stopPageLoad: (() => void) | undefined;
  private pending:
    | {
        id: string;
        request: DialogRequest;
        resolve: (answer: boolean, outcome: DialogOutcome) => void;
        activate: boolean;
        localOnly: boolean;
        cleanupWasRunning: boolean;
        selectDispatcherRepositories?: NonNullable<DialogContent["selectDispatcherRepositories"]>;
      }
    | undefined;
  private approvalFeed: DialogContent["approvalFeed"];
  private approvalsOpened = false;
  private geometryRevision = 0;
  private guardedBounds: Rectangle | undefined;
  private approvalReadyAt = 0;
  private pluginFeed: DialogContent["pluginFeed"];
  private feed: DialogContent["feed"];
  private removalFeed: DialogContent["removalFeed"];
  private readonly removals = new RemovalReview((content, signal) => this.request(content, signal));
  private unsubscribe: (() => void) | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private size: { width: number; height: number } | undefined;
  private disposed = false;
  private readonly admissions = new Set<Admission>();
  private parentContents: WebContents;
  private scrim = false;
  private parentEnabled = true;
  private parentFocusable = true;
  private reachability: NodeJS.Timeout | undefined;
  private reachabilityEstablished = false;
  private presenting = false;
  private unavailableDuringPresentation = false;
  private settling: NodeJS.Timeout | undefined;
  private settled = false;
  private bounds: Rectangle | undefined;
  private localFocusReturn = false;
  constructor(
    private parent: BrowserWindow,
    private readonly session: Session,
    private readonly theme: () => InterfaceTheme,
    private readonly platform = process.platform,
    private readonly removalPresentations = new RemovalPresentations(),
    prewarm = true,
  ) {
    this.parentContents = parent.webContents;
    this.watchOwner();
    ipcMain.on("confirmation:answer", this.answer);
    ipcMain.on("confirmation:hide-approvals", this.hideApprovals);
    ipcMain.on("confirmation:size", this.resize);
    ipcMain.on("confirmation:copy-path", this.copyPath);
    if (prewarm) void this.prepare();
  }
  get isDisposed(): boolean {
    return this.disposed;
  }
  private watchOwner(): void {
    this.parent.once("closed", this.ownerClosed);
    this.parentContents.once("destroyed", this.ownerClosed);
    this.parentContents.on("render-process-gone", this.cancelQueued);
    this.parentContents.on("did-navigate", this.ownerNavigated);
  }
  private unwatchOwner(): void {
    this.parent.removeListener("closed", this.ownerClosed);
    this.parentContents.removeListener("destroyed", this.ownerClosed);
    this.parentContents.removeListener("render-process-gone", this.cancelQueued);
    this.parentContents.removeListener("did-navigate", this.ownerNavigated);
  }
  private readonly ownerClosed = () => {
    this.dispose();
  };
  /** Includes admitted decisions that are still preparing or queued. */
  get pendingDecision(): Promise<unknown> | undefined {
    return this.admissions.size ? this.queue : undefined;
  }
  /** Revoke unanswered owner actions while the owner is closing or reloading. */
  cancelOwnerActions(outcome: "cancelled" | "owner-reloaded" = "cancelled"): void {
    this.cancelAdmissions(outcome);
    if (this.pluginFeed?.current()?.phase !== "running") this.finish(false, false, outcome);
  }
  private readonly cancelQueued = () => {
    this.cancelAdmissions("cancelled");
  };
  private cancelAdmissions(outcome: DialogOutcome): void {
    for (const admission of this.admissions)
      if (!admission.active && !admission.controller.signal.aborted) {
        admission.outcome = outcome;
        admission.controller.abort();
      }
  }
  private readonly ownerNavigated = () => {
    this.cancelAdmissions("owner-reloaded");
  };
  private readonly answer = (event: IpcMainEvent, ...args: unknown[]) => {
    if (args.length !== 2) return;
    const [id, accepted] = args;
    const contents = this.window?.webContents;
    if (
      !contents ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== CONFIRMATION_URL ||
      !this.pending ||
      (id !== this.pending.id &&
        !this.pending.request.approvals?.some((row) => row.request.id === id))
    )
      return;
    if (this.approvalFeed) {
      // Read back bounds too: a native move notification can lag behind an input.
      this.nativeGeometry();
      if (
        !this.approvalsOpened ||
        this.parent.isDestroyed() ||
        !this.parent.isVisible() ||
        this.parent.isMinimized() ||
        performance.now() < this.approvalReadyAt ||
        !this.isReachable() ||
        typeof id !== "string"
      )
        return;
      if (typeof accepted === "boolean" && id !== this.pending.id)
        this.approvalFeed.answer(id, accepted);
      else if (
        id === this.pending.id &&
        Array.isArray(accepted) &&
        accepted.every((value: unknown) => typeof value === "string")
      )
        this.approvalFeed.answer(id, accepted);
      return;
    }
    if (typeof accepted === "string") {
      const { request, cleanupWasRunning } = this.pending;
      const cleanup = request.cleanup;
      if (!this.feed || !request.presented || cleanup?.stage !== "run" || cleanup.reviewOnly)
        return;
      if (accepted !== "hide") {
        if (cleanup.progress.phase !== "finished") return;
        if (accepted === "auto-close") {
          const { total, items } = cleanup.progress;
          if (
            !cleanupWasRunning ||
            cleanup.error ||
            total === 0 ||
            items.filter((item) => item.state === "removed").length !== total
          )
            return;
        } else if (accepted !== "done") return;
        this.feed.dismissResults?.();
      }
      this.finish(false, true, "declined");
      return;
    }
    // A trusted renderer/ID alone is not evidence that the person can see consent.
    if (accepted !== false && !this.isReachable()) {
      this.finish(false);
      return;
    }
    if (this.pluginFeed) {
      if (typeof accepted !== "boolean") return;
      const progress = this.pluginFeed.current();
      if (progress?.phase === "running") return;
      if (!progress && accepted) {
        this.pluginFeed.accept();
        return;
      }
    }
    if (this.pending.selectDispatcherRepositories) {
      if (accepted === false) {
        this.finish(false, true, "declined");
        return;
      }
      const paths = new Set(this.pending.request.dispatcherRepositories?.map((row) => row.path));
      if (
        !Array.isArray(accepted) ||
        accepted.length > paths.size ||
        new Set(accepted).size !== accepted.length ||
        accepted.some((path: unknown) => typeof path !== "string" || !paths.has(path))
      )
        return;
      this.pending.selectDispatcherRepositories(accepted);
      this.finish(true, true);
      return;
    }
    if (this.removalFeed) {
      if (accepted === false) {
        this.finish(false, true, "declined");
        return;
      }
      const ids = new Set(this.pending.request.removals?.map((item) => item.id));
      if (!this.pending.request.removals) {
        const item = this.removalFeed.current()[0];
        if (accepted !== true || !item) return;
        this.removalFeed.select([item.id]);
        this.finish(true, true);
        return;
      }
      if (
        !Array.isArray(accepted) ||
        accepted.length === 0 ||
        accepted.some((id: unknown) => typeof id !== "string" || !ids.has(id)) ||
        new Set(accepted).size !== accepted.length
      )
        return;
      this.removalFeed.select(accepted);
      this.finish(true, true);
      return;
    }
    if (typeof accepted !== "boolean") return;
    if (accepted && this.feed) {
      this.feed.act();
      return;
    }
    this.finish(accepted, true, accepted ? "accepted" : "declined");
  };
  private readonly copyPath = (event: IpcMainEvent, ...args: unknown[]) => {
    const contents = this.window?.webContents;
    if (
      !contents ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== CONFIRMATION_URL
    )
      return;
    const [id, pathId, call] = args;
    if (args.length !== 3 || typeof call !== "number" || !Number.isSafeInteger(call) || call < 1)
      return;

    const pending = this.pending;
    if (
      pending &&
      (pending.id === id || pending.request.approvals?.some((row) => row.request.id === id)) &&
      pending.request.presented &&
      typeof pathId === "string" &&
      pathId.length <= 256
    ) {
      const request =
        pending.request.approvals?.find((row) => row.request.id === id)?.request ?? pending.request;
      const path = removalCopyPaths(request).get(pathId);
      if (path) {
        try {
          void clipboard.writeText(path).then(
            () => {
              if (!contents.isDestroyed()) contents.send("confirmation:copy-result", call, true);
            },
            () => {
              if (!contents.isDestroyed()) contents.send("confirmation:copy-result", call, false);
            },
          );
          return;
        } catch {
          /* Fixed failure reply only. */
        }
      }
    }
    contents.send("confirmation:copy-result", call, false);
  };
  private readonly resize = (event: IpcMainEvent, value: unknown) => {
    const contents = this.window?.webContents;
    if (
      !contents ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== CONFIRMATION_URL ||
      !this.pending ||
      !value ||
      typeof value !== "object" ||
      !("width" in value) ||
      !("height" in value) ||
      typeof value.width !== "number" ||
      typeof value.height !== "number" ||
      !Number.isFinite(value.width) ||
      !Number.isFinite(value.height) ||
      value.width <= 0 ||
      value.height <= 0
    )
      return;
    const changed = this.size?.width !== value.width || this.size.height !== value.height;
    this.size = { width: value.width, height: value.height };
    // Apply the viewport while hidden: wrapping/scrollbars can change the next
    // measurement. Only map after the resulting layout has stopped changing.
    try {
      this.syncBounds();
    } catch {
      this.finish(false);
      return;
    }
    if (!this.settled && changed) {
      clearTimeout(this.settling);
      this.settling = setTimeout(() => {
        this.settling = undefined;
        this.settled = true;
        this.present();
      }, 100);
      this.settling.unref();
    }
  };
  /** Move only the shared queue, keeping its pending rows and trusted renderer. */
  setApprovalParent(parent: BrowserWindow): void {
    if (parent === this.parent || this.disposed || (this.pending && !this.approvalFeed)) return;
    try {
      if (this.approvalFeed) {
        this.hideApprovalQueue();
        this.invalidateApprovalGeometry();
        this.unwatchParentGeometry();
      }
      this.unwatchOwner();
      this.parent = parent;
      this.parentContents = parent.webContents;
      this.watchOwner();
      if (this.approvalFeed) this.watchParentGeometry();
      this.window?.setParentWindow(parent);
      this.refresh();
    } catch {
      this.dispose();
    }
  }
  /** Explicit board action; background requests never call this. */
  openApprovals(parent = this.parent): void {
    this.setApprovalParent(parent);
    if (this.disposed || (this.pending && !this.approvalFeed)) return;
    this.approvalsOpened = true;
    if (this.window?.isMinimized()) this.window.restore();
    this.present();
    if (this.approvalFeed && !this.settled && !this.reachability) {
      this.reachability = setTimeout(() => {
        this.reachability = undefined;
        if (this.approvalsOpened && !this.settled) this.finish(false);
      }, 1000);
      this.reachability.unref();
    }
  }
  private readonly hideApprovals = (event: IpcMainEvent) => {
    const contents = this.window?.webContents;
    if (
      !this.approvalFeed ||
      !contents ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== CONFIRMATION_URL
    )
      return;
    this.hideApprovalQueue();
  };
  private hideApprovalQueue(): void {
    this.releaseApprovalBoard();
    if (this.window && !this.window.isDestroyed()) this.window.hide();
  }
  private releaseApprovalBoard(): void {
    this.approvalsOpened = false;
    this.approvalFeed?.presented(false);
    clearTimeout(this.reachability);
    this.reachability = undefined;
    this.unblockBoardInput();
    this.setBoardScrim(false);
  }
  private watchParentGeometry(): void {
    this.parent.on("move", this.syncBounds);
    this.parent.on("resize", this.syncBounds);
    this.parent.on("hide", this.parentUnavailable);
    this.parent.on("minimize", this.parentUnavailable);
  }
  private unwatchParentGeometry(): void {
    this.parent.removeListener("move", this.syncBounds);
    this.parent.removeListener("resize", this.syncBounds);
    this.parent.removeListener("hide", this.parentUnavailable);
    this.parent.removeListener("minimize", this.parentUnavailable);
  }
  private recordCleanupPresentation(): void {
    const pending = this.pending;
    const cleanup = pending?.request.cleanup;
    if (
      pending?.request.presented &&
      cleanup?.stage === "run" &&
      !cleanup.reviewOnly &&
      cleanup.progress.phase !== "finished"
    )
      pending.cleanupWasRunning = true;
  }

  /** Called after the board's scale or resolved theme changes. */
  refresh(): void {
    if (!this.window || this.disposed) return;
    this.window.webContents.setZoomFactor(this.parentContents.getZoomFactor());
    const theme = this.theme();
    this.window.setBackgroundColor(theme.colors.surface);
    if (this.pending) {
      this.pending.request = { ...this.pending.request, theme };
      this.recordCleanupPresentation();
      this.window.webContents.send("confirmation:render", this.pending.request);
      this.syncBounds();
    }
  }
  private prepare(): Promise<boolean> {
    if (this.ready) return this.ready;
    const window = new BrowserWindow({
      width: 440,
      height: 240,
      parent: this.parent,
      modal: false,
      // Nonmodal is essential on macOS (#353). Linux still needs the native
      // dialog window type for transient stacking with multiple board windows.
      ...(this.platform === "linux" ? { type: "dialog" as const } : {}),
      frame: false,
      transparent: false,
      backgroundColor: this.theme().colors.surface,
      show: false,
      acceptFirstMouse: true,
      resizable: false,
      roundedCorners: true,
      hasShadow: true,
      skipTaskbar: true,
      webPreferences: {
        session: this.session,
        // Reused requests must render and measure while this child is hidden.
        backgroundThrottling: false,
        preload: join(__dirname, "../../preload/confirmation.js"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    });
    this.window = window;
    window.webContents.setZoomFactor(this.parentContents.getZoomFactor());
    window.removeMenu();
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => {
      event.preventDefault();
    });
    window.webContents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
    const geometryChanged = () => {
      if (this.window === window) this.nativeGeometry();
    };
    const becameUnavailable = () => {
      if (this.window === window) this.childUnavailable();
    };
    window.on("move", geometryChanged);
    window.on("resize", geometryChanged);
    window.on("hide", becameUnavailable);
    window.on("minimize", becameUnavailable);
    // Cocoa can deliver hide before key focus is relinquished. Recheck on blur
    // so ignoring occlusion of a still-key child cannot lose a real hide.
    if (this.platform === "darwin") window.on("blur", becameUnavailable);
    window.on("closed", () => {
      if (this.window !== window) return;
      this.resetWindow();
      this.cancelAdmissions("unavailable");
      this.finish(false);
    });
    window.on("close", (event) => {
      if (this.window !== window) return;
      event.preventDefault();
      if (this.approvalFeed) this.hideApprovalQueue();
      else if (this.pluginFeed?.current()?.phase !== "running")
        this.finish(false, true, "declined");
    });
    window.webContents.on("render-process-gone", () => {
      if (this.window !== window) return;
      this.resetWindow();
      this.cancelAdmissions("unavailable");
      this.finish(false);
      if (!window.isDestroyed()) window.destroy();
    });
    let resolveLoad: (loaded: boolean) => void = () => {};
    const ready = new Promise<boolean>((resolve) => {
      resolveLoad = resolve;
    });
    this.ready = ready;
    const failLoad = () => {
      if (this.window !== window) return;
      // Only the admission awaiting this load fails. Later queue entries
      // prepare a new child, even if destroy emits native events synchronously.
      this.resetWindow();
      if (!window.isDestroyed()) window.destroy();
    };
    this.stopPageLoad = () => {
      resolveLoad(false);
    };
    void window.loadURL(CONFIRMATION_URL).then(() => {
      if (this.window !== window) return;
      this.stopPageLoad = undefined;
      resolveLoad(true);
    }, failLoad);
    return ready;
  }
  private resetWindow(): void {
    this.window = undefined;
    this.ready = undefined;
    this.stopPageLoad?.();
    this.stopPageLoad = undefined;
  }
  /**
   * `activate` is only for confirmations a person started in Foom (quit, Settings).
   * Agent, CLI and preview requests never bring Foom in front of another app.
   */
  request(
    content: DialogContent,
    signal?: AbortSignal,
    { activate = false }: { activate?: boolean } = {},
  ): Promise<boolean> {
    return this.requestImpl(content, signal, { activate });
  }
  /** Distinguishes user intent from failure to make a plain decision reachable. */
  requestOutcome(
    content: PlainDialogContent,
    signal?: AbortSignal,
    options: { activate?: boolean } = {},
  ): Promise<DialogOutcome> {
    let outcome: DialogOutcome = "unavailable";
    return this.requestImpl(content, signal, options, (value) => {
      outcome = value;
    }).then(() => outcome);
  }
  private requestImpl(
    content: DialogContent,
    signal?: AbortSignal,
    { activate = false }: { activate?: boolean } = {},
    report?: (outcome: DialogOutcome) => void,
  ): Promise<boolean> {
    if (this.disposed || signal?.aborted) {
      report?.(signal?.aborted ? "cancelled" : "unavailable");
      return Promise.resolve(false);
    }
    if (content.removal)
      return this.removals.request(content.removal.group, content.removal.item, signal);
    const admission: Admission = {
      controller: new AbortController(),
      active: false,
      outcome: "cancelled",
    };
    this.admissions.add(admission);
    const cancellation = signal
      ? AbortSignal.any([signal, admission.controller.signal])
      : admission.controller.signal;
    const result = declineOnAbort(
      this.enqueue(content, cancellation, activate, admission, report),
      cancellation,
    );
    return result.finally(() => {
      if (cancellation.aborted) report?.(signal?.aborted ? "cancelled" : admission.outcome);
      this.admissions.delete(admission);
    });
  }
  private isCancelled(signal: AbortSignal): boolean {
    return this.disposed || signal.aborted;
  }
  private enqueue(
    content: DialogContent,
    signal: AbortSignal,
    activate: boolean,
    admission: Admission,
    report?: (outcome: DialogOutcome) => void,
  ): Promise<boolean> {
    const present = async () => {
      if (this.parent.isDestroyed() || this.isCancelled(signal)) return false;
      const load = this.prepare();
      const window = this.window;
      // Prewarming has no waiter. Only a live admission may time out and
      // destroy its loading child, and cancellation clears that deadline.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          if (window && this.window === window) {
            this.resetWindow();
            if (!window.isDestroyed()) window.destroy();
          }
          resolve(false);
        }, CONFIRMATION_LOAD_TIMEOUT_MS);
      });
      const ready = await declineOnAbort(Promise.race([load, timeout]), signal).finally(() => {
        clearTimeout(timer);
      });
      if (this.isCancelled(signal)) return false;
      if (!ready || !window || this.window !== window) {
        report?.("unavailable");
        return false;
      }
      const id = randomUUID();
      const {
        feed,
        removalFeed,
        pluginFeed,
        approvalFeed,
        localOnly,
        selectDispatcherRepositories,
        ...renderContent
      } = content;
      delete renderContent.removal;
      delete renderContent.approval;
      delete renderContent.userAction;
      if (feed?.preparePresentation?.() === false) return false;
      const request: DialogRequest = {
        ...renderContent,
        id,
        presented: false,
        theme: this.theme(),
        ...(approvalFeed
          ? { approvals: approvalFeed.current(), geometryRevision: this.geometryRevision }
          : {}),
        ...(feed ? { cleanup: feed.current() } : {}),
        ...(removalFeed ? removalContent(removalFeed.current()) : {}),
      };
      if (this.isCancelled(signal)) return false;
      this.approvalFeed = approvalFeed;
      this.pluginFeed = pluginFeed;
      this.removalFeed = removalFeed;
      this.feed = feed;
      this.size = undefined;
      this.settled = false;
      this.bounds = undefined;
      const answer = new Promise<boolean>((resolve) => {
        admission.active = true;
        this.pending = {
          id,
          request,
          resolve: (answer, outcome) => {
            report?.(outcome);
            resolve(answer);
          },
          activate,
          localOnly: localOnly === true,
          cleanupWasRunning: false,
          ...(selectDispatcherRepositories ? { selectDispatcherRepositories } : {}),
        };
      });
      this.unsubscribe = feed?.subscribe(() => {
        if (this.pending?.id !== id) return;
        if (feed.isCurrent?.() === false) {
          this.finish(false);
          return;
        }
        this.pending.request = { ...this.pending.request, cleanup: feed.current() };
        this.refresh();
      });
      if (approvalFeed)
        this.unsubscribe = approvalFeed.subscribe(() => {
          if (!this.pending) return;
          this.pending.request = { ...this.pending.request, approvals: approvalFeed.current() };
          this.refresh();
        });
      if (pluginFeed)
        this.unsubscribe = pluginFeed.subscribe(() => {
          if (this.pending?.id !== id) return;
          const pluginSetup = pluginFeed.current();
          if (!pluginSetup) return;
          this.pending.request = {
            id,
            presented: this.pending.request.presented,
            theme: this.theme(),
            title: content.title.replace(/\?$/u, ""),
            accept: "Done",
            glyph: "shield",
            pluginSetup,
          };
          this.refresh();
        });
      if (removalFeed)
        this.unsubscribe = removalFeed.subscribe(() => {
          if (!this.pending) return;
          // Any list change invalidates answers authored against the older list.
          this.pending.id = randomUUID();
          this.pending.request = {
            ...renderContent,
            id: this.pending.id,
            presented: this.pending.request.presented,
            theme: this.theme(),
            ...removalContent(removalFeed.current()),
          };
          this.refresh();
        });
      const cancel = () => {
        if (this.pending && this.removalFeed === removalFeed) this.finish(false, true, "cancelled");
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (this.isCancelled(signal)) {
        cancel();
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        signal.removeEventListener("abort", cancel);
        return answer;
      }
      if (!approvalFeed) {
        this.parentEnabled = this.parent.isEnabled();
        if (this.platform === "darwin") {
          // Electron disables macOS windows with an attached translucent sheet,
          // which covers even a visible, focused child (#353). Block input without
          // creating that sheet; keep native keyboard focus in the trusted child.
          this.parentFocusable = this.parent.isFocusable();
          this.parent.setFocusable(false);
        } else if (this.platform === "win32") {
          this.parent.setEnabled(false);
        }
        // Linux must stay enabled: disabled native parents swallow the clicks
        // needed to recover an invisible child. Both guards still consume input.
        this.blockBoardInput();
        this.parent.on("maximize", this.syncBounds);
        this.parent.on("unmaximize", this.syncBounds);
        this.parent.on("restore", this.restoreDialog);
        this.parent.on("show", this.restoreDialog);
        powerMonitor.on("resume", this.restoreDialog);
        powerMonitor.on("unlock-screen", this.restoreDialog);
        screen.on("display-metrics-changed", this.restoreDialog);
        screen.on("display-removed", this.restoreDialog);
        this.parent.on("focus", this.restoreDialog);
        app.on("browser-window-focus", this.appFocused);
        this.setBoardScrim(true);
      }
      this.watchParentGeometry();
      this.refresh();
      if (!approvalFeed) this.watchReachability();
      else if (this.approvalsOpened) this.openApprovals();
      try {
        return await answer;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    };
    const result = this.queue.then(() => {
      if (this.isCancelled(signal)) return false;
      // Do not reserve the app slot while waiting for this board's own dialog.
      return content.removalFeed || content.feed
        ? this.removalPresentations.run(present, signal)
        : present();
    });
    this.queue = result;
    return result;
  }
  private readonly nativeGeometry = () => {
    if (this.window && !this.window.isDestroyed())
      this.guardApprovalBounds(this.window.getBounds());
  };
  private guardApprovalBounds(bounds: Rectangle): void {
    if (!this.approvalFeed || !this.pending || !this.window) return;
    const previous = this.guardedBounds;
    if (
      previous &&
      previous.x === bounds.x &&
      previous.y === bounds.y &&
      previous.width === bounds.width &&
      previous.height === bounds.height
    )
      return;
    this.guardedBounds = { ...bounds };
    this.invalidateApprovalGeometry();
  }
  private invalidateApprovalGeometry(): void {
    if (!this.approvalFeed || !this.pending || !this.window) return;
    this.approvalReadyAt = performance.now() + 900;
    this.pending.request = { ...this.pending.request, geometryRevision: ++this.geometryRevision };
    this.window.webContents.send("confirmation:render", this.pending.request);
  }
  private readonly syncBounds = () => {
    if (!this.pending || !this.size || this.parent.isDestroyed() || !this.window) return;
    const parent = this.parent.getContentBounds();
    const work = screen.getDisplayMatching(parent).workArea;
    let left = Math.max(parent.x + 24, work.x);
    let top = Math.max(parent.y + 24, work.y);
    let right = Math.min(parent.x + parent.width - 24, work.x + work.width);
    let bottom = Math.min(parent.y + parent.height - 24, work.y + work.height);
    // A parent moved entirely off screen has no intersection; keep its decision reachable.
    if (right <= left) {
      left = work.x;
      right = work.x + work.width;
    }
    if (bottom <= top) {
      top = work.y;
      bottom = work.y + work.height;
    }
    const zoom = this.window.webContents.getZoomFactor();
    const width = Math.max(1, Math.min(Math.ceil(this.size.width * zoom), right - left));
    const height = Math.max(1, Math.min(Math.ceil(this.size.height * zoom), bottom - top));
    const x = Math.max(
      left,
      Math.min(Math.round(parent.x + (parent.width - width) / 2), right - width),
    );
    const y = Math.max(
      top,
      Math.min(
        this.approvalFeed ? top : Math.round(parent.y + (parent.height - height) / 2),
        bottom - height,
      ),
    );
    this.bounds = { x, y, width, height };
    // Read native bounds, not the last request: a WM may have moved the child.
    // Conversely, repeating already-correct pre-map coordinates after mapping
    // can trigger X11 frame/gravity compensation and visibly move the card.
    const actual = this.window.getBounds();
    if (actual.x !== x || actual.y !== y || actual.width !== width || actual.height !== height) {
      // Revoke decisions before the native write, not after its asynchronous event.
      this.guardApprovalBounds(actual);
      this.invalidateApprovalGeometry();
      this.window.setBounds(this.bounds);
    }
  };
  private readonly blockParentInput = (event: Event, input: Input | MouseInputEvent) => {
    event.preventDefault();
    if (input.type !== "mouseDown" && input.type !== "keyDown") return;
    if (!this.approvalFeed) this.restoreDialog();
    else if (scrims.get(this.parentContents) === 1) this.present();
  };
  private blockBoardInput(): void {
    this.parentContents.prependListener("before-input-event", this.blockParentInput);
    this.parentContents.prependListener("before-mouse-event", this.blockParentInput);
  }
  private unblockBoardInput(): void {
    this.parentContents.removeListener("before-input-event", this.blockParentInput);
    this.parentContents.removeListener("before-mouse-event", this.blockParentInput);
  }
  private setBoardScrim(visible: boolean): void {
    if (this.scrim === visible) return;
    this.scrim = visible;
    const count = (scrims.get(this.parentContents) ?? 0) + (visible ? 1 : -1);
    if (count > 0) scrims.set(this.parentContents, count);
    else scrims.delete(this.parentContents);
    if (count !== (visible ? 1 : 0)) return;
    // A reload replaces the document while the native input guards stay installed.
    if (visible) this.parentContents.on("did-finish-load", restoreBoardScrim);
    else this.parentContents.removeListener("did-finish-load", restoreBoardScrim);
    if (!this.parentContents.isDestroyed()) this.parentContents.send("confirmation:scrim", visible);
  }
  private readonly childUnavailable = () => {
    if (this.presenting) {
      this.unavailableDuringPresentation = true;
      return;
    }
    if (!this.settled) return;
    const window = this.window;
    // Cocoa can deliver an earlier order-out notification after the next
    // request has shown the same child. Check its current native state (#353).
    if (
      window &&
      (window.isMinimized() ||
        (!window.isVisible() && !(this.platform === "darwin" && window.isFocused())))
    ) {
      if (this.approvalFeed) this.releaseApprovalBoard();
      else this.finish(false);
    }
  };
  private readonly parentUnavailable = () => {
    if (this.presenting) {
      this.unavailableDuringPresentation = true;
      return;
    }
    if (!this.parent.isVisible() || this.parent.isMinimized()) {
      if (this.approvalFeed) this.hideApprovalQueue();
      else this.finish(false);
    }
  };
  /** Return to a decision already shown over the board when Settings closes. */
  restorePresentedFocus(): boolean {
    if (!this.pending?.request.presented || this.approvalFeed) return false;
    // Cocoa may report key focus before the child is back above the board.
    this.present(false);
    return true;
  }
  private present(allowAppActivation = true): void {
    const window = this.window;
    if (!window || !this.pending || !this.settled || !this.size || this.presenting) return;
    if (!this.pending.request.presented && this.feed?.isCurrent?.() === false) {
      this.finish(false);
      return;
    }
    if (
      this.approvalFeed &&
      (!this.approvalsOpened || !this.parent.isVisible() || this.parent.isMinimized())
    )
      return;
    this.unavailableDuringPresentation = false;
    this.presenting = true;
    try {
      window.setParentWindow(this.parent);
      this.syncBounds();
      // On macOS, window.focus() cannot activate an app behind another app.
      // Only steal activation for a measured request a person started.
      if (allowAppActivation && this.platform === "darwin" && this.pending.activate)
        app.focus({ steal: true });
      window.show();
      // Some window managers place a child when mapping it. Reapply after show
      // only if native geometry changed; an already-correct map needs no move.
      this.syncBounds();
      window.moveTop();
      this.focusDialog();
      this.presenting = false;
      this.finishPresentation(window);
      if (this.approvalFeed && this.approvalsOpened) {
        if (!this.scrim) {
          this.blockBoardInput();
          this.setBoardScrim(true);
        }
        this.approvalFeed.presented(true);
      }
    } catch {
      this.finish(false);
    } finally {
      this.presenting = false;
    }
  }
  private finishPresentation(window: BrowserWindow): void {
    // Native hide/minimize events during show/reparent/focus are suppressed to
    // tolerate transient occlusion. Recheck after the native sequence so a real
    // loss is not discarded or later undone by reachability recovery.
    if (this.unavailableDuringPresentation || this.approvalFeed) {
      this.childUnavailable();
      this.parentUnavailable();
    }
    if (this.pending && !this.pending.request.presented) {
      this.pending.request = { ...this.pending.request, presented: true };
      this.recordCleanupPresentation();
      window.webContents.send("confirmation:render", this.pending.request);
    }
  }
  /** Native visibility/focus can both be true for an off-screen mapped child. */
  private isReachable(): boolean {
    const window = this.window;
    const expected = this.bounds;
    if (!window || !this.settled || !this.size || !expected || this.presenting) return false;
    if (
      !window.isFocused() ||
      window.isMinimized() ||
      (this.platform !== "darwin" && !window.isVisible())
    )
      return false;
    // Read back actual native geometry: setBounds may have been refused. Require
    // the complete measured card, on the parent's display, not a visible sliver.
    const actual = window.getBounds();
    const work = screen.getDisplayMatching(this.parent.getContentBounds()).workArea;
    return (
      actual.width > 0 &&
      actual.height > 0 &&
      actual.x >= work.x &&
      actual.y >= work.y &&
      actual.x + actual.width <= work.x + work.width &&
      actual.y + actual.height <= work.y + work.height &&
      Math.abs(actual.x - expected.x) <= 2 &&
      Math.abs(actual.y - expected.y) <= 2 &&
      Math.abs(actual.width - expected.width) <= 2 &&
      Math.abs(actual.height - expected.height) <= 2
    );
  }
  /** Bound presentation failure and keep checking after the initial show. */
  private watchReachability(reordered = false, delay = 1000): void {
    if (this.reachability || !this.pending) return;
    this.reachability = setTimeout(() => {
      this.reachability = undefined;
      if (!this.window || !this.settled) this.finish(false);
      else if (this.pauseReachability()) this.watchReachability(false);
      else if (!this.isReachable()) {
        if (reordered) this.finish(false);
        else {
          // Arm the final check before native show/focus events can reenter.
          this.watchReachability(true);
          this.present();
        }
      } else {
        this.reachabilityEstablished = true;
        this.watchReachability(false, 5000);
      }
    }, delay);
    this.reachability.unref();
  }
  private readonly focusDialog = () => {
    if (this.pending && this.window) {
      this.window.focus();
      // Give the web view keyboard input as well as activating its native window.
      this.window.webContents.focus();
    }
  };
  private pauseReachability(): boolean {
    return (
      this.pending?.activate === true &&
      this.reachabilityEstablished &&
      BrowserWindow.getFocusedWindow() === null
    );
  }
  private readonly appFocused = () => {
    if (this.pending?.activate && this.reachabilityEstablished) this.restoreDialog();
  };
  private readonly restoreDialog = () => {
    this.present();
    this.watchReachability();
  };
  consumeLocalFocusReturn(): boolean {
    const local = this.localFocusReturn;
    this.localFocusReturn = false;
    return local;
  }
  private finish(
    accepted: boolean,
    restoreFocus = false,
    outcome: DialogOutcome = accepted ? "accepted" : "unavailable",
  ): void {
    const pending = this.pending;
    if (!pending) return;
    // Decide before hide() relinquishes native focus. Availability failures must
    // never activate the board, nor may an abort after the person switches apps.
    const restore =
      restoreFocus &&
      !this.disposed &&
      !this.parent.isDestroyed() &&
      this.parent.isVisible() &&
      !this.parent.isMinimized() &&
      pending.request.presented &&
      this.isReachable();
    // hide() can restore the board's focus before the explicit focus() call.
    this.localFocusReturn = restore && pending.localOnly && !this.parent.isFocused();
    const queued = Boolean(this.approvalFeed);
    this.approvalFeed?.presented(false);
    this.approvalFeed = undefined;
    this.approvalsOpened = false;
    this.pending = undefined;
    if (!accepted) this.removalFeed?.select([]);
    clearTimeout(this.settling);
    this.settling = undefined;
    this.settled = false;
    this.reachabilityEstablished = false;
    clearTimeout(this.reachability);
    this.reachability = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.pluginFeed = undefined;
    this.feed = undefined;
    this.removalFeed = undefined;
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send("confirmation:render", null);
      this.window.hide();
    }
    this.unblockBoardInput();
    this.unwatchParentGeometry();
    this.parent.removeListener("maximize", this.syncBounds);
    this.parent.removeListener("unmaximize", this.syncBounds);
    this.parent.removeListener("restore", this.restoreDialog);
    this.parent.removeListener("show", this.restoreDialog);
    powerMonitor.removeListener("resume", this.restoreDialog);
    powerMonitor.removeListener("unlock-screen", this.restoreDialog);
    screen.removeListener("display-metrics-changed", this.restoreDialog);
    screen.removeListener("display-removed", this.restoreDialog);
    this.parent.removeListener("focus", this.restoreDialog);
    app.removeListener("browser-window-focus", this.appFocused);
    if (!this.parent.isDestroyed()) {
      if (!queued && this.platform === "darwin") this.parent.setFocusable(this.parentFocusable);
      else if (!queued && this.platform === "win32") this.parent.setEnabled(this.parentEnabled);
      if (restore) {
        this.parent.focus();
        this.parentContents.focus();
      }
    }
    // The renderer must not select its input while the Windows board is
    // still disabled or before native web focus has been requested.
    this.setBoardScrim(false);
    // Leave Electron's native IPC/close callback before resuming shutdown work.
    setImmediate(() => {
      pending.resolve(accepted, outcome);
    });
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const admission of this.admissions) admission.controller.abort();
    this.finish(false);
    this.unwatchOwner();
    ipcMain.removeListener("confirmation:answer", this.answer);
    ipcMain.removeListener("confirmation:hide-approvals", this.hideApprovals);
    ipcMain.removeListener("confirmation:size", this.resize);
    ipcMain.removeListener("confirmation:copy-path", this.copyPath);
    const window = this.window;
    this.resetWindow();
    if (window && !window.isDestroyed()) window.destroy();
  }
}
