# Providers

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/settings.md).

## Agent provider registry and manifest approval (#407)

The heading is retained for existing links; config manifests no longer require approval.

`main/agents/providers/provider.d.ts` declares the single `AgentProvider` contract.
Claude, Codex, Antigravity, GitHub Copilot, OpenCode and Pi register through the build-locked bundled manifest loader. The bundled loader uses the same strict parser and immutable v2 engine as config providers; JSON cannot claim its origin. See [bundled delivery and compatibility](../contracts/agent-compatibility.md#bundled-manifest-delivery-434) for digest/version rules, unchanged settings/consents and observer ABI differences. The shared engine owns discovery gates, launch argv, MCP attachment, observer selection and hook payload reduction. The launch features use capability metadata rather than comparing
agent IDs. Shared built-in policy metadata is browser-safe. Main emits generic observed-health and notifier-selection facts to the renderer; config manifests cannot grant themselves build provenance. Agent identities can now be strings, but runtime IPC accepts only IDs in
main's current loaded provider registry. Config providers cannot register a
built-in ID or duplicate another provider. Built-in orchestration restore checks
remain unchanged. v2 config plugins may declare restore capability, but a grant
still requires persisted human orchestration provenance and matching repository
identity, an installed, valid provider and supported per-launch MCP.

`shared/agent-plugin-parser.ts` validates the [version 2 format](../agent-plugins.md)
from `unknown`, rejecting version 1 with the fixed migration diagnostic
`Agent manifest version 1 is no longer supported; use version 2 (see README.md)`,
any other version with `Agent manifest version must be 2 (see README.md)`,
and unknown keys at every object boundary, including capability,
script, environment and network-reference fields. Manifest rules use the shared
`boundedRegex` implementation used by built-in rules. Manifest argv uses fixed,
field-specific substitutions and argument arrays; expanded values are never parsed
again. Discovery probes are fixed and bounded. Executables use the existing PATH
resolver and platform wrapper restrictions. Foom fetches nothing for config plugins. Bundled manifests alone may declare the
explicit-click vendor installers described in [Hosts](hosts.md#vendor-agent-installers-1071).

The config service creates and watches `agents/`, resubscribing when it is replaced.
It considers at most 50 matching direct JSON filenames per directory scan. Reads
use the same contained-directory and descriptor-bounded 64 KiB policy as config
settings. Missing, unsafe or malformed manifests never enter the active registry,
so they cannot launch even discovery probes; invalid manifests appear as rejected
cards and in Settings → Foom config with fixed paths/reasons. A valid manifest enters the
registry on the scan that reads it, with no approval step (#539): agents already
run as the user, so approval guarded one door among many. Older profiles may still hold
`agents/<id>.json` entries in `themeDigests`; they are ignored.

Registry revisions invalidate both workspace and agent-service discovery caches.
Each config provider captures a main-only byte-validation callback. Discovery checks
it before probing. Disabled providers retain their cards without running this
validation or probes. Launch validates when it starts, after hook preparation and
again immediately before spawning. A validation failure during discovery or
launch reports that the provider changed and requires another scan.
Worktrees and same-user processes remain outside an isolation guarantee. Running sessions keep their launch-bound
hook extractors after a file change. Config sessions receive no repository control
grant. Supported config-session launches receive a separate config-session MCP
attachment with fresh per-launch credentials and only `manual`, `suggest_host` and `host_suggestion_result`; it
has no repository, session, worktree, preview or orchestration authority and is
revoked on exit. Config agents inherit All sessions environment settings; the
per-agent Environment editors accept bounded valid provider IDs, including config
providers, through the shared editor and persistence limits below.

The hook receiver captures the loaded mapping at registration. Fixed top-level
extractors discard all other fields, validate and pin conversation identity, and
emit only a bounded `plugin:<id>:<event>` signal plus the existing enumerated action.
Unknown events are inert. The launch supplies the same private fixed stdin/argv
adapter, loopback token and cleanup lifecycle as built-ins. Neither templates nor
hook output can request capabilities, execute code inside main or obtain secrets.
Terminal content stays in the existing local evaluator.

Session metadata marks config-agent origin. A missing or invalid provider retains
its dormant conversation row across restart; syntactic ID validation and that marker
grant no launch authority. Resume still resolves a loaded provider and revalidates
the checkout. Merged cleanup retains a recorded
agent conversation even while its provider is unavailable.

### Consolidated agent settings (#409)

Settings → Agents and preflight's Agents step share the provider-driven card view.
Discovery includes display-only provider name, badge, executable, resume support,
plugin source and declared bypass flags. Config status separately reports rejected
manifests without probing their executables.

Agent enablement, default argv and environment lists accept bounded syntactically
valid provider IDs; those values grant no discovery or launch authority. Environment
keeps at most 100 lists across provider absence, including encrypted secret values.
The same editor serves global Environment and individual cards. `agentHooks` is a
profile-only boolean map: an explicit false selects screen rules for that agent,
and the global hooks switch takes precedence. Preferences apply on future launches,
without notifier consent. Default arguments save on blur through the
existing main-owned bypass disclosure and acknowledgement.

Disabled agents remain configurable: discovery resolves their executable on PATH
without running CLI discovery or setup probes. Agent cards show last-known discovery; explicit reload and config changes refresh it. Global enablement is independent of local installation.
Enablement changes invalidate workspace discovery caches.

### Bundled Antigravity plugin MCP (#855)

Antigravity's explicit opt-in lifecycle plugin version 6 includes a stdio MCP
launcher. The generic setup inventory/fingerprint check must report installed,
and discovery must verify agy 1.4.2+, before launch reports MCP attached and omits
CLI fallback guidance. Absent, disabled, outdated or damaged plugins retain the
CLI route. Hook enablement is independent of the inherited control grant.
Settings keeps the same fixed installation, enable and removal arguments, with
MCP included in the trusted disclosure. The changed provider identity requires fresh
bypass-argument consent; historical consent pins are retained unchanged. See [attachment](../contracts/mcp-attachment.md#antigravity)
and [measured evidence](../agents.md#antigravity-plugin-mcp-agy-142-855).

### Pi (#823)

Pi ships as a locked v2 manifest and appears in the shared Settings → Agents
catalog. Pi opts in to bounded active screen sampling so its continuously redrawing
spinner can establish Working. Pi 1.4.0 exposes code extensions rather than command hooks; Foom attaches its
fixed per-launch observer when `--extension` is advertised, retaining screen rules
as fallback. New conversations
receive a Foom-generated UUID through `--session-id`; Resume uses `--session`,
and pasted `pi --session <UUID>` commands are recognized. `--approve` and `-a`
trust project-local files and require the normal bypass disclosure.

Pi 1.4.0 has no declarative per-launch MCP config flag. Foom instead selects the
fixed `pi-v1` extension ABI through the generic v2 `launch.extension` block. It
writes reviewed, versioned extension bytes and nonsecret attachment data into the
private launch directory and passes the whole generated path through `--extension`.
Manifest authors can select the same fixed ABI, never supply source, module paths
or integrity hashes. No Pi-specific provider module or agent-ID branch exists.

The extension registers Foom's random launch server with Pi's session-only
`registerMcpServer`. The adapter reads the authenticated `whoami` capability list
at session start and before new work, intersecting it with classified Foom names.
It hides tools by default and exposes only currently granted names (`manual`, `suggest_host` and `host_suggestion_result`
for config launches, only `ping` for verification probes). Calls keep Pi's normal
tool validation and permission handlers and Foom's authoritative role checks.
Resume supports orchestration restoration when the measured extension flag and
version gates pass. Bearer credentials stay in the launch environment and Pi's
in-process registration; attachment files, argv and renderer contain none.

Pi's built-in MCP connector must be enabled. A user-installed replacement or user
policy disabling the connector can refuse attachment; Foom does not change that
policy or install a connector. Extension/disabling flags are reserved in Foom's
default arguments so defaults cannot replace its attachment. No global or project
Pi files are read or written by Foom. See [measurements](../agents.md#pi-140-extension-spike-834).

Existing settings keep their explicit keys; absent Pi settings use the
normal disabled/empty-default behavior without rewriting the profile. Pi uses the
shared provider/disclosure-bound bypass consent: a legacy `pi: true` acknowledgement,
a custom provider identity, or an identity for an older manifest cannot authorize
`--approve` or `-a`. Cancelling disclosure saves no new consent; approving a single
launch does not grant persistent Settings consent.

Saved rows from a former `agents/pi.json` provider retain `providerOrigin: config`
and their conversation IDs alongside unrelated saved sessions. The shared
former-config migration keeps those Pi rows dormant, excludes them from automatic
launch and grants no orchestration role or authority. Explicit Resume resolves the
bundled provider and uses fresh launch bindings.

### Bundled OpenCode (#824)

OpenCode joins the build-locked v2 catalog and provider-driven Settings cards.
Discovery runs only the fixed help/version probes; the v2.0.32 minimum and
`--standalone`, `--session`, `--prompt` help tokens gate hooks, MCP and initial
prompts. Launch always selects a private standalone server on supported versions.
Hooks use the generated context-event module ABI, not a provider implementation or
user-supplied script. MCP config and exact tool grants are per launch. See the
[measurements and limitations](../agents.md#opencode-v2032-824).

The bundled ID `opencode` takes precedence over a former `agents/opencode.json`:
config status reports a reserved-ID rejection in Settings → Foom config, while
the bundled Agents card remains available; Foom never rewrites or deletes the file. A full renamed copy can coexist as an
ordinary config provider. Enablement, defaults and environment remain keyed by
ID, so existing `opencode` preferences apply to the bundled provider (newly reserved
defaults are discarded under the normal recovery policy). Bypass consent is bound
to the provider origin and complete manifest, including executable declarations
and bypass disclosure policy, in main-owned profile metadata. An old ID-only
acknowledgement or a config provider's acknowledgement cannot authorize a bundled
replacement, for any agent ID. Inherited bypass defaults require a trusted launch
confirmation until reviewed and saved in Settings (or through an approved config
argument change) for the current provider identity.

The build-owned former-config ID migration retains saved `providerOrigin: config`
OpenCode rows and their conversation IDs. They remain dormant and are excluded
from automatic restart and orchestrator-role restoration. An explicit Resume resolves
the bundled provider, validates the checkout, and creates fresh launch bindings;
its new session record has bundled origin. This prevents silently replacing a
previous config provider's executable/behavior or transferring its authority on
restart. Missing/invalid config copies retain their existing dormant-row rules.

### GitHub Copilot CLI (#410)

Copilot is a bundled v2 manifest (`copilot.json`), with fixed help/version discovery
and the same build digest lock as the other bundled agents. Stable 1.0.103+ with
the advertised flags enables invocation-only `--plugin-dir` lifecycle observers,
`--additional-mcp-config` loopback HTTP MCP and interactive prompts. New launches
receive a Foom-assigned UUID through `--session-id`; Resume uses `--resume`.
Settings/preflight cards come from the provider registry, including Copilot’s
default arguments, environment, hooks switch and bypass disclosure. Config-file
bypass acknowledgements use registry IDs rather than a fixed three-agent list,
so an accepted Copilot argument disclosure persists the same acknowledgement. No global
Copilot configuration is read or edited by Foom. [Measured evidence](../agents.md#github-copilot-cli-410)
records the supported screens, hook events and platform limitations.

### Image references (#937)

A build-owned measured recipient catalog grants image paste only to bundled agents
whose exact interactive labeled-reference hand check passes. Main captures that
capability at launch; terminal input routing uses the captured capability. Config
manifests and foreground output cannot grant it. See [image paste](terminals.md#image-paste-937).

## Scoped agent presentation (#1070)

Global lists agents only and owns enablement, defaults and the custom-manifest catalog.
Machines uses one picker for This computer and all registered hosts; there are no
per-machine tabs or Global status columns. Machine cards
show only enabled providers. Opening or changing scopes does not refresh discovery;
config registry changes still invalidate it. Explicit local card reload passes a
validated provider ID through agents:scan and probes only that provider, retaining
other observations. First-run setup retains the local card view. Remote card facts
contain bounded executable/version strings and a closed capability list. Unknown
sign-in remains unknown and does not claim credential or hook trust.

## Bundled installer manifests (#1071)

Optional `hostSetup.script` carries a fixed HTTPS URL, `sh`/`bash` interpreter and
fixed argument list, plus an optional bounded literal `environment` list (#1166).
A platform-specific `commands` map requires the vendor's `documentation` URL (#1036).
The [manifest contract](../agent-plugins.md#remote-host-setup-data-971) defines its
name/value limits and reserved names. Installer entries reuse the launch manifest's
reserved-name policy for runtime injection, shell controls, proxies and credentials;
bundled origin cannot opt out. Installer account/XDG restrictions apply as well.
Codex declares `CODEX_NON_INTERACTIVE=1`
to skip vendor prompts and decline launching or uninstalling another installation.
The parser rejects it for config origin even under a new ID;
JSON cannot self-declare bundled provenance. The application-owned manifest lock
covers this data. Package-manager recipes retain their closed argv validation and
priority. Adding a bundled agent needs manifest data, not a new installer branch.
Loading or scanning never downloads or executes an installer.
