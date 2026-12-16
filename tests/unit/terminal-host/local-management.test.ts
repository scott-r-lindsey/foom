import type { LocalReader } from "../../../src/shared/terminal-host-local-policy";
import { localReadFrames } from "../../../src/shared/terminal-host-local";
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
import { LocalInputFull, LocalSessions } from "../../../src/terminal-host/local-sessions";
import { localInventoryServer } from "../../../src/terminal-host/local-inventory";

const manager = vi.hoisted(() => ({
  create: vi.fn(),
  resize: vi.fn(),
  write: vi.fn(),
  acknowledge: vi.fn(),
  attach:
    vi.fn<(id: string, send: (token: string, data: string) => void) => void | Promise<void>>(),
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

  test("streams replay before live output and accepts only the outstanding view ACK", async () => {
    const app = await open();
    const launch = await app.create("live", 80, 24);
    const snapshot = "\x1bc" + "\x00".repeat(8192);
    manager.attach.mockImplementation((_id, send) => {
      const token = randomUUID();
      send(token, snapshot);
      send(token, "");
      send(token, "live");
    });
    const token = await app.attach(launch);
    const first = await app.read(launch, token);
    expect(first).toBe(snapshot.slice(0, 8192));
    for (const count of [0, 8191, 8193, 1.1]) {
      await expect(app.acknowledge(launch, token, count)).rejects.toThrow("unavailable");
    }
    await expect(app.read(launch, token)).rejects.toThrow("unavailable");
    await app.acknowledge(launch, token, first.length);
    await expect(app.acknowledge(launch, token, first.length)).rejects.toThrow("unavailable");
    expect(first + (await app.read(launch, token))).toBe(snapshot);
    await app.acknowledge(launch, token, 2);
    expect(await app.read(launch, token)).toBe("live");
    await app.acknowledge(launch, token, 4);
    expect(await app.read(launch, token)).toBe("");
    const next = await app.attach(launch);
    expect(await app.read(launch, next)).toBe(first);
    await expect(app.acknowledge(launch, token, 8192)).rejects.toThrow("unavailable");
    await expect(app.detach(launch, token)).rejects.toThrow("unavailable");
    await expect(app.read(launch, next)).rejects.toThrow("unavailable");
    await app.detach(launch, next);
    await expect(app.read(launch, next)).rejects.toThrow("unavailable");
    app.disconnect();
  });

  test("disconnect cancels a paced request before dispatch", async () => {
    vi.spyOn(performance, "now").mockReturnValue(1_000_000);
    const app = await open();
    const launch = await app.create("live", 80, 24);
    const input = app.input(launch, "late");
    app.disconnect();
    await expect(input).rejects.toThrow("unavailable");
    expect(manager.write).not.toHaveBeenCalled();
  });

  test("a sustained read and ACK loop drains more than one admission window", async () => {
    const app = await open();
    const launch = await app.create("live", 80, 24);
    const snapshot = "x".repeat(8192 * 40);
    manager.attach.mockImplementationOnce((_id, send) => {
      const token = randomUUID();
      send(token, snapshot);
      send(token, "tail");
    });
    const token = await app.attach(launch);
    let data = "";
    for (let i = 0; i < 41; i++) {
      const chunk = await app.read(launch, token);
      data += chunk;
      await app.acknowledge(launch, token, chunk.length);
    }
    expect(data).toBe(snapshot + "tail");
    expect(await app.read(launch, token)).toBe("");
    expect(await app.list()).toEqual([launch]);
    app.disconnect();
  });

  test("overrun drops only the slow view and replacement leases require fresh replay", async () => {
    const app = await open();
    const launch = await app.create("live", 80, 24);
    manager.attach.mockImplementation((_id, send) => {
      send(randomUUID(), "reset");
    });
    const token = await app.attach(launch);
    const send = manager.attach.mock.calls[0]?.[1];
    if (!send) throw new Error("Missing stream");
    for (let i = 0; i < 1024; i++) send(token, "x");
    await expect(app.read(launch, token)).rejects.toThrow("unavailable");
    await app.input(launch, "ok");
    const fresh = await app.attach(launch);
    expect(await app.read(launch, fresh)).toBe("reset");
    const back = await open();
    const current = await back.attach(launch);
    expect(await back.read(launch, current)).toBe("reset");
    await expect(app.acknowledge(launch, current, 5)).rejects.toThrow("unavailable");
    await expect(back.acknowledge(launch, fresh, 5)).rejects.toThrow("unavailable");
    await expect(back.read(launch, current)).rejects.toThrow("unavailable");
    await back.acknowledge(launch, current, 5);
    await expect(back.attach({ ...launch, id: "other" })).rejects.toThrow("unavailable");
    for (let i = 0; i < 3; i++) await back.attach(await back.create("other" + String(i), 80, 24));
    await expect(back.attach(await back.create("fifth", 80, 24))).rejects.toThrow("unavailable");
    back.disconnect();
  });

  test("shares UTF-8 input credit across leases and replenishes it at the next window", async () => {
    const app = await open();
    const launch = await app.create("one", 80, 24);
    for (const data of ["", "é".repeat(257), "\ud800"]) {
      await expect(app.input(launch, data)).rejects.toThrow("unavailable");
    }
    await expect(app.input({ ...launch, generation: randomUUID() }, "x")).rejects.toThrow(
      "unavailable",
    );
    expect(manager.write).not.toHaveBeenCalled();
    const time = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
    for (let i = 0; i < 32; i++) await app.input(launch, "é".repeat(256));
    expect(manager.write).toHaveBeenCalledTimes(32);
    const back = await open();
    time.mockReturnValue(1_000_999);
    await expect(back.input(launch, "x")).rejects.toThrow("unavailable");
    expect(manager.write).toHaveBeenCalledTimes(32);
    time.mockReturnValue(1_001_000);
    await back.input(launch, "recovered");
    expect(manager.write).toHaveBeenLastCalledWith("one", "recovered");
    back.disconnect();
  });

  test("desktop logs only queue counts on paste refusal and keeps the lease", async () => {
    server.close();
    await once(server, "close");
    server = localInventoryServer(host, profileId, secret, build, () => ready, vi.fn());
    server.listen(socket);
    await once(server, "listening");
    const app = await manageLocalSessions(enrollment(), host.epoch, new Set(), true);
    const launch = await app.shell({
      type: "create",
      request: 1,
      id: "private",
      spec: {
        command: "/bin/sh",
        args: ["-l"],
        shellIntegration: true,
        cwd: "/",
        env: {},
        cols: 80,
        rows: 24,
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    manager.write.mockImplementationOnce(() => {
      throw new LocalInputFull(16380, 2);
    });
    await expect(app.paste(launch, "secret😀")).rejects.toThrow("unavailable");
    expect(warn.mock.calls).toEqual([
      ["Local PTY input refused", { refusedBytes: 10, pendingBytes: 16380, tasks: 2 }],
    ]);
    manager.write.mockImplementationOnce(() => {
      throw new Error("unrelated failure");
    });
    await expect(app.paste(launch, "private")).rejects.toThrow("unavailable");
    await expect(app.paste(launch, "ok")).resolves.toEqual({ units: 2, wait: 0 });
    manager.write.mockImplementationOnce(() => {
      throw new LocalInputFull(16385, 2);
    });
    await expect(app.paste(launch, "invalid counts")).rejects.toThrow("unavailable");
    expect(warn).toHaveBeenCalledOnce();
    app.disconnect();
  });

  test("refuses input after native exit", async () => {
    const app = await open();
    const launch = await app.create("one", 80, 24);
    manager.exit("one", 0);
    await expect(app.input(launch, "x")).rejects.toThrow("unavailable");
    expect(manager.write).not.toHaveBeenCalled();
    app.disconnect();
  });

  test("requires explicit read support before takeover and drops malformed calls", async () => {
    const app = await open();
    const reader = vi.fn<LocalReader>(() => ({ status: 200, body: {} }));
    const lease = () => manageLocalSessions(enrollment(), host.epoch, new Set(), false, reader);
    await expect(lease()).rejects.toThrow("update");
    expect(await app.list()).toEqual([]);
    await app.create("keep", 80, 24);
    vi.spyOn(host, "supportsReads", "get").mockReturnValue(true);
    for (const frame of [
      [-1, "one", randomUUID(), "control", null],
      [-1, "one", randomUUID(), "bad", {}],
      [-2, "one", randomUUID(), "control", {}],
    ]) {
      await lease();
      const peer = Array.from(peers).at(-1);
      if (!peer) throw new Error("Missing peer");
      peer.write(JSON.stringify(frame) + "\n");
      await once(peer, "close");
    }
    expect(reader).not.toHaveBeenCalled();
  });
  test("effect leases propagate cancellation and exact exit while keeping independent requests ordered", async () => {
    vi.spyOn(host, "supportsReads", "get").mockReturnValue(true);
    const connect = vi.spyOn(host, "connect");
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    const expire = vi.fn(() => Promise.resolve());
    const disconnect = vi.fn();
    const reconcile = vi.fn(() => Promise.resolve());
    const client = await manageLocalSessions(enrollment(), host.epoch, new Set(), false, {
      async invoke({ input }, signal) {
        if (input["slow"]) {
          started.resolve(signal);
          await release.promise;
          return { status: 503, body: { error: "unavailable" } };
        }
        second.resolve(true);
        return { status: 404, body: { error: "not_found" } };
      },
      expire,
      reconcile,
      disconnect,
    });
    const policy = connect.mock.calls.at(-1)?.[0].policy;
    if (!policy) throw new Error("Missing lease");
    expect(reconcile).toHaveBeenCalledWith(host.epoch, []);
    const launch = await client.create("parent", 80, 24);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const controller = new AbortController();
    const rejected = expect(
      policy({ launch, adapter: "control", input: { slow: true }, signal: controller.signal }),
    ).rejects.toThrow();
    const signal = await started.promise;
    const later = policy({
      launch,
      adapter: "mcp",
      input: {},
      signal: new AbortController().signal,
    });
    await second.promise;
    vi.advanceTimersByTime(10001);
    expect(client.closed()).toBe(false);
    expect(signal.aborted).toBe(false);
    vi.useRealTimers();
    const aborted = once(signal, "abort");
    controller.abort();
    await aborted;
    await rejected;
    expect(await later).toEqual({ status: 404, body: { error: "not_found" } });
    release.resolve(true);
    manager.exit("parent", 0);
    await client.list();
    expect(expire).toHaveBeenCalledWith(launch);
    const peer = Array.from(peers).at(-1);
    if (!peer) throw new Error("Missing peer");
    peer.write('[0,"bad"]\n');
    await once(peer, "close");
    expect(disconnect).toHaveBeenCalledOnce();
  });
  async function readLease() {
    vi.spyOn(host, "supportsReads", "get").mockReturnValue(true);
    const connect = vi.spyOn(host, "connect");
    const peer = await raw(3);
    const policy = connect.mock.calls.at(-1)?.[0].policy;
    if (!policy) throw new Error("Missing lease");
    const socket = Array.from(peers).at(-1);
    if (!socket) throw new Error("Missing host socket");
    const launch = { id: "one", generation: randomUUID(), epoch: host.epoch };
    return { policy, peer, socket, launch };
  }
  test("destroys a silent read lease at ten seconds and rejects the outstanding read", async () => {
    const { policy, peer, socket, launch } = await readLease();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closed = once(peer, "close");
    const rejected = expect(
      policy({ launch, adapter: "control", input: {}, signal: new AbortController().signal }),
    ).rejects.toThrow("Unavailable");
    await once(peer, "data");
    vi.advanceTimersByTime(9999);
    expect(socket.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(socket.destroyed).toBe(true);
    await Promise.all([closed, rejected]);
  });
  test("rejects oversized outgoing reads before writing or consuming a sequence", async () => {
    const { policy, peer, socket, launch } = await readLease();
    const write = vi.spyOn(socket, "write");
    const call = (input: Record<string, unknown>) =>
      policy({ launch, adapter: "control", input, signal: new AbortController().signal });
    await expect(call({ text: "x".repeat(264 * 1024 + 1) })).rejects.toThrow("Unavailable");
    expect(write).not.toHaveBeenCalled();
    const pending = call({});
    expect((await once(peer, "data"))[0]).toEqual(
      Buffer.from(JSON.stringify([-1, launch.id, launch.generation, "control", {}]) + "\n"),
    );
    peer.write("[-1,200,{}]\n");
    await expect(pending).resolves.toEqual({ status: 200, body: {} });
    peer.destroy();
  });
  test("discards cancelled reads and refuses malformed replies and overload without replay", async () => {
    const { policy, peer, launch } = await readLease();
    const controller = new AbortController();
    const call = () => policy({ launch, adapter: "control", input: {}, signal: controller.signal });
    const first = call();
    await once(peer, "data");
    controller.abort();
    peer.write("[-1,200,{}]\n");
    await expect(first).rejects.toThrow();
    await expect(call()).rejects.toThrow();
    const live = () =>
      policy({ launch, adapter: "mcp", input: {}, signal: new AbortController().signal });
    const pending = Promise.allSettled(Array.from({ length: 16 }, live));
    await expect(live()).rejects.toThrow();
    const closed = once(peer, "close");
    peer.write("[-2,301,{}]\n");
    await closed;
    expect((await pending).every((result) => result.status === "rejected")).toBe(true);
  });
  test("splits coalesced reads from management, bounds partial frames and rejects duplicate sequences", () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    const read = vi.fn();
    const management = vi.fn();
    let allowed = true;
    const parser = () =>
      localReadFrames(1024, management, read, abort, () => ({
        management: allowed,
        read: allowed,
      }));
    const frames = parser();
    frames.receive(Buffer.from("["));
    frames.receive(Buffer.from("-1,200,{}]\n[1,true]\n[-2,202,null]\n"));
    expect(read.mock.calls).toEqual([[[-1, 200, {}]], [[-2, 202, null]]]);
    expect(management).toHaveBeenCalledTimes(1);
    frames.receive(Buffer.from("[-2,202,null]\n"));
    parser().receive(Buffer.from("x".repeat(1025)));
    parser().receive(Buffer.from("[-"));
    expect(abort).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(10000);
    expect(abort).toHaveBeenCalledTimes(3);
    for (const rest of ["1,true]\n", "-1,200,{}]\n"]) {
      const partial = parser();
      allowed = false;
      partial.receive(Buffer.from("["));
      allowed = true;
      partial.receive(Buffer.from(rest));
    }
    expect(abort).toHaveBeenCalledTimes(5);
  });
  async function raw(selector = 2) {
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
    peer.write(Buffer.from([selector]));
    expect((await once(peer, "data"))[0]).toEqual(Buffer.from([selector]));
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

  test("takeover can attach immediately while a retired replay is pending", async () => {
    const app = await open();
    const launch = await app.create("live", 80, 24);
    const started = Promise.withResolvers<boolean>();
    const retired = Promise.withResolvers<boolean>();
    manager.attach
      .mockImplementationOnce(async (_id, send) => {
        started.resolve(true);
        await retired.promise;
        send(randomUUID(), "stale");
      })
      .mockImplementationOnce((_id, send) => {
        send(randomUUID(), "fresh");
      });
    const pending = expect(app.attach(launch)).rejects.toThrow("unavailable");
    await started.promise;
    const replacement = await open();
    const token = await replacement.attach(launch);
    await pending;
    retired.resolve(true);
    expect(await replacement.read(launch, token)).toBe("fresh");
    await replacement.acknowledge(launch, token, 5);
    expect(await replacement.read(launch, token)).toBe("");
    replacement.disconnect();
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
    expect(await replacement.list()).toEqual([launch]);
    await expect(replacement.stop(launch)).rejects.toThrow("unavailable");
    expect(manager.stop).toHaveBeenCalledOnce();
    stop.resolve(true);
    expect(await replacement.list()).toEqual([launch]);
    replacement.disconnect();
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
