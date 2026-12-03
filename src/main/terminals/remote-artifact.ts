import { extname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { ARTIFACT_WORKER, MAX_ARTIFACT_SIZE, type ArtifactRequest } from "./remote-artifact-worker";

const digestPattern = /^[a-f0-9]{64}$/u;

type Artifact = {
  size: number;
  upload: Buffer;
  version: string;
  sha256: string;
  platform: string;
  arch: string;
};

// One upload per supported platform and architecture, keyed for replacement.
const cache = new Map<string, { key: string; artifact: Artifact }>();
let worker: Worker | undefined;
let tail = Promise.resolve();

function getWorker(): Worker {
  if (worker) return worker;
  const thread = new Worker(join(__dirname, `remote-artifact-worker${extname(__filename)}`), {
    workerData: ARTIFACT_WORKER,
    env: {},
    execArgv: [],
  });
  const retire = () => {
    if (worker === thread) worker = undefined;
  };
  thread.once("error", retire);
  thread.once("exit", retire);
  worker = thread;
  return thread;
}

function verify(request: ArtifactRequest): Promise<unknown> {
  const thread = getWorker();
  return new Promise((resolve, reject) => {
    const finish = () => {
      thread.off("message", message);
      thread.off("exit", exit);
      thread.unref();
    };
    const message = (value: unknown) => {
      finish();
      resolve(value);
    };
    const exit = () => {
      finish();
      reject(new Error("Host artifact worker stopped"));
    };
    thread.ref();
    thread.once("message", message);
    thread.once("exit", exit);
    try {
      thread.postMessage(request);
    } catch (error) {
      finish();
      reject(new Error("Host artifact worker request failed", { cause: error }));
    }
  });
}

function unpack(value: unknown): Artifact {
  if (
    !value ||
    typeof value !== "object" ||
    !("size" in value) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    value.size > MAX_ARTIFACT_SIZE ||
    !("upload" in value) ||
    !(value.upload instanceof Uint8Array) ||
    value.upload.length < 1 ||
    value.upload.length > MAX_ARTIFACT_SIZE ||
    !("version" in value) ||
    typeof value.version !== "string" ||
    !("sha256" in value) ||
    typeof value.sha256 !== "string" ||
    !digestPattern.test(value.sha256) ||
    !("platform" in value) ||
    (value.platform !== "linux" && value.platform !== "darwin") ||
    !("arch" in value) ||
    (value.arch !== "x64" && value.arch !== "arm64")
  )
    throw new Error("Invalid host artifact reply");
  return {
    size: value.size,
    upload: Buffer.from(value.upload.buffer, value.upload.byteOffset, value.upload.byteLength),
    version: value.version,
    sha256: value.sha256,
    platform: value.platform,
    arch: value.arch,
  };
}

async function read(path: string, expectedSource: string | undefined): Promise<Artifact> {
  const cached = [...cache.values()];
  const reply = await verify({ path, expectedSource, cached: cached.map(({ key }) => key) });
  if (reply && typeof reply === "object" && "error" in reply && typeof reply.error === "string")
    throw new Error(reply.error);
  if (
    !reply ||
    typeof reply !== "object" ||
    !("key" in reply) ||
    typeof reply.key !== "string" ||
    !digestPattern.test(reply.key)
  )
    throw new Error("Invalid host artifact reply");
  const { key } = reply;
  if (!("artifact" in reply)) {
    const existing = cached.find((entry) => entry.key === key);
    if (!existing) throw new Error("Invalid host artifact reply");
    return existing.artifact;
  }
  const artifact = unpack(reply.artifact);
  cache.set(`${artifact.platform}-${artifact.arch}`, { key, artifact });
  return artifact;
}

export function hostArtifact(
  path: string,
  expectedSource?: string,
  signal?: AbortSignal,
): Promise<Artifact> {
  // Every caller gets a fresh file read and content hash. Serial requests let
  // duplicates reuse the verification ahead of them, with one expansion in flight.
  const job = tail.then(() => {
    signal?.throwIfAborted();
    return read(path, expectedSource);
  });
  tail = job.then(
    () => undefined,
    () => undefined,
  );
  if (!signal) return job;
  return new Promise((resolve, reject) => {
    const abort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error("Host artifact check cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void job.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}
