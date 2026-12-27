# Control Mutations

### Orchestrators and children (#155)

**Launch.** Only the human elevates a running agent through its session menu; see [elevation](control-elevation.md#elevation-303). Every agent, including children, gets the console directory on its
process-local PATH, and the CLI works when MCP attachment is unavailable or denied
by client policy. Antigravity's current opt-in Foom plugin supplies MCP using
only inherited launch credentials; other installations retain the CLI fallback.

**Tools.** Every mutation takes an `idempotencyKey` (`[a-zA-Z0-9_-]{1,200}`) and
returns the operation record. Limits and foreign targets are recorded as failed operations and then rejected
(`capacity`, `conflict` or `not_found`), so a retry with the same key returns that record.
Most use the reason `refused`. See [launch failure reasons](#launch-failure-reasons)
for the negotiated launch reasons. See [control error details](control-transport.md#control-error-details)
for actionable refusals and retry guidance.

| Tool | Parameters | Result |
|---|---|---|
| `create_worktree` | Exactly one of `branch` or `pullRequest`; optional `review` boolean with `pullRequest`, optional registered `host` | New local branch, or continue an open same-repository PR; `resultId` is the opaque worktree ID |
| `launch` | `worktreeId`, optional `agent` (a loaded provider ID; omission uses the configured default), optional boolean `show`, optional matching `host`, `model`, `effort`, `prompt` ≤16 KiB (including the fixed author brief when `review` is enabled) and `review` | `resultId` is the child session ID. See [boardPlacement and review.show](control-placement.md#child-board-placement-and-close-377) |
| `review` | `pullRequest`, optional `agent` (loaded provider ID; omission uses the configured default), `rounds`, `since`, `focus`, `postFindings` | Detached PR-head reviewer; `resultId` is its session ID |
| `prompt` | `id`, `text` ≤16 KiB | Text plus submit, honoring bracketed paste, without review |
| `send_keys` | `id`, `keys` (1–64) | Validated logical keys, without review |
| `stop` | `id` | Existing graceful stop; an already exited child succeeds; a stop error is `indeterminate` |
| `close` | `id` | Closes an exited child once any active review round ends; returns `pending_confirmation` promptly when review-checkout removal needs human review; poll `operation_status` |
| `remove_worktree` | `worktreeId` | Returns an operation (`pending_confirmation` when review is needed); poll `operation_status` |
| `handoff` (child only) | `status`, `summary`, optional `links` and `review`, `idempotencyKey` | `{ seq, status, timestamp }` |
| `read_handoff` (orchestrator only) | `id`, optional `seq` | Bounded report with `untrusted: true` |
| `tail` | `id`, optional `lines` 1–40 | `{ id, revision, timestamp, lines, truncated, untrusted: true, notice }` |
| `wait_for` | Optional `ids` (omit or leave empty to follow all owned children), `after` map of ID → revision or event, `boardAfter`, `timeoutMs` 0–30000, `until` (`handoff` or `attention`) | `{ sessions, changed, timedOut, board }`; see the [board cursor](#local-message-board-973) |
| `wait_for` (attention mode) | `mode: "attention"`, optional `cursor`, `boardAfter`, `timeoutMs` 0–30000 | `{ events, cursor, overflow, timedOut, board? }`; see [attention waits](#attention-waits-1396) |

An existing refusal to create a local child worktree can carry the named
`no-commits` diagnostic when HEAD is unborn and no Git ref leads to a commit. For example, requesting the checked-out
branch keeps its `indeterminate` operation status. An unused branch can still
be created as a linked orphan if the installed Git supports it. When `launch`
has no owned worktree for the supplied ID in the same kind of empty repository,
it can return the same diagnostic. The message asks the user to make an
initial commit on the default branch first.

Clients that [opt in to the empty-repository diagnostic](control-transport.md#control-error-details)
receive the reason and guidance, including on recorded operations and same-key
retries. Other clients receive the legacy launch `not_found` and operation
reasons `uncertain` or `error` for creation and `refused` for launch.

Initial launch prompts and branch names reject control characters other than newline and tab,
Unicode format characters, and a leading `-`, so they cannot become options.
Children receive the user's Settings default arguments for their agent, with only
explicit model/effort selections replacing the corresponding declared selectors, never share a checkout, and get a read-only
grant naming their parent. If those defaults bypass permissions, `launch` is refused
with `forbidden` before spawning and the worktree stays unused. The prompt follows a fixed line naming the orchestrator
as its author, so the argv entry can never equal a subcommand such as `logout`.
Claude Code and Codex take it as the final positional argument; Antigravity composes
it through `--prompt-interactive`, adding CLI guidance only without the current
MCP plugin, and refuses a prompt on
releases without that option.

**Limits.** The configured number of children that have not confirmed exit, including starting ones and
any the human took over, and four created worktrees that no child has used,
including creations in progress, launches still starting, and creations that ended
`indeterminate` because Git may have added the checkout before a later step failed.
A worktree may serve a new launch only after all prior sessions there have exited
and closed; a failed spawn preserves its previous used/unused state. Each
worktree ID is bound to the checkout identity captured at creation; launch and
removal recheck it, so a replacement at the same path is refused. A human Resume or
New conversation on a child's row ends the orchestrator's ownership of that ID. Tails are rate-limited to one per child per second,
read 80 host lines, redact with `prepareTail` (which fails closed above 128 KiB),
then keep the requested lines and trim whole lines from the start to 16 KiB (a
single oversized line keeps its end on a UTF-8 boundary). On an exit before a handoff, main retains
that bounded, redacted tail in memory while the child remains owned and open,
including when the remote PTY is no longer available. After an observed exit,
the owning parent's `session_state` and explicit child waits include the numeric
`exitCode` when available, even if the child never sent a handoff.
The HTTP adapter extends
the socket deadline to 65 seconds after a request body arrives, allowing the CLI's
60-second mutation deadline and bounded `wait_for` calls.

**Removal.** Review checkouts have one narrowly scoped exception (#843). Closing
a reviewer can remove its checkout without confirmation, regardless of the
**Auto-remove merged worktrees** setting or whether the PR is still open, only
when Foom created it for review, its identity still validates, it remains detached
at the exact fetched and recorded PR head, it has no tracked or non-ignored untracked changes
and no local refs or commits beyond that head, and no other session or operation
is using it. Main checks local refs against the creation baseline and inspects
worktree reflogs, including commits later reset away. Only ignored output under the
fixed root directories `node_modules/`, `build/`, `out/`, `.cache/`, `test-results/`, `.husky/_/` and `coverage/` is disposable without confirmation.
Other ignored paths, modified/untracked `.gitignore` files, and changed or missing
creation-time exclusion evidence refuse automatic deletion. `info/exclude` bytes
and the checkout's `core.excludesFile` setting must match the recorded digest;
review status reads disable `core.excludesFile`. Tracked changes remain changes
inside these roots. See [review removal proof](../areas/worktrees.md#detached-pr-review-checkouts-843).
The closing exited session is released
by the removal sequence. The proof is repeated under the removal lock and next to
Git deletion; failure falls back to trusted confirmation. Existing identity,
membership, active-session and operation guards still apply after approval.
Ordinary worktrees keep the policy below.

Settings → General offers one **Auto-remove merged worktrees** checkbox
for all repositories, off by default, stored in the profile rather than agent-editable
config. Saved per-repository lists migrate to on when non-empty and off when empty;
new settings accept only a boolean. With it on, an orchestrator can remove only its own created worktree without
review when no session (including a starting child) runs there, there are no
uncommitted, untracked or unpushed changes, and its current branch tip is an
ancestor of the freshly fetched default branch (`git merge-base --is-ancestor`).
Main checks under the removal lock and rechecks immediately before deletion,
including actor authority, checkout identity and the current setting. Any failed
or indeterminate Git check, including fetch failure, falls back to the trusted
dialog. Main checkouts and another actor's worktrees remain forbidden. Automatic removal
also permits a same-repository MERGED PR whose reported head exactly matches the
local HEAD and whose validated merge commit is locally verified as an ancestor of
the freshly fetched default. This path permits squash and rewritten rebase merges
without head ancestry or a surviving upstream ref; clean status remains mandatory.
Forge data is only a hint, and the PR evidence is rechecked before deletion. Branches
are retained. Automatic completions use the same `operation_status` and action-log
outcomes as reviewed removals. Main records a running intent before the final
check; losing eligibility returns it to pending confirmation. Parent revocation
after that intent is indeterminate, so cancellation never claims deletion could
not have occurred.

Otherwise removal asks through the trusted dialog, clean or not, naming the
worktree path, branch (which is kept), clean/dirty state and any changed files.
Pending requests from that orchestrator share one review with Approve all,
Approve selected and Decline; actions including dirty items explicitly name
Discard changes and remove. Decline is focused by default. Each reviewed item needs
explicit human approval. Removal is refused while any session
in that worktree is running, checked again under the removal lock before and after
the dialog, so a human-controlled session is never stopped by it.
The answer is bound to the actor, operation and the worktree ID plus the dirty state
shown, and the workspace sequence rechecks identity and changes before deletion.
Parent exit aborts the dialog; a later acceptance cannot remove anything.

**Visibility and takeover.** The orchestrator's session panel shows Active or Exited,
its running children and its last actions as text with outcomes; failures are also
magenta. A child's panel names its orchestrator and offers **Take over**, after which
the orchestrator can no longer stop, tail or wait for it. Takeover does not stop the
child, and the child keeps counting toward the limit until it exits. See [hierarchy and searchable log](control-visibility.md#sidebar-nesting-and-action-log-157).

As of #217, Foom never emits `checking` in control API or MCP session states. Any existing client schema may retain it as deprecated for backward compatibility. Quiet debounce and classification do not introduce an intermediate state.

### Opt-in child review loop (#690)

`launch` additionally accepts optional `review: {show?: boolean, rounds?, agent?, model?, effort?, focus?, postFindings?, parentWaitMinutes?}`.
Under **Let orchestrator choose**, `review.show` controls placement for every
reviewer in this launch only. It defaults to true and is never inherited.
Supplying only `show` inside `review` keeps the same loop selection as omitting
`review`. Saved options still apply, a PR can use implicit review, and unbound
work without saved options skips review. An explicit `review: {}` still opts in.

`focus` follows the one-shot review rules (nonempty text, at most 4096 UTF-8
bytes). Each reviewer receives it once as JSON-quoted, untrusted scope from the
orchestrator. It grants no permission to edit or merge. The worktree retains
the focus for later launches that inherit saved options, including after restart.
Only the owning orchestrator's single-child `session_state` includes `review.focus`.
`sessions` and `wait_for` omit it to keep aggregate replies within the transport budget.
Both one-shot and loop briefs escape Unicode line and paragraph separators in
the quoted scope so it stays on one line.
Settings → General → **Review rounds** sets the default and maximum for
new reviews, including PR-bound launches (integer 1–10, default 5).
A lower positive count is allowed. Higher requests fail with
`review_rounds_exceeded`. Running loops keep their original limit.
A continuation inherits reviewer options but uses the current limit when the count is omitted.
Launch accepts integer counts from zero through that limit. Zero skips the loop for this launch, including on a bound PR
or continued checkout with saved review options. It does not need a reviewer.
An unbound launch with no supplied or saved review options skips review.
Posting defaults to off. An omitted reviewer
uses the Settings default agent for explicit options. For an implicit PR review,
Foom tries the Settings default and then the launch provider. If neither can run
the loop on the launch host, the author launches without a review. Saved review
options follow the same reviewer eligibility, selection and prompt size checks as
explicit options. Set `rounds: 0` to skip the loop for a continuation.
The optional `parentWaitMinutes` is an integer from 1–1440 (default 180).
Unknown fields fail closed. Main requires installed reviewer and resume-capable
providers. Reviewer launches only accept loop options with `rounds: 0`. Only
orchestrator-created worktrees with no remaining earlier sessions are
eligible for a new author launch. The loop's internal review/resume steps reuse that checkout with
ordinary owned-child grants and the existing per-parent capacity reservations.
No child receives launch/prompt authority and parentless agents cannot opt in.
When a loop exists, `session_state.review.running` is true until it finishes
clean or escalates. `roundsRemaining` counts additional rounds beyond the current
round and is zero once the loop ends.
See [the loop rules](../areas/orchestration.md#optional-child-buildreview-loop-690).

### Detached PR review worktrees (#843)

`create_worktree({pullRequest: N, review: true, idempotencyKey})` creates a
separate checkout detached at the fetched PR head without a local branch, even
when the author has that branch checked out elsewhere. `review` is an optional
boolean valid only with `pullRequest`; false preserves ordinary PR adoption.
The open, same-repository, non-default-branch validation and unused-worktree budget
remain unchanged. The console form is
`foom create-worktree --pull-request N --review --idempotency-key KEY`.
The reviewer reports findings by default; this is read-only intent rather than
filesystem enforcement. Deliberate edits and pushes remain possible.

### Per-child selections (#853)

MCP `launch` accepts `model?: string`, `effort?: string` and
`review: {show?: boolean, rounds?, agent?, model?, effort?, focus?, postFindings?, parentWaitMinutes?}`.
Both selections are validated before launch reservation. Tokens match
`^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,63}$`; absent manifest support returns
`unsupported`, malformed tokens or values outside a declared enum return
`invalid_request`. Effort requires a manifest enum. Model uses the manifest's list
when present, otherwise any well-formed token. Unknown fields, including free-form
`args`, remain refused. Omission preserves Settings defaults.

The reviewer selection applies only to reviewers. Fix steps retain the initial
author selection. Session metadata (`sessions`, `session_state`, including wait
results) carries `selection: {model?, effort?}` for the requested options, also
persisted with the session. It does not assert what model the CLI actually used.
The parent's handoff read remains paired with session metadata; children cannot
replace this main-owned record through handoff text.

See [manifest expansion and replacement](agent-launch.md#child-model-and-effort-853)
and [CLI flags](console.md).


### Launch failure reasons

`whoami({errors: true}).launchReasons` publishes these fixed codes and descriptions, alongside
`removalReasons`. Failed `origin-auth` operations also include fixed authentication hints in `detail` (HTTPS through gh, deploy key, ssh-agent); these are guidance, not actions Foom performs. Failed launch operations record one of the following; main logs
one bounded code-only line. No remote text, host output or stderr is returned or
logged. Ownership/grant refusals retain their existing control error semantics.

The launch operation records its outcome even if the caller disconnects before
the reply. Look it up with `operation_status` using the original key. A refusal
can still return its existing direct control error. Operation records carry only
fixed reasons and fixed recovery guidance in `detail` when defined. A direct
`bypass_default` error may also carry the selected provider ID.

`Foom-Control-Launch-Refusals: 1` enables the new recorded reasons from
`forbidden` through `remote_review_unsupported` below, including lookup,
same-key replay and the `whoami` catalog. Without the opt-in, those receipts
retain `refused` or the previous generic launch failure when a transport or
provider wrapped a local refusal. A one-shot review records a nested launch
failure on the caller's original key, including policy refusals. The direct
response for a failed nested receipt remains `unavailable`, and the legacy
lookup retains `refused`. The earlier named reasons and the separate `no-commits` opt-in
preserve their existing behavior. See [transport negotiation](control-transport.md#control-error-details).

| Code | Meaning |
| --- | --- |
| `bypass_default` | Settings › Agents default arguments contain a permission bypass. Children and reviewers refuse it. Remove it, or use a permission level. |
| `pr_head_mismatch` | The checkout HEAD differs from the PR head. Push the intended commits to the PR branch or reset the checkout to the PR head. |
| `forbidden` | Current orchestration policy refused the launch |
| `pr_binding_unresolved` | Foom could not verify the checkout's PR binding |
| `pr_not_open` | The PR is no longer open |
| `pr_from_fork` | The PR comes from another repository |
| `invalid_branch` | The PR branch could not be validated |
| `review_worktree_changed` | The checkout changed during shared review preparation |
| `host_unavailable` | The selected host is no longer available for this launch |
| `conflict` | Checkout or session state conflicts with the launch |
| `capacity` | The launch exceeds an orchestration limit |
| `unavailable` | A required service is unavailable |
| `remote_review_unsupported` | The placement does not support the requested review |
| `host_busy` | Retryable host pressure refusal; wait and retry with a new key or choose another host |
| `agent_disabled` | Local agent disabled in Settings |
| `agent_unavailable` | Local agent not installed or discoverable |
| `remote_agent_unsupported` | Agent has no supported remote launch attachments |
| `remote_agent_unavailable` | Remote agent not installed or discoverable |
| `remote_host_unreachable` | Remote host unreachable or BatchMode SSH authentication failed |
| `remote_host_facts_unavailable` | The compatible running daemon needs an update for read-only host facts |
| `remote_host_libc_too_old` | Remote Linux needs glibc 2.28 or newer |
| `remote_host_libc_unsupported` | Remote Linux does not provide supported glibc (musl is unsupported) |
| `remote_artifact_mismatch` | Remote platform, application or artifact mismatch |
| `remote_worktree_unavailable` | Remote checkout missing, changed or not a repository member |
| `remote_prepare_refused` | Remote host refused preparation |
| `remote_start_refused` | Remote host refused start |
| `origin-auth` | Host Git origin authentication failed |
| `origin-host-key` | Origin SSH host key is not trusted |
| `origin-unreachable` | Origin unreachable from the host |
| `timed-out` | Host Git subprocess deadline exceeded |
| `checkout-invalid` | Host checkout validation or unclassified Git failure |
| `launch_failed` | Other local launch failure |

A settled `failed` receipt permits a new key for a retry only after the
condition clears. For `host_busy`, `host_unavailable`,
`remote_host_unreachable`, `origin-unreachable`, `timed-out` and
`unavailable`, verify availability first. For `conflict` and `capacity`,
refresh checkout, session and limit state and verify that the relevant
reservation or limit has cleared. Some limits require closing retained children
or choosing a different checkout. Every other reason requires investigation or
a corrected request before another launch, including all PR binding failures.
A policy refusal such as `forbidden` or `bypass_default` is never retryable.
An `indeterminate` receipt still requires reconciliation before any new attempt.

Successful `launch` results include `placement: {kind: "local"}` or
`placement: {kind: "remote", host: SSH_ALIAS}`, also returned by `sessions` and
`session_state`. The value describes the actual launch and is saved with the row;
current developer mapping flags never relabel an existing session. Legacy remote
rows without a recorded alias cannot claim successful remote cleanup.

When Foom added managed permission arguments at launch, session metadata includes
`permissionLevel` as `ask`, `workspace` or `full`. This records the invocation,
including across remote reattach. Provider policy may constrain the requested
level. A missing field means Foom has no managed level to report.

A duplicate `close` with a fresh idempotency key while close or removal is
pending returns a failed operation receipt. The HTTP status is 200 and the CLI
exit code is 0. A replay with the original key returns its existing receipt.

An orchestrator closing its own child on a cached unavailable host receives
`host_unavailable` before the exited/running check or any cleanup request. Unknown,
foreign and taken-over IDs retain their existing authorization errors. The human
can use **Forget…** in a dormant session's menu to discard local metadata without
claiming the remote process stopped. There is no agent Forget capability.

Closing a dormant remote row on an available host reconnects through the bounded agent cleanup protocol
and removes the remote process and private assets before deleting the local row.
A failed cleanup retains the row; the close operation and session reason report
`remote_host_unreachable`. Remote authority and routing remain phase-2 restricted.

### Host-aware placement (#756)

`host` is a Settings-registered SSH alias/account selector, never an arbitrary
command. `create_worktree` reuses a validated checkout or first clones the registered origin inside the approved code folder. First-use repository launch uses the same shared preparation. Preparation failures return the fixed Git reason and do not charge the unused-worktree budget; no raw Git output crosses the protocol. Branch creation starts from the freshly fetched origin default. PR
adoption retains open/same-repository/default-branch checks and tracks origin.
`launch` uses the created worktree's host; an explicit different host refuses.
A host's current inventory can refuse an absent/uncheckable agent with
`remote_agent_unavailable` before launch preparation. Missing/stale inventories
are probed. Registered-host sequential review loops use pinned host snapshots
(#942); detached remote review checkouts and developer spike mappings remain
unsupported. Reviewer grants retain the three restricted child tools.

Worktrees discovered through profile-tagged remote inventory (#941) belong to the
human only. Discovery never creates a worktree ID or child grant, refunds an
indeterminate creation, or replays a mutation. A lost create reply remains charged;
the human can launch or review removal of a validated recovered checkout.

`sessions` and `session_state` accept optional `host` to filter for that remote
host. Every row includes `host: SSH_ALIAS | null` alongside actual `placement`.
For orchestrators, `sessions` returns `hosts` by default. `session_state`
returns `hosts` only with `includeHosts: true` in MCP arguments or HTTP params,
or `foom session-state ID --include-hosts`. The optional field must be a boolean.
This also applies to registered-host orchestrators. `hosts` contains observations with `host`, `resources`
(cores, three load averages, memoryTotal and memoryAvailable in bytes) and `agents`
(id and ready/missing/unable state). Null resources plus a fixed `reason` indicate
an unavailable host observation. Local uses null for its host. These observations
inform placement; there is no Foom validation lock or busy classification.
The `session_state` opt-in uses cached host observations so reading a session never waits for
SSH inventory; `sessions` retains on-demand inventory refresh (#1025).

### Review continuation and explicit binding (#972)

`launch` accepts optional `pullRequest: N` (console `--pull-request N`). Main
resolves an open same-repository PR before spawning, independently of the actual
checkout branch, and requires the checkout commit to match the PR head both
before and after resolution. A mismatch confirmed by the same checkout HEAD
in both inspections returns `pr_head_mismatch`. Changed or unavailable
checkout evidence returns `pr_binding_unresolved`. See the
[HTTP opt-in](control-transport.md#control-error-details) for named refusals.
Closed PRs
and forks return `pr_not_open` and `pr_from_fork`. Identity inspection still uses
the actual checkout branch. Review steps follow the bound number and require its
current head to match the checkout HEAD and green required checks at every existing gate.
New tasks without a PR can still launch; their first validated completion binds
the discovered PR. The loop cannot silently switch to another PR.

The same owning parent may launch a new author in its existing checkout once
every earlier session there has exited and closed. This includes human and
taken-over rows. The branch, PR number and review options remain attached to the
owned worktree. Omission inherits them except for the round count, which defaults to the current setting. Main rechecks identity, membership,
capacity, live authority and absence of prior rows before spawning. An inherited
PR is revalidated before starting an implicit loop. A verified HEAD mismatch
refuses continuation of a used checkout. If the forge cannot resolve an inherited PR for a new implicit
loop, the author launches without that loop. Starting
launches still reserve the checkout. Failed continuation preserves used state.
Restored metadata grants no authority and never starts automation.

`review({pullRequest: N, authorId?, agent?, rounds?, since?, focus?, postFindings?, idempotencyKey})`
launches one reviewer with the standard read-only brief and structured verdict.
With `authorId`, main borrows that exact owned idle/exited author's clean checkout
at the PR head, holds it until Close and refuses author input meanwhile (#1232).
Conflicts refuse without fallback. Close detects drift, reports
`review_worktree_changed` and retains files and the reviewer; successful Close
keeps the author's checkout. The private baseline and lease survive restart;
neither participant automatically resumes while that lease remains.
Without `authorId`, review creates a detached checkout for isolation or concurrent
work. See [the full lease contract](../orchestration.md#reviews-in-the-authors-checkout-1232). `since` is a
full lowercase 40- or 64-digit commit SHA; the reviewer checks its ancestry before
scoping the diff. `focus` is quoted, bounded (4096 UTF-8 bytes) untrusted scope data.
Standalone `foom review --rounds N` budgets 1 through the configured maximum
read-only passes in one reviewer brief. The reviewer stops on a clean pass
and returns a single verdict. It cannot start an author loop.
The console is `foom review --pull-request N [--rounds 1-10] [--author CHILD_ID] [--agent PROVIDER] [--since SHA] [--focus TEXT]
[--post-findings true|false] --idempotency-key KEY`. No author's loop is changed;
the parent reads the verdict and stops/closes the reviewer normally. Pending or
red checks do not prevent a standalone review, but the fetched head must still
match the bound PR before launch. Posting defaults to false. Usual capacity,
takeover, identity, unused-worktree budget and cleanup rules apply. The composite
returns a launch operation whose `resultId` is the reviewer ID; query the caller's
key after a lost response. Closed reports survive only while their checkout does.

### Attention waits (#1396)

`wait_for({ mode: "attention", timeoutMs: 25000 })` observes all children
owned by the current live orchestrator grant, including reviewers and retained
exited children. Launch, close, takeover and ownership changes take effect during
an armed wait. Attention mode accepts neither `ids` nor `after` and is independent
of the concurrent-child limit. Dispatcher waits keep their existing schema.

Each event contains a child `id`, a `kind` and a short server-generated `reason`.
`handoff` includes `seq` and uses its status as the reason. Use `read_handoff` for
the report. No names, terminal contents, verdict text, reports or links appear
in the result.

| Kind | Delivery condition |
| --- | --- |
| `needs_input`, `permission` | A current verdict classifies a new input or permission episode. Execution identifies a fresh block even when working and blocked updates are coalesced. |
| `handoff` | A new unread handoff arrives outside an active review loop |
| `review_escalated`, `review_clean` | The author's loop escalates or approves changes. A reviewer who exits or remains settled and idle without a verdict for five minutes reports `missing verdict` on the author's loop. |
| `waiting_on_parent` | The author's loop requests its parent's help |
| `stall` | An author stays idle or exited in building or fixing for five minutes without advancing its phase, turn, invocation or handoff. A live reviewer who stays idle in reviewing for five minutes without a handoff also qualifies. A participant waiting for an available slot does not qualify. For a done author, missing, unsettled, unknown or `none` checks get a specific reason (#1395). |
| `checks_failed` | A settled forge observation shows a failure after all required checks on an idle or exited child's open PR have finished. The grant deduplicates by child, head and terminal conclusion set while that identity is retained. Within an automatic loop this is attributed to the author. |

Every result supplies a `cursor`. Start without a cursor and pass each returned
cursor into the next call, including after a timeout. If a response is lost,
retry with the last cursor you received. The in-memory journal observes changes
between waits and replays unacknowledged events in order, up to 100 per response.
It keeps up to 4096 events per grant. If the cursor is older than the retained
window or an unread handoff notification loses its report to the 20-report
retention limit, the response omits the unavailable report and signals
`overflow: true`. The grant retains up to 4096 failure identities and continues
delivering new failures when older identities expire. Expiring a failure
identity also signals `overflow: true`; an older failure can be reported again
if it returns after its identity expires. Inspect your current children before
continuing.
Events for a child leave the journal when it leaves the caller's ownership or is
closed. An armed wait continues to follow the remaining children. Successful `read_handoff` removes handoff
notifications through the read sequence, including reads that complete while a
wait is preparing its response. If the read clears the only event, the wait
continues until another event arrives or its original deadline expires.
Journal and handoff read state survive MCP and CLI reconnects to the same grant.
A new grant or app restart rejects an old attention cursor and replays retained
unread reports for each restored child outside an active review loop, oldest
sequence first. A gap before the oldest retained report sets `overflow: true`.
See [handoff read lifetime](control-handoffs.md#child-handoffs-514).

Addressed board posts use the existing separate `board.event` / `boardAfter`
cursor. A board wake contains no post text. Use one bounded wait at a time.
The default is 25 seconds and the maximum is 30 seconds. `timedOut` is true
when the deadline arrives without attention, an overflow, or a board change.

### Local message board (#973)

Only the current live repository orchestrator can call `board_threads`,
`board_read`, `board_post` and `board_resolve`. Children, ordinary agents,
paired human CLI grants, revoked and replaced orchestrators are refused.
Identity is derived from the grant, never a payload field. Unknown fields fail
closed. Threads are scoped to opening/addressed repositories.

| Method | Parameters | Result |
| --- | --- | --- |
| `board_threads` | optional `state`, `after` thread ID | `repositories`, up to 100 `threads`, `next`, `untrusted`, `notice` |
| `board_read` | `thread`, optional `after` post ID | `thread`, up to eight `posts`, `next`, `untrusted`, `notice` |
| `board_post` | `thread` OR `to` repository ID array and `title`; `kind`, `text`, optional `links`, `questions` for kind `question`, `idempotencyKey` | operation; `resultId` is the thread ID |
| `board_resolve` | `thread`, optional `post` to withdraw an owned question post, `idempotencyKey` | operation; `resultId` is the thread ID |

Kinds are request, answer, decision-needed, fyi, link and question. Bounds, states and main's
append seam are defined in [message board ownership](../areas/message-board.md).
Every mutation uses the existing durable intent/audit and actor-scoped operation
lookup. Lost responses must be reconciled using `operation_status` with the same
key. Human replies and resolution also require idempotency keys, with receipts
persisted atomically with the accepted write. No author field is accepted.
Agent thread resolution refuses while a question from another repository is
open, checking, or stale. Agents can withdraw their own question posts by post ID.

```text
foom board threads [--category topics|children] [--state S] [--after THREAD]
foom board read THREAD [--after POST]
foom board post (--thread ID | --new --to REPO [--to REPO] --title T) --kind K --text-file FILE|- [--questions-file FILE|-] [--link URL] --idempotency-key KEY
foom board resolve THREAD [--post ID] --idempotency-key KEY
```

`wait_for` also accepts optional `boardAfter`, the `board.event` cursor from its
previous result. Results include `board: {event, changed}` when the board is
available. A new post by another author in a thread addressed to or opened by the
caller changes this cursor. Own posts, state changes and unrelated threads do not.
With no board cursor, capture the current one. Empty `ids` supports a board-only
wait. `foom wait-for --until-event` now works with no children and shares its
existing invalidation subscription and deadline scheduler; use `--board-after`
to retain the board cursor between calls. MCP remains bounded to 30 seconds and
rejects `untilEvent`; the CLI's blocking form is unchanged. Revocation/disconnect
releases the wait. Board event metadata contains no post text.


#### Structured decisions (#1297)

Use `board_post` with `kind: "question"` and `questions`, or pass
`--kind question --questions-file FILE` to the CLI. The JSON file contains the
questions array and the ordinary `--text-file` supplies the post text. An
example question object:

```json
{
  "title": "Approve the screenshots for review?",
  "detail": "Both Eclipse themes are included.",
  "options": [
    {"id": "approve", "label": "Approve"},
    {"id": "revise", "label": "Request changes", "hint": "Keep the PR in draft"}
  ],
  "preview": {"path": "out/screenshots.html", "relativeTo": "worktree"},
  "subject": {"pullRequest": 340, "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
}
```

Use 1–4 questions, 2–4 options per question and distinct option IDs within each
question. The serialized array is bounded to 8192 UTF-8 bytes. Preview paths are
relative to the posting checkout by default. Use `relativeTo: "repository"` to
select that repository's main checkout. Subject heads are full 40- or
64-digit hexadecimal SHAs. Unknown fields fail closed.

Read the post ID and per-question state through `board_read`. Call
`board_resolve` with `{ thread, post, idempotencyKey }` to withdraw an owned open
question post without resolving its thread. Plain-text answer posts continue to
carry factual replies. Structured `answers` can only be created via trusted
human renderer IPC. The response post's author is `human` and each answer
contains `post`, zero-based `index`, `option` or `other`, and the original
`subject` when present. Main rejects client-supplied author and subject fields
on the answer path. An answer or observed stale head changes the board cursor
for the question's repository. Submitted answers also use the existing opt-in
idle wake. The fixed notice names only the Board and tool methods.


### Child thread events (#974)

`board_threads` accepts optional `category: "topics" | "children"`; omission lists
both. Child threads carry main-owned `child: {id, worktreeId, removedAt?}` metadata.
Current repository orchestrators can read these retained records, but `board_post`
and `board_resolve` refuse child threads. Human notes remain supported.

`prompt` additionally accepts optional boolean `sensitive` and `automatic`.
CLI flags are `--sensitive` and `--automatic` (no value). Use sensitive for credential
answers, or `send_keys`; the original prompt is delivered but omitted from persistent
board records. Existing credential/provider attention defaults to sensitive.
Automatic labels continuation nudges. Key values are never recorded.
See [main's recording rules](../areas/message-board.md#child-conversation-threads-974).


### Child host pressure (#1046)

Control API, MCP and CLI child launches measure the target at launch time, never
from Settings caches. `host_busy` is a failed, retryable launch with no process
started. Wait and retry with a fresh idempotency key (the original key keeps its
original result), or choose another host/worktree. Human sidebar/tile launches
and attachment to an already running session are never refused by this policy.

Launch operations include `pressure: {measured: false}` when measurement is
unavailable, including compatible older daemons without `childPressure: 1`.
Measured results contain `{measured: true, loadPerCore, memoryAvailable,
memoryTotal, sessions, reservations, budget}`. Memory is in bytes; sessions counts
running Foom agents on that machine, including human agents; reservations counts
other child launches preparing there. No paths or process details are included.
The operation lookup and idempotent reply retain these facts.

Refuse at one-minute load/core ≥ 1.0, available memory below max(1 GiB, 10% of
total), or sessions + reservations ≥ budget. Budget is
max(1, min(CPU cores, floor(total memory / 4 GiB))). Reservations span preparation
through publication of the running session and release on failure/cancellation.
Linux uses MemAvailable; macOS uses free + inactive + speculative vm_stat pages,
never freemem alone. Windows uses available physical memory (loadavg is unavailable
and reports zero). Unreadable measurements allow launch with measured false.

The remote hello advertises `childPressure: 1`; new hubs then send
`spec.childPressure: true` only for automated child starts. The daemon measures
fresh facts and reserves across profiles/connections before provider preparation.
`agent-prepared` and `agent-failed` may carry validated `pressure` facts. Hubs omit
the new request field for older daemons and report unmeasured; reattachment sends
no fresh start. Human launches omit admission, including human remote Resume.
Review loops retry host_busy every five seconds for at most five minutes, then
escalate as launch failed. Cancellation releases the retry timer. Other launch
failures retain their existing behavior. No threshold setting is added.

### Provider selection (#1121)

`launch.agent`, one-shot `review.agent`, and review-loop `review.agent` are optional.
Omission uses the single user-chosen Settings → General **Default agent**
(`defaultAgent` in settings.json, provider ID or null). It starts unset. Without a
configured default, launch and one-shot review return `agent_required`; an omitted
loop reviewer returns `review_agent_required`. Supply `agent` (CLI `--agent`, or
`--review-agent` for the loop), or choose the default. Explicit invalid or
unavailable providers refuse under the same installed-provider validation as launch;
Foom never selects the first installed provider or falls back to another vendor.
This changes no child authority: reviewers cannot launch or prompt agents.

## Close cleanup visibility (#1048)

`sessions`, `session_state` and wait observations retain an exited session during
Close cleanup and add `closeState: "closing"`; cleanup failure exposes
`closeState: "failed"`. This field participates in the session revision. The close
operation cannot report success until worktree and terminal cleanup settle. Its
existing pending-confirmation, conflict, declined, failed and indeterminate rules
remain authoritative. A hidden board row is not proof of completed cleanup.

### Dispatcher launches (#1300)

`repos` lists registered local Git repositories, their pre-approval status,
their active orchestrators, PR summaries and open decision titles. Launch
selectors use the exact registered path in the returned `repo` field.
The response includes up to 16 repositories and fits the complete 256 KiB MCP
response budget. Pass `nextCursor` as `after` to continue, including when the
byte budget shortens a page. Main verifies the cursor and the Git checkouts
needed for the current page and its lookahead. An unavailable or unregistered
cursor returns `not_found`.

`launch_orchestrator` requires `repo`, `agent`, `prompt` and `idempotencyKey`, with
optional `host` and `reason`. The result is an operation receipt. For unapproved
repositories its initial state is `pending_confirmation`. Use
`operation_status` under the same grant to read the human's decision and the
launch result. A retry with the original key and payload returns that receipt
even if the source repository has moved. Prompt and stop similarly return the
existing receipt after the target goes away.

`prompt`, `stop`, `session_state`, `read_handoff` and bounded `wait_for` accept
only the dispatcher's adopted or launched orchestrator IDs. Dispatcher prompts
accept `id`, `text` and `idempotencyKey`. Dispatcher waits require 1–16
distinct `ids` and accept `after` revisions by ID and `timeoutMs` from zero
to 30,000. Launch grants and answers remain human board actions.
See [Dispatcher](../areas/dispatcher.md).
