import { execFileSync } from "node:child_process";
import { chmod, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordBuildDirectory, recordBuildInput } from "./build-inputs.mjs";
import { nativeGoEnv, nativeGoEnvironment } from "./go-toolchain.mjs";

const source = fileURLToPath(new URL("../src/native/foom-slot/", import.meta.url));

export function slotGo(args) {
  const platform = { darwin: "darwin", linux: "linux", win32: "windows" }[process.platform];
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
  if (!platform || !arch) throw new Error("Unsupported foom-slot build target");
  nativeGoEnv();
  execFileSync("go", args, {
    cwd: source,
    env: {
      ...nativeGoEnvironment(),
      CGO_ENABLED: "0",
      GOOS: platform,
      GOARCH: arch,
      GOEXPERIMENT: "",
      GOAMD64: "v1",
      GOARM64: "v8.0",
    },
    stdio: "inherit",
  });
}

// Build the small OS-only helper without cgo, downloads or third-party modules.
export async function buildSlot(directory) {
  recordBuildDirectory(source);
  for (const file of await readdir(source)) {
    if (
      file === "go.mod" ||
      file === "GO-LICENSE.txt" ||
      file.endsWith(".s") ||
      (file.endsWith(".go") && !file.endsWith("_test.go"))
    )
      recordBuildInput(join(source, file));
  }
  const output = join(directory, process.platform === "win32" ? "foom-slot.exe" : "foom-slot");
  slotGo(["build", "-trimpath", "-buildvcs=false", "-o", output, "."]);
  await chmod(output, 0o755);
  if (process.platform === "darwin") execFileSync("codesign", ["--force", "--sign", "-", output]);
  return output;
}
