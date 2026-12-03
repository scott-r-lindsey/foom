import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { MessageChannel } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { serveArtifacts } from "../../../../src/main/terminals/remote-artifact-worker";

test("the worker checks messages and returns bytes only for new verified content", async () => {
  const root = await mkdtemp(join(tmpdir(), "host-verification-"));
  const { port1, port2 } = new MessageChannel();
  serveArtifacts(port1);
  async function ask(request: unknown): Promise<unknown> {
    const reply = new Promise<unknown>((resolve) => port2.once("message", resolve));
    port2.postMessage(request);
    return reply;
  }
  try {
    const path = join(root, "foom-host");
    const bytes = Buffer.from("fixture");
    const gzip = gzipSync(bytes, { level: 1 });
    const expectedSource = "a".repeat(40);
    const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    const manifest = {
      version: "0.1.0",
      source: expectedSource,
      protocol: 3,
      platform: "darwin",
      arch: "arm64",
      size: bytes.length,
      sha256: digest(bytes),
      gzipSize: gzip.length,
      gzipSha256: digest(gzip),
    };
    await writeFile(path, bytes);
    await writeFile(`${path}.gz`, gzip);
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    const request = { path, expectedSource, cached: [] };
    for (const bad of [
      null,
      {},
      { ...request, path: 1 },
      { ...request, expectedSource: false },
      { ...request, cached: {} },
      { ...request, cached: Array<string>(5).fill("a".repeat(64)) },
      { ...request, cached: ["guess"] },
      { ...request, cached: [1] },
    ])
      expect(await ask(bad)).toEqual({ error: "Invalid host artifact request" });

    for (const artifact of [path, `${path}.gz`]) {
      const input = { ...request, path: artifact };
      const reply = await ask(input);
      expect(reply).toMatchObject({
        artifact: { size: bytes.length, upload: new Uint8Array(gzip), arch: "arm64" },
      });
      if (!reply || typeof reply !== "object" || !("key" in reply))
        throw new Error("Missing verified content key");
      expect(await ask({ ...input, cached: [reply.key] })).toEqual({ key: reply.key });
      expect(await ask({ ...input, expectedSource: "b".repeat(40), cached: [reply.key] })).toEqual({
        error: "Host artifact manifest mismatch",
      });
    }
    for (const size of [bytes.length - 1, bytes.length + 1]) {
      await writeFile(join(root, "manifest.json"), JSON.stringify({ ...manifest, size }));
      expect(await ask({ ...request, path: `${path}.gz` })).toEqual({
        error: "Host artifact manifest mismatch",
      });
    }
  } finally {
    port1.close();
    port2.close();
    await rm(root, { recursive: true, force: true });
  }
});
