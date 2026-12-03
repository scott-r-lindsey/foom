import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { BrowserWindow } from "electron";
import {
  canonicalRoot,
  documentPathname,
  resolveDocument,
  type CanonicalRoot,
} from "./contained-files";
import { createPartition, previewPreferences } from "./partition";
import type { PreviewBackend } from "../control/previews";
import { ControlError } from "../../shared/control-validation";
import type { PreviewHost } from "./host";
import type { PreviewPlacement } from "./placement";

const DECISION_CAPTURE_RETRY_MS = 100;
const DECISION_PNG_LIMIT = 2 * 1024 * 1024;
// Leave room for RGBA pixels, PNG overhead and base64 at high image entropy.
const DECISION_FALLBACK_PIXELS = 300_000;

/** Main selects the opener's board. Registration stays lazy until its tile reports bounds. */
export function previewBackend(
  hosts: ReadonlyMap<
    number,
    Pick<PreviewHost, "open" | "close" | "visible" | "registry" | "placed">
  >,
  placements: ReadonlyMap<number, Pick<PreviewPlacement, "place">>,
  board: (terminalId: string) => number | undefined,
  agent: (terminalId: string) => string = () => "agent",
): PreviewBackend {
  return {
    open: async (actor, preview, sidebar) => {
      const existing = [...hosts.entries()].find(([, host]) =>
        host.registry.records.has(preview.previewId),
      );
      if (existing)
        return sidebar
          ? "sidebar"
          : (placements.get(existing[0])?.place(preview.previewId) ?? "sidebar");
      const windowId = board(actor.terminalId);
      if (windowId === undefined) throw new ControlError("unavailable");
      const host = hosts.get(windowId);
      if (!host) throw new ControlError("unavailable");
      if (host.registry.records.size >= 256) throw new ControlError("capacity");
      await host.open(preview.worktree, preview.path, {
        id: preview.previewId,
        openedBy: { terminalId: actor.terminalId, agent: agent(actor.terminalId) },
      });
      return sidebar
        ? "sidebar"
        : (placements.get(windowId)?.place(preview.previewId) ?? "sidebar");
    },
    close: async (id) => {
      const host = [...hosts.values()].find((host) => host.registry.records.has(id));
      if (host) await host.close(id);
    },
    visible: (id) => [...hosts.values()].some((host) => host.visible(id)),
    has: (id) => [...hosts.values()].some((host) => host.registry.records.has(id)),
  };
}

/** Decision paths may only resolve within the checkout recorded on the post. */
export async function resolveDecisionDocument(root: string, path: string) {
  const expected = canonicalRoot(root);
  const document = await resolveDocument(join(root, path), true);
  return document.status === 200 &&
    document.root.path === expected.path &&
    document.root.dev === expected.dev &&
    document.root.ino === expected.ino
    ? document
    : null;
}

/** Share registration and placement while the same decision document is opening. */
export function decisionPreviewPlacement(
  hosts: ReadonlyMap<number, Pick<PreviewHost, "decisionEntry" | "open" | "close" | "registry">>,
  placements: ReadonlyMap<number, Pick<PreviewPlacement, "place">>,
) {
  const pending = new Map<string, Promise<string | null>>();
  return (windowId: number, root: CanonicalRoot, relativePath: string): Promise<string | null> => {
    const host = hosts.get(windowId);
    const placement = placements.get(windowId);
    if (!host || !placement) return Promise.resolve(null);
    const key = JSON.stringify([
      windowId,
      root.path,
      String(root.dev),
      String(root.ino),
      relativePath,
    ]);
    const opening = pending.get(key);
    if (opening) return opening;
    const result = (async () => {
      const existing = host.decisionEntry(root, relativePath);
      if (!existing && host.registry.records.size >= 256) return null;
      const id = existing ?? (await host.open(root, relativePath, "decision"));
      let placed = false;
      try {
        placed = (await placement.place(id)) !== "sidebar";
        return placed ? id : null;
      } finally {
        if (!placed && !existing && host.registry.records.has(id)) await host.close(id);
      }
    })().finally(() => {
      pending.delete(key);
    });
    pending.set(key, result);
    return result;
  };
}

