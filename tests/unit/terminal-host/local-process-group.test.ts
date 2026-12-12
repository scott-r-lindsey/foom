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
    await expect(localProcessGroup(pid, () => true)(1000)).rejects.toThrow("Invalid");
  }
  for (const row of [child, "malformed", `${String(group)} 1 ${String(group)} S other`]) {
    snapshot.mockReturnValueOnce(row);
    await expect(localProcessGroup(group, () => true)(1000)).rejects.toThrow();
  }
  snapshot.mockReturnValueOnce(leader);
  await expect(localProcessGroup(group, () => false)(1000)).rejects.toThrow("Retired");
  expect(kill).not.toHaveBeenCalled();
});

test.each([leader + "-new", child + "-new"])(
  "no escalation or retry against reused identity %s",
  async (changed) => {
    snapshot.mockReturnValueOnce(leader + "\n" + child).mockReturnValue(changed);
    const stop = localProcessGroup(group, () => true);
    const rejection = expect(stop(50)).rejects.toThrow("identity changed");
    await vi.advanceTimersByTimeAsync(50);
    await rejection;
    await expect(stop(50)).rejects.toThrow("identity changed");
    expect(kill).toHaveBeenCalledExactlyOnceWith(-group, "SIGHUP");
  },
);

test("overlapping shutdown and stop share one escalation and drain orphaned members", async () => {
  snapshot
    .mockReturnValueOnce(leader + "\n" + child)
    .mockReturnValueOnce(child)
    .mockReturnValue(gone);
  const stop = localProcessGroup(group, () => true);
  const result = stop(50);
  expect(stop(50)).toBe(result);
  await vi.advanceTimersByTimeAsync(100);
  await result;
  expect(kill.mock.calls).toEqual([
    [-group, "SIGHUP"],
    [-group, "SIGKILL"],
  ]);
});

test("signal errors and a missed drain deadline stay retryable", async () => {
  snapshot.mockReturnValue(leader);
  const stop = localProcessGroup(group, () => true);
  kill.mockImplementationOnce(() => {
    throw new Error("denied");
  });
  await expect(stop(50)).rejects.toThrow("denied");
  const rejection = expect(stop(50)).rejects.toThrow("did not exit");
  await vi.advanceTimersByTimeAsync(4050);
  await rejection;
  snapshot.mockReturnValueOnce(leader).mockReturnValue(gone);
  kill.mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: "ESRCH" });
  });
  const retry = stop(50);
  await vi.advanceTimersByTimeAsync(50);
  await retry;
  await localProcessGroup(group, () => true)(50);
});
