import type { ThemeReason, UserThemeId } from "./theme-file";
export class ThemeValidationError extends Error {
  constructor(
    readonly path: string,
    readonly reason: ThemeReason,
    readonly detail?: string,
  ) {
    super(`Invalid theme: ${path}: ${reason}`);
  }
}
export const themeDirectoryEntryLimit = 512;
export const themeCountLimit = 50;
export const themeFileLimit = 50;
export const flatThemeMessage = "Theme must be a folder containing theme.json.";

function validThemeName(value: string): boolean {
  return /^[\p{L}\p{N}_-][\p{L}\p{N} ._-]{0,99}$/u.test(value);
}

export function displayThemeFilename(name: string): string {
  return Array.from(name.replace(/[\p{Cc}\p{Cf}]/gu, "�"))
    .slice(0, 100)
    .join("");
}

export function validThemeFolder(value: string): boolean {
  return validThemeName(value) && !/\.json$/iu.test(value) && !/[. ]$/u.test(value);
}

// Lowercase .json stays readable for saved legacy selections. Other .json case folds are reserved.
export const userThemeIdPattern =
  /^user:(?!.*(?:[. ]|\.(?!json$)[jJ][sSſ][oO][nN])$)[\p{L}\p{N}_-][\p{L}\p{N} ._-]{0,99}$/u;

export function isUserThemeId(value: unknown): value is UserThemeId {
  return typeof value === "string" && userThemeIdPattern.test(value);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function themeRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ThemeValidationError(path, "invalid-value");
  return value;
}
export function themeKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key) && !optional.includes(key))
      // Do not echo arbitrary property text or paths supplied by the file.
      throw new ThemeValidationError(path, "unknown-key");
  for (const key of keys)
    if (!Object.hasOwn(value, key)) throw new ThemeValidationError(`${path}.${key}`, "missing-key");
}
export function themeColor(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value))
    throw new ThemeValidationError(path, "not-a-color");
  return value;
}
