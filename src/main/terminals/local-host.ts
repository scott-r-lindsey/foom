import { spawn, spawnSync } from "node:child_process";
import { constants, lstatSync } from "node:fs";
import { open, readdir, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { connect } from "node:net";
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
    !record ||
    (info &&
      (!info.isSocket() ||
        info.uid !== BigInt(process.getuid?.() ?? -1) ||
        info.nlink !== 1n ||
        (info.mode & 0o7777n) !== 0o600n))
  )
    refuse();
  await checkACL(info ? [socket, path] : [path]);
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
    value.pid <= 0 ||
    !("inode" in value) ||
    typeof value.inode !== "string" ||
    !/^(0|[1-9][0-9]{0,19})\/[1-9][0-9]{0,19}$/u.test(value.inode) ||
    !value.inode.startsWith(String(record.dev) + "/") ||
    value.inode === lock ||
    value.inode === fileIdentity(record)
  )
    refuse();
  const { epoch, pid } = value;
  const owner = {
    socket,
    epoch,
    pid,
    uid: Number(record.uid),
    lock,
    inode: info ? fileIdentity(info) : value.inode,
  };
  if (!bytes.equals(Buffer.from(JSON.stringify(owner)))) refuse();
  return { epoch, pid, record: fileIdentity(record), inode: owner.inode, hasSocket: !!info };
}

function bootstrap(
  helper: string,
  executable: string,
  digest: string,
  fd: number,
  { profileId, secret }: Enrollment,
  desktop: boolean,
) {
  const child = spawn(helper, [desktop ? "--exec-desktop" : "--exec-local", executable], {
    cwd: "/",
    env: {},
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe", fd],
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const pipe = child.stdio[3];
  const ready = new Promise<void>((resolve, reject) => {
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
    pipe.end(Buffer.concat([Buffer.from(profileId, "hex"), secret, Buffer.from(digest, "hex")]));
  });
  return { child, ready, closed };
}

async function stopDisposable({ child, closed }: ReturnType<typeof bootstrap>) {
  const running = () => child.exitCode === null && child.signalCode === null;
  if (running()) child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 30_000);
  });
  try {
    const code = await Promise.race([closed, deadline]);
    if (code === undefined) {
      child.unref();
      if (running()) child.kill("SIGKILL");
    }
    if (code !== 0) refuse();
  } finally {
    clearTimeout(timer);
  }
}

type Host = Awaited<ReturnType<typeof readLocalInventory>> & { pid: number };

// A fresh-profile wrapper awaits this scope before deleting the profile.
// Never take over a discovered process or signal a PID supplied by discovery.
export async function withDisposableLocalHost(
  enrollment: Enrollment,
  artifact: LocalArtifact,
  run: (host: Host) => Promise<void>,
) {
  // Keep caller failures separate from sanitized launch/cleanup diagnostics.
  let failure: { error: unknown } | undefined;
  try {
    await launch(enrollment, artifact, new Set(), async (host) => {
      try {
        await run(host);
      } catch (error) {
        failure = { error };
      }
    });
  } catch (error) {
    if (failure)
      throw new AggregateError([failure.error, error], "Local fixture and cleanup failed", {
        cause: error,
      });
    throw error;
  }
  if (failure) throw failure.error;
}

// The caller supplies fresh main enrollment and a trusted build.
// A failed authentication, timeout or ambiguous discovery never permits spawn.
export async function localHost(
  enrollment: Enrollment,
  artifact: LocalArtifact | (() => Promise<LocalArtifact>),
  blocked: ReadonlySet<string> = new Set(),
) {
  return launch(enrollment, artifact, blocked);
}

async function launch(
  enrollment: Enrollment,
  artifact: LocalArtifact | (() => Promise<LocalArtifact>),
  blocked: ReadonlySet<string>,
  disposable?: (host: Host) => Promise<void>,
) {
  const result = await endpoint(enrollment.socket, {
    enrollment,
    artifact,
    blocked,
    ...(disposable ? { disposable } : {}),
  });
  if (!result || !("sessions" in result)) refuse();
  return result;
}

