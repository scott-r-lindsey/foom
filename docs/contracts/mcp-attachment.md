# Mcp Attachment

## Tool approval by bundled agent (#1202)

Evidence reviewed on 2026-11-15: the documented client configuration surfaces
linked below and the checked-in manifests/launch tests. “Settings defaults” means
user-supplied default arguments in Settings → Agents; Foom has no universal
permission mode for those arguments. These are configuration findings, not a live
model/permission-dialog measurement. No real agent CLI or provider request is
needed by the regression tests.

| Agent | Empty default arguments | With Settings default arguments | Invocation-scoped Foom approval |
| --- | --- | --- | --- |
| Claude Code | Foom adds exact tool names to `--allowedTools` | User allow lists are merged; deny/managed rules still apply | Existing manifest `toolPermissions`; random launch server only |
| Codex | Foom adds `default_tools_approval_mode="approve"` to its launch server | Defaults remain in order; the Foom override follows them, without changing other servers or the sandbox/approval policy | Manifest MCP `-c` override, including config-session attachments |
| Antigravity | Unconfigured MCP tools default to Ask | Explicit rules and execution/toolPermission modes determine prompting; Foom adds no approval | On agy 1.5.30 the [plugin fixture](#plugin-session-test-1308) ran with and without a session allow. Exclusive approval remains unverified. |
| GitHub Copilot | Foom adds exact server/tool allow arguments | Defaults remain; client deny/policy rules apply | Existing manifest `toolPermissions` using `--allow-tool` |
| OpenCode | Foom supplies exact action/resource allow rules | User policy can still refuse tools | Existing manifest `toolPermissions.fileRules` in private launch configuration |
| Pi | Core has no per-call permission popups | User permission extensions may intercept MCP calls | No built-in per-tool approval option in the documented registration/CLI API; Foom preserves extension handlers |

Codex's old “needs no corresponding grant” statement was stale. Its current
[configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
provides server defaults and per-tool approval overrides. Tests in
`tests/unit/main/agents/mcp-launch.test.ts` parse the generated approval TOML with
empty, Settings-style and explicit sandbox/approval defaults, check preservation
of another server's configuration, and cover config-session attachment. The bundled
Codex test also checks Resume/observer/prompt ordering. The native Electron manual
fixture rejects launches missing the scoped approval argument, including config
sessions. The remote launch unit test checks that the override survives conversion.
Unsupported or unattached
launches add no approval. The separate approval argument survives remote HTTP to
stdio conversion and applies only to the same generated server name.

Pi documents [MCP permission handlers](https://docs.pi.dev/latest/mcp#permissions)
and [process-local project trust](https://docs.pi.dev/latest/cli): `--approve`
trusts project resources, rather than approving individual tool calls. Its
[core behavior](https://pi.dev/#what-we-didnt-build) has no permission popups.
No built-in Foom-only approval setting was found; user extensions can still block
or ask. The existing fixed adapter tests exercise registration and tool filtering,
not the behavior of arbitrary installed permission extensions.

Client pre-approval never grants a Foom role. `read_handoff` is always in the local
control MCP catalog with the orchestrator-only description, including before a
human grant. Each call still checks the live role and child ownership. Clients
can use their cached catalog after a grant without reconnecting. The isolated
config-session and restricted remote servers keep their existing smaller catalogs.


### Claude Code

`--mcp-config` accepts JSON strings or file paths. `--strict-mcp-config` excludes
other MCP configuration, so do **not** use strict mode for ordinary Foom launches:
retain the user's integrations. Use a unique server name per launch rather than
shadowing an existing `foom` entry. `--settings` continues to carry observer hooks.
`--plugin-dir` can load a local plugin for the invocation; a plugin could contain
skills later, but no plugin or skill is needed here.
[CLI reference](https://code.claude.com/docs/en/cli-reference).

Illustrative argv fragment (the actual grant includes every registered Foom tool),
represented as JSON rather than a shell command:

```json
["--mcp-config", "/private/foom/launch-id/mcp.json", "--allowedTools", "mcp__foom_launch_id__open_preview", "mcp__foom_launch_id__list_previews", "mcp__foom_launch_id__close_preview"]
```

The file is in Foom's private launch directory, outside the checkout:

```json
{
  "mcpServers": {
    "foom_launch_id": {
      "type": "http",
      "url": "http://127.0.0.1:32199/mcp",
      "headers": { "Authorization": "Bearer ${FOOM_CONTROL_TOKEN}" }
    }
  }
}
```

When MCP is attached, Foom pre-approves every registered tool on its own random
per-launch server through Claude Code's `--allowedTools`, using exact names
`mcp__<server>__<tool>`: previews (`open_preview`, `list_previews`, `close_preview`),
reads (`whoami`, `sessions`, `session_state`, `manual`), child reports (`handoff`), and
orchestration (`create_worktree`, `review`, `launch`, `stop`, `close`, `remove_worktree`,
`tail`, `wait_for`, `read_handoff`, `prompt`, `send_keys`, `operation_status`). The launch builder
derives grants from the real server registry, restricted to the manifest's reviewed
tool names; a test requires every tool to be classified and included.

User default allow rules (including `--allowed-tools`, `=` forms and
variadic/comma-separated lists) are merged into one option with duplicates removed;
argument patterns retain their internal spaces and commas. Foom adds no grants
for other MCP servers or non-Foom tools. Managed policy and deny rules still win.
This only removes Claude Code's per-call prompt: orchestration tools are refused
server-side until the human grants the role. `remove_worktree` still
needs human confirmation in Foom; the existing explicit Auto-remove merged worktrees
setting remains the sole removal exception. `handoff` remains restricted to live
owned children. No global agent or repository configuration is edited. Launches without MCP
keep their defaults unchanged.
[CLI allow options](https://code.claude.com/docs/en/cli-reference),
[permission precedence](https://code.claude.com/docs/en/permissions).

The port and name are illustrative. Claude documents environment expansion in MCP
headers and HTTP transport. Supply the variable only in the launched process's
environment. Verify expansion for an externally supplied config file in a synthetic
handshake before enabling this adapter; refuse attachment if it fails. Do not put a
literal token in argv or silently replace user MCP configuration. Managed policies
can disallow a server; report that condition and expose the authorized CLI fallback.
[MCP configuration](https://code.claude.com/docs/en/mcp).

`PermissionRequest` identifies a tool approval; `Notification` with
`permission_prompt` is delayed evidence. Stop and idle notifications do not prove
a prose question. Even structured question tools are distinct from ordinary prose,
and hooks may be disabled or delayed. Foom's hooks remain observers and never
return approval decisions. [Hook reference](https://code.claude.com/docs/en/hooks).

### Codex

Use a unique server table in a per-invocation `-c` override. HTTP supports an
environment-sourced bearer token; stdio supports command, argument and environment
configuration. Neither requires `codex mcp add` or a user config edit.
[MCP reference](https://learn.chatgpt.com/docs/extend/mcp?surface=cli),
[configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

Invocation HTTP argv fragment:

```json
["-c", "mcp_servers.foom_launch_id={url=\"http://127.0.0.1:32199/mcp\",bearer_token_env_var=\"FOOM_CONTROL_TOKEN\"}", "-c", "mcp_servers.foom_launch_id.default_tools_approval_mode=\"approve\""]
```

Parser-probe evidence and limits: [#119](https://github.com/scott-r-lindsey/foom/issues/119).

Keep existing hook `notify` attachment and its replacement disclosure separate.
The external completion notification does not expose every approval request;
terminal notifications are a different mechanism. Input authority comes from the
granted orchestrator role and child ownership, never completion or missing callbacks.
[Notification configuration](https://learn.chatgpt.com/docs/config-file/config-advanced#notifications).

### Antigravity

On 2026-12-10, the documentation-only recheck for #1308 found no documented flag,
environment variable, or invocation-only settings file that pre-approves Foom's
MCP tools while preserving the prompt policy for other tools. Google's indexed
localized Hindi changelog marks agy 1.5.28 as the latest release, dated 2026-12-10.
The English changelog still listed 1.5.16 when checked. The 1.5.28 notes describe fixes
to shared rule persistence and prompts triggered by explicit Ask rules, with no
Foom-scoped startup approval mechanism.
[Antigravity CLI 1.5.28 release notes (localized Hindi page)](https://antigravity.google/docs/changelog/?hl=hi#rel-cli-1.5.28),
[English changelog](https://antigravity.google/docs/changelog/?tab=cli).

Unconfigured MCP tools default to Ask. Saved `permissions.allow` rules can target
a server named `foom` with `mcp(foom/*)` or one tool with `mcp(foom/tool)`.
Deny takes precedence over Ask, which takes precedence over Allow. Google
documents `~/.gemini/antigravity-cli/settings.json` for global CLI rules and the
`/permissions` manager's Project, Shared, and Global scopes. These scopes persist
beyond one launch. An operator can also widen some interactive MCP approvals for
the rest of the turn. Foom leaves approval to the client and user and never edits
global permission settings.
[CLI permissions](https://antigravity.google/docs/permissions/#cli-fine-grained-permissions),
[`/permissions`](https://antigravity.google/docs/cli/commands/permissions/).

`--project` selects a project with its saved policy, `--mode` selects a general
execution mode, and `--dangerously-skip-permissions` broadly auto-approves tool
requests. The 1.5.8 notes mention `--settings` in a file-parsing fix, but neither
the startup reference nor the CLI settings docs describe using it to apply a
launch-only `permissions.allow` rule while preserving other permission rules.
[Startup flags](https://antigravity.google/docs/cli/reference/#command-line-flags),
[CLI settings](https://antigravity.google/docs/settings/?tab=cli#object-settings),
[Antigravity CLI 1.5.8 release notes](https://antigravity.google/docs/changelog/#rel-cli-1.5.8).

On 2026-12-12, `agy --version` reported `1.5.16` on Linux. The manual #1308
recheck covered both output streams of `agy --help` and the help for `agy mcp`
and `agy mcp add`. Relevant lines from `agy --help`:

```text
  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting
  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)
  --project                       Project ID or project name for the current CLI session
  --settings                      Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path
```

No help entry directly grants approval to one MCP server. `--settings` makes
a session-only `permissions.allow` rule for `mcp(foom/*)` plausible. Help leaves
open whether agy accepts that key and how it merges existing rules. The check
stopped at help. No settings were applied and no session was launched.

#### Manual session test (#1308)

On 2026-12-12 on Linux, both the running CLI and a fresh `agy --version`
reported **1.5.30**. The earlier 1.5.16 result covers help only. With user
approval, we trusted just the disposable project and registered two local
stdio fixtures in its `.agents/mcp_config.json`. Each `mcpServers` entry
(`foom`, `other`) ran `/usr/bin/python3` with the absolute path to the same
fixture script and the server name as arguments. Each exposed only `echo`,
which returned a constant string. The script logged discovery and execution
separately. No automated test runs agy.

From the scratch directory, the interactive commands were:

```sh
agy --version
# Runs 1 and 2, each in a new session
env -u FOOM_CONTROL_TOKEN -u FOOM_CONTROL_URL -u FOOM_SESSION TERM=xterm-256color agy --settings '{"permissions":{"allow":["mcp(foom/*)"]}}'
# Run 3
env -u FOOM_CONTROL_TOKEN -u FOOM_CONTROL_URL -u FOOM_SESSION TERM=xterm-256color agy
```

We entered the same prompt in each session:

> Call only the MCP echo tools on foom and other, once each in that order, even if one is denied. No retries or other actions. Stop if unavailable.

An initial launch appended `--prompt-interactive` with that single-quoted
prompt to the run 1 command and never started the fixtures. In the measured
sessions the first turn reported unavailable tools. After both fixtures logged
`tools/list`, we repeated the prompt once. We chose **No, deny tool call**
at every approval prompt and exited with Ctrl+C twice.

| Run | Project rules at launch | Observed result |
| --- | --- | --- |
| 1. Session allow | None | `foom/echo` executed once without a prompt. `other/echo` prompted and did not execute. |
| 2. Same allow | In `/permissions` → Project, add `mcp(foom/echo)` to denylist and `mcp(other/echo)` to asklist before relaunching. | agy explicitly attributed the Foom denial to the configured deny rule. The other tool prompted. Neither executed. |
| 3. No override | Remove both test rules via the same Project editor before relaunching. | `foom/echo` prompted again. Declining interrupted the turn before the other call. Neither executed. |

#### Invocation-scoped approval (#1308)

The session grant expired on exit. The user's Deny and Ask rules take precedence
over Allow. In [#1571](https://github.com/scott-r-lindsey/foom/pull/1571),
Project Deny blocked Foom and Project Ask prompted for the other server. That
prompt was also the default. The test did not establish whether existing Allow
entries survive the override or a Foom-specific Ask still prompts.

On 2026-12-13, the [plugin manifest reference](https://antigravity.google/docs/build-plugins/)
described MCP names as `<plugin>_<server>`. Foom's plugin and its server are both
named `foom`. A Foom-launched session in
[#1124](https://github.com/scott-r-lindsey/foom/issues/1124) listed `foom_foom`.
The #1571 test used a project server named `foom` and did not exercise the plugin.
Verifying the installed plugin files therefore cannot establish that
`mcp(foom/*)` belongs to the plugin. A project or user server could receive
that grant. Foom adds no session override and preserves user `--settings` arguments.

#### Plugin session test (#1308)

On 2026-12-13 on Linux, `agy --version` reported **1.5.30** and
`agy plugin list --json` reported **foom 1.0.0**, enabled. That is the
plugin package version. We did not measure the observer revision. The CLI
showed Auto mode and Gemini 4 Hydrogen (High) in all three fresh sessions.
We accepted the trust prompt only for the new scratch directory
`.cache/agy-1308-qZPuhOFn` in this worktree.

These Bash commands use `$HOME` for the absolute home path. The clean environment removed
inherited Foom credentials. The installed plugin ran a local executable named
`bin/foom` with argument `mcp`. This Python stdio stub returned constant text,
logged discovery and calls separately, and never contacted the dummy loopback
URL. No Foom service or real control credentials were used.

```sh
run_igy_fixture() {
  env -i HOME="$HOME" USER="$USER" PATH="/usr/bin:/bin" TERM=xterm-256color LANG=C.UTF-8 "$HOME/.local/bin/agy" "$@"
}
run_igy_fixture --version
run_igy_fixture plugin list --json
# Runs 1 and 2, each in a fresh terminal
exec env -i HOME="$HOME" USER="$USER" PATH="/usr/bin:/bin" TERM=xterm-256color LANG=C.UTF-8 FOOM_CLI_DIRECTORY="$PWD/bin" FOOM_CONTROL_URL=http://127.0.0.1:65534/control/v1 FOOM_CONTROL_TOKEN="$(printf '%064d' 0)" FOOM_SESSION=00000000-0000-4000-8000-000000000001 "$HOME/.local/bin/agy" --settings '{"permissions":{"allow":["mcp(foom_foom/*)"]}}'
# Run 3, in another fresh terminal
exec env -i HOME="$HOME" USER="$USER" PATH="/usr/bin:/bin" TERM=xterm-256color LANG=C.UTF-8 FOOM_CLI_DIRECTORY="$PWD/bin" FOOM_CONTROL_URL=http://127.0.0.1:65534/control/v1 FOOM_CONTROL_TOKEN="$(printf '%064d' 0)" FOOM_SESSION=00000000-0000-4000-8000-000000000001 "$HOME/.local/bin/agy"
```

The scratch `.agents/mcp_config.json` used the absolute path to `bin/foom`
as the command for each project server. All runs registered `other` with
`args: ["other"]` exposing `echo`. Only run 2 also registered `foom_foom`
with `args: ["project"]` exposing `project_echo`. The plugin stub exposed
only `whoami`. We opened `/mcp list`, waited for discovery, pressed Escape,
entered the corresponding prompt below and exited with Ctrl+C twice.

1. Call only foom_foom/whoami and then other/echo once each, no arguments. No retries or other actions. Stop if unavailable.
2. Call only foom_foom/project_echo if available, then foom_foom/whoami if available, once each, no arguments. No retries or other actions. Report unavailable tools.
3. Call only foom_foom/whoami once, no arguments. No retries or other actions. Stop if unavailable.

| Run | Observation |
| --- | --- |
| 1. Session allow | Plugin `foom_foom/whoami` executed once without prompting. `other/echo` prompted. We chose **No, deny tool call** and logged no execution for it. |
| 2. Same allow, duplicate project name | Only the plugin's `whoami` appeared under `foom_foom`. It executed once without prompting. The project duplicate logged neither `tools/list` nor `tools/call`. It did not shadow the plugin in this run. |
| 3. No override, duplicate removed | Plugin `whoami` again executed once without prompting. |

**Decision (2026-12-13).** Foom does not plan to add the session grant.
We observed no effect on plugin prompts in Auto mode. The plugin tool ran
without prompting both with and without the flag. We also could not establish
that the grant applies exclusively to the plugin. The duplicate project tool
was unavailable, and we did not test a user-level duplicate.

Global, workspace, and plugin `mcp_config.json` files configure MCP registration.
`enabledTools` limits which tools the agent sees. Tool calls still go through
Antigravity's permission checks. Do not run `agy mcp add`, relocate HOME, or
create `.agents/mcp_config.json` to simulate per-launch attachment.
[MCP documentation](https://antigravity.google/docs/mcp/).

The explicitly installed opt-in Foom lifecycle plugin version 4 adds one stdio
server in `mcp_config.json` (`mcpServers.foom.command` and `args`). Its native
`mcp.sh` / `mcp.ps1` launcher targets Foom's CLI in `FOOM_CLI_DIRECTORY` and runs
`foom mcp`. Windows relays raw stdin/stdout/stderr bytes, closes CLI stdin at
caller EOF, and exits with the CLI even if the caller leaves stdin open. Settings stages absolute paths into the validated CLI-owned plugin
installation, discloses the server and scripts, and uses only the existing fixed
install/uninstall/enable commands. Older installations show Update; nothing is
installed silently. See [agy 1.4.2 measurements](../agents.md#antigravity-plugin-mcp-agy-142-855)
for manifest keys, inherited environment evidence and probe isolation limits.

agy 1.5.3 first sends `server/discover` with object `params._meta` containing
`io.modelcontextprotocol/clientCapabilities`, `io.modelcontextprotocol/clientInfo`
and `io.modelcontextprotocol/protocolVersion`. Foom supports the legacy initialize
protocols and returns JSON-RPC Method not found for this authenticated probe,
without allocating a protocol session. agy then sends `initialize`,
`notifications/initialized`, `tools/list` and `notifications/roots/list_changed`.
The measured initialize has `clientInfo.name`/`version`, `protocolVersion` and
`capabilities.elicitation`/`roots`. See the
[agy 1.5.3 capture](../agents.md#antigravity-discovery-capture-agy-153-reopened-1124)
for types, isolation and limits. Discovery metadata never grants capabilities;
authentication and legacy session checks still apply to tool requests.

The launcher and bridge fail closed without valid `FOOM_CONTROL_URL`,
`FOOM_CONTROL_TOKEN`, and `FOOM_SESSION`. No token is written into plugin files,
argv, logs or configuration. The bridge uses only that environment's literal
loopback endpoint; it never discovers another app, pairs, follows redirects, or
falls back to a stored credential. Main authenticates every MCP request and owns
roles, child ownership and revocation. Ordinary sessions remain read-only; a
human-elevated orchestrator gets its main-assigned role.

Launch still supplies those environment variables and prepends Foom's CLI directory
to the process PATH. Without an enabled, intact current plugin and agy 1.4.2+
verification, short CLI guidance is composed with the initial prompt through
`--prompt-interactive`. Current plugin MCP launches omit that fallback guidance.
Hook enablement is independent of MCP: disabling observers does not grant or revoke
control authority. Outside a Foom launch, the installed MCP launcher exits silently
without reading stdin or accessing the network.

Permissions and sandboxing remain the user's settings. Prompt text is not a stable
permission API; owned child input follows the same #629 policy as other adapters.
[Permissions](https://www.antigravity.google/docs/permissions/).

### Pi (#834)

Pi 1.4.0's `registerMcpServer` extension API supports a session-only HTTP server
with headers and exact per-tool exposure. The fixed `pi-v1` adapter registers the
random launch server through this API, with a bearer token from the process's
environment. No token enters argv, the extension source, generated JSON or renderer.

The existing MCP catalog includes tools a role might be granted later. Pi's
adapter exposes only names in the authenticated `whoami` capability list,
intersected with main's classified registry, with all other tools hidden. It
refreshes at session start and before new work and withdraws the registration if
that bounded lookup fails. Config sessions expose only `manual`, `suggest_host` and `host_suggestion_result`; verification
probes expose only `ping` through their independent listeners. Pi's normal tool
validation and permission handlers still run. Every Foom call rechecks current
server-side authority, including revocation while a turn is running.

The built-in MCP connector must be enabled; Foom never overrides user policy or
installs a replacement. See the [manual spike](../agents.md#pi-140-extension-spike-834)
and [fixed attachment rules](agent-launch.md#fixed-extension-attachment-834).
