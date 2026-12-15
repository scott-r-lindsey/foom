import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

// Only process identity and state. Never collect arguments or environments.
async function members(group: number) {
  const { stdout } = await run("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="], {
    env: { LC_ALL: "C", TZ: "UTC" },
    timeout: 1000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const live = new Map<number, string>();
  for (const line of stdout.trim().split("\n")) {
    // Darwin pads lstart. Strip it on every row, even when the PTY moves
    // into or out of the last row already trimmed with the whole snapshot.
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line.trimEnd());
    if (!row) throw new Error("Cannot inspect local process group");
    if (Number(row[3]) !== group || row[4]?.startsWith("Z")) continue;
    const pid = Number(row[1]);
    if (pid === group && Number(row[2]) !== process.pid)
      throw new Error("Foreign local process group");
    live.set(pid, String(row[5]));
  }
  return live;
}

function signal(group: number, name: NodeJS.Signals) {
  try {
    process.kill(-group, name);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** Only for the private session/group created by a Unix PTY launch. */
export function localProcessGroup(group: number, grace: number) {
  let previous: Map<number, string> | undefined;
  let pending: Promise<void> | undefined;
  let exitedAt: number | undefined;
  let signaled = false;

  // Start observing the direct child at launch. If inspection fails, a live
  // leader can still establish ownership on Stop. Never adopt a leaderless
  // group after a missed launch observation.
  const launch = members(group)
    .then((live) => {
      if (live.has(group)) previous = live;
    })
    .catch(() => {
      // Retry inspection before any effect.
    });

  function inherited(live: Map<number, string>, prior: Map<number, string>) {
    // A worker may have forked after the launch observation. Only bridge the
    // original leader's spontaneous exit, never a later break in continuity.
    if (signaled || exitedAt === undefined || live.has(group)) return false;
    const leader = prior.get(group);
    if (!leader) return false;
    const first = Date.parse(leader + " UTC");
    for (const [pid, start] of live) {
      const born = Date.parse(start + " UTC");
      if (prior.has(pid) || !(born >= first && born <= exitedAt)) return false;
    }
    return true;
  }

  async function remaining() {
    const live = await members(group);
    if (live.size === 0) return false;
    if (live.has(group) && exitedAt !== undefined)
      throw new Error("Retired local process group leader");
    const prior = previous;
    if (
      prior === undefined
        ? !live.has(group)
        : (live.has(group) && live.get(group) !== prior.get(group)) ||
          (!Array.from(live).some(([pid, start]) => prior.get(pid) === start) &&
            !inherited(live, prior))
    )
      throw new Error("Local process group identity changed");
    previous = live;
    return true;
  }

  async function stop() {
    if (!Number.isSafeInteger(group) || group <= 1 || group === process.pid)
      throw new Error("Invalid local process group");
    await launch;
    if (!(await remaining())) return;
    signaled = true;
    signal(group, "SIGHUP");
    const forceAt = performance.now() + grace;
    let forced = false;
    await delay(50);
    while (await remaining()) {
      const now = performance.now();
      if (now >= forceAt + 4000) throw new Error("Local process group did not exit");
      if (!forced && now >= forceAt) {
        signal(group, "SIGKILL");
        forced = true;
      }
      await delay(50);
    }
  }

  return {
    leaderExited() {
      exitedAt = Date.now();
    },
    stop: () => {
      pending ??= stop().catch((error: unknown) => {
        pending = undefined;
        throw error;
      });
      return pending;
    },
  };
}
