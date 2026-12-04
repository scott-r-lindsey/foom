// Re-checks every proposed palette with Foom's own color math (src/shared/theme-colors.ts)
// and the built-in brand gate from src/shared/interface-themes.ts, reimplemented here
// because that module's extensionless imports do not load under plain Node.
//
//   node spikes/themes/check-palettes.mjs            # Markdown report
//   node spikes/themes/check-palettes.mjs --summary  # one line per theme
//
// Exit status is 1 if any built-in rule fails. Spike tooling only; not shipped.
import {
  colorDistance,
  contrast,
  hueSaturation,
  interpolatedContrast,
} from "../../src/shared/theme-colors.ts";
import { themes } from "./palettes.mjs";

const inks = ["ink", "muted", "accent", "highlight", "attention-ink", "done-ink", "failed-ink"];
const gradientAreas = new Set(["sidebar", "board", "titlebar", "dialog-headers"]);
const fmt = (n) => n.toFixed(2);

// Machado, Oliveira & Fernandes (2009), severity 1.0, applied to linear sRGB.
const cvd = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritan: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};
const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
function simulate(hex, matrix) {
  const lin = [1, 3, 5].map((i) => toLinear(Number.parseInt(hex.slice(i, i + 2), 16) / 255));
  return `#${matrix
    .map((row) => row.reduce((sum, k, i) => sum + k * lin[i], 0))
    .map((v) => Math.round(Math.min(1, Math.max(0, toGamma(Math.min(1, Math.max(0, v))))) * 255))
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;
}

function gate(c) {
  const errors = [];
  if (c.hole.toLowerCase() !== "#06050b") errors.push("hole");
  for (const key of ["attention", "attention-ink", "failed", "failed-ink", "accent", "accent-deep"]) {
    const { hue, saturation } = hueSaturation(c[key]);
    const [min, max] = key.startsWith("attention")
      ? [25, 50]
      : key.startsWith("failed")
        ? [315, 345]
        : [245, 280];
    if (hue < min || hue > max || saturation < 0.45)
      errors.push(`${key} hue ${hue.toFixed(0)}° sat ${(saturation * 100).toFixed(0)}%`);
  }
  for (const [key, color] of Object.entries(c)) {
    if (key.startsWith("attention") || key.startsWith("failed")) continue;
    const { hue, saturation } = hueSaturation(color);
    if (saturation > 0.2 && ((hue >= 20 && hue <= 55) || (hue >= 310 && hue <= 350)))
      errors.push(`${key} in reserved band (hue ${hue.toFixed(0)}°, sat ${(saturation * 100).toFixed(0)}%)`);
  }
  for (const [a, b] of [
    ["attention", "failed"],
    ["attention", "accent"],
    ["failed", "accent"],
    ["attention-ink", "failed-ink"],
    ["attention-ink", "accent"],
    ["failed-ink", "accent"],
  ])
    if (colorDistance(c[a], c[b]) < 40) errors.push(`ΔE ${a}/${b} ${fmt(colorDistance(c[a], c[b]))}`);
  for (const s of ["attention", "failed", "done"])
    if (colorDistance(c.highlight, c[s]) < 40)
      errors.push(`ΔE highlight/${s} ${fmt(colorDistance(c.highlight, c[s]))}`);
  for (const bg of ["bg", "surface"])
    for (const ink of inks)
      if (contrast(c[ink], c[bg]) < 4.5) errors.push(`${ink} on ${bg} ${fmt(contrast(c[ink], c[bg]))}`);
  for (const [f, b] of [
    ["badge-ink", "badge-fill"],
    ["badge-label-ink", "badge-label-fill"],
    ["space-ink", "hole"],
  ])
    if (contrast(c[f], c[b]) < 4.5) errors.push(`${f} on ${b} ${fmt(contrast(c[f], c[b]))}`);
  return errors;
}

function areaErrors(theme) {
  const errors = [];
  for (const [area, spec] of Object.entries(theme.areas ?? {})) {
    const eff = { ...theme.colors, ...spec };
    for (const bg of ["bg", "surface"])
      for (const ink of inks)
        if (contrast(eff[ink], eff[bg]) < 4.5)
          errors.push(`${area}: ${ink} on ${bg} ${fmt(contrast(eff[ink], eff[bg]))}`);
    if (spec.gradient) {
      if (!gradientAreas.has(area)) errors.push(`${area}: gradient-not-allowed (gap G2)`);
      const stops = spec.gradient.stops;
      for (const ink of inks) {
        let worst = Infinity;
        for (let i = 0; i + 1 < stops.length; i += 1)
          for (let s = 0; s <= 255; s += 1)
            worst = Math.min(worst, interpolatedContrast(stops[i][0], stops[i + 1][0], eff[ink], s / 255));
        if (worst < 4.5) errors.push(`${area}: gradient ${ink} min ${fmt(worst)}`);
      }
    }
  }
  return errors;
}

function report(theme) {
  const c = theme.colors;
  const t = theme.terminal;
  const dark = contrast(c.bg, "#ffffff") > contrast(c.bg, "#000000");
  const errors = [...gate(c), ...areaErrors(theme)];
  if (dark !== (theme.base === "dark")) errors.push("base disagrees with bg lightness");
  const lines = [`### ${theme.name} (${theme.base})`, ""];
  lines.push("| Ink | on bg | on surface |", "| --- | ---: | ---: |");
  for (const ink of inks)
    lines.push(`| \`${ink}\` ${c[ink]} | ${fmt(contrast(c[ink], c.bg))} | ${fmt(contrast(c[ink], c.surface))} |`);
  lines.push("");
  const de = (a, b) => fmt(colorDistance(c[a], c[b]));
  lines.push(
    `ΔE76: attention↔failed ${de("attention", "failed")}, attention↔accent ${de("attention", "accent")}, ` +
      `failed↔accent ${de("failed", "accent")}, attention↔ink ${de("attention", "ink")}, ` +
      `highlight↔done ${de("highlight", "done")}.`,
  );
  const sim = Object.entries(cvd)
    .map(([k, m]) => `${k} ${fmt(colorDistance(simulate(c.attention, m), simulate(c.failed, m)))}`)
    .join(", ");
  lines.push(`Attention↔failed under simulated CVD (ΔE76): ${sim}.`);
  const chroma = [1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14];
  const worst = chroma
    .map((i) => [i, contrast(t.ansi[i], t.background)])
    .sort((a, b) => a[1] - b[1])[0];
  lines.push(
    `Terminal: foreground ${fmt(contrast(t.foreground, t.background))}:1, cursor ${fmt(contrast(t.cursor, t.background))}:1, ` +
      `weakest chromatic ANSI ${worst[0]} at ${fmt(worst[1])}:1, selection (bright black) ${fmt(contrast(t.foreground, t.ansi[8]))}:1 under foreground.`,
  );
  lines.push("", errors.length ? `**Fails:** ${errors.join("; ")}` : "Built-in gate: **pass**.", "");
  return { text: lines.join("\n"), errors, worst };
}

let failed = false;
for (const theme of themes) {
  const r = report(theme);
  failed ||= r.errors.length > 0;
  if (process.argv.includes("--summary"))
    console.log(`${theme.name.padEnd(14)} ${r.errors.length ? `FAIL ${r.errors.join("; ")}` : "pass"} (ANSI min ${fmt(r.worst[1])})`);
  else console.log(r.text);
}
process.exitCode = failed ? 1 : 0;
