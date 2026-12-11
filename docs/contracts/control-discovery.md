# Control Discovery

### MCP discovery and wording (#526)

Call `whoami` first. Its `grantedAt` is an ISO 8601 UTC timestamp for the
current role, set when the launch binds and refreshed on elevation or revocation.
Repeating the same role does not reset it. A restored launch receives a new time;
this is not persisted role history. Paired CLI identities also have a grant time.

`capabilities` remains the list of callable method names. `tools` lists the same
methods as `{ name, cli }` when a CLI fallback exists, for example `{ "name": "read_handoff", "cli": "foom read-handoff" }`.
The `manual` entry points to `foom manual` under the same agent grant.
These are command names. Supply the command's required arguments. `list_previews`
maps to `foom previews`; other names use hyphens instead of underscores. Only
currently granted tools appear, including `handoff` for a live owned child.
After elevation, this includes `read_handoff` even if the client cached its old
MCP tool list. Use the inherited session credentials for CLI fallbacks.
Listing a tool never grants authority; every call still checks the current role.

Initialize-time server instructions are selected from the authenticated principal:
ordinary agent, child (a principal with a parent), or orchestrator. Children receive
the same handoff and CI guidance as the launch prefix, without orchestrator workflow
or elevation guidance. All roles point to `manual` for Foom details.

Default `whoami` omits the launch and removal error catalogs. Request
`whoami({errors: true})` over MCP, `params: {"errors": true}` over HTTP, or
`foom whoami --errors` to retrieve `launchReasons` and `removalReasons`.
`errors` is an optional boolean. Launch diagnostic negotiation still applies.
Registered-host orchestrators can use the same opt-in with their sanitized
identity on current helpers. Compatible older daemons can stay active while busy
and accept an empty `whoami` argument object. For the catalogs, use
`manual({section: "control-errors"})` or `foom manual --section control-errors`
and pass back any continuation. The section uses the hub's fixed launch and
removal catalogs. Restricted remote children receive an opaque alias, role and
capability names.

`whoami.guidance` returns short orientation for the current role, including the
handoff rule for children. Call it after a grant, revoke, resume or context
compaction: initialize-time instructions may be stale. Guidance grants no authority;
live service checks remain decisive. Restricted remote children receive the same
child guidance in initialization and public identity results; no hub identity is added.

Some clients defer tools behind search and omit server instructions from model
context. The essential workflow therefore lives in tool descriptions too. The
following text is pinned against live MCP initialization and listing in unit tests.
Child input wording follows #629: owned children accept prompts and keys without
per-message human review, including permission, credential and provider dialogs.
Hook-based notification of a mid-session role change (item 4) is excluded pending
the user's decision. No hooks or notification behavior change here.

The [exact server/tool wording](../orchestration.md#pinned-server-and-tool-wording) is retained at its tested source path.

### Agent-neutral orchestrator playbook (#1201)

Orchestrator discovery points to `manual({section: "orchestrator-playbook"})`;
follow `nextPage` through the complete section. The bundled guide owns detailed
launch/wait/CI/cleanup advice. Short server/tool/CLI pointers must not assume
background-command completion wakes every client. Repeat one bounded MCP
`wait_for` call in attention mode, or use bounded `foom wait-for --attention`
when MCP is unavailable. Use the returned cursors and let the wait follow child
membership. Children hand off PR/head and validation rather than polling CI in
parallel.
See [waiting evidence and gaps](../agents.md#orchestrator-waiting-1201).

### Dispatchers (#1300)

A source-directory launch starts with `whoami` and `manual`. Trusted elevation
changes the live grant to `dispatcher`. The next discovery request lists its
dispatcher tools. Clients that cache discovery can use the CLI fallbacks in
`whoami` with the same launch credentials. Dispatcher discovery exposes only
its supported prompt and bounded wait arguments. Demotion changes the live grant back
to the source-session capabilities.
