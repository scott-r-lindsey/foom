import { constants, hkdfSync } from "node:crypto";
import { connect } from "node:tls";
import {
  inventoryIdentity,
  detachedIdentity,
  detachedMajor,
  helloLimit,
  localEpoch as uuid,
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

export class IncompatibleHost extends Error {}
export class RefusedSocket extends Error {}

function checkHello(bytes: Buffer, blocked: ReadonlySet<string>) {
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(body);
  if (!record(value) || Object.keys(value).length !== 4 || JSON.stringify(value) !== body) refuse();
  const { major, minor, build, capabilities } = value;
  if (
    typeof major !== "number" ||
    !Number.isInteger(major) ||
    major < 1 ||
    major > 65535 ||
    typeof minor !== "number" ||
    !Number.isInteger(minor) ||
    minor < 0 ||
    minor > 65535 ||
    typeof build !== "string" ||
    !/^[a-f0-9]{64}$/u.test(build) ||
    !Array.isArray(capabilities) ||
    capabilities.length > 32 ||
    capabilities.some(
      (item: unknown) => typeof item !== "string" || !/^[a-z][a-z0-9-]{0,31}$/u.test(item),
    ) ||
    new Set(capabilities).size !== capabilities.length
  )
    refuse();
  if (major !== detachedMajor)
    throw new IncompatibleHost(
      major < detachedMajor
        ? "Local host is older. Restart it."
        : "Local host is newer. Restart it.",
    );
  if (blocked.has(build) || !capabilities.includes("inventory"))
    throw new IncompatibleHost("Local host requires an update. Restart it.");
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
  detached?: { blocked: ReadonlySet<string> },
) {
  const identity = detached ? detachedIdentity : inventoryIdentity;
  const { socket: path, profileId, secret } = enrollment;
  if (
    !uuid(epoch) ||
    !/^[a-f0-9]{32}$/u.test(profileId) ||
    secret.length !== 32 ||
    Buffer.byteLength(path) > 100
  )
    refuse();
  try {
    const psk = Buffer.from(hkdfSync("sha256", secret, profileId, identity + "/" + epoch, 32));
    const socket = connect({
      path,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      ciphers: inventoryCipher,
      ecdhCurve: "X25519",
      secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_RENEGOTIATION,
      // This suite authenticates both peers by PSK, without X.509 certificates.
      rejectUnauthorized: false,
      pskCallback: () => ({ identity, psk }),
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
        let connected = false;
        socket.once("connect", () => {
          connected = true;
        });
        socket.on("error", (error: NodeJS.ErrnoException) => {
          reject(
            detached && !connected && error.code === "ECONNREFUSED"
              ? new RefusedSocket("Local host refused connection")
              : error,
          );
        });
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
          let pending = detached;
          socket.on("data", (chunk: Buffer) => {
            if (pending) {
              if (size + chunk.length > helloLimit) {
                reject(new Error("Oversized hello"));
                return;
              }
              size += chunk.copy(bytes, size);
              if (!chunk.includes(10)) return;
              try {
                if (chunk.indexOf(10) !== chunk.length - 1) refuse();
                checkHello(bytes.subarray(0, size - 1), pending.blocked);
                size = 0;
                pending = undefined;
                socket.write(Buffer.from([1]));
              } catch (error) {
                reject(error instanceof IncompatibleHost ? error : new Error("Invalid hello"));
              }
              return;
            }
            if (size + chunk.length > inventoryBytes) {
              socket.destroy(new Error("Inventory too large"));
              return;
            }
            size += chunk.copy(bytes, size);
          });
          socket.once("end", () => {
            if (pending) reject(new Error("Missing hello"));
            else resolve();
          });
          if (!pending) socket.write(Buffer.from([1]));
        });
      });
      return decode(bytes.subarray(0, size), epoch);
    } finally {
      clearTimeout(handshake);
      clearTimeout(total);
      socket.destroy();
    }
  } catch (error) {
    if (error instanceof IncompatibleHost || error instanceof RefusedSocket) throw error;
    // Never propagate socket paths, raw JSON or TLS diagnostics.
    return refuse();
  }
}
