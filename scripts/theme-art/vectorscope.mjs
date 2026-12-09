import { decimal } from "./draw.mjs";

function graticule(w, h, columns, rows) {
  let grid = "";
  for (let i = 0; i <= columns; i++) grid += `M${decimal((i * w) / columns)},0v${h}`;
  for (let i = 0; i <= rows; i++) grid += `M0,${decimal((i * h) / rows)}h${w}`;
  return grid;
}

function phosphor(path) {
  return `<defs><filter id="phosphor" x="-25%" y="-25%" width="150%" height="150%"><feGaussianBlur stdDeviation="2.2"/></filter></defs>
    <g fill="none" stroke-linejoin="round">
      <path d="${path}" stroke="#40f58c" stroke-width="7" opacity=".76" filter="url(#phosphor)"/>
      <path d="${path}" stroke="#7dffb0" stroke-width="2.2" opacity=".85"/>
      <path d="${path}" stroke="#dcffe9" stroke-width="1"/>
    </g>`;
}

export function vectorscope(w, h, kind, colors, random, variant) {
  if (kind === "header") {
    return `<path d="${graticule(w, h, Math.round(w / 10), 3)}" stroke="${colors.muted}" stroke-opacity=".44" stroke-width=".8"/>`;
  }
  if (kind === "sidebar") {
    const phase = random() * Math.PI;
    let sweep = "";
    for (let y = 0; y <= h; y += 1) {
      const t = y / h;
      const signal = Math.exp(-(((t - 0.59) * 8) ** 2)) * Math.sin(t * 65 + phase);
      sweep += `${y ? "L" : "M"}${decimal(w * (0.5 + signal * 0.37))},${y}`;
    }
    return `<path d="M${w / 2},0v${h}" stroke="${colors.muted}" stroke-dasharray="2 5"/>${phosphor(sweep)}`;
  }

  const margin = 10;
  const gridWidth = w - 2 * margin;
  const gridHeight = h - 2 * margin;
  let ticks = "";
  for (let i = 0; i <= 50; i++)
    ticks += `M${decimal((i * gridWidth) / 50)},${gridHeight / 2 - 3}v6`;
  for (let i = 0; i <= 40; i++)
    ticks += `M${gridWidth / 2 - 3},${decimal((i * gridHeight) / 40)}h6`;
  const a = 2 + (variant % 3);
  const b = a + 1;
  const phase = 0.2 + Math.floor(variant / 3) * 0.65 + random() * 0.2;
  let trace = "";
  for (let i = 0; i <= 600; i++) {
    const t = (i / 600) * Math.PI * 2;
    const x = w * (0.5 + Math.sin(a * t + phase) * 0.36);
    const y = h * (0.5 + Math.sin(b * t) * 0.35);
    trace += `${i ? "L" : "M"}${decimal(x)},${decimal(y)}`;
  }
  return `<g transform="translate(${margin} ${margin})" stroke="${colors.muted}">
    <path d="${graticule(gridWidth, gridHeight, 10, 8)}" stroke-opacity=".37"/>
    <path d="${ticks}" stroke-opacity=".64"/>
  </g>${phosphor(trace)}`;
}
