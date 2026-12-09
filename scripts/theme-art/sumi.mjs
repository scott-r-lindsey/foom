import { decimal, fractalNoise } from "./draw.mjs";

export function sumi(w, h, kind, _colors, random) {
  const ink = "#555853";
  const noise = fractalNoise(random);
  const layers = kind === "empty" ? 4 : 1;
  const isHeader = kind === "header";
  let drawing = "";
  for (let layer = 0; layer < layers; layer++) {
    const baseline = h * (0.58 + 0.115 * layer);
    const height = h * (0.82 - 0.09 * layer);
    const offset = random() * 30;
    const frequency = isHeader ? 0.009 : 0.006 + layer * 0.002;
    const ridge = (x) =>
      `L${x},${decimal(baseline - height * (noise(offset + x * frequency, 1 + layer) - 0.4))}`;
    let silhouette = `M0,${h}`;
    for (let x = 0; x < w; x += 2) silhouette += ridge(x);
    silhouette += `${ridge(w)}L${w},${h}Z`;
    const opacity = isHeader ? 0.32 : 0.35 + layer * 0.16;
    drawing += `<defs><linearGradient id="wash-${layer}" x1="0" x2="0" y1="0" y2="1">
<stop stop-color="${ink}" stop-opacity="${opacity}"/>
<stop offset="1" stop-color="${ink}" stop-opacity=".05"/>
</linearGradient></defs><path d="${silhouette}" fill="url(#wash-${layer})"/>`;
  }
  return drawing;
}
