# Twelve Foom user themes (#1463)

These installable packs implement the twelve approved designs from the research
spike. The interface themes use Foom's [v2 user-theme format](../../docs/areas/themes.md)
and each has a companion terminal palette. The original built-in design and
follow-up work remain documented below.

## Install

1. Copy an entire theme folder from [packs/themes](packs/themes/) into
   `~/.foom/config/themes/`. Keep `theme.json` and the PNGs together.
2. Copy the matching folder from [packs/terminal-themes](packs/terminal-themes/)
   into `~/.foom/config/terminal-themes/`.
3. In Foom, select the theme in **Settings → Appearance → Theme**, then select
   its **… Terminal** palette in **Settings → Terminal → Colors**.

Open [gallery.html](gallery.html) from this checkout to see the actual pack
artwork and colors. Use the Artwork menu to inspect variants where available.

| Theme | Base | Artwork and implementation notes |
| --- | --- | --- |
| Machinist | Dark | Vernier ring and brushed steel. Four header strips draw the chamfer edges while bevels and header gradients are pending (#1465). The titlebar uses its supported gradient. |
| Bathysphere | Dark | Four plankton fields, sidebar sonar and a dim header. The board uses the supported depth gradient, and the title rests on solid chrome. |
| Vectorscope | Dark | Six graticule traces, a vertical sweep and a fine grid header over a solid bezel. |
| Raden | Dark | Four nacre vines and a fragment strip over solid lacquer. Contain lets the wide vine fill a shallow blank region. |
| Leaded Glass | Dark | Six pane layouts, a lancet sidebar and a narrow pane strip over solid header chrome. The dialog header uses its supported gradient. |
| Night Market | Dark | Five cyan and violet tube clusters, mounting clips and a short header tube over a solid base. The titlebar uses its supported gradient. |
| Risograph | Light | Five pairs of offset ink halftones, with a muted ramp over solid paper in the title. PNG alpha supplies the ink tint. |
| Terrazzo | Light | Three wrapped chip fields and a fine aggregate title strip over solid cement. |
| Azulejo | Light | Four seamless cobalt motifs and a frieze over solid title chrome. The dialog header uses its supported gradient. |
| Contour | Light | Six survey fields and thin title contours over a solid base. The sidebar uses its supported paper gradient. |
| Greenbar | Light | Repeating bands and tractor holes, with a single green bar over the solid tile surface. |
| Sumi | Light | Four ink-wash landscapes, a single ridge in the sidebar and one faint ridge over solid title chrome. |

All twelve use PNGs copied with the user folder while built-in artwork packaging
is pending (#1464). Each companion is selected separately (#1466). Tile-header
art uses bounded opacity and a pack-time contrast check while in-app checking is
pending (#1472). The table describes the solid chrome or bitmap substitutions
for #1465. The packs leave sound, terminal cursor shape and interface zoom to
the existing Settings controls. Terminal selection follows ANSI bright black.

## Rebuild and validate

From the repository root with Node 24 and the repository dependencies installed:

```sh
node spikes/themes/build-packs.mjs
node spikes/themes/check-packs.mjs
node spikes/themes/render-gallery.mjs
```

The build uses [the research palettes](palettes.mjs) and [seeded drawings](draw-art.mjs)
to generate original PNGs locally. The [pack checker](check-packs.mjs) uses Foom's
manifest parser, folder admission rules, bitmap decoder and brand color checks.
It fails on diagnostics, missing companions, stray files and insufficient title
contrast. For artwork it checks the decoder's dominant colors and conservatively
bounds the contrast of primary and muted title ink against every composited
pixel on both focused and unfocused headers.

The historical artwork recipes below describe the built-in proposal. The pack
files define the installed image dimensions, placement and opacity, with some motif
scales and opacities tuned for the gallery and title contrast. The packs use an
adjusted violet accent in Azulejo to keep cobalt and Working distinct,
and strengthen muted title ink where the art needs extra contrast.

## 1. What a theme controls today

Established by reading the validators, not just the docs.

| Surface | Built-in themes | User themes (v2 folder) |
| --- | --- | --- |
| Interface colors | 19 tokens + optional `highlight`/`highlight-deep` pair, **strict version 1 only** | Same 19 + pair, plus `areas`, `states` |
| Brand rules | **Errors**: accent/accent-deep hue 245–280° (sat ≥45%); attention 25–50°; failed 315–345°; every other token outside amber 20–55° and magenta 310–350° above 20% HSL saturation; ΔE76 ≥40 between attention/failed/accent (and inks); explicit highlight ΔE ≥40 from attention/failed/done | Warnings, except contrast |
| Contrast | 4.5:1 for ink, muted, accent, highlight and three status inks on `bg` and `surface`; badge pairs; space-ink on hole. High Contrast is 7:1 | Same, per area and across every gradient segment at 256 points |
| Areas (11) | none | sidebar, tiles, panels, dialogs, menus, titlebar, tile-headers, board, badges, wordmark, dialog-headers |
| Gradients | none | Linear, 2–4 stops, **only** sidebar, board, titlebar, dialog-headers |
| Shape | none | radius 0–12, panel-radius 0–16, border 0–2, shadow 0–1 |
| Type | none (fixed Geist / Archivo Black / Courier Prime) | `family` geist, geist-mono, system, system-mono; scale 0.85–1.25; weight 400–600; strong-weight 500–800 |
| Bitmaps | **none** | Slots `empty`, `sidebar`, `tile-header`; 1–8 files each, PNG/JPEG/WebP ≤4 MiB, ≤8192 px/axis, ≤16 MP; first frame only; opacity 0.05–0.6; fit contain/cover/tile/none; anchor; size 5–100%; random pick per region; dominant-colour ΔE warning vs attention/failure |
| Terminal palette | Separate setting (`terminalTheme`): fg, bg, cursor, `selectionBackground`, 16 ANSI | Separate files: fg, bg, cursor, 16 ANSI; selection is forced to bright black |
| Sounds | Separate setting: four kinds (working loop 1–30 s; done/needs-you ≤1.5 s; refusal ≤0.3 s), recorded OGG only, normalized to −25 dBFS RMS. Not part of any theme | Same, user folder |
| Fonts | Terminal family is a separate setting (default Hack Nerd Font Mono) | Same |

Three consequences shape the whole plan:

1. **A built-in theme today is only 21 colors.** Everything Enlightenment-ish (bevels,
   artwork, gradients, typography) exists only for user themes. Gap **G1** lets built-ins
   be v2 packages with bundled artwork, and is the first work package.
2. **Every built-in keeps a violet working light.** The accent band is 245–280°. Rather
   than fight it, every theme below treats violet as Foom's thread through all twelve,
   and puts its personality in `highlight`, surfaces, areas and art.
3. **Warm materials are mostly forbidden.** Brass, copper, gold leaf, wood, terracotta and
   riso fluorescent pink all sit in a reserved band. Measured with Foom's own math:
   brass `#c9a227` is ΔE 18.6 from attention `#ffb23e`; riso pink `#ff48b0` is ΔE 18.5
   from failed `#ff2e88`. The themes get their warmth from near-neutral surfaces (≤20%
   saturation, or hue nudged to 56–60°) and from artwork that avoids those hues.

## 2. Shared rules for all twelve

- **Attention is untouched in spirit.** Dark themes use `#ffb23e` (ink identical),
  light themes `#d98200` with `#8c5000` ink. Failed stays magenta; some dark themes lift
  it (`#ff4a93`…`#ff5aa5`) only to keep 5.3:1+ on their surfaces. Done is `#6fe0a3` /
  `#13804a` everywhere (Vectorscope explains why).
- **Status never by colour alone.** Unchanged shapes: solid Working, haloed Needs you,
  hollow ring Done, square Failed. Art never sits under status lights or badges (already
  enforced: opaque backings).
- **Artwork avoids amber, orange and magenta entirely**, including in highlights and
  glows. The pipeline treats the bitmap ΔE warning as an error for built-ins (G1).
- **Art opacity defaults low** (0.2–0.35 for empty/sidebar, ≤0.3 for headers). Header art
  sits under the title; G9 adds a measured legibility check.
- **Artwork is code.** Every bitmap comes from a deterministic, seeded generator in a
  proposed `scripts/theme-art/` (the `scripts/icon/` precedent: committed generator,
  `png.mjs` encoder, 4×4 Bayer dither, rendered at build into `build/`, cached by source
  hash, images not committed). No stock images, no image-model output, no traced artwork:
  provenance is the generator source under Foom's own licence, so no new notices.
- **Several variants per slot.** The slot picks randomly among up to eight files, so each
  generator renders 3–4 seeds. Two contour maps or two stained-glass panes side by side
  look different, which is the point of that feature.
- **Sounds are suggestions** until G4. Each theme names bundled sounds that exist today
  (`src/sounds/`) and, optionally, new CC0 candidates that would go through the existing
  manifest/provenance process.
- **Fonts.** Only `geist`, `geist-mono`, `system` and `system-mono` are available. Each
  theme picks one, with scale and weight; G6 tracks the wish list.
- **Companion terminal palette.** Each theme has one (all ANSI chromatic colours ≥4.5:1
  on its background). Until G3 they ship as separate entries in Terminal → Colors.

## 3. Contrast summary

Minimum of the two backgrounds (`bg`, `surface`), WCAG 2.2 ratio. ΔE is CIE76 as Foom
computes it. "Deutan ΔE" is attention↔failed after a Machado (2009) severity-1.0
deuteranopia simulation, the closest pair for the most common CVD. Terminal columns are
foreground and weakest of the twelve chromatic ANSI colours on the terminal background.
All twelve pass the built-in gate (`check-palettes.mjs`).

| Theme | ink | muted | accent | highlight | attention-ink | done-ink | failed-ink | ΔE att↔fail | deutan ΔE | term fg | weakest ANSI |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Machinist | 14.8 | 7.0 | 6.4 | 10.6 | 9.7 | 10.7 | 5.5 | 88 | 61 | 13.7 | 6.2 |
| Bathysphere | 15.4 | 7.8 | 6.2 | 10.0 | 9.2 | 10.1 | 5.5 | 89 | 64 | 15.2 | 7.3 |
| Vectorscope | 17.5 | 8.3 | 6.9 | 9.7 | 10.5 | 11.5 | 5.4 | 91 | 59 | 16.5 | 8.0 |
| Raden | 16.8 | 7.9 | 7.2 | 12.0 | 10.6 | 11.6 | 6.6 | 90 | 67 | 14.9 | 7.2 |
| Leaded Glass | 16.6 | 7.7 | 6.8 | 8.5 | 10.3 | 11.3 | 5.3 | 91 | 59 | 15.7 | 7.0 |
| Night Market | 16.9 | 7.7 | 7.5 | 13.5 | 10.5 | 11.5 | 5.4 | 91 | 59 | 16.3 | 7.3 |
| Risograph | 13.1 | 5.6 | 6.0 | 5.0 | 5.2 | 5.3 | 5.5 | 82 | 59 | 14.8 | 4.8 |
| Terrazzo | 12.5 | 5.2 | 5.8 | 5.3 | 4.9 | 5.1 | 5.2 | 82 | 59 | 13.8 | 4.6 |
| Azulejo | 14.9 | 6.0 | 6.2 | 6.4 | 5.6 | 5.7 | 6.0 | 82 | 59 | 16.4 | 5.3 |
| Contour | 13.2 | 5.7 | 5.9 | 5.2 | 5.2 | 5.3 | 5.5 | 82 | 59 | 14.8 | 5.1 |
| Greenbar | 14.0 | 5.7 | 6.3 | 6.1 | 5.5 | 5.6 | 5.9 | 82 | 59 | 15.3 | 5.7 |
| Sumi | 14.9 | 5.6 | 6.2 | 6.8 | 5.2 | 5.3 | 5.5 | 82 | 59 | 16.1 | 5.7 |

Brand failure is magenta, but under deuteranopia magenta and amber still separate by
ΔE 59–67 in every theme, comfortably more than the 40 the gate asks of normal vision.

## 4. The twelve

Six dark, six light. Each has an interface palette, proposed v2 extras (areas, shape,
type), a terminal palette, artwork per slot, sounds and fonts.

### 1. Machinist — dark

**Concept.** A precision instrument bench: gunmetal, brushed steel, engraved vernier
scales, chamfered edges. This is the theme most directly in the Enlightenment spirit:
bevels and metal, without copying any metal theme's artwork.

**Mood and references.** Micrometers and dividing heads, machinist's scales,
anodized instrument panels, the satin finish of a lathe bed.

**Extras.** Titlebar gradient `#20262d → #191e24 → #14181d` (180°). Tile headers
`#1d2229` with a 1 px top highlight and bottom shadow: the bevel (needs G2). Shape:
radius 3, panel-radius 4, border 1, shadow 0.6. Type: `geist`, scale 1.0, weight 450,
strong 650.

**Artwork.** `tile-header`: brushed-metal strip, 2048×48, 1–2 px horizontal hairlines of
random white/black alpha plus a chamfer line, fit `cover`, opacity 0.3, 4 seeds.
`empty`: engraved vernier ring and scale ticks (120 divisions, majors every 10) in
highlight steel at opacity 0.25, fit `none`, size 45, anchor `bottom-right`. `sidebar`:
brushed field with a half-ring, fit `cover`, opacity 0.3.

**Sound.** Working `quiet-computer`; done `wine-glass-clink`; needs you `service-bell`;
refusal `projector-button`. CC0 candidate: a ratchet click as refusal.

**Interface palette** (`base: "dark"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #0e1114 | #161a1f | #2f3740 | #e8edf2 | #9aa5b1 | #a08cff | #6f55e0 | #b4cde4 | #5d7a96 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #ffb23e | #ffb23e | #6fe0a3 | #6fe0a3 | #ff4a93 | #ff4a93 |

Badges: label `#353d48` / `#e8edf2` (9.32:1), value `#1f252c` / `#e8edf2` (13.12:1).

**Attention check.** Needs you ink 10.54:1 on bg, 9.73:1 on surface; failed ink 6.00 / 5.54; done ink 11.60 / 10.71. ΔE attention↔failed 87.7, attention↔accent 123.4, failed↔accent 67.8, attention↔ink 74.1, highlight↔done 54.7.

**Terminal palette.** Background `#0f1215`, foreground `#d5dde5` (13.69:1), cursor `#a08cff`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1b2026` | `#e8706a` | `#86c991` | `#d9c78a` | `#78a7de` | `#b99aea` | `#72c7cc` | `#c3ccd6` |
| bright | `#55606c` | `#ff9590` | `#aee8b5` | `#efe0ad` | `#a3c7f2` | `#d5bfff` | `#a2e6e8` | `#f2f6fa` |

### 2. Bathysphere — dark

**Concept.** A deep-sea descent seen through a porthole: teal-black water, sonar rings,
bioluminescent plankton drifting in chains.

**Mood and references.** Bathyscaphe logbooks, siphonophores, sonar displays, the blue
glow of dinoflagellates.

**Extras.** Board gradient `#052027 → #03161a → #010a0c` (180°): lighter near the
surface, darker at depth. Shape: radius 8, panel-radius 12, shadow 0.8. Type:
`geist`, scale 1.0, weight 400.

**Artwork.** `empty`: plankton field, radial-glow points (Poisson-disc, 80–120 per
2048² tile) plus 2–3 sine-path chains in highlight-deep, fit `cover`, opacity 0.3, 4
seeds. `sidebar`: concentric sonar rings, anchor `bottom`, opacity 0.3. `tile-header`:
sparse glow points, opacity 0.2.

**Sound.** Working `quiet-computer`; done `soft-kalimba`; needs you `triangle-taps`;
refusal `wooden-clave`. CC0 candidate: a single sonar ping (≤1.5 s) as done.

**Interface palette** (`base: "dark"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #03161a | #082228 | #1a434c | #e3fbff | #8fbac1 | #a38dff | #6a4cf0 | #3ddcf5 | #167f9e |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #ffb23e | #ffb23e | #6fe0a3 | #6fe0a3 | #ff529c | #ff529c |

Badges: label `#174049` / `#e3fbff` (10.46:1), value `#0c2b32` / `#e3fbff` (13.86:1).

**Attention check.** Needs you ink 10.31:1 on bg, 9.21:1 on surface; failed ink 6.12 / 5.46; done ink 11.35 / 10.13. ΔE attention↔failed 88.9, attention↔accent 122.6, failed↔accent 63.2, attention↔ink 78.2, highlight↔done 46.2.

**Terminal palette.** Background `#04161a`, foreground `#cdeff2` (15.18:1), cursor `#3ddcf5`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#0b262c` | `#ff7a78` | `#62e0a2` | `#e3da8a` | `#58aeff` | `#b7a2ff` | `#3fe0e0` | `#bcdfe3` |
| bright | `#46737b` | `#ffa19d` | `#95f4c3` | `#f3eeb4` | `#92ccff` | `#d4c8ff` | `#92f4f1` | `#effdff` |

### 3. Vectorscope — dark

**Concept.** A laboratory oscilloscope: green P31 phosphor trace, graticule, black bezel.

**Mood and references.** Vector displays, XY-mode Lissajous figures, lab bench
instruments.

**The status trap.** With phosphor-green ink (`#dcffe9`), the standard done green
`#6fe0a3` is only ΔE 37 from the ink. Moving done to a yellow-green `#b8f27a` looked
like the fix (ΔE 59 from attention, 97 from the highlight), but under simulated
deuteranopia it lands ΔE 20 from attention amber. The theme keeps the standard done
green and relies on the ring shape and "Done" label, which is exactly what the
status-shape rule is for. Ink stays a pale mint rather than saturated phosphor.

**Extras.** Tile headers `#0b100e` (darker than surface, like a bezel). Shape: radius 2,
border 1, shadow 0. Type: `geist-mono`, scale 0.95, weight 400, strong 600.

**Artwork.** `empty`: graticule (10×8 major, 5 minor ticks) plus one Lissajous figure
`x = sin(a·t + δ)`, `y = sin(b·t)` with a ∈ {2,3,4}, b = a + 1, rendered as a blurred
glow pass under a 1 px core, fit `contain`, opacity 0.3, 6 seeds. `tile-header`:
fine graticule, opacity 0.15. `sidebar`: a vertical sweep trace.

**Sound.** Working `seagate-read-write`; done `toy-glockenspiel`; needs you
`triangle-taps`; refusal `mechanical-buzzer`.

**Interface palette** (`base: "dark"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #060908 | #0d1311 | #24332d | #dcffe9 | #8fb5a1 | #a58bff | #7552f0 | #80bfff | #3a6fa8 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #ffb23e | #ffb23e | #6fe0a3 | #6fe0a3 | #ff2e88 | #ff2e88 |

Badges: label `#22312b` / `#dcffe9` (12.66:1), value `#121c18` / `#dcffe9` (16.20:1).

**Attention check.** Needs you ink 11.13:1 on bg, 10.45:1 on surface; failed ink 5.71 / 5.36; done ink 12.25 / 11.51. ΔE attention↔failed 91.3, attention↔accent 123.3, failed↔accent 72.5, attention↔ink 71.5, highlight↔done 72.4.

**Terminal palette.** Background `#050807`, foreground `#bff5d2` (16.48:1), cursor `#7dffb0`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#0e1613` | `#ff7b72` | `#5ff29a` | `#d8ee7a` | `#6fb4ff` | `#b49cff` | `#5fe6d2` | `#b9dcc8` |
| bright | `#4b6b5c` | `#ffa49c` | `#9dffc2` | `#ecffad` | `#a5d0ff` | `#d2c3ff` | `#9cf7ea` | `#effff5` |

### 4. Raden — dark

**Concept.** Black lacquer with mother-of-pearl inlay. Iridescent shell fragments set in
a vine path on deep oxblood-black.

**Mood and references.** East Asian lacquerware with shell inlay (raden is the craft
term), abalone and nacre sheen.

**Why not gold.** Lacquer's partner is usually gold *maki-e*, but gold is in the amber
band. The theme uses nacre's cool lilac-blue sheen (`#b9cdff`) instead. Surfaces sit at
hue 355–5°, just outside magenta's 310–350° band.

**Extras.** Sidebar gradient `#1a0f0f → #0d0808 → #080505` (160°). Shape: radius 6,
panel-radius 10, shadow 1 (lacquer is glossy). Type: `geist`, scale 1.0, weight 400.

**Artwork.** `empty`: 60–80 irregular 3–5 sided shards along a sinuous vine, fills from
a nacre ramp (`#b9cdff`, `#c9f0ea`, `#d9d0ff`, `#a8e1ff`, `#eef4ff`), each with a thin
inner sheen gradient, fit `none`, size 70, opacity 0.35, 4 seeds. `sidebar`: a
vertical vine. `tile-header`: a few scattered fragments, opacity 0.25.

**Sound.** Working `quiet-computer`; done `wine-glass-clink`; needs you
`wooden-door-taps`; refusal `wooden-clave`.

**Interface palette** (`base: "dark"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #0b0707 | #170e0e | #3d2624 | #f8efed | #b9a29f | #ab8dff | #7550e8 | #b9cdff | #5b74b8 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #ffb23e | #ffb23e | #6fe0a3 | #6fe0a3 | #ff5aa5 | #ff5aa5 |

Badges: label `#3b2624` / `#f8efed` (12.47:1), value `#211514` / `#f8efed` (15.70:1).

**Attention check.** Needs you ink 11.16:1 on bg, 10.57:1 on surface; failed ink 6.93 / 6.56; done ink 12.28 / 11.64. ΔE attention↔failed 90.0, attention↔accent 121.7, failed↔accent 57.3, attention↔ink 68.9, highlight↔done 68.7.

**Terminal palette.** Background `#0c0808`, foreground `#eadcd9` (14.93:1), cursor `#b9cdff`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1d1312` | `#f2766b` | `#8fd19c` | `#e0cf8e` | `#82a9e8` | `#c3a2f2` | `#82d3cb` | `#d4c4c1` |
| bright | `#6a5250` | `#ff9e94` | `#b5ebbf` | `#f2e4b5` | `#adc8f5` | `#dcc6ff` | `#b0ece6` | `#fbf4f2` |

### 5. Leaded Glass — dark

**Concept.** Stained glass at night: jewel panes in sapphire, emerald, violet and ice,
held by thick lead cames. The glossy, colourful Enlightenment theme.

**Mood and references.** Leaded windows, Tiffany-era lamp shades, Voronoi tessellation.
No ruby or amber glass (failure/attention bands).

**Extras.** Dialog-header gradient `#202029 → #14141a`. Shape: radius 4, border 2
(lead lines), shadow 0.5. Type: `geist`, scale 1.0, weight 450.

**Artwork.** `empty`: Voronoi panes (30–40 sites, half-plane clipped), fills from
`#2456c9`, `#1f8a5b`, `#6a3fd0`, `#2a9fb5`, `#c9d7ff`, `#3b2f9e` with a radial
specular sheen, 6 px came strokes `#3b3b45`, fit `cover`, opacity 0.3, 6 seeds.
`tile-header`: 8–10 pane strip, opacity 0.25. `sidebar`: a tall lancet window shape.

**Sound.** Working `quiet-computer`; done `wine-glass-clink`; needs you `triangle-taps`;
refusal `projector-button`.

**Interface palette** (`base: "dark"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #0a0a0c | #131318 | #3b3b45 | #f3f1ff | #a8a5ba | #a78bfa | #7c4dff | #62b6ff | #2456c9 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #ffb23e | #ffb23e | #6fe0a3 | #6fe0a3 | #ff2e88 | #ff2e88 |

Badges: label `#34343e` / `#f3f1ff` (11.04:1), value `#1c1c23` / `#f3f1ff` (15.19:1).

**Attention check.** Needs you ink 11.01:1 on bg, 10.31:1 on surface; failed ink 5.65 / 5.29; done ink 12.12 / 11.35. ΔE attention↔failed 91.3, attention↔accent 120.6, failed↔accent 70.9, attention↔ink 77.0, highlight↔done 77.0.

**Terminal palette.** Background `#0b0b0e`, foreground `#e6e4f2` (15.67:1), cursor `#a78bfa`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#17171c` | `#f2727a` | `#5fd39a` | `#e6d77e` | `#5fa8ff` | `#b392ff` | `#4fd0d6` | `#cfcdde` |
| bright | `#5b5a69` | `#ff9aa0` | `#93ebbd` | `#f4eab0` | `#97c6ff` | `#cfbaff` | `#8ae6ea` | `#f7f6ff` |

### 6. Night Market — dark

**Concept.** Neon glass tubes over a violet-black street. The only theme where the
brand violet is loud, paired with electric cyan.

**Mood and references.** Hand-bent neon, night markets, rain reflections. The tubes are
abstract shapes (arcs, zig-zags, rings), never lettering or real signs. Neon's classic
pink and orange are deliberately absent: they are failure and attention.

**Extras.** Titlebar gradient `#170f2a → #0e0919` (90°). Shape: radius 10,
panel-radius 14, shadow 1. Type: `geist`, scale 1.0, weight 500, strong 700.

**Artwork.** `empty`: 4–6 tubes, each a 6 px blurred glow pass in highlight or accent
plus a 1.4 px near-white core, with mounting clips, fit `none`, size 60, opacity 0.35, 5
seeds. `sidebar`: a vertical tube cluster. `tile-header`: one short tube, opacity 0.2.

**Sound.** Working `cinema-projector`; done `toy-glockenspiel`; needs you
`bicycle-bell`; refusal `lip-pop`. CC0 candidate: transformer hum loop (working).

**Interface palette** (`base: "dark"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #0b0714 | #140e22 | #35284f | #f6f0ff | #ad9fcc | #b48fff | #8a4dff | #3ef0ff | #00a1b8 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #ffb23e | #ffb23e | #6fe0a3 | #6fe0a3 | #ff2e88 | #ff2e88 |

Badges: label `#35284f` / `#f6f0ff` (12.01:1), value `#1d1530` / `#f6f0ff` (15.66:1).

**Attention check.** Needs you ink 11.08:1 on bg, 10.48:1 on surface; failed ink 5.69 / 5.38; done ink 12.20 / 11.53. ΔE attention↔failed 91.3, attention↔accent 119.8, failed↔accent 68.9, attention↔ink 76.7, highlight↔done 41.2.

**Terminal palette.** Background `#0a0612`, foreground `#ece4ff` (16.33:1), cursor `#3ef0ff`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1a1229` | `#ff6b81` | `#4dfba8` | `#f0f27a` | `#5c9dff` | `#c08bff` | `#3ef0ff` | `#d6cdee` |
| bright | `#5c4d7d` | `#ff97a6` | `#8dffc8` | `#f8f9b0` | `#94bdff` | `#d9b8ff` | `#93f7ff` | `#faf7ff` |

### 7. Risograph — light

**Concept.** A zine printed on a stencil duplicator: cream stock, two-ink halftones,
slight misregistration.

**Mood and references.** Riso blue and teal inks, halftone screens, overprint
multiplication. Riso's signature fluorescent pink is absent on purpose (ΔE 18.5 from
failed).

**Extras.** Paper sits at hue 60° (`#f1f1e8`) because cream at 40–54° fails the
reserved-band rule. Tile headers `#e0e0d0`. Shape: radius 0, border 1, shadow 0. Type:
`geist`, scale 1.0, weight 500, strong 700.

**Artwork.** `empty`: two-ink halftone blobs (blue `#0078bf`, teal `#00838a`) with a
1.5–3 px registration offset, dot radius from a radial tone field, fit `none`, size 55,
opacity 0.3, 5 seeds. `tile-header`: a halftone ramp band. `sidebar`: a single halftone
disc anchored bottom. A paper-grain `tile` texture at 0.08 is optional.

**Sound.** Working `portable-typewriter`; done `typewriter-bell`; needs you
`bicycle-bell`; refusal `lip-pop`. CC0 candidate: a drum-rotation loop.

**Interface palette** (`base: "light"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #f1f1e8 | #e7e7da | #cfcfbf | #1b1d3a | #53577a | #5a2fd6 | #3c1aa0 | #00669f | #00838a |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #d98200 | #8c5000 | #13804a | #0e6b3c | #d6166e | #b0105a |

Badges: label `#2c2f55` / `#f1f1e8` (11.24:1), value `#d9d9c8` / `#1b1d3a` (11.46:1).

**Attention check.** Needs you ink 5.67:1 on bg, 5.16:1 on surface; failed ink 6.03 / 5.49; done ink 5.80 / 5.28. ΔE attention↔failed 81.6, attention↔accent 152.4, failed↔accent 82.4, attention↔ink 102.5, highlight↔done 71.1.

**Terminal palette.** Background `#f4f4ec`, foreground `#1b1d3a` (14.80:1), cursor `#5a2fd6`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1b1d3a` | `#c0392b` | `#1d7a4a` | `#7a6a00` | `#0060a8` | `#6a3fc8` | `#00777f` | `#c9c9bb` |
| bright | `#6c6f8c` | `#a8261a` | `#13663b` | `#5e5200` | `#004c86` | `#5225b0` | `#005f66` | `#e7e7da` |

### 8. Terrazzo — light

**Concept.** Polished terrazzo floor: warm grey cement with chips of slate, verde,
bianco, nero and violet stone.

**Mood and references.** Mid-century lobbies, Venetian floors, Memphis-era surfaces.

**Extras.** Board `#e9e6e2`. Shape: radius 10, panel-radius 14, shadow 0.3. Type:
`geist`, scale 1.0, weight 400.

**Artwork.** `empty`: 200–300 chips per 2048² tile, size from a cubic distribution
(many small, a few large), irregular 4–6 sided polygons from `#55606e`, `#5f7f6a`,
`#f7f6f2`, `#2b2a28`, `#8a7fb8`, `#a9a49c`, fit `tile` so it repeats seamlessly
(generator wraps chips across edges), opacity 0.3, 3 seeds. `sidebar`: same, denser.
`tile-header`: fine chips at 0.15.

**Sound.** Working `quiet-computer`; done `soft-kalimba`; needs you `wooden-door-taps`;
refusal `wooden-clave`.

**Interface palette** (`base: "light"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #efedea | #e4e1dc | #cfcac2 | #22201d | #5f5a53 | #5b34c9 | #3d1f94 | #2f5d8c | #1f3f63 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #d98200 | #8c5000 | #13804a | #0e6b3c | #d6166e | #b0105a |

Badges: label `#3d3a36` / `#efedea` (9.68:1), value `#d7d3cc` / `#22201d` (10.89:1).

**Attention check.** Needs you ink 5.51:1 on bg, 4.94:1 on surface; failed ink 5.86 / 5.25; done ink 5.64 / 5.05. ΔE attention↔failed 81.6, attention↔accent 144.5, failed↔accent 76.8, attention↔ink 86.8, highlight↔done 67.5.

**Terminal palette.** Background `#f2f0ed`, foreground `#26231f` (13.75:1), cursor `#5b34c9`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#26231f` | `#b3392f` | `#2e7a4f` | `#7a6510` | `#2f5d8c` | `#6a45c4` | `#2a7377` | `#cfcac2` |
| bright | `#6f6a62` | `#962b22` | `#22623f` | `#5f4e08` | `#224a72` | `#5232a8` | `#1f5c60` | `#e4e1dc` |

### 9. Azulejo — light

**Concept.** Tin-glazed tiles: white glaze, cobalt eight-point rosettes, quarter circles
that join across tile edges.

**Mood and references.** Portuguese and Andalusian tilework, blue-and-white glazes. The
patterns are generated geometry, not copies of any historical tile.

**Extras.** Dialog-header gradient `#eef3fb → #dde7f5`. Shape: radius 2, border 1.
Type: `geist`, scale 1.0, weight 400.

**Artwork.** `empty`: 256 px seamless tile, 16-point star with inner disc and corner
quarter circles in cobalt `#1d4fb8` / `#0f2f80`, fit `tile`, opacity 0.2, 4 different
motifs (star, quatrefoil, interlace, diagonal). `sidebar`: a vertical border band.
`tile-header`: a frieze strip at 0.2. The busiest art of the twelve, so it needs G9.

**Sound.** Working `quiet-computer`; done `wine-glass-clink`; needs you `triangle-taps`;
refusal `wooden-clave`.

**Interface palette** (`base: "light"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #f6f8fb | #eaf0f8 | #cfdbec | #0d1a3a | #4a5a7c | #6a2bd8 | #391a9c | #1d4fb8 | #0f2f80 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #d98200 | #8c5000 | #13804a | #0e6b3c | #d6166e | #b0105a |

Badges: label `#1d3266` / `#f6f8fb` (11.61:1), value `#d8e3f2` / `#0d1a3a` (13.21:1).

**Attention check.** Needs you ink 6.05:1 on bg, 5.61:1 on surface; failed ink 6.43 / 5.97; done ink 6.19 / 5.75. ΔE attention↔failed 81.6, attention↔accent 152.2, failed↔accent 80.7, attention↔ink 106.6, highlight↔done 105.2.

**Terminal palette.** Background `#f8fafd`, foreground `#0d1a3a` (16.38:1), cursor `#1d4fb8`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#0d1a3a` | `#b8322a` | `#1a7748` | `#76660a` | `#1d4fb8` | `#5a33c8` | `#0f6f86` | `#c9d5e8` |
| bright | `#5b6a8a` | `#9a271f` | `#13603a` | `#5b4f06` | `#163e92` | `#4423a8` | `#0a586b` | `#eaf0f8` |

### 10. Contour — light

**Concept.** A survey map: khaki paper, olive contour lines with every fifth line
heavier, a blue water highlight.

**Mood and references.** Topographic sheets, field surveys, orienteering maps. Map
brown would be amber band; contours are olive-grey.

**Extras.** Sidebar gradient `#f3f4ea → #e7e9d8`. Shape: radius 4. Type: `geist`, scale
1.0, weight 400.

**Artwork.** `empty`: marching squares over seeded fBm (4 octaves), 15 levels, index
contour every fifth level at 1.3 px, others 0.7 px, `#6d7457`/`#4d5440`, fit `cover`,
opacity 0.3, 6 seeds so every tile shows a different landscape. `sidebar`: same at
smaller scale. `tile-header`: dense contours at 0.2.

**Sound.** Working `quiet-computer`; done `soft-kalimba`; needs you `bicycle-bell`;
refusal `wooden-clave`.

**Interface palette** (`base: "light"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #f1f2e6 | #e6e8d6 | #cfd2b8 | #1d2116 | #555b45 | #5a35cf | #3d1f96 | #1c6585 | #134a63 |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #d98200 | #8c5000 | #13804a | #0e6b3c | #d6166e | #b0105a |

Badges: label `#3a4030` / `#f1f2e6` (9.50:1), value `#d9dcc5` / `#1d2116` (11.70:1).

**Attention check.** Needs you ink 5.70:1 on bg, 5.17:1 on surface; failed ink 6.06 / 5.50; done ink 5.83 / 5.30. ΔE attention↔failed 81.6, attention↔accent 147.0, failed↔accent 78.8, attention↔ink 85.3, highlight↔done 55.8.

**Terminal palette.** Background `#f3f4ea`, foreground `#1d2116` (14.78:1), cursor `#1c6585`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1d2116` | `#b0392c` | `#2f6f2a` | `#6e6a10` | `#1c6585` | `#6340c0` | `#1f7270` | `#cfd2b8` |
| bright | `#686e58` | `#922d22` | `#245a20` | `#55520a` | `#134e68` | `#4e2ea6` | `#165a58` | `#e6e8d6` |

### 11. Greenbar — light

**Concept.** Continuous-form line-printer paper: pale green bars, tractor-feed holes,
perforated edges. Pairs naturally with the bundled teletype sound.

**Mood and references.** Mainframe printouts, sprocket feed, the rhythm of 3-line bars.

**Extras.** Surface is the green bar (`#e6f0e7`), so rows alternate naturally. Tile
headers `#e6f0e7`. Shape: radius 0, border 1, shadow 0. Type: `geist-mono`, scale 0.95,
weight 400, strong 600.

**Artwork.** `empty`: alternating bands at 3-line pitch plus sprocket holes and a dashed
perforation, fit `tile` (vertical repeat), opacity 0.35, 1 file. `sidebar`: tractor strip
with holes. `tile-header`: a single green bar, opacity 0.3.

**Sound.** Working `teletype`; done `typewriter-bell`; needs you `service-bell`;
refusal `mechanical-buzzer`.

**Interface palette** (`base: "light"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #f8f9f5 | #e6f0e7 | #c9dacc | #1c211d | #526057 | #5b34d1 | #3c1f99 | #24589a | #163a6a |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #d98200 | #8c5000 | #13804a | #0e6b3c | #d6166e | #b0105a |

Badges: label `#2f3a33` / `#f8f9f5` (11.20:1), value `#d4e4d6` / `#1c211d` (12.35:1).

**Attention check.** Needs you ink 6.09:1 on bg, 5.51:1 on surface; failed ink 6.47 / 5.86; done ink 6.23 / 5.64. ΔE attention↔failed 81.6, attention↔accent 148.2, failed↔accent 79.5, attention↔ink 88.4, highlight↔done 79.8.

**Terminal palette.** Background `#fbfcf8`, foreground `#1f2420` (15.31:1), cursor `#24589a`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1f2420` | `#b3362b` | `#24703f` | `#716410` | `#24589a` | `#6238c2` | `#1d6f73` | `#c9dacc` |
| bright | `#66736a` | `#952a20` | `#1a5a31` | `#574d08` | `#18427a` | `#4c27a6` | `#14585b` | `#e6f0e7` |

### 12. Sumi — light

**Concept.** Ink wash on rice paper: layered mountain ridges fading into mist, nearly
monochrome. The quietest theme.

**Mood and references.** Ink-wash landscape painting, brush and inkstone, negative
space.

**Extras.** No areas. Shape: radius 2, border 1, shadow 0. Type: `system`, scale 1.0,
weight 400. Terminal cursor is ink black, not violet.

**Artwork.** `empty`: 3–5 ridgelines from 1D fBm, each layer darker and lower, with a
vertical mist gradient, fit `cover`, anchor `bottom`, opacity 0.25, 4 seeds. `sidebar`:
a single tall ridge. `tile-header`: one faint ridge at 0.12.

**Sound.** Working `quiet-computer` at low volume; done `soft-kalimba`; needs you
`wooden-door-taps`; refusal `wooden-clave`.

**Interface palette** (`base: "light"`; hole `#06050b`, space-ink `#f4efff` as everywhere)

| `bg` | `surface` | `line` | `ink` | `muted` | `accent` | `accent-deep` | `highlight` | `highlight-deep` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #f3f3ef | #e8e7e2 | #d2d0c9 | #151412 | #5c5954 | #5636c4 | #3a2090 | #3d4f63 | #26313f |

| `attention` | `attention-ink` | `done` | `done-ink` | `failed` | `failed-ink` |
| --- | --- | --- | --- | --- | --- |
| #d98200 | #8c5000 | #13804a | #0e6b3c | #d6166e | #b0105a |

Badges: label `#2a2926` / `#f3f3ef` (13.08:1), value `#dcdbd5` / `#151412` (13.27:1).

**Attention check.** Needs you ink 5.79:1 on bg, 5.20:1 on surface; failed ink 6.15 / 5.53; done ink 5.92 / 5.32. ΔE attention↔failed 81.6, attention↔accent 142.2, failed↔accent 75.9, attention↔ink 91.3, highlight↔done 55.6.

**Terminal palette.** Background `#f5f5f1`, foreground `#1a1917` (16.07:1), cursor `#1a1917`.

| | black | red | green | yellow | blue | magenta | cyan | white |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| normal | `#1a1917` | `#a8352c` | `#2f6b40` | `#6b6012` | `#34507a` | `#5c3fae` | `#2c6a6c` | `#cfcdc6` |
| bright | `#6b6862` | `#8c2a22` | `#255634` | `#524a0c` | `#263d5e` | `#472f8f` | `#215254` | `#e8e7e2` |

### Rejected candidates

| Candidate | Why not |
| --- | --- |
| Darkroom (red safelight) | Passes the gate (safelight `#ff4b3a` is ΔE 48.6 from failed), but under simulated deuteranopia it lands ΔE 20.8 from attention amber. Red decoration also reads as error. |
| Brass Orrery / Steampunk | Brass `#c9a227` is ΔE 18.6 from attention and inside the reserved band. |
| Illuminated manuscript | Depends on gold leaf and vermilion. |
| Celadon | Lovely crackle glaze, but its jade sits too close to done green; Greenbar covers pale green. |
| Phosphor amber terminal | Amber is attention. |
| Kilim / terracotta | Ochres and madders are reserved hues. |

## 5. Gaps

Value and cost are relative (cost is agent time plus CI and review load). Filed gaps
link to their issues.

| # | Gap | Value | Cost | Filed |
| --- | --- | --- | --- | --- |
| G1 | Built-in themes as v2 packages with bundled artwork, strict (warnings are errors) | High: nothing in this plan works without it | Medium | #1464 |
| G2 | Bevels and tile-header gradients: allow `gradient` on `tile-headers` and `panels`; add `shape.bevel` (0–2 px light/dark edge derived from the area palette) | High: the Enlightenment look | Low | #1465 |
| G3 | Companion terminal palette: an interface theme names a terminal palette; terminal Default follows it | High: themes otherwise half-apply | Low–medium | #1466 |
| G4 | Theme sound sets: a theme suggests four sounds; one explicit "Use theme sounds" action, never automatic | Medium | Medium | #1467 |
| G5 | `selection` key for user terminal palettes (today forced to bright black) | Medium | Low | #1468 |
| G6 | More bundled OFL typefaces selectable by `type.family` (a serif, a condensed grotesk, a pixel/terminal face) | Medium | Medium (size, notices, CSP-safe bundling) | #1469 |
| G7 | Theme previews in the Theme menu (swatch strip + artwork thumbnail); twenty built-ins need it | Medium | Low–medium | #1470 |
| G8 | Artwork blend mode (`multiply` on light, `screen` on dark) so paper and ink textures tint rather than wash | Medium | Low | #1471 |
| G9 | Text-on-artwork legibility: measure title ink against decoded tile-header art (luminance percentile per region) and fail or reduce opacity | High: safety for G1 | Low–medium | #1472 |
| G10 | Terminal cursor style (block, bar, underline) and blink as settings; themes may suggest | Low–medium | Low | #1473 |
| — | Animated artwork (APNG/animated WebP) | Low: motion competes with Working glow and Needs you | High (reduced motion, CPU, decoder) | Not filed |
| — | Per-tile window-frame chrome | Low beyond G1+G2 | High | Not filed |
| — | Per-theme status-light glyphs | Negative: status shapes are a fixed accessibility contract | — | Not filed |
| — | Wordmark artwork | Brand: the wordmark is plain text | — | Not filed |

## 6. Codex work breakdown

Three theme PRs instead of twelve, to save CI. Each package names its gaps.

### WP0 — Built-in theme packages and art pipeline (G1, G9, G3)

- Built-in themes may be v2: areas, gradients, shape, type, images. Validation is the user
  gate with every warning promoted to an error, plus the existing built-in invariants.
- `scripts/theme-art/<theme>.mjs` generators with a shared seeded PRNG, noise, Voronoi
  and PNG helpers reusing `scripts/icon/png.mjs` (Bayer dither, 8-bit). Build renders into
  `build/theme-art/<theme>/` cached by generator source hash; images are not committed.
- Packaged resources carry the PNGs; main loads them through the existing decoder and
  `foom-theme://bitmap` handler. No new CSP source, scheme or IPC channel.
- G9 legibility check runs in the decoder for tile-header art.
- Companion terminal palette field (G3).
- A screenshot fixture: per built-in theme, board with four status rows, two tiles and an
  empty region at 1600×1000, 2× scale, under Xvfb.
- **Acceptance:** one sample built-in (a placeholder, not one of the twelve) renders art in
  all three slots; the bitmap ΔE warning fails a built-in build; G9 rejects a deliberately
  unreadable header; generators produce byte-identical PNGs across two runs; package size
  delta reported; real-app axe check on the board passes for the sample.

### WP1 — Bevels and tile-header gradients (G2)

Small, independent. **Acceptance:** gradient on `tile-headers` and `panels` validated at
256 points per segment like the others; `shape.bevel` 0–2 renders a derived 1 px light
and dark edge; user-theme docs updated; screenshot of a bevelled header.

### WP2 — Batch A: light, quiet art (Sumi, Greenbar, Contour, Risograph)

Low-contrast textures prove the pipeline on light bases. **Acceptance per theme:**
palette exactly as `palettes.mjs` and passing `check-palettes.mjs`; terminal palette
added to Terminal → Colors (or as companion after G3); generators with ≥ the listed
seeds; screenshots in both the board fixture and Settings → Appearance; axe passes;
no attention/failure ΔE warning on any art file; brand.md theme table updated.

### WP3 — Batch B: dark instruments (Machinist, Vectorscope, Bathysphere, Night Market)

Needs WP1 for Machinist's bevel. Vectorscope's done-versus-ink separation gets
an explicit screenshot in the PR description. Same acceptance as WP2.

### WP4 — Batch C: dense art (Leaded Glass, Raden, Terrazzo, Azulejo)

The busiest artwork; land after G9 has been proven by WP2–WP3. Same acceptance as WP2,
plus a G9 report for every header variant.

### WP5 — Sound sets (G4), optional

After the themes ship. New CC0 candidates go through the existing manifest process;
each theme's suggested set is reviewed by ear.

**Recommended order:** WP0 → WP1 → WP2 → WP3 → WP4, with G5, G7, G8 and G10 as
independent small PRs whenever CI is free, and WP5 last.
