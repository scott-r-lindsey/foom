import { hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { localEnrollment } from "../../../src/main/terminals/local-enrollment";
import type { LocalSessions } from "../../../src/terminal-host/local-sessions";
import { localInventoryServer } from "../../../src/terminal-host/local-inventory";

describe.skipIf(process.platform === "win32")("local inventory over a fixture Unix socket", () => {
  let profile: string;
  let secret: Buffer;
  const epoch = randomUUID();
  const launch = { epoch, id: "shell", generation: randomUUID(), code: undefined };
  const inventory = vi.fn<LocalSessions["inventory"]>(() => [launch]);
  const host = { epoch, inventory };
  let root: string;
  let path: string;
  let server: ReturnType<typeof localInventoryServer>;

  beforeEach(async () => {
    inventory.mockReset();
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
  ) {
    const psk = Buffer.from(hkdfSync("sha256", key, scope, "foom-inventory-v1/" + instance, 32));
    const socket = connect({
      path,
      ciphers: "PSK-AES256-GCM-SHA384",
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      // PSK-only cipher. There is no X.509 peer certificate.
      rejectUnauthorized: false,
      pskCallback: () => ({ identity, psk }),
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
    return body;
  }

  test("only the enrolled key for this profile, epoch and protocol can read inventory", async () => {
    await expect(request(randomBytes(32))).rejects.toThrow();
    await expect(request(secret, "0".repeat(32))).rejects.toThrow();
    await expect(request(secret, profile, randomUUID())).rejects.toThrow();
    await expect(request(secret, profile, epoch, "foom-inventory-v0")).rejects.toThrow();
    expect(inventory).not.toHaveBeenCalled();
    expect(await request()).toBe(JSON.stringify({ epoch, sessions: [launch] }));
    expect(inventory).toHaveBeenCalledOnce();
  });

  test("a transport error after authentication closes only that peer", async () => {
    let closed = false;
    server.once("secureConnection", (peer: TLSSocket) => {
      peer.emit("error", new Error("connection lost"));
      closed = peer.destroyed;
    });
    await Promise.allSettled([request()]);
    expect(closed).toBe(true);
    expect(await request()).toBe(JSON.stringify({ epoch, sessions: [launch] }));
  });

  test("invalid enrollment cannot initialize a server", () => {
    expect(() => localInventoryServer(host, profile, Buffer.alloc(0))).toThrow();
    expect(() => localInventoryServer(host, "", secret)).toThrow();
  });

  test("unavailable, invalid or oversized inventory sends no partial state or diagnostics", async () => {
    inventory.mockImplementationOnce(() => {
      throw new Error("private");
    });
    inventory.mockReturnValueOnce([{ ...launch, id: "bad id" }]);
    inventory.mockReturnValueOnce(Array.from({ length: 97 }, () => launch));
    inventory.mockReturnValueOnce([{ ...launch, generation: "x".repeat(65536) }]);
    for (let i = 0; i < 4; i++) expect(await request()).toBe("");
  });

  test("raw connections are capped and expire even without a handshake", async () => {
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
