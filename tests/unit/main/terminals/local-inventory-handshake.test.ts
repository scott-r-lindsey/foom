import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";
import { readLocalInventory } from "../../../../src/main/terminals/local-inventory-client";

const connect = vi.hoisted(() => vi.fn());
vi.mock("node:tls", () => ({ connect }));

test.each(["wrong protocol", "wrong cipher", "missing group", "wrong group", "resumed session"])(
  "rejects a %s after secureConnect without requesting inventory",
  async (fault) => {
    const socket = Object.assign(new EventEmitter(), {
      getProtocol: () => (fault === "wrong protocol" ? "TLSv1.3" : "TLSv1.2"),
      getCipher: () => ({
        name: fault === "wrong cipher" ? "PSK-CHACHA20-POLY1305" : "ECDHE-PSK-CHACHA20-POLY1305",
      }),
      getEphemeralKeyInfo: () =>
        fault === "missing group" ? null : { name: fault === "wrong group" ? "P-256" : "X25519" },
      isSessionReused: () => fault === "resumed session",
      write: vi.fn(),
      destroy: vi.fn(),
    });
    connect.mockReturnValueOnce(socket);
    const result = readLocalInventory(
      {
        socket: "/fixture/h.sock",
        profileId: randomBytes(16).toString("hex"),
        secret: randomBytes(32),
      },
      randomUUID(),
    );
    expect(socket.emit("secureConnect")).toBe(true);
    await expect(result).rejects.toThrow("Local inventory unavailable");
    expect(socket.write).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledOnce();
  },
);
