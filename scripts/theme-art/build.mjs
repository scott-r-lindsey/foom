import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { withoutBuildInputTracking } from "../build-inputs.mjs";
import { encodePng, toDitheredBytes } from "../icon/png.mjs";
import { seededRandom } from "./draw.mjs";
import { machinist } from "./machinist.mjs";
import { risograph } from "./risograph.mjs";
import { sumi } from "./sumi.mjs";
import { greenbar } from "./greenbar.mjs";
import { contour } from "./contour.mjs";
import { vectorscope } from "./vectorscope.mjs";
import { bathysphere } from "./bathysphere.mjs";
import { nightMarket } from "./night-market.mjs";
import { clearMargin } from "./clear-margin.mjs";
import { overture } from "./overture.mjs";
import { herbarium } from "./herbarium.mjs";
import { twill } from "./twill.mjs";
import { lido } from "./lido.mjs";
import { plinth } from "./plinth.mjs";
import { counterpoise } from "./counterpoise.mjs";
import { nightjar } from "./nightjar.mjs";

const artists = {
  machinist,
  risograph,
  sumi,
  greenbar,
  contour,
  vectorscope,
  bathysphere,
  "night-market": nightMarket,
  "clear-margin": clearMargin,
  overture,
  herbarium,
  twill,
  lido,
  plinth,
  counterpoise,
  nightjar,
};
const seeds = {
  machinist: 1463,
  risograph: 2045,
  sumi: 1494,
  greenbar: 3031,
  contour: 4087,
  vectorscope: 5237,
  bathysphere: 6379,
  "night-market": 7541,
  "clear-margin": 8600,
  overture: 8700,
  herbarium: 8800,
  twill: 8900,
  lido: 9000,
  plinth: 9100,
  counterpoise: 9200,
  nightjar: 9300,
};
const root = fileURLToPath(new URL("../../", import.meta.url));

function dimensions(id, slot) {
  if (id === "twill") return [128, slot === "tile-header" ? 48 : 128];
  if (
    [
      "clear-margin",
      "overture",
      "herbarium",
      "lido",
      "plinth",
      "counterpoise",
      "nightjar",
    ].includes(id)
  ) {
    if (slot === "tile-header") return [352, 48];
    return slot === "sidebar" ? [192, 216] : [512, 288];
  }
  if (slot === "tile-header") return id === "night-market" ? [352, 48] : [2048, 48];
  if (id === "greenbar") return [112, 72];
  if (slot === "sidebar") return [360, 480];
  if (id === "vectorscope") return [800, 640];
  if (id === "bathysphere") return [2048, 2048];
  if (id === "night-market") return [640, 320];
  return id === "machinist" ? [512, 512] : [1200, 480];
}

export async function renderThemeArtwork(id, { theme, images }) {
  const draw = artists[id];
  if (!draw) throw new Error(`Missing built-in theme artist: ${id}`);
  const files = new Map();
  for (const [slotIndex, [slot, pieces]] of Object.entries(images).entries()) {
    const [width, height] = dimensions(id, slot);
    const w = width / 2;
    const h = height / 2;
    const region = slot === "tile-header" ? "header" : slot;
    for (const [variant, { file }] of pieces.entries()) {
      if (files.has(file)) throw new Error(`Duplicate built-in artwork file: ${file}`);
      const seed = seeds[id] + slotIndex * 11 + variant;
      const shapes = draw(w, h, region, theme.colors, seededRandom(seed), variant);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${w} ${h}">${shapes}</svg>`;
      const pixels = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
      const normalized = Float32Array.from(pixels, (channel) => channel / 255);
      files.set(file, encodePng(toDitheredBytes(normalized, width), width, height));
    }
  }
  return files;
}

export async function writeThemeArtwork(directory, packages) {
  const hash = createHash("sha256").update(JSON.stringify(sharp.versions));
  for (const file of [
    "build.mjs",
    "draw.mjs",
    ...Object.keys(artists).map((id) => `${id}.mjs`),
    "../icon/png.mjs",
  ]) {
    hash.update(await readFile(new URL(file, import.meta.url)));
  }
  hash.update(JSON.stringify([...packages]));
  const cache = join(root, ".cache", "foom-theme-art", hash.digest("hex"));
  for (const [id, theme] of packages) {
    const names = Object.values(theme.images ?? {}).flatMap((pieces) =>
      pieces.map(({ file }) => file),
    );
    const record = join(cache, `${id}.json`);
    // The cache is disposable. Keep a whole verified set in a single atomically
    // replaced record so concurrent builds and interruptions cannot mix variants.
    const cached = await withoutBuildInputTracking(async () => {
      try {
        const bytes = await readFile(record, "utf8");
        const { digest, data } = JSON.parse(bytes);
        if (
          createHash("sha256").update(JSON.stringify(data)).digest("hex") !== digest ||
          JSON.stringify(Object.keys(data)) !== JSON.stringify(names)
        )
          return undefined;
        return new Map(
          Object.entries(data).map(([name, png]) => [name, Buffer.from(png, "base64")]),
        );
      } catch {
        return undefined;
      }
    });
    const files = cached ?? (await renderThemeArtwork(id, theme));
    if (!cached) {
      const { randomUUID } = await import("node:crypto");
      const { rename, rm } = await import("node:fs/promises");
      const data = Object.fromEntries(
        [...files].map(([name, png]) => [name, png.toString("base64")]),
      );
      const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
      const pending = `${record}.${randomUUID()}.tmp`;
      await mkdir(cache, { recursive: true });
      try {
        await writeFile(pending, JSON.stringify({ digest, data }));
        await rename(pending, record);
      } finally {
        await rm(pending, { force: true });
      }
    }
    const folder = join(directory, id);
    await mkdir(folder, { recursive: true });
    for (const [name, png] of files) await writeFile(join(folder, name), png);
  }
}
