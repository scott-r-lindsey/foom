# Themes

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/settings.md).

## Custom theme files (#205)

Main creates `~/.foom/config/themes/` for interface themes and
`~/.foom/config/terminal-themes/` for terminal palettes, alongside sounds.
`shared/theme-files.ts` is the platform-neutral parser for main and the offline
`foom config validate` command. Interface files contain exactly
`{ "kind": "theme", "name": "…", "base": "light" | "dark", "colors": { … } }`.
Colors require the original 19 interface tokens; `highlight` and `highlight-deep`
are optional only as a pair. Contrast remains mandatory. User themes report
brand-policy deviations as warnings; version 2 extensions and approval rules are
defined below. Built-in themes retain their strict validation.

Terminal files require `{ "kind": "terminal-theme", "name": "…",
"background": "#rrggbb", "foreground": "#rrggbb", "cursor": "#rrggbb",
"ansi": [16 colors] }`. ANSI order is black through white, then bright black
through bright white. An optional `selection` key sets the selection background
in terminals and the Settings preview. It defaults to ANSI bright black (`ansi[8]`).
Like built-in terminal palettes, arbitrary ANSI colors are permitted. Interface status hue and contrast
rules do not apply to terminal output. Every color in either format is an opaque
six-digit hex value. Names are 1–40 letters, numbers, spaces, dots, underscores
or hyphens, with at least one nonspace character. Unknown keys, including `id`,
reject the whole file; files cannot choose or replace a built-in ID.

Each theme lives in one direct subfolder of its catalog, with a required
`theme.json` and any artwork or suggested recordings alongside it. The manifest name must match exactly,
including on case-insensitive filesystems. For example, use
`themes/night-sky/theme.json` or `terminal-themes/night-shell/theme.json`.
Copy the whole folder to share it. Image names can repeat across different folders.
Folder names are at most 100 Unicode code points, start with a letter, digit, underscore or
hyphen, and can also contain spaces and dots. A trailing dot, space or `.json`
suffix is reserved. Selections use `user:<folder>`. Renaming the folder gives it a
new selection and approval identity. Legacy flat JSON files are refused outright
with `theme-folder-required` (“Theme must be a folder containing theme.json.”).
Foom leaves those files in place. A saved legacy ID can still be read from
settings and resolves to Default.

