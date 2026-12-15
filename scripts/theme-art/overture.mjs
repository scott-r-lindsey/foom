export function overture(w, h, kind, colors, random, variant) {
  const header = kind === "header";
  const n = header ? 6 : 10 + variant * 2;
  const pitch = (header ? w * 0.55 : w) / n;
  const depth = header ? h * 0.7 : h * (0.38 + 0.16 * random());
  let folds = "";
  for (let i = 0; i < n; i++) {
    const x = w - (n - i) * pitch;
    const hem = (u) => depth * (0.22 + 0.78 * Math.sin((Math.PI * (i + u)) / n));
    const y = hem(0),
      end = hem(1);
    folds += `<path opacity=".35" d="M${x} 0h${pitch}V${end}Q${x + pitch / 2} ${hem(0.5) + 6} ${x} ${y}Z"/>
 <path opacity=".8" d="M${x} 0h${pitch * 0.4}L${x + pitch * 0.61} ${hem(0.61)}Q${x + pitch * 0.18} ${y + 4} ${x} ${y}Z"/>`;
  }
  // Mirrored gathered fabric and a curved tieback at each side.
  let curtain = "";
  if (!header) {
    const gather = h * (0.58 + random() * 0.14);
    for (let k = 0; k < 6; k++) {
      const a = w * (0.39 - 0.056 * k);
      const b = w * (0.11 - 0.016 * k);
      curtain += `<path opacity="${0.28 + k * 0.085}" d="M0 0H${a}Q${a * 0.84} ${gather * 0.6} ${b} ${gather}L${a * 0.51} ${h}H0Z"/>`;
    }
    curtain += `<path d="M0 ${gather - 4}q${w * 0.08} 5 ${w * 0.115} 0v4q${-w * 0.045} 6 ${-w * 0.115} 0Z"/>`;
  }
  return `<g fill="${colors.highlight}">${folds}${curtain}<g transform="translate(${w} 0) scale(-1 1)">${curtain}</g></g>`;
}
