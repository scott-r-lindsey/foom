# Console

Decided implementation and security rules for this area. Read the [file map](../map.md) to locate related owners. User-visible rules: [behavior](../behavior/orchestration.md).

## Console

**Console helper and pairing implemented in #154.** `src/cli/` bundles as a Node 24
console SEA, without system Node or Electron's RunAsNode fuse; `src/node-common/`
supplies bounded private discovery and validators to both console and main, without exposing Node to renderer/shared browser code.
An exact protocol and instance envelope routes online commands to the same service.
A separate `/control/v1/pair` endpoint accepts no bearer credentials, rejects browser
origins and nonliteral hosts, bounds bodies to 4 KiB, and holds the response while
the trusted main-owned dialog reviews a matching code. Pairing chooses the focused
live board at request time, or the first board; with no macOS boards it opens one.
The app-owned service never retains a closed board's dialog. Cancellation is
rechecked after opening a board and before requesting approval. Reviews expire after 60
seconds and support cancellation while queued or visible. Repository membership is
checked before and after review. A `cli` principal has read-only metadata scope,
a ten-minute deadline checked on every call, memory-only token delivery, and an
explicit release operation unavailable to agents. Pairing is single-pending,
rate-limited to one request per ten seconds and bounded to four live grants.
See [console usage and PATH ownership](../contracts/console.md#console-helper-and-local-pairing-154).
`foom config validate <path> [--json]` (#206) is offline and read-only. It dispatches
before inherited control credentials or pairing; it never opens discovery, keys,
worktree state or userData. The standalone Node executable needs neither Foom nor
a display, and also works while Foom is running. There is no config mutation.

The path names one non-theme config file, a config root, one theme folder,
`themes`, `terminal-themes`, `agents`, `forges`, `sounds`, or one sound-kind
folder. Use `foom config validate themes/<folder>` to check a whole theme,
including the files named by its artwork slots. Theme catalogs expect
`themes/<folder>/theme.json` and `terminal-themes/<folder>/theme.json`.
Standalone theme folders follow the same naming rules as folders inside a catalog.
Outside a theme catalog, `agents`, `forges`, `sounds` and the sound-kind
directories keep their config roles when validated directly. In other directories,
a direct `theme.json` identifies a standalone theme, including directories named
`themes` or `terminal-themes`. Validate the enclosing config root to check either
named theme catalog when it contains a stray manifest.
Flat theme JSON files report `theme-folder-required` with a fixed message.
Other JSON files select their parser with `kind`; folder validation checks
placement and matches agent and forge filenames with their validated IDs.
Agent validation also replays saved screen captures. Config-root traversal
checks the supported built-in captures. See [capture/replay](../contracts/agent-report.md#saved-screen-rule-regressions-592).

Only the documented config layout is walked. Root traversal skips Foom's Settings
lock, recovery locks and UUID-named temporary files so live writes can overlap
validation. The validator checks these names with `lstat` and skips only regular
files. These entries still count toward the traversal bound. Unexpected entries,
symlinks (including in-folder links), nonregular files and redirected directories
are rejected. Reads use capped open descriptors and recheck the validated
directory identities before and after reading. JSON is limited to 64 KiB.
Each theme catalog admits up to 50 theme folders and inspects up to 512 entries.
Each theme folder admits up to 50 entries, including the manifest, bitmaps and sound files.
Exceeding a theme limit refuses the whole theme folder or catalog. Sound-kind
folders allow 100 entries, with 8 MiB Working files and 2 MiB other files.
Invalid entries still count toward these limits. Theme validation checks each
theme folder entry for file links, including unreferenced hard links. It checks
each declared bitmap for direct placement, file link refusal, a 4 MiB limit, and a
PNG, JPEG or WebP signature. Foom checks decoding, pixel bounds and dominant
colors when loading the artwork.
Interface theme folders can contain recordings. For folder-local sound
suggestions, the validator checks the file signature, size and duration using the
limits for the suggested sound kind. A terminal theme folder with a recording is
refused both on its own and inside a catalog.

Diagnostics contain a filename, JSON path and fixed reason from the validation
vocabulary, with optional warning severity and fixed detail. Text prints one
diagnostic per line, followed by sanitized agent capability and warning summaries;
filenames are JSON-escaped to keep control characters inert. `--json` prints an
object with `problems` and `agents` arrays, for example
`{ "problems": [], "agents": [] }` for valid input without agent summaries. Agent
entries include the validated ID, capability facts and warnings, matching the text
summaries. Exit status is 0 for valid input (including warnings), 1 for invalid and
2 for usage or I/O errors; I/O errors take precedence in mixed results. No file
contents or parser exception messages appear in diagnostics. Offline sound checks use the
shared filename, header, size and duration rules; `music-metadata` reads duration
from bounded bytes through a tokenizer that checks token lengths before allocation.
FLAC block and comment counts are checked before the parser can allocate tag arrays,
with no file/network access. Missing duration is invalid.
This checks container metadata, not sample decoding; playback still verifies that
Chromium can decode the audio and checks its samples.

The internal `ssh-askpass` entry point (#1059) runs only the bounded, per-run Unix
socket exchange for [host-key confirmation](hosts.md#accepting-a-new-ssh-host-key-1059).
It opens no profile/discovery files, accepts no secret prompts, and requires the
private run credential. Its --probe mode verifies helper availability without SSH.

## Internal Settings installer (#1071)

The bundled executable's private `--install-agent ID` entry point accepts only
bundled manifest IDs. Foom invokes it from Settings. It checks the internal
`FOOM_SETTINGS_INSTALL=1` accidental-use marker, which is removed before invoking
a vendor script or package manager. This marker is not authorization: same-user
processes can set it. Foom itself launches installers only from trusted Settings
actions handled by main; there is no control/agent install capability. It does
not pair, discover control services or use inherited Foom credentials. It is not a control/MCP command and
adds no agent or orchestrator capability. Linux/macOS execution uses the same
[bounded vendor downloader](hosts.md#vendor-agent-installers-1071) as foom-host.
