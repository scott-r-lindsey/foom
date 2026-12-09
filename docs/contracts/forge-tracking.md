# Forge Tracking

## Child PR and required checks (#340)

Forge tracking, adoption and merged-PR hints use the bundled GitHub and GitLab manifests through
the shared lifecycle. Recorded-fixture parity passed before the production legacy
provider was removed; its frozen test-only reference preserves comparisons.
Configured copies use the same interpreter. Main owns fork/same-repository and
default-branch refusals, exact enabled host assignments, auth/executable validation,
cancellation and publication checks. The batch plan composes GraphQL ASTs with
branch variables, numeric bindings and separate all/required check reductions.
Large requests run as bounded prefixes on successive serial ticks. When a chunk
exceeds the output cap, the tracker makes the sampled checkouts unavailable and
halves the prefix for subsequent ticks in that repository. A single PR that
exceeds the cap becomes unavailable and backs off while the tracker continues
sampling other PRs. Other failed chunks hide
stale observations and back off the whole repository at the strongest delay
among affected checkouts, including the unsampled suffix. Manifest minima
only slow regular polls; #516's discovery follow-up, adaptive cadence and budgets
are preserved. Optional display enrichment cannot change verified status; checks-meaning metadata
is published and persisted with observations. See [the forge contract](../forge-plugins.md).

Main tracks branches in every registered repository’s board checkouts and in orchestrator-owned worktrees, choosing a read-only
forge provider from the repository's origin URL (or its sole remote). GitHub on
`github.com` is supported first, through the user's existing `gh` login. Unknown
hosts, missing or logged-out CLIs and unavailable/malformed PR results omit PR
metadata; they do not fail a control request. Unavailable check results preserve
verified PR fields with an `unknown` conclusion. No additional opt-in is required by
the 2026-10-13 decision. GitLab now uses the bundled glab manifest; explicit host assignments support self-hosted instances. See [GitLab semantics](../areas/forge.md#gitlab-522).

The provider’s single-PR branch lookup is reusable by #337; repository polling uses the batched contract below. It runs only fixed `gh pr list`,
`gh pr view`, `gh pr checks --required` and read-only `gh api graphql` queries
with execFile argument arrays,
explicit repository selection, disabled prompts, 10-second command deadlines and
256 KiB output limits. Initial discovery requires one unambiguous open PR with a same-repository head:
`isCrossRepository` must be false and `headRepositoryOwner.login` must match the
selected repository owner (case-insensitively), as for PR adoption. Missing ownership
or a fork head is refused, including on bound lookups and the final recheck. A closed PR from an older
use of the same branch cannot claim a newly created worktree. The same open lookup
is reusable by #337. Once
bound, its number is used to follow OPEN, CLOSED and MERGED states. Output is
untrusted: main exposes only a positive PR number, a 40- or 64-digit hexadecimal head SHA, the
fixed state, optional validated `checksMeaning` and `requiredChecks` (`pending`, `success`, `failure`, `none`, `unknown`). Cancelled
checks count as failure; skipped checks count as success; an empty required-check
set is `none`. gh's exit-1, empty-stdout diagnostic for no required checks (or
no checks at all) is recognized only for the required-check command with a validated
branch name; arbitrary empty output, unsupported flags and other failures still use
the fallback. Main rereads the PR head after checks and suppresses a sample if a
push or state change raced it. The forge's required checks, including Quality gate
when configured as required, determine the conclusion; optional checks do not.

