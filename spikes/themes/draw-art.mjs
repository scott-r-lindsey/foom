// Original seeded artwork for the twelve installable packs.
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
    const xi = Math.floor(x),
      yi = Math.floor(y),
      u = s(x - xi),
      v = s(y - yi);
    const a = at(xi, yi),
      b = at(xi + 1, yi),
      c = at(xi, yi + 1),
      d = at(xi + 1, yi + 1);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
}
function fbm(n, x, y) {
  let sum = 0,
    amp = 0.5,
    freq = 1;
  for (let i = 0; i < 4; i++) {
    sum += amp * n(x * freq, y * freq);
    amp /= 2;
    freq *= 2;
  }
  return sum;
}
// Voronoi cells by half-plane clipping; fine for the few dozen sites a preview needs.
function voronoi(sites, w, h) {
  return sites.map((p) => {
    let poly = [
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ];
    for (const q of sites) {
      if (q === p) continue;
      const mx = (p[0] + q[0]) / 2,
        my = (p[1] + q[1]) / 2,
        nx = q[0] - p[0],
        ny = q[1] - p[1];
      const side = (pt) => (pt[0] - mx) * nx + (pt[1] - my) * ny;
      const out = [];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i],
          b = poly[(i + 1) % poly.length],
          sa = side(a),
          sb = side(b);
        if (sa <= 0) out.push(a);
        if (sa * sb < 0) {
          const t = sa / (sa - sb);
          out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
      }
      poly = out;
    }
    return poly;
  });
}
const pts = (poly) => poly.map((p) => `${f1(p[0])},${f1(p[1])}`).join(" ");

