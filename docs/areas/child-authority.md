# Child Authority

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/orchestration.md).

## Child Authority

This area owns repository/child authorization and the input, tail and wait
capabilities. [Control](control.md#control-plane) owns service authentication,
credentials, transport and durable operation/audit storage. [MCP](mcp.md) and
[console](console.md) own adapters and launch attachment;
[orchestration](orchestration.md) owns role transitions and child/review lifecycle.

Ordinary agents can use `sessions`, `session_state` and `whoami` for their
repository, without terminal contents. Only a main-granted orchestrator principal
can use `create_worktree`, `launch`, `tail`, `prompt`, `send_keys`, `stop`, `remove_worktree`,
`wait_for` and `operation_status`; listing a tool grants nothing.
Enforce authorization in the service for every call. Making a session the
orchestrator reserves one slot per repository atomically; reserve child slots up to the current General setting
(default 4, integer 1–16), including starting/stopping children. Lowering the setting
never stops existing children; it blocks new launches until below the limit.
`wait_for` accepts up to the current configured limit of IDs. Children run only in new worktrees created by
that orchestrator. No child can gain orchestration through the API. #84 config-only
roles and #67 remote access are separate capabilities, not implicit extensions.

Existing main-owned git validation, argument-array execution, launch/removal locks
and confirmations are reused. Removal asks the human unless the profile opts this
repository into the [strict merged-clean policy](../contracts/control-mutations.md#orchestrators-and-children-155);
no API force flag bypasses identity or dirty-state checks.

A one-shot reviewer may borrow its exact owned idle/exited author's checkout
with `review.authorId` (#1232), subject to the [shared-review lease and drift
checks](../orchestration.md#reviews-in-the-authors-checkout-1232). While held,
author prompts and keys return conflict. This grants no child new authority.

Detached PR review checkouts (#843) remain an isolation option. On close,
Foom may remove its own profile-owned review checkout, including a session from
an earlier orchestrator grant, without confirmation independently of the
merged-worktree setting or an open PR, only with matching creation identity, a
still-detached HEAD at the exact fetched and recorded PR head, no tracked or
non-ignored untracked changes or local refs/commits beyond that head, and no other
session or operation using it. Reflogs protect commits reset away; unavailable evidence
and every failed proof fall back to trusted confirmation. For these review
checkouts only, ignored output under the fixed root directories `node_modules/`, `build/`, `out/`, `.cache/`, `test-results/`, `.husky/_/` and `coverage/`
does not block removal. Other ignored paths and all non-ignored untracked files
require confirmation. Modified or untracked `.gitignore` files (even inside ignored
outputs) refuse automatic deletion. Main pins the creation-time resolved
`info/exclude` bytes and checkout `core.excludesFile` setting in a SHA-256 digest,
rechecks it alongside both status reads, and disables `core.excludesFile` during
those reads. It never reads the file named by that setting. Missing/old baselines
require confirmation. Tracked files remain changes even under ignored output roots. All
existing membership, identity, active-session, reservation and final-snapshot
guards remain required even after approval. Ordinary worktrees are unchanged.

Mutation reservation, actor-scoped idempotency lookup, outcome states and storage
limits follow [control storage](control.md#control-plane). Parent exit and
replacement follow the [orchestration lifecycle](orchestration.md#orchestration).
Metadata-only MCP `wait_for` is bounded to 30 seconds. Its
[attention mode](../contracts/control-mutations.md#attention-waits-1396)
follows live child ownership without a target list. The in-memory journal carries
fixed reasons and handoff sequences, and uses one stall timer across grants. Each wait check projects
all target metadata from one fresh, repository-scoped workspace snapshot.
The CLI's `wait-for --until-event` form uses the same ownership checks and waits
without a transport deadline. It compares an `event` cursor over state, handoff
and PR/check facts rather than the session revision, which also moves with output.
`Orchestration.childEvents` is a shared, main-only invalidation stream reusable by
other child-event consumers; workspace execution, state, output/input, forge and
orchestration lifecycle changes publish coalesced notifications. Consumers compare
their own metadata cursors, so unrelated notifications do not end waits. Raw output
does not publish; output only reaches waiters through evaluated state changes. Each waiter holds
one subscription and a disconnect listener, with one shared optional deadline
scheduler across all subscribers. Disconnect, revocation and shutdown release
subscriptions; role changes recheck the exact principal and return an error.
CLI access
outside Foom-launched agents requires explicit, expiring in-app pairing; private
discovery files contain endpoint metadata, never a reusable human credential.
Same-OS-user processes are not isolated by these bearer capabilities or worktrees.

Agent output, hooks and names are untrusted data. `tail` authorizes
only an orchestrator's children, reads the host screen, applies evaluator redaction,
and returns at most 40 lines and 16 KiB with revision and untrusted-data metadata.
No files, diffs, transcripts, keystrokes or raw hook payloads are read for the API.
Printed content may include them; the product privacy wording describes the new
path to the orchestrator's model provider and redaction's limits.

Child input (#629) is authorized by the current orchestrator role, live principal
and generation, repository and exact child ownership. Unknown, foreign and taken-over
IDs return the same not_found result. Recheck authority after durable intent and
immediately before delivery. Exited or starting processes return conflict; idle,
done, working and attention states all permit input, including permission,
credential and provider prompts. No question-specific atomic routing guarantee is
required: the orchestrator is authorized to answer those prompts.

`prompt` accepts up to 16 KiB UTF-8 text, rejecting control characters except newline
and tab; `send_keys` validates all 1–64 logical keys against a fixed allowlist before
any bytes are written. Main uses the existing workspace input/reply path, carrying
a typed logical payload through the main-only `childInput` terminal capability
and host client. Config probes retain their separate credential-scoped broker
and raw input capability; orchestrator input rejects config sessions and probes
even if an ownership record were to name one. Both main and
the utility host validate IDs and payloads. The host uses its headless xterm's
bracketed-paste mode to wrap prompt text and appends one submit, or encodes the
validated keys in order, then uses the existing terminal write path. No renderer
attachment is required. Audit storage follows [control privacy rules](control.md#control-plane).
Ambiguous delivery is indeterminate, never automatically retried.
Takeover, revocation and parent exit end access. Agent launch policies and worktree
removal confirmation are unchanged.

Action visibility, takeover and child placement follow
[orchestration](orchestration.md#orchestration); components retain view state only
and hidden PTYs keep running.

[Review automation](orchestration.md#optional-child-buildreview-loop-690) uses
ordinary child grants and the same parent's capacity. It grants neither authors
nor reviewers authority to launch or prompt other agents.

Automatic parent wake (#548) is a distinct, profile-only human opt-in, not an
extension of the orchestrator's explicit child-input authority. It uses guarded
host writes, manifest-declared Escape cancellation and composer re-verification.
The earlier atomic/question-specific input requirement does not apply to this
accepted best-effort flow; it provides no absolute routing guarantee. See
[wake policy and residual race](../orchestration.md#opt-in-idle-orchestrator-wake-548).
