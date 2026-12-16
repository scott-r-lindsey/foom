# Local session lifecycle (#861)

This internal host API assumes a trusted caller. The v1 fixture exposes
only a read-only snapshot. The detached v2 fixture also supports authenticated
management, input and view streams. There is no renderer capability. Both detached modes publish discovery.
Terminal IDs, launch generations and host epochs identify launches. None
authenticates an app. Private Unix modes alone allow other same-UID processes
to connect. Even with app authentication, hostile same-UID processes that can
inspect memory, signal the host or access the user's keychain, and root, are
outside the isolation guarantee.

Local session IDs contain 1 to 200 ASCII letters, digits, underscores, hyphens
or dots in any position. The host checks this rule before spawning a PTY and
again when serializing live sessions and retained exits. Rejected IDs consume
no session slot and leave the inventory unchanged.

Each host has one current app connection. Replacing it detaches all views.
A stale disconnect has no effect. Operations must match the current connection,
host epoch, terminal ID and launch generation. Closing an exited terminal frees
its ID, and a new launch gets a fresh generation. A Stop waits for native exit
and retains the screen until Close or disconnect.

Each attachment starts with reset and parser-ordered replay, bounded to 8 Mi
UTF-16 code units. The app may owe acknowledgements for that snapshot plus
262,144 live units. Only the matching view token can release outstanding units.
The synchronous output callback must enqueue without blocking and return false
if its transport queue is full. Callbacks must not throw. Overrun or refusal
drops the view and requires fresh replay. The headless parser keeps running.

Only app disconnect starts a 24-hour deadline for all live processes including
children. Reconnecting before expiry cancels it for live processes. A later
disconnect starts a fresh interval. Disconnected exits and screens already
exited on disconnect release their full session and keep only identity and
exit code until the original deadline. Undelivered final output is lost.
Inventory reads never extend this deadline. The host admits 32 full sessions
and separately retains 64 exit records, evicting the oldest record first.

With no app, sessions or records the host signals idle. At expiry it closes
admission and drains native shutdown before signaling idle, retrying failed
stops. Explicit shutdown failure with a connected app allows retry. This
component does not implement app launch, offline orchestration or notifications.

Losing the app during shutdown immediately detaches all streams, including
pending replay. Shutdown keeps responsibility for draining processes across
retries without starting a new absence interval. A shared timer checks absolute
exit and absence deadlines at least once a minute while scheduled. An overdue
connect initiates shutdown immediately, including after suspend. Reconnect,
inventory and ID reuse also discard overdue exit records synchronously.

On Unix only the local session owner requests process-group shutdown. Stop and
expiry send SIGHUP to the PTY group and escalate to SIGKILL after the ordinary
grace period if live members remain, even after the leader exits. The manager
records the group at launch and starts draining it on any leader exit, including
a natural exit while detached. A failed drain keeps its own retry record after
screen disposal and exit-record eviction. Shutdown must drain these groups and
wait for native exit callbacks before the host reports idle. Failed Stop restores
parser backpressure for a surviving PTY. Failed shutdown rechecks queued output
before admitting more work.

An absolute-path system ps query reads PID, parent, group, state and start time
without command lines. The initial leader must be a direct child. The host refuses
escalation if the leader changes. A worker can join after the launch observation.
On spontaneous exit, a leaderless group with no previously observed member
requires an observed original leader and new worker identities whose start
times fall within that leader's observed lifetime. Otherwise each observation
must overlap by PID and start time. A missed launch observation requires
re-establishing ownership through the live leader before signaling. Zombies have
exited. Inspection failures and ambiguous ownership fail shutdown.
These checks reduce PID reuse risk but the process snapshot and
signal are separate system calls. Start times have second precision. Descendants
that leave the original process group are outside this shutdown guarantee.

## Fixture enrollment and inventory

After profile selection and single-instance admission, enrollment takes a
canonical Mac or Linux profile path. It rejects a socket path over 100 UTF-8
bytes, symlinks and profiles owned by another user. Ancestors must belong to
this user or root. Enrollment rejects group or other write bits on the profile
and its ancestors, except on sticky ancestors. A non-sticky group-writable
home (for example, mode 0775 with umask `002`) remains ineligible. Group
membership can change and matching the user's primary GID does not prove
exclusive control. Another member could replace a child directory. On a
sticky ancestor only its owner, the child owner or root can replace that
entry, and the ownership checks restrict those owners to this user and root.
The profile itself never gets this exception.

