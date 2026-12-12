import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { buildThemePreviews } from "../../../../scripts/theme-art/previews.mjs";
import { decodeThemeBitmap } from "../../../../src/main/image-decode";
import {
  ThemeBitmaps,
  builtinThemePreviews,
  ThemeLibrary,
  themeBitmapResponse,
} from "../../../../src/main/themes/library";
import { interfaceThemes } from "../../../../src/shared/interface-themes";
import { parseThemeFile } from "../../../../src/shared/theme-files";
import { IMAGE_BYTES } from "../../../../src/shared/image-paste";
import { ImageDecodeRejection } from "../../../../src/shared/theme-bitmaps";
import { themeFileLimit } from "../../../../src/shared/theme-validation";

const roots: string[] = [];
const disposers: (() => void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const transparent = Uint8Array.of(0, 0, 0, 0);
const base = interfaceThemes["eclipse-dark"];
const text = JSON.stringify({
  ...base,
  version: 2,
  images: {
    empty: { files: ["private.png", "missing.png"] },
    "tile-header": { file: "private.png", opacity: 0.5, fit: "tile" },
    sidebar: { file: "gone.webp" },
  },
});
const parsed = parseThemeFile(text, "theme");
if (parsed.kind !== "theme") throw Error("fixture");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "foom-bitmap-unit-"));
  roots.push(root);
  const directory = join(root, "themes", "sample");
  await mkdir(directory, { recursive: true });
  const file = join(directory, "private.png");
  const normalize = vi.fn((bytes: Uint8Array, _signal: AbortSignal) =>
    Promise.resolve({ png: bytes, colors: [base.colors.attention], sample: transparent }),
  );
  const bitmaps = new ThemeBitmaps(dirname(directory), normalize);
  disposers.push(() => {
    bitmaps.dispose();
  });
  return { root, directory, file, bitmaps, normalize };
}

test("deduplicates decoding, warns on reserved status colors and projects slots without file details", async () => {
  const { root, directory, file, normalize, bitmaps } = await fixture();
  await writeFile(file, "fixture pixels");
  const result = await bitmaps.load("sample", parsed);
  expect(result.slots.empty?.[0]?.paint.id).toMatch(/^[a-f0-9]{64}$/u);
  expect(result.slots.empty?.[0]?.paint).toMatchObject({
    opacity: 0.25,
    fit: "contain",
    anchor: "center",
  });
  expect(result.slots["tile-header"]?.[0]?.paint).toMatchObject({
    opacity: 0.5,
    fit: "tile",
    anchor: "center",
  });
  expect(result.slots["tile-header"]?.[0]?.paint.id).not.toBe(result.slots.empty?.[0]?.paint.id);
  expect(result.diagnostics).toEqual([
    {
      file: "private.png",
      path: "$.images.empty",
      severity: "warning",
      reason: "image-status-color",
    },
    { file: "missing.png", path: "$.images.empty", severity: "error", reason: "image-unavailable" },
    { file: "gone.webp", path: "$.images.sidebar", severity: "error", reason: "image-unavailable" },
    {
      file: "private.png",
      path: "$.images.tile-header",
      severity: "warning",
      reason: "image-status-color",
    },
  ]);
  const empty = result.slots.empty?.[0]?.paint;
  if (!empty) throw new Error("Board bitmap fixture missing");
  const library = new ThemeLibrary(
    root,
    undefined,
    () => Promise.resolve({ parsed, digest: "fixture" }),
    () => ({
      id: "user:sample",
      theme: base,
      bitmaps: { empty: [empty] },
      warnings: result.diagnostics.filter(({ severity }) => severity === "warning"),
      imageErrors: result.diagnostics.filter(({ severity }) => severity === "error"),
    }),
  );
  disposers.push(() => {
    library.dispose();
  });
  await writeFile(join(directory, "theme.json"), text);
  await library.initialize();
  const catalog = library.snapshot();
  expect(catalog.activeBitmaps?.slots.empty?.[0]?.id).toBe(result.slots.empty?.[0]?.paint.id);
  expect(catalog.errors).toHaveLength(4);
  expect(JSON.stringify(catalog)).not.toMatch(/fixture pixels/u);
  await bitmaps.load("sample", parsed);
  expect(normalize).toHaveBeenCalledOnce();
  bitmaps.dispose();
  expect(normalize.mock.calls[0]?.[1].aborted).toBe(true);
});

