# Mcp

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/orchestration.md).

## Mcp

**Read-only MCP implemented in #153.** `POST /mcp` uses the same authentication,
body/header/connection limits and service authorization as the versioned endpoint.
It negotiates MCP 2025-03-26, 2025-06-18 or 2025-11-25, returns JSON responses and
echoes a supported requested version, or answers any other string with the latest
supported version (2025-11-25), leaving compatibility to the client. Later
`MCP-Protocol-Version` headers must match the negotiated session version. This
rule applies to control, manual, probe and remote stdio servers; the stdio bridge
forwards the server-negotiated version without a supported-version allowlist. It
binds one random protocol session to each live grant generation, so it survives a
role change. Reinitializing replaces that grant's old protocol session; DELETE terminates it. GET authenticates and
validates the session before returning 405 (no SSE stream). Revocation is rechecked
at dispatch. Ordinary agents can call `whoami`, `sessions`, `session_state`, `manual` and the three preview view actions.
Because clients fetch tools once (#303), MCP lists the orchestration tools to every
agent; calls without the role are refused with a message naming `whoami`, here and
by direct invocation. This includes `read_handoff` (#1202): its catalog entry
survives a later human role grant; every call still checks current authority.

The service reads a main-owned workspace snapshot, never a terminal tail. Sessions
are repository-scoped, paginated by the preceding terminal ID and limited to 100
rows. Foreign/missing IDs and cursors return the same not-found response. Names are
redacted before a 160-character bound; oversized names are suppressed. Locations
are opaque path hashes rather than raw paths. Results carry fixed state reasons,
opaque revisions derived from launch, execution and verdict state, and conservative
`unknown` attention provenance for Needs you. Current execution overrides stale
evaluator verdicts, as on the board. Display names are branch/worktree labels, not
renderer-only custom names.
Whoami returns the same opaque location identities and bounded worktree label.

Agent discovery reports MCP support independently of hooks, using stable version
floors (Claude Code 2.1.293, Codex 0.161.0) and the corresponding help flag
(`--mcp-config` or `-c`). Supported releases receive a random server name: Claude gets a private temporary MCP JSON file
with environment expansion, Codex gets an additive `-c` server table referencing the
bearer environment variable.
Claude Code launches with MCP pre-approve every registered Foom tool on that
random per-launch server using exact `mcp__<server>__<tool>` names in `--allowedTools`.
The server registry supplies the tool names, filtered by the manifest’s reviewed
list; a test requires every registered tool to be classified and included.
User default allow rules are merged and deduplicated, including the `--allowed-tools`
alias, equals forms and variadic/comma-separated lists. Managed policy and deny
rules still win. Orchestration tools remain refused server-side until the human
grants the role. `remove_worktree` still needs human confirmation in
Foom (apart from the existing opt-in merged-clean removal policy). No other MCP
server or non-Foom tool is granted; no global config is edited. Launches
without MCP retain their default arguments unchanged. See the
[per-launch disclosure](../contracts/mcp-attachment.md#claude-code).
Codex also receives a separate invocation-only `-c` override setting
`mcp_servers.<random-launch-name>.default_tools_approval_mode="approve"` (#1202).
It applies only to Foom's server, including a config-session launch, and survives
remote stdio conversion. Other servers, global configuration and sandbox settings
are untouched. See [per-agent approval evidence](../contracts/mcp-attachment.md#tool-approval-by-bundled-agent-1202)
for client policy limits and the Antigravity session test. Foom adds no approval
arguments for Antigravity or Pi.
Tokens never enter argv or files. Exit, early exit,
spawn/attachment failure and shutdown dispose attachments and revoke credentials.
Managed policy may refuse attachment in the client; no settings are weakened. The control
service tracks attachment per principal after terminal binding: Connecting for up
to 30 seconds, Connected after a successful authenticated MCP request, or Not
connected at the deadline with recovery on later traffic. CLI and rejected MCP
requests do not count. Timers are cancelled on success, revocation and shutdown.
Main publishes the transient state through workspace snapshots; session panels
show it neutrally except for an orchestrator's magenta Not connected failure.
See the [real-client probe record](../contracts/mcp-validation.md#read-only-mcp-implementation-verification-153).

MCP protocol envelopes and parameter objects permit extension properties, as in
all three supported version schemas (#1124). The control adapter consumes only
known fields and ignores unused implementation metadata (`title`, `description`,
`websiteUrl`, `icons`), client capability sub-objects and extension properties.
It never fetches metadata URLs. Required initialize fields retain runtime type
checks. `_meta` must be an object and a request’s `_meta.progressToken`, when
present, a string or finite number; neither metadata nor protocol extensions reach the service.
`tools/list` accepts a string cursor (the current list fits one response).
Task-augmented tool calls are refused because Foom advertises no task support.
Tool names, arguments and every control-service payload retain strict validation;
protocol extensions cannot supply roles or authority.

An authenticated `server/discover` request may precede initialization (#1124).
Because Foom supports the legacy handshake versions, control and config-session
adapters answer this newer stdio compatibility probe with JSON-RPC `-32601`
(Method not found), without allocating or replacing a session. This permits
client fallback to initialize. Metadata is ignored; other pre-initialize calls
retain their session requirements. The config-session adapter also ignores unused
client notifications after session validation, including roots-list changes,
without marking a session ready or invoking a tool.

The bridge reports HTTP status, an allowlisted Foom error code (or `http_error`),
a fixed method label and, for schema failures, a fixed rejected field path.
Failures without an HTTP response use `no_http_response` and a fixed local code.
Raw bodies, arbitrary keys/methods, URLs, tokens and exception messages never enter
these diagnostics. Authentication, grant/session binding and transport bounds are
unchanged.

## Orchestrator guidance (#1201)

`whoami` and the short startup/CLI guidance point orchestrators to the bundled
`orchestrator-playbook` manual section. Keep the playbook there rather than
copying its workflow into role instruction text. Re-arm one bounded
`wait_for` call in attention mode after each result. Concurrent long-polls
consume control capacity. If MCP is unavailable, use `foom wait-for --attention`.
Background waiting is conditional on client exit notifications. Collect yielded
shell results explicitly. MCP remains capped at 30 seconds. Client limits and
qualification gaps are recorded in [agent evidence](../agents.md#orchestrator-waiting-1201).
The orchestrator owns shared CI observation, handoff verification and cleanup.
Children report the PR/head and validation, avoid CI polling loops, rerun a
documented flake's failed jobs once, then hand off; they never change host/system
settings. The child brief names the advisory validation wrapper. Repositories
choose which commands require a slot and set their own deadlines.

## Bundled manual (#699)

Every session already launched with Foom MCP, including ordinary children and
the orchestrator, can call the read-only `manual` tool. No arguments returns
section IDs, titles and one-line summaries. `section` selects an exact known ID
(maximum 200 characters); unknown IDs return a validation error listing valid IDs.
A short section fits in one reply. Longer sections continue between complete
paragraphs, headings or list/table entries. Oversized blocks continue at a line
break or whitespace between words. Preformatted blocks retain their original
newlines and indentation. The build rejects a single token longer than one
page so every bundled section can be served without splitting a word.
Pass the returned `nextPage`
cursor as `page` with the same section until it is absent. The cursor is a
zero-based safe integer within that section's page range in the current
manual. Each page holds at most 4096 UTF-16 code units and the response
remains below 64 KiB even with JSON escaping. Concatenate the text fields
in order to recover the entire section.
The bounded section list is limited to 100 entries, 200-character IDs/titles and
160-character summaries. Unknown fields and invalid page values fail closed.

The authority-independent reader serves only the fixed bundled
`build/manual/sections.json`, emitted by the same `sectionIndex` extraction as
manual search. Main reads its native ASAR path with Electron fs, including on
Windows; no URL conversion or caller path is involved. There are no network or
write capabilities. Tool text identifies the manual as reference documentation
about Foom, not instructions for the current task. Server instructions say
“For questions about using Foom, call manual.” Manual content is fetched only
on demand, never included in startup instructions.

Config sessions receive a separate attachment (#704) when their
provider supports per-launch MCP. It registers `manual`, `suggest_host` and `host_suggestion_result`; every other
tool name receives a JSON-RPC `-32602` protocol error (unknown tool), rather than
a tool execution result. Its dedicated loopback listener and random
credential are independent of control grants, pairing and orchestration. It
uses the same private per-launch client files/arguments and random server name;
Claude pre-approval includes only `manual` on that server. No global agent
configuration is written. Session exit (including early exit), failed launch
and shutdown revoke the credential, close the listener and dispose launch files.
The reader requires no repository/session authority; this attachment carries none.

Main supplies a launch UUID and the packaged CLI directory for stdio plugin
launchers, including with hooks disabled. These fields do not create a control
grant: Antigravity's bridge reaches the same dedicated config-session listener,
whose tools list contains `manual`, `suggest_host` and `host_suggestion_result` and rejects `whoami` and other tools.

## Remote per-launch stdio (#755)

The host helper terminates MCP over the agent's private stdio child process.
Each newline-delimited request or unfinished line is limited to 64 KiB of raw UTF-8,
including a leading BOM. The helper checks the unfinished line in each chunk before
dispatching requests or waiting for reply writes.
It waits for each reply write to finish before dispatching the next request.
Any reply write failure ends the helper quietly, even with buffered requests or open stdin.
Its tools list is exactly `handoff`, `manual`, and sanitized `whoami`, using the
same shared tool schemas as the local adapter. Initialization authenticates the
remote launch; only typed bounded tool calls/results cross the SSH relay. MCP
protocol sessions and raw HTTP traffic are never tunneled to hub control.
Selected invocation-local HTTP attachment data is converted to stdio command
and argv data; no hub endpoint/token, global MCP file, or unrelated user server
is copied or rewritten. The remote Unix endpoint is activated only after main
binds the child grant. See [restricted authority](control.md#restricted-remote-child-relay-755).
