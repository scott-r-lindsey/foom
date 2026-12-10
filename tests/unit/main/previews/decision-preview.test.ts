import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import type { PreviewHost } from "../../../../src/main/previews/host";
import type { PreviewPlacement } from "../../../../src/main/previews/placement";
import { PreviewRegistry } from "../../../../src/main/previews/registry";

const capture = vi.hoisted(() => ({
  options: vi.fn<(options: unknown) => void>(),
  open: vi.fn<(handler: () => unknown) => void>(),
  on: vi.fn<(event: string, handler: (...args: unknown[]) => void) => void>(),
  load: vi.fn<(url: string) => Promise<void>>(),
  page: vi.fn<
    () => Promise<{
      isEmpty: () => boolean;
      toDataURL: () => string;
      getSize?: () => { width: number; height: number };
      resize?: (size: { width: number; height: number }) => { toDataURL: () => string };
    }>
  >(),
  invalidate: vi.fn<() => void>(),
  isDestroyed: vi.fn(() => false),
  once: vi.fn<(event: string, handler: () => void) => void>(),
  off: vi.fn<(event: string, handler: unknown) => void>(),
  destroy: vi.fn(),
  unhandle: vi.fn(),
  documentUrl: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor(options: unknown) {
      capture.options(options);
    }
    webContents = {
      setWindowOpenHandler: capture.open,
      on: capture.on,
      loadURL: capture.load,
      capturePage: capture.page,
      isDestroyed: capture.isDestroyed,
      invalidate: capture.invalidate,
      once: capture.once,
      off: capture.off,
    };
    isDestroyed = () => false;
    destroy = capture.destroy;
  },
}));
vi.mock("../../../../src/main/previews/partition", () => ({
  createPartition: () => ({
    partition: { protocol: { unhandle: capture.unhandle } },
    setDocumentUrl: capture.documentUrl,
  }),
  previewPreferences: () => ({ sandbox: true, contextIsolation: true }),
}));

import {
  decisionPreview,
  decisionPreviewPlacement,
} from "../../../../src/main/previews/control-backend";

it("shares an open and its placement within one board and checkout identity", async () => {
  const root = { path: "/checkout", dev: 1n, ino: 2n };
  const registration = Promise.withResolvers<string>();
  const placement = Promise.withResolvers<"column">();
  const host = {
    decisionEntry: vi.fn<() => string | undefined>(),
    registry: new PreviewRegistry("unused"),
    close: vi.fn<PreviewHost["close"]>(),
    open: vi
      .fn<PreviewHost["open"]>()
      .mockReturnValueOnce(registration.promise)
      .mockResolvedValue("replaced-root"),
  };
  const place = vi
    .fn<PreviewPlacement["place"]>()
    .mockReturnValueOnce(placement.promise)
    .mockResolvedValue("existing");
  const secondHost = {
    ...host,
    open: vi.fn<PreviewHost["open"]>().mockResolvedValue("other-board"),
  };
  const open = decisionPreviewPlacement(
    new Map([
      [1, host],
      [2, secondHost],
    ]),
    new Map([
      [1, { place }],
      [2, { place: vi.fn<PreviewPlacement["place"]>().mockResolvedValue("column") }],
    ]),
  );

  const opening = open(1, root, "preview.html");
  expect(open(1, { ...root }, "preview.html")).toBe(opening);
  expect(host.open).toHaveBeenCalledExactlyOnceWith(root, "preview.html", "decision");
  registration.resolve("original");
  await Promise.resolve();
  expect(place).toHaveBeenCalledExactlyOnceWith("original");
  expect(open(1, root, "preview.html")).toBe(opening);
  await expect(open(1, { ...root, ino: 3n }, "preview.html")).resolves.toBe("replaced-root");
  await expect(open(2, root, "preview.html")).resolves.toBe("other-board");
  placement.resolve("column");
  await expect(opening).resolves.toBe("original");

  host.decisionEntry.mockReturnValue("original");
  await expect(open(1, root, "preview.html")).resolves.toBe("original");
  expect(place).toHaveBeenLastCalledWith("original");
  expect(host.open).toHaveBeenCalledTimes(2);
});

