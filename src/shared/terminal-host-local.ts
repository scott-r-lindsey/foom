export const inventoryIdentity = "foom-inventory-v1";
export const inventoryCipher = "ECDHE-PSK-CHACHA20-POLY1305";
export const inventoryBytes = 65536;
export const inventoryRows = 96;
export const inventoryHandshakeMs = 3000;
export const inventoryTotalMs = 5000;

export function isLocalSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,200}$/u.test(value);
}
