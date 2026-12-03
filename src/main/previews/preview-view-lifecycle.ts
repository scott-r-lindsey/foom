import type { WebContents } from "electron";
import type { PreviewBounds, PreviewRecord } from "../../shared/previews";
import type { HostedPreview } from "./hosted-preview";
import type { CanonicalRoot } from "./contained-files";
import type { PreviewFocus } from "./preview-focus";
import type { PreviewSnapshots } from "./preview-snapshots";
import { createPartition, createPreviewView, navigationAllowed } from "./partition";
import { PreviewWatcher, scrollPosition } from "./watcher";

const RECREATION_INTERVAL_MS = 250;
const EMPTY_BOUNDS: PreviewBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };
/** Native generation creation, loading, replacement, scroll and watch lifetime. */
interface LifecycleState {
  cleanup: () => void;
  readonly documentUrl: string;
  navigated: boolean;
  previouslyLoaded: boolean;
  replacementTimer?: ReturnType<typeof setTimeout>;
  nextReplacementAt: number;
  scroll: [number, number] | undefined;
  readingScroll?: boolean;
  pendingVisit?: string | undefined;
  capturedNavigation?: string | undefined;
  history: {
    pages: { url: string; scroll?: [number, number] | undefined }[];
    index: number;
    target?: number | undefined;
  };
}
export class PreviewViewLifecycle {
  private readonly retired = new WeakSet<HostedPreview>();
  private readonly states = new WeakMap<HostedPreview, LifecycleState>();
  private state(entry: HostedPreview): LifecycleState {
    const state = this.states.get(entry);
    if (!state) throw new Error("Unknown preview generation");
    return state;
  }
  constructor(
    private readonly board: WebContents,
    private readonly hosted: ReadonlyMap<string, HostedPreview>,
    private readonly install: (entry: HostedPreview) => void,
    private readonly remove: (entry: HostedPreview) => void,
    private readonly closed: () => boolean,
    private readonly detach: (entry: HostedPreview) => void,
    private readonly apply: (entry: HostedPreview) => void,
    private readonly external: (
      record: PreviewRecord,
      entry: HostedPreview,
      url: string,
    ) => Promise<void>,
    private readonly focus: PreviewFocus,
    private readonly snapshots: PreviewSnapshots,
  ) {}
  current(entry: HostedPreview): boolean {
    return this.hosted.get(entry.id) === entry && !this.retired.has(entry);
  }
  cancel(id: string): void {
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    const entry = this.hosted.get(id);
    if (!entry) return;
    this.retired.add(entry);
    clearTimeout(this.state(entry).replacementTimer);
    delete this.state(entry).replacementTimer;
    this.snapshots.cancel(entry);
    this.focus.unbind(entry);
    this.state(entry).cleanup();
  }
  async release(id: string): Promise<void> {
    this.cancel(id);
    const entry = this.hosted.get(id);
    if (!entry) return;
    this.detach(entry);
    const contents = entry.view.webContents;
    const partition = entry.partition;
    this.focus.release(entry);
    if (!contents.isDestroyed()) contents.close();
    this.remove(entry);
    this.snapshots.publish();
    partition.protocol.unhandle("foom-preview");
    partition.webRequest.onBeforeRequest(null);
    await partition.closeAllConnections();
    await partition.clearStorageData();
    await partition.clearCache();
    partition.removeAllListeners("will-download");
  }
  private readonly watchers = new Map<string, PreviewWatcher>();
  get watcherCount(): number {
    return [...this.watchers.values()].reduce((count, watcher) => count + watcher.count, 0);
  }
  async reload(id: string): Promise<void> {
    const entry = this.hosted.get(id);
    if (!entry || this.state(entry).readingScroll || entry.view.webContents.isDestroyed()) return;
    const contents = entry.view.webContents;
    this.state(entry).readingScroll = true;
    try {
      const value: unknown = await contents.executeJavaScriptInIsolatedWorld(999, [
        { code: "[window.scrollX, window.scrollY]" },
      ]);
      this.state(entry).scroll = scrollPosition(value);
    } catch {
      this.state(entry).scroll = undefined;
    } finally {
      this.state(entry).readingScroll = false;
    }
    if (this.current(entry) && !this.closed() && !contents.isDestroyed()) contents.reload();
  }
  navigation(id: string) {
    const entry = this.hosted.get(id);
    if (!entry) return { id, back: false, forward: false };
    const { pages, index } = this.state(entry).history;
    return { id, back: index > 0, forward: index < pages.length - 1 };
  }
  showsUrl(entry: HostedPreview, url: string): boolean {
    const { documentUrl, history, pendingVisit, capturedNavigation, replacementTimer } =
      this.state(entry);
    const destination = pendingVisit ?? capturedNavigation ?? history.pages[history.index]?.url;
    // A throttled replacement still owns the tile until the timer runs or is cancelled.
    return (
      (this.current(entry) ||
        (replacementTimer !== undefined && this.hosted.get(entry.id) === entry)) &&
      documentUrl.split("#", 1)[0] === url &&
      history.pages[history.index]?.url.split("#", 1)[0] === url &&
      destination?.split("#", 1)[0] === url
    );
  }
  async travel(id: string, direction: "back" | "forward"): Promise<void> {
    const entry = this.hosted.get(id);
    if (!entry) return;
    const history = this.state(entry).history;
    const target = history.index + (direction === "back" ? -1 : 1);
    const page = history.pages[target];
    if (!page) return;
    await this.visit(entry, page.url, target);
  }
  private async visit(entry: HostedPreview, url: string, target?: number): Promise<void> {
    const state = this.state(entry);
    if (state.readingScroll || !this.current(entry)) return;
    state.readingScroll = true;
    state.pendingVisit = url;
    const contents = entry.view.webContents;
    this.focus.beginHandoff(contents);
    this.detach(entry);
    try {
      const value: unknown = await contents.executeJavaScriptInIsolatedWorld(999, [
        { code: "[window.scrollX, window.scrollY]" },
      ]);
      const page = state.history.pages[state.history.index];
      if (page) page.scroll = scrollPosition(value);
    } catch {
      // An unloading page may no longer have an execution context.
    } finally {
      state.readingScroll = false;
      state.pendingVisit = undefined;
    }
    if (!this.current(entry) || this.closed() || contents.isDestroyed()) return;
    state.history.target = target;
    state.capturedNavigation = url;
    void contents.loadURL(url).catch(() => {});
  }
  create(record: PreviewRecord, root: CanonicalRoot): HostedPreview {
    const origin = `foom-preview://${record.id}`;
    const watcher = new PreviewWatcher(root.path, () => {
      void this.reload(record.id);
    });
    this.watchers.set(record.id, watcher);
    const session = createPartition(record, root, watcher);
    const pathname = record.relativePath.split("/").map(encodeURIComponent).join("/");
    return this.createView(record, session, `${origin}/${pathname}`, { ...EMPTY_BOUNDS });
  }
  private createView(
    record: PreviewRecord,
    session: ReturnType<typeof createPartition>,
    url: string,
    bounds: PreviewBounds,
    restoreFocus = false,
    nextReplacementAt = 0,
    scroll?: [number, number],
    history: LifecycleState["history"] = { pages: [{ url }], index: 0 },
  ): HostedPreview {
    const origin = `foom-preview://${record.id}`;
    this.watchers.get(record.id)?.beginGeneration();
    const { partition, setDocumentUrl } = session;
    setDocumentUrl(url);
    const view = createPreviewView(partition);
    const entry: HostedPreview = {
      id: record.id,
      view,
      partition,
      root: session.root,
      bounds,
      loaded: false,
      attached: false,
    };
    const listeners: (() => void)[] = [];
    this.states.set(entry, {
      cleanup: () => {
        for (const remove of listeners.splice(0)) remove();
      },
      documentUrl: url,
      navigated: false,
      previouslyLoaded: false,
      nextReplacementAt,
      scroll,
      history,
    });
    this.install(entry);
    const contents = view.webContents;
    let sameDocumentPending = false;
    let pendingLoading: ReturnType<typeof setImmediate> | undefined;
    const clearPendingLoading = () => {
      clearImmediate(pendingLoading);
      pendingLoading = undefined;
    };
    const detachForLoad = () => {
      clearPendingLoading();
      if (!this.current(entry) || this.closed() || contents.isDestroyed()) return;
      this.state(entry).previouslyLoaded = entry.loaded;
      entry.loaded = false;
      this.detach(entry);
    };
    // The board's own guard (prepended in the constructor) runs first, so a pending
    // focus handoff blocks and Escape cancels it here too.
    const beforeInput = (event: Electron.Event, input: Electron.Input) => {
      if (this.snapshots.covered) {
        event.preventDefault();
        return;
      }
      const back =
        (input.alt && input.key === "ArrowLeft") ||
        (process.platform === "darwin" && input.meta && input.key === "[");
      const forward =
        (input.alt && input.key === "ArrowRight") ||
        (process.platform === "darwin" && input.meta && input.key === "]");
      if (
        input.type === "keyDown" &&
        !input.control &&
        !input.shift &&
        (back || forward) &&
        this.focus.owns(contents)
      ) {
        event.preventDefault();
        void this.travel(entry.id, back ? "back" : "forward");
        return;
      }
      this.snapshots.schedule(entry);
      // Use the owning board's dispatcher and synchronous input guards, including
      // the trusted confirmation guard. Forwarding never changes native focus.
      this.board.emit("before-input-event", event, input);
    };
    contents.on("before-input-event", beforeInput);
    listeners.push(() => {
      contents.removeListener("before-input-event", beforeInput);
    });
    const activity = () => {
      this.snapshots.schedule(entry);
    };
    contents.on("input-event", activity);
    listeners.push(() => {
      contents.removeListener("input-event", activity);
    });
    contents.setWindowOpenHandler(({ url }) => {
      void this.external(record, entry, url);
      return { action: "deny" };
    });
    const attachWebview = (event: Electron.Event) => {
      event.preventDefault();
    };
    contents.on("will-attach-webview", attachWebview);
    listeners.push(() => {
      contents.removeListener("will-attach-webview", attachWebview);
    });
    const frameNavigate = (
      event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
    ) => {
      if (pendingLoading) detachForLoad();
      if (!navigationAllowed(event.url, origin, event.isMainFrame)) {
        event.preventDefault();
        entry.loaded ||= this.state(entry).previouslyLoaded;
        this.apply(entry);
        void this.external(record, entry, event.url);
      } else if (event.isMainFrame) {
        event.preventDefault();
        void this.visit(entry, event.url);
      }
    };
    contents.on("will-frame-navigate", frameNavigate);
    listeners.push(() => {
      contents.removeListener("will-frame-navigate", frameNavigate);
    });
    const redirect = (event: Electron.Event<Electron.WebContentsWillRedirectEventParams>) => {
      event.preventDefault();
      void this.external(record, entry, event.url);
    };
    contents.on("will-redirect", redirect);
    listeners.push(() => {
      contents.removeListener("will-redirect", redirect);
    });
    const navigate = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (!this.current(entry) || this.state(entry).replacementTimer || contents.isDestroyed())
        return;
      // In-page links emit did-start-loading without a corresponding
      // did-finish-load, so preserve the loaded view for that loading event.
      if (event.isMainFrame && event.isSameDocument) {
        sameDocumentPending = pendingLoading === undefined;
        clearPendingLoading();
        const page = history.pages[history.index];
        if (page && navigationAllowed(event.url, origin)) page.url = event.url;
        return;
      }
      if (pendingLoading) detachForLoad();
      if (!event.isMainFrame) return;
      sameDocumentPending = false;
      if (!this.state(entry).navigated) {
        this.state(entry).navigated = true;
        return;
      }
      if (event.url !== contents.getURL() && !navigationAllowed(event.url, origin)) return;
      // Chromium emits did-start-navigation before its cancellable policy event.
      // Keep the old document alive until will-frame-navigate captures its scroll.
      const captured = this.state(entry).capturedNavigation === event.url;
      this.state(entry).capturedNavigation = undefined;
      if (!captured && event.url !== history.pages[history.index]?.url) {
        this.focus.beginHandoff(contents);
        this.detach(entry);
        return;
      }
      let restoreScroll = this.state(entry).scroll;
      if (history.target !== undefined) {
        history.index = history.target;
        history.target = undefined;
        restoreScroll = history.pages[history.index]?.scroll;
      } else if (event.url !== history.pages[history.index]?.url) {
        history.pages.splice(history.index + 1);
        history.pages.push({ url: event.url });
        if (history.pages.length > 64) history.pages.shift();
        history.index = history.pages.length - 1;
        restoreScroll = undefined;
      }
      // A previously clicked RenderWidgetHost can regain native focus on reload
      // even while detached. A fresh contents has never held that focus grant.
      const heldFocus = this.focus.owns(contents);
      this.focus.beginHandoff(contents);
      this.detach(entry);
      this.retired.add(entry);
      this.snapshots.cancel(entry);
      this.focus.unbind(entry);
      this.state(entry).cleanup();
      contents.close();
      // Preserve the intent across native fallback; a deliberate click cancels it.
      if (heldFocus) this.focus.preserve(contents);
      const replace = () => {
        if (this.closed() || this.hosted.get(entry.id) !== entry) return;
        this.createView(
          record,
          session,
          event.url,
          entry.bounds,
          heldFocus && this.focus.owns(contents),
          Date.now() + RECREATION_INTERVAL_MS,
          restoreScroll,
          history,
        );
      };
      const delay = Math.max(0, this.state(entry).nextReplacementAt - Date.now());
      // Close immediately so untrusted script stops running. At most one
      // replacement is pending, with at most four recreations per second.
      if (delay > 0) this.state(entry).replacementTimer = setTimeout(replace, delay);
      else replace();
    };
    contents.on("did-start-navigation", navigate);
    listeners.push(() => {
      contents.removeListener("did-start-navigation", navigate);
    });
    const inPage = (_event: Electron.Event, _url: string, isMainFrame: boolean) => {
      if (isMainFrame) sameDocumentPending = false;
    };
    contents.on("did-navigate-in-page", inPage);
    listeners.push(() => {
      contents.removeListener("did-navigate-in-page", inPage);
    });
    const loading = () => {
      if (!this.current(entry) || this.closed() || contents.isDestroyed()) return;
      if (sameDocumentPending) {
        sameDocumentPending = false;
        return;
      }
      // Chromium can signal loading before it identifies the navigation. Give
      // that event this turn to classify the load. If it is absent, still detach.
      pendingLoading ??= setImmediate(detachForLoad);
    };
    contents.on("did-start-loading", loading);
    listeners.push(() => {
      clearPendingLoading();
      contents.removeListener("did-start-loading", loading);
    });
    const loaded = () => {
      if (!this.current(entry) || this.closed() || contents.isDestroyed()) return;
      if (pendingLoading) detachForLoad();
      const attach = () => {
        if (!this.current(entry) || this.closed() || contents.isDestroyed()) return;
        entry.loaded = true;
        this.apply(entry);
        void this.snapshots.capture(entry);
      };
      const scroll = this.state(entry).scroll;
      if (scroll) {
        const [x, y] = scroll;
        this.state(entry).scroll = undefined;
        void contents
          .executeJavaScriptInIsolatedWorld(999, [
            { code: `window.scrollTo(${String(x)}, ${String(y)})` },
          ])
          .then(attach, attach);
      } else attach();
    };
    contents.on("did-finish-load", loaded);
    listeners.push(() => {
      contents.removeListener("did-finish-load", loaded);
    });
    this.focus.bind(entry, restoreFocus);
    this.board.send("preview:navigation", this.navigation(entry.id));
    void contents.loadURL(url).catch(() => {
      if (this.current(entry)) this.focus.loadFailed(entry);
    });
    return entry;
  }
}
