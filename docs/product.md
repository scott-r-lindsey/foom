# Product

Foom is a desktop workspace for running many coding agents at once, in git worktrees with one terminal per session. Its job is to route your attention. Terminals can stay hidden or share the workspace in tiles; Foom tells you which one needs you.


The target is about 10 concurrent agents. Bundled agents are Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), GitHub Copilot (`copilot`), OpenCode (`opencode`) and Pi (`pi`). Valid config-authored plugins add providers; other CLIs can run in a plain shell watched by the evaluator.

Start with the [file map](map.md) and read the rules for the area you are changing. Decided rules live in the linked area and behavior documents; protocol details live in the contract documents. Changes to established decisions require their own PR and matching docs.

For assigned hosts, Foom reads GitHub pull requests and GitLab merge requests
and head pipelines over HTTPS or through `gh` and `glab`. Direct GitHub requests
borrow the `gh` login. Direct GitLab requests use a per-host `read_api` token
saved with [OS encryption](areas/privacy.md#forge-requests-1432). See [forge behavior](behavior/worktrees.md) and [ownership](areas/forge.md).

## Terms

See [Terms](behavior/overview.md#terms).

## The light

See [The light](behavior/attention.md#the-light).

## Terminal sidebar

See [Terminal sidebar](behavior/sidebar.md#terminal-sidebar).

## Application menu and attention badge

See [Application menu and attention badge](behavior/menus.md#application-menu-and-attention-badge).

## Confirmations

See [Confirmations](behavior/confirmations.md#confirmations).

## Terminal tiles

See [Terminal tiles](behavior/tiles.md#terminal-tiles).

## The evaluator

See [The evaluator](behavior/attention.md#the-evaluator).

## Orchestration and privacy

See [Orchestration and privacy](behavior/orchestration.md#orchestration-and-privacy).

## First run

See [First run](behavior/setup.md#first-run).

## Settings

See [Settings](behavior/settings.md#settings).

## Windows and quitting

See [Windows and quitting](behavior/windows.md#windows-and-quitting).

## Mockups

See [Mockups](behavior/overview.md#mockups).

## Config agent probe terminals (#591)

See [Config agent probe terminals (#591)](behavior/probes.md#config-agent-probe-terminals-591).

<a id="delete-merged-worktrees"></a>
See [area rules](behavior/worktrees.md#delete-merged-worktrees).

<a id="new-worktree"></a>
See [area rules](behavior/worktrees.md#new-worktree).

<a id="child-board-placement-and-close-377"></a>
See [area rules](behavior/orchestration.md#child-board-placement-and-close-377).

<a id="foom-config"></a>
See [area rules](behavior/settings.md#foom-config).

<a id="shell-status"></a>
See [area rules](behavior/attention.md#shell-status).

## Error presentation

See [Error presentation](behavior/errors.md#error-presentation).

## Launch art and About

First-run launch draws the brand’s exponential flight path with a rocket past the
Eclipse black hole and stars flying toward the viewer. About Foom is an in-board
art dialog on every platform, replacing the native About panel. See
[launch behavior](behavior/setup.md) and [About behavior](behavior/menus.md).

## Updates (#603)

Settings → General has **Check for updates**, on by default and stored in the
profile. Supported packaged builds check at launch and every six hours until they find an update. Turning it off stops
future checks and aborts pending metadata and ZIP requests. A request already sent
may have reached the server, and received bytes cannot be recalled. No native
check starts after opt-out; a native local copy/verification already started may
finish and stage an update (or fail). Such a staged update, including one staged
before opt-out, can still install on quit.
Development launches never check.

Stable macOS builds use Electron `autoUpdater` for stable GitHub Releases. Downloaded updates install on the next normal quit.
Foom never automatically restarts or stops agents for an update. **Restart to
update** shows the running-agent count and uses the ordinary quit confirmation,
session save and terminal shutdown; cancelling or failing quit leaves work running.
Session restoration follows the saved setting on the next launch. If native
restart errors or has not exited within five seconds after shutdown, Foom calls
`app.quit`, then `app.exit(0)` one second later if still alive.

While **Check for updates** is enabled, the board shows **Update ready** with
**Restart to update** for a staged stable or nightly macOS update. Turning checks
back on shows the notice for an already staged update if you haven't dismissed
it. Dismissing the prompt hides it for that version until the next launch.
A normal quit still installs the update.

On the first packaged macOS launch with a version newer than the profile's
last-launched version, the board shows a dismissible `Updated to <version>`
notice with the full CI version stamp for nightlies. The notice leaves terminal
focus in place. Fresh profiles, ordinary relaunches, downgrades and development
launches show no installed notice.

Stable Linux builds show **Update available** and fall back to
`api.github.com/repos/scott-r-lindsey/foom/releases/latest`. CI-stamped nightly
builds fall back to the [foom-term.com nightly feed](architecture.md#nightly-update-feed-604).
macOS nightlies install on normal quit with the same never-restart and opt-out
rules as stable. Linux and Windows show notices only; Windows releases remain
nightly-only. The build selects the channel and never crosses to the other channel.

Update metadata requests first go to `foom-term.com/u/v1/<channel>/<os>/<arch>/<version>`, with
optional first-check-of-day/week/month flags for anonymous active-install counts.
No install ID or request-linking identifier is used. Network failures, timeouts
and non-2xx responses fall back to the existing channel source described above.
If the profile cannot save the activity dates, the check uses that direct source
without activity flags.
Requests never include terminal content, repository paths, agent identities or
credentials. The counting endpoint excludes client IP from its logs; fallback
servers see the IP and request metadata. See the [privacy disclosure](areas/privacy.md#update-requests-603).
Failures stay quiet apart from **Could not
check for updates.** in Settings. Tests use fake updater and HTTP services.

On stable macOS, Foom fetches metadata itself and accepts only an HTTPS ZIP URL
under `github.com/scott-r-lindsey/foom/releases/download/vX.Y.Z/`, with the matching
Foom architecture and version in the filename. The URL's version must be strictly
newer than the running stable version; release titles are not version evidence.
Foom downloads that signed ZIP itself, following at most three redirects, only
to `release-assets.githubusercontent.com` paths scoped to Foom's repository ID.
It then supplies Electron `autoUpdater` with a private local JSON feed and ZIP,
using `file:` URLs and `serverType: json`. Remote delta URLs and other feed fields
are discarded. Squirrel performs signature verification and installation without
outbound requests. Packaged macOS Info.plist also enables
`ElectronSquirrelPreventDowngrades` to reject older bundle versions.

For stable builds, the same switch controls macOS metadata at
update.electronjs.org, the macOS ZIP from the two GitHub download hosts above,
and GitHub Releases API notices at api.github.com. GitHub's download servers see
the client IP and request metadata (including the offered version in the URL).
Nightlies use foom-term.com for metadata and immutable, checksum-verified archives,
with no redirects. Redirect/error bodies are destroyed without being
read. The chain shares one cancellation signal, size budget and total deadline;
all requests close before preparation returns, including after success or opt-out.
Foom bounds and can abort its ZIP transfer; only local
native work already handed off is outside that cancellation boundary.

## Idle orchestrator wake (#548)

General offers an off-by-default wake preference and a minimum interval (three
minutes by default). Foom queues child events, checks current hook idle and an
unfocused live composer, sends Escape, checks again and submits one fixed notice.
It never includes child report/output text. This is best-effort with an accepted
screen/input race; read the [disclosure and limitations](orchestration.md#opt-in-idle-orchestrator-wake-548).
