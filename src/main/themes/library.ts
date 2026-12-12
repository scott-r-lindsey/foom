import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasThemeManifest, THEME_MANIFEST } from "../../node-common/theme-folder";
import type {
  ParsedThemeFile,
  ThemeCatalog,
  ThemeDiagnostic,
  ThemeKind,
  ThemeSnapshot,
  UserThemeId,
} from "../../shared/theme-file";
import { parseThemeFile } from "../../shared/theme-files";
import {
  displayThemeFilename,
  flatThemeMessage,
  ThemeValidationError,
  validThemeFolder,
} from "../../shared/theme-validation";
import { interfaceThemes } from "../../shared/interface-themes";
import { terminalThemeOptions } from "../../shared/terminal-themes";
import type { ActiveThemeBitmaps } from "../../shared/theme-bitmap";
import {
  inspectThemeFolder,
  readThemeCatalog,
  readThemeManifest,
  ThemeDirectoryWatchers,
  ThemeFolderError,
  themeDirectoryIdentity,
} from "../theme-directory";
import type { ThemeDirectoryIdentity } from "../theme-directory";
export { ThemeBitmaps, themeBitmapResponse, builtinThemePreviews } from "./bitmaps";

const kinds = ["theme", "terminal-theme"] as const;
// The bounded directory scan limits file rejections, and admission limits
// how many themes can each contribute warning details.
const warningLimit = 100;
type CatalogDiagnostic = ThemeCatalog["errors"][number];
type AdmittedFolder = { name: string; fileId: string; identity: ThemeDirectoryIdentity };
function catalogError(kind: ThemeKind, error: unknown): CatalogDiagnostic {
  const reason = error instanceof ThemeValidationError ? error.reason : "unreadable";
  return { kind, file: "(folder)", path: "$", reason, folder: true };
}

function diagnosticFile(folder: string, file = ""): string {
  return `${folder}/${displayThemeFilename(file || "theme.json")}`;
}

function imageRejections(
  folder: string,
  fileId: string,
  diagnostics: readonly ThemeDiagnostic[],
): CatalogDiagnostic[] {
  const files = new Map<string, string>();
  return diagnostics.map((diagnostic) => {
    const file = diagnostic.file || THEME_MANIFEST;
    let id = files.get(file);
    if (id === undefined) {
      id = file === THEME_MANIFEST ? fileId : `${fileId}-${String(files.size)}`;
      files.set(file, id);
    }
    return { ...diagnostic, file: diagnosticFile(folder, file), kind: "theme", fileId: id };
  });
}

function folderError(
  kind: ThemeKind,
  folder: string,
  fileId: string,
  error: unknown,
): CatalogDiagnostic {
  const reason = error instanceof ThemeValidationError ? error.reason : "unreadable";
  const path = error instanceof ThemeValidationError ? error.path : "$";
  const file = error instanceof ThemeFolderError ? error.file : THEME_MANIFEST;
  return { kind, file: diagnosticFile(folder, file), path, reason, fileId };
}

function appendWarnings(
  errors: ThemeCatalog["errors"][number][],
  folder: string,
  warnings: readonly ThemeDiagnostic[],
): { warningCount?: number } {
  for (const warning of warnings.slice(0, warningLimit))
    errors.push({ ...warning, file: diagnosticFile(folder, warning.file), kind: "theme" });
  return warnings.length > warningLimit ? { warningCount: warnings.length } : {};
}

