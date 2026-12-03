import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";

const fake = vi.hoisted(() => ({ workers: [] as EventEmitter[] }));
vi.mock("node:worker_threads", () => ({
  parentPort: null,
  workerData: undefined,
  Worker: class extends EventEmitter {
    constructor() {
      super();
      fake.workers.push(this);
    }
    ref() {}
    unref() {}
    postMessage(request: unknown) {
      this.emit("request", request);
    }
  },
}));

async function worker() {
  await vi.waitFor(() => {
    expect(fake.workers.at(-1)?.listenerCount("message")).toBe(1);
  });
  const thread = fake.workers.at(-1);
  if (!thread) throw new Error("Worker not started");
  return thread;
}

afterEach(() => {
  fake.workers.length = 0;
  vi.resetModules();
});

const key = "a".repeat(64);
const artifact = {
  size: 3,
  upload: Uint8Array.of(1, 2, 3),
  version: "0.1.0",
  sha256: key,
  platform: "linux",
  arch: "x64",
};

test("the worker can finish for other callers after an active check cancels", async () => {
  const { hostArtifact } = await import("../../../../src/main/terminals/remote-artifact");
  const abort = new AbortController();
  const cancelled = hostArtifact("/fixture", undefined, abort.signal);
  const thread = await worker();
  const next = new Promise((resolve) => thread.once("request", resolve));
  const joining = hostArtifact("/fixture");
  abort.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  thread.emit("message", { key, artifact });
  expect(await next).toEqual({ path: "/fixture", expectedSource: undefined, cached: [key] });
  thread.emit("message", { key });
  await expect(joining).resolves.toEqual({ ...artifact, upload: Buffer.from(artifact.upload) });
});

test("a failed worker rejects its pending request and the next request starts a new worker", async () => {
  const { hostArtifact } = await import("../../../../src/main/terminals/remote-artifact");
  const first = hostArtifact("/fixture");
  const thread = await worker();
  thread.emit("error", new Error("worker error"));
  thread.emit("exit", 1);
  await expect(first).rejects.toThrow("worker stopped");

  const next = hostArtifact("/fixture");
  const replacement = await worker();
  expect(replacement).not.toBe(thread);
  replacement.emit("message", { key, artifact });
  await expect(next).resolves.toHaveProperty("size", 3);
});

test("malformed worker messages never populate the cache", async () => {
  const { hostArtifact } = await import("../../../../src/main/terminals/remote-artifact");
  for (const value of [
    null,
    42,
    {},
    { key: 2 },
    { key: "bad" },
    { key },
    { key, artifact: undefined },
    { key, artifact: false },
    ...[
      { size: undefined },
      { size: "3" },
      { size: 1.5 },
      { size: 0 },
      { size: 201 * 1024 * 1024 },
      { upload: undefined },
      { upload: "bytes" },
      { upload: new Uint8Array(0) },
      { version: undefined },
      { version: 1 },
      { sha256: undefined },
      { sha256: 1 },
      { sha256: "bad" },
      { platform: undefined },
      { platform: "win32" },
      { arch: undefined },
      { arch: "unknown" },
    ].map((patch) => ({
      key,
      artifact: Object.fromEntries(
        Object.entries({ ...artifact, ...patch }).filter(([, entry]) => entry !== undefined),
      ),
    })),
  ]) {
    const read = hostArtifact("/fixture");
    (await worker()).emit("message", value);
    await expect(read).rejects.toThrow("Invalid host artifact reply");
  }
});
