# Brand

The direction is **Event Horizon: Eclipse**. It's a black hole with a glowing ring. The flat-then-vertical curve is also the rocket's flight path. The name is a wink at "foom", the hard-takeoff idea.

## Rules

These color rules govern built-in themes and UI code. User themes may override
them with warnings; contrast remains mandatory. File edits that newly weaken
needs-you distinctness in the active theme, or select such a theme, wait for
Allow / Keep it on. In-app Appearance selections are direct. Shapes and text
still communicate every status.

1. **Amber means "needs you" and nothing else.** No amber or orange in the logo, marketing, or decoration.
2. **The black hole is always black** (`#06050B`), in both modes. Only the sky around it changes.
3. **Magenta (redshift) is only for failures.**
4. **Brand violet is for activity and identity**, never for a status that needs action.
5. **Accent is the brand and the working state; highlight is decoration.**
6. **Status never depends on color alone.** Failed is square. Needs you has a steady halo. Exited lights are hollow rings (square outlines for failures); running lights are solid. Shell lights stay neutral except amber Needs you. Output glow uses the light’s own color and only moves for Working agents and running shells, with an eight-second sidebar trace. Reduced motion uses discrete brightness steps without scaling.

## Color

| Token | Dark | Light | Use |
|---|---|---|---|
| `bg` | `#05040A` | `#F3F0FA` | App background |
| `surface` | `#0D0A17` | `#E9E4F5` | Rows, panels |
| `line` | `#251D3F` | `#DDD6EE` | Borders |
| `ink` | `#F4EFFF` | `#14101F` | Text |
| `muted` | `#9D93BD` | `#625A7A` | Secondary text |
| `accent` | `#9B6BFF` | `#5B2BD9` | Brand, working light |
| `accent-deep` | `#7A3CFF` | `#3B1A99` | Brand glow, art |
| `highlight` | Falls back to `accent` | Falls back to `accent` | Decoration: selection, focus, hover, informational text |
| `highlight-deep` | Falls back to `accent-deep` | Falls back to `accent-deep` | Decorative glows and badge hover fills |
| `attention` | `#FFB23E` | `#D98200` | Needs you lights only |
| `attention-ink` | `#FFB23E` | `#8C5000` | Needs you text; readable on the row surface |
| `done` | `#6FE0A3` | `#13804A` | Done |
| `done-ink` | `#6FE0A3` | `#0E6B3C` | Done and GO text; readable on the row surface |
| `failed` | `#FF2E88` | `#D6166E` | Failed only |
| `failed-ink` | `#FF2E88` | `#B0105A` | Failure and NO-GO text; readable on the row surface |
| `hole` | `#06050B` | `#06050B` | The black hole, both modes |
| `badge-label-fill` / `badge-label-ink` | `#3A3060` / `#F4EFFF` | `#4A4263` / `#F4EFFF` | Label half of a data badge |
| `badge-fill` / `badge-ink` | `#1C1632` / `#F4EFFF` | `#D6CFE9` / `#14101F` | Value half of a data badge |

Light mode uses a darker amber so "needs you" still wins against a pale background. The separate text token meets small-text contrast requirements without dimming the attention light. `done-ink` and `failed-ink` do the same for green and magenta text.

Badges and chips use the badge fills and stay neutral: no amber, magenta, or status color. A card outlines at most one thing, such as an agent's signal.

## Interface themes

| Theme | Base | Palette |
|---|---|---|
| Default | System | Eclipse Light/Dark follows the operating system |
| Eclipse Light | Light | Original pale violet surfaces and dark violet accent |
| Eclipse Dark | Dark | Original near-black violet surfaces and bright violet accent |
| High Contrast | Dark | Black surfaces, brighter text and status inks, visible neutral borders |
| Deep Field | Dark | Blue-slate surfaces with cyan highlights and violet brand/working lights |
| Moonlight | Light | Cool slate surfaces with blue highlights and violet brand/working lights |
| Graphite | Dark | Neutral charcoal surfaces with steel highlights and violet brand/working lights |
| Midnight Indigo | Dark | Rich indigo surfaces with a lavender-violet accent |
| Machinist | Dark | Brushed steel, engraved scales and cool highlights |
| Risograph | Light | Warm paper and overlapping blue and teal halftones |
| Sumi | Light | Layered ink-wash ridges and rice-paper surfaces |
| Greenbar | Light | Pale green line-printer paper with tractor-feed holes |
| Contour | Light | Survey-map paper, olive contour lines and blue shorelines |
| Vectorscope | Dark | Green phosphor traces and graticules in a black instrument bezel |
| Bathysphere | Dark | Teal-black water with bioluminescent plankton and sonar rings |
| Night Market | Dark | Cyan and violet neon tubes over violet-black surfaces |
| Clear Margin | Light | High-contrast navy type and strong rules on white, with a single folded corner |
| Overture | Dark | Gathered velvet curtains framing a plum-black stage |
| Herbarium | Light | Cut fern fronds on a pale botanical specimen sheet |
| Twill | Dark | A repeating indigo herringbone weave |
| Lido | Light | Diagonal awning shadows and ripples on an ice-blue pool |
| Plinth | Dark | Stepped concrete forms under cool skylight |
| Counterpoise | Light | A suspended mobile of flat shapes on porcelain |
| Nightjar | Dark | A flock of swept-wing birds against violet dusk |

