import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LocalSessions } from "../../../src/terminal-host/local-sessions";

const manager = vi.hoisted(() => ({
  create: vi.fn(),
  kill: vi.fn(),
  stop: vi.fn(),
  shutdown: vi.fn<() => Promise<void>>(),
  write: vi.fn(),
  detach: vi.fn(),
  attach: vi.fn(),
  acknowledge: vi.fn(),
  exit: vi.fn<(id: string, code: number) => void>(),
}));

vi.mock("../../../src/terminal-host/terminal-manager", () => ({
  TerminalManager: function (exit: (id: string, code: number) => void) {
    manager.exit.mockImplementation(exit);
    return manager;
  },
}));

const day = 86400000;
const spec = { command: "/bin/sh", args: [], cwd: "/", cols: 80, rows: 24 };
const idle = vi.fn();
const client = { exit: vi.fn(), output: vi.fn(() => true), dropped: vi.fn() };
let host: LocalSessions;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  manager.shutdown.mockResolvedValue();
  host = new LocalSessions(idle);
});
afterEach(() => {
  vi.useRealTimers();
});

test("only loss of the current app starts the shared deadline, including active children", async () => {
  const first = host.connect(client);
  const launch = first.create("child", spec);
  first.detach(launch);
  await vi.advanceTimersByTimeAsync(day);
  expect(manager.shutdown).not.toHaveBeenCalled();
  const next = host.connect(client);
  first.disconnect();
  expect(() => first.inventory()).toThrow("Stale");
  expect(() => first.stop(launch)).toThrow("Stale");
  expect(() => {
    first.write(launch, "late");
  }).toThrow("Stale");
  expect(manager.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(day);
  expect(next.inventory()).toEqual([launch]);
  next.disconnect();
  await vi.advanceTimersByTimeAsync(day - 1);
  const last = host.connect(client);
  last.write(launch, "ok");
  expect(manager.write).toHaveBeenCalledWith("child", "ok");
  last.disconnect();
  await vi.advanceTimersByTimeAsync(day - 1);
  expect(manager.shutdown).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(manager.shutdown).toHaveBeenCalledOnce();
  expect(idle).toHaveBeenCalledOnce();
  expect(() => host.connect(client)).toThrow("unavailable");
});

test("detached exits release screens and never extend their original absence deadline", async () => {
  const app = host.connect(client);
  const a = app.create("a", spec);
  const b = app.create("b", spec);
  manager.exit("a", 0);
  expect(client.exit).toHaveBeenCalledWith({ ...a, code: 0 });
  expect(manager.kill).not.toHaveBeenCalled();
  app.disconnect();
  expect(manager.kill).toHaveBeenCalledWith("a");
  await vi.advanceTimersByTimeAsync(day - 2);
  manager.exit("b", 17);
  manager.exit("b", 19);
  expect(manager.kill).toHaveBeenCalledWith("b");
  expect(client.exit).toHaveBeenCalledOnce();
  const back = host.connect(client);
  expect(back.inventory()).toStrictEqual([
    { ...a, code: 0 },
    { ...b, code: 17 },
  ]);
  expect(() => back.attach(a)).toThrow("Unknown");
  expect(() => back.create("a", spec)).toThrow("Duplicate");
  back.disconnect();
  await vi.advanceTimersByTimeAsync(2);
  expect(idle).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("full sessions and oldest-first exit records have independent bounds", async () => {
  for (let i = 0; i < 65; i++) {
    const app = host.connect(client);
    app.create(String(i), spec);
    app.disconnect();
    manager.exit(String(i), i);
  }
  const app = host.connect(client);
  expect(app.inventory()).toHaveLength(64);
  expect(app.inventory()[0]).toMatchObject({ id: "1", code: 1 });
  for (let i = 0; i < 32; i++) app.create("live" + String(i), spec);
  expect(() => app.create("extra", spec)).toThrow("limit");
  expect(manager.create).toHaveBeenCalledTimes(97);
  await app.shutdown();
  expect(vi.getTimerCount()).toBe(0);
  expect(idle).toHaveBeenCalledOnce();
});

test("wrong host, launch generation and unknown IDs cannot address a PTY", async () => {
  const app = host.connect(client);
  const launch = app.create("one", spec);
  expect(() => app.create("one", spec)).toThrow("Duplicate");
  for (const wrong of [{ epoch: "foreign" }, { generation: "old" }, { id: "other" }]) {
    expect(() => app.stop({ ...launch, ...wrong })).toThrow("Unknown");
  }
  expect(manager.stop).not.toHaveBeenCalled();
  expect(() => {
    app.close(launch);
  }).toThrow("running");
  await app.stop(launch);
  manager.exit("one", 0);
  app.close(launch);
  const replacement = app.create("one", spec);
  expect(replacement.generation).not.toBe(launch.generation);
  expect(() => app.stop(launch)).toThrow("Unknown");
  expect(manager.stop).toHaveBeenCalledWith("one");
});

test("only matching bounded acknowledgements free the current view's backlog", async () => {
  const app = host.connect(client);
  const launch = app.create("one", spec);
  const chunk = "x".repeat(262144);
  manager.attach.mockImplementation(
    (
      _id: string,
      send: (token: string, data: string) => void,
      reset: boolean,
      fits: (token: string, data: string) => boolean,
    ) => {
      expect(reset).toBe(true);
      expect(fits("new", chunk)).toBe(true);
      send("new", "snapshot");
      send("new", chunk);
      app.acknowledge(launch, "new", chunk.length);
      send("new", "x".repeat(chunk.length - 8));
      app.acknowledge(launch, "old", chunk.length);
      for (const count of [0, -1, NaN, 1.5, chunk.length + 1])
        app.acknowledge(launch, "new", count);
      send("new", "!");
    },
  );
  await app.attach(launch);
  expect(client.output).toHaveBeenCalledTimes(3);
  expect(client.dropped).toHaveBeenCalledWith(launch);
  expect(manager.detach).toHaveBeenCalledWith("one");
  expect(manager.acknowledge).toHaveBeenCalledTimes(4);
  expect(app.inventory()).toEqual([launch]);
});

test("explicit shutdown is retryable, expiry holds admission closed until native drain", async () => {
  const app = host.connect(client);
  app.create("live", spec);
  manager.shutdown.mockRejectedValueOnce(new Error("busy"));
  await expect(app.shutdown()).rejects.toThrow("busy");
  expect(app.inventory()).toHaveLength(1);
  app.disconnect();
  manager.shutdown.mockRejectedValueOnce(new Error("busy"));
  await vi.advanceTimersByTimeAsync(day);
  expect(idle).not.toHaveBeenCalled();
  expect(() => host.connect(client)).toThrow("unavailable");
  await vi.advanceTimersByTimeAsync(5000);
  expect(idle).toHaveBeenCalledOnce();
});

test("loss during a failed explicit shutdown cannot strand a process", async () => {
  const app = host.connect(client);
  manager.shutdown.mockRejectedValueOnce(new Error("busy"));
  const closing = app.shutdown();
  app.disconnect();
  await expect(closing).rejects.toThrow("busy");
  expect(manager.shutdown).toHaveBeenCalledTimes(2);
  expect(idle).toHaveBeenCalledOnce();
});

test("an overdue connect starts expiry even before relative timers resume", async () => {
  const app = host.connect(client);
  app.create("child", spec);
  app.disconnect();
  vi.setSystemTime(Date.now() + day);
  expect(() => host.connect(client)).toThrow("unavailable");
  expect(manager.shutdown).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(0);
  expect(idle).toHaveBeenCalledOnce();
});

test("the bounded wakeup observes suspend without an app attempting to reconnect", async () => {
  const app = host.connect(client);
  app.create("child", spec);
  app.disconnect();
  vi.setSystemTime(Date.now() + day);
  await vi.advanceTimersByTimeAsync(60000);
  expect(manager.shutdown).toHaveBeenCalledOnce();
  expect(idle).toHaveBeenCalledOnce();
});

test("wall-clock jumps retire exit records before inventory and ID reuse", () => {
  const app = host.connect(client);
  app.create("old", spec);
  app.disconnect();
  manager.exit("old", 9);
  const back = host.connect(client);
  expect(back.inventory()).toHaveLength(1);
  vi.setSystemTime(Date.now() + day);
  expect(back.inventory()).toEqual([]);
  back.create("old", spec);
  back.disconnect();
  manager.exit("old", 2);
  vi.setSystemTime(Date.now() + day - 1);
  const next = host.connect(client);
  vi.setSystemTime(Date.now() + 1);
  expect(next.create("old", spec).id).toBe("old");
});

test("disconnect during shutdown revokes pending replay and live views across retry", async () => {
  const app = host.connect(client);
  const live = app.create("live", spec);
  const pending = app.create("pending", spec);
  const callbacks = new Map<string, (token: string, data: string) => void>();
  manager.attach.mockImplementation((id: string, send: (token: string, data: string) => void) => {
    callbacks.set(id, send);
    if (id === "live") send("token", "initial");
  });
  await app.attach(live);
  await app.attach(pending);
  manager.shutdown.mockRejectedValueOnce(new Error("busy"));
  const closing = app.shutdown();
  app.disconnect();
  expect(manager.detach).toHaveBeenCalledWith("pending");
  expect(manager.detach).toHaveBeenCalledWith("live");
  expect(vi.getTimerCount()).toBe(0);
  callbacks.get("pending")?.("token", "late snapshot");
  callbacks.get("live")?.("token", "late output");
  await expect(closing).rejects.toThrow("busy");
  callbacks.get("live")?.("token", "after retry");
  expect(client.output).toHaveBeenCalledOnce();
  expect(client.dropped).not.toHaveBeenCalled();
  expect(idle).toHaveBeenCalledOnce();
});

test("inventory probes neither replace the app nor renew an expired absence", async () => {
  const app = host.connect(client);
  const launch = app.create("child", spec);
  expect(host.inventory()).toEqual([launch]);
  expect(app.inventory()).toEqual([launch]);
  app.disconnect();
  vi.setSystemTime(Date.now() + day - 1);
  expect(host.inventory()).toEqual([launch]);
  vi.setSystemTime(Date.now() + 1);
  expect(() => host.inventory()).toThrow("unavailable");
  await vi.advanceTimersByTimeAsync(60000);
  expect(idle).toHaveBeenCalledOnce();
});

test("desktop shutdown rejects takeover until the reply is flushed and the lease closes", async () => {
  const app = host.connect(client);
  app.create("shell", spec);
  await app.shutdown(true);
  expect(() => host.connect(client)).toThrow("unavailable");
  expect(idle).not.toHaveBeenCalled();
  app.disconnect();
  expect(idle).toHaveBeenCalledOnce();
});
