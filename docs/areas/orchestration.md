# Orchestration

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/orchestration.md).

## Orchestration

This area owns feature composition, role transitions, child worktree/launch/close
lifecycle and review automation. [Control](control.md#control-plane) owns service
authentication and durable operation/audit storage; [child authority](child-authority.md)
owns authorization and the input, tail and wait capabilities.

**Orchestrators and children implemented in #155.**
`main/control/orchestration-authority.ts` owns slots, limits, ownership checks,
lifecycle and the action history. `orchestration-mutations.ts` implements worktree
creation/removal and child launch/stop/close; `orchestration.ts` dispatches calls
and implements child input, handoff reads, tails and waits. The classes share
the authority module through inheritance, keeping all parent/generation and child
ownership checks in one place. `orchestration.d.ts` holds their host and state
contracts. The main-only leaf modules `worktree-creation-error.ts` and
`control/orchestration-limits.ts` own the shared uncertain-creation error and unused
worktree bound, so Git helpers and session persistence do not load orchestration
implementations for these primitives.

`review-effects.ts` owns review snapshot reads and durable stop/launch/resume effects;
`ReviewLoops` retains phase and evidence ownership. Effects receive captured child
capabilities that revalidate exact live parent/child identities after durable
intent and in the host's pre-spawn callback. Authority alone reserves capacity
and updates child membership/exit state. `finished-child-closer.ts` owns close
eligibility, settled exit-observation interests and one-shot durable automatic
closes, using owned-child capabilities and the loop's retention query. Failed
closes require a new manual action. `orchestration-automation.ts`
only composes the child-event subscription and disposal for unread events, loops
and the closer; it holds no authority state. `WorkspaceContext` wires main's
worktree creation, agent launch,
stop, close, host tail and removal effects. Role changes and child worktree/agent
launches live in `orchestration-commands.ts`. Service calls enter this composition
through asynchronous `call` dispatch;
adapter/tool exposure follows [MCP](mcp.md), and capability authorization follows
[child authority](child-authority.md). See [the mutation contract](../contracts/control-mutations.md#orchestrators-and-children-155).

A running agent session's menu offers **Make orchestrator…**, and **Revoke
orchestrator** on the active one (#303). There is no orchestrator launch. Main checks
the session is a running, non-config agent that is not an un-taken-over child, then
asks through the trusted dialog, which discloses the output path and names any
orchestrator it would replace. After the dialog it rechecks the session and the
current orchestrator, checks that the recipient has no unsettled launch or creation
effects, revokes the old one, reserves the repository's slot, swaps
the grant's principal (`ControlService.setRole`) and binds the slot. Every
orchestrator has the CLI fallback; Antigravity can be elevated without interactive
prompt support. Child worktree creation with `branch` requires a new local branch, refuses
checked-out branches, and starts from HEAD even when a same-named remote ref exists.
An existing child creation refusal can carry the `no-commits` diagnostic for an
unborn repository with no commits reachable from refs. An unused branch still
follows the installed Git's orphan worktree behavior. Clients opt into this
diagnostic independently of the other launch refusals.

Late refusals settle the original operation even after the requesting client
disconnects. The existing launch-refusals opt-in enables the fixed reasons
and [retry guidance](../contracts/control-mutations.md#launch-failure-reasons).
Policy refusals are terminal. For a child that exits before a handoff, the
parent can read its observed exit code and a redacted, bounded final tail in main memory under its existing parent-only
read grant. This covers exits during launch and remote children whose host
later discards the terminal. Close, takeover and a new invocation end access
to that snapshot.

The narrow `pullRequest` path (#337) resolves an open PR through the #340 forge
provider, rejects forks and the default branch, validates its head, fetches from
main-selected origin and tracks origin's branch for plain push. An orchestrator's
own unused checkout may be reused after identity checks; other checked-out heads
are refused. With `pullRequest` and `review: true` (#843), main instead creates
a detached checkout at the fetched PR head without any branch, including when
the author has the branch checked out. Closing its reviewer uses the
[narrow review removal exception](../contracts/control-mutations.md#orchestrators-and-children-155),
with trusted confirmation when the proof fails. All creation paths share the unused budget, branch locks and forge tracking. Children launch with
the user's default arguments, with optional manifest-validated model/effort
replacement (#853; refused, never stripped, when defaults bypass permissions), `sharedCheckout` off, a read-only grant
naming their parent, and an optional prompt as one final argv entry. Claude Code
and Codex place `--` immediately before that prompt, after all launch options, so
variadic options cannot consume it. Launches without a prompt omit the terminator. Exit,
removal or revocation of the parent ends its authority, aborts pending removal
dialogs and frees the slot; children keep running. Snapshots carry a main-computed `orchestration`
view (role, children, last 20 actions); validated session metadata retains bounded history across restart. `take-over` is a sidebar
command that removes the orchestrator's stop, close, tail and wait access to that child.
Main resolves `showNewChildren` at launch. The default `always` shows children,
`never` skips placement, and `orchestrator` skips it only for explicit `show: false`.
Only the last case saves `hiddenByOrchestrator` on the session for the sidebar
glyph and label. Attention and authority are independent of this display preference.
Shown children send a background placement event to the parent's board (or the
current board when hidden). The renderer queues it until inventory arrives, uses
sidebar placement without replacing the current tile, and preserves focus. Restore
sends no placement event. `close` accepts only owned, exited children and delegates
to the normal sidebar close path; the final screen is discarded while the checkout,
branch and review state remain for ordinary worktrees. Foom-created detached
review checkouts instead use the narrow #843 removal exception above.

For a sequential one-shot review, `review.authorId` borrows that exact owned
idle/exited author's checkout under the [#1232 lease and drift contract](../orchestration.md#reviews-in-the-authors-checkout-1232).
The automatic #690 loop already uses the author's checkout after stopping the
author; #1232 adds this explicit one-shot placement without altering loop phases.
A separate #843 checkout remains appropriate while the author keeps working.

## Same-session resume and re-grant (#1081)

A provider pause inside a live process leaves the grant and role intact. Host exit
revokes its credentials and retires authority; previously the tile's Resume path
created an ordinary grant, and re-grant retained only history, stranding children.
MCP reinitialization alone does not replace a control principal or revoke its role.

Resume of the same main-owned tile may restore the role with fresh credentials
when its human grant accepted the current Resume disclosure in this app lifetime,
it held the role at exit, and its own recorded repository-root and checkout identities still match,
the installed agent passes the shared restart/Resume provider gate (per-launch MCP,
restore control and no config-origin provider using a built-in ID), and no intervening
grant, explicit revoke, removal or new conversation invalidated that provenance. Main reserves the repository slot and
rechecks the captured provenance before spawn and after the host returns. Revoke also cancels recovery
for an exited parent; if it wins while spawn completes, the new process stays
live with an ordinary grant. A pasted conversation or a different
tile never establishes this authority. The recorded conversation ID selects the
provider conversation; it is not independent authority provenance. A failed launch
releases its reservation. An exit during spawn retires the new authority and frees
the slot even when the terminal ID still has a retired parent record. Parent exits
are observed only within that tile’s specific Resume invocation and discarded when
it finishes; an unrelated retired parent’s exit cannot poison a later grant.

For a supported provider, the trusted Make orchestrator disclosure distinguishes
two cases: a role running at quit is restored on launch without asking when
**Restore sessions on launch** is on (the default); an exited tile’s Resume can
recover its role and children without asking again only until Foom restarts,
and Revoke cancels that recovery. Unsupported providers receive no Resume promise.
Restart persists both identities separately and compares each with the same
path, so a parent in a linked worktree restores too. Replaced repositories or
parent checkouts grant no recovered authority. Legacy repository-only records
can prove the main checkout; linked tiles without a saved checkout identity
resume ordinarily until explicitly granted again.
Consent is main-owned, transient state set only by this trusted grant; neither a
saved role nor a renderer projection creates it. A role restored at restart may
continue under the established restart contract, but its later manual Resume is
ordinary until the human revokes and re-grants with the current disclosure. An exited parent with pending recovery offers **Revoke
orchestrator** in its menu; after revocation Resume starts ordinarily. Agents
without MCP or restore control also resume ordinarily.

The trusted Make orchestrator disclosure limits re-grant recovery to the same tile
and repository before Foom restarts. Each parent retains its own immutable
repository-root and checkout identities; another tile’s interim grant cannot
replace that proof. Re-grant validates both before the dialog and again before
revoking a current orchestrator, and binding refuses mismatched records. It restores its retained prior children, retained handoffs and created
worktrees. Main carries those records into a new authority object, retaining host
placement, takeover flags and handoff read cursors. Restart restores the cursor
from the private child record when that relationship is revalidated. Legacy
records without a saved cursor treat all retained reports as unread. Old capabilities,
waits, operations and confirmations remain invalid. Existing checkout identity and
removal checks still apply. Taken-over children stay under human control; transfer
to another session grants none of the former parent's children. Ended review loops
stay ended; recovery never restarts automation or replays actions.

## Unread child handoffs (#1280)

Revision and long waits re-evaluate the live child set when IDs are omitted or
empty. Explicit lists retain their per-child checks and configured limit. An
unread report always includes its child in the changed IDs, even when the
client supplied a current revision or event cursor. The `until` filters restrict
wakes to handoffs alone or to handoffs plus actionable child and review states.
The `sessions` summary includes unread owned reviewer reports across pages.
See the [handoff contract](../contracts/control-handoffs.md#child-handoffs-514).

## Optional child build/review loop (#690)

Only an orchestrator's `launch` accepts `review: {show?: boolean, rounds?, agent?, model?, effort?, focus?, postFindings?, parentWaitMinutes?}`.
Under **Let orchestrator choose**, `review.show` controls placement for every
reviewer in this launch only. It defaults to true and is never inherited.
Supplying only `show` inside `review` keeps the same loop selection as omitting
`review`. Saved options still apply, a PR can use implicit review, and unbound
work without saved options skips review. An explicit `review: {}` still opts in.

Validate `focus` like one-shot review scope (1–4096 UTF-8 bytes). Save it with
the worktree options and loop state. Each round appends it once to the reviewer
brief as JSON-quoted, untrusted scope from the orchestrator. Read-only and
no-merge rules always apply. Restart preserves the scope without resuming a loop.
An unbound launch without supplied or saved review options skips the loop.
Settings → General → **Review rounds** sets the default and maximum for
new launch review loops, including PR-bound launches (integer 1–10, default 5).
A lower positive count is allowed. Higher requests fail with
`review_rounds_exceeded`. Running loops keep their original limit.
A continuation that inherits review options keeps the saved count up to the
current limit. A saved zero skips review. An explicit count overrides the saved
count and must stay within the limit. One-shot `foom review` is unaffected.
Posting defaults to off.
Set `rounds: 0` to skip review for the launch while keeping any PR binding.
Both author and reviewer providers must support resume for an enabled loop. Review-enabled task prompts
reserve the fixed author brief within the combined 16 KiB UTF-8 launch limit;
oversized requests refuse before creating a launch operation. Main runs
fixed sequential steps; agents receive no orchestration authority. Review checkouts
and standalone reviewers only accept loop options with `rounds: 0`. The `pullRequest` launch
field binds PR identity and does not select the reviewer role. The human
New-worktree flow has no review option. This is the final scope decision recorded
on #690; there is no parentless-agent handoff capability.

The author keeps one PR, waits for green required checks, and hands off `done`.
Main verifies an open PR and a successful (or empty) required-check set
whose head matches the checkout HEAD before stopping the author through the normal host
session stop path (signal the process group, wait briefly, then force). Main waits
for the observed exit before launching a reviewer in the same checkout. Invalid
handoffs escalate without stopping the process.
It rechecks the observed PR/check facts after capacity waits and immediately before
spawning, so a newly red or changed head cannot pass on an earlier green result.
If a checkout refresh makes the check result unavailable at a launch guard,
main defers the launch and retries within the five-minute check wait. This also
applies when resuming the author after a findings verdict. Once a deferred launch
reaches its check deadline, the launch guard escalates as `checks not green` even
if a refresh has since settled green.
A fresh author done handoff requests a settled forge read. While evidence is
missing, pending, unknown or for an older head, the loop waits up to five minutes
for the tracker to report a current result. Confirmed red checks on the checkout
head, a closed or different PR, or expiry escalate as `checks not green`.
When a refresh defers a handoff or launch, the loop registers for the checkout's
next settled sample so an unchanged check result can advance it immediately.
A failed author handoff ends the loop even if CI later recovers. Current red
checks matching the PR and checkout head use `checks not green`; other failures
use `author failed`. The orchestrator can read the original handoff for context.
The reviewer gets a fixed brief: reproduced correctness/security bugs only, no
style nits or edits, then a structured verdict handoff. Main validates the verdict
and unchanged
worktree before stopping the reviewer through the same host path and waiting for
exit. Signal exit codes from these requested stops do not fail the loop; unexpected
nonzero exits still escalate. Each automated stop records durable action intent
and rechecks live authority, the latest handoff sequence/status, HEAD, worktree
snapshot and green required checks after that write and immediately before
signaling. Changed evidence cancels that stop and re-evaluates the same loop.
Only a host acknowledgement that it signaled a running process grants the expected
stop-exit exemption; a natural nonzero exit with a verdict still fails even when it races
a snapshot or stop intent. A reviewer who exits without a verdict, or remains
settled and idle without one for five minutes, escalates as `missing verdict`.
The reviewer and its checkout stay available for inspection. Working turns and
permission or input prompts do not count as settled idle time. Once the host
acknowledges a stop or reports a natural exit, main waits up to 30 seconds for
its inventory to show the exit, without repeated stops. Expiry escalates as
`exit not observed`. Main compares HEAD, index entry modes/object IDs/stages and semantic flags
(skip-worktree, assume-unchanged and intent-to-add), sparse-checkout and local
exclusion rules, and tracked/untracked non-ignored file bytes and modes
against the pre-review snapshot. Git stat-cache refreshes from read-only status/diff
commands do not change the snapshot. Unsupported index debug metadata fails closed.
Snapshot reads are bounded (10,000 files, 32 MiB
of file content); unavailable snapshots fail closed. Symlinks are hashed without
following their targets; redirected ancestors, special files and submodule
working directories refuse a snapshot.

Findings pass as quoted JSON data in a fixed author-resume template. Main resumes
the captured author conversation under the same terminal ID, using the provider's
existing resume argv and fresh credentials. It never writes prompts or Enter to
a running PTY. The next review waits for another validated author handoff and
host-observed exit. A clean
verdict, round cap, failed author report, blocked/failed reviewer report, missing report/verdict, unavailable
conversation, non-green checks, changed worktree or launch failure ends the loop
and raises a readable event for the parent. Clean still requires the orchestrator's
final verification and merge decision. Foom never merges or makes forge writes.

Reviewers are ordinary owned children and consume the existing per-parent budget.
Main resolves `review.show` independently under the same setting when the author
launches. It retains that decision for every round of this loop only. Reviewers
never take focus and author resumes retain their tile.
Each transition reserves a slot before asynchronous work, waits when full, and
rechecks ownership and cancellation immediately before spawning. Handoffs remain
readable under each participant's ID. State is exposed in session metadata and
shown in words in sidebar rows and tile titles. Human or parent stopping,
takeover, parent exit or revocation ends automation. Saved loop participants remain dormant and show
`Escalated: restored`; restoration never silently launches a loop step.

An author's `blocked` handoff enters `waiting-on-parent`, shown as **Waiting on
parent**, without stopping its process or spending a review round. The owning
orchestrator's explicit `prompt` resumes the preceding Building or Fixing phase only after input delivery
succeeds and live ownership is rechecked. `send_keys`, human terminal input,
foreign parents and failed/ambiguous prompt deliveries cannot resume it. A prompt
must target the live author process; Foom never injects input or relaunches an
exited blocked author on its own. The next fresh `done` handoff and exit use the
usual green-check and worktree validation before review. A fresh `failed` report
still escalates. Waiting uses one deadline timer per loop, with no polling;
`review.parentWaitMinutes` configures 1–1440 minutes, default 180 (three hours).
The console flag is `--review-parent-wait-minutes`. Expiry escalates with
`author blocked`; prompting, cancellation and removal release the timer.

Review invalidations coalesce separately for each loop. A change arriving during
an asynchronous step requests at most one follow-up check of that same loop;
completing a check never invalidates sibling loops. Unchanged running children
settle without polling or a self-sustaining Promise microtask cycle, leaving main
able to service control and UI requests. Clean and escalated loops, including
restored participants, do not advance on later invalidations.

`postFindings: true` explicitly asks the reviewer to post its verdict and findings
as a PR review comment using its own `gh` login. It is off by default. Main stores
no forge tokens and performs no write; posting is the agent's own CLI action.

Settings → General **Close finished agents** defaults to on. Existing child-event
invalidations check exited owned agents: reviewers become eligible only after the
loop accepts their verdict and observes their exit; authors and ordinary children
need a MERGED or CLOSED PR. Active loop authors (including waiting on parent) stay
open until the loop is clean or ended. Needs-you/unread attention, blocked sessions,
takeover, starting or running sessions and children without a PR stay open (accepted
reviewers need no PR). The normal sidebar close path discards the final screen and
removes the tile and row, keeping the checkout, branch and remaining loop state.
Closing an accepted reviewer preserves its author's loop. Automatic Close and
review launches are serialized by checkout so they can acquire its lease in
turn. Automatic closes persist normal close intent and recheck the live parent,
ownership, setting and eligibility after that write. Audit failure leaves the
session visible. Disabling the switch retains finished sessions. No polling, new
timer, Git command or forge request is
added; unchanged metadata settles, and failed close attempts retain the session
without automatic retries.

For explicit reviews and implicit reviews that reach a round, automatic close
retains the final participant to preserve the review record. An exited reviewer
with an accepted, unread handoff keeps its author open even if the PR merges or
closes. Eligible reviewers get automatic Close priority so the author can retain
the review record. Unread review attention also keeps the author open even when
its row is quiet. An implicit
PR review that stops or escalates before round one leaves the author eligible
for ordinary PR-based auto-close. Main still requires a settled MERGED or CLOSED
PR and the ordinary ownership, exit and session attention checks.
PR-based closure uses only a successful observation after the exit-triggered
recheck has settled. A response from an older in-flight read cannot qualify. The
existing forge completion invalidation wakes closure even for unchanged PR metadata;
the settled read is checked synchronously again immediately before close.

## Registered-host placement (#756)

`create_worktree` accepts an optional registered SSH `host`. Omission keeps local
creation; specifying one prepares the origin-derived checkout inside that host’s approved code folder when absent, then creates the worktree, branching from its fetched default (or its validated PR branch). The
returned worktree ID is host-bound and opaque, even when two hosts use identical
paths. `launch.host`, when supplied, must match that worktree. Omission retains the
created worktree's host; it never moves work or chooses a host. Remote inventory is
checked before launch preparation, using [the shared host service](hosts.md).
Concurrent first-use checkout preparation is shared. Clone failures return the closed
`origin-auth`, `origin-host-key`, `origin-unreachable`, `timed-out` or `checkout-invalid`
reason on the failed operation without charging the unused-worktree budget. Once
worktree creation is dispatched, ambiguous failures remain indeterminate and charged.

The hub owns child grants, limits, operation IDs and launch reservations across
hosts. Remote children retain exactly handoff, manual and sanitized whoami.
A captured remote checkout identity is checked through management and in agent
preparation; the daemon checks it again immediately before PTY creation. The host
also refuses removal during prepared/running launches. Main holds its operation
reservation through launch/removal and rechecks parent authority before spawning.

Remote removal retains trusted confirmation and compares the exact identity and
changes again on the host before deletion, keeping the branch. Unavailable remote
merged-clean proof falls back to review; local auto-removal policy is unchanged.
A lost removal result is indeterminate. Sidebar checkout labels include the SSH
host in text. Session metadata retains actual placement and adds `host` (null for
Local). Orchestrator `sessions` reads include host resource and agent observations.
Request cached observations in `session_state` with `includeHosts: true` or
`foom session-state ID --include-hosts`. Host filters narrow the returned rows. Remote ownership/reattachment after hub restart
follows #757 PR 2. Detached remote review checkouts and developer spike mappings
retain `remote_review_unsupported`.

Registered remote children support the same optional sequential loop (#942).
A read-only `snapshot-worktree` management operation validates registration,
approved folder, canonical checkout membership, creation identity and origin,
then returns only HEAD and a SHA-256 digest. The digest pins branch/origin,
index semantics, exclusion rules and tracked/untracked bytes under the local
snapshot's 10,000-file / 32 MiB limits; bytes never leave the host. Cancellation,
disconnect, unavailable evidence and identity changes refuse advancement.
Main pins each round's evidence, retains the shared forge/capacity/ownership
checks, and sends the pinned snapshot only in the private typed launch protocol.
The daemon recomputes it after preparation and immediately before starting either
the reviewer or resumed author. The captured author conversation and terminal ID
stay in main; only the conversation needed by the provider reaches its resume argv.
Reviewers receive fresh ordinary restricted child grants with exactly handoff,
manual and sanitized whoami, never hub terminal IDs or control credentials.
This adds no remote previews, merge authority or detached-review cleanup exception.

### Retained review evidence (#972)

The author’s review state includes `lastVerdict`, the latest accepted verdict and
its bounded findings as untrusted child-authored data, including at the round cap.
Closing a reviewer discards its screen but retains its handoffs with the owning
parent’s worktree record until that checkout is removed. Reads revalidate checkout
identity and live parent authority; takeover and revocation do not grant access.

### PR continuation and standalone review (#972)

The owning parent's `launch` may reuse its worktree after every prior session
there exited and closed, rechecking the empty checkout at the spawn boundary.
PR numbers and review options persist with owned-worktree metadata and are
inherited on continuation. Failed launches preserve the previous budget state.
Explicit `launch.pullRequest` resolves before spawn. Failed resolution returns
`pr_binding_unresolved` and a known checkout HEAD mismatch returns
`pr_head_mismatch`. Forge
tracking retains actual checkout identity/branch separately from the validated
PR head branch. Existing head, check, capacity and cancellation gates remain.
New tasks may launch before creating their first PR and bind on first completion.

The orchestrator's `review` mutation composes detached PR creation and one ordinary
selected-provider launch under a durable outer launch operation. Its key reconciles the
entire action; internal operations have derived keys. It supplies the standard
read-only verdict brief, optional full-SHA `since` and quoted `focus`. It validates
that the detached checkout head matches the resolved PR before launch and checks
the checkout snapshot again after agent preparation, then rechecks cached PR head and live authority immediately before spawn. It does not attach to any author's loop
or resume an author. The parent reads the handoff and stops/closes the reviewer;
posting requires explicit `postFindings`. See the [mutation contract](../contracts/control-mutations.md#review-continuation-and-explicit-binding-972).

## Local message board (#973)

Current orchestrators and the human exchange local topic threads through the
[message board](message-board.md). Children have no board authority. Board posts
are untrusted data and never authorize work; only human posts count as decisions.
The shared wait watcher also observes new addressed board posts.


## Child launch pressure (#1046)

Automated launch and review steps use the target machine's fresh pressure policy
in addition to per-parent capacity. A retryable `host_busy` preserves the unused
checkout and starts no child. Review steps wait and retry every five seconds for
five minutes before escalating; they revalidate ownership and review evidence on
each attempt. Human launches bypass this policy. See [control pressure](../contracts/control-mutations.md#child-host-pressure-1046).

## Background Close recovery (#1048)

The finished-child closer starts no new attempt for sessions marked closing or failed
cleanup, including restored interrupted closes. Its own in-flight close may still
revalidate the closing record it retains. It must not consume another automatic
close attempt or repeat deletion while the user reviews a retained failure row. Manual Close
and the original removal authority checks still own explicit retries.

## Approval queue (#1105)

The session menu's **Make orchestrator…** opens the trusted disclosure
immediately in the requesting board (#1306). The [dialog mockup](../mockups/dialogs.html)
shows its layout. The authority row in the [approval queue mockup](../mockups/approvals.html)
illustrates queued requests from other sources.

Agent/background worktree removals and authority requests appear in one app-wide
trusted approval queue, with attributed independent rows and an amber labelled
waiting count in every board. New requests append without focusing the dialog or
interrupting terminal input. Duplicate requests merge; revocation, withdrawal,
expiry and external completion remove their own pending rows. All ready clean
worktree removals can share one bulk decision, including off-screen rows (#1293).
Removals with tracked changes or untracked files, authority, plugin trust, host
trust and credential grants require individual approval. Hide/minimize keeps
rows pending. Main rechecks the live actor/generation, checkout identity and
exact disclosed status after consent and immediately before removal. Nothing approves, types terminal input
or grants authority merely by opening, showing or recovering the window.

## Idle parent wake (#548)

`orchestrator-wake.ts` owns the opt-in, transient coalesced queue, interval, live
principal checks and durable `wake` operations. It consumes the existing unread
child-event comparison rather than terminal output. Its host adapter uses current
hook idle, main-owned window focus and guarded terminal-host composer checks,
Escape, a short wait and guarded atomic submission. Revocation/disposal discards
pending work; ambiguous delivery is not retried. This deliberately replaces the
parked absolute safety requirement with the human-accepted
[best-effort policy and residual race](../orchestration.md#opt-in-idle-orchestrator-wake-548).

Each cancel and submit has its own final eligibility check and write in one
synchronous host tick. Main-observed revocation during that check-then-write can
still allow that one write; nothing later is written after withdrawal. This has
no wall-clock bound under OS scheduling and is distinct from the provider menu
race. See the linked best-effort policy for both accepted residuals.

### Managed permission levels (#1078)

A regular child may use Full access only when main resolves an explicit
Settings → Agents choice with matching scope and provider acknowledgement for
its destination. Workspace is opt-in. The launch request, prompt, repository
configuration and bypass default arguments carry no permission authority.
For loop and one-off reviewers, main substitutes the manifest's Workspace
level for a resolved Full access preference. The reviewer role persists when
a reviewer conversation is resumed. The substitution needs no Full access
acknowledgement and refuses if Workspace is unavailable. Reviewers still
refuse bypass from any other source. Reviewer reproductions remain limited by
Workspace, including its read-only Git metadata. A fresh child or resumed
conversation uses the current preference for its destination. A disconnected
remote PTY keeps the original invocation when reattached.
See [per-launch levels](agent-launch.md#per-launch-permission-levels-1078).
