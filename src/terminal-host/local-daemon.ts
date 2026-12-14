import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, fstatSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { finished } from "node:stream/promises";
import type { Duplex } from "node:stream";
import { dirname, join } from "node:path";
import { fileIdentity } from "../shared/terminal-host-local";
import { localInventoryServer } from "./local-inventory";
import { LocalSessions } from "./local-sessions";

export async function bootstrapKey(pipe: Duplex) {
  const key = Buffer.alloc(80);
  let used = 0;
  for await (const chunk of pipe) {
    if (!Buffer.isBuffer(chunk) || used + chunk.length > key.length)
      throw new Error("Invalid bootstrap");
    used += chunk.copy(key, used);
  }
  if (used !== key.length) throw new Error("Incomplete bootstrap");
  return {
    profileId: key.toString("hex", 0, 16),
    secret: key.subarray(16, 48),
    digest: key.toString("hex", 48),
  };
}

export async function localDaemon(
  executable: string,
  pipe: Duplex,
  lockFd: number,
  desktop = false,
) {
  const directory = dirname(executable);
  const root = dirname(directory);
  const socket = join(root, "h.sock");
  const discovery = join(root, "discovery");
  const lock = fileIdentity(fstatSync(lockFd, { bigint: true }));
  const build = createHash("sha256").update(readFileSync(executable)).digest("hex");
  if (
    join(root, build, "foom-host") !== executable ||
    Buffer.byteLength(socket) > 100 ||
    fileIdentity(lstatSync(join(root, "identity"), { bigint: true })) !== lock
  )
    throw new Error("Invalid local launch");
  const { profileId, secret, digest } = await bootstrapKey(pipe);
  if (build !== digest) throw new Error("Local host digest mismatch");
  const events = new EventEmitter();
  const idle = once(events, "idle");
  const sessions = new LocalSessions(() => {
    events.emit("idle");
  });
  let published = false;
  // A main lost between readiness and the first lease must not leave an idle daemon.
  const admission = setTimeout(() => {
    sessions.terminate();
  }, 60_000);
  const server = localInventoryServer(
    sessions,
    profileId,
    secret,
    build,
    () => published,
    desktop
      ? () => {
          clearTimeout(admission);
        }
      : undefined,
  );
  secret.fill(0);
  server.listen(socket);
  await once(server, "listening");
  chmodSync(socket, 0o600);
  const inode = fileIdentity(lstatSync(socket, { bigint: true }));
  const owner = {
    socket,
    epoch: sessions.epoch,
    pid: process.pid,
    uid: process.getuid?.(),
    lock,
    inode,
  };
  writeFileSync(discovery, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  const record = fileIdentity(lstatSync(discovery, { bigint: true }));
  // Listen for errors before writing. Main may have already closed its end.
  try {
    const ready = finished(pipe);
    pipe.end(Buffer.from([1]));
    await ready;
    published = true;
  } catch {
    close();
    throw new Error("Local host readiness failed");
  }
  return {
    terminate: () => {
      sessions.terminate();
    },
    idle,
    close,
  };
  function close() {
    clearTimeout(admission);
    // Node unlinks the pathname on close. Never close over a replacement.
    if (
      fileIdentity(lstatSync(socket, { bigint: true })) !== inode ||
      fileIdentity(lstatSync(discovery, { bigint: true })) !== record
    )
      throw new Error("Ownership changed");
    server.close();
    unlinkSync(discovery);
  }
}
