import { ApplicationError } from "../../shared/application-errors";
import { PreviewTransfer } from "./preview-transfer";
import { PreviewViewLifecycle } from "./preview-view-lifecycle";
import { PreviewFocus } from "./preview-focus";
import { PreviewSnapshots } from "./preview-snapshots";
import type { HostedPreview } from "./hosted-preview";
import { join } from "node:path";
import { shell } from "electron";
import type { BrowserWindow, WebContents } from "electron";
import type { PreviewBounds, PreviewCover, PreviewRecord } from "../../shared/previews";
import {
  canonicalRoot,
  documentWithin,
  documentPathname,
  openDocument,
  openInside,
  resolveDocument,
  type CanonicalRoot,
} from "./contained-files";
import type { DialogContent } from "../../shared/confirmation";
import { externalLink } from "./policy";
import type { PreviewRegistry } from "./registry";
import { previewPath } from "./registry";

/** One host per board window. No page or IPC capability can focus a preview. */
export class PreviewHost {
  private readonly transfer: PreviewTransfer;
  private closing = false;
  private disposal: Promise<void> | undefined;
  private disposalNeedsSave = false;
  private readonly tiled = new Set<string>();
  private readonly hosted = new Map<string, HostedPreview>();
  private readonly confirmations = new Map<string, AbortController>();
  get watcherCount(): number {
    return this.lifecycle.watcherCount;
  }
  private readonly lifecycle: PreviewViewLifecycle;
  private readonly focus: PreviewFocus;
  private readonly snapshots: PreviewSnapshots;
  private readonly board: WebContents;
  private decisionsCovered = false;
  private disposed = false;
  constructor(
    private readonly window: BrowserWindow,
    readonly registry: PreviewRegistry,
    private readonly validateRoot: (root: string, relativePath: string) => Promise<void>,
    private readonly changed: () => void,
    private readonly confirm: (
      content: DialogContent,
      signal: AbortSignal,
    ) => Promise<boolean> = () => Promise.resolve(false),
    private readonly bundledRoot?: string,
    placeMoved: (id: string) => void = () => {},
  ) {
    this.board = window.webContents;
    this.snapshots = new PreviewSnapshots(
      this.board,
      this.hosted,
      () => this.closed(),
      (entry) => {
        this.applyBounds(entry);
      },
    );
    this.focus = new PreviewFocus(
      window,
      () => this.hosted.values(),
      () => this.snapshots.covered,
      (entry) => {
        this.snapshots.schedule(entry);
      },
    );
    this.lifecycle = new PreviewViewLifecycle(
      this.board,
      this.hosted,
      (entry) => this.hosted.set(entry.id, entry),
      (entry) => {
        if (this.hosted.get(entry.id) === entry) this.hosted.delete(entry.id);
      },
      () => this.closed(),
      (entry) => {
        this.detach(entry);
      },
      (entry) => {
        this.applyBounds(entry);
      },
      (record, entry, url) => this.openExternal(record, entry, url),
      this.focus,
      this.snapshots,
    );
    this.transfer = new PreviewTransfer({
      registry,
      disposed: () => this.disposed,
      closed: () => this.closed(),
      boardDestroyed: () => this.board.isDestroyed(),
      bounds: (id) => this.hosted.get(id)?.bounds,
      validateRecord: (record) => this.validateRecord(record),
      release: (id) => this.release(id),
      changed,
      close: (id) => this.close(id),
      updateBounds: (record, bounds) => {
        this.updateBounds(record, bounds);
      },
      landing: (id) => {
        this.landing(id);
      },
      placeMoved,
    });
    window.on("resize", this.refresh);
  }
  readonly refresh = () => {
    for (const entry of this.hosted.values()) {
      this.applyBounds(entry);
      this.snapshots.schedule(entry);
    }
  };
  private closed(): boolean {
    return this.disposed || this.closing;
  }
  async restore(): Promise<void> {
    await this.registry.load();
    for (const record of [...this.registry.records.values()]) {
      if (this.closed()) return;
      try {
        await this.validateRecord(record);
      } catch {
        this.registry.records.delete(record.id);
      }
    }
    if (!this.closed()) await this.registry.save();
  }
  async openFile(chosen: string): Promise<string> {
    const target = await resolveDocument(chosen, true);
    if (target.status !== 200) this.refuseOpen(target, chosen);
    return this.register(target.root, target.relative);
  }

  private refuseOpen(file: { status: number; reason: string }, name: string): never {
    if (
      file.reason === "invalid-image" ||
      (file.status === 413 && /\.(png|jpe?g|webp)$/i.test(name))
    )
      throw new ApplicationError("preview-image-invalid");
    if (file.status === 404) throw new ApplicationError("preview-file-unreadable");
    throw new Error("Preview file unavailable");
  }

