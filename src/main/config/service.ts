import { verifyArgumentBaseline } from "../../shared/providers/arguments";
import type { ArgumentBaseline } from "../../shared/setup";
import { ApplicationError } from "../../shared/application-errors";
import { ConfigCatalog } from "./catalog";
import { ConfigFiles, decode, ignore, MAX_CONFIG_FILE_BYTES, settle } from "./files";
import { bundledForgeManifests } from "../control/forge-manifests";
import type { LoadedForgeManifest } from "../loaded-forge-manifest";
import type { AgentProvider } from "../agents/providers/registry";
import {
  readThemeCatalog,
  ThemeDirectoryWatchers,
  ThemeFolderError,
  themeDirectoryIdentity,
  watchDirectory,
} from "../theme-directory";
import type { ThemeDirectoryIdentity, WatchDirectory } from "../theme-directory";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { rename } from "node:fs/promises";
import { lstat, mkdir } from "node:fs/promises";
import {
  hasBypassArgument,
  parseAgentDefaults,
  recoverAgentDefaults,
} from "../agents/default-arguments";
import type { DialogContent } from "../../shared/confirmation";
import type { ConfigSettings, ConfigWrite } from "../../shared/config";
import { parseSettingsFile } from "../../shared/config-files";
import { isInterfaceThemeId } from "../../shared/interface-themes";
import type { ConfigStatus } from "../../shared/foom-config";
import { SOUND_KINDS } from "../../shared/sounds";
import type {
  ParsedThemeFile,
  ThemeDiagnostic,
  ThemeKind,
  ThemeSnapshot,
  UserThemeId,
} from "../../shared/theme-file";
import type {
  ActiveThemeBitmaps,
  ThemeApproval,
  ThemeBitmapSnapshot,
  ThemeBitmapWarningSource,
} from "../../shared/theme-bitmap";
import { themeBitmapSlots } from "../../shared/theme-bitmaps";
import { parseThemeFile } from "../../shared/theme-files";
import { attentionConflicts, attentionPalette } from "../../shared/user-interface-theme";
import {
  displayThemeFilename,
  isUserThemeId,
  themeRecord,
  ThemeValidationError,
  themeCountLimit,
  validThemeFolder,
} from "../../shared/theme-validation";
import {
  argumentChanges,
  argumentDisclosure,
  effective,
  retainApproved,
  weakenings,
} from "./approval";
import type { EffectiveConfig, Weakening } from "./approval";
import { OWNED_FILES, SETTINGS_FILE, THEME_FOLDERS, digest, refreshable } from "./layout";

export interface ConfigServiceDependencies {
  root: string;
  defaults: EffectiveConfig;
  /** Pushes validated values into the running app. */
  apply(values: ConfigSettings): void;
  /** The profile persists the approved copy, its digest and any selected palette together. */
  baseline: {
    get(): string | null;
    copy?(): string | null;
    set(
      digest: string,
      text: string,
      theme?: { file: string; digest: ThemeApproval },
    ): Promise<void>;
  };
  /** The profile's explicit interface theme approvals, by config path. */
  themeBaseline: {
    get(file: string): ThemeApproval | null;
    set(file: string, value: ThemeApproval): Promise<void>;
  };
  applyPlugins?(providers: readonly AgentProvider[]): void;
  /** Catalog only: loading grants no enablement, executable or host authority. */
  applyForges?(plugins: readonly LoadedForgeManifest[]): void;
  confirmArguments?: (content: DialogContent) => Promise<boolean>;
  acknowledgeBypass?(agents: readonly string[]): Promise<void>;
  onStatus?(status: ConfigStatus): void;
  onThemeDecision?(): void;
  onThemeFilesChanged?(): void;
  onActiveThemeChanged?(): void;
  loadThemeBitmaps?: (
    folder: string,
    parsed: Extract<ParsedThemeFile, { kind: "theme" }>,
    previous: ThemeBitmapSnapshot | undefined,
    signal: AbortSignal,
  ) => Promise<ThemeBitmapSnapshot>;
  builtinThemes?: ReadonlyMap<string, ParsedInterfaceTheme>;
  loadBuiltinThemeBitmaps?: ConfigServiceDependencies["loadThemeBitmaps"];
  verifyArtworkWarnings?(
    folder: string,
    sources: readonly ThemeBitmapWarningSource[],
  ): Promise<ThemeDiagnostic[]>;
  onArtworkWarningsChanged?(): void;
  deferThemeDecoding?: boolean;
  watch?: WatchDirectory;
  delay?: number;
  platform?: NodeJS.Platform;
  rename?: typeof rename;
}

interface Applied {
  text: string;
  values: ConfigSettings;
}

/** The unverified baseline: every default, as a valid file Keep it on can restore. */
const DEFAULTS: Applied = {
  text: `${JSON.stringify({ kind: "settings" }, null, 2)}\n`,
  values: {},
};

interface Palette {
  text: string;
  parsed: ParsedThemeFile;
  digest: string;
}

type ThemeRead = Buffer | null | { error: unknown };

type ParsedInterfaceTheme = Extract<ParsedThemeFile, { kind: "theme" }>;

interface ArtworkRequest {
  file: string;
  parsed: ParsedInterfaceTheme;
}

function themeApproval(parsed: ParsedInterfaceTheme) {
  return {
    paletteDigest: digest(JSON.stringify(attentionPalette(parsed.theme))),
    attentionConflicts: attentionConflicts(parsed.theme),
  };
}

function conflictsCovered(
  candidate: Readonly<Record<string, number>>,
  approved: Readonly<Record<string, number>>,
): boolean {
  return Object.entries(candidate).every(([conflict, distance]) => {
    const pair = conflict.slice(conflict.indexOf(":") + 1);
    const minimum = approved[conflict] ?? approved[`colors:${pair}`];
    return minimum !== undefined && distance >= minimum;
  });
}

function matchesThemeApproval(
  parsed: ParsedInterfaceTheme,
  source: string,
  paletteDigest: string,
  baseline: ThemeApproval | null,
): boolean {
  if (typeof baseline === "string") return source === baseline;
  return (
    baseline !== null &&
    (paletteDigest === baseline.paletteDigest ||
      (parsed.theme.version === 2 &&
        digest(JSON.stringify(parsed.theme)) === baseline.paletteDigest))
  );
}

function readPalette(text: string, parsed: ParsedThemeFile): Palette {
  return { text, parsed, digest: digest(text) };
}

function restoreThemePalette(previous: string, proposed: string): string {
  const approved = themeRecord(JSON.parse(previous), "$");
  const { base, colors, areas, states } = approved;
  const restored: Record<string, unknown> = {
    ...themeRecord(JSON.parse(proposed), "$"),
    base,
    colors,
    areas,
    states,
  };
  if (areas === undefined) delete restored["areas"];
  if (states === undefined) delete restored["states"];
  // A proposal can switch to v1, but restored area and state colors require v2.
  if (areas !== undefined || states !== undefined) restored["version"] = 2;
  if (isDeepStrictEqual(restored, approved)) return previous;
  const pretty = `${JSON.stringify(restored, null, 2)}\n`;
  const text =
    Buffer.byteLength(pretty) <= MAX_CONFIG_FILE_BYTES ? pretty : JSON.stringify(restored);
  parseThemeFile(text, "theme");
  return text;
}

