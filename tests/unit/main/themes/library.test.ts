import { digest } from "../../../../src/main/config/layout";
import { afterEach, expect, test, vi } from "vitest";
import type * as FileSystem from "node:fs/promises";
import { cp, mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ParsedThemeFile, ThemeDiagnostic } from "../../../../src/shared/theme-file";
import { ThemeLibrary } from "../../../../src/main/themes/library";
import { interfaceThemes } from "../../../../src/shared/interface-themes";
import { ansiNames, terminalThemes } from "../../../../src/shared/terminal-themes";
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FileSystem>();
  return { ...actual, open: vi.fn(actual.open) };
});
const roots: string[] = [];
const libraries: ThemeLibrary[] = [];
afterEach(async () => {
  for (const library of libraries.splice(0)) library.dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const valid = () => ({
  kind: "theme",
  name: "Eclipse Dark",
  base: "dark",
  colors: { ...interfaceThemes["eclipse-dark"].colors },
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "foom-themes-"));
  roots.push(root);
  const changed = vi.fn();
  const library = new ThemeLibrary(join(root, "config"), changed);
  libraries.push(library);
  await library.initialize();
  return { root, library, changed, folder: library.folder("theme") };
}
async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

test("loads namespaced palettes, disambiguates names, returns copies and retains rejected edits", async () => {
  const { library, folder, changed } = await fixture();
  const file = join(folder, "eclipse-dark/theme.json");
  await put(file, JSON.stringify(valid()));
  await library.reload();
  const previous = library.snapshot().interface;
  expect(previous).toHaveLength(1);
  expect(previous[0]).toMatchObject({
    id: "user:eclipse-dark",
    theme: { name: "Eclipse Dark (custom)" },
  });
  for (const [input, reason] of [
    ["{", "malformed-json"],
    [" ".repeat(65537), "too-large"],
    [JSON.stringify({ ...valid(), id: "eclipse-dark" }), "unknown-key"],
    [
      JSON.stringify({
        ...valid(),
        colors: { ...valid().colors, ink: "url(https://example.org)" },
      }),
      "not-a-color",
    ],
    [
      JSON.stringify({ ...valid(), colors: { ...valid().colors, ink: valid().colors.bg } }),
      "contrast",
    ],
  ]) {
    if (input === undefined) throw new Error("fixture");
    await put(file, input);
    await library.reload();
    expect(library.snapshot().interface).toEqual(previous);
    expect(library.snapshot().errors).toEqual([
      expect.objectContaining({ file: "eclipse-dark/theme.json", reason }),
    ]);
  }
  const fresh = new ThemeLibrary(join(folder, ".."));
  libraries.push(fresh);
  await fresh.initialize();
  expect(fresh.snapshot().interface).toEqual([]);
  await put(file, JSON.stringify({ ...valid(), name: "Restored" }));
  await library.reload();
  expect(library.snapshot().interface[0]?.theme.name).toBe("Restored");
  expect(library.snapshot().errors).toEqual([]);
  changed.mockClear();
  await library.reload();
  expect(changed).not.toHaveBeenCalled();
  await rm(file);
  await library.reload();
  expect(library.snapshot().interface).toEqual([]);
});
test("terminal palettes share the live registry and names cannot shadow built-ins", async () => {
  const { library } = await fixture();
  const theme = terminalThemes.dracula;
  await put(
    join(library.folder("terminal-theme"), "dracula/theme.json"),
    JSON.stringify({
      kind: "terminal-theme",
      name: "Dracula",
      background: theme.background,
      foreground: theme.foreground,
      cursor: theme.cursor,
      ansi: ansiNames.map((key) => theme[key]),
    }),
  );
  await library.reload();
  expect(library.snapshot().terminal[0]).toMatchObject({
    id: "user:dracula",
    name: "Dracula (custom)",
    theme: { foreground: theme.foreground },
  });
});
test("refuses flat themes, nested directories and over-budget folders whole", async () => {
  const { library, folder } = await fixture();
  const text = JSON.stringify(valid());
  await put(join(folder, "flat.json"), text);
  await put(join(folder, "nested", "theme.json"), text);
  await mkdir(join(folder, "nested", "too-deep"));
  for (const name of ["large", "other"]) {
    await put(join(folder, name, "theme.json"), text);
    for (let index = 0; index < 49; index++)
      await put(join(folder, name, `art-${String(index)}.png`), "");
  }
  await library.reload();
  expect(library.snapshot().interface.map(({ id }) => id)).toEqual(["user:large", "user:other"]);
  await put(join(folder, "large", "overflow.png"), "");
  await library.reload();
  expect(library.snapshot().interface.map(({ id }) => id)).toEqual(["user:other"]);
  expect(library.snapshot().errors).toMatchObject([
    { file: "flat.json", reason: "theme-folder-required" },
    { file: "large/theme.json", reason: "too-many-files" },
    { file: "nested/too-deep", reason: "unsafe-file" },
  ]);
});

test.skipIf(process.platform === "win32")(
  "rejects outside symlinks and accepts an in-folder manifest alias",
  async () => {
    const { library, folder, root } = await fixture();
    const file = join(folder, "good/theme.json");
    await put(file, JSON.stringify(valid()));
    await library.reload();
    await put(join(root, "outside.json"), JSON.stringify(valid()));
    await rm(file);
    await symlink(join(root, "outside.json"), file);
    await library.reload();
    expect(library.snapshot().interface).toHaveLength(0);
    expect(library.snapshot().errors[0]?.reason).toBe("unsafe-file");
    await rm(file);
    await symlink(join(folder, "good", "missing.json"), file);
    await library.reload();
    expect(library.snapshot()).toMatchObject({
      interface: [],
      errors: [{ file: "good/theme.json", reason: "unsafe-file" }],
    });
    await put(join(folder, "link", "inside.json"), JSON.stringify(valid()));
    await symlink(join(folder, "link", "inside.json"), join(folder, "link", "theme.json"));
    await library.reload();
    expect(library.snapshot().interface).toHaveLength(1);
  },
);
test("watches additions and atomic replacements, stops notifications on disposal", async () => {
  const { library, folder, changed } = await fixture();
  const file = join(folder, "watch/theme.json");
  await put(file, JSON.stringify(valid()));
  await vi.waitFor(
    () => {
      expect(library.snapshot().interface).toHaveLength(1);
    },
    { timeout: 3000 },
  );
  await put(join(dirname(file), "temp"), JSON.stringify({ ...valid(), name: "Edited" }));
  await rename(join(dirname(file), "temp"), file);
  await vi.waitFor(
    () => {
      expect(library.snapshot().interface[0]?.theme.name).toBe("Edited");
    },
    {
      timeout: 3000,
    },
  );
  library.dispose();
  changed.mockClear();
  await put(file, "{");
  await library.reload();
  expect(changed).not.toHaveBeenCalled();
});
test("unavailable folders report a fixed error and recover", async () => {
  const { library, folder } = await fixture();
  await rm(folder, { recursive: true });
  await put(folder, "blocked");
  await library.initialize();
  expect(library.snapshot().errors).toContainEqual({
    kind: "theme",
    file: "(folder)",
    folder: true,
    path: "$",
    reason: "unsafe-file",
  });
  await rm(folder);
  await mkdir(folder);
  await put(join(folder, "new/theme.json"), JSON.stringify(valid()));
  await library.reload();
  expect(library.snapshot().interface).toHaveLength(1);
});

test("refuses the entire catalog when the theme count exceeds fifty, then recovers", async () => {
  const { library, folder } = await fixture();
  for (let index = 0; index < 50; index++)
    await put(join(folder, `theme-${String(index)}`, "theme.json"), JSON.stringify(valid()));
  await library.reload();
  expect(library.snapshot().interface).toHaveLength(50);
  await mkdir(join(folder, "overflow"));
  await library.reload();
  expect(library.snapshot()).toMatchObject({
    interface: [],
    errors: [{ file: "(folder)", folder: true, reason: "too-many-themes" }],
  });
  await rm(join(folder, "overflow"), { recursive: true });
  await library.reload();
  expect(library.snapshot().interface).toHaveLength(50);
});

test("a copied folder reproduces a theme and renaming it changes the selection identity", async () => {
  const { library, folder } = await fixture();
  await put(join(folder, "before", "theme.json"), JSON.stringify(valid()));
  await library.reload();
  const [before] = library.snapshot().interface;
  const destination = await fixture();
  await cp(join(folder, "before"), join(destination.folder, "before"), { recursive: true });
  await destination.library.reload();
  expect(destination.library.snapshot().interface).toEqual([before]);
  await rename(join(folder, "before"), join(folder, "after"));
  await library.reload();
  expect(library.snapshot().interface).toEqual([{ ...before, id: "user:after" }]);
});

test("warning diagnostics stay bounded and the active warnings come from the approved snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-themes-"));
  roots.push(root);
  const theme = interfaceThemes["eclipse-dark"];
  let file = "warn-9";
  const library = new ThemeLibrary(root, undefined, undefined, () => ({
    id: `user:${file}`,
    theme,
    warnings: [
      { file: "", path: "$.images.board", reason: "image-status-color", severity: "warning" },
    ],
  }));
  libraries.push(library);
  await library.initialize();
  const folder = library.folder("theme");
  for (let index = 0; index < 20; index++)
    await put(
      join(folder, `warn-${String(index)}/theme.json`),
      JSON.stringify({
        ...valid(),
        version: 2,
        colors: { ...valid().colors, ink: "#ffb23e" },
        areas: { sidebar: {}, tiles: {}, panels: {}, dialogs: {}, menus: {} },
      }),
    );
  await library.reload();
  const catalog = library.snapshot();
  expect(catalog.interface).toHaveLength(20);
  expect(catalog.errors.length).toBeGreaterThan(100);
  expect(catalog.errors.every((entry) => entry.severity === "warning")).toBe(true);
  expect(catalog.errors.filter((entry) => entry.file === `${file}/theme.json`)).toEqual([
    {
      kind: "theme",
      file: `${file}/theme.json`,
      path: "$.images.board",
      reason: "image-status-color",
      severity: "warning",
    },
  ]);
  file = "warn-0";
  await put(join(folder, file, "theme.json"), "{");
  await put(join(library.folder("terminal-theme"), "bad/theme.json"), "{");
  await library.reload();
  expect(library.snapshot().errors.filter((entry) => entry.file === `${file}/theme.json`)).toEqual([
    { kind: "theme", file: `${file}/theme.json`, fileId: "0", path: "$", reason: "malformed-json" },
    {
      kind: "theme",
      file: `${file}/theme.json`,
      path: "$.images.board",
      reason: "image-status-color",
      severity: "warning",
    },
  ]);
  expect(library.snapshot().errors).toContainEqual({
    kind: "terminal-theme",
    file: "bad/theme.json",
    fileId: "0",
    path: "$",
    reason: "malformed-json",
  });
});

