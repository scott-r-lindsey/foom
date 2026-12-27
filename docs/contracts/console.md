# Console

### Console helper and local pairing (#154)

`foom` is a Node 24 SEA under `resources/app.asar.unpacked/build/console/`
(`Contents/Resources/` on macOS), separate from Electron's executable. ZIP users
can call its absolute path. `--version --json` reports application and protocol
versions; Node's runtime notices and a SHA-256/version manifest accompany it.
The build bundles only console and shared Node utilities, injects the SEA on the
build platform, disables runtime argument extension (including `NODE_OPTIONS`),
and ad-hoc signs the macOS helper. Electron's fuses remain unchanged.

Online commands are `whoami [--errors]`, `sessions [--limit N] [--cursor ID] [--host HOST]`,
`session-state ID [--host HOST] [--include-hosts]`, and `operation-status --operation-id ID` (or
`--idempotency-key KEY`). Agent launches can also use `manual [--section ID] [--page N]`,
passing the returned `nextPage` as `--page` with the same section.
`--errors` requests the error-code catalogs. `--include-hosts` requests cached host
observations for orchestrators. Registered-host orchestrators have these options
in current launch helpers. With an older compatible registered-host helper,
use `foom manual --section control-errors` for the catalogs and
`foom call session_state --params '{"id":"ID","includeHosts":true}' --json`
for session state with host observations. Fleet inventory is also available via
`foom call sessions --params '{}' --json`. Orchestrators also have the commands below. Each maps
to the same control API used by MCP. Main's existing API decides authorization; ordinary
agents and human CLI grants cannot query orchestration operations. Responses use
stable `{result}` / `{error}` envelopes; `--json` also makes offline output JSON.
Exit status is 0 for success, 2 for usage/schema errors, 3 for authentication or
scope denial, 4 for unavailable services, capacity, not-found or I/O errors, 5 for an
overall blocking-wait timeout (which still prints the metadata result), and 6 for
an unknown mutation outcome.

