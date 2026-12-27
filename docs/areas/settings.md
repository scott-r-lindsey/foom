# Settings

**Data architecture transition (#1153):** [Data ownership](data.md) defines the
decided SQLite/Drizzle and subscribed-view target. Phase A (#1160) changes docs
and an isolated spike only; current stores and channels described here remain
in production until phases B–D migrate them.

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/settings.md).

## Standalone Settings (#1330)

Main gives the singleton its own preload and route. Live appearance, zoom,
terminal options and subscribed settings views use the same main-owned state
as the board. Relative and absolute zoom writes share one order. Master-volume
and sound controls send field edits that main merges with the latest file
values inside the serialized config write. Unrelated changes awaiting approval
remain held. Agent and Environment editors compare the displayed argument list
or row revision with the current applied value before replacing it. An explicit
Settings save replaces a held file proposal for that agent and preserves held
proposals for other agents. A conflict keeps the draft visible with the current
saved value for review. Environment drafts keep their edits and adopt the
current saved row revision when the saved value changes or a conflict refreshes
it. Environment row revisions are ephemeral
and disclose no saved secret values. Successive edits to one Environment row
use the revision from the preceding save's acknowledgement.
First-run preflight stays in the board and shares appearance, local agents,
repository and readiness controls. Main gates preflight writes on active setup.
Completing preflight and starting a local installer share a profile-wide
reservation. Launch requires the user to finish or stop the installer in
preflight. The board retains ownership across reloads, and returning to Agents
reattaches its running installer terminal and Stop control. If the board renderer
crashes, fails to load or navigates away from the board, main stops the installer,
including one still starting. Its exit releases the reservation. No other board
receives access to the terminal. Main records the terminal ID before reserving
its view. Once created, only an observed exit releases the lock. UI Stop, owner
cleanup and retries share one removal per ID. If cleanup fails after owner loss,
main retains the ID and exit subscription and retries removal even after window
destruction. A surviving board loads the trusted board URL so Agents can
reattach. Recovery never starts an installer.

User-started Settings confirmations belong to its trusted child. This includes
host removal, host-key trust, plugin setup, permission and launch-default
consent, and Foom config launch-argument approvals. Pending requests decline
when the document closes or reloads, and
SSH host-key trust loses its bound authorization. Accepted fixed plugin commands
retain their bounded operation lifetime. The existing app-wide approval queue
still owns background approvals.

Settings owns the Add host form, enrollment and recipe terminals. Running recipes
use Stop / Keep open. A failed stop leaves Settings open for retry.
When a quit prompt is queued behind Stop, cancelling quit resumes the confirmed
Settings close. A successful quit stops the recipe as part of app shutdown.
Section changes retain recipe ownership. A confirmed app quit drains recipes
and already submitted writes. Draft inputs live in renderer memory. Closing or
reloading discards remaining drafts. A cancelled close keeps them.
When a pending quit defers cleanup of a crashed Settings renderer, opening
Settings after cancellation waits for the old owner's cleanup and creates a
fresh window.
On close, reload, and confirmed quit, main immediately cancels uncommitted host
enrollment and repository scans. Main refuses new Foom config decisions after
close commits. The live Settings renderer can submit queued Sound and Environment
edits until it acknowledges the flush or the flush times out. Main then
drains accepted writes before saving geometry or stopping recipes. Sound edits
can also settle while a recipe stop or quit confirmation is open.
Native zoom uses the same write guard as the on-screen controls.
Direct section links run the same entry behavior as sidebar navigation,
including scanning the saved code folder on Repositories.

## Settings and setup

The main settings store copies incoming values and exposes immutable snapshots
of committed settings and legacy migration values.
Each agent permission scope holds up to 100 choices. Main checks the merged
choices inside the serialized write, so adding a choice beyond the limit leaves
the profile intact. Clearing a choice frees a slot.

### Agent-editable settings format (#206)

`~/.foom/config/settings.json` is a JSON object with `"kind": "settings"` and any
subset of the following keys. Unknown keys are rejected, including nested sound
and agent fields. Main reads and writes these keys through this file (see
[Foom config environment](config.md#foom-config-environment-84)); every other setting stays
in the profile. Validation alone grants no approval.

| Allowed key | Value |
| --- | --- |
| `panelColor` | `vivid`, `subtle`, `plain` |
| `interfaceTheme`, `terminalTheme` | `follow`, a corresponding built-in ID, or `user:<folder>`; no inline palette objects |
| `interfaceScale` | 80–150 in steps of 10, then 175, 200, 250 and 300 |
| `terminalFont` | Validated family name, default Hack Nerd Font Mono |
| `terminalFontSize` | Integer 10–32 |
| `sound` | Exact current `shared/sounds.ts` settings format |
| `agents` | Boolean provider-ID map, at most 100 entries; every key is optional; missing means disabled |
| `defaultAgent` | Provider ID or null (initially unset); shared orchestration default, no automatic vendor selection |
| `agentArguments` | Literal argument lists keyed by valid provider IDs, at most 100 entries; every key is optional; missing means no extra arguments; validated by `parseAgentDefaults`; every file change requires Allow |
| `hooks` | Boolean |
| `closeFinishedAgents` | Boolean, default `true`; close eligible finished children; no Allow required |
| `showNewChildren` | `"always"` (default), `"never"` or `"orchestrator"`. Legacy `true` and `false` load as `"always"` and `"never"`. Display-only, no Allow required |
| `restoreSessions` | Boolean, default `true`; enabling through the file requires Allow |
| `concurrentChildren` | Integer 1–16, default 4 |
| `reviewRounds` | Integer 1–10, default 5. Default and maximum for launch review loops. Config edits apply like `concurrentChildren`. |
| `recentRepositoryDays` | Integer 1–365, default 30 |

Agent maps start empty. Existing explicit provider values load unchanged; saves add
only configured keys. Environment uses the same optional provider-ID lists for all
agents, preserving stored ciphertext and absent lists. Removing an enabled key from
a config proposal counts as disabling it and requires Allow.

On the first valid existing-profile load after #1122, main publishes a private,
one-time `settings-before-optional-agents.json` backup before rewriting the profile.
It excludes retired inference fields and is never overwritten. Failure to preserve
it stops loading before any profile rewrite. Older builds reject sparse config
maps and leave their file intact, but their profile validator can fall back to
and save defaults for sparse consent maps. To recover after a downgrade, quit
Foom and restore that backup as the profile's `settings.json` before reopening
the current build. Environment ciphertext remains in its separate file.

`shared/config-settings.ts` supplies the same value validation to main's settings
patch parser and the file parser; theme files use `shared/theme-files.ts` directly.
Theme IDs are checked syntactically, without opening any other file or profile.

| Excluded key | Reason |
| --- | --- |
| `agentBypassAcknowledged`, `agentBypassIdentities` | Records main-owned human consent and its provider/disclosure identity |
| `setupComplete` | Records human setup progress |
| `terminalClipboardWrites` | Allows untrusted terminal output to replace the clipboard; Settings only |
| `registeredHosts` | Main-owned Settings → Hosts authorizations; never agent-editable |
| `codeFolder`, `worktreeLocation` | Select filesystem paths or placement |
| `environment` | Variables reach every agent launch, like `agentArguments`, and may hold secrets; set only through Settings (#215) |

Repository setup saves the canonical `codeFolder`. It drives repository scanning,
relative sidebar names and the working directory for new default local agent
sessions. Main drops the retired `sourceDirectory` key on profile load and logs
the migration once without recording the old path.

Excluded keys report `unknown-key` at their fixed `$.<key>` path. Arbitrary unknown
property names are never echoed. The allowlist applies even when an excluded value
is null, false or otherwise harmless in isolation.


**Today:** First run is the preflight countdown from [product](../behavior/setup.md#first-run). `src/main/setup/settings.ts` stores versioned `settings.json` in user data: profile settings and consent records plus approved config digests. The config service stores hooks, enabled agents, launch arguments, appearance and sound choices in the config folder. Writes are atomic (private temporary file, then rename) and serialized; a failed write leaves the settings unchanged. Missing, corrupt or unsupported files start from defaults, so preflight runs again. Every patch, from IPC or disk, is validated field by field and unknown fields are rejected.

`src/main/setup/setup.ts` applies the settings to the running app at startup and on each save, and coordinates repository scanning. Legacy inference fields are discarded only when loading a profile; IPC patches still reject them.

Appearance lives in Settings and the preflight rail through the same `AppearanceControls` component. Live theme switches with artwork publish the palette and bitmaps [together](themes.md#decorative-bitmaps-1189). Default (`interfaceTheme: "follow"`) sets `nativeTheme.themeSource` to system and follows OS appearance live; fixed themes supply their own base. Main applies the source before the window is created at startup, so the CSS (`prefers-color-scheme`), the window background and terminals using Default all follow it; changing the resolved terminal palette resets colors a program set in the terminal; fixed terminal themes ignore interface changes. `interfaceScale` (80–150% in steps of 10, then 175, 200, 250 and 300%, matching Chromium's zoom steps; `SCALES` in `src/shared/config-settings.ts` is the one list) is Chromium zoom: the window starts with it as `zoomFactor` and later changes use `setZoomFactor`. The window resizes with it in both directions (`src/main/window/window-scale.ts`): main remembers the window's size at 100% and sets the window to that size times the scale, capped to the display's usable area and moved back on screen if needed, so zooming in and back out restores the same size. A resize by the user sets a new size at 100%. On first launch, the board uses 60% of the primary display’s usable width and height. After a successful quit, main saves each board window's normal bounds, display and maximized state in `windows.json` in user data and restores them on connected displays, clamped to the current work area and minimum. The legacy `window-size.json` remains a fallback for the first window. Missing or invalid saved geometry uses the first-launch size. The board's minimum size (900 × 640 at 100%) scales too. The scaled minimum is capped to the work area, so a large size on a small or OS-scaled display can leave less CSS space than the 100% minimum; the layout compacts instead of refusing the zoom: the page never scrolls sideways, the compact sidebar wraps its tile layouts, Settings scrolls as a whole on a short window, and dialogs (the shortcut sheet, which is portaled so the compact sidebar cannot hide it, and the trusted confirmation, which measures its natural size in fractional pixels so a capped window settles) scroll within themselves. Maximized and full-screen windows keep their size. Tiling window managers may ignore the resize; zoom still applies. Main handles the zoom keys before the terminal sees them: ⌘ =, − and 0 on macOS, and Ctrl+Shift+= / Ctrl+Shift+− and Ctrl+Shift+0 elsewhere, because plain Ctrl+− is readline's undo. All zoom controls save the shared scale and broadcast `setup:changed` to every window, so sidebar, Settings and preflight controls follow. Trusted dialogs and previews refresh immediately in every window. Native user zoom requests (`zoom-changed`) use the same main-owned zoom command
as shortcuts, starting from the current native factor and saving the nearest
supported step. Zoom commands and explicit Settings scale controls are ordered
under the same main-owned write order. Loading, ordinary resizing and programmatic factor changes never
save or normalize the scale. Unrelated Settings changes do not reapply an
unchanged interface scale; explicit scale controls still apply even when the
saved percentage is unchanged. This keeps a visible native zoom intact while
enabling agents without mistaking layout or display changes for user zoom.

`terminalFontSize` is a separate validated integer setting (10–32 CSS pixels, default 14). Each mounted terminal controller reads it before its initial attachment, subscribes to `setup:changed`, and updates xterm options. Visible attachments refit and send an ID-scoped resize; hidden views use the new size on their next attachment. Disposal removes the subscription.

Interface colors are independently stored as `interfaceTheme`: `follow` (default),
a built-in ID, a `user:<folder>` ID, or a version 1 portable object with `name`, `base` and `colors`.
Default uses Eclipse Light/Dark following the OS live. Fixed themes use their declared
light/dark base for `nativeTheme.themeSource`. There is no separate color mode.

Disk loading validates and migrates retired `colorMode`: `follow` (or a missing
interface theme) plus `system` becomes Default; `light` / `dark` becomes
`eclipse-light` / `eclipse-dark`. Fixed built-in, user and portable themes stay selected.
Invalid legacy values reject the file; missing mode uses Default. `terminalTheme`
keeps its `follow` ID, now displayed as Default; fixed terminal themes stay selected.
Both version 1 profiles and config settings files load through this migration.
IPC/new patches reject `colorMode`; new saves omit it. The offline config validator
accepts valid legacy files with a warning explaining the replacement. Main uses the palette's exact background both at startup
and after saves, including switches between themes with the same base.

`shared/interface-themes.ts` validates exact keys, six-digit opaque hex colors,
brand hue and color-distance rules, contrast and the declared base. Built-in palettes
pass the same gate used for user data. The object requires the original 19 color
tokens and optionally accepts the paired
`highlight` / `highlight-deep` decoration colors, falling back to accent / accent-deep.
Version 2 themes can select bounded typography from bundled or fixed system stacks.
Decorative bitmap entries name files directly in the theme folder. Theme data
contains no CSS imports, URLs or arbitrary CSS values. See [brand](../brand.md#interface-themes)
for the numerical invariants. [Custom theme files](themes.md) use the same gate.

`renderer/ui/interface-theme.ts` subscribes to the setup source and system media
changes, sets color tokens on the root element and removes its listeners on unmount.
It ignores stale initial reads after a newer save or disposal. CSS keeps the original
Eclipse tokens as a startup/failure fallback. Settings → Appearance uses token-scoped
previews of every board status, including the halo, square failure light and labels.
The board theme subscription is separate from terminal output and activity.
The existing preload channels project the fixed bitmap metadata. The board image
CSP follows the [theme bitmap rules](themes.md#decorative-bitmaps-1189).

The profile stores `terminalCursorStyle` (block, bar or underline) and
`terminalCursorBlink` (boolean). Missing or invalid stored values default
independently to block and blinking. Live Settings patches must supply valid values.

Terminal colors are independently stored as `terminalTheme`: `follow` (default), a built-in ID (`foom-light`, `foom-dark`, `solarized-light`, `solarized-dark`, `dracula` or the ID of a [bundled artwork theme](themes.md#bundled-artwork)), a `user:<folder>` ID, or a portable palette object accepted by profile/IPC validation. Config files use the named choices; custom palette files have the format in [Custom theme files](themes.md#custom-theme-files-205). The object has exactly foreground, background, cursor, selectionBackground and the 16 named ANSI colors (black through brightWhite), each a six-digit `#RRGGBB` color. Main validates every key and value; the host protocol validates palettes again. Both processes and the renderer share the same resolver. Default follows the active interface theme’s companion palette when available, otherwise Foom Light or Foom Dark according to the interface base. Existing stored choices use the same IDs. Palette replacement resets OSC overrides; OSC 104 restores the active theme's ANSI defaults. Settings previews all 16 colors, bold, dim and selection. Third-party palette licenses are bundled in the packaged notices.

The renderer shows preflight until setup is complete; subsequent configuration lives in Settings. The default worktree location applies to the New worktree flow.

The profile-only `middleClickPaste` boolean defaults to false. Settings → Terminal
shows its single checkbox on macOS only; see [terminal selection paste](terminals.md#middle-click-selection-paste-856). Only the preference persists, never selection text.

The profile-only `copyOnSelect` boolean defaults to false. Settings → Terminal
shows **Copy on select** on macOS and Windows only, directly below the macOS
middle-click checkbox, without helper text. Linux ignores saved true values. Only
the preference persists; see
[copy on select](terminals.md#copy-on-select-872).

Settings opens on General by default; explicitly targeted sections still open directly.
The profile-only `showNestedRepositoryNames` boolean defaults to false and displays
repository names relative to `codeFolder` when enabled. Repositories outside that
folder, or the code folder itself, retain their registered name.

The Foom config gear panel, app menu, ⌘, on macOS and Ctrl+Shift+, elsewhere
open or focus the standalone Settings window. Main reserves the board shortcut
through the validated `board:command` channel. Board terminals remain attached and
usable. Esc and the native close control close Settings and return focus to the
opener. Settings close and reload apply the
[install lifetime decision](hosts.md#embedded-host-terminals-1062). The shared setup coordinator renders the same Agents,
Repositories and Appearance controls in both paths, with guided navigation only in
preflight: Welcome → Agents (T-2) → Repositories (T-1) → Go / no-go (T-0). Worktree
location controls live only in Settings → General. The existing `worktreeLocation` schema and
root default are unchanged; completing or replaying setup never resets a saved choice.
Settings places the interface Theme picker on Appearance, terminal Colors, font, size and preview on Terminal, and sound controls on Sound. Both pickers list shipped choices followed by a divider and user choices. Successful `setup:save` calls publish `setup:changed` to keep live
consumers synchronized. Repository changes save immediately in Settings. Section
navigation and the in-app close control wait for pending edits. Scanned rows
follow the live registrations view, including after a refused edit. Each
checkbox submits one path and its intended registration state. Bulk actions
submit only the paths shown by the current filter. Main applies each edit
against current registrations. Preflight suggests recent repositories and
saves the selection when leaving the step.

Repositories come from the user's code folder (one, saved as `codeFolder`). Main offers common folders under home (`~/code`, `~/src`, `~/projects` and similar) that hold repositories, each with a count from a quick scan (the same walk, stopped at 5,000 folders), or shows the native picker; then `src/main/setup/code-scan.ts` walks the folder breadth first with live progress: at most three levels and 20,000 folders (reporting when it stopped early), never following symbolic links, skipping hidden folders, `node_modules`, `Library`, `AppData`, `Applications` and Foom's worktree folder, stopping at each repository, and skipping `.git` files (linked worktrees and submodules). Last activity comes from the modification times of `.git/logs/HEAD`, `.git/index` and `.git/HEAD`, without running git; activity within `recentRepositoryDays` (default 30, integer 1–365) preselects a repository, as does already being added. The Repositories day count is editable inline by typing or wheel, clamped to 1–365. The renderer reclassifies the retained timestamps without rescanning and preserves all selections. The renderer may add or remove only paths from main's latest scan; leaving the step applies the selection, and a refusal (for example a repository with Foom-made worktrees) keeps the user on the step with the reason. `pnpm run start:fresh` runs the app with a throwaway profile to test first run.


### Git and forge readiness (#675)

`setup:readiness` accepts no arguments, validates the registered main-frame sender,
and returns fixed Git/forge statuses, a platform enum and DNS hostnames only.
Preload validates the response without exposing paths, versions or CLI output.
Main resolves Git on the discovered login PATH and runs bounded, shell-free
`--version` and local remote-config reads against registered repositories.
T-0 and Settings → Forges share this service and `ForgeRuntime.hostStatus`.
No forge probe runs before T-0 during first run. Git alone also guards repository
selection and setup completion; these guards never probe forge CLIs.

### Update preference (#603)

`checkForUpdates` is a profile-only boolean defaulting to true, excluded from
agent-editable config. Settings → General presents **Check for updates** and fixed
update/error status, plus **Restart to update** with the running-agent count only
for a downloaded stable macOS update. The restart capability accepts no arguments
and uses the registered-window/main-frame IPC boundary. See [updates](../product.md#updates-603).

### Persistent local shells (#861)

General saves `persistentShells` as an optional boolean in the profile. Missing
means off. Main projects `localHostAvailable` separately and rejects renderer
attempts to set availability or enable an unavailable host. Neither field belongs
to agent-editable config. After profile selection, main checks platform, path,
profile permissions, keychain support and availability, and the sealed host
catalog. A live compatible host can reconnect without the catalog. The
[local session contract](../contracts/local-sessions.md#desktop-shells) owns
enrollment, launch and recovery.

### Environment keychain access (#717)

Environment status reads (including opening Settings, changing tabs and scanning
agents) never probe encryption availability or access the keychain. macOS and
Windows advertise secret support without probing; Linux reports support only for
a selected keyring backend, never `basic_text` or an unknown backend. A secret
save still checks encryption availability and refuses with the existing keychain
error if unavailable. Secrets remain safeStorage ciphertext on disk and null in
renderer replies.

Loading stored secret rows checks availability once for the load, then decrypts
them in main for launch layers and redaction. Loading without secret rows makes
no encryption, decryption or availability calls. Writes check availability once
only when new or changed secret values
need encryption, including imported URL credentials. Unchanged secret ciphertext
is reused for plain edits, renames and removals. Status reads never repeat these
checks, and a failed save can be retried without caching its failed availability.

## Registered hosts (#757 PR 1)

Settings → Hosts and Repositories locations follow the [host contract](hosts.md).
Host registration is profile-only and may retain incomplete preflight checks. Folder
creation is explicit; checkout operations still require a canonical approved folder.

The **Set up with an agent…** dialog shows a single refusal message below its
buttons. Where applicable the message opens local or global Agents settings,
focuses the agent picker, shows the SSH row or rechecks the host. A disabled
agent opens Global, where it can be enabled. A removed or replaced registration
or changed code folder requires reopening the dialog for the current destination.
When removing the saved arguments would bring the assembled launch within the
argument size limit, recovery opens Global to edit the defaults. A launch that
still exceeds the limit shows a size refusal in the setup dialog.
Main returns a fixed refusal code to the setup action only. The sandboxed preload allowlists
the code and the renderer validates it before choosing display text. See
[host setup](hosts.md#set-up-with-an-agent-1263).

## Agent scopes (#1070)

Settings → Agents has exactly two views, Global and Machines. Global opens first
and lists agents with enablement, default arguments and custom manifest paths,
plus Open config folder and Attach hooks. It contains no machine observations,
status columns or reload controls. Enablement is independent of installation.
Disabled agents disappear from machine cards and launch menus and do not run probes.
Default arguments reach both human remote launches and remote children;
hub Environment settings remain local.

When a manifest drops a saved permission level, its scope still shows the
selection as unavailable. Reset it to Agent default in Global or Use Global in
Machines. Launches that resolve to the unavailable level fail before spawn.
Host observation and nickname updates leave a pending machine permission save
eligible to commit. Removing the selected host or changing its registered code
folder before commit causes Settings to report a failed save so the choice can
be reviewed and saved again.

Machines uses one picker, initially This computer, followed by every registered
host. Hosts Open selects its host in that picker. There are no per-machine tabs.
Lists scroll vertically at desktop and narrow widths. Returning from Global
retains the selected machine. Switching views or machines reads saved observations
without starting a check or renewing Last checked. Registration changes immediately
filter cached hosts and fall back to This computer if the selection was removed.
Machine actions stay disabled until the list for the current registrations arrives;
a failed refresh leaves them disabled. Older list replies cannot restore removed
hosts. Machine cards retain versions,
paths, sign-in, capabilities and available plugin actions, with explicit machine
reload and hover/focus agent reload controls. Missing and signed-out states use
consistent status icons and card-sized text; status never relies on color alone.
Offline observations are dimmed and actions are disabled; Hosts retains explicit
connection recovery. There is no Off summary or Global shortcut below the cards.
First-run setup keeps the shared local card view and does not enumerate hosts.
Its switches select enablement independently of installation, so an initially
missing agent can be enabled before using its Install action.
Install uses package-manager recipes first and bundled vendor scripts otherwise
on Linux/macOS, including This computer; Sign in uses declared recipes. See
[vendor installer boundaries](hosts.md#vendor-agent-installers-1071). Remote plugin installation retains its exact
build and trusted-confirmation requirements in the [host contract](hosts.md#settings-agent-scopes-1070).

## Terminal clipboard writes (#1073)

`terminalClipboardWrites` is a profile-only boolean, default false, excluded from
agent-editable config. Settings → Terminal presents **Allow terminal clipboard
writes (OSC 52)** on every platform with a disclosure that any local or remote
terminal program can replace the clipboard without a click and the user could
paste that content elsewhere. Clipboard reads are always refused. Only the
preference persists; terminal output cannot enable it.

### Idle orchestrator wake (#548)

`wakeOrchestrator` defaults to false; `wakeIntervalMinutes` is an integer 1–1440,
default three. Both are profile-only preferences, excluded from agent-editable
config. General discloses Escape cancellation, fixed notices and the best-effort
[residual race](../orchestration.md#opt-in-idle-orchestrator-wake-548).

The wake disclosure also states the cross-process revocation bound: a focus, authority or
wake-setting change during the host's final synchronous check and write can still
allow that one write; nothing later is written after withdrawal.

### Live data views (#1161)

All Settings sections consume [subscribed query views](data.md#phase-b-channel-over-json-1161).
Changes from another open board appear without reopening Settings. Hosts and
Agents share the registered-host query, including observations; removing the
selected host immediately falls back to This computer. Query subscriptions own
loading, fixed errors and disposal. Pending sound edits and Environment drafts
remain local to their editor. Legacy `setup:changed` remains for terminal options,
interface theme and other consumers awaiting the later migration.

## Repository setup list retirement (#1262)

[#1262](https://github.com/scott-r-lindsey/foom/issues/1262) removed setup-list editing from Hosts and Repositories. Hosts still
shows machine capabilities, and Repositories shows checkout locations.