async function captureDecisionFrame(
  contents: Electron.WebContents,
  signal: AbortSignal,
): Promise<Electron.NativeImage | null> {
  let wake: (() => void) | undefined;
  const changed = () => wake?.();
  let stopCopy: ((value: undefined) => void) | undefined;
  const stopped = new Promise<undefined>((resolve) => {
    stopCopy = resolve;
  });
  const stop = () => {
    stopCopy?.(undefined);
    changed();
  };
  contents.on("paint", changed);
  contents.once("destroyed", stop);
  signal.addEventListener("abort", stop, { once: true });
  try {
    let requestedPaint = false;
    while (!signal.aborted && !contents.isDestroyed()) {
      // Arm before copying: a compositor frame may arrive during the native call.
      const nextAttempt = new Promise<void>((resolve) => {
        wake = resolve;
      });
      // Destroying the WebContents can leave a native copy pending indefinitely.
      const image = await Promise.race([contents.capturePage().catch(() => null), stopped]);
      if (image === undefined) break;
      if (image && !image.isEmpty()) return image;
      if (contents.isDestroyed()) break;
      if (!requestedPaint) {
        requestedPaint = true;
        contents.invalidate();
      }
      // A paint can replay an old bitmap, so always recopy the surface.
      // Static documents may never paint again after a failed copy.
      const retry = setTimeout(changed, DECISION_CAPTURE_RETRY_MS);
      await nextAttempt;
      clearTimeout(retry);
    }
    return null;
  } finally {
    contents.off("paint", changed);
    contents.off("destroyed", stop);
    signal.removeEventListener("abort", stop);
  }
}

/** Only this raster leaves the preview partition. The board never embeds active content. */
export function decisionPreview() {
  let pending = 0;
  let queue = Promise.resolve();
  const capture = async (root: string, path: string): Promise<string | null> => {
    try {
      const document = await resolveDecisionDocument(root, path);
      if (!document) return null;
      const id = randomBytes(16).toString("hex");
      const { partition, setDocumentUrl } = createPartition(
        { id, worktree: document.root.path, relativePath: document.relative, network: false },
        document.root,
        undefined,
        true,
      );
      let window: BrowserWindow | undefined;
      const controller = new AbortController();
      const deadline = setTimeout(() => {
        controller.abort();
        if (window && !window.isDestroyed()) window.destroy();
      }, 5000);
      try {
        window = new BrowserWindow({
          show: false,
          width: 1200,
          height: 607,
          useContentSize: true,
          webPreferences: {
            ...previewPreferences(partition),
            offscreen: true,
            javascript: false,
            devTools: false,
          },
        });
        const contents = window.webContents;
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.on("will-frame-navigate", (event) => {
          event.preventDefault();
        });
        contents.on("will-redirect", (event) => {
          event.preventDefault();
        });
        const navigation = { refused: false };
        contents.on("did-navigate", (_event, _url, status) => {
          if (status >= 400) navigation.refused = true;
        });
        const url = `foom-preview://${id}${documentPathname(document.relative)}`;
        setDocumentUrl(url);
        await contents.loadURL(url);
        if (navigation.refused) return null;
        const image = await captureDecisionFrame(contents, controller.signal);
        if (!image) return null;
        const png = image.toDataURL();
        if (png.length <= DECISION_PNG_LIMIT) return png;
        const { width, height } = image.getSize();
        const scale = Math.min(1, Math.sqrt(DECISION_FALLBACK_PIXELS / (width * height)));
        const fallback = image
          .resize({
            width: Math.max(1, Math.floor(width * scale)),
            height: Math.max(1, Math.floor(height * scale)),
          })
          .toDataURL();
        return fallback.length <= DECISION_PNG_LIMIT ? fallback : null;
      } finally {
        clearTimeout(deadline);
        if (window && !window.isDestroyed()) window.destroy();
        partition.protocol.unhandle("foom-preview");
      }
    } catch {
      return null;
    }
  };
  return (root: string, path: string): Promise<string | null> => {
    if (pending >= 16) return Promise.resolve(null);
    pending++;
    const result = queue.then(() => capture(root, path));
    queue = result.then(() => {
      pending--;
    });
    return result;
  };
}