`review`, `create-worktree`, `launch`, `stop`, `close`, `remove-worktree`, `prompt` and `send-keys` wait up
to 60 seconds for a response. A timeout, lost connection or unreadable response
prints `{ "error": "unknown_outcome", "idempotencyKey": "KEY" }` to stderr and
exits 6: the action may have been accepted or succeeded. With the same credentials,
run `foom operation-status --idempotency-key KEY` to recover the operation record.
Continue checking that key if it is running or pending confirmation. Never retry
with a new key; even `not_found` does not establish that nothing happened. An
unresolved or indeterminate outcome requires human reconciliation. A received
server error keeps its existing error code and exit status. See
[control error details](control-transport.md#control-error-details) for the
additional JSON fields and the one-line CLI diagnostics. A launch refused
with `bypass_default` exits 3 and a `pr_head_mismatch` refusal exits 4.
The local [board commands](control-mutations.md#local-message-board-973) also use the 60-second mutation deadline and operation lookup.
No exception text or credentials are printed. Responses are bounded to 256 KiB,
including full 100-session pages with Unicode names; pairing responses are limited
to 4 KiB.

Orchestrator commands (all support `--json`):

```text
foom create-worktree BRANCH [--host HOST] --idempotency-key KEY
foom create-worktree --pull-request N [--review] [--host HOST] --idempotency-key KEY
foom review --pull-request N [--author CHILD_ID] [--agent PROVIDER] [--since SHA] [--focus TEXT] [--post-findings true|false] --idempotency-key KEY
foom launch WORKTREE_ID [--pull-request N] [--agent PROVIDER] [--host HOST] [--model MODEL] [--effort EFFORT] [--prompt TEXT] [--show true|false] [--review-show true|false] [--review-model MODEL] [--review-effort EFFORT] [--review-focus TEXT] --idempotency-key KEY
foom stop ID --idempotency-key KEY
foom close ID --idempotency-key KEY
foom remove-worktree WORKTREE_ID --idempotency-key KEY
foom read-handoff ID [--seq N]
foom tail ID [--lines 1-40]
foom wait-for [ID...] [--after '{"ID":"REVISION"}'] [--timeout-ms 0-30000]
foom wait-for [ID...] --until-event [--after '{"ID":"EVENT"}'] [--timeout SECONDS]
foom wait-for [ID...] --until handoff|attention [--after '{"ID":"EVENT"}'] [--timeout SECONDS]
foom wait-for --attention [--cursor CURSOR] [--board-after EVENT] [--timeout SECONDS]
```

When a local child branch cannot start because the repository has no commits,
`create-worktree` reports `no-commits` and asks for an initial commit on the
default branch. `launch` gives the same guidance when there is no owned checkout
for the supplied ID and the repository has an unborn HEAD with no commits
reachable from any ref. That launch refusal exits 4. The bundled CLI requests
this diagnostic independently of the earlier launch refusals and general error
details. Earlier consoles receive the legacy `not_found` error and exit 4.

Every mutation requires an idempotency key. After losing a response, query
`operation-status --idempotency-key KEY`; reusing a key with different input is
refused. Removal follows the [trusted confirmation and narrow automatic-removal policies](control-mutations.md#orchestrators-and-children-155).
`--host` names a Settings-registered SSH host with an approved code folder.
Creation first prepares the registered repository's checkout there when absent, sharing concurrent clone preparation. Clone failures retain a closed Git reason in the failed operation; raw Git output is never returned. Launch keeps the created checkout's host and refuses an
explicit mismatch. Orchestrator session reads include host agent inventories and
CPU/memory observations. Remote review remains unsupported. See
[host-aware placement](control-mutations.md#host-aware-placement-756).
The optional `--review` flag is valid only with `--pull-request`; it creates a
detached review checkout without a branch, including while the author branch is
in use. `tail` retains secret
redaction, the 40-line/16 KiB cap and one request per child per second; `wait-for`
accepts up to the configured child limit of distinct explicit IDs. Omit them to
follow all owned children and reviewers as they launch and close. The short wait
is bounded to 30 seconds, with a 35-second transport deadline.

Local and registered-host orchestrators can use `foom wait-for --attention --json`. It calls
`wait_for` with `mode: "attention"` and dynamically follows all owned children
and reviewers. Pass back `cursor` as `--cursor` and `board.event` as
`--board-after`. `--timeout` accepts 0–30 seconds, or use `--timeout-ms`
with 0–30000, with a default of 25 seconds. An attention or board wake, including
an overflow, exits 0. Timeout exits 5. Both print the usual `{result}` envelope.
Invalid arguments or a foreign or expired cursor exit 2, denied access exits 3,
and transport failures exit 4. On registered hosts, the launch socket's HTTP
401 and 403 responses report `forbidden` and exit 3. The `whoami` tool entry advertises this form
as `attentionWait`. See [the event contract](control-mutations.md#attention-waits-1396).

`--until-event` removes the transport deadline and waits for a watched child's
lifecycle state, handoff, PR state or required-check conclusion to change. Terminal
output and input alone never end it; a session `revision` also moves with output,
so long waits compare a separate `event` cursor that each returned session carries.
Without IDs it follows all owned children and reviewers, including new launches,
and watches the local board even with no children. A covered unread handoff
returns immediately. Without `--after`, it captures current cursors before
waiting for the next change;
`--after` takes the `event` values from a previous long-wait result, or session
`revision` values. A revision that is still current adopts the current cursor; any
other value has already changed and returns immediately. The same owned-child
checks and configured ID limit apply. `--timeout SECONDS` is an optional overall
integer deadline (0–2147483 seconds); `--timeout-ms` is also accepted with this mode
(0–2147483647), but cannot be combined with `--timeout`. The result is the same
`{ sessions, changed, timedOut }` metadata as `wait_for`, inside the usual `{result}`
envelope. Success exits 0; timeout exits 5. Role revocation returns an error.
The `whoami` tool entry advertises this form as `longWait`. The CLI sends
`wait_for` with `untilEvent: true` and optional `ids`, `after` and `timeoutMs` over
the versioned HTTP endpoint. MCP continues to reject `untilEvent`.
`--until handoff` waits only for unread handoffs. `--until attention` also
responds to child blockers, review escalations and authors waiting for the
orchestrator. Each flag implies `--until-event` and can also be combined with it.
Pass `until: "handoff"` or `until: "attention"` through MCP for the same
filter with a bounded wait, defaulting to 25 seconds. On registered hosts, the
same `foom wait-for --until handoff|attention --timeout SECONDS --json`
fallback follows all owned children. The timeout is bounded to 30 seconds and
defaults to 25 seconds. Set explicit IDs or per-child cursors through MCP.
A disconnected console releases its subscription. Main shares metadata change
notifications and one optional deadline scheduler across subscribers; a waiter
owns no polling loop, terminal attachment or per-wait timer. The MCP `wait_for`
remains bounded to 30 seconds. A background CLI command can therefore wake an
agent that supports background completion notifications without a polling loop.

Arguments are validated in both the console and main. Tokens are never accepted as arguments or printed. Ordinary
sessions, children (including taken-over children), and human pairing grants
cannot mutate or read child output through these commands; denial is exit 3.

Human invocations add `--repository ABSOLUTE_REGISTERED_PATH` and optionally
`--profile ABSOLUTE_PROFILE_PATH` (needed for Foom Dev or custom profiles). Without
inherited credentials, Foom displays the same eight-hex-digit code as the console
in its trusted confirmation window. Approval grants only repository session metadata
for ten minutes. The request expires after 60 seconds; disconnect, shutdown,
rejection and removed registration refuse it. One request can await review,
requests are spaced by ten seconds, and at most four human grants are live.
The token is delivered over the pending connection, held only in console memory,
and released on completion or expiry. Discovery has no credentials. Ordinary
commands pair for one invocation; `foom pair --repository PATH --json` keeps one
process open and reads JSON argv arrays, one per line, for scripts or interactive
use, for example `["sessions","--limit","10"]`. No shell or arbitrary program is
executed. Any inherited session scope, including invalid or partial credentials,
prevents a fallback to pairing or another profile.

On Unix, `foom --install-cli /absolute/bin` creates an exclusive symlink and an
ownership record; `--uninstall-cli /absolute/bin` removes only the recorded link,
including a stale link after moving the ZIP. Existing commands and changed links
are refused. Foom does not edit shell startup files. On Windows, invoke the helper
by absolute path with `--install-cli` to add its dedicated directory to the user's
PATH; `--uninstall-cli` removes only its recorded entry, including the old entry
after moving the installation. Both actions broadcast the Windows environment
change so newly opened shells can inherit it. Existing shells must be reopened.
Unrelated PATH entries and registry value kind are retained. Foom-launched agents
get a process-local PATH addition independently of human installation. Antigravity
receives CLI guidance composed with initial prompt data unless its opt-in current
plugin supplies MCP. `foom mcp` serves only that inherited launch via the
[environment-only bridge](control-transport.md#transport-packaging-and-discovery);
it never discovers or pairs.

Offline validation uses `foom config validate PATH`; see [the console ownership contract](../areas/control.md#control-plane).

### Public hook client (#635)

`foom hook EVENT [--channel ID]` dispatches before control discovery, pairing and
JSON output handling. It reads at most 64 KiB of UTF-8 JSON stdin and sends only
to the literal loopback hook URL using the environment's launch credential.
Missing URL/session/token makes it immediately inert with exit 0 and no output,
stdin read or network call. All outcomes are silent. See [protocol 1](../agent-plugins.md#user-authored-extensions-public-hook-protocol-1-635)
for channel selection, exit codes and extension ownership.

`foom launch --review-rounds 0` skips review for that launch, including with
`--pull-request N`.
Settings → General → **Review rounds** sets the default and maximum for
new reviews, including PR-bound launches (integer 1–10, default 5).
A lower positive count is allowed. Higher requests fail with
`review_rounds_exceeded`. Running loops keep their original limit.
A continuation inherits reviewer options but uses the current limit when the count is omitted.
Standalone `foom review --rounds N` budgets 1 through the configured maximum
read-only passes in one reviewer brief. The reviewer stops on a clean pass
and returns a single verdict. It cannot start an author loop.
Unbound launches
without supplied or saved review options skip review.
`--review-show true|false` sets placement for all reviewers in this launch under
**Let orchestrator choose**. It defaults to true and is never inherited. By itself
it leaves implicit review, saved loop options and unbound work unchanged.
The console also accepts `--review-agent`,
`--review-post-findings` and `--review-parent-wait-minutes` flags.
`--review-model`, `--review-effort` or `--review-focus TEXT` alone opts into review
with the usual defaults. Focus follows the same rules as `review --focus`
(1–4096 UTF-8 bytes) and applies to every reviewer round.
Model/effort fields use the same bounded tokens, manifest support and enum checks
as [MCP launch](control-mutations.md#per-child-selections-853). The console never
accepts free-form child arguments. Manifest validation stays in main; `unsupported`
is a fixed control error. Omission preserves Settings default arguments.

### Dispatcher commands (#1300)

From the dispatcher session, run `foom repos` or
`foom launch-orchestrator PATH --agent PROVIDER --prompt TEXT --idempotency-key KEY`.
Use the exact registered path returned by `repos`. The launch command accepts
`--host HOST` and `--reason TEXT`. A pending receipt
appears as a launch grant in the dispatcher's decisions pill. Read it with
`foom operation-status --idempotency-key KEY`. Use `stop`, `session-state` and
`read-handoff` with the owned orchestrator IDs from `repos`. Dispatcher prompt
and wait commands take these arguments.

```text
foom prompt ID --text TEXT --idempotency-key KEY
foom wait-for ID... [--after JSON_ID_TO_REVISION] [--timeout-ms 0-30000]
```

Elevation, demotion and grant answers use the trusted desktop UI.
