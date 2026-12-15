# Terminals

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/tiles.md).

## Terminals

On macOS, the board window sets `acceptFirstMouse: true`: the activating click
reaches the page and focuses the clicked terminal. It is ordinary mouse input,
including delivery to terminal applications with mouse reporting enabled; there
is no focus-only mouse-report guard. The trusted-dialog child accepts activating
clicks too, subject to the existing [confirmation guards](confirmations.md).
Linux and Windows behavior is unchanged.

[Remote hosts #753](https://github.com/scott-r-lindsey/foom/issues/753) decides
SSH-only transport and persistent remote PTYs. The older [#518 research](../research/remote-machines.md)
is historical; the opt-in phase-1 spike is described below. Settings → Hosts owns registered-host enrollment and persistent recovery; see [Hosts](hosts.md).

**Today:** `src/terminal-host/terminal-host.ts` runs `TerminalManager` in an Electron utility process, owning independent PTYs and headless screens by ID. `src/main/terminals/terminal-host-client.ts` brokers asynchronous operations in main over the parent port; it never imports node-pty or headless xterm. `src/main/terminals/terminal-ipc.ts` grants registered app windows access to app-owned terminals and enforces exclusive attachments. The first board opens the bundled manual after setup, with no PTY until a launch is requested. Selecting a row places its session in an available tile or focuses its existing tile; Esc remains terminal input. Hiding a tile detaches its stream and the shell keeps running. Placing a terminal in an empty tile drains pending renderer writes, resets the display, fits the visible grid, and restores a fresh host snapshot before continuing the live stream. Opening Settings keeps board tiles and their streams in place. Settings can attach only its own recipe terminals. Input and resize events are suppressed while hidden or changing attachment. The manager and ID-scoped bridge support multiple concurrent sessions; the board consumes live worktree and verdict data. Closing a board detaches its views. The last board requests quit on Windows/Linux and keeps the app alive on macOS. Running terminals require confirmation; cancellation preserves the window and sessions. Confirmed quit stops each PTY and waits for its exit before disposing sessions and closing the window. On Unix, a PTY that ignores graceful termination receives a force-kill after one second. Settings recipe PTYs have a five-second grace so installer helpers can finish cleaning up private files. Windows uses ConPTY termination without Unix signals; once a termination request succeeds, shutdown and retries only drain its native exit callback, because closing a ConPTY handle twice can crash the host. A throwing termination request remains retryable. The host waits up to four more seconds after the grace period for native exit. A missed deadline leaves the app open with an error so quitting can be retried. Detached sessions continue running; navigation or a renderer crash automatically detaches views. PTY termination requests retain their process handles and exit subscriptions even after a terminal is removed from the board. Confirmed quit applies the same graceful termination and force-kill deadlines to these removed processes and waits for their pending native exits before closing the window; the `will-quit` barrier remains a final safeguard against native callbacks racing Node teardown on Windows.

- Each terminal has an ID, a PTY, and a headless xterm instance (`@xterm/headless`) that always consumes output. It holds the screen and scrollback, so a hidden agent never stalls.
- While a PTY is live, the host and browser leave `reflowCursorLine` disabled. The running program owns cursor-row redraw on resize, including an interactive shell sitting at a prompt. Narrowing may clip that row if the program does not redraw; Foom does not guarantee lossless live cursor-row preservation. In xterm 6.0.0, enabling cursor-row reflow clamps cursor X before reflow without relocating it to the new column. Subsequent output can overwrite retained cells, and shell redraw can duplicate the prompt. This upstream behavior prevents safely enabling live preservation with that option.
- Only after the native PTY exits do the authoritative host and its renderer enable normal-buffer cursor-row reflow. Narrowing then wraps the retained content, and growth and attachment replay preserve it without requiring a redraw from an exited program. This cannot recover cells already clipped while the PTY was live. A completed command or quiet shell is still a live PTY. The renderer applies the exited policy before fitting a known-exited attachment and restores the live policy when reusing a view for a live session. Current local and remote hosts share this lifecycle policy through the same manager and exit events. Because exit delivery to the view is asynchronous, receiving a normal exit also queues a fresh authoritative snapshot for an attached view: a resize after native exit but before notification may already have clipped the renderer cursor row. This replay drains pending writes, applies exited reflow before fitting, and does not take keyboard focus. It retains the current screen and colors until an authoritative snapshot arrives, then resets atomically in that parser write. Both current local and remote hosts prefix attachment snapshots with RIS, accounted for in host backpressure; late old-stream data cannot trigger an early renderer reset. A refresh skipped after revocation therefore preserves the last rendered output, including retained rejected-conversation errors. If optional refresh rejects, the view stays visible with its current cells and retained attachment capability; existing status reporting surfaces the failure. A later fitted-grid resize retries the refresh, and ordinary hide/reattach can also restore a snapshot. Successful replay clears the resize retry. Initial attachment failures still hide and release their partial view. Hiding, switching, revocation or disposal cancels pending recovery through the ordinary attachment queue. Host-failure exits do not attempt replay. Recovery uses an idempotent refresh of the caller’s existing attachment: main validates the fixed refresh mode, trusted sender and bounded nonempty ID, and does nothing if the capability or that window’s attachment has already been removed or is closing. Queuing recovery preserves the visibility intent of an in-flight initial attachment; it must finish with its lease intact before replay. Recovery does not reopen an initial attachment that failed. Ordinary attach requests retain their strict unknown-ID and exclusive-view checks. This covers temporary probe PTYs revoked before asynchronous renderer removal arrives. Alternate-screen applications retain xterm's fixed-grid resize behavior.
- A tile fully covered by a maximized sibling keeps its attachment and renderer parser live, but hides only the xterm screen after the tile's fade. Chromium skips the hidden screen's layout and paint; xterm's visibility observer defers regular refreshes and requests a complete repaint on restore. Selection/resize work may still update the backing renderer while covered. The outer fitting box retains its geometry, including during window resizing; output, acknowledgements, scrollback and selection remain owned by the same xterm. Reduced motion hides the screen immediately. Native window occlusion policy is unchanged.
- The host forwards headless xterm protocol responses to the PTY while it is alive, independent of attachment. Views suppress the corresponding device-attribute, status, mode, and status-string query handlers so each query has exactly one response owner. Keyboard, paste, and mouse input remain renderer input; attachment changes never transfer query ownership.
- Color state also belongs to the host: OSC 4 (palette) and 10/11/12 (foreground/background/cursor) queries, sets, and 104/110/111/112 resets use shared public-parser handlers. Only the host handler writes replies; the renderer handler applies colors without answering queries, including mixed set/query commands. Colors accept xterm-compatible hex and `rgb:` forms; unsupported names and malformed entries are ignored. The palette starts with xterm's 256 defaults, and foreground/background/cursor use the brand ink/bg/accent tokens. Main sends the resolved terminal palette on creation, including remote shell and agent launches before startup color queries can be answered, and validated, terminal-ID-scoped updates on changes. The host and renderer reset application-set colors only when the resolved palette changes. Equivalent palettes preserve overrides across theme selections and attachments. Parser barriers order these updates with output, and attachment snapshots include all color state, so changes while hidden appear on reattachment. Keyboard, paste, and mouse input are not filtered.
- Opening a terminal sends a serialized snapshot (`@xterm/addon-serialize`) through the data channel, then streams live output. Terminal Settings supplies the host and renderer with a block, bar or underline cursor and a blink preference. The default is a blinking block. Changes apply to open terminals and set the defaults for new terminals. The host orders typed blink options with PTY output and snapshots. The renderer applies them through its write queue using the attachment token, with no inserted bytes or output acknowledgement. DECSCUSR still overrides the defaults until the program resets its cursor style. The host supplements serialization with cursor visibility (DECTCEM), blink options and DECSCUSR overrides, scrolling margins for both buffers, and restores origin mode before positioning the active cursor. Cursor overrides use a checked, pinned xterm internal representation because the public modes API and serializer omit them. Renderer control updates preserve application cursor choices; exited views hide the cursor and disable blinking. The textarea stays read-only while attachment/lifecycle work is busy, matching the input guard even if focus and cursor paint arrive before the attachment RPC settles. Snapshots explicitly restore both visible and hidden cursors, including when an exited renderer view is reused: xterm 6 reset does not clear its hidden-cursor flag. Before attachment replay for a different live session, the renderer initializes the view with a visible cursor so compatible older daemons whose snapshots omit DECTCEM cannot inherit another session’s hidden state. Reattaching the same live session preserves its last cursor visibility across reset; exiting or releasing the session clears that identity. Explicit cursor visibility in newer snapshots overrides that fallback, including application-hidden cursors. A pending right-edge wrap is recreated by replaying the cursor row with the pinned serializer after restoring margins, preserving cell styles and the current pen. Normal-buffer margins are restored before entering the alternate buffer, so leaving fullscreen mode retains normal scrolling. xterm 6 does not expose margins publicly; the snapshot helper checks its pinned internal buffer representation and rejects attachment if incompatible; pending-wrap restoration also checks the pinned addon’s internal row serializer. A headless parser barrier keeps the snapshot and live stream contiguous. Each attachment has a fresh token; acknowledgements must carry that token, so delayed callbacks cannot acknowledge a new view.
- Parser backpressure pauses a PTY above 262,144 queued UTF-16 code units and releases it below 65,536, regardless of attachment. This prevents the headless write buffer from overflowing. Separately, view backpressure uses the same watermarks for unacknowledged output while a view is attached. Both conditions must clear to resume; detaching only clears the view condition. No PTY pauses merely because it has no view.
- The activity meter and last-lines buffer read from the same stream in the host. One 100 ms timer batches changed UTF-8 bytes-per-second rates for all terminals, exponentially smoothed with a 500 ms time constant. Rates decay to zero; the timer sleeps once all meters are quiet and zero. Quiet fires once per output burst after 500 ms for a trailing question, y/n, password, or Enter prompt, otherwise after 2 seconds. New output restarts the debounce; pending parser writes prevent quiet classification. Prompt detection reads the parsed tail once after 500 ms of silence and caches the result until new output, so output delivery never scans trailing blank scrollback. A terminal silent from launch gets its first quiet event after 2 seconds. Exit and removal cancel the meter. These are timing hints, not attention verdicts. Main exposes quiet callbacks for the evaluator and forwards activity only for live owned terminals; view attachment does not affect measurement. Terminal tails use the active screen and its scrollback, including populated rows below the cursor. They omit trailing whitespace-only rows before applying the requested line limit, preserve interior blank rows, and return an empty list for a blank buffer.

`node-pty` is pinned to `1.2.0-beta.15` to include the upstream
[ConPTY handle-table synchronization fix](https://github.com/microsoft/node-pty/pull/922).
The stable 1.1.0 release can race native exit watchers against other exits, creation,
resize and termination, crashing the utility host during multi-terminal shutdown.
Replace this prerelease pin with the next stable release containing the fix when it ships.
The exact prerelease pin avoids a local native patch; Electron tests exercise
concurrent terminal exits and shutdown, and all three platforms validate packaging.

The host uses Electron's `utilityProcess.fork`, not a Node child-process fork, so RunAsNode stays disabled. The native node-pty module remains unpacked from ASAR; Windows continues using the ConPTY DLL to avoid its Node helper path. After the native rebuild, packaging restores `conpty.dll` and `OpenConsole.exe` beside the rebuilt addon from node-pty’s matching architecture prebuild; node-gyp clears these postinstall files during rebuild. The three-platform CI matrix runs the packaged executable and tests its PTYs and detached snapshots with the disabled fuse verified.

The stop response includes a validated boolean acknowledging whether the host
signaled a running process. The host publishes the exit event after draining the
final screen output and before acknowledging stop. An already exited PTY returns
false. Main-owned review automation uses this acknowledgement to distinguish
expected stop exits from natural failures.

Host requests and responses are validated at runtime and carry terminal IDs; request/reply pairs also carry a monotonic request number. Each attach has a main-generated view generation so late output from a previous view is ignored. Creation IDs are allocated in main. Unknown and duplicate IDs are rejected by the host. A local kill can remove the
session before its acknowledgement times out. Main accepts a matching
`unknown-terminal` error on kill as completed removal only after observing that
session's exit. Other failures remain retryable. Renderer payloads cannot choose executables or working directories. A local request exceeding its 10-second deadline rejects only that operation. Main
then sends one coalesced `ping {id: "host", request}` liveness probe, answered by a
runtime-validated matching `pong` directly on the host event loop, independently
of terminal parser and shutdown barriers. Ordinary replies, activity and stale or
foreign pongs cannot satisfy it. Liveness has a five-second monotonic reply deadline and a
15-second probe limit measured from the first unanswered probe. Before deciding,
main crosses a timer and poll/check turn. The whole drain cycle, from starting
that timer to its final `setImmediate`, must take under 100 ms: earlier check-phase
work can block main after poll while a valid pong queues. A late cycle retries the
whole cycle without renewing the probe limit. Past that limit,
`MAX_LATE_DRAIN_RETRIES` permits at most three extra cycles; a prompt cycle can
retire a silent host immediately, and exhaustion retires it even if every cycle
was late. This bounds the number of additional receive attempts when main stalls
on every cycle. Main cannot execute while blocked; on resumption, a delayed final
callback gets a fresh drain opportunity within that fixed retry budget.
A deadline turn delayed by more than 100 ms can still grant a fresh five-second
reply window, clamped to the 15-second limit. There are no CPU or event-loop-lag
discounts, so overlapping measurements cannot count lost time twice, and neither
missed turns nor late drains renew the probe limit.
The 15-second limit covers the measured six-second main pause plus a fresh
five-second reply window (about 11 seconds total), with four seconds of margin;
the focused real Electron case measured silent-host retirement at 5,004 ms.
Tests preserve both the 10011/10012/10061/16012 ms delayed-main trace and the
5008/5124/16008 ms pause inside the drain cycle, with both sessions surviving.
A host that stays blocked past its reply window is still killed and its live
terminals report exit. Other request timeouts do not renew an existing probe. Failed initial attachments
detach their view and invalidate pending replay; optional exit refresh failures retain the
visible view and attachment capability for a later replay; failed creation removes its ID to
avoid an unreachable PTY. Remote transport deadlines and reconnection are unchanged.
A host exit, broken transport or unanswered liveness probe rejects pending operations,
marks live terminals failed (`terminal:exit` code -1), and removes views. Exited terminals are not reclassified. A later create starts a fresh host; old IDs cannot address new sessions. The board displays terminal failures and offers Restart shell for its local shell. Confirmed quit requests native PTY shutdown in the host and reports failures without closing the window, allowing a retry. Shutdown RPC has a 15-second deadline to accommodate the native exit barriers. Final disposal waits for the utility process to exit, with a 12-second fallback for an unresponsive host. Main records abnormal utility exits with exit code and PID plus Electron’s `child-process-gone` reason and native exit code, correlated by a unique service name per host. Electron's utility exit event does not expose a signal. Host stderr is discarded: xterm parser errors can include terminal-supplied values,
so even bounded raw stderr is unsafe. Failures retain fixed reason, code, PID,
native crash metadata and the numeric conditions described below; no raw stderr enters errors, console diagnostics or disk. Abnormal exit records also appear in Electron test diagnostics/JUnit, including crash details delivered after the utility exit event. An unexpected zero exit still rejects pending operations and is logged; successful final disposal adds no exit record. App event listeners are released on host replacement or final disposal.
Abnormal records and local request timeouts survive restart in the profile's private
`terminal-host-diagnostics/exits.json`: an atomic, synced version-3 object with
separate arrays of JSON-encoded metadata records. The exit reserve retains up to
32 records (timestamp, fixed reason, service identity, PID, code or null until
reported, native crash details). The timeout reserve retains up to 16 records,
containing only timestamp, fixed command type and monotonic elapsed milliseconds.
It includes every local operation deadline, including shutdown; it never records
terminal/request/view IDs, arguments, input, output, snapshots or tails. Timeout
storms cannot evict exits. A separate reserve retains 16 near misses: matching
liveness replies taking at least 1,000 ms (`late-reply`), drain cycles taking at
least 100 ms (`late-drain`), and delayed deadline turns that grant the existing
clamped reply window (`late-turn`). Each contains timestamp, fixed kind, reply
latency (null for drain/turn observations), elapsed time since the first unanswered
probe, total late drain cycles and observed main delay, all in monotonic milliseconds.
Prompt replies add nothing; observations never change watchdog decisions or limits.
On reload, malformed near-miss entries are dropped individually without blocking
exit or timeout writes. Near-miss timestamps must be canonical 24-character UTC ISO
strings with a valid calendar date; unknown fields are discarded and numeric
metadata is restricted to nonnegative safe integers or null.
Each new exit record includes a fixed cause: `watchdog-kill` for liveness expiry,
`foom-kill` for other main-initiated retirement, or `host-exit` for independent exit.
A snapshot frozen before failure cleanup records live local terminal count,
Electron's host working-set memory in KiB (null when unavailable), milliseconds
since the last validated host message (or host start if none), and main delay.
Main delay is the peak native event-loop delay since the last validated host
message (or host start), subtracting
the monitor's 20 ms resolution, or a larger observed liveness delay. It is diagnostic
only; it never discounts deadlines. Electron may have removed an exited host's
memory metric before notification. Late native exit updates preserve the frozen
snapshot and cause. Version-1/2 history remains readable; old records need not
have these new fields. Pending writes coalesce into the same bounded reserves.
Startup strips legacy stderr and extra fields before rewriting earlier exit history;
it adds no event for a normal launch. Late native details append safe exit updates.
The directory is owner-only (0700), files are private (0600, private ACLs on Windows),
and redirected or insecure paths are refused. Final disposal flushes pending writes;
storage failure reports a fixed console error without preventing terminal recovery.

The eight-CLI startup-output Electron case verifies burst/backpressure behavior;
it does not establish timeout isolation. A separate real-deadline case holds one
request unanswered while its fixture CLI remains alive and answers new input,
checks the timeout metadata, and verifies a real parser-error marker never reaches
the durable log. The original incidents' stalled operation remains unknown; the
new timeout records provide command type and elapsed time without terminal content.

The current main-only launch contract is `TerminalSpec` in [shared/terminal-host.d.ts](../../src/shared/terminal-host.d.ts); renderer callers cannot select executables, cwd or environment. Main authorizes checkout identity before creating the host session.

The base environment removes `npm_*` and `ELECTRON_*` variables. When launching an agent directly, Foom resolves the user's `PATH` from their login shell, because GUI apps on macOS start with a minimal `PATH`.

Wheel input in an alternate buffer without mouse tracking is translated to Up/Down by the
renderer using xterm's public custom wheel handler. Application cursor mode selects SS3
(`ESC O A/B`); otherwise it uses CSI (`ESC [ A/B`). Pixel deltas accumulate into line steps;
line/page deltas are normalized, direction changes and attachment changes reset the remainder,
and one event sends at most 100 arrows. Normal-buffer scrolling, mouse reporting and Ctrl-wheel
retain xterm's handling. Input still passes through the selected terminal's ID-scoped bridge.

The [visible-streaming investigation](terminal-rendering.md#visible-streaming-investigation-711)
profiles parser/render work and records repeated CPU, frame and echo measurements.
Frame-coalesced writes, row containment, compositor promotion and alternative
unfocused dimming were rejected because they did not provide a reliable combined
CPU/latency benefit. The visible write path, token-scoped parse acknowledgements
and backpressure remain unchanged. Prototype tests cover byte-identical mixed-
chunk normal/alternate buffers, delayed ACKs, watermarks and ordered resize stages.


## Terminal context menu (#936)

Right-clicking a terminal outside a link opens a pointer-positioned menu: Copy (disabled without
an xterm selection), Paste, Select all and Clear, then a separator and the tile's
existing Split/Grow pads. Clear removes the visible view's scrollback with xterm's
clear operation; it does not send a command to the shell. Copy and Paste focus the clicked terminal, independently of Copy on select.
Board Copy uses the native clipboard command. Settings recipe Copy writes the
captured selection through an IPC call scoped to the attached recipe and bounded
to 65,536 UTF-16 units. Paste shares the explicit main-owned
operation with keyboard paste, preserving xterm's bracketed-paste handling.
Commands are discarded if their view has changed sessions or detached.

With mouse tracking enabled, plain right-click belongs to the running program;
Shift+right-click opens Foom's menu. Without tracking, plain right-click opens it.
On macOS Ctrl+click follows the same rule. Menu-owned presses are captured before
xterm can clear the selection or report them to the program. The menu remains open across xterm
scroll events from focus changes or output. There is no helper copy. Escape and outside clicks dismiss; shared menu focus restoration returns
to the originating terminal, preserving a newer outside focus choice (#903).
The [board rules](board.md) own the unchanged directional controls.

## Links in terminal output (#1065)

OSC 8 targets and plain HTTP(S) URLs have a link-specific menu containing only
Copy link and Open link, including from any row of a wrapped link and with no prior
pointer movement. It has no selection commands or Split/Grow pads. Non-link targets
keep the ordinary terminal menu. Right-click preserves the xterm selection, which
can still be copied from the non-link menu. Both menus retain the existing keyboard
navigation, dismissal and focus restoration. Links remain
usable in attached output after a normal process exit.
Only a trusted primary-button gesture or keyboard Enter on a focused link opens;
right and middle clicks never activate, including after a preceding primary click.
Mouse-reporting applications retain right-click; Shift opens Foom's menu as above.
Hover and keyboard focus highlight every visible segment of a link; hover exposes
the complete target URL. The link overlay never intercepts pointer selection or
mouse reports. Parse, scroll and resize events only mark links dirty; the one
viewport sweep runs from xterm's coalesced render event, never from per-line
parser scroll callbacks. Cursor-only frames do no sweep when links are clean. Output parsing alone never opens or copies anything.

OSC 8 uses its complete target even when its label differs or spans rows. Plain
URLs join only rows xterm marks as soft-wrapped. Hard-newline plain URLs stay
separate; Foom never guesses that the next row continues a URL. No real Claude
Code sign-in capture was taken for this issue, so whether that screen uses OSC 8,
soft wraps or hard wraps remains unknown. OSC 52 clipboard support is separate
work in #1073.

The renderer's pinned-xterm adapter reads OSC IDs from cells and resolves their
registered target through xterm 6's OSC service, with runtime shape checks.
The active extended-attributes flag is checked before reading its OSC ID; reused
xterm cells retain stale extended values even when that flag is off. It
never substitutes label text for an unavailable or refused OSC target. Lookup
is bounded. Native xterm OSC
activation is inert; Foom independently checks the gesture and pointer coordinates.
Keyboard links precede xterm's input in Tab order and share the same lookup,
highlighting and activation path. Shift+F10 or the Menu key opens the focused
link's context menu, including while a program owns mouse reports.
Headless snapshots retain OSC targets through a synchronous, scoped facade around
the pinned serializer's buffer-range method. A read-only planning pass counts
contiguous OSC runs over the ranges actually serialized (including cursor-row
replays); a second pass adds metadata. Snapshots without linked cells use the
first result directly. Wide-character width-zero placeholders and contiguous
soft wraps do not split a run. The target-bearing opening/closing reservations
are bounded to 4,194,304 UTF-16 units, including an open live pen. Every occurrence
of an OSC ID is retained or degraded together. IDs touching visible rows in
both buffers receive budget first, followed by history from newest to oldest.
Excess IDs use
fixed inert OSC markers; cells, SGR, widths, cursor accounting and wrapping stay
intact. Fixed inert markers are outside the target reservation; the host retains
its original metadata. Normal/alternate splitting uses the same serialized
result's checked transition marker. No wrapper survives success or failure.

The ordinary transport bound may reduce replayed history, then replay all visible
cells in one opaque run if targets still prevent fitting. That run ends at the
snapshot boundary: the actual host OSC pen (closed or open) is always restored
before live output, independently of historical target degradation. The remote
daemon uses this same manager snapshot, includes the restored pen in its counted
payload and forwards live data afterward. Refused/degraded labels never become
plain links, and later unlinked output remains unlinked. OSC targets must never
make an otherwise fitting visible screen impossible to reattach.

Pinned xterm limitation: ESC 8 or leaving the alternate screen can clear the
active extended-attribute flag while retaining a dormant `urlId`. A later SGR
underline operation can re-arm it on the host. Replay restores the active pen,
not this dormant metadata, so that later cell remains unlinked in the view until
an explicit OSC 8 open. Recreating an inactive ID through ESC 7/8 would overwrite
the application's saved cursor and attributes; preserving those would require
additional saved-state internals beyond the current adapter. This fails closed;
replay never grants a stale inactive target link authority.

Main revalidates the registered board main frame, owned attached terminal ID,
URL type, length (at most 16,384 UTF-16 units), URL parse, HTTP(S) scheme and
hostname length (at most 255 characters, keeping the host disclosure bounded). Targets
must be printable ASCII, exactly equal to parsed `URL.href`, and contain no
username or password (userinfo). Noncanonical forms, Unicode look-alikes and
default-ignorable/format characters refuse. Control,
whitespace and bidi presentation characters refuse. Copy uses main's clipboard
write path and preserves the exact target. Open uses Electron's browser opener,
never a shell command. Both capabilities are local; neither is exposed to the
remote host or agent control tools. The window-open, navigation and CSP policies
remain unchanged.

**User decision (#1065): every link activation shows Foom's trusted confirmation
with the full target URL. Nothing skips it.** This replaces the user's earlier
matching-text skip rule. Plain URLs, matching or differing OSC 8 labels and long
OAuth URLs all confirm, whether activated by primary click, Enter or Open link.

The owning board's separate trusted window shows the parsed host and full wrapped,
scrollable target. Cancel is focused by default, so Enter initially cancels;
opening requires approval with Open in browser. The existing trusted-window
presentation, input and approval guards remain in force. Only one open request
per board can be pending. Detachment, view replacement or renderer loss cancels a
pending request; main rechecks the attachment lease after approval before opening.
Copy link writes the exact validated target without a confirmation.

## Image paste (#937)

Keyboard paste and context-menu Paste capture the clipboard only on that explicit
action. Nonempty plain text, including whitespace, wins. With no text, one PNG,
JPEG, WebP or GIF image is normalized to a metadata-free PNG by a disposable
main-owned decoder process; animation contributes its first frame only. No renderer
receives image bytes or arbitrary file access. File lists and unsupported data refuse.
Chromium performs an initial browser-process image decode before these limits;
see the [accepted clipboard residual](privacy.md#image-paste-937). Foom adds no
main-process image conversion and sends encoded bytes straight to its worker.
Limits after clipboard acquisition are 4 MiB encoded and normalized bytes, 8,192 pixels on an axis, 16 million
pixels and 16 retained files / 32 MiB per session. Paste operations are serialized per session, with at most 16 queued gestures;
overflow refuses with a fixed result. Each gesture captures its own snapshot.

Image paste is available for local launches of bundled Antigravity (agy), Claude,
Codex and Pi, their orchestrator-owned remote child launches, and their launches
in the remote account's home from a registered host's Machines menu (#1307).
Direct human launches into a registered-host repository or worktree, shells,
other agents and config providers show “Image paste is not supported for this
session.” Text paste is unchanged. Foom inserts exactly one
`[pasted image '<absolute path>'] ` reference with recipient quoting and a trailing
space, using xterm paste and no Enter. It never rewrites or submits the message.
User input is ordered behind a pending paste, so Enter cannot overtake clipboard
preparation; Foom never adds Enter. Failed/cancelled paste discards buffered input
rather than replaying it. The input buffer is bounded to 65,536 UTF-16 units.
Switching/detaching/closing a view invalidates delivery and aborts pending work.

Local PNGs live outside checkouts in a private account/profile temp root with a
random directory per launch. Directories are 0700 and files 0600 on POSIX; Windows
uses current-user-only protected ACLs. Startup purges owned leftovers. Closing the
session deletes its files; hiding a tile does not. There is no age expiry.
Remote images use the existing SSH management path, protocol 3, a rotated
connection-owner capability and a daemon-chosen per-session `.foom-host/images/`
directory. One upload per host is bounded to 60 seconds after negotiation, under
#947's separate bootstrap/operation budgets and abort signals. The daemon checks
canonical base64, PNG dimensions, size and SHA-256; remote paths are never opened
on the hub. SSH loss leaves a live remote session's completed images intact;
actual exit/close and daemon startup own cleanup. See [privacy](privacy.md#image-paste-937)
and the [design and hand checks](../design/937-image-paste.md).

For Machines-menu launches, main uses its validated launch or restore record, and
the daemon independently authorizes the running agent from its own launch facts.
See [human machine sessions](hosts.md#human-machine-sessions-1024) for reconnect
and older-host behavior.

## Remote shell spike (#754)

Every CI/release package carries a same-commit catalog for `linux-x64`, `linux-arm64`,
`darwin-x64` and `darwin-arm64` (#825). Each target has `foom-host.gz` and a
manifest containing app version, protocol, source revision, expanded size/SHA-256
and gzip size/SHA-256. Packaging refuses a partial, mixed-revision, incompatible
or corrupt catalog. Both builders derive the full checkout commit with Git;
packaging requires every included source to equal the app checkout, even outside CI.
Local packages may warn and omit the entire catalog when any entry fails validation
(#848); sealed metadata marks the omission and remote shells refuse with
"Remote host artifact unavailable in this local build." unless a verified explicit
artifact is supplied. The sealed-omission preflight runs before any SSH process;
its fixed application error code survives the transport/client launch path and IPC.
Remote output can never select that diagnostic.
See [local and strict packaging](../validation.md#bundled-remote-host-artifacts-825).
`development` is never a packaged source revision. There are no runtime artifact downloads.

Darwin catalog signing assembles the SEA from verified same-run build inputs
(#851). The node-pty addon and spawn helper are signed before embedding, with the
same identity as the host. Developer ID hosts grant only allow-jit and enforce
library validation; only ad-hoc signatures retain the exception. Extraction keeps
its owner/mode/hash checks. The check and path-based load are still separate
filesystem operations: Developer ID library validation rejects unsigned/other-team
substitutions, while Linux/ad-hoc builds retain that same-UID race. See
[artifact and validation details](../validation.md#bundled-remote-host-artifacts-825).

Launch with `--remote-shell-spike=SSH_ALIAS` to route the **home shell** to that
host. A bounded SSH `uname -s; uname -m` probe accepts only Linux/x86_64,
Linux/aarch64, Darwin/x86_64 and Darwin/arm64. Only those fixed mappings select
catalog paths. The selected manifest must match the app source revision, version, protocol and
remote platform. The expected revision comes from trusted `build/build-metadata.json`
inside ASAR, independently of the unpacked catalog; missing or malformed revisions
are refused. Both compressed and expanded hashes and sizes are checked before
upload. Missing or mismatched artifacts fail closed. Bootstrap rechecks uname on
every connection, including reconnects, before touching the cache or uploading.
One worker serializes artifact reads, hashing, and compression or expansion. Every
request rereads and hashes the bounded, non-symlink artifact and manifest files.
An identical content key, including the expected revision and compression mode,
reuses the completed verification. Main retains one verified upload and its
metadata per supported platform and architecture. The worker hashes expanded
bytes as they stream. Changed bytes or metadata are fully verified again, and
failures never populate the cache. Paths and timestamps never establish artifact
trust.

For native development, `node scripts/build-remote-host.mjs` with Node 24 on
Linux/macOS produces `build/remote-host/foom-host`, `foom-host.gz` and
`manifest.json`. The optional main-only `--remote-host-artifact=/absolute/path/to/foom-host`
override still requires a valid full source commit and checks version, protocol,
hash and remote platform, but explicitly permits a different commit from the app. Build the app
before building this developer artifact because app builds clear `build/`.
Worktree/config shells and agents remain local. No host, artifact, executable or
environment selection is added to IPC. Settings and host inventory are phase 4.

Darwin hosts use ad-hoc signatures in native, PR and development builds.
#844 amends #825's option C decision because Apple inspects compressed hosts
inside the notarized desktop app. The existing main-only Release signing pass
unpacks and Developer ID signs both Darwin hosts with hardened runtime, secure
timestamps and the dedicated Node remote-host entitlements before sealing the app. It regenerates
and verifies compressed and expanded sizes/hashes, preserving version, protocol
and the source revision pinned inside ASAR. PR CI exercises this pass ad-hoc;
fixture Apple tools test both identities without credentials. No Release
configuration changes. SSH uploads have no download quarantine; bootstrap integrity
still comes from the manifest hashes, including expanded SHA-256 after upload
and on cache reuse. See [signing validation](../validation.md#bundled-remote-host-artifacts-825).

The home row still describes the local home location in this developer-only spike;
the command in quit confirmation identifies `ssh SSH_ALIAS`. Do not infer remote
filesystem membership from the local home row.

System SSH is spawned with an executable plus argument array (`shell: false`),
the streaming equivalent of execFile; unlike execFile it retains no lifetime output
buffer. Host aliases/user@host accept only a narrow ASCII grammar, cannot start
with `-`, and are bounded. SSH uses BatchMode and clears configured forwarding;
the user's own SSH config, keys and agent handle trust. CI and all development
verification use fixture SSH, a controlled PATH and temporary HOME; they never use
real SSH material or hosts. Nothing edits SSH configuration or installs software
system-wide. A fixed, quoted POSIX bootstrap uses head, gzip, SHA-256, and atomic rename
to upload the gzip level-1 artifact through that same stdio connection, into private
`~/.foom-host/<version>/<sha256>/foom-host`. The exact gzip byte count is read before protocol traffic, decompressed into a
private temporary file, checked against the expanded size and SHA-256, then
atomically installed. Failed/truncated uploads are removed. Cached bytes are
hash-checked too.
First-time upload/negotiation has a 120-second transport deadline and a 125-second
shell-create deadline; remote agent creation adds its separate 120-second
preparation/authorization budget to the outer create deadline. Normal terminal
requests retain their 10-second deadline.
No remote text is interpolated into commands. Existing symlinks/unsafe directories
are refused. Linux requires gzip and standard coreutils; macOS uses shasum when sha256sum
is unavailable.

The wire format is a 4-byte unsigned big-endian byte count followed by UTF-8 JSON
`{version:2,message:...}`. Frames are capped at 8 MiB before allocation; invalid
lengths, UTF-8, JSON, envelope versions, payloads and foreign IDs close the channel.
Responses above 65,536 UTF-16 units are transmitted as ordered fragments, each
with terminal ID, offset and total. The client permits one contiguous response
at a time, requires fixed-size chunks except the final chunk, bounds the total
to 32 Mi UTF-16 units (64 MiB of string storage), and validates the reassembled
response before publishing it. Malformed, interleaved or excessive responses
close the channel. The 8 MiB per-frame cap remains unchanged. The daemon writes
one frame at a time, queues live output behind replay, and finishes replay before
acknowledging attach or processing another attachment.
Replay budgets include the complete JSON-encoded response, reset and color state.
If retained history exceeds the message cap, replay falls back to the visible
normal/alternate buffers, cursor and modes, omitting scrollback from that replay.
Blank visible cells retain their background colors in both buffers, including
trailing blank rows omitted by the pinned serializer. The daemon's retained
history is not erased and remains available to tail requests.
Both peers negotiate the SHA-256 build identity before operations. The daemon hashes
its own executable once at startup to publish that identity. The short-lived
`--connect` process only relays the hub hello and daemon response unchanged; it
does not compute an unused executable digest (#1098). Bootstrap still verifies
the remote executable on every connection before starting that relay. Shell sessions
permit open, attach/replay, input, resize, theme, acknowledgement, screen,
tail, stop and close; they cannot create arbitrary commands or shut down the
daemon. Version 2 also supports the separately authorized [phase-2 agent launch](agent-launch.md#remote-agent-phase-2-755): prepare/start/activate, reduced hooks, typed control calls/replies and validated child input for agent sessions only. Registered-host review loops (#942) use host HEAD/dirty snapshot evidence and
the existing host-bound forge tracker; each remote reviewer and author resume
rechecks pinned evidence before starting its PTY. They retain the restricted
child identity and tools. Developer spike mappings and detached remote review
checkouts still fail with `remote_review_unsupported`. Every ordinary
remote child launch captures its authenticated parent generation and launch
operation, then synchronously rechecks both immediately before `agent-start`.
Parent exit, revocation, replacement or a non-current operation aborts preparation
and revokes the prepared endpoint/files. Human remote resume likewise retains
only the exact live parent generation.

The daemon chooses its own HOME and environment, and starts an
interactive login shell (`-i -l`): its own `SHELL` if it is an absolute path to an
existing executable regular file, otherwise the account shell from
`os.userInfo().shell` under the same validation, finally `/bin/sh` if neither is
valid (including unavailable account lookup). Neither hub nor protocol selects it.
It supports at most 32 full sessions plus a separate reserve of four pending
connections for negotiation, cleanup and takeover, with at most 36 sockets total.
Negotiation and idle connections have a ten-second deadline. Management requests,
including inventory and confirmed End, switch to a seven-minute budget; agent
preparation has a separate two-minute budget. Acquiring a live session releases
the connection reserve slot and cancels its deadline. Cleanup and missing/exited
session queries retain the ten-second deadline. Outstanding cancelled operations
retain a separate bounded reserve until settled; see [Hosts](hosts.md).
The reserve cannot create a 33rd session. Operations are serialized per connection,
and a backlog above 256 operations is rejected. Only the current connection can operate
on its selected ID. An `open` with an existing ID transfers the session and
disconnects its prior connection; its only protection is the 0600 socket plus an
unguessable terminal ID, so IDs must never be exposed to remote processes through
environment, arguments or files. Phase-2 agents preserve this with separate
per-launch hook/control credentials and sanitized child identities.

The detached per-user daemon owns PTYs, headless screens and independent parser
backpressure. It listens only on a 0600 Unix socket `~/.foom-host/host-v2.sock` under
a 0700 owner-checked directory. HOME must be canonical, owned, nonlinked and not
group/world writable. Socket paths above 100 bytes are refused. No TCP listener
exists. A pre-existing socket is never unlinked during startup. Protocol-2 peers
advertise build identity and explicit compatibility. A busy compatible daemon stays
in place for newer hubs. A sole client negotiating a different build may retire an
idle daemon only with no sessions or outstanding operations, including cancelled
work still settling. Shutdown gates further
requests before listener disposal; the hub retries verified bootstrap at most twice.
Legacy coexistence and explicitly confirmed cleanup follow [Hosts](hosts.md#persistent-remote-sessions-757-pr-2). Unnegotiable peers refuse. A stale socket after SIGKILL still requires manual removal
after confirming the daemon is gone. SIGTERM/SIGINT stop PTYs and remove the socket.

Disconnect detaches only the view, so hidden/disconnected shells keep consuming
output. After an established SSH stream drops, the hub makes up to five reconnect
attempts, opening the same terminal ID and replaying a fresh screen with reset,
then live output. Every `open` requires a runtime-validated boolean `reattach`:
first creation sends false, restoration sends true. Both launch envelopes reject
unknown fields. `open` and `agent-open`
carry optional `dark` (boolean) and `theme` (the complete resolved terminal palette),
validated by the existing host theme validator. The daemon passes `theme`, falling
back to `dark` then light for older hubs, to terminal creation. Agent preparation
retains these fields until authorized `agent-start`; shell and machine launches
use them at creation too. Existing sessions ignore these startup fields on
reattach, preserving application-set colors. The hub does not replace an unchanged palette on reconnect. Explicit theme
changes made before the initial reattach handshake or while disconnected, or sent
without an acknowledgement before SSH loss, are replayed after the live open
reply and before attachment until acknowledged; later reconnects retain
application colors again. Restoration does not duplicate a palette replacement
already sent on the current connection, even before its acknowledgement arrives;
an unacknowledged update still replays on the next connection.
Only view-reported dimensions are restored: a saved
session's initial 80x24 creation grid must not resize its live remote PTY. An open
with no state to restore completes immediately and clears its reconnect deadline. See the [remote palette protocol](../contracts/remote-palette.md).
Its typed `open-result`
reports `live`, `exited` (with the real exit code), or `gone`. A reattach never
creates a shell: a missing or currently removing ID returns `gone`. The hub ends
the tile through its normal terminal-exit path (fixed code -1 for `gone`), without
replaying/resetting its last displayed screen, counting a transport failure or
retrying. An exited tombstone supplies its real exit code instead. No fresh shell
can silently replace a disconnected tile. The PTY owner includes the reset in its counted snapshot, so
renderer acknowledgments account for exactly the bytes it delivered, including
large replay above the view high-water mark. It restores dimensions, retains daemon-owned colors and
gives the view a fresh token. Only successful completion of all restoration
operations, including the attach result after the complete replay, resets the
retry allowance. An open acknowledgement followed by a replay disconnect still
consumes an attempt; five such attempts terminate the transport and fail the tile.
The 120-second connection deadline remains active throughout reconnect negotiation,
open, state restoration and replay, and is cleared only after all restoration
acknowledgements arrive. An unanswered internal request kills that SSH stream and
consumes an attempt; partial progress does not extend the deadline. All connection
retirement (deadline, protocol/stream/process errors, exit/close and disposal)
invalidates the connection before signalling SSH. Buffered responses cannot finish
restoration or renew the retry allowance. Retirement consumes an attempt once and
schedules retry or terminal failure without waiting for process close. A retired
SSH process receives SIGTERM, then SIGKILL after a one-second grace if it has not
exited; its remaining stdio is released after that grace. Late process events
cannot consume another attempt or affect the replacement connection. Disposal
uses the same bounded cleanup without reconnecting.
Input interrupted by disconnect is failed rather than replayed. Slow output above
1 MiB of queued live updates or socket writes disconnects the view; headless parsing continues.
Quit/dispose disconnects remote shells; explicit Stop or Close terminates them.
Workspace restore already reuses each saved home-shell terminal ID, so after a hub
restart a restored remote tile reopens its live daemon session with screen replay
(verified on a real host). Discovering unsaved sessions follows the [profile-scoped recovery rules](hosts.md#persistent-remote-sessions-757-pr-2).
Live sessions never end automatically and have no detach expiry timer (#757).
Profile-scoped reconciliation and confirmed cleanup of foreign/untagged sessions
follow [Hosts](hosts.md#persistent-remote-sessions-757-pr-2). Disconnected exited
sessions dispose their PTY and headless screen and retain an exit code, profile
tag and bounded expiry timer. A compatible daemon advertises
`exitTailRecovery: 1`. The hub generates a random 256-bit key per child invocation,
sends it in the private spawn request and retains it in the transport's memory.
The daemon keeps a hash and retains up to 80 original headless lines in memory
before reaping, within the fixed input length limit. The exited open reply
includes those lines only for the same profile, terminal ID and matching key.
Peers presenting only the profile and terminal ID receive the exit code. Live
`attach` and `tail` use the socket bound by an accepted open. Once a protected
child exits, screen reads require a socket that proved possession of its key.
At most 64 tombstones survive, oldest first, independently of the 32 live-session slots. They expire 24
hours after exit/disposal starts. Queries do not renew expiry. Missing/dropped IDs
report `gone`. The hub applies the same ordered redaction and ownership checks
as for a live tail. Configured hub secrets stay in main. Shells and human-owned
sessions retain code-only exit records. Shutdown cancels tombstone timers.
See [measurements and fixture verification](../../spikes/remote-host/phase-1.md)
and the [repeated-bootstrap fixture profile](../../spikes/remote-launch-costs/README.md).


## Middle-click selection paste (#856)

Linux retains native primary-selection paste. Mouse-reporting applications own
middle clicks; Shift forces paste. macOS optionally emulates this through xterm's
`paste` path (including bracketed paste and newline normalization), enabled
by the profile-only `middleClickPaste` boolean, off by default. Settings → Terminal
shows its single checkbox on macOS. Windows has no
emulation or checkbox.

Each board renderer keeps its own last nonempty terminal selection, shared by
that window's terminals only. Selections over 65,536 UTF-16 code units are rejected
whole, preserving the previous buffer. Deselection, hiding a terminal and closing
its tile do not erase it. Disabling the option clears it; window close or reload
also drops it. Re-enabling starts empty. Preview/dialog and other-app selections
never enter this buffer. The buffer stays in renderer memory and is never copied to the clipboard or
disk, or synchronized across windows. Pasting sends ordinary terminal input
through the existing terminal-ID-scoped bridge. Paste is accepted only by a live,
visible, attached terminal that is ready for input.

## Copy on select (#872)

The profile-only `copyOnSelect` boolean is off by default on every platform.
Settings → Terminal shows **Copy on select** on macOS and Windows only, directly
below the macOS-only middle-click checkbox, without helper copy. Linux never
writes the clipboard on selection, even with a saved true value. xterm's public `onSelectionChange`
reports completed mouse selections rather than intermediate drag paints. A terminal-only
mouse-up fallback handles repeated selections whose coordinates xterm considers
unchanged, including a release outside the tile. Intermediate drags never copy; keyboard
and programmatic selection changes settle for 100 ms before copying. Empty and
oversized selections (over the shared 65,536 UTF-16 code-unit bound) never write,
and oversized selections are rejected whole. Deselection never clears the clipboard.
Only attached terminal controllers participate; Settings previews, dialogs and
other apps do not. Mouse-reporting applications produce no xterm selection unless
Shift forces selection. Linux primary selection behavior remains unchanged.

The renderer calls only the narrow write-only `copyTerminalSelection(id, text)`
preload capability. Main validates the registered board main-frame sender, owned
terminal ID, attachment to that sender and bounded nonempty string, then checks
the platform and current preference before writing the system clipboard. Linux
never writes through this capability. Foom never reads the
clipboard through this capability. The middle-click buffer remains separate and
never supplies clipboard writes. Selection text is never persisted.


## Remote child cleanup after restart (#755)

Explicit Close of a remote child uses its saved placement host alias, including
for a dormant row after hub restart. A fresh bounded SSH connection negotiates
the existing build identity and sends `agent-close {id, request}`. This operation
accepts only an agent session, stops and disposes its PTY, revokes its independent
credentials and removes its private launch directory before acknowledging success.
It never attaches a view or creates a process. A missing ID succeeds idempotently;
a shell ID or foreign operation is refused. The ID retains the existing private
socket/unguessable-ID protection and never enters the agent's environment or argv.
If connection or cleanup fails, Close retains the row and reports
`remote_host_unreachable`; session state carries that reason until cleanup succeeds.
An unreachable host retains its live sessions until an explicit stop or close;
there is no detached-session reaper.

Agent preparation/start failures return only validated `agent-failed {id, reason}`
frames using the fixed [launch reason enum](../contracts/control-mutations.md#launch-failure-reasons).
No host output or stderr enters the diagnostic channel.

## OSC 52 clipboard writes (#1073)

Settings → Terminal offers a profile-only `terminalClipboardWrites` switch, off
by default. Any program in an attached local or remote terminal can replace the
local clipboard without a click when enabled; the user could paste it elsewhere.
Only text writes to the default (empty) or explicit `c` clipboard target are
accepted. Primary, selection lists and other targets are ignored. Empty text
clears the clipboard. Queries (`?`) always receive no reply.

Both renderer and main validate strict base64 (padded or unpadded, canonical pad
bits), fatal UTF-8 and at most 65,536 decoded bytes. Malformed and oversized
requests are consumed whole. Main owns the clipboard API and independently checks
the current preference and attached terminal ownership. Terminal output cannot
change the preference. No clipboard reads or replies are added.

The host explicitly consumes OSC 52 without side effects. Live output reaches the
browser parser, but attachment, screen restore and full remote reconnect replay
use serialized parsed cells/modes from the headless screen, never raw output or
OSC 52 commands. Hidden output is consumed by the host and cannot write later
when shown. No clipboard command or content is persisted or logged by this feature.

## Closing input guard (#1048)

The main-only `setClosing(id, boolean)` capability blocks renderer attachment, kill
and input, and main reply/child input while cleanup retains an exited terminal.
It invalidates queued paste leases; detach remains available for view teardown.
Main's original host-aware kill still retains remote ownership on transport failure.

### Guarded parent wake (#548)

The main-only `wake-input` request validates terminal ID, the fixed sanitized
notice and manifest policy at the utility-host boundary. Check, Escape cancel and
submit operations drain the parser and reject pending output or an unmatched
cursor composer/layout. Submit encodes the complete line plus CR as one PTY write,
including bracketed paste when enabled. This is not an atomic provider input-state
fence; see the [accepted residual race](../orchestration.md#opt-in-idle-orchestrator-wake-548).
There is no renderer/control API exposing this capability. Older/remote hosts
refuse it; no raw input fallback is allowed.

Wake requests also carry a private, single-use eligibility token. Electron utility
process messages cannot clone SharedArrayBuffers; main owns a private temporary
inode containing a nonsecret nonce instead. Main synchronously truncates it when
eligibility is withdrawn (including focus, authority, enablement, input and execution
changes). The host performs a bounded synchronous, identity-checked read immediately
before both cancel and submit writes, after the asynchronous parser barrier. A
withdrawn token never becomes valid again. Replies/timeouts release the token;
shutdown revokes and removes the private temporary directory. No input, output,
credentials or durable authority is stored in these files. Cleanup precedes the
final token observation, and that observation and its PTY write run in one
synchronous host tick with no await, callback or event-loop turn between them,
separately for cancel and submit. This is not cross-process atomicity: if main
observes and revokes eligibility during that final synchronous check-then-write,
that one write can still go through. Nothing later is written after withdrawal;
subsequent operations require a fresh eligibility check. There is no wall-clock
bound on this synchronous window under OS scheduling. The separate documented
provider input-state race also remains.

## Local host lifecycle (#861)

[LocalSessions](../../src/terminal-host/local-sessions.ts) wraps TerminalManager
for the [local session contract](../contracts/local-sessions.md). On eligible Unix profiles,
[LocalShells](../../src/main/terminals/local-shells.ts) brokers one authenticated
desktop lease. TerminalHostClient selects an owner at creation, then routes every
operation and event by that ownership until removal. Only plain local interactive
shells qualify. Agents, config shells, probes and setup recipes retain the utility process,
so their hook, MCP and evaluator lifetimes stay together through #862.
Renderer terminal IPC and the SSH daemon remain unchanged. The local policy bounds **live** absence, unlike
the SSH daemon.

The desktop and fixtures call [main enrollment](../../src/main/terminals/local-enrollment.ts)
and bind the [inventory server](../../src/terminal-host/local-inventory.ts) to a
private Unix socket. Enrollment requires the main-owned safeStorage cipher.
On macOS the bundled `foom-slot --check-acl` helper allows absent or
deny-only ACLs on the profile, ancestors and private enrollment paths.
Node and Electron fixtures invoke the [main inventory client](../../src/main/terminals/local-inventory-client.ts).
It negotiates ECDHE-PSK with the Node server
before sending a one-byte inventory request scoped to the profile and epoch.
Main validates the bounded response and every launch against the supplied epoch.
Inventory cannot acquire the app lease, start a terminal or renew retention.
New enrollment waits for the first opted-in shell. Existing discovery triggers recovery before saved rows can restart.
After transport loss, main retries same-epoch authentication and inventory
with [bounded backoff](../contracts/local-sessions.md#desktop-shells). The
persistent host drains last. Only a failure of that drain can trigger the
[one-time quit override](application.md#normal-quit).

Desktop and fixture hosts use [Unix process-group shutdown](../contracts/local-sessions.md).
A spontaneous leader exit starts cleanup of surviving group members even
when the app is absent. Failed cleanup blocks idle shutdown independently of
screen lifetime. If a stop fails, the surviving PTY resumes ordinary parser
backpressure. Both the
app absence deadline and exit retention use wall-clock checks after suspend.

The [detached inventory fixture](../contracts/local-sessions.md#detached-inventory-fixture)
relocates a verified Unix SEA to a digest-specific private directory. Main
passes the profile credential once over an inherited pipe and shares a native
advisory lock with the host until startup finishes. Discovery contains only
endpoint and ownership facts. The client checks the authenticated v2 hello
before requesting inventory. Only a verified stale socket can be removed
during recovery. The ordinary v1 fixture remains available independently.

The detached fixture also exposes [bounded management](../contracts/local-sessions.md#detached-management-fixture)
on a separate authenticated lease. Only the current client can create a fixed
fixture shell, list sessions, resize, stop or close an exited terminal. Main
validates every reply. The SEA drains owned processes before releasing its
lock on fixture shutdown. The same lease carries
[bounded input and view streams](../contracts/local-sessions.md#detached-view-fixture).
Main paces all lease requests, including replay and live reads and their
per-view ACKs. Input rate credit renews with the host admission window.
Each local PTY also bounds pending writes until node-pty drains them.
The Unix launcher isolates inherited descriptors before executing the SEA.
Only a fresh disposable fixture keeps the child handle and lock through
app exit, native shutdown and removal of its staged resources.
A stalled view can lose its queue while the headless parser continues.

The optional [invocation endpoint owner](../contracts/local-sessions.md#invocation-endpoints-862-phase-b-slice-1)
binds credentials and private files to a live LocalSessions generation.
App replacement cancels the previous policy lease while the host keeps the
listener, hook mapping and MCP session until revocation or exit. An endpoint-enabled fixture can negotiate
[invocation reads](../contracts/local-sessions.md#authenticated-invocation-reads-862-phase-b-slice-3)
on its authenticated management connection. Main checks a separate live
control grant for each read. No wire operation creates a binding. The desktop
still launches agents in the utility process.

[LocalHookEvidence](../../src/terminal-host/local-hook-evidence.ts) owns the
per-invocation reducer state and the last 64 accepted signals. The current
app lease can [read by generation and cursor](../contracts/local-sessions.md#hook-evidence-862-phase-b-slice-2).
An overflow or a skipped provider sequence suppresses replay of the affected
interval. Evidence remains in memory and never extends retention.

The separate [effects selector](../contracts/local-sessions.md#main-owned-effect-recovery-862-phase-b-slice-4)
forwards bounded asynchronous calls to main. Caller cancellation and exit
notices are specific to that authenticated lease. The host never chooses an
orchestrator role or stores receipts. Desktop launch routing stays unchanged.
