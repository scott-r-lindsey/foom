import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { withPrivateBuilder } from "./private-builder.mjs";

const source = await readFile(new URL("../../scripts/build-remote-host.mjs", import.meta.url), "utf8");

test("profile builds isolate SEA intermediates and clean up after success and failure", async (t) => {
  const out = await mkdtemp(join(tmpdir(), "profile-build-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const directories = new Set();
  const inspect = async (builder) => {
    const directory = dirname(builder);
    assert.equal(dirname(directory), out);
    assert.equal((await stat(directory)).mode & 0o077, 0);
    directories.add(directory);
    const generated = await readFile(builder, "utf8");
    assert.ok(generated.includes(`const temporary = ${JSON.stringify(directory)};`));
    assert.ok(!generated.includes("build/remote-sea"));
    for (const file of ["host.cjs", "sea.json", "host.blob"])
      assert.ok(generated.includes(`join(temporary, "${file}")`));
  };
  await withPrivateBuilder(out, source, async (first) => {
    await inspect(first);
    await assert.rejects(withPrivateBuilder(out, source, async (second) => {
      await inspect(second);
      throw new Error("fixture build failure");
    }), /fixture build failure/);
    await stat(first);
  });
  assert.equal(directories.size, 2);
  for (const directory of directories)
    await assert.rejects(stat(directory), { code: "ENOENT" });
});

test("missing or ambiguous SEA directory anchors stop before executing the builder", async () => {
  for (const invalid of [source.replace("build/remote-sea", "new-path"), source + source])
    await assert.rejects(withPrivateBuilder(tmpdir(), invalid, () => assert.fail("ran builder")),
      /exactly one production SEA directory anchor/);
});
