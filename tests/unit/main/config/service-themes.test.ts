import { cp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { ConfigFiles } from "../../../../src/main/config/files";
import { ApplicationError } from "../../../../src/shared/application-errors";
import { configPart } from "../../../../src/main/config/approval";
import { SettingsStore } from "../../../../src/main/setup/settings";
import { ConfigService } from "../../../../src/main/config/service";
import type { ConfigServiceDependencies } from "../../../../src/main/config/service";
import { digest } from "../../../../src/main/config/layout";
import {
  ThemeBitmaps,
  ThemeLibrary,
  themeBitmapResponse,
} from "../../../../src/main/themes/library";
import { parseThemeFile } from "../../../../src/shared/theme-files";
import { DEFAULT_SETTINGS } from "../../../../src/main/setup/settings";
import { fixture, palette, theme, restart, services } from "./service-fixture";

test("themes are checked on add, update and removal; invalid themes are rejected", async () => {
  const f = await fixture();
  await f.service.initialize();
  await f.write("themes/deep", theme("Deep"));
  let status = await f.service.refresh();
  expect(status.rejected).toEqual([]);
  await f.write("themes/deep", theme("Deep", { ...palette.colors, accent: "red" }));
  status = await f.service.refresh();
  expect(status.rejected).toEqual([
    { file: "themes/deep/theme.json", reason: "$.colors.accent: not-a-color" },
  ]);
  await f.write(
    "terminal-themes/t",
    JSON.stringify({
      kind: "terminal-theme",
      name: "Term",
      background: "#000000",
      foreground: "#ffffff",
      cursor: "#ffffff",
      ansi: Array.from({ length: 16 }, () => "#808080"),
    }),
  );
  expect((await f.service.refresh()).rejected).toHaveLength(1);
  await rm(path.join(f.folder, "themes/deep"), { recursive: true });
  status = await f.service.refresh();
  expect(status.rejected).toEqual([]);
  await mkdir(path.join(f.folder, "themes/dir/theme.json"), { recursive: true });
  expect((await f.service.refresh()).rejected).toEqual([
    { file: "themes/dir/theme.json", reason: "$: unsafe-file" },
  ]);
});

test.skipIf(process.platform !== "linux")(
  "non-UTF-8 theme filenames have distinct rejection identities",
  async () => {
    const f = await fixture();
    await f.service.initialize();
    const prefix = Buffer.from(path.join(f.folder, "themes", "bad-"));
    const filename = (byte: number) =>
      Buffer.concat([prefix, Buffer.from([byte]), Buffer.from(".json")]);
    await writeFile(filename(0xfe), "{}");
    await writeFile(filename(0xff), "{}");
    const rejected = (await f.service.refresh()).rejected;
    expect(rejected.map(({ file }) => file)).toEqual(["themes/bad-�.json", "themes/bad-�.json"]);
    expect(new Set(rejected.map(({ fileId, file }) => fileId ?? file)).size).toBe(2);
    await rm(filename(0xfe));
    const remaining = (await f.service.refresh()).rejected;
    expect(remaining).toHaveLength(1);
    expect(rejected).toContainEqual(remaining[0]);
  },
);

test("the production picker continues hot reload after replacing the config root", async () => {
  const f = await fixture({
    realWatch: true,
    onThemeFilesChanged: () => {
      library.filesChanged();
    },
  });
  const library: ThemeLibrary = new ThemeLibrary(
    f.folder,
    undefined,
    (file, text, parsed) => f.service.reviewTheme(file, text, parsed),
    undefined,
    { watchFiles: false },
  );
  const name = () => library.snapshot().interface[0]?.theme.name;
  try {
    await f.write("themes/sample", theme("Original"));
    await f.service.initialize();
    await library.initialize();
    expect(name()).toBe("Original");
    const retired = path.join(f.root, "retired");
    await rename(f.folder, retired);
    await cp(retired, f.folder, { recursive: true });
    await f.write("themes/sample", theme("Replacement"));
    await vi.waitFor(
      () => {
        expect(name()).toBe("Replacement");
      },
      { timeout: 4000 },
    );
    await f.write("themes/sample", theme("Edited"));
    await vi.waitFor(
      () => {
        expect(name()).toBe("Edited");
      },
      { timeout: 4000 },
    );
  } finally {
    library.dispose();
  }
});

test.skipIf(process.platform === "win32")("linked theme files are refused", async () => {
  const f = await fixture();
  await f.service.initialize();
  await writeFile(path.join(f.root, "outside.json"), theme("Outside"));
  await mkdir(path.join(f.folder, "themes/link"));
  await symlink(path.join(f.root, "outside.json"), path.join(f.folder, "themes/link/theme.json"));
  expect((await f.service.refresh()).rejected).toEqual([
    { file: "themes/link/theme.json", reason: "$: unsafe-file" },
  ]);
});

test("Config reports both rejected theme files when their bounded labels match", async () => {
  const f = await fixture();
  await f.service.initialize();
  const prefix = "a".repeat(100);
  for (const suffix of ["1", "2"])
    await writeFile(path.join(f.folder, "themes", `${prefix}${suffix}.json`), "{}");
  const { rejected } = await f.service.refresh();
  expect(rejected.map(({ file }) => file)).toEqual([`themes/${prefix}`, `themes/${prefix}`]);
  expect(new Set(rejected.map(({ fileId }) => fileId)).size).toBe(2);
});

test.skipIf(process.platform === "win32")(
  "the config-backed picker reports an in-folder manifest symlink",
  async () => {
    const f = await fixture();
    await f.service.initialize();
    await f.write("themes/link/source.json", theme("Linked"));
    await symlink("source.json", path.join(f.folder, "themes/link/theme.json"));
    const library = new ThemeLibrary(f.folder, undefined, (file, text, parsed) =>
      f.service.reviewTheme(file, text, parsed),
    );
    try {
      await library.initialize();
      expect(library.snapshot()).toMatchObject({
        interface: [],
        errors: [{ file: "link/theme.json", reason: "unsafe-file" }],
      });
    } finally {
      library.dispose();
    }
  },
);

test("the picker discovers a manifest copied before the new folder watch is installed", async () => {
  const notifications = new Map<string, (file: string | null) => void>();
  let reload: Promise<void> | undefined;
  const f = await fixture({
    watch(directory, changed) {
      notifications.set(directory, changed);
      return { close: () => notifications.delete(directory) };
    },
    onThemeFilesChanged: () => {
      reload = library.reload();
    },
  });
  const library: ThemeLibrary = new ThemeLibrary(
    f.folder,
    undefined,
    (file, text, parsed) => f.service.reviewTheme(file, text, parsed),
    undefined,
    { watchFiles: false },
  );
  const folder = path.join(f.folder, "themes", "late");
  const entered = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  try {
    await f.service.initialize();
    await library.initialize();
    await mkdir(folder);
    const files = new ConfigFiles({ root: f.folder });
    const original = files.themeFolder.bind(files);
    const barrier = vi
      .spyOn(ConfigFiles.prototype, "themeFolder")
      .mockImplementationOnce(async (...args) => {
        entered.resolve(undefined);
        await resume.promise;
        return original(...args);
      });
    try {
      notifications.get(path.dirname(folder))?.("late");
      await entered.promise;
      await reload;
      // The native parent watch only observed mkdir. The copy has no child subscriber yet.
      expect(notifications.has(folder)).toBe(false);
      await f.write("themes/late", theme("Late"));
    } finally {
      resume.resolve(undefined);
      barrier.mockRestore();
    }
    await vi.waitFor(() => {
      expect(library.snapshot().interface.map(({ id }) => id)).toEqual(["user:late"]);
      expect(library.snapshot().errors).toEqual([]);
    });
  } finally {
    library.dispose();
    await reload;
  }
});

test("active theme edits are held before display, Keep restores and Allow accepts the exact proposal", async () => {
  const replace = vi.fn(rename);
  const f = await fixture({ rename: replace });
  await f.service.initialize();
  const original = theme("Personal");
  await f.write("themes/personal", original);
  for (let index = 0; index < 49; index++)
    await f.write(`themes/personal/art-${String(index)}.png`, "");
  await f.service.refresh();
  await f.selectTheme("personal");
  const proposed = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  await f.write("themes/personal", proposed);
  await f.service.refresh();
  expect(f.service.status().pending).toMatchObject({
    file: "themes/personal/theme.json",
    detail: "attention-distinctness",
  });
  const { parseThemeFile } = await import("../../../../src/shared/theme-files");
  expect(
    (await f.service.reviewTheme("themes/personal", proposed, parseThemeFile(proposed, "theme")))
      ?.parsed,
  ).toEqual(parseThemeFile(original, "theme"));
  await expect(f.service.decide("allow", "old")).rejects.toThrow("replaced");
  const observer = new ThemeLibrary(f.folder, undefined, undefined, undefined, {
    watchFiles: false,
  });
  try {
    replace.mockImplementationOnce(async (from, to) => {
      await observer.reload();
      await rename(from, to);
    });
    await f.decide("keep");
    expect(observer.snapshot().interface.map(({ id }) => id)).toEqual(["user:personal"]);
    expect(observer.snapshot().errors.some(({ reason }) => reason === "too-many-files")).toBe(
      false,
    );
  } finally {
    observer.dispose();
  }
  expect(await f.read("themes/personal")).toBe(original);
  await f.write("themes/personal", proposed);
  await f.service.refresh();
  await f.decide("allow");
  expect(f.service.status().pending).toBeNull();
  expect(
    (await f.service.reviewTheme("themes/personal", proposed, parseThemeFile(proposed, "theme")))
      ?.parsed,
  ).toEqual(parseThemeFile(proposed, "theme"));
});

test("a delayed library review cannot clear a newer held theme edit", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const original = theme("Personal");
  await f.write(file, original);
  await f.service.refresh();
  await f.selectTheme("personal");
  const proposed = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  await f.write(file, proposed);
  await f.service.refresh();
  const pending = f.service.status().pending;
  expect(pending?.file).toBe(`${file}/theme.json`);
  // The library read the safe version before the edit, but its review was queued
  // behind the config scan that held the newer proposal.
  expect(
    (await f.service.reviewTheme(file, original, parseThemeFile(original, "theme")))?.parsed,
  ).toEqual(parseThemeFile(original, "theme"));
  expect(f.service.status().pending).toEqual(pending);
  await f.decide("keep");
  expect(await f.read(file)).toBe(original);
});

