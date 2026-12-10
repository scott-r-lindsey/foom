# Worktrees

Decided user-visible behavior. Implementation owners and security rules: [file map](../map.md).

### Delete merged worktrees

For repositories with linked worktrees, the menu offers **Delete merged
worktrees…** below **Remove from Foom…** when the eligibility count is positive,
before the first scan completes, or after a scan fails. A completed scan with
zero eligible worktrees hides the command. In the repository panel, select
**0 eligible to delete** to review the kept branches and their reasons. The
read-only review opens with a **Close** button. Opening the repository panel or
selecting the zero count refreshes eligibility when the cached result is at least
one minute old. When the scan finds eligible worktrees, the command and its
count return automatically. If the latest completed scan finds eligible
worktrees while a kept-worktree review is queued, that review is dismissed.

Foom fetches the remote
(`origin`, or the sole remote) and resolves its advertised default branch. A
branch is merged when `git merge-tree --write-tree <default> <branch>` produces
the default branch's tree: merging it would change nothing. This works for merge,
squash and rebase merges without GitHub access. Alternatively, a same-repository
PR reported MERGED qualifies only when its reported head exactly matches the local
worktree HEAD and local Git proves that a validated integration hint contains that
head's changes. The hint must be an ancestor of the freshly fetched default. A
merge commit qualifies only if the worktree head is its ancestor. Otherwise, a
squash/rebase hint H must have exactly one parent P. Foom merges P with the
worktree head using `git merge-tree --write-tree` and qualifies only if the merge
is conflict-free and its tree OID exactly equals `H^{tree}`. This preserves edit
positions and compares complete Git trees, including binary bytes and line endings.
All ancestry and tree proofs use stored commit objects in an isolated repository.
Local replacement refs and graft files are ignored throughout merge checks and
auto-removal, including final HEAD/status rechecks. Sharing an object store does
not share those history overlays. Missing/ambiguous merge bases, malformed output
and Git errors fail closed.
An old default commit or stale squash of an
earlier head cannot authorize deletion of later work. These rules apply equally
to GitHub and GitLab, with same-project, stable-refresh, clean-checkout and identity
guards retained. Forge claims alone never authorize cleanup. This also recognizes
squash and rebase merges after the default branch changes the same lines. A failed fetch refuses cleanup;
Foom never falls back to a stale default branch. Local inventory returns immediately;
background cleanup eligibility is cached for up to one minute and published when
ready. A plan less than one minute old fills the dialog immediately without fetching.
An older plan opens the dialog immediately in a checking state with Delete disabled.
Approving Delete always fetches afresh.

The trusted dialog lists candidate branches, then skipped checkouts with short
reasons, and offers **Delete** and **Cancel**. During cleanup it becomes a live
checklist with a count, progress bar, **Stop** and **Hide**. Stop finishes the
in-flight removals and starts no more; Hide and Escape close only the window.
There is one run per repository. **Deleting merged worktrees** reopens the
active checklist. **Cleanup results** reopens an undismissed finished checklist,
even at zero eligible. When a fresh cleanup is available, it has its own menu
entry. A replacement that is canceled or fails before approval brings back the
previous results if they are still undismissed. **Done** dismisses the displayed
checklist across all boards, even while a replacement is checking. If the
repository is removed from Foom during an eligibility check, its review closes
or is skipped. The sidebar shows the same count and queued, removing,
removed, kept or error tags; a completion status reports the result when hidden.
Removing uses the highlight, errors use failure ink, and reduced motion disables
sweep and fold animations. Main checkouts, locked,
prunable worktrees, running sessions, tracked changes and
exited resumable Claude/Codex/Antigravity conversations are retained. After confirmation,
Foom fetches again, revalidates each candidate before and after stopping its
exited terminal resources, then uses the existing safe removal path with at most
four candidates in flight. The sidebar refreshes after every candidate. After the run finishes, deleted rows
disappear; rows that still contain sessions remain available. Changed
worktrees are skipped and reported while others continue. The local branch is
also removed only if it still points to the exact checked commit. Branch deletions
share one checked-ref transaction after removals. Moved or checked-out branches
are kept and reported; a concurrent ref race aborts the transaction safely.

Worktree rows show a matched GitHub PR as **#N** or GitLab MR as **!N** and a check glyph with a status
label in its accessible name and its plain-text title in the tooltip. Running checks are neutral, passed checks
green, failed checks magenta; merged/closed PRs are muted without a check mark.
Click the number to open the PR in the default browser. The checkout panel shows
its plain-text title, state and passed/failed/running counts, plus the relevant
conclusion labelled Required checks, Head pipeline or Commit status. Optional bad
or unavailable title/URL data leaves the PR and check status intact; a missing URL
disables the number's link. Forks and the default
branch never match, and ambiguous matches remain absent.