test("enforces byte and file budgets and surfaces a fixed decoder rejection", async () => {
  const { root, directory, file, normalize, bitmaps } = await fixture();
  await writeFile(file, "");
  await truncate(file, IMAGE_BYTES + 1);
  expect((await bitmaps.load("sample", parsed)).diagnostics[0]?.reason).toBe("too-large");
  expect(normalize).not.toHaveBeenCalled();
  await writeFile(file, "unsupported encoded data");
  normalize.mockRejectedValueOnce(new ImageDecodeRejection("private decoder detail"));
  const result = await bitmaps.load("sample", parsed);
  expect(result.diagnostics[0]).toEqual({
    file: "private.png",
    path: "$.images.empty",
    severity: "error",
    reason: "image-format",
  });
  for (let i = 0; i < 50; i++) await writeFile(join(directory, `sample-${String(i)}.webp`), "");
  expect((await bitmaps.load("sample", parsed)).diagnostics.map(({ reason }) => reason)).toEqual(
    Array.from({ length: 3 }, () => "too-many-files"),
  );
  await writeFile(join(directory, "theme.json"), text);
  const library = new ThemeLibrary(root);
  disposers.push(() => {
    library.dispose();
  });
  await library.initialize();
  expect(library.snapshot()).toMatchObject({
    interface: [],
    errors: [{ file: "sample/theme.json", reason: "too-many-files" }],
  });
});

test.skipIf(process.platform === "win32")(
  "refuses in-folder links, hard links and subdirectories",
  async () => {
    const { directory, file, bitmaps, normalize } = await fixture();
    const target = join(directory, "target.png");
    await writeFile(target, "fixture pixels");
    await symlink(target, file);
    expect((await bitmaps.load("sample", parsed)).diagnostics[0]?.reason).toBe("unsafe-file");
    await rm(file);
    await link(target, file);
    expect((await bitmaps.load("sample", parsed)).diagnostics[0]?.reason).toBe("unsafe-file");
    await rm(file);
    await mkdir(file);
    expect((await bitmaps.load("sample", parsed)).diagnostics[0]?.reason).toBe("unsafe-file");
    expect(normalize).not.toHaveBeenCalled();
  },
);

test("bitmap protocol resolves only exact GET IDs for currently active images", async () => {
  const id = "d".repeat(64);
  const url = `foom-theme://bitmap/${id}`;
  const png = Uint8Array.of(1, 2, 3);
  const lookup = vi.fn((value: string) => (value === id ? png : undefined));
  for (const request of [
    new Request(`${url}?path=lost`),
    new Request(`foom-theme://other/${id}`),
    new Request(url, { method: "POST" }),
  ])
    expect(themeBitmapResponse(request, lookup).status).toBe(404);
  expect(lookup).not.toHaveBeenCalled();
  const response = themeBitmapResponse(new Request(url), lookup);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
  expect(
    themeBitmapResponse(new Request(`foom-theme://bitmap/${"0".repeat(64)}`), lookup).status,
  ).toBe(404);
});