  async open(
    worktree: string | CanonicalRoot,
    relativePath: string,
    source?: "decision" | { id: string; openedBy?: PreviewRecord["openedBy"] },
  ): Promise<string> {
    if (!previewPath(relativePath)) throw new Error("Invalid preview path");
    if (this.closed()) throw new Error("Preview host closed");
    const root = typeof worktree === "string" ? canonicalRoot(worktree) : worktree;
    const file = await openDocument(root, documentPathname(relativePath));
    if (file.status !== 200) this.refuseOpen(file, relativePath);
    return this.register(root, relativePath, source);
  }

  decisionEntry(root: CanonicalRoot, relativePath: string): string | undefined {
    for (const record of this.registry.records.values()) {
      if (
        this.transfer.isMoving(record.id) ||
        record.worktree !== root.path ||
        record.relativePath !== relativePath ||
        record.agentOpened ||
        record.network
      )
        continue;
      const entry = this.hosted.get(record.id);
      if (
        entry &&
        entry.root.path === root.path &&
        entry.root.dev === root.dev &&
        entry.root.ino === root.ino &&
        this.lifecycle.showsUrl(
          entry,
          `foom-preview://${record.id}${documentPathname(relativePath)}`,
        )
      )
        return record.id;
    }
    return undefined;
  }

  private async register(
    root: CanonicalRoot,
    relativePath: string,
    source?: "decision" | { id: string; openedBy?: PreviewRecord["openedBy"] },
  ): Promise<string> {
    await this.validateRoot(root.path, relativePath);
    if (this.closed()) throw new Error("Preview host closed");
    const agent = typeof source === "object" ? source : undefined;
    const record = this.registry.add(root.path, relativePath, agent?.id);
    if (source === "decision") record.decisionOpened = true;
    if (agent) {
      record.agentOpened = true;
      if (agent.openedBy) record.openedBy = agent.openedBy;
    }
    try {
      await this.registry.save();
      await this.validateRoot(root.path, relativePath);
      if (this.closed() || !this.registry.records.has(record.id))
        throw new Error("Preview host closed");
      if (!agent) this.lifecycle.create(record, root);
    } catch (error) {
      this.registry.records.delete(record.id);
      await this.registry.save();
      throw error;
    }
    this.changed();
    return record.id;
  }
  /** Fixed bundled capability. It cannot be selected by a file-path IPC request. */
  async openManual(): Promise<string> {
    if (!this.bundledRoot || this.closed()) throw new Error("Manual unavailable");
    const existing = [...this.registry.records.values()].find(
      (record) => record.bundled === "manual",
    );
    if (existing) return existing.id;
    const root = canonicalRoot(this.bundledRoot);
    const file = await openInside(root, "/manual.html");
    if (file.status !== 200) throw new Error("Manual unavailable");
    await file.handle.close();
    if (this.closed()) throw new Error("Manual unavailable");
    const concurrent = [...this.registry.records.values()].find(
      (record) => record.bundled === "manual",
    );
    if (concurrent) return concurrent.id;
    const record = this.registry.add("foom:manual", "manual.html");
    record.bundled = "manual";
    this.lifecycle.create(record, root);
    this.changed();
    return record.id;
  }
  focusManual(id: string): void {
    const entry = this.hosted.get(id);
    if (!entry || this.registry.records.get(id)?.bundled !== "manual") return;
    this.focus.requestManual(id);
    this.applyBounds(entry);
  }
  private root(record: PreviewRecord): CanonicalRoot {
    if (record.bundled === "manual") {
      if (!this.bundledRoot) throw new Error("Manual unavailable");
      return canonicalRoot(this.bundledRoot);
    }
    return canonicalRoot(record.worktree);
  }
  private validateRecord(record: PreviewRecord): Promise<void> {
    return record.bundled === "manual" && this.bundledRoot
      ? Promise.resolve()
      : this.validateRoot(record.worktree, record.relativePath);
  }
  private detach(entry: HostedPreview) {
    if (entry.attached && !this.window.isDestroyed())
      this.window.contentView.removeChildView(entry.view);
    entry.attached = false;
    this.focus.detach(entry);
  }
  private applyBounds(entry: HostedPreview) {
    // Native destruction can lag close; released/replaced views must never reattach.
    if (
      this.closed() ||
      !this.lifecycle.current(entry) ||
      this.board.isDestroyed() ||
      entry.view.webContents.isDestroyed()
    )
      return;
    const zoom = this.board.getZoomFactor();
    const { width, height } = this.window.getContentBounds();
    const x = Math.min(width, Math.max(0, Math.round(entry.bounds.x * zoom)));
    const y = Math.min(height, Math.max(0, Math.round(entry.bounds.y * zoom)));
    const bounds = {
      x,
      y,
      width: Math.min(width - x, Math.max(0, Math.round(entry.bounds.width * zoom))),
      height: Math.min(height - y, Math.max(0, Math.round(entry.bounds.height * zoom))),
    };
    entry.view.setBounds(bounds);
    entry.view.webContents.setZoomFactor(zoom);
    // The decision stepper grants snapshot grace only to a live native child.
    const obscured =
      (this.decisionsCovered && (!entry.attached || !entry.view.getVisible())) ||
      this.snapshots.obscured(entry);
    const visible = !obscured && entry.bounds.visible && bounds.width > 0 && bounds.height > 0;
    entry.view.setVisible(visible);
    if (!visible) {
      this.focus.hidden(entry);
      // Overlay covers only hide: keep the native child attached on X11.
      if (!entry.bounds.visible) this.detach(entry);
    } else if (entry.loaded && !entry.attached) {
      this.window.contentView.addChildView(entry.view);
      entry.attached = true;
      this.transfer.forgetIncoming(entry.id);
      this.focus.attached(entry);
    }
    if (visible) this.focus.visible(entry);
  }