test("a library review can publish a safe edit without recording approval", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const warned = theme("Approved", { ...palette.colors, attention: palette.colors.ink });
  await f.write(file, warned);
  await f.selectTheme("personal");
  const approval = f.themeBaselines.get(file);
  expect(approval).toHaveProperty("paletteDigest");

  const edited = theme("Safe edit");
  await f.write(file, edited);
  const parsed = parseThemeFile(edited, "theme");
  expect((await f.service.reviewTheme(file, edited, parsed))?.parsed).toEqual(parsed);
  expect(f.service.activePalette()?.theme?.name).toBe("Safe edit");
  expect(f.themeBaselines.get(file)).toEqual(approval);
});

test("a delayed library review cannot resurrect a removed theme or its approval baseline", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const original = theme("Personal");
  await f.write(file, original);
  await f.service.refresh();
  await rm(path.join(f.folder, file), { recursive: true });
  await f.service.refresh();
  expect(
    await f.service.reviewTheme(file, original, parseThemeFile(original, "theme")),
  ).toBeUndefined();
  expect(f.themeBaselines.has(file)).toBe(false);
  expect(f.service.status().pending).toBeNull();
});

test("inactive themes and hue-only warnings apply; file selection is held and UI selection is direct", async () => {
  const f = await fixture();
  await f.service.initialize();
  await f.write(
    "themes/personal",
    theme("Personal", { ...palette.colors, attention: palette.colors.ink }),
  );
  await f.service.refresh();
  expect(f.service.status().pending).toBeNull();
  await f.settings({ interfaceTheme: "user:personal" });
  await f.service.refresh();
  expect(f.service.status().pending?.detail).toBe("interfaceTheme: attention-distinctness");
  await f.decide("keep");
  await f.selectTheme("personal");
  expect(f.service.status().pending).toBeNull();
  await f.write("themes/personal", theme("Personal", { ...palette.colors, attention: "#3ee0ff" }));
  await f.service.refresh();
  expect(f.service.status().pending).toBeNull();
});

test("Keep rechecks a proposed theme weakened by an independent library review", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const interfaceTheme = "user:personal";
  await f.write(file, theme("Personal"));
  await f.settings({ hooks: false, interfaceTheme, interfaceScale: 120 });
  const pending = (await f.service.refresh()).pending;
  expect(pending?.detail).toBe("hooks: on → off");

  const warned = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  await f.write(file, warned);
  const parsed = parseThemeFile(warned, "theme");
  // The independent library callback runs before the settings watcher rescans.
  expect(await f.service.reviewTheme(file, warned, parsed)).toEqual({
    parsed,
    digest: digest(warned),
  });
  expect(f.service.status().pending).toEqual(pending);
  await expect(f.service.decide("keep", pending?.id)).rejects.toThrow("file changed");
  expect(f.service.status().pending?.detail).toContain("interfaceTheme: attention-distinctness");
  expect((await f.decide("keep")).pending).toBeNull();

  expect(f.applied.at(-1)).toEqual({ interfaceScale: 120 });
  expect(JSON.parse(await f.read("settings.json"))).toEqual({
    kind: "settings",
    interfaceScale: 120,
  });
  expect(f.copy()).toBe(await f.read("settings.json"));
  expect((await f.service.refresh()).pending).toBeNull();
  const again = await restart(f);
  expect(again.status().pending).toBeNull();
});

test.each(["save", "keep"])(
  "a palette weakened at the settings rename stays unapproved after %s",
  async (decision) => {
    const { promise: renaming, resolve: atRename } = Promise.withResolvers<undefined>();
    const { promise: resume, resolve: finishRename } = Promise.withResolvers<undefined>();
    let pause = false;
    const f = await fixture({
      rename: async (from, to) => {
        if (pause && to === path.join(f.folder, "settings.json")) {
          pause = false;
          atRename(undefined);
          await resume;
        }
        await rename(from, to);
      },
    });
    await f.service.initialize();
    const file = "themes/personal";
    const interfaceTheme = "user:personal";
    const warned = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
    await f.write(file, theme("Personal"));
    await f.settings({ hooks: false, interfaceTheme, interfaceScale: 110 });
    expect((await f.service.refresh()).pending?.detail).toBe("hooks: on → off");
    // Put the warned palette in the library, then expose safe bytes only
    // for the locked preflight. No config watcher runs during the write.
    await f.write(file, warned);
    await f.service.reviewTheme(file, warned, parseThemeFile(warned, "theme"));
    await f.write(file, theme("Personal"));
    pause = true;
    const saving =
      decision === "save" ? f.service.write({ interfaceScale: 120 }) : f.decide("keep");
    await renaming;
    try {
      await f.write(file, warned);
    } finally {
      finishRename(undefined);
    }
    await saving;

    const interfaceScale = decision === "save" ? 120 : 110;
    expect(JSON.parse(await f.read("settings.json"))).toEqual({
      kind: "settings",
      ...(decision === "save" ? { hooks: false } : {}),
      interfaceTheme,
      interfaceScale,
    });
    expect(f.applied.at(-1)).toEqual({ interfaceScale });
    expect(f.applied.every((values) => values.interfaceTheme !== interfaceTheme)).toBe(true);
    expect(JSON.parse(f.copy() ?? "")).toEqual({ kind: "settings", interfaceScale });
    expect(f.baseline()).toBe(digest(f.copy() ?? ""));
    const detail =
      (decision === "save" ? "hooks: on → off, " : "") + "interfaceTheme: attention-distinctness";
    expect(f.service.status().pending?.detail).toBe(detail);
    expect((await f.service.refresh()).pending?.detail).toBe(detail);
    expect((await restart(f)).status().pending?.detail).toBe(detail);
  },
);

test("an invalid palette cannot inherit approval from a cached safe palette on selection", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const safe = theme("Personal");
  await f.write(file, safe);
  await f.service.reviewTheme(file, safe, parseThemeFile(safe, "theme"));
  await f.write(file, "{");
  await f.settings({ interfaceTheme: "user:personal" });
  await f.service.write({ interfaceScale: 120 });
  expect(f.applied.at(-1)).toEqual({ interfaceScale: 120 });
  expect(f.service.status().pending?.detail).toBe("interfaceTheme: palette unavailable");
});

test("a replaced theme proposal cannot be approved, and invalid replacements clear the obsolete hold", async () => {
  const f = await fixture();
  await f.service.initialize();
  await f.write("themes/personal", theme("Personal"));
  await f.service.refresh();
  await f.selectTheme("personal");
  await f.write(
    "themes/personal",
    theme("Personal", { ...palette.colors, attention: palette.colors.ink }),
  );
  await f.service.refresh();
  const id = f.service.status().pending?.id;
  await f.write("themes/personal", "{");
  await expect(f.service.decide("allow", id)).rejects.toThrow("file changed");
  expect(f.service.status().pending).toBeNull();
  expect(f.service.status().rejected).toEqual([
    { file: "themes/personal/theme.json", reason: "$: malformed-json" },
  ]);
});

