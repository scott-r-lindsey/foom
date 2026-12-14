export const inventoryIdentity = "foom-inventory-v1";
export const inventoryCipher = "ECDHE-PSK-CHACHA20-POLY1305";
export const inventoryBytes = 65536;
export const inventoryRows = 96;
export const inventoryHandshakeMs = 3000;
export const inventoryTotalMs = 5000;

export function isLocalSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,200}$/u.test(value);
}

export const detachedIdentity = "foom-local-v2";
export const helloLimit = 1024;
export const detachedMajor = 2;

export function localEpoch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
  );
}

export function fileIdentity(info: { dev: bigint; ino: bigint }) {
  return String(info.dev) + "/" + String(info.ino);
}

export const localChunkUnits = 8192;
export const managementBytes = 1024;
export const desktopBytes = 512 * 1024;
export const desktopReplyBytes = 8 * 1024 * 1024;
export const managementTimeout = 10_000;

export function localFrame(bytes: Uint8Array, sequence: number): unknown[] {
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const frame: unknown = JSON.parse(body);
  if (!Array.isArray(frame) || frame[0] !== sequence || JSON.stringify(frame) !== body)
    throw new Error("Invalid management frame");
  return frame;
}
