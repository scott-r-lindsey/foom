# Confirmations

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/confirmations.md).

## App-wide approval queue (#1105)

`main/confirmations/approvals.ts` owns one app-wide queue of agent/background
requests. Application wiring routes removals, pairing, plugin requests, background
authority requests and host trust into it. The user approved `mockups/approvals.html` on #1105.
Explicit user-action launch-bypass consent, terminal links, tile-close/dirty removal, quit and merged
cleanup retain the board-local TrustedDialog path below.

**Make orchestrator…** and **Elevate to dispatcher…** open the requesting
board's trusted dialog immediately, without adding a queue row. Main sets
`userAction` in the validated board IPC path for these menu actions. Control API
and agent requests cannot opt into that path.

The queue uses one additional isolated TrustedDialog window with the same private
session, exact confirmation origin, sandbox, CSP, navigation and frame checks.
Its renderer receives validated/projection-only `approvals` rows, never callbacks,
keys or authority. A main-only `userAction` provenance flag retains immediate human confirmations on
the local path and is stripped before rendering. Renderer arguments cannot set it.
The board gets only a nonnegative count and an open capability;
it cannot answer. All boards share the same queue even across repositories.
Main captures attribution from live metadata, including tile/session identity;
background requests explicitly have no tile. Main-owned semantic keys include the
operation generation, target and disclosed snapshot; grant keys include the captured
repository/worktree identity, replacing principal and Resume capability. Duplicates join a stable row
while each caller retains its own abort lifetime. Expiry uses the original absolute
pairing deadline. Cancellation or external completion withdraws only that caller;
the last caller withdraws the row. Its former footprint becomes an inert, labelled
placeholder for 900 ms before space is reclaimed. Every decision control whose
position or size changes (including after withdrawal, expiry, disclosure expansion
or scrolling) receives a fresh monotonic 900 ms renderer guard. Geometry is
rechecked synchronously at decision input as well as after layout changes. Native
queue bounds changes also revoke all decisions for 900 ms in main, before any
`setBounds` write. Main observes native move/resize notifications and reads back
bounds at answer time, closing notification/delivery races. A main-owned
`geometryRevision` in the ordinary validated render payload re-arms the renderer
even when CSS rectangles are unchanged; preload accepts only nonnegative safe
integers. Repeated notifications for identical native bounds do not extend the
guard. The bulk button uses `aria-disabled` with the same disabled styling and
answer-time guard, retaining keyboard focus and its captured IDs through a native
resize while a gesture is held. Deliberate focus changes or window blur cancel it. If a
removed control held keyboard focus, Hide receives it. Explicit opening also
restores Hide if native WebContents focus arrives late and resets DOM focus to
the body; it leaves a surviving control and unfocused terminal input alone. Renderer loss or presentation failure declines
remaining callers without granting anything.

The shared window begins hidden. Main anchors a new queue presentation to the
currently focused board, then the requesting board if its main-owned origin
identifies one, then the first board. Only the explicit open command shows and
focuses it, using the validated sender's board as the parent. New rows never show,
raise or focus it. Moving the queue hides the child, releases the old board's
scrim and input guards, and re-arms the geometry delay before reparenting the
same trusted window. Its rows and callers survive the move.
The visible queue scrims and blocks input over the current board only. Other boards
remain interactive and can open the same queue. The queue does not change the
parent's native enabled or focusable state. Hide, native close/minimize and Escape
release the board and preserve requests. Closing its current owner cancels the
pending presentation, while closing a former owner leaves it intact. The amber
labelled sidebar count remains available. Bounds retain a fixed top edge while height grows,
so append-only keyed rows do not move existing decisions. Content caps at 720 CSS
pixels and scrolls within native work-area/parent clamps. Theme/scale refreshes
use the same measurement and native geometry checks as other trusted windows.

