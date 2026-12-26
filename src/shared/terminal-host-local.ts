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

// Selector 3 interleaves negative read sequences with positive management
// sequences. Each direction answers reads in order, even after caller loss.
export const readFrameBytes = 264 * 1024;
export function localReadFrames(
  managementLimit: number,
  management: (bytes: Uint8Array) => void,
  read: (frame: unknown[]) => void,
  abort: () => void,
  admission: (nextRead: number) => { management: boolean; read: boolean },
  notice?: (frame: unknown[]) => void,
) {
  const bytes = new Uint8Array(Math.max(managementLimit, readFrameBytes));
  let used = 0;
  let sequence = 0;
  let allowed: ReturnType<typeof admission> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(timer);
    timer = undefined;
  }
  function receive(chunk: Uint8Array) {
    try {
      while (chunk.length) {
        // Pin both possible directions at the first byte. A partial reply
        // cannot become solicited when a later request starts.
        allowed ??= admission(sequence - 1);
        const end = chunk.indexOf(10);
        const size = end < 0 ? chunk.length : end + 1;
        bytes.set(chunk.subarray(0, size), used);
        used += size;
        const policy = used > 1 && bytes[1] === 45; // ASCII '-'
        const event = notice && used > 1 && bytes[1] === 48;
        if (
          used > (event ? managementBytes : policy ? readFrameBytes : managementLimit) ||
          (used > 1 && !event && !(policy ? allowed.read : allowed.management))
        )
          throw new Error();
        if (end < 0) {
          timer ??= setTimeout(abort, managementTimeout);
          return;
        }
        clear();
        if (event) notice(localFrame(bytes.subarray(0, used - 1), 0));
        else if (policy) read(localFrame(bytes.subarray(0, used - 1), --sequence));
        else management(bytes.subarray(0, used));
        allowed = undefined;
        used = 0;
        chunk = chunk.subarray(size);
      }
    } catch {
      clear();
      abort();
    }
  }
  return { receive, clear };
}
