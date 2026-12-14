import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { localProcessGroup } from "../../../src/terminal-host/local-process-group";

const snapshot = vi.hoisted(() => vi.fn<() => string>());
vi.mock("node:child_process", () => ({
  execFile(
    _path: string,
    _args: string[],
    _options: unknown,
    callback: (error: null, result: { stdout: string }) => void,
  ) {
    callback(null, { stdout: snapshot() });
  },
}));

const group = process.pid + 100;
const leader = `${String(group)} ${String(process.pid)} ${String(group)} S start`;
const child = `${String(group + 1)} 1 ${String(group)} R child-start`;
const gone = `${String(group + 1)} 1 ${String(group)} Z child-start`;
const kill = vi.fn<typeof process.kill>();
beforeEach(() => {
  vi.useFakeTimers();
  snapshot.mockReset();
  kill.mockReset().mockReturnValue(true);
  vi.spyOn(process, "kill").mockImplementation(kill);
});
afterEach(() => {
  vi.useRealTimers();
});

test("only a group led by our own PTY can be signaled", async () => {
  for (const pid of [0, 1, -2, process.pid, NaN]) {
    await expect(localProcessGroup(pid, 1000).stop()).rejects.toThrow("Invalid");
  }
  for (const row of [child, "malformed", `${String(group)} 1 ${String(group)} S other`]) {
    snapshot.mockReturnValue(row);
    await expect(localProcessGroup(group, 1000).stop()).rejects.toThrow();
  }
  snapshot.mockReturnValue(leader);
  const retired = localProcessGroup(group, 1000);
  retired.leaderExited();
  await expect(retired.stop()).rejects.toThrow("Retired");
  expect(kill).not.toHaveBeenCalled();
});

test("Darwin ps padding does not change a leader's identity when its row moves", async () => {
  const shell = leader.replace("start", "Mon Dec 14 12:34:56 2026    ");
  const other = "1 0 1 S Mon Dec 14 12:00:00 2026    ";
  snapshot
    .mockReturnValueOnce(other + "\n" + shell + "\n")
    .mockReturnValueOnce(shell + "\n" + other + "\n")
    .mockReturnValue(other);
  const result = localProcessGroup(group, 50).stop();
  const drained = expect(result).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(50);
  await drained;
  expect(kill).toHaveBeenCalledExactlyOnceWith(-group, "SIGHUP");
});

test.each([leader + "-new", child + "-new"])(
  "no escalation or retry against reused identity %s",
  async (changed) => {
    snapshot
      .mockReturnValueOnce(leader)
      .mockReturnValueOnce(leader + "\n" + child)
      .mockReturnValue(changed);
    const { stop } = localProcessGroup(group, 50);
    const rejection = expect(stop()).rejects.toThrow("identity changed");
    await vi.advanceTimersByTimeAsync(50);
    await rejection;
    await expect(stop()).rejects.toThrow("identity changed");
    expect(kill).toHaveBeenCalledExactlyOnceWith(-group, "SIGHUP");
  },
);

test("overlapping shutdown and stop share one escalation and drain orphaned members", async () => {
  snapshot
    .mockReturnValueOnce(leader)
    .mockReturnValueOnce(leader + "\n" + child)
    .mockReturnValueOnce(child)
    .mockReturnValue(gone);
  const { stop } = localProcessGroup(group, 50);
  const result = stop();
  expect(stop()).toBe(result);
  await vi.advanceTimersByTimeAsync(100);
  await result;
  expect(kill.mock.calls).toEqual([
    [-group, "SIGHUP"],
    [-group, "SIGKILL"],
  ]);
});

test("signal errors and a missed drain deadline stay retryable", async () => {
  snapshot.mockReturnValue(leader);
  const { stop } = localProcessGroup(group, 50);
  kill.mockImplementationOnce(() => {
    throw new Error("denied");
  });
  await expect(stop()).rejects.toThrow("denied");
  const rejection = expect(stop()).rejects.toThrow("did not exit");
  await vi.advanceTimersByTimeAsync(4050);
  await rejection;
  snapshot.mockReturnValueOnce(leader).mockReturnValue(gone);
  kill.mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: "ESRCH" });
  });
  const retry = stop();
  await vi.advanceTimersByTimeAsync(50);
  await retry;
  await localProcessGroup(group, 50).stop();
});

test("an observed leader can leave a new worker, but cannot authorize a later replacement group", async () => {
  vi.setSystemTime(new Date("2026-01-01T00:01:00Z"));
  const atLaunch = leader.replace("start", "Thu Jan 1 00:00:00 2026");
  const during = child.replace("child-start", "Thu Jan 1 00:00:30 2026");
  const later = child.replace("child-start", "Thu Jan 1 00:01:01 2026");
  for (const [initial, orphan] of [
    [atLaunch, later],
    [gone, during],
    ["bad", during],
    [atLaunch, child],
  ] as const) {
    snapshot.mockReturnValueOnce(initial).mockReturnValueOnce(orphan);
    const owned = localProcessGroup(group, 50);
    owned.leaderExited();
    await expect(owned.stop()).rejects.toThrow("identity changed");
  }
  expect(kill).not.toHaveBeenCalled();
  snapshot.mockReturnValueOnce(atLaunch).mockReturnValueOnce(during).mockReturnValue(gone);
  const owned = localProcessGroup(group, 50);
  owned.leaderExited();
  const drain = owned.stop();
  await vi.advanceTimersByTimeAsync(50);
  await drain;
  expect(kill).toHaveBeenCalledExactlyOnceWith(-group, "SIGHUP");
});
