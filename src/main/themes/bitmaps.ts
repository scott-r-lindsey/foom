import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { inspectThemeFolder, readThemeFile, themeDirectoryIdentity } from "../theme-directory";
import { dirname, join } from "node:path";
import { readableArtwork } from "../image-decode-contrast";
import { IMAGE_BYTES } from "../../shared/image-paste";
import { colorDistance, mixThemeColors } from "../../shared/theme-colors";
import { ImageDecodeRejection, themeBitmapSlots } from "../../shared/theme-bitmaps";
import {
  ThemeValidationError,
  themeFileLimit,
  validThemeFolder,
} from "../../shared/theme-validation";
import type {
  DecodedThemeBitmap,
  ThemeBitmapAsset,
  ThemeBitmapSlot,
  ThemeBitmapSnapshot,
  ThemeBitmapStyle,
  ThemeBitmapWarningSource,
} from "../../shared/theme-bitmap";
import type { InterfaceGradient, InterfaceTheme } from "../../shared/interface-theme";
import type { ParsedThemeFile, ThemeDiagnostic } from "../../shared/theme-file";

interface BitmapPiece {
  source: string;
  png: Uint8Array;
  style: ThemeBitmapStyle;
}

function identifyPieces(
  pieces: readonly BitmapPiece[],
  previous: readonly ThemeBitmapAsset[] = [],
): ThemeBitmapAsset[] {
  const remaining = new Set(previous);
  const match = (piece: BitmapPiece, exact: boolean) => {
    for (const asset of remaining) {
      const { id, ...style } = asset.paint;
      if (asset.source !== piece.source || (exact && !isDeepStrictEqual(style, piece.style)))
        continue;
      remaining.delete(asset);
      return id;
    }
  };
  // Reserve every unchanged placement before matching entries whose placement changed.
  const unchanged = pieces.map((piece) => match(piece, true));
  return pieces.map((piece, index) => ({
    source: piece.source,
    png: piece.png,
    paint: {
      id: unchanged[index] ?? match(piece, false) ?? randomBytes(32).toString("hex"),
      ...piece.style,
    },
  }));
}

function bitmapDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function gradientBackgrounds(
  fallback: string,
  gradient: InterfaceGradient | undefined,
  steps: number,
) {
  const backgrounds = new Set([fallback]);
  for (const [index, [color]] of (gradient?.stops ?? []).entries()) {
    backgrounds.add(color);
    const next = gradient?.stops[index + 1]?.[0];
    if (next)
      for (let step = 1; step < steps; step++)
        backgrounds.add(mixThemeColors(color, next, step / steps));
  }
  return [...backgrounds];
}

function contrastPaints(theme: InterfaceTheme, slot: ThemeBitmapSlot) {
  const { colors, areas } = theme;
  if (slot === "sidebar") return undefined;
  if (slot === "tile-header") {
    const header = { ...colors, ...(areas?.["tile-headers"] ?? areas?.tiles) };
    const gradient = areas?.["tile-headers"]?.gradient;
    if (gradient)
      return gradientBackgrounds(header.bg, gradient, 255).flatMap((background) => [
        { background, ink: header.muted },
        { background, ink: header.ink },
      ]);
    const focus = mixThemeColors(header.surface, header.highlight ?? header.accent, 0.1);
    const arrival = mixThemeColors(header.surface, header.accent, 0.22);
    return [
      { background: header.surface, ink: header.muted },
      { background: focus, ink: header.ink },
      { background: arrival, ink: header.ink },
      { background: arrival, ink: header.muted },
    ];
  }
  const board = { ...colors, ...areas?.board };
  return gradientBackgrounds(board.bg, board.gradient, 4).map((background) => ({
    background,
    ink: board.muted,
  }));
}

export class ThemeBitmaps {
  private readonly cancel = new AbortController();
  private readonly decoded = new Map<string, Promise<DecodedThemeBitmap> | number>();

  constructor(
    private readonly directory: string,
    private readonly normalize: (
      bytes: Uint8Array,
      signal: AbortSignal,
    ) => Promise<DecodedThemeBitmap>,
  ) {}

  async loadBuiltin(
    folder: string,
    parsed: Extract<ParsedThemeFile, { kind: "theme" }>,
    previous?: ThemeBitmapSnapshot,
    signal?: AbortSignal,
  ): Promise<ThemeBitmapSnapshot> {
    const snapshot = await this.load(folder, parsed, previous, signal);
    const diagnostic = snapshot.diagnostics[0];
    if (diagnostic)
      throw new ThemeValidationError(`${diagnostic.path} (${diagnostic.file})`, diagnostic.reason);
    return snapshot;
  }

