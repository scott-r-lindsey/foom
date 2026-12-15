// A whole chevron cycle across and four weave cycles down for a seamless repeat.
export function twill(w, h, kind, colors, random, variant) {
  const pitch = w / 16;
  const phase = kind === "sidebar" ? 1 : variant * 2;
  let warp = "",
    weft = "";
  for (let y = 0; y < h; y += pitch) {
    for (let x = 0; x < w; x += pitch) {
      const vertical = (y / pitch + Math.abs(x / pitch - 8) + phase) % 4 < 2;
      if (vertical) warp += `M${x + 2} ${y + 0.5}v3`;
      else weft += `M${x + 0.5} ${y + 2}h3`;
    }
  }
  return `<g stroke="${colors.highlight}" stroke-width="2"><path d="${warp}" opacity=".72"/><path d="${weft}" opacity="${0.3 + 0.08 * random()}"/></g>`;
}
