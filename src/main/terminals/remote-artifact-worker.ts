import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { finished } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";

export const ARTIFACT_WORKER = "foom-host-artifacts";
export const MAX_ARTIFACT_SIZE = 200 * 1024 * 1024;

export async function boundedFile(path: string, limit: number, hash?: Hash): Promise<Buffer> {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
  );
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size < 1 || info.size > limit)
      throw new Error("Invalid host artifact");
    const bytes = Buffer.from(new ArrayBuffer(info.size + 1));
    let used = 0;
    // Read one byte beyond stat size to detect growth. While the next read
    // fills a disjoint slice, hash only bytes returned by the previous read.
    const read = () => fd.read(bytes, used, Math.min(1024 * 1024, bytes.length - used), null);
    let pending = read();
    for (;;) {
      const { bytesRead } = await pending;
      if (!bytesRead) break;
      const start = used;
      used += bytesRead;
      if (used > info.size) break;
      pending = read();
      hash?.update(bytes.subarray(start, used));
    }
    if (used !== info.size) throw new Error("Host artifact changed");
    return bytes.subarray(0, used);
  } finally {
    await fd.close();
  }
}
export type ArtifactRequest = {
  path: string;
  expectedSource: string | undefined;
  cached: readonly string[];
};

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readArtifact({ path, expectedSource, cached }: ArtifactRequest) {
  if (!isAbsolute(path)) throw new Error("Host artifact must be absolute");
  const hash = createHash("sha256");
  const stored = await boundedFile(path, MAX_ARTIFACT_SIZE, hash);
  const compressed = path.endsWith(".gz");
  const manifest = await boundedFile(join(dirname(path), "manifest.json"), 4096);
  const storedDigest = hash.digest("hex");
  const key = createHash("sha256")
    .update(JSON.stringify([storedDigest, digest(manifest), compressed, expectedSource]))
    .digest("hex");
  if (cached.includes(key)) return { key };
  return {
    key,
    artifact: await verifyArtifact(stored, compressed, manifest, storedDigest, expectedSource),
  };
}

async function expandedDigest(stored: Buffer, expectedSize: number): Promise<string> {
  const hash = createHash("sha256");
  const stream = createGunzip({ chunkSize: 256 * 1024 });
  let size = 0;
  stream.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > expectedSize) stream.destroy(new Error("Host artifact manifest mismatch"));
    else hash.update(chunk);
  });
  const done = finished(stream, { cleanup: true });
  stream.end(stored);
  await done;
  if (size !== expectedSize) throw new Error("Host artifact manifest mismatch");
  return hash.digest("hex");
}

async function verifyArtifact(
  stored: Buffer,
  compressed: boolean,
  manifest: Buffer,
  storedDigest: string,
  expectedSource: string | undefined,
) {
  const value: unknown = JSON.parse(manifest.toString("utf8"));
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value) ||
    typeof value.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u.test(value.version) ||
    !("source" in value) ||
    typeof value.source !== "string" ||
    !/^[a-f0-9]{40}$/u.test(value.source) ||
    (expectedSource !== undefined && value.source !== expectedSource) ||
    !("sha256" in value) ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.sha256) ||
    !("protocol" in value) ||
    value.protocol !== 3 ||
    !("size" in value) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    value.size > MAX_ARTIFACT_SIZE ||
    !("platform" in value) ||
    (value.platform !== "linux" && value.platform !== "darwin") ||
    !("arch" in value) ||
    (value.arch !== "x64" && value.arch !== "arm64") ||
    (compressed &&
      (!("gzipSize" in value) ||
        value.gzipSize !== stored.length ||
        !("gzipSha256" in value) ||
        value.gzipSha256 !== storedDigest)) ||
    (!compressed && value.size !== stored.length)
  )
    throw new Error("Host artifact manifest mismatch");
  const sha256 = compressed ? await expandedDigest(stored, value.size) : storedDigest;
  if (sha256 !== value.sha256) throw new Error("Host artifact manifest mismatch");
  return {
    size: value.size,
    upload: compressed ? stored : gzipSync(stored, { level: 1 }),
    version: value.version,
    sha256: value.sha256,
    platform: value.platform,
    arch: value.arch,
  };
}

function artifactRequest(value: unknown): value is ArtifactRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    "path" in value &&
    typeof value.path === "string" &&
    "expectedSource" in value &&
    (value.expectedSource === undefined || typeof value.expectedSource === "string") &&
    "cached" in value &&
    Array.isArray(value.cached) &&
    value.cached.length <= 4 &&
    value.cached.every((key: unknown) => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key))
  );
}

export function serveArtifacts(port: MessagePort): void {
  port.on("message", (request: unknown) => {
    if (!artifactRequest(request)) {
      port.postMessage({ error: "Invalid host artifact request" });
      return;
    }
    void readArtifact(request)
      .then((result) => {
        const upload = result.artifact?.upload;
        if (!upload) {
          port.postMessage(result);
          return;
        }
        // File reads have dedicated backing storage. Copy zlib's pooled output
        // into transferable storage on this thread, without copying it in main.
        if (request.path.endsWith(".gz") && upload.buffer instanceof ArrayBuffer) {
          port.postMessage(result, [upload.buffer]);
          return;
        }
        const buffer = new ArrayBuffer(upload.length);
        const bytes = new Uint8Array(buffer);
        bytes.set(upload);
        port.postMessage({ key: result.key, artifact: { ...result.artifact, upload: bytes } }, [
          buffer,
        ]);
      })
      .catch((error: unknown) => {
        port.postMessage({
          error: error instanceof Error ? error.message : "Invalid host artifact",
        });
      });
  });
}

if (parentPort && workerData === ARTIFACT_WORKER) serveArtifacts(parentPort);