it("releases a refused decision opening so a later request can retry", async () => {
  const root = { path: "/checkout", dev: 1n, ino: 2n };
  const registry = new PreviewRegistry("unused");
  const host = {
    decisionEntry: vi.fn<() => string | undefined>(),
    registry,
    close: vi.fn((id: string) => {
      registry.records.delete(id);
      return Promise.resolve();
    }),
    open: vi
      .fn<PreviewHost["open"]>()
      .mockRejectedValueOnce(new Error("save failed"))
      .mockImplementation(() =>
        Promise.resolve(registry.add(root.path, "preview.html", "ready").id),
      ),
  };
  const place = vi
    .fn<PreviewPlacement["place"]>()
    .mockResolvedValueOnce("sidebar")
    .mockRejectedValueOnce(new Error("board reloaded"))
    .mockResolvedValueOnce("sidebar")
    .mockResolvedValue("existing");
  const open = decisionPreviewPlacement(new Map([[1, host]]), new Map([[1, { place }]]));

  await expect(open(2, root, "preview.html")).resolves.toBeNull();
  await expect(open(1, root, "preview.html")).rejects.toThrow("save failed");
  expect(place).not.toHaveBeenCalled();
  await expect(open(1, root, "preview.html")).resolves.toBeNull();
  expect(host.close).toHaveBeenCalledExactlyOnceWith("ready");
  expect(registry.records.has("ready")).toBe(false);
  await expect(open(1, root, "preview.html")).rejects.toThrow("board reloaded");
  expect(host.close).toHaveBeenCalledTimes(2);
  expect(registry.records.has("ready")).toBe(false);
  registry.add(root.path, "preview.html", "ready");
  for (let index = 1; index < 256; index++) registry.add(root.path, "preview.html");
  await expect(open(1, root, "preview.html")).resolves.toBeNull();
  host.decisionEntry.mockReturnValue("ready");
  await expect(open(1, root, "preview.html")).resolves.toBeNull();
  expect(host.close).toHaveBeenCalledTimes(2);
  expect(registry.records.has("ready")).toBe(true);
  await expect(open(1, root, "preview.html")).resolves.toBe("ready");
  expect(host.open).toHaveBeenCalledTimes(3);
});

