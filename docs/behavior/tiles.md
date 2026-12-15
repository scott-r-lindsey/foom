# Tiles

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

## Terminal tiles

The layout is a binary split tree. Each leaf is a tile with a stable identity and
at most one terminal or preview; each split has a horizontal or vertical direction and a ratio.
Split arrows move the occupied tile toward the arrow and add empty space on the
opposite side, keep focus in the original tile,
and make the newest space the landing spot. Hide and exited-session Close leave
usable empty space in place, with sibling geometry unchanged, and make it the landing
spot. Spaces below the measured minimum collapse as described below.
Hide keeps the session running; Close closes it through the sidebar command.
Tile chrome never stops a running process. Reclaim space with Grow, gutters
(including Home/End), or Tidy tiles.

All content uses the same placement rule: human-launched terminals, orchestrator
children, agent-opened and sidebar-reopened previews, and the bundled manual.
A single empty tile is a blank window: on first placement it becomes K equal
columns, where K is the number of 100-terminal-cell widths that fit, clamped to
1–3. The content fills the leftmost column. An arranged tree is never re-split.
Otherwise, placement fills the landing spot, then the first empty space in tree
order, after removing spaces below the measured minimum described below. A full board adds a column at the far right. Columns are the children of
the root's horizontal split chain; any other root is one column. With N columns,
existing widths scale by N/(N+1), the new column gets 1/(N+1), and nested row ratios
stay unchanged. If any resulting column would have fewer than 12 terminal
cells at the current font size, replace the least recently focused non-Needs-you
tile, excluding the focused tile. If none qualifies, human placement uses the
oldest-focused non-Needs-you tile, even if focused. Background arrivals never
replace the focused tile. Replaced sessions keep running hidden; replaced
previews close. If no eligible replacement exists, add the column despite the
minimum width. Tree resource limits still apply. Full tiles produce no refusal
shake or sound.

Clicking a visible session focuses its tile. On macOS, one click on a terminal in
an inactive Foom window activates the window and focuses that terminal. The click
also reaches terminal applications with mouse reporting enabled, as on Linux.
[Trusted dialogs](confirmations.md) also receive their activating click.
Human terminal launches and sidebar
preview selections take focus; background children and agent-opened previews
preserve focus. The manual takes focus, including when already open. Existing
content is reused rather than duplicated.
Restart replaces its own tile. The longest-waiting shortcut explicitly replaces
the focused tile and hides its previous occupant. If the waiting session was in
another tile, that tile empties.

Terminal title bars show the state light, agent badge, location and session name, followed by
a tile number with a chevron ("Tile N menu") and three fixed slots for
Maximize/Restore, Hide and Close. Unavailable
actions are dimmed and disabled, with a tooltip that explains why.
As the tile narrows, the session identity truncates and the Maximize/Restore
and Hide slots shrink. Compact headers place the three fixed slots on a
second row. With enough height for the header, the tile menu and Close each
keep a 20px hit target down to 52 CSS pixels. Tile title-bar buttons are hidden
below that width or when the tile is too short to fit them. The **Close tile**
shortcut still cancels startup in those leaves. The tile menu lists the
available actions.
Child terminals also show the sidebar’s robot mark, named Worker, including after takeover.
Review-loop reviewers use the lens variant named Reviewer; authors and other children keep Worker.
Double-clicking the title bar toggles maximize. Right-click on its background
opens the tile panel at the pointer. Wide terminal headers leave room for
this beside the window controls. Shift+F10 and the Context Menu key open the
panel from an enabled title-bar control. Pointer and keyboard context-menu
input on a disabled control preserve selection, focus and any open menu.
The panel matches the sidebar panels: commands on the left, state and reason,
live columns × rows, location and agent facts on the right.
Commands begin with Split and Grow D-pads, each offering left, up, right and down.
Split moves the terminal toward the chosen side and puts new space opposite it,
retaining terminal focus and making that space the landing spot. Split accessible
names and refusal reasons describe terminal movement. Grow absorbs empty space
at the nearest split on that axis
where the tile is opposite the chosen direction. It skips splits on the wrong side.
Refused arrows stay visible and focusable with dashed outlines and reasons on
hover/focus: "At the left/right/top/bottom edge" or "Occupied tile to the left/right"
and "Occupied tile above/below". Arrow keys move within each pad. The centers are
noninteractive. Maximize/Restore, Move to new window when available, and Hide/Close
follow the pads. Escape returns focus to the tile menu button.