// SVG serves as drawing input for the PNG generator for a w×h region. kind: empty | sidebar | header.
const art = {
  machinist(w, h, kind, c, r) {
    let s = "";
    const n = kind === "header" ? 40 : 160;
    for (let i = 0; i < n; i++) {
      const y = r() * h,
        a = 0.04 + r() * 0.1,
        l = r() > 0.5 ? "#ffffff" : "#000000";
      s += `<line x1="0" x2="${w}" y1="${f1(y)}" y2="${f1(y)}" stroke="${l}" stroke-opacity="${a.toFixed(2)}" stroke-width="${f1(0.4 + r())}"/>`;
    }
    if (kind === "header")
      return (
        s +
        `<line x1="0" x2="${w}" y1="0.5" y2="0.5" stroke="#ffffff" stroke-opacity=".22"/><line x1="0" x2="${w}" y1="${h - 0.5}" y2="${h - 0.5}" stroke="#000" stroke-opacity=".6"/>`
      );
    // Engraved vernier scale and an index ring.
    const cx = w * (kind === "sidebar" ? 0.83 : 0.5),
      cy = h * 0.5,
      R = Math.min(w, h) * (kind === "sidebar" ? 0.52 : 0.46);
    s += `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(R)}" fill="none" stroke="${c.highlight}" stroke-opacity=".72" stroke-width="1.8"/>`;
    for (let i = 0; i < 120; i++) {
      const t = (i / 120) * Math.PI * 2,
        L = i % 10 === 0 ? 14 : i % 5 === 0 ? 9 : 5;
      s += `<line x1="${f1(cx + Math.cos(t) * R)}" y1="${f1(cy + Math.sin(t) * R)}" x2="${f1(cx + Math.cos(t) * (R - L))}" y2="${f1(cy + Math.sin(t) * (R - L))}" stroke="${c.highlight}" stroke-opacity="${i % 10 === 0 ? 0.8 : 0.5}"/>`;
    }
    return s;
  },
  bathysphere(w, h, kind, c, r) {
    let s = `<defs><radialGradient id="glow"><stop offset="0" stop-color="${c.highlight}" stop-opacity=".9"/><stop offset="1" stop-color="${c.highlight}" stop-opacity="0"/></radialGradient></defs>`;
    if (kind === "sidebar") {
      for (let i = 1; i < 7; i++)
        s += `<circle cx="${w / 2}" cy="${h * 0.7}" r="${i * 18}" fill="none" stroke="${c.highlight}" stroke-opacity="${(0.5 / i).toFixed(2)}"/>`;
      return s;
    }
    for (let i = 0; i < (kind === "header" ? 12 : 90); i++) {
      const rad = 0.6 + r() * (kind === "header" ? 2 : 3.5);
      s += `<circle cx="${f1(r() * w)}" cy="${f1(r() * h)}" r="${f1(rad * 3)}" fill="url(#glow)" opacity="${(0.25 + r() * 0.6).toFixed(2)}"/>`;
    }
    if (kind === "empty")
      for (let k = 0; k < 3; k++) {
        const y0 = h * (0.25 + r() * 0.5),
          ph = r() * 6,
          amp = 10 + r() * 20;
        for (let x = 0; x < w; x += 9)
          s += `<circle cx="${x}" cy="${f1(y0 + Math.sin(x / 40 + ph) * amp)}" r="1.6" fill="${c["highlight-deep"]}" opacity=".8"/>`;
      }
    return s;
  },
  vectorscope(w, h, kind, c, r) {
    let s = `<defs><filter id="ph"><feGaussianBlur stdDeviation="1.6"/></filter></defs>`;
    const step = kind === "header" ? 12 : 40;
    for (let x = 0; x <= w; x += step)
      s += `<line x1="${x}" x2="${x}" y1="0" y2="${h}" stroke="${c.muted}" stroke-opacity=".18"/>`;
    for (let y = 0; y <= h; y += step)
      s += `<line y1="${y}" y2="${y}" x1="0" x2="${w}" stroke="${c.muted}" stroke-opacity=".18"/>`;
    if (kind === "header") return s;
    for (let x = 0; x <= w; x += w / 50) {
      s += `<path d="M${x},${h / 2 - 3}v6" stroke="${c.muted}" opacity=".45"/>`;
    }
    for (let y = 0; y <= h; y += h / 40) {
      s += `<path d="M${w / 2 - 3},${y}h6" stroke="${c.muted}" opacity=".45"/>`;
    }
    if (kind === "sidebar") {
      let sweep = `M${w / 2},0`;
      for (let y = 0; y <= h; y += 2) {
        const spike = Math.max(0, 1 - Math.abs(y / h - 0.5) * 5);
        sweep += `L${f1(w / 2 + Math.sin(y * 0.18) * spike * w * 0.42)},${y}`;
      }
      return s + `<path d="${sweep}" fill="none" stroke="#7dffb0" stroke-width="2"/>`;
    }
    const a = 2 + Math.floor(r() * 3),
      b = a + 1,
      d = r() * Math.PI;
    let p = "";
    for (let i = 0; i <= 600; i++) {
      const t = (i / 600) * Math.PI * 2;
      p += `${i ? "L" : "M"}${f1(w / 2 + Math.sin(a * t + d) * w * 0.32)},${f1(h / 2 + Math.sin(b * t) * h * 0.32)}`;
    }
    return (
      s +
      `<path d="${p}" fill="none" stroke="#7dffb0" stroke-width="3" opacity=".55" filter="url(#ph)"/><path d="${p}" fill="none" stroke="#d8ffe6" stroke-width=".8" opacity=".8"/>`
    );
  },
  raden(w, h, kind, c, r) {
    const nacre = ["#b9cdff", "#c9f0ea", "#d9d0ff", "#a8e1ff", "#eef4ff"];
    const phase = r() * 5;
    const count = kind === "header" ? 19 : 74;
    const alongVine = (t) => {
      const bend = 0.5 + Math.sin(t * 8 + phase) * 0.19;
      return kind === "sidebar" ? [w * bend, h * t] : [w * t, h * bend];
    };
    let vine = "";
    for (let i = 0; i <= 80; i++) {
      const [x, y] = alongVine(i / 80);
      vine += `${i ? "L" : "M"}${f1(x)},${f1(y)}`;
    }
    let s =
      kind === "header"
        ? ""
        : `<path d="${vine}" stroke="#8295b6" stroke-width="1.2" opacity=".6" fill="none"/>`;
    for (let i = 0; i < count; i++) {
      const t = 0.04 + 0.92 * (i / count);
      const [vx, vy] = alongVine(t);
      const spray = 8 + 23 * Math.abs(Math.sin(t * 16 + phase));
      const x = kind === "sidebar" ? vx + (r() - 0.5) * spray * 2 : vx;
      const y =
        kind === "header"
          ? h * (0.32 + r() * 0.38)
          : kind === "sidebar"
            ? vy
            : vy + (r() - 0.5) * spray * 2;
      const sides = 3 + Math.floor(r() * 3);
      const radius = kind === "header" ? 2 + r() * 3 : 3 + r() ** 2 * 12;
      const polygon = [];
      for (let k = 0; k < sides; k++) {
        const a = (k / sides) * Math.PI * 2 + r();
        polygon.push([
          x + Math.cos(a) * radius * (0.6 + r() * 0.5),
          y + Math.sin(a) * radius * (0.6 + r() * 0.5),
        ]);
      }
      const color = nacre[Math.floor(r() * nacre.length)];
      s += `<defs><linearGradient id="shell-${i}" x2="0.85" y2="1"><stop stop-color="${color}"/><stop offset=".46" stop-color="#f1f5ff"/><stop offset="1" stop-color="#657aaf"/></linearGradient></defs><polygon points="${pts(polygon)}" fill="url(#shell-${i})" opacity="${f1(0.4 + r() * 0.55)}"/>`;
    }
    return s;
  },
  "leaded-glass"(w, h, kind, c, r) {
    const jewels = ["#2456c9", "#1f8a5b", "#6a3fd0", "#2a9fb5", "#c9d7ff", "#3b2f9e"];
    const n = kind === "header" ? 10 : 36;
    const sites = Array.from({ length: n }, (_, i) => [
      kind === "header" ? (w * (i + r())) / n : r() * w,
      r() * h,
    ]);
    const lancet = `M${w * 0.16},${h * 0.97}V${h * 0.39}Q${w * 0.16},${h * 0.18} ${w / 2},${h * 0.04}Q${w * 0.84},${h * 0.18} ${w * 0.84},${h * 0.39}V${h * 0.97}Z`;
    let s = `<defs><clipPath id="lancet"><path d="${lancet}"/></clipPath></defs>`;
    if (kind === "sidebar") s += '<g clip-path="url(#lancet)">';
    for (const [index, poly] of voronoi(sites, w, h).entries()) {
      const color = jewels[Math.floor(r() * jewels.length)];
      s += `<defs><radialGradient id="pane-${index}" cx="32%" cy="23%" r="76%"><stop stop-color="${color}"/><stop offset="1" stop-color="${color}" stop-opacity=".44"/></radialGradient></defs>`;
      s += `<polygon points="${pts(poly)}" fill="url(#pane-${index})" stroke="#34343e" stroke-width="${kind === "header" ? 2 : 3}" stroke-linejoin="round"/>`;
    }
    if (kind === "sidebar")
      s += `</g><path d="${lancet}" fill="none" stroke="#607090" stroke-width="3"/>`;
    return s;
  },
  "night-market"(w, h, kind, c, r) {
    const linear = kind === "header";
    const vertical = kind === "sidebar";
    let s =
      '<defs><filter id="neon" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="5"/></filter></defs>';
    const count = linear ? 1 : 5;
    for (let i = 0; i < count; i++) {
      const x = linear ? w * 0.78 : vertical ? w / 2 : w * (0.24 + (i % 3) * 0.26);
      const y = linear
        ? h * 0.58
        : vertical
          ? h * (0.13 + i * 0.18)
          : h * (0.28 + Math.floor(i / 3) * 0.44);
      const radius = linear ? w * 0.09 : 17 + r() * 14;
      const pattern = i % 3;
      const d = linear
        ? `M${x - radius},${y}H${x + radius}`
        : pattern === 0
          ? `M${x - radius},${y}a${radius},${radius} 0 1,1 ${radius * 2},0`
          : pattern === 1
            ? `M${x - radius},${y}q${radius / 2},${-radius} ${radius},0t${radius},0`
            : `M${x - radius},${y}l${radius},${-radius * 0.65} ${radius},${radius * 0.65} ${-radius},${radius * 0.65}z`;
      const color = i % 2 ? c.accent : c.highlight;
      s += `<path d="${d}" fill="none" stroke="${color}" stroke-width="15" opacity=".72" filter="url(#neon)"/><path d="${d}" fill="none" stroke="${color}" stroke-width="4" opacity=".85" stroke-linecap="round"/><path d="${d}" fill="none" stroke="#e8f6ff" stroke-width="1.4" opacity=".95" stroke-linecap="round"/>`;
      s += `<path d="M${x - radius},${y - 2}v4 M${x + radius},${y - 2}v4" stroke="#3d4671" stroke-width="2"/>`;
    }
    return s;
  },
  risograph(w, h, kind, c, r) {
    let s = "";
    const inks = kind === "sidebar" ? ["#0078bf"] : ["#0078bf", "#00838a"];
    const step = kind === "header" ? 5 : 8;
    inks.forEach((ink, k) => {
      const cx = w * (kind === "sidebar" ? 0.5 : 0.42 + k * 0.15) + (r() - 0.5) * 16,
        cy = h * (0.45 + k * 0.1),
        R = Math.min(w, h) * (kind === "sidebar" ? 0.4 : 0.52);
      for (let x = 0; x < w; x += step)
        for (let y = 0; y < h; y += step) {
          const d = Math.hypot(x - cx, y - cy) / R;
          const tone =
            kind === "header"
              ? 0.5 - Math.abs(y / h - 0.5)
              : Math.max(0, 1 - d) ** 0.75 * (0.7 + 0.3 * ((x / w + k) % 1));
          if (tone > 0.03)
            s += `<circle cx="${x + k * 2}" cy="${y + k * 1.5}" r="${f1(tone * step * 0.55)}" fill="${ink}" fill-opacity=".55" style="mix-blend-mode:multiply"/>`;
        }
    });
    return s;
  },
  terrazzo(w, h, kind, c, r) {
    const chips = ["#55606e", "#5f7f6a", "#f7f6f2", "#2b2a28", "#8a7fb8", "#a9a49c"];
    let s = "";
    const count = kind === "header" ? 80 : kind === "sidebar" ? 109 : 260;
    for (let i = 0; i < count; i++) {
      const x = r() * w,
        y = r() * h;
      const radius = kind === "header" ? 1 + r() * 2.5 : 1.5 + r() ** 3 * 14;
      const sides = 4 + Math.floor(r() * 3);
      const polygon = [];
      for (let k = 0; k < sides; k++) {
        const a = (k / sides) * Math.PI * 2 + r() * 0.8;
        polygon.push([
          x + Math.cos(a) * radius * (0.5 + r() * 0.6),
          y + Math.sin(a) * radius * (0.5 + r() * 0.6),
        ]);
      }
      const color = chips[Math.floor(r() * chips.length)];
      const wrapX = x < radius * 1.1 ? [0, w] : x > w - radius * 1.1 ? [0, -w] : [0];
      const wrapY = y < radius * 1.1 ? [0, h] : y > h - radius * 1.1 ? [0, -h] : [0];
      for (const dx of wrapX)
        for (const dy of wrapY) {
          s += `<polygon points="${pts(polygon)}" transform="translate(${dx} ${dy})" fill="${color}" opacity=".9"/>`;
        }
    }
    return s;
  },
  azulejo(w, h, kind, c, r, variant) {
    const cobalt = c.highlight,
      deep = c["highlight-deep"];
    const star = Array.from({ length: 16 }, (_, i) => {
      const angle = (i * Math.PI) / 8;
      const radius = i % 2 ? 12 : 26;
      return [32 + Math.cos(angle) * radius, 32 + Math.sin(angle) * radius];
    });
    const corners = [0, 64]
      .flatMap((x) =>
        [0, 64].map(
          (y) =>
            `<circle cx="${x}" cy="${y}" r="14" fill="none" stroke="${deep}" stroke-width="2"/>`,
        ),
      )
      .join("");
    const rosette = `<polygon points="${pts(star)}" fill="${cobalt}"/><circle cx="32" cy="32" r="7" fill="#f6f8fb"/><circle cx="32" cy="32" r="4" fill="${deep}"/>`;
    const quatrefoil = [0, 90, 180, 270]
      .map(
        (angle) =>
          `<path d="M32,32C13,26 12,10 32,7C52,10 51,26 32,32Z" transform="rotate(${angle} 32 32)" fill="${cobalt}" stroke="${deep}"/>`,
      )
      .join("");
    const interlace = `<path d="M0,32Q16,0 32,32T64,32 M0,32Q16,64 32,32T64,32 M32,0Q0,16 32,32T32,64 M32,0Q64,16 32,32T32,64" fill="none" stroke="${deep}" stroke-width="4"/>`;
    const diagonal = `<path d="M0,0L64,64 M0,64L64,0" stroke="${cobalt}" stroke-width="9"/><path d="M0,0L64,64 M0,64L64,0" stroke="#f6f8fb" stroke-width="2"/><path d="M32,21L43,32 32,43 21,32Z" fill="${deep}"/>`;
    const motif = [rosette, quatrefoil, interlace, diagonal][variant];
    const size = kind === "header" ? h : 64;
    const scale = size / 64;
    const border =
      kind === "sidebar" || kind === "header"
        ? `<path d="M3,0V64 M61,0V64" stroke="${deep}" stroke-width="1.4"/>`
        : "";
    return `<defs><pattern id="tile" width="${size}" height="${size}" patternUnits="userSpaceOnUse"><g transform="scale(${scale})"><rect width="64" height="64" fill="#f6f8fb"/>${motif}${corners}${border}</g></pattern></defs><rect width="${w}" height="${h}" fill="url(#tile)"/>`;
  },
  contour(w, h, kind, c, r) {
    const n = noise2(Math.floor(r() * 1e9)),
      cell = kind === "header" ? 4 : 6,
      sc = kind === "header" ? 0.05 : 0.018;
    const cols = Math.ceil(w / cell) + 1,
      rows = Math.ceil(h / cell) + 1,
      v = [];
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) v.push(fbm(n, i * cell * sc, j * cell * sc));
    let d = "",
      dIdx = "";
    for (let level = 0; level < 15; level++) {
      const elevation = 0.2 + level * 0.04;
      const major = level % 5 === 0;
      let seg = "";
      for (let j = 0; j + 1 < rows; j++)
        for (let i = 0; i + 1 < cols; i++) {
          const q = [
            v[j * cols + i],
            v[j * cols + i + 1],
            v[(j + 1) * cols + i + 1],
            v[(j + 1) * cols + i],
          ];
          const corners = [
            [i, j],
            [i + 1, j],
            [i + 1, j + 1],
            [i, j + 1],
          ];
          const hits = [];
          for (let e = 0; e < 4; e++) {
            const a = q[e],
              b = q[(e + 1) % 4];
            if (a < elevation !== b < elevation) {
              const t = (elevation - a) / (b - a),
                A = corners[e],
                B = corners[(e + 1) % 4];
              hits.push([(A[0] + (B[0] - A[0]) * t) * cell, (A[1] + (B[1] - A[1]) * t) * cell]);
            }
          }
          // A saddle has four crossings. Use the center value to choose the connections.
          if (hits.length === 4) {
            const center = (q[0] + q[1] + q[2] + q[3]) / 4;
            if (center < elevation !== q[0] < elevation) hits.push(hits.shift());
          }
          for (let hit = 0; hit < hits.length; hit += 2) {
            const [x1, y1] = hits[hit];
            const [x2, y2] = hits[hit + 1];
            seg += `M${f1(x1)},${f1(y1)}L${f1(x2)},${f1(y2)}`;
          }
        }
      if (major) dIdx += seg;
      else d += seg;
    }
    return `<path d="${d}" stroke="#6d7457" stroke-opacity=".45" stroke-width=".7" fill="none"/><path d="${dIdx}" stroke="#4d5440" stroke-opacity=".7" stroke-width="1.3" fill="none"/>`;
  },
  greenbar(w, h, kind, c) {
    let s = "";
    const band = kind === "header" ? h : 36;
    for (let y = 0; y < h; y += band * 2)
      s += `<rect x="0" y="${y}" width="${w}" height="${band}" fill="#b9d7c1" opacity=".8"/>`;
    if (kind !== "header")
      for (let y = 9; y < h; y += 18)
        for (const x of [10, w - 10])
          s += `<circle cx="${x}" cy="${y}" r="3.2" fill="${c.bg}" stroke="${c.line}"/>`;
    if (kind !== "header")
      s += `<line x1="22" x2="22" y1="0" y2="${h}" stroke="${c.line}" stroke-dasharray="2 3"/><line x1="${w - 22}" x2="${w - 22}" y1="0" y2="${h}" stroke="${c.line}" stroke-dasharray="2 3"/>`;
    return s;
  },
  sumi(w, h, kind, c, r) {
    const n = noise2(Math.floor(r() * 1e9));
    if (kind === "header") {
      let d = `M0,${h}`;
      for (let x = 0; x <= w; x += 4)
        d += `L${x},${f1(h * (0.55 + 0.4 * (fbm(n, x * 0.03, 1) - 0.5)))}`;
      return `<path d="${d}L${w},${h}Z" fill="#151412" opacity=".12"/>`;
    }
    let s = "";
    const layers = kind === "sidebar" ? 1 : 4;
    for (let layer = 0; layer < layers; layer++) {
      let d = `M0,${h}`;
      const base = h * (0.5 + layer * 0.12),
        amp = h * (0.57 - layer * 0.045);
      for (let x = 0; x <= w; x += 4)
        d += `L${x},${f1(base - amp * (fbm(n, x * 0.008 + layer * 9, layer * 3) - 0.35))}`;
      s += `<defs><linearGradient id="wash-${layer}" x2="0%" y2="100%"><stop stop-color="#242729" stop-opacity="${kind === "sidebar" ? 0.38 : 0.24 + layer * 0.14}"/><stop offset="1" stop-color="#242729" stop-opacity=".08"/></linearGradient></defs><path d="${d}L${w},${h}Z" fill="url(#wash-${layer})"/>`;
    }
    return s;
  },
};

export function drawArt(id, width, height, slot, colors, seed, variant, scale) {
  const kind = slot === "tile-header" ? "header" : slot;
  const w = width / scale;
  const h = height / scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${w} ${h}">${art[id](w, h, kind, colors, rng(seed), variant)}</svg>`;
}