it("normalizes validated PNG, JPEG and WebP at their natural size without opening a window", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-raster-"));
  try {
    const render = decisionPreview();
    const width = 580;
    const height = 380;
    const source = sharp({ create: { width, height, channels: 4, background: "#412680cd" } });
    for (const format of ["png", "jpeg", "webp"] as const) {
      const file = `panel.${format}`;
      const original = await source.clone().toFormat(format).toBuffer();
      await writeFile(join(root, file), original);
      const raster = await render(root, file);
      expect(raster).toMatch(/^data:image\/png;base64,/);
      const output = sharp(Buffer.from(raster?.split(",")[1] ?? "", "base64"));
      expect(await output.metadata()).toMatchObject({ width, height, format: "png" });
      const pixels = await output.ensureAlpha().raw().toBuffer();
      const expected = await sharp(original).ensureAlpha().raw().toBuffer();
      expect(pixels.equals(expected), `${format} pixel data`).toBe(true);
    }
    await writeFile(join(root, "invalid.png"), "<html>wrong type</html>");
    expect(await render(root, "invalid.png")).toBeNull();
    expect(capture.options).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { width: 1200, height: 600, resized: { width: 774, height: 387 } },
  { width: 1, height: 360_000, resized: { width: 1, height: 300_000 } },
])("reduces a $width × $height raster past the pixel cap", async ({ width, height, resized }) => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-raster-size-"));
  try {
    await sharp({ create: { width, height, channels: 4, background: "#412680cd" } })
      .png()
      .toFile(join(root, "large.png"));
    const raster = await decisionPreview()(root, "large.png");
    expect(raster).toMatch(/^data:image\/png;base64,/);
    expect(raster?.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    const output = sharp(Buffer.from(raster?.split(",")[1] ?? "", "base64"));
    expect(await output.metadata()).toMatchObject(resized);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("captures a contained read-only preview and releases the native window and protocol", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-preview-"));
  try {
    await writeFile(join(root, "preview.html"), "<p>Review this</p>");
    await writeFile(join(root, "refused.html"), "<p>Refused</p>");
    capture.load.mockResolvedValue(undefined);
    capture.page.mockResolvedValue({
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,AA==",
    });
    const render = decisionPreview();
    const rendering = render(root, "preview.html");
    expect(await rendering).toBe("data:image/png;base64,AA==");
    expect(capture.options.mock.lastCall?.[0]).toMatchObject({
      show: false,
      width: 1158,
      height: 760,
      webPreferences: { sandbox: true, contextIsolation: true, javascript: false, offscreen: true },
    });
    expect(capture.open.mock.lastCall?.[0]()).toEqual({ action: "deny" });
    for (const event of ["will-frame-navigate", "will-redirect"]) {
      const preventDefault = vi.fn();
      capture.on.mock.calls.find(([name]) => name === event)?.[1]({ preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    expect(capture.load.mock.lastCall?.[0]).toMatch(
      /^foom-preview:\/\/[a-f0-9]{32}\/preview.html$/,
    );
    expect(capture.documentUrl).toHaveBeenCalledWith(capture.load.mock.lastCall?.[0]);
    expect(capture.destroy).toHaveBeenCalledOnce();
    expect(capture.unhandle).toHaveBeenCalledWith("foom-preview");
    expect(await render(root, "missing.html")).toBeNull();
    capture.load.mockImplementationOnce(() => {
      capture.on.mock.calls.findLast(([name]) => name === "did-navigate")?.[1]({}, "", 403);
      return Promise.resolve();
    });
    expect(await render(root, "refused.html")).toBeNull();
    capture.load.mockRejectedValueOnce(new Error("initial load failed"));
    expect(await render(root, "preview.html")).toBeNull();
    capture.page.mockResolvedValueOnce({ isEmpty: () => true, toDataURL: () => "" });
    capture.isDestroyed.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(await render(root, "preview.html")).toBeNull();
    const oversized = "x".repeat(2 * 1024 * 1024 + 1);
    const resize = vi.fn(() => ({ toDataURL: (): string => "data:image/png;base64,AA==" }));
    const largeImage = {
      isEmpty: () => false,
      toDataURL: () => oversized,
      getSize: () => ({ width: 1158, height: 760 }),
      resize,
    };
    capture.page.mockResolvedValueOnce(largeImage);
    expect(await render(root, "preview.html")).toBe("data:image/png;base64,AA==");
    expect(resize).toHaveBeenCalledExactlyOnceWith({ width: 676, height: 443 });
    resize.mockReturnValueOnce({ toDataURL: () => oversized });
    capture.page.mockResolvedValueOnce(largeImage);
    expect(await render(root, "preview.html")).toBeNull();
    expect(capture.destroy).toHaveBeenCalledTimes(6);
    expect(capture.unhandle).toHaveBeenCalledTimes(6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("waits for paint before recopying a missing surface, including a paint during a pending copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-paint-"));
  try {
    await writeFile(join(root, "preview.html"), "<p>Review this</p>");
    const frame = { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AQ==" };
    const surface = Promise.withResolvers<typeof frame>();
    const copying = Promise.withResolvers<undefined>();
    capture.page
      .mockRejectedValueOnce(new Error("Current display surface not available for capture"))
      .mockImplementationOnce(() => {
        copying.resolve(undefined);
        return surface.promise;
      })
      .mockResolvedValueOnce(frame);
    const invalidate = Promise.withResolvers<undefined>();
    capture.invalidate.mockImplementationOnce(() => {
      invalidate.resolve(undefined);
    });
    const render = decisionPreview();
    const pending = render(root, "preview.html");
    await invalidate.promise;
    const paint = capture.on.mock.calls.findLast(([event]) => event === "paint")?.[1];
    expect(paint).toBeDefined();
    paint?.();
    await copying.promise;
    paint?.();
    surface.reject(new Error("Frame Gone"));
    await expect(pending).resolves.toBe(frame.toDataURL());
    expect(capture.off).toHaveBeenCalledWith("paint", paint);
    expect(capture.off).toHaveBeenCalledWith("destroyed", capture.once.mock.lastCall?.[1]);

    // Destruction wakes an unpainted window and releases the queue.
    capture.page.mockRejectedValueOnce(new Error("No surface"));
    capture.invalidate.mockImplementationOnce(() => {
      capture.isDestroyed.mockReturnValueOnce(true);
      capture.once.mock.lastCall?.[1]();
    });
    await expect(render(root, "preview.html")).resolves.toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("recovers a static surface that becomes capturable after the last paint", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-static-"));
  try {
    await writeFile(join(root, "preview.html"), "<p>Static document</p>");
    vi.useFakeTimers();
    const firstPaint = Promise.withResolvers<undefined>();
    capture.invalidate.mockImplementationOnce(() => {
      capture.on.mock.calls.findLast(([event]) => event === "paint")?.[1]();
      firstPaint.resolve(undefined);
    });
    capture.page.mockRejectedValue(new Error("No display surface"));
    const preview = decisionPreview()(root, "preview.html");
    await firstPaint.promise;
    await vi.advanceTimersByTimeAsync(4200);
    const attempts = capture.page.mock.calls.length;
    const frame = { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AQ==" };
    capture.page.mockResolvedValue(frame);
    await vi.advanceTimersByTimeAsync(300);
    expect(capture.page.mock.calls.length).toBeGreaterThan(attempts);
    await expect(preview).resolves.toBe(frame.toDataURL());
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it("cleans up a stalled retry at the deadline and ignores its late image", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-deadline-"));
  try {
    await writeFile(join(root, "first.html"), "<p>First</p>");
    await writeFile(join(root, "second.html"), "<p>Second</p>");
    vi.useFakeTimers();
    const frame = { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AQ==" };
    const lateFrame = { ...frame, isEmpty: vi.fn(() => false) };
    const stalled = Promise.withResolvers<typeof lateFrame>();
    const retrying = Promise.withResolvers<undefined>();
    capture.load.mockResolvedValue(undefined);
    capture.page
      .mockRejectedValueOnce(new Error("Current display surface not available for capture"))
      .mockImplementationOnce(() => {
        retrying.resolve(undefined);
        return stalled.promise;
      })
      .mockResolvedValueOnce(frame);
    capture.invalidate.mockImplementationOnce(() => {
      capture.on.mock.calls.findLast(([event]) => event === "paint")?.[1]();
    });
    const render = decisionPreview();
    const first = render(root, "first.html");
    await retrying.promise;
    const second = render(root, "second.html");
    const unhandleCount = capture.unhandle.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4999);
    expect(capture.unhandle).toHaveBeenCalledTimes(unhandleCount);
    expect(capture.load.mock.lastCall?.[0]).toMatch(/\/first.html$/);
    await vi.advanceTimersByTimeAsync(1);
    expect(capture.unhandle).toHaveBeenCalledTimes(unhandleCount + 1);
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBe(frame.toDataURL());
    expect(capture.load.mock.lastCall?.[0]).toMatch(/\/second.html$/);
    expect(capture.unhandle).toHaveBeenCalledTimes(unhandleCount + 2);

    stalled.resolve(lateFrame);
    await vi.advanceTimersByTimeAsync(0);
    expect(lateFrame.isEmpty).not.toHaveBeenCalled();
    expect(capture.unhandle).toHaveBeenCalledTimes(unhandleCount + 2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it("waits for a busy capture before rendering the next valid document", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-decision-preview-"));
  try {
    await writeFile(join(root, "first.html"), "<p>First</p>");
    await writeFile(join(root, "second.html"), "<p>Second</p>");
    const inLoad = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    capture.load.mockResolvedValue(undefined).mockImplementationOnce(() => {
      inLoad.resolve(undefined);
      return release.promise;
    });
    capture.page.mockResolvedValue({
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,AA==",
    });
    const render = decisionPreview();
    const first = render(root, "first.html");
    await inLoad.promise;
    const second = render(root, "second.html");
    const others = Array.from({ length: 14 }, () => render(root, "second.html"));
    await expect(render(root, "second.html")).resolves.toBeNull();
    release.resolve(undefined);
    await expect(first).resolves.toMatch(/^data:image\/png/);
    await expect(second).resolves.toMatch(/^data:image\/png/);
    await Promise.all(others);
    expect(capture.load.mock.lastCall?.[0]).toMatch(/\/second.html$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
