import { spawn, spawnSync } from "node:child_process";
import { constants, lstatSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileIdentity, localEpoch } from "../../shared/terminal-host-local";
import { checkProfile, checkACL, loadPrivate, type localEnrollment } from "./local-enrollment";
import { readLocalInventory, RefusedSocket, IncompatibleHost } from "./local-inventory-client";
import { stageLocalHost, type LocalArtifact } from "./local-resources";

type Enrollment = Awaited<ReturnType<typeof localEnrollment>>;
function refuse(): never {
  throw new Error("Local host unavailable");
}

async function discover(socket: string, lock: string) {
  const path = join(dirname(socket), "discovery");
  const info = lstatSync(socket, { bigint: true, throwIfNoEntry: false });
  const record = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info && !record) return;
  if (
    !info?.isSocket() ||
    info.uid !== BigInt(process.getuid?.() ?? -1) ||
    info.nlink !== 1n ||
    (info.mode & 0o7777n) !== 0o600n ||
    !record
  )
    refuse();
  await checkACL([socket, path]);
  const bytes = await loadPrivate(path);
  const value: unknown = JSON.parse(bytes.toString());
  if (
    !value ||
    typeof value !== "object" ||
    !("epoch" in value) ||
    !localEpoch(value.epoch) ||
    !("pid" in value) ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0
  )
    refuse();
  const { epoch, pid } = value;
  const owner = { socket, epoch, pid, uid: Number(info.uid), lock, inode: fileIdentity(info) };
  if (!bytes.equals(Buffer.from(JSON.stringify(owner)))) refuse();
  return { epoch, pid, record: fileIdentity(record), inode: owner.inode };
}

async function bootstrap(executable: string, fd: number, { profileId, secret }: Enrollment) {
  const child = spawn(executable, ["--local-fixture"], {
    cwd: "/",
    env: {},
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe", fd],
  });
  child.unref();
  const pipe = child.stdio[3];
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    if (!(pipe instanceof Duplex)) {
      reject(new Error("Missing bootstrap pipe"));
      return;
    }
    const timer = setTimeout(() => pipe.destroy(new Error("Startup deadline")), 5000);
    let ready = false;
    pipe.on("error", reject);
    pipe.once("close", () => {
      clearTimeout(timer);
      if (ready) resolve();
      else reject(new Error("Startup failed"));
    });
    pipe.on("data", (chunk: Buffer) => {
      if (ready || chunk.length !== 1 || chunk[0] !== 1)
        pipe.destroy(new Error("Invalid readiness"));
      else ready = true;
    });
    pipe.end(Buffer.concat([Buffer.from(profileId, "hex"), secret]));
  });
}

// Fixture only. The caller supplies fresh main enrollment and a trusted build.
// A failed authentication, timeout or ambiguous discovery never permits spawn.
export async function localHost(
  enrollment: Enrollment,
  artifact: LocalArtifact,
  blocked: ReadonlySet<string> = new Set(),
) {
  try {
    const { socket } = enrollment;
    const root = dirname(socket);
    const identity = join(root, "identity");
    if (
      socket !== join(root, "h.sock") ||
      Buffer.byteLength(socket) > 100 ||
      !/^[a-f0-9]{32}$/u.test(enrollment.profileId) ||
      enrollment.secret.length !== 32
    )
      refuse();
    await checkProfile(root);
    if ((lstatSync(root).mode & 0o7777) !== 0o700) refuse();
    await checkACL([identity]);
    const lock = await open(
      identity,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await lock.stat({ bigint: true });
      if (
        !info.isFile() ||
        info.nlink !== 1n ||
        info.uid !== BigInt(process.getuid?.() ?? -1) ||
        (info.mode & 0o7777n) !== 0o600n
      )
        refuse();
      const id = fileIdentity(info);
      const previous = await discover(socket, id);
      const read = async (host: NonNullable<typeof previous>) => ({
        ...(await readLocalInventory(enrollment, host.epoch, { blocked })),
        pid: host.pid,
      });
      if (previous) {
        try {
          return await read(previous);
        } catch (error) {
          if (!(error instanceof RefusedSocket)) throw error;
        }
      }
      const helper = join(__dirname, "../../console/foom-slot").replace(
        "/app.asar/",
        "/app.asar.unpacked/",
      );
      if (
        spawnSync(helper, ["--lock-local"], {
          env: {},
          timeout: 3000,
          stdio: ["ignore", "ignore", "ignore", lock.fd],
        }).status !== 0
      )
        refuse();
      if (blocked.has(artifact.sha256))
        throw new IncompatibleHost("Local host requires an update.");
      const executable = await stageLocalHost(root, artifact);
      const current = await discover(socket, id);
      if (
        JSON.stringify(previous) !== JSON.stringify(current) ||
        fileIdentity(lstatSync(identity, { bigint: true })) !== id
      )
        refuse();
      if (current) {
        // Re-probe under the lock, even if the previous attempt was refused.
        try {
          return await read(current);
        } catch (error) {
          if (!(error instanceof RefusedSocket)) throw error;
        }
        const path = join(root, "discovery");
        if (
          fileIdentity(lstatSync(path, { bigint: true })) !== current.record ||
          fileIdentity(lstatSync(socket, { bigint: true })) !== current.inode
        )
          refuse();
        await unlink(socket);
        await unlink(path);
      }
      await bootstrap(executable, lock.fd, enrollment);
      const ready = await discover(socket, id);
      if (!ready) refuse();
      return await read(ready);
    } finally {
      await lock.close();
    }
  } catch (error) {
    if (error instanceof IncompatibleHost) throw error;
    return refuse();
  }
}