Every row answer requires its current ID, exact trusted main frame, native focus,
visibility and complete reachable bounds. Main also enforces a monotonic 900 ms
per-row delay after presentation; both buttons are disabled until ready. For a
dirty removal, the trusted page requires the consequence summary and the discard
button to be fully visible in the queue and checks both again on approval. The
bounded file box is available for inspection. Main counts distinct raw Git paths
before display decoding and passes the validated count with the displayed snapshot.
Each row shows a prefix of whole Git status records within 4,096 characters and
reports how many records were omitted.
The removal owner compares the byte-exact status again immediately before Git. Bulk
answers contain an explicit ID snapshot of all pending, ready worktree removal
rows whose captured Git status is clean, including rows outside the scroll
viewport (#1293). The trusted page captures the snapshot at a trusted primary
pointer-down or initial Enter/Space key-down. Release can only narrow it to IDs
still pending, ready and clean. Cancellation or focus loss clears the gesture,
and keyboard repeats cannot replace it. Scrolling re-arms moved individual
buttons without changing eligibility for the stationary bulk button. Main refuses
empty, duplicate, unknown, unready, mixed-kind or non-clean IDs atomically using
its own request snapshots. Each removal still rechecks caller identity, checkout
identity and the approved status, including immediately before Git removal.
Per-row plugin progress keeps the existing fixed-command and
receipt lifecycle and cannot accept a second mutation while running. All
renderer decision handlers, including legacy dialogs, decline/cancel, selected
removals and keyboard activation, require `event.isTrusted`; synthetic DOM clicks
and dispatched key/pointer events never answer. This authenticates the browser
event, in addition to the existing IPC sender/native reachability checks; it does
not treat renderer-supplied IPC as proof of a human gesture.

The following modal presentation rules apply to user-action dialogs, except where
the queue behavior above explicitly supersedes them.

## Confirmations

On macOS, both the board and its trusted-dialog child set `acceptFirstMouse: true`.
The click that activates an inactive window reaches its web contents as an ordinary
click, including a trusted dialog's controls. Cancel still receives default focus;
keyboard behavior, board input guards, click-again arming and its 300 ms minimum
remain unchanged. A blocked board click still follows the recovery rules below.

`main/confirmations/arming.ts` owns the click-again capability. A validated workspace
command begins one generation and retains its action/target in main while its
confirmation callback waits. Main emits `confirmation:armed` with a random UUID,
the canonical target and a consequence label. `confirmation:confirm` must carry
that exact nonce and target, arrive at least 300 ms after arming and no more than
three seconds later, and come from the board's top frame. A monotonic clock checks
the deadline independently of the expiry timer. Acceptance consumes the nonce
before resuming the operation; forged, mismatched, early and replayed answers do
not approve anything. `confirmation:cancel`, expiry, replacement, navigation and
renderer loss revoke pending arming. Startup cancellation revokes only its own
confirmation generation, so an older launch cannot disarm a newer action. Generation checks reject delayed preparation
after cancellation. Existing workspace locks, identity/status rechecks and launch
validation remain in force while an operation awaits confirmation.

Workspace callbacks pass a typed confirmation kind, with an exhaustive label map;
labels never depend on matching user-facing prose. Click-again only prevents
misclicks: the board receives its nonce, so a compromised board can confirm after
300 ms. It is not a trusted user-consent boundary. Data-discard and permission-widening
actions must use the trusted window. Saving bypass defaults (#164/#167) uses this
main-only `TrustedDialog` API, preserves the full disclosure text and focuses
Cancel by default; it never uses click-again.

The board receives arm/end events through its source's `ConfirmationClient`.
Sharing-capable launch menus remain mounted until main emits launch-started or
settles the command. They never infer the absence of sharing from renderer rows,
which may be stale or belong to another registered clone of the same origin.
Menus and launch buttons keep only view state; pointer exit, focus movement and
unmount disarm main. A trusted-dialog notification closes a menu and restores its
anchor before the separate window takes focus. Main-originated end events reset
armed labels without closing a menu on expiry. The legacy launch and removal IPC
entry points use the same gate; a renderer-supplied force or shared-checkout flag
cannot answer a confirmation.

`main/confirmations/trusted-dialog.ts` deliberately preloads one hidden, frameless
child window for each board at creation. Each extra renderer process lives until
its parent board closes: this trades memory for immediate confirmation even when
the board has crashed or hung. Do not move its initialization into the renderer or
lazy-load it on quit. Its background throttling is disabled so a reused request
can render and report dimensions while the child is still hidden. The hidden
page starts loading Geist and Geist Mono at startup so a first request can
measure with the default fonts already loaded. It still waits for the fonts
used by the actual card before reporting its size. With no board or Settings
owner, a quit that requires confirmation opens a board and its trusted child.
The board load, including preview registry restoration, has a ten-second
deadline. A failed or stalled load discards the new owner and ends the quit
attempt.
Main discards a child when its bundled page fails to load. An idle prewarm has
no deadline. When a decision needs the page, main waits up to ten seconds.
A failure or timeout discards the child and settles the waiting admission as
unavailable. Queued decisions continue in order with a fresh child. The load
deadline precedes the separate layout and reachability guards. The discarded child cannot complete
the replacement's load or answer its request.
A separate in-memory session and `app://confirmation/confirmation.html` origin
isolate its renderer process from the board. The opaque frameless window contains only
its raised card, with a native shadow and platform rounding where supported (square
corners on Linux). The board draws a cosmetic translucent scrim in the top layer, covering any open
board form, from the boolean-only
`confirmation:scrim` notification. Hiding or failing to draw it grants nothing.
Native `modal` is false to avoid macOS sheet presentation; Linux explicitly uses
the native `dialog` window type for transient stacking. On Windows main disables
the parent. Linux leaves it enabled so clicks can recover an unavailable child;
a disabled parent swallows those clicks without a focus event. On macOS,
Electron's `setEnabled(false)` attaches a
translucent sheet above even a focused child (#353), so main instead temporarily
makes the board nonfocusable. On every platform main consumes board mouse and
keyboard events before renderer dispatch, including board shortcuts. A mouse-down
or key-down on the blocked board re-presents the child (show, bounds, raise and
focus), as does parent focus. Recovery never forwards the original input to the
dialog or board. Each dismissal restores the original native focusability or
enabled state and removes the input guards. The page uses a ResizeObserver to report
natural card dimensions in CSS pixels via `confirmation:size`. Main accepts only
finite positive sizes from the trusted main frame at the exact confirmation URL,
while a request is pending. It multiplies by the board zoom, clamps to the parent's
content area less a 24-DIP margin and the display work area, and centers the card on
the content bounds. The card's content scrolls when constrained. Main shows the
window only after bundled fonts are ready and its measurements have stopped
changing for 100 ms. Each measurement first resizes the hidden viewport so text
wrapping and scrollbar layout converge at the actual clamped width before mapping;
unchanged reports do not restart that interval. The existing one-second guard
also bounds settling, so missing fonts or continuous layout churn decline rather
than leave the board blocked. Cancellation clears the settling timer, recovery
cannot show an unsettled card, and positive answers require completed settling.
The render payload carries a required, validated `presented` boolean. It starts
false; confirming buttons (including selected-removal approval) stay disabled
until main completes show, bounds correction, raising and focus, then publishes
true through the same render channel. This is UI readiness, never consent: every
positive answer still passes main's native reachability checks. Cancel remains
available during preparation. Live updates preserve the presentation flag.
After settling, main re-establishes the parent link,
checks native geometry after show and reapplies positioning only when it differs,
and raises it with `moveTop()` before focusing. Every positioning path reads back
native bounds before writing: repeating already-correct coordinates after mapping
can trigger X11 frame/gravity compensation and visibly move the card (#827).
The expected bounds are still recorded even when no native write is needed;
unchanged renderer measurements and recovery events must not move a correctly
placed child. A window manager that actually changes placement still receives the
post-show correction and remains subject to the same reachability checks.
On macOS, a measured quit confirmation activates the app with
`app.focus({ steal: true })`, because native window focus alone cannot activate
Foom when another app is frontmost. Only confirmations a person started may
activate. Agent, CLI pairing, preview and workspace requests never bring Foom in
front of another app; when Foom is inactive they cancel as before. Activation
grants no approval; a child that still cannot acquire focus follows the same
cancellation checks.
A main-owned one-second guard cancels if the page never settles. A shown child
that cannot acquire native key focus gets one reorder attempt and a second
one-second check; failure cancels without approving, clears the scrim and releases
board input. Windows/Linux also require native visibility. On macOS, current key
focus takes precedence over occlusion reporting, which can disagree with the
visible child during reuse (#353). All platforms read back native bounds and
require the entire measured card within the parent's display work area, within
2 DIP of the requested position and size. Focus and visibility alone can describe
an off-screen mapped child and are insufficient. A successful check schedules
another in five seconds to detect silent losses. Once the initial native check has
succeeded, user-started (`activate: true`) confirmations pause periodic recovery
while no Foom window is focused: they neither re-present nor cancel for focus
loss while the person works in another app. Focus returning to any Foom window
re-presents and rechecks the child. Focus in another Foom window
keeps the existing bounded recovery and cancellation; initial presentation
failures, native hide/minimize/loss and every answer-time check remain unchanged.
Agent, CLI pairing, preview and workspace requests keep their existing inactive-app
cancellation. Resume, unlock, display removal
or metric changes, and parent show/restore re-present and check the dialog too.
Reentrant focus events cannot extend the final recovery deadline. Native
presentation exceptions decline immediately. Every positive answer, including
cleanup actions and removal subsets, must pass the same focus, visibility and
geometry checks at IPC receipt; recovery itself never grants approval.
Hiding, minimizing or destroying the child, or hiding/minimizing its board, also
cancels after checking current native visibility/minimization, so a late Cocoa
hide notification cannot dismiss a newly visible reused request. On macOS, child
blur also rechecks current availability: Cocoa can notify hide before relinquishing key
focus, and that later key loss must decline a still-hidden child before recovery
can map it again. A visible child losing focus still uses the bounded reachability
guard. Native hide/minimize
events during the reparent/show/focus sequence are rechecked against current child
and parent state when that sequence finishes, before publishing `presented: true`.
Transient occlusion may recover within the sequence; a window that remains hidden
or minimized declines immediately and cannot be re-presented by the guard. Timers and
listeners are removed on dismissal and disposal.
These focus checks are a recovery safety net; the Electron regression observes
composed desktop pixels, since macOS can report native focus through an overlay.
Theme and Interface scale updates reach the dialog while pending; parent move,
resize, maximize, unmaximize and restore events recenter it. Dismissal removes
listeners, clears the scrim, and restores input and focus. Positioning remains
subject to window-manager restrictions (for example native Wayland). Quit approval
does not need the board to render.
Main serializes user-action requests within each board. The removal presentation
slot continues to serialize user-started merged cleanup reviews. Agent/background
removals bypass that slot and the old batch renderer: each independently revalidated
request is a row in the app-wide queue above. Cancellation is registered on receipt,
before hidden page loading. Signal abort, owner close, shutdown disposal or renderer
loss cancels the relevant queued caller; no cancellation grants another request.
Each orchestrator operation retains its abort signal through execution, so completion
or revocation withdraws its row. Late replies from an older native generation cannot
answer or cancel a replacement. A committed main-frame document navigation
withdraws queued decisions. Settings also withdraws already presented unanswered
decisions on commit or when main initiates a Settings reload. A blocked renderer
navigation leaves a quit confirmation pending. When a reload cancels a pending quit
confirmation, main reports the cancellation and requires a new quit request.

Main supplies the current
resolved theme and content, and gives each request a new ID. Content carries a glyph,
subject, labeled disclosure sections (with optional main-authored collapsed summary
lines and full tooltip/accessibility text), facts, argument chips and the pairing code with
its main-owned expiry deadline. The sandboxed preload requires the request ID, complete resolved theme, title
and accept label, and validates every optional nested disclosure, removal, cleanup,
reply, pairing and session field before buffering or publishing a request. It
recursively rebuilds requests from these validated fields, stripping undeclared
properties (including nested properties and prototype keys). Size and selection
payloads are rebuilt too. A
malformed request clears the rendered request to null. This includes summary line
text and optional full titles. Both are capped at 8,192
UTF-16 code units and reject control characters, Unicode line/paragraph separators
and bidi controls U+202A–U+202E, U+2066–U+2069, U+200E and U+200F. Main refuses
unsafe plugin summaries before requesting confirmation, including raw executable
and fixed argument strings before command quoting. Plugin staging computes
12-character hash displays, full hashes and UTF-8 sizes in main; full hashes also
remain selectable in the expanded file byte boxes. Plugin executable summaries
use the executable basename and fixed argv, with middle truncation computed in
main and full commands, including the absolute executable path, retained in titles
and accessible names. These presentation summaries never
change the accepted action or its revalidation.
The shared anatomy uses 500 CSS pixels for prose and 540 for lists and disclosures;
main still applies zoom and the parent/work-area clamps. List names wrap in their own
grid column; state and retention labels never wrap. Pairing counts down to the actual
request deadline, including time spent waiting behind another dialog. Cleanup checking
counts come from the latest inventory; fetch ages use the successful main-owned fetch
timestamp, never a new timer started by opening the dialog. Its sandboxed preload
exposes request rendering, sizing, answering and request-scoped removal-path copying;
it buffers the request until the page
subscribes. `confirmation:answer` validates the exact window, top frame, URL,
request ID and boolean, or a nonempty, unique subset of displayed operation IDs
for a batch removal. Legacy direct removal-feed presentations group removals by generation and
rotates the request ID on list changes. A single removal keeps the ordinary
boolean confirmation. The board cannot submit either answer. Board frames, stale IDs
and malformed answers are ignored.
Cleanup progress uses the fixed intents `hide`, `done` and `auto-close` on that
same channel. Only Done or an authorized auto-close dismisses a completed
checklist. Main accepts auto-close only after this request has presented running
progress and all selected worktrees have been removed. Hide and Escape retain
results even if completion reaches main before the intent.
Closing, renderer failure and disposal cancel. A failed window is recreated for
the next request. This main-only content API also serves merged-worktree cleanup and can later serve #119.

The trusted session denies permissions and navigation, blocks new windows and
webviews, and serves only its page, script, styles and bundled fonts. Context
isolation and sandboxing stay enabled; Node integration stays disabled. Its CSP
matches the board's restrictions. React renders titles, filenames and session
metadata as text. The page traps focus within Cancel, the confirming button, disclosure
summaries, expanded byte boxes and (when scrolling) the content region,
handles Escape, focuses Cancel for every request, and respects reduced motion.
Quit inventories live terminals and dispatched restores in main, including shells
outside the workspace snapshot. An unavailable quit confirmation shows an
asynchronous native error attached to the owner window and leaves running
terminals alone. A new quit request dismisses the error and asks for confirmation
again. Renderer loss immediately releases a pending terminal view flush; a crashed board
is not asked to flush again until it loads. The existing deadline still allows
shutdown when a live board is unresponsive.

### Focus restoration (#852)

Deliberate answers, Escape/native close and abort dismissal restore the board's
native window and web contents only while the presented child is still reachable
and the board is visible and not minimized. Availability failures and disposal
never activate the board. This applies equally to `activate: false` requests:
dismissal cannot bring Foom forward after the person switches to another app.
Main releases native input blocking and requests eligible native/web focus before
sending the scrim-dismiss notification, so DOM restoration cannot race a disabled
Windows board.
The existing boolean scrim notification captures and restores the board's DOM
input target; no terminal payload or new IPC capability is needed. If the target
closed, the renderer falls back to the focused tile's xterm input, its tile, then
the sidebar navigation root. That root survives sidebar snapshots which may
remove a stale session row after terminal teardown. If the root is absent, a
sidebar navigation control or the application menu can receive focus.

Removal presentations make each displayed worktree/status path copyable, including
rename sources. The shared copy glyph/check control is keyboard accessible and
joins the focus trap. Copying sends the pending request and a path identifier to
main, which resolves only that presentation's paths; it never answers or grants
consent. Pairing codes, disclosure facts and secrets are excluded. See the
[copy IPC contract](ipc.md#visible-fact-copy-controls-960).

### Plugin setup progress (#999)

Plugin setup retains its trusted window after the existing consent click. A
main-only `pluginFeed` accepts that click and publishes display-only step IDs,
fixed labels, states and a receipt on the existing render channel; the feed itself
never crosses preload. Preload validates and projects every progress field.
While running, Close, Escape and native close are disabled in both main and the
page. Once settled, Done dismisses; no progress answer can approve another action.
Loss of the window does not cancel an already accepted command. Existing native
availability guards still release the board on presentation failure. Main retains
the setup lock and all identity checks and five-second command bounds.

Long receipt commands use a main-authored middle-truncated line with the complete
command retained in the tooltip and accessible name, alongside its exit and elapsed
time. The preload applies the same bounded, control-free summary validation to
both command forms.

### SSH host-key trust (#1059)

Settings → Hosts uses TrustedDialog for OpenSSH’s unknown-host question. Main
supplies only the strictly parsed, registered-target-matched host, key type and
SHA256 fingerprint. Cancel has default focus; Escape and native close decline.
The board can request trust for an eligible registration but cannot supply an
answer. Run cancellation aborts visible or queued confirmation via its signal.
Foom relays only an explicit trusted-window answer; OpenSSH owns known_hosts.
See [host-key lifetime and helper boundary](hosts.md#accepting-a-new-ssh-host-key-1059).


Plain confirmations also expose a main-only typed outcome: accepted, declined,
cancelled or unavailable. SSH host-key trust uses this API so renderer readiness
failure, native presentation failure and exhausted reachability report
`dialog-unavailable`; an explicit Cancel/native close or caller cancellation stays
quiet. SSH trust is user-started (`activate: true`): after initial reachability succeeds,
switching away from Foom pauses periodic recovery and leaves the typed request
pending. A pause is not `unavailable`; returning focus resumes presentation, and
only a real availability failure resolves it as `unavailable`. The existing boolean `request` API and removal batching retain their
behavior. No outcome is supplied by the renderer or added to IPC.
