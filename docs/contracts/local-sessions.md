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
