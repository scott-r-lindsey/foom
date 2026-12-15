// The long diagonal crosses the center crop of the square menu thumbnail.
export function clearMargin(w, h, _kind, colors, random, variant) {
  const x = w * (0.56 + variant * 0.09 + random() * 0.025);
  const y = h - (w - x) * 0.78;
  const crease = h - (h - y) * 0.37;
  return `<g fill="${colors.highlight}"><path opacity=".36" d="M${x} ${h}H${w}V${y}Z"/><path d="M${x} ${h}L${x + 8} ${crease}L${w} ${y}Z"/></g>`;
}
