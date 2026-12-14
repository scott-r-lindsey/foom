import "./local-acl-fixture";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TerminalTelemetry } from "../../../../src/shared/desktop";
import type { HostResponse } from "../../../../src/shared/terminal-host";
import { LocalSessions } from "../../../../src/terminal-host/local-sessions";
import { localInventoryServer } from "../../../../src/terminal-host/local-inventory";
import { localEnrollment } from "../../../../src/main/terminals/local-enrollment";
import { LocalShells, localShellLease } from "../../../../src/main/terminals/local-shells";
import { manageLocalSessions } from "../../../../src/main/terminals/local-inventory-client";

const mocks = vi.hoisted(() => ({
  source: vi.fn(),
  artifact: vi.fn(),
  host: vi.fn(),
  probe: vi.fn(),
  manager: {
    create: vi.fn(),
    resize: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
    detach: vi.fn(),
    shutdown: vi.fn(),
    stop: vi.fn(),
    setTheme: vi.fn(),
    setCursor: vi.fn(),
    tail: vi.fn(),
    screen: vi.fn(),
    acknowledge: vi.fn(),
    attach: vi.fn<(id: string, send: (token: string, data: string) => void) => void>(),
    exit: vi.fn<(id: string, code: number) => void>(),
  },
}));
let telemetry: TerminalTelemetry;
vi.mock("../../../../src/main/terminals/remote-bootstrap", () => ({
  remoteHostSource: mocks.source,
  hostArtifact: mocks.artifact,
}));
vi.mock("../../../../src/main/terminals/local-host", () => ({
  localHost: mocks.host,
  probeLocalHost: mocks.probe,
}));
vi.mock("../../../../src/terminal-host/terminal-manager", () => ({
  TerminalManager: function (exit: (id: string, code: number) => void, events: TerminalTelemetry) {
    telemetry = events;
    mocks.manager.exit.mockImplementation(exit);
    return mocks.manager;
  },
}));
const available = vi.fn();
const vault = new Map<string, string>();
const cipher = {
  supported: () => true,
  available: () => true,
  encrypt: (text: string) => {
    const bytes = randomBytes(32);
    vault.set(bytes.toString("hex"), text);
    return bytes;
  },
  decrypt: (bytes: Buffer) => vault.get(bytes.toString("hex")) ?? "",
};
const options = (profile: string) => ({
  profile,
  cipher,
  available,
  version: "1",
  enabled: () => true,
});
test("Windows and oversized profiles cannot enable persistent launches", async () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await new LocalShells(options("/profile"), vi.fn()).initialize();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
  await new LocalShells(options("/" + "a".repeat(100)), vi.fn()).initialize();
  expect(available.mock.calls).toEqual([[false], [false]]);
  expect(mocks.host).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === "win32")("desktop shell lease", () => {
  let root: string;
  let daemon: LocalSessions;
  let server: ReturnType<typeof localInventoryServer>;
  let client: LocalShells;
  const received = vi.fn<(message: HostResponse) => void>();
  const id = "test";
  const base = { request: 1, id };
  const create = {
    ...base,
    type: "create" as const,
    spec: {
      command: "/bin/sh",
      cwd: "/tmp",
      args: ["-l"],
      shellIntegration: true,
      cols: 80,
      rows: 24,
    },
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    root = await realpath(
      await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "ls")),
    );
    daemon = new LocalSessions(vi.fn());
    const enrollment = await localEnrollment(root, cipher);
    mocks.probe.mockResolvedValue(daemon.epoch);
    server = localInventoryServer(
      daemon,
      enrollment.profileId,
      enrollment.secret,
      "a".repeat(64),
      undefined,
      vi.fn(),
    );
    server.listen(enrollment.socket);
    await once(server, "listening");
    mocks.source.mockResolvedValue("a".repeat(40));
    mocks.artifact.mockResolvedValue({ version: "1", upload: Buffer.alloc(1) });
    mocks.host.mockImplementation(async (_key: unknown, load: () => Promise<unknown>) => {
      await load();
      return { epoch: daemon.epoch };
    });
    client = new LocalShells(options(root), received);
  });
  afterEach(async () => {
    client.disconnect();
    daemon.terminate();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await rm(root, { recursive: true, force: true });
  });
  test("verified shell creation, ordered views, telemetry, screen, control and drain", async () => {
    expect(await client.initialize()).toEqual(new Map());
    expect(available).toHaveBeenCalledWith(true);
    expect(client.enabled()).toBe(true);
    await expect(
      client.request({ ...create, spec: { ...create.spec, args: ["-c", "bad"] } }),
    ).rejects.toThrow();
    await client.request(create);
    expect(mocks.manager.create).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/tmp", replaceEnvironment: true }),
      id,
      undefined,
      undefined,
    );
    await client.request({ ...base, type: "resize", cols: 100, rows: 34 });
    await client.request({ ...base, type: "write", data: "test" });
    expect(mocks.manager.write).toHaveBeenCalledWith(id, "test");
    const token = randomUUID();
    mocks.manager.attach.mockImplementation((_id, send) => {
      send(token, "replay");
    });
    await client.request({ ...base, type: "attach", view: "first" });
    telemetry.onActivity?.([{ id, rate: 2 }]);
    telemetry.onForeground?.(id, "sh");
    telemetry.onShellState?.(id, { phase: "running" });
    telemetry.onQuiet?.(id);
    telemetry.onOutput?.(id);
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledWith({
        type: "data",
        id,
        view: "first",
        token,
        data: "replay",
      });
    });
    expect(received).toHaveBeenCalledWith({ type: "foreground", id, name: "sh" });
    await client.request({ ...base, type: "acknowledge", token: "stale", count: 6 });
    await client.request({ ...base, type: "acknowledge", token, count: 6 });
    await client.request({ ...base, type: "detach" });
    await client.request({ ...base, type: "theme", dark: true });
    await client.request({
      ...base,
      type: "cursor",
      cursor: { cursorStyle: "bar", cursorBlink: true },
    });
    mocks.manager.tail.mockResolvedValue(["line"]);
    mocks.manager.screen.mockResolvedValue({ lines: ["one"], cols: 80, rows: 24, title: "shell" });
    expect(await client.request({ ...base, type: "screen" })).toMatchObject({ title: "shell" });
    expect(await client.request({ ...base, type: "tail", lines: 1 })).toEqual({
      lines: ["line"],
      type: "result",
      ...base,
    });
    await expect(client.request({ ...base, type: "ping" })).rejects.toThrow("Unsupported");
    mocks.manager.stop.mockImplementation(() => {
      mocks.manager.exit(id, 0);
      return true;
    });
    await client.request({ ...base, type: "stop" });
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledWith({ type: "exit", id, code: 0 });
    });
    await client.request({ ...base, type: "kill" });
    await expect(client.request({ ...base, type: "stop" })).rejects.toThrow("Unknown");
    await client.shutdown();
    expect(mocks.manager.shutdown).toHaveBeenCalled();
  });
  test("splits Unicode pastes across the shared input window without losing order", async () => {
    await client.initialize();
    await client.request(create);
    const first = "a".repeat(10240);
    const large = "b".repeat(6143) + "💫" + "c".repeat(10238) + "💫";
    const write = (data: string) => client.request({ ...base, type: "write", data });
    await Promise.all([write(first), write(large), write("done")]);
    const chunks = mocks.manager.write.mock.calls.map(([, text]) => String(text));
    expect(chunks.join("")).toBe(first + large + "done");
    expect(chunks[1]).toBe("b".repeat(6143));
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(16384);
      expect(chunk).not.toMatch(/[\ud800-\udfff]/u);
    }
  });

  test("a poll validates all targets before spending exact view credit", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    try {
      const launch = await lease.shell({ ...create, spec: { ...create.spec, env: {} } });
      const token = randomUUID();
      mocks.manager.attach.mockImplementation((_id, send) => {
        send(token, "first");
        send(token, "second");
      });
      await lease.attach(launch);
      const target = { launch, token, credit: 0 };
      await expect(lease.poll([target, target])).rejects.toThrow();
      expect((await lease.poll([target])).chunks).toEqual(["first"]);
      expect((await lease.poll([{ ...target, credit: 4 }])).chunks).toEqual([null]);
      expect((await lease.poll([{ ...target, credit: 5 }])).chunks).toEqual(["second"]);
      expect((await lease.poll([{ ...target, credit: 6 }])).chunks).toEqual([""]);
    } finally {
      lease.disconnect();
    }
  });

  test("a failed batch renews only the same epoch and replays attached views", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    const poll = vi.spyOn(lease, "poll");
    client = new LocalShells(options(root), received, () => Promise.resolve(lease));
    mocks.manager.attach.mockImplementation((_id, send) => {
      send(randomUUID(), "snapshot");
    });
    for (const key of [id, "two"]) {
      await client.request({ ...create, id: key });
      await client.request({ ...base, id: key, type: "attach", view: key });
    }
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledTimes(2);
    });
    expect(poll.mock.calls[0]?.[0]).toHaveLength(2);
    poll.mockRejectedValueOnce(new Error("lost reply"));
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledTimes(4);
    });
    expect(lease.closed()).toBe(true);
    expect(mocks.manager.create).toHaveBeenCalledTimes(2);
    await client.request({ ...base, type: "write", data: "after" });
    expect(mocks.manager.write).toHaveBeenCalledWith(id, "after");
    expect(available).not.toHaveBeenCalledWith(false);
  });

  test("lease recovery acknowledges missed exits without acting on a replacement generation", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    client = new LocalShells(options(root), received, () => Promise.resolve(lease));
    await client.request(create);
    await client.request({ ...create, id: "replaced" });
    const next = daemon.connect({ output: () => true, exit: vi.fn(), dropped: vi.fn() });
    const old = next.inventory().find((row) => row.id === "replaced");
    if (!old) throw new Error("Missing shell");
    mocks.manager.exit(id, 7);
    mocks.manager.exit("replaced", 0);
    next.close(old);
    const replacement = next.create("replaced", create.spec);
    next.disconnect();
    lease.disconnect();
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledWith({ type: "exit", id, code: 7 });
      expect(received).toHaveBeenCalledWith({ type: "exit", id: "replaced", code: -1 });
    });
    await client.request({ ...base, type: "kill" });
    await client.request({ ...base, id: "replaced", type: "kill" });
    expect(daemon.inventory()).toEqual([replacement]);
    expect(mocks.manager.stop).not.toHaveBeenCalled();
  });

  test("only a new launch stages a host and an unavailable build fails closed", async () => {
    mocks.probe.mockResolvedValueOnce(undefined);
    expect(await client.initialize()).toEqual(new Map());
    expect(mocks.host).not.toHaveBeenCalled();
    mocks.source.mockResolvedValueOnce(undefined);
    await expect(client.request(create)).rejects.toThrow("Local host unavailable");
    expect(available).toHaveBeenLastCalledWith(false);
    expect(mocks.manager.create).not.toHaveBeenCalled();
    client = new LocalShells(options(root), received);
    mocks.probe.mockResolvedValueOnce(undefined);
    await client.initialize();
    await client.request(create);
    expect(mocks.manager.create).toHaveBeenCalledOnce();
    await client.shutdown();
  });

  test("transient authentication failures back off and queued input reaches the original launch once", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    const checks: number[] = [];
    const availableNow = () => {
      checks.push(performance.now());
      return checks.length === 3;
    };
    client = new LocalShells(
      { ...options(root), cipher: { ...cipher, available: availableNow } },
      received,
      () => Promise.resolve(lease),
    );
    await client.request(create);
    lease.disconnect();
    await client.request({ ...base, type: "write", data: "once" });
    expect(checks).toHaveLength(3);
    expect(Number(checks[1]) - Number(checks[0])).toBeGreaterThanOrEqual(95);
    expect(Number(checks[2]) - Number(checks[1])).toBeGreaterThanOrEqual(295);
    expect(mocks.manager.write).toHaveBeenCalledExactlyOnceWith(id, "once");
    expect(mocks.manager.create).toHaveBeenCalledOnce();
    expect(received).not.toHaveBeenCalled();
    expect(available).not.toHaveBeenCalledWith(false);
    expect(mocks.host).not.toHaveBeenCalled();
  });

  test("disposal during backoff cancels recovery without a spurious exit", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    const attempt = Promise.withResolvers<undefined>();
    const locked = vi.fn(() => {
      attempt.resolve(undefined);
      return false;
    });
    client = new LocalShells(
      { ...options(root), cipher: { ...cipher, available: locked } },
      received,
      () => Promise.resolve(lease),
    );
    await client.request(create);
    lease.disconnect();
    const pending = client.request({ ...base, type: "write", data: "cancelled" });
    await attempt.promise;
    client.disconnect();
    await expect(pending).rejects.toThrow("disconnected");
    expect(locked).toHaveBeenCalledOnce();
    expect(mocks.manager.write).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
  });
  test("failed reauthentication reports an exit and never replaces the host", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    const locked = vi.fn(() => false);
    client = new LocalShells(
      { ...options(root), cipher: { ...cipher, available: locked } },
      received,
      () => Promise.resolve(lease),
    );
    await client.request(create);
    lease.disconnect();
    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledWith({ type: "exit", id, code: -1 });
    });
    expect(available).toHaveBeenCalledWith(false);
    expect(locked).toHaveBeenCalledTimes(3);
    await expect(client.request({ ...base, type: "write", data: "lost" })).rejects.toThrow();
    expect(mocks.host).not.toHaveBeenCalled();
  });

  test("a stale endpoint with no keychain or catalog leaves normal restore enabled", async () => {
    mocks.probe.mockResolvedValueOnce(undefined);
    client = new LocalShells(
      { ...options(root), cipher: { ...cipher, available: () => false } },
      received,
    );
    expect(await client.initialize()).toEqual(new Map());
    expect(available).toHaveBeenCalledWith(false);
    mocks.probe.mockResolvedValueOnce(undefined);
    await client.shutdown();
    expect(mocks.host).not.toHaveBeenCalled();
  });

  test("Quit retries unresolved discovery, reports locked storage and drains after unlock", async () => {
    let unlocked = false;
    client = new LocalShells(
      { ...options(root), cipher: { ...cipher, available: () => unlocked } },
      received,
    );
    expect(await client.initialize()).toBeNull();
    await expect(client.shutdown()).rejects.toThrow("Could not stop hosted shells");
    unlocked = true;
    mocks.probe.mockResolvedValueOnce(randomUUID());
    await expect(client.shutdown()).rejects.toThrow("Could not stop hosted shells");
    expect(mocks.manager.shutdown).not.toHaveBeenCalled();
    await client.shutdown();
    expect(mocks.manager.shutdown).toHaveBeenCalledOnce();
    expect(mocks.host).not.toHaveBeenCalled();
  });

  test("Quit reconnects to the original host after a transport loss", async () => {
    await client.initialize();
    await client.request(create);
    client.disconnect();
    await client.shutdown();
    expect(mocks.host).not.toHaveBeenCalled();
    expect(mocks.manager.shutdown).toHaveBeenCalledTimes(1);
  });
  test("reconnects live launches when off and acknowledges detached exits", async () => {
    const enrollment = await localEnrollment(root, cipher);
    const lease = await manageLocalSessions(enrollment, daemon.epoch, new Set(), true);
    await lease.shell({ ...create, spec: { ...create.spec, env: {} } });
    await lease.shell({ ...create, id: "gone", spec: { ...create.spec, env: {} } });
    mocks.manager.exit("gone", 1);
    lease.disconnect();
    client = new LocalShells({ ...options(root), enabled: () => false }, received);
    expect(await client.initialize()).toEqual(
      new Map<string, string | number>([
        [id, "/tmp"],
        ["gone", 1],
      ]),
    );
    expect(mocks.manager.create).toHaveBeenCalledTimes(2);
    await client.shutdown();
  });
  test("refuses missing keychain, missing catalog and version mismatch without spawning", async () => {
    mocks.source.mockResolvedValueOnce(undefined);
    await expect(localShellLease(options(root))).rejects.toThrow("catalog");
    mocks.artifact.mockResolvedValueOnce({ version: "other" });
    await expect(localShellLease(options(root))).rejects.toThrow("version");
    const fresh = await mkdtemp(join(root, "p"));
    await new LocalShells(
      { ...options(fresh), cipher: { ...cipher, available: () => false } },
      received,
    ).initialize();
    expect(available).toHaveBeenLastCalledWith(false);
    mocks.source.mockResolvedValueOnce(undefined);
    await new LocalShells(options(fresh), received).initialize();
    expect(available).toHaveBeenLastCalledWith(false);
    expect(mocks.host).toHaveBeenCalledTimes(2);
  });
});
