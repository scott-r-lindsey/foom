# Local session lifecycle (#861)

This internal host API assumes a trusted caller. A future transport must
authenticate the app and profile and validate bounded requests before calling
it. No socket, renderer capability or discovery file is introduced here.
Terminal IDs, launch generations and host epochs identify launches. None
authenticates an app. Private Unix modes alone allow other same-UID processes
to connect. Even with app authentication, hostile same-UID processes that can
inspect memory, signal the host or access the user's keychain, and root, are
outside the isolation guarantee.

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