Empty space is a dashed outline with no title bar, number or focus, hidden from
accessibility navigation. Empty spaces have no landing marking at rest.
Right-click opens a menu with two buttons: Split horizontal creates side-by-side
panes with a vertical divider; Split vertical creates stacked panes with a horizontal
divider. Each shows its divider icon above a centered label on two lines (Split /
horizontal or vertical). Splits below the measured floor report “Too narrow to split” or “Too short to split”.
Keyboard splits show the same reason in the neutral board status message without changing layout.
Edge drops show the reason in their drop preview and preserve the source and destination.
An occupied drop can borrow room from neighboring tiles during repair. Moving visible
content from the sidebar empties its origin before that check, so it fits whenever
the corresponding title-bar move fits. A drop onto its own tile is a no-op without
a refusal, split preview or split announcement, and has no drop effect.
An existing below-floor dimension caused by a smaller window may stay unchanged
or grow, but cannot shrink further. New tiles must meet the floor.
Refusal text uses neutral menu tokens below the pads, clear of their controls.
Grow only expands geometry and needs no size refusal. Depth and leaf limits are unchanged: refused buttons stay
focusable, dimmed and dashed, with a reason on hover/focus. New shell here (using the
existing home-shell directory) and Close space (giving its area to its sibling)
follow. Tab visits the two buttons, then the commands. Escape, outside clicks and
Tab past the menu boundary dismiss it. While a tile
or sidebar row is dragged over the board, a dashed, labelled drop preview marks
the target, except for self-drops; leaving the board, ending the drag or cancelling clears it. Sidebar placement
fills it and focuses the terminal; dropping onto any empty space fills that space.
Focus uses the highlight border and brighter occupied title bar; Needs you uses an
amber border that takes precedence and a labelled, haloed light.

Terminals and previews are numbered, in tree order, including sidebar numbers and number
shortcuts. The focused tile's number is highlighted. Tile presets are unavailable;
Directional Split and Grow, gutters and Tidy arrange the layout.

Preview title bars show a document glyph, MD, HTML or IMG badge, relative path, tile menu,
Back and Forward when the preview has navigation history, and Reload. These
actions sit to the left of the same Maximize/Restore, Hide and Close slots.
Hide is disabled because previews have no hide behavior. The tile menu offers Allow network… when off, and Block network when on; its facts show Network Off or On, and the title bar marks enabled network. Allow network asks in the trusted confirmation window: "This page can send files from its preview root to the internet". Permission belongs to that preview, permits HTTPS and secure WebSockets, and resets on restart or when moved to another window. A move resets network to Off because permission was granted in the original window’s trusted dialog context. Plain HTTP stays blocked. External link requests ask in the trusted window, showing the full URL even when page script requested them without a click. Foom drops these requests while the decision stepper covers the board. Only HTTPS, HTTP and mailto links are eligible. Each preview has at most one pending confirmation; requests received while one is pending are dropped. Declining opens nothing.

Narrow preview headers keep the document glyph visible and the menu and actions
available as the preview identity truncates. When the network text no longer fits,
the globe stays visible with “Network enabled” as its accessible name and tooltip.
When the menu and action buttons need more room, the buttons move to a second row.
Short tiles compact both rows to leave room for the preview.

Preview headers have a keyboard-reachable **Reload** icon before Maximize/Restore. It is faint at
rest and fully opaque when the header is hovered or the icon has keyboard focus, with
visible focus and pressed states. Its accessible name is Reload; it adds no tooltip
text. The tile menu also offers **Reload**. Command+R / Ctrl+R reloads only the preview
with keyboard focus. With a terminal focused it does nothing, including sending no
terminal key. Manual reload preserves the current network setting and never takes focus
from another tile.

A preview has no running process to hide. Replacement closes previews that no longer fit. Split, Grow, drag, Tidy and focus
shortcuts treat previews as occupied tiles. File-picker and agent preview opens,
reloads and navigation preserve keyboard focus; clicks and explicit focus commands
move it. The bundled manual takes focus when opened. While panels, trusted
confirmation scrims or drag previews cover previews, they show a frozen image
of the page beneath the board UI and resume afterwards. During maximize/restore
motion, live previews follow the tile bounds without a cover.
Previews do not intercept board drags. Foom shortcuts remain available when a
preview has keyboard focus.

Markdown previews show headings, tables, task lists and syntax-highlighted code.
Raw HTML is displayed as text; Mermaid fences remain code. Relative Markdown
links open within the same tile and external links carry an arrow. Document
colors follow the light/dark Appearance setting.

