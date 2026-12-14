// Side-on birds have a beak, head, long swept primary feathers and a forked
// tail. No paired strokes or isolated wing tips beside the header controls.
export function nightjar(w, h, kind, colors, random, variant) {
  const ink = colors.highlight;
  if (kind === "header")
    return `<path fill="${ink}" d="M${w * 0.43} ${h}Q${w * 0.62} 1 ${w} 6V${h}Z"/>`;
  const flock = kind === "sidebar" ? 5 : 7;
  const silhouettes = [];
  for (let i = 0; i < flock; i++) {
    const t = i / (flock - 1);
    const x = w * (0.14 + t * 0.72);
    const y = h * (0.76 - 0.51 * t + (i % 2 ? -0.105 : 0.105) + (random() - 0.5) * 0.065);
    const size = Math.min(w, h) * (i === 3 ? 0.0026 : 0.0013 + random() * 0.0005);
    const angle = -18 + random() * 24;
    const wing = variant === 1 ? 1 : -1;
    silhouettes.push(`<g transform="translate(${x} ${y}) rotate(${angle}) scale(${size} ${size * wing})" opacity="${i === 3 ? 1 : 0.54 + 0.38 * random()}">
 <path d="M-43 6L-14 4Q-2 7 12 5Q22 11 28 4L38 2L27 0Q23 -6 11 -5L-14 -2L-40 -10L-33 -1Z"/>
 <path d="M-8 2Q-16 18 -39 39Q-6 30 9 6L15 0Z"/>
 <path opacity=".7" d="M-6 -1Q-15 -19 -28 -26Q-2 -22 12 0Z"/></g>`);
  }
  return `<g fill="${ink}">${silhouettes.join("")}</g>`;
}