test("an unavailable folder omits all paint and a recovered sidebar uses its own palette", async () => {
  const { directory, file, bitmaps, normalize } = await fixture();
  await rm(directory, { recursive: true });
  for (const [reason, create] of [
    ["image-unavailable", () => Promise.resolve()],
    ["unsafe-file", () => writeFile(directory, "not a directory")],
  ] as const) {
    await create();
    const snapshot = await bitmaps.load("sample", parsed);
    expect(snapshot.slots).toEqual({});
    expect(snapshot.diagnostics.map(({ reason }) => reason)).toEqual(
      Array.from({ length: 3 }, () => reason),
    );
  }
  expect(normalize).not.toHaveBeenCalled();
  await rm(directory);
  await mkdir(directory, { recursive: true });
  await writeFile(file, "board");
  await writeFile(join(directory, "gone.webp"), "sidebar");
  normalize.mockImplementationOnce((bytes) =>
    Promise.resolve({ png: bytes, colors: [], sample: transparent }),
  );
  normalize.mockImplementationOnce((bytes) =>
    Promise.resolve({ png: bytes, colors: ["#00ffee"], sample: transparent }),
  );
  const snapshot = await bitmaps.load("sample", {
    ...parsed,
    theme: { ...base, areas: { sidebar: { failed: "#00ffee" } } },
  });
  expect(snapshot.slots.sidebar?.[0]?.paint).toBeDefined();
  expect(snapshot.diagnostics).toEqual([
    { file: "missing.png", path: "$.images.empty", severity: "error", reason: "image-unavailable" },
    {
      file: "gone.webp",
      path: "$.images.sidebar",
      severity: "warning",
      reason: "image-status-color",
    },
  ]);
});

test("tile header warnings follow the effective status palette", async () => {
  const { file, bitmaps, normalize } = await fixture();
  await writeFile(file, "header");
  const attention = "#00ff00";
  normalize.mockImplementationOnce((bytes) =>
    Promise.resolve({ png: bytes, colors: [attention], sample: transparent }),
  );
  const load = (areas: typeof base.areas) =>
    bitmaps.load("sample", {
      ...parsed,
      images: { "tile-header": parsed.images?.["tile-header"] ?? [] },
      theme: { ...base, ...(areas && { areas }) },
    });
  const warning = {
    file: "private.png",
    path: "$.images.tile-header",
    severity: "warning",
    reason: "image-status-color",
  };
  expect((await load({ tiles: { attention } })).diagnostics).toEqual([warning]);
  expect((await load({ "tile-headers": { attention } })).diagnostics).toEqual([warning]);
  expect(
    (await load({ tiles: { attention }, "tile-headers": { bg: "#000000" } })).diagnostics,
  ).toEqual([]);
});

test.each(["empty", "gutter"])(
  "%s art warns on status colors in every adjacent palette",
  async (slot) => {
    const { file, bitmaps, normalize } = await fixture();
    await writeFile(file, "green artwork");
    const attention = "#00ff00";
    normalize.mockResolvedValueOnce({
      png: Uint8Array.of(1),
      colors: [attention],
      sample: transparent,
    });
    const warning = {
      file: "private.png",
      path: "$.images.empty",
      severity: "warning",
      reason: "image-status-color",
    };

    for (const area of ["board", "tiles", "tile-headers", "sidebar"]) {
      const theme = parseThemeFile(
        JSON.stringify({
          ...base,
          version: 2,
          areas: { [area]: { attention } },
          images: { [slot]: { file: "private.png" } },
        }),
        "theme",
      );
      if (theme.kind !== "theme") throw Error("Expected interface theme");
      const snapshot = await bitmaps.load("sample", theme);
      expect(snapshot.slots.empty).toHaveLength(1);
      expect(snapshot.diagnostics).toEqual(area === "sidebar" ? [] : [warning]);
    }
  },
);

test("an unchanged source recovers from a transient decode failure on a later refresh", async () => {
  const { file, normalize, bitmaps } = await fixture();
  await writeFile(file, "source");
  normalize.mockRejectedValueOnce(new Error("decoder timed out"));
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  expect((await bitmaps.load("sample", parsed)).slots).toEqual({});
  expect((await bitmaps.load("sample", parsed)).slots).toEqual({});
  expect(normalize).toHaveBeenCalledOnce();
  clock.mockReturnValue(2_001);
  expect((await bitmaps.load("sample", parsed)).slots.empty).toBeDefined();
  expect(normalize).toHaveBeenCalledTimes(2);
});

test.skipIf(process.platform === "win32")(
  "dangling links count toward the folder entry limit",
  async () => {
    const { root, directory, file, bitmaps } = await fixture();
    await writeFile(file, "source");
    await writeFile(join(directory, "theme.json"), text);
    for (let i = 0; i < 50; i++) {
      await symlink("missing", join(directory, `dead-${String(i)}.png`));
      await symlink("missing", join(directory, `dead-${String(i)}.json`));
    }
    expect((await bitmaps.load("sample", parsed)).slots.empty).toBeUndefined();
    const library = new ThemeLibrary(root);
    disposers.push(() => {
      library.dispose();
    });
    await library.initialize();
    expect(library.snapshot().interface.map(({ id }) => id)).toEqual([]);
  },
);

