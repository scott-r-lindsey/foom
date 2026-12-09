import { decimal, fractalNoise } from "./draw.mjs";

const corners = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

function cellContours(column, row, cell, elevations, level) {
  const crossings = [];
  for (let edge = 0; edge < corners.length; edge++) {
    const next = (edge + 1) % corners.length;
    const a = elevations[edge];
    const b = elevations[next];
    const aBelow = a < level;
    const bBelow = b < level;
    if (aBelow === bBelow) continue;
    const t = (level - a) / (b - a);
    const [x1, y1] = corners[edge];
    const [x2, y2] = corners[next];
    crossings.push(
      `${decimal((column + x1 + (x2 - x1) * t) * cell)},${decimal((row + y1 + (y2 - y1) * t) * cell)}`,
    );
  }
  if (crossings.length === 4) {
    // In a saddle cell, connect crossings around the corners opposite the center.
    const center = elevations.reduce((sum, value) => sum + value, 0) / corners.length;
    const centerBelow = center < level;
    const firstBelow = elevations[0] < level;
    if (centerBelow !== firstBelow) crossings.push(crossings.shift());
  }
  let segments = "";
  for (let i = 0; i < crossings.length; i += 2) {
    segments += `M${crossings[i]}L${crossings[i + 1]}`;
  }
  return segments;
}

export function contour(w, h, kind, colors, random) {
  const terrain = fractalNoise(random);
  const cell = kind === "header" ? 3 : 4;
  const scale = kind === "header" ? 0.052 : 0.015;
  const cols = Math.ceil(w / cell) + 1;
  const rows = Math.ceil(h / cell) + 1;
  const heights = Array.from({ length: rows }, (_, j) =>
    Array.from({ length: cols }, (_, i) => terrain(i * cell * scale, j * cell * scale)),
  );
  let drawing = "";
  for (let level = 0; level < 15; level++) {
    const elevation = 0.2 + level * 0.04;
    let path = "";
    for (let j = 0; j < rows - 1; j++) {
      for (let i = 0; i < cols - 1; i++) {
        path += cellContours(
          i,
          j,
          cell,
          [heights[j][i], heights[j][i + 1], heights[j + 1][i + 1], heights[j + 1][i]],
          elevation,
        );
      }
    }
    const index = level % 5 === 0;
    // The second level traces the shoreline of the lowest basins.
    const water = level === 1;
    const ink = water ? colors.highlight : index ? "#4d5440" : "#6d7457";
    drawing += `<path d="${path}" fill="none" stroke="${ink}" stroke-linecap="round" stroke-width="${index || water ? 1.3 : 0.7}" stroke-opacity="${index || water ? 0.86 : 0.63}"/>`;
  }
  return drawing;
}
