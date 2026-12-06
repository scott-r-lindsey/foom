import { decimal } from "./draw.mjs";

export function machinist(w, h, kind, colors, random) {
  let s = "";
  const n = kind === "header" ? 40 : 160;
  for (let i = 0; i < n; i++) {
    const y = random() * h,
      a = 0.04 + random() * 0.1,
      l = random() > 0.5 ? "#ffffff" : "#000000";
    s += `<line x1="0" x2="${w}" y1="${decimal(y)}" y2="${decimal(y)}" stroke="${l}" stroke-opacity="${a.toFixed(2)}" stroke-width="${decimal(0.4 + random())}"/>`;
  }
  if (kind === "header")
    return (
      s +
      `<line x1="0" x2="${w}" y1="0.5" y2="0.5" stroke="#ffffff" stroke-opacity=".22"/><line x1="0" x2="${w}" y1="${h - 0.5}" y2="${h - 0.5}" stroke="#000" stroke-opacity=".6"/>`
    );
  // Engraved vernier scale and an index ring.
  const cx = w * (kind === "sidebar" ? 0.83 : 0.5),
    cy = h * 0.5,
    R = Math.min(w, h) * (kind === "sidebar" ? 0.52 : 0.46);
  s += `<circle cx="${decimal(cx)}" cy="${decimal(cy)}" r="${decimal(R)}" fill="none" stroke="${colors.highlight}" stroke-opacity=".72" stroke-width="1.8"/>`;
  for (let i = 0; i < 120; i++) {
    const t = (i / 120) * Math.PI * 2,
      L = i % 10 === 0 ? 14 : i % 5 === 0 ? 9 : 5;
    s += `<line x1="${decimal(cx + Math.cos(t) * R)}" y1="${decimal(cy + Math.sin(t) * R)}" x2="${decimal(cx + Math.cos(t) * (R - L))}" y2="${decimal(cy + Math.sin(t) * (R - L))}" stroke="${colors.highlight}" stroke-opacity="${i % 10 === 0 ? 0.8 : 0.5}"/>`;
  }
  return s;
}
