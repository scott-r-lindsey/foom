import "../main/terminals/local-acl-fixture";
import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readLocalInventory } from "../../../src/main/terminals/local-inventory-client";
import { localEnrollment } from "../../../src/main/terminals/local-enrollment";
import { LocalSessions } from "../../../src/terminal-host/local-sessions";
import { localInventoryServer } from "../../../src/terminal-host/local-inventory";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node-pty", () => ({ spawn }));
vi.mock("../../../src/terminal-host/local-process-group", () => ({
  localProcessGroup: () => ({ leaderExited: vi.fn(), stop: vi.fn().mockResolvedValue(undefined) }),
}));

describe.skipIf(process.platform === "win32")("local inventory over a fixture Unix socket", () => {
  let profile: string;
  let secret: Buffer<ArrayBuffer>;
  let host: LocalSessions;
  let epoch: string;
  let root: string;
  let path: string;
  let server: ReturnType<typeof localInventoryServer>;

  beforeEach(async () => {
    host = new LocalSessions(vi.fn());
    epoch = host.epoch;
    root = await realpath(await mkdtemp(join(tmpdir(), "i")));
    const vault = new Map<string, string>();
    const cipher = {
      supported: () => true,
      available: () => true,
      encrypt: (text: string) => {
        const bytes = randomBytes(64);
        vault.set(bytes.toString("hex"), text);
        return bytes;
      },
      decrypt: (bytes: Buffer) => vault.get(bytes.toString("hex")) ?? "",
    };
    const first = await localEnrollment(root, cipher);
    server = localInventoryServer(host, first.profileId, first.secret);
    ({ socket: path, profileId: profile, secret } = await localEnrollment(root, cipher));
    server.listen(path);
    await once(server, "listening");
    await chmod(path, 0o600);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await rm(root, { recursive: true, force: true });
  });

  async function request(
    key: Buffer = secret,
    scope = profile,
    instance: string = epoch,
    identity = "foom-inventory-v1",
    options: {
      version?: "TLSv1.2" | "TLSv1.3";
      ciphers?: string;
      curve?: string;
      renegotiate?: () => void;
      requestByte?: number;
    } = {},
  ) {
    const psk = Buffer.from(hkdfSync("sha256", key, scope, "foom-inventory-v1/" + instance, 32));
    const socket = connect({
      path,
      ciphers: options.ciphers ?? "ECDHE-PSK-CHACHA20-POLY1305",
      minVersion: options.version ?? "TLSv1.2",
      maxVersion: options.version ?? "TLSv1.2",
      ecdhCurve: options.curve ?? "auto",
      // PSK-only cipher. There is no X.509 peer certificate.
      rejectUnauthorized: false,
      pskCallback: () => ({ identity, psk }),
    });
    let group: unknown;
    socket.on("secureConnect", () => {
      group = socket.getEphemeralKeyInfo();
      if (options.renegotiate) {
        options.renegotiate();
        socket.renegotiate({}, (error) => {
          if (error) socket.destroy(error);
          else socket.write(Buffer.from([1]));
        });
      } else socket.write(Buffer.from([options.requestByte ?? 1]));
    });
    let body = "";
    socket.on("data", (bytes: Buffer) => {
      body += bytes.toString();
    });
    let failure: Error | undefined;
    socket.on("error", (error: Error) => {
      failure = error;
    });
    await new Promise<void>((resolve) =>
      socket.once("close", () => {
        resolve();
      }),
    );
    if (failure) throw failure;
    expect(group).toMatchObject({ name: "X25519" });
    return body;
  }

  test.each([
    ["TLS 1.3", { version: "TLSv1.3", ciphers: "TLS_AES_128_GCM_SHA256" }, /protocol version/iu],
    ["static AES", { ciphers: "PSK-AES256-GCM-SHA384" }, /handshake failure/iu],
    ["static ChaCha20", { ciphers: "PSK-CHACHA20-POLY1305" }, /handshake failure/iu],
    ["finite-field DHE", { ciphers: "DHE-PSK-CHACHA20-POLY1305" }, /handshake failure/iu],
    ["P-256 only", { curve: "P-256" }, /handshake failure/iu],
    ["renegotiation", { renegotiate: vi.fn() }, /no renegotiation/iu],
  ] as const)("a valid key cannot access inventory via %s", async (_, options, error) => {
    const inventory = vi.spyOn(host, "inventory");
    await expect(request(secret, profile, epoch, "foom-inventory-v1", options)).rejects.toThrow(
      error,
    );
    if ("renegotiate" in options) expect(options.renegotiate).toHaveBeenCalledOnce();
    expect(inventory).not.toHaveBeenCalled();
  });

  test("an invalid request after authentication cannot read inventory", async () => {
    const inventory = vi.spyOn(host, "inventory");
    expect(await request(secret, profile, epoch, "foom-inventory-v1", { requestByte: 0 })).toBe("");
    expect(inventory).not.toHaveBeenCalled();
  });

  test("only the enrolled key for this profile, epoch and protocol can read inventory", async () => {
    const inventory = vi.spyOn(host, "inventory");
    await expect(request(randomBytes(32))).rejects.toThrow();
    await expect(request(secret, "0".repeat(32))).rejects.toThrow();
    await expect(request(secret, profile, randomUUID())).rejects.toThrow();
    await expect(request(secret, profile, epoch, "foom-inventory-v0")).rejects.toThrow();
    expect(inventory).not.toHaveBeenCalled();
    expect(await request()).toBe(JSON.stringify({ epoch, sessions: [] }));
    expect(inventory).toHaveBeenCalledOnce();
  });

  test.each(["request", "response"])(
    "a recorded inventory %s fails on fresh TLS connections even within an epoch",
    async (direction) => {
      // Both endpoints and keys belong to this fixture. Substitute only the
      // application record, after a real, successful handshake on each attempt.
      const socket = join(root, "test.sock");
      let recorded: Buffer | undefined;
      let substitutions = 0;
      const fixture = createServer((client) => {
        const peer = createConnection(path);
        client.on("close", () => {
          peer.destroy();
        });
        const [source, destination] = direction === "request" ? [client, peer] : [peer, client];
        for (const side of [client, peer]) {
          side.on("error", () => {
            side.destroy();
          });
        }
        destination.on("data", (chunk: Buffer) => {
          source.write(chunk);
        });
        destination.on("end", () => {
          source.end();
        });
        source.on("end", () => {
          destination.end();
        });
        let pending: Buffer = Buffer.alloc(0);
        source.on("data", (chunk: Buffer) => {
          pending = Buffer.concat([pending, chunk]);
          // TLS 1.2 records have a five-byte header. The one-byte request
          // and empty snapshot each fit in a single application record.
          while (pending.length >= 5) {
            const length = 5 + pending.readUInt16BE(3);
            if (pending.length < length) return;
            const current = pending.subarray(0, length);
            pending = pending.subarray(length);
            if (current[0] !== 23) destination.write(current);
            else if (!recorded) {
              recorded = Buffer.from(current);
              destination.write(current);
            } else {
              substitutions++;
              destination.write(recorded);
            }
          }
        });
      });
      fixture.listen(socket);
      try {
        await once(fixture, "listening");
        const read = () => readLocalInventory({ socket, profileId: profile, secret }, host.epoch);
        expect(await read()).toEqual({ epoch, sessions: [] });
        expect(recorded).toBeDefined();
        for (const changeEpoch of [false, true]) {
          if (changeEpoch) {
            await new Promise<void>((resolve) =>
              server.close(() => {
                resolve();
              }),
            );
            host = new LocalSessions(vi.fn());
            expect(host.epoch).not.toBe(epoch);
            server = localInventoryServer(host, profile, secret);
            server.listen(path);
            await once(server, "listening");
            await chmod(path, 0o600);
          }
          const inventory = vi.spyOn(host, "inventory");
          await expect(read()).rejects.toThrow("Local inventory unavailable");
          expect(inventory).toHaveBeenCalledTimes(direction === "request" ? 0 : 1);
        }
        expect(substitutions).toBe(2);
      } finally {
        await new Promise<void>((resolve) =>
          fixture.close(() => {
            resolve();
          }),
        );
      }
    },
  );

  test("admitted IDs survive inventory and exit while invalid IDs never spawn", async () => {
    const exits = new Map<string, () => void>();
    const client = { exit: vi.fn(), output: vi.fn(() => true), dropped: vi.fn() };
    let app = host.connect(client);
    const spec = { command: "fixture", args: [], cwd: "/", cols: 80, rows: 24 };
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-";
    const ids = ["shell", "shell.1", "_", "-", ".", alphabet, "x".repeat(200)];
    try {
      const launches = ids.map((id) => {
        spawn.mockReturnValueOnce({
          pid: 123,
          onData: () => ({ dispose: vi.fn() }),
          onExit(handler: (event: { exitCode: number }) => void) {
            exits.set(id, () => {
              handler({ exitCode: 7 });
            });
            return {
              dispose: () => {
                exits.delete(id);
              },
            };
          },
        });
        return app.create(id, spec);
      });
      const live = JSON.stringify({ epoch, sessions: launches });
      expect(await request()).toBe(live);
      for (const id of ["", "bad id", "a/b", "a\0", "x".repeat(201)]) {
        expect(() => app.create(id, spec)).toThrow("Invalid local session ID");
      }
      expect(spawn).toHaveBeenCalledTimes(ids.length);
      expect(await request()).toBe(live);
      app.disconnect();
      for (const [id, exit] of exits) if (id !== "shell") exit();
      await vi.waitFor(() => {
        expect(host.inventory().filter((row) => row.code === 7)).toHaveLength(ids.length - 1);
      });
      app = host.connect(client);
      const retained = launches.map((row) => (row.id === "shell" ? row : { ...row, code: 7 }));
      expect(() => app.create("bad id", spec)).toThrow("Invalid local session ID");
      expect(spawn).toHaveBeenCalledTimes(ids.length);
      const sessions = host.inventory();
      expect(sessions).toEqual(expect.arrayContaining(retained));
      expect(sessions).toHaveLength(ids.length);
      expect(await request()).toBe(JSON.stringify({ epoch, sessions }));
      expect(await readLocalInventory({ socket: path, profileId: profile, secret }, epoch)).toEqual(
        { epoch, sessions },
      );
    } finally {
      for (const exit of exits.values()) exit();
      await host.connect(client).shutdown();
    }
  });

  test("a transport error after authentication closes only that peer", async () => {
    let closed = false;
    server.once("secureConnection", (peer: TLSSocket) => {
      peer.emit("error", new Error("connection lost"));
      closed = peer.destroyed;
    });
    await Promise.allSettled([request()]);
    expect(closed).toBe(true);
    expect(await request()).toBe(JSON.stringify({ epoch, sessions: [] }));
  });

  test("invalid enrollment cannot initialize a server", () => {
    expect(() => localInventoryServer(host, profile, Buffer.alloc(0))).toThrow();
    expect(() => localInventoryServer(host, "", secret)).toThrow();
  });

  test("unavailable, invalid or oversized inventory sends no partial state or diagnostics", async () => {
    const launch = { epoch, id: "shell", generation: randomUUID(), code: undefined };
    const inventory = vi.spyOn(host, "inventory");
    inventory.mockImplementationOnce(() => {
      throw new Error("private");
    });
    inventory.mockReturnValueOnce([{ ...launch, id: "bad id" }]);
    inventory.mockReturnValueOnce(Array.from({ length: 97 }, () => launch));
    inventory.mockReturnValueOnce([{ ...launch, generation: "x".repeat(65536) }]);
    for (let i = 0; i < 4; i++) expect(await request()).toBe("");
  });

  test("raw connections are capped and expire even without a handshake", async () => {
    const inventory = vi.spyOn(host, "inventory");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const clients = Array.from({ length: 8 }, () => createConnection(path));
    try {
      await Promise.all(clients.map((socket) => once(socket, "connect")));

      const extra = createConnection(path);
      await once(extra, "close");
      const closed = Promise.all(clients.map((socket) => once(socket, "close")));
      vi.advanceTimersByTime(5000);
      await closed;
      expect(inventory).not.toHaveBeenCalled();
    } finally {
      for (const socket of clients) socket.destroy();
    }
  });
});
