import type { Stats } from "node:fs";

export const THEME_MANIFEST = "theme.json";

export function hasThemeManifest(entries: readonly { name: string }[]): boolean {
  return entries.some(({ name }) => name === THEME_MANIFEST);
}

export function isSingleLinkFile(stats: Stats): boolean {
  return stats.isFile() && stats.nlink === 1;
}