  private landing(id: string): void {
    const record = this.registry.records.get(id);
    if (!record || this.closed() || this.transfer.isMoving(id) || this.board.isDestroyed()) return;
    // Keep the sidebar reachable even when the board has not supplied tile geometry.
    const zoom = this.board.getZoomFactor();
    const { width, height } = this.window.getContentBounds();
    const x = Math.min(300, width / zoom / 2);
    this.updateBounds(record, {
      x,
      y: 40,
      width: width / zoom - x,
      height: Math.max(1, height / zoom - 40),
      visible: true,
    });
  }
  placed(id: string, visible: boolean): void {
    if (visible && this.registry.records.has(id)) this.tiled.add(id);
  }
  visible(id: string): boolean {
    return this.tiled.has(id);
  }
  bounds(id: string, bounds: PreviewBounds): void {
    const record = this.registry.records.get(id);
    if (!record || this.closed()) throw new Error("Unknown preview ID");
    if (this.transfer.isMoving(id)) return;
    this.updateBounds(record, bounds);
  }
  private updateBounds(record: PreviewRecord, bounds: PreviewBounds): void {
    const { id } = record;
    if (bounds.visible) this.tiled.add(id);
    if (!bounds.visible && !this.hosted.has(id)) return;
    const entry = this.hosted.get(id) ?? this.lifecycle.create(record, this.root(record));
    const resized = entry.bounds.width !== bounds.width || entry.bounds.height !== bounds.height;
    entry.bounds = bounds;
    if (!bounds.visible) {
      this.snapshots.invalidate(entry);
      this.focus.deselect(entry);
    }
    if (resized) this.snapshots.schedule(entry);
    this.applyBounds(entry);
    this.snapshots.publish();
  }
  painted(id: string, version: number): void {
    this.snapshots.painted(id, version);
  }
  cover(covered: PreviewCover): Promise<void> {
    this.decisionsCovered = covered === "decisions";
    return this.snapshots.cover(Boolean(covered));
  }
  private async review(record: PreviewRecord, content: DialogContent): Promise<boolean> {
    if (this.disposed || !this.registry.records.has(record.id) || this.confirmations.has(record.id))
      return false;
    const controller = new AbortController();
    this.confirmations.set(record.id, controller);
    try {
      return (
        (await this.confirm(content, controller.signal)) &&
        !controller.signal.aborted &&
        !this.closed() &&
        this.registry.records.get(record.id) === record
      );
    } catch {
      return false;
    } finally {
      if (this.confirmations.get(record.id) === controller) this.confirmations.delete(record.id);
    }
  }
  private canReviewExternal(entry: HostedPreview, decision: boolean): boolean {
    return !this.decisionsCovered && this.lifecycle.current(entry) && (!decision || entry.attached);
  }
  private async openExternal(
    record: PreviewRecord,
    entry: HostedPreview,
    url: string,
  ): Promise<void> {
    const decision = record.decisionOpened === true;
    if (
      !this.canReviewExternal(entry, decision) ||
      (decision && !entry.view.getVisible()) ||
      !externalLink(url)
    )
      return;
    if (
      (await this.review(record, {
        title: "Open this link?",
        accept: "Open in browser",
        glyph: "link",
        subject: record.relativePath,
        facts: [{ label: "URL", value: url, mono: true }],
      })) &&
      this.registry.records.get(record.id) === record &&
      !this.closed() &&
      this.canReviewExternal(entry, decision)
    ) {
      await shell.openExternal(url).catch(() => {});
    }
  }
  navigation(id: string) {
    if (this.closed() || !this.registry.records.has(id)) throw new Error("Unknown preview ID");
    return this.lifecycle.navigation(id);
  }
  travel(id: string, direction: "back" | "forward"): Promise<void> {
    this.navigation(id);
    return this.lifecycle.travel(id, direction);
  }
  reload(id: string): Promise<void> {
    if (this.closed() || !this.registry.records.has(id)) throw new Error("Unknown preview ID");
    return this.lifecycle.reload(id);
  }
  reloadFocused(): void {
    if (this.closed() || this.snapshots.covered || !this.window.isFocused()) return;
    const entry = [...this.hosted.values()].find(
      (entry) =>
        entry.attached &&
        this.focus.owns(entry.view.webContents) &&
        entry.view.webContents.isFocused(),
    );
    if (entry) void this.reload(entry.id);
  }
  async network(id: string, enabled: boolean): Promise<void> {
    const record = this.registry.records.get(id);
    if (!record || this.closed()) throw new Error("Unknown preview ID");
    if (record.bundled) throw new Error("Bundled previews have no network access");
    if (record.network === enabled) return;
    if (
      enabled &&
      !(await this.review(record, {
        title: "Allow network for this preview?",
        accept: "Allow network",
        glyph: "shield",
        subject: record.relativePath,
        detail: "This page can send files from its preview root to the internet",
      }))
    )
      return;
    if (this.registry.records.get(id) !== record || this.closed()) return;
    record.network = enabled;
    this.changed();
    const entry = this.hosted.get(id);
    if (entry) {
      await entry.partition.closeAllConnections();
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.reload();
    }
  }
  /** Keep the ID discoverable until native cleanup finishes, then transfer it atomically.
   * A destination without board geometry receives a native landing view after five seconds. */
  moveTo(id: string, target: PreviewHost, committed?: () => void): Promise<void> {
    return this.transfer.moveTo(id, target.transfer, false, committed);
  }
  async close(id: string): Promise<void> {
    if (this.closed()) throw new Error("Preview host closed");
    const closingTransfer = this.transfer.followClose(id);
    if (closingTransfer && (await closingTransfer)) return;
    if (this.closed()) throw new Error("Preview host closed");
    this.transfer.forgetIncoming(id);
    if (!this.registry.records.delete(id)) throw new Error("Unknown preview ID");
    await this.release(id);
    await this.registry.save();
    // Shutdown frees views without publishing a transient empty inventory to the board.
    if (!this.closed()) this.changed();
  }
  private async release(id: string): Promise<void> {
    this.focus.forgetManual(id);
    this.tiled.delete(id);
    this.confirmations.get(id)?.abort();
    await this.lifecycle.release(id);
  }
  async closeWorktree(worktree: string): Promise<void> {
    for (const record of [...this.registry.records.values()]) {
      if (record.bundled) continue;
      if (
        this.registry.records.has(record.id) &&
        documentWithin(worktree, join(record.worktree, record.relativePath))
      )
        await this.close(record.id);
    }
  }
  async reconcile(): Promise<void> {
    for (const record of [...this.registry.records.values()]) {
      try {
        await this.validateRecord(record);
      } catch {
        if (this.registry.records.has(record.id)) await this.close(record.id);
      }
    }
  }
  dispose(persist: boolean, replacement?: () => Promise<PreviewHost | undefined>): Promise<void> {
    this.disposal ??= this.finishDispose(persist, replacement).catch((error: unknown) => {
      this.disposal = undefined;
      throw error;
    });
    return this.disposal;
  }
  private async finishDispose(
    persist: boolean,
    replacement?: () => Promise<PreviewHost | undefined>,
  ): Promise<void> {
    this.closing = true;
    if (!this.disposed) {
      if (!persist)
        await this.transfer.recover(
          replacement ? async () => (await replacement())?.transfer : undefined,
        );
      this.disposed = true;
      this.snapshots.dispose();
      this.focus.dispose();
      this.window.removeListener("resize", this.refresh);
      this.disposalNeedsSave = persist || this.registry.records.size > 0;
      // Keep the quit snapshot in memory until the registry write succeeds.
      // Do not write an empty or partial registry while releasing native views.
      for (const [id, record] of this.registry.records) {
        const save =
          persist &&
          !record.bundled &&
          (this.transfer.isIncoming(id) || !record.agentOpened || this.visible(id));
        this.transfer.forgetIncoming(id);
        this.confirmations.get(id)?.abort();
        if (save) {
          const stored = { ...record };
          delete stored.agentOpened;
          delete stored.openedBy;
          this.registry.records.set(id, stored);
        } else this.registry.records.delete(id);
      }
    }
    for (const id of this.hosted.keys()) await this.release(id);
    if (this.disposalNeedsSave) await this.registry.save();
  }
}