test("file selection checks the warned palette retained after an invalid edit", async () => {
  const f = await fixture();
  await f.service.initialize();
  const library = new ThemeLibrary(f.folder, undefined, (file, text, parsed) =>
    f.service.reviewTheme(file, text, parsed),
  );
  try {
    await library.initialize();
    await f.write(
      "themes/personal",
      theme("Personal", {
        ...palette.colors,
        attention: palette.colors.ink,
      }),
    );
    await library.reload();
    await f.service.refresh();
    const retained = library.snapshot().interface;
    expect(retained).toHaveLength(1);
    await f.write("themes/personal", "{");
    await library.reload();
    await f.service.refresh();
    expect(library.snapshot().interface).toEqual(retained);
    await f.settings({ interfaceTheme: "user:personal" });
    expect((await f.service.refresh()).pending?.detail).toBe(
      "interfaceTheme: attention-distinctness, interfaceTheme: palette unavailable",
    );
    expect(f.applied.at(-1)?.interfaceTheme).not.toBe("user:personal");
    await f.decide("keep");
    expect(f.service.status().pending).toBeNull();
    await f.settings({ interfaceTheme: "user:personal" });
    await f.service.refresh();
    await f.decide("allow");
    expect(f.applied.at(-1)?.interfaceTheme).toBe("user:personal");
  } finally {
    library.dispose();
  }
});

test("an accepted area warning does not approve a newly weakened area", async () => {
  const f = await fixture();
  await f.service.initialize();
  const menu = { attention: palette.colors.ink };
  const original = JSON.stringify({
    version: 2,
    name: "Personal",
    base: palette.base,
    colors: palette.colors,
    areas: { menus: menu },
  });
  const proposed = JSON.stringify({
    version: 2,
    name: "Personal",
    base: palette.base,
    colors: palette.colors,
    areas: { menus: menu, sidebar: menu },
  });
  await f.write("themes/personal", original);
  await f.service.refresh();
  await f.selectTheme("personal");
  await f.service.refresh();
  await f.write("themes/personal", proposed);
  expect((await f.service.refresh()).pending?.file).toBe("themes/personal/theme.json");
  expect(
    (await f.service.reviewTheme("themes/personal", proposed, parseThemeFile(proposed, "theme")))
      ?.parsed,
  ).toEqual(parseThemeFile(original, "theme"));
  await f.decide("keep");
  expect(await f.read("themes/personal")).toBe(original);
  await f.write("themes/personal", proposed);
  await f.service.refresh();
  await f.decide("allow");
  expect((await f.service.refresh()).pending).toBeNull();
  expect(
    (await f.service.reviewTheme("themes/personal", proposed, parseThemeFile(proposed, "theme")))
      ?.parsed,
  ).toEqual(parseThemeFile(proposed, "theme"));
});

test("a theme an agent weakened while Foom was closed is held after a restart", async () => {
  const f = await fixture();
  await f.service.initialize();
  const original = theme("Personal");
  await f.write("themes/personal", original);
  await f.service.refresh();
  await f.selectTheme("personal");
  expect(f.themeBaselines.get("themes/personal")).toHaveProperty("paletteDigest");
  const settings = await f.read("settings.json");
  const approval = f.themeBaselines.get("themes/personal");
  // While Foom is closed, an agent weakens the active theme.
  await f.service.dispose();
  const weak = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  await f.write("themes/personal", weak);
  const again = await restart(f);
  expect(again.status().pending).toMatchObject({ file: "themes/personal/theme.json" });
  // The file's palette is the weak one, so nothing from it is shown.
  expect(
    await again.reviewTheme("themes/personal", weak, parseThemeFile(weak, "theme")),
  ).toBeUndefined();
  // With no safe version to restore, Keep it on uses fallback colors for this session.
  await again.decide("keep", again.status().pending?.id);
  expect((await again.refresh()).pending).toBeNull();
  expect(again.activePalette()).toMatchObject({ id: "user:personal", theme: undefined });
  expect(await f.read("settings.json")).toBe(settings);
  expect(await f.read("themes/personal")).toBe(weak);
  expect(f.themeBaselines.get("themes/personal")).toEqual(approval);
  await f.write("themes/personal", original);
  expect((await again.refresh()).pending).toBeNull();
  expect(again.activePalette()?.theme?.colors.attention).toBe(palette.colors.attention);
  await f.write("themes/personal", weak);
  expect((await again.refresh()).pending?.file).toBe("themes/personal/theme.json");
});

test("safe live theme edits survive restart under the original approval", async () => {
  const f = await fixture();
  const file = "themes/personal";
  await f.service.initialize();
  await f.write(file, theme("Personal"));
  await f.selectTheme("personal");
  const colors = { ...palette.colors, attention: palette.colors.ink };
  await f.write(file, theme("Personal", colors));
  expect((await f.service.refresh()).pending?.file).toBe(`${file}/theme.json`);
  await f.decide("allow");
  const approved = f.themeBaselines.get(file);
  expect(approved).toMatchObject({ attentionConflicts: { "colors:attention~ink": 0 } });

  const safe = theme("Personal", { ...colors, bg: "#000000" });
  await f.write(file, safe);
  expect((await f.service.refresh()).pending).toBeNull();
  expect(f.service.activePalette()?.theme?.colors.bg).toBe("#000000");
  expect(f.themeBaselines.get(file)).toEqual(approved);
  const again = await restart(f);
  expect(again.activePalette()?.theme?.colors.bg).toBe("#000000");
  expect(again.status().pending).toBeNull();
  expect(f.themeBaselines.get(file)).toEqual(approved);

  // A warning can disappear and later return up to its explicitly approved strength.
  await f.write(file, theme("Personal"));
  expect((await again.refresh()).pending).toBeNull();
  await f.write(file, safe);
  expect((await again.refresh()).pending).toBeNull();
  expect(f.themeBaselines.get(file)).toEqual(approved);
});

test("a theme this profile approved stays approved after a restart", async () => {
  const f = await fixture();
  await f.service.initialize();
  await f.write("themes/personal", theme("Personal"));
  await f.service.refresh();
  await f.selectTheme("personal");
  const weak = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  await f.write("themes/personal", weak);
  await f.service.refresh();
  await f.decide("allow");
  expect(f.themeBaselines.get("themes/personal")).toHaveProperty("paletteDigest");
  const again = await restart(f);
  expect(again.status().pending).toBeNull();
  expect(
    (await again.reviewTheme("themes/personal", weak, parseThemeFile(weak, "theme")))?.parsed,
  ).toEqual(parseThemeFile(weak, "theme"));
  const approved = f.themeBaselines.get("themes/personal");
  await rm(path.join(f.folder, "themes/personal/theme.json"));
  await again.refresh();
  expect(again.activePalette()?.theme).toBeUndefined();
  expect(f.themeBaselines.get("themes/personal")).toEqual(approved);
  await rm(path.join(f.folder, "themes/personal"), { recursive: true });
  await again.refresh();
  expect(f.themeBaselines.get("themes/personal")).toEqual(approved);
  await f.write("themes/personal", weak);
  expect((await again.refresh()).pending).toBeNull();
});

test("an approved attention conflict does not approve a new one on the same color", async () => {
  const f = await fixture();
  await f.service.initialize();
  // Approved: needs-you matches done. Proposed: it now also matches muted text.
  const original = theme("Personal", { ...palette.colors, attention: palette.colors.done });
  const proposed = theme("Personal", {
    ...palette.colors,
    attention: palette.colors.done,
    muted: palette.colors.done,
  });
  await f.write("themes/personal", original);
  await f.service.refresh();
  await f.selectTheme("personal");
  await f.write("themes/personal", proposed);
  expect((await f.service.refresh()).pending?.file).toBe("themes/personal/theme.json");
  await f.decide("keep");
  expect(await f.read("themes/personal")).toBe(original);
});

test.each(["reload", "restart"])(
  "a %s holds a stronger version of an approved conflict",
  async (mode) => {
    const f = await fixture();
    await f.service.initialize();
    const file = "themes/personal";
    const colors = { ...palette.colors, attention: palette.colors.done };
    const original = theme("Personal", { ...colors, attention: "#70e1a4" });
    await f.write(file, original);
    await f.selectTheme("personal");
    const approved = f.themeBaselines.get(file);
    await f.write(file, theme("Personal", colors));
    const service = mode === "restart" ? await restart(f) : f.service;
    expect((await service.refresh()).pending?.file).toBe(`${file}/theme.json`);
    expect(f.themeBaselines.get(file)).toEqual(approved);
  },
);

