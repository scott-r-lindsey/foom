import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { lstatSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boundedFile, MAX_ARTIFACT_SIZE } from "./remote-artifact-worker";
import { checkACL } from "./local-enrollment";

export type LocalArtifact = ({ path: string } | { compressed: Buffer }) & {
  sha256: string;
  platform: string;
  arch: string;
};

function refuse(): never {
  throw new Error("Invalid local host resources");
}

async function verified(path: string, expected: string) {
  const hash = createHash("sha256");
  const bytes = await boundedFile(path, MAX_ARTIFACT_SIZE, hash);
  if (hash.digest("hex") !== expected) refuse();
  return bytes;
}

// Called only with the lifetime lock held and a trusted native digest.
// Publish a complete copy once. Never repair or overwrite an existing build.
export async function stageLocalHost(root: string, artifact: LocalArtifact) {
  const { sha256, platform, arch } = artifact;
  if (platform !== process.platform || arch !== process.arch || !/^[a-f0-9]{64}$/u.test(sha256))
    refuse();
  const directory = join(root, sha256);
  const executable = join(directory, "foom-host");
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (!existing) {
    let bytes: Buffer;
    if ("compressed" in artifact) {
      bytes = await promisify(gunzip)(artifact.compressed, { maxOutputLength: MAX_ARTIFACT_SIZE });
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) refuse();
    } else bytes = await verified(artifact.path, sha256);
    const temporary = join(root, randomUUID());
    await mkdir(temporary, { mode: 0o700 });
    try {
      await writeFile(join(temporary, "foom-host"), bytes, { flag: "wx", mode: 0o500 });
      await rename(temporary, directory);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o7777) !== 0o700)
    refuse();
  const file = await lstat(executable);
  if (!file.isFile() || file.uid !== dir.uid || file.nlink !== 1 || (file.mode & 0o7777) !== 0o500)
    refuse();
  await checkACL([directory, executable]);
  await verified(executable, sha256);
  return executable;
}
