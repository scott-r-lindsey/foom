# Worktrees

**Data architecture transition (#1153):** [Data ownership](data.md) defines the
decided SQLite/Drizzle and subscribed-view target. Phase A (#1160) changes docs
and an isolated spike only; current stores and channels described here remain
in production until phases B–D migrate them.

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/worktrees.md).

## Worktrees

Git runs in main through `execFile` with argument arrays, never through a shell. Branch names are validated with `git check-ref-format --branch` and may not start with `-`. Foom creates worktrees under the configured root (default `~/.foom/worktrees/<repo>/<branch>`) or next to repos the user added. Listing includes all Git worktrees, including external ones; confirmed removal supports linked worktrees created by any tool.

**Today:** `src/main/workspace/worktrees.ts` provides the main-process `WorktreeService`, independently of the UI and IPC. Add a repository before listing or modifying its worktrees. It canonicalizes repository paths, lists NUL-delimited Git records, checks out existing branches or creates new ones, and delegates dirty/locked removal checks to Git. Force allows dirty removal but does not override locks or target validation. All Git-registered linked worktrees of an added repository can be managed, regardless of creator or location. Direct removal validates the same Git membership and filesystem identity as confirmed removal. Adjacent trees use `<repo>-<branch>` (branch slashes create subdirectories). Creation checks resolved parent directories against the allowed root and rejects existing destinations. Creation history records the device, inode, and birth time of the worktree directory, its `.git` file, and its resolved Git metadata directory. Listing revalidates creation history; missing or replaced entries invalidate that history. Removal captures a fresh identity and rejects replacement during confirmation or validation, including for forced removal. Removal rejects redirected paths. `removeRepository` forgets registration and creation history without deleting any checkouts. Workspace-level guards still refuse removal while sessions or operations are present. These checks do not provide isolation against another local process concurrently replacing filesystem entries.

At startup, main opens the service with `WorktreeService.open(app.getPath("userData"))`. Repository registration and historical creation records are stored in versioned `worktrees.json` using a private temporary file and atomic rename; writes are serialized within the service. Startup validates the untrusted state, rechecks repository paths, allowed roots, Git membership, and filesystem identity, and drops stale or redirected ownership and usable registrations. Saved repository paths still retain unknown retry membership as described below. Corrupt or unsupported state grants no repository registration and does not block startup. Registration, creation, removal, and history invalidation await persistence; write failures are reported to the caller. Repository registration changes build their snapshot within that same queue and commit to memory only after saving succeeds. A failed add or remove preserves registration and creation history in memory and on disk, including on subsequent saves. Settings restores the resulting registered selection after a failure. The synchronous constructor remains available for an explicitly in-memory service. The renderer reaches it through the `workspace:*` channels. `workspace:create-worktree` validates the branch in main; a branch already checked out is reported as `open` and not added again, an existing local branch is checked out, a branch only on the repository's remote (origin, or its only remote) is created with `--track -b <branch>` from its full `refs/remotes/<remote>/<branch>` ref, and anything else starts a new branch from HEAD. `workspace:start` validates the branch in main and creates a worktree at the configured location or reuses an existing Git checkout of that branch. A failed launch leaves the worktree available for retry with the same branch. `workspace:remove` takes a terminal ID; sidebar removal takes a registered repository and worktree path. Main validates Git membership, canonical paths and locks, excludes the main checkout (including when a linked checkout is registered as the repository), captures filesystem identity, and requests click-again for a clean checkout or a trusted dialog naming uncommitted changes from NUL-delimited Git status. Cancellation preserves the terminal and files. Main rechecks identity and status after confirmation, stops the worktree’s terminals and waits for native exit, then rechecks identity and status again before removing the directory; the branch is kept. Changed files require a fresh review. A refusal retains the exited terminal screen and capability for inspection, restart, or another removal attempt. Capabilities are revoked only after successful removal. Dirty removal is authorized only by that confirmation, never by a renderer force flag. Failed removal leaves the row available for retry while Git still registers the checkout. After Git reports success, main verifies that the checkout directory is absent. Any leftover or uninspectable directory produces an incomplete-removal failure naming its path. The narrow identity-bound retry policy below applies only to recorded Foom creations under the configured root; all other leftovers require manual cleanup. Historical orphan directories are never scanned or deleted. Operations on the same repository/branch are serialized. Detached checkouts reserve their canonical checkout path instead of an empty branch name, so a pending removal cannot block another detached checkout. Concurrent owned-removal requests for the same checkout identity join one removal and one trusted review. Every joined operation follows the shared pending/running state, including requests joining after deletion starts; revocation of an in-flight effect records indeterminate rather than cancelled. Approval retains every original identity, membership, status and authority recheck. State assumes a single application service writer; it is not a security boundary against a local process able to forge the entire state file. The `managed` inventory field is historical creation metadata, not authorization. Git membership and canonical identity determine ordinary removal targets. Only the pending-removal exception below retains directory deletion authority after unregistration. Existing version-1 profiles remain readable. Repositories sharing a basename share a destination namespace; a collision fails without overwriting the existing directory.

Identity bookkeeping resolves the checkout's own `.git` directory or `gitdir: `
file in-process, then records the same canonical metadata path and fresh
`lstat` device/inode/birth-time tuple. Marker reads are limited to 64 KiB,
reject malformed files, and check marker type and size before opening. The opened
descriptor is checked again to catch replacements. Reads close descriptors on failure
and use nonblocking opens with `O_NOCTTY` on POSIX. Relative marker paths resolve from the checkout.
Sidebar reads share a presentation snapshot per registered repository (#1426).
It holds one listing, one shared repository common-directory read and one identity promise per requested checkout, including
in-flight reads across windows of the same inventory generation. A read after a change
can start and publish while a superseded read is still pending. Relevant Git watch
events invalidate display state immediately. Readers wait through the debounced
refresh and watch discovery. Git metadata notifications, registration or
worktree mutations, and board focus invalidate the snapshot. A repository without
a healthy watcher shares one fallback listing across reads for up to one second.
The fallback reuses unchanged identities after checking them in-process. A ref-only
change refreshes the listing and reuses identities for rows whose facts still match.
Session activity can refresh the sidebar while reusing unchanged Git facts. Before
reusing a listing or its sidebar rows, main checks the Git markers from that same
snapshot. Missing or unreadable markers affect only their checkout, so moving or
restoring a directory outside Git refreshes its prunable status. Failed reads retry
on the next request. Each window projects its own previews after the shared read.
Forge checks before external requests, panel authorization, launch admission,
cleanup and removal continue to obtain fresh membership and identity. Listing
rechecks each managed checkout in-process.

Main admits up to four concurrent Git processes and two forge transports across all windows. Forge
validation runs after admission and can obtain a Git slot while the transport
holds its own slot. Fetch and remote-default discovery use at most two of the
four Git slots so slow network requests leave room for local reads.
Checkout mutations reserve a Git slot before validation.
Their nested Git reads and mutation commands use that slot serially. At most
two mutations reserve slots so unrelated checks can still run. PR adoption waits
for a mutation slot before taking a network permit, leaving both permits available
for cleanup while local mutations run. It reserves a Git slot only after acquiring
the permit and shares that permit across its network commands.
Set `FOOM_DEBUG_SPAWNS=1` at startup to collect process-local counts by fixed Git
subcommand, login-PATH and forge purpose. The same switch counts started, joined, superseded and published sidebar reads. The manual Linux measurement in
`tests/electron/spawn-measurement.js` reads these counts under Xvfb with a
disposable profile, offline remote and fixture CLIs.

For an explicitly registered primary checkout with separate metadata, inventory
resolves Git's primary worktree record to the canonical checkout path after
verifying the checkout's top-level path and common directory.

`src/main/workspace/cleanup-owner.ts` owns merged-worktree eligibility scans,
cached plans, live cleanup runs and their inventory progress/tombstones behind
`CleanupOwner` and a narrow typed dependencies interface. It coordinates repository
forgetting, idle/owned worktree removal, automatic-removal policy and revalidation,
terminal stop/exit/removal callbacks and checkout-resource release. It receives
capabilities, never the facade or coordinator object. `WorkspaceContext` in `workspace-context.ts` keeps the shared repository
and branch launch/removal locks, terminal queues and cancellation; the cleanup owner
acquires those locks through callbacks that hand back an idempotent release
capability for that acquisition. Execution and verdict state live in
`ExecutionOwner`. Successful merged removals hold the shared branch locks until the checked-ref transaction finishes.
Session restoration and persistence remain in `SessionOwner`. The coordinator preserves
shutdown order: after PTYs stop, it marks itself closed and aborts launches, then
asks cleanup to stop scheduling and drain active runs before releasing watchers,
agent/control/hook services and session writes. Superseded background scans cannot
publish after repository removal or shutdown.

Sidebar inventory never awaits remote merge checks. Main caches eligibility for
one minute, starts a background scan for a new local worktree/session inventory
or an expired result, and emits a workspace change when it finishes. Matching
in-flight scans are shared; superseded scans, removed repositories and disposed
workspaces cannot publish late results. Git status reads use `--no-optional-locks`
so index refreshes cannot race deletion of per-worktree metadata. Cleanup reuses a completed plan younger than 60 seconds for presentation; otherwise
it opens checking before awaiting the fresh plan. Approval always fetches afresh.
The zero-count fact opens a read-only cleanup feed that lists kept worktrees.
Requests for the same repository share one queued or open review.
It joins any matching eligibility scan and refreshes an expired cached plan
through the same inventory path. If a newer scan supersedes the one it joined,
the review waits for current eligibility. At presentation, a queued review uses
the reasons and fetch time from the same completed scan. Main skips the review
if the repository is no longer registered or no completed scan is available. A
cold review waits for its first scan before workspace IPC requests a dialog.
IPC checks the requesting board and the owner's review again after that wait.
Forgetting a repository invalidates its review and cached eligibility before a
new registration can reuse the path. If the current scan found eligible
worktrees, main skips the queued review and the panel shows the updated count. If a replacement scan is pending when the review opens, the open feed
updates its reasons and fetch time together when that scan or its replacement
completes. This feed holds no removal capability.
Fetch operations are queued per repository, including background and explicit scans.
Each waits for both subprocesses to settle before releasing the queue on failure.
Default discovery runs `ls-remote --symref` alongside `fetch --prune`, then tests
the advertised commit with `cat-file -e`. Only an absent object needs the explicit
default-ref fetch. Either failed network operation refuses cleanup.

Merged cleanup uses the same removal sequence with an additional main-owned
revalidation callback. Candidate path, filesystem identity, branch and commit
are captured before the trusted dialog. Revalidation passes check Git membership and captured identity,
session eligibility, clean status and either `merge-tree` containment against a freshly
fetched default commit or a locally verified PR merge. The latter uses the existing
forge lookup for a same-repository MERGED PR, requires its head SHA to equal the
worktree HEAD exactly, validates optional `PullRequest.mergeCommit` and
`PullRequest.squashCommit` IDs, and requires each candidate to be an ancestor of
fetched default. Reachability alone is insufficient: the head must be an ancestor
of the hint, or a single-parent hint H with parent P must pass an exact tree proof:
`git merge-tree --write-tree P <head>` must exit zero with no conflicts and return
exactly the tree OID of H. The merge-base of P and the head must be unique.
Patch IDs are not evidence: they ignore hunk positions and can equate edits in
different repeated blocks. Malformed OIDs, missing/ambiguous bases and command
errors refuse proof. Only ordinary exit-1 ancestry queries permit another proof.

All cleanup ancestry, parent, merge-base and tree proofs run in the same disposable
bare repository for each candidate,
reading the source object store through a quoted alternates path. Global/system
Git config and system attributes are disabled for those subprocesses; no user
config is edited. A main-owned info/attributes file forces the built-in text merge
driver and disables text/EOL/filter/encoding conversion, overriding versioned
attributes. Fixed options disable rename detection, directory renames and
renormalization and retain built-in histogram diffing. Source repository merge drivers cannot
run or manufacture a successful tree. Temporary merge output is removed afterward.
Every workspace Git invocation, including source HEAD/tree reads, fetch validation,
unpushed counts and final rechecks, sets `GIT_NO_REPLACE_OBJECTS=1` and
`GIT_GRAFT_FILE=/dev/null` after clearing inherited Git variables. Local replace
refs and legacy info/grafts cannot rewrite the history used for cleanup. Alternates
share object bytes only; source refs, grafts and config are never copied. Proof
commands also disable commit-graph caches so ancestry comes from stored commits.
Only canonical OIDs are decoded: file bytes never round-trip through text or patch
hashes. Same-project, exact-head, stable-refresh, clean and identity guards remain.

Every removal rechecks this evidence. Automatic removal uses this verified PR path
alongside its existing ancestry/no-unpushed-commits path, preserving clean status,
identity, session and authority guards. A failed post-confirmation fetch prevents every removal.
Main owns the current `CleanupRun` per repository. While it is pending, inventory
does not start background eligibility scans. Reopening a checklist requires the
run ID from the board's inventory. Only an explicit start request can create a run.
The trusted window checks the feed at admission and before showing it. Approval
requires the current run and its live repository reservation. Cancellation
revokes approval before releasing the reservation. A replacement that ends
before approval restores the previous checklist if it is still undismissed.
Done or automatic closure of a presented, successful run records dismissal
against the exact run, even if another board has started a replacement. Hide
and Escape preserve results even when completion arrives first. An unavailable
or stale queued presentation leaves the previous results available.

Before deletion begins, cleanup drains all
existing scans, including superseded scans whose results will be discarded, so
Windows directory handles held by their Git processes cannot block removal.
The owner rechecks the run and reservation after draining scans and fetching,
and while each worker checks membership, identity, merge proof and status. Four
workers run the existing removal path under the workspace repository and checkout
reservations. For an approved group cleanup, the first revalidation compares a
fresh snapshot with the checklist's approved snapshot before refreshing merge
proof. If the checkout has sessions, the
comparison repeats before and after stopping them. It always repeats at the
final service boundary after preview shutdown. Successful
removals retain their branch launch locks through the ref transaction so Foom
cannot recreate those branches while they are being deleted. Failed candidates
release their locks immediately. Git removes
separate per-worktree admin directories and checkout indexes; these operations
need no shared main-index write. Status disables optional index locking; merge-tree
writes content-addressed objects. Persistence remains serialized by the service.
After all workers finish, a single `update-ref --no-deref --stdin` transaction
serializes shared ref/packed-refs mutation using Git's ref locks. It compares each
checked SHA, excludes moved and checked-out branches, and retains all transaction
refs if a concurrent change prevents commit.

The sidebar inventory carries main-owned total, done, phase, stopped and fixed
per-worktree states/reasons. Removed rows remain as presentation tombstones to
fold away during the run. Once it finishes, the renderer omits tombstones without
sessions; checkouts with retained sessions remain visible with their removal label.
An incomplete removal stays an error in the checklist; its presentation label
includes the main-validated leftover path and manual-cleanup guidance. Persisted retry entries remain visible as fixed Removal failed rows with a Clean up action. `CleanupFeed` is a main-only subscription capability, stripped before
sending any dialog request. The trusted window receives branch labels and opaque
row IDs, never cleanup paths. Its existing ID-scoped, exact-window/top-frame/URL
validated boolean approval approves only a ready plan or stops an active run.
The trusted dialog distinguishes Hide, Done and successful auto-close. Checking cannot approve. Main publishes current state
on the existing render channel; stale IDs and non-boolean payloads are ignored.
Hide/close/Escape unsubscribe without stopping; reopening subscribes to the same
run. The repository reservation lasts until workers settle, including while hidden.
Shutdown stops scheduling new removals and waits for in-flight work.
As with ordinary removal, this does not isolate concurrent filesystem mutations
by external local processes. Fetches disable interactive credential prompts and
Git commands have a 30-second process deadline.

## Worktree service ownership (#766)

`WorktreeService` remains the registration and membership authority and public
compatibility facade. `worktree-store.ts` owns versioned decoding and serialized
atomic writes; decoded records still require the facade's live Git, root and
filesystem validation before entering inventory. `worktree-identity.ts` owns
fresh marker identity and checkout membership/common-directory checks.
`worktree-fetch-state.ts` owns fetch history, the one-minute inventory fetch
cache and per-repository fetch serialization. `worktree-panel-facts.ts` owns only
the three-second presentation cache, authorizes even cache hits and consumes
fetch facts without starting network operations. Successful and failed fetches
invalidate that presentation cache.

`worktree-merge-policy.ts` consumes narrow identity, fetch, inventory and Forge
capabilities for automatic-removal and merged-commit eligibility. `merge-proof.ts`
owns the disposable isolated bare repository and ancestry/exact-tree proofs; it
never removes checkouts or refs. `worktree-branch-cleanup.ts` owns the checked-ref
compare-and-swap deletion and grouped transaction. Cleanup snapshot, configuration,
reflog, nested-repository and broken-row guards retain their existing service
paths and final revalidation order.

## Pruning stale worktrees

`prune-worktree` is a validated sidebar command naming a registered repository and
its recorded checkout path. Main refuses sessions in that checkout. WorktreeService
requires a current unlocked prunable Git entry, rejects the main checkout, and
checks the leftover folder before running fixed `git worktree prune` arguments
through `execFile` in that repository. It checks every path component with `lstat`,
canonical containment strictly under the managed root and absence of any `.git`
entry. It rechecks the folder's identity after Git returns before removing only
that folder. Missing folders need no deletion. Branches are never deleted. As
with normal removal, this does not isolate filesystem entries from another local
process replacing them concurrently.

## Additional group cleanup candidates (#729)

Group plans bind each persisted leftover to its exact main-owned retry record.
The retry rechecks that record after waiting for mutation admission and refuses
a missing or replaced record. The group approval grants only that retry and
cannot prune a checkout that later appears at the same path.

The existing explicit removal contract above is unchanged, including external
linked checkouts and trusted confirmation of tracked changes. Group cleanup also
accepts detached HEADs and untracked-only or ignored-only leftovers. These
additional candidates
must resolve strictly inside Foom's configured worktree root, pass ordinary
membership/identity/lock checks, have no tracked changes and have zero commits
absent from local remote refs (`rev-list HEAD --not --remotes`). They refuse sparse
checkout configurations and any assume-unchanged or skip-worktree index entries
(`git ls-files -v -z`), both during eligibility and final revalidation. Every
group candidate also refuses index gitlinks, any `.gitmodules` entry,
worktree-private refs under `refs/worktree/`, `refs/bisect/` or `refs/rewritten/`,
and merge, rebase, cherry-pick, revert, bisect or am state. Operation paths come
from the checkout’s own `rev-parse --git-path`; refs are read inside that checkout.
Cleanup status and index reads disable fsmonitor and untracked-cache, force
`core.ignorecase=false`, `diff.ignoreSubmodules=none` and
`status.showUntrackedFiles=all` with command-scoped Git options. Case-colliding
leftovers are refused. Cleanup also forces `core.ignoreStat=false`,
`core.trustctime=true`, `core.checkStat=default`, `core.fileMode=true` and
`core.symlinks=true`, `core.autocrlf=false`, `core.eol=lf` and an empty
`core.attributesFile`; repository-local filter drivers are refused. Tracked paths
also refuse active `ident` and `working-tree-encoding` attributes, including
attributes from Git’s info directory, so built-in conversion cannot hide edited
contents from status. Ordinary text/EOL attributes remain supported. Cleanup-only
reads use the existing isolated Git runner to disable global/system configuration
and system attributes. Git subprocesses
strip inherited `GIT_*` directory/index selectors. Worktree configuration files,
enabled `extensions.worktreeConfig`, `core.worktree` and bare configuration are
refused, and the canonical `rev-parse --show-toplevel` must match the registered
checkout. A streaming, non-symlink-following walk skips only directories reported
by the same config-neutral Git status as `!! dir/` (#990). It validates their
directory type and identity without descending; ignored symlinks and type changes
fail closed. A nested repository inside such an ignored directory is disposable
with the checkout and is deleted without warning. All other paths retain the
nested `.git`, special-file, filename-decoding, symlink and mutation checks. The
walk fails closed on errors, directory changes, more than 10,000 inspected entries
or depth over 64. Git status is read before inspection to select ignored folders
and again last; changed status refuses the snapshot. These checks repeat during
final removal revalidation. Root containment for ignored-only leftovers is
unchanged. For the additional detached/leftover candidates, the checkout’s own admin reflogs
(including HEAD and per-worktree logs) must be present, readable and bounded;
every old and new commit must be reachable from remote-tracking refs. Reflog
reads are limited to 4 MiB in total, and reachability reads disable commit-graph caches. These guards repeat at final revalidation.
The removal owner reads the full snapshot after asynchronous merge-proof
revalidation rather than duplicating it inside that proof. Configuration and Git
directory queries are batched; valueless boolean settings retain Git’s true
semantics. The final full policy read remains after preview shutdown and service
identity validation. Index listings are compared across metadata checks, and HEAD
and filesystem identity are rechecked. Status is the final asynchronous read, so
a tracked save during a preceding validation await invalidates approval. Git errors
refuse eligibility. The existing freshly fetched default and merge containment checks still apply. Clean branch
candidates keep their established location and merge-evidence policy while sharing
the status, configuration and nested-repository guards. The new reflog reachability
restriction applies to detached/leftover candidates and broken-row cleanup.

The main-owned plan captures the complete NUL-delimited status. The trusted
cleanup dialog lists up to 50 untracked and ignored paths per checkout, truncates
long paths,
labels ignored entries and counts all omitted paths. Ignored directories stay
collapsed (`status --ignored=matching`). Ignored-only leftovers require approval.
The accept action says Force delete when any candidate has leftovers. Revalidation
compares the entire status with the approved snapshot and repeats the additional
checks around terminal and preview shutdown. The service invokes a final approved
snapshot check after its asynchronous identity check, immediately before invoking
Git removal. Snapshots without untracked paths use ordinary Git removal without
`--force`. Detached
candidates share the existing null-branch reservation, so a group serializes their
removals and releases that reservation
after each one; there is no branch ref to delete. The later ref transaction holds
only the release capabilities of retained branch reservations, so it cannot release
a newer detached removal reservation.

Known prunable inventory entries return unavailable panel facts without raising
`worktree-prunable`. Their sidebar rows say Broken checkout and offer only
Clean up. This new `cleanup-worktree` command is separate from legacy Prune.
It never recursively deletes a broken folder whose contents cannot be inspected
through Git: only an absent or empty folder is eligible, and `rmdir` fails if
anything appears. Before repository-wide pruning, every prunable admin record
must have an empty index, zero unpushed commits, no sparse configuration, private
refs or operation state, and must pass the same configuration and reflog guards.
These checks repeat after removing an empty folder.
Sessions must be closed first. The coded-error Prune recovery remains available
for a checkout that became
prunable after its row was rendered.


## Explicit orchestrator removal diagnostics (#819)

Local removal approvals keep the original NUL-delimited Git status bytes until
the last deletion check. Remote management keeps Git's C-quoted status in the
existing wire field and reads it again immediately before removal. The approval
display counts distinct primary paths before decoding the file names for display.

Ownership uses the captured filesystem and Git registration identity, so a child
checking out a different branch or detaching HEAD does not invalidate ownership.
Explicit removal refuses a detached HEAD unless `for-each-ref --contains=HEAD`
finds that commit in an explicitly allowlisted shared namespace: `refs/heads/`,
`refs/remotes/` or `refs/tags/`. Worktree-private `refs/worktree/`, `refs/bisect/`
and `refs/rewritten/` disappear with the target checkout and never authorize its
removal. Other namespaces are also excluded. This uses stored history with
replace/graft rewrites disabled and commit-graph reads disabled. The check repeats
with identity/status revalidation and also applies to forced direct removal;
approval cannot discard commits absent from the allowlisted namespaces.

Non-ignored untracked paths already participate in ordinary NUL-delimited status
snapshots and trusted removal confirmation on current main. Approval permits
Git's force removal of those files; cancellation and changed snapshots retain
them. Ignored paths keep ordinary Git behavior: deleted without listing.

Removal operation reasons and fixed details are documented in the
[control identity contract](../contracts/control-identity.md#removal-reason-codes-819).

## Reviews in the author's checkout (#1232)

Prefer `review` with `authorId: CHILD_ID` (CLI `foom review --pull-request N
--author CHILD_ID --agent PROVIDER --idempotency-key KEY`) when the author has
finished its current work. Main resolves that exact owned, non-taken-over author
child and uses its existing worktree; it creates no checkout or branch. The author
must be idle (Done/Quiet OK) or exited, with no other session, closing operation,
launch or removal using the checkout. The checkout must be clean, including
non-ignored untracked files, at the bound open same-repository PR head. Registered hosts must supply explicit
clean-snapshot evidence; older hosts without that evidence refuse shared review. Missing
identity, dirty state, stale PR head and busy authors refuse; Foom never falls
back to a separate checkout. Unknown/foreign author IDs return `not_found`.

The reviewer receives the read-only brief: do not edit, stage, commit, checkout or
change HEAD; tests and builds may write only ignored output. A main-owned checkout
lease spans preparation, the reviewer process and its exited screen until Close.
It refuses author prompts/keys, other launches, Resume and checkout removal.
The idle author is not stopped or resumed by a one-shot review; its optional
review loop is unchanged. The parent reads the handoff, stops the reviewer and
closes it normally. Closing compares the captured HEAD, index and tracked and
non-ignored untracked bytes. Drift or unavailable evidence returns
`review_worktree_changed`, records a child-thread event and retains both files and
the exited reviewer for inspection; no cleanup or reset runs. Successful Close
removes only the reviewer session, releases the lease and preserves the author's
checkout. Ignored build output may remain.

The baseline persists as private session metadata. Restart restores the lease
before session launches and automatically resumes neither participant in that
checkout. Review does not restart automatically. Close still verifies the saved
baseline. Worktree identities and snapshots are evidence to recheck, never restored
process or orchestration authority. These safeguards coordinate Foom operations;
they do not sandbox another local process or prevent direct human terminal input.

## Detached PR review checkouts (#843)

Orchestrator `create_worktree` accepts `review: true` only with `pullRequest`.
The same open/same-repository/default-branch and validated-head rules apply.
Main fetches the PR branch from origin using a unique temporary fetch ref,
reads its exact commit and removes that ref afterward. It creates a detached
checkout in a unique review directory, without creating or moving a local branch.
This works while an author has the PR branch checked out. Ordinary branch creation
and PR adoption retain their existing behavior. Review checkouts count toward the
four-unused-worktree limit until launch succeeds. Review is read-only by intent:
reviewers report findings; editing or pushing requires a deliberate decision.

Creation metadata stores the fetched head, checkout identity and the initial local
ref inventory and a SHA-256 exclusion baseline. These records persist with managed worktree history and are claims
that must be validated again against Git and the filesystem. Closing a session in
such a checkout uses the existing removal lock and trusted removal path. A narrow
exception permits confirmation-free removal independently of the merged-worktree
setting and PR state: the identity must match, HEAD must remain detached at the
captured commit, config-neutral status must show no tracked or non-ignored
untracked changes (only the fixed ignored output roots below are disposable), and local
refs and worktree reflogs must contain no new history beyond that head. Unchanged pre-existing shared refs are not reviewer work. Private root refs such as `ORIG_HEAD` are checked too. HEAD reflogs
protect commits followed by reset; missing, malformed or unreadable evidence fails
closed. Index concealment, in-progress Git operations and unsafe configuration also
refuse automatic removal. No other session may occupy it; launch/removal operations
share the existing reservations. The closing exited session is released by removal.
The proof is repeated before deletion, including after checkout resources close.

Disposable ignored output is limited to these root directories: `node_modules/`, `build/`, `out/`, `.cache/`, `test-results/`, `.husky/_/` and `coverage/`.
Prefix lookalikes, nested copies and other ignored paths require confirmation.
Any untracked `.gitignore`, including one hidden inside an ignored output directory,
or a modified tracked `.gitignore` refuses automatic cleanup. Tracked files under
an ignored output directory still participate in tracked-change checks.
The exclusion baseline pins the resolved Git `info/exclude` path and bytes plus
the checkout's effective local/worktree `core.excludesFile` setting (global/system
configuration is disabled). The fixed metadata file is read without following
symlinks and with a 64 KiB cap; only its digest is persisted. A missing metadata
file has a distinct digest. `core.excludesFile` is disabled for review status reads;
the referenced file's contents are never read for this proof. The baseline and
untracked `.gitignore` check run before both status reads, including the final
before-remove proof after resource shutdown. Unavailable/changed evidence, legacy
records without the digest and malformed digests require confirmation. Existing
membership/identity checks still gate the metadata read.

Every unsuccessful proof falls back to trusted confirmation; identity/membership,
locks, active sessions and changed-snapshot guards still forbid unsafe deletion
even after approval. Cancellation keeps the checkout and exited screen. Ordinary
worktrees retain the existing merged-clean opt-in policy. Branches are never
created for review or deleted by this path. This remains subject to the existing
local concurrent-filesystem-mutation limitation.

Closing uses profile-owned creation provenance, regardless of the orchestrator
grant that launched the session. This does not transfer old child authority.
With board PR tracking enabled, retained review checkouts
continue tracking their recorded source PR branch even if their HEAD changed.
The source branch without a HEAD argument is display/offer provenance only;
restore and confirmation-free removal still require the exact captured head.
When an available observation is CLOSED or MERGED, idle retained review
checkouts are offered together in the existing trusted removal batch. Each
identity is offered once per app lifetime; unavailable/offline evidence waits for
later inventory. Running or closing sessions are skipped. Offers use the same
canonical-path hold as Close and other removals across confirmation and final
revalidation; they cannot begin a second cleanup while Close is pending. Approval retains identity,
membership, session, reservation and final snapshot guards; it grants no new
automatic deletion exception. Decline or a failed removal is never retried
automatically in that app lifetime. No directory scan or new polling is added.

## Partial sidebar inventory (#890)

Sidebar reads isolate checkout-list failures per registered repository. An
`unavailable` repository has unknown membership, retains its session locations
and the board's last displayed checkout rows, and shows a fixed unavailable
status. The live source publishes workspace/session snapshots independently of
sidebar reads. Preview tile cleanup waits for its own first successful inventory,
so an early workspace snapshot cannot discard saved preview assignments.
Operation-scoped background failure marks never request focus and
clear on recovery (or repository removal). Display fallbacks never feed launch,
removal or cleanup authorization: those capabilities still reread Git and reject
unavailable membership rather than treating it as an empty successful list.


## Empty slash-branch parents (#994)

Creation records the canonical path and device/inode/birth-time identity of each
parent directory it creates for slash branch names strictly below the repository
namespace in the configured worktree root. This separate version-1 optional
`parents` history survives removal of the first of several sibling checkouts and
restart. Existing profiles without it grant no parent pruning authority. Startup
revalidates containment and directory identity. After Git removal and the absent
checkout postcondition, main uses nonrecursive `rmdir` on only recorded matching
ancestors, working upward and stopping at the first unrecorded, replaced,
redirected, nonempty or Git-registered directory. The configured root and repository
namespace remain. Adjacent and external checkout parents are never pruned. This
history authorizes empty-parent pruning only, never orphan-checkout deletion.


## Identity-bound incomplete-removal retry (#994)

Only Foom-created directories recorded at creation under the configured Foom
worktree root can retain retry authority. Creation stores a separate directory
device/inode/birth-time identity; legacy records without it, adjacent paths outside
the configured root, and user-supplied paths grant no retry authority. After ordinary removal approval and
final checks, main persists a pending-removal record before invoking Git, so a
crash immediately after unregistration does not lose it. This record is separate
from ordinary Git/marker creation history. Forgetting the repository drops it.

Every retry queries Git membership in every registered repository (an unavailable
query refuses deletion). Saved repository paths that fail startup validation remain
persisted membership blockers, even though they are omitted from usable repository
inventory. Unrelated saves and subsequent restarts retain these identities and any
pending-removal records; only successful repository validation clears the blocker.
Unknown membership never becomes absence because a repository could not load.
Membership refusal recognizes Windows case, separator and namespace spellings;
existing registered paths are also resolved to catch short-name and other aliases.
An unavailable resolution refuses deletion. Case folding is used only to refuse
retry membership, never to grant root containment or filesystem identity.
Every retry also checks strict containment in the same canonical configured
root, walks every component below that root with lstat to refuse symlinks and
non-directories, requires the original directory identity, and refuses any .git
entry (directory, file or symlink). Re-registration in any known repository drops
the record without deleting anything. Other refusals retain the fixed failure row
for inspection/manual cleanup, log a fixed reason, and grant no bypass. Missing
directories complete the record without recursive deletion. Foom never scans
historical orphan directories. State retains the existing single-writer and local
concurrent-filesystem-mutation limitations; identity checks are not a sandbox.

Attempts are bounded to one per entry per explicit Clean up row action, approved
Delete merged worktrees run, or startup reconciliation. There is no timer or
background retry loop. Startup loads registered repositories first, then revalidates
each persisted pending record before its single attempt. Reconciliation starts only
after saved windows and session restoration are ready; it never blocks either
service opening or quit. With no pending records it performs no work. One startup
pass shares a five-second Git-inspection budget, starts no further attempts after
that budget or a quit request, and checks again before recursive deletion. An
already-started filesystem deletion may finish; quit does not wait for the pass.
Unattempted records remain available for manual retry. Failure keeps a text
Removal failed state and a manual Clean up action; success removes the row and
record, then prunes only recorded empty parent directories. Group retry requires
no sessions in the directory and uses the repository operation reservation.
Each refusal reason and restart recovery are covered with temporary fixtures.

## Close presentation and retained cleanup (#1048)

Accepted Close hides its session from board presentation before owned-review
removal performs inventory, proofs, confirmation or deletion. Main retains the
session and a persisted interrupted-close marker throughout; failures or declines
restore the row. The original trusted review, automatic-removal policy, identity
rechecks and refusal rules are unchanged. Closing records additionally reserve
their checkout against launches before the removal owner acquires its ordinary
branch lock. Idle removal refuses a closing checkout, and merged cleanup skips it;
explicit identity-matched owned removals can still join the original removal. Control inventory keeps those records until actual cleanup settles,
so removal still conflicts with outstanding sessions. Interrupted cleanup surfaces
as a failed saved row after restart and grants no new deletion authority.

An ordinary Close also reserves its checkout against separately initiated owned
removal, locally and remotely. Removal refuses with busy/conflict before inspection
or deletion when a session is closing, and rechecks after confirmation. Only a
matching join to an already-running owned removal shares that operation; the
review Close that owns the removal may retain its own closing session.

Ordinary local Close checks the current Git branch reservation under its checkout
lease before terminal teardown. If Git is unavailable, it may release the exited
terminal when no competing reservation exists in that repository. While teardown is pending, a sidebar read gets
fresh membership for the closing repository even before its watch event arrives.
Local removal resolves the branch under the lease and reads dirty files from Git
for confirmation. Identity and dirty status are checked again before deletion.

`WorkspaceContext` owns `CheckoutHolds`, the shared canonical-path lease registry.
Close, idle/owned/merged removal, remote removal, prune/broken-cleanup retries and
known-checkout launch/resume/restart preparation, including shared-agent startup
confirmation, acquire a lease before awaiting
confirmation or effects. A pending removal refuses Close before its row is hidden;
a closing session refuses removal at confirmation, post-confirmation and final
service revalidation. Renaming a branch, detaching HEAD or replacing filesystem
identity cannot release a path lease. Existing identity authorization remains.

Nested preparation and cleanup borrow only a live, main-only lease capability.
Each borrow retains the path independently until released; stale capabilities and
independent operations cannot borrow it. An owned review Close passes its lease
into its own removal, and remote removal passes its lease to its post-delete Close.
Identity-matched owned-removal joins share the existing operation and consent.
Success, decline and failure release every lease; a retained merged-branch cleanup
also retains its path lease until its existing release callback runs.

Branch reservations remain secondary locks for branch creation/adoption before a
path is known and for branch cleanup. Every resolved path also checks the shared
registry; an already-held branch key cannot waive a path hold. Home/config sessions
retain their independent lifecycle and grant no managed-checkout deletion authority.
