// Render a local gallery from the two installable catalogs.
import { readFileSync, writeFileSync } from "node:fs";
import { themes as plan } from "./palettes.mjs";

const manifest = (catalog, id) =>
  JSON.parse(readFileSync(new URL(`./packs/${catalog}/${id}/theme.json`, import.meta.url), "utf8"));

const themes = plan.map(({ id }) => ({
  id,
  ...manifest("themes", id),
  terminal: manifest("terminal-themes", id),
}));

function gallery(themes) {
  const fonts = {
    geist: "Geist, system-ui, sans-serif",
    "geist-mono": "Geist Mono, ui-monospace, monospace",
    system: "system-ui, sans-serif",
    "system-mono": "ui-monospace, monospace",
  };
  const statuses = {
    working: ["Working", "accent", "accent"],
    needs: ["Needs you", "attention", "attention-ink"],
    done: ["Done", "done", "done-ink"],
    failed: ["Failed", "failed", "failed-ink"],
  };

  const paint = (area) =>
    area.gradient
      ? `linear-gradient(${area.gradient.angle}deg in srgb, ${area.gradient.stops.map(([color, p]) => `${color} ${p}%`).join(", ")})`
      : area.bg;
  const light = (state, colors) => {
    const [label, fill] = statuses[state];
    return `<i class="light ${state}" style="--signal:${colors[fill]}" role="img" aria-label="${label}"></i>`;
  };
  const escape = (value) =>
    value.replace(
      /[&<>"']/g,
      (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
    );

  function artwork(theme, slot, index) {
    const { files, ...defaults } = theme.images[slot];
    const entry = files[index % files.length];
    const {
      file,
      opacity = 0.25,
      fit = "contain",
      anchor = "center",
      size,
    } = {
      ...defaults,
      ...(typeof entry === "string" ? { file: entry } : entry),
    };
    const url = `packs/themes/${encodeURIComponent(theme.id)}/${encodeURIComponent(file)}`;
    const position = anchor.replace("-", " ");
    if (fit === "none") {
      const max = size ? `${size}cqmin` : "100%";
      return `<div class="art intrinsic" aria-hidden="true" data-anchor="${anchor}" style="opacity:${opacity}"><img alt="" src="${url}" style="max-width:${max};max-height:${max}"></div>`;
    }
    const repeat = fit === "tile" ? "repeat" : "no-repeat";
    return `<div class="art" aria-hidden="true" style="opacity:${opacity};background:url('${url}') ${position} / ${fit === "tile" ? "auto" : fit} ${repeat}"></div>`;
  }

  function card(theme) {
    const { id, name, base, colors, terminal, shape, type, images, areas = {} } = theme;
    const sidebar = { ...colors, ...areas.sidebar };
    const top = areas.titlebar ? { ...colors, ...areas.titlebar } : sidebar;
    const board = { ...colors, ...areas.board };
    const chrome = { ...colors, ...(areas["tile-headers"] ?? areas.tiles) };
    const count = Math.max(...Object.values(images).map(({ files }) => files.length));
    const { ansi, background, foreground, cursor } = terminal;

    const row = (state, branch) => {
      const [label, , ink] = statuses[state];
      return `<li class="row" style="background:${state === "needs" ? sidebar.surface : "transparent"}">
        ${light(state, sidebar)} <span>${branch}</span><b style="color:${sidebar[ink]}">${label}</b>
      </li>`;
    };
    const sample = (parts) =>
      parts
        .map(([index, value]) =>
          index < 0 ? escape(value) : `<span style="color:${ansi[index]}">${escape(value)}</span>`,
        )
        .join("");
    const tile = (state, title, body, index) => `<div class="tile">
      <div class="title" style="background:${index === 0 ? `color-mix(in srgb, ${chrome.surface} 90%, ${chrome.highlight} 10%)` : chrome.surface};color:${index === 0 ? chrome.ink : chrome.muted}">
        <div class="art-layer">${artwork(theme, "tile-header", index)}</div>
        <span>${light(state, chrome)} ${title}</span>
      </div>
      <pre style="background:${background};color:${foreground}">${sample(body)}<i class="cursor" aria-hidden="true" style="background:${cursor}"></i></pre>
    </div>`;

    return `<section class="theme" id="${id}" aria-labelledby="${id}-heading">
      <header>
        <h2 id="${id}-heading">${escape(name)} <small>${base}</small></h2>
        ${count > 1 ? `<label>Artwork <select aria-label="${escape(name)} artwork">${Array.from({ length: count }, (_, i) => `<option value="${i}">${i + 1} of ${count}</option>`).join("")}</select></label>` : ""}
      </header>
      <div class="board" style="--line:${colors.line};--radius:${shape.radius}px;--border:${shape.border}px;--weight:${type.weight};--strong:${type["strong-weight"]};--scale:${type.scale};background:${paint(board)};color:${colors.ink};font-family:${fonts[type.family]}">
        <div class="sidebar" style="background:${paint(sidebar)};color:${sidebar.ink}">
          <div class="top" style="background:${paint(top)};color:${top.ink}"><span class="wordmark">foom</span></div>
          <div class="repo"><b>studio</b><span class="chip"><span style="background:${sidebar["badge-label-fill"]};color:${sidebar["badge-label-ink"]}">PR</span><span style="background:${sidebar["badge-fill"]};color:${sidebar["badge-ink"]}">#1463</span></span></div>
          <ul>
            ${row("working", "render-docs")}
            ${row("needs", "migrate-db")}
            ${row("done", "schema-review")}
            ${row("failed", "browser-tests")}
          </ul>
          <div class="sidebar-art">${artwork(theme, "sidebar", 0)}</div>
        </div>
        <div class="tiles">
          ${tile(
            "working",
            "render-docs",
            [
              [4, "~/src/studio"],
              [-1, " $ pnpm test\n"],
              [2, "✓"],
              [-1, " 142 passed\n"],
              [1, "✗"],
              [-1, " 1 failed · renderer\n\n"],
              [-1, "$ "],
            ],
            0,
          )}
          ${tile(
            "needs",
            "migrate-db",
            [
              [4, "~/src/studio"],
              [-1, " $ pnpm migrate\n"],
              [6, "0042"],
              [-1, " · 3 tables, 2 indexes\n\n"],
              [3, "Apply migration? [y/N] "],
            ],
            1,
          )}
          <div class="empty" role="img" aria-label="${escape(name)} empty board artwork">${artwork(theme, "empty", 0)}</div>
        </div>
      </div>
      <details>
        <summary>Interface and terminal colors</summary>
        <div class="swatches">${["bg", "surface", "line", "ink", "muted", "accent", "highlight", "attention", "done", "failed"].map((key) => `<span><i style="background:${colors[key]}"></i>${key}<code>${colors[key]}</code></span>`).join("")}</div>
        <div class="ansi" aria-label="ANSI colors">${ansi.map((color, i) => `<i title="ANSI ${i} · ${color}" style="background:${color}"></i>`).join("")}</div>
      </details>
    </section>`;
  }

  document.querySelector("nav").innerHTML = themes
    .map(({ id, name }) => `<a href="#${id}">${escape(name)}</a>`)
    .join("");
  document.querySelector("main").innerHTML = themes.map(card).join("");
  for (const theme of themes) {
    const section = document.getElementById(theme.id);
    section.querySelector("select")?.addEventListener("change", ({ target }) => {
      const index = Number(target.value);
      section.querySelector(".empty").innerHTML = artwork(theme, "empty", index);
      section.querySelectorAll(".title .art-layer").forEach((layer, offset) => {
        layer.innerHTML = artwork(theme, "tile-header", index + offset);
      });
    });
  }
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Foom Theme Gallery</title>
<style>
  @font-face { font-family: Geist; src: url("../../src/renderer/fonts/geist.ttf") format("truetype"); font-weight: 100 900; font-display: swap; }
  @font-face { font-family: "Geist Mono"; src: url("../../src/renderer/fonts/geist-mono.ttf") format("truetype"); font-weight: 100 900; font-display: swap; }
  @font-face { font-family: "Archivo Black"; src: url("../../src/renderer/fonts/archivo-black.ttf") format("truetype"); font-display: swap; }
  * { box-sizing: border-box; }
  :root { color-scheme: light dark; --paper: #f3f2f0; --ink: #1c1b23; --quiet: #51505c; --rule: #dad7df; }
  @media (prefers-color-scheme: dark) { :root { --paper: #131219; --ink: #f2eff7; --quiet: #bcb7ca; --rule: #373441; } }
  body { margin: 0 auto; max-width: 1170px; padding: clamp(16px, 4vw, 48px); background: var(--paper); color: var(--ink); font: 15px/1.5 Geist, system-ui, sans-serif; }
  h1 { font-size: clamp(32px, 6vw, 55px); letter-spacing: -.05em; line-height: 1.06; margin: 10px 0; }
  .intro p { margin: 0; color: var(--quiet); }
  nav { display: flex; flex-wrap: wrap; gap: 4px 18px; padding: 18px 0 30px; }
  nav a { color: var(--quiet); font-size: 14px; text-underline-offset: 3px; }
  nav a:hover { color: var(--ink); }
  main { display: grid; gap: 40px; }
  .theme { border-top: 1px solid var(--rule); scroll-margin-top: 16px; padding: 10px 0 0; }
  .theme header { display: flex; gap: 12px; align-items: center; justify-content: space-between; margin-bottom: 9px; }
  .theme h2 { font-size: 23px; letter-spacing: -.025em; margin: 0; }
  .theme small, label { color: var(--quiet); font-size: 12px; font-weight: 400; }
  .theme small { margin-left: 4px; }
  select { font: inherit; margin-left: 3px; }
  .board { min-width: 0; display: grid; grid-template-columns: 235px minmax(0, 1fr); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; font-weight: var(--weight); }
  .sidebar { min-width: 0; display: flex; flex-direction: column; border-right: 1px solid var(--line); }
  .top { padding: 6px 12px; border-bottom: 1px solid var(--line); }
  .wordmark { font: 18px "Archivo Black", system-ui, sans-serif; letter-spacing: -.04em; }
  .repo { padding: 12px 12px 7px; display: flex; justify-content: space-between; align-items: center; font-size: calc(13px * var(--scale)); }
  .chip { overflow: hidden; display: inline-flex; font: 10px "Geist Mono", ui-monospace, monospace; border-radius: var(--radius); }
  .chip span { padding: 3px 5px; }
  .sidebar ul { list-style: none; padding: 0 5px; margin: 0; }
  .row { min-height: 28px; border-radius: var(--radius); display: grid; grid-template-columns: 10px 1fr auto; gap: 7px; align-items: center; padding: 4px 7px; font-size: calc(12px * var(--scale)); }
  .row b { font-size: calc(11px * var(--scale)); font-weight: var(--strong); }
  .light { display: inline-block; width: 8px; height: 8px; flex: 0 0 8px; background: var(--signal); border-radius: 50%; }
  .light.needs { box-shadow: 0 0 0 2px color-mix(in srgb, var(--signal) 44%, transparent); }
  .light.done { background: transparent; border: 2px solid var(--signal); }
  .light.failed { border-radius: 0; }
  .tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding: 8px; }
  .tile, .empty { min-width: 0; border: var(--border) solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .tile { display: flex; flex-direction: column; }
  .title { min-height: 30px; position: relative; padding: 0 10px; display: flex; align-items: center; font-size: calc(12px * var(--scale)); font-weight: var(--strong); }
  .title span { position: relative; display: flex; gap: 8px; align-items: center; }
  pre { min-width: 0; flex: 1; margin: 0; padding: 11px; font: 12px/1.5 "Geist Mono", ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  .cursor { display: inline-block; width: .57em; height: 1.06em; vertical-align: text-bottom; }
  .empty { grid-column: 1 / -1; border-style: dashed; height: 215px; }
  .sidebar-art { min-height: 130px; flex: 1; }
  .empty, .sidebar-art { position: relative; overflow: hidden; }
  .art-layer { position: absolute; inset: 0; }
  .art { position: absolute; inset: 0; pointer-events: none; }
  .intrinsic { container-type: size; display: grid; grid: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; }
  .intrinsic:is([data-anchor="top"], [data-anchor^="top-"]) { align-items: start; }
  .intrinsic:is([data-anchor="bottom"], [data-anchor^="bottom-"]) { align-items: end; }
  .intrinsic:is([data-anchor="left"], [data-anchor$="-left"]) { justify-items: start; }
  .intrinsic:is([data-anchor="right"], [data-anchor$="-right"]) { justify-items: end; }
  details { margin: 6px 0 0; color: var(--quiet); font-size: 12px; }
  summary { cursor: pointer; }
  .swatches { display: flex; flex-wrap: wrap; gap: 8px 14px; margin-top: 6px; }
  .swatches span { display: grid; grid-template-columns: 24px auto; align-items: center; column-gap: 5px; }
  .swatches i { grid-row: span 2; width: 24px; height: 24px; border: 1px solid var(--rule); border-radius: 4px; }
  .swatches code { font-size: 11px; }
  .ansi { display: grid; grid-template-columns: repeat(16, 1fr); gap: 2px; margin: 9px 0; }
  .ansi i { height: 10px; border: 1px solid var(--rule); }
  @media (max-width: 740px) { .board { grid-template-columns: 185px minmax(0, 1fr); } .tiles { grid-template-columns: 1fr; } }
  @media (max-width: 450px) { .board { grid-template-columns: 1fr; } .sidebar { border-right: 0; } .sidebar-art { min-height: 90px; } .empty { height: 145px; } }
</style>
</head>
<body>
<header class="intro">
  <h1>Foom Theme Gallery</h1>
  <p>Twelve user themes with companion terminal palettes.</p>
</header>
<nav aria-label="Themes"></nav>
<main></main>
<script>(${gallery.toString()})(${JSON.stringify(themes).replace(/</g, "\\u003c")});</script>
</body>
</html>
`;

writeFileSync(new URL("./gallery.html", import.meta.url), html);
