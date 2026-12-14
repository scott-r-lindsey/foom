# Application

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/windows.md).

## Application profiles

Before readiness or any profile store opens, unpackaged launches without
`--user-data-dir` select `Foom Dev` beneath Electron's platform `appData` directory.
This profile persists between launches. Packaged builds retain Electron's default
profile; an explicit `--user-data-dir` always wins, including tests and `start:fresh`.
There is no automatic migration or copying between profiles. Development
launchers can also isolate HOME-keyed config/worktrees within that profile; see
[config isolation](config.md#foom-config-environment-84).

Main acquires Electron's single-instance lock after selecting the profile. A losing
launch exits before opening stores, sessions, IPC or shutdown writers. A second
launch restores, shows and focuses the existing window; distinct profiles can run
side by side. Unpackaged windows use the title **Foom Dev** and a neutral **Dev**
sidebar marker, including explicit test/fresh profiles. Main passes only a boolean
identity through the sandboxed preload; profile paths remain in main.

At startup, main removes inherited `FOOM_*` environment variables and `CLAUDECODE`
(the Claude nesting guard) before spawning child processes. Foom's per-launch
hook URL, token and session therefore cannot leak from the parent terminal into
the child app's sessions. Bash lifecycle integration uses an invocation-private
startup file and non-exported shell callbacks, not environment credentials.
Per-launch agent settings remain scoped to command arguments; user configuration
and unrelated environment variables are unchanged.

## Process diagnostics

At entry, Electron main, the terminal and image decoder utilities, and the
standalone `foom-host` attach error listeners to stdout and stderr. A write failure silences that
stream for the rest of the process, including when a disconnected terminal returns
`EIO`. Later writes drop their output and report the failure to any write callback.
The other stream continues independently.
`foom-host` also sets exit status 1 after either stream fails, so a command whose
output could not be written never reports success. The failure is sticky: a recipe,
daemon shutdown or other path that later finishes with status 0 still exits 1, while
a path's own nonzero status is kept.

Registered-host checks return their reason on every failure. A running Hosts
service logs each distinct reason and step only once across all registrations,
including checks triggered by sidebar reads and remote pull request tracking.

## Normal quit

Quit shares the pending request across native and in-app entry points. Live
terminals and dispatched session restores require consent. An idle quit pauses
startup restore dispatch and blocks new terminal creation before any asynchronous
close work. It proceeds without opening a board. After any required terminal
confirmation, main cancels pending enrollment
and repository scans, flushes the Settings Sound queue and drains accepted
settings writes. It then saves window placements, prepares session restore,
stops terminals and disposes services. On the next event-loop turn,
normal quit requests a flush of board DOM storage and destroys the board windows
before calling Electron's `app.quit()`. This lets Electron reach `will-quit` even
if a board renderer cannot complete its unload. Explicit update restart follows
the updater's native quit path.

A failed persistent local host drain is the only exception to stopping all
terminals. Main blocks new launches and requests a second trusted decision
from a surviving owner, creating a quit owner if necessary. Only **Quit
anyway** continues teardown with hosted shells still running. Cancel resumes
launches and restore dispatch. Presentation failure follows the quit error
path. If later teardown fails, the retry message preserves the warning about
hosted shells. No decision is stored in the profile.

Quit errors release the pending request before displaying an asynchronous
message attached to a surviving owner window. A new quit request dismisses the
message. If no owner survives, main logs the error and leaves the app available
for another quit request. A failure after terminal shutdown explains that new
terminals cannot start. Retrying resumes teardown from that point and preserves
the session snapshot saved before terminals stopped.

After terminal shutdown, native preview teardown and final registry saves share a
ten-second deadline. If it expires, main logs that preview shutdown timed out and
some previews may not be restored. Workspace disposal continues without waiting
for preview teardown or writes. A worktree cleanup still waiting to close its
previews leaves that checkout in place for a later cleanup. Registry writes
remain serialized and atomic. A failure before the deadline still uses the quit
retry path.

## Windows installer callbacks

Packaged Windows launches handle Squirrel install/update/uninstall/obsolete
callbacks before profile selection, locks or stores. Install/update creates the
Foom shortcut through the adjacent fixed `Update.exe`; uninstall removes it.
Each callback quits after the helper finishes (including failures). Normal
launches continue through the existing profile and single-instance lifecycle.

## Updates (#603)

Main owns update checks, timers and fixed status facts in `updates.ts`; the HTTP
adapter uses anonymous, bounded HTTPS metadata GETs. Settings stores the opt-out
in the profile. Only packaged builds check, once at startup and every six hours.
Metadata checks first use the anonymous foom-term.com `/u/v1/` endpoint with
UTC day/ISO week/month activity flags (#847); a network failure, timeout or
non-2xx falls back to the channel's existing source. A failed activity-date
reservation also uses that direct source, without flags, so counting storage
failures do not disable updates. Main retains only validated
last-sent dates in the profile and never moves them backwards. Proxy metadata
passes the same channel validation and never changes archive trust. See the
[request disclosure](privacy.md#update-requests-603).
The [approved channel policy](../product.md#updates-603) distinguishes stable
macOS installation from notice-only Linux and Windows. CI-stamped macOS nightlies
use the [nightly feed](../architecture.md#nightly-update-feed-604) with the same installation rules.

Squirrel.Mac applies downloaded updates on ordinary exit. Receipt of an update
never quits, relaunches or kills a PTY. Explicit restart enters `requestQuit` and
can call the native `quitAndInstall` only after confirmation, window/session save,
PTY shutdown and service disposal succeed. Cancelled/failed quit never installs
through that explicit path. No Windows native updater is configured.

The board shows **Update ready** when macOS finishes staging a version. It uses
the running-agent count and existing **Restart to update** action from Settings.
Dismissal applies to that staged version across boards for the current launch.

On packaged macOS startup, main atomically records the running version in
`last-launched-version.json` in the active profile. It publishes an installed
version only after saving and only when a valid previous version was older.
Stable and CI-stamped nightly versions compare numerically by base version.
Nightlies with the same base compare by stamp date, then by CI commit timestamp
when two different commits share a stamp date. Stable follows nightly at the
same base. Installed notices are independent of the update-check preference
and can be dismissed across boards. The existing setup bridge validates and
projects the fixed facts. The board shows the full version without moving focus.

Foom fetches macOS metadata before invoking the updater, checks the version from
its repository-bound ZIP path, and downloads the ZIP through the constrained
adapter in `update-package.ts`. Only the exact GitHub repository download path
and repository-ID-scoped release CDN redirects are accepted for stable builds.
Nightlies accept only the exact foom-term.com immutable commit/architecture ZIP
path and verify the advertised SHA-256; nightly downloads reject all redirects. Non-final responses
(including redirects and errors) are destroyed immediately without consuming
their bodies. Every hop shares one abort signal, byte budget and total deadline;
completion and failure abort that scope too. Preparation waits for all tracked
requests/responses to close and removes its timeout and abort listeners before
returning. The private local
feed contains only the validated version and local ZIP URL; no remote fields or
delta URLs pass to native code. The enabled flag and generation are rechecked
after each awaited operation and immediately before the native check. Opt-out
aborts Foom's HTTP requests and prevents new native work. An in-flight native
check keeps its private files and version until completion, error or disposal.
Re-enabling checks waits for that attempt to finish before starting another.
The download acknowledgement must match the attempt's local ZIP URL. Once
acknowledged, the staged version stays available for the current launch and
the board shows its ready prompt whenever checks are enabled and the prompt
hasn't been dismissed. The staged update can still install on normal quit
while checks are disabled. Crash-interrupted temporary files may remain in the
profile and are never reused as feeds.

This uses the pinned Electron 44.9.3 behavior: its
[macOS adapter](https://github.com/electron/electron/blob/v44.9.3/shell/browser/auto_updater_mac.mm)
passes `serverType: json` and feed NSURL to Squirrel. Its
[DEPS](https://github.com/electron/electron/blob/v44.9.3/DEPS) pins Squirrel.Mac
`fffea30e4a339a7f7d69a3391314b72548d209bd`.
[SQRLUpdater](https://github.com/Squirrel/Squirrel.Mac/blob/fffea30e4a339a7f7d69a3391314b72548d209bd/Squirrel/SQRLUpdater.m)
loads the JSON file's `currentRelease`/`releases[].updateTo`, and
[SQRLUpdate](https://github.com/Squirrel/Squirrel.Mac/blob/fffea30e4a339a7f7d69a3391314b72548d209bd/Squirrel/SQRLUpdate.m)
accepts file URLs. Its
[SQRLDownloader](https://github.com/Squirrel/Squirrel.Mac/blob/fffea30e4a339a7f7d69a3391314b72548d209bd/Squirrel/SQRLDownloader.m)
uses NSURLSession, whose [supported protocols include file](https://developer.apple.com/documentation/foundation/urlsession).
A local feed with a remote ZIP would still follow uncontrolled redirects; both
URLs must be local. The native CI companion runs an offline macOS Foundation
fixture through NSURLConnection and NSURLSessionDownloadTask with local files,
so a platform that cannot consume either file URL fails validation. It uses no
real updater or HTTP requests. Squirrel's saved resume data is keyed to the exact requested
URL, so prior remote downloads cannot resume for a fresh private local ZIP URL.

Forge extends the packaged macOS Info.plist with
`ElectronSquirrelPreventDowngrades: true`; Squirrel verifies signatures and
rejects older bundle versions as a second defense. After shutdown, explicit
`quitAndInstall` is guarded by a five-second watchdog. A synchronous throw,
native error (including after service disposal), or watchdog expiry calls
`app.quit`; a further one-second watchdog calls `app.exit(0)` if still alive.
These fallbacks cannot re-enter session saves or PTY shutdown and never run
before the successful normal quit barrier.