test("a deterministic refusal is reused and the directory scan is bounded independently", async () => {
  const { root, directory, file, normalize, bitmaps } = await fixture();
  await writeFile(file, "source");
  await writeFile(join(directory, "theme.json"), text);
  normalize.mockRejectedValueOnce(new ImageDecodeRejection("invalid raster"));
  expect((await bitmaps.load("sample", parsed)).slots).toEqual({});
  expect((await bitmaps.load("sample", parsed)).slots).toEqual({});
  expect(normalize).toHaveBeenCalledOnce();

  const library = new ThemeLibrary(root);
  disposers.push(() => {
    library.dispose();
  });
  await library.initialize();
  expect(library.snapshot().interface).toHaveLength(1);
  for (let i = 0; i < themeFileLimit - 1; i++)
    await writeFile(join(directory, `unrelated-${String(i)}.tmp`), "");
  await library.reload();
  expect(library.snapshot().errors).toContainEqual({
    kind: "theme",
    file: "sample/theme.json",
    fileId: "0",
    path: "$",
    reason: "too-many-files",
  });
  expect(library.snapshot().interface).toHaveLength(0);
  expect((await bitmaps.load("sample", parsed)).diagnostics[0]?.reason).toBe("too-many-files");
  expect(normalize).toHaveBeenCalledOnce();
});

test("removing an earlier placement of a file preserves the unchanged placement's ID", async () => {
  const { file, directory, normalize, bitmaps } = await fixture();
  await writeFile(file, "first pixels");
  await writeFile(join(directory, "other.png"), "other pixels");
  const contain = { file: "private.png", fit: "contain" };
  const cover = { file: "private.png", fit: "cover" };
  const load = (files: object[], previous?: Awaited<ReturnType<ThemeBitmaps["load"]>>) => {
    const result = parseThemeFile(
      JSON.stringify({ ...base, version: 2, images: { empty: { files } } }),
      "theme",
    );
    if (result.kind !== "theme") throw Error("Expected interface theme");
    return bitmaps.load("sample", result, previous);
  };
  const other = { file: "other.png" };
  const initial = await load([contain, cover, other]);
  const withoutContain = await load([cover, other], initial);
  expect(withoutContain.slots.empty?.map(({ paint }) => paint.id)).toEqual(
    initial.slots.empty?.slice(1).map(({ paint }) => paint.id),
  );
  const edited = await load([{ ...cover, opacity: 0.5 }, other], withoutContain);
  expect(edited.slots.empty?.[0]?.paint).toMatchObject({
    id: withoutContain.slots.empty?.[0]?.paint.id,
    opacity: 0.5,
  });
  expect(normalize).toHaveBeenCalledTimes(2);
});

test("entries for the same bytes can keep distinct placement without decoding twice", async () => {
  const { file, normalize, bitmaps } = await fixture();
  await writeFile(file, "same pixels");
  const pieces = parseThemeFile(
    JSON.stringify({
      ...base,
      version: 2,
      images: {
        empty: {
          fit: "cover",
          files: [
            "private.png",
            { file: "private.png", fit: "none", size: 30, anchor: "bottom", opacity: 0.6 },
          ],
        },
      },
    }),
    "theme",
  );
  if (pieces.kind !== "theme") throw Error("Expected interface theme");
  const { slots } = await bitmaps.load("sample", pieces);
  expect(slots.empty?.map(({ paint }) => paint.fit)).toEqual(["cover", "none"]);
  expect(slots.empty?.[1]?.paint).toMatchObject({ size: 30, anchor: "bottom", opacity: 0.6 });
  expect(slots.empty?.[0]?.paint.id).not.toBe(slots.empty?.[1]?.paint.id);
  expect(normalize).toHaveBeenCalledOnce();
});

