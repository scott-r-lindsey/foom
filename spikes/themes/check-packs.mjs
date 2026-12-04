// Bundle the production validators in memory so extensionless TypeScript imports
// and JSON load the same way as in Foom, without starting the app.
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import sharp from "sharp";
import { themes as plan } from "./palettes.mjs";

const {
  outputFiles: [bundle],
} = buildSync({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    contents: `
      export { validThemeFolder } from "./src/shared/theme-validation";
      export { parseThemeFile } from "./src/shared/theme-files";
      export { validateInterfaceColors } from "./src/shared/interface-themes";
      export { contrast, colorDistance } from "./src/shared/theme-colors";
      export { ansiNames } from "./src/shared/terminal-themes";
      export { themeBitmapSlots } from "./src/shared/theme-bitmaps";
      export { IMAGE_BYTES } from "./src/shared/image-paste";
      export { decodeThemeBitmap } from "./src/main/image-decode";
      export * from "./src/main/theme-directory";
    `,
  },
  platform: "node",
  target: "node24",
  format: "cjs",
  bundle: true,
  packages: "external",
  write: false,
});
const validation = { exports: {} };
new Function("require", "module", bundle.text)(createRequire(import.meta.url), validation);
const {
  validThemeFolder,
  parseThemeFile,
  validateInterfaceColors,
  contrast,
  colorDistance,
  themeBitmapSlots,
  ansiNames,
  IMAGE_BYTES,
  decodeThemeBitmap,
  inspectThemeFolder,
  readThemeCatalog,
  readThemeFile,
  readThemeManifest,
  themeDirectoryIdentity,
} = validation.exports;

const root = fileURLToPath(new URL("./packs/", import.meta.url));
const expected = new Set(plan.map(({ id }) => id));
const counts = { theme: 0, "terminal-theme": 0, bitmap: 0 };
let minimumTitle = { ratio: Infinity, label: "" };
let failed = false;

function check(condition, message) {
  if (!condition) throw new Error(message);
}
function report(label, error) {
  failed = true;
  console.error(`${label}: ${error.message}`);
}

