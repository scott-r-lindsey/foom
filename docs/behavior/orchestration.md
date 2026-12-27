# Orchestration

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

## Orchestration and privacy

Foom-launched agents can open readable local Markdown, HTML, PNG, JPEG and WebP previews
through MCP or the console. Previews never take focus, and you can close any of
them. The opener’s session panel and the local action log list “Opened preview
<path>”, including sidebar-only opens and reopens after a human close. These
records contain attribution and paths, never page contents. Preview pages have
no Foom bridge and network access is blocked by default. Agent ownership ends
on exit, revocation or takeover; the preview remains under human control.

The [control-plane design](../orchestration.md) has an authentication and HTTP
foundation, read-only MCP tools, a packaged console CLI and repository
orchestrators. Ordinary agent launches receive a private credential for their own
identity, with no process or file mutation capabilities. Claude Code 2.1.293+ and Codex 0.161.0+ stable releases with their per-launch MCP
help flag receive MCP access to read-only session metadata and preview view actions for readable local documents,
independently of hooks. These tested releases are the version floors. Older or
unparseable versions and missing flags do not attach MCP through those CLI flags.
Antigravity 1.4.2+ attaches through the enabled, intact Foom v4 lifecycle plugin
after its disclosed opt-in installation; other installations retain the CLI
fallback. Managed client policy may deny attachment. These tools
never return terminal output. **Make orchestrator…** in a running Claude Code, Codex or
Antigravity session's menu opens a trusted dialog immediately in that board. Approving
grants that session permission to create worktrees and run up to
the concurrent child limit set in Settings → General (default 4, integer 1–16),
without restarting it; **Revoke orchestrator** takes it back. Re-granting the same
tile before Foom restarts recovers its retained children, handoffs and worktrees in that repository,
except children you took over. A verified Resume in the same tile restores its
role and children without asking again before Foom restarts when its human grant
accepted the current disclosure in this app lifetime, it held that role at exit, its agent
supports MCP and restore control, and no intervening grant or revoke changed it.
The grant dialog discloses this for supported providers. Disk-restored roles do not
inherit this new consent; they later Resume ordinarily until explicitly re-granted. **Revoke orchestrator** is also available in the
exited tile’s menu while recovery is pending; it cancels automatic recovery, so
Resume starts ordinarily.
One session per repository holds the role: making another the orchestrator asks once and
revokes the first. The session keeps its own launch flags, including bypass. Every
agent sees the existing orchestration tools from launch, refused until you grant the role; tell
the agent when you do.
Children cannot orchestrate through Foom and never inherit your launch flags. The orchestrator's panel lists its
actions and their outcomes. Each attached session panel shows MCP Connecting…,
Connected after the first successful authenticated request, or Not connected after
30 seconds. Only the orchestrator uses magenta for this failure; ordinary sessions
record it without alerting. A later request clears the failure. Settings → Agents
shows MCP available or unavailable from the version and capability gate.
You can stop a child or take it over, which ends the orchestrator's access to it. Agents launched outside Foom receive no automatic
access. Agent configuration is attached per launch, with the disclosed opt-in
Antigravity Foom plugin as the sole global installation exception. The plugin
stores no launch credentials; no agent configuration is written into the repository.
With MCP attached, Claude Code pre-approves every tool
on Foom’s own random per-launch server, merging your default allow rules. This
covers previews, session metadata, child handoffs and orchestration; other MCP
servers and non-Foom tools receive no added grant. Managed policy and deny rules
still win. Orchestration calls are refused server-side until you grant the role.
`remove_worktree` still needs human confirmation in Foom; the existing
explicit Auto-remove merged worktrees setting remains the removal exception.
The grant applies only to that launch and never edits global agent configuration.

