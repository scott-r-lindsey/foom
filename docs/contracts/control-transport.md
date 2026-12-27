# Control Transport

## Transport, packaging and discovery

Choose **Streamable HTTP on `127.0.0.1` with an OS-assigned port**. Main hosts
`/mcp` and a versioned CLI endpoint `/control/v1`; both call the same service.
This avoids spawning an MCP proxy for every agent and lets read-only MCP ship
before the console helper. HTTP is supported by both verified MCP clients.
The opt-in Antigravity plugin (#855) uses `foom mcp` as an environment-only stdio
bridge to the same authenticated `/mcp` endpoint. It has no discovery/pairing path
and no additional policy or listener. It forwards newline-delimited JSON with
64 KiB request and 256 KiB response bounds and a 65-second request deadline;
HTTP session/protocol headers stay in memory. Redirects, invalid endpoints and
missing/malformed launch credentials fail closed. Rejected HTTP requests report
the status, allowlisted error code and fixed schema field path when available;
local transport failures use fixed reason codes without response/request bodies,
URLs, credentials or raw exception text. See [MCP validation](../areas/mcp.md#mcp).

Authenticate every request, including initialization, tool listing, and stream
reconnection. Reject browser Origin headers and any Host other than the actual
loopback literal and bound port; no CORS, redirects, URL tokens, or nonloopback
binding. An MCP session ID is protocol state, never authorization. Bind it to the
principal and recheck revocation on every request. Initially use JSON responses
and bounded `wait_for` calls in attention mode or `foom wait-for --attention`.
Echo a supported requested MCP protocol version; otherwise return Foom's latest
supported version for the client to accept or disconnect. Validate subsequent
protocol headers against the negotiated session version. Bound headers to 8 KiB,
bodies to 64 KiB, connections to 32, and concurrent calls to four per principal.
[MCP transport requirements](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

The Electron executable is not the CLI runtime. Keep `RunAsNode` disabled and
retain sandbox, context isolation, CSP and asset restrictions.
[Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses).

Package `foom` / `foom.exe` as a **separate console executable**, built from bundled
TypeScript under `src/cli/` with Node 24's single-executable application machinery.
It only parses arguments and calls the API; main still owns git, PTYs and policy.
The helper ships with packaged builds. Build and test on each target
OS/architecture; Windows must retain a console subsystem and usable stdout, stderr
and exit codes. It requires no user-installed Node. Include runtime licenses and
integrity/version checks; production signing follows the existing release work.
[Node SEA documentation](https://nodejs.org/docs/latest-v24.x/api/single-executable-applications.html).

| Platform | Bundled helper and optional PATH setup |
|---|---|
| macOS | Helper inside the app's resources; explicit Install CLI action creates a symlink in a user-selected bin directory already on PATH, or explains how to add it |
| Linux | Helper beside packaged resources; same explicit user-bin symlink flow, with relocation/stale-link detection |
| Windows | Console `foom.exe` in a dedicated app helper directory; explicit Install CLI action adds that directory to the user's PATH and explains that new shells are needed |

Never overwrite an unrelated `foom` command or silently edit shell startup files.
Removal undoes only Foom-owned PATH entries/links. ZIP builds can run the helper by
absolute path without installation. Foom-launched agents receive a process-local
PATH addition, independent of human PATH installation. Package tests must cover
spaces, Unicode paths, moved installations, and execution without system Node.

The app atomically publishes a private discovery file containing only protocol
version, loopback endpoint and random app-instance ID. Validate ownership, file
permissions and endpoint before use; refuse symlinks/reparse-point substitution.
Use a 0700 user-data directory and 0600 file on Unix, an explicit current-user DACL
on Windows. Remove discovery on clean exit; after a crash, an instance handshake
rejects stale metadata. Credentials are never stored in this file.

## Control error details

Version 1 HTTP errors use the exact `{ error }` envelope by default. The
bundled CLI sends `Foom-Control-Error-Details: 1` on control and pairing requests
to opt into the fixed `reason`, `hint`, `reviewRound`, and `retryAfterMs` fields
where applicable. Saturated HTTP requests send `Retry-After` with or without the
header. HTTP status and CLI exit codes stay the same. MCP tool errors include available details in
`structuredContent` and a one-line explanation in `content`. The CLI prints
available details on one line or as JSON with `--json`.
Remote orchestrator replies carry details only when the daemon advertises
`controlErrorDetails: 1` in its hello. Otherwise the relay sends the legacy
`{ type: "orchestrator-error", error }` envelope used by older remote CLI and
MCP helpers.

Missing and unauthorized targets keep their existing responses. Only the live
owning caller can receive child review or session details. Checkout contention
caused by a hold or session outside the caller's authority returns a generic
`conflict` when ownership of the blocking state cannot be established.
Dispatcher operations check live target eligibility before
validating its repository and again after validation, including when validation
fails. A demoted target returns the same `not_found` as an unknown target.
Error details never include paths, terminal output, prompts or child-authored text.
The bundled CLI also sends `Foom-Control-Launch-Refusals: 1` to opt into
`bypass_default`, its optional `agent` field, and `pr_head_mismatch`. Without the
header, HTTP returns `forbidden` and `pr_binding_unresolved` at the same HTTP
status. The bounded `agent` field carries the selected provider ID, at most 40
lowercase ASCII letters, digits or hyphens, beginning with a letter. MCP and CLI
text can name the agent. The remote relay carries these codes with generic
recovery guidance. The same header on HTTP or desktop MCP `tools/call` enables
the extended [launch operation reasons](control-mutations.md#launch-failure-reasons)
in lookup, replay and discovery. Existing desktop MCP direct error behavior continues
without the header. SSH applies the existing daemon and remote helper negotiation below.

The CLI independently sends `Foom-Control-No-Commits: 1` to opt into `no-commits`
with a fixed `message`. This header also enables the reason and fixed `detail` in
operation records, including replay and lookup, and advertises the reason in
the catalog returned by `whoami({errors: true})`. An HTTP request without this header receives the legacy
`not_found` launch error. Desktop MCP clients use the same header on
`tools/call`. A tool call without it receives the legacy operation or text-only
launch error.

For SSH, the daemon must advertise `controlLaunchRefusals: 2` in its hello.
This capability is independent of `controlErrorDetails: 1`. The relay uses
`no_commits` in its error-code field and the current helper presents
`no-commits` with fixed guidance. Remote stdio MCP clients request the same
detail with `capabilities.experimental["foom.launchRefusals"] = { "version": 2 }`
during initialization. For extended operation receipts, the daemon also
advertises `controlLaunchRefusalReceipts: 1` so its helper can choose the reason
for each client using that same initialization opt-in. Older daemons receive
legacy receipt reasons.

| Error | Reason | Hint | When it applies |
| --- | --- | --- | --- |
| `conflict` | `review-in-progress` | `wait-for-review-or-stop` | A review round is active. Retry after the round or use `stop` to cancel the loop. `reviewRound`, when present, is an integer from 1 to 10. |
| `conflict` | `session-running` | `stop-first` | The owned child must exit before it can close. |
| `conflict` | `session-starting` | `wait-for-start` | The owned child is still starting. |
| `conflict` | `session-exited` | | The child has exited and can no longer receive input. |
| `conflict` | `worktree-in-use` | `wait-for-worktree` | A checkout required by the request is reserved by the caller or occupied by its own session. |
| `conflict` | `author-not-ready` | `check-author-state` | The owned author or its checkout is ineligible for a shared review. |
| `conflict` | `idempotency-key-reused` | `use-new-key` | This caller already used the key for different input. |
| `conflict` | `operation-state-changed` | `check-operation-status` | The operation no longer supports the requested transition. |
| `conflict` | `repository-changed` | `refresh-state` | The authorized repository scope changed during validation. |
| `conflict` | `decision-closed` | `refresh-state` | The board decision is no longer open. |
| `conflict` | `thread-resolved` | `refresh-state` | The board thread has been resolved. |
| `unavailable` | `feature-unavailable` | | The control feature is unavailable in this app instance. |
| `unavailable` | `storage-unavailable` | | Required storage could not be read or written. |
| `unavailable` | `output-unavailable` | | A bounded terminal snapshot could not be obtained for a still-owned child. |
| `unavailable` | `request-cancelled` | | The request was cancelled. |
| `unavailable` | `service-unavailable` | | The service or transport is unavailable and no narrower detail applies. |
| `capacity` | `busy` | `retry-after` | The request exceeded the per-grant concurrency limit. `retryAfterMs` is 1000, and HTTP 429 also sends `Retry-After: 1`. |

A new attempt after a recorded refusal uses a new key once its preconditions
are met. After a lost or unreadable mutation response, recover the existing
operation by its original key using [operation status](console.md#console-helper-and-local-pairing-154).
