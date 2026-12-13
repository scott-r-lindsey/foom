# Local session lifecycle (#861)

This internal host API assumes a trusted caller. Only the fixture inventory
transport described below may expose a read-only snapshot. All lease and
terminal operations remain in process. There is no renderer capability or
discovery file.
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

The Node fixture binds the server to `<profile>/local-host/h.sock` and
cleans up the socket. During bind, the 0700 `local-host` directory restricts
access to the socket path. The fixture sets the socket mode to 0600 only
after the server emits `listening`.

Both sides already know the host epoch. TLS 1.2 with only `ECDHE-PSK-CHACHA20-POLY1305`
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
cannot supply inventory. Production socket ownership, discovery, bootstrap,
advisory locking and recovery remain open.
