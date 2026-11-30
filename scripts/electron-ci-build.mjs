import { spawnSync } from "node:child_process";
import { appendFileSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { digest } from "./remote-host-artifacts.mjs";
import { buildOutputFingerprint, readBuildFile } from "./validation-fingerprint.mjs";

function archivePath() {
  const directory = process.env.FOOM_CI_ELECTRON_BUILD_DIR;
  if (!directory || !isAbsolute(directory))
    throw new Error("FOOM_CI_ELECTRON_BUILD_DIR must be an absolute directory");
  return join(directory, "electron-build.tar.gz");
}

function tar(args) {
  const result = spawnSync("tar", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Electron build tar failed (${result.status})`);
}

function identity(revision) {
  return [revision, process.platform, process.arch, process.version];
}

export function packElectronBuild(revision) {
  const path = archivePath();
  const output = buildOutputFingerprint();
  tar(["-czf", path, "build"]);
  const receipt = {
    identity: identity(revision),
    archive: digest(readBuildFile(path)),
    output,
  };
  appendFileSync(process.env.GITHUB_OUTPUT, `electron_build_receipt=${JSON.stringify(receipt)}\n`);
}

export function unpackElectronBuild(revision) {
  const path = archivePath();
  let receipt;
  try {
    receipt = JSON.parse(process.env.FOOM_CI_ELECTRON_BUILD_RECEIPT ?? "null");
  } catch {
    throw new Error("Invalid shared Electron build receipt");
  }
  if (
    JSON.stringify(receipt?.identity) !== JSON.stringify(identity(revision)) ||
    !/^[a-f0-9]{64}$/.test(receipt.archive) ||
    !/^[a-f0-9]{64}$/.test(receipt.output)
  )
    throw new Error("Missing or mismatched shared Electron build receipt");
  if (digest(readBuildFile(path)) !== receipt.archive)
    throw new Error("Shared Electron build archive digest mismatch");
  if (lstatSync("build", { throwIfNoEntry: false }))
    throw new Error("Shared Electron build requires a clean build directory");
  // GitHub artifact downloads discard modes. The tar preserves fixture executability.
  tar(["--no-same-owner", "-xzpf", path]);
  if (buildOutputFingerprint() !== receipt.output)
    throw new Error("Shared Electron build output fingerprint mismatch");
}
