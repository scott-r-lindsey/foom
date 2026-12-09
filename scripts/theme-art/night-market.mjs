import { decimal } from "./draw.mjs";

const patterns = [
  "M-26,5 A26,26 0 0,1 26,5",
  "M-29,8 Q-14,-19 0,0 T29,-8",
  "M-28,10 L-11,-11 6,10 23,-11",
  "M-22,0 A22,15 0 1,0 22,0 A22,15 0 1,0 -22,0Z",
  "M-27,8 H6 Q26,8 26,-11",
  "M-28,-6 Q-14,19 0,0 T28,6",
];

function tube(path, color) {
  return `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="${path}" stroke="${color}" stroke-width="11" opacity=".92" filter="url(#neon)"/>
    <path d="${path}" stroke="${color}" stroke-width="4.6"/>
    <path d="${path}" stroke="#e8f6ff" stroke-width="1.4"/>
  </g>`;
}

function clip(x, y) {
  return `<path d="M${x},${y - 3}v6" stroke="#53618c" stroke-width="2.4"/>
    <circle cx="${x}" cy="${y - 4}" r="1.2" fill="#9a9aba"/>`;
}

export function nightMarket(w, h, kind, colors, random, variant) {
  let drawing =
    '<defs><filter id="neon" x="-50%" y="-100%" width="200%" height="300%"><feGaussianBlur stdDeviation="5"/></filter></defs>';
  if (kind === "header") {
    // Run the tube just above the opaque controls when the header gets narrow.
    const right = w - 56;
    const left = right - 80;
    const y = 2 + Math.round(random());
    return (
      drawing +
      tube(`M${left},${y + 3}q6,0 9,-3 H${right}`, colors.highlight) +
      clip(left + 15, y) +
      clip(right - 9, y)
    );
  }

  const vertical = kind === "sidebar";
  const count = vertical ? 5 : 4 + Math.floor(random() * 3);
  for (let i = 0; i < count; i++) {
    const x = vertical ? w * (0.5 + (i % 2 ? 0.12 : -0.12)) : w * (0.22 + (i % 3) * 0.28);
    const y = vertical ? h * (0.16 + i * 0.17) : h * (0.33 + Math.floor(i / 3) * 0.42);
    const tilt = (random() - 0.5) * 30;
    const scale = (vertical ? 0.9 : 1.1) + random() * 0.36;
    const color = (i + variant) % 2 ? colors.accent : colors.highlight;
    const path = patterns[(i + variant) % patterns.length];
    // A short bracket crosses each glass path at its midpoint.
    const clipY = [-21, 0, 3, -15, 8, 0][(i + variant) % patterns.length];
    drawing += `<g transform="translate(${decimal(x)} ${decimal(y)}) rotate(${decimal(tilt)}) scale(${decimal(scale)})">
      ${tube(path, color)}${clip(0, clipY)}
    </g>`;
  }
  return drawing;
}