test("two theme folders can use identical image filenames with distinct bytes", async () => {
  const { root, file, bitmaps } = await fixture();
  const second = join(root, "themes", "other");
  await mkdir(second);
  await writeFile(file, "first theme artwork");
  await writeFile(join(second, "private.png"), "second theme artwork");
  const first = await bitmaps.load("sample", parsed);
  const other = await bitmaps.load("other", parsed);
  expect(Buffer.from(first.slots.empty?.[0]?.png ?? []).toString()).toBe("first theme artwork");
  expect(Buffer.from(other.slots.empty?.[0]?.png ?? []).toString()).toBe("second theme artwork");
});

test("custom artwork can warn while a built-in package rejects every bitmap diagnostic", async () => {
  const { file, bitmaps } = await fixture();
  await writeFile(file, "fixture pixels");
  const header = parseThemeFile(
    JSON.stringify({
      ...base,
      version: 2,
      images: {
        "tile-header": {
          opacity: 0.6,
          blend: "multiply",
          files: ["private.png", { file: "private.png", blend: "normal" }],
        },
      },
    }),
    "theme",
  );
  if (header.kind !== "theme") throw Error("fixture");
  await expect(bitmaps.loadBuiltin("sample", header)).rejects.toThrow("image-status-color");

  const unreadable = new ThemeBitmaps(dirname(dirname(file)), (png) =>
    Promise.resolve({ png, colors: [], sample: Uint8Array.of(255, 255, 255, 255) }),
  );
  disposers.push(() => {
    unreadable.dispose();
  });
  const result = await unreadable.load("sample", header);
  expect(result.diagnostics).toEqual([
    {
      file: "private.png",
      path: "$.images.tile-header",
      severity: "warning",
      reason: "image-contrast",
    },
  ]);
  expect(result.slots["tile-header"]?.map(({ paint }) => paint.blend)).toEqual([
    "multiply",
    "normal",
  ]);
  await expect(unreadable.loadBuiltin("sample", header)).rejects.toThrow("image-contrast");
});

test("tile-header artwork checks the global palette when only the board has an override", async () => {
  const { directory, file } = await fixture();
  await sharp({
    create: { width: 1, height: 1, channels: 3, background: "#dcdcdc" },
  })
    .png()
    .toFile(file);
  const bitmaps = new ThemeBitmaps(dirname(directory), decodeThemeBitmap);
  disposers.push(() => {
    bitmaps.dispose();
  });
  const theme = parseThemeFile(
    JSON.stringify({
      ...interfaceThemes["eclipse-light"],
      version: 2,
      areas: { board: { surface: "#ffffff", muted: "#111111" } },
      images: {
        "tile-header": { file: "private.png", opacity: 0.6, blend: "multiply" },
      },
    }),
    "theme",
  );
  if (theme.kind !== "theme") throw Error("fixture");
  const result = await bitmaps.load("sample", theme);
  expect(result.diagnostics).toEqual([
    {
      file: "private.png",
      path: "$.images.tile-header",
      severity: "warning",
      reason: "image-contrast",
    },
  ]);
});

test.each([
  ["empty", "board"],
  ["tile-header", "tile-headers"],
])("%s artwork checks contrast over a %s gradient", async (slot, area) => {
  const { file } = await fixture();
  await writeFile(file, "fixture pixels");
  const bitmaps = new ThemeBitmaps(dirname(dirname(file)), (png) =>
    Promise.resolve({ png, colors: [], sample: Uint8Array.of(255, 255, 255, 255) }),
  );
  disposers.push(() => {
    bitmaps.dispose();
  });
  const load = (opacity: number, varied = true) => {
    const theme = parseThemeFile(
      JSON.stringify({
        ...base,
        version: 2,
        areas: {
          [area]: {
            bg: "#05040a",
            gradient: {
              angle: 0,
              stops: [
                ["#05040a", 0],
                [varied ? "#100b1c" : "#05040a", 100],
              ],
            },
          },
        },
        images: { [slot]: { file: "private.png", opacity } },
      }),
      "theme",
    );
    if (theme.kind !== "theme") throw Error("fixture");
    return bitmaps.load("sample", theme);
  };
  expect((await load(0.17, false)).diagnostics).toEqual([]);
  expect((await load(0.17)).diagnostics).toEqual([
    {
      file: "private.png",
      path: `$.images.${slot}`,
      reason: "image-contrast",
      severity: "warning",
    },
  ]);
  expect((await load(0.05)).diagnostics).toEqual([]);
});