test("new area, gradient-stop and scrollbar attention conflicts use the existing approval gate", async () => {
  for (const areas of [
    { "tile-headers": { attention: palette.colors.ink } },
    {
      sidebar: {
        bg: "#000000",
        gradient: {
          angle: 90,
          stops: [
            ["#000000", 0],
            ["#020202", 100],
          ],
        },
      },
    },
    { board: { scrollbar: "#010101" } },
  ]) {
    const f = await fixture();
    await f.service.initialize();
    const file = "themes/extended";
    // Explicit UI selection approves existing global conflicts, not new area/stop pairs.
    const original = JSON.stringify({
      ...palette,
      version: 2,
      colors: { ...palette.colors, attention: "#010101" },
    });
    await f.write(file, original);
    await f.service.refresh();
    await f.selectTheme("extended");
    const proposed = JSON.stringify({
      ...palette,
      version: 2,
      colors: { ...palette.colors, attention: "#010101" },
      areas,
    });
    await f.write(file, proposed);
    expect((await f.service.refresh()).pending?.detail).toBe("attention-distinctness");
    expect(
      (await f.service.reviewTheme(file, proposed, parseThemeFile(proposed, "theme")))?.parsed,
    ).toEqual(parseThemeFile(original, "theme"));
    await f.decide("keep");
    expect(await f.read(file)).toBe(original);
  }
});

test.each(["save", "scan"])(
  "a %s activates the checked palette even when the catalog still has warned bytes",
  async (operation) => {
    const f = await fixture();
    await f.service.initialize();
    const file = "themes/personal";
    const id = "user:personal";
    const safe = theme("Personal");
    const warned = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
    const library = new ThemeLibrary(
      f.folder,
      undefined,
      (file, text, parsed) => f.service.reviewTheme(file, text, parsed),
      () => f.service.activePalette(),
    );
    await f.write(file, warned);
    try {
      await library.initialize();
    } finally {
      // Freeze the last published catalog until after the config operation.
      library.dispose();
    }
    expect(library.snapshot().interface[0]?.theme.colors.attention).toBe(palette.colors.ink);
    await f.write(file, safe);
    await f.settings({ interfaceTheme: id });
    const files = new ConfigFiles({ root: f.folder });
    const read = files.read.bind(files);
    let paletteReads = 0;
    const barrier = vi.spyOn(ConfigFiles.prototype, "read").mockImplementation(async (relative) => {
      const bytes = await read(relative);
      if (relative === `${file}/theme.json` && ++paletteReads === (operation === "save" ? 3 : 2))
        await f.write(file, warned);
      return bytes;
    });
    try {
      if (operation === "save") await f.service.write({ interfaceScale: 120 });
      else await f.service.refresh();
    } finally {
      barrier.mockRestore();
    }
    expect(f.applied.at(-1)?.interfaceTheme).toBe(id);
    expect(library.snapshot().interface[0]?.theme.colors.attention).toBe(palette.colors.attention);
    expect(f.themeBaselines.has(file)).toBe(false);
    expect((await f.service.refresh()).pending?.file).toBe(`${file}/theme.json`);
    expect((await restart(f)).status().pending?.file).toBe(`${file}/theme.json`);
  },
);

test("Allow requires a new review when a proposed palette changes during argument confirmation", async () => {
  const { promise: open, resolve: opened } = Promise.withResolvers<undefined>();
  const { promise: reply, resolve: answer } = Promise.withResolvers<boolean>();
  const f = await fixture({
    confirmArguments: () => {
      opened(undefined);
      return reply;
    },
  });
  await f.service.initialize();
  const file = "themes/personal";
  await f.write(file, theme("Personal"));
  const proposal = {
    interfaceTheme: "user:personal",
    agentArguments: { claude: ["--verbose"] },
  };
  await f.settings(proposal);
  const pending = (await f.service.refresh()).pending;
  expect(pending?.detail).toBe("agentArguments.claude");
  const result = f.decide("allow");
  await open;
  try {
    await f.write(file, theme("Personal", { ...palette.colors, attention: palette.colors.ink }));
  } finally {
    answer(true);
  }
  await expect(result).rejects.toThrow("file changed");
  expect(f.applied.at(-1)).toEqual({});
  expect(f.service.status().pending).toMatchObject({
    detail: "agentArguments.claude, interfaceTheme: attention-distinctness",
  });
  expect(f.service.status().pending?.id).not.toBe(pending?.id);
  await f.decide("allow");
  expect(f.applied.at(-1)).toEqual(proposal);
  expect(f.themeBaselines.get(file)).toHaveProperty("paletteDigest");
});

test("theme Revert without a cached palette preserves another profile's new selection", async () => {
  const owner = await fixture();
  const other = await fixture({ root: owner.folder });
  await owner.service.initialize();
  const file = "themes/personal";
  await owner.write(file, theme("Personal"));
  await owner.selectTheme("personal");
  await other.service.initialize();
  await owner.write(file, theme("Personal", { ...palette.colors, attention: palette.colors.ink }));
  const restarted = await restart(owner);
  const held = restarted.status().pending;
  expect(held?.file).toBe(`${file}/theme.json`);
  await other.service.write({ interfaceTheme: "moonlight", interfaceScale: 130 });
  const saved = await owner.read("settings.json");
  await expect(restarted.decide("keep", held?.id)).rejects.toThrow("file changed");
  expect(await owner.read("settings.json")).toBe(saved);
  expect(restarted.status().pending).toBeNull();
});

test("a failed profile replacement after palette fallback retains the approved copy on restart", async () => {
  const f = await fixture();
  const profile = path.join(f.root, "profile");
  const backup = path.join(f.root, "saved-profile");
  const file = "themes/personal";
  const interfaceTheme = "user:personal";
  const warned = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  let blockProfile = false;
  const create = async () => {
    const store = await SettingsStore.open(profile);
    const service = new ConfigService({
      root: f.folder,
      defaults: configPart(DEFAULT_SETTINGS),
      apply: (values) => {
        store.setConfig(values);
      },
      baseline: {
        get: () => store.configDigest(),
        copy: () => store.configText(),
        set: (digest, text, palette) => store.setConfigBaseline(digest, text, palette),
      },
      themeBaseline: {
        get: (file) => store.themeDigest(file),
        set: (file, digest) => store.setThemeDigest(file, digest),
      },
      rename: async (from, to) => {
        await rename(from, to);
        if (blockProfile && to === path.join(f.folder, "settings.json")) {
          await f.write(file, warned);
          await rename(profile, backup);
          await writeFile(profile, "");
        }
      },
      watch: () => ({ close() {} }),
    });
    services.push(service);
    const values = await service.initialize();
    await store.attachConfig((patch) => service.write(patch), values, store.configDigest());
    return { service, store };
  };
  const first = await create();
  const agentArguments = { claude: ["--verbose"] };
  await first.store.update({ agentArguments });
  const approved = first.store.configText();
  await f.write(file, theme("Personal"));
  await f.settings({ interfaceTheme });
  blockProfile = true;
  try {
    await first.service.write({ interfaceScale: 120 });
    expect(first.store.get().interfaceTheme).toBe(DEFAULT_SETTINGS.interfaceTheme);
    expect(first.store.configText()).toBe(approved);
    expect(first.store.configDigest()).toBe(digest(approved ?? ""));
  } finally {
    blockProfile = false;
    await rm(profile);
    await rename(backup, profile);
  }
  await first.service.dispose();
  const restarted = await create();
  expect(restarted.store.get().agentArguments).toEqual(agentArguments);
  await restarted.service.decide("keep", restarted.service.status().pending?.id);
  expect(JSON.parse(await f.read("settings.json"))).toMatchObject({
    agentArguments,
    interfaceScale: 120,
  });
});

test("the library exposes an approved active palette before its first catalog reload", async () => {
  const f = await fixture();
  await f.service.initialize();
  const library = new ThemeLibrary(
    f.folder,
    undefined,
    (file, text, parsed) => f.service.reviewTheme(file, text, parsed),
    () => f.service.activePalette(),
  );
  expect(library.snapshot().interface).toEqual([]);
  await f.write("themes/new", theme("New palette"));
  await f.settings({ interfaceTheme: "user:new" });
  await f.service.refresh();
  expect(library.snapshot().interface).toEqual([
    {
      id: "user:new",
      theme: { ...palette, name: "New palette" },
      digest: digest(theme("New palette")),
    },
  ]);
});