On macOS the bundled helper checks the profile and every ancestor through
`/` before creation, then checks the private directory and identity file
before use. It requests `ATTR_CMN_EXTENDED_SECURITY` with Darwin
[`getattrlist`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_attrlist.c),
without following the final link. It reads the reported size first and then
the complete [`kauth_filesec`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/kauth.h)
when present. Both reads request the full size. The helper checks the
attribute offset and lengths, magic, entry count (at most 128) and each
entry kind. Missing ACLs and deny-only ACLs pass. For example, the standard
`everyone deny delete` entry on a home directory only removes access.
Any permit or unknown kind, malformed or truncated data, size change,
oversized result or inspection failure prevents enrollment.

Only exclusive creation of the 0700 `local-host` directory
permits generating a random 128-bit profile ID and 256-bit management key.
Electron safeStorage encrypts the version, path, ID and key together. Main
requires both a supported backend and available encryption. The 0600
`identity` file must be a singly linked regular file of at most 4096 bytes.
Missing or unreadable data in an existing directory, including interrupted
enrollment, requires recovery. Reopening never regenerates a key. Copying
the ciphertext to another profile fails the path check. Filesystem checks
are separate observations and do not defend against hostile same-UID races.

The v1 Node fixture binds the server to `<profile>/local-host/h.sock` and
cleans up the socket. During bind, the 0700 `local-host` directory restricts
access to the socket path. The fixture sets the socket mode to 0600 only
after the server emits `listening`.

