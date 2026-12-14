# Ipc

**Data architecture transition (#1153):** [Data ownership](data.md) defines the
decided SQLite/Drizzle and subscribed-view target. Phase A (#1160) changes docs
and an isolated spike only; current stores and channels described here remain
in production until phases B–D migrate them.

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners.

## IPC contract

Each route authorizes its registered WebContents, its main frame and the exact
URL for its role. Board routes use `app://bundle/index.html`, Settings routes
use `app://bundle/settings.html` and trusted confirmation answers use the
owning dialog at `app://confirmation/confirmation.html`. Main validates every
payload at runtime. The preloads expose only the matching capabilities. Every terminal-scoped message carries a terminal ID. Creation returns the new ID; it accepts only dimensions, with shell and working directory selected in main. Worktree launch remains a main-only capability.

| Channel | Direction | Payload |
|---|---|---|
| `app-menu:legal` | renderer → main (invoke) / main → renderer | fixed `licenses` or `notices` ID → bundled text (1–1,048,576 UTF-16 code units); trusted board frame, preload validates IDs and text |
| `app-menu:version` | renderer → main (invoke) | no payload → `{ app, electron }`; trusted board frame, preload validates bounded version strings |
| `settings:open` | board → main | Optional allowlisted section ID. Opens or focuses the singleton. |
| `settings:route` / `settings:section` | Settings → main / main → Settings | Initial section read and subsequent section selection. |
| `settings:remember-section` | Settings → main | One allowlisted section ID. Retains the active section across reload. |
| `settings:config-launchers` | Settings → main → board | No arguments. Focuses the target board and opens its Foom config panel. The board preload holds one open request until the renderer subscribes. |
| `settings:close` | Settings → main | No arguments. Requests normal Settings close. |
| `settings:flush-edits` | main → Settings | Request token. The renderer submits queued Sound edits and waits for submitted Environment row edits through their scoped routes. |
| `settings:edits-flushed` | Settings → main | Acknowledges the matching token when the renderer's flush finishes. Only the registered Settings main frame can acknowledge it. |
| `settings:recipes` | Settings → main | No arguments. Only the owner's recipe terminal rows and the repository list used by shared controls. |
| `settings:closed` | main → opener board | Focus return signal only. |
| `setup:edit-agent` | Settings or active preflight → main | One agent ID and a boolean. Main merges that key against the current enablement map. |
| `setup:edit-arguments` | Settings or active preflight → main | One known agent, the displayed argument list and its proposed replacement. Main compares the baseline before requesting consent and again inside the serialized config or profile write. |
| `setup:edit-sound` | board or Settings → main | Validated sound field edits. Board may edit master volume and mute. Settings may also edit individual controls and recording choices. |
| `approval:count` | board → main (invoke) / main → board | no arguments → nonnegative safe-integer app-wide pending count; registered board frame only |
| `approval:open` | board → main (invoke) | no arguments; explicitly open/focus the shared trusted queue; grants no decision capability |
| `confirmation:hide-approvals` | trusted page → main | no arguments; exact queue window/main frame/origin only; hides without answering |
| `board:command` | main → renderer | registry board actions (including Tidy tiles and new worktree); preload rejects unknown commands, covered boards ignore them |
| `terminal:create` | board → main (invoke) | `cols`, `rows` → `{ id, title }` |
| `terminal:attach` / `terminal:detach` | renderer → main | `id` → snapshot via `terminal:data` on attach; attach optionally accepts the fixed `refresh` mode, which only replays the caller’s existing, non-closing attachment and quietly does nothing after detach or revocation; malformed modes/IDs and untrusted senders still reject |
| `terminal:kill` | renderer → main (invoke) | `id` |
| `terminal:input` | renderer → main | `id`, `data` (≤ 64 KB; chunked on code-point boundaries) |
| `terminal:write-clipboard` | renderer → main (invoke) | owned attached `id`, bounded OSC 52 body; main validates base64/UTF-8 and profile consent before writing at most 65,536 bytes of text; no reads |
| `terminal:copy-selection` | renderer → main (invoke) | owned attached `id`, nonempty text ≤65,536 UTF-16 units; writes clipboard only on macOS/Windows while Copy on select is enabled; no read capability |
| `terminal:copy-recipe-selection` | Settings → main (invoke) | owned attached recipe `id`, nonempty text ≤65,536 UTF-16 units; explicit context-menu Copy on every platform; no read capability |
| `terminal:copy-link` | renderer → main (invoke) | owned attached `id`, exact canonical printable-ASCII HTTP(S) target without userinfo, ≤16,384 UTF-16 units; main parses and validates it before a write-only clipboard operation |
| `terminal:open-link` | renderer → main (invoke) | owned attached `id`, canonical printable-ASCII HTTP(S) target without userinfo (≤16,384 UTF-16 units); every activation requires the owning window's trusted confirmation showing the actual host and full URL; attachment is rechecked after approval |
| `terminal:paste` | renderer → main (invoke) | owned attached live `id` → one validated `text` insertion or fixed `unsupported` / `empty` / `failed` / `cancelled` result; main captures clipboard on the gesture, binds work to the attachment generation and serializes a bounded FIFO; image bytes never reach renderer |
| `terminal:resize` | renderer → main | `id`, `cols`, `rows` |
| `terminal:ack` | renderer → main | `id`, attachment token, `count` (attached terminals only) |
| `terminal:data` | main → renderer | `id`, attachment token, `data` (attached terminals only); an empty payload may carry a validated cursor blink option, applied at its ordered position without ACK bytes |
| `terminal:exit` | main → renderer | `id`, exit code (final screen retained until killed) |
| `terminal:tail` | renderer → main (invoke) | `id`, line count (1–10000) → plain text lines from the headless screen |
| `terminal:activity` | main → renderer | batched `[{ id, rate }]`, about 10 per second at most |
| `terminal:state` | main → renderer | `{ id, verdictId, state, reason, signal, confidence, timestamp }`; `verdictId` is null for user actions and unstored verdicts |
| `terminal:feedback` | renderer → main (invoke) | `id`, `verdictId` (null only for the current unstored verdict), `replied` / `dismissed` / `ignored` |
| `workspace:sidebar` | renderer → main (invoke) | No arguments returns complete inventory. Optional `"local"` returns provisional local Git listings and shell name without SSH, preview or machine membership. |
| `confirmation:removal-accepted` | main → requesting board | After trusted approval, echoes the optional `remove-worktree` attempt ID (1–200 ASCII letters, digits, underscores or hyphens) for display only. The ID grants no authority. Remote review first sends `confirmation:dialog` to dismiss the panel. |
| `workspace:sidebar-command` | renderer → main (invoke) | validated discriminated command: launch by registered repository/worktree and agent ID, stop/close/restart/take-over/make-orchestrator/revoke-orchestrator by owned terminal ID, remove linked worktree by validated path, or forget repository; main owns confirmations. `launch`, `machine-launch`, `repository-launch`, `home-shell`, `restart`, `resume-id` and `config-launch` return `{ terminalId }` on success. Preload validates and projects that ID. In-place resumes keep their terminal ID. Other commands expose no reply data |
| `workspace:message-board` | renderer → main (invoke) | profile board reads and human mutations, including a structured answer batch with an idempotency key. The exact registered board frame is required. Main supplies answer authorship and PR heads. A preview request names a known question by post ID and index and returns a bounded PNG or null. |
| `workspace:snapshot` | renderer → main (invoke) | → `{ repositories, terminals }`, each launched terminal with its agent, repository, worktree, branch, and latest state |
| `workspace:add-repository` | renderer → main (invoke) | none; main shows the directory picker → repository or null |
| `workspace:changed` | main → renderer | invalidates the workspace snapshot after launch or removal; no payload |
| `workspace:worktrees` | renderer → main (invoke) | added repository path → worktrees |
| `workspace:branches` | renderer → main (invoke) | repository path → `{ head, local: [{ name, worktree }], remote, remoteBranches }` from refs already present; never fetches |
| `workspace:create-worktree` | renderer → main (invoke) | repository path, branch, optional `root` / `adjacent` (default: configured) → worktree plus `outcome`: `new`, `existing`, `origin` or `open`; launches nothing |
| `workspace:start` | renderer → main (invoke) | `{ repository, branch, run }` → terminal ID or null on cancellation; the board no longer uses it |
| `confirmation:scrim` | main → requesting board | boolean visibility only; cosmetic dimming, no dialog content or approval capability |
| `windows:settings-stopping` | main → affected boards | boolean visibility of recipe stop progress during owner close or confirmed app quit; no terminal capability |
| `confirmation:render` | main → trusted renderer | validated request ID, content, theme and required boolean `presented`; confirming controls stay disabled until main completes its native presentation attempt; this flag grants no consent |
| `confirmation:size` | trusted renderer → main | finite positive `{ width, height }` in CSS pixels; exact trusted main frame, URL and pending request required; zoomed and clamped to parent content and display work area |
| `confirmation:answer` | trusted renderer → main | request ID and boolean for ordinary/single-removal and cleanup approval, a fixed cleanup intent (`hide`, `done`, `auto-close`), or a nonempty unique subset of displayed operation IDs for grouped removals; exact trusted window, main frame, URL and pending ID plus reachability checks required; see [confirmation validation](confirmations.md#confirmations) |
| `workspace:remove` | renderer → main (invoke) | terminal ID → boolean; main owns confirmation and dirty-file inspection |
| `agents:scan` | renderer → main (invoke) | `refresh` → `{ warning, agents }` (no PATH) |
| `agents:launch` | renderer → main (invoke) | `{ agent, repository, worktree, cols, rows }` → `{ id, attention }` or null on cancellation |
| `setup:local-agent-install` | Settings or first-run board → main (invoke) | A bundled agent ID starts its installer and returns the recipe terminal ID. An omitted ID reads availability and, for the owning first-run board, the active installer’s agent and terminal IDs. |
| `setup:readiness` | renderer → main (invoke) | no arguments → fixed Git/forge readiness and platform enums plus selected repository DNS hostnames; no CLI output or paths |
| `gitlab-token:state`, `gitlab-token:save`, `gitlab-token:remove` | Settings → main | One exact assigned GitLab hostname, plus the pasted token for save. Replies expose token presence and rejection, a fixed save outcome, or no data. |
| `setup:scan-code` | Settings or first-run board → main (invoke) | Scan ID and a suggested or saved folder, or null for the native picker. Progress goes to the requesting document. Main cancels an unfinished scan when that document leaves, and serializes the completed scan's folder write with other settings writes. |
| `setup:apply-repositories` | first-run board → main (invoke) | Apply a selection from the latest scan before leaving the step. |
| `setup:edit-repositories` | Settings → main (invoke) | Paths from the latest scan and a registration boolean. A checkbox sends one path, and bulk actions send the visible paths. Main applies those changes against current registrations. |
| `setup:github-sign-in` | renderer → main (invoke) | requesting window’s gh recipe ID and `read` / `copy` / `open` / `cancel`; main derives a strict device code and opens only the fixed GitHub device URL; returns validated ephemeral state, never clipboard reads |
| `setup:repository-requirements` | renderer → main (invoke) | `window.desktop.repositoryRequirements` sends one closed read, edit or clear request for a registered repository. Edit and clear carry the visible note revision. Preload validates the bounded note or null reply. |
| `setup:hosts` | renderer → main (invoke) | one closed host action. Main owns registration, approved folders, origin and destination selection. Replies carry typed host/repository states and display-only origin endpoints with host, protocol and port. See [Hosts](hosts.md) |
| `setup:state` | renderer → main (invoke) | → `{ settings, themes?, worktreeRoot }` |
| `setup:save` | renderer → main (invoke) | settings patch (known fields only), optional offered custom interface palette digest → state |
| `setup:changed` | main → renderer | setup state after a successful settings save or zoom shortcut |
| `environment:state` | renderer → main (invoke) | → `{ lists, windows, secrets }`; saved secrets have a null value |
| `environment:save` | renderer → main (invoke) | `{ scope, previous, name, value, secret }` and optional displayed row revision; a null value keeps a saved secret → state |
| `environment:remove` | renderer → main (invoke) | scope, name and optional displayed row revision → state |
| `environment:read-shell` | renderer → main (invoke) | → importable candidates with masked credentials; values stay in main |
| `environment:import` | renderer → main (invoke) | names from the last read → state |

The renderer names repositories and worktrees only by paths main returned, and agents by ID. Main copies the known launch fields, checks the repository is registered and the checkout is authorized for that launch, and resolves the executable itself. A launched terminal belongs to the app; only its view is window-scoped.

The setup run's requirements writer stays in main, bound to the authenticated
run. The renderer bridge exposes only the Settings read, edit and clear actions.

## Preload response validation (#780)

The sandboxed bridges receive IPC values as `unknown` and validate required and
optional nested fields before exposing typed data. This includes workspace and
sidebar inventories, agent reports, settings/themes, config status, environment
rows, scans, menus, fonts and sound replies. Numeric fields must be finite;
counts and revisions must be nonnegative safe integers, and enum values must be
known. Malformed replies reject; malformed events never reach typed callbacks.
The existing window/audio read fallbacks remain empty/disabled valid state.
Invoke replies are recursively rebuilt from validated fields, including nested
arrays, unions and explicitly declared dictionaries; undeclared object properties
are not exposed. Byte replies are copied. Void capabilities discard internal
main-process return values.

`preview:describe` takes exactly one 128-bit hex preview ID from the owning board
main frame. It returns only that window's existing registry record as validated
preview display facts, with an empty repository association until sidebar inventory
resolves it. Closed and foreign IDs refuse; no filesystem or host read runs.

`preview:cover` accepts a single boolean or the fixed `decisions` mode from
the owning board frame. The decisions mode covers previews and drops their
external link requests while the stepper is open.

`preview:place` validates its UUID request, 128-bit hex preview ID and positive
safe-integer expiry before buffering or dispatch. Expired requests are discarded;
human moves retain main's existing maximum-safe-integer expiry. The existing
256-request queue bound and main-side placement validation remain in force.

Validators stay inline in each preload. No runtime loader dependency or
main-side sender/payload validation changes.

## Error codes

Capability rejections and their fixed renderer messages follow the [coded error contract](errors.md#coded-capability-errors). `workspace:sidebar-command` additionally accepts `prune-worktree` with exactly `kind`, `repository` and `worktree`; main owns its [filesystem checks](worktrees.md#pruning-stale-worktrees).

`setup:restart-update` accepts no arguments from a registered board main frame.
Preload requires transient user activation to invoke it. It enters normal quit
only when a macOS update is downloaded and checking is enabled.
`setup:dismiss-update-notice` accepts one fixed notice kind (`ready` or `installed`)
from the same frame. Preload validates the fixed status enum, nonnegative
running-agent count, optional ready flag and local installed version in
`SetupState.updates`.

## Window move IPC (#950)

Registered board main frames use `windows:list` (no arguments → bounded live
window IDs, pioneer labels and repository names), `windows:tile-repositories`
(up to 256 repository IDs, one per occupied repository tile), `windows:begin-drag`
(terminal/preview kind and ID plus a source gesture UUID → opaque main-issued drop
token), `windows:end-drag` (the caller's gesture UUID or its incoming drop token),
`windows:drop` (drop token and nullable tile/edge placement), and `windows:move`
(kind/ID and existing target window number). Main sends `windows:drag` with only
the drop token or null to destinations, and `windows:drag-ended` with the gesture
UUID to its source. The gesture UUID lets the source cancel before the begin
reply and gives no authority to drop. `windows:prepare-move` carries
a UUID request and nullable placement, answered by `windows:move-ready` with that
request and a boolean from the requesting destination only. `windows:finish-move`
carries the same request and transferred kind/ID or null on refusal. The preload
validates and projects every reply/event. Tokens expire after 15 seconds and are
consumed before asynchronous work; renderer payloads never identify drag authority.

## Visible fact copy controls (#960)

Copy controls send identifiers, never clipboard text. Browser clipboard permission
remains denied. The value and its trailing small copy icon form one accessible
button; hover/focus reveals the faint icon and success replaces it with a check
for one second. Success adds no helper text; refusal uses `Unable to copy`.
No copy command is exposed through agent, remote-host or control transports.
Terminal IDs remain absent from remote process environments, arguments and files;
credentials, pairing codes, environment secrets and tokens have no copy control.

`workspace:sidebar-command` adds the following closed commands. Every copy payload
has exactly its declared fields, with bounded nonempty identifiers. The existing
registered board/main-frame/URL sender checks apply before dispatch.

| Kind | Identifiers | Main-owned resolution |
| --- | --- | --- |
| `copy-worktree-path` | repository, worktree | Existing canonical checkout membership check |
| `copy-default-branch` | repository, worktree | Authorized panel facts' default branch |
| `copy-worktree-branch` | repository, worktree | Current local checkout branch, or the registered remote placement's raw branch (without host decoration) |
| `copy-worktree-head` | repository, worktree | Full HEAD of a currently detached checkout; display stays seven characters |
| `copy-pull-request-number` | repository, worktree | Current tracked PR number |
| `copy-pull-request-url` | repository, worktree | Forge's host-validated current PR URL |
| `copy-remote-url` | repository, worktree | Authorized local panel facts; no fetch |
| `copy-session-id` | session ID | Existing validated agent conversation ID |
| `copy-foom-session-id` | session ID | Known Foom session's ID |
| `copy-parent-id` | session ID | Selected child's parent ID |
| `copy-child-id` | session ID, child ID | Selected parent's current child relationship |
| `copy-handoff-summary` | session ID, positive sequence | Selected session's current handoff, refusing stale sequences |
| `copy-error-text` | closed error sentence ID | Fixed sentence catalog in `shared/application-errors.ts`; arbitrary exception text is never accepted |

Local checkout fact copies authorize identity before resolution and again after
awaited reads. Remote branch copies resolve only a retained registered placement
bound to the selected local repository and a current session row on the same host;
main rechecks its host and approved folder registration, without local Git or SSH.
Missing facts, unknown checkouts/sessions, unrelated children and stale
handoffs refuse. Remote copies accept credential-free HTTP(S), SSH, Git and file
URLs, SCP-style remotes and absolute or explicit relative Git paths. URL queries
and fragments refuse because they may carry tokens. PR URLs retain the forge's
HTTPS/host check and allow normal web paths, including Gerrit's `+` paths.
Copying reads no file bytes, clipboard contents, credentials or provider state.

`setup:copy-host` invokes a void capability with exactly one `HostCopyCommand`:
`copy-host-alias`, `copy-host-ssh-command` and `copy-host-code-folder` name a registered host; the SSH command is main-authored `ssh HOST`;
`copy-checkout-path` names a registered repository and a host (null for Local).
Main resolves registrations and the last validated location observation without
SSH or network work, refuses absent observations and unregistered objects, and
checks that remote checkout paths remain under the registered code folder.
Checkout paths appear in Settings → Repositories → Locations and under Host
facts in Settings → Hosts. The checkout-path copy control is in Locations.

`preview:copy-path` invokes a void capability with one preview ID. The registered
owning board main frame is checked by the window router. Main resolves the full
opened path from that window's preview registry; closed, foreign and bundled
manual IDs refuse. The tile panel retains the relative display path.

The trusted confirmation bridge alone sends `confirmation:copy-path` with the
pending request ID, a displayed removal-path ID and a positive call ID. Main
requires the exact trusted dialog contents/main frame/URL and a presented pending
request, resolves only its worktree and displayed status paths (including rename
sources), and replies with `confirmation:copy-result` containing call ID and
boolean success. Stale requests and unknown paths fail without copying or
answering the confirmation. Preload validates replies and bounds pending calls;
a missing reply fails after three seconds. Pairing, disclosure and other facts
never become copy targets. Copy buttons join the dialog's existing focus trap.

`workspace:sidebar` also projects machine labels, availability, installed agent
IDs/names and checked repository location IDs. `machine-launch` accepts exactly
`kind`, nullable registered `host` and known `run`; `repository-launch` additionally
requires a registered `repository`. Neither accepts a cwd, executable, prompt or
arguments.
Successful human launches return their request-specific terminal ID. Main alone
selects the folder and launch defaults. `workspace:create-worktree` accepts an
optional fourth registered-host selector, retaining the existing local location
parameter; remote creation uses the registered repository origin and approved
folder and confers no orchestration role.

`agents:scan` additionally accepts an optional known provider ID with refresh=true
for an explicit card reload. Main rejects unknown providers, extra arguments and
a selected ID with refresh=false. Other providers retain their cached observations
and never run CLI probes as part of that scoped refresh. Reports optionally carry
the actual discovery checkedAt timestamp; cached reads do not renew it.

### Launch presentation (#1044)

`workspace:sidebar-command` optionally takes a second, bounded operation ID for
`launch`, `machine-launch`, `repository-launch` and `home-shell`. This is a
window-local correlation token, never a terminal creation ID. Main retains at
most 32 pending operations per board and rejects duplicate tokens. Sharing
confirmation precedes `workspace:launch-started`; late sharing discoveries refuse
rather than inherit unacknowledged consent. Successful launches return only their
request-specific terminal ID, validated and projected by preload.

`workspace:cancel-launch` takes that operation ID from the registered requesting
board main frame. It aborts only that board's pending launch. Navigation, renderer
loss and disposal also abort pending launches. Cancellation is checked before
spawn. A main-only signal stops SSH bootstrap until a session-open request may
have been sent; signals are stripped before terminal-host serialization. Once
open may have been sent, completion after cancellation closes the new terminal
through the existing host-bound cleanup path, preserving its checkout. The source also closes a late result if cancellation
races the command reply and workspace snapshot. Startup labels and reserved tile
placement are renderer view state and do not authorize attachment or input.

A declined sharing warning returns no terminal ID and emits no
`workspace:launch-started`; a refusal after that event retains its failure tile.
A failed cleanup of a terminal created after cancellation returns the fixed
`launch-cancel-incomplete` code. Its action error remains visible after the startup
reservation is closed; ordinary pre-spawn aborts remain silent.

## Terminal clipboard writes (#1073)

`terminal:write-clipboard` accepts a terminal ID and raw OSC 52 body from a
registered board main frame at the exact app URL. Main verifies owned ID and
exclusive attachment, bounds and decodes the body independently of the renderer,
and checks the current profile-only `terminalClipboardWrites` preference before
writing text through Electron's main-owned clipboard API. The bridge returns void;
it exposes no reads or query replies. See [terminal policy](terminals.md#osc-52-clipboard-writes-1073).

## Subscribed data views (#1161)

Settings uses `data:subscribe`, `data:snapshot`, `data:ack` and
`data:unsubscribe` with the closed [phase-B view schemas and limits](data.md#phase-b-channel-over-json-1161).
All write commands keep their existing domain validation and trusted confirmations.
`setup:state` takes no arguments. `setup:save` takes a validated patch and, when
selecting a custom interface palette, the SHA-256 digest of the catalog entry
shown to the user. Main checks it against the offered palette and the file bytes
before writing the selection.
The sandboxed preload reuses its inline response validators; no new runtime
imports or sandbox-loader exceptions are introduced.

## Local session forgetting (#1114)

`workspace:sidebar-command` accepts `{kind: "forget", id}` through the existing
registered-board sender and owned-session checks. Main validates dormancy and cached
host unavailability and asks through the trusted dialog. No renderer-supplied
cleanup or force field is accepted as authority. A `workspace:changed` notification
may carry `true` to request a snapshot-only refresh; preload treats every other
value as an ordinary full refresh. This hint grants no capability.
