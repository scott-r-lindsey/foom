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
and its ancestors, except on sticky ancestors. This can reject a group-writable
home directory created with umask `002`. Revisit that compatibility issue before
rollout.

**Known macOS limitation.** The mode-bit checks in `checkProfile` do not
inspect extended access control lists (ACLs). An ACL on the profile or an
ancestor can grant another user `add_subdirectory` or `delete_child` even
when the mode bits pass. Production enrollment must refuse paths with
extended ACLs.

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
access to the socket path, subject to the ACL limitation above. The fixture
sets the socket mode to 0600 only after the server emits `listening`.

Both sides already know the host epoch. TLS 1.2 with only `PSK-AES256-GCM-SHA384`
uses identity `foom-inventory-v1`. HKDF-SHA256 derives a 32-byte PSK from
the management key, with the lowercase hexadecimal profile ID as UTF-8 salt
and `foom-inventory-v1/<epoch>` as UTF-8 info. TLS authenticates both peers
with fresh handshake randoms and provides directional record keys. Tickets
and renegotiation are disabled. This static PSK suite lacks forward secrecy and
is limited to fixture inventory. Before any management or terminal traffic
uses the socket, [phase A](../spikes/846-local-foom-host.md#socket-authentication-and-same-uid-boundary-question-6)
requires forward secrecy and verified Electron client support.

A successful handshake requests one UTF-8 JSON object with `epoch` and
`sessions` followed by EOF. Each row contains only epoch, ID, generation and
optional exit code. The server accepts no application commands. It caps
connections at eight, handshake time at three seconds, total connection time
at five seconds, and output at 96 rows and 64 KiB. An empty response means
failure. Probes cannot replace an app or renew absence. Closing or overdue
hosts refuse inventory. Production socket ownership, discovery, bootstrap,
advisory locking, recovery and a validated desktop client remain open.
