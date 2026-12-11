import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const moduleFile = new URL("../src/native/foom-slot/go.mod", import.meta.url);

export function nativeGoEnvironment() {
  return {
    ...process.env,
    GO111MODULE: "on",
    GOENV: "off",
    GOFLAGS: "",
    GOPROXY: "off",
    GOTOOLCHAIN: "local",
    GOWORK: "off",
  };
}

export function nativeGoEnv(...keys) {
  // setup-go reads the exact toolchain directive from this same file.
  const manifest = readFileSync(moduleFile, "utf8");
  const version = /^toolchain[ \t]+go(\d+\.\d+\.\d+)[ \t]*\r?$/m.exec(manifest)?.[1];
  if (!version) throw new Error("foom-slot go.mod must pin an exact Go toolchain version.");

  let output;
  try {
    output = execFileSync("go", ["env", "GOVERSION", ...keys], {
      encoding: "utf8",
      env: nativeGoEnvironment(),
    });
  } catch (error) {
    if (error?.code === "ENOENT")
      throw new Error(`foom-slot requires Go ${version}. Put that Go toolchain on PATH.`, {
        cause: error,
      });
    throw error;
  }
  const [actual, ...values] = output.trim().split(/\r?\n/);
  if (actual !== `go${version}`)
    throw new Error(
      `foom-slot requires Go ${version}. Found ${actual || "an unknown version"} on PATH.`,
    );
  return values;
}