interface Selection {
  file: string;
  source: string | null;
  palette: Palette | undefined;
  unavailable: boolean;
}

interface Pending extends Applied {
  id: string;
  weak: Weakening[];
  selection: Selection | undefined;
}

const attentionWeakening = {
  action: "use a theme where needs-you is hard to tell apart",
  detail: "attention-distinctness",
};

function invalid(error: unknown): string {
  return error instanceof ThemeValidationError
    ? `${error.path}: ${error.reason}${error.detail ? `: ${error.detail}` : ""}`
    : "$: unreadable";
}

function themeKind(path: string): ThemeKind | undefined {
  const [folder, name, ...rest] = path.split("/");
  if (rest.length || !name || !validThemeFolder(name)) return undefined;
  return folder === THEME_FOLDERS.theme
    ? "theme"
    : folder === THEME_FOLDERS["terminal-theme"]
      ? "terminal-theme"
      : undefined;
}

/**
 * The Foom config folder: plain files that Foom validates, applies live when safe,
 * and holds for approval when a change would weaken attention.
 */
export class ConfigService {
  private applied: Applied = DEFAULTS;
  private liveValues: ConfigSettings | undefined;
  private pending: Pending | null = null;
  private publishedTheme: string | undefined;
  private appliedThemes = new Map<string, Palette>();
  private artwork: { file: string; snapshot: ThemeBitmapSnapshot } | undefined;
  private artworkSwitch:
    | { previous: ConfigSettings["interfaceTheme"]; palette: Palette | undefined }
    | undefined;
  private readonly artworkWarnings = new Map<
    string,
    {
      digest: string;
      sources: readonly ThemeBitmapWarningSource[];
    }
  >();
  private artworkRequest: ArtworkRequest | undefined;
  private artworkJob: { request: ArtworkRequest; controller: AbortController } | undefined;
  private heldThemes = new Map<
    string,
    {
      proposal: Palette & { parsed: ParsedInterfaceTheme };
      previous: Palette | undefined;
      paletteDigest: string;
      settings: string | null;
      id: string;
    }
  >();
  private declinedTheme: { file: string; paletteDigest: string } | undefined;
  /** Each rejected file: the digest of the bytes rejected and a fixed reason. */
  private rejected = new Map<string, { object: string; reason: string; label?: string }>();
  private queue: Promise<unknown> = Promise.resolve();
  private themeProblems: ConfigStatus["rejected"] = [];
  private rootWatchChanged = false;
  private watchers = new Map<string, { close(): void }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private available = true;
  private error: string | undefined;
  private notice: string | undefined;
  private closed = false;
  private started = false;
  private deferThemeDecoding: boolean;

  private readonly files: ConfigFiles;
  private readonly plugins: ConfigCatalog;
  private readonly themeWatchers: ThemeDirectoryWatchers;
  constructor(private readonly deps: ConfigServiceDependencies) {
    this.deferThemeDecoding = deps.deferThemeDecoding ?? false;
    this.files = new ConfigFiles(deps);
    this.plugins = new ConfigCatalog(this.files, this.rejected, () => this.closed, deps);
    this.themeWatchers = new ThemeDirectoryWatchers(() => {
      this.themeFilesChanged();
    }, deps.watch);
  }

  get folder(): string {
    return this.deps.root;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(ignore).then(work);
    this.queue = next;
    return next;
  }

  /**
   * Creates the layout, refreshes unedited Foom-owned docs, and moves `legacy` profile values into
   * `settings.json` if that file does not exist yet. Returns the applied values.
   */
  initialize(legacy?: ConfigSettings): Promise<ConfigSettings> {
    return this.serial(async () => {
      try {
        return await this.setUp(legacy);
      } catch (error) {
        // A malformed catalog can prevent Settings setup while the config root
        // remains usable. Keep the root subscribed so repairs can be discovered.
        if (!this.watchers.has("") && (await settle(themeDirectoryIdentity(this.deps.root), null)))
          this.watchConfigRoot();
        if (this.watchers.has("")) this.schedule();
        this.available = false;
        this.error = "The Foom config folder is unavailable.";
        this.publish();
        throw error;
      }
    });
  }

  /** The application calls this after creating its first window. */
  startThemeDecoding(): Promise<ConfigStatus> {
    this.deferThemeDecoding = false;
    const choice = effective(this.deps.defaults, this.applied.values).interfaceTheme;
    this.refreshBuiltinArtwork(choice);
    return this.refresh();
  }

  /** True once the folder and its settings are in use. */
  get ready(): boolean {
    return this.started;
  }

  private async setUp(legacy?: ConfigSettings): Promise<ConfigSettings> {
    const info = await settle(lstat(this.deps.root), null);
    if (info && !info.isDirectory()) throw new Error("Foom config is not a folder");
    for (const folder of [
      "",
      THEME_FOLDERS.theme,
      THEME_FOLDERS["terminal-theme"],
      "schemas",
      "examples",
      "agents",
      "forges",
      ...SOUND_KINDS.map((kind) => `sounds/${kind}`),
    ])
      await mkdir(this.files.path(folder), { recursive: true });
    for (const [relative, content] of Object.entries(OWNED_FILES)) {
      const current = await this.files.read(relative).catch(ignore);
      if (current !== undefined && refreshable(relative, current))
        await this.files.writeFile(relative, content);
    }
    let migrated: Applied | undefined;
    if ((await this.files.read(SETTINGS_FILE).catch(ignore)) === null) {
      // Portable palette objects predate theme files and cannot be expressed in this file.
      const values: ConfigSettings = {};
      for (const [key, value] of Object.entries(legacy ?? {})) {
        try {
          Object.assign(
            values,
            parseSettingsFile(JSON.stringify({ kind: "settings", [key]: value })),
          );
        } catch (error) {
          if (key === "agentArguments") throw error;
          // Dropped; the default applies.
        }
      }
      const text = `${JSON.stringify({ kind: "settings", ...values }, null, 2)}\n`;
      parseSettingsFile(text);
      if (await this.files.createFile(SETTINGS_FILE, text)) migrated = { text, values };
    }
    const baseline = await this.baseline(migrated);
    this.applied = baseline ?? DEFAULTS;
    if (!migrated && baseline && legacy?.agentArguments) {
      // Trust only the profile's arguments, not other edits made while Foom was closed.
      const baseline = { ...this.applied.values, agentArguments: legacy.agentArguments };
      const approvedText = `${JSON.stringify({ kind: "settings", ...baseline }, null, 2)}\n`;
      parseSettingsFile(approvedText);
      this.applied = { values: baseline, text: approvedText };
      // Preserve a recoverable approved baseline without rewriting working bytes.
      // They remain an external proposal, including a missing arguments key, and
      // must pass the scan below even if replaced during baseline persistence.
      await this.recordBaseline(this.applied.text);
    }
    if (migrated && this.applied === migrated) await this.recordBaseline(migrated.text);
    this.applyLive(this.applied.values);
    // Startup reviews a read-only snapshot before attaching the config writer.
    this.watchConfigRoot();
    for (const folder of ["agents", "forges"]) this.watchFolder(folder);
    await this.scan(false);
    this.started = true;
    return this.liveValues ?? this.applied.values;
  }

