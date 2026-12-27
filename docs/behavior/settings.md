# Settings

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

## Settings

Settings → Foom config explains that the folder contains plain files watched and
validated by Foom. You can edit them yourself or launch an agent from the sidebar’s
Foom config entry. Invalid files are rejected and the last good version stays.

Settings opens on **General** unless an entry point targets a specific section.
On macOS, Terminal offers **Middle-click pastes selection**, off by default. It
pastes the last nonempty terminal selection from the same board window. Mouse
reporting keeps middle clicks unless Shift is held. Turning it off clears the
private in-memory selection buffer; closing or reloading the window also clears
it. Other apps, previews and dialogs are excluded. Linux keeps native primary
selection behavior and has no checkbox; Windows has no checkbox.

Terminal also offers **Copy on select** on macOS and Windows, off by default, directly
below the macOS middle-click option. Completed nonempty terminal selections copy
to the system clipboard. Empty selections leave it unchanged; selections exceeding
65,536 UTF-16 code units are rejected whole. Previews and dialogs are excluded.
Linux hides the option and never copies selections to the clipboard, even with a
saved enabled preference. Native primary selection, middle-click paste, right-click
Copy and Ctrl+Shift+C remain unchanged.

General offers **Show repository paths relative to code folder**, off by default.
When on, sidebar repositories beneath the chosen code folder show relative paths
(such as `work/foom`); repositories outside it keep their names.

Open **Settings** from the board, or press ⌘, on macOS and Ctrl+Shift+, elsewhere.
Settings opens in its own window. The shortcut focuses that window when it is
already open. Links to a section open it in the same Settings window. The board
and its terminal tiles stay usable. Esc or the native close control closes
Settings and restores focus to the board that opened it. Running installs use
the Stop / Keep open decision below.