Each catalog admits up to 50 theme folders and inspects at most 512 directory
entries plus an overflow check. Each theme folder has a 50-entry limit including
`theme.json`, artwork and any other entries, including invalid or hidden ones.
Exceeding a limit refuses the corresponding folder or catalog whole. Subfolders
inside a theme and linked or redirected directories are refused. JSON files are
limited to 64 KiB. Main reads through open descriptors, checks regular-file type
and size, and rechecks file and directory identities. Main also inspects the
theme folder again after each manifest read and refuses changes to its structure.
Config finishes the folder inspections and rechecks catalog admission before
applying the palettes together. The theme library rechecks both the admitted
folders and their catalogs before publishing a reload. Config reports a missing manifest while
its theme folder remains present. The theme library can read
a manifest symlink when its resolved target is a regular file directly inside that
theme folder. A dangling symlink or one that points outside the folder or to a
directory causes Foom to refuse the whole theme. Both runtime and offline
validation refuse hard links anywhere in the theme folder.
The config scanner and [offline validator](console.md) refuse file links they
encounter. The production picker passes manifests through the config scanner and
reports a linked manifest as `unsafe-file`. Artwork has its own stricter link rules below.
The read descriptor closes before parsing or waiting for the config approval queue,
so a queued restore never waits behind a reader holding its rename target open.
Non-recursive watchers cover the config root, both catalogs and each admitted
direct theme folder. A watch on the parent of the config root rebinds those
subscriptions when the root is replaced. Scans retain subscriptions to unchanged directory identities
so pending notifications survive reloads (#1215). Parent notifications discover
added folders, rebind replaced directories and close watches on removed folders.
Config owns the subscriptions and forwards theme notifications, including artwork
removal, to the theme library. Both debounce for 250 ms and reload serially.
Config also notifies the library after attaching new watches so a manifest copied
before the child watch was installed appears in the picker. Config closes all
subscriptions on shutdown.
Diagnostics name the theme folder and file, JSON path and fixed reason code.
Parsed palettes and bounded diagnostics contain no absolute paths or raw file contents.
They never echo parser exception messages or arbitrary unknown property names.

Main keeps the last good palette for a rejected manifest edit during the current
session. A missing manifest or a structurally refused folder disappears from the
catalog. Invalid or missing selections after restart use Default without
overwriting the saved ID and recover when a valid file
returns. Built-ins precede custom themes; colliding names gain “(custom)”.
`theme:list` and `theme:open-folder` validate the owning top frame and exact argument
counts. Open accepts only the enumerated theme kind and chooses the folder in main.
Catalog changes publish the `settings` view and retain legacy `setup:changed`
broadcasts; native backgrounds, interface tokens,
terminal views and the headless terminal host receive the resolved colors. The
sandboxed preload adds no runtime imports. The board CSP permits the narrow
[bitmap source](#decorative-bitmaps-1189).

## User interface themes version 2 (#246)

User theme files accept `{ version: 2, name, base, colors, areas?, states?, shape?, type?, images?, terminalPalette?, sounds? }`
with optional `kind: "theme"`. Legacy kind-based files and version 1 remain valid;
built-ins may use either version. Terminal theme files use their own format above.
The global colors and optional paired highlight colors remain required as before.
Every nested object has exact keys, colors are opaque six-digit hex, files are at
most 64 KiB, and no file data becomes a selector or raw CSS.

Areas override a subset of colors: sidebar on `.sidebar-shell`, tiles on
`.tile-area` and `.terminal-tile` chrome (terminal content retains its independent
palette), panels on `.row-menu.sidebar-panel` (including tile panels), dialogs on
Settings, preflight and confirmation/dialog roots, menus on row menus/submenus and
the wordmark popup and the shared Theme/Colors menus. The transparent wordmark trigger inherits its surrounding palette. Portal roots get their own area variables. Raised colors derive
at each root from its effective palette. State colors override selected, hover,
focus and scrollbar colors; omitted values retain existing derivations. Shape
supports radius 0–12 px, panel-radius 0–16 px, border 0–2 px and shadow 0–1.
Optional `shape.bevel` sets the width of inset edges to 0, 1 or 2 px. The top and
left edges lighten the area's surface color, and the bottom and right edges
darken it. Bevels apply to occupied tile headers, panels and dialog headers.
Omitting bevel or setting it to 0 preserves the existing paint and geometry.
Panel radius inherits an explicit control radius when omitted. Existing
per-element radius fallbacks preserve built-in geometry; circles and
intentional zeros remain literal.

About, its note and the first-run and replay launch sequences use the built-in
Eclipse Dark palette and default typography and shapes. License and notice
dialogs use the selected theme.

Contrast below 4.5:1 rejects the whole file, retaining the last good theme. It is
checked globally and against every area's effective bg/surface for ink, muted,
accent, highlight and status inks, plus badge and space-ink pairs. Brand hue,
reserved-color, color-distance, base-luminance and hole deviations are warnings.
Warnings contain a filename, fixed JSON path, fixed reason and warning severity.
Settings → Appearance groups palette and bitmap warnings by theme folder in
one collapsed disclosure per warned theme. Its summary shows the theme name
and warning count. Main identifies the active user theme in the catalog for the
“Applied” marker. Each expanded entry shows the filename, JSON path and reason.
Applied warnings follow the approved palette and the artwork currently displayed
while a palette edit waits for approval. Artwork errors follow the current bitmap
state, including when the theme JSON is rejected. The catalog lists the applied theme's
diagnostics first. It reports file rejections from the bounded directory scan
and groups them in a separate collapsed disclosure. An inactive theme whose file
is rejected shows only its file rejection. The disclosures show up to 100 details
each, with the full count in the summary and the omitted detail count in the list.
Rejected files count separately even when their displayed names coincide.
Config uses the original filename bytes to distinguish lossy display labels.
Multiple diagnostics for the same artwork file count once.
The offline CLI still prints its warnings with exit status 0.
Parser exceptions and file contents never travel to the renderer.

Both the config scanner and theme library pass through a serialized main-owned
approval gate. An edit to the active theme's file holds the palette when it adds
an attention conflict or brings an already conflicting pair closer together.
A conflict is a color pair within ΔE 40 of attention, globally or in an area.
Pairs are compared individually. Selecting a warned
theme through settings.json also holds. Inactive themes, hue-only warnings and
direct Appearance selections of the exact offered version do not hold. If the
file changed since it was offered, Appearance refuses the save and asks the user
to choose again after the list refreshes. Attention distinctness includes
separation from readable ink as well as failure, accent, highlight and done.

The profile keys approval per folder by a digest of the normalized colors the
attention check uses. This includes global colors, effective area overrides,
gradient stop colors and area scrollbar colors. Selecting the offered palette
in the Theme menu or choosing Allow for a held theme change records the digest
and each conflict's distance. Safe edits and external selections can apply live
without writing a theme approval. On restart or reload, the same folder's
palette can use any subset of its saved conflicts at the approved distances or
farther apart. Without saved conflict distances, a warned palette needs a
matching digest on restart. Missing files and folders retain their approvals.
The profile keeps the 100 most recently approved palettes by folder.

With the normalized digest, artwork, placement and version changes preserve
approval across restarts. Foom also recognizes older digest formats when the
loaded theme verifies against the original recorded digest for the same folder.
The next explicit approval saves the normalized digest. Foom discards legacy
flat-file approvals before applying the folder approval limit.
Active selections display the accepted palette from the first window, including
while artwork decodes. A held
palette edit leaves the approved colors in use and applies the new artwork as it
becomes available. Allow verifies the proposal digest and current bytes before
recording approval. Keep it on restores the approved base and colors (including
area and state palettes) from this session and preserves other saved edits,
including artwork.
The writer stages the replacement manifest in the config root so a concurrent
picker still sees the same number of entries in the theme folder.
When there is no approved palette in this session, Keep it on preserves the
saved theme selection and uses Default colors. Foom dismisses that proposal for
the current session and applies the saved theme when its colors pass review.

## Additional areas, typography and gradients (#1188)

Version 2 adds these fixed area keys; file data never supplies selectors:

| Key | Fixed renderer roots |
| --- | --- |
| `titlebar` | `.board-top` (the sidebar title bar; there is no separate native tab bar) |
| `tile-headers` | `.tile-title`, separately from tile bodies |
| `board` | `.board-terminal` and `.tile-area`, including the empty board |
| `badges` | `.panel-chip`, `.host-chip`, `.pull-request` |
| `wordmark` | `.wordmark` |
| `dialog-headers` | `.panel-header`, dialog headers and trusted confirmation `.dlg-head` |

Each area's colors merge with the global palette and receive the existing contrast,
derivation and attention checks. Omitted new areas inherit their enclosing area.
Area roots reset derived raised/hover tokens, including portaled panel and menu
roots. Every area can specify `scrollbar`, an opaque hex color overriding the global
scrollbar state at that root; terminal scrollbars and terminal output stay independent.
Scrollbar colors and gradient stops participate in attention-distance warnings and
the existing approval comparison. Palette roots explicitly bind text to their local
ink, including trusted confirmation headings; inheriting the body's computed text
color would bypass those tokens.

Transparent `wordmark` and `badges` roots do not paint their own bg/surface. Their
rendered inks are therefore also checked against their fixed parent contexts:
wordmarks on global, sidebar/titlebar and dialog paints; badge text on sidebar,
panel, dialog and dialog-header paints. These checks include every parent gradient
stop and 256 points per segment, even when the child itself has no gradient. A
white wordmark over a white titlebar rejects despite a readable dark global
background. Theme validation checks the wordmark area's space ink against the
theme's global hole.
Opaque area roots retain their own effective-palette checks.

Optional `type` has only `family` (`geist`, `geist-mono`, `crimson-pro`,
`oswald`, `chivo-mono`, `system`, `system-mono`),
`scale` (0.85–1.25), `weight` (400–600), and `strong-weight` (500–800). These select
fixed bundled/system stacks and bounded interface text sizes/weights. Display and
voice faces stay bundled. Terminal font family/size and Chromium interface zoom are
independent. Omitted fields preserve existing typography.

Optional `gradient` belongs inside an area beside its colors and requires an
explicit opaque solid `bg` fallback. It has exactly `angle` (finite number 0–359)
and `stops` (2–4 `[opaqueHexColor, percent]` tuples, strictly increasing finite
percentages in 0–100). Only `sidebar`, `board`, `titlebar`, `tile-headers`,
`panels` and `dialog-headers` accept it. Other areas, including terminal tile
content, reject it with the fixed `gradient-not-allowed` reason. Foom constructs a linear CSS gradient with explicit
`in srgb`; no CSS, URLs, file names or fonts from files are accepted. The solid
palette still derives raised, selected and hover colors. Tile header gradients
use the same paint when focused or arriving. Status lights, badges, tile menu
triggers and tile controls use solid backings over the gradient. Status chips
over panel gradients use the effective solid surface.

Every stop must contrast at least 4.5:1 with each effective ink (ink, muted, accent,
highlight and the three status inks). In addition, every adjacent segment is checked
at 256 evenly spaced points, including its endpoints, with unrounded sRGB channel
interpolation and WCAG luminance. Stop checks and same-side luminance alone are
insufficient: red `#ff0000` to green `#009400` both exceed 5.2:1 on black but the
interior falls below 3:1. Such gradients, and straddling gradients, reject the whole
edit and preserve the last good theme. Tile-header focus outlines must contrast
at least 3:1 against every sample. Bevels move the outlines inward, so the focus
color must also meet 3:1 against the solid tile-header surface when a gradient
and bevel are both present.

The existing preload projections validate and copy these bounded data fields on
existing channels. No capabilities, channels, runtime imports, CSP or asset
permissions are added. Built-in packages use the same v2 parser and reject every warning in addition to enforcing the built-in palette rules.

## Theme menus (#878)

Appearance owns the interface Theme menu and its folder/status/errors; Terminal
owns Colors and its folder/status/errors and terminal preview. Built-ins precede
user entries below a divider. The first-run rail shares the interface menu without
folder controls, the separate status preview or the custom-theme hint. Default uses the existing
`follow` ID: interface Default follows the OS live, terminal Default follows the
resolved interface theme’s companion palette when available and its base otherwise. See [migration](settings.md#settings-and-setup).

Each interface menu row shows a 48 × 24 CSS pixel preview beside the background,
surface, accent, highlight (falling back to accent), Needs you, Done and Failed
swatches. Built-ins with artwork use bundled thumbnails of the first `empty`
image. User themes can only show artwork available in the active snapshot.
Without artwork, the preview draws a tile using the theme’s background, surface,
border, two text colors and accent working light. When a fixed theme is selected,
the Default tile and swatches show Eclipse Light above Eclipse Dark. When Default
is selected, both follow the system appearance. Previews are decorative and
leave the name and keyboard search unchanged.

While interface Default is selected, it displays its live resolved name in both
the closed picker and menu row: `Default · Eclipse Light` / `Default · Eclipse Dark`
(including first run). With a fixed interface theme selected, the row reads only
`Default`: Chromium media follows the fixed base, and Electron 44 has no independent
OS appearance API on every platform. Terminal Colors shows the resolved palette name, such as `Default · Machinist Terminal`
or `Default · Foom Light`. A v2 interface theme can set `terminalPalette` to a
built-in terminal ID or a custom `user:<folder>` from the sibling
`terminal-themes` catalog. Built-in packages reference built-in palettes.
When a reference is absent or unavailable, Default uses Foom Light or Foom Dark
from the resolved interface base. Explicit terminal choices keep their existing behavior.
Both pickers read native appearance through a React external-store subscription
that rechecks after installing its listener, so an update between render and
subscription cannot leave the Default label or preview stale (#1219).
Terminal font and font size use the same labeled keyboard menu as Theme and Colors.
All four menus support arrow keys, Home/End, Escape and returning focus to the picker.
Printable keys open the menu and focus a case-insensitive prefix match, including
numeric sizes. Repeated letters cycle matches; a 700 ms pause or reopening the menu
starts a new prefix. Typing moves focus; Enter commits the choice.
The custom-theme hint sits directly beneath its picker, before folder status.
Terminal has no text-size helper line.

## Suggested sounds (#1467)

Version 2 interface themes may include `sounds`, an object keyed by any of
`working`, `done`, `needs-you` and `refusal`.

```json
{
  "sounds": {
    "done": { "source": "builtin", "file": "typewriter-bell.ogg" },
    "refusal": { "source": "user", "file": "soft-tap.wav" }
  }
}
```

A `builtin` choice must name a recording listed for that kind in Foom’s bundled
sound manifest. Built-in themes accept only that source. In a user theme,
`user` names a direct regular file beside `theme.json`, with no file links. It
shares the theme’s 50-entry budget and follows the existing [sound rules](sound.md)
for filename, format, size, duration, and playback loudness. Offline validation
checks the referenced local file, header and duration. Missing files and files
that fail audio validation use the usual playback fallback. Theme folder safety
checks still apply.

Settings → Sound offers **Use theme sounds** when the active interface theme
has suggestions. The action saves ordinary choices for the suggested kinds. A
folder-local choice is stored with the source `user:<folder>` and its filename,
so it continues to refer to that file across theme switches and restarts.
Omitted kinds retain their settings. If a suggested Needs you recording
duplicates the resulting Done or Refusal choice, the current Needs you choice
is kept. Done and Refusal suggestions that duplicate that retained choice are
skipped.

## Decorative bitmaps (#1189)

Version 2 theme files can include an `images` object with three slots.

| Slot | Paint region |
| --- | --- |
| `empty` | Each blank tile region, the whole empty board, and each gap between tiles |
| `sidebar` | Blank space below the repository controls in the expanded sidebar |
| `tile-header` | Each occupied tile’s title bar inside the board |

A slot takes one to eight entries in `files`. Each entry is a direct filename
or an object with `file` and optional placement overrides. The singular
`"file": "one.png"` is also accepted at slot level. For example:

```json
{
  "images": {
    "empty": {
      "opacity": 0.3,
      "blend": "multiply",
      "fit": "cover",
      "files": [
        "stars.webp",
        { "file": "orbit.png", "fit": "none", "anchor": "bottom", "size": 25, "opacity": 0.6, "blend": "normal" }
      ]
    }
  }
}
```

Slot values are defaults for each piece. Opacity is 0.05–0.6 and defaults to
0.25. Blend defaults to `normal` and also accepts `multiply` to darken the
background or `screen` to lighten it. An entry can override its slot’s blend.
Fit defaults to `contain` and also accepts `cover`, `tile`, and `none`.
With `none`, the image stays at its natural size until it needs to shrink to
fit. The optional `size` caps both dimensions to 5–100 percent of the region’s
smaller dimension and applies only to `none`. Anchor defaults to `center` and
also accepts a side or a corner such as `top-right`. Each region or header
randomly chooses a decoded entry with its placement and keeps it through
resizes, layout changes and placement edits while the region and file contents
remain available. When a slot references the same file more than once,
unchanged placements retain their identity when another reference is removed.
Gutter artwork shows through the existing tile padding along the split, leaving
tile dimensions and borders unchanged. It moves with the tile bounds during
animated resizing and updates immediately during pointer drags or with reduced motion.

For one release, `board` and `gutter` each emit a warning and map to `empty`.
An explicit `empty` takes precedence. With both legacy slots, Foom takes up to
eight distinct entries in board-then-gutter order, each with its own placement.

Artwork applies automatically. The disposable decoder contains decoding risk,
and placement limits bound spoofing by agent-written art. All artwork ignores
pointer events. Dialogs, trusted confirmations, the approval queue, the decisions
stepper and terminal text have no art. Tile menus, window controls, status lights
and badges have opaque backings. Palette edits that weaken attention distinctness
still require **Allow / Keep it on**.

Bitmaps share the 50-entry budget of their own theme folder. Filenames are limited to 100 ASCII
letters, digits, spaces, dots, underscores and hyphens, starting with a letter,
digit, underscore or hyphen, and ending in PNG, JPEG/JPG or WebP. Path separators
and two consecutive dots are forbidden. Subfolders,
symlinks and hard links are refused. Main reads through the theme library’s
descriptor and identity checks, up to 4 MiB per file. The disposable
[image decoder](terminals.md#image-paste-937) sniffs and verifies PNG, JPEG and WebP,
limits dimensions to 8,192 pixels per axis and 16 million pixels per image,
and encodes the oriented first frame as a metadata-free PNG of at most 4 MiB.
Transparent PNG and WebP artwork retains its alpha.
It samples the three most prevalent alpha-weighted color buckets and reports a
warning within ΔE 40 of a relevant attention or failure color. Empty artwork
checks the global, board, tiles and tile-header palettes. Tile-header artwork
uses `tile-headers`, then `tiles`, then the global palette. An explicit
decoder refusal is cached for identical bytes. For empty
art and tile headers, the decoder retains the lightest and darkest value of
each sRGB channel at each alpha across the source. The bitmap loader blends
these bounds using the selected mode and composites them at the configured opacity.
It uses the effective background paints, including focused headers and sampled
tile-header and board gradient colors.
It checks text contrast against the resulting luminance range so even small regions that a
crop can magnify contribute to the check. A bound below 4.5:1 produces
`image-contrast`. A timeout or premature exit can
retry on a later refresh after a one-second cooldown. The loader schedules no
automatic retry.

Foom begins decoding after the first window loads. Artwork for the active theme
loads independently of config reviews and Settings writes. On a live switch to
a theme with artwork, Foom keeps the displayed palette and artwork together until
the new artwork load settles, then publishes the new selection and its available
slots in the same update. Foom keeps one artwork load in flight and coalesces
further requests to the latest one. A
superseded result is discarded. An unavailable asset stops being served when
the new artwork snapshot applies. If no usable asset remains for a slot, it
uses the normal background. Artwork and palette warnings share one disclosure
per theme in Appearance. Foom retains known artwork warnings for inactive themes
only while the theme JSON and the bytes behind each warning match. Checking those
bytes does not decode inactive artwork.

Theme bitmaps add only `foom-theme://bitmap` to the board’s `img-src`. The board
keeps `data:` for decision previews. The scheme handler accepts GET requests
for opaque IDs of active PNGs and bundled menu thumbnails. It serves memory only, with a PNG content type
and no caching or fetch API access. The renderer bridge projects bounded lists
of IDs and placement values. The confirmation partition keeps its existing
CSP and has no bitmap handler. See [theme image privacy](privacy.md#theme-bitmaps-1189).


## Bundled artwork

Machinist, Risograph, Sumi, Greenbar, Contour, Vectorscope, Bathysphere, Night
Market, Clear Margin, Overture, Herbarium, Twill, Lido, Plinth, Counterpoise
and Nightjar ship as v2 built-ins. Seeded drawing sources live under
`scripts/theme-art/`. The build keys rendered PNG sets by the drawing sources,
package data, and rasterizer version. It writes them to `build/theme-art/` and
validates every declared image through the same decode and diagnostic rules as
user artwork. Any warning or read error fails the build. Forge bundles the PNGs
as unpacked resources so main can use the same descriptor and identity checks.
The build also downsizes the first normalized empty image of each package to
a 96 × 48 PNG for the Theme menu. Main loads these thumbnails from the app
archive and the renderer bundle carries only their content IDs. Only the
active built-in needs full-size artwork decoding during ordinary use. Its normalized artwork
travels through the existing bitmap response and settings view.

Greenbar stretches the paper bands across empty tiles and the sidebar, with
fixed-width tractor-feed margins and vertical repetition. Contour, Vectorscope,
Bathysphere, Night Market and the eight themes from Clear Margin through
Nightjar assign distinct artwork to empty tiles until the
variants are in use. Tiles retain their artwork through layout changes while
their variants remain available. Vectorscope centers its complete graticules
inside empty tiles. Bathysphere's sonar stays at the bottom of the sidebar and
its depth gradient spans the board. Night Market keeps its short header tube
at the right edge as tiles resize.

Clear Margin leaves the sidebar and occupied headers solid. Only blank regions
get the folded corner. Twill repeats on both axes in blank regions and the
sidebar. Counterpoise uses heavier rods in its first empty variant to keep the
mobile connected at menu size. Nightjar uses complete side-on birds in blank
regions and a continuous band in headers to avoid mimicking disclosure controls.
