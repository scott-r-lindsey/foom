import type { Socket } from "node:net";
import { constants, hkdfSync } from "node:crypto";
import { createServer } from "node:tls";
import {
  isLocalSessionId,
  inventoryIdentity,
  detachedIdentity,
  detachedMajor,
  inventoryBytes,
  inventoryRows,
  inventoryHandshakeMs,
  inventoryTotalMs,
  inventoryCipher,
} from "../shared/terminal-host-local";
import type { LocalSessions } from "./local-sessions";

// One authenticated request per connection. No session lease is acquired.
export function localInventoryServer(
  host: Pick<LocalSessions, "inventory" | "epoch">,
  profileId: string,
  secret: Buffer,
  build?: string,
) {
  if (!/^[a-f0-9]{32}$/u.test(profileId) || secret.length !== 32)
    throw new Error("Invalid local host identity");
  const identity = build === undefined ? inventoryIdentity : detachedIdentity;
  if (build !== undefined && !/^[a-f0-9]{64}$/u.test(build)) throw new Error("Invalid build");
  const key = Buffer.from(hkdfSync("sha256", secret, profileId, identity + "/" + host.epoch, 32));
  const server = createServer(
    {
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      // Electron and Node both support this ephemeral PSK suite. Pin the
      // group and exclude static PSK and certificate-only negotiation.
      ciphers: inventoryCipher,
      ecdhCurve: "X25519",
      secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_RENEGOTIATION,
      pskCallback: (_socket, name) => (name === identity ? key : null),
      handshakeTimeout: inventoryHandshakeMs,
    },
    (socket) => {
      socket.on("error", () => {
        socket.destroy();
      });
      if (build !== undefined)
        socket.write(
          JSON.stringify({ major: detachedMajor, minor: 0, build, capabilities: ["inventory"] }) +
            "\n",
        );
      // Wait for the authenticated client to request inventory. A handshake
      // alone (including a peer attempting renegotiation) cannot read state.
      socket.once("data", (request: Buffer) => {
        if (request.length !== 1 || request[0] !== 1) {
          socket.end();
          return;
        }
        try {
          const rows = host.inventory();
          if (rows.length > inventoryRows || rows.some((row) => !isLocalSessionId(row.id))) {
            socket.end();
            return;
          }
          const sessions = rows.map(({ epoch, id, generation, code }) => ({
            epoch,
            id,
            generation,
            code,
          }));
          const body = Buffer.from(JSON.stringify({ epoch: host.epoch, sessions }));
          if (body.length > inventoryBytes) socket.end();
          else socket.end(body);
        } catch {
          socket.end();
        }
      });
    },
  );
  server.maxConnections = 8;
  server.on("connection", (socket: Socket) => {
    // Total budget, including peers that trickle handshake bytes or never read.
    const deadline = setTimeout(() => {
      socket.destroy();
    }, inventoryTotalMs);
    socket.once("close", () => {
      clearTimeout(deadline);
    });
  });
  return server;
}