const rgb = (hex) => [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
const hex = (channels) =>
  `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;

async function titleContrast(png, opacity, colors) {
  const pixels = await sharp(png).toColourspace("srgb").ensureAlpha().raw().toBuffer();
  const surface = rgb(colors.surface);
  const highlight = rgb(colors.highlight ?? colors.accent);
  const focus = surface.map((channel, i) => channel * 0.9 + highlight[i] * 0.1);
  let worst = Infinity;
  // Independently bound each channel after compositing all pixels. These bounds also
  // cover filtered or resized art and the unfocused/focused background transition.
  for (const background of [surface, focus]) {
    const low = background.map(Math.floor);
    const high = background.map(Math.ceil);
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const alpha = (opacity * pixels[offset + 3]) / 255;
      for (let i = 0; i < 3; i++) {
        const paint = pixels[offset + i] * alpha + background[i] * (1 - alpha);
        low[i] = Math.min(low[i], Math.floor(paint));
        high[i] = Math.max(high[i], Math.ceil(paint));
      }
    }
    for (const ink of [colors.ink, colors.muted]) {
      const lowLighter = contrast(hex(low), "#000000");
      const highLighter = contrast(hex(high), "#000000");
      const inkLighter = contrast(ink, "#000000");
      const ratio =
        inkLighter < lowLighter
          ? contrast(hex(low), ink)
          : inkLighter > highLighter
            ? contrast(hex(high), ink)
            : 1;
      worst = Math.min(worst, ratio);
    }
  }
  return worst;
}

async function checkFolder(catalog, folder, kind) {
  const directory = await themeDirectoryIdentity(join(catalog.path, folder), catalog);
  const entries = await inspectThemeFolder(directory);
  const bytes = await readThemeManifest(directory, entries, 65536, false);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = parseThemeFile(text, kind);
  const referenced = new Set(["theme.json"]);
  if (parsed.kind === "theme") {
    for (const { path, reason } of parsed.warnings ?? []) {
      report(folder, new Error(`${path}: ${reason}`));
    }
    const { colors, areas } = parsed.theme;
    check(parsed.theme.version === 2, "interface pack must use version 2");
    validateInterfaceColors(colors);
    for (const { gradient, scrollbar, ...areaColors } of Object.values(areas ?? {})) {
      validateInterfaceColors({ ...colors, ...areaColors });
    }
    const header = areas?.["tile-headers"] ?? areas?.tiles;
    for (const slot of themeBitmapSlots) {
      const overrides =
        slot === "empty"
          ? [areas?.board, areas?.tiles, areas?.["tile-headers"]]
          : [slot === "tile-header" ? header : areas?.sidebar];
      const palettes = [colors, ...overrides.map((area) => ({ ...colors, ...area }))];
      const statusColors = palettes.flatMap((palette) => [
        palette.attention,
        palette["attention-ink"],
        palette.failed,
        palette["failed-ink"],
      ]);
      const pieces = parsed.images?.[slot];
      check(pieces?.length > 0, `missing artwork for $.images.${slot}`);
      for (const { file, opacity } of pieces) {
        const label = `${folder}/${file}`;
        referenced.add(file);
        const bitmap = await decodeThemeBitmap(
          await readThemeFile(directory, file, IMAGE_BYTES, false),
        );
        // Apply the same sampled-color warning as the runtime bitmap loader.
        check(
          !bitmap.colors.some((color) =>
            statusColors.some((status) => colorDistance(color, status) < 40),
          ),
          `${label}: $.images.${slot}: image-status-color (${bitmap.colors.join(", ")})`,
        );
        if (slot === "tile-header") {
          const ratio = await titleContrast(bitmap.png, opacity, { ...colors, ...header });
          if (ratio < minimumTitle.ratio) minimumTitle = { ratio, label };
          check(ratio >= 4.5, `${label}: title contrast ${ratio.toFixed(2)}:1`);
        }
        counts.bitmap++;
      }
    }
  } else {
    const { background, foreground, cursor } = parsed.theme;
    check(contrast(foreground, background) >= 4.5, "terminal foreground contrast below 4.5:1");
    check(contrast(cursor, background) >= 3, "terminal cursor contrast below 3:1");
    for (const slot of [...ansiNames.slice(1, 7), ...ansiNames.slice(9, 15)]) {
      check(contrast(parsed.theme[slot], background) >= 4.5, `ANSI ${slot} contrast below 4.5:1`);
    }
  }
  for (const { name } of entries) check(referenced.has(name), `unexpected entry ${name}`);
  counts[kind]++;
}

for (const [directory, kind] of [
  ["themes", "theme"],
  ["terminal-themes", "terminal-theme"],
]) {
  try {
    const { identity, entries } = await readThemeCatalog(join(root, directory));
    const seen = new Set();
    for (const { dirent, name } of entries) {
      try {
        check(dirent.isDirectory() && validThemeFolder(name), `invalid theme folder ${name}`);
        check(expected.has(name), `unexpected theme folder ${name}`);
        seen.add(name);
        await checkFolder(identity, name, kind);
      } catch (error) {
        report(`${directory}/${name}`, error);
      }
    }
    for (const name of expected)
      if (!seen.has(name)) report(directory, new Error(`missing ${name}`));
  } catch (error) {
    report(directory, error);
  }
}

if (failed) process.exitCode = 1;
else {
  console.log(
    `Validated ${counts.theme} interface themes, ${counts["terminal-theme"]} terminal palettes, and ${counts.bitmap} bitmaps with zero errors or warnings.`,
  );
  console.log(`Minimum title contrast ${minimumTitle.ratio.toFixed(2)}:1 (${minimumTitle.label}).`);
}