test("caps warnings independently and puts the applied diagnostics before a crowded folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-themes-"));
  roots.push(root);
  const theme = interfaceThemes["eclipse-dark"];
  const warnings: ThemeDiagnostic[] = Array.from({ length: 227 }, () => ({
    file: "",
    path: "$.colors.hole",
    reason: "reserved-color",
    severity: "warning",
  }));
  let active = false;
  const library = new ThemeLibrary(
    root,
    undefined,
    (_file, text, parsed) =>
      Promise.resolve({
        digest: digest(text),
        parsed: parsed.kind === "theme" ? { ...parsed, warnings } : parsed,
      }),
    () => (active ? { id: "user:z", theme, warnings } : undefined),
  );
  libraries.push(library);
  await library.initialize();
  const folder = library.folder("theme");
  const text = JSON.stringify(valid());
  await put(join(folder, "b/theme.json"), text);
  await put(join(folder, "z/theme.json"), text);
  await library.reload();
  const inactive = library.snapshot();
  expect(inactive.interface.map(({ warningCount }) => warningCount)).toEqual([227, 227]);
  expect(inactive.errors).toHaveLength(200);
  active = true;
  for (let index = 0; index < 100; index++) await put(join(folder, `a-${String(index)}.json`), "{");
  await library.reload();
  const catalog = library.snapshot();
  expect(catalog.errors).toHaveLength(300);
  expect(catalog.errors.filter(({ severity }) => severity !== "warning")).toHaveLength(100);
  expect(catalog.activeInterfaceTheme).toBe("user:z");
  expect(catalog.interface.find(({ id }) => id === "user:z")?.warningCount).toBe(227);
  expect(catalog.errors.slice(0, 100)).toEqual(
    inactive.errors.filter(({ file }) => file === "z/theme.json"),
  );
});

