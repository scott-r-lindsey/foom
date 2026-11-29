# Menus

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

## Application menu and attention badge

Foom owns its menu and shortcuts. Click the sidebar's **foom** wordmark on any
platform, or press Alt alone or F10 on Windows and Linux, to open the application
menu below it. A chevron beside the wordmark turns while the menu is open. The
menu is the same everywhere and lists app-wide commands, the sidebar toggle and the whole-layout Tidy action:

- New window, New worktree…, Add repository… (orchestration is granted from a
  session's menu, #303)
- **Settings…**, which opens the Settings window on General or focuses it if already open. Config-agent launchers remain in the sidebar’s Foom config gear panel.
- **View › Collapse sidebar / Expand sidebar**, plus **Tidy tiles**, which removes empty spaces and evens every run in the focused window
- **Size − 100% +**, one row that steps the interface size and stays open
- Keyboard shortcuts, About Foom, Third-party licenses
- **Developer › Action log**, plus Reload, Force reload and Developer tools in development builds only
- Quit Foom

Items whose issue hasn't landed are present but disabled, with no explanation.
Arrows, Home/End, Enter and Escape navigate the menu; disabled items are skipped.
Right or Enter on a submenu opens it and focuses the first enabled
item; Left or Escape returns to its parent. A flyout opens beside the parent
menu, wrapping long labels to fit the available space. Hovering opens the flyout
without moving focus. When neither side has room, click, Right or Enter replaces
the menu body with the submenu and focuses its **Back** row. Scrolling within a
sidebar panel closes its flyout and keeps the panel open. Up and
Down treat the Size row as one stop; Left and Right move between − and +.
Escape at the top level returns focus to the wordmark. The menu uses the same
surface and motion as row actions, with a scrollable list on short windows. Opening
fades the surface and commands without translating or scaling their hit areas;
a stationary pointer keeps its command and submenu while the fade completes. The
native menu bar is absent on Windows and Linux, including after Alt. On macOS,
Action Log and Toggle Developer Tools share Developer; Quit Foom is last in the Foom application menu.

Individual tile, focus and swap commands, Focus sidebar, Longest waiting, Maximize,
Copy, Paste, Close Window and Foom on GitHub are not in the wordmark menu. Their
shortcuts still work. About Foom opens an in-board modal on every platform. Its
full-bleed Eclipse Dark art shows a black hole, the exponential flight path and
a white/violet rocket. The art, text, controls, note and backdrop keep Eclipse
Dark colors, default fonts and default shapes across theme and OS appearance
changes. Interface size still applies. Gentle flame, ring and rocket motion
pauses when unfocused and stops on close. Reduced motion shows a still frame.
Text shows the wordmark, By Scott Lindsey, app version (including a nightly
stamp when present), Electron version and “Nothing needs you. Yet.”

The round (?) opens a note beside its button in the same raised, notched surface
as row menus. Escape or an outside press closes the note and returns focus to (?).
Escape with no note, or Close, dismisses About and restores its previous focus.
The footer's Licenses and Third-party notices use fixed registry commands to read
the bundled LICENSE and build/THIRD_PARTY_NOTICES.txt into a read-only modal
that follows the selected theme, with a scrollable text region and a fixed
Close footer. Escape, a click outside, or Close dismisses the text view and
restores focus to its opener. About stays open underneath. The macOS Help menu
uses the same view. Source opens the
fixed GitHub repository URL. No renderer path or URL is accepted. Third-party licenses remains a menu alias for Licenses.
On macOS with no board, About creates a board before opening the in-board dialog.

**Keyboard shortcuts** (Command+/ or Ctrl+Shift+/) opens a sheet of the current
platform's bindings in three columns, App, Board and Tiles, generated from the
same registry as the shortcuts themselves. On Windows and Linux the Tiles heading
names the Ctrl+Shift+Space leader once. Escape or a click outside closes it and
returns focus.

On macOS, the native menu bar keeps every command: Foom (About, Settings, Hide,
Hide Others, Quit), File (New Window, New Worktree, Add Repository, Close Window),
standard Edit roles, View (tile actions, interface size, sidebar and
longest waiting), Window (Minimize, Zoom, Bring All to Front and windows), and
Help (Keyboard Shortcuts, licenses and GitHub), and Developer (Action Log, plus
Reload, Force Reload and Toggle Developer Tools in development builds). New Window uses Command+N on macOS
and Ctrl+Shift+O on Windows/Linux.

Foom commands use Command on macOS or Ctrl+Shift on Windows/Linux; plain Ctrl letters
remain terminal input, except Ctrl+R on Windows/Linux, which is reserved for preview reload. Settings is
Command+, or Ctrl+Shift+,; Quit is Command+Q or Ctrl+Shift+Q; New Worktree is Command+T
or Ctrl+Shift+T. Alt+F4 and Command+W close the focused window. Closing the last
board on Windows or Linux can prompt to quit. Closing Settings can prompt to
stop its active install. Interface
actual size uses Command+0 or Ctrl+Shift+0. Edit roles retain native macOS text-field
behavior. Reload, Force Reload and Toggle Developer Tools exist only in development
builds. Packaged windows disable DevTools and provide no window reload/developer
commands or shortcuts. Preview tiles offer Reload in their header and tile menu in every
build. In the board, Command+R / Ctrl+R reloads the preview with keyboard focus
and leaves a focused terminal alone. In a development build, the same shortcut
reloads the Settings window when it has focus and applies its normal draft and
install rules.

The app icon counts only sessions that **need you**, including hidden sessions,
and clears at zero. macOS uses the Dock badge; Windows uses a taskbar overlay
with an accessible count description (the compact image caps at 99); Linux uses
the desktop badge API where supported. The macOS Dock menu lists waiting sessions;
clicking one reveals it in the focused tile without clearing its attention state.

## Manual

Help → Manual is available in the wordmark menu on every platform and in the
macOS native Help menu. It opens the bundled, offline HTML manual in a preview
tile, or selects the existing manual instead of opening another copy. If it belongs to another board window, that window is focused. Its keyboard shortcut tables are generated from the command registry.