In v1 both sides already know the host epoch. TLS 1.2 with only `ECDHE-PSK-CHACHA20-POLY1305`
uses identity `foom-inventory-v1`. HKDF-SHA256 derives a 32-byte PSK from
the management key, with the lowercase hexadecimal profile ID as UTF-8 salt
and `foom-inventory-v1/<epoch>` as UTF-8 info. TLS authenticates both peers
with fresh handshake randoms and provides directional record keys. Tickets
and renegotiation are disabled. Both peers pin X25519. The main client
checks the negotiated version, cipher and ephemeral group and refuses resumed
sessions before writing the request. Fixtures exercise this client in Node
and Electron main. Electron 44.9.3 did not
invoke the external PSK callback for TLS 1.3 on Linux, so the fixture pins
the common TLS 1.2 AEAD suite with ephemeral key exchange for
[forward secrecy](https://www.rfc-editor.org/rfc/rfc9325.html#section-4).
Static PSK has no fallback path, even with a valid key.

After the handshake the client sends one byte (`0x01`) to request inventory.
The server waits for this byte before reading session state. An immediate
renegotiation attempt fails before that read. The response is one UTF-8 JSON
object with `epoch` and `sessions` followed by EOF. Each row contains only
epoch, ID, generation and optional exit code. The server accepts no other
requests. It caps connections at eight, handshake time at three seconds,
total connection time at five seconds, and output at 96 rows and 64 KiB.
An empty response means failure. Probes cannot replace an app or renew
absence. Closing or overdue hosts refuse inventory.

The [main client](../../src/main/terminals/local-inventory-client.ts) uses
the enrolled socket and an independently supplied epoch. It applies the
same three-second handshake and five-second total budgets from connection
start. It closes the socket and clears both timers on success or failure.
It buffers at most 64 KiB, waits for EOF and accepts only the compact UTF-8
JSON emitted by the v1 server (no duplicate keys or extra fields). The
envelope and every row must match the expected epoch. Epochs and launch
generations are lowercase UUIDv4 strings. Both IDs and generations must
be unique in the snapshot. Optional Unix exit codes are integers from 0
through 255. Any error rejects the entire inventory without exposing raw
data or transport diagnostics.

Fixture tests substitute a previously accepted TLS application record in
each direction after a fresh handshake, both within an epoch and after an
epoch change. Replayed requests cannot read state and replayed responses
cannot supply inventory. The detached fixture below uses a separate protocol identity.

## Detached inventory fixture

Only the Unix fixture SEA built with `--fixture-resources` accepts
`--local-fixture`. The [main launcher](../../src/main/terminals/local-host.ts)
takes fresh enrollment and a trusted native artifact descriptor from the
fixture. The desktop path below shares this launcher. The SSH protocol is unchanged.

### Ownership and bootstrap

Main checks the canonical private directory and opens its existing identity
without following links. The singly linked 0600 identity file doubles as the
stable lock inode. Enrollment never replaces it. Main tries a discovered
endpoint before staging anything. Main may attempt ownership if both entries are absent,
a verified discovery record remains alone or the Unix connection is refused.

The bundled Unix helper runs `--lock-local` on descriptor 3. It verifies an
owner-only regular file and takes an exclusive nonblocking flock. The helper,
main and then the SEA share the same open file description. The helper exits
without unlocking. The SEA inherits the lock on descriptor 4 and checks it
against the profile identity inode. Main closes its copy after startup. The
last close, including process death, releases ownership. A losing launcher
fails without changing either endpoint entry.

Under this lock main verifies platform, architecture and SHA-256, stages
a complete 0500 SEA in a private temporary directory and publishes it by
rename to `local-host/<sha256>/foom-host`. It checks permissions, ownership,
link count and content before every launch. It refuses a damaged build and
retains older builds. Main supplies the verified digest during bootstrap.
Before binding, the relocated SEA re-reads `process.execPath` and compares
its SHA-256 with that digest and the directory name. This path check cannot
attest to the loaded executable image. Same-UID swaps between verification,
launch and the re-read remain outside the guarantee. The SEA uses embedded
native PTY assets and their verified extraction beside the executable.
It needs no original bundle at runtime. Fixture teardown removes the enclosing
test profile after the host exits. A disposable fixture wrapper scopes the
host to the app lifetime with `withDisposableLocalHost`. It requires a fresh
enrollment directory containing only the identity. It retains the shared
lock and the child handle while the app runs. On return or failure it sends
SIGTERM through that handle if still running and waits up to 30 seconds
for process closure. On timeout it sends SIGKILL only through the still-live
child handle and refuses cleanup without deleting any files. SIGKILL bypasses
the host’s native drain. Shells have their own process groups and may survive
that timeout. The wrapper has no verified group handles and never signals
processes using discovery PIDs. If both the
caller and cleanup fail, an AggregateError retains both failures in that order.
Only a clean exit with both endpoint entries absent permits removal of the
staged digest directory, including extracted assets. The wrapper can then
delete the profile and identity. It never adopts a pre-existing daemon.
Production resource collection and release
signing qualification remain open.

Main detaches the process with an empty environment, working directory `/`,
ignored standard streams and, for persistent fixtures, no referenced child
handle. The bundled Unix helper runs `--exec-local` in that child. Before
replacing itself with the SEA it marks every open descriptor above 4
close-on-exec. It enumerates `/proc/self/fd` on Linux and `/dev/fd` on
macOS, refusing launch on inspection or flag-setting failure. This keeps
Electron files, pipes and sockets out of the SEA. Descriptor 3 carries
exactly 16 binary profile ID bytes, 32 key bytes and 32 SHA-256 bytes
followed by EOF. A short or oversized bootstrap fails. The reverse direction
carries one readiness byte (1) after publication. If that write fails, the
host attempts ownership-checked teardown and exits with failure.
Both ends bound startup to five seconds from
launch or host entry. Credentials never enter arguments, environment or
discovery. The fixture uses umask 077 and sets the listening socket to 0600
inside the private directory. SIGTERM, SIGINT and a 60-second orphan limit
start the same retrying native drain as expiry. The fixture exits only
after the drain reaches idle. This test limit applies even to a connected
app and takes precedence over the ordinary 24-hour absence policy. Teardown checks both inodes before closing
the listener and removing discovery while still holding the lock.

### Discovery and recovery

The 0600 singly linked `discovery` file is bounded to 4096 bytes and contains
only compact JSON in this order. The `socket` must equal the enrolled path,
`epoch` is a UUIDv4, `pid` is a positive integer and `uid` is the owner.
The `lock` and `inode` fields identify the identity file and socket as
decimal device/inode pairs separated by a slash. Main verifies these against
the filesystem. The PID is diagnostic only. Discovery cannot select a build,
supply capabilities or authorize a signal.

After ECONNREFUSED, main takes the same lifetime lock, checks the complete
record and filesystem identities again and retries the connection. Only a
second refusal with unchanged inodes permits unlinking a stale socket.

A crash after socket removal can leave discovery alone. Main must acquire the
same lock and verify the same record contents, private file ownership,
discovery inode, lock identity and enrolled socket path before removing it.
The recorded socket identity must name a distinct inode on the same device.
Main rechecks that the socket path is still absent immediately before removal.
A new host generates a new epoch. A socket without discovery or a malformed
record still requires manual recovery. Changed ownership, timeouts, handshake
failures and incompatible hosts fail closed. Hostile same-UID races and root
remain outside the guarantee.

### Authenticated hello

Detached peers use the same pinned TLS settings and deadlines as v1 with
PSK identity `foom-local-v2` and HKDF info `foom-local-v2/<epoch>`. There is
no v1 fallback. After authentication the host sends a compact UTF-8 JSON
object terminated by LF, at most 1024 bytes including LF. Before writing
any application byte, main requires unique keys and lossless compact JSON
encoding. Minor versions may add optional fields. Main ignores unknown
fields within the byte limit and a maximum of eight top-level keys in total.
The following four fields remain mandatory and strictly validated.

- `major` is an integer from 1 through 65535. This fixture speaks 2.
- `minor` is an integer from 0 through 65535. The host sends 2, or 4 with `invocation-reads` and `invocation-effects`.
- `build` is the lowercase 64-digit hexadecimal SHA-256 verified at bootstrap.
- `capabilities` contains up to 32 unique names matching `[a-z][a-z0-9-]{0,31}`.

Only this authenticated hello supplies compatibility facts. Main accepts
other minor versions and extra valid capability names within major 2.
It requires `inventory` and refuses builds on the caller's security denylist.
Older and newer majors produce distinct restart errors. Missing capability
or disallowed builds require an update. Malformed or oversized hellos and
transport failures give no inventory. Read-only probes use the
same one-byte request and bounded snapshot as v1.

### Detached management fixture

The [main client](../../src/main/terminals/local-inventory-client.ts) additionally
requires the authenticated `management` and `views` capabilities. Instead of the inventory
selector, it sends one byte (`0x02`) and waits for the same byte in reply.
This selector, its [read extension](#authenticated-invocation-reads-862-phase-b-slice-3)
and its [effects extension](#main-owned-effect-recovery-862-phase-b-slice-4) take the app lease and retire the preceding socket.
The authenticated channel fixes the epoch for all requests. V1 has no lease
selector. The detached server refuses connections until bootstrap succeeds.

Each subsequent frame is one compact UTF-8 JSON array followed by LF.
Both peers require lossless parse and reserialization. Requests start with
a consecutive integer starting at one, followed by the operation name and
the exact positional arguments below. The response is the same integer
and one result. A null result refuses the operation without diagnostics.

| Operation | Arguments after the name | Success result |
| --- | --- | --- |
| `list` | none | Inventory rows under the same validation as probes |
| `create` | ID, null, columns, rows | New UUIDv4 generation |
| `resize` | ID, generation, columns, rows | true |
| `stop` | ID, generation | Whether Stop signaled a running PTY |
| `close` | ID, generation | true after releasing an exited screen |

Creation uses only the fixture shell `/bin/sh -i` in `/` with a replacement
environment, empty PATH and HOME set to `/`. Columns range from 2 through
500 and rows from 2 through 300, integers only. Stop uses the existing
owned-group policy. The wire accepts no PID, signal choice or executable.
List reports exits. Inventory probes never take over the socket.

The eight-connection cap and absolute five-second startup budget still
apply. Only a successful lease extends the connection. Detached selectors
and management requests share 64 admissions per host per fixed one-second
window. Reconnect does not reset the counter. Each socket allows one management request
in flight. A new lease can act immediately while a retired operation settles.
The host discards retired replies and bounds pending attaches and native
stops across leases to eight each, with at most one Stop per generation.
Requests are limited to 1,024 bytes and replies
to 65,536 bytes including LF. Neither side queues a second request.
Main allows ten seconds for a response. The host allows ten seconds from
the first frame byte through execution and refuses to enqueue behind pending
output. Framing, sequencing and admission failures close the channel. Lost
operations have unknown outcomes and main never retries them automatically.

### Detached view fixture

Views use the same sequenced request channel, deadlines, frame limits and
shared 64 admissions per second. Each read and ACK costs one admission.
After every reply, including a refusal, main waits until 20 ms have elapsed
before sending another request on that lease. A caller can continuously
alternate read and ACK without adding its own delay. This leaves room for
probes but does not reserve capacity against other clients or rapid reconnects.
Main pulls the stream so a paused consumer cannot enqueue unsolicited socket
writes. Every operation below starts with
the terminal ID and generation after the operation name.

| Operation | Additional arguments | Success result |
| --- | --- | --- |
| `input` | Nonempty Unicode string | true after submitting to the live PTY |
| `attach` | none | Fresh UUIDv4 view token |
| `read` | View token | Next string, empty if no output is pending |
| `ack` | View token, exact nonempty chunk length in UTF-16 units | true |
| `detach` | View token | true |

Input rejects unpaired surrogates. It is limited to 512 UTF-8 bytes per
request and 16 KiB per host per one-second admission window, even across
reconnects. Excess input returns null without closing the lease. Credit
for the rate limit replenishes at the next window. A separate per-launch
limit allows at most 16 KiB of unwritten data and 1,024 tasks in the pinned
Unix node-pty write queue. Only the head can be partially written. It counts
as one task and retains its entire buffer until its last byte is written.
Retained payload memory is bounded by the full head buffer (up to 16 KiB)
plus at most 16 KiB of unwritten data behind it, or about 32 KiB total.
The host checks that queue synchronously before writing, including parser
replies. An unknown queue layout or insufficient space refuses input with
null and drops automatic replies. Neither reconnect nor time restores
queue capacity while the PTY remains blocked.
JSON escaping can reduce the effective
per-request limit.

One lease can hold four views, one per launch. Attach replaces that launch's
prior view. The parser barrier puts reset and replay ahead of live output.
Each view queues at most 1,024 nonempty parser deliveries within the snapshot
and live limits above. Reads return at most 8,192 UTF-16 units, fitting even
fully escaped in one reply. Concatenate in order. Only one nonempty chunk
can await ACK per view. An empty read requires no ACK. A wrong token, wrong
count, premature read or dropped view returns the same null refusal.
After overrun, attach again for a fresh snapshot. Disconnect discards the
queues. A new main can find the surviving launch through authenticated
inventory and attach after normal exit or SIGKILL of the previous main.

The persistent fixture launches directly from Electron main and checks the
open descriptors before exercising normal quit and SIGKILL. Disposable
fixtures stop before profile deletion on successful teardown.

## Desktop shells

On macOS and Linux, Settings → General opts a profile into the desktop
host for future plain shells. Agents retain their utility process until #862
because their hook and MCP endpoints still belong to main. Foom config shells
also stay there because their probe credentials refer to main. Disposable
`start:fresh` uses `--foom-disposable` and stays on stop-only utility processes.
Long socket paths, unsupported or unavailable keychains, unsafe profiles and
missing native resources prevent new enrollment. No renderer receives a socket,
launch specification or key. Hostile same-UID processes and root remain outside
the isolation guarantee.

Main probes discovery even with both preferences off. Recovery never stages
or starts a daemon. A connect without sending data checks for a refused
socket before unlocking the keychain. It grants no authority. A live candidate
must pass authenticated negotiation. For a refused socket or orphan record,
the [locked recovery checks](#discovery-and-recovery) apply even without a
catalog or usable keychain. Successful cleanup means an empty inventory and
ordinary saved sessions remain eligible for restore. Ambiguous discovery or
failed authentication leaves recovery unresolved and suppresses duplicate
automatic local shell launches.

Only a new opted-in launch can start a daemon. For that launch,
the verified native catalog entry must match
the app version, source revision, platform, architecture and digest. Main
expands it under a size bound and verifies the immutable copy before launch.
The helper’s `--exec-desktop` uses the same descriptor isolation and bootstrap
as the fixture and invokes `foom-host --local`. The first management lease
must arrive within 60 seconds. After admission only the regular absence
deadline applies. Desktop clients require the authenticated `shells` and `batch`
capabilities before taking a lease.

The desktop uses the sequenced v2 management channel and the same admission,
input-rate, native queue and view-credit limits. Desktop frames allow 512 KiB
per request and 8 MiB per reply for launch environments and screen reads.
Each of the 32 sessions can have one view. Main serializes requests and
bounds its operation queue at 256. A separate FIFO holds up to 256 writes,
each at most 65,536 UTF-16 units. Main splits at Unicode scalar boundaries.
The host accepts the prefix that fits its remaining shared 16 KiB/s UTF-8
budget. Only after an explicit acknowledgement may main send the remaining
suffix, waiting outside the transport queue for the reported window reset.
A blocked native PTY can still refuse input. On native queue saturation,
desktop paste returns `["refused", refusedBytes, pendingBytes, tasks]`.
Main logs only these counts and rejects the write without retrying. A lost reply never authorizes
resending any part of that frame.

Main polls only when no action is queued. One frame retrieves events and
one chunk per eligible view, returning exact renderer credit in the same
frame. The 20 ms spacing and 64 admissions/s host limit still apply. A
continuously streaming view can receive at most about 50 chunks/s of
8,192 UTF-16 units each before round-trip and rendering costs.
The desktop replaces fixture creation and adds these operations.

| Operation | Arguments | Result |
| --- | --- | --- |
| `shell` | ID, null, validated create request | New generation. The host selects only shell fields, requires absolute command and directory, login argument and integration, and replaces the environment with main’s scrubbed and layered values. |
| `directory` | ID, generation | Initial working directory for recovery. |
| `control` | ID, generation, matching validated host request | Screen, tail or acknowledgement for theme and cursor changes. |
| `poll` | Up to 32 distinct launch tuples with view tokens and exact ACK counts (zero initially) | Latest activity batch and ordered per-ID output, quiet, foreground, shell state and exit observations, plus a chunk per requested view. Null requests a fresh attach. |
| `paste` | ID, generation, up to 16,384 UTF-16 units | Accepted UTF-16 units and milliseconds until more credit, zero delay when the whole chunk fits. |
| `drain` | none | Success after native shutdown including owned groups. Main then disconnects and the idle host exits. |

Main restores terminal access only from authenticated inventory. Every operation
on a recovered PTY uses its current epoch and generation. No input is replayed.
Close may also acknowledge a matching detached exit. After transport loss,
main discards the old lease and tries authentication and inventory against
the same epoch up to three times. The first attempt is immediate. Delays
before subsequent attempts are 100 ms and 300 ms. Incompatibility ends the
attempts immediately. Main checks generations and attaches fresh views only
after recovering inventory. This retry never repeats input, closes or other
mutations. Failed recovery marks hosted tiles unavailable and reports exit
code −1. Their processes may still be running. Startup with a locked keychain
remains unresolved until relaunch. Unlocking alone does not trigger recovery.

Quit always tries to stop both local owners.
With no usable lease, even after unresolved startup, main probes discovery
again and tries to authenticate and drain. A known epoch must still match.
A locked keychain, timeout or `IncompatibleHost` (including a different
protocol major after an update) can prevent a confirmed drain. Only after
this failure, main offers **Cancel** (focused) and **Quit anyway** in a
[trusted confirmation](../behavior/confirmations.md). Accepting finishes normal
desktop teardown and releases the lease. Surviving hosted shells continue
under the ordinary absence limit. The decision is never saved. Cancel allows
another stop attempt, for example after unlocking storage. Use a compatible
build to stop an incompatible host. No fallback signals a PID.
A process exit outside that barrier releases the lease and leaves live hosted shells recoverable.
The setting never transfers an existing PTY between owners.

## Invocation endpoints (#862, phase B slice 1)

This is a host-internal API exercised with a trusted fixture adapter. The
desktop and detached wire still create only shells. Neither advertises an
agent capability or starts an HTTP listener. The existing desktop hook and
control services continue to serve utility-process launches.

A host can supply one [listener](../../src/terminal-host/local-endpoints.ts)
to LocalSessions under the canonical, enrolled private directory. Only the
current app connection can bind a live (epoch, ID, generation) once. Binding
returns invocation-only environment additions and a fresh private directory
to the trusted host caller. None of these fields belongs in inventory,
discovery, renderer IPC or logs. The directory holds only nonsecret launch
files. The preparer must use 0600 files and 0700 directories. Revocation
disables both credentials immediately. Native exit revokes before reporting
exit and removes the directory, checking its device and inode first. Failed
cleanup blocks additional bindings. After native shutdown succeeds, the host
retries pending removals up to three times at 100 ms intervals. It then reports
only the count of directories left behind, releases ownership, closes the
listener and finishes shutdown. A replacement directory is left untouched.
This limit applies to both app quit and ownerless expiry. Native stop failures
remain retryable. Losing the app does not trigger file cleanup.

One ephemeral IPv4 loopback port serves the following routes. Literal Host,
no Origin, 8 KiB headers, 64 KiB JSON bodies including chunked requests,
32 connections, one request per socket and five-second transport limits apply.
There is no pairing, discovery or management route.

- POST `/hooks` requires the launch UUID in X-Foom-Session and its raw random
  256-bit token in Authorization. The host rechecks revocation after upload
  and uses the launch's channel mapping and conversation pin to record only
  [reduced signals](#hook-evidence-862-phase-b-slice-2), even without main.
- POST `/control/v1` and `/mcp` require an independent random 256-bit bearer.
  Both secrets are checked as fixed-size digests. The host epoch is the
  control instance ID. The host binds MCP initialization, negotiated version,
  readiness and DELETE to the grant. Reinitialization replaces the session.
  A session ID conveys no authority. Control and MCP share four outstanding
  calls per grant, a 65-second request budget and a 256 KiB response limit.

The optional policy callback belongs to exactly one authenticated app
connection. The host pins that lease at TCP accept, so a partial request
cannot cross a takeover. A valid grant without its original policy lease
gets HTTP 503 with `{"error":"unavailable"}`. Disconnect, takeover, revocation,
shutdown, timeout and caller loss cancel pending calls. A late reply is
discarded. There is no queue, replay or extension of the absence deadline.
An effect already started can have an unknown outcome.

The policy adapter receives the host-selected launch, adapter kind, untrusted
JSON object and cancellation signal. It must validate the method and arguments,
resolve current repository, role and parent authority and check cancellation
again before effects. The [read lease](#authenticated-invocation-reads-862-phase-b-slice-3) and
[effects lease](#main-owned-effect-recovery-862-phase-b-slice-4) have separate selectors. No hook or control credential authorizes an app connection. Hostile
same-UID processes and root remain outside the guarantee.

## Hook evidence (#862, phase B slice 2)

Each live invocation keeps its latest 64 accepted [hook signals](agent-hooks.md)
in host memory. A host sequence starts at one and spans all channels within
that launch. Only signals accepted by the shared manifest reducer advance it.
Rejected, unmapped, duplicate and stale reports add nothing. The reducer
keeps its existing conversation pin and bounded per-channel deduplication
state. The history holds only sequence numbers and reduced signals. Raw
requests, prompts, tool inputs, transcript paths, screens and credentials
never enter it.

The trusted internal `hookEvidence(launch, after)` read requires the current
app lease and matching epoch, terminal ID and generation. The cursor is an
exclusive nonnegative safe integer for that launch. Start at zero. A future
cursor is invalid. Reads return copies and never consume evidence. Each
result identifies the launch and the highest accepted host sequence
(`through`, initially zero). It includes the latest reduced signal if any,
even when no events are new.

- A contiguous interval returns every event after the cursor in host order.
- `overflow` means a requested event has been evicted. `sourceGap` means a
  sequenced channel skipped a number in the requested interval, including
  a first accepted sequence above one. Provider counters are independent
  of the host sequence. Channels without counters cannot prove delivery.
- Either gap returns `unknown` continuity and omits the event list. A late
  lower number cannot repair that interval. The latest signal provides
  context only. A Stop never proves success. A consumer must reconcile
  against a fresh screen before relying on later evidence. Advancing the
  cursor describes a new interval and cannot resolve earlier uncertainty.

App loss leaves collection active without renewing absence. Revocation and
exit end access. Reuse of a terminal ID starts with a fresh generation and
empty history. Inventory and detached exit records carry no hook evidence.
This slice adds no management wire operation or desktop agent launch.

## Authenticated invocation reads (#862, phase B slice 3)

Only a v2 fixture with invocation endpoints advertises `invocation-reads`.
Main with a reader requires that capability before takeover and exchanges
selector `0x03` in place of `0x02`. Both selectors use the same authenticated
channel, epoch, exclusive lease and management protocol. A probe or ordinary
management client never serves reads. No selector binds an invocation,
returns credentials or launches an agent.

On selector 3, positive management sequences and negative read sequences
share the stream. Frames can be split or coalesced. Each read starts at the
host with `[sequence,id,generation,adapter,input]`. The adapter is `control`
or `mcp` and input is the bounded untrusted request object. The epoch comes
from the connection. Main answers in order with
`[sequence,status,body]`, using an object for 200, 400, 403 or 503 and null
for 202. Sequences start at −1 and decrease by one. Both directions require
compact lossless UTF-8 JSON with LF and at most 264 KiB including framing.
HTTP limits still apply. A partial reply must already be solicited at its
first byte. Invalid framing, sequence or a ten-second partial frame or read
deadline closes the lease. Up to 16 reads can be outstanding per lease.
Overload fails closed. Cancelled calls discard their replies. Socket loss
drops outstanding reads. Nothing transfers to another lease.

Trusted main explicitly pairs each host launch tuple with an authenticated
main grant for the same terminal. Only the grant generation is retained for
lookup. Each read requires the exact tuple and current principal, including
current role and scope, with another authority check before returning.
The host bearer never travels as authentication on this channel. Nothing
recreates authority from inventory or a terminal ID. The CLI and MCP allow
only granted `whoami`, `manual` and `sessions` reads. Session metadata does
not refresh hosts. Even `session_state` stays disabled because it can mark a
child as read. Selector 3 disables effects and operation recovery.

MCP `tools/call` returns tool refusals and invalid tool arguments as HTTP
200 JSON-RPC results with `isError: true`, including role guidance or valid
manual section IDs when applicable. Malformed protocol envelopes and
authentication failures remain transport errors. Control keeps HTTP 400
for invalid requests and 403 for forbidden methods.

## Main-owned effect recovery (#862, phase B slice 4)

The user selected option 1 on 2026-12-15. Main owns authorization, durable
operation reservations, receipts and audit. The host keeps the endpoint,
authenticates the live launch and forwards requests under the current lease.
No host ledger, restored grant or desktop agent launch is part of this slice.

### Authentication and lifetime

An endpoint-enabled v2 host advertises `invocation-effects`. Only a client
with an explicit effects adapter requires it and exchanges selector `0x04`.
An older peer cannot silently downgrade the request to read-only management.
Selectors 2 and 3 keep their original permissions. Selector 4 extends the
[read protocol](#authenticated-invocation-reads-862-phase-b-slice-3) with
asynchronous operations and HTTP 404 for control lookup misses. Main starts
accepted requests immediately and emits bounded replies in sequence order.
Selector 4 keeps the 16-call and frame limits and ten-second partial-frame
and management deadlines. Its ordered replies can wait behind a slow effect,
so the selector 3 ten-second read deadline does not apply to this lane. The
existing 65-second HTTP budget cancels only the affected call. Main can
advance the reply sequence on cancellation even if the handler is still
unwinding. There is no execution queue or automatic retry.

Two compact host notices use sequence zero and at most 1,024 bytes with LF.
`[0,negativeSequence]` cancels a pending caller. A cancellation crossing a
completed reply is harmless. `[0,id,generation]` expires that exact launch in
the authenticated epoch on exit. A dropped lease invalidates all its calls
and pending approvals, including dialogs that outlast the initial response.
An effect may have started before cancellation reaches main. Reconcile it by
key or operation ID before considering any further action.

### Recovery and expiry

Under the profile lock, trusted main opens one [private ledger](../../src/main/control/local-ledger.ts)
with the authenticated epoch and complete inventory. Only a known new host
can initialize a new epoch. Resume requires a matching, valid ledger. Never
interpret an unavailable or incomplete inventory as an empty one. On open,
discard exited or absent generations and convert pending confirmations and
running intents to `indeterminate` with reason `uncertain` before dispatch.
Opening another writer, a missing resume file, invalid data, unsafe permissions
or a storage failure cannot authorize a mutation.

Main independently authenticates a fresh grant and checks current repository
orchestrator authority for the same terminal. Main binds receipts only to the
matching epoch, launch generation and hash of terminal, repository and
worktree identity. Receipt lookup checks the current principal and scope.
Role change, disposal, partial binding failure and lease loss release the
affected bindings immediately. Fresh bindings recover the existing receipts
and treat unresolved operations as indeterminate.
A new principal alone cannot inherit a previous launch's records. Main never
restores a token, approval, role or callback from the ledger.

Exit expires a generation. On each effects connection main requests a complete
authenticated inventory before binding launches or serving calls. Main rechecks
the pinned principals after reconciliation. Calls during reconciliation
receive unavailable. Missing and exited launches lose their receipts, including
after the host's 24-hour absence deadline. A verified new
host replaces the expired epoch. Disconnect alone never evicts live keys, and
an old timestamp alone cannot prove that a launch has expired. The existing
[privacy limits](control-privacy.md) allow up to 512 receipts per launch and
4,096 per profile. Existing keys remain queryable at capacity.

### Permitted calls

In addition to slice 3 reads, the explicit lease allows `operation_status`
and the existing ledger-backed orchestrator methods `create_worktree`,
`launch`, `review`, `stop`, `close`, `remove_worktree`, `prompt` and
`send_keys`. These are main's existing workspace handlers. No agent is
routed through the local host. Other methods, including pairing, role
changes, handoff, boards and previews, remain unavailable on this adapter.

The [operation contract](control-identity.md) applies to both CLI and MCP.
Main syncs the reservation and ordinary audit intent before the effect.
Matching retries return the scoped operation receipt without execution.
A conflicting fingerprint refuses key reuse. No recovery step resumes an
operation or an outstanding human decision.