  /** The profile keeps the digest and a copy of the settings file it last applied. */
  private async recordBaseline(text: string): Promise<void> {
    await this.deps.baseline.set(digest(text), text);
  }

  /**
   * What this profile last applied. The working file counts only if its digest matches;
   * otherwise the profile's copy, if it matches. Anything else is unverified and is
   * compared against the defaults, so an off switch made while Foom was closed is held.
   */
  private async baseline(migrated?: Applied): Promise<Applied | undefined> {
    if (migrated) return migrated;
    const known = this.deps.baseline.get();
    if (!known) return undefined;
    const candidates: Uint8Array[] = [];
    const working = await settle(this.files.read(SETTINGS_FILE), null);
    if (working) candidates.push(working);
    const copy = this.deps.baseline.copy?.();
    if (copy) candidates.push(Buffer.from(copy));
    for (const bytes of candidates) {
      if (digest(bytes) !== known) continue;
      try {
        const text = decode(bytes);
        return { text, values: parseSettingsFile(text) };
      } catch {
        // A matching digest of an invalid file cannot be a baseline.
      }
    }
    return undefined;
  }

  private watchConfigRoot(): void {
    this.watchFolder("", (file) => {
      if (
        file === null ||
        file === THEME_FOLDERS.theme ||
        file === THEME_FOLDERS["terminal-theme"]
      ) {
        this.themeFilesChanged();
        return false;
      }
      const replacedPlugin = file === "agents" || file === "forges";
      if (replacedPlugin) this.watchFolder(file);
      return file === SETTINGS_FILE || replacedPlugin;
    });
    // A watch on a renamed directory follows its old inode. Its parent sees the replacement.
    if (!this.watchers.has(".."))
      this.watchFolder("..", (file) => {
        if (file === null || file === basename(this.deps.root)) {
          this.rootWatchChanged = true;
          this.themeFilesChanged();
        }
        return false;
      });
  }

  private watchFolder(folder: string, relevant: (file: string | null) => boolean = () => true) {
    this.watchers.get(folder)?.close();
    this.watchers.delete(folder);
    if (this.closed) return;
    try {
      this.watchers.set(
        folder,
        (this.deps.watch ?? watchDirectory)(this.files.path(folder), (file) => {
          if (relevant(file)) this.schedule();
        }),
      );
    } catch {
      // A missing folder is reported by the next scan; the root watcher retries it.
    }
  }

  private themeFilesChanged(): void {
    this.schedule();
    this.deps.onThemeFilesChanged?.();
  }

