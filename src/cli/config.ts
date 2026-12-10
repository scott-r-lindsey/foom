import { IMAGE_BYTES, rasterImageFormat } from "../shared/image-paste";
import { themeBitmapSlots, validThemeBitmapFile } from "../shared/theme-bitmaps";
import { parseThemeFile } from "../shared/theme-files";
import { testCaptureRules } from "../node-common/probe-captures";
import { hasThemeManifest, isSingleLinkFile, THEME_MANIFEST } from "../node-common/theme-folder";
import { bundledAgentData } from "../shared/bundled-agent-data";
import { parseAgentManifest } from "../shared/agent-plugin-parser";
import { agentCapabilities } from "../shared/agent-capabilities";
import type { AgentCapabilityReport } from "../shared/agent-capability-report";
import { parsePluginManifest } from "../shared/plugin-parser";
import type { ConfigDirectory } from "./types";
import { soundDuration } from "./sound-duration";
import { constants } from "node:fs";
import type { Dirent } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { configJson, validateConfigJson } from "../shared/config-files";
import { SOUND_KINDS, validSoundFile } from "../shared/sounds";
import {
  matchesSoundHeader,
  soundSizeLimit,
  validSoundDuration,
  SOUND_FILE_LIMIT,
} from "../shared/sound-files";
import type { SoundKind } from "../shared/sound";
import type { ParsedThemeFile, ThemeDiagnostic, ThemeKind } from "../shared/theme-file";
import {
  flatThemeMessage,
  ThemeValidationError,
  themeCountLimit,
  themeDirectoryEntryLimit,
  themeFileLimit,
  validThemeFolder,
} from "../shared/theme-validation";

import type { ConfigFolderKind as FolderKind } from "../shared/config";
/** Foom-owned entries in the config root: its repository, docs, schemas and examples. */
const FOOM_OWNED = [
  ".git",
  ".gitignore",
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "schemas",
  "examples",
];
// Transient root files from the config writer and its Settings lock protocol.
const SETTINGS_LOCK = /^\.foom-settings\.lock(?:\.recovery){0,4}$/u;
const CONFIG_TEMPORARY = /^\.foom-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/u;
const fail = (reason: ThemeDiagnostic["reason"]): never => {
  throw new ThemeValidationError("$", reason);
};
const soundKind = (kind: FolderKind): kind is SoundKind =>
  SOUND_KINDS.some((value) => value === kind);

async function directoryIdentity(path: string, parent?: ConfigDirectory): Promise<ConfigDirectory> {
  const info = await lstat(path);
  if (!info.isDirectory()) fail("unsafe-file");
  const identity = {
    path,
    canonical: await realpath(path),
    ino: info.ino,
    dev: info.dev,
    ...(parent && { parent }),
  };
  if (parent && identity.canonical !== join(parent.canonical, basename(path))) fail("unsafe-file");
  await checkDirectory(identity);
  return identity;
}
async function checkDirectory(identity: ConfigDirectory): Promise<void> {
  if (identity.parent) await checkDirectory(identity.parent);
  const current = await lstat(identity.path);
  if (
    !current.isDirectory() ||
    current.ino !== identity.ino ||
    current.dev !== identity.dev ||
    (await realpath(identity.path)) !== identity.canonical
  )
    fail("unsafe-file");
}
/** Descriptor-bounded read. Refuse links and special files before opening, then recheck identity. */
async function read(
  path: string,
  max: number,
  parent: ConfigDirectory,
  refuseHardLinks = false,
): Promise<Uint8Array> {
  await checkDirectory(parent);
  const before = await lstat(path);
  if (!before.isFile() || (refuseHardLinks && before.nlink !== 1)) fail("unsafe-file");
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    await checkDirectory(parent);
    const info = await file.stat();
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev) fail("unsafe-file");
    if (info.size > max) fail("too-large");
    const bytes = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const next = await file.read(bytes, count, bytes.length - count, count);
      if (!next.bytesRead) break;
      count += next.bytesRead;
    }
    const after = await lstat(path);
    if (
      count !== info.size ||
      after.ino !== info.ino ||
      after.dev !== info.dev ||
      !after.isFile() ||
      (refuseHardLinks && after.nlink !== 1) ||
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs
    )
      fail("unsafe-file");
    await checkDirectory(parent);
    return bytes.subarray(0, count);
  } finally {
    await file.close();
  }
}
/** Offline validation checks references, sizes and signatures. Decoding belongs to main. */
async function validateBitmap(path: string, parent: ConfigDirectory): Promise<void> {
  const bytes = await read(path, IMAGE_BYTES, parent, true);
  const format = rasterImageFormat(bytes);
  if (!format || format === "gif") fail("image-format");
}