test("applied artwork diagnostics follow bitmap recovery while the theme file remains rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-themes-"));
  roots.push(root);
  const theme = interfaceThemes["eclipse-dark"];
  const warnings: ThemeDiagnostic[] = [
    { file: "", path: "$.images.board", reason: "image-status-color", severity: "warning" },
  ];
  const imageError = { file: "", path: "$.images.sidebar", reason: "image-unavailable" } as const;
  const file = "art/theme.json";
  const fileId = "0";
  let active = true;
  let imageErrors: ThemeDiagnostic[] = [imageError];
  const library = new ThemeLibrary(
    root,
    undefined,
    (_file, text, parsed) =>
      Promise.resolve({
        parsed,
        digest: digest(text),
        imageDiagnostics: [...warnings, imageError],
      }),
    () => (active ? { id: "user:art", theme, warnings, imageErrors } : undefined),
  );
  libraries.push(library);
  await library.initialize();
  const target = join(library.folder("theme"), file);
  await put(target, JSON.stringify(valid()));
  await library.reload();
  const artworkRejection = { ...imageError, kind: "theme", file, fileId };
  active = false;
  expect(library.snapshot().errors).toContainEqual(artworkRejection);
  active = true;
  imageErrors = [];
  expect(library.snapshot().errors).not.toContainEqual(artworkRejection);
  imageErrors = [imageError];
  await put(target, "{");
  await library.reload();
  const rejection = { kind: "theme", file, fileId, path: "$", reason: "malformed-json" };
  expect(library.snapshot().errors).toEqual([
    rejection,
    artworkRejection,
    { ...warnings[0], kind: "theme", file },
  ]);
  imageErrors = [];
  expect(library.snapshot().errors).toEqual([rejection, { ...warnings[0], kind: "theme", file }]);
  active = false;
  expect(library.snapshot().errors).toEqual([rejection]);
  expect(library.snapshot().interface.map(({ id }) => id)).toEqual(["user:art"]);
});

