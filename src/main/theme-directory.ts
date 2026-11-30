import { constants } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ThemeValidationError,
  themeCountLimit,
  themeFileLimit,
  themeDirectoryEntryLimit,
  validThemeFolder,
} from "../shared/theme-validation";

const unsafe = () => new ThemeValidationError("$", "unsafe-file");

export interface ThemeDirectoryIdentity {
  path: string;
  canonical: string;
  stats: Stats;
  parent?: ThemeDirectoryIdentity;
}

export async function checkThemeDirectory(identity: ThemeDirectoryIdentity): Promise<void> {
  if (identity.parent) await checkThemeDirectory(identity.parent);
  const current = await lstat(identity.path);
  if (
    !current.isDirectory() ||
    current.ino !== identity.stats.ino ||
    current.dev !== identity.stats.dev ||
    (await realpath(identity.path)) !== identity.canonical
  )
    throw unsafe();
}

export async function themeDirectoryIdentity(
  path: string,
  parent?: ThemeDirectoryIdentity,
): Promise<ThemeDirectoryIdentity> {
  const stats = await lstat(path);
  if (!stats.isDirectory()) throw unsafe();
  const canonical = await realpath(path);
  if (parent && canonical !== join(parent.canonical, basename(path))) throw unsafe();
  const identity = { path, canonical, stats, ...(parent && { parent }) };
  await checkThemeDirectory(identity);
  return identity;
}

export async function readThemeDirectory(
  identity: ThemeDirectoryIdentity,
  limit: number,
): Promise<Dirent[]> {
  await checkThemeDirectory(identity);
  const entries: Dirent[] = [];
  const directory = await opendir(identity.canonical);
  try {
    await checkThemeDirectory(identity);
    for (let entry = await directory.read(); entry; entry = await directory.read()) {
      if (entries.length === limit) throw new ThemeValidationError("$", "too-many-files");
      entries.push(entry);
    }
    await checkThemeDirectory(identity);
    return entries;
  } finally {
    await directory.close();
  }
}

export { themeDirectoryEntryLimit };

export async function readThemeCatalog(path: string, existing?: ThemeDirectoryIdentity) {
  const config = existing?.parent ?? (await themeDirectoryIdentity(dirname(path)));
  const identity = existing ?? (await themeDirectoryIdentity(path, config));
  const entries = await readThemeDirectory(identity, themeDirectoryEntryLimit);
  const folders = entries.filter((entry) => entry.isDirectory() && validThemeFolder(entry.name));
  if (folders.length > themeCountLimit) throw new ThemeValidationError("$", "too-many-themes");
  return { identity, entries };
}

export class ThemeFolderError extends ThemeValidationError {
  constructor(
    readonly file: string,
    reason: "unsafe-file" | "too-many-files",
  ) {
    super("$", reason);
  }
}

export async function inspectThemeFolder(identity: ThemeDirectoryIdentity): Promise<void> {
  const entries = await readThemeDirectory(identity, themeFileLimit).catch((error: unknown) => {
    if (error instanceof ThemeValidationError && error.reason === "too-many-files")
      throw new ThemeFolderError("theme.json", "too-many-files");
    throw error;
  });
  for (const entry of entries) {
    if (entry.isFile()) continue;
    if (entry.isSymbolicLink()) {
      try {
        const target = await realpath(join(identity.canonical, entry.name));
        // Only direct regular-file targets can be considered by the named-file reader.
        if (dirname(target) === identity.canonical && (await lstat(target)).isFile()) continue;
      } catch {
        // Report a fixed diagnostic for a broken or unreadable link.
      }
    }
    throw new ThemeFolderError(entry.name, "unsafe-file");
  }
  await checkThemeDirectory(identity);
}

/** Read a bounded direct child and recheck the opened file and its directory chain. */
export async function readThemeFile(
  directory: ThemeDirectoryIdentity,
  name: string,
  max: number,
  allowLinks: boolean,
): Promise<Buffer> {
  await checkThemeDirectory(directory);
  const named = join(directory.path, name);
  if (dirname(named) !== directory.path) throw unsafe();
  const target = await realpath(named);
  if (dirname(target) !== directory.canonical) throw unsafe();
  const checked = allowLinks ? target : named;
  const before = await lstat(checked);
  if (!before.isFile() || before.nlink !== 1) throw unsafe();
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    await checkThemeDirectory(directory);
    const info = await handle.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev) throw unsafe();
    if (info.size > max) throw new ThemeValidationError("$", "too-large");
    const bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const current = await lstat(checked);
    if (current.size > max) throw new ThemeValidationError("$", "too-large");
    await checkThemeDirectory(directory);
    if (
      (await realpath(named)) !== target ||
      !current.isFile() ||
      current.nlink !== 1 ||
      current.ino !== info.ino ||
      current.dev !== info.dev ||
      size !== info.size ||
      current.size !== size ||
      current.mtimeMs !== info.mtimeMs ||
      current.ctimeMs !== info.ctimeMs
    )
      throw unsafe();
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}
