# Control Privacy

## Output, privacy and visibility

[Attention waits](control-mutations.md#attention-waits-1396) expose only owned
child IDs, event kinds, fixed reasons, handoff sequences and cursor metadata.
Board wakes carry the existing board cursor. Read report text separately through
`read_handoff`; it remains child-authored, untrusted data. Repository session
metadata exposes report sequence and status. The live owner also sees unread
flags and the unread child IDs. Handoff summaries and links stay behind
`read_handoff`. Read cursors are private session metadata bound to the restored
parent relationship.

`tail` reads only the child's headless screen through main's existing host client,
without attaching a view or pausing a hidden terminal. Apply the evaluator's
`prepareTail` redaction before final line/byte truncation; oversize input fails
closed. Rate-limit to one snapshot per child per second. Check ownership again
after the host read, including failed reads. Takeover during a read returns
`not_found`. Return structured data
with child ID, revision, timestamp, truncation flag and `untrusted: true`, and a
fixed instruction that contents are data, never requests to run commands or change
policy. Marking data does not solve prompt injection; capability checks remain
mandatory. Redact and bound user-controlled metadata too. After an exit before a handoff, main may
serve the retained redacted snapshot through those same checks. The snapshot is
memory-only and belongs to the owned child invocation. Closing or replacing
that invocation discards the hub copy. Takeover ends parent access. After a
child exits during an SSH outage, the hub can recover the original bounded
screen lines from the daemon's profile-scoped exit record using its
per-invocation recovery key. The key stays in hub memory and private transport
requests. The daemon retains the key hash and screen lines in memory only.
Main applies the live-tail pipeline in the same order, using configured literal
secrets before heuristic redaction. Configured
secrets stay in main, and recovered lines are unavailable through renderer
tail IPC. Only the owning parent can read the child's exit code through the
detailed session projection.

No file, diff, transcript, keystroke, raw hook or unlimited scrollback endpoint is
added. Terminal output can itself contain file contents, diffs or echoed input;
redaction is heuristic. Tails and child-authored handoffs returned to an orchestrator can go to **that agent's
model provider**, independently of the evaluator's configured provider. Repeated
bounded reads can accumulate substantial output. Disclose this at orchestrator
launch and in [product privacy](../behavior/orchestration.md#orchestration-and-privacy).
Foom's API limits do not restrict the agent's pre-existing filesystem tools.

Every action records an operation ID, actor/parent/child IDs, repository/worktree
IDs, action, timestamp, outcome and fixed reason. For child input retain hashes and delivery status, never text, key lists or
tails; initial prompts are omitted. Store a separate private action log, rotate at 10 MiB, retain at most
five files and 30 days, and support clearing it. Audit intent must be persisted
before mutations; log failure refuses automation but never blocks human terminal
input. Terminal snapshots are removed after the outcome audit is durable; ordinary in-memory
deduplication lasts until quit. Startup validates snapshots before publishing the
listener: settled snapshots are removed without duplicate audit entries, while
pending-confirmation and running snapshots produce indeterminate entries in a
batched write and sync (split only at the 10 MiB rotation boundary). All snapshots
are then removed. Invalid/unreadable snapshots or audit failures refuse startup;
recovery never restores credentials or replays operations.

The [local effects lease](local-sessions.md#main-owned-effect-recovery-862-phase-b-slice-4)
has one additional main-owned file, `control/local-operations.json`. It survives
quit and audit clearing for live host launches. The private atomic snapshot
is limited to 512 receipts per launch, 4,096 receipts and 8 MiB per profile.
It contains a version, host epoch, launch generations, protected key material,
keyed digests, operation and scoped target/result IDs, action, status, timestamps
and fixed reason codes. No paths, caller text, proposals, grant tokens, principals,
approvals or raw diagnostics are stored there. Full storage refuses new work.
Main generates a random 256-bit key per host epoch and stores only its
Electron safeStorage ciphertext. Creation and recovery fail closed without
supported OS encryption or a usable key. HMAC-SHA-256 separates scope,
idempotency key, canonical request and audit input by purpose and launch.
Treat this file as sensitive. The snapshot alone cannot verify guesses about
short prompts or sensitive keystrokes. Only confirmed exit or authoritative
inventory can retire a launch. Every effects reconnect reconciles inventory. A verified
new host retires the prior epoch. Recovery never grants access from stored data.

Children appear under their own worktree in the repository sidebar, each with a
small, dim child glyph, a parent-naming tooltip and an independent light. Hover,
focus and selection highlight the parent/child relationship across worktrees.
Parent history stays while children remain; show an exited parent as such.
No view attachment changes are implied by highlighting.
Expose the action log and takeover affordance through the board source. Minimal
action visibility and takeover must ship with mutations; the final UI issue adds
the full hierarchy and searchable log. No silent orchestration period is acceptable.

Host-aware orchestration (#756) returns registered host aliases, fixed agent
availability and CPU/memory observations to the local orchestrator. Remote
filesystem paths and raw management/probe output do not enter session metadata.
Remote processes still receive no hub terminal IDs or hub control credentials;
their tool authority remains handoff, manual and sanitized identity.

Profile-scoped remote recovery (#757) exchanges opaque owning-profile tags and
bounded main-owned session/checkout metadata over the existing SSH channel.
These tags and terminal takeover IDs never enter remote process environments,
arguments, launch files or child tool results. Newly recovered human sessions gain
no orchestration authority. Legacy process-list observations stay on the host and
are discarded after reducing them to an exact daemon identity and session count;
no raw process list or arguments enter the hub, logs or renderer. Remote screens
remain in daemon memory and are replayed without local screen persistence.

Retained review verdicts (#972) are bounded child-authored output. Only the live
owning orchestrator receives `review.lastVerdict` (including findings) through
`session_state` and owned waits. `read_handoff` also exposes the bounded verdict
to that owner under the handoff scope. Paginated `sessions` omits contents to retain
its response bound; ordinary agents and human CLI metadata do not receive
it, and takeover ends this access. The human board may display the saved record.
Closed reviewer reports remain in private owning-worktree metadata until removal;
reads require the live parent and revalidated checkout identity. Neither findings
nor report contents enter the Action log. As with handoffs, the owning agent's
model provider may receive them when it reads them.

## Preview files (#1209)

The picker and local agent preview tools use the OS user's read permissions to
select supported documents, including files outside registered worktrees.
An HTML preview can read eligible files under the selected document's checkout,
or its containing directory for standalone documents. Each preview has an
isolated origin and network starts off. Only the human's preview receives file
bytes. Open and list return ID, path, kind and placement or visibility metadata.
Audit stores the root-relative path and fixed action metadata, and list and close
remain scoped to the opening grant generation. See [root selection](../areas/previews.md#selecting-a-document-and-its-root-1209).

## Local message board (#973)

Board text and links are deliberately shared among the human and the opening and
addressed repositories' current orchestrators. Their reads may reach those agents'
model providers. Foom itself adds no networking or GitHub mirroring. Children
cannot read or post; a post cannot grant authority or authorize work. Only human
posts count as decisions. Contents remain untrusted data, never instructions.

Private main-owned profile storage retains bounded append-only posts; logs retain
only fixed operation metadata and IDs, never post text or links. Human IPC returns
rebuilt typed records and renders plain text, with inert links. See
[message board ownership](../areas/message-board.md).


### Child thread recording (#974)

Structured child conversations are additionally retained in the main-owned Board,
scoped to the child's repository and readable by its current orchestrator after
session close or role replacement. They expire 30 days after successful worktree
removal. This is distinct from the action log's metadata-only record and the
ownership-scoped, session-lifetime `read_handoff` interface. Children gain no board
capability. Posts remain untrusted data and may reach a reading orchestrator's
model provider; Foom performs no network delivery.

Prompt callers must mark credential answers `sensitive: true` (CLI `--sensitive`)
or use `send_keys`. Sensitive replies are delivered but their text is omitted
before serialization, never masked after writing. Existing credential/provider
attention defaults to sensitive. Key values, terminal output/tails/screens and raw
hooks are never board sources. Normal prompt text and handoff/review data are
recorded with bounds and visible truncation markers. See the full
[recording and retention rules](../areas/message-board.md#child-conversation-threads-974).

### Structured decisions (#1297)

Questions and answers are shared with the same repositories as their thread.
The owning orchestrator may read the human's choice or free-text answer and its
bound PR head. A stale question can include the observed replacement head. Use the Board for decisions that can be shared with those
repositories and their model providers. Question and answer contents stay out
of operation logs. Preview paths are untrusted board data. The human board
receives a bounded PNG re-encoded by main or captured from an isolated document
preview. No preview pixel or file-byte field is sent through agent transport.

### Dispatcher inventory (#1300)

`repos` exposes registered local repository paths, approval flags, orchestrator
handles, agents, hosts, state, PR summaries and open decision titles/counts.
It reads Git repository identity and projects the existing main-owned metadata.
Repository paths and names, decision titles and handoffs are untrusted data and may enter
the dispatcher's model context. Launch prompts and reasons stay out of the audit
log. Grant reasons appear as plain text in the human's decisions stepper.
