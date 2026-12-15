import { decimal } from "./draw.mjs";

export function lido(w, h, kind, colors, random, variant) {
  const header = kind === "header";
  const slant = h * (0.48 + random() * 0.28);
  const period = w / (kind === "sidebar" ? 5 : 8 + variant);
  let art = "";
  if (!header) {
    for (let x = -slant; x < w; x += period)
      art += `<path fill="${colors.highlight}" opacity=".32" d="M${x} 0h${period * 0.45}l${slant} ${h}h${-period * 0.45}Z"/>`;
  }
  for (let j = 0; j < (header ? 1 : 5); j++) {
    const phase = random() * Math.PI;
    const points = [];
    for (let k = 0; k <= 160; k++) {
      const x = header ? w * (0.45 + (0.55 * k) / 160) : (w * k) / 160;
      const wave = Math.sin(x * 0.089 + phase) + 0.51 * Math.sin(x * 0.16 + j);
      const y = header ? h * 0.5 + wave * 3 : h * (0.39 + j * 0.127 + 0.025 * wave);
      points.push(`${decimal(x)},${decimal(y)}`);
    }
    art += `<polyline points="${points.join(" ")}" fill="none" stroke="${colors.highlight}" stroke-width="2" opacity="${0.56 + j * 0.1}"/>`;
  }
  return art;
}
