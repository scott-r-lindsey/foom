// Keep the first mobile inside the center square. Its 11-unit rods project to
// one CSS pixel at 24px, even when the landscape thumbnail is cropped.
export function counterpoise(w, h, kind, colors, random, variant) {
  const ink = colors.highlight;
  if (kind === "header")
    return `<path d="M${w * 0.45} 4L${w * 0.88} 12V${h}" stroke="${ink}" stroke-width="2" fill="none"/>`;
  const scale = Math.min(w, h) / 216;
  const flip = variant === 1 ? -1 : 1;
  const reach = variant === 0 ? 0.84 : 1.25 + random() * 0.15;
  const width = kind === "empty" && variant === 0 ? 11 : 4;
  const tilt = random() * 6 - 3;
  return `<g transform="translate(${w / 2} 0) scale(${flip * scale * reach} ${scale}) rotate(${tilt} 0 100)" fill="${ink}">
 <path d="M0 -8V34 M-54 42L68 24V66 M-54 42V92 M-86 86L22 106V153 M-86 86V126" stroke="${ink}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
 <ellipse cx="68" cy="78" rx="32" ry="20" transform="rotate(-21 68 78)"/>
 <ellipse cx="-86" cy="139" rx="17" ry="33" opacity=".62" transform="rotate(18 -86 139)"/>
 <path d="M22 141L-33 191L51 209Z" opacity=".85"/></g>`;
}