async function validateThemeAssets(
  parsed: Extract<ParsedThemeFile, { kind: "theme" }>,
  parent: ConfigDirectory,
  entries: readonly Dirent[],
): Promise<ThemeDiagnostic[]> {
  const diagnostics: ThemeDiagnostic[] = [];
  for (const slot of themeBitmapSlots) {
    for (const { file } of parsed.images?.[slot] ?? []) {
      try {
        await validateBitmap(join(parent.path, file), parent);
      } catch (error) {
        diagnostics.push({
          file,
          path: `$.images.${slot}`,
          reason: error instanceof ThemeValidationError ? error.reason : "image-unavailable",
          severity: "error",
        });
      }
    }
  }
  for (const kind of SOUND_KINDS) {
    const choice = parsed.theme.sounds?.[kind];
    if (choice?.source !== "user") continue;
    try {
      if (!entries.some(({ name }) => name === choice.file)) fail("unreadable");
      await validateSound(join(parent.path, choice.file), parent, kind, true);
    } catch (error) {
      diagnostics.push({
        file: choice.file,
        path: `$.sounds.${kind}`,
        reason: error instanceof ThemeValidationError ? error.reason : "unreadable",
        severity: "error",
      });
    }
  }
  return diagnostics;
}

async function readConfigText(path: string, parent: ConfigDirectory, themeManifest = false) {
  const bytes = await read(path, 65536, parent, themeManifest);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail("malformed-json");
  }
}

async function validateSound(
  path: string,
  parent: ConfigDirectory,
  kind: SoundKind,
  refuseHardLinks = false,
): Promise<void> {
  const file = basename(path);
  if (!validSoundFile(file)) fail("unsafe-file");
  const bytes = await read(path, soundSizeLimit(kind), parent, refuseHardLinks);
  if (!matchesSoundHeader(file, bytes.subarray(0, 512))) fail("invalid-value");
  const duration = await soundDuration(bytes, file).catch(() => Number.NaN);
  if (!validSoundDuration(kind, duration)) fail("invalid-value");
}

async function validateFile(
  path: string,
  parent: ConfigDirectory,
  kind: FolderKind | undefined,
  agents: AgentCapabilityReport[],
): Promise<readonly ThemeDiagnostic[]> {
  if (kind && soundKind(kind)) {
    await validateSound(path, parent, kind);
  } else {
    const text = await readConfigText(path, parent);
    const value = configJson(text);
    if (!kind && themeKind(value)) throw flatTheme();
    const diagnostics = validateConfigJson(
      text,
      kind === "agent" || kind === "forge" || kind === "settings" ? kind : undefined,
    );
    if (kind === "agent" || kind === "forge" || value["kind"] === "agent") {
      const loaded = parsePluginManifest(text);
      const identifier = loaded.kind === "agent" ? loaded.plugin.model.id : loaded.plugin.id;
      if (basename(path) !== `${identifier}.json`) fail("invalid-value");
      if (loaded.kind === "agent") {
        agents.push(agentCapabilities(loaded.plugin));
        const root = basename(dirname(path)) === "agents" ? dirname(dirname(path)) : dirname(path);
        const result = await testCaptureRules(
          root,
          identifier,
          loaded.plugin.model.attention.rules.map(({ lines, ...rule }) => ({
            ...rule,
            ...(lines === undefined ? {} : { lines }),
          })),
        );
        if (!result.passed)
          return [
            ...diagnostics,
            {
              file: "",
              path: "$.attention.rules",
              reason: "invalid-value",
              detail: "Saved screen captures fail attention rules",
            },
          ];
      }
    }
    return diagnostics;
  }
  return [];
}
function themeKind(value: Record<string, unknown>) {
  if (value["kind"] === "terminal-theme") return "terminal-theme";
  if (
    value["kind"] === "theme" ||
    (value["kind"] === undefined &&
      (value["version"] === 1 || value["version"] === 2) &&
      Object.hasOwn(value, "colors"))
  )
    return "theme";
}

function flatTheme() {
  return new ThemeValidationError("$", "theme-folder-required", flatThemeMessage);
}

function joinLabel(manifest: string, file: string): string {
  return `${manifest.slice(0, manifest.lastIndexOf("/") + 1)}${file}`;
}

async function boundedEntries(identity: ConfigDirectory, limit: number): Promise<Dirent[]> {
  const entries: Dirent[] = [];
  const directory = await opendir(identity.canonical);
  try {
    await checkDirectory(identity);
    for (let entry = await directory.read(); entry; entry = await directory.read()) {
      if (entries.length === limit) fail("too-many-files");
      entries.push(entry);
    }
    await checkDirectory(identity);
    return entries;
  } finally {
    await directory.close();
  }
}

