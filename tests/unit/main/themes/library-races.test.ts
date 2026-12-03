import { digest } from "../../../../src/main/config/layout";
import type * as FsPromises from "node:fs/promises";
import type * as Fs from "node:fs";
import { writeFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm, writeFile, appendFile, link, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
const fsMock = vi.hoisted(() => ({
  beforeOpen: undefined as undefined | ((path: string) => Promise<void>),
  opened: undefined as undefined | ((file: FsPromises.FileHandle, path: string) => Promise<void>),
  manifestAlias: undefined as undefined | { requested: string; actual: string },
  watchers: [] as Fs.FSWatcher[],
  controlled: false,
  notifications: [] as {
    directory: string;
    closed: boolean;
    deliver: (name?: string) => void;
  }[],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  const lookup = (path: Fs.PathLike): Fs.PathLike => {
    const alias = fsMock.manifestAlias;
    return alias && path === alias.requested ? alias.actual : path;
  };
  return {
    ...fs,
    lstat: (path: Fs.PathLike, ...args: [options?: Parameters<typeof fs.lstat>[1]]) =>
      fs.lstat(lookup(path), ...args),
    realpath: (path: Fs.PathLike, ...args: [options?: Parameters<typeof fs.realpath>[1]]) =>
      fs.realpath(lookup(path), ...args),
    open: async (...[path, ...args]: Parameters<typeof fs.open>) => {
      await fsMock.beforeOpen?.(String(path));
      const file = await fs.open(lookup(path), ...args);
      await fsMock.opened?.(file, String(path));
      return file;
    },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      const watcher = fsMock.controlled ? fs.watch(args[0]) : fs.watch(...args);
      if (fsMock.controlled) {
        const listener = args[1];
        if (typeof listener !== "function") throw new Error("Expected watcher listener");
        const notification = {
          directory: String(args[0]),
          closed: false,
          deliver: (name = "theme.json") => {
            listener("rename", name);
          },
        };
        fsMock.notifications.push(notification);
        const close = watcher.close.bind(watcher);
        vi.spyOn(watcher, "close").mockImplementation(() => {
          notification.closed = true;
          close();
        });
      }
      fsMock.watchers.push(watcher);
      return watcher;
    },
  };
});
import { ThemeLibrary } from "../../../../src/main/themes/library";
import { interfaceThemes } from "../../../../src/shared/interface-themes";
import { validateConfig } from "../../../../src/cli/config";
import { fixture as configFixture } from "../config/service-fixture";
const roots: string[] = [];
const libraries: ThemeLibrary[] = [];
afterEach(async () => {
  fsMock.opened = undefined;
  fsMock.beforeOpen = undefined;
  fsMock.manifestAlias = undefined;
  for (const library of libraries.splice(0)) library.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  fsMock.watchers = [];
  fsMock.controlled = false;
  fsMock.notifications = [];
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "foom-theme-race-"));
  roots.push(root);
  const library = new ThemeLibrary(root);
  libraries.push(library);
  await library.initialize();
  return { root, library };
}
const theme = JSON.stringify({
  kind: "theme",
  name: "Safe",
  base: "dark",
  colors: interfaceThemes["eclipse-dark"].colors,
});
test("a replacement during a descriptor read cannot supply an uninspected palette", async () => {
  const { library } = await fixture();
  const path = join(library.folder("theme"), "race/theme.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, theme);
  await library.reload();
  fsMock.opened = async (_file, target) => {
    if (target !== path) return;
    fsMock.opened = undefined;
    await rename(path, `${path}.old`);
    await writeFile(path, theme);
  };
  await library.reload();
  expect(library.snapshot().errors).toContainEqual(
    expect.objectContaining({
      kind: "theme",
      file: "race/theme.json",
      path: "$",
      reason: "unsafe-file",
    }),
  );
  expect(library.snapshot().interface).toHaveLength(1);
});
test("growth after stat stays bounded and cannot replace a last-good palette", async () => {
  const { library } = await fixture();
  const path = join(library.folder("theme"), "growing/theme.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, theme);
  await library.reload();
  fsMock.opened = (file, target) => {
    if (target !== path) return Promise.resolve();
    fsMock.opened = undefined;
    const stat = file.stat.bind(file);
    vi.spyOn(file, "stat").mockImplementationOnce(async () => {
      const info = await stat();
      await appendFile(path, " ".repeat(65537));
      return info;
    });
    return Promise.resolve();
  };
  await library.reload();
  expect(library.snapshot().errors[0]?.reason).toBe("too-large");
  expect(library.snapshot().interface).toHaveLength(1);
});
test("watch errors close and rebuild subscriptions; queued events after disposal do nothing", async () => {
  const { library } = await fixture();
  const watcher = fsMock.watchers.at(-1);
  if (!watcher) throw new Error("watcher missing");
  const reload = vi.spyOn(library, "reload");
  watcher.emit("error", new Error("watch failed"));
  await vi.waitFor(
    () => {
      expect(reload).toHaveBeenCalled();
    },
    { timeout: 2000 },
  );
  library.dispose();
  reload.mockClear();
  watcher.emit("change", "rename", "file.json");
  expect(reload).not.toHaveBeenCalled();
});

test("an edit after the palette read survives publication and watcher reconciliation", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-theme-publication-"));
  roots.push(root);
  fsMock.controlled = true;
  let editAfterRead = false;
  let pending: (typeof fsMock.notifications)[number] | undefined;
  const light = { ...interfaceThemes["eclipse-light"], name: "Light edit" };
  const file = join(root, "themes", "race/theme.json");
  await mkdir(dirname(file), { recursive: true });
  const library = new ThemeLibrary(
    root,
    () => {},
    (_file, text, parsed) => {
      if (editAfterRead) {
        editAfterRead = false;
        // An editor changes the file after the current read. Its native watcher
        // notification is pending until the next event-loop turn.
        writeFileSync(file, JSON.stringify({ kind: "theme", ...light }));
        pending = fsMock.notifications.findLast(
          (entry) => !entry.closed && entry.directory === dirname(file),
        );
      }
      return Promise.resolve({ parsed, digest: digest(text) });
    },
  );
  libraries.push(library);
  await library.initialize();
  const original = fsMock.notifications.find((entry) => entry.directory === dirname(file));
  await writeFile(file, theme);
  editAfterRead = true;
  await library.reload();
  expect(library.snapshot().interface[0]?.theme.base).toBe("dark");
  // A closed native watcher cannot deliver its queued callback. A replacement
  // watcher did not observe this edit and need not replay the old event.
  expect(pending).toBeDefined();
  expect(pending).toBe(original);
  if (pending && !pending.closed) pending.deliver();
  await vi.waitFor(() => {
    expect(library.snapshot().interface[0]?.theme).toEqual(light);
  });
});

test.each([
  ["a nested directory appears", "nested", (folder: string) => mkdir(join(folder, "nested"))],
  [
    "a regular file is added",
    "theme.json",
    (folder: string) => writeFile(join(folder, "added.png"), ""),
  ],
])("Config rejects a palette if %s as its manifest opens", async (_change, diagnostic, edit) => {
  const f = await configFixture();
  const file = "themes/race";
  await f.write(file, theme);
  await f.service.initialize();
  await f.selectTheme("race");
  expect(f.service.activePalette()?.theme?.name).toBe("Safe");
  await f.write(file, JSON.stringify({ kind: "theme", ...interfaceThemes["eclipse-light"] }));
  const manifest = join(f.folder, file, "theme.json");
  const inserted = vi.fn();
  fsMock.beforeOpen = async (target) => {
    if (target !== manifest) return;
    fsMock.beforeOpen = undefined;
    await edit(dirname(manifest));
    inserted();
  };
  expect((await f.service.refresh()).rejected).toEqual([
    { file: `${file}/${diagnostic}`, reason: "$: unsafe-file" },
  ]);
  expect(inserted).toHaveBeenCalledOnce();
  expect(f.service.activePalette()?.theme).toBeUndefined();
});

test("both runtime and offline catalogs refuse an unreferenced hard link", async () => {
  const { root, library } = await fixture();
  const folder = join(library.folder("theme"), "gallery");
  await mkdir(folder);
  await writeFile(join(folder, "theme.json"), theme);
  await library.reload();
  expect(library.snapshot().interface).toHaveLength(1);
  const original = join(root, "original.png");
  await writeFile(original, "");
  await link(original, join(folder, "unused.png"));
  const diagnostic = { file: "gallery/unused.png", path: "$", reason: "unsafe-file" };
  await library.reload();
  expect(library.snapshot()).toMatchObject({ interface: [], errors: [diagnostic] });
  expect(await validateConfig(folder)).toEqual({ code: 1, problems: [diagnostic] });
});

test("manifest spelling comes from enumeration even when a case-insensitive lookup succeeds", async () => {
  const f = await configFixture();
  await f.service.initialize();
  const library = new ThemeLibrary(f.folder, undefined, undefined, undefined, {
    watchFiles: false,
  });
  libraries.push(library);
  const folder = join(library.folder("theme"), "gallery");
  await mkdir(folder);
  const requested = join(folder, "theme.json");
  const actual = join(folder, "Theme.json");
  await writeFile(actual, theme);
  fsMock.manifestAlias = { requested, actual };
  expect((await lstat(requested)).isFile()).toBe(true);
  const opened = vi.fn();
  fsMock.beforeOpen = (path) => {
    if (path === requested || path === actual) opened(path);
    return Promise.resolve();
  };
  expect((await f.service.refresh()).rejected).toEqual([
    { file: "themes/gallery/theme.json", reason: "$: missing-key" },
  ]);
  await library.reload();
  expect(library.snapshot()).toMatchObject({
    interface: [],
    errors: [{ file: "gallery/theme.json", reason: "missing-key" }],
  });
  expect(await validateConfig(folder)).toMatchObject({
    code: 1,
    problems: [{ file: "gallery/Theme.json", reason: "unsafe-file" }],
  });
  expect(opened).not.toHaveBeenCalled();
});

test("Config and the catalog share one native watch per directory across 20 reloads", async () => {
  fsMock.controlled = true;
  const f = await configFixture({
    realWatch: true,
    onThemeFilesChanged: () => {
      catalog.filesChanged();
    },
  });
  const catalog: ThemeLibrary = new ThemeLibrary(
    f.folder,
    undefined,
    (file, text, parsed) => f.service.reviewTheme(file, text, parsed),
    () => f.service.activePalette(),
    { watchFiles: false },
  );
  libraries.push(catalog);
  const file = "themes/gallery";
  await f.write(file, theme);
  await mkdir(join(f.folder, "terminal-themes/shell"), { recursive: true });
  await f.service.initialize();
  await catalog.initialize();
  const expected = [
    "..",
    "",
    "agents",
    "forges",
    "themes",
    file,
    "terminal-themes",
    "terminal-themes/shell",
  ]
    .map((directory) => join(f.folder, directory))
    .sort();
  const subscribed = () =>
    fsMock.notifications
      .filter(({ closed }) => !closed)
      .map(({ directory }) => directory)
      .sort();
  expect(subscribed()).toEqual(expected);
  for (let reload = 0; reload < 20; reload++) {
    await f.service.refresh();
    await catalog.reload();
  }
  expect(subscribed()).toEqual(expected);
  expect(fsMock.notifications).toHaveLength(expected.length);
  const watch = fsMock.notifications.find(({ directory }) => directory === join(f.folder, file));
  if (!watch) throw new Error("Missing gallery watcher");
  await f.write(file, "{");
  watch.deliver();
  await vi.waitFor(() => {
    expect(f.service.status().rejected).toEqual([
      { file: "terminal-themes/shell/theme.json", reason: "$: missing-key" },
      { file: `${file}/theme.json`, reason: "$: malformed-json" },
    ]);
    expect(catalog.snapshot().errors).toMatchObject([
      { file: "gallery/theme.json", reason: "malformed-json" },
      { file: "shell/theme.json", reason: "missing-key" },
    ]);
  });
  catalog.dispose();
  await f.service.dispose();
  expect(subscribed()).toEqual([]);
});

test.each([
  ["theme", "themes", "interface", "too-many-files"],
  ["terminal-theme", "terminal-themes", "terminal", "missing-key"],
] as const)(
  "a later palette review cannot publish a refused %s folder",
  async (kind, catalog, list, reason) => {
    const f = await configFixture();
    const text =
      kind === "theme"
        ? theme
        : JSON.stringify({
            kind,
            name: "Terminal",
            background: "#000000",
            foreground: "#ffffff",
            cursor: "#ffffff",
            ansi: Array.from({ length: 16 }, () => "#808080"),
          });
    await f.write(`${catalog}/a`, text);
    await f.write(`${catalog}/b`, text);
    await f.service.initialize();
    const paused = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let delay = false;
    const library = new ThemeLibrary(
      f.folder,
      undefined,
      async (file, text, parsed) => {
        const snapshot = await f.service.reviewTheme(file, text, parsed);
        if (delay && file === `${catalog}/b`) {
          paused.resolve(undefined);
          await resume.promise;
        }
        if (kind === "theme" && file === `${catalog}/a` && snapshot)
          return {
            ...snapshot,
            imageDiagnostics: [
              { file: "missing.png", path: "$.images.empty", reason: "image-unavailable" },
              {
                file: "art.png",
                path: "$.images.sidebar",
                reason: "image-status-color",
                severity: "warning",
              },
            ],
          };
        return snapshot;
      },
      () => f.service.activePalette(),
      { watchFiles: false },
    );
    libraries.push(library);
    await library.initialize();
    expect(library.snapshot()[list].map(({ id }) => id)).toEqual(["user:a", "user:b"]);
    if (kind === "theme") {
      expect(library.snapshot().errors).toMatchObject([
        { file: "a/art.png", reason: "image-status-color" },
        { file: "a/missing.png", reason: "image-unavailable" },
      ]);
    }
    delay = true;
    const reload = library.reload();
    try {
      await paused.promise;
      const folder = join(f.folder, catalog, "a");
      if (reason === "too-many-files") {
        for (let index = 0; index < 50; index++)
          await writeFile(join(folder, `extra-${String(index)}`), "");
      } else await rm(join(folder, "theme.json"));
      expect((await f.service.refresh()).rejected).toEqual([
        { file: `${catalog}/a/theme.json`, reason: `$: ${reason}` },
      ]);
    } finally {
      resume.resolve(undefined);
      await reload;
    }
    expect(library.snapshot()).toMatchObject({
      [list]: [{ id: "user:b" }],
      errors: [{ file: "a/theme.json", reason }],
    });
  },
);