The packaged `foom` console can inspect session metadata and, for sessions you
made orchestrator, create worktrees, launch, prompt, send keys to and stop children, request worktree
removal, and read bounded tails or handoffs, or wait for child state. Every agent and child gets
the CLI on its process-local PATH, including when MCP is unavailable. Antigravity
uses MCP with its current opt-in plugin and the CLI fallback otherwise. Agents launched by Foom
use only their inherited repository scope. Humans and scripts request pairing with
`--repository PATH`: compare the code in the CLI and Foom's trusted dialog, then
grant read-only access for ten minutes. Pairing expires after 60 seconds and never
grants terminal output, typing or mutation access. Credentials remain in memory.
Optional `--install-cli` / `--uninstall-cli` commands manage only Foom-owned PATH
setup; absolute-path use needs no installation. See [console usage](../contracts/console.md#console-helper-and-local-pairing-154).

Children can report `done`, `blocked` or `failed` with the child-only `handoff`
MCP tool or `foom handoff --status STATUS --summary-file FILE|- --idempotency-key KEY`.
The launch prompt asks them to report before stopping, including after CI fails.
The optional links are HTTPS URLs. Each summary is bounded to 8 KiB; at most ten
links and twenty reports per child are retained. New reports are limited to one
per ten seconds; replaying the same request returns its original result.

If a child handoff, exit or idle turn without a handoff, required-check change,
or PR merge or close goes unread for five minutes, the orchestrator shows Needs
you in its sidebar row and tile, with the steady halo and fixed reason **Child
report unread**. Settings → General offers **Unread child reminder (minutes; 0
turns off)**, an integer from 0–1440 (default 5). The oldest pending event starts
the timer; later events do not postpone it. A successful `read_handoff` or `session_state`
for that child acknowledges its pending events. A validated child-specific
`wait_for` acknowledges existing events when it starts and events it returns. Listing sessions,
reading terminal output and other agents' reads do not. Focusing the orchestrator
acknowledges all its pending child events without changing evaluator attention.
The orchestrator's own Needs you (a permission prompt or a question) keeps its
reason and verdict; the reminder only raises an otherwise quiet orchestrator.
Takeover, close, parent exit or revocation ends the reminder for those children.
Reminders are transient and restart with new observations after an app restart.

The parent pulls a report with `read_handoff` or `foom read-handoff ID [--seq N]`.
That MCP tool is listed only to orchestrators; the CLI remains available after
elevation when a client has cached its original tool list. Revision waits return
while a covered report is unread. Session metadata includes its sequence, status
and unread flag, and `sessions` lists the IDs with unread reports for the owner. Foom never types reports
into a terminal, changes the child's light based on a report, or treats reports as
instructions. Take over, revoke/transfer and parent exit end access. Reports
persist with the child until its row closes; restored ownership restores access.

The child row shows a status word and glyph. Its panel shows the latest summary as
plain text and links that ask before opening in your browser. Only failed reports
use magenta. The Action log records “Handoff #n (status)” and actor/parent IDs,
without summary text or links. Child-authored summaries and links may be sent to
the orchestrator's model provider, just like terminal tails; the Make orchestrator
disclosure names both. Foom itself sends neither to a network service.

An orchestrator can request at most the last 40 lines of each child's terminal,
with likely secrets redacted and each response capped at 16 KiB. These results may
be sent to the orchestrator agent's model provider, under that agent's own provider settings. Repeated reads can collect more output over time. Foom does
not read files, diffs, transcripts or keystrokes for this API; a terminal may print
file contents, diffs or echoed input, and redaction cannot catch every secret.
The Make orchestrator dialog discloses this data path. The agent's own tools and provider
settings continue to govern its other data access.

Foom reads PR or merge request and CI status for board checkouts and
orchestrator-owned child worktrees through the bundled GitHub and GitLab forge
manifests or enabled config manifests. Only explicitly assigned hosts are queried,
using read-only HTTPS or the forge CLI. Native GitHub borrows your gh login. Native GitLab uses the read-only token you enter for that host in Settings. Unknown remotes and unavailable
CLIs leave status absent. Optional display details do not change verified status.
See [forge ownership](../areas/forge.md#forge-observations) for routing and observation
rules.

The [shared forge disclosure](../areas/privacy.md#forge-requests-1432)
covers direct GitHub HTTPS reads, the borrowed CLI login and the request metadata.

Session metadata shows the validated PR/MR head, state and check conclusion, with
its meaning (for example, GitHub required checks or a GitLab head pipeline).
Use `wait_for` with `mode: "attention"` or `foom wait-for --attention`
to wait for actionable events across current children and reviewers. The wait
follows child launches and closes, ignores routine review transitions, and
detects stalls from idle authors and reviewers, and idle children with red checks. Continue with the
returned attention and board cursors. The bundled manual's
`orchestrator-playbook` covers waiting, CI observation and cleanup.
After a lost launch reply, the orchestrator can look up the original operation
and use its [fixed reason](../contracts/control-mutations.md#launch-failure-reasons)
to distinguish a refusal from a temporary failure. If an owned child exits
before reporting, its exit code and final bounded tail remain readable until
the child is closed, including on a registered remote host.
See [attention waits](../contracts/control-mutations.md#attention-waits-1396).
Tracking survives restart without transferring
authority over old children, pauses during sleep and screen lock, and stops on
shutdown. See [the data, persistence and polling contract](../contracts/forge-tracking.md#child-pr-and-required-checks-340).

A granted orchestrator can send text plus submit (`prompt`) and validated logical
keys (`send_keys`) to its own children without per-message human approval, including
permission, credential and provider prompts. Input is available while idle, done
(after a handoff) or working; an exited process cannot receive it. Only its own
non-taken-over children in its repository are eligible. Take over, revocation and
parent exit end this access. Text is bounded to 16 KiB UTF-8 and keys to 64 per
send; every key is validated before any bytes are written. Prompt submission
honors the child's bracketed paste mode. The previous reviewed `reply` flow is
replaced. These capabilities do not isolate processes running as the same OS user.
Worktree removal asks you and rechecks its
identity and changed files. Several pending removals from the same orchestrator
share one trusted dialog with each worktree path, branch, clean/dirty state and
changed files, plus PR number and OPEN/CLOSED/MERGED state when already available
from forge tracking. Approve all, approve a selected subset, or Decline; unselected
items are declined. Dirty approvals explicitly say Discard changes and remove.
Each approved removal rechecks independently; a recheck failure preserves that worktree
and does not stop the others. A single pending removal keeps its ordinary dialog.
Settings → General offers **Auto-remove merged worktrees**, allowing an orchestrator to auto-remove its own clean, fully merged
worktrees with no running sessions across all repositories. In addition to the
existing ancestry and no-unpushed-commits check, the
[locally verified PR rule](worktrees.md#delete-merged-worktrees) qualifies squash
and rebase merges. Both paths require a clean worktree and
are rescanned and rechecked immediately before deletion; this option is off by default. The app menu’s
**Action log** opens searchable local history with actor/parent,
repository/worktree, action, target/result IDs, outcomes and hashes of child input.
It omits input text, terminal tails, credentials and initial prompts.
Search and Action/Outcome filters apply to retained history, with 100 events per page.
Pending confirmation, refused operations and indeterminate delivery are explicit.
**Clear history…** asks for a second click and preserves live operation deduplication.
History stays private and is retained for 30 days in at most five 10 MiB files.
Children appear under their own checkout with a small, dim child glyph and an
independent light. Their tooltip names the parent orchestrator. Hovering, focusing
or selecting a parent highlights its children across checkouts; hovering or
focusing a child highlights its parent. Exited and revoked parents retain their context; close child rows before
closing an exited parent. Children with an unavailable parent remain in their own
checkout. Take over is shown on the child’s panel.

### Child board placement and close (#377)

Settings → General → **Show new children on the board** has three choices.

- **Always show** (default) places every new child and reviewer on the board.
- **Never show** starts them in the sidebar only.
- **Let orchestrator choose** lets the orchestrator request sidebar-only placement
  for a child or for every reviewer in a loop. Omitted choices mean show.

A child hidden by request has a sidebar glyph and the label **Hidden by orchestrator**.
All sidebar-only children retain the Needs you halo, reason and attention counts.
Opening one places it normally and clears the label while visible. Changing the
setting leaves existing tiles alone.

A child shown on launch fills the board's landing spot, then an empty
space, otherwise follows sidebar placement (add a column or replace the least
recently focused non-attention tile). Placement targets the parent's board window,
or the current board if the parent is hidden, without focusing the window, tile
or terminal input. The current tile is never replaced by a background arrival;
when it is the only candidate, placement splits instead. Existing layout limits
still apply. Restored children keep their saved placement and are not placed again.

An orchestrator can `close` its own exited child with `id` and `idempotencyKey`
(`foom close ID --idempotency-key KEY`). It uses the normal exited-session close
path, removing the tile and sidebar row and leaving an empty landing space.
Closing discards the final screen; nothing is retained. Tail first if output is
needed. The worktree, branch and review state remain; worktree removal is separate.
Running and stopping children return `conflict`, taken-over children `forbidden`,
and other orchestrators' children or unknown IDs `not_found`. Close is recorded in
the action log and supports the same operations and idempotency as other mutations.

## Optional build/review loop (#690)

An orchestrator can opt a child into a Foom-run review loop when launching it.
An unbound task without review options skips the loop.
Settings → General → **Review rounds** sets the default and maximum for
new launch review loops, including PR-bound launches (integer 1–10, default 5).
A lower positive count is allowed. Higher requests fail with
`review_rounds_exceeded`. Running loops keep their original limit.
A continuation that inherits review options keeps the saved count up to the
current limit. A saved zero skips review. An explicit count overrides the saved
count and must stay within the limit. One-shot `foom review` is unaffected.
Use `review.focus` (`--review-focus TEXT`) to give every reviewer the same
scope. Hover over the review status in the sidebar or tile to read it.
Use `--review-rounds 0` to skip review even with a bound PR. The reviewer uses the selected provider or
the user-chosen default agent. Review loops require resume support.
The human New-worktree flow has no review option. Ask the orchestrator to launch
a child when a loop is wanted.

The author hands off after its PR's required checks are green. Foom validates the
report, stops the author, and waits for exit before launching a reviewer in that
checkout. After a valid verdict Foom stops the reviewer and resumes the author's
conversation with quoted findings when fixes are needed. Only one step runs in a
checkout at a time.
Reviewers consume the orchestrator's existing child slots and wait if full.
Foom decides reviewer placement once at launch for all rounds. Author resumes
keep their existing tile. Neither step takes keyboard focus.
The sidebar and tile show Building, Reviewing 2/3, Fixing 2/3, Review clean, or
Escalated with a fixed reason. Loop reviewers use a receiving robot with a lens,
named Reviewer, in sidebar rows and tile headers. Authors and children launched
without a loop keep the ordinary receiving mark. Every participant's handoffs remain available to
the orchestrator. Clean also raises attention: the orchestrator verifies the
result and remains the final merge gate.

A blocked author shows **Waiting on parent** until its own orchestrator sends a
`prompt`. That explicit reply resumes Building or Fixing, and the next done report
and exit proceed to review. Waiting does not spend a round. The launch option
`review.parentWaitMinutes` (console: `--review-parent-wait-minutes`) bounds the wait
to 1–1440 minutes, default three hours. Expiry escalates as Author blocked. Human
terminal input and `send_keys` do not resume the loop. The author must keep its
process running to receive the parent's prompt.

A done author can wait up to five minutes for current-head checks to settle.
A launch or author resume deferred for a check refresh escalates as
`checks not green` after its five-minute deadline, even if checks later turn green.
Failed author reports escalate, with `checks not green` when Foom verifies red
checks for that checkout head. A reviewer who exits without a verdict or stays
settled and idle without one for five minutes escalates as `missing verdict` and
remains available to inspect. Blocked or failed reviewers, unresolved check
evidence, reviewer edits, the round cap and launch or resume failures also
escalate.
Stopping or taking over a participant, or stopping/revoking its orchestrator,
ends automation. After restart, saved participants stay dormant with
Escalated: restored; no review step starts silently.

Post findings to GitHub is optional and off by default. When enabled, the reviewer
is told to post its verdict and findings as a PR review comment using its own
`gh` login. Foom itself makes no forge writes. Review notes
are untrusted data; Foom only quotes bounded structured findings inside its fixed
resume brief. It never types loop prompts into a running terminal.

Settings → General **Close finished agents** is on by default. Exited reviewers
close after their verdict is accepted and their parent has read the handoff.
Exited authors and other children close
when their PR is merged or closed, once an author's review loop is clean or ended.
A session that needs you, has unread attention, or was taken over stays open.
Children without a PR stay open unless they are accepted reviewers. Closing
removes the tile and sidebar row and discards the final screen; the worktree,
branch and author's review state remain. Turn the setting off to retain them.

For an explicit review or an implicit review that reaches a round, unread review
attention keeps the author open and the final participant keeps the review record.
An accepted reviewer with an unread handoff also keeps the author open if the PR
merges or closes. Once eligible, the reviewer closes first and leaves the record
with the author.
If an implicit review stops or escalates before round one, the author can close
automatically after its PR merges or closes. PR-based
closes wait for the existing exit status refresh to finish, so a stale closed-PR
observation cannot close a reopened PR.

### Separate PR review checkout (#843)

An orchestrator can create a detached review checkout for an open same-repository
PR while the author keeps its branch checked out. No scratch branch is created.
Reviewers report findings by default. Closing an exited reviewer removes an
unchanged and clean review checkout without confirmation, independently of the
merged-worktree setting and PR state. Identity, exact fetched head, local refs,
reflogs, files and absence of other sessions/operations are checked again before
deletion. A failed or unavailable proof asks through trusted confirmation; the
existing safety guards still apply. Declining retains the screen and files.
Ordinary checkout removal is unchanged.


Registered remote children can opt into the same sequential review loop. Foom
checks the host's HEAD and bounded dirty-state digest for each round and before
launching the reviewer or resuming the author. Disconnects or changed evidence
end automation safely. Remote reviewers have only handoff, manual and sanitized
identity, just like remote authors; remote previews remain unavailable. Detached
remote review checkouts and developer spike mappings remain unsupported.


### Child conversation history (#974)

Board → Children shows a thread for each child. It includes structured prompts,
delivery status, handoffs, review findings and transitions, PR links, stops, closes
and worktree removal outcomes. Threads survive session close/restart and are readable
by the repository's current orchestrator. The human can add notes; agents can only
read child threads, and children have no board access. Posts remain untrusted data.
Records expire 30 days after successful worktree removal.

Orchestrators must use `prompt` with `sensitive: true` (CLI `--sensitive`) for
credential answers, or use `send_keys`. Sensitive prompt text is delivered but
omitted from Foom's persistent records; existing credential/provider attention
also defaults to sensitive. Keys record only a count and delivery status. Ordinary
prompts are retained; tag automatic capacity nudges `automatic: true` / `--automatic`.
No terminal output, tails or screens are recorded in these threads.

### Retained review evidence (#972)

The author’s review state includes `lastVerdict`, the latest accepted verdict and
its bounded findings as untrusted child-authored data, including at the round cap.
Closing a reviewer discards its screen but retains its handoffs with the owning
parent’s worktree record until that checkout is removed. Reads revalidate checkout
identity and live parent authority; takeover and revocation do not grant access.

### Continue and review a PR (#972)

An orchestrator can launch another author in its own existing worktree after all
earlier sessions there have exited and closed. The PR binding and review settings
remain attached. `launch --pull-request N` binds an existing PR explicitly, even
when the checkout branch has another name. An unavailable binding refuses before
launch with `pr_binding_unresolved`. If a binding check finds the checkout HEAD
differs from the PR head, launch refuses with `pr_head_mismatch`. Push the
intended commits to the PR branch or reset the checkout to the PR head.

`review --pull-request N [--agent PROVIDER] [--since SHA] [--focus TEXT] --idempotency-key KEY`
launches one read-only reviewer using the selected provider. Add `--author CHILD_ID`
to borrow that owned idle/exited author's clean checkout at the PR head. Foom
refuses conflicts without falling back. It blocks author input and other checkout
operations until reviewer Close; Close verifies no drift and preserves the checkout.
Drift returns `review_worktree_changed` and retains the reviewer and files. Without
`--author`, review uses a separate detached PR-head checkout for concurrent work.
It leaves the author's loop alone. Before spawning, Foom durably saves a review intent. A failed save refuses review and retains the checkout hold. Restart treats an intent without a reviewer lease as held; neither participant resumes automatically. The hold also blocks automatic wakes and making the author an orchestrator. An interrupted intent remains held until the author exits and verified Close succeeds. The parent reads its structured handoff and
stops/closes it. `--since` takes a full commit SHA; the reviewer checks ancestry.
No forge writes occur unless `--post-findings true` is explicit.

### Review checkout cleanup (#1115)

Closing a reviewer uses the profile's recorded creation identity, including when
an earlier orchestrator grant launched it. Only ignored output under the fixed
root directories `node_modules/`, `build/`, `out/`, `.cache/`, `test-results/`, `.husky/_/` and `coverage/` is disposable automatically. Other ignored files,
modified/untracked `.gitignore` files and changed creation-time exclusion settings
require confirmation. Old records without exclusion evidence also require confirmation. Tracked and
non-ignored untracked changes, changed HEAD/history, and every other existing
proof still require the ordinary trusted review or refuse unsafe deletion.
With board PR tracking enabled, idle retained review checkouts are offered together
once their PR is merged or closed. Offline evidence waits for later inventory;
each identity is offered once per app lifetime. Cancel preserves the checkout.

## Default agent (#1121)

Settings → General **Default agent** selects the provider used when launch,
one-shot review or the review loop omits its agent. The initial choice is None.
Supply `agent` / `--agent`, or `review.agent` / `--review-agent` for a loop,
to override it. If unset, omission refuses with `agent_required` (or
`review_agent_required` for a loop). An invalid, disabled or unavailable provider
refuses; Foom never picks another provider. One-shot `review --agent codex` uses
the same detached checkout and safe close cleanup as every other reviewer.

## Approval queue (#1105)

Agent/background worktree removals and orchestrator grants appear in one app-wide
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

## Optional parent wake (#548)

General's **Wake idle orchestrators on child events** starts off. Enabling it
permits fixed metadata notices in an unfocused orchestrator after current hook idle,
a matching live composer, Escape and another screen check. Structured decision answers add a fixed Board wake line under the same setting. Pending child events
share a notice and a configurable minimum interval, default three minutes. The
Action Log records attempts and outcomes. Menus, working screens and uncertain
readiness queue the notice. Escape may cancel a prompt or interrupt work; the
screen-to-input race after the final check remains accepted, not eliminated.
See the [full disclosure](../orchestration.md#opt-in-idle-orchestrator-wake-548).
