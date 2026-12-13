import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  manageLocalSessions,
  readLocalInventory,
} from "../../../src/main/terminals/local-inventory-client";
import { LocalSessions } from "../../../src/terminal-host/local-sessions";
import { localInventoryServer } from "../../../src/terminal-host/local-inventory";

const manager = vi.hoisted(() => ({
  create: vi.fn(),
  resize: vi.fn(),
  stop: vi.fn(),
  kill: vi.fn(),
  detach: vi.fn(),
  shutdown: vi.fn(),
  exit: vi.fn<(id: string, code: number) => void>(),
}));
vi.mock("../../../src/terminal-host/terminal-manager", () => ({
  TerminalManager: function (exit: (id: string, code: number) => void) {
    manager.exit.mockImplementation(exit);
    return manager;
  },
}));

describe.skipIf(process.platform === "win32")("detached management", () => {
  const profileId = randomBytes(16).toString("hex");
  const secret = randomBytes(32);
  const build = "b".repeat(64);
  let ready: boolean;
  let root: string;
  let socket: string;
  let host: LocalSessions;
  let server: ReturnType<typeof localInventoryServer>;
  const peers = new Set<TLSSocket>();
  const enrollment = () => ({ socket, profileId, secret });
  const open = () => manageLocalSessions(enrollment(), host.epoch, new Set());
  const probe = () => readLocalInventory(enrollment(), host.epoch, { blocked: new Set() });
  beforeEach(async () => {
    vi.clearAllMocks();
    host = new LocalSessions(vi.fn());
    root = await mkdtemp(join(tmpdir(), "m"));
    socket = join(root, "s");
    ready = true;
    server = localInventoryServer(host, profileId, secret, build, () => ready);
    server.on("secureConnection", (peer: TLSSocket) => peers.add(peer));
    server.listen(socket);
    await once(server, "listening");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const peer of peers) peer.destroy();
    peers.clear();
    host.terminate();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await rm(root, { recursive: true, force: true });
  });

  test("refuses pre-publication connections and oversized results", async () => {
    ready = false;
    await expect(open()).rejects.toThrow("unavailable");
    expect(peers.size).toBe(0);
    ready = true;
    const app = await open();
    const launch = await app.create("live", 80, 24);
    vi.spyOn(host, "inventory").mockReturnValueOnce([
      { ...launch, id: "x".repeat(65536), code: undefined },
    ]);
    await expect(app.list()).rejects.toThrow("unavailable");
    expect((await probe()).sessions).toEqual([launch]);
  });

  test("main discards unsolicited data instead of applying it to a future request", async () => {
    const app = await open();
    const peer = Array.from(peers)[0];
    if (!peer) throw new Error("Missing peer");
    const closed = once(peer, "close");
    peer.write("[1,[]]\n");
    await closed;
    await expect(app.list()).rejects.toThrow("unavailable");
  });

  test("only a current authenticated lease can act on the matching launch", async () => {
    const app = await open();
    const launch = await app.create("one", 80, 24);
    expect(manager.create).toHaveBeenCalledWith(
      {
        command: "/bin/sh",
        args: ["-i"],
        replaceEnvironment: true,
        env: { PATH: "", HOME: "/" },
        cwd: "/",
        cols: 80,
        rows: 24,
      },
      "one",
    );
    expect((await probe()).sessions).toEqual([launch]);
    for (const wrong of [{ secret: randomBytes(32) }, { profileId: "0".repeat(32) }]) {
      await expect(
        manageLocalSessions({ ...enrollment(), ...wrong }, host.epoch, new Set()),
      ).rejects.toThrow("unavailable");
    }
    await expect(manageLocalSessions(enrollment(), randomUUID(), new Set())).rejects.toThrow(
      "unavailable",
    );
    await expect(manageLocalSessions(enrollment(), host.epoch, new Set([build]))).rejects.toThrow(
      "update",
    );
    await app.resize(launch, 500, 300);
    expect(manager.resize).toHaveBeenCalledWith("one", 500, 300);
    const next = await open();
    await expect(app.stop(launch)).rejects.toThrow("unavailable");
    app.disconnect();
    expect(await next.list()).toEqual([launch]);
    for (const patch of [{ id: "two" }, { epoch: randomUUID() }, { generation: randomUUID() }]) {
      await expect(next.stop({ ...launch, ...patch })).rejects.toThrow("unavailable");
    }
    expect(manager.stop).not.toHaveBeenCalled();
    await expect(next.close(launch)).rejects.toThrow("unavailable");
    manager.stop
      .mockImplementationOnce(() => {
        manager.exit("one", 7);
        return true;
      })
      .mockReturnValueOnce(false);
    expect(await next.stop(launch)).toBe(true);
    expect(await next.list()).toEqual([{ ...launch, code: 7 }]);
    expect(await next.stop(launch)).toBe(false);
    await next.close(launch);
    expect(manager.kill).toHaveBeenCalledWith("one");
    const fresh = await next.create("one", 2, 2);
    expect(fresh.generation).not.toBe(launch.generation);
    await expect(next.resize(launch, 80, 24)).rejects.toThrow("unavailable");
    next.disconnect();
    const back = await open();
    expect(await back.list()).toEqual([fresh]);
    back.disconnect();
  });

  test("bounds launch fields and concurrent requests and hides native failures", async () => {
    const app = await open();
    for (const id of ["", "bad id", "x".repeat(2000)]) {
      await expect(app.create(id, 80, 24)).rejects.toThrow("unavailable");
    }
    for (const [cols, rows] of [
      [1, 24],
      [501, 24],
      [80, 1],
      [80, 301],
      [80.1, 24],
    ] as const) {
      await expect(app.create("one", cols, rows)).rejects.toThrow("unavailable");
    }
    expect(manager.create).not.toHaveBeenCalled();
    manager.create.mockImplementationOnce(() => {
      throw new Error("private");
    });
    await expect(app.create("one", 80, 24)).rejects.toThrow("Local management unavailable");
    const first = app.list();
    await expect(app.list()).rejects.toThrow("unavailable");
    expect(await first).toEqual([]);
    app.disconnect();
  });

  async function raw() {
    const psk = Buffer.from(
      hkdfSync("sha256", secret, profileId, "foom-local-v2/" + host.epoch, 32),
    );
    const peer = connect({
      path: socket,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      rejectUnauthorized: false,
      ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
      pskCallback: () => ({ identity: "foom-local-v2", psk }),
    });
    await once(peer, "data");
    peer.write(Buffer.from([2]));
    expect((await once(peer, "data"))[0]).toEqual(Buffer.from([2]));
    return peer;
  }

  test.each(['[2,"list"]\n', '[1, "list"]\n', "x".repeat(1025), "[1]\n[2]\n"])(
    "rejects invalid framing or order %#",
    async (frame) => {
      const peer = await raw();
      peer.write(frame);
      await once(peer, "close");
      expect(manager.create).not.toHaveBeenCalled();
    },
  );

  test("split frames work and cannot add executable or signal arguments", async () => {
    const peer = await raw();
    peer.write('[1,"cre');
    peer.write('ate","x",null,80,24,"/bin/other"]\n');
    expect((await once(peer, "data"))[0]).toEqual(Buffer.from("[1,null]\n"));
    peer.write(JSON.stringify([2, "stop", "x", randomUUID(), "SIGKILL"]) + "\n");
    expect((await once(peer, "data"))[0]).toEqual(Buffer.from("[2,null]\n"));
    expect(manager.create).not.toHaveBeenCalled();
    expect(manager.stop).not.toHaveBeenCalled();
    peer.destroy();
  });

  test("a pending native stop cannot be queued again through a replacement", async () => {
    const app = await open();
    const launch = await app.create("live", 80, 24);
    const stop = Promise.withResolvers<boolean>();
    manager.stop.mockReturnValueOnce(stop.promise);
    const pending = expect(app.stop(launch)).rejects.toThrow("unavailable");
    await vi.waitFor(() => {
      expect(manager.stop).toHaveBeenCalledOnce();
    });
    const replacement = await open();
    await pending;
    await expect(replacement.stop(launch)).rejects.toThrow("unavailable");
    expect(manager.stop).toHaveBeenCalledOnce();
    stop.resolve(true);
  });

  test("a partial frame expires without dispatch and shutdown refuses a new lease", async () => {
    const peer = await raw();
    const accepted = Array.from(peers)[0];
    if (!accepted) throw new Error("Missing peer");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seen = once(accepted, "data");
    peer.write('[1,"create"');
    await seen;
    const closed = once(peer, "close");
    vi.advanceTimersByTime(10000);
    await closed;
    vi.useRealTimers();
    host.terminate();
    await expect(open()).rejects.toThrow("unavailable");
    expect(manager.create).not.toHaveBeenCalled();
  });

  test("reconnects share the host budget and cannot extend its window", async () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(1000000);
    const app = await open();
    await app.create("live", 80, 24);
    for (let i = 0; i < 62; i++) await app.list();
    await expect(open()).rejects.toThrow("unavailable");
    await expect(app.list()).rejects.toThrow("unavailable");
    time.mockReturnValue(1001000);
    const next = await open();
    expect(await next.list()).toHaveLength(1);
    next.disconnect();
  });
});
