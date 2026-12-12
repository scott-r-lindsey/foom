# Remote launch with worker verification (#1098)

The desktop rereads and hashes the local artifact for every launch. With the
worker already running, reading the entire file and then hashing it put both
operations on the critical path. The worker now starts the next read before
hashing the completed slice. Only one read is outstanding, with at most 1 MiB
per read. Each slice feeds the same SHA-256 in file order. The worker still
checks for a byte beyond the reported size and rejects short reads at EOF.

The content key still includes both digests, compression mode and expected
revision. A miss still verifies the expanded executable. The desktop retains
the same verified upload cache. Bootstrap still hashes the remote file on every
connection. No SSH options, remote directory checks, daemon behavior, upgrade
gates, protocol messages or session handling changed.

## Reproduction

Run from the repository root on Linux with the pinned dependencies, Node 24
and the pinned Go toolchain. Use the shared validation slot when available.

```sh
node --test spikes/remote-launch-costs/private-builder.test.mjs
foom-slot -- node spikes/remote-launch-costs/run.mjs
node spikes/remote-launch-costs/summarize.mjs
```

The runner builds the worker beside its client and uses the production host
builder with timing markers. Each build uses a private temporary directory under
`test-results/1098-worker/` for the generated builder and SEA intermediates.
The runner removes that directory even if the build fails. The default profile
uses local pipes, a private
temporary HOME, an allowlisted PATH, a fixture login shell and fake Claude.
It never contacts a host or model. The first launch forces an upload to an
empty executable cache. Six further launches reuse that executable. All seven
use a running daemon and a local cache warmed by artifact selection. Each
launch waits for the live open reply and attached PTY output before stopping
the session. Save `test-results/1098-worker/summary.json` before rerunning.

For the baseline, use the same harness on `ff4e92e6` with its original
`src/main/terminals/remote-artifact-worker.ts`. The historical eager-import
and connector self-hash experiments have separate reports linked in the
[profile overview](README.md).

## Measurements

Linux x64, Node 24.22.1, shared machine, 130,813,120-byte SEA and
50,507,634-byte gzip throughout. The first pair ran sequential reads then
overlapped reads. The second pair ran in reverse order. Values are milliseconds,
with six cached launches per column. The [individual samples](worker-linux-x64.csv)
include the forced upload at index 0. The daemon self-hash repeats in the CSV
as a property of each run and occurred once per daemon, before launch 0.

| Interval | First pair before | First pair after | Reverse before | Reverse after |
| --- | ---: | ---: | ---: | ---: |
| First open | 1333.4 | 1186.2 | 1279.3 | 1333.6 |
| First upload through install | 1163.2 | 1051.7 | 1094.9 | 1165.2 |
| First local verification | 40.0 | 22.7 | 48.4 | 26.0 |
| First PTY output total | 1338.7 | 1190.0 | 1283.5 | 1339.1 |
| Daemon self-hash at startup | 98.2 | 98.5 | 97.9 | 99.4 |

| Cached median | First pair before | First pair after | Reverse before | Reverse after |
| --- | ---: | ---: | ---: | ---: |
| Open total | 215.0 | 204.3 | 233.4 | 211.2 |
| PTY output total | 215.9 | 205.8 | 235.3 | 213.6 |
| Fixture platform probe | 26.2 | 24.6 | 30.3 | 29.7 |
| Local verification | 42.2 | 30.2 | 43.3 | 30.5 |
| Bootstrap spawn to ready | 95.8 | 96.0 | 100.2 | 97.8 |
| Remote SHA-256 within bootstrap | 70.3 | 71.2 | 74.6 | 71.0 |
| Ready to validated hello | 34.0 | 35.7 | 38.4 | 34.6 |
| Ready to connector entry | 32.1 | 34.2 | 36.7 | 33.0 |
| Module initialization within startup | 5.3 | 5.5 | 8.1 | 5.4 |
| Unix socket connect | 0.4 | 0.4 | 0.4 | 0.4 |
| Socket connected to hello | 0.9 | 0.8 | 0.9 | 0.9 |
| Hello to live open | 12.2 | 12.0 | 13.4 | 12.0 |
| Fake discovery within open | 4.5 | 4.4 | 4.5 | 4.2 |
| Open to PTY marker | 1.0 | 1.8 | 2.0 | 2.1 |

Open starts at artifact selection and excludes sidebar dispatch. Local verification
spans the worker request through the client result, including the manifest and
cache lookup. Reads and hashing overlap, so the profiler reports their combined
wall time. The handshake includes SEA startup through connector entry, private
socket checks, connection and hello processing. Most time passes before entry.
The connector never self-hashed. The daemon's roughly 98–99 ms self-hash falls
outside the handshake. Overlapping intervals and medians cannot be added.

Cached verification fell by 12.0 and 12.8 ms, about 29% in both orders. The
cached open differences of 10.7 and 22.2 ms include variation in other stages.
First-upload totals moved in opposite directions as transfer and decompression
varied. These samples support overlapping local reads and hashing only.
Refs #1098. Real-host network and authentication timings and real CLI discovery
remain open for a separate decision by the user.