test("counts distinct artwork files and groups repeated references in both palette snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-themes-"));
  roots.push(root);
  const theme = interfaceThemes["eclipse-dark"];
  const imageErrors: ThemeDiagnostic[] = [
    { file: "one.png", path: "$.images.empty", reason: "image-unavailable" },
    { file: "two.png", path: "$.images.empty", reason: "image-unavailable" },
    { file: "one.png", path: "$.images.sidebar", reason: "image-unavailable" },
  ];
  let active = false;
  const library = new ThemeLibrary(
    root,
    undefined,
    (_file, text, parsed) =>
      Promise.resolve({ parsed, digest: digest(text), imageDiagnostics: imageErrors }),
    () => (active ? { id: "user:art", theme, warnings: [], imageErrors } : undefined),
    { watchFiles: false },
  );
  libraries.push(library);
  await put(join(library.folder("theme"), "art/theme.json"), JSON.stringify(valid()));
  await library.initialize();
  for (active of [false, true]) {
    const errors = library.snapshot().errors.filter(({ reason }) => reason === "image-unavailable");
    expect(errors.map(({ file }) => file)).toEqual(["art/one.png", "art/two.png", "art/one.png"]);
    expect(new Set(errors.map(({ fileId }) => fileId)).size).toBe(2);
    expect(errors[0]?.fileId).toBe(errors[2]?.fileId);
  }
});

test("keeps distinct rejection identities when displayed filenames are truncated", async () => {
  const { folder, library } = await fixture();
  const file = "a".repeat(100);
  const names = [`${file}-1.json`, `${file}-2.json`];
  for (const name of names) await put(join(folder, name), "{");
  await library.reload();
  expect(library.snapshot().errors).toEqual(
    names.map((_, index) => ({
      kind: "theme",
      file,
      fileId: String(index),
      detail: "Theme must be a folder containing theme.json.",
      path: "$",
      reason: "theme-folder-required",
    })),
  );
});

test.skipIf(process.platform !== "linux")(
  "keeps separate identities for raw filenames with the same decoded name",
  async () => {
    const { folder, library } = await fixture();
    for (const byte of [0xfe, 0xff])
      await writeFile(
        Buffer.concat([Buffer.from(`${folder}/bad-`), Buffer.from([byte]), Buffer.from(".json")]),
        "{",
      );
    await library.reload();
    const { errors } = library.snapshot();
    expect(errors.map(({ file, reason }) => ({ file, reason }))).toEqual([
      { file: "bad-�.json", reason: "theme-folder-required" },
      { file: "bad-�.json", reason: "theme-folder-required" },
    ]);
    expect(errors.map(({ fileId }) => fileId)).toEqual(["0", "1"]);
  },
);

test("closes the theme descriptor before waiting for config approval", async () => {
  const { folder } = await fixture();
  await put(join(folder, "personal/theme.json"), JSON.stringify(valid()));
  const opened = vi.mocked(open);
  opened.mockClear();
  const review = vi.fn(async (_file: string, text: string, parsed: ParsedThemeFile) => {
    expect(opened.mock.results).toHaveLength(1);
    for (const result of opened.mock.results) {
      if (result.type !== "return") throw new Error("open failed");
      const handle = await result.value;
      expect(handle.fd).toBe(-1);
    }
    return { parsed, digest: digest(text) };
  });
  const library = new ThemeLibrary(join(folder, ".."), () => {}, review);
  libraries.push(library);
  try {
    await library.initialize();
    expect(review).toHaveBeenCalledOnce();
    expect(library.snapshot().interface).toHaveLength(1);
  } finally {
    opened.mockClear();
  }
});

test("refuses a theme whose direct entries include a linked directory", async () => {
  const { root, folder, library } = await fixture();
  const theme = join(folder, "linked");
  const outside = join(root, "outside");
  await put(join(theme, "theme.json"), JSON.stringify(valid()));
  await library.reload();
  expect(library.snapshot().interface).toHaveLength(1);
  await mkdir(outside);
  await symlink(outside, join(theme, "nested"), process.platform === "win32" ? "junction" : "dir");
  await library.reload();
  expect(library.snapshot()).toMatchObject({
    interface: [],
    errors: [{ file: "linked/nested", reason: "unsafe-file" }],
  });
});