/** Offline, read-only: only the explicitly supplied file/tree is ever inspected. */
export async function validateConfig(
  path: string,
): Promise<{ problems: ThemeDiagnostic[]; agents?: AgentCapabilityReport[]; code: number }> {
  const problems: ThemeDiagnostic[] = [];
  const agents: AgentCapabilityReport[] = [];
  const status = { ioError: false };
  const report = (file: string, error: unknown) => {
    if (!(error instanceof ThemeValidationError)) status.ioError = true;
    problems.push({
      file,
      ...(error instanceof ThemeValidationError && error.detail ? { detail: error.detail } : {}),
      path: error instanceof ThemeValidationError ? error.path : "$",
      reason: error instanceof ThemeValidationError ? error.reason : "unreadable",
    });
  };
  const appendDiagnostics = (label: string, diagnostics: readonly ThemeDiagnostic[]) => {
    for (const diagnostic of diagnostics)
      problems.push({
        ...diagnostic,
        file: diagnostic.file ? joinLabel(label, diagnostic.file) : label,
      });
  };
  const visitFile = async (
    file: string,
    label: string,
    parent: ConfigDirectory,
    kind?: FolderKind,
  ) => {
    try {
      appendDiagnostics(label, await validateFile(file, parent, kind, agents));
    } catch (error) {
      report(label, error);
    }
  };
  const themeFolder = async (
    directory: string,
    label: string,
    kind: ThemeKind | undefined,
    parent?: ConfigDirectory,
  ) => {
    try {
      if (!validThemeFolder(basename(directory))) fail("unsafe-file");
      const identity = await directoryIdentity(directory, parent);
      const entries = await boundedEntries(identity, themeFileLimit);
      let invalid = false;
      for (const { name } of entries) {
        await checkDirectory(identity);
        try {
          const info = await lstat(join(directory, name));
          if (
            !isSingleLinkFile(info) ||
            (name !== THEME_MANIFEST &&
              !validThemeBitmapFile(name) &&
              !(kind !== "terminal-theme" && validSoundFile(name)) &&
              !CONFIG_TEMPORARY.test(name))
          )
            fail("unsafe-file");
        } catch (error) {
          invalid = true;
          report(`${label}/${name}`, error);
        }
      }
      await checkDirectory(identity);
      if (invalid) return;
      const name = `${label}/${THEME_MANIFEST}`;
      try {
        if (!hasThemeManifest(entries)) fail("missing-key");
        const text = await readConfigText(join(directory, THEME_MANIFEST), identity, true);
        const value = configJson(text);
        const expected = kind ?? themeKind(value);
        if (!expected) return fail("invalid-value");
        if (expected === "terminal-theme") {
          const sounds = entries.filter((entry) => validSoundFile(entry.name));
          for (const entry of sounds)
            report(`${label}/${entry.name}`, new ThemeValidationError("$", "unsafe-file"));
          if (sounds.length) return;
        }
        let diagnostics = validateConfigJson(text, expected);
        if (
          expected === "theme" &&
          (Object.hasOwn(value, "images") || Object.hasOwn(value, "sounds"))
        ) {
          const parsed = parseThemeFile(text, expected);
          if (parsed.kind === "theme")
            diagnostics = [
              ...diagnostics,
              ...(await validateThemeAssets(parsed, identity, entries)),
            ];
        }
        appendDiagnostics(name, diagnostics);
      } catch (error) {
        report(name, error);
      }
    } catch (error) {
      report(label, error);
    }
  };

  const folder = async (
    directory: string,
    label: string,
    kind: FolderKind,
    parent?: ConfigDirectory,
  ) => {
    try {
      if (parent) await checkDirectory(parent);
      const identity = await directoryIdentity(directory, parent);
      if (kind === "theme" || kind === "terminal-theme") {
        const entries = await boundedEntries(identity, themeDirectoryEntryLimit);
        if (
          entries.filter((entry) => entry.isDirectory() && validThemeFolder(entry.name)).length >
          themeCountLimit
        )
          fail("too-many-themes");
        for (const entry of entries) {
          const name = label ? `${label}/${entry.name}` : entry.name;
          if (entry.isDirectory() && validThemeFolder(entry.name))
            await themeFolder(join(directory, entry.name), name, kind, identity);
          else if (entry.isFile() && /\.json$/iu.test(entry.name)) report(name, flatTheme());
          else report(name, new ThemeValidationError("$", "unsafe-file"));
        }
        return;
      }
      const entries = await opendir(directory);
      let count = 0;
      const limit = soundKind(kind)
        ? SOUND_FILE_LIMIT
        : kind === "config"
          ? 16
          : kind === "sounds"
            ? 4
            : 50;
      for await (const entry of entries) {
        if (++count > limit) {
          report(label, new ThemeValidationError("$", "too-many-files"));
          break;
        }
        await checkDirectory(identity);
        const file = join(directory, entry.name);
        const name = label ? `${label}/${entry.name}` : entry.name;
        let child: FolderKind | undefined;
        if (kind === "config") {
          // Foom writes these itself; validation covers only the agent-editable formats.
          if (FOOM_OWNED.includes(entry.name)) continue;
          if (SETTINGS_LOCK.test(entry.name) || CONFIG_TEMPORARY.test(entry.name)) {
            try {
              if (!(await lstat(file)).isFile()) fail("unsafe-file");
            } catch (error) {
              // A live writer can remove the transient entry after enumeration.
              if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
                report(name, error);
            }
            continue;
          }
          if (entry.name === "captures") {
            const captures = await directoryIdentity(file);
            if (dirname(captures.canonical) !== identity.canonical) fail("unsafe-file");
            for (const data of bundledAgentData) {
              const builtin = parseAgentManifest(JSON.stringify(data), "bundled").model;
              try {
                const result = await testCaptureRules(
                  directory,
                  builtin.id,
                  builtin.attention.rules.map(({ lines, ...rule }) => ({
                    ...rule,
                    ...(lines === undefined ? {} : { lines }),
                  })),
                );
                if (!result.passed)
                  problems.push({
                    file: `captures/${builtin.id}`,
                    path: "$",
                    reason: "invalid-value",
                    detail: "Saved screen captures fail attention rules",
                  });
              } catch (error) {
                report(`captures/${builtin.id}`, error);
              }
            }
            await checkDirectory(captures);
            continue;
          }
          if (entry.name === "settings.json") {
            await visitFile(file, name, identity, "settings");
            continue;
          }
          if (entry.name === "themes") child = "theme";
          if (entry.name === "terminal-themes") child = "terminal-theme";
          if (entry.name === "sounds") child = "sounds";
          if (entry.name === "agents") child = "agent";
          if (entry.name === "forges") child = "forge";
        } else if (kind === "sounds") child = SOUND_KINDS.find((value) => value === entry.name);
        else {
          if (soundKind(kind) && entry.name === ".gitkeep") continue;
          if (
            !(soundKind(kind)
              ? validSoundFile(entry.name)
              : /^[a-z][a-z0-9-]{0,39}\.json$/u.test(entry.name))
          )
            report(name, new ThemeValidationError("$", "unsafe-file"));
          else await visitFile(file, name, identity, kind);
          continue;
        }
        if (child) await folder(file, name, child, identity);
        else report(name, new ThemeValidationError("$", "unsafe-file"));
      }
      await checkDirectory(identity);
    } catch (error) {
      report(label, error);
    }
  };
  const absolute = resolve(path);
  try {
    const info = await lstat(absolute);
    if (info.isDirectory()) {
      const name = basename(absolute);
      const kind =
        name === "forges"
          ? "forge"
          : name === "agents"
            ? "agent"
            : name === "themes"
              ? "theme"
              : name === "terminal-themes"
                ? "terminal-theme"
                : name === "sounds"
                  ? "sounds"
                  : (SOUND_KINDS.find((value) => value === name) ?? "config");
      const parentName = basename(dirname(absolute));
      if (parentName === "themes" || parentName === "terminal-themes") {
        const parent = await directoryIdentity(dirname(absolute));
        await themeFolder(
          absolute,
          name,
          parentName === "themes" ? "theme" : "terminal-theme",
          parent,
        );
      } else if (
        (kind === "config" || kind === "theme" || kind === "terminal-theme") &&
        hasThemeManifest(
          await boundedEntries(await directoryIdentity(absolute), themeDirectoryEntryLimit),
        )
      ) {
        await themeFolder(absolute, name, undefined);
      } else if (kind === "theme" || kind === "terminal-theme") {
        await folder(absolute, name, kind);
      } else await folder(absolute, "", kind);
    } else {
      const parentName = basename(dirname(absolute));
      if (
        (parentName === "themes" || parentName === "terminal-themes") &&
        info.isFile() &&
        /\.json$/iu.test(absolute)
      )
        throw flatTheme();
      const kind = SOUND_KINDS.find((value) => value === parentName);
      await visitFile(
        absolute,
        basename(absolute),
        await directoryIdentity(dirname(absolute)),
        kind,
      );
    }
  } catch (error) {
    report(basename(absolute), error);
  }
  problems.sort((a, b) => a.file.localeCompare(b.file) || a.path.localeCompare(b.path));
  return {
    problems,
    ...(agents.length ? { agents: agents.sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    code: status.ioError ? 2 : problems.some((problem) => problem.severity !== "warning") ? 1 : 0,
  };
}
