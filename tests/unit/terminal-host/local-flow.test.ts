import { expect, test, vi } from "vitest";
import { LocalSessions, localInputRefusal } from "../../../src/terminal-host/local-sessions";
import { TerminalManager } from "../../../src/terminal-host/terminal-manager";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node-pty", () => ({ spawn }));

vi.mock("../../../src/terminal-host/local-process-group", () => ({
  localProcessGroup: () => ({ leaderExited: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) }),
}));

function mockPty(queue: unknown[]) {
  const data = vi.fn<(chunk: string) => void>();
  const exit = vi.fn<(event: { exitCode: number }) => void>();
  const pause = vi.fn();
  const resume = vi.fn();
  spawn.mockReturnValueOnce({
    pid: 123,
    _writeStream: { _writeQueue: queue },
    write(data: string) {
      queue.push({ buffer: Buffer.from(data), offset: 0 });
    },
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
  return { data, exit, pause, resume };
}

function fixture(queue: unknown[] = []) {
  const pty = mockPty(queue);
  const group = { leaderExited: vi.fn(), stop: vi.fn<() => Promise<void>>() };
  const exited = vi.fn();
  const manager = new TerminalManager(exited, {}, () => group, localInputRefusal);
  const id = manager.create({ command: "fixture", args: [], cwd: "/", cols: 80, rows: 24 });
  return { manager, id, ...pty, group, exited };
}

test("a dropped local view resumes parsing and replays a later PTY chunk without an ACK", async () => {
  const { data, exit, pause, resume } = mockPty([]);
  const host = new LocalSessions(vi.fn());
  const dropped = vi.fn();
  let screen = "";
  const app = host.connect({
    exit: vi.fn(),
    dropped,
    output(_launch, _token, chunk) {
      screen += chunk;
      return true;
    },
  });
  const launch = app.create("burst", {
    command: "fixture",
    args: [],
    cwd: "/",
    cols: 80,
    rows: 24,
  });
  try {
    await app.attach(launch);
    // Fill the live allowance, then cross it with more data still queued for parsing.
    data("x".repeat(262144));
    await app.screen(launch);
    expect(dropped).not.toHaveBeenCalled();
    data("!");
    data("\0".repeat(262144));
    expect(pause).toHaveBeenCalledOnce();
    await app.screen(launch);
    expect(dropped).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();

    // A replay barrier covers only data already read from the PTY.
    screen = "";
    await app.attach(launch);
    expect(screen).toContain("!");
    expect(screen).not.toContain("MARKER_AFTER_BURST");
    data("\r\nMARKER_AFTER_BURST\r\n");
    await app.screen(launch);
    expect(screen).toContain("MARKER_AFTER_BURST");
    screen = "";
    await app.attach(launch);
    expect(screen).toContain("MARKER_AFTER_BURST");
  } finally {
    exit({ exitCode: 0 });
    await app.shutdown();
  }
});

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

test("a slow reader frees paste capacity before the first buffer drains", async () => {
  const queue: { buffer: Buffer; offset: number }[] = [];
  const { manager, id, exit } = fixture(queue);
  const paste = "a".repeat(18_000) + "b".repeat(2_000);
  manager.write(id, paste.slice(0, 16384));
  // Model node-pty completing short writes as the reader makes room.
  const head = queue[0];
  if (!head) throw new Error("Missing first write");
  const read = (bytes: number) => {
    const chunk = head.buffer.subarray(head.offset, head.offset + bytes);
    head.offset += chunk.length;
    return chunk;
  };
  const first = read(1616);
  manager.write(id, paste.slice(16384, 18_000));
  const second = read(2000);
  manager.write(id, paste.slice(18_000));
  expect(
    Buffer.concat([
      first,
      second,
      ...queue.map(({ buffer, offset }) => buffer.subarray(offset)),
    ]).toString(),
  ).toBe(paste);
  exit({ exitCode: 0 });
  await manager.shutdown();
});

test("pending PTY writes share a per-launch bound with parser replies until drained", async () => {
  const queue: unknown[] = [{ buffer: Buffer.alloc(16380), offset: 0 }];
  const { manager, id, data, exit } = fixture(queue);
  manager.write(id, "😀");
  expect(() => {
    manager.write(id, "x");
  }).toThrow("unavailable");
  data("\x1b[5n\x1b]10;?\x07");
  await manager.screen(id);
  expect(queue).toHaveLength(2);
  queue.shift();
  manager.write(id, "ok");
  data("\x1b[5n");
  await manager.screen(id);
  expect(queue).toHaveLength(3);
  exit({ exitCode: 0 });
  await manager.shutdown();
});

test("unknown queue layouts and excessive task counts refuse input", () => {
  expect(localInputRefusal({}, "x")).toBeInstanceOf(Error);
  for (const queue of [
    null,
    [{}],
    ...[undefined, -1, 0.5, NaN, 2, 3].map((offset) => [{ buffer: Buffer.alloc(2), offset }]),
    [
      { buffer: Buffer.alloc(2), offset: 0 },
      { buffer: Buffer.alloc(2), offset: 1 },
    ],
    Array.from({ length: 1025 }),
    Array.from({ length: 1024 }, () => ({ buffer: Buffer.from("x"), offset: 0 })),
  ]) {
    expect(localInputRefusal({ _writeStream: { _writeQueue: queue } }, "x")).toBeInstanceOf(Error);
  }
});
