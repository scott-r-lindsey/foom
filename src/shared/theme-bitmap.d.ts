import type { InterfaceThemeId } from "./interface-theme";
import type { ThemeDiagnostic, UserThemeId } from "./theme-file";

export type ThemeBitmapSlot = "empty" | "sidebar" | "tile-header";
export type ThemeBitmapBlend = "normal" | "multiply" | "screen";
export interface ThemeBitmapStyle {
  opacity: number;
  blend: ThemeBitmapBlend;
  fit: "cover" | "contain" | "tile" | "none";
  size?: number;
  anchor:
    | "center"
    | "top"
    | "bottom"
    | "left"
    | "right"
    | "top-left"
    | "top-right"
    | "bottom-left"
    | "bottom-right";
}
export type ThemeBitmapPiece = ThemeBitmapStyle & { file: string };
export type ThemeBitmapFiles = Partial<Record<ThemeBitmapSlot, readonly ThemeBitmapPiece[]>>;
export type ThemeBitmapPaint = ThemeBitmapStyle & { id: string };
export interface ActiveThemeBitmaps {
  theme: UserThemeId | InterfaceThemeId;
  slots: Partial<Record<ThemeBitmapSlot, readonly ThemeBitmapPaint[]>>;
}

/** Main-only. Only the paint projection and normalized PNG response cross the board boundary. */
export interface DecodedThemeBitmap {
  png: Uint8Array;
  colors: readonly string[];
  /** Straight-alpha sRGB channel bounds from the decoder, at most two per alpha. Main-only. */
  sample: Uint8Array;
}
export interface ThemeBitmapAsset {
  paint: ThemeBitmapPaint;
  png: Uint8Array;
  /** Main-only identity of the filename and source bytes. */
  source: string;
}
export interface ThemeBitmapWarningSource {
  file: string;
  digest: string;
  warning: ThemeDiagnostic;
}

export interface ThemeBitmapSnapshot {
  slots: Partial<Record<ThemeBitmapSlot, readonly ThemeBitmapAsset[]>>;
  diagnostics: readonly ThemeDiagnostic[];
  warningSources: readonly ThemeBitmapWarningSource[];
}

/** Private profile baseline. Older records have a digest only. */
export type ThemeApproval =
  | string
  | {
      readonly paletteDigest: string;
      readonly attentionConflicts?: Readonly<Record<string, number>>;
    };

/** Effective opaque paints supplied by the main-owned theme loader. */
export interface ThemeBitmapContrast {
  opacity: number;
  blend: ThemeBitmapBlend;
  paints: readonly { background: string; ink: string }[];
}