When observed checks finish, Foom raises a desktop notification with the PR number
and failure count. A pass notifies only if no agent in that checkout is working.
Clicking focuses the checkout in the sidebar. The existing Sound alert switch and
mute preference suppress these notifications; notifications are silent. Missing or
logged-out `gh` or `glab`, unknown remotes and unavailable results show no board error.

### New worktree

**New worktree** in a repository panel puts an empty branch field beside it, over the
panel's facts; the panel stays open. Right Arrow on the item also opens it. Command+T or
Ctrl+Shift+T and the app menu open the focused tile's repository panel with the field
focused, else the top repository in the sidebar; with no repositories they add one.
Spaces become `-`, and the field has no placeholder or helper copy. A ghost completion
follows the cursor and Tab accepts it; Up and Down cycle candidates: the repository's own
prefixes (`codex/`, `docs/`…), most used first (only when it has none, `feat/ fix/ chore/
docs/ refactor/ test/ ci/`), then branches starting with the text, then branches
containing it, shown right-aligned. One status line says what Enter does with exactly
what is typed: `new, from <head>`, `existing` (a local branch not checked out), `from
origin` (only on the remote), `open in <worktree>` (already checked out), or the Git ref
rule the name breaks, in the failure color with a matching border. Main validates again.
Enter does nothing for an invalid name or a bare prefix. Esc, or Left Arrow on an empty
field, returns to New worktree; Esc again closes the panel.

Enter disables the field and shows `Creating from <head>…` or `Checking out…`. A failure
opens the [action error dialog](errors.md#error-presentation); dismissing it returns
focus to the re-enabled branch field, retaining the typed name for retry. Creating
starts nothing: the panel closes and focus moves to the new worktree's row, whose own panel offers the launchers.
A branch already checked out creates nothing; its row arrives instead. A branch only on
the repository's remote (origin, or its only remote) is checked out tracking it; other new
branches start from the repository's HEAD. Branch data comes from refs already present;
opening the field never fetches. The arriving row grows into its slot, a highlight sweeps
across it once and it flares twice in the accent (never amber: nothing needs you yet),
then keeps a tint and accent edge until hovered or focus leaves it. With reduced motion
it shows the tint and edge without animating. The arrival is view state: it does not
survive a reload or appear in other windows.

### Detached and leftover checkouts

Delete merged worktrees also considers detached HEADs and checkouts with only
untracked or ignored files. These additional candidates must be inside Foom’s
worktree root,
have no unpushed commits and satisfy the same merge checks. The confirmation lists
untracked and ignored paths (up to 50 per checkout, with long paths shortened
and a count of omitted paths) and offers
**Force delete**. Changed files or commits invalidate the approval. Detached rows
in the checklist name the folder and short commit; they have no branch to delete.

A prunable checkout shows **Broken checkout** in the sidebar and offers a single
**Clean up** command. Close its sessions first. Cleanup refuses leftover content
that cannot be safely inspected, a nonempty index, unpushed commits, private refs,
sparse checkout and unfinished Git operations. Only an absent or empty folder
inside Foom’s worktree root can be cleaned up; branches are kept. Known broken
checkouts show unavailable Git facts without logging an error on each panel refresh.

Ordinary **Delete worktree…** keeps its existing explicit confirmation behavior,
including **Discard changes and remove** and external linked checkouts.


### Incomplete removal and empty parents

If Git reports successful removal but the directory remains or cannot be checked,
Foom reports an incomplete-removal failure naming the path. The cleanup checklist
keeps that candidate failed, and single removal shows an action error. Leave that
directory in place until retry: for directories Foom created and recorded inside
its configured worktree root, the sidebar retains **Removal failed — Clean up to
retry** and offers **Clean up**. An approved Delete merged worktrees run also
retries these entries. Each action tries once; startup reconciliation tries once
per saved entry. There is no background retry loop. Every attempt checks the
original directory identity, containment, symlinks, absence of any `.git` entry,
and Git registration across all known repositories. Re-registration drops retry
authority. Unsafe or uninspectable entries remain for manual cleanup; historical
orphan directories and directories without creation records are never scanned.

Removing a slash-named branch also prunes its now-empty parents only when Foom
recorded creating those exact directories inside its worktree root. Existing,
replaced and nonempty directories, the repository namespace, and directories
outside that root remain.
