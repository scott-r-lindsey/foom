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
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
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
export function localProcessGroup(group: number, ownsLeader: () => boolean) {
  let previous: Map<number, string> | undefined;
  let pending: Promise<void> | undefined;

  async function remaining() {
    const live = await members(group);
    if (live.size === 0) return false;
    if (live.has(group) && !ownsLeader()) throw new Error("Retired local process group leader");
    // Initially require our direct child as group leader. After it exits,
    // require continuity through a previously observed member. Never escalate
    // on the strength of a saved numeric PGID alone, even on shutdown retry.
    if (
      previous === undefined
        ? !live.has(group)
        : (live.has(group) && live.get(group) !== previous.get(group)) ||
          !Array.from(live).some(([pid, start]) => previous?.get(pid) === start)
    )
      throw new Error("Local process group identity changed");
    previous = live;
    return true;
  }

  async function stop(grace: number) {
    if (!Number.isSafeInteger(group) || group <= 1 || group === process.pid)
      throw new Error("Invalid local process group");
    if (!(await remaining())) return;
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

  return (grace: number) => {
    pending ??= stop(grace).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}