function catalogTheme(theme: ThemeCatalog["interface"][number]["theme"]) {
  const collision = Object.values(interfaceThemes).some(
    (builtin) => builtin.name.toLowerCase() === theme.name.toLowerCase(),
  );
  return { ...theme, name: theme.name + (collision ? " (custom)" : "") };
}
/** Owns bounded reads and session-only last-good versions. No raw contents escape main. */
export class ThemeLibrary {
  private catalog: ThemeCatalog & {
    imageErrors: readonly CatalogDiagnostic[];
    interfaceFiles: readonly string[];
    refusedInterfaceFolders: readonly string[];
  } = {
    interface: [],
    terminal: [],
    errors: [],
    imageErrors: [],
    interfaceFiles: [],
    refusedInterfaceFolders: [],
  };
  private good = new Map<string, ThemeSnapshot>();
  private queue: Promise<void> = Promise.resolve();
  private readonly watchers?: ThemeDirectoryWatchers;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private readonly builtinBitmaps: (() => ActiveThemeBitmaps | undefined) | undefined;
  constructor(
    private readonly root: string,
    private readonly changed: () => void = () => {},
    private readonly review?: (
      file: string,
      text: string,
      theme: ParsedThemeFile,
    ) => Promise<ThemeSnapshot | undefined>,
    private readonly activePalette?: () =>
      | {
          id: UserThemeId;
          digest?: string;
          bitmaps?: ActiveThemeBitmaps["slots"];
          warnings: readonly ThemeDiagnostic[];
          imageErrors?: readonly ThemeDiagnostic[];
          theme: ThemeCatalog["interface"][number]["theme"] | undefined;
        }
      | undefined,
    {
      watchFiles = true,
      builtinBitmaps,
    }: { watchFiles?: boolean; builtinBitmaps?: () => ActiveThemeBitmaps | undefined } = {},
  ) {
    this.builtinBitmaps = builtinBitmaps;
    if (watchFiles)
      this.watchers = new ThemeDirectoryWatchers(() => {
        this.filesChanged();
      });
  }
  folder(kind: ThemeKind): string {
    return join(this.root, kind === "theme" ? "themes" : "terminal-themes");
  }
  snapshot(): ThemeCatalog {
    const { imageErrors, interfaceFiles, refusedInterfaceFolders, ...catalog } = this.catalog;
    const active = this.activePalette?.();
    if (!active || catalog.errors.some((entry) => entry.kind === "theme" && entry.folder)) {
      const activeBitmaps = this.builtinBitmaps?.();
      return structuredClone({
        ...catalog,
        errors: [...catalog.errors, ...imageErrors],
        ...(activeBitmaps && { activeBitmaps }),
      });
    }
    // The independent catalog reload may still have an older inactive palette.
    // Always substitute the snapshot approved for the active selection.
    const entries = [...catalog.interface];
    const index = entries.findIndex(({ id }) => id === active.id);
    const file = active.id.slice("user:".length);
    if (refusedInterfaceFolders.includes(file))
      return structuredClone({ ...catalog, errors: [...catalog.errors, ...imageErrors] });
    const position = interfaceFiles.indexOf(file);
    const fileId = position === -1 ? "active" : String(position);
    const belongsToActive = (entry: CatalogDiagnostic) =>
      entry.kind === "theme" &&
      !entry.folder &&
      (entry.fileId === undefined ? entry.file.startsWith(`${file}/`) : entry.fileId === fileId);
    const errors = catalog.errors.filter(
      (entry) => belongsToActive(entry) && entry.severity !== "warning",
    );
    errors.push(...imageRejections(file, fileId, active.imageErrors ?? []));
    if (active.theme) {
      const entry = {
        id: active.id,
        theme: catalogTheme(active.theme),
        ...(active.digest && { digest: active.digest }),
        ...appendWarnings(errors, file, active.warnings),
      };
      if (index === -1) entries.push(entry);
      else entries[index] = entry;
    } else if (index !== -1) entries.splice(index, 1);
    errors.push(
      ...catalog.errors.filter((entry) => !belongsToActive(entry)),
      ...imageErrors.filter((entry) => !entry.file.startsWith(`${file}/`)),
    );
    return structuredClone({
      ...catalog,
      interface: entries,
      errors,
      ...(active.theme && { activeInterfaceTheme: active.id }),
      ...(active.bitmaps && { activeBitmaps: { theme: active.id, slots: active.bitmaps } }),
    });
  }
  async initialize(): Promise<void> {
    for (const kind of kinds) {
      try {
        await mkdir(this.folder(kind), { recursive: true, mode: 0o700 });
      } catch {
        /* Reload reports unavailable folders. */
      }
    }
    await this.reload();
  }
  private isDisposed(): boolean {
    return this.disposed;
  }
  filesChanged(): void {
    if (this.isDisposed()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.reload();
    }, 250);
  }
  reload(): Promise<void> {
    this.queue = this.queue.then(async () => {
      if (this.isDisposed()) return;
      const watched = new Set<string>();
      const observe = (identity: ThemeDirectoryIdentity) => {
        watched.add(identity.path);
        this.watchers?.ensure(identity);
      };
      const next: {
        interface: ThemeCatalog["interface"][number][];
        terminal: ThemeCatalog["terminal"][number][];
        errors: CatalogDiagnostic[];
        imageErrors: CatalogDiagnostic[];
        interfaceFiles: string[];
        refusedInterfaceFolders: string[];
      } = {
        interface: [],
        terminal: [],
        errors: [],
        imageErrors: [],
        interfaceFiles: [],
        refusedInterfaceFolders: [],
      };
      const retained = new Map<string, ThemeSnapshot>();
      const admitted = new Map<
        ThemeKind,
        {
          identity: ThemeDirectoryIdentity;
          folders: AdmittedFolder[];
        }
      >();
      for (const kind of kinds) {
        let catalog: Awaited<ReturnType<typeof readThemeCatalog>>;
        try {
          const config = await themeDirectoryIdentity(this.root);
          observe(config);
          const directory = await themeDirectoryIdentity(this.folder(kind), config);
          observe(directory);
          catalog = await readThemeCatalog(directory.path, directory);
        } catch (error) {
          next.errors.push(catalogError(kind, error));
          continue;
        }
        const folders: AdmittedFolder[] = [];
        admitted.set(kind, { identity: catalog.identity, folders });

        const entries = catalog.entries.sort((a, b) => a.name.localeCompare(b.name));
        if (kind === "theme") next.interfaceFiles = entries.map(({ name }) => name);
        for (const [position, { name, dirent }] of entries.entries()) {
          const key = `${kind}/${name}`;
          const fileId = String(position);
          if (!dirent.isDirectory() || !validThemeFolder(name)) {
            if (kind === "theme" && validThemeFolder(name)) next.refusedInterfaceFolders.push(name);
            if (!dirent.isDirectory() && !dirent.isSymbolicLink() && !/\.json$/iu.test(name))
              continue;
            const reason = dirent.isFile() ? "theme-folder-required" : "unsafe-file";
            next.errors.push({
              kind,
              file: displayThemeFilename(name),
              path: "$",
              reason,
              fileId,
              ...(reason === "theme-folder-required" && { detail: flatThemeMessage }),
            });
            continue;
          }

          const path = join(catalog.identity.path, name);
          let snapshot: ThemeSnapshot | undefined;
          let identity: ThemeDirectoryIdentity | undefined;
          let inspected = false;
          let rejected = false;
          let refused = false;
          try {
            identity = await themeDirectoryIdentity(path, catalog.identity);
            observe(identity);
            const entries = await inspectThemeFolder(identity);
            inspected = true;
            const bytes = await readThemeManifest(identity, entries, 65536, true);
            snapshot = await this.read(kind, name, bytes);
          } catch (error) {
            next.errors.push(folderError(kind, name, fileId, error));
            rejected = true;
            const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
            refused = !inspected || missing || error instanceof ThemeFolderError;
            if (kind === "theme" && refused) next.refusedInterfaceFolders.push(name);
            if (!refused) snapshot = this.good.get(key);
          }
          if (identity && !refused) folders.push({ name, fileId, identity });
          if (!snapshot) continue;
          retained.set(key, snapshot);
          const { parsed: theme, digest } = snapshot;
          if (theme.kind === "theme") {
            const warnings = rejected ? [] : [...(theme.warnings ?? [])];
            if (!rejected && snapshot.imageDiagnostics) {
              warnings.push(
                ...snapshot.imageDiagnostics.filter(({ severity }) => severity === "warning"),
              );
              next.imageErrors.push(
                ...imageRejections(
                  name,
                  fileId,
                  snapshot.imageDiagnostics.filter(({ severity }) => severity !== "warning"),
                ),
              );
            }
            next.interface.push({
              id: `user:${name}`,
              theme: catalogTheme(theme.theme),
              digest,
              ...appendWarnings(next.errors, name, warnings),
            });
          } else {
            const collision = terminalThemeOptions.some(
              (builtin) => builtin.name.toLowerCase() === theme.name.toLowerCase(),
            );
            next.terminal.push({
              id: `user:${name}`,
              name: theme.name + (collision ? " (custom)" : ""),
              theme: theme.theme,
            });
          }
        }
      }
      // Reviews can wait on the config queue while the catalog changes on disk.
      // Recheck both the individual folders and catalog admission before publishing.
      for (const [kind, { identity, folders }] of admitted) {
        for (const folder of folders) {
          const { name, fileId } = folder;
          try {
            if (!hasThemeManifest(await inspectThemeFolder(folder.identity)))
              throw new ThemeFolderError(THEME_MANIFEST, "missing-key");
          } catch (error) {
            const id = `user:${name}`;
            const inside = (entry: CatalogDiagnostic) => entry.file.startsWith(`${name}/`);
            if (kind === "theme") {
              next.interface = next.interface.filter((entry) => entry.id !== id);
              next.imageErrors = next.imageErrors.filter((entry) => !inside(entry));
              next.refusedInterfaceFolders.push(name);
            } else next.terminal = next.terminal.filter((entry) => entry.id !== id);
            next.errors = next.errors.filter((entry) => entry.kind !== kind || !inside(entry));
            next.errors.push(folderError(kind, name, fileId, error));
            retained.delete(`${kind}/${name}`);
          }
        }
        try {
          await readThemeCatalog(identity.path, identity);
        } catch (error) {
          if (kind === "theme") {
            next.interface = [];
            next.interfaceFiles = [];
            next.refusedInterfaceFolders = [];
            next.imageErrors = [];
          } else next.terminal = [];
          next.errors = next.errors.filter((entry) => entry.kind !== kind);
          next.errors.push(catalogError(kind, error));
          for (const key of retained.keys()) {
            if (key.startsWith(`${kind}/`)) retained.delete(key);
          }
          for (const directory of watched) {
            if (dirname(directory) === identity.path) watched.delete(directory);
          }
        }
      }
      if (this.isDisposed()) return;
      this.watchers?.retain(watched);
      const changed = JSON.stringify(next) !== JSON.stringify(this.catalog);
      this.catalog = next;
      this.good = retained;
      if (changed) this.changed();
    });
    return this.queue;
  }
  private async read(
    kind: ThemeKind,
    name: string,
    bytes: Buffer,
  ): Promise<ThemeSnapshot | undefined> {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new ThemeValidationError("$", "malformed-json");
    }
    // Review joins the config service's queue, which may already contain a restore.
    // Never retain the target descriptor while waiting for that writer.
    const parsed = parseThemeFile(text, kind);
    return this.review
      ? this.review(`${kind === "theme" ? "themes" : "terminal-themes"}/${name}`, text, parsed)
      : { parsed, digest: createHash("sha256").update(text).digest("hex") };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.watchers?.dispose();
  }
}
