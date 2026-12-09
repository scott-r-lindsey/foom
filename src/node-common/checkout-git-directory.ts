import { constants } from "node:fs";
import { open, realpath, stat as fileStat } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Read only the checkout's own Git marker, never search ancestors or trust a cache.
 * Membership and common-directory authorization still use Git in checkoutIdentity. */
export async function checkoutGitDirectory(path: string): Promise<string> {
  const marker = join(path, ".git");
  const markerMetadata = await fileStat(marker);
  if (markerMetadata.isDirectory()) return realpath(marker);
  if (!markerMetadata.isFile() || markerMetadata.size > 64 * 1024) {
    throw new Error("Invalid Git marker");
  }
  // Refuse special files before opening; recheck the descriptor in case the marker changed.
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY;
  const handle = await open(marker, flags);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 64 * 1024) throw new Error("Invalid Git marker");
    const bytes = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 64 * 1024) throw new Error("Invalid Git marker");
    const text = bytes.subarray(0, bytesRead).toString("utf8");
    if (!text.startsWith("gitdir: ") || text.includes("\0")) throw new Error("Invalid Git marker");
    const directory = text.slice(8).replace(/[\r\n]+$/u, "");
    if (!directory) throw new Error("Invalid Git marker");
    return await realpath(resolve(path, directory));
  } finally {
    await handle.close();
  }
}
