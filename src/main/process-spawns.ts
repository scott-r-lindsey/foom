import { AsyncLocalStorage } from "node:async_hooks";

// Opt-in main-process diagnostics. Never collect arguments, paths or child output.
const debug = process.env["FOOM_DEBUG_SPAWNS"] === "1";
const counts = new Map<string, number>();
const gitCommands = new Set([
  "--version",
  "init",
  "branch",
  "check-ref-format",
  "config",
  "fetch",
  "for-each-ref",
  "log",
  "ls-remote",
  "merge-base",
  "merge-tree",
  "remote",
  "rev-list",
  "rev-parse",
  "status",
  "symbolic-ref",
  "update-ref",
  "worktree",
]);

export function countSpawn(
  purpose: "git" | "login-PATH" | "forge",
  argv: readonly string[] = [],
): void {
  if (!debug) return;
  let key: string = purpose;
  if (purpose === "git") {
    const command = argv.find((arg) => gitCommands.has(arg));
    key = `git ${command ?? "other"}`;
  }
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

const inventoryCounts = new Map<string, number>();
export function countSidebar(state: "started" | "joined" | "superseded" | "published"): void {
  if (debug) inventoryCounts.set(state, (inventoryCounts.get(state) ?? 0) + 1);
}
export function sidebarCounts(): Readonly<Record<string, number>> {
  return Object.fromEntries(inventoryCounts);
}

export function spawnCounts(): Readonly<Record<string, number>> {
  return Object.fromEntries(counts);
}

// Reserve separate Git capacity so that a forge operation can always revalidate
// its checkout after admission. Both limits are shared by all windows and repos.
class ProcessSlots {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  constructor(private readonly limit: number) {}

  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active < this.limit) this.active++;
    else {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiting.delete(start);
          reject(new Error("Process admission cancelled"));
        };
        this.waiting.add(start);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = this.waiting.values().next();
      if (next.done) this.active--;
      else {
        this.waiting.delete(next.value);
        next.value();
      }
    }
  }
}

export const gitSlots = new ProcessSlots(4);
export const forgeSlots = new ProcessSlots(2);
// Remote requests can run much longer than local reads. Limit them within the
// shared Git budget so concurrent fetches leave two slots for local work.
const gitNetworkSlots = new ProcessSlots(2);

// Reserve capacity before the final checks of a checkout mutation. Nested Git
// reads share that one slot, even when validation uses Promise.all. At most two
// reservations can wait on other services, leaving capacity for ordinary reads.
const mutationSlots = new ProcessSlots(2);
const reserved = new AsyncLocalStorage<{ slots: ProcessSlots; live: boolean; network: boolean }>();

export function runGitProcess<T>(
  work: () => Promise<T>,
  signal: AbortSignal,
  network = false,
): Promise<T> {
  const reservation = reserved.getStore();
  if (reservation?.live) {
    if (network && !reservation.network)
      return Promise.reject(new Error("Network Git requires a network mutation reservation"));
    return reservation.slots.run(work, signal);
  }
  const run = () => gitSlots.run(work, signal);
  return network ? gitNetworkSlots.run(run, signal) : run();
}

export function withGitMutation<T>(
  work: () => Promise<T>,
  { network = false }: { network?: boolean } = {},
): Promise<T> {
  if (reserved.getStore()?.live) return work();
  const mutate = () =>
    mutationSlots.run(() =>
      gitSlots.run(async () => {
        const reservation = { slots: new ProcessSlots(1), live: true, network };
        try {
          return await reserved.run(reservation, work);
        } finally {
          reservation.live = false;
          // A rejected Promise.all may leave sibling processes draining.
          await reservation.slots.run(() => Promise.resolve());
        }
      }),
    );
  // Acquire permits in the same order as standalone network reads. Waiting for
  // a network permit must not tie up a Git slot those reads might need.
  return network ? gitNetworkSlots.run(mutate) : mutate();
}