test.each([
  { width: 2048, height: 48, stripe: 64 },
  { width: 8192, height: 1, stripe: 1 },
])(
  "header art warns on a $stripe-pixel stripe in a $width × $height cover image",
  async ({ width, height, stripe }) => {
    const { file } = await fixture();
    const pixels = Buffer.alloc(width * height * 3);
    // At 160 × 30, both stripes grow to at least 30 CSS pixels in a left-aligned crop.
    for (let row = 0; row < height; row++)
      pixels.fill(255, row * width * 3, (row * width + stripe) * 3);
    await sharp(pixels, { raw: { width, height, channels: 3 } })
      .png()
      .toFile(file);
    const bitmaps = new ThemeBitmaps(dirname(dirname(file)), decodeThemeBitmap);
    disposers.push(() => {
      bitmaps.dispose();
    });
    const header = parseThemeFile(
      JSON.stringify({
        ...base,
        version: 2,
        images: {
          "tile-header": { file: "private.png", fit: "cover", anchor: "left", opacity: 0.6 },
        },
      }),
      "theme",
    );
    if (header.kind !== "theme") throw Error("fixture");
    const result = await bitmaps.load("sample", header);
    expect(result.diagnostics).toEqual([
      {
        file: "private.png",
        path: "$.images.tile-header",
        reason: "image-contrast",
        severity: "warning",
      },
    ]);
    expect(result.slots["tile-header"]).toHaveLength(1);
    await expect(bitmaps.loadBuiltin("sample", header)).rejects.toThrow("image-contrast");
  },
);

test("bundled previews accept only matching content IDs and tolerate missing data", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-menu-previews-"));
  roots.push(root);
  const file = join(root, "previews.json");
  expect(builtinThemePreviews(file).size).toBe(0);
  await writeFile(file, "null");
  expect(builtinThemePreviews(file).size).toBe(0);
  const png = await sharp({ create: { width: 96, height: 48, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  const id = createHash("sha256").update(png).digest("hex");
  await writeFile(
    file,
    JSON.stringify({ [id]: png.toString("base64"), ["a".repeat(64)]: "wrong", missing: null }),
  );
  const previews = builtinThemePreviews(file);
  expect(previews.size).toBe(1);
  expect(previews.get(id)).toEqual(png);
});

test("independent preview builds hash the first empty piece of each theme", async () => {
  const root = await mkdtemp(join(tmpdir(), "foom-preview-build-"));
  roots.push(root);
  const theme = parseThemeFile(
    JSON.stringify({
      ...base,
      version: 2,
      images: { empty: { files: ["z-first.png", "a-second.png"] } },
    }),
    "theme",
  );
  if (theme.kind !== "theme") throw Error("fixture");
  const packages = new Map([
    ["ocean", theme],
    ["forest", theme],
  ]);
  const solid = (background: string) =>
    sharp({ create: { width: 96, height: 48, channels: 4, background } })
      .png()
      .toBuffer();
  const ocean = await solid("#112244");
  const forest = await solid("#113322");
  for (const [id, first, second] of [
    ["ocean", ocean, forest],
    ["forest", forest, ocean],
  ] as const) {
    await mkdir(join(root, id));
    await writeFile(join(root, id, "z-first.png"), first);
    await writeFile(join(root, id, "a-second.png"), second);
  }
  const build = () => buildThemePreviews(packages, new ThemeBitmaps(root, decodeThemeBitmap));
  const first = await build();
  const hash = (png: Buffer) => createHash("sha256").update(png).digest("hex");
  expect(first.previewIds).toEqual({ ocean: hash(ocean), forest: hash(forest) });
  expect(first.previews).toEqual({
    [hash(ocean)]: ocean.toString("base64"),
    [hash(forest)]: forest.toString("base64"),
  });
  expect(await build()).toEqual(first);
});
