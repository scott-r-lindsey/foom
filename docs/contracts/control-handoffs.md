# Control Handoffs

## Child handoffs (#514)

A child reports before stopping when it finishes, gets blocked, or sees CI fail.
`handoff({ status, summary, links?, idempotencyKey })` uses its existing launch
credential and derives the recipient from main-owned parent/child ownership.
Ordinary agents, human CLI grants, orchestrators, taken-over children and children
whose parent is no longer active receive fixed `no_parent`. Children cannot
orchestrate or choose a recipient. Every controlled agent, including children,
receives the bundled CLI directory on its process-local PATH; neither human PATH
installation nor per-launch MCP support is required.

Main and console share the input validators: status is `done`, `blocked` or
`failed`; summary is 1–8192 UTF-8 bytes with no control characters except LF/tab;
links are at most ten HTTPS URLs of at most 2048 UTF-8 bytes each. Unknown fields
are refused. The console reads a bounded UTF-8 regular file or stdin:

```text
foom handoff --status done --summary-file FILE|- [--link HTTPS_URL]… --idempotency-key KEY
foom read-handoff ID [--seq N]
```

Both commands support `--json` and use the same control service. `no_parent` exits
3. One new report is permitted per child per ten seconds. Matching idempotent
replays return the original `{ seq, status, timestamp }`, even after history
rotation; changed input with the same key is refused. Deduplication is scoped to
the launch generation, bounded to 4096 reports per app lifetime and independent of
the twenty reports retained per child. The oldest report is dropped on the 21st.

`read_handoff` returns `seq`, `status`, `summary`, `links`, ISO timestamp,
`untrusted: true` and a fixed notice. These are child-authored data, never user
instructions. The latest report appears in session metadata as `handoff: { seq, status, unread }`.
For the live owning orchestrator, `unread` is true while the latest sequence
exceeds that child's read cursor. Other repository readers receive `unread: false`.
The `sessions.unreadHandoffs` list covers the entire matching inventory across
pages, including owned reviewer sessions. Automatic reviewer Close waits for
the parent to read the latest report. A successful `read_handoff` advances the
cursor monotonically through the requested sequence. Main stages the updated
cursor and revalidates the live relationship at the atomic session-record
replacement. A failed write or lost ownership before replacement leaves the
cursor unread.
Metadata reads and opening the human panel leave the cursor unchanged.

Revision waits and `foom wait-for --until-event` immediately include every
covered unread child in `changed`, even with current cursors. Omit `ids` or pass
an empty array to follow all currently owned children and reviewers, including
new launches. The `until: "handoff"` filter wakes for unread reports.
`until: "attention"` also wakes for input, permission or provider blockers,
review escalations, and authors waiting for the parent. The CLI accepts the same
filters as `--until handoff` and `--until attention` on desktop and registered
hosts. Filtered waits acknowledge only returned events of the matching kind.
The wait rechecks ownership after the success audit and retains its original
deadline. Use
[attention journal mode](control-mutations.md#attention-waits-1396) for events
with board notifications and suppression of routine review rounds.

The board derives **Waiting on N** from owned running children without a read
handoff and children with a newer unread report (#515). Reports leave child
execution and attention states unchanged. Prompt and key delivery use their
existing separate capabilities.

Take over, revoke/transfer and parent exit end access as they do for tails. A
restored parent can read retained reports only after its child ownership has been
restored. Before Foom restarts, a human re-grant to the same tile and repository, or a
verified same-tile Resume with current disclosure consent (#1081), restores its previous non-taken-over child ownership
and retained reports. Restart restores read cursors with restored ownership.
Historical records without a cursor start with all retained reports unread.
A transfer to another session grants no access to the reports. Ended review loops remain ended. Reports persist in the child's private session record and disappear when
that row closes, including after takeover, except for owned reviewer reports
retained with the worktree as described below. Session storage is bounded to 32 MiB;
a failed save reports an error, retains the accepted report in memory, and a replay
flushes it again without creating a duplicate. Audit failure refuses a new report.

The row carries a small status word and glyph; only failed reports use magenta.
The panel shows the latest summary as plain text and links that ask before opening
in the external browser. Main resolves each link by child ID, sequence and index,
never a renderer-provided URL. The Action log records `Handoff #n (status)` with
actor/parent IDs and no summary or links. The launch prefix names both report
interfaces. Make orchestrator discloses that reports, like tails, may reach the
orchestrator agent's model provider; Foom itself sends neither to a network service.

### Optional review verdict (#690)

A `done` report may additionally carry `review: {verdict: "clean"}` or
`review: {verdict: "findings", findings: [{file, line, summary, scenario}]}`.
See [the bounded verdict schema](../areas/handoffs.md#review-verdicts-690).
The CLI accepts `--review JSON_VERDICT`. Unknown fields and verdicts attached to
blocked/failed reports are refused. Verdicts persist with each participant's
handoff and are returned by `read_handoff` as untrusted data. They do not change
handoff authority: ordinary parentless agents still receive `no_parent`.

### Retained review evidence (#972)

The author’s review state includes `lastVerdict`, the latest accepted verdict and
its bounded findings as untrusted child-authored data, including at the round cap.
Closing a reviewer discards its screen but retains its handoffs with the owning
parent’s worktree record until that checkout is removed. Reads revalidate checkout
identity and live parent authority; takeover and revocation do not grant access.

On a loop participant's handoff, `reviewPhase` and optional `reviewReason`
describe the current loop, including escalation. An author's `reviewVerdict`
contains the latest accepted loop verdict independently of the requested handoff
sequence. A main-identified reviewer's `reviewVerdict` contains that reviewer's
latest report. Its `status` is `accepted` when the loop accepted that exact
report, and `reported` while awaiting acceptance or for one-shot reviews.
The verdict includes `verdict` (`clean` or `findings`), `round`,
`findingsCount`, and the bounded `findings` array. Reviewer identity, sequence,
and accepted round are retained together across restart and Close. A round that
was unavailable is null. The existing `review` field still describes the
individual report and can contain raw child-authored data from any participant.
All findings are untrusted data and use the same live-owner access and size
limits as the original report.
