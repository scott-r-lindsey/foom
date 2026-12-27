# Setup

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

## First run

Setup starts with Welcome, then a preflight countdown. The welcome illustration uses the current tile headers: a state light, neutral agent badge, repository and branch, and compact tile controls. Ten active terminals fold into the real sidebar’s session rows, nested under made-up repositories and worktrees, followed by the add-repository row. The illustration is display-only and never connects to the live board. One session needs you, with a steady amber halo and text, and one is done. Reduced motion starts with the settled sidebar.

1. **Agents** (T-2): agents start off. Enable the providers you want, including missing installations so their Install action becomes available. Detect the supported CLIs on PATH and show each one's attention signal. One setting controls whether Foom supplies hooks and credentials per launch. Antigravity’s row shows Hooks with an active plugin and Screen rules otherwise. It offers Install, Update or Enable inline; owned installations also offer Reinstall plugin and Remove. Each action opens a trusted confirmation disclosing location, behavior and removal, with no disclosure paragraphs in the step. Reinstall confirms uninstall then install together. Status unavailable offers Retry status.
2. **Repositories** (T-1): "Where do you keep your code?" Foom suggests common code folders that hold repositories, with a count for each, or you choose one. It scans that folder and lists its Git repositories, with the ones worked on in the last 30 days checked by default. The day count edits in place (integer 1–365); typing or scrolling over it changes the saved window and regroups existing results without rescanning or clearing selections.
3. **Go / no-go** (T-0): each item shows GO or NO-GO with a link back to its step. Launch needs every hard requirement GO: working Git on the login PATH, at least one agent ready and one repository added. Git is checked with a bounded `git --version`; a missing, broken or malformed installation holds launch and shows a platform install hint and Recheck. Main rechecks Git before recording setup completion.

New profiles use Foom’s worktree folder (`~/.foom/worktrees`) without a location prompt.
Saved location choices are preserved, including when setup is incomplete.

Preflight derives a shared enlargement from the actual space left beside or below the
rail, then checks the rendered content, including wrapping and the fixed footer. It
never enlarges content into overflow or shrinks it below the user's chosen interface
size. The scale stays between 100% and 200%; larger steps can lower the shared ceiling,
but only a window resize or interface-size change lets it grow again. Long lists,
expanded details and small windows scroll at normal size, with navigation still visible.
Short steps center vertically. Content changes
re-center over 180 milliseconds (immediately with reduced motion). Back, Continue and
Launch stay in a footer at the bottom of the window, outside the scrolling content.
If a local installer is still running, Launch keeps preflight open. Return to
**Agents** in the board that started it to finish or stop the installer, then
try Launch again. Reloading that board keeps the installer available. Closing
the board or losing its renderer to a crash stops the installer automatically.

The rail also holds **Appearance**: the shared Theme menu (Default, built-ins, then user themes; Default follows OS appearance live), and the interface size (80–300%, so a presenter can zoom Foom alone without changing OS scaling; the window grows and shrinks with it while the screen has room, around the pointer when you click + or − or scroll over the percentage, so what you pointed at stays under it; also ⌘ +/−/0 on macOS or Ctrl+Shift+=/−/0 elsewhere). Interface size applies immediately to all windows, their confirmations and previews. Each window grows and shrinks from its own remembered 100% size; only the window where you changed zoom follows the pointer. Terminal font size is separate and lives in Settings → Terminal. Launch opens the board with the bundled manual. No terminal starts automatically. A repository’s **New worktree** action creates a Git worktree for the branch, or focuses the checkout that already has it regardless of which tool created it, and launches nothing; checkout panels launch sessions. Sample sessions are available only in an explicit development build. After first run, **Settings** on the board edits the saved choices.

The rail also saves **Session panel color** immediately. Choose Vivid, Subtle,
or Plain to set the shared preference used by the board.

At T-0, forge readiness lists only DNS hosts parsed from local remotes of the
selected repositories. CLI checks report Ready, Not installed, Not signed in or
Unable to check. Native GitLab checks the saved token for that host. It can ask
for a token, report a rejected token or flag unavailable secure storage. GitLab
Auto checks `glab` when there is no saved token. Unassigned
hosts quietly say PR status is unavailable. These are optional and never hold
launch. Each host links to Settings → Forges; Back returns to T-0. Recheck refreshes
the statuses. Checks start only on reaching T-0 (or opening Forges), not at startup.
The step discloses that the CLI’s own auth-status command may contact its host.
This step never runs sign-in. GitHub users run `gh auth login` themselves.

Before #675, an Xvfb first-run check with an isolated login PATH containing no Git
opened Welcome normally. Scanning still found a fixture repository from filesystem
metadata, but applying it returned `spawn git ENOENT`; T-0 only reported “None
added.” Repository selection now reports that Git is unavailable, and T-0 names
the Git problem directly.

### Flight-path launch

After All stations go, the deep-space overlay counts 3, 2, 1 at 0, 700 and
1400 ms. Ignition at 1 adds white/violet flame and vapor. Liftoff at 2100 ms
rolls the rocket along the flat-then-vertical brand curve, leaving a glowing
trail past the black Eclipse hole and exiting through the top. Stars radiate
from the hole toward the viewer, accelerating over about 1.5 seconds and
remaining fast beneath the top-left wordmark and “Takeoff was faster than
expected.” At 3900 ms the rocket is gone, stars are at full speed and the title
is shown. Hold that state for 10 seconds with the starfield still animating,
then fade out over 200 ms. Escape, Enter, Space or a click anywhere finishes
immediately, exactly once, during the animation, hold or fade; “Click or press
Esc to continue” remains visible. Reduced motion instead holds one final still
frame, with trail, rocket near the top, short static streaks and title, for
10 seconds, then finishes without a fade; any click or key dismisses it.
The drawing loop and sequence timers stop on dismissal or unmount. First-run
launch and the About replay both use Eclipse Dark colors, default fonts and
default shapes at the selected interface size. The board appears in the
selected theme after launch.

### Replay from About (#686)

Only the rocket in About's flight art shows a crosshair. Its focusable hit area
is named “Replay launch”; clicking it or pressing Enter or Space replays the full
countdown, ignition, liftoff and ten-second linger. A circular iris centered on
the art's black hole expands over 500 ms with ease-in, revealing the countdown
inside it. About closes when the iris covers the window. Replay ends on the board;
it never changes setup or first-run state. Click, Escape, Enter or Space dismisses
at any point, including during the iris, exactly once, disposing timers and drawing
frames. Reduced motion cross-fades over 200 ms into the final still frame with no
iris, then holds for ten seconds with the same dismissal behavior.

The rocket hit area follows the art when the window or interface zoom changes,
including with reduced motion. Tab stays inside replay, and dismissal keys work
after tabbing. Completion or dismissal restores focus to the control that opened
About, after releasing the replay modal.

## Bundled manual

After setup first completes, the board opens the bundled HTML manual once.
This offer is shared across all windows in the profile. Closing it before another
setup window completes or saves preferences does not reopen it. The saved
setup-complete state prevents automatic reopening on later launches.
Closing the manual does not change setup; Help → Manual opens it again.