General offers **Show pull requests and checks**, defaulting to on when an enabled forge for a selected repository is ready during first run. The [shared forge disclosure](orchestration.md#orchestration-and-privacy) explains native GitHub, native GitLab and CLI credentials. Turning it off stops non-orchestrator polling. Foom makes no forge writes.

General offers **Restore sessions on launch**, on by default. Turning it on through agent-edited config requires Allow because it also permits restoring orchestrator control. General also offers **Auto-remove merged worktrees**, off by default and applying to all repositories.

**Use persistent local host for shells** appears beside **Restore sessions on
launch** in General. It starts off. Changing it affects only new local shells.
Running shells keep their owner. Agents, Foom config shells and setup jobs are unchanged. The
control shows **Unavailable** on Windows, in disposable profiles and when the
profile, keychain or host build cannot support persistence.

General offers **Always show** (default), **Never show** and **Let orchestrator
choose** for [new children on the board](orchestration.md#child-board-placement-and-close-377).
This display preference applies without Allow and leaves existing and restored tiles alone.

Settings → General → **Review rounds** sets the default and maximum for
new launch review loops, including PR-bound launches (integer 1–10, default 5).
A lower positive count is allowed. Higher requests fail with
`review_rounds_exceeded`. Running loops keep their original limit.
A continuation that inherits review options keeps the saved count up to the
current limit. A saved zero skips review. An explicit count overrides the saved
count and must stay within the limit. One-shot `foom review` is unaffected.

General has a **Close finished agents** switch, on by default. It closes eligible
exited children as described in [Orchestration](orchestration.md).

Forges shows bundled and config manifests in the same card layout, with an On/Off
switch, badge and host assignments. Valid config manifests load without
approval; there is no Duplicate action. Copies start off with no hosts. Settings
saves exact lowercase DNS hostnames against an enabled forge; manifests cannot
assign hosts. GitHub defaults to `github.com`. Disabling preserves assignments.
Each bundled GitHub or GitLab host offers Auto, Native HTTPS or the provider's
CLI for tracking. GitHub Auto can fall back to the CLI. GitLab Auto selects native
HTTPS when a token is stored and glab otherwise. Use **Add token**, **Replace
token** or **Remove token** on the assigned GitLab host. Foom validates a
personal access token with only `read_api` and requires secure storage. A rejected
token must be replaced before native polling resumes. The shared readiness list
checks registered repository hosts. Recheck uses the same check as first-run T-0
and discloses possible CLI network access.

General offers Foom’s folder or a location next to each repository for new worktrees, with an example
destination. Changes apply to future creation; existing worktrees stay where they are.

Every agent is off until explicitly enabled. Provider keys in `agents` and
`agentArguments` are optional: a missing key means off or no extra arguments.
Existing values are retained, including Environment variables and encrypted
secrets. Global lists all providers by name, without provider-specific ordering.

Settings → Agents opens on **Global**, alongside **Machines**. Global lists each
agent with enable/disable and default arguments, custom manifest paths, **Open
config folder**, and **Attach hooks**. It shows no machine status. Enablement does
not require an installation on this computer. Off removes an agent from launch
menus and discovery probes, retaining its arguments, environment and attention
preferences. There is no Off summary below machine cards.

**Machines** has one picker defaulting to **This computer** and listing every
registered host. Selecting a machine shows its enabled-agent cards: version,
executable path, sign-in, plugin status/actions, capabilities and explicit reloads.
The lists scroll vertically, including at narrow widths. Missing installations
say **Not found** in the same text size as other card facts. Signed-out states
use an outlined status icon and words. Offline machines retain dimmed last-known
facts with actions disabled. Opening or changing views never checks a machine;
**Last checked** changes only after an explicit check. Returning from Global keeps
the selected machine. Hosts **Open** selects its machine directly. When registrations
change, a removed selection immediately falls back to This computer. Machine
actions remain disabled until the corresponding host list refresh succeeds;
removed hosts cannot be restored by a stale list reply.

On Linux/macOS, **Attempt install** on a missing bundled agent uses an available fixed
package-manager recipe first, otherwise its vendor installer. The embedded terminal
prints the fixed HTTPS address and command and accepts the user's input directly.
The terminal retains the process result. Discovery checks that agent again and
the row shows **Install failed** if it is still unavailable. Leaving
Settings while it runs keeps the existing Stop/Keep open decision. Vendor code
may change shell startup files; custom manifests cannot declare installer addresses.
Installers omit Foom-added Environment layers, including stored secrets.
See [installer boundaries](../areas/hosts.md#vendor-agent-installers-1071).

First-run Agents keeps the shared local card view. Manifest changes refresh discovery.
To customize a built-in agent, copy its bundled manifest into the config folder's
`agents/` folder with a new ID and name, removing the bundled-only
`hostSetup.script` installer declaration (see [agent plugins](../contracts/agent-trust.md#customizing-a-built-in-agent)).
Settings offers no action for it. Like any valid config plugin, the copy loads as
soon as Foom reads it. Both built-in and copy can remain on, or the built-in can be turned off.
Local machine cards retain attention, capability chips and their environment editor;
Settings default arguments live in Global. Hooks/Screen rules
appears only for agents with hook support; the global Attach hooks switch still
wins. Per-agent attention preferences apply to future launches. Changes apply immediately and persist.
In Settings → Repositories, scanned checkboxes follow current registrations,
including changes made on the board. Toggling a checkbox saves that repository's
registration at once and reports any refusal. Select all and Select none apply
to the scan results shown by the current filter.
When agy is detected without its plugin and the user has never answered the offer,
Settings → Agents shows a neutral **Plugin available** marker. There is no
launch modal or toast. Answering the install confirmation, including **Not now**,
persists the answer and clears the marker; the inline action stays available.
Without agy on PATH, no plugin controls or marker appear.

An owned Antigravity plugin offers **Reinstall plugin** and **Remove** while
installed, outdated or disabled. Reinstall confirms both steps together, then
uninstalls and installs the reviewed observer. The trusted dialog stays open with live steps and then a receipt. Close waits
until setup finishes. If installation fails after removal, the receipt records
the completed removal and failing step; Done returns to Scan again and Install
when the plugin is absent. A one-line result remains on the Settings card until
the next explicit scan. Outdated installations also offer Update; disabled
installations offer Enable. **Status unavailable** offers **Retry status** in the
row and no mutation actions until a successful check establishes ownership.

Settings → Agents also provides default launch arguments for each supported
agent, one argument per line, saved when focus leaves the editor. Put flag
values on separate lines. Spaces and quotes are literal, with no shell parsing or
splitting. LF and CRLF are accepted; trailing blank lines are ignored. Errors name
the agent and line. An empty editor uses the existing launch behavior. The user's agent policy
is their global config plus Foom defaults; Foom appends its own display and attention
flags and never edits global config. Defaults affect future user launches only.

Main validates at most 64 arguments per agent, each 1–4096 characters with no control
characters. Foom reserves Claude `--settings`, `--safe-mode` and `--bare`,
`--no-alt-screen`, Codex `-c`/`--config` overrides of `notify` or `hooks`, and the `--` terminator so
these defaults cannot displace its attention flags. Saving a known bypass argument
requires a main-owned trusted dialog once per provider/disclosure identity, with Cancel focused by default: a worktree is not a sandbox, and
the agent can act as the user anywhere on the machine. Cancelling leaves settings
unchanged. Codex `--yolo`, explicit full-access sandbox settings, and settings
that disable approval prompts count as bypass. Foom checks recognized launch
arguments against the [manifest rules](../contracts/agent-compatibility.md#launch-argument-bypass-audit-1318).
On load, an invalid agent's stored
argument list is dropped without resetting other settings or other agents' lists.
Consent records bind the provider origin and manifest, including executable and
bypass policy. Historical built-in consent is retained only for its pinned build
identity. Other legacy ID-only acknowledgements and acknowledgements for a former
config provider require fresh review. Until the defaults are reviewed and saved
for the current provider, each bypass launch requires a trusted confirmation;
unattended child bypass remains unavailable.

Conversation selectors are reserved for Foom's session actions: Claude resume,
continue, session-ID and fork-session flags; Codex `resume`/`fork` commands and
`--last`/`--fork`; Antigravity conversation/continue flags. This prevents launch
defaults from redirecting Resume or turning New conversation into a continuation.
Other agent arguments retain the existing validation and literal argv behavior.

Settings → Environment sets environment variables for **All sessions** (every
shell and agent) with per-agent lists in Settings → Agents, edited in place: a name, a value and a
**Secret** toggle per row, and a blank row to add one. A valid row saves when focus
leaves it and applies to new sessions; running sessions keep theirs. Agent rows
override All sessions for that agent. `PATH` only prepends directories. A proxy URL
with credentials is always secret. Secrets are stored with the system keychain, shown
masked with **Replace**, and never shown again. Main refuses reserved names (`FOOM_*`,
`CLAUDECODE`, `TERM`, `COLORTERM`, `TERM_PROGRAM`) and names that load code, with the
reason beside the row. With any proxy set, Foom appends `localhost,127.0.0.1,::1` to
`NO_PROXY` so its own endpoints stay direct. **Import from login shell** offers only
proxy and certificate variables and adds only the ones picked. A session's panel
lists the names Foom set, never values. The config folder cannot set environment
variables. See [the launch environment](../areas/agent-launch.md#launch-environment-215).

Agents and Forges show built-in plugins without a source mark. A config plugin
has a puzzle-piece icon beside its On/Off switch, named and titled
“Foom config · <file>”. The icon is informational: clicking it leaves the
switch unchanged. Rejected plugins retain a visible “Rejected · launch blocked”
line and reason. Agent capabilities appear as compact MCP, Resume and Inline chips
only when supported; blocked agents have none. The Capabilities row is omitted
when no chips apply. Their tooltips and accessible names
explain orchestration, reopening conversations and scrollback respectively.

Environment shows one hint above the rows: “Added to every shell and agent Foom
starts. Agent-specific variables are under Agents. Running sessions keep theirs.”
Agents opens the Agents tab.

Settings → Appearance groups Theme and interface size together, with a separate
**Session panel color: Vivid / Subtle / Plain** group and a miniature live session
panel beside the control (below it in narrow layouts). The preview uses real panel
styles and reflects contrast overrides.
Vivid is the default. It scales header, mark, command-column, chip-fill and
glow decoration only. Status text and outlines retain color and words. High
Contrast and `prefers-contrast: more` force Plain and full-strength chip outlines.
Decoration uses highlight; Working continues to use accent.

Appearance and the first-run rail share one **Theme** menu: Default, Eclipse Light,
Eclipse Dark, High Contrast, Deep Field, Moonlight, Graphite, Midnight Indigo,
Machinist, Risograph, Sumi, Greenbar, Contour, Vectorscope, Bathysphere, Night Market,
Clear Margin, Overture, Herbarium, Twill, Lido, Plinth, Counterpoise and Nightjar. User themes appear below a divider. Default follows OS light/dark changes live using
Eclipse Light/Dark. Fixed themes keep their own base. There is no separate mode
control and no Themes page. Picking a theme saves immediately. A live switch
to a theme with artwork applies the new palette and its available artwork together
when decoding finishes. Changing interface size preserves the theme. Interface
size and Session panel color stay
on Appearance.

Terminal font and font size use the same small labels and keyboard picker as
Appearance’s Theme. Terminal font lists the bundled Hack Nerd Font Mono first, followed by installed
monospace families. The choice persists and applies immediately to every terminal
view, including config shells and the Settings preview. Open terminals refit their
columns and rows. Missing fonts fall back silently to Hack Nerd Font Mono, Geist
Mono and `monospace`.

**Cursor style** offers Block, Bar and Underline. **Blink cursor** is on by default.
Both controls apply immediately to live terminals. Exited terminals hide the cursor.

Terminal font size applies to every terminal view: 10–32 pixels, 14 by default,
with no helper line beneath the heading. Terminal includes the preview of text size, all 16
ANSI colors, bold, dim and selection. Its **Colors** menu lists Default, Foom Light,
Foom Dark, Solarized Light, Solarized Dark, Dracula, Machinist Terminal,
Risograph Terminal, Sumi Terminal, Greenbar Terminal, Contour Terminal, Vectorscope Terminal, Bathysphere Terminal, Night Market Terminal,
Clear Margin Terminal, Overture Terminal, Herbarium Terminal, Twill Terminal,
Lido Terminal, Plinth Terminal, Counterpoise Terminal and Nightjar Terminal. User
terminal themes appear below a divider. Default follows the current interface
theme’s companion palette when available and its base otherwise. Interface Default shows its resolved name in the closed picker and menu
row only while selected, updating live; otherwise its row reads **Default**. The
first-run Theme picker does too. Terminal Colors Default always shows its resolved
palette name.
Fixed terminal themes remain independent. Changes apply live to visible
and detached terminals.

Each picker lists shipped themes first,
then user themes below a divider, with file status and **Open themes folder**.
Create one folder per interface theme at `~/.foom/config/themes/<folder>/theme.json`
and per terminal theme at `~/.foom/config/terminal-themes/<folder>/theme.json`.
Keep artwork in the same folder as its `theme.json`. Copy the whole folder to
share it. New folders and valid edits apply live. Flat JSON files are refused
with “Theme must be a folder containing theme.json.” and are left in place.
Rejected entries appear with the folder and filename, JSON path and reason.
An invalid manifest edit retains that theme's last good colors for the current
session. A missing or invalid saved choice at startup uses Default while retaining
the choice. Restoring a valid theme to that folder restores the selection. Custom
names matching a built-in receive “(custom)”. See the [file formats and limits](../areas/themes.md#custom-theme-files-205).

In Appearance, each user theme with palette or artwork warnings has one
collapsed row below the Theme picker and preview. The theme currently in use has
“Applied · N warnings” in its row. Expand a row to see the folder and filename, JSON path
and reason for up to 100 warnings, followed by the number of omitted warnings
if there are more. The summary counts all warnings. A separate collapsed disclosure
counts rejected files and shows up to 100 details with the folder and filename, JSON path and
reason, followed by the number of omitted details if there are more. A folder scan
failure appears on its own line outside the rejected-file count.

Under each Settings picker, one quiet line reads: “Want something else? Ask a
config agent for any theme you can describe.” **config agent** opens the sidebar's
Foom config launcher panel, like the gear. This line is absent from first run.

Upgrades preserve the selected look: legacy Follow with System becomes Default;
Follow with Light/Dark becomes Eclipse Light/Dark; fixed interface and terminal
themes stay selected. The retired `colorMode` key is validated on disk migration
and omitted by new saves. See [stored settings](../areas/settings.md).

Every interface theme keeps amber for Needs you, magenta for Failed, and violet for activity.
Needs you retains its halo, Failed its square light, and all states their labels.
High Contrast provides at least 7:1 text contrast and stronger borders.

Master **Volume** is first in Settings → Sound and stays in sync with the footer.
It defaults to 100%, persists with mute, and multiplies the individual working
and alert levels. Mute silences both without changing either level.

Settings → Sound offers a separate recording picker and preview for Working, Done,
Needs you and Refusal. Built-in and user files appear together, named from their
filenames. When the active interface theme suggests recordings, **Use theme
sounds** applies those choices. Selecting a theme leaves the saved sound
choices in place. Change any applied choice with its recording picker.

Working is off at 15% by default. One steady loop plays at the selected
volume while at least one agent is executing, including silent thinking and tool use.
More agents do not increase its volume. Completion of one agent leaves the loop
running for others. Plain shells produce no automatic sounds, including command completion and attention alerts.
Starting, idle, blocked and exited agents are silent. Unsupported agent versions stay
neutral until Foom receives supported lifecycle evidence. Alerts
cover Done, Needs you and Refusal and default to on at 50%. Each decoded recording
gets bounded loudness normalization so volume choices remain useful across files.

Needs you repeats every two minutes until the agent resumes or attention is dismissed.
Typing alone does not prove an agent has resumed. Shell replies still clear attention. Needs you is muted in
the focused tile of the focused window; Settings and preflight hide
that terminal and allow attention alerts again. Done plays once per completed agent
turn, including in the focused tile. Initial readiness is not a completion. Completion observed while muted is not
replayed. Attention reminders resume after two minutes away or after unmuting.
Verdicts settle for one second before sounding. Simultaneous alerts play once, with
Needs you taking precedence; verdict alerts are at least two seconds apart.
Refusal plays once when a foreground terminal open or sidebar preview open hits
the tile layout's size limit. Background opens and agent-requested previews stay
silent. Alerts off or zero alert volume mutes Refusal, including requests forwarded
from another window. Visual status always stays on.

**Open sounds folder** opens `~/.foom/config/sounds/` in the file manager. Add files
to `working/`, `done/`, `needs-you/` or `refusal/`, then reopen Settings → Sound to
refresh. There is no import dialog. Supported files are OGG, Opus, WAV, FLAC and MP3;
only direct regular files with valid headers are accepted. Working files are at most
8 MB and 1–30 seconds; other files are at most 2 MB, with Done/Needs you up to 1.5
seconds and Refusal up to 0.3 seconds. Each folder lists at most 100 eligible files.
Hidden files, subfolders, names over 100 characters and links outside their kind
folder are rejected.

Choices persist as a source and filename, never a path. Missing or invalid choices
fall back to the built-in default with a reason beside the picker, without replacing
the saved choice; restoring the file and reopening Sound restores playback. Needs
you cannot select the same source/filename as Done or Refusal. Old soundscape settings
migrate while preserving switches and volumes. Previews use the selected volume even
when switched off; Working previews stop after five seconds. Sound credits are in
Settings → Sound and the packaged
[About → Third-party notices](menus.md#application-menu-and-attention-badge) view. The 17 built-in CC0 recordings include drive chatter, teletype, typewriter,
projector, bells, percussion and short refusal sounds.

### Foom config

File changes that make needs-you hard to distinguish wait for approval.

Settings → Foom config shows the config folder (`~/.foom/config`) with **Open
folder**. Agents configure Foom by editing that folder: `settings.json`, theme
files and terminal themes. The folder is plain files; Foom does not make it a git
repository, and users who want history can keep it in their own. Each valid change
applies live; an invalid file is rejected whole and the previous version stays in
effect. Changes that would make Foom less able to say something
needs you (turning alerts off, alert or master volume 0, master mute, hooks off, or turning an agent off)
wait in an amber banner, such as "An agent wants to turn off the needs-you sound",
with **Allow** and **Keep it on** in both the Foom config panel and Settings →
Foom config. Selecting the dock's Needs you opens that decision, even after the
config session closes. A decision on either surface clears it everywhere.
Keep it on restores the held fields. If the restored fields and other edits
would exceed 64 KiB, Foom restores the full approved file and shows that the
other edits were dropped. Config agents read `foom config status --json` after
settings edits and tell the human when a write is held; validation alone does not
mean the settings applied.

`agentArguments` in settings.json contains literal lists keyed by provider ID,
with every provider key optional. Every file-originated argument change waits for Allow, including removing
arguments. Allow opens the trusted dialog with each changed agent's before and
after lists, one argument per line, and names known bypass flags. Accepting also
records bypass acknowledgement. Settings edits write the same file directly and
retain their existing bypass disclosure. Running sessions keep their arguments;
new, resumed and restored launches use the approved defaults.

Valid agent manifests load without approval. Their installation, edits and removal
refresh board launch options, including sidebar config launchers, without visiting
Settings. The [application menu](../areas/commands.md) has no agent launch routes.
MCP launch tool lists use the current provider registry.

Below the folder, the section shows only what needs the user now: a held change,
or each rejected file with its reason. When all is well it shows nothing more.
Changes made in Settings are written to the same file. See the
[architecture](../areas/config.md#foom-config-environment-84).

General includes **Check for updates** (on by default), **Update available** for
notice-only channels, and a fixed **Could not check for updates.** failure message.
A downloaded stable or nightly macOS update offers **Restart to update** and the number of
running agents. Restart follows normal quit confirmation and session saving.
See the [channel and privacy policy](../product.md#updates-603).

## Hosts and repository locations (#757 PR 1)

Ordinary opening of Hosts makes no SSH connections. Install, Sign in and
Trust host key… refresh only their affected rows when the terminal exits.
Hosts shows the last saved results, including
session and worktree inventory even when stale, with Last checked and a timestamp,
or Not checked. Check capabilities refreshes the full checklist and remote
inventory. Saved observations persist across restarts and are display only;
actions retain their existing validation.

Each host is a compact name, OS, status and chevron row. It opens by default only
when it needs attention. Expanding exposes its controls and checklist. Repositories
collapse to a count of ready ones and show only problems until expanded. Add host
stays enabled during loading and checks and is disabled only while an add runs.
Checking one host never disables another host's actions. Expanded host names show
a pencil and can be renamed even while a check runs; collapsed names expand the row.

Add host takes an SSH alias or user@host, an optional nickname, and a code folder (default `~/foom`),
then runs one full checklist. An incomplete host stays enrolled. Host, Tools,
Agents, Git access and macOS Power rows retain their independent results;
unrun checks say Not checked. While checking, a throbber and current step identify
host inspection, Git access or checkout with the repository name and position.
Git access shows one row per forge hostname with only the protocols used by
registered origins. The protocol text shows check progress and results.
Reduced motion keeps the throbber still while the step text continues to update.
Check capabilities retries without creating directories.
Missing agents offer **Attempt install** directly below the readiness count.
Missing folders offer Create, and Change folder selects a replacement. Install
and Sign in appear only for available recipes. Installs and gh Sign in stay in
the host card. Agent sign-in and Antigravity plugin installation open below
their rows in the selected machine’s agent card. Origin SSH host-key failures
offer Trust host key… on the forge row in the host card. The user verifies the
fingerprint and answers SSH in the embedded terminal. Failed protocol checks show
a square and the failure reason. Ready means the host checks and Git
pass with at least one installed agent; optional missing agents, gh sign-in and
absent checkouts do not affect readiness. Host facts lists existing checkouts as
**repository · path**, one per line.
Settings has no Clone here control or per-repository clone status.
Host checks are language neutral and never execute anything from a checkout.
**Set up with an agent…** starts a local agent that connects to the host over SSH
and prepares it for the selected repositories. See [host setup](../areas/hosts.md#set-up-with-an-agent-1263).
Codex hook trust is not inferred from installation or
sign-in; the first launch may need hook review in Codex's tile.

Remove forgets the host without stopping sessions. A running origin trust
prompt remains in Hosts under the removed host with its Stop button.
Host facts contains daemon
version, live sessions, CPU cores/load average, total/available memory, foreign
session/worktree counts and Refresh facts. Ready tool/agent checks mean installed
and probeable; Not found and Unable to check are fixed states. Declared bounded
status probes report sign-in separately; unknown status never becomes a pass.

Repositories lists existing checkouts under Local and each registered host with copyable paths. Choose repositories opens the local selection controls. Foom clones automatically on first repository launch or worktree creation, using only the registered origin and approved code folder. Each missing checkout gets one clone attempt using the host’s own Git routing, with no automatic transport or authentication fallback. Foom changes no Git credentials or configuration. Failures appear where the action started with a fixed reason. Git access and Trust host key… remain in Hosts. Launch and checkout authentication failures show hints for user-configured HTTPS through gh, a deploy key or ssh-agent where the action started. Foom does not act on these hints.
This profile’s live remote sessions survive hub restarts with screen replay.
Profile-owned worktrees remain in the sidebar without a session, including after
the last session closes or a create reply is lost. Recovery launches nothing and
grants no orchestrator control. Hosts counts other-profile and untagged worktrees
as **other worktrees**; these are never listed or adopted. See [Hosts](../areas/hosts.md)
for the profile and cleanup rules.

### Unavailable remote support (#1131)

Hosts states **This build has no remote host support** once in neutral text when
the build's sealed catalog is omitted, before any explicit connection check.
Remote daemon shows **Unavailable in this build** neutrally; this limitation
alone does not mark the host **Needs you**. Opening Hosts reads only local and
saved state. Explicit checks still allow bounded SSH/platform discovery, including
host-key trust, but cannot dispatch daemon or repository checks without an artifact.
Full checks, row reloads and reopening Settings keep the same classification.
Transport failures retain their fixed connectivity/protocol reason rather than
claiming a missing artifact. Fixed failure labels appear once, without appended
internal reason codes. Checks blocked by daemon inspection show neutral
**Not checked**, without a failure cross or repeated daemon reason.

### Hosts checklist refresh (#1061)

**Check capabilities** checks the whole host; Add performs its first check.
Accepting a new SSH key may rerun the first check only if the host has never had a successful check. A setup agent's exit runs a full check. Rename is local. Folder actions
refresh the folder from their successful reply and mark affected repositories **Not checked**.
A failed replacement reports the attempted change and preserves the registered folder's result.
Clone and Trust origin update that repository. Interactive host actions stay in
Settings in their embedded terminals. Closing Settings disposes its install
terminals immediately if they have exited. If an install is running, closing by
any route shows **Stop the install?** with **Stop** and **Keep open**. Keep open
is focused by default; Escape keeps Settings and the install open. Stop terminates
the install and closes Settings, without moving it to the board or sidebar.
A confirmed app quit stops Settings recipes before exiting. gh Sign in stays in Settings: Foom copies the code and opens GitHub’s fixed device page, then the user pastes and authorizes. The panel shows Needs you, the code and browser/clipboard markers, fallback buttons and a Terminal toggle. Install & sign in installs first and stops on failure. A short note discloses possible plain-text token storage without a host keyring. On exit,
Install and Sign in refresh only their affected tool and sign-in rows. The
terminal header shows Done or Failed with its exit code. Origin trust, the plugin
installer and agent sign-in collapse their output on exit. For origin trust, the
Git access row shows the scoped check result. Tool installs retain
output until dismissed or replaced. The host card disables recipe actions from
the Install click through the terminal run. After exit, the tool row shows
**Checking…** and keeps **Install** disabled until the saved result reaches the
checklist. The row offers **Install** again if the tool is still **Not found**.
If the install request, its refresh reply, or the Hosts snapshot fails,
**Checking…** ends and the tool's **Reload** control is available to recover the
checklist. A newer reload reply updates the tool row while the Hosts snapshot
catches up. A saved installed result also clears an earlier refusal when another
window ran the install.
Add host shows progress and enrollment errors
in the form. The host card shows check progress in its header and fixed failures
on the affected rows. **Last checked** records full checks only.
Checklist rows have a reload icon on hover and keyboard focus, with a name
that identifies the row. Use Check capabilities to refresh a Git access row with
several origins. Reload shows a spinner only on its row and keeps other
results and controls available. A row that cannot display its result without
a full check shows Check capabilities required in that row, with no helper copy. Stale queued
recipe rows are dropped independently when Hosts reopens. Failed profile writes
leave saved hosts visible, show Unable to save only in affected rows, and retain
known observations for retry without repeating remote checks. An explicit reload
supersedes its older queued result, even when saving fails; the next open then
checks that row again. Multiple recipes on
one host merge their pending rows. A newer action reply replaces transient checklist results. Use reload to inspect changes made outside Foom;
use Check capabilities to check everything. Sign-in and origin reloads may use
the host's own network access.

## Terminal clipboard writes (#1073)

Terminal offers **Allow terminal clipboard writes (OSC 52)**, off by default.
When enabled, any program in an attached local or remote terminal can replace the
local clipboard without a click. You could then paste that content elsewhere.
Clipboard reads are always refused. Only the default or explicit clipboard target
is accepted; primary selection and other targets are ignored. Malformed or oversized
writes are ignored. Showing a hidden terminal or reconnecting never repeats old
clipboard writes. This preference is available only in Settings, not config files.

General **Default agent** starts at None. It supplies omitted orchestration launch,
one-shot review and review-loop agent parameters; explicit choices override it.
Unavailable providers refuse without fallback. Config `defaultAgent` accepts a
provider ID or null and applies live.

### New SSH host keys (#1059)

An unknown SSH key shows **Host key not trusted** and the primary **Trust host key…** action in Hosts.
While the key is untrusted, the expanded card shows only its host header, address,
folder and Remove line, and the SSH row with amber text and the
steady needs-you halo. Platform, daemon, folder checks, tools, agents, Git access,
checked out repositories, Last checked/refresh and Host facts are absent, including
any older dependent failures. Accepting the key restores the full card as the
normal first check runs. Changed
keys and other real SSH failures remain magenta. Add and folder-change notices
use the same marker and tone for that reason. Dialog-opening trust actions, including Git
access and launch-failure guidance, read **Trust host key…**; the dialog's own
accept button remains **Trust host key**. The card action uses the existing primary
button style; no new style or status color is introduced.
The trusted confirmation shows the host, key type and fingerprint. Verify it
against a trusted source before choosing **Trust host key**. Cancel is focused;
Cancel, Escape and close decline. OpenSSH saves an accepted key, then Foom reruns
the first check automatically for a host that has never passed. Progress appears
in the card header. Established hosts require an explicit Check capabilities
after trust. Declining keeps the needs-you state.

Changed keys show **Host key changed** with no trust action; repair those manually.
Authentication failures show **Login rejected**; other failures show **Host
unreachable**. On unsupported SSH clients or Windows, copy `ssh HOST` and verify
the key in a terminal. Foom never handles passwords or writes known_hosts itself.

When no confirmation can be shown, the SSH row shows **Unable to trust host key**
with a fixed reason code. Codes distinguish
trust-not-eligible, invalid-alias, ssh-config-failed, ssh-config-invalid, socket-path-too-long,
askpass-prompt-rejected, prompt-host-mismatch, ssh-exited-without-prompt,
trust-timeout, ssh-start-failed, dialog-unavailable and trust-unavailable.
Renderer readiness failures, presentation failures and a dialog that cannot become
reachable report `dialog-unavailable`. Declining or leaving Settings is not reported as an error. No raw prompt, host-file
path, other-name entry or exception text appears in these diagnostics.
OpenSSH's bounded other-names/addresses notice is accepted without displaying it;
the confirmation still shows only the validated target, key type and fingerprint.

General also offers the profile-only **Wake idle orchestrators on child events**
checkbox (off by default) and **Minimum minutes between wakes** (1–1440, default
three). Its adjacent disclosure explains fixed notices, Escape, composer checks,
focus suppression and the accepted best-effort screen/input race. See
[parent wake](../orchestration.md#opt-in-idle-orchestrator-wake-548).

### Extended user themes (#1188)

Version 2 theme files can separately color the title bar, tile headers, empty board,
status badges, wordmark and dialog headers, and set scrollbar colors per area.
Optional `type` selects `geist`, `geist-mono`, `crimson-pro`,
`oswald`, `chivo-mono`, `system` or `system-mono`, a size
scale from 0.85 to 1.25, normal weight 400–600 and strong weight 500–800. This does
not change terminal fonts or sizes.

Sidebar, board, title bar, tile headers, panels and dialog headers may use a linear
gradient over a required solid `bg`. Provide `gradient: { "angle": 120, "stops": [["#000000", 0],
["#020202", 100]] }` inside an area. There must be 2–4 opaque hex stops with
increasing percentages from 0 to 100. Foom uses sRGB interpolation and checks text
contrast at every stop and 256 points on every segment. Unreadable gradients,
including ones with readable ends but unreadable middles, are rejected. Transparent child text, such as a wordmark over the title bar, must also contrast against its parent’s actual background and gradient. Gradients
under terminal content are refused. Invalid edits retain the last good theme;
new attention conflicts use the existing Allow / Keep it on approval. See the
[complete format](../areas/themes.md#additional-areas-typography-and-gradients-1188).

### Decorative theme bitmaps (#1189)

Version 2 interface themes can put PNG, JPEG or WebP artwork in empty board
regions, the expanded sidebar’s blank lower area, or tile headers. Put the
images beside `theme.json` inside that theme’s folder. Use `files` to list up to eight filenames or
objects with placement overrides, or `file` for one. Set a slot or entry’s
`blend` to `normal` (the default), `multiply` to darken the background, or
`screen` to lighten it. Each region keeps a random
choice while it stays open. The `none` fit keeps natural size and can cap the
piece relative to its region. Artwork applies
automatically, and an unavailable slot uses the normal background. The
[theme format](../areas/themes.md#decorative-bitmaps-1189) lists the bounds and defaults.
