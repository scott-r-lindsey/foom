import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as rawServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  readLocalInventory,
  manageLocalSessions,
} from "../../../../src/main/terminals/local-inventory-client";

describe.skipIf(process.platform === "win32")("main local inventory client", () => {
  const epoch = randomUUID();
  const profileId = randomBytes(16).toString("hex");
  const secret = randomBytes(32);
  const row = { epoch, id: "one", generation: randomUUID() };
  const body = (sessions: unknown) => JSON.stringify({ epoch, sessions });
  const failure = "Local inventory unavailable";
  let root: string;
  let socket: string;
  let server: Server | undefined;
  const read = () => readLocalInventory({ socket, profileId, secret }, epoch);
  test("requires a bounded authenticated detached hello before sending any request", async () => {
    const build = "a".repeat(64);
    const hello = { major: 2, minor: 0, build, capabilities: ["inventory"] };
    let data = "";
    let reads = 0;
    const psk = Buffer.from(hkdfSync("sha256", secret, profileId, "foom-local-v2/" + epoch, 32));
    server = createServer(
      {
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
        pskCallback: (_, name) => (name === "foom-local-v2" ? psk : null),
      },
      (peer) => {
        peer.on("error", () => peer.destroy());
        peer.once("data", () => {
          reads++;
          peer.end(body([]));
        });
        peer.write(data.slice(0, 5));
        if (data.endsWith("\n")) peer.write(data.slice(5));
        else peer.end(data.slice(5));
      },
    );
    server.listen(socket);
    await once(server, "listening");
    const request = (blocked = new Set<string>()) =>
      readLocalInventory({ socket, profileId, secret }, epoch, { blocked });
    const valid = JSON.stringify(hello) + "\n";
    for (data of [
      "",
      body([]),
      valid + valid,
      "x".repeat(1025) + "\n",
      '{"major":2,' + valid.slice(1),
      ...[
        { major: 0 },
        { major: 65536 },
        { minor: -1 },
        { minor: 1.1 },
        { build: "x" },
        { a: 1, b: 2, c: 3, d: 4, e: 5 },
        { build: undefined, extra: true },
        { capabilities: "inventory" },
        { capabilities: ["inventory", "inventory"] },
        { capabilities: ["?"] },
      ].map((patch) => JSON.stringify({ ...hello, ...patch }) + "\n"),
    ]) {
      await expect(request()).rejects.toThrow(failure);
    }
    for (const major of [1, 3]) {
      data = JSON.stringify({ ...hello, major }) + "\n";
      await expect(request()).rejects.toThrow(major === 1 ? "older" : "newer");
    }
    data = JSON.stringify({ ...hello, capabilities: [] }) + "\n";
    await expect(request()).rejects.toThrow("update");
    data = valid;
    await expect(request(new Set([build]))).rejects.toThrow("update");
    expect(reads).toBe(0);
    data =
      JSON.stringify({
        ...hello,
        minor: 10,
        capabilities: ["inventory", "extra"],
        extension: { future: true },
        a: 0,
        b: null,
        c: [],
      }) + "\n";
    expect(await request()).toEqual({ epoch, sessions: [] });
    expect(reads).toBe(1);
  });

  test("management requires capability and acknowledgement, then validates each bounded reply", async () => {
    const psk = Buffer.from(hkdfSync("sha256", secret, profileId, "foom-local-v2/" + epoch, 32));
    const capabilities = ["inventory"];
    let ack = 1;
    let reply = "";
    let requests = 0;
    server = createServer(
      {
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
        pskCallback: () => psk,
      },
      (peer) => {
        peer.on("error", () => peer.destroy());
        peer.write(
          JSON.stringify({ major: 2, minor: 1, build: "a".repeat(64), capabilities }) + "\n",
        );
        peer.once("data", (bytes: Buffer) => {
          requests++;
          expect(bytes).toEqual(Buffer.from([2]));
          peer.write(Buffer.from([ack]));
          peer.once("data", () => {
            peer.write(reply.slice(0, 1));
            peer.end(reply.slice(1));
          });
        });
      },
    );
    server.listen(socket);
    await once(server, "listening");
    const open = () => manageLocalSessions({ socket, profileId, secret }, epoch, new Set());
    await expect(open()).rejects.toThrow("update");
    expect(requests).toBe(0);
    capabilities.push("management");
    await expect(open()).rejects.toThrow("update");
    expect(requests).toBe(0);
    capabilities.push("views");
    await expect(open()).rejects.toThrow(failure);
    ack = 2;
    for (reply of ["[2,[]]\n", "[1,[],1]\n", "[1,[]]\n[2,[]]\n", "x".repeat(65537), "[1,[{}]]\n"]) {
      const app = await open();
      await expect(app.list()).rejects.toThrow("Local management unavailable");
    }
    reply = "[1,0]\n";
    await expect((await open()).stop(row)).rejects.toThrow("Local management unavailable");
    await expect((await open()).create("one", 80, 24)).rejects.toThrow(
      "Local management unavailable",
    );
    await expect((await open()).close(row)).rejects.toThrow("Local management unavailable");
    await expect((await open()).attach(row)).rejects.toThrow("unavailable");
    await expect((await open()).read(row, randomUUID())).rejects.toThrow("unavailable");
    reply = JSON.stringify([1, "x".repeat(8193)]) + "\n";
    await expect((await open()).read(row, randomUUID())).rejects.toThrow("unavailable");
    reply = "[1,[]]\n";
    expect(await (await open()).list()).toEqual([]);
  });

  test("detached clients never fall back to the inventory fixture", async () => {
    await listen(() => {
      throw new Error("unexpected downgrade");
    });
    await expect(
      readLocalInventory({ socket, profileId, secret }, epoch, { blocked: new Set() }),
    ).rejects.toThrow(failure);
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "i"));
    socket = join(root, "h.sock");
  });
  afterEach(async () => {
    vi.useRealTimers();
    const listener = server;
    if (listener?.listening)
      await new Promise<void>((resolve) =>
        listener.close(() => {
          resolve();
        }),
      );
    await rm(root, { recursive: true, force: true });
  });

  async function listen(reply: (peer: TLSSocket) => void, ciphers = "ECDHE-PSK-CHACHA20-POLY1305") {
    const psk = Buffer.from(
      hkdfSync("sha256", secret, profileId, "foom-inventory-v1/" + epoch, 32),
    );
    server = createServer(
      {
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers,
        pskCallback: (_, name) => (name === "foom-inventory-v1" ? psk : null),
      },
      (peer) => {
        peer.on("error", () => {
          peer.destroy();
        });
        peer.once("data", (bytes: Buffer) => {
          expect(bytes).toEqual(Buffer.from([1]));
          reply(peer);
        });
      },
    );
    server.listen(socket);
    await once(server, "listening");
  }

  test("accepts a split maximum inventory with unique launches and Unix exit codes", async () => {
    const sessions = Array.from({ length: 96 }, (_, i) => ({
      epoch,
      id: String(i).padEnd(200, "."),
      generation: randomUUID(),
      code: i === 0 ? 0 : 255,
    }));
    const data = body(sessions);
    await listen((peer) => {
      peer.write(data.slice(0, 25));
      peer.end(data.slice(25));
    });
    expect(await read()).toEqual({ epoch, sessions });
  });

  test("rejects the whole authenticated snapshot on malformed framing, ambiguous keys or invalid fields", async () => {
    const invalid = [
      "",
      "null",
      "[]",
      "{",
      body([]) + body([]),
      Buffer.concat([Buffer.from(body([])), Buffer.from([255])]),
      '{"epoch":"other",' + body([]).slice(1),
      JSON.stringify({ epoch: randomUUID(), sessions: [] }),
      JSON.stringify({ epoch, sessions: [], other: true }),
      body({}),
      body([null]),
      body([[]]),
      body([row, { ...row, epoch: randomUUID(), id: "two", generation: randomUUID() }]),
      body([{ ...row, extra: true }]),
      body([{ ...row, id: "bad id" }]),
      body([{ ...row, generation: "bad" }]),
      body([row, { ...row, id: "two" }]),
      body([row, { ...row, generation: randomUUID() }]),
      ...[null, false, -1, 256, "1", 1.1].map((code) => body([{ ...row, code }])),
      body(
        Array.from({ length: 97 }, (_, i) => ({ ...row, id: String(i), generation: randomUUID() })),
      ),
    ];
    let data: string | Buffer = "";
    await listen((peer) => {
      peer.end(data);
    });
    for (data of invalid) await expect(read()).rejects.toThrow(failure);
  });

  test("refuses a missing socket, invalid enrollment or epoch, and static PSK", async () => {
    await expect(read()).rejects.toThrow(failure);
    await listen(() => {
      throw new Error("Unexpected request");
    }, "PSK-CHACHA20-POLY1305");
    await expect(read()).rejects.toThrow(failure);
    const enrollment = { socket, profileId, secret };
    await expect(readLocalInventory(enrollment, "bad")).rejects.toThrow(failure);
    for (const invalid of [
      { profileId: "bad" },
      { secret: Buffer.alloc(0) },
      { socket: "x".repeat(101) },
    ]) {
      await expect(readLocalInventory({ ...enrollment, ...invalid }, epoch)).rejects.toThrow(
        failure,
      );
    }
  });

  test.each(["handshake", "response", "overflow"])(
    "closes the socket and clears both timers on %s failure",
    async (stage) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { promise: connected, resolve: ready } = Promise.withResolvers<Socket>();
      if (stage === "handshake") {
        server = rawServer((peer) => {
          peer.once("data", () => {
            ready(peer);
          });
        });
        server.listen(socket);
        await once(server, "listening");
      } else {
        await listen((peer) => {
          ready(peer);
        });
      }
      const rejected = expect(read()).rejects.toThrow(failure);
      const peer = await connected;
      const closed = new Promise<void>((resolve) =>
        peer.once("close", () => {
          resolve();
        }),
      );
      if (stage === "handshake") vi.advanceTimersByTime(3000);
      else if (stage === "overflow") peer.write(Buffer.alloc(65537));
      else {
        vi.advanceTimersByTime(4900);
        peer.write(body([]));
        vi.advanceTimersByTime(100);
      }
      await rejected;
      await closed;
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
