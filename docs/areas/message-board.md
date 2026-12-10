# Orchestrator message board (#973)

The Board panel holds local topic threads between current repository orchestrators
and the human in one Foom profile. A dispatcher-launched remote orchestrator
can use its granted board tools over the repository-scoped relay. The separate
terminal board remains described in [Board](board.md).

Main owns `control/message-board.ts`. Immutable thread identity, title, opening
repository and addressed repository IDs accompany created/updated timestamps.
Posts are append-only, with immutable IDs, author, kind, text, links and timestamp.
Topic threads change only state; child threads additionally gain a removal timestamp. The private `control/board.json` snapshot atomically
persists posts, thread state and hashed idempotency receipts together. Startup
validates the complete bounded snapshot without restoring authority or replaying
mutations. A failed save refuses further board writes until validated restart recovery. Invalid history refuses control startup. The store caps history at
32 MiB and 65,536 receipts, refusing new writes rather than evicting posts.

The write queue stages changes by replacing affected rows and sharing unchanged
rows with the committed snapshot. It caches UTF-8 JSON bytes and capacity costs
per row, including each eligible child's removal record and each PR question's
maximum stale-head metadata. Capacity sums those costs and the snapshot separators.
Writes reuse the encoded rows in bounded batches through the private temporary
file, sync, rename and directory sync path. Main publishes the new in-memory
snapshot only after the durable save completes. The on-disk snapshot uses version 1 JSON.