Agent-opened previews preserve the focused tile and keyboard focus. Reopening an existing
sidebar preview places it on the board; reopening a tiled preview leaves it in place. Foom draws their kind badge, root-relative path and
“opened by” agent badge outside the page; accessible names identify the agent and
session. A newly filled tile flares twice in the accent, never amber, then keeps
its tint and edge until hover or focus. Reduced motion keeps the tint and edge
without animation. The highlight is local view state; attribution remains textual.
Closing removes the preview. An explicit agent reopen of the same file creates a
new preview and uses ordinary placement: landing space, empty space, then column
growth or replacement without displacing focus. Only when placement is unavailable
(such as protected tiles at layout resource limits) does it stay in the sidebar;
the result reports `placement: "sidebar"` and the list reports `visible: false`.
Opening that sidebar preview again retries placement. Showing its row follows
the same placement as a human open.

Double-click a gutter, or press Enter while it is focused, to give every member
of its run a share proportional to its column count along the run's axis (rows
for a vertical run). Same-axis splits add their sides' counts; perpendicular
splits use the larger side's count; a tile counts as one. A run follows consecutive
splits on the same axis; perpendicular subtrees keep their nested ratios. Thus a
three-column row block beside two single columns receives 3/5 of the width, and
each single column receives 1/5. Evened ratios can exceed the usual ratio limits.

**Tidy tiles** removes every empty space, collapses single-child splits and evens
every run using the same column or row weights. Tile order, content assignments,
focus and surviving leaf identities stay unchanged. An all-empty layout keeps one empty space. Tidy restores any
maximized tile first and uses the existing tile resize motion (immediate with
reduced motion). It applies only to the focused window, from View → Tidy tiles or its shortcut.

When resizing between two occupied sides, gutters stay between 15% and 85%
where those limits allow the occupied subtrees to fit. Geometry additionally uses
an absolute minimum of
12 terminal-cell widths at the current font (a small practical floor for title-bar
controls and terminal text, shared with automatic column placement) and three terminal rows plus 38 CSS
pixels for chrome (rows are estimated at 1.2 times the font size). These pixel
minimums apply to every nested leaf, measured against the available board area,
including after splits, window or sidebar resizing, font changes, Tidy, evening a gutter,
maximize/restore and loading saved layouts. Undersized empty spaces are removed
and their siblings take their share. Surviving ratios are clamped to fit each
subtree's minimum when the area allows it; occupied leaves and their identities
are always retained. If all occupants cannot fit, they share the available area
proportionally to their subtree minimums, even below the minimum. Repair never
hides, closes or evicts an occupant. The full-board placement exception above
continues to apply. A single leaf uses the whole board even if the board itself
is below the minimum.

Occupied subtrees keep their feasible pixel minimum during a drag; an all-space
side can preview below the minimum. Below 8% (or
above 92% for the second side), space previews collapse; on release, both that
ratio rule and the absolute minimum remove empty space. Shrinking an ancestor
also removes undersized nested spaces, including spaces inside mixed occupied
and empty subtrees. Focus a gutter and use its
axis's arrow keys to resize by five percentage points; Home/End select the limits
and collapse an empty side. Keyboard changes commit immediately. Maximize expands
one tile from its own position while the others fade and stay mounted and attached.
Restoring returns to the saved split geometry. Reduced motion disables tile movement.

Use Ctrl on Linux/Windows, or ⌘ on macOS:

| Shortcut | Action |
|---|---|
| ⌘ + 1–9 (macOS); leader, then 1–9 (Windows/Linux) | Focus tile by number |
| ⌘ + Alt + Shift + T (macOS); leader, then T (Windows/Linux) | Tidy tiles |
| Ctrl/⌘ + Shift + Enter | Toggle focused tile maximize |
| Ctrl/⌘ + Shift + N | Replace focused tile with the longest-waiting session |
| ⌘ + Alt + Shift + arrow (macOS); leader, then arrow (Windows/Linux) | Focus the nearest tile in that direction |
| ⌘ + Alt + Shift + R / D (macOS); leader, then R / D (Windows/Linux) | Split right / down |
| ⌘ + Alt + Shift + W / H (macOS); leader, then W / H (Windows/Linux) | Close tile / hide session |

On Windows/Linux the tile leader is Ctrl+Shift+Space. Release the modifiers, then
press the second key within two seconds. Escape cancels it; an unmatched key
cancels and reaches the terminal. Window blur also cancels. These bindings avoid
Ctrl+Alt (AltGr) and GNOME's Ctrl+Alt+Shift+arrow workspace commands. Plain Ctrl+1–9
now remain terminal input, including Ctrl+2–8 terminal encodings. macOS bindings
are unchanged. The main-process command list drives menus and shortcut handling.