test("Appearance refuses palette bytes that differ from the offered catalog snapshot", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const interfaceTheme = "user:personal";
  const original = theme("Personal");
  const weakened = theme("Personal", { ...palette.colors, attention: palette.colors.ink });
  const library = new ThemeLibrary(f.folder, undefined, (file, text, parsed) =>
    f.service.reviewTheme(file, text, parsed),
  );
  await f.write(file, original);
  try {
    await library.initialize();
  } finally {
    library.dispose();
  }
  const offered = library.snapshot().interface[0];
  expect(offered?.digest).toBe(digest(original));
  const before = await f.read("settings.json");
  await f.write(file, weakened);
  await expect(f.service.write({ interfaceTheme }, offered?.digest)).rejects.toThrow(
    "theme-selection-changed",
  );
  expect(await f.read("settings.json")).toBe(before);
  expect(f.themeBaselines.has(file)).toBe(false);
  expect(f.service.activePalette()).toBeUndefined();
  await f.write(file, original);
  await expect(f.service.write({ interfaceTheme })).rejects.toThrow("theme-selection-changed");
  await f.service.write({ interfaceTheme }, offered?.digest);
  expect(f.themeBaselines.get(file)).toHaveProperty("paletteDigest");
});

test("theme Keep succeeds when the reconciliation scan finds Settings busy", async () => {
  const replace = vi.fn(rename);
  const f = await fixture({ rename: replace });
  await f.service.initialize();
  const file = "themes/personal";
  const original = theme("Personal");
  await f.write(file, original);
  await f.selectTheme("personal");
  await f.write(file, theme("Personal", { ...palette.colors, attention: palette.colors.ink }));
  expect((await f.service.refresh()).pending?.file).toBe(`${file}/theme.json`);
  const lock = vi.spyOn(ConfigFiles.prototype, "withSettingsLock");
  replace.mockImplementationOnce(async (from, to) => {
    await rename(from, to);
    await f.settings({ interfaceTheme: "user:personal", hooks: false });
    lock.mockRejectedValueOnce(new ApplicationError("settings-busy"));
  });
  try {
    await expect(f.decide("keep")).resolves.toMatchObject({ pending: null });
    expect(await f.read(file)).toBe(original);
    await vi.waitFor(() => {
      expect(f.service.status().pending?.file).toBe("settings.json");
    });
    expect(lock).toHaveBeenCalledTimes(3);
  } finally {
    lock.mockRestore();
  }
});

const illustrated = (images: object, colors = palette.colors) =>
  JSON.stringify({ ...palette, colors, name: "Illustrated", version: 2, images });
const artFile = "themes/art";
const artTheme = "user:art";
const art = { empty: { files: ["first.png", "second.png"] }, sidebar: { file: "sidebar.png" } };

async function artFixture(deferThemeDecoding = false, watch?: ConfigServiceDependencies["watch"]) {
  const normalize = vi.fn((png: Uint8Array, _signal: AbortSignal) =>
    Promise.resolve({ png, colors: [palette.colors.attention], sample: Uint8Array.of(0, 0, 0, 0) }),
  );
  const load = vi.fn((...args: Parameters<ThemeBitmaps["load"]>) => bitmaps.load(...args));
  const changed = vi.fn();
  const f = await fixture({
    loadThemeBitmaps: load,
    verifyArtworkWarnings: (folder, sources) => bitmaps.verifyWarnings(folder, sources),
    deferThemeDecoding,
    onActiveThemeChanged: changed,
    ...(watch && { watch }),
  });
  const directory = path.join(f.folder, "themes");
  const bitmaps = new ThemeBitmaps(directory, normalize);
  return { ...f, load, normalize, changed, bitmaps, directory };
}

test("theme watchers keep artwork unlink coverage across scans and rebind replaced folders", async () => {
  const watchers = new Map<string, { notify: (file: string | null) => void; close: () => void }>();
  const f = await artFixture(false, (directory, notify) => {
    const watcher = { notify, close: vi.fn() };
    watchers.set(directory, watcher);
    return watcher;
  });
  try {
    await f.service.initialize();
    const folder = path.join(f.directory, "art");
    const image = path.join(folder, "board.png");
    await f.write(artFile, illustrated({ empty: { file: "board.png" } }));
    await f.write("themes/art/board.png", "example artwork");
    await f.service.refresh();
    const childWatcher = watchers.get(folder);
    const catalogWatcher = watchers.get(f.directory);
    if (!childWatcher || !catalogWatcher) throw new Error("Missing direct theme watch");
    await f.selectTheme("art");
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
    });

    await f.service.refresh();
    expect(watchers.get(folder)).toBe(childWatcher);
    expect(childWatcher.close).not.toHaveBeenCalled();
    const files = new ConfigFiles({ root: f.folder });
    await files.withSettingsLock(async () => {
      await rm(image);
      childWatcher.notify(null);
      await vi.waitFor(() => {
        expect(f.service.activePalette()?.imageErrors).toEqual([
          expect.objectContaining({ file: "board.png", reason: "image-unavailable" }),
        ]);
      });
    });

    await rename(folder, path.join(f.folder, "old-art"));
    await f.write(artFile, illustrated({ empty: { file: "board.png" } }));
    await f.write("themes/art/board.png", "new artwork");
    catalogWatcher.notify("art");
    await vi.waitFor(() => {
      expect(watchers.get(folder)).not.toBe(childWatcher);
      expect(childWatcher.close).toHaveBeenCalledOnce();
      expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
    });

    const replacement = watchers.get(folder);
    await rm(folder, { recursive: true });
    catalogWatcher.notify(null);
    await vi.waitFor(() => {
      expect(replacement?.close).toHaveBeenCalledOnce();
      expect(f.service.activePalette()?.theme).toBeUndefined();
    });
  } finally {
    f.bitmaps.dispose();
  }
});

test("artwork selection, placement and byte changes apply automatically and revoke removed IDs", async () => {
  const f = await artFixture();
  try {
    await f.service.initialize();
    const text = illustrated(art);
    await f.write(artFile, text);
    await f.write("themes/art/first.png", "first artwork");
    await f.write("themes/art/second.png", "second artwork");
    await f.write("themes/art/sidebar.png", "sidebar artwork");
    const offer = await f.service.reviewTheme(artFile, text, parseThemeFile(text, "theme"));
    expect(offer?.digest).toBe(digest(text));
    expect(f.normalize).not.toHaveBeenCalled();

    await f.settings({ interfaceTheme: artTheme });
    expect((await f.service.refresh()).pending).toBeNull();
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(2);
    });
    const original = f.service.activePalette()?.bitmaps?.empty;
    expect(original).toHaveLength(2);
    const id = original?.[0]?.id ?? "";
    const request = new Request(`foom-theme://bitmap/${id}`);
    const response = () => themeBitmapResponse(request, (key) => f.service.activeThemeImage(key));
    expect(response().status).toBe(200);

    await f.write("themes/art/first.png", "replacement artwork");
    await f.write(artFile, illustrated({ ...art, empty: { ...art.empty, opacity: 0.6 } }));
    expect((await f.service.refresh()).pending).toBeNull();
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toMatchObject([
        { opacity: 0.6 },
        { opacity: 0.6 },
      ]);
    });
    expect(response().status).toBe(404);
    const replacement = f.service.activePalette()?.bitmaps?.empty?.[0]?.id ?? "";
    expect(f.service.activeThemeImage(replacement)).toBeDefined();

    await rm(path.join(f.directory, "art", "first.png"));
    expect((await f.service.refresh()).pending).toBeNull();
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
    });
    expect(f.service.activeThemeImage(replacement)).toBeUndefined();
    expect(f.service.activePalette()?.bitmaps?.empty?.[0]?.id).toBe(original?.[1]?.id);
    expect(f.service.activePalette()?.bitmaps?.sidebar).toHaveLength(1);

    await rename(f.directory, path.join(f.folder, "moved"));
    expect((await f.service.refresh()).pending).toBeNull();
    expect(f.service.activePalette()?.theme).toBeUndefined();
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps).toBeUndefined();
    });
    expect(f.changed).toHaveBeenCalled();
  } finally {
    f.bitmaps.dispose();
  }
});