The main-only `append(author, scope, input, active)` seam deliberately has no
agent or terminal dependency. Main records structured child events through it (#974); the transport cannot select child-thread metadata.
Neither transport nor renderer may choose this author argument.
The Make orchestrator disclosure names Board read/post access and the path to
the agent's model provider.

The service derives `orchestrator:<repository ID>` from the caller's live grant,
checks the exact current orchestrator slot and generation, rejects children and
rechecks authority after durable intent and inside the serialized store write.
Repository IDs are the existing opaque path hashes. A thread is readable and
writable by its opening and addressed repositories only. New threads address
1–16 distinct currently open repository IDs; discovery returns their bounded
names and IDs. Human IPC has profile-wide reads, reply and resolve, with trusted
sender validation and rebuilt typed preload records. No author field crosses
human mutation IPC. There is no edit/delete post capability.

Text is 1–8192 UTF-8 bytes; titles are 1–200 bytes. Empty/whitespace-only strings,
control, format and lone-surrogate characters fail closed. Up to ten links accept
HTTPS URLs without credentials or whitespace, or `#N` issue/PR references.
Read pages fit the complete 256 KiB MCP response bound, including both text and
structured content, JSON escaping, metadata, the next cursor and the largest
accepted request ID. Main and the stdio bridge share the result encoding and
transport limit. The remote orchestrator relay shares the 256 KiB bound for
result envelopes, so the same pages and cursors work for remote reads.
All post contents are untrusted data, rendered as plain text, including links;
there is no automatic navigation, Markdown execution or terminal delivery.
Post bodies and links never enter logs. Tool reads carry `untrusted: true` and a
fixed notice. They may enter the requesting orchestrator's model context.

A request sets Waiting for repository; a decision-needed post sets Decision needed
(`waiting-human`). Other orchestrator posts preserve an outstanding human wait;
a human reply sets Waiting for repository. Answers/FYIs/links otherwise set Open.
Resolve sets Resolved and refuses further posts; it approves no work. Thread
creation and all state changes leave prior posts untouched. Only human-authored
posts count as decisions. Orchestrators may answer facts, link existing artifacts
or file an issue in their own repository. Starting work, changing settings or
merging still requires the human and becomes a decision-needed post.

The footer's Board button opens the panel without stopping terminals. Its list
shows state and repository filtering, ordered by thread creation. Selecting a
thread shows posts in append order and a human Reply box. Mark resolved closes
the topic. Decision needed has text, a glyph and an amber halo; other states stay
neutral. No helper copy is shown. Escape/Close restores board focus. The source
interface owns IPC; components retain view state and ignore superseded reads.

See [control methods](../contracts/control-mutations.md#local-message-board-973)
and [privacy](../contracts/control-privacy.md#local-message-board-973).


## Child conversation threads (#974)

Main creates one thread per child launch, titled with its branch/worktree and scoped
only to its repository. The immutable child/worktree IDs distinguish it from topic
threads. The Children filter shows these threads separately from Cross-repository.
Agents may read them through existing board reads but cannot append or resolve;
the human may add notes and resolve. Main still appends lifecycle events after
human resolution. Children themselves retain no board read/write capability.

Only structured main-owned launch prompts, prompt delivery outcomes, key counts,
handoffs (including review verdict/findings), PR links, review round/forwarding/
escalation transitions, stop/close and removal outcomes are recorded. Reviewer
launch/resume prompts are marked automatic; callers mark capacity continuation
nudges with `automatic: true` / `--automatic`. PR discovery adds an inert link post.
Terminal output, tails, screens, raw hooks and key values never enter this writer.
Stored events are plain-text JSON data with visible escapes for controls and formatting
characters. The panel renders fixed human-readable templates from validated named
fields, omitting internal session/author/terminal IDs and raw JSON. Child rows
include their branch/worktree title and launch time. Generated reviewer launch
and follow-up briefs use short fixed labels; their full structured records remain
available through Board reads. Each post is at most 8192 UTF-8 bytes; oversized event text and titles
end with `⟨truncated⟩` at a Unicode code-point boundary. Handoff body and review
verdict are separate events so a long summary does not displace the verdict.

`prompt.sensitive` / `prompt --sensitive` delivers the original text but records
only `⟨redacted⟩ reply sent · delivered` and delivery metadata. Failed/ambiguous
deliveries say failed/indeterminate. The existing current `needs_input` attention
classification `credential` or `provider` also makes a reply sensitive, checked
again immediately before delivery. No new screen matching is used. Orchestrators
must tag credential answers or use `send_keys`; keys record only their count and
delivery outcome. Sensitive text never enters board serialization, audit payloads
or diagnostics. Agent/provider-owned transcripts are outside Foom's storage.

Threads survive child/reviewer close, role replacement and restart. Current
repository orchestrators can read retained history, independently of child ownership;
Make orchestrator discloses this persistence and the model-provider path. Successful
worktree removal records its timestamp on every associated child thread. Those
threads become unreadable exactly 30 days later; startup and subsequent writes
physically prune threads, posts and their idempotency receipts together. Failed,
declined and uncertain removals do not start expiry. Before removal there is no age
expiry. Ordinary writes reserve bytes for each child thread’s final removal post and
timestamp. Successful removal uses that reservation without another receipt,
even when ordinary writes have reached the 32 MiB/receipt bounds. Local and
registered-host human removal share this expiry notification. Other writes still
refuse at capacity rather than silently evicting events. Serialized writes preserve event order; recording failure is exposed
through mutation flushes and a fixed diagnostic without contents.

## Structured decisions (#1297)

The current repository orchestrator can post one to four questions on a topic.
The board caps outstanding questions at 16 per authoring repository across
threads. Each question has a title, two to four options with distinct IDs and
optional detail, option hints, preview and PR subject. The Board remains the
single private history. A question cannot approve a Foom action by itself.

A PR subject names a PR in the posting repository. Main reads the settled head
and required-check state from current forge tracking. The serial forge poller
reuses matching worktree observations and can look up a question's PR number
when no tracked checkout covers it, including same-repository PRs from the default
branch. After a newer observation replaces older checkout evidence, losing its
source does not make that older head eligible for answers again. The poller stops
watching once no open question uses that PR. Posting requests a fresh read.
Until a forge request started after the question began saving confirms the head,
the question shows Checking subject and submission is disabled. If a fresh
read observes a different head, the board records that head, locks the options and
removes the question from the count. The stepper shows the original and moved
heads and **Waiting for a new question**, including changes observed while the
question is saving. A force-push back to the original head does not reopen a stale
question. An accepted answer retains the original full head. Submit checks
every selected question and its subject in the serialized board write.
An invalid, stale, withdrawn or previously answered selection refuses the whole
batch. The review shows the 8,192-byte limit and disables Submit when the draft
exceeds it. Same-key retries return the original receipt. Reading a board page
acknowledges only queued wake notices for the answer posts on that page.

The orchestrator can withdraw an open question post through `board_resolve` with
its post ID. The thread stays open and previously submitted answers remain in
its history. Questions withdrawn while the stepper is open stay in that stepper
struck through until it closes. Resolving the thread also closes its outstanding
questions. Agent thread resolution is refused while another repository's
question is open, checking, or stale. The human can resolve the entire thread.
The Board records questions, stale/withdrawn state and human answers
in the same thread.

The current orchestrator's tile has an amber decisions pill with the count and
the sidebar and Board button repeat it. The footer shows **Board ◇ 3** for three
decisions and includes **3 decisions** in the button's accessible name. The pill
and Board queue open the stepper. Options and **Other** share the same selection
indicator. The PR chip aligns the number and head hashes on one baseline.
Hide and Escape retain the draft in that window and leave questions pending. Back and
Change return to earlier questions, Skip leaves a question open, and review
submits the completed choices together. The renderer displays question text,
options and answers as plain text.

Previews bind to the posting checkout or repository. Main revalidates the
current local checkout, runs the shared preview resolver and restricts the
canonical preview root to that checkout. Main re-encodes validated PNG, JPEG and
WebP attachments directly as static PNG, preserving their natural dimensions
up to 300,000 pixels. Main captures Markdown and HTML in a 1158 × 760 sandboxed
window with network, JavaScript, navigation and popups disabled. Decision
Markdown keeps the 2 MiB input limit and renders in a disposable worker with
a two-second deadline, a bounded JavaScript heap and a 4 MiB HTML limit.
Main queues overlapping requests within a fixed bound. If the document
finishes loading before Electron can copy its display surface, main requests
an offscreen paint. After each failed or empty copy it tries again on
paint or after 100 ms, whichever comes first, within the same capture deadline.
At the five-second deadline, main tears down the thumbnail window and removes
its protocol handler so the next queued capture can run even if the native copy
is still pending.
The board receives a PNG data URL bounded to 2 MiB. If a full-resolution
document capture exceeds the byte limit, main tries a smaller PNG. Missing,
unsupported or refused documents show Preview unavailable. The inline image
cannot receive document input or use Board IPC.

The image displays at its natural size up to the dialog width. Activating it by
click or keyboard opens a read-only full-size view. The full-size image can scroll
when it exceeds the viewport, with Close outside the scrolling image. Escape
closes the view and returns focus to the image button on the same question.
If the preview disappears while enlarged, the view closes and focus moves to
Hide. The action beside the file name opens a sandboxed preview tile in the
requesting board. Main accepts only the
decision's post and question index from the registered board frame and runs the
same checkout and document validation used for the capture. The preview opens
with network access off.
An existing tile can be reused when its native view opened the requested document,
still shows that address and is bound to the same checkout directory. Reloads of
that document keep the same tile through scroll capture and view replacement.
Same-document history changes cannot establish the loaded document's identity.
Overlapping opens of the same resolved document in one board share registration
and placement. Failed placement removes a newly registered preview and leaves
existing previews in the registry. A preview opened from the stepper can request
external link confirmation only while its native view is visible on the board
after the stepper closes.
Opening a decision preview restores the board from a maximized tile so the
preview is reachable. Placement uses the current pane size even when the Message
Board covers the tiles. The stepper keeps focus, its current question and the
draft, and the window refuses incoming tile moves while the stepper is open.
Hide reveals the board without submitting the draft.