// A bare connect sends no credentials or commands. It can establish refusal
// even when safeStorage is locked. Success only identifies a candidate epoch.
async function probe(socket: string, epoch: string) {
  await new Promise<void>((resolve, reject) => {
    const stream = connect(socket);
    stream.setTimeout(3000, () => stream.destroy(new Error("Probe timeout")));
    stream.once("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ECONNREFUSED" ? new RefusedSocket() : error);
    });
    stream.once("connect", () => {
      stream.destroy();
      resolve();
    });
  });
  return { epoch };
}

export async function probeLocalHost(socket: string) {
  return (await endpoint(socket))?.epoch;
}

async function endpoint(
  socket: string,
  launchOptions?: {
    enrollment: Enrollment;
    artifact: LocalArtifact | (() => Promise<LocalArtifact>);
    blocked: ReadonlySet<string>;
    disposable?: (host: Host) => Promise<void>;
  },
) {
  try {
    const disposable = launchOptions?.disposable;
    const root = dirname(socket);
    const identity = join(root, "identity");
    if (
      socket !== join(root, "h.sock") ||
      Buffer.byteLength(socket) > 100 ||
      (launchOptions &&
        (!/^[a-f0-9]{32}$/u.test(launchOptions.enrollment.profileId) ||
          launchOptions.enrollment.secret.length !== 32))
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
      if (disposable && previous) refuse();
      if (!previous && !launchOptions) return;
      const read = async (host: NonNullable<typeof previous>) =>
        launchOptions
          ? {
              ...(await readLocalInventory(launchOptions.enrollment, host.epoch, {
                blocked: launchOptions.blocked,
              })),
              pid: host.pid,
            }
          : probe(socket, host.epoch);
      if (previous?.hasSocket) {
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
      if (disposable && (await readdir(root)).some((name) => name !== "identity")) refuse();
      const stage = async ({
        artifact,
        blocked,
        enrollment,
      }: NonNullable<typeof launchOptions>) => {
        const build = typeof artifact === "function" ? await artifact() : artifact;
        if (blocked.has(build.sha256)) throw new IncompatibleHost("Local host requires an update.");
        return { build, enrollment, blocked, executable: await stageLocalHost(root, build) };
      };
      const prepared = launchOptions && (await stage(launchOptions));
      const current = await discover(socket, id);
      if (
        JSON.stringify(previous) !== JSON.stringify(current) ||
        fileIdentity(lstatSync(identity, { bigint: true })) !== id
      )
        refuse();
      if (current?.hasSocket) {
        // Re-probe under the lock, even if the previous attempt was refused.
        try {
          return await read(current);
        } catch (error) {
          if (!(error instanceof RefusedSocket)) throw error;
        }
        if (
          fileIdentity(lstatSync(join(root, "discovery"), { bigint: true })) !== current.record ||
          fileIdentity(lstatSync(socket, { bigint: true })) !== current.inode
        )
          refuse();
        await unlink(socket);
      }
      if (current) {
        // A crash after socket removal can leave only the private record.
        const path = join(root, "discovery");
        if (
          lstatSync(socket, { throwIfNoEntry: false }) ||
          fileIdentity(lstatSync(path, { bigint: true })) !== current.record
        )
          refuse();
        await unlink(path);
      }
      if (!prepared) return;
      const { build, executable, enrollment, blocked } = prepared;
      const resources = dirname(executable);
      const staged = disposable && fileIdentity(lstatSync(resources, { bigint: true }));
      const host = bootstrap(
        helper,
        executable,
        build.sha256,
        lock.fd,
        enrollment,
        "compressed" in build,
      );
      if (!disposable) host.child.unref();
      try {
        await host.ready;
        const ready = await discover(socket, id);
        if (!ready?.hasSocket) refuse();
        const result = {
          ...(await readLocalInventory(enrollment, ready.epoch, { blocked })),
          pid: ready.pid,
        };
        await disposable?.(result);
        return result;
      } finally {
        if (disposable) {
          // Keep our shared lock until the native drain and resource removal finish.
          await stopDisposable(host);
          if (
            (await discover(socket, id)) ||
            fileIdentity(lstatSync(identity, { bigint: true })) !== id ||
            fileIdentity(lstatSync(resources, { bigint: true })) !== staged
          )
            refuse();
          await rm(resources, { recursive: true });
        }
      }
    } finally {
      await lock.close();
    }
  } catch (error) {
    if (error instanceof IncompatibleHost) throw error;
    return refuse();
  }
}
