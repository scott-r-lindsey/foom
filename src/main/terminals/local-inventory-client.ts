import { constants, hkdfSync } from "node:crypto";
import { connect } from "node:tls";
import {
  inventoryIdentity,
  inventoryCipher,
  inventoryHandshakeMs,
  inventoryTotalMs,
  inventoryBytes,
  inventoryRows,
  isLocalSessionId,
} from "../../shared/terminal-host-local";
import type { localEnrollment } from "./local-enrollment";

type Row = { epoch: string; id: string; generation: string; code?: number };

function refuse(): never {
  throw new Error("Local inventory unavailable");
}

function uuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decode(bytes: Buffer, epoch: string) {
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(body);
  if (!record(value) || value["epoch"] !== epoch || Object.keys(value).length !== 2) refuse();
  const rows: unknown = value["sessions"];
  if (!Array.isArray(rows) || rows.length > inventoryRows) refuse();
  const ids = new Set<string>();
  const generations = new Set<string>();
  const sessions = rows.map((row: unknown): Row => {
    if (!record(row) || row["epoch"] !== epoch) refuse();
    const { id, generation, code } = row;
    if (!isLocalSessionId(id) || ids.has(id) || !uuid(generation) || generations.has(generation))
      refuse();
    ids.add(id);
    generations.add(generation);
    if (Object.keys(row).length !== (code === undefined ? 3 : 4)) refuse();
    if (code === undefined) return { epoch, id, generation };
    if (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 255) refuse();
    return { epoch, id, generation, code };
  });
  // The v1 server emits compact JSON. Reject duplicate keys and lossy numeric spellings.
  if (JSON.stringify(value) !== body) refuse();
  return { epoch, sessions };
}

/** Main only. The fixture supplies the expected epoch independently of the response. */
export async function readLocalInventory(
  enrollment: Awaited<ReturnType<typeof localEnrollment>>,
  epoch: string,
) {
  const { socket: path, profileId, secret } = enrollment;
  if (
    !uuid(epoch) ||
    !/^[a-f0-9]{32}$/u.test(profileId) ||
    secret.length !== 32 ||
    Buffer.byteLength(path) > 100
  )
    refuse();
  try {
    const psk = Buffer.from(
      hkdfSync("sha256", secret, profileId, inventoryIdentity + "/" + epoch, 32),
    );
    const socket = connect({
      path,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      ciphers: inventoryCipher,
      ecdhCurve: "X25519",
      secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_RENEGOTIATION,
      // This suite authenticates both peers by PSK, without X.509 certificates.
      rejectUnauthorized: false,
      pskCallback: () => ({ identity: inventoryIdentity, psk }),
    });
    const abort = () => {
      socket.destroy(new Error("Inventory deadline"));
    };
    const handshake = setTimeout(abort, inventoryHandshakeMs);
    const total = setTimeout(abort, inventoryTotalMs);
    try {
      const bytes = Buffer.alloc(inventoryBytes);
      let size = 0;
      await new Promise<void>((resolve, reject) => {
        socket.on("error", reject);
        socket.once("close", () => {
          reject(new Error("Inventory closed"));
        });
        socket.once("secureConnect", () => {
          clearTimeout(handshake);
          const group = socket.getEphemeralKeyInfo();
          if (
            socket.getProtocol() !== "TLSv1.2" ||
            socket.getCipher().name !== inventoryCipher ||
            !group ||
            !("name" in group) ||
            group.name !== "X25519" ||
            socket.isSessionReused()
          ) {
            reject(new Error("Invalid handshake"));
            return;
          }
          socket.on("data", (chunk: Buffer) => {
            if (size + chunk.length > inventoryBytes) {
              socket.destroy(new Error("Inventory too large"));
              return;
            }
            size += chunk.copy(bytes, size);
          });
          socket.once("end", resolve);
          socket.write(Buffer.from([1]));
        });
      });
      return decode(bytes.subarray(0, size), epoch);
    } finally {
      clearTimeout(handshake);
      clearTimeout(total);
      socket.destroy();
    }
  } catch {
    // Never propagate socket paths, raw JSON or TLS diagnostics.
    return refuse();
  }
}