Themes are complete color-token data, not CSS. `src/shared/interface-theme.d.ts`
defines the original version 1 schema: `{ version: 1, name, base, colors }`. `colors` contains
all 19 required color tokens from `src/renderer/styles/tokens.css`, including `space-ink`;
built-in font tokens stay fixed. The optional `highlight` and `highlight-deep` keys must be
supplied together; older themes fall back to `accent` and `accent-deep`. Names contain 1–40 letters, numbers, spaces, dots, hyphens
or underscores. Every color is an opaque six-digit `#RRGGBB` value. Extra and
missing fields are rejected. `base` must agree with the background's lightness
(white has higher contrast than black on a dark background, and vice versa).

Built-in themes enforce these invariants. User themes retain the contrast checks;
brand hue, reserved-color, distance, base-luminance and hole rules produce warnings:

- `hole` is exactly `#06050B`.
- Attention and attention ink have HSL hues 25–50°; failure and failure ink
  315–345°; accent and accent-deep 245–280°. Each has at least 45% saturation.
  Other tokens may not use the amber 20–55° or magenta 310–350° bands above 20%
  saturation. This keeps status colors out of decoration and preserves violet identity.
- Attention, failure and accent colors are separated pairwise by at least 40
  CIE Lab Delta E 1976 units, using sRGB and a D65 reference white. The same
  minimum applies to attention ink, failure ink and accent. This is Foom's design
  threshold, not a WCAG criterion.
- An explicit highlight is at least 40 Delta E units from attention, failed and done.
  Its deep shade follows the non-status hue restrictions but is not a text color.
- Primary text, muted text, accent, highlight and all three status inks meet **4.5:1** on both
  background and surface. Badge inks meet 4.5:1 on their own fills; space ink meets
  4.5:1 on the black hole. Contrast uses the
  [WCAG 2.2 relative-luminance calculation](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html).
- High Contrast and Clear Margin raise the six text/ink roles to **7:1** and the border token to
  **3:1** against background and surface. Tests enforce this built-in promise.
- Status labels, the Needs you halo and the square Failed light remain visible;
  color is never the only signal. Real-app axe checks cover the board and Settings
  in every built-in theme.

Version 2 theme packages additionally support per-area colors, explicit state colors
bounded shape values, fixed additional areas, allowlisted typography and validated
sRGB gradients; see the [theme format](areas/themes.md#additional-areas-typography-and-gradients-1188).
Typography can use only bundled faces or fixed system stacks. Built-in v2 packages reject every theme and artwork warning.

The Theme menu on Appearance and first run is the only interface choice.
Default follows OS appearance live; fixed themes keep their own base. Changing
interface size preserves the theme. Terminal Colors can be set explicitly. Default follows the interface theme’s
companion palette when available and the interface base otherwise. Native controls follow the resolved base, and
the native window background uses its exact `bg` token.

## Type

| Role | Face | Use |
|---|---|---|
| Display | Archivo Black | Wordmark, headlines. Never in dense UI. |
| Voice | Courier Prime | Taglines, empty states, marketing |
| Interface | Geist, Geist Mono | App UI text; Geist Mono for rows and data |
| Terminal | User-selected monospace family; bundled Hack Nerd Font Mono by default | Terminal output and Settings terminal preview; Geist Mono fallback |

Version 2 themes can set `type.family` to Crimson Pro (`crimson-pro`, book serif), Oswald (`oswald`, condensed sans) or Chivo Mono (`chivo-mono`, monospaced display) for interface text and data rows. Display and Voice stay fixed.

All bundled UI fonts are under the SIL Open Font License. Bundle them with the app. Don't load them from a CDN: the renderer CSP blocks remote fonts, and the app must work offline.

Hack Nerd Font Mono bundles only Regular and Bold from Nerd Fonts. Installed Hack Nerd Font Mono italic and bold italic faces are preferred for italic terminal output; otherwise Chromium synthesizes italics from the bundled faces. The Mono variant keeps Nerd Font icons in one cell. Nerd Font logo glyphs are not used in Foom’s own UI. Font provenance, checksums, and licenses live in `src/renderer/fonts/README.md` and the packaged third-party notices.

## Mark

The in-app wordmark is plain text "foom" in Archivo Black, with no black-hole substitution.

The app icon is a ray-traced Schwarzschild black hole on a dark squircle tile
(an 824 body on a 1024 grid, sky `#160E30` to `#05040A`). Its thin accretion disk
is lensed into the arch over the shadow and the crescent under it, with a crisp
photon ring and Doppler beaming. The camera is rolled −25° and sits 7° above the
disk plane. The disk light uses only the brand violet-to-white ramp, never amber
or orange. Sizes up to 64 px use simplified art: a tighter crop, no disk streaks
and a heavier photon ring. Every size is quantized to 8 bits with a 4×4 Bayer
ordered dither (±½ step on colour, alpha untouched), which removes banding in
the disk glow.

`scripts/icon/` is the master. `blackhole.mjs` traces null geodesics and returns
linear light, shadow coverage and a lens map for other art to reuse. `foom-icon.mjs`
holds the approved parameters and writes `foom-<size>.png` (16–1024), `foom.icns`
and `foom.ico`. Run `node scripts/icon/foom-icon.mjs <directory>` to render a set.
The build renders into `build/icons/`, caching each set by generator source hash
under `.cache/foom-icons/`. Generated images are not committed.

For third-party agent identities, see the [agent-mark research](agent-marks.md):
recommended sidebar fallbacks, official asset sources, permission conditions and
notices for future asset adoption.

## Voice

Calm, a little ominous, amused. Short reasons, no exclamation points.

- "Nothing needs you. Yet."
- "Takeoff was faster than expected."
- "3 agents past the knee."

Mockup: [docs/mockups/brand.html](mockups/brand.html). Only the Eclipse variant was picked.
