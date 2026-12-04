// Writes spikes/themes/gallery.html: a self-contained mock board for each proposed theme,
// with procedural SVG stand-ins for its bitmap slots. The art here is a sketch of what each
// generator in the proposed scripts/theme-art/ pipeline would render to PNG; it is original,
// seeded and deterministic. Run: node spikes/themes/render-gallery.mjs
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { themes } from "./palettes.mjs";

function client(themes) {
  const svgNs = "http://www.w3.org/2000/svg";
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const f1 = (n) => n.toFixed(1);
  // Smooth value noise for contours and ink ridges.
  function noise2(seed) {
    const r = rng(seed);
    const g = Array.from({ length: 64 * 64 }, r);
    const at = (x, y) => g[(((y % 64) + 64) % 64) * 64 + (((x % 64) + 64) % 64)];
    const s = (t) => t * t * (3 - 2 * t);
    return (x, y) => {
      const xi = Math.floor(x), yi = Math.floor(y), u = s(x - xi), v = s(y - yi);
      const a = at(xi, yi), b = at(xi + 1, yi), c = at(xi, yi + 1), d = at(xi + 1, yi + 1);
      return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    };
  }
  function fbm(n, x, y) {
    let sum = 0, amp = 0.5, freq = 1;
    for (let i = 0; i < 4; i++) { sum += amp * n(x * freq, y * freq); amp /= 2; freq *= 2; }
    return sum;
  }
  // Voronoi cells by half-plane clipping; fine for the few dozen sites a preview needs.
  function voronoi(sites, w, h) {
    return sites.map((p) => {
      let poly = [[0, 0], [w, 0], [w, h], [0, h]];
      for (const q of sites) {
        if (q === p) continue;
        const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2, nx = q[0] - p[0], ny = q[1] - p[1];
        const side = (pt) => (pt[0] - mx) * nx + (pt[1] - my) * ny;
        const out = [];
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i], b = poly[(i + 1) % poly.length], sa = side(a), sb = side(b);
          if (sa <= 0) out.push(a);
          if (sa * sb < 0) { const t = sa / (sa - sb); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
        }
        poly = out;
      }
      return poly;
    });
  }
  const pts = (poly) => poly.map((p) => `${f1(p[0])},${f1(p[1])}`).join(" ");

  // Each generator returns SVG markup for a w×h region. kind: empty | sidebar | header.
  const art = {
    machinist(w, h, kind, c, r) {
      let s = "";
      const n = kind === "header" ? 40 : 160;
      for (let i = 0; i < n; i++) {
        const y = r() * h, a = 0.04 + r() * 0.1, l = r() > 0.5 ? "#ffffff" : "#000000";
        s += `<line x1="0" x2="${w}" y1="${f1(y)}" y2="${f1(y)}" stroke="${l}" stroke-opacity="${a.toFixed(2)}" stroke-width="${f1(0.4 + r())}"/>`;
      }
      if (kind === "header")
        return s + `<line x1="0" x2="${w}" y1="0.5" y2="0.5" stroke="#ffffff" stroke-opacity=".22"/><line x1="0" x2="${w}" y1="${h - 0.5}" y2="${h - 0.5}" stroke="#000" stroke-opacity=".6"/>`;
      // Engraved vernier scale and an index ring.
      const cx = w * 0.72, cy = h * 0.62, R = Math.min(w, h) * 0.34;
      s += `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(R)}" fill="none" stroke="${c.highlight}" stroke-opacity=".5"/>`;
      for (let i = 0; i < 120; i++) {
        const t = (i / 120) * Math.PI * 2, L = i % 10 === 0 ? 14 : i % 5 === 0 ? 9 : 5;
        s += `<line x1="${f1(cx + Math.cos(t) * R)}" y1="${f1(cy + Math.sin(t) * R)}" x2="${f1(cx + Math.cos(t) * (R - L))}" y2="${f1(cy + Math.sin(t) * (R - L))}" stroke="${c.highlight}" stroke-opacity=".45"/>`;
      }
      return s;
    },
    bathysphere(w, h, kind, c, r) {
      let s = `<defs><radialGradient id="glow"><stop offset="0" stop-color="${c.highlight}" stop-opacity=".9"/><stop offset="1" stop-color="${c.highlight}" stop-opacity="0"/></radialGradient></defs>`;
      if (kind === "sidebar") {
        for (let i = 1; i < 7; i++) s += `<circle cx="${w / 2}" cy="${h * 0.7}" r="${i * 18}" fill="none" stroke="${c.highlight}" stroke-opacity="${(0.5 / i).toFixed(2)}"/>`;
        return s;
      }
      for (let i = 0; i < (kind === "header" ? 12 : 90); i++) {
        const rad = 0.6 + r() * (kind === "header" ? 2 : 3.5);
        s += `<circle cx="${f1(r() * w)}" cy="${f1(r() * h)}" r="${f1(rad * 3)}" fill="url(#glow)" opacity="${(0.25 + r() * 0.6).toFixed(2)}"/>`;
      }
      if (kind === "empty")
        for (let k = 0; k < 3; k++) {
          const y0 = h * (0.25 + r() * 0.5), ph = r() * 6, amp = 10 + r() * 20;
          for (let x = 0; x < w; x += 9) s += `<circle cx="${x}" cy="${f1(y0 + Math.sin(x / 40 + ph) * amp)}" r="1.6" fill="${c["highlight-deep"]}" opacity=".8"/>`;
        }
      return s;
    },
    vectorscope(w, h, kind, c, r) {
      let s = `<defs><filter id="ph"><feGaussianBlur stdDeviation="1.6"/></filter></defs>`;
      const step = kind === "header" ? 12 : 40;
      for (let x = 0; x <= w; x += step) s += `<line x1="${x}" x2="${x}" y1="0" y2="${h}" stroke="${c.muted}" stroke-opacity=".18"/>`;
      for (let y = 0; y <= h; y += step) s += `<line y1="${y}" y2="${y}" x1="0" x2="${w}" stroke="${c.muted}" stroke-opacity=".18"/>`;
      if (kind === "header") return s;
      const a = 2 + Math.floor(r() * 3), b = a + 1, d = r() * Math.PI;
      let p = "";
      for (let i = 0; i <= 600; i++) {
        const t = (i / 600) * Math.PI * 2;
        p += `${i ? "L" : "M"}${f1(w / 2 + Math.sin(a * t + d) * w * 0.32)},${f1(h / 2 + Math.sin(b * t) * h * 0.32)}`;
      }
      return s + `<path d="${p}" fill="none" stroke="#7dffb0" stroke-width="3" opacity=".55" filter="url(#ph)"/><path d="${p}" fill="none" stroke="#d8ffe6" stroke-width=".8" opacity=".8"/>`;
    },
    raden(w, h, kind, c, r) {
      const nacre = ["#b9cdff", "#c9f0ea", "#d9d0ff", "#a8e1ff", "#eef4ff"];
      let s = "";
      const count = kind === "header" ? 10 : 70;
      for (let i = 0; i < count; i++) {
        const t = i / count, x = kind === "header" ? r() * w : w * (0.15 + 0.7 * t), y = kind === "header" ? r() * h : h * (0.5 + Math.sin(t * 7) * 0.28) + (r() - 0.5) * 30;
        const n = 3 + Math.floor(r() * 3), R = kind === "header" ? 3 + r() * 4 : 4 + r() * 9, poly = [];
        for (let k = 0; k < n; k++) { const a = (k / n) * Math.PI * 2 + r(); poly.push([x + Math.cos(a) * R * (0.6 + r() * 0.5), y + Math.sin(a) * R * (0.6 + r() * 0.5)]); }
        s += `<polygon points="${pts(poly)}" fill="${nacre[Math.floor(r() * nacre.length)]}" opacity="${(0.35 + r() * 0.5).toFixed(2)}"/>`;
      }
      return s;
    },
    "leaded-glass"(w, h, kind, c, r) {
      const jewels = ["#2456c9", "#1f8a5b", "#6a3fd0", "#2a9fb5", "#c9d7ff", "#3b2f9e"];
      const n = kind === "header" ? 10 : 36, sites = Array.from({ length: n }, () => [r() * w, r() * h]);
      let s = "";
      for (const poly of voronoi(sites, w, h)) {
        const j = jewels[Math.floor(r() * jewels.length)];
        s += `<polygon points="${pts(poly)}" fill="${j}" fill-opacity="${(0.35 + r() * 0.4).toFixed(2)}" stroke="#3b3b45" stroke-width="${kind === "header" ? 2 : 4}" stroke-linejoin="round"/>`;
      }
      return s;
    },
    "night-market"(w, h, kind, c, r) {
      let s = `<defs><filter id="neon" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="3"/></filter></defs>`;
      const tubes = [];
      const count = kind === "header" ? 2 : 6;
      for (let i = 0; i < count; i++) {
        const x = r() * w * 0.8 + w * 0.1, y = r() * h * 0.8 + h * 0.1, R = kind === "header" ? 5 : 14 + r() * 30;
        const k = Math.floor(r() * 3);
        tubes.push(k === 0 ? `M${f1(x - R)},${f1(y)} a${f1(R)},${f1(R)} 0 1,1 ${f1(2 * R)},0` : k === 1 ? `M${f1(x - R)},${f1(y)} l${f1(R / 2)},${f1(-R / 2)} l${f1(R / 2)},${f1(R / 2)} l${f1(R / 2)},${f1(-R / 2)} l${f1(R / 2)},${f1(R / 2)}` : `M${f1(x)},${f1(y)} m${f1(-R)},0 a${f1(R)},${f1(R)} 0 1,0 ${f1(2 * R)},0 a${f1(R)},${f1(R)} 0 1,0 ${f1(-2 * R)},0`);
      }
      tubes.forEach((d, i) => {
        const col = i % 2 ? c.accent : c.highlight;
        s += `<path d="${d}" fill="none" stroke="${col}" stroke-width="6" opacity=".55" filter="url(#neon)" stroke-linecap="round"/><path d="${d}" fill="none" stroke="#f6f0ff" stroke-width="1.4" opacity=".85" stroke-linecap="round"/>`;
      });
      return s;
    },
    risograph(w, h, kind, c, r) {
      let s = "";
      const inks = ["#0078bf", "#00838a"];
      const step = kind === "header" ? 5 : 8;
      inks.forEach((ink, k) => {
        const cx = w * (0.55 + k * 0.06) + (r() - 0.5) * 6, cy = h * (0.5 + k * 0.05), R = Math.min(w, h) * 0.42;
        for (let x = 0; x < w; x += step)
          for (let y = 0; y < h; y += step) {
            const d = Math.hypot(x - cx, y - cy) / R;
            const tone = kind === "header" ? 0.5 - Math.abs(y / h - 0.5) : Math.max(0, 1 - d) * (0.4 + 0.6 * ((x / w + k) % 1));
            if (tone > 0.03) s += `<circle cx="${x + k * 2}" cy="${y + k * 1.5}" r="${f1(tone * step * 0.55)}" fill="${ink}" fill-opacity=".55" style="mix-blend-mode:multiply"/>`;
          }
      });
      return s;
    },
    terrazzo(w, h, kind, c, r) {
      const chips = ["#55606e", "#5f7f6a", "#f7f6f2", "#2b2a28", "#8a7fb8", "#a9a49c"];
      let s = "";
      for (let i = 0; i < (kind === "header" ? 30 : 260); i++) {
        const x = r() * w, y = r() * h, R = kind === "header" ? 1 + r() * 2.5 : 1.5 + r() ** 3 * 14, n = 4 + Math.floor(r() * 3), poly = [];
        for (let k = 0; k < n; k++) { const a = (k / n) * Math.PI * 2 + r() * 0.8; poly.push([x + Math.cos(a) * R * (0.5 + r() * 0.6), y + Math.sin(a) * R * (0.5 + r() * 0.6)]); }
        s += `<polygon points="${pts(poly)}" fill="${chips[Math.floor(r() * chips.length)]}" opacity=".9"/>`;
      }
      return s;
    },
    azulejo(w, h, kind, c, r) {
      const T = kind === "header" ? 22 : 64, k = T / 64, cob = c.highlight, deep = c["highlight-deep"];
      let star = "";
      for (let i = 0; i < 16; i++) { const a = (i / 16) * Math.PI * 2, R = i % 2 ? 12 * k : 26 * k; star += `${i ? "L" : "M"}${f1(32 * k + Math.cos(a) * R)},${f1(32 * k + Math.sin(a) * R)}`; }
      const id = `az${T}`;
      return `<defs><pattern id="${id}" width="${T}" height="${T}" patternUnits="userSpaceOnUse"><rect width="${T}" height="${T}" fill="#f6f8fb"/><path d="${star}Z" fill="${cob}" fill-opacity=".75"/><circle cx="${32 * k}" cy="${32 * k}" r="${6 * k}" fill="#f6f8fb"/><circle cx="${32 * k}" cy="${32 * k}" r="${3 * k}" fill="${deep}"/>${[0, T].flatMap((x) => [0, T].map((y) => `<circle cx="${x}" cy="${y}" r="${14 * k}" fill="none" stroke="${deep}" stroke-width="${f1(3 * k)}"/>`)).join("")}<rect width="${T}" height="${T}" fill="none" stroke="#cfdbec"/></pattern></defs><rect width="${w}" height="${h}" fill="url(#${id})"/>`;
    },
    contour(w, h, kind, c, r) {
      const n = noise2(Math.floor(r() * 1e9)), cell = kind === "header" ? 4 : 6, sc = kind === "header" ? 0.05 : 0.018;
      const cols = Math.ceil(w / cell) + 1, rows = Math.ceil(h / cell) + 1, v = [];
      for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) v.push(fbm(n, i * cell * sc, j * cell * sc));
      let d = "", dIdx = "";
      for (let L = 0.2; L < 0.8; L += 0.04) {
        const major = Math.round((L - 0.2) / 0.04) % 5 === 0;
        let seg = "";
        for (let j = 0; j + 1 < rows; j++)
          for (let i = 0; i + 1 < cols; i++) {
            const q = [v[j * cols + i], v[j * cols + i + 1], v[(j + 1) * cols + i + 1], v[(j + 1) * cols + i]];
            const corners = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]];
            const hits = [];
            for (let e = 0; e < 4; e++) {
              const a = q[e], b = q[(e + 1) % 4];
              if ((a < L) !== (b < L)) { const t = (L - a) / (b - a), A = corners[e], B = corners[(e + 1) % 4]; hits.push([(A[0] + (B[0] - A[0]) * t) * cell, (A[1] + (B[1] - A[1]) * t) * cell]); }
            }
            if (hits.length >= 2) seg += `M${f1(hits[0][0])},${f1(hits[0][1])}L${f1(hits[1][0])},${f1(hits[1][1])}`;
          }
        if (major) dIdx += seg; else d += seg;
      }
      return `<path d="${d}" stroke="#6d7457" stroke-opacity=".45" stroke-width=".7" fill="none"/><path d="${dIdx}" stroke="#4d5440" stroke-opacity=".7" stroke-width="1.3" fill="none"/>`;
    },
    greenbar(w, h, kind, c) {
      let s = "";
      const band = kind === "header" ? h : 36;
      for (let y = 0; y < h; y += band * 2) s += `<rect x="0" y="${y}" width="${w}" height="${band}" fill="#cfe5d2" opacity=".75"/>`;
      if (kind !== "header")
        for (let y = 9; y < h; y += 18) for (const x of [10, w - 10]) s += `<circle cx="${x}" cy="${y}" r="3.2" fill="${c.bg}" stroke="${c.line}"/>`;
      if (kind === "sidebar") s += `<line x1="22" x2="22" y1="0" y2="${h}" stroke="${c.line}" stroke-dasharray="2 3"/><line x1="${w - 22}" x2="${w - 22}" y1="0" y2="${h}" stroke="${c.line}" stroke-dasharray="2 3"/>`;
      return s;
    },
    sumi(w, h, kind, c, r) {
      const n = noise2(Math.floor(r() * 1e9));
      if (kind === "header") {
        let d = `M0,${h}`;
        for (let x = 0; x <= w; x += 4) d += `L${x},${f1(h * (0.55 + 0.4 * (fbm(n, x * 0.03, 1) - 0.5)))}`;
        return `<path d="${d}L${w},${h}Z" fill="#151412" opacity=".12"/>`;
      }
      let s = "";
      for (let layer = 0; layer < 4; layer++) {
        let d = `M0,${h}`;
        const base = h * (0.42 + layer * 0.13), amp = h * (0.35 - layer * 0.05);
        for (let x = 0; x <= w; x += 4) d += `L${x},${f1(base - amp * (fbm(n, x * 0.008 + layer * 9, layer * 3) - 0.35))}`;
        s += `<path d="${d}L${w},${h}Z" fill="#151412" opacity="${(0.08 + layer * 0.07).toFixed(2)}"/>`;
      }
      return s;
    },
  };

  const slotOpacity = { empty: 0.3, sidebar: 0.35, header: 0.3 };
  function svg(id, w, h, kind, c, seed) {
    return `<svg xmlns="${svgNs}" width="100%" height="100%" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;opacity:${slotOpacity[kind]};pointer-events:none">${art[id](w, h, kind, c, rng(seed))}</svg>`;
  }
  const grad = (area) =>
    area?.gradient
      ? `linear-gradient(${area.gradient.angle}deg in srgb, ${area.gradient.stops.map(([col, p]) => `${col} ${p}%`).join(", ")})`
      : area?.bg;

  function card(t, index) {
    const c = t.colors, a = t.areas ?? {}, term = t.terminal, hdr = a["tile-headers"] ?? {};
    const ansi = term.ansi;
    const light = (status, label, shape) => {
      const color = { working: c.accent, needs: c.attention, done: c.done, failed: c.failed }[status];
      const ink = { working: c.accent, needs: c["attention-ink"], done: c["done-ink"], failed: c["failed-ink"] }[status];
      const glyph =
        shape === "square" ? `<rect x="2" y="2" width="8" height="8" fill="${color}"/>`
        : shape === "halo" ? `<circle cx="6" cy="6" r="5.5" fill="none" stroke="${color}" stroke-opacity=".45" stroke-width="2"/><circle cx="6" cy="6" r="3.2" fill="${color}"/>`
        : shape === "ring" ? `<circle cx="6" cy="6" r="4" fill="none" stroke="${color}" stroke-width="2"/>`
        : `<circle cx="6" cy="6" r="4" fill="${color}"/>`;
      return `<div class="row"><svg width="12" height="12">${glyph}</svg><span>${label}</span><b style="color:${ink}">${{ working: "Working", needs: "Needs you", done: "Done", failed: "Failed" }[status]}</b></div>`;
    };
    const termLine = (parts) => parts.map(([i, txt]) => `<span style="color:${i < 0 ? term.foreground : ansi[i]}">${txt}</span>`).join("");
    const tile = (title, body, seed) => `
      <div class="tile" style="border-color:${c.line}">
        <div class="thead" style="background:${hdr.bg ?? c.surface};color:${c.ink}">${svg(t.id, 480, 22, "header", c, seed)}<span>${title}</span></div>
        <pre style="background:${term.background};color:${term.foreground}">${body}<span style="background:${term.cursor}"> </span></pre>
      </div>`;
    return `
    <section class="theme" id="${t.id}">
      <header><h2>${index + 1}. ${t.name}</h2><span class="base">${t.base}</span></header>
      <div class="board" style="background:${c.bg};color:${c.ink};border-color:${c.line}">
        <div class="top" style="background:${grad(a.titlebar) ?? c.bg};color:${c.ink};border-color:${c.line}"><b class="wm">foom</b><span style="color:${c.muted}">~/src/app</span></div>
        <div class="side" style="background:${grad(a.sidebar) ?? c.bg};border-color:${c.line}">
          ${light("working", "codex · auth-refactor", "solid")}
          ${light("needs", "claude · migrate-db", "halo")}
          ${light("done", "codex · docs-pass", "ring")}
          ${light("failed", "claude · flaky-ci", "square")}
          <div class="chips"><span class="chip"><i style="background:${c["badge-label-fill"]};color:${c["badge-label-ink"]}">v</i><i style="background:${c["badge-fill"]};color:${c["badge-ink"]}">2.4.1</i></span><span style="color:${c.highlight}">#1463</span></div>
          <div class="sideart">${svg(t.id, 210, 150, "sidebar", c, 7 + index)}</div>
        </div>
        <div class="tiles" style="background:${grad(a.board) ?? a.board?.bg ?? c.bg}">
          ${tile("codex · auth-refactor", termLine([[4, "~/src/app"], [-1, " "], [2, "main"], [-1, " $ pnpm test\n"], [2, " ✓ "], [-1, "142 passed  "], [1, "✗ 1 failed\n"], [3, " warn "], [-1, "slow test 4.1s\n"], [5, "→ "], [6, "src/auth/token.ts:88\n"], [8, "  # comment "], [11, "bright ok "]]), 11 + index)}
          ${tile("claude · migrate-db", termLine([[-1, "Apply migration 0042? "], [3, "[y/N] "], [-1, "\n"], [12, "info "], [-1, "3 tables, 2 indexes\n"], [9, "error "], [-1, "lock timeout (sample)\n"], [14, "hint "], [13, "retry with --wait\n"]]), 31 + index)}
          <div class="empty" style="border-color:${c.line}">${svg(t.id, 960, 120, "empty", c, 51 + index)}<span style="color:${c.muted}">Nothing needs you. Yet.</span></div>
        </div>
      </div>
      <div class="swatches">${["bg", "surface", "line", "ink", "muted", "accent", "highlight", "attention", "done", "failed"].map((k) => `<span title="${k} ${c[k]}"><i style="background:${c[k]}"></i>${k}<br><code>${c[k]}</code></span>`).join("")}</div>
      <div class="ansi">${ansi.map((x, i) => `<i title="ANSI ${i} ${x}" style="background:${x}"></i>`).join("")}</div>
    </section>`;
  }
  document.querySelector("main").innerHTML = themes.map(card).join("");
  document.querySelector("nav").innerHTML = themes.map((t) => `<a href="#${t.id}">${t.name}</a>`).join("");
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Twelve Themes</title>
<style>
  :root { --bg: #f4f3f7; --ink: #15131c; --muted: #5d5970; --card: #ffffff; --line: #dcd8e6; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #0c0b10; --ink: #ece9f5; --muted: #a29db5; --card: #15141b; --line: #2b2836; } }
  :root[data-theme="dark"] { --bg: #0c0b10; --ink: #ece9f5; --muted: #a29db5; --card: #15141b; --line: #2b2836; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, sans-serif; }
  .intro { max-width: 1180px; margin: 0 auto; padding: 32px 16px 8px; }
  .intro h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: -0.01em; }
  .intro p { margin: 0; color: var(--muted); max-width: 70ch; }
  nav { max-width: 1180px; margin: 12px auto 0; padding: 0 16px; display: flex; flex-wrap: wrap; gap: 6px 14px; }
  nav a { color: var(--muted); text-decoration: none; font-size: 13px; }
  nav a:hover { color: var(--ink); }
  main { max-width: 1180px; margin: 0 auto; padding: 16px; display: grid; gap: 28px; }
  .theme { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; }
  .theme > header { display: flex; align-items: baseline; gap: 10px; margin-bottom: 10px; }
  .theme h2 { margin: 0; font-size: 18px; }
  .base { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .08em; }
  .board { display: grid; grid-template-columns: 210px 1fr; grid-template-rows: 30px auto; border: 1px solid; border-radius: 6px; overflow: hidden; min-height: 330px; }
  .top { grid-column: 1 / -1; display: flex; gap: 14px; align-items: center; padding: 0 12px; border-bottom: 1px solid; font-size: 12px; }
  .wm { font-weight: 900; letter-spacing: -.02em; font-size: 15px; }
  .side { border-right: 1px solid; padding: 8px 0 0; display: flex; flex-direction: column; font: 12px/1.3 ui-monospace, monospace; }
  .row { display: grid; grid-template-columns: 12px 1fr auto; gap: 8px; align-items: center; padding: 5px 10px; }
  .row b { font-weight: 600; font-size: 11px; }
  .chips { display: flex; gap: 10px; align-items: center; padding: 6px 10px; }
  .chip { display: inline-flex; border-radius: 4px; overflow: hidden; }
  .chip i { font-style: normal; padding: 1px 5px; font-size: 11px; }
  .sideart { position: relative; flex: 1; min-height: 150px; overflow: hidden; }
  .tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 6px; }
  .tile { border: 1px solid; border-radius: 4px; overflow: hidden; display: flex; flex-direction: column; min-width: 0; }
  .thead { position: relative; height: 22px; padding: 0 8px; display: flex; align-items: center; font: 600 11px system-ui, sans-serif; overflow: hidden; }
  .thead span { position: relative; }
  pre { margin: 0; padding: 8px; font: 11.5px/1.45 ui-monospace, "Hack Nerd Font Mono", monospace; flex: 1; white-space: pre-wrap; overflow: hidden; }
  .empty { grid-column: 1 / -1; position: relative; height: 120px; border: 1px dashed; border-radius: 4px; overflow: hidden; display: grid; place-items: center; font: 13px "Courier Prime", ui-monospace, monospace; }
  .empty span { position: relative; }
  .swatches { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; font-size: 11px; color: var(--muted); }
  .swatches span { display: grid; grid-template-columns: 18px auto; column-gap: 6px; align-items: center; }
  .swatches i { grid-row: span 2; width: 18px; height: 18px; border-radius: 4px; border: 1px solid var(--line); }
  .swatches code { color: var(--ink); }
  .ansi { display: grid; grid-template-columns: repeat(16, 1fr); gap: 2px; margin-top: 10px; }
  .ansi i { height: 10px; border-radius: 2px; }
  @media (max-width: 760px) {
    .board { grid-template-columns: 1fr; }
    .side { border-right: 0; border-bottom: 1px solid; }
    .sideart { display: none; }
    .tiles { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="intro">
  <h1>Twelve built-in themes</h1>
  <p>Spike for #1463. Each card is a mock board using the proposed interface palette, the companion terminal palette, and procedural stand-ins for the empty, sidebar and tile-header artwork slots. Status uses shape as well as color: solid Working, haloed Needs you, ring Done, square Failed. Terminal text is sample output.</p>
</div>
<nav></nav>
<main></main>
<script>(${client.toString()})(${JSON.stringify(themes)});</script>
</body>
</html>
`;
writeFileSync(fileURLToPath(new URL("./gallery.html", import.meta.url)), html);
