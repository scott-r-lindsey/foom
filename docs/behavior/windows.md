# Windows

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

## Windows and quitting

New Window opens another full sidebar and an independent tile layout. A tile's
**Move to new window** control moves that session or HTML/Markdown preview into
a new window. **Move to window ▸** lists the other open boards by their computing
pioneer names, followed by their repositories in order of tile count (for example,
**Lovelace · foom, tools**). Click the item or press Enter, Space or Right to
open it and fetch the current destinations. The picker stays open as the pointer
crosses other menu items. Activate the item again, press Escape or Left, choose a
destination, or activate another command to close it. In the two-column tile
menu, the picker opens beside the Move to window row and can overlap the facts.
It opens to the right when it fits, or flips left when more room is available
there. When neither side has room, it opens within the menu with a Back row.
Closing the tile menu or replacing its content also closes the picker.
An empty board displays just its name. Each board keeps its name until it closes,
when that name becomes available again. Choosing one moves the item using ordinary
tile placement. Drag a terminal or preview sidebar row or title bar to another Foom board to place it
at the target center or split edge; a labelled outline marks the destination.
Escape, ending the drag or leaving the board clears the outline. Refused drops
leave both layouts intact. Moving a preview removes it from the original board and preserves its live reload watch and opener attribution, with network reset to Off. If placement stalls for five seconds, the preview appears
in a default landing area. Closing the new window before its preview has appeared
returns it to the original window; if that window has closed or filled up, Foom
opens a replacement board for the preview. Each terminal
belongs to the app and can occupy only one tile across all windows. A neutral ▣
marker labels sessions shown in another window; selecting one brings that window
forward and focuses its tile. Sidebar tile numbers always refer to the current
window. The longest-waiting shortcut starts from the current window and focuses
another window when that session is already shown there.

Closing a board hides its board sessions. Closing Settings leaves Foom running.
If Settings is running a repair, **Stop** waits for cleanup and **Keep open**
returns to the repair. A failed stop leaves Settings open for retry. On macOS,
closing the last board leaves Foom running. Dock activation can open a board,
and the app menu can open Settings with no board. On Windows and Linux, closing
the last board requests quit even when Settings is open. Quit from any window
stops the entire app and uses the initiating window's trusted confirmation.
After confirmation, every board shows **Stopping…** while app quit waits for
Settings recipe cleanup. If a pending quit interrupts an owner close, the
owner's progress clears when its stop completes. Other
trusted dialogs attach to the window that requested them.

Each window saves its display, normal bounds, maximized state, tile tree and sidebar collapse choice. Interface size is saved once for the app. At launch Foom restores those windows. Missing displays fall back to the
primary display and bounds are clamped to its work area. After showing all windows, Foom restarts sessions that were running at quit (or their last known state before a crash), up to three launches at a time. Shells use their saved checkout or home; agents resume only with a saved conversation ID. Missing checkouts keep exited rows with the Worktree removed label. Failed launches retain their conversations for retry. Codex restore attaches its notifier fallback without confirmation. Restores use current defaults, fresh credentials and reserved conversation selectors, and skip the shared-checkout warning. Turning Restore sessions on launch off restores every row exited. Closing a window removes it from the saved
window set. Interface size is shared app-wide; each window retains its own remembered size at 100%.
The attention badge counts sessions once for the app. One window plays app sounds,
with attention suppression following the focused terminal in any window.

If any terminal is running or a saved session is already starting, quit asks
for confirmation. Cancel leaves the app and
its other sessions running. A Settings stop already requested by a window close
continues independently. Quitting stops every PTY before the app exits.
