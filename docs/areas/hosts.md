# Registered SSH hosts (#757)

Settings → Hosts is the only enrollment surface. Registrations are profile-only
`registeredHosts` records, validated on load, with an SSH alias/account selector
and an approved code folder. An incomplete registration may retain `~/...` until
the host expands it; canonical absolute observations are required before checkout use. The agent-editable config excludes them;
`setup:save` cannot write them. Developer spike mappings register nothing and
confer no later fleet authority. Host-aware orchestration (#756) uses the same registration and management service.

A config agent with the private config MCP attachment may call `suggest_host`
(#962) with exactly an SSH `host` (alias or user@host, up to 253 characters)
and optional `codeFolder` (absolute or home-relative, up to 4096 UTF-16 units,
default `~/foom`). Main applies the enrollment field validators and opens a
fresh Settings → Hosts form. An open or opening Settings window returns
`busy` to preserve drafts. The suggestion starts no SSH operation and writes
no registration or enrollment state. The human reviews the fields, clicks
Test for a read-only inspection, then clicks Add host. Editing either field
requires another successful Test. Add uses the ordinary enrollment checks.
Cancelling, leaving Hosts, reloading or closing discards an unsubmitted draft.
Once Add starts, main reports the enrollment outcome even if the human leaves
Hosts before the renderer receives the reply.

Only the same launch can read its last result with `host_suggestion_result`
(no arguments). Replies carry only a code (`none`, `pending`, `busy`, `added`,
`cancelled`, `failed` or `invalid_request`). No host records, SSH output, keys
or configuration cross this boundary.

Each registration may have a profile-only nickname (#1027). Click its title in
Settings → Hosts to edit; expanded editable titles show a pencil, while collapsed
titles expand the row. Renaming remains available during remote checks; Save name or Enter commits, Cancel or Escape discards,
and an empty name restores the default unless another host has claimed it as a
nickname. A refused reset preserves the saved name and profile. Nicknames accept
visible Unicode letters, marks, numbers, punctuation, symbols and emoji, with
single interior ASCII spaces. Names must contain 1–40 graphemes and at most 1,024
UTF-16 code units. Controls, bidi controls, other format and default-ignorable
characters, separators, private-use and unassigned code points are refused.
ZWJ and emoji variation selectors are accepted within recognized emoji sequences.
Main revalidates saved nicknames before displaying them, including in trusted
confirmation text. On profile load, a nickname that fails character or length
validation is dropped and the host uses its default name. If another host has
claimed that name, Foom saves a numbered variant such as `worker (2)`. The
registration, its observations, and other profile settings are preserved.

New names must differ from every other registered host's display name after
Unicode NFKC case folding, both on the original strings and after canonical
decomposition (NFD). These comparisons leave display strings unchanged.
Profile loading and legacy import retain previously valid visible nicknames
that used repeated spaces or that now collide under the updated folding rules.
Legacy registrations without nicknames remain valid, including duplicate short
names. The default is the SSH hostname's first component, without the
account or domain; IPv4 addresses retain all components. The full SSH selector
remains visible and copyable on the card.

`hostDisplayName` projects the label for Settings, machine rows, remote checkout
chips and tile title bars; board launch options also expose registered host labels. Labels never
replace registration keys or enter remote requests, SSH, environment, argv or
agent projections. Rename only updates the local profile and performs no remote
inspection. Check replies preserve a name saved while the check was running.
Add host accepts an optional nickname with the same validation and inline errors;
main validates it again and saves it only together with a successful enrollment. Folder changes and canonical expansion preserve nicknames.

`setup:hosts` accepts one closed action from the registered board main frame:
list, progress, test, add, rename, preflight, draft-preflight, create-folder, change-folder, refresh, remove, locations, clone, trust-origin, trust-host-key, cancel-trust, end, recipe or reload. Main selects enabled agent
executables from its validated manifest catalog. Renderer inputs cannot choose
remote commands, probe arguments, origins or checkout destinations. Replies are
validated in preload and rebuilt from declared fields. Failures retain fixed
states and reasons. SSH, Git and agent probe output remain private.
Artifact absence, version/handshake
mismatch, provider validation, changed agent configuration, invalid replies and
cancellation have distinct reasons; only connection failures report unreachable.
The local `progress` read bypasses the action queues and returns an array of active
preflights, each with its host, inspect/origin/checkout phase, repository paths and
completed typed observations. It runs no SSH or Git commands. Settings reads it only while its
preflight is pending, at most one read at a time, and stops on completion or
unmount. Progress reads publish no workspace changes or background inventory
refreshes. No host polling is added.
Inspection retries once when provider revision or enabled agents change, then
reports configuration changed. Repository mutations are never replayed.
Each refused management request logs one fixed reason and step in main, without hostnames,
paths or remote output.

Full capability checks (#1042) batch their read-only management and profile
inventory requests over one SSH stdio connection. The bounded platform probe
keeps its stream open: a fixed POSIX prelude reports uname and libc, reads one
bounded hub-generated bootstrap command, then passes that same stdin to the
existing verified artifact upload and framed protocol. The verified bootstrap runs once per check. No command or script comes from a checkout.
Incomplete or malformed preludes report invalid-reply and never open a second
SSH connection. SSH client diagnostics
retain their separate private bounded file and host-key classification boundary;
unknown/failed SSH stops before any dependent request.

The [local artifact worker](terminals.md#remote-shell-spike-754) shares completed
verification across checks and launches for the same content. Cancelling a check
closes its stream and stops waiting for verification. Any verification already in
progress may finish for subsequent callers. The cache grants no registration or
SSH trust. Standalone strict checks, mutations, and session reconnects retain their
own streams and authorization boundaries.

Protocol-3 hello advertises `hostCheckConnection: 1`. A compatible older daemon
without this capability reports version-mismatch before management dispatch;
existing sessions remain untouched and the ordinary idle upgrade remains available.
One seven-minute budget covers the entire management batch after negotiation;
individual replies never renew it. Completion, cancellation and failure close the
stream without replaying a request. Four full checks may run concurrently, with
separate deadlines and progress; actions on the same host remain ordered. Profile
writes still serialize and re-read the latest registrations before saving.

Test and add use the existing exact-build artifact selection, SHA-256 bootstrap
and SSH stdio protocol. SSH retains BatchMode, disabled agent/X11 forwarding,
ClearAllForwardings, ConnectTimeout and its environment allowlist. There is no TCP
listener. Bootstrap captures the account's SSH login umask before tightening it
for its private cache work. The daemon retains that mask before applying 077 to
its own files. Every new remote shell or agent PTY, on a machine or in a repository,
starts with the captured mask; login shell startup may then override it. Foom's
cache, sockets, control files and other private artifacts remain 0700/0600.
Reattachment retains the existing PTY and its current mask (#1047). A management request has no terminal ID and creates no PTY. OpenSSH owns host-key trust. Foom relays only the user’s explicit answer to its unknown-host question and never reads or writes known_hosts itself; credential prompts are refused.
Removing a registration lists its dormant/exited saved sessions in a trusted
**Remove host and forget sessions?** confirmation. Approval forgets those rows
and host caches in the same
operation, without sending stop, kill or session-close, including when the last
observation reports live sessions. Open attached tiles keep their connections until
exit or Close and are excluded from saved rows for the rest of that app run.
An active origin trust prompt remains in its owning Settings window after
removal. Hosts shows it under the removed host and keeps Stop available until
exit. Cancelling removal leaves the existing prompt and its controls in place.
While the host is unregistered, its ordinary saved sessions are not restored.
Re-enrolling the same host later allows startup discovery to recover any of this
profile's sessions still live on its daemon as human-owned tiles, without their
prior parent, grant or orchestrator authority. Forgotten exited sessions do not
return. Failed/pending Close recovery rows are retained under the
[session recovery rule](sessions.md#forgotten-hosts-1152).

A dormant or locally exited session on an unavailable host can also be forgotten independently
from its sidebar or tile menu. **Forget…** asks through the trusted dialog,
then durably removes only local session metadata. Availability comes from cached
main-owned host observations (`fleet(false)`), with no refresh, SSH, stop, kill,
session-close or worktree removal. A failed profile write retains the row for retry.
Local-only workspace notifications refresh snapshots without host inventory reads.
If its daemon session remains live, normal later profile discovery can recover it
as human-owned, without prior orchestration authority.

The default code folder is `~/foom`. The remote expands it against its own home,
creates missing components with mode 0700 only for the explicit `create-folder`
action, and checks canonical containment,
symlinks, ownership of the code folder and group/world write permissions. Ancestors
must not be group/world writable, except a root-owned sticky ancestor such as
`/tmp`. Checks repeat before repository mutation. These are filesystem observations,
not atomic traversal or protection from a compromised account/root. Repository and
worktree inspection and readOnly host fact requests never create missing components: a missing approved folder or
ancestor refuses the read. Rechecks before mutation also validate without creation.

The daemon selects its HostPlatform once at startup. Linux reads bounded procfs
files directly for memory and legacy process identity; it needs no `ps`/procps
installation. macOS uses the built-in `/bin/ps` and `/usr/bin/vm_stat`. Bootstrap
remains POSIX `sh`, before the daemon exists. Raw observations stay on the host.

Host facts exposes daemon version, live session count, CPU cores and three load
averages, memory total/available with Refresh facts. Checklist agent states use
Check capabilities or their own row reload. Linux uses
`MemAvailable` from `/proc/meminfo`. macOS available is the sum of free, inactive
and speculative page counts from fixed `/usr/bin/vm_stat`, multiplied by its page
size; wired/compressed pages are excluded. [Apple’s vm_stat snapshot](https://github.com/apple-oss-distributions/system_cmds/blob/main/vm_stat/vm_stat.c#L122-L141) prints free pages with speculative pages removed, so this adds speculative pages once. This measures reclaimable memory and
is not a promise that an allocation will succeed. There are no human busy warnings or idle resource polling timers. Automated
child starts use fresh launch-time pressure admission; see [child pressure](../contracts/control-mutations.md#child-host-pressure-1046).

Ready means installed and probeable, using only the existing `--version` and
`--help` probes over the account's login PATH. Missing executables show Not found;
failed probes show Unable to check. Pi and OpenCode also require their measured per-launch attachment gates to pass;
otherwise they show Unable to check. Config providers show Unable to check and
refuse remote launch with `remote_agent_unsupported` before launch SSH work.
Sign-in probes follow the closed exit-code-only #971 contract below; no credential reads are added. Manifest probe output stays on the host and is reduced to fixed states. Main projects the inventory onto its selected manifest IDs: unexpected host IDs are discarded and omitted entries become Unable to check.

Settings → Repositories shows Local and each registered host. Main reads only
the registered repository's own origin. Only credential-free HTTPS and SSH Git
origins are accepted; local paths, command protocols and URL passwords are refused.
The checkout directory is `repository-` plus 24 hex characters of the origin's
SHA-256, directly beneath the approved folder. Existing destinations must be
owned, non-writable by other users, canonical directories with matching origin
and Git top level. Settings lists existing checkouts as read-only facts. In
Settings → Hosts, **Host facts** shows one line per checkout as **repository · path**.
The lists omit clone controls, absent rows and per-repository clone status.
A checkout must have a valid HEAD commit. Foom refuses initialized repositories
with an unborn HEAD.

First-use repository launch and worktree creation prepare a missing checkout automatically. Main shares concurrent preparation for the same registered host, folder and origin; existing valid checkouts are reused. Clone authorization rechecks the current host, approved folder and repository membership after origin reads and provider preparation, synchronously immediately before remote dispatch. A changed registration refuses without a remote mutation. Preparation runs Git with an argument array on the host, with the host's own login
PATH and Git configuration/access. No local files, credentials, SSH keys or agent
sockets are copied/forwarded. Clone, fetch and ls-remote disable terminal prompts and both Git/SSH askpass.
They run in a detached process group with ignored stdin and no controlling terminal.
Git resolves its own SSH command and variant, including conditional configuration
in the clone target context, `ssh.variant`, `GIT_SSH_VARIANT` and auto-detection.
Foom does not add variant-specific SSH options;
SSH configuration and keys remain owned by Git's transport. Each missing checkout gets one clone attempt using the registered origin exactly as the host's Git resolves it, including host rewrites and conditional configuration. There is no automatic HTTPS or authentication fallback: Foom adds no URL rewrite or credential helper, performs no alternate-URL probe and does not retry the clone. An `origin-auth` failure shows fixed hints for HTTPS through gh, a deploy key or ssh-agent on the host wherever work started; the user configures access and Foom does not act on those hints. Terminal/askpass and
GCM interaction are disabled for every variant. Diagnostics
are bounded and classified on the host, under the C locale, into `origin-auth`,
`origin-host-key`, `origin-unreachable`, `timed-out` or `checkout-invalid`. A refused
public key, including a passphrase-protected key unavailable from the host agent,
is `origin-auth`. Successful clones that fail checkout validation report
`checkout-invalid`; cancellation reports `cancelled` and still removes staging.
Only the closed reason crosses management, main and preload; raw output is never
attached to an exception or reply. Older daemons' `clone-failed` remains accepted.
The host cannot
select a local executable or write location. Git output never reaches the UI.
Clone, fresh-clone validation, fetch and default-branch network queries each have an explicit five-minute
subprocess deadline; discovery and other Git inspection probes retain five seconds. Unknown Git diagnostics, including disk/write failures, report `checkout-invalid`, not an inferred connectivity failure. Each first-use preparation logs only its closed result, without paths or Git output.
The daemon's ten-second deadline covers negotiation and idle clients only.
Each management request, including session inventory and confirmed End, gets a
separate seven-minute budget after negotiation;
SSH bootstrap has its own two-minute hub budget. Agent preparation and final
spawn authorization share a separate two-minute daemon budget.

Disconnect, operation expiry and daemon shutdown cancel the operation's subprocess
group, including descendants. Later Git commands and clone publication check
cancellation first; an already-issued rename/mutation can still finish and must
be reconciled by reading state.
The daemon retains at most four in-flight management/preparation operations even
when their clients disconnect, until their subprocesses and cleanup settle.
Read-only worktree inspections share this bounded reserve without taking the mutation
slot, so PR polling can overlap launch inspections. Explicit `create-folder` requests
share the mutation slot. Inspection and enrollment never create folders. Repository
mutations and confirmed End run one at a time per daemon; overlapping mutations refuse
with the fixed checkout-refused reason, including retries during cancellation.
Cancelled End stops no later session after an already-issued stop settles.
Once cancellation settles, a clone retry inspects an existing published checkout
instead of cloning again. Worktree creation remains charged/indeterminate if its
reply is lost, and an existing branch refuses a duplicate creation as before.
Repositories → Locations offers **Refresh locations** for reconciliation, including a clone published before its reply was lost. Refresh reads state and never retries a mutation.
Clones are prepared in a private temporary sibling inside the approved folder,
validated, then published
by rename. Failure removes the temporary directory and leaves the destination
available for retry; an existing destination is never used as clone staging.

## Persistent remote sessions (#757 PR 2)

A private random owning-profile tag is saved beside the profile settings, outside
the settings/config schema and renderer projection. Every new remote session carries
it in daemon metadata only; it never reaches a PTY, agent environment, argv or files.
On startup the hub asks every registered host for this profile's live sessions.
Saved live rows reattach their existing terminal IDs, with complete screen replay;
reattachment never spawns a replacement. Already exited rows remain sidebar-only
under #732. With session restore disabled, rows remain dormant.

This profile's sessions absent from saved records become human-owned tiles. The
`inventoryPermissions: 1` hello capability allows the daemon to return permission
levels in inventory and agent-ready responses, and reviewer metadata in inventory.
The daemon advertises the same capability to accept those fields on new launches.
A compatible older daemon supports Agent default launches, including reviewers,
using its existing launch fields. New launches requesting a managed level require
the capability.

Recovered tiles show the applied level and retain the Full access bypass warning.
Recovery skips an inventory row that reports both reviewer mode and Full access,
while keeping other sessions eligible for recovery.
A live agent in a remote main clone keeps its agent identity, Main checkout
label and remote clone path even when the level is unspecified. A live linked
checkout without a hub mapping keeps the agent and remote checkout identity too.
Those rows support reattaching and closing the original session. Start a fresh
launch from a registered repository selection. Inventory
cannot restore a parent, grant or orchestrator role. Other-profile and
untagged sessions remain untouched. Settings → Hosts reports their live count and
**End…** opens a trusted confirmation. Main retains the confirmed IDs and random
session incarnation tags; the daemon refuses a changed incarnation or a session
owned by this profile. Before each awaited stop it checks the confirmed session
object again; replacements arriving while an earlier stop settles are skipped and
reported in the returned inventory for a new confirmation. Sessions arriving during
confirmation are not ended. Legacy End likewise retains its confirmed daemon
incarnation and never clears a replacement observed while its stop settles.
Removing a host clears its cached permission overrides and prunes its saved rows under the
[forgotten-host rule](sessions.md#forgotten-hosts-1152), retaining cleanup recovery
and live connections. After re-enrollment and restart, this profile's daemon-live
sessions missing from saved records are recovered as human-owned tiles with no
prior authority; forgotten exited sessions are not rediscovered. A daemon-live
invocation saved as exited is likewise recovered for the human, without inheriting
its stale parent grant.
Profile tags classify ownership; they are not credentials or isolation from other
processes running as the account.

Live sessions never expire automatically. Only bounded exit tombstones expire
(after 24 hours from exit disposal, without renewal on reads); no live-detach timer
or inventory polling loop runs. The daemon has no log files and is launched with
stdio ignored. SSH stderr is drained and never logged. Explicit Settings checks may retain
its bounded in-memory display described under [embedded terminals](#embedded-host-terminals-1062).

The protocol-2 negotiation advertises compatibility independently of build identity.
A newer hub can use a compatible old daemon while it has sessions, without killing
or replacing it. An idle daemon with no sessions, outstanding operations (including
cancelled work still settling), or other connected clients closes its listener under a synchronous shutdown gate; the new hub retries
bootstrap and starts its own verified build. Upgrade retries are bounded. Protocol-2 sessions use `host-v2.sock`, leaving a pre-feature daemon's `host.sock`
and PTYs untouched. On-demand legacy inspection tries at most 32 owner-checked
cached build identities against the old management API; it creates no PTY and
runs no cached executable. Legacy sessions appear as one untagged count. End
explicitly confirms all sessions in that legacy daemon, including sessions started
during confirmation. It matches a single process's exact cached executable,
`--daemon` argv, PID and start time (Linux procfs start ticks and owner uid, or macOS fixed
`/bin/ps` output), rechecks before
SIGTERM, and never unlinks the old socket. Process observation and signaling are
separate OS operations, with the same-user PID-reuse race; this is not isolation
from another process running as the account. Unverifiable or unsupported legacy
peers fail closed. Legacy binaries retain their original lifecycle until ended;
Foom cannot remove a timer inside an already running old binary. New daemons have
no live-session reaper. No legacy process is signaled as part of an upgrade.

## Host-aware orchestration (#756)

Only profile registrations authorize fleet operations. The management protocol adds
closed create/inspect/remove-worktree operations; no terminal ID, executable,
arbitrary destination or credential enters these requests. Main derives the remote
checkout from the registered repository's own origin and approved code folder.
Absent checkouts are cloned automatically before worktree dispatch or repository launch (#1074). Clone failures preserve `origin-auth`, `origin-host-key`, `origin-unreachable`, `timed-out` or `checkout-invalid` in operation results and human action dialogs. A pre-creation clone failure consumes no unused-worktree budget. New branch worktrees live directly
inside the code folder and start from the freshly fetched origin default branch,
without tracking that default. Open same-repository PR adoption fetches and tracks
its validated origin branch. Existing branches refuse rather than overwrite work.

Registration, origin and repository preflight refusals fail without charging the
orchestrator's unused-worktree budget. Once creation may have been dispatched,
an unsuccessful or invalid result remains indeterminate and charged: partial
creation or a failed final identity check may have left a checkout behind. A
refusal during post-creation authority/capacity revalidation or registration
bookkeeping also remains indeterminate and charged, even after a successful
creation reply.

The shared inventory has a 60-second on-demand freshness budget, also invalidated
by provider or enablement changes. Concurrent reads share one probe. Missing
or stale observations are probed over management. Background fleet and
worktree inventory failures that require SSH trigger shared host backoff
(#1612). A checkout refusal from list-worktrees on a healthy connection
uses its own retry delay and leaves host availability unchanged (#1616).
Sidebar repository checks share that backoff for connection failures
(including bootstrap and version mismatches) and missing or unusable code
folders. On a healthy connection, origin, clone and checkout errors and
repository timeouts stay on the affected row. The 60-second sidebar location
cache bounds retries for that row while other repositories and host inventory
remain available.

Host-wide retries run on demand after a randomized delay between half and all
of a ten-second ceiling. Each consecutive failure doubles the ceiling up to
five minutes. Successful inspection or folder creation resets the delay.
Change folder and Refresh facts still permit immediate full inspection without
granting agent readiness. Successful repository and worktree reads leave the
host retry ceiling intact.
Removing the registration or changing providers or enabled agents also resets
it. Provider validation failures, configuration changes, cancellation and
failed local Git origin lookups do not start a cooldown. Explicit checks,
launch retries and forced reconciliation
retain their immediate checks and SSH trust requirements. Missing/uncheckable agents
are never inferred from the hub. A current non-ready observation refuses launch
with `remote_agent_unavailable` before launch inspection/preparation or SSH launch
work. A failed inventory connection reports `remote_host_unreachable`. The #971 sign-in observation is separate from discovery readiness; Settings → Hosts owns that presentation.

Orchestrator session reads expose a bounded host list with fixed agent states and
CPU/memory observations, including Local. Paths, raw probe output and credentials
are omitted. Linux available memory uses MemAvailable; macOS uses the same
free + inactive + speculative page definition locally and remotely. Heavy commands
can queue separately through [the validation wrapper](#heavy-validation-slots-1320).

Remote management Git reads disable replacement refs and legacy grafts, including
checkout validation and identity rechecks. Detached worktree removal requires HEAD
to be reachable from a retained branch, remote-tracking ref or tag using stored
commit history with commit-graph reads disabled, matching the local removal guard.

Remote child PR/check tracking uses the same management identity checks, with
validated branch, HEAD and origin evidence. Observations retain the registered
host and approved folder, canonical paths, creation identity and original local
origin. The hub's existing forge CLI performs read-only queries with its own login;
no forge credential enters SSH. See [remote tracking](../contracts/forge-tracking.md#registered-remote-checkouts-940).

Host aliases and code folders have copy controls in Hosts; checkout paths have
them in Repositories. Copies resolve only
registered objects and cached validated checkout observations in main; they
never initiate SSH. Removed hosts discard cached locations. See the
[copy IPC contract](ipc.md#visible-fact-copy-controls-960).

## Remote review evidence (#942)

Registered-host review loops use the read-only `snapshot-worktree` management
operation and the existing bounded operation reserve. It returns only a validated
HEAD and SHA-256 digest after canonical membership, creation identity, origin,
approved-folder and owning-profile provenance checks. No terminal ID, file bytes
or credential enters management requests or snapshot responses. The host revalidates
pinned evidence before each reviewer/author PTY start. The hub retains loop policy, limits and grants; see
[review loops](orchestration.md#optional-child-buildreview-loop-690).
Snapshot Git index/path inventories have a separate 16 MiB stdout budget, matching
local Git, in addition to the 10,000-file / 32 MiB content bounds. Other probe
stdout and every stderr stream retain their 256 KiB limits.
Compatible older daemons that cannot supply this evidence refuse remote review;
ordinary sessions and reattachment remain usable.
Inspection, snapshots and confirmed removal validate the canonical clone and worktree in
one management request. The hub derives the clone path from the registered origin;
it does not open a separate repository-preflight SSH connection for these operations.
The daemon still checks clone origin, HEAD, membership, provenance and identity.
Worktree status reads for inspection and removal disable Git's FSMonitor and
untracked cache and include all untracked files. Removal compares the full
confirmed status and identity again before deletion.
Creation retains its repository preflight and indeterminate-result handling.


## Worktrees without sessions (#941)

Remote creation records durable profile provenance beside the checkout, inside
its serialized daemon mutation, before Git can add the checkout. The private
record binds the profile, origin, repository and checkout directory identities.
It contains no terminal ID, parent, grant, operation or credential. The tag is
profile metadata, not isolation from another process running as the account.

On-demand inventory reads never create folders or replay mutations. Pending reads
are shared, observations have a 60-second freshness budget, and create/remove
results invalidate them. Explicit Settings checks/Refresh and lost create replies force a
fresh read. No inventory timer runs. These reads return
only this profile's worktrees after checking the approved folder, original
directory identities, canonical clone/origin and live Git membership. These
worktrees appear in the sidebar even without a session and after the last session
closes. Restart or re-registering the same host/folder rediscovers them. Replaced,
redirected, foreign-repository and unavailable checkouts do not become launch or
removal targets. Human launches recheck identity; deletion requires review and
fresh ownership, identity, changes and active-session checks under the ordinary
remote removal reservation. No automatic cleanup applies to recovered worktrees.

Other-profile and untagged worktrees are counted only in Settings → Hosts as
**other worktrees**. They are never listed, adopted, modified or deleted. There is
no untagged migration. This applies the profile ownership decision from #757 to
worktrees as well as sessions.

After an unsuccessful create reply, main reconciles using tagged inventory;
a matching branch/provenance can be recovered for the human as an unused checkout.
The original operation remains indeterminate and charged. Recovery grants no
orchestrator ownership, refunds no budget and resumes no work. Existing branches
still refuse duplicate creation, including another idempotency key. If Git did
not finish a valid checkout, provenance alone creates no launch target.

## Host requirements and recipes (#971)

| Requirement | Debian / Ubuntu | RHEL / Rocky / Alma / Fedora / Amazon | Arch | macOS |
| --- | --- | --- | --- | --- |
| Daemon | linux-x64 or linux-arm64; glibc ≥ 2.28 | Same; RHEL 7 is too old | Same | darwin-x64 or darwin-arm64 |
| Bootstrap tools | POSIX sh, coreutils, gzip, SHA-256 | Same; no procps needed | Same | Built-in sh, core tools, gzip, shasum; ps and vm_stat |
| Package manager | /usr/bin/apt-get | /usr/bin/dnf | /usr/bin/pacman | Homebrew through the login PATH only |
| git | Required for repository operations | Required | Required | Required; Command Line Tools presence is checked without an install dialog |
| gh | Optional; needed for children to open PRs | Same | Same | Same |
| Agents | Install the enabled CLIs on this host | Same | Same | Same |
| Git origin access | Host's own credentials and host-key trust | Same | Same | Same; a locked login Keychain can prevent SSH sign-in reuse |

Alpine/musl and glibc below 2.28 are unsupported. Distro, libc and package-manager
observations are closed values. Linux parses bounded `/etc/os-release` as data
(ID first, then ID_LIKE), never sources it. macOS reports only booleans for Command
Line Tools (missing CLT suppresses the system git shim probe and git installation actions), disabled idle sleep and code folders under Documents, Desktop or
Downloads. Failed sleep observations conservatively warn. Raw OS/status-probe output
stays on the host; explicitly requested bounded agent version/path display facts
follow the Settings agent-scopes contract below. Burstable cloud instances can show low load while CPU credits
or other quotas throttle them; the resource numbers are not a readiness guarantee.

`gh auth status` and optional bundled manifest `hostSetup.status` probes use ignored
stdin, bounded time/output and process-group cleanup. Output is discarded; exit 0
means signed-in, 1 signed-out, all other outcomes unknown. Foom never reads token
files or Keychain entries. A status is an observation, not a guarantee of later
access; Check capabilities or sign-in row reload repeats the non-interactive call, including after signing in on a
Mac whose login Keychain may be locked over SSH.

Settings → Hosts uses the Add → Check → Fix checklist described below.
Main selects checked-in recipes from the observed closed distro and the enabled
bundled catalog. Install opens the human-owned terminal inside its host card in
Settings and the preflight rail. gh uses the device panel below. Agent sign-in
opens under the relevant Settings row. Main reserves each host and tool from the
start of an install request through terminal exit or removal and the scoped
refresh. Concurrent requests for that host and tool are refused immediately.
When a fresh preliminary inspection already reports the requested tool ready,
a standalone Install saves the observed tool row and succeeds without launching
a terminal. A readiness-only inspection preserves saved advisory fields,
including Codex approval settings. The remote executable verifies a main-supplied
SHA-256 digest of the fixed argv sequence before running it, without shell
source or typing into an existing tile. Multi-step package repository preparation
stops on the first failure. Every Debian package-manager install starts with fixed
`/usr/bin/sudo /usr/bin/apt-get update`, including manifest-provided package
installs. gh refreshes again after enabling its repository. Arch recipes retain
`pacman -S --noconfirm PACKAGE` and do not refresh package databases. `-Sy` alone
would create an unsupported partial upgrade
([Arch guidance](https://wiki.archlinux.org/title/System_maintenance#Partial_upgrades_are_unsupported)),
so a new image with missing or stale databases may fail until the user updates it.
DNF install already synchronizes missing or expired metadata
([DNF metadata synchronization](https://dnf.readthedocs.io/en/stable/command_ref.html#metadata-synchronization)),
so it needs no separate refresh step. Prompts and sudo remain in the terminal. Recipe processes
receive no terminal ID, orchestration authority or hub credentials. Recipe sessions
reserve the daemon mutation slot until exit or completed session removal;
disconnect does not release it. Removal releases the reservation even when stop
times out or native disposal fails and no exit callback reaches the daemon.

### Attempt install (#1036)

Settings → Hosts lists missing enabled agents beneath the readiness count.
**Attempt install** appears only when the observed platform has a recipe. The
same action is available in Agents → Machines, including This computer. One
click selects one agent and opens the existing human-owned Settings terminal.
The package manager wins when available. Otherwise the bundled manifest supplies
a fixed interpreter argv for the observed platform and a vendor documentation URL.
The runner prints the HTTPS source and echoes the actual invocation, including
any fixed environment assignments and the private staged path, before executing
it. The display text is never evaluated as shell source. No command, argument or
URL comes from a checkout, renderer or host response.

For Homebrew the terminal shows the resolved executable and cask arguments.
The desktop requires `agentInstallEcho: 1` in the daemon hello before opening
an agent install. An older compatible daemon runs its own helper, so matching
recipe digests alone cannot guarantee echo. Settings asks the user to update
the host if that capability is missing.

Agents → Machines tracks completion by terminal session even when an agent is
disabled and its sign-in card disappears. After an install exits, the row stays
busy until the machine observation reaches the host revision acknowledged by
the refresh.

Prompts stay in that terminal. There is no background install, automatic retry,
chaining to another installer, prerequisite setup or language-runtime management.
On exit, discovery rechecks the agent. Finding it passes even after a nonzero
exit. Otherwise the row says **Install failed** even after exit zero. The terminal
retains its output until dismissed or replaced. The exit code describes the
process only. Unavailable recipes retain `recipe-unavailable` and no button.

This click trusts whatever the vendor's HTTPS endpoint serves, just as typing
the command would. Foom shows the command and does not verify the script content.

### Vendor agent installers (#1071)

An explicit install click in Settings or first-run local cards can run
one of the six bundled manifests' `hostSetup.script` installers on Linux/macOS,
including registered hosts. A working package-manager recipe takes priority
(Codex's macOS Homebrew cask); otherwise the bundled vendor script is used.
Git and gh retain their package-manager recipes. Unknown remote distros and
unsupported libc still refuse recipes; a missing package manager alone does not
prevent a vendor script. Native Windows script recipes are unavailable.

The Settings recipe launcher supplies an internal `FOOM_SETTINGS_INSTALL=1`
marker as an accidental-invocation guard only. It is not authorization: any
same-user process can set it, and it is removed from the vendor environment.
Foom enforces its click requirement through the trusted Settings renderer action
and main-owned recipe launch. No agent, child, control API or remote management
operation exposes an install capability. This does not prevent a same-user
process from independently downloading or executing vendor code.
The recipe process prints the fixed HTTPS address, downloads at most 2 MiB with
a 60-second deadline into a private temporary directory (0700) and file (0600),
then invokes `/bin/sh` or `/bin/bash` with that file and manifest arguments.
A fixed `/bin/sh` supervisor starts an independent watcher in its own POSIX
session/process group before running the interpreter. Terminal stdin/stdout/stderr
are inherited; ordinary terminal input is covered by the PTY fixture. The new
session has no controlling `/dev/tty`; vendor dependence on that device remains
part of live qualification.
Foom's downloader follows at most five redirects, checking HTTPS and refusing
URL credentials at every hop. It needs no curl or system Node. The script itself
may require curl/wget or other tools for later downloads. Failure stops the
recipe; a package-manager failure does not fall back silently.

Foom does not support installers leaving background processes running. The
watcher blocks on a helper-owned lifetime pipe (fd4) while the interpreter runs.
On success, failure, interruption or unexpected supervisor exit, the helper closes
that pipe. Helper death also closes it in the kernel. EOF makes the watcher issue
`kill -KILL 0` from inside the installer's group: the watcher itself anchors the
target, even when the supervisor has died. The helper never signals a numeric
PGID that might have been reused. The supervisor and interpreter close fd4; no
vendor descendant can inherit it and postpone EOF. The watcher ignores catchable
HUP/INT/TERM/QUIT, and its identity is not passed to the interpreter. This is
lifecycle cleanup, not containment of malicious same-user vendor code, which can
already enumerate and kill arbitrary same-user processes or create other sessions.

After reporting normal completion, the supervisor also issues `kill -KILL 0`
itself. This independent fallback prevents a lost watcher from allowing workers
to survive a completed install. The helper also signals its own still-live ChildProcess handle with TERM on
cleanup. The supervisor runs the interpreter as a background job with explicit
terminal stdin, then waits with job control disabled; TERM interrupts that wait
and its trap kills its own group. This independent Stop path works when the
watcher is lost while an installer hangs. An exited child is never signalled.
All group cleanup signals originate from live members of their own group, never
from a remembered numeric PGID.

The supervisor receives interpreter, private script path and manifest arguments
as positional argv, never generated shell source. It reports the interpreter's
exit status over fd3; the interpreter cannot inherit that pipe. The watcher holds
fd3 open without writing it, so the helper waits for watcher termination before
removing private files. An unexpected supervisor `exit` releases fd4 immediately,
rather than waiting for `close` (which may be waiting on that watcher). Normal
interpreter status is preserved; handled HUP/INT/TERM/QUIT returns 128 plus the
original signal number after closing the lifetime pipe and cleaning up.

The private file and directory are removed after success, download/spawn/script
failure, handled interruption and supervisor-only SIGKILL. If the helper itself
receives uncatchable SIGKILL, the watcher still terminates the installer group,
but the helper cannot run its file cleanup: the private temporary directory may
remain. Machine failure or simultaneous loss of multiple cleanup components likewise
cannot guarantee cleanup. Fixtures cover both local and host paths, including
supervisor/helper SIGKILL while the interpreter waits for `/bin/sleep`.

The existing SHA-256 recipe-step digest binds the address, interpreter and
arguments and declared installer environment on hosts. The vendor's unversioned
script content is **not** bound;
this is the security tradeoff explicitly accepted in #1071. The HTTPS rule applies
to Foom's download, not to arbitrary subsequent network operations performed by
vendor code. Recipes still receive no terminal ID, orchestration authority or
hub credentials. No probe, check, manifest load, agent or orchestrator capability
starts installation. Config manifests cannot declare script installers.

Local installs use the bundled console helper's internal Settings mode with a
complete installer environment and login PATH, no control grant and no shell
integration. The complete replacement environment carries HOME from the selected
account home, USER/LOGNAME from the OS account, SHELL (inherited or the account
login shell), PATH from the existing bounded login-shell query, TMPDIR and LANG.
Standard locale, XDG directory, ZDOTDIR, terminal and certificate-path variables
are preserved when present; unset XDG directories retain their standard HOME-based
defaults. Missing shell/temp/locale values have POSIX defaults. Arbitrary inherited
variables, agent API tokens, SSH credentials and FOOM_* are omitted. Foom-added
Environment layers, including stored secrets, are omitted. The local helper
normalizes the environment again before either vendor scripts or Homebrew.
Registered-host installs apply the same normalization to hostLoginEnvironment,
with the host account home, before vendor scripts or package-manager execution.
Bundled script `environment` pairs are applied after this normalization on both
paths (#1166). The parser refuses `FOOM_*`, `XDG_*` and the normalized account,
PATH, shell, temp and language names case-insensitively; fixed literal values
cannot reintroduce those names. Installer declarations also reuse the launch
manifest's reserved-name policy: loader/interpreter injection, shell startup and
parsing controls, proxies and credential-shaped names are refused, even for
bundled manifests. The shared policy includes `SHELLOPTS`, `BASHOPTS`, `CDPATH`,
`FPATH`, `ZDOTDIR`, `BASH_*` and names containing `CREDENTIAL`, in addition to the
existing launch restrictions. A BASH_ENV fixture verifies executable startup code
is rejected before installer download or spawn. Package managers keep the normalized environment.
Codex declares `CODEX_NON_INTERACTIVE=1`, which skips prompts by declining both
starting Codex and uninstalling another managed Codex installation.
Sign-in and lifecycle-plugin operations retain their existing environment policy.
They share the existing embedded terminal and Stop/Keep open lifetime rules.
Completion rechecks only the selected agent. Remote completion retains its scoped
tool/sign-in refresh. Settings chrome shows Done or Failed with the exit code.

Vendor documentation and fixed script source checked 2026-11-10:

| Agent | Fixed script | Vendor documentation |
| --- | --- | --- |
| Claude Code | `https://claude.ai/install.sh` | [Setup](https://code.claude.com/docs/en/setup) |
| Codex | `https://chatgpt.com/codex/install.sh` | [CLI](https://learn.chatgpt.com/docs/cli) |
| Copilot | `https://gh.io/copilot-install` | [Installation](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) |
| OpenCode | `https://opencode.ai/v2/install` | [Current v2 installation](https://opencode.ai/docs/) |
| Pi | `https://pi.dev/install.sh` | [Quickstart](https://pi.dev/docs/latest/quickstart) |
| Antigravity | `https://antigravity.google/cli/install.sh` | [Getting started](https://antigravity.google/docs/cli-getting-started) |

Only Codex documents a non-interactive/no-launch switch in these scripts.
Claude Code, Antigravity, Copilot, OpenCode and Pi declare no such switch;
Foom adds none. Pi still offers installation choices, PATH changes and a launch
prompt; Copilot can prompt to update PATH. This change cannot suppress those
vendor prompts without a documented vendor option. OpenCode's `--no-modify-path`
controls shell-file edits, not prompts or launch, so it is not selected here.
Scripts were downloaded for source inspection only and never executed.

The issue's original OpenCode address installs v1; the v2 address matches Foom's
v2 adapter. Vendor scripts may modify shell startup files and install/update
agent-owned files; Foom's ban on direct global agent-config writes still applies
to Foom's own writes. Script output and prompts remain untrusted terminal content.
Live qualification on disposable human-owned hosts remains required per script:
record shell-file changes, discovery in a fresh login shell, sudo/prompts and
Node requirements. Documentation/source inspection and fixture tests do not prove
those real-host outcomes. No real installer or agent CLI runs in automated tests.

Codex retains its non-interactive status probe and device-code sign-in. Other
bundled agents keep unknown sign-in state until they declare a measured probe.

Protocol-3 hello advertises `hostFacts: 1`. A compatible older build without this
capability returns `facts-unavailable` for read-only facts, with a fixed needs-update
message. No management request is sent to its older, mutating inspect operation.
Existing PTYs still reattach; when the daemon becomes idle the normal upgrade
provides facts and recipes. Same-build peers are known to implement the capability.


## Partial onboarding preflight (#1005)

`draft-preflight` accepts an explicit Add host SSH selector and proposed folder before
enrollment, without granting registration. The disposable host-qualification hub
uses this action for its pre-enrollment checks too; only its later `add` enrolls the
host. Origin checks before `add` use the same draft action.
`preflight` is a registered-machine reload: main requires the current host and matching folder when the queued action
dispatches, before any remote inspection. A removed host refuses with `not_found`;
it never falls back to draft inspection.
It returns independent SSH, platform and bundled-artifact checks, the existing
requirements/tools/agents/sign-in facts, a folder check, and origin-access and
checkout observations for every registered repository. A row that cannot run is
`not-checked`; it never becomes a fabricated pass. Missing artifacts do not prevent
bounded SSH/OS/CPU/libc discovery. Hosts reads the sealed build capability locally
on opening and states once, neutrally, “This build has no remote host support”
when the catalog is omitted (#1131). Explicit checks may still run bounded SSH
and platform discovery, preserving host-key trust; they dispatch no daemon or
repository checks without its artifact. Remote daemon says “Unavailable in this
build” neutrally, and this limitation alone never marks a host Needs you.
Only sealed local catalog omission or artifact verification selects
`artifact-unavailable`. Transport exits, unreachable connections, protocol/version
mismatches and invalid replies retain their own fixed reasons. Checklist rows show
one fixed readable reason, without appending the internal reason code. Full checks and
row reloads preserve the same classification across reopening Settings.
A transport failure from any row invalidates the connection and hides dependent
observations, including when bootstrap had already verified the artifact. A
successful SSH, platform or Remote daemon reload clears the superseded failure;
when recovering from failure it restores only the observed connection stages.
Folder, tools, agents and repositories remain Not checked until explicitly read,
and the host summary remains neutral. This partial recovery neither advances Last
checked nor authorizes a launch from an old full-inventory timestamp. Retain the
last successful full-check history for agent display and host-key trust decisions.
A row-local folder, origin or checkout failure does not invalidate the connection.
A failed daemon inspection stops dependent repository checks; unrun origin checks
show neutral Not checked, including old saved observations with repeated daemon
failures. A refused folder does not suppress facts or origin
checks. Tool and agent discovery and recipes reuse #971/#988 capabilities.

`inspect` with `readOnly: true, partial: true` returns the expanded proposed path
and a fixed folder check (`folder-missing`, `folder-refused`, or `unsafe-folder`),
even when it cannot approve the directory. It grants no checkout authority. Origin
checks run `ls-remote -- ORIGIN HEAD` with the host's own login environment and the
existing no-prompt network Git helper. A valid canonical checkout supplies Git's
working directory so repository-local and conditional credential/SSH configuration
is preserved. Otherwise the approved folder, or the account home when that folder
is unavailable, supplies the context. Folder/checkout failures do not suppress the check.
Only fixed results cross the wire. Failed origin access does not hide checkout state.

Add can enroll an incomplete host, retaining its failed observation and proposed
folder. Invalid replies, cancellation and changed/invalid provider configuration
still refuse enrollment. A later successful refresh expands a pending home-relative
folder. `change-folder` explicitly selects a replacement without creating it;
`create-folder` alone creates the registered folder. Both invalidate checkout caches.
Missing folders expose Create and the Add host button permits incomplete enrollment.

Hello advertises `hostPreflight: 1`. Partial inspection, origin checks and explicit
folder creation are refused with `facts-unavailable` before dispatch to a compatible
older daemon without this capability. Existing host-facts, PTYs, sessions and idle
upgrade behavior remain compatible. Main validates every new request/reply and the
sandboxed preload validates and rebuilds all nested onboarding observations.


## Remote host onboarding UI (#963)

Add host takes the SSH selector and code folder in one form, enrolls the host,
and runs the full preflight. Ordinary opening of Hosts reads saved state only, without SSH,
including session and worktree inventory. Recipes refresh only their affected
rows as described under [refresh scope](#checklist-refresh-scope-1061). Each host's Check capabilities runs the
full preflight, repositories and session/worktree inventory, saving a Last checked
timestamp and the closed observations in its profile registration. If saving
the checklist fails, main publishes the completed checks and the save failure to
every open Hosts view. The command reply and subscribed view derive recipe
availability from the displayed checklist, including unsaved requirements.
A completed SSH check supersedes older SSH row errors
even if saving the checklist fails. Never-checked hosts say Not checked.
Saved observations contain no secrets, terminal output, session identities or
worktree authority; removal deletes them. They remain
visible across restarts even when stale and never populate authorization caches.
Saved requirements also restore Install and Sign in availability for display; missing or
invalid requirements offer no recipes. Clicking an action selects its recipe from a
fresh inspection, never from saved observations. Host facts offers a separate
session/worktree inventory refresh.

Each host is a compact name, OS, status and chevron row, opening by default only
when it needs attention. Expanding exposes all controls and observations. Git access has one row per
forge hostname used by a registered repository’s origin and shows only SSH or
HTTPS as used. Hosts reads the origin metadata locally for display. Existing origin
and checkout probes keep their scope. A check applies only when its saved host,
protocol and port match the repository’s current origin. An omitted SSH port
uses the host’s SSH configuration and has a distinct identity. Legacy results without
an endpoint and results for changed endpoints appear as Not checked. A protocol
shows a checked failure if one was observed, otherwise one successful check is
enough to show a pass.
Checked-out repositories appear with their paths under Host facts. Checking one
host leaves other hosts' controls available. Add host is enabled during loading and checks and is
disabled only while an add is running. An added host and its own check cannot be
replaced by an older check reply. The grouped checklist keeps
Host, Tools, Agents, Git access and macOS Power observations independent.
Unrun checks say Not checked, failed checks retain their fixed reason, and
unknown sign-in probes say Sign-in unknown. The UI never infers Remote Login or
Keychain state from a connection/authentication failure. Platform details are
limited to the existing closed observations; no OS version or CPU is invented.

Create explicitly creates the approved folder. Change folder edits its approved
path and rechecks without creating it. Install uses the existing main-selected
recipe in the host card. Agent sign-in uses the same Settings-owned terminal.
No background install, recipe replay or terminal typing is added.
Missing recipes show no Install button. Failed Git access rows use a square and
protocol-specific failure text. Fix is reserved for the setup dialog (#1263).
Explicit Trust host key… remains available for a failed SSH host-key check.
Host facts retains checkout paths, foreign session End and foreign worktree counts.

Repositories → Locations groups existing checkouts beneath Local and each registered host,
with checkout path copy controls and no clone controls or clone status. Local selection
controls remain available under Choose repositories, opening for an empty list or
an active scan/selection. Its recent-days control stays available even when the
Recent group is empty or filtered out. The existing
projection supplies checkout paths rather than origin display strings and does
not report dirty or clone state; entries show the repository name and checkout path. The existing closed clone management request is reused by first-use preparation. Unreachable replies reconcile through read-only location/preflight checks.

## Human machine sessions (#1024)

The sidebar projects registration order, bounded agent facts and checked repository
locations. Location reads share a one-minute on-demand cache, invalidated by
explicit checks, host or repository registration changes and clone mutations; there is no timer.
Repository names and registration order do not affect the location cache key. Agent availability never comes from the
hub's installation when launching remotely. Host display labels are presentation
only and do not replace registration keys.

Human machine launches reuse profile-owned SSH terminal transport. A closed
`machine` open request names the approved code folder and optionally a bundled
agent ID with validated user defaults. Without a repository or checkout, shells
and agents start in the remote account's validated home directory; the approved
code folder still authorizes repository operations. The host rechecks the folder, resolves the
agent with its own login PATH, and starts an argument-array PTY. It adds no bypass
arguments, hook files or orchestration grant. A repository launch
additionally names the origin-derived clone directory, validated through the
existing read-only repository operation; worktree launches reuse profile provenance
and checkout identity checks. Hub environment values and credentials stay local.
Background inventory replies cannot replace a newer explicit host observation or
renew its freshness timestamp. Shared in-flight readers receive the current
observation, including missing-agent and unavailable results.
Completed Settings host checks invalidate the board inventory immediately,
including unreachable results. Machine sessions persist as human-owned session metadata; remote recovery only
reattaches the existing PTY. Local agent rows without a conversation ID remain
exited after restart, following ordinary session restoration eligibility.

Hello advertises `humanMachines: 1` for ordinary machine launches and
`machineHome` with the validated absolute home path for home-directory semantics.
Main uses that path for tile, sidebar and session facts; the daemon independently
selects its home as cwd and records it in session inventory. New home launches
require `machineHome`, including on same-build peers; older active daemons with
only `humanMachines: 1` refuse them. Repository/worktree launches retain their
existing capability and containment checks.
New machine launches refuse a compatible older
active daemon lacking this capability before sending open; they never fall back
to a code-folder shell. Existing PTYs still reattach. Machine launches use
the existing host-preparation budget, in addition to bootstrap.

Image paste (#1307) is available for supported bundled agents started in the
remote home through the Machines menu. The daemon records eligibility after it
resolves the bundled agent using its own login PATH. Protocol 3 adds one optional
`imageOwner` nonce on the live `open-result` for these sessions. Reconnect and
profile reattach rotate the nonce without restarting the agent or deleting its
images. Image paste during an SSH outage reports “Unable to paste clipboard
contents.” Interrupted uploads aren't replayed. Shells, unsupported agents, config
providers, and direct human repository or worktree launches receive no grant.
Compatible older daemons that support the machine launch can still launch and
reattach the PTY with text paste. Without the nonce, image paste reports
“Image paste is not supported for this session.” Images use the existing upload,
quota, and cleanup rules in [Terminals](terminals.md#image-paste-937).

## Host card readiness and repository fixes (#1026)

A host is Ready when SSH, platform, daemon, code folder and Git pass and at least
one enabled agent is installed and probeable. Optional missing agents, gh sign-in, absent checkouts and nonblocking macOS
folder/power warnings are neutral. Install and Sign in remain available. Repository access failures keep
their fixed failure rows without making an otherwise usable host unavailable.
Checkout creation belongs to first-use launch/worktree preparation (#1074), not Settings. The summary says Ready. Existing checkouts are a read-only list in Host facts.

An origin-host-key failure offers **Trust host key…**. Main re-reads the registered
repository's validated SSH origin and verifies that it matches the selected
endpoint before opening a human-owned terminal in the Git access section in
Settings (#1260, #1261). Multiple untrusted SSH ports on a forge each have a
Trust action labeled with the explicit port or SSH config. The fixed command is ssh -T with StrictHostKeyChecking=ask, forwarding
disabled, and the origin's account/host and optional port. HTTPS cannot select this
action. Compatible older daemons must advertise originTrust=1; otherwise the
launch refuses until the host daemon is updated. The user verifies the fingerprint
and answers SSH; Foom never supplies an answer or accepts a key. Starting origin
trust brings the terminal into view. It stays attached during a capability check.
The user can answer the prompt or use Stop while the check runs. On exit the
terminal collapses and the card automatically rechecks that origin and checkout.
The Git access row shows the scoped check result. SSH may exit 1 after
successful authentication, so its process exit status does not determine the
trust outcome.

Codex's hook trust is not exposed by the existing version/help or exit-code sign-in
probes. Foom does not inspect or modify Codex's hook-trust store. On a new host,
the first Codex launch may show “Hooks need review”; review Foom's hooks in that
Codex tile. Installed and signed-in observations do not claim hook trust.

Host checks are language neutral and never execute anything from a checkout.
They do not inspect language or package manifests, infer build requirements, or
run repository scripts, plugins or package-manager probes. Preparing a host to
build a repository is left to an agent the user runs on that host
([#1024](https://github.com/scott-r-lindsey/foom/issues/1024)).

## Checklist refresh scope (#1061)

A full check runs only for **Check capabilities** and the first check on Add
(including a first-check retry after accepting a key). Only a full check changes
**Last checked**. Rename contacts nothing remote. Create/Change folder use their
own successful folder reply and invalidate affected repository rows to **Not checked**;
there is no hidden repository check. Clone and Trust origin update only that
repository, with Trust origin rechecking on terminal exit. Install and Sign in automatically refresh only their affected tool/sign-in rows
on exit, including failures, without advancing the full-check timestamp. Hosts
reads the updated rows after an embedded install finishes; queued persistence
failures retain the existing retry behavior when Hosts is reopened. Queued rows that become stale (disabled tools
or removed repositories) are dropped independently; they never prevent the page or
other queued rows from loading. Queued failures never reject the list read: saved
hosts remain visible, and failed profile writes show Unable to save in the affected
row's existing failure state. Known row results are retained for persistence-only
retry without another remote inspection; one row's failure never blocks another.
A queued save from an install that finds the tool already ready is valid only
while the checklist it inspected is current, including at profile replacement.
The install shortcut succeeds once the saved tool row matches the displayed row.
A newer full check supersedes the queued save even if the full check cannot be
saved. An explicit row reload invalidates that target's older queued observation before
checking it. If saving an SSH observation fails, main publishes the observed
result with its save failure and retries that save only while the observation
is current. Other explicit reloads retain their existing row recheck on reopen.
Recipes on the same host merge and deduplicate pending targets, including recipes
launched from already-open Hosts views in different windows.
A refused replacement folder leaves the registered
folder's saved and live observations intact and reports only the attempted change.
Action validation and launch inspection
still use the fresh inspections required above.

Checklist rows have an accessibly named reload icon, revealed on hover or
keyboard focus. A Git access row with several origins refreshes with
**Check capabilities**. Reload checks only that row, shows its own spinner and keeps
other results and controls available. If the existing observations cannot display
the selected row without a full check, that row shows Check capabilities required, without
helper copy or a synthetic full-check timestamp. Tool discovery does not run sign-in probes;
sign-in and origin checks can contact the network. Read-only partial inspection
accepts a closed `target` selector. Hello advertises `hostRowCheck: 1`; compatible
older daemons without it refuse scoped inspection and folder creation with `facts-unavailable`,
without falling back to a full check. Scoped results update saved presentation
without granting launch authority or advancing the full-check timestamp. Main
applies scoped folder and other row updates independently of the current SSH
revision. These saves use the checklist shown in Hosts, including a newer unsaved
full check. If that is the first full check, its timestamp becomes Last checked.
Scoped reload replies do not publish a broad board inventory refresh. Folder and
clone replies may seed the sidebar's location view from the action's own observations
only when every registered host/repository pair is represented, including the acting
host's other repositories. Each location retains its own observation time; a seed
uses the oldest included time and never renews untouched data. Successful folder
actions contribute explicit Not checked locations without probing repositories.
Those invalidations have no read timestamp and cannot satisfy the sidebar cache;
the next sidebar read obtains actual checkout data.
A partial seed never stands in for the full location inventory. Scoped
observations may update only the corresponding fields of an existing live
inventory, without renewing its freshness; saved observations never populate it.
Resource refresh replies remain separate from the launch inventory when no live
inventory exists or a full read is pending. Main owns the latest SSH checklist
observation per host and advances its revision independently of Last checked.
Guarded profile patches contain only registered hosts. They recheck the revision
at atomic replacement, and pending retries
drop superseded SSH results. An unsaved checklist retains its save warning until
that revision or a newer one is committed. SSH row write failures without a
key observation remain visible as row errors. Preload requires
a revision on live checklist replies and accepts older saved profiles without
one. Host management, including repository row reloads, opens SSH connections
with strict host-key checking and multiplexing disabled. Refresh facts preserves
the checklist. A resource refresh
failure appears under Host facts, including when the checklist shows the same reason.
Refresh facts inspects resources before reading session and worktree
inventories. If scoped facts require a daemon
update, Foom shows that reason and still tries both inventory endpoints. Other
inspection failures end the refresh after recording the reason.

## Settings agent scopes (#1070)

Hosts shows an enabled-agent readiness count and Open, which selects that host in
Settings → Agents → Machines, selecting the host in its picker. Missing agents also offer Attempt install directly in Hosts (#1036). Other agent
controls and recipes live below the picker. Global contains preferences only. Reading
the saved host list or selecting a scope starts no full check. The explicit machine
reload in Agents runs the full preflight and advances Last checked; individual
agent reloads use the existing scoped tool/sign-in requests. The selected machine
also reattaches its Settings-owned tool install terminal, sharing the same install
exit guard as Hosts. Global and machine changes hide the view without ending the
install; returning to that machine reattaches it. The separately confirmed
plugin installation and agent sign-in open embedded terminals under their
respective rows on the selected machine (#1260).

Protocol-3 hello advertises `agentSettings: 1`. Read-only inspect may request
`agentDetails: true`; only then does each agent include bounded display-only path,
version, closed capabilities and Antigravity plugin-inventory state. A compatible
older daemon lacking the capability refuses with facts-unavailable before dispatch.
These observations grant no launch authority and saved observations remain stale
until explicitly refreshed.

Antigravity's Install plugin is opt-in and separately confirmed in main, naming the
host, two fixed steps and global CLI effect. Its digest-bound recipe runs the
`foom-host --stage-plugin agy` handler, prints the staged directory, then runs
resolved `agy plugin install DIRECTORY` with an argument array in a human-owned
terminal under the Foom plugin row. Both hub and daemon select only the bundled agy action; no supplied
path, shell source, other plugin or manifest can select it. The host rechecks CLI
inventory and refuses unless Foom is absent; present or unrecognized inventories
must be managed in agy. Staging alone does not install. No global configuration
file is written directly. Older daemons lacking agentSettings refuse this recipe.
Plugin installation additionally requires the daemon's exact build SHA-256 to
match the verified host artifact shipped by the approving desktop. Compatibility
flags alone never authorize staging another build's bundled assets. Main refuses
with the closed `remote_artifact_mismatch` launch reason (`version-mismatch` for
management) before sending the recipe or opening its PTY. The daemon runs the
recipe through its own `process.execPath`, so matching the artifact binds the
staged assets to this desktop build. A busy older daemon and its sessions remain
running; finish them and let the normal idle upgrade complete before retrying.
Read-only observations and other recipes retain their existing compatibility.

## Embedded host terminals (#1062)

Settings renders in its own registered window. First-run repair actions share
the controls in the preflight board. Each action attaches the human-owned PTY
through the owning window's ID-scoped terminal capability and attachment queue. Main reserves the attachment for the
launching window. The board excludes Settings terminals from sidebar, tile and
window placement, and saved sessions exclude them. Output and scrollback retain the existing terminal
bounds; input goes directly through terminal IPC and is never copied into setup
state, diagnostics or persistence. Foom never types into the process.

Install sessions belong to the Settings window that starts them. Closing Settings
never transfers an install to the board or sidebar. With no live install process,
closing Settings immediately disposes its install sessions and views. While any
install process is running, closing or reloading Settings first shows the
trusted **Stop the install?** dialog, containing only **Stop** and **Keep open**.
Keep open has default focus; Escape chooses Keep open. It preserves Settings and
the PTY. Stop uses the existing ID-validated terminal kill/removal path, waits for
it to finish, then closes Settings and disposes the views. Failed termination
keeps Settings open. Installs still launching are included in the check. Section
changes retain window ownership and reattach the install when Hosts is reopened.
Closing a board window drains its Settings terminal views, waits for each PTY to
exit through the terminal stop path, then disposes its session. The window
shows **Stopping…** while it waits. On Unix, the terminal host gives Settings
recipes five seconds to finish after SIGHUP before escalating to SIGKILL. This
lets responding helpers remove their private staging files. The embedded
**Stop** action waits for a local recipe's exit before disposing its terminal.
The exit notification releases the installer reservation for Launch and later
installs.
A failed stop keeps the session and owning window available for retry. When a
quit prompt is open, the owner-close error waits for the decision. Cancelling
quit shows the error on the owning window. Confirming quit lets app shutdown
stop the remaining recipe. App quit uses the same grace for local
Settings recipes. After confirmation, all board windows show **Stopping…**
during recipe cleanup, including for a recipe still awaiting its create reply.
Progress clears when the stop settles, including if a pending quit
intercepts an owner-window close. Origin trust, remote plugin installs,
and sign-in use the same window ownership and exit guard. On exit, origin trust,
plugin installs, and agent sign-in collapse their terminal view and keep the
outcome by the action row. Tool installs retain their screen until dismissed or
replaced. Foom chrome shows the outcome independently of the process output. The main exit subscription starts before
creation; exits received while launch settles pass through the existing workspace
exit lifecycle before the view is returned.

Add host shows an inline status during enrollment and a fixed error in the
form if enrollment is refused. Host cards show progress in the header during a
check. Completed checks show fixed failure text on the affected rows. A failed
facts refresh appears under Host facts. OpenSSH diagnostics stay in main for
classification. Progress reads use the existing local channel during an action.

## GitHub device sign-in (#1067)

An explicit **Sign in** on a registered host’s gh row starts a window-owned
Settings panel. No full check runs: launch inspects only platform requirements to select the
recipe, preserves other checklist rows and Last checked, and completion rechecks
only gh sign-in. **Install & sign in** uses one digest-bound recipe: install gh,
then sign in only if every install step succeeds. On the first device code, one bounded
gh tool check refreshes Installed while sign-in waits; output text alone never
establishes installation. Completion refreshes gh’s tool
and sign-in rows. Sudo retains interactive terminal stdin during installation;
gh auth login and setup-git have ignored stdin. Foom never types into the terminal.

The preferred fixed argv is `gh auth login --web --expiring --hostname github.com
--git-protocol https --skip-ssh-key --scopes workflow`, followed by
`gh auth setup-git --hostname github.com`. The recipe SHA-256 binds both complete fixed argv variants (with and without
`--expiring`), including setup-git. A bounded `gh --version` probe on the resolved host executable removes
only `--expiring` for versions before 2.103.0 or an unrecognized/unavailable
version; authentication failures never trigger a retry or downgrade. No token
files are read. The requested scopes match interactive HTTPS login: gh’s
`repo`, `read:org`, `gist` baseline plus `workflow`. Expiring credentials remain
subject to GitHub support; the host CLI owns access and rotating refresh tokens.

Main accepts a strict `XXXX-XXXX` uppercase alphanumeric code only from parsed
headless screen cells of the gh recipe that this Settings window explicitly
started. Main copies it once and opens the checked-in
`https://github.com/login/device` once. Nothing from terminal output selects the
destination. Output stays untrusted: a compromised host can display a fake code,
so GitHub’s approval page is the human’s last check. No ordinary terminal, agent,
control tool, remote message or other window can invoke these effects.
`setup:github-sign-in` accepts that window’s recipe ID and a closed read/copy/open/cancel
action, with the registered board main-frame/URL check and preload reply validation.
No renderer-provided URL or clipboard text is accepted. State and code remain
in memory only; nothing is logged or persisted. The exception does not enable
OSC 52 clipboard writes or expose clipboard reads.

While waiting, amber **Needs you · Authorize on GitHub**, the selectable code,
Copied/Browser opened markers, and **Copy code**/**Open GitHub** fallback buttons
remain visible. The terminal starts collapsed for sign-in and open for installation;
failures open it with the exit code, and code expiry has its own label. A new
Sign in starts a fresh recipe. Cancel stops the selected process. Success closes
the panel after the row refresh. Exit, cancellation or window disposal clears the
clipboard only if it still holds that sign-in’s code; a changed clipboard is preserved.
The short note next to the action says that without a keyring gh may store the
token in plain text on the host. Foom stores no token itself. Other agents’ sign-in
flows keep their existing foreground tiles.

Plain HTTP(S) terminal links already use the shared click/copy/confirmation rules
on current main; no additional automatic terminal-URL relay is added here.
The [approved mockup](../mockups/github-sign-in.html) covers the device states.
Real EC2 qualification remains a human step: sign in, inspect expiry with
`gh auth status`, and verify HTTPS Git and gh after the first access token expires.
Fixture tests and upstream source inspection cannot establish that outcome.

## Child pressure admission (#1046)

Main applies the same resource-derived budget locally that the SSH daemon applies
remotely. Running Foom agents (including human agents) and pending automated starts
share the machine budget. Fresh measurements and reservations are separate from
cached host checks and inventory. Humans remain unrestricted. Older daemons and
unreadable measurements allow unmeasured starts. See the [wire facts, thresholds
and retry rules](../contracts/control-mutations.md#child-host-pressure-1046).

## Heavy validation slots (#1320)

Use `foom-slot -- <command> [args…]` around checks, coverage, Electron tests,
packaging, packaged tests and commits that run hooks. Wrap the outer command
once. The wrapper starts the executable with its original arguments and
passes back its exit status. On Windows, supply a native executable or an
explicit interpreter and its arguments, such as `node` and the package manager's
JavaScript entry point. The wrapper prints one line to stderr when all slots
are busy. Ctrl-C or SIGTERM cancels a wait. The wrapped command keeps its own
deadlines.

Slots are advisory and shared by Foom profiles and worktrees running as the
same account on the same machine. On Unix the wrapper holds a kernel flock
in `/tmp/foom-slots-UID` (macOS uses `/private/tmp`). The wrapper holds the
lock until the command's process group empties, including descendants that
remain in that group after the leader exits or close inherited descriptors.
The command also inherits the lock descriptor, so descendants that keep it
can hold the slot after the wrapper is killed. A descendant that detaches
with `setsid` leaves the group the wrapper waits on and signals. An inherited
lock stays active until its last holder closes that descriptor or exits.
The command group owns the foreground PTY while it runs. Signals addressed
to the wrapper are forwarded to that group. Windows assigns the command to
its Job Object at process creation and holds a kernel byte-range lock until
the job has no running processes. The OS releases locks when their holder
exits. Unix opens settings and locks relative to validated directory
descriptors. Windows keeps the validated directory and live lock handles
open without delete sharing.

The default is half the machine's logical CPU count, rounded down with a
minimum of one. To override it, put one decimal integer from 1 to 1024 in the
`limit` file. On Linux and macOS the path is
`~/.foom-slots/host-HOSTNAME/limit`, where HOSTNAME is the machine's hostname.
The directories must have mode 0700 and the file must be owner-only. On Windows,
use `%LOCALAPPDATA%\FoomSlots\limit` inside the wrapper-created directory,
which uses a protected owner-only ACL. A missing file selects the default.
An unsafe directory or invalid file prevents the command from starting.
Change the limit while validation is idle so current holders can finish under
the previous limit.

Local child launches prepend the app's existing console directory to PATH.
A current `foom-host` embeds the native executable and stages it in the
private per-launch bin directory already prepended to its child PATH. Older
daemons gain the wrapper when they are upgraded through the normal idle-host
upgrade path. The hub observes the daemon's `validationSlots: 1` hello field
and prefixes an existing child prompt on compatible older launches when the
guidance fits the prompt bounds. For promptless launches, the repository and
manual describe the fallback. Children check for `foom-slot` on their PATH.
Until it is available, the orchestrator supplies a shared host-local `flock` pool
or wrapper across worktrees, or schedules equivalent bounded concurrency
where `flock` is unavailable. The wrapper runs with the child's existing
account permissions.

## Accepting a new SSH host key (#1059)

Add and Check capabilities retain BatchMode=yes. The bounded platform and
standalone Linux libc probes use StrictHostKeyChecking=yes and the C locale
so OpenSSH reports an unknown key explicitly. A separate management bootstrap
also classifies client key refusals and updates the completed SSH row. It reads
at most 16 KiB when classifying a refusal and discards the diagnostic file
without reading it after a successful bootstrap.
OpenSSH's local diagnostics go through `-E` into a private per-run
0600 file beneath a 0700 temporary directory, removed on completion or failure.
The platform and libc probes check the file's size every 10 ms and again on exit,
including successful exits. Exceeding 16 KiB kills the detached SSH process group
(Windows uses the fixed OS tree terminator) and permanently fails the probe;
overflowed text can never enable trust. Polling can allow a burst between checks,
but never waits for the connection deadline to enforce the limit. The monitor,
file handle and directory are removed on completion, failure or cancellation.
LogLevel=ERROR overrides user verbosity. Only exit status 255 and at most 16 KiB
from that client-owned channel can classify host-key-unknown, host-key-changed or
login-rejected. Remote command/login-shell stderr remains display-only, including
when the remote exits 255; it never offers trust. Generic verification failures
never offer trust. Daemon replies cannot supply local SSH classifications or
connection observations. Legacy saved unreachable observations still load.

Background inventory retains an unknown-key SSH observation without attempting
another inspection until an explicit trust/check clears it. A missing local
artifact cannot supersede this pending trust state or silently revoke the button.
A full check stops at any explicit failed SSH observation: no repository origin or
checkout requests run and no dependent failures are synthesized. An unavailable
local artifact catalog is reported only after SSH and platform checks succeed.
While SSH reports host-key-unknown, Settings hides every dependent section,
including stale repository failures, tools/agents, checkout rows, Last checked and
Host facts. Only the header, address/folder/Remove line and SSH trust row
remain. The full card returns when the accepted key's normal first check runs.
Changed-key and other SSH failures retain their current presentation, but likewise
skip dependent repository checks because no connection was established.

Only a registered host whose latest SSH observation is host-key-unknown can
request trust-host-key. The Settings affordance and main's eligibility check
use the completed SSH row, including when a successful facts refresh or an
older inventory reply reports a healthy connection.
Main checks OpenSSH >= 8.4 and the bundled console helper using detached,
bounded reads that share cancellation with the requesting run;
Windows and unsupported clients show a copyable `ssh HOST` fallback. No other
SSH call receives askpass variables or changes its environment allowlist.

Main resolves the host through bounded `ssh -G` output, including HostKeyAlias and
nonstandard ports. One detached SSH process runs a fixed `true` command with
BatchMode=no, StrictHostKeyChecking=ask, forced SSH_ASKPASS, password and
keyboard-interactive authentication disabled, no forwarding, no control-master
reuse, no local/remote configured command, no terminal and ignored stdio. Display
and terminal variables are absent. OpenSSH fetches the key and writes known_hosts.

The packaged Node SEA console dispatches ssh-askpass without Electron RunAsNode.
SSH invokes that verified binary directly; the per-run environment selects its
askpass adapter, without a temporary executable or shell launcher.
A 0700 mkdtemp directory holds a Unix socket, authenticated
by a random per-run credential. Both ends strictly parse the complete unknown-host
question; main also matches its host and port to the resolved registered target.
Nonstandard ports use OpenSSH's bracketed host and IP forms, including IPv6;
address fields must contain a valid IP and any port must be 1–65535 and match the
registered target. HostKeyAlias still retains the resolved port for this check. Only parsed
host, key type and SHA256 fingerprint reach the trusted main-owned confirmation.
Non-host-key, changed-key, secret, malformed and unmatched prompts fail closed.
OpenSSH 8.4's original question and 8.5+'s other-names notice are accepted,
including the historical `ommitted` spelling and newer `omitted`. Questions are
bounded to 4096 characters, 13 lines and 512 characters per line, with at most
eight file/line/name entries. Those entries are discarded, never rendered.
`get_hostfile_hostname_ipaddr` supplies HostKeyAlias verbatim when set, otherwise
the lowercased resolved HostName with the nondefault port; `ssh -G` supplies those
expected values. The typed command-line alias need not equal the displayed host.
See [8.4 source](https://raw.githubusercontent.com/openssh/openssh-portable/V_8_4_P1/sshconnect.c)
and [8.5 source](https://raw.githubusercontent.com/openssh/openssh-portable/V_8_5_P1/sshconnect.c).
Unexpected OpenSSH question variants are refused rather than displayed verbatim.
An authenticated helper rejection reports only a fixed code, without forwarding
the rejected prompt. Non-decline failures show a fixed trust reason code on the
SSH row. The current SSH status stays visible alongside a rejected trust
attempt. Raw SSH prompts, host-file entries and exceptions stay private.
Only one question can receive an answer per run. Cancel is focused by default;
Cancel, Escape and close decline. No renderer payload can provide the answer.

The run expires after two minutes. Cancellation, Settings section exit, board
navigation/loss, window disposal and quit abort the dialog and kill the detached
SSH group, revoke its credential and remove its directory. Accepted first-time
hosts rerun their first full check automatically, with progress in the card header.
An earlier successful observation (including retained lastAgents) prevents an
automatic full check; Check capabilities remains explicit for established hosts.
Declining preserves the failed observation. Changed keys require manual repair.
The human reviews light/dark row and dialog screenshots and merges; a real new
host must be verified manually before merge because automated tests use fixtures.

## Repository setup list retirement (#1262)

[#1262](https://github.com/scott-r-lindsey/foom/issues/1262) removed the #1080 setup list and its approvals, checks and recipes.
Host capability checks and repository checkout controls continue to operate independently.

## Set up with an agent (#1263)

Each registered SSH host card offers **Set up with an agent…** beside its
status, including while collapsed. The action is secondary on a Ready host
and primary otherwise. It is hidden while an agent is running or the SSH row
shows an unknown or changed host key. The row and button use the same completed
checklist snapshot, including saved results and completed SSH row reloads.
Background inventory updates host facts independently of that snapshot.

The dialog focuses the local Agent picker and preselects the configured default
when it is enabled, installed and accepts an initial prompt. The user selects
registered repositories. Checked repositories stay visible while filtering.
Escape, Cancel and the backdrop dismiss the dialog. Enter in the filter keeps
the dialog open. Recorded requirements are managed in Settings → Repositories.

**Start agent** queues one fresh, strict SSH connection check for the
registration, with connection reuse disabled. Main opens the local tile only
if that check connects. Closing the requesting window cancels pending origin
discovery and SSH checks. It releases the setup reservation until the agent
reaches its spawn guard, including while agent discovery is pending.
An SSH refusal updates the checklist's SSH row. The dialog stays open with one
message below the buttons explaining the refusal and the available fix. Key
refusals lead back to the host's SSH row. Connection failures can recheck the
host. The fresh SSH connection and local launch admission govern setup even when
the machine picker shows Unavailable, the code folder is missing, or remote tool,
agent and Git access checks fail. On success the tile opens in the background
and Settings stays open.
The card shows **Setting up · AGENT** while the invocation runs.
**Show agent** opens the tile on explicit request. Questions use the tile's
ordinary **Needs you** state. Main permits one active setup invocation per registration
across windows and performs a full capability check when that invocation exits,
even if Settings has closed. The check uses the code folder after any earlier
queued changes. Removing a host leaves its agent tile running, releases its
setup slot and skips the exit recheck for that registration.

The [host setup brief](agent-launch.md#local-host-setup-agent-1263) uses main-owned
registration and origin data. Agent output and reports have no authority over
saved facts or the exit recheck.

## Recorded repository requirements (#1264)

Settings → Repositories shows one expandable requirements card per registration.
Its Markdown source is inert text with recorder, host, recording date and optional
human edit date. Edit and Clear act on the displayed revision. A setup run starts
with the current notes for its selected repositories, including human edits.
When recording is selected, its authenticated endpoint may replace a selected
note during that run. Main checks the registration and revision again when
writing. The setup agent folds the existing note into its replacement. A human
edit, clear, or another run's replacement after the snapshot makes that write
stale. Foom never runs instructions from notes.

A registered host check can show **Codex may prompt for approval** on the card.
The remote daemon reads a bounded account-level Codex config using the remote
login environment and returns a closed observation. The hub requests it only
after the daemon advertises `codexApprovalCheck: 1`. The card reflects account
defaults at check time. Profiles, launch arguments, project overrides and
managed policy can change the effective behavior. Config errors produce an
unknown observation. Launch permissions and bypass validation remain owned by
the existing launch policy.

## Dispatcher placement (#1300)

A dispatcher can nominate a registered SSH host for a source repository's
orchestrator. Main reuses approved origin-derived checkout preparation and
the repository orchestrator slot, including when placement is remote. The
dispatcher revalidates the source checkout proof after provider discovery and
again at clone dispatch. The remote agent prepares the main checkout,
validates its configured origin
and confirms its identity before spawning. The wire session context carries
the remote host's checkout paths. The host validates dispatcher prompts with
the same text rules as the hub and passes them in one argument with fixed
dispatcher guidance, including prompts that start with a Markdown bullet.
The SSH stdio relay exposes only
the current repository orchestrator's control calls through a per-launch
private endpoint. Bounded `wait_for` calls can wait up to 30 seconds, with spare
time for the relay and private socket to return the result. When the hub
advertises wait cancellation, a private socket disconnect cancels that wait
by its call ID and frees the hub subscription and request slot. Worktree creation,
launch and review calls have deadlines that cover bounded checkout preparation
and launch phases. Each connection remembers up to 64 timed-out calls for ten
minutes and discards their late replies.
`foom wait-for --attention` uses the same wait arguments and live grant on the
remote orchestrator. `foom call METHOD --params JSON` provides a generic fallback.
After the orchestrator exits, **Resume conversation** and **New conversation
here** start a human-owned agent in the same repository on that host. The
relaunched agent has no orchestrator grant.
Remote children retain the phase-2 relay and existing reconnect
rules.