  /** About 250 ms after the last change, validate and apply what changed. */
  private schedule(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.serial(async () => {
        if (this.rootWatchChanged) {
          this.rootWatchChanged = false;
          for (const folder of ["", "agents", "forges"]) {
            this.watchers.get(folder)?.close();
            this.watchers.delete(folder);
          }
          if (!(await settle(themeDirectoryIdentity(this.deps.root), null))) {
            await this.scanThemes();
            return;
          }
          this.watchConfigRoot();
          if (this.started) {
            for (const folder of ["agents", "forges"]) {
              if (await this.files.contained(folder)) this.watchFolder(folder);
            }
          }
        }
        if (this.started) await this.scanLive();
        else await this.scanThemes();
      }).catch(ignore);
    }, this.deps.delay ?? 250);
  }

  /** Runs one scan now; tests and IPC use it instead of waiting for the watcher. */
  refresh(): Promise<ConfigStatus> {
    return this.serial(async () => {
      await this.scanLive();
      return this.status();
    });
  }

  private reject(file: string, object: string, reason: string, label?: string): void {
    this.rejected.set(file, { object, reason, ...(label && { label }) });
  }

  private async scanLive(): Promise<void> {
    try {
      await this.scan();
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.code !== "settings-busy") throw error;
      this.schedule();
    }
  }

  private async scan(lockSettings = true): Promise<void> {
    if (this.closed) return;
    await this.scanSettings(lockSettings);
    await this.scanPlugins();
    await this.scanThemes();
  }

  private async scanThemes(): Promise<void> {
    if (this.closed) return;
    const watched = new Set<string>();
    const observe = (identity: ThemeDirectoryIdentity) => {
      watched.add(identity.path);
      // The library may have scanned after mkdir but before this watch saw its first file.
      if (this.themeWatchers.ensure(identity)) this.deps.onThemeFilesChanged?.();
    };
    const initial = await this.plugins.themePaths(undefined, observe);
    const candidates = new Map<
      string,
      { folder: ThemeDirectoryIdentity | null; read: ThemeRead }
    >();
    for (const path of initial.paths) {
      const catalog = initial.catalogs.get(path.slice(0, path.indexOf("/")));
      const manifest = `${path}/theme.json`;
      const folder = await settle(this.files.themeFolder(manifest, catalog), null);
      if (folder) observe(folder);
      const read = folder
        ? await this.files.read(manifest, folder).catch((error: unknown) => ({ error }))
        : { error: new ThemeFolderError("theme.json", "unsafe-file") };
      candidates.set(path, { folder, read });
    }
    const settingsDigest = initial.paths.some((path) => this.isActiveTheme(path))
      ? await this.themeSettingsDigest()
      : null;
    for (const candidate of candidates.values()) {
      const { folder, read } = candidate;
      if (folder && (read === null || Buffer.isBuffer(read))) {
        try {
          await this.files.recheckThemeRead(folder, read);
        } catch (error) {
          candidate.read = { error };
        }
      }
    }
    // Finish asynchronous inspections before checking admission, then apply
    // the admitted palettes together.
    const { paths, problems } = await this.plugins.themePaths(initial.catalogs);
    this.themeProblems = problems;
    const eligible = new Set(paths);
    for (const path of initial.paths) {
      if (!eligible.has(path)) watched.delete(this.files.path(path));
    }
    this.themeWatchers.retain(watched);
    for (const path of paths.sort()) {
      const candidate = candidates.get(path);
      if (!candidate) {
        this.schedule();
        continue;
      }
      this.scanTheme(path, candidate.read, settingsDigest);
    }
    for (const path of new Set([
      ...this.appliedThemes.keys(),
      ...this.heldThemes.keys(),
      ...this.rejected.keys(),
    ])) {
      const kind = themeKind(path);
      if (!kind || eligible.has(path)) continue;
      this.forgetTheme(path);
      this.rejected.delete(path);
    }
    this.publish();
  }

  private async scanPlugins(): Promise<void> {
    await this.plugins.scanPlugins();
    this.applyLive(this.applied.values);
  }

  private applyLive(values: ConfigSettings): void {
    const { interfaceTheme, ...rest } = values;
    const choice = this.artworkSwitch ? this.artworkSwitch.previous : interfaceTheme;
    const live = {
      ...rest,
      ...(choice !== undefined && { interfaceTheme: choice }),
      ...(values.agentArguments && { agentArguments: recoverAgentDefaults(values.agentArguments) }),
    };
    if (isDeepStrictEqual(this.liveValues, live)) return;
    this.liveValues = live;
    this.deps.apply(live);
  }

  private async readSettings(): Promise<Applied | null> {
    let bytes: Buffer | null;
    try {
      bytes = await this.files.read(SETTINGS_FILE);
    } catch (error) {
      this.reject(SETTINGS_FILE, invalid(error), invalid(error));
      return null;
    }
    if (bytes === null) {
      this.reject(SETTINGS_FILE, "missing", "$: missing");
      return null;
    }
    let text: string;
    let values: ConfigSettings;
    try {
      text = decode(bytes);
      values = text === this.applied.text ? this.applied.values : parseSettingsFile(text);
    } catch (error) {
      this.reject(SETTINGS_FILE, digest(bytes), invalid(error));
      return null;
    }
    this.rejected.delete(SETTINGS_FILE);
    return { text, values };
  }

  private async inspectSettings(current: Applied): Promise<Pending> {
    const before = effective(this.deps.defaults, this.applied.values);
    const after = effective(this.deps.defaults, current.values);
    const selection = await this.readSelection(before.interfaceTheme, after.interfaceTheme);
    const weak = [
      ...weakenings(before, after),
      ...argumentChanges(before, after),
      ...this.themeSelectionWeakening(selection),
    ];
    const id = digest(
      selection
        ? JSON.stringify([
            current.text,
            selection.file,
            selection.source,
            selection.unavailable,
            selection.palette?.digest,
          ])
        : current.text,
    );
    return { ...current, weak, id, selection };
  }

  private async scanSettings(lock = true): Promise<void> {
    const current = await this.readSettings();
    if (!current) return;
    // Theme file events can arrive while another writer holds the Settings lock.
    // An unchanged Settings file with no pending proposal needs no transaction.
    if (current.text === this.applied.text && this.pending === null) return;
    const proposal =
      current.text === this.applied.text ? undefined : await this.inspectSettings(current);
    const apply = async () => {
      if (lock && !(await this.matchesSettings(current, proposal?.selection))) {
        this.schedule();
        return;
      }
      if (!proposal) this.pending = null;
      else if (proposal.weak.length) this.pending = proposal;
      else await this.applyValues(proposal, proposal.selection);
    };
    if (lock) await this.files.withSettingsLock(apply);
    else await apply();
  }

  private async matchesSettings(settings: Applied, selection?: Selection): Promise<boolean> {
    return (
      (await this.matchesSelection(selection)) &&
      (await this.readSettings())?.text === settings.text
    );
  }

  private async matchesSelection(selection?: Selection): Promise<boolean> {
    if (!selection) return true;
    const bytes = await this.readCatalogTheme(selection.file).catch(ignore);
    if (!bytes) return selection.source === null && selection.unavailable === (bytes === undefined);
    return selection.source === digest(bytes);
  }

  private displayedTheme(): EffectiveConfig["interfaceTheme"] {
    return this.liveValues?.interfaceTheme ?? this.deps.defaults.interfaceTheme;
  }

  /** The active palette comes from the same snapshot as the applied selection. */
  activePalette():
    | {
        id: UserThemeId;
        theme: Extract<ParsedThemeFile, { kind: "theme" }>["theme"] | undefined;
        digest?: string;
        bitmaps?: ActiveThemeBitmaps["slots"];
        warnings: readonly ThemeDiagnostic[];
        imageErrors?: readonly ThemeDiagnostic[];
      }
    | undefined {
    const id = this.displayedTheme();
    if (!isUserThemeId(id)) return undefined;
    const file = `themes/${id.slice(5)}`;
    const palette = this.artworkSwitch ? this.artworkSwitch.palette : this.appliedThemes.get(file);
    const bitmaps: ActiveThemeBitmaps["slots"] = {};
    const artwork = this.artwork?.file === file ? this.artwork.snapshot : undefined;
    for (const slot of themeBitmapSlots) {
      const asset = artwork?.slots[slot];
      if (asset) bitmaps[slot] = asset.map(({ paint }) => paint);
    }
    const diagnostics = artwork?.diagnostics ?? [];
    const imageErrors = diagnostics.filter(({ severity }) => severity !== "warning");
    return {
      id,
      theme: palette?.parsed.kind === "theme" ? palette.parsed.theme : undefined,
      ...(palette && { digest: palette.digest }),
      ...(Object.keys(bitmaps).length > 0 && { bitmaps }),
      ...(imageErrors.length > 0 && { imageErrors }),
      warnings: [
        ...(palette?.parsed.kind === "theme" ? (palette.parsed.warnings ?? []) : []),
        ...diagnostics.filter(({ severity }) => severity === "warning"),
      ],
    };
  }

  activeBuiltinBitmaps(): ActiveThemeBitmaps | undefined {
    const theme = this.displayedTheme();
    if (typeof theme !== "string" || !isInterfaceThemeId(theme)) return undefined;
    if (!this.artwork || this.artwork.file !== this.builtinArtworkFile(theme)) return undefined;
    const slots: ActiveThemeBitmaps["slots"] = {};
    for (const slot of themeBitmapSlots) {
      const assets = this.artwork.snapshot.slots[slot];
      if (assets) slots[slot] = assets.map(({ paint }) => paint);
    }
    return Object.keys(slots).length ? { theme, slots } : undefined;
  }

  private builtinArtworkFile(choice: EffectiveConfig["interfaceTheme"]): string | undefined {
    return typeof choice === "string" && this.deps.builtinThemes?.has(choice)
      ? `builtin/${choice}`
      : undefined;
  }

  private refreshBuiltinArtwork(choice: EffectiveConfig["interfaceTheme"]): void {
    const file = this.builtinArtworkFile(choice);
    if (file && typeof choice === "string")
      this.refreshActiveArt(file, this.deps.builtinThemes?.get(choice));
  }

  activeThemeImage(id: string): Uint8Array | undefined {
    const theme = this.displayedTheme();
    const file = isUserThemeId(theme) ? `themes/${theme.slice(5)}` : this.builtinArtworkFile(theme);
    if (!this.artwork || this.artwork.file !== file) return undefined;
    const assets = this.artwork.snapshot.slots;
    for (const slot of themeBitmapSlots) {
      const asset = assets[slot]?.find(({ paint }) => paint.id === id);
      if (asset) return asset.png;
    }
  }

  private async applyValues(
    applied: Applied,
    selection?: Selection,
    approveSelection = false,
  ): Promise<void> {
    const palette = selection?.palette;
    if (selection) {
      if (palette) this.acceptTheme(selection.file, palette);
      else this.appliedThemes.delete(selection.file);
      this.heldThemes.delete(selection.file);
    }
    const previous = effective(this.deps.defaults, this.applied.values).interfaceTheme;
    const next = effective(this.deps.defaults, applied.values).interfaceTheme;
    this.applied = applied;
    if (previous !== next) {
      this.declinedTheme = undefined;
      if (isUserThemeId(previous)) this.heldThemes.delete(`themes/${previous.slice(5)}`);
      this.switchArtwork(next);
    }
    this.pending = null;
    this.notice = undefined;
    this.applyLive(applied.values);
    await this.deps.baseline
      .set(
        digest(applied.text),
        applied.text,
        approveSelection && palette?.parsed.kind === "theme" && palette.digest === selection?.source
          ? { file: selection.file, digest: themeApproval(palette.parsed) }
          : undefined,
      )
      .catch(ignore);
  }

  /** Catalog reloads pass through this serialized gate before a palette reaches any window. */
  async reviewTheme(
    file: string,
    text: string,
    parsed: ParsedThemeFile,
  ): Promise<ThemeSnapshot | undefined> {
    const snapshot = await this.serial(async () => {
      // The library reads before joining this queue. Recheck catalog admission
      // and bytes so a delayed review cannot supersede a newer config scan.
      const catalog = await settle(this.catalogForTheme(file), null);
      if (!catalog) return;
      const manifest = `${file}/theme.json`;
      const folder = await settle(this.files.themeFolder(manifest, catalog), null);
      if (!folder) return;
      let bytes: Buffer | null;
      try {
        bytes = await this.files.read(manifest, folder);
      } catch (error) {
        if (error instanceof ThemeFolderError) throw error;
        bytes = null;
      }
      const matches = bytes !== null && decode(bytes) === text;
      const settingsDigest =
        matches && this.isActiveTheme(file) ? await this.themeSettingsDigest() : null;
      if (matches) {
        try {
          await this.files.recheckThemeRead(folder, bytes);
        } catch {
          return;
        }
      }
      if (!(await settle(this.catalogForTheme(file, catalog), null))) return;
      if (matches) {
        this.reviewThemeValue(file, readPalette(text, parsed), settingsDigest);
        this.refreshActiveArt(file, parsed);
        this.publish();
      }
      const snapshot = this.appliedThemes.get(file);
      if (snapshot)
        return {
          parsed: snapshot.parsed,
          digest: snapshot.digest,
        };
    });
    if (!snapshot) return;
    const known = this.artworkWarnings.get(file);
    if (known?.digest === snapshot.digest && this.deps.verifyArtworkWarnings) {
      const imageDiagnostics = await this.deps.verifyArtworkWarnings(file.slice(7), known.sources);
      if (imageDiagnostics.length && this.artworkWarnings.get(file) === known)
        return { ...snapshot, imageDiagnostics };
    }
    return snapshot;
  }

  private isActiveTheme(file: string): boolean {
    return (
      file.startsWith("themes/") &&
      effective(this.deps.defaults, this.applied.values).interfaceTheme ===
        `user:${file.slice("themes/".length)}`
    );
  }

  private async themeSettingsDigest(): Promise<string | null> {
    const settings = await settle(this.files.read(SETTINGS_FILE), null);
    return settings && digest(settings);
  }

  private reviewThemeValue(file: string, candidate: Palette, settingsDigest: string | null): void {
    const { parsed } = candidate;
    if (parsed.kind !== "theme" || !this.isActiveTheme(file)) {
      this.acceptTheme(file, candidate);
      return;
    }
    const baseline = this.deps.themeBaseline.get(file);
    const { paletteDigest, attentionConflicts: conflicts } = themeApproval(parsed);
    const saved = typeof baseline === "object" ? baseline?.attentionConflicts : undefined;
    const previous = this.appliedThemes.get(file);
    const live = previous?.parsed.kind === "theme" ? attentionConflicts(previous.parsed.theme) : {};
    if (
      matchesThemeApproval(parsed, candidate.digest, paletteDigest, baseline) ||
      (saved && conflictsCovered(conflicts, saved)) ||
      conflictsCovered(conflicts, live)
    ) {
      this.acceptTheme(file, candidate);
      return;
    }
    if (this.declinedTheme?.file === file) {
      if (this.declinedTheme.paletteDigest === paletteDigest) return;
      this.declinedTheme = undefined;
    }
    this.heldThemes.set(file, {
      proposal: { ...candidate, parsed },
      previous,
      paletteDigest,
      settings: settingsDigest,
      id: digest(JSON.stringify([settingsDigest, file, paletteDigest])),
    });
  }

  /** Keep the displayed selection and its asset snapshot paired until the new decode settles. */
  private switchArtwork(next: EffectiveConfig["interfaceTheme"]): void {
    const displayed = this.displayedTheme();
    const palette = this.artworkSwitch
      ? this.artworkSwitch.palette
      : isUserThemeId(displayed)
        ? this.appliedThemes.get(`themes/${displayed.slice(5)}`)
        : undefined;
    this.cancelArtworkRequest();
    const file = isUserThemeId(next) ? `themes/${next.slice(5)}` : this.builtinArtworkFile(next);
    const builtin = file?.startsWith("builtin/");
    const parsed =
      builtin && typeof next === "string"
        ? this.deps.builtinThemes?.get(next)
        : file
          ? this.appliedThemes.get(file)?.parsed
          : undefined;
    this.artworkSwitch =
      this.started &&
      !this.deferThemeDecoding &&
      (builtin ? this.deps.loadBuiltinThemeBitmaps : this.deps.loadThemeBitmaps) &&
      next !== displayed &&
      parsed?.kind === "theme" &&
      parsed.images
        ? { previous: this.liveValues?.interfaceTheme, palette }
        : undefined;
    if (!this.artworkSwitch && next !== displayed) this.artwork = undefined;
    if (file) this.refreshActiveArt(file, parsed);
  }

  private refreshActiveArt(
    file: string,
    parsed = (this.heldThemes.get(file)?.proposal ?? this.appliedThemes.get(file))?.parsed,
    refreshFiles = false,
  ): void {
    const choice = effective(this.deps.defaults, this.applied.values).interfaceTheme;
    if (
      this.closed ||
      this.deferThemeDecoding ||
      !(this.isActiveTheme(file) || this.builtinArtworkFile(choice) === file)
    )
      return;
    if (parsed?.kind !== "theme" || !parsed.images) {
      this.clearArtwork();
      return;
    }
    const approved = this.appliedThemes.get(file)?.parsed;
    const input = { ...parsed, theme: approved?.kind === "theme" ? approved.theme : parsed.theme };
    const request = { file, parsed: input };
    if (!refreshFiles && isDeepStrictEqual(request, this.artworkRequest)) return;
    this.artworkRequest = request;
    // A bitmap-only refresh still checks disk again. Let a matching decode finish
    // for cache reuse, then publish only the newer request.
    if (this.artworkJob && !isDeepStrictEqual(this.artworkJob.request, request))
      this.artworkJob.controller.abort();
    void this.loadArtwork().catch(ignore);
  }

  private async loadArtwork(): Promise<void> {
    const request = this.artworkRequest;
    if (this.closed || !request || this.artworkJob) return;
    const { file, parsed } = request;
    const builtin = file.startsWith("builtin/");
    const load = builtin ? this.deps.loadBuiltinThemeBitmaps : this.deps.loadThemeBitmaps;
    if (!load) return;
    const controller = new AbortController();
    this.artworkJob = { request, controller };
    try {
      const previous = this.artwork?.file === file ? this.artwork.snapshot : undefined;
      let snapshot: ThemeBitmapSnapshot | undefined;
      try {
        snapshot = await load(
          file.slice(builtin ? "builtin/".length : "themes/".length),
          parsed,
          previous,
          controller.signal,
        );
      } catch (error) {
        if (!this.artworkSwitch || this.artworkRequest !== request) throw error;
      }
      if (this.artworkRequest === request) {
        this.artwork = snapshot && { file, snapshot };
        this.finishArtworkSwitch();
        if (snapshot) this.rememberArtworkWarnings(file, parsed, snapshot.warningSources);
        this.publishTheme();
      }
    } finally {
      this.artworkJob = undefined;
      if (this.artworkRequest !== request) void this.loadArtwork().catch(ignore);
    }
  }

  private rememberArtworkWarnings(
    file: string,
    parsed: ParsedInterfaceTheme,
    sources: readonly ThemeBitmapWarningSource[],
  ): void {
    const applied = this.appliedThemes.get(file);
    if (!applied || this.heldThemes.has(file) || !isDeepStrictEqual(applied.parsed, parsed)) return;
    const next = sources.length ? { digest: applied.digest, sources } : undefined;
    if (isDeepStrictEqual(next, this.artworkWarnings.get(file))) return;
    this.artworkWarnings.delete(file);
    if (next) {
      if (this.artworkWarnings.size === themeCountLimit) {
        const oldest = this.artworkWarnings.keys().next().value;
        if (oldest) this.artworkWarnings.delete(oldest);
      }
      this.artworkWarnings.set(file, next);
    }
    this.deps.onArtworkWarningsChanged?.();
  }

  private cancelArtworkRequest(): void {
    this.artworkRequest = undefined;
    this.artworkJob?.controller.abort();
  }

  private clearArtwork(): void {
    this.cancelArtworkRequest();
    this.artwork = undefined;
    this.finishArtworkSwitch();
  }

  private finishArtworkSwitch(): void {
    if (!this.artworkSwitch) return;
    this.artworkSwitch = undefined;
    if (!this.closed) this.applyLive(this.applied.values);
  }

  private acceptTheme(file: string, candidate: Palette): void {
    if (this.declinedTheme?.file === file) this.declinedTheme = undefined;
    this.heldThemes.delete(file);
    if (this.artworkWarnings.get(file)?.digest !== candidate.digest)
      this.artworkWarnings.delete(file);
    this.appliedThemes.set(file, candidate);
  }

  private async catalogForTheme(file: string, previous?: ThemeDirectoryIdentity) {
    const kind = themeKind(file);
    if (!kind) return null;
    const folder = THEME_FOLDERS[kind];
    const { identity, entries } = await readThemeCatalog(this.files.path(folder), previous);
    const name = file.slice(folder.length + 1);
    const entry = entries.find((entry) => entry.name === name);
    if (!entry) return null;
    if (!entry.dirent.isDirectory()) throw new ThemeValidationError("$", "unsafe-file");
    return identity;
  }

  private async readCatalogTheme(file: string): Promise<Buffer | null> {
    const catalog = await this.catalogForTheme(file);
    if (!catalog) return null;
    const manifest = `${file}/theme.json`;
    const folder = await this.files.themeFolder(manifest, catalog);
    const bytes = await this.files.read(manifest, folder);
    await this.files.recheckThemeRead(folder, bytes);
    if (!(await this.catalogForTheme(file, catalog))) return null;
    return bytes;
  }

  private async readSelection(
    before: EffectiveConfig["interfaceTheme"],
    after: EffectiveConfig["interfaceTheme"],
  ): Promise<Selection | undefined> {
    if (before === after || !isUserThemeId(after) || !validThemeFolder(after.slice(5)))
      return undefined;
    const file = `themes/${after.slice(5)}`;
    let source: string | null = null;
    try {
      const bytes = await this.readCatalogTheme(file);
      if (bytes) {
        source = digest(bytes);
        const text = decode(bytes);
        const parsed = parseThemeFile(text, "theme");
        const palette = readPalette(text, parsed);
        return { file, source, palette, unavailable: false };
      }
    } catch {
      return { file, source, palette: this.appliedThemes.get(file), unavailable: true };
    }
    return { file, source, palette: this.appliedThemes.get(file), unavailable: false };
  }

  private themeSelectionWeakening(selection?: Selection): Weakening[] {
    const weak: Weakening[] = [];
    const parsed = selection?.palette?.parsed;
    if (
      parsed?.kind === "theme" &&
      parsed.warnings?.some((warning) => warning.reason === "attention-distinctness")
    )
      weak.push({
        field: ["interfaceTheme"],
        ...attentionWeakening,
        detail: "interfaceTheme: attention-distinctness",
      });
    if (selection?.unavailable)
      weak.push({
        field: ["interfaceTheme"],
        action: "use a theme whose needs-you colors could not be checked",
        detail: "interfaceTheme: palette unavailable",
      });
    return weak;
  }

  private forgetTheme(file: string): void {
    if (this.declinedTheme?.file === file) this.declinedTheme = undefined;
    this.appliedThemes.delete(file);
    this.artworkWarnings.delete(file);
    this.heldThemes.delete(file);
    if (this.isActiveTheme(file)) {
      this.clearArtwork();
      return;
    }
    if (this.artwork?.file === file) this.artwork = undefined;
    const displayed = this.displayedTheme();
    if (this.artworkSwitch && isUserThemeId(displayed) && file === `themes/${displayed.slice(5)}`)
      this.artworkSwitch.palette = undefined;
  }

  private scanTheme(relative: string, read: ThemeRead, settingsDigest: string | null): void {
    const kind = themeKind(relative);
    if (!kind) return;
    if (read && "error" in read) {
      const { error } = read;
      this.heldThemes.delete(relative);
      if (error instanceof ThemeFolderError) this.forgetTheme(relative);
      else this.refreshLastGoodArt(relative);
      const label =
        error instanceof ThemeFolderError
          ? `${relative}/${displayThemeFilename(error.file)}`
          : undefined;
      this.reject(relative, invalid(error), invalid(error), label);
      return;
    }
    const bytes = read;
    if (bytes === null) {
      this.forgetTheme(relative);
      const reason = invalid(new ThemeFolderError("theme.json", "missing-key"));
      this.reject(relative, reason, reason);
      return;
    }
    try {
      const text = decode(bytes);
      const parsed = parseThemeFile(text, kind);
      this.reviewThemeValue(relative, readPalette(text, parsed), settingsDigest);
      this.refreshActiveArt(relative, parsed, true);
      this.rejected.delete(relative);
    } catch (error) {
      this.heldThemes.delete(relative);
      this.refreshLastGoodArt(relative);
      this.reject(relative, digest(bytes), invalid(error));
      return;
    }
  }

  private refreshLastGoodArt(file: string): void {
    this.refreshActiveArt(
      file,
      this.artworkRequest?.file === file ? this.artworkRequest.parsed : undefined,
      true,
    );
  }

  status(): ConfigStatus {
    const pending = this.pending;
    const held = this.heldThemes.entries().next().value;
    const rejected = [...this.rejected]
      .map(([file, { reason, label }]) => ({
        file: label ?? (themeKind(file) ? `${file}/theme.json` : file),
        reason,
      }))
      .concat(this.themeProblems)
      .sort((a, b) => a.file.localeCompare(b.file));
    return {
      forgePlugins: [
        ...bundledForgeManifests.map((manifest) => ({
          id: manifest.id,
          name: manifest.name,
          badge: manifest.badge,
          executables: manifest.executables,
        })),
        ...[...this.plugins.loadedPlugins].flatMap(([file, entry]) =>
          entry.kind === "forge"
            ? [
                {
                  id: entry.forge.manifest.id,
                  name: entry.forge.manifest.name,
                  badge: entry.forge.manifest.badge,
                  executables: entry.forge.manifest.executables,
                  file,
                },
              ]
            : [],
        ),
        ...rejected
          .filter(({ file }) => file.startsWith("forges/"))
          .map(({ file, reason }) => ({
            id: file.slice(7, -5),
            name: file.slice(7, -5),
            badge: "?",
            executables: [],
            file,
            reason,
          })),
      ],
      agentPlugins: rejected
        .filter(({ file }) => file.startsWith("agents/"))
        .map(({ file, reason }) => ({
          id: file.slice(7, -5),
          name: file.slice(7, -5),
          mark: "?",
          command: file.slice(7, -5),
          file,
          state: "rejected" as const,
          reason,
        })),
      folder: this.deps.root,
      available: this.available,
      pending: pending
        ? {
            id: pending.id,
            action: pending.weak.map((entry) => entry.action).join(" and "),
            file: SETTINGS_FILE,
            detail: pending.weak.map((entry) => entry.detail).join(", "),
          }
        : held
          ? {
              id: held[1].id,
              file: `${held[0]}/theme.json`,
              action: attentionWeakening.action,
              detail: attentionWeakening.detail,
            }
          : null,
      rejected,
      ...(this.error ? { error: this.error } : {}),
      ...(this.notice ? { notice: this.notice } : {}),
    };
  }

  private publish(): void {
    if (this.closed) return;
    this.deps.onStatus?.(this.status());
    this.publishTheme();
  }

  private publishTheme(): void {
    if (this.closed) return;
    const active = this.activePalette();
    const projected =
      active &&
      JSON.stringify([
        active.id,
        active.digest,
        active.bitmaps,
        active.warnings,
        active.imageErrors,
      ]);
    if (projected !== this.publishedTheme) {
      this.publishedTheme = projected;
      this.deps.onActiveThemeChanged?.();
    }
  }

  /** Settings UI writes go through the same file. */
  write(patch: ConfigWrite, themeDigest?: string, baseline?: ArgumentBaseline): Promise<void> {
    return this.serial(async () => {
      const before = effective(this.deps.defaults, this.applied.values);
      const requested =
        typeof patch !== "function" && !("agentEnablement" in patch)
          ? patch.interfaceTheme
          : undefined;
      const explicit = requested !== undefined;
      const offered = explicit ? (themeDigest ?? null) : undefined;
      const chosen = explicit
        ? await this.readSelection(before.interfaceTheme, requested)
        : undefined;
      // Cooperating profiles may replace settings before the lock is acquired.
      // Plan again from their latest file, with a bounded number of attempts.
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await this.readSettings();
        const proposal = current ? await this.inspectSettings(current) : null;
        const committed = await this.files.withSettingsLock(async () => {
          if (current && !(await this.matchesSettings(current, proposal?.selection))) return false;
          // The editor displays the applied arguments. A held file proposal
          // can be replaced for this provider by an explicit Settings save.
          if (baseline) verifyArgumentBaseline(this.liveValues?.agentArguments, baseline);
          await this.writeSettingsLocked(
            patch,
            proposal,
            explicit ? chosen : proposal?.selection,
            offered,
          );
          return true;
        });
        if (committed) {
          await this.reconcileSettings();
          this.publish();
          return;
        }
      }
      throw new ApplicationError("settings-busy");
    });
  }

  private async writeSettingsLocked(
    patch: ConfigWrite,
    proposal: Pending | null,
    selection?: Selection,
    offered?: string | null,
  ): Promise<void> {
    if (proposal?.weak.length) this.pending = proposal;
    if (!proposal || (proposal.weak.length && this.applied === DEFAULTS)) {
      this.publish();
      throw new Error(
        "Unable to read valid Foom settings. Retry after the file is available and reviewed.",
      );
    }
    let next: Applied;
    let approved: Applied;
    try {
      if (typeof patch !== "function" && !("agentEnablement" in patch) && patch.agentArguments)
        parseAgentDefaults(patch.agentArguments);
      next = this.settingsFile(this.mergeSettings(proposal.values, patch));
      approved = proposal.weak.length ? this.approvedSettings(proposal, patch) : next;
    } catch {
      throw new Error("This setting cannot be stored in the Foom config folder");
    }
    await this.commitSettings(next, approved, selection, offered);
  }

  private async reconcileSettings(): Promise<void> {
    if ((await this.readSettings())?.text === this.applied.text) return;
    try {
      await this.scanSettings();
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.code !== "settings-busy") throw error;
      this.schedule();
    }
  }

  private mergeSettings(values: ConfigSettings, patch: ConfigWrite): ConfigSettings {
    if (typeof patch === "function")
      return { ...values, sound: patch(values.sound ?? this.deps.defaults.sound) };
    if ("agentEnablement" in patch) {
      const { id, enabled } = patch.agentEnablement;
      return {
        ...values,
        agents: { ...(values.agents ?? this.deps.defaults.agents), [id]: enabled },
      };
    }
    const merged = { ...values, ...patch };
    if (patch.agentArguments)
      merged.agentArguments = { ...values.agentArguments, ...patch.agentArguments };
    return merged;
  }

  private approvedSettings(proposal: Pending, patch: ConfigWrite = {}): Applied {
    const baseline = this.applied.values;
    const approved = retainApproved(this.deps.defaults, baseline, proposal.values, proposal.weak);
    try {
      return this.settingsFile(this.mergeSettings(approved, patch));
    } catch (error) {
      if (
        (typeof patch !== "function" &&
          !("agentEnablement" in patch) &&
          patch.agents !== undefined) ||
        !proposal.weak.some(({ field }) => field[0] === "agents")
      )
        throw error;
      // Restoring enabled entries can exceed the provider map limit.
      if (baseline.agents === undefined) delete approved.agents;
      else approved.agents = baseline.agents;
      return this.settingsFile(this.mergeSettings(approved, patch));
    }
  }

  private retainInterfaceTheme(values: ConfigSettings): ConfigSettings {
    const retained = { ...values };
    const { interfaceTheme } = this.applied.values;
    if (interfaceTheme === undefined) delete retained.interfaceTheme;
    else retained.interfaceTheme = interfaceTheme;
    return retained;
  }

  private async commitSettings(
    next: Applied,
    approved: Applied,
    selection?: Selection,
    offeredThemeDigest?: string | null,
  ): Promise<void> {
    const before = effective(this.deps.defaults, this.applied.values);
    const after = effective(this.deps.defaults, approved.values);
    let reviewed: Selection | undefined;
    let fallback: Applied | undefined;
    if (before.interfaceTheme !== after.interfaceTheme && isUserThemeId(after.interfaceTheme)) {
      reviewed = selection;
      if (offeredThemeDigest !== undefined) {
        if (
          offeredThemeDigest === null ||
          !reviewed?.source ||
          reviewed.unavailable ||
          !reviewed.palette ||
          reviewed.palette.digest !== offeredThemeDigest ||
          !(await this.matchesSelection(reviewed))
        )
          throw new ApplicationError("theme-selection-changed");
      }
      fallback = this.settingsFile(this.retainInterfaceTheme(approved.values));
    }
    await this.files.writeFile(SETTINGS_FILE, next.text);
    // Palette writers do not take the settings lock. A replacement during the
    // rename stays a proposal, and is decoded after this lock is released.
    if (fallback && (!reviewed || !(await this.matchesSelection(reviewed)))) {
      approved = fallback;
      reviewed = undefined;
    }
    await this.applyValues(approved, reviewed, offeredThemeDigest !== undefined);
  }

  private settingsFile(values: ConfigSettings): Applied {
    if (isDeepStrictEqual(values, this.applied.values)) return this.applied;
    const file = { kind: "settings", ...values };
    const pretty = `${JSON.stringify(file, null, 2)}\n`;
    const text = Buffer.byteLength(pretty) <= MAX_CONFIG_FILE_BYTES ? pretty : JSON.stringify(file);
    return { text, values: parseSettingsFile(text) };
  }

  /** Decisions name the exact settings and palette snapshot shown for review. */
  decide(
    decision: unknown,
    id: unknown,
    confirmArguments = this.deps.confirmArguments,
  ): Promise<ConfigStatus> {
    if (decision !== "allow" && decision !== "keep")
      return Promise.reject(new Error("Invalid decision"));
    return this.serial(async () => {
      const pending = this.pending;
      if (pending) {
        if (id !== pending.id) throw new Error("The change was replaced. Review it again.");
        await this.decideSettings(decision, pending, confirmArguments);
      } else {
        await this.decideTheme(decision, id);
        this.deps.onThemeDecision?.();
      }
      this.publish();
      return this.status();
    });
  }

  private async decideSettings(
    decision: "allow" | "keep",
    pending: Pending,
    confirmArguments: ConfigServiceDependencies["confirmArguments"],
  ): Promise<void> {
    const before = effective(this.deps.defaults, this.applied.values);
    const after = effective(this.deps.defaults, pending.values);
    const confirm = decision === "allow" && argumentChanges(before, after).length > 0;
    if (confirm) {
      const current = await this.matchSettings(pending);
      if (
        !current ||
        !(await this.files.withSettingsLock(() => this.matchesSettings(current, current.selection)))
      )
        await this.changedProposal();
      if (!(await confirmArguments?.(argumentDisclosure(before, after)))) return;
    }
    const current = await this.matchSettings(pending);
    const committed = await this.files.withSettingsLock(async () => {
      if (!current || !(await this.matchesSettings(current, current.selection))) return false;
      if (decision === "keep") {
        await this.keepSettings(current);
        return true;
      }
      if (confirm) {
        const bypass = Object.keys(after.agentArguments).filter(
          (agent) =>
            !isDeepStrictEqual(before.agentArguments[agent], after.agentArguments[agent]) &&
            hasBypassArgument(agent, after.agentArguments[agent] ?? []),
        );
        if (bypass.length) {
          await this.deps.acknowledgeBypass?.(bypass);
          if (!(await this.matchesSettings(current, current.selection))) return false;
        }
      }
      const approveTheme = current.weak.some(({ field }) => field[0] === "interfaceTheme");
      await this.applyValues(current, current.selection, approveTheme);
      return true;
    });
    if (!committed) await this.changedProposal();
    else if (decision === "keep") await this.reconcileSettings();
  }

  private async keepSettings(current: Pending): Promise<void> {
    try {
      const approved = this.approvedSettings(current);
      // commitSettings serializes any defensive palette fallback before replacing the file.
      await this.commitSettings(approved, approved, current.selection);
      return;
    } catch (error) {
      if (!(error instanceof ThemeValidationError) || error.reason !== "too-large") throw error;
    }
    await this.commitSettings(this.applied, this.applied);
    this.notice =
      "Restored the last approved settings. Other edits were dropped because they exceeded 64 KiB when combined.";
  }

  private async matchSettings(pending: Pending): Promise<Pending | undefined> {
    const current = await this.readSettings();
    if (current?.text !== pending.text) return undefined;
    const proposal = await this.inspectSettings(current);
    if (proposal.id === pending.id) return proposal;
    return undefined;
  }

  private async decideTheme(decision: "allow" | "keep", id: unknown): Promise<void> {
    const held = this.heldThemes.entries().next().value;
    if (!held) throw new Error("No change is waiting for approval");
    const [file, proposal] = held;
    if (id !== proposal.id) throw new Error("The change was replaced. Review it again.");
    const text = proposal.proposal.text;
    const expected = Buffer.from(text);
    const { parsed } = proposal.proposal;
    const previous = proposal.previous;
    const committed = await this.files.withSettingsLock(async () => {
      const current = await this.readSettings();
      const matches = async () =>
        (await settle(this.readCatalogTheme(file), null))?.equals(expected) === true;
      if (
        !current ||
        digest(current.text) !== proposal.settings ||
        effective(this.deps.defaults, current.values).interfaceTheme !== `user:${file.slice(7)}` ||
        !(await matches())
      )
        return false;
      if (decision === "keep" && previous) {
        const restored = restoreThemePalette(previous.text, text);
        if (!(await this.files.writeFile(`${file}/theme.json`, restored, expected))) return false;
      } else {
        if (!(await matches())) return false;
        if (decision === "allow") {
          this.acceptTheme(file, proposal.proposal);
          await settle(this.deps.themeBaseline.set(file, themeApproval(parsed)), undefined);
        } else this.declinedTheme = { file, paletteDigest: proposal.paletteDigest };
      }
      this.heldThemes.delete(file);
      return true;
    });
    if (!committed) await this.changedProposal();
    if (decision === "allow") this.refreshActiveArt(file);
    this.schedule();
  }

  private async changedProposal(): Promise<never> {
    await this.scanLive();
    throw new Error("The file changed. Review the new change.");
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.clearArtwork();
    clearTimeout(this.timer);
    this.themeWatchers.dispose();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    await this.queue.catch(ignore);
  }
}