test("Keep restores the approved palette and preserves artwork and other theme edits", async () => {
  const f = await artFixture();
  try {
    await f.service.initialize();
    const original = {
      ...palette,
      version: 2,
      areas: { tiles: { surface: "#141414" } },
      states: { focus: palette.colors.accent },
    };
    await f.write(artFile, JSON.stringify(original));
    await f.selectTheme("art");
    await f.write("themes/art/first.png", "first artwork");
    const edited = {
      ...original,
      name: "Illustrated",
      colors: { ...palette.colors, attention: palette.colors.ink },
      areas: undefined,
      states: { focus: palette.colors.ink },
      shape: { radius: 0 },
      type: { family: "system" },
      images: { empty: { file: "first.png", opacity: 0.5 } },
    };
    await f.write(artFile, JSON.stringify(edited));
    expect((await f.service.refresh()).pending?.detail).toBe("attention-distinctness");
    expect(f.service.activePalette()?.theme?.colors).toEqual(original.colors);
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toMatchObject([{ opacity: 0.5 }]);
    });
    const artwork = f.service.activePalette()?.bitmaps?.empty;
    expect(f.load.mock.lastCall?.[1].theme.colors).toEqual(original.colors);

    expect((await f.decide("keep")).pending).toBeNull();
    const restored = {
      ...edited,
      colors: original.colors,
      areas: original.areas,
      states: original.states,
    };
    expect(JSON.parse(await f.read(artFile))).toEqual(restored);
    expect((await f.service.refresh()).pending).toBeNull();
    expect(f.service.activePalette()?.theme).toEqual(
      expect.objectContaining({ name: edited.name, colors: original.colors, shape: edited.shape }),
    );
    expect(f.service.activePalette()?.bitmaps?.empty).toEqual(artwork);
  } finally {
    f.bitmaps.dispose();
  }
});

test("a pending decoder does not delay palette decisions or settings writes", async () => {
  const f = await artFixture();
  const release = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<AbortSignal>();
  try {
    await f.service.initialize();
    await f.write(artFile, theme("Plain"));
    await f.selectTheme("art");
    await f.write("themes/art/first.png", "first artwork");
    f.normalize.mockImplementationOnce(async (png, signal) => {
      started.resolve(signal);
      await release.promise;
      return { png, colors: [], sample: Uint8Array.of(0, 0, 0, 0) };
    });
    await f.write(artFile, illustrated(art, { ...palette.colors, attention: palette.colors.ink }));
    const refresh = f.service.refresh();
    const signal = await started.promise;
    await vi.waitFor(() => {
      expect(f.statuses.at(-1)).toMatchObject({ pending: { detail: "attention-distinctness" } });
    });
    expect((await refresh).pending?.detail).toBe("attention-distinctness");
    expect((await f.decide("keep")).pending).toBeNull();
    await f.service.write({ interfaceScale: 120 });
    expect(f.applied.at(-1)?.interfaceScale).toBe(120);
    expect(f.service.activePalette()?.bitmaps).toBeUndefined();

    // Switch to a different theme with art while the old decoder still owes a reply.
    await f.write("themes/next/second.png", "second artwork");
    await f.write("themes/next", illustrated({ empty: { file: "second.png", opacity: 0.6 } }));
    await f.selectTheme("next");
    expect(signal.aborted).toBe(true);
    release.resolve(undefined);
    await vi.waitFor(() => {
      expect(f.service.activePalette()).toMatchObject({
        id: "user:next",
        bitmaps: { empty: [{ opacity: 0.6 }] },
      });
    });
    expect(f.normalize.mock.calls.map(([bytes]) => bytes.toString())).toEqual([
      "first artwork",
      "second artwork",
    ]);
  } finally {
    release.resolve(undefined);
    f.bitmaps.dispose();
  }
});

test("deferred artwork does not gate an active palette and inactive artwork stays undecoded", async () => {
  const f = await artFixture(true);
  try {
    await mkdir(f.directory, { recursive: true });
    await f.write(artFile, illustrated(art));
    await f.write("themes/art/first.png", "first artwork");
    await f.write("themes/inactive", illustrated({ empty: { file: "inactive.png" } }));
    await f.write("themes/inactive/inactive.png", "inactive artwork");
    await f.settings({ interfaceTheme: artTheme, concurrentChildren: 1 });
    const settings = await f.service.initialize();
    expect(settings.concurrentChildren).toBe(1);
    expect(settings.interfaceTheme).toBe(artTheme);
    expect(f.service.activePalette()?.theme?.colors).toEqual(palette.colors);
    expect(f.load).not.toHaveBeenCalled();
    expect(f.service.activePalette()?.bitmaps).toBeUndefined();
    const decoding = Promise.withResolvers<undefined>();
    f.normalize.mockImplementationOnce(async () => {
      await decoding.promise;
      return { png: Buffer.from("first artwork"), colors: [], sample: Uint8Array.of(0, 0, 0, 0) };
    });
    const started = f.service.startThemeDecoding();
    try {
      await vi.waitFor(() => {
        expect(f.normalize).toHaveBeenCalledOnce();
      });
      expect(f.service.activePalette()?.theme?.colors).toEqual(palette.colors);
      expect(f.service.activePalette()?.bitmaps).toBeUndefined();
    } finally {
      decoding.resolve(undefined);
    }
    expect((await started).pending).toBeNull();
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
    });
    expect(f.normalize).toHaveBeenCalledOnce();
    expect(f.normalize.mock.calls[0]?.[0].toString()).toBe("first artwork");
    const restarted = await restart(f, { loadThemeBitmaps: f.load });
    expect(restarted.activePalette()?.theme?.name).toBe("Illustrated");
    expect(restarted.status().pending).toBeNull();
  } finally {
    f.bitmaps.dispose();
  }
});

test.each(["current", "v1 full-file", "v2 theme"] as const)(
  "an offline artwork upgrade preserves a %s approval once explicitly recorded in the current format",
  async (baseline) => {
    const f = await artFixture();
    try {
      const colors = { ...palette.colors, attention: palette.colors.ink };
      const file = { file: "first.png", opacity: 0.25 };
      const original =
        baseline === "v2 theme" ? illustrated({ empty: file }, colors) : theme("Original", colors);
      await f.service.initialize();
      await f.write("themes/art/first.png", "first artwork");
      await f.write(artFile, original);
      await f.selectTheme("art");
      await f.service.dispose();

      if (baseline !== "current") {
        const parsed = parseThemeFile(original, "theme");
        f.themeBaselines.set(
          artFile,
          baseline === "v1 full-file"
            ? digest(original)
            : { paletteDigest: digest(JSON.stringify(parsed.theme)) },
        );
        const legacy = f.themeBaselines.get(artFile);
        const upgraded = await restart(f);
        expect(upgraded.status().pending).toBeNull();
        expect(upgraded.activePalette()?.theme?.colors.attention).toBe(colors.attention);
        expect(f.themeBaselines.get(artFile)).toEqual(legacy);
        await upgraded.write({ interfaceTheme: "moonlight" });
        await upgraded.write({ interfaceTheme: artTheme }, digest(original));
        await upgraded.dispose();
      }
      const approved = f.themeBaselines.get(artFile);
      expect(approved && typeof approved === "object" && approved.paletteDigest).toMatch(
        /^[0-9a-f]{64}$/u,
      );

      const edited = { empty: { ...file, opacity: 0.5 } };
      await f.write(
        artFile,
        JSON.stringify({
          ...palette,
          version: 2,
          name: "Renamed",
          colors: { ...colors, attention: colors.attention.toUpperCase() },
          areas: { tiles: { bg: colors.bg.toUpperCase() } },
          shape: { radius: 0 },
          images: edited,
        }),
      );
      const restarted = await restart(f, { loadThemeBitmaps: f.load, deferThemeDecoding: true });
      expect(restarted.status().pending).toBeNull();
      expect(restarted.activePalette()?.theme?.colors.attention.toLowerCase()).toBe(
        colors.attention,
      );
      expect((await restarted.startThemeDecoding()).pending).toBeNull();
      await vi.waitFor(() => {
        expect(restarted.activePalette()?.bitmaps?.empty?.[0]?.opacity).toBe(0.5);
      });
      expect(f.themeBaselines.get(artFile)).toEqual(approved);
      await restarted.dispose();

      const weakened = JSON.stringify({
        ...palette,
        version: 2,
        name: "Illustrated",
        colors,
        images: edited,
        areas: { tiles: { failed: colors.attention } },
      });
      await f.write(artFile, weakened);
      const held = await restart(f);
      expect(held.status().pending?.detail).toBe("attention-distinctness");
      expect(held.activePalette()?.theme).toBeUndefined();
      expect(f.themeBaselines.get(artFile)).toEqual(approved);
    } finally {
      f.bitmaps.dispose();
    }
  },
);