  async load(
    folder: string,
    parsed: Extract<ParsedThemeFile, { kind: "theme" }>,
    previous?: ThemeBitmapSnapshot,
    request?: AbortSignal,
  ): Promise<ThemeBitmapSnapshot> {
    const signal = request ? AbortSignal.any([request, this.cancel.signal]) : this.cancel.signal;
    signal.throwIfAborted();
    const diagnostics: ThemeDiagnostic[] = [];
    const warningSources: ThemeBitmapWarningSource[] = [];
    const slots: ThemeBitmapSnapshot["slots"] = {};
    const directory = await this.folder(folder).catch((error: unknown) =>
      error instanceof ThemeValidationError ? error.reason : "image-unavailable",
    );
    for (const slot of themeBitmapSlots) {
      const pieces = parsed.images?.[slot];
      if (!pieces) continue;
      const path = `$.images.${slot}`;
      const report = (file: string, reason: ThemeDiagnostic["reason"]) => {
        diagnostics.push({ file, path, reason, severity: "error" });
      };
      if (typeof directory === "string") {
        report("theme.json", directory);
        continue;
      }
      const { colors: globalColors, areas } = parsed.theme;
      const headerArea = areas?.["tile-headers"] ?? areas?.tiles;
      const overrides =
        slot === "empty"
          ? [areas?.board, areas?.tiles, areas?.["tile-headers"]]
          : [slot === "tile-header" ? headerArea : areas?.sidebar];
      const palettes = [globalColors, ...overrides.map((area) => ({ ...globalColors, ...area }))];
      const paints = contrastPaints(parsed.theme, slot);
      const assets: BitmapPiece[] = [];
      for (const { file, ...style } of pieces) {
        signal.throwIfAborted();
        let bytes: Buffer;
        try {
          bytes = await readThemeFile(directory, file, IMAGE_BYTES, false);
        } catch (error) {
          report(file, error instanceof ThemeValidationError ? error.reason : "image-unavailable");
          continue;
        }
        const source = bitmapDigest(bytes);
        let bitmap: DecodedThemeBitmap;
        try {
          bitmap = await this.decode(source, bytes, signal);
        } catch {
          signal.throwIfAborted();
          report(file, "image-format");
          continue;
        }
        const { colors, png } = bitmap;
        if (
          colors.some((color) =>
            palettes.some((palette) =>
              [
                palette.attention,
                palette["attention-ink"],
                palette.failed,
                palette["failed-ink"],
              ].some((status) => colorDistance(color, status) < 40),
            ),
          )
        ) {
          warn("image-status-color");
        }
        if (paints && !readableArtwork(bitmap.sample, { ...style, paints })) warn("image-contrast");
        function warn(reason: "image-status-color" | "image-contrast") {
          const warning = { file, path, reason, severity: "warning" } as const;
          diagnostics.push(warning);
          warningSources.push({ file, digest: source, warning });
        }
        assets.push({ source: JSON.stringify([file, source]), style, png });
      }
      if (assets.length) slots[slot] = identifyPieces(assets, previous?.slots[slot]);
    }
    signal.throwIfAborted();
    return { slots, diagnostics, warningSources };
  }

  /** Check only previously warned sources. Inactive artwork never enters the decoder. */
  async verifyWarnings(
    folder: string,
    sources: readonly ThemeBitmapWarningSource[],
  ): Promise<ThemeDiagnostic[]> {
    const directory = await this.folder(folder).catch(() => undefined);
    if (!directory) return [];
    const digests = new Map<string, string>();
    for (const { file } of sources) {
      if (digests.has(file)) continue;
      try {
        digests.set(file, bitmapDigest(await readThemeFile(directory, file, IMAGE_BYTES, false)));
      } catch {
        digests.set(file, "");
      }
    }
    return sources.flatMap(({ file, digest, warning }) =>
      digests.get(file) === digest ? [warning] : [],
    );
  }

  private async folder(name: string) {
    if (!validThemeFolder(name)) throw new ThemeValidationError("$", "unsafe-file");
    const config = await themeDirectoryIdentity(dirname(this.directory));
    const catalog = await themeDirectoryIdentity(this.directory, config);
    const folder = await themeDirectoryIdentity(join(this.directory, name), catalog);
    await inspectThemeFolder(folder);
    return folder;
  }

  private decode(
    source: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<DecodedThemeBitmap> {
    signal.throwIfAborted();
    const cached = this.decoded.get(source);
    if (typeof cached === "number") {
      if (performance.now() < cached)
        return Promise.reject(new Error("Image decode retry deferred"));
      this.decoded.delete(source);
    } else if (cached) return cached;
    if (this.decoded.size === themeFileLimit) {
      const oldest = this.decoded.keys().next().value;
      if (oldest) this.decoded.delete(oldest);
    }
    const result = this.normalize(bytes, signal).catch((error: unknown) => {
      // Cache deterministic refusals. For exit, timeout or launch failures, keep
      // only a cooldown and let a later refresh try again. Never schedule a retry.
      if (this.decoded.get(source) === result) {
        if (signal.aborted) this.decoded.delete(source);
        else if (!(error instanceof ImageDecodeRejection))
          this.decoded.set(source, performance.now() + 1_000);
      }
      throw error;
    });
    this.decoded.set(source, result);
    return result;
  }

  dispose(): void {
    this.cancel.abort();
    this.decoded.clear();
  }
}

/** Build-time thumbnails live inside ASAR. No request or profile data enters the path. */
export function builtinThemePreviews(file: string): ReadonlyMap<string, Uint8Array> {
  const previews = new Map<string, Uint8Array>();
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (data && typeof data === "object") {
      for (const [id, encoded] of Object.entries(data)) {
        if (typeof encoded !== "string") continue;
        const png = Buffer.from(encoded, "base64");
        if (createHash("sha256").update(png).digest("hex") === id) previews.set(id, png);
      }
    }
  } catch {
    // Missing previews leave the menu names and palettes usable.
  }
  return previews;
}

/** Only exact IDs from the active snapshot or bundled thumbnails are served. */
export function themeBitmapResponse(
  request: Request,
  image: (id: string) => Uint8Array | undefined,
): Response {
  const match = /^foom-theme:\/\/bitmap\/([a-f0-9]{64})$/u.exec(request.url);
  const id = match?.[1];
  const png = request.method === "GET" && id ? image(id) : undefined;
  if (!png) return new Response(null, { status: 404 });
  return new Response(Uint8Array.from(png), {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
