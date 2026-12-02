import { constants, watch } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isSingleLinkFile, THEME_MANIFEST } from "../node-common/theme-folder";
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

export type WatchDirectory = (
  path: string,
  changed: (name: string | null) => void,
  failed?: () => void,
) => { close(): void };

export const watchDirectory: WatchDirectory = (path, changed, failed) => {
  const watcher = watch(path, (_event, name) => {
    changed(typeof name === "string" ? name : null);
  });
  watcher.on("error", () => {
    if (failed) failed();
    else watcher.close();
  });
  return watcher;
};

/** Watch only admitted, direct directories. Keep pending native events across scans. */
export class ThemeDirectoryWatchers {
  private readonly active = new Map<
    string,
    { identity: ThemeDirectoryIdentity; watcher: ReturnType<WatchDirectory> }
  >();
  private closed = false;

  constructor(
    private readonly changed: () => void,
    private readonly watch: WatchDirectory = watchDirectory,
  ) {}

  ensure(identity: ThemeDirectoryIdentity): boolean {
    if (this.closed) return false;
    const { path, canonical, stats } = identity;
    const current = this.active.get(path)?.identity;
    if (
      current?.canonical === canonical &&
      current.stats.dev === stats.dev &&
      current.stats.ino === stats.ino
    )
      return false;
    this.remove(path);
    try {
      const isCurrent = () => this.active.get(path)?.identity === identity;
      const watcher = this.watch(
        path,
        () => {
          if (isCurrent()) this.changed();
        },
        () => {
          if (!isCurrent()) return;
          this.remove(path);
          this.changed();
        },
      );
      this.active.set(path, { identity, watcher });
      return true;
    } catch {
      // A concurrent removal can prevent registration. The parent watch retries on replacement.
      return false;
    }
  }

  retain(directories: ReadonlySet<string>): void {
    for (const path of this.active.keys()) {
      if (!directories.has(path)) this.remove(path);
    }
  }

  private remove(path: string): void {
    const entry = this.active.get(path);
    this.active.delete(path);
    entry?.watcher.close();
  }

  dispose(): void {
    this.closed = true;
    for (const path of this.active.keys()) this.remove(path);
  }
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
  encoding: BufferEncoding = "utf8",
): Promise<Dirent[]> {
  await checkThemeDirectory(identity);
  const entries: Dirent[] = [];
  const directory = await opendir(identity.canonical, { encoding });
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
  // Latin-1 preserves every directory-entry byte, including ill-formed UTF-8 on Unix.
  const listed = await readThemeDirectory(identity, themeDirectoryEntryLimit, "latin1");
  const entries = listed.map((dirent) => {
    const bytes = Buffer.from(dirent.name, "latin1");
    return { dirent, bytes, name: bytes.toString("utf8") };
  });
  const folders = entries.filter(
    ({ dirent, name }) => dirent.isDirectory() && validThemeFolder(name),
  );
  if (folders.length > themeCountLimit) throw new ThemeValidationError("$", "too-many-themes");
  return { identity, entries };
}

export class ThemeFolderError extends ThemeValidationError {
  constructor(
    readonly file: string,
    reason: "missing-key" | "unsafe-file" | "too-many-files",
  ) {
    super("$", reason);
  }
}

export async function inspectThemeFolder(identity: ThemeDirectoryIdentity): Promise<Dirent[]> {
  const entries = await readThemeDirectory(identity, themeFileLimit).catch((error: unknown) => {
    if (error instanceof ThemeValidationError && error.reason === "too-many-files")
      throw new ThemeFolderError(THEME_MANIFEST, "too-many-files");
    throw error;
  });
  for (const entry of entries) {
    const path = join(identity.canonical, entry.name);
    if (entry.isFile() && isSingleLinkFile(await lstat(path))) continue;
    if (entry.isSymbolicLink()) {
      try {
        const target = await realpath(path);
        // Only direct regular-file targets can be considered by the named-file reader.
        if (dirname(target) === identity.canonical && isSingleLinkFile(await lstat(target)))
          continue;
      } catch {
        // Report a fixed diagnostic for a broken or unreadable link.
      }
    }
    throw new ThemeFolderError(entry.name, "unsafe-file");
  }
  await checkThemeDirectory(identity);
  return entries;
}

export async function readThemeManifest(
  folder: ThemeDirectoryIdentity,
  before: readonly Dirent[],
  max: number,
  allowLinks: boolean,
): Promise<Buffer> {
  const manifest = before.find((entry) => entry.name === THEME_MANIFEST);
  if (!manifest) throw new ThemeFolderError(THEME_MANIFEST, "missing-key");
  if (!allowLinks && manifest.isSymbolicLink())
    throw new ThemeFolderError(THEME_MANIFEST, "unsafe-file");
  const bytes = await readThemeFile(folder, THEME_MANIFEST, max, allowLinks);
  const after = await inspectThemeFolder(folder);
  const names = new Map(before.map((entry) => [entry.name, entry.isSymbolicLink()]));
  if (
    after.length !== names.size ||
    after.some((entry) => names.get(entry.name) !== entry.isSymbolicLink())
  )
    throw new ThemeFolderError(THEME_MANIFEST, "unsafe-file");
  return bytes;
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
  if (!isSingleLinkFile(before)) throw unsafe();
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
      !isSingleLinkFile(current) ||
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
