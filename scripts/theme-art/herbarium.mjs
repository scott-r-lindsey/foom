import { decimal } from "./draw.mjs";

export function herbarium(w, h, kind, colors, random, variant) {
  const header = kind === "header";
  const stems = header
    ? [[0.5, -0.85]]
    : [
        [0.08, -0.93],
        [0.58 + variant * 0.08, -0.92],
        [0.87, -0.44],
      ];
  let fronds = "";
  for (const [reach, rise] of stems) {
    const dx = -w * reach,
      dy = h * rise;
    const bend = h * (header ? 0.05 : 0.06 + random() * 0.09);
    const point = (t) => [w * 0.96 + dx * t, h * 1.02 + dy * t - bend * Math.sin(t * Math.PI)];
    const samples = header ? 6 : 14;
    const stem = Array.from({ length: 33 }, (_, i) =>
      point(i / 32)
        .map(decimal)
        .join(" "),
    ).join(" ");
    fronds += `<polyline points="${stem}" fill="none" stroke="${colors.highlight}" stroke-width="${header ? 1 : 1.4}"/>`;
    for (let i = 1; i <= samples; i++) {
      const t = i / (samples + 1);
      const [x, y] = point(t);
      const tangent = Math.atan2(dy - bend * Math.PI * Math.cos(t * Math.PI), dx);
      for (const side of [-1, 1]) {
        const angle = ((tangent + side * (0.82 + random() * 0.3)) * 180) / Math.PI;
        const length =
          (header ? 15 : Math.min(w, h) * 0.19) * Math.sqrt(1 - t) * (0.7 + 0.3 * random());
        fronds += `<path transform="translate(${x} ${y}) rotate(${angle}) scale(${length})" opacity="${0.48 + random() * 0.52}" d="M0 0Q.3 -.25 1 0Q.42 .21 0 0Z"/>`;
      }
    }
  }
  return `<g fill="${colors.highlight}">${fronds}</g>`;
}
