import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SecretCipher } from "../../shared/secret-cipher";

const limit = 4096;

function refuse(): never {
  throw new Error("Local host enrollment unavailable");
}

export async function checkACL(paths: string[]) {
  if (process.platform !== "darwin") return;
  const helper = join(__dirname, "../../console/foom-slot").replace(
    "/app.asar/",
    "/app.asar.unpacked/",
  );
  await promisify(execFile)(helper, ["--check-acl", ...paths], {
    env: {},
    timeout: 3000,
    maxBuffer: 1024,
  });
}

// Require the selected canonical profile. Only root and the current user may
// control ancestors, except for sticky temporary roots owned by either.
export async function checkProfile(profile: string) {
  if ((await realpath(profile)) !== profile) refuse();
  const paths = [];
  for (let path = profile; ; path = dirname(path)) {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      (info.uid !== process.getuid?.() && (path === profile || info.uid !== 0))
    )
      refuse();
    if (info.mode & 0o022 && (path === profile || !(info.mode & 0o1000))) refuse();
    paths.push(path);
    if (dirname(path) === path) break;
  }
  await checkACL(paths);
}

export async function loadPrivate(path: string) {
  const expected = await lstat(path);
  if (!expected.isFile()) refuse();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.dev !== expected.dev ||
      info.ino !== expected.ino ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o600 ||
      info.nlink !== 1 ||
      !info.size ||
      info.size > limit
    )
      refuse();
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) refuse();
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function enroll(profile: string, cipher: SecretCipher, directory: string) {
  if (!cipher.supported() || !cipher.available()) refuse();
  await checkProfile(profile);
  const path = join(directory, "identity");
  // Exclusive directory creation is the only first-enrollment path. A partial
  // enrollment must never silently rotate the key of a possibly live host.
  const created = await mkdir(directory, { mode: 0o700 }).then(
    () => true,
    (error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) refuse();
      return false;
    },
  );
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700)
    refuse();
  await checkACL([directory]);
  const prefix = JSON.stringify(["foom-local-v1", profile]);
  if (created) {
    const plaintext = prefix + randomBytes(16).toString("hex") + randomBytes(32).toString("hex");
    const ciphertext = cipher.encrypt(plaintext);
    if (
      !ciphertext.length ||
      ciphertext.length > limit ||
      ciphertext.includes(plaintext.slice(-64)) ||
      cipher.decrypt(ciphertext) !== plaintext
    )
      refuse();
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(ciphertext);
      await file.sync();
    } finally {
      await file.close();
    }
  }
  await checkACL([path]);
  const value = cipher.decrypt(await loadPrivate(path));
  const identity = value.slice(prefix.length);
  if (!value.startsWith(prefix) || !/^[a-f0-9]{96}$/u.test(identity)) refuse();
  return { profileId: identity.slice(0, 32), secret: Buffer.from(identity.slice(32), "hex") };
}

/** Main only, after profile selection and single-instance admission. */
export async function localEnrollment(profile: string, cipher: SecretCipher) {
  if (process.platform !== "linux" && process.platform !== "darwin") refuse();
  const directory = join(profile, "local-host");
  const socket = join(directory, "h.sock");
  if (Buffer.byteLength(socket) > 100) throw new Error("Choose a shorter local host profile path");
  try {
    return { socket, ...(await enroll(profile, cipher, directory)) };
  } catch {
    // Filesystem and keychain errors may contain sensitive details.
    return refuse();
  }
}
