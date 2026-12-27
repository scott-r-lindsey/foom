# Agent Launch

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/settings.md).

## Agent discovery and launch

The [agent plugin format v2](../agent-plugins.md) parser (#430) supports offline
validation. #431 adds the generic launch
engine for v2 config plugins: fixed discovery, conditional ordered argv,
private MCP data files, prompts and preview grants, argument and environment
bypass, resume and attention rules. Hooks/health and setup are implemented by #432/#433. Claude (#434), Codex (#435), Antigravity (#436) and Copilot (#410) use the same v2 engine through bundled build-locked manifests.

**Today:** `src/main/agents/agents.ts` provides a main-only `AgentService`, following the worktree service's integration boundary. `scan()` resolves PATH with the account's login shell (`-ilc`, a fixed printf program with NUL delimiters), then probes explicitly enabled providers with bounded `--version` and `--help` calls. The enablement map is required; absent keys mean disabled. Settings configuration updates the service's saved map, and a launch rescan after provider-registry invalidation uses that same map. Disabled providers retain PATH-only discovery without CLI or setup probes. It retains full version strings. Shell failures report a warning and use inherited PATH; Windows uses inherited PATH and native executables. Relative and empty PATH components are ignored. Windows batch/PowerShell wrappers are not executed through a command shell; installations exposing only those wrappers currently need a native executable on PATH.

Local login-PATH callers share one in-flight shell probe and reuse a successful
result for up to one minute. A different account shell, home, inherited PATH
or SHELL starts a new probe. Settings and Environment publications invalidate
it. A cancelled caller can return immediately while other callers finish the
bounded probe. Failed probes fall back to inherited PATH and retry on demand.


Stable Claude Code releases at or above 2.1.284 and Codex releases at or above 0.155.1 enable hooks only when help includes the complete `--settings` or `-c` flag respectively. There is no maximum version. Unparseable versions, prerelease/custom suffixes, missing flags, failed probes, disabled hooks, and an unavailable receiver use output evaluation. Calling `scan()` again replaces discovery results. Codex receives `--no-alt-screen` only when its help lists the complete flag, independently of hook support or the hooks setting. Inline output stays in normal scrollback for wheel scrolling and evaluator tails; a failed or unsupported probe leaves launch arguments unchanged. Launch uses a resolved executable and argument array through a terminal creation capability (including the asynchronous utility-host client), with the resolved PATH added to its scrubbed environment. Local shell, agent and child launches check membership against fresh local Git
listings independently of SSH host discovery (#1612). All launch paths authorize any valid selected checkout in the registered repository, including external and detached worktrees. Main captures the canonical checkout identity before confirmations or agent scanning; the agent service revalidates it after hook preparation, immediately before spawning. Shells revalidate immediately before spawning too. Validation checks current Git membership and common Git directory, rejects redirected, bare, locked and prunable worktrees, and detects replacement during confirmation. The identity is a main-only launch capability; IPC never copies it from renderer requests. All checkouts permit multiple sessions. Sidebar, New worktree and legacy agent launch paths use a main-owned confirmation before launching an agent alongside any running agent in that checkout. Shells and exited agents do not trigger the warning. Cancellation creates no session. Main grants the shared-launch capability only after checking for active agents under the launch lock; renderer-supplied flags cannot bypass confirmation. Launch and removal locks cover confirmation and spawning. Repository registration is reserved before any asynchronous launch or worktree creation, including legacy launch IPC. Repository removal in both the sidebar and Settings refuses pending operations and tracked sessions; its exclusive guard spans confirmation and deregistration and blocks new launches until it settles. Each session retains independent hooks and verdicts.

Login-shell reads share `src/main/login-shell.ts`: stdin is ignored and Unix
reads start in a detached session, without Foom's controlling terminal (#626).
Both PATH discovery and environment import retain their five-second deadline and
256 KiB limits per output stream. Timeout, excess output and shell exit kill the
Unix process group, including background descendants holding output pipes open.
Windows readers continue to use the inherited environment without a login shell.

Normal agent `--version` and `--help` discovery uses this same bounded reader
(#898): ignored stdin, a detached Unix session, five seconds per call and 256 KiB
per output stream. Deadline, overflow and executable exit kill the Unix process
group with SIGKILL, including descendants that ignore SIGTERM or hold pipes open.
Failed reads retain the existing discovery fallback and do not strand the scan
of other providers. Help-token discovery reads stdout followed by stderr (separated
by a newline), including ordinary nonzero help exits (#1187). Local discovery,
config-owned verification probes and remote host discovery use this rule within
their existing per-stream limits; timeout, cancellation, signal termination,
spawn, malformed UTF-8 in either help stream and output-limit failures still
discard the read. Version discovery retains
stdout-only parsing and requires a successful exit. This enables Antigravity's
`--prompt-interactive` gate when agy writes help to stderr, including initial child
prompts and the fixed new-config-session greeting.

### Launch environment (#215)

`src/main/setup/environment.ts` owns Environment settings. `environment.json` in user
data holds an All sessions list and optional lists keyed by provider ID;
missing provider lists are empty, and no provider slots are inserted on save; secret values are stored only as
`safeStorage` ciphertext, never in `settings.json`, and Linux's `basic_text` fallback
counts as unavailable, so secrets are refused there. Loading drops invalid rows and
secrets that cannot be decrypted. Replies carry names, plain values and null for saved
secrets; error messages name variables, never values. Environment status never
probes the keychain. Loading stored secrets checks availability once for the load;
saving new or changed secret values checks once for the write. Unchanged ciphertext
is reused on unrelated edits. See [keychain access](settings.md#environment-keychain-access-717).

Each launch is built in layers, each overriding the previous: the inherited
environment (scrubbed of `npm_*`, `ELECTRON_*`, `FOOM_*` and `CLAUDECODE`), All
sessions, the agent's own list, selected bounded manifest launch entries (#636),
then Foom's reserved variables (control, hook and session variables). Shells get All sessions only. Main validates every variable again
at launch. Names match `^[A-Za-z_][A-Za-z0-9_]*$` and compare case-insensitively on
Windows, where a layer reuses the inherited spelling. `FOOM_*`, `CLAUDECODE`, `TERM`,
`COLORTERM` and `TERM_PROGRAM` are reserved; `LD_PRELOAD`, `LD_LIBRARY_PATH`,
`DYLD_*`, `NODE_OPTIONS`, `ELECTRON_*`, `BASH_ENV`, `ENV` and `PROMPT_COMMAND` are
refused in any case. Values are literal (no expansion), at most 4096 characters, with
no NUL. `PATH` only prepends absolute directories: Foom's CLI directory, then the
agent's, then global, then the login PATH. Proxy variables must be `http://`,
`https://` or `socks5://` URLs; an empty value turns an inherited proxy off. A URL with
user information is always a secret. When any proxy is set, `NO_PROXY` and `no_proxy`
keep every existing entry and gain `localhost,127.0.0.1,::1`. Session snapshots list
the names Foom set, never values. Every secret value and URL credential (the password,
or a lone user name, which may be a token) is added to `prepareTail` redaction and kept
until quit, since running sessions keep replaced secrets. Import previews mask saved
secrets entirely. Import from login shell runs one fixed `-ilc` printf program
with NUL delimiters for the proxy and certificate names only (Windows reads the
inherited environment); values stay in main until the user picks names.

POSIX observers use `curl --noproxy '*'`. Windows observers pass `-NoProxy` on
PowerShell 6+ and set an empty default proxy on 5.1, so hooks reach the loopback
receiver behind any proxy. Current observer versions and lifecycle ownership are
defined in [Execution](execution.md#stable-codex-hook-health) and
[Antigravity plugin ownership](execution.md#antigravity-plugin-ownership).

`setHooksEnabled(false)` disables hook attachment for subsequent launches. A main-process integration supplies a fresh `AgentHooks` binding per launch, with a Claude stdin adapter command, a Codex argv adapter command, session credentials, and a cleanup callback. Claude settings attach prompt, tool, Stop, PermissionRequest, and Notification observer hooks as inline JSON in `--settings`; Codex 0.161+ receives stable lifecycle definitions and keeps `-c notify=[...]` until completion hooks are observed working. Older supported Codex versions receive notify only. No settings files are created in the user's HOME or workspace. Codex notifier fallback attaches per launch without a warning or confirmation. Confirmed lifecycle hooks remove that override on later launches. `release(terminalId)` must be called on exit/kill to revoke credentials and free the worktree; `dispose()` releases all bindings during shutdown after terminals are stopped. Spawn failures clean up immediately.

`src/main/workspace/workspace.ts` exposes the public API through the internal
`workspace-context.ts` coordinator, which connects these services in main.
Feature methods live in `worktree-launch.ts` (discovery, setup,
shells, agents and resumes), `sidebar-commands.ts` (inventory, sidebar commands,
checkout creation/removal, config sessions and probe credentials), and
`orchestration-commands.ts` (roles, child launches, terminal events and ordered
evaluation). Each module has a narrow capability type
in `workspace-capabilities.d.ts`; the coordinator retains shared locks and owner wiring.
`workspace-types.d.ts` declares dependencies and feature method signatures.
The coordinator scans once and reuses the result until a refresh, starts the hook receiver on the first launch that attaches hooks, and closes it after terminals stop on quit. `src/main/agents/providers/hook-launch.ts` writes each launch's adapter script to its own `mkdtemp` directory (mode 0700), registers receiver credentials under a random key, and maps that key to the terminal ID once it exists (`AgentHooks.bind`). Exit, kill, and shutdown release the launch: credentials are revoked, the directory is deleted, and the worktree is free again. Antigravity uses a separately installed opt-in observer plugin; only its Foom launches receive fresh hook credentials. Preflight's settings reach the workspace through `configure`: the hooks setting calls `setHooksEnabled`, and launching an agent that preflight turned off is refused. Launched agents and worktree shells appear immediately in stable repository groups on the board. Board, sidebar config and restored Codex sessions attach the notify fallback without notifier consent. Stored legacy `codexNotifierAcknowledged` values are ignored.

### Main-owned child review steps (#690)

Opt-in orchestrator-owned review loops use the same provider launch engine and
validated conversation IDs. The author retains its terminal ID; resumption drains
the old evaluation queue, removes the exited host screen, resets execution and
launches a fresh PTY with the captured conversation and fixed quoted review brief
in argv. Reviewer launches use the same checkout sequentially with fresh ordinary
child grants. Main rechecks cancellation and ownership immediately before spawn.
Main-owned loop presentation metadata is written with each row before its first
session save, so a crash during launch cannot restore a loop participant as an
ordinary running session. No global provider config or running-PTY input is used.

## Workspace feature capabilities (#768)

`workspace-capabilities.d.ts` declares independent feature contracts without importing
the coordinator. `workspace-feature-wiring.ts` builds each feature's dependency
slice and live views of coordinator-owned state; feature functions bind to these
capabilities rather than the coordinator. `workspace-orchestration-host.ts` adapts the
orchestration host, including PR adoption under the shared repository and branch
reservations. Canonical checkout leases are shared by launch preparation, restart,
Close and every removal route. Nested calls borrow a live main-only lease, so
mutable branch metadata cannot make those operations overlap; see
[checkout holds](worktrees.md#close-presentation-and-retained-cleanup-1048).
The context still owns those reservations, terminal queues, launch
cancellation, owner initialization and shutdown order behind the unchanged
`workspace.ts` facade.

OpenCode's bundled manifest (#824) uses `--standalone`, Foom-assigned `ses_` UUIDs,
and `--session` for resume. `OPENCODE_CONFIG` selects per-launch event observers;
`OPENCODE_CONFIG_CONTENT` merges per-launch MCP and exact Foom tool grants. Source
files contain only an environment token reference. All are revoked/removed on
release. Former same-ID config sessions remain dormant for explicit Resume; see
[provider compatibility](providers.md#bundled-opencode-824).

### Fixed per-launch extension attachment (#834)

The v2 engine may select `launch.extension` when a measured API is available and
its hook channel or MCP is attached. It writes only the selected application-owned
versioned module and nonsecret launch data in the private launch root, passing
`{extensionFile}` as a whole argv value at the MCP stage. The same file handles
hooks and tools without duplicate loading. Hook-only, MCP-only and combined
launches share cleanup and independent credentials; disabling hooks does not
remove authorized MCP. No extension file is written when neither is selected.
The existing private-file checks, revocation and disposal own these files too.
See [extension schema](../contracts/agent-launch.md#fixed-extension-attachment-834).

## Per-child model and effort (#853)

Orchestrator `launch` accepts optional `model` and `effort`; `review.model` and
`review.effort` select the sequential reviewers independently. Omission retains
Settings → Agents defaults (#535). Author fixes reuse the author's requested
selection. These fields never accept extra arguments or config expressions.

Main validates both author and reviewer selections before reserving a launch or
spawning discovery/agent processes. Values are 1–64 ASCII characters matching
`^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,63}$`: no leading hyphen, whitespace or equals.
The loaded manifest must declare the corresponding selection template, otherwise
`unsupported`; a value outside its declared list returns `invalid_request`.
Effort always has a fixed manifest enum. Model values may be constrained by a
manifest list; otherwise any well-formed token is accepted. There is no additional
Settings model allowlist.

The main-only argument builder replaces all matching default selectors by the
manifest's flags (separate, equals and attached one-letter short forms). Config
selectors replace only the exact declared key, preserving other `-c` values.
Manifest `launch.valueFlags` declares other single-value options; selector flags
also own their following value. The replacement scan preserves those values even
when they look like selectors (for example a Claude system prompt containing only
`--model=opus`). Other defaults retain their order and bytes; Settings is never
rewritten.
Existing bypass-default refusal remains, and bypass inspection still checks the
final expanded argv and environment before spawning. Requests cannot supply flags,
templates or arbitrary extra argv. The provider may still reject a model/effort
combination it does not support.

Session metadata exposes `selection: {model?, effort?}` and persists it as the
requested values, not proof of the provider's actual model. `session_state` and
`sessions` let the parent verify the request alongside handoffs. Reviewer state
retains its own requested options; restored review participants remain dormant.
See the [manifest selection contract](../contracts/agent-launch.md#child-model-and-effort-853).

## Remote agent phase 2 (#755)

Phase 2 binds one locally authorized checkout to one pre-existing remote
repository/worktree using explicit main-only developer flags. The local
orchestrator owns remote children; the headless remote host owns their PTYs and
runs discovery against its own CLI installations and login environment. There is
no remote Foom UI, file synchronization or credential copying.

The remote child grant exposes only `handoff`, `manual` and a sanitized `whoami`.
Its identity is a fresh opaque per-launch alias, never a hub terminal ID or parent
ID. Local `whoami` and parent-facing terminal IDs are unchanged. Filesystem preview
and fleet/repository tools are refused with a fixed phase-2 restriction reason;
host-aware placement (#756) does not widen the remote child's tool authority.
Registered-host review loops (#942) use bounded host HEAD/dirty snapshots and
the host-bound forge observations. Each reviewer and author resume carries pinned
HEAD/digest evidence, checked on the host after preparation and immediately before
PTY creation. Reviewers retain the same three restricted tools and opaque per-launch
identity as remote authors. Developer spike mappings and detached remote review
checkouts still refuse with `remote_review_unsupported`. Ordinary registered remote child PR/check observations use the
[host-bound tracker](../contracts/forge-tracking.md#registered-remote-checkouts-940).

Remote hook and control endpoints terminate on private Unix sockets. A local
stdio MCP adapter talks to the remote endpoint; only bounded, versioned, validated
messages cross the SSH stream. A validated internal MCP handshake notification
updates the hub connection status without adding a child tool. Main keeps the actual child grant and dispatches
relayed calls through existing authorization and handoff validation. Remote
credentials are independent random per-launch capabilities, revoked on failed
launch, exit, removal and shutdown. Neither those endpoints nor remote processes
receive the daemon's terminal takeover ID or hub control credentials.

Use all five flags together:

```text
--remote-agent-spike=SSH_ALIAS
--remote-agent-artifact=/absolute/path/to/matching/foom-host
--remote-agent-local-checkout=/absolute/local/authorized/checkout
--remote-agent-repository=/absolute/remote/clone
--remote-agent-worktree=/absolute/remote/worktree
```

The local checkout remains the parent's authorization and forge coordination
record. The remote clone/worktree must already exist; Foom does not create,
synchronize or infer it. Only an owned child targeting that local checkout is
routed remotely. The parent itself and other checkouts stay local. Remote
processes inherit the host's environment and login PATH; hub Environment settings
and saved secrets are not copied. Both remote Git membership and local checkout
identity are revalidated around preparation. The host prepares without spawning,
then waits for main's final live-ownership/checkout authorization before starting
the PTY. Cross-host checks are not an atomic filesystem transaction or sandbox.

Resume uses a fresh remote launch and credential, with the captured conversation
ID. In this restricted phase, human Resume/New conversation for a remote row
retains its live local parent after rechecking ownership and child capacity;
local human relaunch behavior is unchanged. Taken-over/orphaned remote rows and
missing mappings cannot launch parentless or silently fall back to local. Remote
rows are marked in session storage; [profile-scoped persistence](hosts.md#persistent-remote-sessions-757-pr-2) reattaches existing PTYs across hub restarts.

Antigravity needs the opt-in observer version 4 on that host for Unix-socket
hooks. In a remote shell, run the matching cached `foom-host --stage-plugin agy`
to stage reviewed assets, then explicitly run `agy plugin install PATH` with the
printed directory. Staging does not install or change global configuration.
Missing, older or disabled plugins retain screen evaluation. Claude and Codex
attach their manifest hooks and private stdio MCP config per launch. That config
forwards only the endpoint socket and control token by environment variable name
(Codex `env_vars`, Claude `env` references), never credential values in files or
arguments. Codex keeps
its notifier fallback; remote health observations are invocation-local and never
change hub/local CLI hook trust observations.

Remote model/effort selections use the same validated manifest argument replacement
before relay; effective launch flags and requested selections remain in local session
metadata. Pi's fixed remote extension and OpenCode's generated context-event module use the
private Unix endpoint (#939). Pi registers the host helper as a session-only stdio
MCP server; OpenCode receives invocation-only plugin config and a local stdio MCP
server in `OPENCODE_CONFIG_CONTENT`, with exactly the three remote child grants.
Hooks Off retains MCP independently. New OpenCode conversation IDs keep their
manifest `ses_` prefix; both agents use manifest prompt, resume and declared
model/effort selections. Private modules, context/config and CLI files share
endpoint cleanup and revocation on preparation/start failure, exit and removal.
Config providers remain unsupported remotely and fail with the listed
`remote_agent_unsupported` reason before allocating launch credentials. Remote Antigravity keeps Unix-socket hooks and CLI handoffs; its local
loopback MCP bridge stays inactive, with prompt guidance retained. No hub endpoint,
credential or identity is supplied to activate it.


Phase-2 launches record their actual `placement` at spawn: `{kind: "local"}` or
`{kind: "remote", host: SSH_ALIAS}`. Launch operation results and parent-facing
session state expose this value; session storage retains it across startup mapping
changes. A saved local session resumes locally even when its path now matches a
remote mapping. Remote rows reattach through profile-scoped recovery after hub restart; closing
one still reconnects to clean up its remote process and launch assets.

Launch diagnostics use the fixed `launchReasons` codes available with `whoami({errors: true})` in
[the control contract](../contracts/control-mutations.md#launch-failure-reasons).
Main logs one bounded code-only failure line. Remote output, stderr, paths and
provider text never select or enter a diagnostic message.

## Registered-host children (#756)

Ordinary host-aware child launches use a main-only registered-host checkout
capability instead of developer mappings or a shadow local worktree. The opaque
hub checkout key is distinct from the remote path and host. Local Git validation
is replaced only for that capability by remote membership/identity checks; local
launches retain their existing checks. The expected remote creation identity is
sent as a digest, never a terminal ID. Registration and live parent ownership are
rechecked around preparation and before start. Resume under the same live parent
uses the same host capability and fresh credentials, never a local fallback.
Remote inventories and host resource observations are described in [Hosts](hosts.md).

## Child validation wrapper (#1320)

Child orientation names `foom-slot` for heavy validation. The local console
directory and the registered host's per-launch bin directory supply it on
PATH. See [heavy validation slots](hosts.md#heavy-validation-slots-1320) for
the executable, queue and per-machine limit.

## Human machine launches (#1024)

Machine-row agents are human-owned terminals outside Git repository control.
Main resolves the installed local CLI or requires the registered host's ready
agent observation, then uses the user's saved defaults. The remote host resolves
its own executable and login environment. These launches add no permission arguments unless Settings selects a level. They carry no child prompt or control grant. Local
launches reuse ordinary per-launch hooks and bypass consent; the remote plain CLI
launch attaches no MCP or hook assets. Evaluation remains local. Repository placement uses the selected machine's checked main checkout;
existing remote worktree launches retain profile provenance and identity checks.

### Local host setup agent (#1263)

The explicit **Start agent** action in Settings › Hosts uses the human-owned
local machine launch with ordinary defaults, hooks, environment and attention.
Main selects the enabled, installed provider and builds a fixed brief with the
registered SSH target, code folder and selected repositories' validated origins.
Before dispatch, main runs a fresh strict SSH connection check in the
registration's queue with multiplexing disabled. Only that check can authorize
the local setup launch. Main passes the brief as one initial-prompt argument through the provider manifest.
The agent uses the user's SSH client and credentials. Foom adds no credentials,
forwarding, repository control grant or remote agent dependency. Foom never
interprets the agent's output as setup instructions or observations.

Setup binds Start to the displayed registration and code folder. Main checks
both before origin lookup and before dispatch. A committed folder change
invalidates the earlier selection even if the folder is later restored.
Main also revalidates the repository
selection, enabled agent and initial-prompt capability before spawn.
A local launch can refuse during
discovery, provider or hook preparation, permission admission, bypass
confirmation, or terminal startup. Host setup projects a closed refusal code to
the requesting dialog. Provider text, paths, credentials and underlying process
errors stay private.

### Settings installation on hosts (#1070)

A registered host's Antigravity card may explicitly offer Install plugin. Main's
trusted confirmation discloses the host, CLI-owned global plugin change and fixed
staging/install steps. The host recipe uses the same reviewed stage handler as
`foom-host --stage-plugin agy`, then invokes resolved `agy plugin install` with its
printed directory. It refuses a present or unknown plugin inventory, runs only
in a human-owned recipe terminal, and adds no hub credentials or control authority.
This extends the opt-in Settings exception to registered hosts; it permits no
direct agent-config writes or silent installation.
This action requires exact daemon/artifact build equality with the approving
desktop, rather than accepting a different protocol-compatible build. A mismatch
refuses with `remote_artifact_mismatch` before recipe dispatch. This binds the
daemon's bundled plugin assets (staged by its own executable) to the reviewed
desktop build; the fixed recipe-step digest alone does not bind asset contents.

## Per-launch permission levels (#1078)

Settings → Agents → Global can set **Ask**, **Workspace** or **Full access**
for an agent whose manifest declares the levels. Machines can override the
Global value for one registered host or This computer. Agent default sends no
permission arguments. Machine overrides are profile-only and removed with the
host registration. Foom never reads or writes the agent's own configuration.

Main resolves the choice for the destination at each new spawn, including
conversation resume, and checks the captured choice again at dispatch. A remote
reattach keeps the original launch's label and makes no permission decision
for the existing process. Profile and provider identity changes never replay
approval. A Full access choice requires the trusted bypass acknowledgement for
that scope and the current provider/disclosure identity. Changing the provider
requires returning to Settings and selecting Full access again. Existing bypass
default consent grants no child permission.

The manifest owns literal arguments and conflicting option matchers. A selected
level refuses conflicting default arguments instead of deleting them or relying
on argument order. Remove the permission options from Global default arguments
before using the selector. This includes existing Codex bypass defaults,
aliases recognized by its bypass matchers, `--profile`, and root `profile`
config overrides such as `-c profile=team`. Codex 0.167.0 rejects that legacy
config key at startup.
A managed launch also refuses other known bypass arguments or bypass environment
settings. The remote host expands the same bundled declaration against its own
installed CLI discovery facts.
An unsupported installed version refuses the selected level before spawn.

Codex CLI **0.167.0** spelling and precedence were reviewed on **2026-11-25**
against [the interactive and resume CLI](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/cli/src/main.rs)
and [core permission selection and requirements](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/core/src/config/mod.rs).
The CLI passes explicit sandbox and approval switches as runtime overrides,
including on resume. The explicit sandbox selects legacy sandbox settings over
ordinary named-profile selection. Session flags override ordinary config
values, as also measured for network and writable roots in
[the Linux spike](https://github.com/scott-r-lindsey/foom/pull/1321).
Managed requirements can constrain or reject these settings. Interactive
approval behavior and non-Linux sandbox behavior were outside the spike.
The tile and `session-state` report the level Foom requested through argv.
A missing level means Foom sent no managed level. Foom has no observation of
the host's effective provider policy.

- **Ask** requests workspace writes, no sandboxed network, and user approval
  on request.
- **Workspace** requests checkout writes and network access with approval off.
  Its additional writable roots are empty. Git fetch and commit are blocked
  because they must write protected Git metadata, including the per-worktree
  `FETCH_HEAD` or index on linked checkouts. Foom grants neither Git directory
  and provides no workaround. The spike found that granting a Git root could
  make hooks and config writable for later unsandboxed Git to use. It also
  found validation and pre-commit fixture failures in Workspace. Workspace is
  opt-in.
- **Full access** requests danger-full-access and approval off, subject to
  managed requirements. Child launches may receive it only through this
  Settings choice. Main substitutes Workspace for a configured Full access
  level on a reviewer launch or resume, including on a registered host. This
  uses the manifest's Workspace arguments and needs no Full access
  acknowledgement. If Workspace is absent or unavailable, launch fails.
  Other bypass arguments and environment values still refuse before spawn.


### Reviewer handoff in Workspace

Codex CLI 0.167.0 source, checked 2026-11-25, places local HTTP MCP requests
in the Codex MCP runtime and launches local stdio MCP servers as child processes
of that runtime. Foom uses HTTP MCP on the hub at `127.0.0.1`. On a registered
host it uses a stdio helper that connects to Foom's private per-launch Unix
socket on that same host. MCP therefore remains available on both paths, subject
to provider and managed policy and the existing live reviewer grant.
[Codex MCP transport](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/codex-mcp/src/rmcp_client.rs)
· [Codex stdio launcher](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/rmcp-client/src/stdio_server_launcher.rs)

The CLI fallback runs as a sandboxed shell command. On Linux, Workspace's
enabled network policy keeps the host network namespace, so the local CLI
can reach the hub's loopback HTTP endpoint. The registered Linux host's
helper reaches its private filesystem Unix socket. On macOS, the ordinary
network-enabled Seatbelt profile permits the local loopback HTTP path.
Direct CLI access to the registered macOS Unix socket depends on the
effective socket policy. Windows CLI loopback and helper execution were
unverified. Use MCP when the CLI endpoint is unavailable. Managed
network, filesystem or MCP policy can constrain these paths. Fixture tests
exercise the Foom transports and arguments without running Codex.
[Linux namespace policy](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/linux-sandbox/src/bwrap.rs)
· [Linux socket policy](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/linux-sandbox/src/seccomp.rs)
· [macOS Seatbelt policy](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/sandboxing/src/seatbelt.rs)

Review reproductions inherit the Workspace sandbox. Reviewers can use the
permitted checkout and network operations and report tests that could not be
reproduced for lack of permissions. Git metadata stays read-only. The handoff
uses the existing child capability and lifetime.
