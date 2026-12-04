import { decimal } from "./draw.mjs";

export function risograph(w, h, kind, colors, random) {
  let s = "";
  const inks =
    kind === "sidebar" ? [colors.highlight] : [colors.highlight, colors["highlight-deep"]];
  const step = kind === "header" ? 5 : 8;
  inks.forEach((ink, k) => {
    const cx = w * (kind === "sidebar" ? 0.5 : 0.42 + k * 0.15) + (random() - 0.5) * 16,
      cy = h * (0.45 + k * 0.1),
      R = Math.min(w, h) * (kind === "sidebar" ? 0.4 : 0.52);
    for (let x = 0; x < w; x += step)
      for (let y = 0; y < h; y += step) {
        const d = Math.hypot(x - cx, y - cy) / R;
        const tone =
          kind === "header"
            ? 0.5 - Math.abs(y / h - 0.5)
            : Math.max(0, 1 - d) ** 0.75 * (0.7 + 0.3 * ((x / w + k) % 1));
        if (tone > 0.03)
          s += `<circle cx="${x + k * 2}" cy="${y + k * 1.5}" r="${decimal(tone * step * 0.55)}" fill="${ink}" fill-opacity=".55" style="mix-blend-mode:multiply"/>`;
      }
  });
  return s;
}
