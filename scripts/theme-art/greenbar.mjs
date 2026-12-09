import { decimal } from "./draw.mjs";

export function greenbar(w, h, kind, colors, random) {
  const bar = "#b2d3ba";
  const perforationInk = "#9aada0";
  if (kind === "header") {
    return `<rect y="${h * 0.18}" width="${w}" height="${h * 0.7}" fill="${bar}" fill-opacity=".45"/>`;
  }

  // Three 12px print lines per bar. The tile contains one full bar and feed cycle.
  const band = h / 2;
  const feed = band / 2;
  let drawing = `<rect width="${w}" height="${band}" fill="${bar}"/>`;
  const edges = kind === "sidebar" ? [1] : [1, -1];
  for (const edge of edges) {
    const x = (edge === 1 ? 0 : w) + edge * 11;
    const perforation = x + edge * 11;
    const radius = decimal(3.5 + random() * 0.4);
    drawing += `<path d="M${perforation},0v${h}" stroke="${perforationInk}" stroke-dasharray="2 4"/>`;
    for (let y = feed / 2; y < h; y += feed) {
      drawing += `<circle cx="${x}" cy="${y}" r="${radius}" fill="${colors.bg}" stroke="${perforationInk}"/>`;
    }
  }
  return drawing;
}
