import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// FOOM_REMOTE_HOST_OUTPUT controls only the finished host. Keep the instrumented
// bundle, SEA config, blob and slot binary away from ordinary host builds too.
export async function withPrivateBuilder(out, source, run) {
  const anchor = 'const temporary = join(root, "build/remote-sea");';
  assert.equal(source.split(anchor).length, 2, "Expected exactly one production SEA directory anchor");
  const temporary = await mkdtemp(join(out, "sea-"));
  try {
    const builder = join(temporary, "build-profile.mjs");
    const isolated = source.replace(anchor, () => `const temporary = ${JSON.stringify(temporary)};`);
    await writeFile(builder, isolated);
    await run(builder);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
