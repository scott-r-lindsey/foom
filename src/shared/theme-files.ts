import { validateInterfaceColors } from "./interface-themes";
import recordings from "../sounds/manifest.json";
import type { SoundKind, ThemeSoundSuggestions } from "./sound";
import { SOUND_KINDS, validSoundFile } from "./sounds";
import { hueSaturation } from "./theme-colors";
import { parseThemeBitmaps } from "./theme-bitmaps";
import type { ParsedThemeFile, ThemeKind } from "./theme-file";
import { parseUserInterfaceTheme, userThemeWarnings } from "./user-interface-theme";
import { ansiNames, isTerminalTheme, terminalThemes } from "./terminal-themes";
import {
  isUserThemeId,
  ThemeValidationError,
  themeColor,
  themeKeys,
  themeRecord,
} from "./theme-validation";

export function bundledSoundFiles(kind: SoundKind): string[] {
  const prefix = `${kind}/`;
  return recordings.flatMap(({ file }) =>
    file.startsWith(prefix) ? [file.slice(prefix.length)] : [],
  );
}

function parseThemeSounds(value: unknown, builtin: boolean): ThemeSoundSuggestions {
  const path = "$.sounds";
  const data = themeRecord(value, path);
  themeKeys(data, [], path, SOUND_KINDS);
  const sounds: ThemeSoundSuggestions = {};
  for (const kind of SOUND_KINDS) {
    if (!Object.hasOwn(data, kind)) continue;
    const field = `${path}.${kind}`;
    const choice = themeRecord(data[kind], field);
    themeKeys(choice, ["source", "file"], field);
    const { source, file } = choice;
    if (source !== "builtin" && (source !== "user" || builtin))
      throw new ThemeValidationError(`${field}.source`, "invalid-value");
    if (!validSoundFile(file) || (source === "builtin" && !bundledSoundFiles(kind).includes(file)))
      throw new ThemeValidationError(`${field}.file`, "invalid-value");
    sounds[kind] = { source, file };
  }
  return sounds;
}

/** Browser-safe parser shared by the app and the offline CLI. */
export function parseThemeFile(text: string, kind: ThemeKind, builtin = false): ParsedThemeFile {
  if (new TextEncoder().encode(text).length > 65536)
    throw new ThemeValidationError("$", "too-large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ThemeValidationError("$", "malformed-json");
  }
  const value = themeRecord(parsed, "$");
  themeKeys(
    value,
    kind === "theme"
      ? [Object.hasOwn(value, "kind") ? "kind" : "version", "name", "base", "colors"]
      : ["kind", "name", "background", "foreground", "cursor", "ansi"],
    "$",
    kind === "theme"
      ? [
          "version",
          ...(value["version"] === 2
            ? ["areas", "states", "shape", "type", "images", "terminalPalette", "sounds"]
            : []),
        ]
      : ["selection"],
  );
  if ((Object.hasOwn(value, "kind") || kind !== "theme") && value["kind"] !== kind)
    throw new ThemeValidationError("$.kind", "invalid-value");
  const name = value["name"];
  if (typeof name !== "string" || !/^[\p{L}\p{N} ._-]{1,40}$/u.test(name) || !name.trim())
    throw new ThemeValidationError("$.name", "invalid-value");
  if (kind === "theme") {
    const theme = parseUserInterfaceTheme(value);
    if (Object.hasOwn(value, "sounds")) theme.sounds = parseThemeSounds(value["sounds"], builtin);
    if (Object.hasOwn(value, "terminalPalette")) {
      const reference = value["terminalPalette"];
      if (isUserThemeId(reference)) theme.terminalPalette = reference;
      else {
        const id = Object.keys(terminalThemes).find(
          (id): id is keyof typeof terminalThemes => id === reference,
        );
        if (!id) throw new ThemeValidationError("$.terminalPalette", "invalid-value");
        theme.terminalPalette = id;
      }
    }
    const warnings = userThemeWarnings(theme);
    const images = Object.hasOwn(value, "images")
      ? parseThemeBitmaps(value["images"], warnings)
      : undefined;
    return { kind, theme, ...(images && { images }), ...(warnings.length ? { warnings } : {}) };
  }

  const background = themeColor(value["background"], "$.background");
  const foreground = themeColor(value["foreground"], "$.foreground");
  const cursor = themeColor(value["cursor"], "$.cursor");
  const ansi = value["ansi"];
  if (!Array.isArray(ansi) || ansi.length !== 16)
    throw new ThemeValidationError("$.ansi", "invalid-value");
  const palette = Object.fromEntries(
    ansiNames.map((key, index) => [key, themeColor(ansi[index], `$.ansi[${String(index)}]`)]),
  );
  const theme = {
    ...palette,
    background,
    foreground,
    cursor,
    selectionBackground: Object.hasOwn(value, "selection")
      ? themeColor(value["selection"], "$.selection")
      : themeColor(ansi[8], "$.ansi[8]"),
  };
  if (!isTerminalTheme(theme)) throw new ThemeValidationError("$", "invalid-value");
  return { kind, name, theme };
}

/** The same schema and warnings as custom files, with no advisory exceptions. */
export function parseBuiltinThemePackage(manifest: unknown) {
  const parsed = parseThemeFile(JSON.stringify(manifest), "theme", true);
  if (parsed.kind !== "theme") throw new Error("Expected interface theme package");
  const warning = parsed.warnings?.[0];
  if (warning) throw new ThemeValidationError(warning.path, warning.reason);
  const { theme } = parsed;
  validateInterfaceColors(theme.colors);
  if (isUserThemeId(theme.terminalPalette))
    throw new ThemeValidationError("$.terminalPalette", "invalid-value");
  const checkDecoration = (color: string, path: string) => {
    const { hue, saturation } = hueSaturation(color);
    if (saturation > 0.2 && ((hue >= 20 && hue <= 55) || (hue >= 310 && hue <= 350)))
      throw new ThemeValidationError(path, "reserved-color");
  };
  for (const [state, color] of Object.entries(theme.states ?? {}))
    checkDecoration(color, `$.states.${state}`);
  for (const [area, paint] of Object.entries(theme.areas ?? {})) {
    if (paint.scrollbar) checkDecoration(paint.scrollbar, `$.areas.${area}.scrollbar`);
    for (const [index, [color]] of (paint.gradient?.stops ?? []).entries())
      checkDecoration(color, `$.areas.${area}.gradient.stops[${String(index)}]`);
  }
  return parsed;
}
