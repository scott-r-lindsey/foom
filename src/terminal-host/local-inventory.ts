import { createServer as listen } from "node:net";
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
import { management } from "./local-management";

export function localInventoryServer(
  host: Pick<LocalSessions, "inventory" | "epoch" | "connect"> & { supportsReads?: boolean },
  profileId: string,
  secret: Buffer,
  build?: string,
  ready?: () => boolean,
  desktop?: () => void,
) {
  if (!/^[a-f0-9]{32}$/u.test(profileId) || secret.length !== 32)
    throw new Error("Invalid local host identity");
  const identity = build === undefined ? inventoryIdentity : detachedIdentity;
  if (build !== undefined && !/^[a-f0-9]{64}$/u.test(build)) throw new Error("Invalid build");
  const key = Buffer.from(hkdfSync("sha256", secret, profileId, identity + "/" + host.epoch, 32));
  const lease = build === undefined ? undefined : management(host, !!desktop);
  // Keep the absolute deadline tied to the accepted raw socket. Only an
  // authenticated management selector can extend it past five seconds.
  const server = listen((raw) => {
    if (ready && !ready()) {
      raw.destroy();
      return;
    }
    const deadline = setTimeout(() => {
      raw.destroy();
    }, inventoryTotalMs);
    raw.once("close", () => {
      clearTimeout(deadline);
    });
    const tls = createServer(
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
            JSON.stringify({
              major: detachedMajor,
              minor: host.supportsReads ? 4 : 2,
              build,
              capabilities: [
                "inventory",
                "management",
                "views",
                ...(host.supportsReads ? ["invocation-reads", "invocation-effects"] : []),
                ...(desktop ? ["shells", "batch"] : []),
              ],
            }) + "\n",
          );
        // Wait for the authenticated client to request inventory. A handshake
        // alone (including a peer attempting renegotiation) cannot read state.
        socket.once("data", (request: Buffer) => {
          if (request.length !== 1 || (lease && !lease.admit())) {
            socket.destroy();
            return;
          }
          const reads = request[0] === 3 && host.supportsReads === true;
          const effects = request[0] === 4 && host.supportsReads === true;
          if (lease && (request[0] === 2 || reads || effects)) {
            try {
              lease.open(socket, reads || effects, effects);
              desktop?.();
              clearTimeout(deadline);
            } catch {
              socket.destroy();
            }
            return;
          }
          if (request[0] !== 1) {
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
    tls.on("secureConnection", (peer) => server.emit("secureConnection", peer));
    tls.emit("connection", raw);
  });
  server.maxConnections = 8;
  return server;
}
