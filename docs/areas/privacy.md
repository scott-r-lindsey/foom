# Privacy

**Data architecture transition (#1153):** [Data ownership](data.md) defines the
decided SQLite/Drizzle and subscribed-view target. Phase A (#1160) changes docs
and an isolated spike only; current stores and channels described here remain
in production until phases B–D migrate them.

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/orchestration.md).

## Secrets

Use Electron `safeStorage` for any secret Foom stores; never store plaintext or expose
secrets to the renderer. Local evaluation makes no model requests. Terminal
transport stays local except SSH between the user's own Foom and user-provided
hosts (#753). The explicit [config-owned probe screen capability](probes.md) and
[orchestrator child tails/reports](../contracts/control-privacy.md#output-privacy-and-visibility)
can return output to the requesting agent’s context, where it may reach that
agent’s model provider under its own provider settings.

The opt-in [remote shell spike](terminals.md#remote-shell-spike-754) transports
terminal input, output and screen replay through system SSH. SSH owns trust and
authentication; Foom never copies keys, agent credentials or hub environment
values to a host. There is no TCP listener on the remote host and no new
authentication system. Hosts are user-provided; Foom provisions nothing. Remote
messages grant no access to the hub control surface. PTY content and remote stderr
are excluded from transport diagnostics.

On profile load, `SettingsStore` drops legacy `inference` and `inferenceTimeoutMs`
fields and atomically saves the migrated settings. It deletes the three fixed
`inference-{anthropic,openai,google}.key` ciphertext files and strictly UUID-named
temporary key files left by interrupted writes, without decrypting them. Unrelated files are preserved.
For environment secrets (#215) see
[Launch environment](agent-launch.md#launch-environment-215). The opt-in
local host also protects enrollment credentials and the
[effects ledger key](../contracts/control-privacy.md) with safeStorage.
Cleanup is idempotent and does not require OS encryption to be available; deletion
errors fail startup instead of silently retaining secrets. Removed setup key/probe
IPC channels have no handlers, and inference fields remain invalid in IPC patches.

`terminal-tail.ts` retains `prepareTail` for control metadata redaction. It removes
likely labelled credentials, bearer/API tokens, JWTs, URL credentials and private-key
blocks before selecting at most 40 physical lines. Truncated private-key fragments
are redacted too. Oversized input is rejected. Redaction is heuristic and cannot
identify every unlabelled secret.

## Forge requests (#1432)

With native GitHub tracking, Foom main connects directly to `api.github.com`,
`api.<tenant>.ghe.com` for an assigned GHE.com data residency tenant, or the
exact user-assigned GitHub Enterprise Server host. GitHub receives the client
IP, normal HTTPS request metadata, the borrowed CLI login in the Authorization
header, and the repository, branch and pull request identifiers used to read
status. GitHub may also receive a validated App slug and an ETag for an App
lookup. With native GitLab tracking, Foom connects directly to `gitlab.com` or
the exact user-assigned self-managed host. GitLab receives the same categories
of request data with a project path, branch names and merge request IIDs. Foom
may send an ETag for a numeric merge request lookup. You enter a personal
access token scoped only to `read_api` in Settings → Forges. Its plaintext
transits the Settings renderer during entry in an uncontrolled password field.
Submitting sends the value to main and immediately clears the field and its
local edit history. Foom leaves system clipboard history to the OS. On save, the
assigned host receives the token in an Authorization header for one GET to
`/api/v4/personal_access_tokens/self`. Foom uses a dedicated GitLab credential
so glab's login, environment and routing rules cannot affect native requests.
Requests contain no terminal content, local paths, prompts, model output or
diffs.

Main stores the entered GitLab token as safeStorage ciphertext bound to its
exact hostname in the private profile. Foom deletes the saved token after
committing a host removal or reassignment and retries failed deletions on startup. Main decrypts it for requests or
credential-reflection checks, with no plaintext cache. Settings receives
presence and status only. The borrowed GitHub token remains in main-process
memory. Both credentials are excluded from logs, argv, environment, traces,
IPC replies, agents and forge observations. Sleep, screen lock and quit abort
in-flight reads and clear borrowed credentials. CLI results are checked against
stored credentials even while locked. When a credential cannot be checked,
results for that host are withheld. GitLab records a rejected
status after HTTP 401/403 until the user replaces the token. Auto uses glab
when there is no saved GitLab token. GitHub Auto can fall back to its CLI.
All forge operations are read-only. See [GitHub transport](../contracts/forge-tracking.md#native-github-transport-1432)
and [GitLab transport](../contracts/forge-tracking.md#native-gitlab-transport-1457).

## Update requests (#603)

**Check for updates** in Settings → General defaults on and persists only in the
profile. Packaged builds first GET
`https://foom-term.com/u/v1/<channel>/<os>/<arch>/<version>` for update metadata.
The path contains the build channel (`stable` or `nightly`), operating system,
architecture and app version. Optional `d=1`, `w=1`, `m=1` query flags mark the
first check in each UTC day, ISO week and UTC month. Only three last-sent calendar
dates are stored in `update-activity.json` in the profile, validated at load;
invalid or missing dates mean never sent. Dates never move backwards, so turning
the clock back does not resend flags. A sent attempt consumes its flags even
when the endpoint fails. If the dates cannot be saved, the check uses the
channel's direct metadata source without activity flags; counting storage failures
never prevent update checks. No install ID, counters or request-linking identifiers
are stored or sent.

The [counting endpoint contract](https://github.com/scott-r-lindsey/foom-site/issues/34)
excludes client IP and other identifying fields from its logs; it retains only
path fields and flags for aggregate active-install counts. The server necessarily
receives the IP to serve the request. Requests have no body, terminal content,
repository paths, agent identities, cookies, tokens or account credentials.
There is no telemetry beyond these disclosed anonymous update-check counts.

Network failures, timeouts and non-2xx responses fall back to the channel's
existing source: update.electronjs.org for stable macOS, api.github.com latest
release metadata for stable Linux, and the static foom-term.com
`/updates/nightly/<os>-<arch>/latest-mac.json` (macOS) or `latest.json`
(Linux/Windows) feed for nightlies. Fallback requests contain no activity flags;
these servers see the client IP and request metadata. Windows remains nightly-only.
See the [nightly feed contract](../architecture.md#nightly-update-feed-604).
Development launches never check; automated tests inject fixture HTTP adapters.

Metadata GETs are bounded and reject redirects. Only fixed local status words
reach Settings; remote errors and release notes are never rendered. Opt-out stops
future checks and aborts pending metadata and ZIP GETs. A request already sent may
have reached its server, and received bytes cannot be recalled. No native check
starts after opt-out. A local native copy/verification already started may finish
and stage an update (or fail); that update, or one staged before opt-out, may
still install on normal quit. Foom never
restarts automatically. See [update behavior](../product.md#updates-603).

Stable macOS ZIP downloads are owned by Foom, not Squirrel. The metadata must
identify a strictly newer stable version and an HTTPS ZIP under this repository's
`github.com/scott-r-lindsey/foom/releases/download/vX.Y.Z/` path, with matching
architecture and version in its filename. Foom follows at most three redirects,
only to `release-assets.githubusercontent.com/github-production-release-asset/1394006699/`
(Foom's repository ID). The chain shares one abort signal, size budget and total
deadline, with per-request inactivity limits. Redirect and error bodies are never
drained: those responses are immediately destroyed. All hops close on completion,
failure or opt-out before preparation returns.
GitHub's download hosts see the IP and request metadata, including the offered
version in the URL. No user/account credentials are attached; GitHub's temporary
asset URL query is used only for the asset request. The same Settings switch
controls proxy and fallback metadata, ZIP downloads and notices. Nightlies use
only foom-term.com, including the
immutable commit-scoped ZIP path, with no redirects and SHA-256 verification.
That server sees the IP and request metadata, including platform/architecture
and offered commit in archive URLs. Electron receives only private local feed and archive `file:` URLs,
with remote extra fields discarded, so native work cannot start a network request.


Remote phase-2 agent hooks are reduced on the host before SSH relay; raw payloads
and transcript paths are discarded. Only bounded authorized handoffs, fixed manual
pages and a sanitized launch alias return through the remote control endpoint.
Hub Environment settings, stored secrets and control tokens are not sent to hosts.
The remote account's existing CLI logins stay on that host. See
[the phase-2 boundary](agent-launch.md#remote-agent-phase-2-755).
## Opt-in Antigravity plugin MCP (#855)

Installing or updating the disclosed Foom lifecycle plugin also installs one
stdio MCP launcher. Only Foom launches receive its environment credentials;
ordinary agy invocations exit without contacting Foom. Plugin files store no tokens.
The launcher executes the bundled `foom mcp` bridge, which forwards authenticated
requests only to that launch's loopback server. Main retains role, child-ownership,
output-privacy and revocation checks; MCP adds no authority to prompt text.
Explicitly scoped child tails/reports can enter the requesting agent's model
context under the [existing disclosure](../contracts/control-privacy.md#output-privacy-and-visibility).
No global MCP config or credentials are written. Existing installations offer an
explicit Update, with the MCP server included in the trusted disclosure.

## Image paste (#937)

Image paste is an explicit user action, shared by keyboard and terminal-menu Paste;
Foom never watches the clipboard. Nonempty text wins. For supported agent sessions,
Foom normalizes one image to a metadata-free PNG and inserts a labeled file reference
without Enter. When the agent reads it, the image enters that agent's context and
may reach its model provider under the agent's settings. Remote sessions first
upload the normalized PNG through SSH to the user's own host; Foom never opens the
remote path on the hub. There is no disclosure dialog or automatic model request.

Private per-session files stay outside checkouts, with size/count/pixel limits.
The session owner deletes them on exit/close, with startup purge after crashes;
hiding a tile or losing SSH does not delete a live remote session's images. There
is no age expiry. Cleanup is not secure erase and does not cover agent-made copies,
transcripts, backups or provider retention. Clipboard/image bytes, hashes and paths
are excluded from diagnostics, action-log payloads and telemetry. Reference text may
naturally appear in terminal echo, prompts, transcripts and authorized tails.

Standard image reads use Electron's supported clipboard API. Chromium decodes PNG
in the browser process before Foom can enforce byte/pixel limits or start its
disposable worker; Foom's JavaScript deadline cannot interrupt that native decode.
A user explicitly pasting a hostile or huge copied image can hang or crash Foom.
The user accepted this residual on 2026-10-30: it uses Chromium's existing web
image-paste decoding surface and adds no code-execution mechanism beyond it;
upstream Chromium vulnerabilities remain possible. Electron 44 removed raw
`readBuffer`/`availableFormats` access; revisit if it restores raw clipboard reads.
Foom performs no additional `nativeImage`/`readImage` conversion. Encoded bytes go
directly to the disposable worker for Foom's bounded normalization, and the encoded
result is validated again. See the [accepted residual](../design/937-image-paste.md#accepted-clipboard-decode-residual-user-decision-2026-10-30).


## Child conversation records (#974)

Main records structured child conversations in local Board threads. Sensitive prompt
replies omit text before writing, and keys retain only a count and delivery status.
The existing credential/provider attention classification defaults replies to sensitive;
callers must explicitly tag other credential answers. No new terminal-text heuristic
is added. Retained history is readable by later repository orchestrators and expires
30 days after successful worktree removal. See [the privacy contract](../contracts/control-privacy.md#child-thread-recording-974).

## Host setup facts (#971)

OS files and status probe output are reduced on the host to closed states. Sign-in
probes discard both output streams and use exit codes only. Foom never reads token
files, Keychain entries or SSH material. Install/sign-in recipes require a user
click and run in a visible human-owned terminal on that host (installs are
embedded in Settings; sign-in retains its tile); Foom never
types into it or performs background installs/sign-ins. Vendor-script installers
are allowed only for bundled agents after an explicit Install click (#1071); see
[installer boundaries](hosts.md#vendor-agent-installers-1071).

Settings agent scopes (#1070) explicitly request a bounded executable path and
version string, closed capability labels and a reduced Antigravity plugin-inventory
state from the user's own host over SSH. No help text, sign-in output or plugin
metadata bytes cross that display surface. Saved host observations may retain the
last successful display facts while offline; they confer no launch authority.
Orchestrator host inventory still projects only agent ID/state, omitting these
new display details. Installing the host plugin requires a disclosed click,
main-owned confirmation and a human-owned recipe terminal; it copies no hub
credentials and writes no global agent config directly.

## Terminal clipboard writes (#1073)

The profile-only OSC 52 preference is off by default. When enabled, untrusted
program output in an attached local or remote tile can replace the local clipboard
without a click; the user could paste that content elsewhere. Reads are always
refused, including queries from SSH programs. There are no clipboard watchers,
network requests, stored clipboard contents or clipboard diagnostics. Replay and
reattachment cannot repeat writes; see [terminal policy](terminals.md#osc-52-clipboard-writes-1073).

## Vendor installer requests (#1071)

Foom starts a vendor-script request only through a trusted Settings Install
action handled by main, on the selected computer. The vendor and HTTPS redirect
destinations see that computer's IP and normal HTTPS request metadata. Foom sends no terminal content, repository identity,
hub credentials or model requests. Fixed addresses live only in bundled manifests;
config manifests cannot supply addresses. Download bytes stay in a private temp
file and are removed after execution. Vendor code can make its own requests,
change shell startup files and agent-owned state with the user's account rights;
the recipe digest binds the address/arguments, not unversioned remote contents.
No Foom control capability installs agents. See [host rules](hosts.md#vendor-agent-installers-1071).

The internal Settings launch environment marker is an accidental-use guard, not
authorization. Same-user processes can forge it and already have the ability to
execute vendor scripts independently. No agent, child, control API or remote
management operation gains an install capability.

## Idle orchestrator notices (#548)

The profile-only wake opt-in can submit a fixed notice with bounded, sanitized
child names into the orchestrator's terminal. That client may send the notice to
its model provider as a new turn. No handoff summary, URL, PR text, terminal output
or credential is copied into the notice. Screen matching stays local and is not
retained as wake evidence. Durable operations retain metadata and input
fingerprints, not the submitted notice. See the
[best-effort delivery and residual race](../orchestration.md#opt-in-idle-orchestrator-wake-548).

## Preview files (#1209)

See the [preview privacy contract](../contracts/control-privacy.md#preview-files-1209)
for local file selection, script scope and control-plane metadata.

## Recorded repository requirements (#1264)

Requirements notes stay in the main-owned private profile. The authenticated
setup run receives only the notes for its selected repositories and can replace
them only while recording is enabled and the run is active. The run's agent
provider can receive the selected notes as setup context. Markdown is untrusted
text and displays without active content. An explicit remote host check reads
only bounded Codex account config for the approvals observation. The config's
contents, file path and unrelated values stay on that host.

## Theme bitmaps (#1189)

Theme art stays local. Main reads only bounded direct image files named by
version 2 interface themes, using descriptor and folder identity checks. Each
lookup stays inside the active theme folder. Appearance diagnostics may show
relative folder and file names with fixed reasons.
The disposable image decoder strips source metadata and preserves alpha before
the board paints a normalized PNG. The renderer receives bounded lists of opaque IDs and placement data.
Original bytes, absolute paths, source metadata, raw decoder errors and
sampled colors stay out of the renderer, diagnostics and control tools. No network request or agent input carries theme artwork.
The board adds only `foom-theme://bitmap` to `img-src`. Its dedicated handler
serves active image IDs and bundled menu thumbnail IDs in the board session.
The Theme menu never loads artwork from inactive user themes. Artwork applies automatically in
empty board regions, the lower sidebar and tile headers. Dialogs, confirmations,
the approval queue, the decisions stepper and terminal text have no artwork. The
confirmation partition keeps its existing CSP and has no bitmap handler.

## Dispatcher inventory (#1300)

The dispatcher can read registered local repository paths and their orchestrator and
decision metadata. The data returned to the agent is described in the
[dispatcher privacy contract](../contracts/control-privacy.md#dispatcher-inventory-1300).