Plain terminal control keys remain terminal input. The split tree, ratios, leaf
identities, focus and assigned session IDs persist as local view preferences.
Maximize is temporary. On restart, eligible running sessions keep their tile
positions and show a skeleton until their fresh terminal renders. Exited sessions
and failed or unavailable restores leave empty spaces (subject to the same minimum
repair) and keep their sidebar rows.
Screens and scrollback are not restored. See [session restoration](../areas/sessions.md#restored-tile-placement-732)
and [board loading](../areas/board.md#restored-tile-placement-732) for lifecycle and
attachment rules. Visible terminals use WebGL within a per-page budget, with DOM
fallback; see [terminal rendering](../areas/terminal-rendering.md#webgl-renderer-620).

Drag a sidebar session onto a tile center to replace its session (the previous
session keeps running hidden), or onto one of its four edges to split it in half.
Drag a title bar onto another tile center to swap whole tiles, or onto an edge to
move that tile there, collapsing its old parent. Tile moves and swaps preserve
terminal views and attachments. A labelled, outlined preview shows the destination;
a live region announces it. Escape cancels the drag.

Swap with the nearest tile using Command+Alt+arrow on macOS, or the tile leader
then Shift+arrow on Windows/Linux. The View menu exposes the same four commands.
Focus follows the moved tile.

## Exited resumable agents (#975, #1311)

The tile menu offers **Hide** for running sessions and both **Hide** and **Close**
for exited agents with a saved conversation ID outside the config environment.
Hide clears the tile and keeps the sidebar row and Resume conversation.
Exited config agents, exited shells, exited agents without a saved conversation
and previews enable **Close** and disable **Hide** in the header.
When an exit disables the focused Hide button, keyboard focus moves to Close.
The exit label sits beside the state light. At widths that cannot fit the exit
word, an exit icon provides the full status as its accessible name and tooltip.
Tile Close uses the same command as Close in the session sidebar menu.
A retained dormant tile on an unavailable host offers **Forget…** in the Close
slot and tile menu, with the same local-only confirmation as the [sidebar](sidebar.md).
A refused Close keeps the tile and shows a fixed reason. Parents with child rows
show “Close its N children first” (singular “child” for one), counting all rows
still naming that parent, including exited children.

## Launch startup (#1044)

A human launch dismisses its menu and reserves its final tile before discovery or
SSH preparation finishes. Sharing-capable agent launches keep their menu available
until main checks the resolved checkout and signals launch start. Renderer rows do
not predict sharing: different registered clones can use the same remote checkout.
A sharing warning stays armed until confirmed and reserves no tile until accepted;
leaving, blurring or letting it expire leaves no failure.
Repeated
clicks on the same launcher cannot create a second pending launch. Remote tiles
immediately say **Starting on MACHINE…**, using the host display name; local tiles
show this state only after 200 ms. The violet orbit is decorative. Reduced motion
keeps the label and a static ring; covered and hidden tiles do not animate.

The same tile keeps its position until the first terminal attachment frame is
ready, then reveals that frame. Startup failures replace the label in that tile.
Close or the **Close tile** shortcut cancels the pending launch. Foom checks
for cancellation before spawning and closes any terminal that finishes
creation after cancellation. If that cleanup fails, the normal action error
dialog says **Terminal may still be running.** A refused launch creates no
terminal. These temporary presentations grant no terminal capability and
are never session records. The sidebar shows the session after publication.
Once the row appears, its Stop action can end the terminal while the tile
is still starting, and Close removes the exited session.

Pending and failed launch presentations are not saved as terminal assignments or
untouched automatic geometry. Layout edits save immediately, including during a
pending launch. Splitting a reserved tile explicitly keeps the chosen layout,
with an empty space in its place after reload. Other splits, moves, sidebar
geometry and successful terminals also keep saving. Close removes untouched
reservation-only geometry before forgetting its history, so later saves cannot
bring it back. Reload without any user layout edits restores the original space;
reload after edits retains those edits without restoring a startup or failure.

## Terminal links (#1065)

HTTP and HTTPS links open in your browser on a primary click, or Enter when the
link has keyboard focus. Tab reaches visible links before the terminal input;
Shift+F10 on a focused link opens its menu for keyboard copying. Hover shows the full destination and highlights all rows
of a wrapped link. Right-clicking a link opens a menu containing only **Copy link**
and **Open link**, even without selected text. Right-clicking elsewhere keeps
**Copy**, **Paste**, **Select all**, **Clear** and the Split/Grow arrows. Selection
is preserved when opening either menu; **Copy** in the non-link menu still copies
only the selection. Keyboard access and focus restoration are the same for both
menus. Mouse-tracking programs
keep their right-click; hold Shift to open Foom's menu. Middle-click never opens a
link.

Every activation asks **Open this link?** in Foom's separate trusted window,
showing the actual host and full wrapped, scrollable destination. This includes
matching link text and long sign-in URLs. Cancel is focused initially; Enter
cancels until you deliberately focus **Open in browser**. Copy link needs no
confirmation. Only canonical printable-ASCII HTTP(S) targets without userinfo are
available; control and bidi characters are refused. OSC 8 hyperlinks keep their full target across rows. Plain URLs
join soft wraps only; application-authored newlines remain separate. If excessive
OSC metadata is omitted during replay, the text stays visible and selectable, but
affected links are unavailable in that replay.

## Closing sessions (#1048)

Close first refuses running or busy sessions and parents with children, using only
local state. Once accepted, its tile and sidebar session row disappear immediately,
leaving the same empty space and focus behavior as an ordinary Close. Main keeps
cleanup ownership while terminal teardown (including SSH) and any owned review
worktree cleanup continue. A required worktree decision still opens the trusted
dialog with the existing identity and changes checks. Declining keeps files and
restores the session row. A cleanup failure restores the row with **Close failed ·
cleanup may be incomplete** in the sidebar and session panel, and the usual action
failure dialog. Closing sessions cannot receive input, restart, or close twice;
launches in their checkout are refused until cleanup settles. An interrupted Close
appears as a failed row after restart for inspection and another explicit attempt.

Image previews open PNG, JPEG and WebP in Fit mode. Choose Actual size to scroll
the image at its natural dimensions. The light or dark frame never recolors the
image. Animated PNG (APNG), corrupt or oversized images and SVG entries are refused.

## Local session lifetime (#861)

Hiding a terminal keeps it running while Foom is open. Confirmed quit attempts to stop local processes.
If Foom cannot stop hosted shells, [Quit anyway](confirmations.md) leaves them running. The [local host lifecycle](../areas/terminals.md#local-host-lifecycle-861)
lets opted-in local shells survive loss of the desktop process. A replacement
main reattaches after a process exit outside Quit or SIGKILL, replays the screen
and continues typing into the same running shell. Turning the setting off leaves
these shells running and eligible for recovery until they exit. A new connection can resume while an old
request finishes. The input rate limit resets each second. A shell that
stops reading can still refuse input until its own queue drains.
Disposable fixtures stop the host and its shells before profile deletion.
Slow readers must replay after overrun. Old connections
and stale launch generations cannot stop a replacement shell. A failed directory check
or a handshake without forward secrecy prevents access to inventory.
The fixture discards the entire inventory if a response is late, malformed,
replayed or from a different host epoch. The detached fixture distinguishes
an older or newer host protocol from a connection failure. Neither failure
stops the running host. A crashed fixture can restart with a fresh epoch
after the app verifies that its endpoint is stale.
Opening a board alone never enrolls a new profile. There is no Keep running option in the app yet.

The [phase B endpoint fixture](../contracts/local-sessions.md#invocation-endpoints-862-phase-b-slice-1)
keeps a launch's hooks available across app loss. Calls requiring Foom policy
fail while disconnected and never run on reconnect. Desktop agent tiles still
use the utility process. The persistent shell preference does not enable agent
recovery or unattended orchestration.

In the [host fixture](../contracts/local-sessions.md#hook-evidence-862-phase-b-slice-2),
a reconnect can recover recent Working and Needs input signals for the same
launch. Missing history leaves continuity unknown. A later Stop cannot turn
a gap into a Done verdict. Desktop attention behavior is unchanged.

The [read-only fixture](../contracts/local-sessions.md#authenticated-invocation-reads-862-phase-b-slice-3)
can answer identity, manual and repository session queries while main is
connected and has explicitly bound the launch. These queries leave child
read markers unchanged. Requests to act on tiles are refused even with an
orchestrator role. Reconnecting never runs a previous request.

With the separate [effects fixture](../contracts/local-sessions.md#main-owned-effect-recovery-862-phase-b-slice-4),
a freshly authorized orchestrator on the same live launch can check a lost
reply by operation ID or key. A repeated request cannot duplicate a confirmed
effect. Interrupted approvals require reconciliation. No desktop setting
enables this fixture.
