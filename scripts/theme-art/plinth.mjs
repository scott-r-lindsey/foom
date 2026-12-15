export function plinth(w, h, kind, colors, random, variant) {
  const header = kind === "header";
  const count = header ? 5 : kind === "sidebar" ? 6 : 8 + variant;
  const span = w * (header ? 0.5 : 0.92);
  const step = span / (count + 1);
  const rise = (h * (0.57 + random() * 0.13)) / count;
  const bevel = header ? 0 : step * 0.33;
  let blocks = "";
  for (let i = count - 1; i >= 0; i--) {
    const x = w - span + i * step,
      y = h - rise * (i + 1);
    blocks += `<path opacity=".34" d="M${x} ${y}l${step} ${bevel}V${h}H${x}Z"/>
 <path opacity=".6" d="M${x + step} ${y + bevel}l${step} ${-bevel * 2}V${h}H${x + step}Z"/>
 <path d="M${x} ${y}l${step} ${bevel}l${step} ${-bevel * 2}l${-step} ${-bevel}Z"/>`;
  }
  return `<g fill="${colors.highlight}">${blocks}</g>`;
}