test("inactive artwork warnings survive palette scans only for matching bytes and JSON", async () => {
  const f = await artFixture();
  const image = "themes/art/first.png";
  const text = illustrated({ empty: { file: "first.png" } });
  const review = async () => {
    const json = await f.read(artFile);
    return f.service.reviewTheme(artFile, json, parseThemeFile(json, "theme"));
  };
  const warning = { path: "$.images.empty", reason: "image-status-color", severity: "warning" };
  try {
    await f.service.initialize();
    await f.write(image, "original artwork");
    await f.write(artFile, text);
    expect((await review())?.imageDiagnostics).toBeUndefined();
    await f.selectTheme("art");
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.warnings).toMatchObject([warning]);
    });

    await f.service.write({ interfaceTheme: "eclipse-dark" });
    await f.service.refresh();
    expect(f.service.activePalette()).toBeUndefined();
    expect((await review())?.imageDiagnostics).toMatchObject([warning]);
    await f.write(image, "replacement artwork");
    expect((await review())?.imageDiagnostics).toBeUndefined();
    await f.write(image, "original artwork");
    expect((await review())?.imageDiagnostics).toMatchObject([warning]);

    await f.write(artFile, text.replace("Illustrated", "Edited"));
    expect((await review())?.imageDiagnostics).toBeUndefined();
    expect(f.normalize).toHaveBeenCalledOnce();
  } finally {
    f.bitmaps.dispose();
  }
});

test("artwork warnings never add an approval or change the palette gate", async () => {
  const f = await artFixture();
  try {
    await f.service.initialize();
    const original = illustrated(art);
    await f.write(artFile, original);
    await f.write("themes/art/first.png", "first artwork");
    await f.selectTheme("art");
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
    });
    const originalApproval = f.themeBaselines.get(artFile);
    expect(originalApproval).toBeDefined();
    const weakened = illustrated(
      { empty: { file: "new.png" } },
      { ...palette.colors, attention: palette.colors.ink },
    );
    await f.write(artFile, weakened);
    await f.write("themes/art/new.png", "new artwork");
    const proposal = (await f.service.refresh()).pending;
    expect(proposal?.detail).toBe("attention-distinctness");
    expect(f.service.activePalette()?.theme?.colors.attention).toBe(palette.colors.attention);
    expect(f.themeBaselines.get(artFile)).toEqual(originalApproval);
    expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);

    await f.write("themes/art/new.png", "changed artwork");
    await f.write(
      artFile,
      illustrated(
        { empty: { file: "new.png", opacity: 0.5 } },
        { ...palette.colors, attention: palette.colors.ink },
      ),
    );
    expect((await f.service.refresh()).pending?.id).toBe(proposal?.id);
    await vi.waitFor(() => {
      expect(f.service.activePalette()?.bitmaps?.empty).toMatchObject([{ opacity: 0.5 }]);
    });
    await f.decide("allow");
    expect(f.service.activePalette()?.theme?.colors.attention).toBe(palette.colors.ink);
    expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
    expect(f.themeBaselines.get(artFile)).not.toEqual(originalApproval);

    await f.service.write({ interfaceTheme: "follow" });
    await f.settings({ interfaceTheme: artTheme });
    expect((await f.service.refresh()).pending?.detail).toBe(
      "interfaceTheme: attention-distinctness",
    );
  } finally {
    f.bitmaps.dispose();
  }
});

test("a legacy selection stays saved and a folder uses its own approval key", async () => {
  const f = await fixture();
  await f.service.initialize();
  const legacy = path.join(f.folder, "themes", "mine.json");
  const text = theme("Legacy theme");
  await writeFile(legacy, text);
  await f.settings({ interfaceTheme: "user:mine.json", interfaceScale: 120 });
  const status = await f.service.refresh();
  expect(status.pending).toBeNull();
  expect(status.rejected).toContainEqual({
    file: "themes/mine.json",
    reason: "$: theme-folder-required: Theme must be a folder containing theme.json.",
  });
  expect(f.applied.at(-1)).toMatchObject({ interfaceTheme: "user:mine.json", interfaceScale: 120 });
  expect(f.service.activePalette()?.theme).toBeUndefined();
  expect(await f.read("settings.json")).toContain('"user:mine.json"');
  await f.write("themes/mine", theme("Folder theme"));
  await f.selectTheme("mine");
  expect(f.themeBaselines.get("themes/mine")).toHaveProperty("paletteDigest");
  expect(f.themeBaselines.has("themes/mine.json")).toBe(false);
  expect(await f.read("settings.json")).toContain('"user:mine"');
  expect(await readFile(legacy, "utf8")).toBe(text);
});

test("configuration rejects invalid theme directories and catalogs over the theme count", async () => {
  const f = await fixture();
  await f.service.initialize();
  await f.write("themes/personal", theme("Personal"));
  await f.selectTheme("personal");
  await mkdir(path.join(f.folder, "themes", "legacy.json"));
  await writeFile(path.join(f.folder, "themes", "README.txt"), "");
  expect((await f.service.refresh()).rejected).toContainEqual({
    file: "themes/legacy.json",
    reason: "$: unsafe-file",
  });
  for (let index = 0; index < 50; index++)
    await mkdir(path.join(f.folder, "themes", `theme-${String(index)}`));
  expect((await f.service.refresh()).rejected).toEqual([
    { file: "themes", reason: "$: too-many-themes" },
  ]);
  expect(f.service.activePalette()?.theme).toBeUndefined();
  expect(await f.read("settings.json")).toContain('"user:personal"');
});

test("a delayed library review cannot republish a theme from an over-limit catalog", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const original = theme("Personal");
  await f.write(file, original);
  await f.selectTheme("personal");
  const entered = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const library = new ThemeLibrary(
    f.folder,
    undefined,
    async (file, text, parsed) => {
      entered.resolve(undefined);
      await resume.promise;
      return f.service.reviewTheme(file, text, parsed);
    },
    () => f.service.activePalette(),
  );
  const reload = library.reload();
  try {
    await entered.promise;
    for (let index = 0; index < 50; index++)
      await mkdir(path.join(f.folder, "themes", `overflow-${String(index)}`));
    expect((await f.service.refresh()).rejected).toEqual([
      { file: "themes", reason: "$: too-many-themes" },
    ]);
    expect(f.service.activePalette()?.theme).toBeUndefined();
    resume.resolve(undefined);
    await reload;
    expect(f.service.activePalette()?.theme).toBeUndefined();
    expect(library.snapshot().interface).toEqual([]);
  } finally {
    resume.resolve(undefined);
    library.dispose();
    await reload;
  }
});

test.each(["themes", "terminal-themes"] as const)(
  "a library reload refuses %s if the catalog overflows after the first review",
  async (catalog) => {
    const f = await fixture();
    await f.service.initialize();
    const kind = catalog === "themes" ? "theme" : "terminal-theme";
    for (const name of ["first", "second", "third", "fourth"]) {
      const text =
        kind === "theme"
          ? theme(name)
          : JSON.stringify({
              kind,
              name,
              background: "#000000",
              foreground: "#ffffff",
              cursor: "#ffffff",
              ansi: Array.from({ length: 16 }, () => "#808080"),
            });
      await f.write(`${catalog}/${name}`, text);
    }
    const reviewed = Promise.withResolvers<boolean>();
    const resume = Promise.withResolvers<undefined>();
    const library = new ThemeLibrary(f.folder, undefined, async (file, text, parsed) => {
      const snapshot = await f.service.reviewTheme(file, text, parsed);
      reviewed.resolve(snapshot !== undefined);
      await resume.promise;
      return snapshot;
    });
    const reload = library.reload();
    try {
      expect(await reviewed.promise).toBe(true);
      for (let index = 0; index < 47; index++)
        await mkdir(path.join(f.folder, catalog, `overflow-${String(index)}`));
      expect((await f.service.refresh()).rejected).toEqual([
        { file: catalog, reason: "$: too-many-themes" },
      ]);
      resume.resolve(undefined);
      await reload;
      expect(library.snapshot()).toEqual({
        interface: [],
        terminal: [],
        errors: [{ kind, file: "(folder)", path: "$", reason: "too-many-themes", folder: true }],
      });
    } finally {
      resume.resolve(undefined);
      library.dispose();
      await reload;
    }
  },
);

test("a scan finishes folder inspections before publishing a safe edit without changing approval", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/first";
  await f.write(file, theme("Original"));
  await f.selectTheme("first");
  const before = f.themeBaselines.get(file);
  await f.write(file, theme("Edited", { ...palette.colors, attention: "#ffbb55" }));
  await f.write("themes/last", theme("Last"));
  const files = new ConfigFiles({ root: f.folder });
  const inspect = files.recheckThemeRead.bind(files);
  const observed: unknown[] = [];
  const check = vi
    .spyOn(ConfigFiles.prototype, "recheckThemeRead")
    .mockImplementation(async (folder, read) => {
      await inspect(folder, read);
      observed.push([f.service.activePalette()?.theme?.name, f.themeBaselines.get(file)]);
    });
  try {
    expect((await f.service.refresh()).rejected).toEqual([]);
    expect(observed).toEqual([
      ["Original", before],
      ["Original", before],
    ]);
    expect(f.service.activePalette()?.theme?.name).toBe("Edited");
    expect(f.themeBaselines.get(file)).toEqual(before);
  } finally {
    check.mockRestore();
  }
});