Compatibility fallback (#374): `gh` 2.45.0 (Ubuntu 24.04's package) supports PR
metadata but lacks `pr checks --json`. If that command fails, main reads the PR's
validated GraphQL ID with `pr view --json id`, then sends a fixed GraphQL query
through `gh api graphql --hostname github.com`. It reads the head commit's status
rollup and each CheckRun/StatusContext's `isRequired(pullRequestId: ...)`, the same
required-check discovery used by gh 2.45 itself. Only required contexts contribute;
neutral/skipped checks count as success, cancelled/failed/error/timed-out/action-required
checks as failure, and unfinished checks as pending. The queried commit must match
the sampled head. No branch-protection write or additional admin permission is needed.

The fallback bounds its rollup to 100 contexts and refuses a partial page rather
than guessing from incomplete data. A null status rollup on the verified head commit, an empty complete context page,
or only optional contexts yields `none`. Missing rollup fields, invalid/unknown states,
GraphQL errors, denied/rate-limited calls and malformed check JSON yield `unknown`.
This contract addition is persisted and exposed like the other conclusions;
`unknown` is neither success nor proof that no checks are required. A verified PR
with unknown checks refreshes at the active polling interval and changes session
revisions when its conclusion recovers. The single-PR lookup’s final head/state recheck is required
for every conclusion, including `unknown`; batched reads compare the head SHA with
the check commit inside the same GraphQL response. Newer gh versions keep the existing
`pr checks --required --json bucket` path. No minimum-version upgrade is needed
for the tested 2.45.0 fallback. Read-only verification for #366 on 2026-10-13:
`/usr/bin/gh` 2.45.0 rejects `--json` and PR #1 in this repository returns exit 1,
empty stdout and `no required checks reported` with `--required`. The
[current manual](https://cli.github.com/manual/gh_pr_checks) documents the newer
JSON buckets and pending exit code; the
[current implementation](https://github.com/cli/cli/blob/trunk/pkg/cmd/pr/checks/checks.go)
returns the no-check diagnostic before JSON export.

`sessions`, `session_state` and `wait_for` include an optional `pullRequest` object.
Its validated fields participate in the session revision, so `wait_for` wakes on
check-conclusion changes as well as child state. The existing 30-second wait bound
and child-ownership checks remain. Reviewed replies validate the full caller cursor
initially, then bind to the terminal revision: a forge update cannot cancel a
human review, while terminal changes still do. A new generation can read previous children's
mapping through repository-scoped session metadata, without gaining stop, tail or
wait authority over those children.

Board and child observations share one tracker. Repository polls use one bounded
GraphQL request with branch variables and validated numeric PR aliases. Both
native and CLI transports for each bundled forge use the same batch plan and result validators.
Discovery requires one open same-repository head and excludes the repository’s
reported default branch. Bound PRs retain CLOSED/MERGED observations. The query
returns title (plain text), head, state and at most 100 check contexts per sampled
commit. Partial pages or invalid head/check data yield unknown checks. Board counts include
all checks; orchestration conclusions include only required checks. Newly discovered
numbers bind on the following scheduler tick; until then required checks are unknown.
This avoids guessing required status from optional checks. Existing single-PR lookup
and its compatibility fallback remain available for adoption.

Polls run every 20 seconds while checks run or are unknown, every two minutes when
settled, and every ten minutes when no PR matches. Failed repository reads retain
60, 120, 240, 480 and 600-second backoff. An oversized batch retries a smaller
prefix on the next tick. If a single PR exceeds the output cap, its retry follows
that backoff independently of healthy PRs. Recheck requests during or after
an oversized sample preserve its retry time. Only a successful sample of that PR
resets its failure count. Polling is serial, with one repository per scheduler
tick and no overlapping polls. Sleep and screen lock pause polling until
both clear. Agent idle and exit transitions request an immediate read. Main validates checkout identity and branch before polling; removal or
replacement retires observations. Shutdown stops polling. Tracking remains bounded
to 1,000 checkouts and command output to 256 KiB.

Settings → General → Show pull requests and checks defaults from the first
selected enabled forge CLI auth preflight (`gh auth status --hostname github.com`
for the default assignment). The shared disclosure covers the existing login,
direct HTTPS requests for native GitHub and GitLab tracking, CLI reads and the metadata sent. Disabling it hides board observations and
stops non-orchestrator polling; orchestrator metadata and `wait_for` remain active.

A private, atomically written version-1 `control/forge.json` envelope stores checkout identity, branch,
remote, manifest provenance and the narrowed PR mapping separately from launch grants. It survives app
restart, parent exit and a new orchestrator generation; saved data grants no
capabilities and remains absent from public metadata until ownership and the forge
result have been checked again. Local worktree paths and identities never enter
MCP results. Forge requests use the existing login and send the identifiers used
for read-only status requests. The borrowed forge token stays in memory and
terminal/model output plays no part in discovering PRs.

Startup checks existing observations without provisioning the cache directory.
An unavailable private cache leaves the board usable. The tracker preserves an
existing cache if filesystem access or private-permission verification fails,
including on a verification timeout. The next save can replace a verified private
cache after a successful read, even if its JSON, envelope, version or entry count
is invalid. A verified private cache larger than 16 MiB can be replaced without
reading it. Writes require private storage, and provisioning happens when
observations are saved.

Automatic session close reads a main-only settled observation: `recheck` invalidates
this evidence synchronously, while cached display metadata remains available.
Single and batched completions carry the request generation. Older responses do
not settle a newer request; only the latest successful sample can authorize close.
Completion invalidates child metadata even if PR fields are unchanged, without new
polling or requests. Missing, unavailable or pending evidence refuses auto-close.

Attention waits also use settled checkout observations. For bound open GitHub
PRs, the batch's GraphQL query reads the target branch's protection and active
ruleset status-check requirements. When GitHub reports statuses on its test merge
commit, Foom uses that rollup for the board, review and attention. Foom verifies
the test merge parents against the PR head and current base branch tip before
reading its rollup. A current test merge with a null rollup or an empty complete
check page falls back to the head rollup. Stale or inconsistent merge evidence,
missing merge fields and incomplete check pages yield unknown checks. Review
still binds to the PR head. A replacement test merge
commit can wake attention for a fresh settled failure even with the same PR head.
A required context that has yet to publish counts as
pending on the board and in the conclusion used by review automation. For drafts
in the Foom GitHub repository, the configured GitHub Actions `Quality gate` uses
`Draft quality gate` from the GitHub Actions pull-request workflow at
`.github/workflows/ci.yml`. Foom reads workflow runs for the exact PR head
and checks the job from the latest attempt of the newest run bound to that PR.
After reading the job, Foom confirms that the run is still completed on the
same attempt. An active or superseded attempt, a missing job in the latest
attempt, or an incomplete Actions response leaves the gate pending. Only
success satisfies the draft gate, and
all other configured contexts still apply. Ready PRs use the configured
`Quality gate` directly. The required-only conclusion and attention can settle even if an optional row has
no usable board count. Foom uses the names from the base ref's update rule
when classic protection is hidden. If a ruleset requires the same name, the
classic requirement stays pending until its policy is visible. The rollup's
required flag cannot identify which App classic protection expects.
A legacy commit status can satisfy a pinned context through a verified App
identity. If the policy provides only the App ID, Foom resolves the bot slug
with a read-only `gh api /apps/<slug>` request. When this lookup is unavailable,
the bound rollup's required flag and terminal state can settle a lone pinned
requirement with one candidate status. If the required marker or attribution
is unclear and the App identity remains unresolved, the conclusion is unknown.
At most four new App lookups per batch share the forge execution budget.
Main keeps a bounded, in-memory cache keyed by forge route, executable, bot
node ID and slug. Successful identities expire after 15 minutes and lookup
failures defer another attempt for two minutes. This lets later App pins make
progress across polls. A policy-aware query can select the creator's Bot node ID
to reuse these identities. A pin with no candidate or only a verified App
mismatch stays pending.
When a bound manifest query requests the check policy and the result is
indeterminate, the board still displays the verified rollup and counts. An
apparently successful or empty required set then remains unknown to review
automation and child metadata. Existing manifests whose queries omit the policy
continue to use their declared required-check rollup. They can report a settled
red attention event once every required row in that rollup has finished.
For older GitHub queries, the interpreter adds check-run names and status
context names to the bound rollup so a failure moving between jobs on the same
head can wake attention even when the totals stay the same.
GitLab uses its verified head pipeline. Raw terminal pipeline states and required check
conclusion identities stay in main and can wake attention waits even when the
public conclusion and board totals stay the same.

Each exit records the tracker's main-only request clock. Close evidence must come
from a request started after that marker as well as settling the latest recheck.
This also refuses cached data when exit publication precedes the queued refresh
callback, and refuses an older request that completes after exit. Markers are
reset for resumed launches and never persisted or exposed through IPC.

An eligible exited child awaiting fresh evidence registers cancellable local interest
in its exit marker. A successful single or batched read that settles that marker
consumes the interest and invalidates child metadata once, even when PR fields and
the recheck generation are unchanged. This includes already-exited children restored
after a cached read. Eligibility changes cancel stale interest. Unchanged periodic
reads without waiting children publish nothing; registering interest adds no timer,
poll or forge request.

## Registered remote checkouts (#940)

Remote child observations bind the registered SSH alias, approved code folder,
canonical clone and worktree paths, creation identity, actual branch and the local
repository's origin. Host decoration is display text only. The typed management
inspection checks membership, identity and origin on the host and returns bounded
branch/HEAD evidence. The hub rechecks registration and its own origin before and
after inspection. Forge requests still use the hub's selected local CLI and its
existing login; credentials and local checkouts are never copied to the host.

The shared tracker publishes remote PR/check changes through board, session and
child-event metadata. Equal branches on different hosts retain separate checkout
bindings, even when their remote paths match. Remote HEAD and binding evidence are
revalidated before publication; a push racing a query suppresses that sample.
Disconnect, revoked registration or changed identity/origin hide facts and back
off. Retained private bindings permit a later valid observation and restart
revalidation, but never restore grants or authorize a host. Missing remote HEAD
or origin evidence fails closed. Local sidebar scans never inspect opaque remote
checkout IDs as local paths. No merge authority, remote review snapshots or
automatic remote worktree removal is added.

Explicit review bindings (#972) retain the PR head branch separately from the
checkout's actual branch. Inspection continues to validate the original identity
and actual branch; lookup/batch matching uses the resolved PR branch and number.
Binding requires an open same-repository resolve plus validated lookup before
launch. Provider/remote invalidation retires this binding like other observations.
The private forge envelope retains the resolved branch for restart validation.
The explicitly compatible bundled GitLab mergeability-query upgrade preserves
the saved MR number and resolved branch for the same host and project. Fresh
ownership, checkout and MR validation still gate publication.

## Decision subjects (#1297)

A decision subject names an exact PR in the posting repository. The serial poller
can reuse a settled checkout sample from a request begun after the question
started saving. A new question requests a read past that point, even when
the poller already watches the PR. Publishing a newer observation for that PR
retires older decision evidence across both checkout and numeric sources.
If the newest checkout disappears before another source confirms the head,
the board waits for a fresh observation.

When no fresh checkout sample covers the subject, the manifest uses the existing numbered
refresh and checks workflow. It validates the requested number, same-repository
ownership, branch, head and state, including the final refresh. This read-only
subject lookup permits a PR sourced from the default branch.


## Native GitHub transport (#1432)

Auto prefers native HTTPS for local bundled GitHub repository batches and
numeric decision subjects. GitHub.com uses `api.github.com` with `/graphql`
and `/apps/<slug>`, plus the workflow-run list, run detail, and attempt-job endpoints for Foom's
own draft gates. For an explicitly assigned GHE.com data residency host
`<tenant>.ghe.com`, both paths use `api.<tenant>.ghe.com`. Foom requires a
single valid DNS label for `<tenant>`. GitHub Enterprise Server uses the
explicitly assigned host with `/api/graphql` and `/api/v3/apps/<slug>`.
Requests verify TLS and refuse redirects. Config manifests and batches with a
registered remote checkout use the existing CLI path. Single-PR adoption and
cleanup retain the CLI identity/head/state recheck.

The bounded GraphQL POST uses the bundled batch selection and the same alias,
query and argument caps as the CLI path. Repository variables and discovered
branch names are JSON values. Both transports reduce the response through the
same ownership, head SHA and required-check validators. The main-owned context
is rechecked before publication. HTTPS samples have a ten-second budget and a
256 KiB response cap. A native overflow follows the existing batch-splitting
rule. Sleep, screen lock and shutdown abort in-flight native reads.

REST GETs use ETag validators when the API supplies them and
reuse the bounded response on 304. GraphQL POST has no conditional read.
Retry-After and rate-limit reset headers defer the next native request on that
host. A secondary limit without a deadline defers requests by at least one
minute. Auto skips CLI fallback while the limit is active. Scheduling retains
the existing adaptive cadence and unavailable backoff. A 401 or 403 discards
the borrowed login. Raw error bodies are reduced to fixed local states. Both
native transports reject responses that contain the borrowed bearer token in
any string field after display text normalization. Auto reports a reflected
credential as unavailable for that poll. While main holds a borrowed
credential, it applies the same check to CLI responses and results for that
host before publication or persistence.
See [GitHub's request guidance](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)
and [Foom's request disclosure](../areas/privacy.md#forge-requests-1432).

### Local transport measurement

The bundled CLI path and native HTTPS path each ran 30 identical repository
polls on Linux with Node 24. Each poll mixed one discovered branch and one
bound PR. The test used the #1426 forge-spawn counter, a fixture executable
and a local TLS server. It measured calling-thread CPU with
`process.threadCpuUsage`, including provider selection and validation of the
fixture response. Checkout validation used a fixture, so these numbers
describe the transport portion of the poll. It excludes real GitHub latency,
subprocess CPU, and live checkout inspection.

| Transport | `gh` starts across 30 polls | Main-thread CPU per poll (median) | Main-thread CPU per poll (mean) |
| --- | ---: | ---: | ---: |
| Existing CLI | 60 | 4.01 ms | 4.38 ms |
| Native HTTPS | 1 | 1.00 ms | 1.79 ms |

The native start borrowed the token on the first poll. The other 29 polls
started no CLI process.

## Native GitLab transport (#1457)

Auto prefers native HTTPS for local bundled GitLab batches and numeric decision
subjects. Main POSTs the bundled, bounded project batch to `/api/graphql` on
`gitlab.com` or on the exact assigned self-managed DNS host. Before each
native HTTPS request, main resolves the glab config path anew and checks
[the single-config routing policy](../forge-plugins.md#bundled-gitlab-native-reads-1457)
against the current config, environment and checkout. Windows and configurations
outside this policy use the CLI in Auto. Project and branch names are JSON variables. The batch selects MR head, state, mergeability and the
head pipeline's status and SHA. The shared interpreter publishes the same
validated fields and head-pipeline conclusion as the CLI. Mergeability does
not contribute to the pipeline conclusion.

Numeric decision subjects use conditional GETs at
`/api/v4/projects/<encoded-project>/merge_requests/<iid>`. Main sends an ETag
when one was supplied for that endpoint and credential. Main reuses the
bounded response on 304.
Each lookup retains the shared identity, head and state recheck. GraphQL POST
does not use ETags.

GitLab shares GitHub's verified TLS, refusal of redirects, deadline and 256 KiB
response limit. `RateLimit-Remaining`, `RateLimit-Reset` and `Retry-After` can
defer the next read on that host. While limited, Auto suppresses CLI fallback.
HTTP 401/403 evicts the borrowed credential. Native admission requires at
least five minutes remaining on an OAuth token with a valid RFC 3339 expiry.
This exceeds the bounded HTTPS request deadline, including socket queueing.
An insufficient or invalid expiry or an HTTP 401 triggers re-authentication
status in native mode. Auto can fall back to glab's normal auth and refresh flow. Sleep and screen
lock cancel in-flight
HTTPS reads and clear credentials. Shutdown does the same. The forge tracker
retains its serial batching, overflow handling, adaptive cadence and backoff.
Registered remote checkout batches, readiness, adoption and cleanup use the
CLI lifecycle. See [GitLab rate-limit headers](https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/)
and [Foom's request disclosure](../areas/privacy.md#forge-requests-1432).
