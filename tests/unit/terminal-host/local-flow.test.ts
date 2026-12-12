import { expect, test, vi } from "vitest";
import { TerminalManager } from "../../../src/terminal-host/terminal-manager";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node-pty", () => ({ spawn }));

function fixture() {
  const data = vi.fn<(chunk: string) => void>();
  const exit = vi.fn<(event: { exitCode: number }) => void>();
  const pause = vi.fn();
  const resume = vi.fn();
  spawn.mockReturnValueOnce({
    pid: 123,
    pause,
    resume,
    onData(handler: (chunk: string) => void) {
      data.mockImplementation(handler);
      return { dispose: vi.fn() };
    },
    onExit(handler: (event: { exitCode: number }) => void) {
      exit.mockImplementation(handler);
      return { dispose: vi.fn() };
    },
  });
  const group = { leaderExited: vi.fn(), stop: vi.fn<() => Promise<void>>() };
  const exited = vi.fn();
  const manager = new TerminalManager(exited, {}, () => group);
  const id = manager.create({ command: "fixture", args: [], cwd: "/", cols: 80, rows: 24 });
  return { manager, id, data, exit, pause, resume, group, exited };
}

test.each(["stop", "shutdown"])(
  "failed %s restores flow on queued and subsequent bursts, then retries",
  async (operation) => {
    const { manager, id, data, exit, pause, resume, group } = fixture();
    const burst = "\0".repeat(262145);
    const inspection = Promise.withResolvers<undefined>();
    group.stop.mockReturnValueOnce(inspection.promise);
    const attempt = () => (operation === "stop" ? manager.stop(id) : manager.shutdown());
    const failure = attempt();
    data(burst);
    inspection.reject(new Error("inspection failed"));
    await expect(failure).rejects.toThrow("inspection failed");
    expect(manager.hasPendingExits).toBe(true);
    expect(pause).toHaveBeenCalledOnce();
    await manager.screen(id);
    expect(resume).toHaveBeenCalledOnce();
    data(burst);
    expect(pause).toHaveBeenCalledTimes(2);
    await manager.screen(id);
    expect(resume).toHaveBeenCalledTimes(2);

    const drain = Promise.withResolvers<undefined>();
    group.stop.mockReturnValue(drain.promise);
    const retry = attempt();
    exit({ exitCode: 0 });
    drain.resolve(undefined);
    await retry;
    expect(manager.hasPendingExits).toBe(false);
    await manager.shutdown();
  },
);

test("unconfirmed group cleanup outlives screen disposal and blocks shutdown until retry", async () => {
  const { manager, id, exit, group, exited } = fixture();
  group.stop.mockRejectedValue(new Error("identity unavailable"));
  exit({ exitCode: 9 });
  await manager.screen(id);
  expect(group.leaderExited).toHaveBeenCalledOnce();
  expect(group.stop).toHaveBeenCalledOnce();
  expect(exited).toHaveBeenCalledWith(id, 9);
  await expect(manager.stop(id)).rejects.toThrow("identity unavailable");
  manager.kill(id);
  expect(manager.runningCount).toBe(0);
  expect(manager.hasPendingExits).toBe(true);
  await expect(manager.shutdown()).rejects.toThrow("identity unavailable");
  expect(manager.hasPendingExits).toBe(true);
  group.stop.mockResolvedValue();
  await manager.shutdown();
  expect(manager.hasPendingExits).toBe(false);
});