test("a config refresh refuses a catalog that exceeds the theme limit during manifest reads", async () => {
  const onActiveThemeChanged = vi.fn();
  const f = await fixture({ onActiveThemeChanged });
  await f.service.initialize();
  const file = "themes/personal";
  await f.write(file, theme("Personal"));
  await f.selectTheme("personal");
  expect(f.service.activePalette()?.theme?.name).toBe("Personal");
  const approval = f.themeBaselines.get(file);
  for (let index = 0; index < 49; index++)
    await mkdir(path.join(f.folder, "themes", `other-${String(index)}`));
  await f.write(file, theme("Edited", { ...palette.colors, attention: "#ffbb55" }));
  onActiveThemeChanged.mockClear();

  const files = new ConfigFiles({ root: f.folder });
  const read = files.read.bind(files);
  let inserted = false;
  const spy = vi
    .spyOn(ConfigFiles.prototype, "read")
    .mockImplementation(async (relative, catalog) => {
      if (!inserted && relative === `${file}/theme.json`) {
        inserted = true;
        await mkdir(path.join(f.folder, "themes", "overflow"));
      }
      return read(relative, catalog);
    });
  try {
    const status = await f.service.refresh();
    expect(inserted).toBe(true);
    expect(status.rejected).toEqual([{ file: "themes", reason: "$: too-many-themes" }]);
    expect(status.pending).toBeNull();
    expect(f.service.activePalette()?.theme).toBeUndefined();
    expect(onActiveThemeChanged).toHaveBeenCalledTimes(1);
    expect(f.themeBaselines.get(file)).toEqual(approval);
  } finally {
    spy.mockRestore();
  }
});

test("a same-name replacement after the manifest read cannot overwrite the approved palette", async () => {
  const f = await fixture();
  await f.service.initialize();
  const file = "themes/personal";
  const original = theme("Approved", { ...palette.colors, attention: palette.colors.ink });
  await f.write(file, theme("Safe"));
  await f.selectTheme("personal");
  await f.write(file, original);
  await f.service.refresh();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await f.decide("allow");
    const approval = f.themeBaselines.get(file);
    expect(approval).toBeDefined();
    const edit = theme("Edit from retired folder");
    await f.write(file, edit);

    const folder = path.join(f.folder, file);
    const retired = path.join(f.root, "retired");
    const files = new ConfigFiles({ root: f.folder });
    const read = files.read.bind(files);
    const firstRead = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let reads = 0;
    let replaced = false;
    const spy = vi
      .spyOn(ConfigFiles.prototype, "read")
      .mockImplementation(async (relative, admitted) => {
        const bytes = await read(relative, admitted);
        if (relative === `${file}/theme.json`) {
          reads++;
          if (reads === 1) {
            firstRead.resolve(undefined);
            await resume.promise;
          } else if (reads === 2) {
            await rename(folder, retired);
            await mkdir(path.join(folder, "nested"), { recursive: true });
            replaced = true;
          }
        }
        return bytes;
      });
    try {
      // Allow schedules a background scan. Queue an explicit refresh while
      // that scan is reading the edit, then swap the folder on the second read.
      vi.advanceTimersByTime(1);
      await firstRead.promise;
      const refresh = f.service.refresh();
      resume.resolve(undefined);
      await refresh;
    } finally {
      resume.resolve(undefined);
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(f.service.activePalette()?.theme).toBeUndefined();
    expect(f.themeBaselines.get(file)).toEqual(approval);
    expect((await f.service.refresh()).rejected).toEqual([
      { file: `${file}/nested`, reason: "$: unsafe-file" },
    ]);
    expect(f.themeBaselines.get(file)).toEqual(approval);
    await rm(folder, { recursive: true });
    await rename(retired, folder);
    await f.write(file, original);
    expect((await f.service.refresh()).pending).toBeNull();
    expect(f.service.activePalette()?.theme?.name).toBe("Approved");
  } finally {
    await f.service.dispose();
    vi.useRealTimers();
  }
});

test.each(["decoded", "refused", "failed", "removed"] as const)(
  "switches the displayed palette and artwork together when the decode is %s",
  async (outcome) => {
    const f = await artFixture();
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    try {
      await f.service.initialize();
      await f.write(artFile, illustrated({ empty: { file: "first.png" } }));
      await f.write("themes/art/first.png", "first artwork");
      await f.selectTheme("art");
      await vi.waitFor(() => {
        expect(f.service.activePalette()?.bitmaps?.empty).toHaveLength(1);
      });
      const before = f.service.activePalette();
      const oldImage = before?.bitmaps?.empty?.[0]?.id;
      if (!oldImage) throw new Error("Missing first artwork");

      await f.write("themes/next", illustrated({ empty: { file: "second.png", opacity: 0.6 } }));
      await f.write("themes/next/second.png", "second artwork");
      if (outcome === "failed") {
        f.load.mockImplementationOnce(async () => {
          started.resolve(undefined);
          await release.promise;
          throw new Error("Artwork loader failed");
        });
      } else {
        f.normalize.mockImplementationOnce(async (png) => {
          started.resolve(undefined);
          await release.promise;
          if (outcome === "refused") throw new Error("Image decode failed");
          return { png, colors: [], sample: Uint8Array.of(0, 0, 0, 0) };
        });
      }
      await f.selectTheme("next");
      await started.promise;
      expect(await f.read("settings.json")).toContain('"user:next"');
      await f.service.write({ interfaceScale: 120 });
      expect(f.applied.at(-1)).toMatchObject({ interfaceTheme: artTheme, interfaceScale: 120 });
      expect(f.service.activePalette()).toEqual(before);
      expect(f.service.activeThemeImage(oldImage)).toBeDefined();

      if (outcome === "removed") {
        await rm(path.join(f.folder, "themes", "next"), { recursive: true });
        await f.service.refresh();
        expect(f.service.activePalette()?.theme).toBeUndefined();
      } else release.resolve(undefined);
      await vi.waitFor(() => {
        const active = f.service.activePalette();
        expect(f.applied.at(-1)?.interfaceTheme).toBe("user:next");
        expect(active?.id).toBe("user:next");
        if (outcome === "decoded") expect(active?.bitmaps?.empty).toMatchObject([{ opacity: 0.6 }]);
        else expect(active?.bitmaps).toBeUndefined();
        if (outcome === "refused")
          expect(active?.imageErrors).toMatchObject([{ reason: "image-format" }]);
        expect(f.service.activeThemeImage(oldImage)).toBeUndefined();
      });
    } finally {
      release.resolve(undefined);
      await f.service.dispose();
      f.bitmaps.dispose();
    }
  },
);

test("bundled artwork starts after the first window and switches with the displayed palette", async () => {
  const parsed = parseThemeFile(illustrated({ empty: { file: "board.png" } }), "theme");
  if (parsed.kind !== "theme") throw new Error("Invalid fixture");
  const paint = {
    id: "a".repeat(64),
    opacity: 0.25,
    blend: "normal",
    fit: "contain",
    anchor: "center",
  } as const;
  const png = Uint8Array.of(1);
  const image = {
    slots: { empty: [{ source: "board.png", png, paint }] },
    diagnostics: [],
    warningSources: [],
  };
  const f = await fixture({
    builtinThemes: new Map([
      ["machinist", parsed],
      ["risograph", parsed],
    ]),
    deferThemeDecoding: true,
    loadBuiltinThemeBitmaps: (folder) =>
      folder === "machinist" ? Promise.resolve(image) : Promise.reject(new Error("Bad image")),
  });
  const library = new ThemeLibrary(f.folder, undefined, undefined, undefined, {
    watchFiles: false,
    builtinBitmaps: () => f.service.activeBuiltinBitmaps(),
  });
  await f.service.initialize({ interfaceTheme: "machinist" });
  expect(f.service.activeBuiltinBitmaps()).toBeUndefined();
  await f.service.startThemeDecoding();
  await vi.waitFor(() => {
    expect(library.snapshot().activeBitmaps).toEqual({
      theme: "machinist",
      slots: { empty: [paint] },
    });
  });
  expect(f.service.activeThemeImage(paint.id)).toEqual(png);
  expect(f.service.activeThemeImage("other")).toBeUndefined();
  await f.service.write({ interfaceTheme: "risograph" });
  await vi.waitFor(() => {
    expect(f.applied.at(-1)?.interfaceTheme).toBe("risograph");
    expect(f.service.activeBuiltinBitmaps()).toBeUndefined();
  });
  expect(f.service.activeThemeImage(paint.id)).toBeUndefined();
});
