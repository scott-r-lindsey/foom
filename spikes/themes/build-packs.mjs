// Rebuild the installable folders from the research palettes and original drawings.
import { mkdir, writeFile } from "node:fs/promises";
import sharp from "sharp";
import { drawArt } from "./draw-art.mjs";
import { themes } from "./palettes.mjs";

// Variants, placement, and the drawing dimensions before rasterization.
const cover = (opacity, count = 1, anchor = "center") => ({ fit: "cover", opacity, count, anchor });
const tile = (opacity, count = 1) => ({ fit: "tile", opacity, count });
const inset = (opacity, count, size, anchor = "center") => ({
  fit: "none",
  opacity,
  count,
  size,
  anchor,
});
const specs = {
  machinist: {
    shape: [3, 4, 1, 0.6],
    type: ["geist", 1, 450, 650],
    empty: inset(0.42, 1, 82, "bottom-right"),
    sidebar: cover(0.35, 1, "bottom"),
    header: cover(0.28, 4),
  },
  bathysphere: {
    shape: [8, 12, 1, 0.8],
    empty: cover(0.5, 4),
    sidebar: cover(0.4, 1, "bottom"),
    header: cover(0.19),
  },
  vectorscope: {
    shape: [2, 2, 1, 0],
    type: ["geist-mono", 0.95, 400, 600],
    empty: { fit: "contain", opacity: 0.42, count: 6 },
    sidebar: cover(0.35),
    header: cover(0.17),
  },
  raden: {
    shape: [6, 10, 1, 1],
    empty: { fit: "contain", opacity: 0.48, count: 4 },
    sidebar: cover(0.36),
    header: cover(0.2),
  },
  "leaded-glass": {
    shape: [4, 4, 2, 0.5],
    type: ["geist", 1, 450, 650],
    empty: cover(0.42, 6),
    sidebar: { fit: "contain", opacity: 0.46, count: 1, anchor: "bottom" },
    header: cover(0.2),
  },
  "night-market": {
    shape: [10, 14, 1, 1],
    type: ["geist", 1, 500, 700],
    empty: { fit: "contain", opacity: 0.52, count: 5 },
    sidebar: { fit: "contain", opacity: 0.49, count: 1, anchor: "bottom" },
    header: cover(0.14, 1, "right"),
  },
  risograph: {
    shape: [0, 0, 1, 0],
    type: ["geist", 1, 500, 700],
    empty: { fit: "contain", opacity: 0.5, count: 5 },
    sidebar: { fit: "contain", opacity: 0.43, count: 1, anchor: "bottom" },
    header: cover(0.2),
  },
  terrazzo: {
    shape: [10, 14, 1, 0.3],
    empty: tile(0.34, 3),
    sidebar: tile(0.29),
    header: cover(0.19),
  },
  azulejo: {
    shape: [2, 2, 1, 0],
    empty: tile(0.28, 4),
    sidebar: tile(0.25),
    header: cover(0.15),
  },
  contour: {
    shape: [4, 4, 1, 0],
    empty: cover(0.42, 6),
    sidebar: cover(0.34),
    header: cover(0.19),
  },
  greenbar: {
    shape: [0, 0, 1, 0],
    type: ["geist-mono", 0.95, 400, 600],
    empty: tile(0.6),
    sidebar: tile(0.6),
    header: cover(0.3),
  },
  sumi: {
    shape: [2, 2, 1, 0],
    type: ["system", 1, 400, 600],
    empty: cover(0.45, 4, "bottom"),
    sidebar: cover(0.4, 1, "bottom"),
    header: cover(0.12, 1, "bottom"),
  },
};

function artDimensions(id, slot) {
  if (slot === "tile-header") return [2048, 48, 2];
  if (id === "azulejo") return slot === "empty" ? [256, 256, 4] : [128, 128, 2];
  if (id === "greenbar") return slot === "empty" ? [640, 144, 1] : [108, 144, 1];
  if (id === "terrazzo") return slot === "empty" ? [576, 360, 1] : [288, 216, 1];
  if (slot === "sidebar") return [360, 480, 2];
  if (id === "machinist") return [512, 512, 2];
  return [1200, 480, 2];
}

const root = new URL("./packs/", import.meta.url);
const writeJson = (folder, data) =>
  writeFile(new URL("theme.json", folder), `${JSON.stringify(data, null, 2)}\n`);

for (const [index, { id, name, base, colors, areas, terminal }] of themes.entries()) {
  const spec = specs[id];
  const [radius, panelRadius, border, shadow] = spec.shape;
  const [family, scale, weight, strongWeight] = spec.type ?? ["geist", 1, 400, 600];
  const interfaceFolder = new URL(`themes/${id}/`, root);
  const terminalFolder = new URL(`terminal-themes/${id}/`, root);
  await mkdir(interfaceFolder, { recursive: true });
  await mkdir(terminalFolder, { recursive: true });

  const images = {};
  const slots = [
    ["empty", spec.empty],
    ["sidebar", spec.sidebar],
    ["tile-header", spec.header],
  ];
  for (const [slotIndex, [slot, { count, ...placement }]] of slots.entries()) {
    const files = [];
    const [width, height, drawingScale] = artDimensions(id, slot);
    for (let variant = 0; variant < count; variant++) {
      const file = count === 1 ? `${slot}.png` : `${slot}-${variant + 1}.png`;
      const seed = 1463 + index * 97 + slotIndex * 11 + variant;
      const svg = drawArt(id, width, height, slot, colors, seed, variant, drawingScale);
      const png = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
      await writeFile(new URL(file, interfaceFolder), png);
      files.push(file);
    }
    images[slot] = { ...placement, files };
  }

  // Tile titles paint surface, so mirror a planned solid header bg when no surface was supplied.
  const headers = areas["tile-headers"];
  const mutedHeader = {
    machinist: "#c5d0db",
    bathysphere: "#accfd5",
    raden: "#d5c3c0",
    "night-market": "#cec0ec",
    risograph: "#3b405f",
    terrazzo: "#3e3a35",
    azulejo: "#394868",
    contour: "#454a37",
  }[id];
  const activeAreas =
    headers || mutedHeader
      ? {
          ...areas,
          "tile-headers": {
            ...headers,
            ...(headers && { surface: headers.surface ?? headers.bg }),
            ...(mutedHeader && { muted: mutedHeader }),
          },
        }
      : areas;
  await writeJson(interfaceFolder, {
    version: 2,
    name,
    base,
    colors,
    ...(Object.keys(activeAreas).length && { areas: activeAreas }),
    shape: { radius, "panel-radius": panelRadius, border, shadow },
    type: { family, scale, weight, "strong-weight": strongWeight },
    images,
  });
  await writeJson(terminalFolder, {
    kind: "terminal-theme",
    name: `${name} Terminal`,
    ...terminal,
  });
}
