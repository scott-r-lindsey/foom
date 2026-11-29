import { chmod, glob } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordBuildDirectory } from "./build-inputs.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// Normalize the published macOS prebuilds before development launches or packaging.
export async function normalizePtyHelpers() {
  if (process.platform !== "darwin") return;
  recordBuildDirectory(join(root, "node_modules/node-pty/prebuilds"));
  for await (const helper of glob("node_modules/node-pty/prebuilds/darwin-*/spawn-helper", {
    cwd: root,
  })) {
    await chmod(join(root, helper), 0o755);
  }
}
