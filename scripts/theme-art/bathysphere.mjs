import { decimal } from "./draw.mjs";

// Rejection sampling gives the sparse field a minimum distance between motes.
function spacedPoints(w, h, count, random) {
  const points = [];
  for (let i = 0; i < count * 20 && points.length < count; i++) {
    const x = random() * w;
    const y = random() * h;
    if (points.every(([px, py]) => Math.hypot(x - px, y - py) >= 37)) points.push([x, y]);
  }
  return points;
}

export function bathysphere(w, h, kind, colors, random) {
  const cyan = colors.highlight;
  const teal = colors["highlight-deep"];
  if (kind === "sidebar") {
    const x = w / 2;
    const y = h - 92;
    const phase = 0.4 + random() * 0.7;
    let rings = "";
    for (let i = 1; i <= 6; i++) {
      rings += `<circle cx="${x}" cy="${y}" r="${i * 13}" fill="none" stroke="${cyan}" stroke-opacity="${decimal(0.95 - i * 0.09)}"/>`;
    }
    return `<path d="M${x - 84},${y}h168 M${x},${y - 84}v168" stroke="${teal}" stroke-dasharray="2 5"/>
      ${rings}
      <path d="M${x},${y}l${decimal(78 * Math.cos(phase))},${decimal(-78 * Math.sin(phase))}" stroke="${cyan}"/>
      <circle cx="${x}" cy="${y}" r="2.5" fill="${cyan}"/>`;
  }

  let drawing = `<defs><radialGradient id="plankton">
    <stop stop-color="${cyan}"/><stop offset=".32" stop-color="${cyan}" stop-opacity=".62"/>
    <stop offset="1" stop-color="${teal}" stop-opacity="0"/>
  </radialGradient></defs>`;
  const header = kind === "header";
  const points = header
    ? Array.from({ length: 18 }, (_, i) => [((i + random()) / 18) * w, random() * h])
    : spacedPoints(w, h, 80 + Math.floor(random() * 41), random);
  for (const [x, y] of points) {
    const radius = (header ? 2 : 6) + random() ** 2 * (header ? 5 : 22);
    drawing += `<circle cx="${decimal(x)}" cy="${decimal(y)}" r="${decimal(radius)}" fill="url(#plankton)" opacity="${decimal(0.3 + random() * 0.55)}"/>`;
  }
  if (header) return drawing;

  const chains = 2 + Math.floor(random() * 2);
  for (let chain = 0; chain < chains; chain++) {
    const length = w * (0.24 + random() * 0.32);
    const start = random() * (w - length);
    const depth = ((chain + 1) / (chains + 1)) * h + (random() - 0.5) * h * 0.14;
    const phase = random() * Math.PI * 2;
    const pitch = 0.09 + random() * 0.18;
    const bend = h * (0.033 + random() * 0.045);
    let spine = "";
    let beads = "";
    for (let step = 0; step <= 46; step++) {
      const t = step / 46;
      const x = decimal(start + t * length);
      const y = decimal(depth + t * h * pitch + Math.sin(t * 10 + phase) * bend);
      const radius = decimal(2 + Math.sin(t * Math.PI) * (4 + random() * 4));
      spine += `${step ? "L" : "M"}${x},${y}`;
      beads += `<circle cx="${x}" cy="${y}" r="${radius}" fill="url(#plankton)"/>`;
    }
    drawing += `<path d="${spine}" fill="none" stroke="${teal}" stroke-width="2" opacity=".62"/>${beads}`;
  }
  return drawing;
}
