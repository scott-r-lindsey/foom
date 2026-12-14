import type * as childProcess from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, renameSync } from "node:fs";
import * as client from "../../../../src/main/terminals/local-inventory-client";
import { EventEmitter } from "node:events";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, duplexPair } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  localHost,
  probeLocalHost,
  withDisposableLocalHost,
} from "../../../../src/main/terminals/local-host";
import { gzipSync } from "node:zlib";
import { manageLocalSessions } from "../../../../src/main/terminals/local-inventory-client";
import { stageLocalHost } from "../../../../src/main/terminals/local-resources";
import { bootstrapKey, localDaemon } from "../../../../src/terminal-host/local-daemon";

const mocks = vi.hoisted(() => ({ lock: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  spawnSync: mocks.lock,
  spawn: mocks.spawn,
  execFile: (_file: string, _args: string[], _opts: unknown, done: () => void) => {
    done();
  },
}));
vi.mock("node-pty", () => ({ spawn: vi.fn() }));

describe.skipIf(process.platform === "win32")("detached fixture lifecycle", () => {
  let root: string;
  let socket: string;
  let discovery: string;
  let daemon: Awaited<ReturnType<typeof localDaemon>> | undefined;
  let stalledSignal: ((signal: string) => void) | undefined;
  const bytes = randomBytes(80);
  const artifact = {
    platform: process.platform,
    arch: process.arch,
    path: "",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const key = { profileId: randomBytes(16).toString("hex"), secret: randomBytes(32) };
  const start = () => localHost({ ...key, socket }, artifact);
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "lh")));
    socket = join(root, "h.sock");
    discovery = join(root, "discovery");
    artifact.path = join(root, "bundle");
    await writeFile(artifact.path, bytes);
    await writeFile(join(root, "identity"), randomBytes(32), { mode: 0o600 });
    mocks.lock.mockReset().mockReturnValue({ status: 0 });
    mocks.spawn
      .mockReset()
      .mockImplementation(
        (
          path: string,
          args: string[],
          opts: { stdio: [string, string, string, string, number] },
        ) => {
          expect(path).toMatch(/console\/foom-slot$/u);
          const executable = join(root, artifact.sha256, "foom-host");
          const desktop = args[0] === "--exec-desktop";
          expect(args).toEqual([desktop ? "--exec-desktop" : "--exec-local", executable]);
          expect(opts).toMatchObject({ env: {}, cwd: "/", detached: true });
          const [main, host] = duplexPair({ allowHalfOpen: true });
          void localDaemon(executable, host, opts.stdio[4], desktop).then(
            (started) => {
              daemon = started;
            },
            () => main.destroy(),
          );
          const child = new EventEmitter();
          return Object.assign(child, {
            exitCode: null,
            signalCode: null,
            kill(signal: string) {
              if (stalledSignal) {
                stalledSignal(signal);
                return;
              }
              expect(signal).toBe("SIGTERM");
              const current = daemon;
              if (!current) throw new Error("No daemon");
              current.terminate();
              void current.idle.then(() => {
                current.close();
                daemon = undefined;
                child.emit("close", 0);
              });
            },
            stdio: [null, null, null, main],
            unref: vi.fn(),
          });
        },
      );
  });
  afterEach(async () => {
    daemon?.close();
    daemon = undefined;
    await rm(root, { recursive: true, force: true });
  });

  test("a lost main before the first desktop lease cannot strand the host", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await localHost({ ...key, socket }, () =>
        Promise.resolve({ ...artifact, compressed: gzipSync(bytes) }),
      );
      const idle = vi.fn();
      const waiting = daemon?.idle.then(idle);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(idle).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(idle).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  test("desktop verifies compressed bytes once and reconnects before consulting the catalog", async () => {
    await expect(
      stageLocalHost(root, { ...artifact, compressed: gzipSync(randomBytes(8)) }),
    ).rejects.toThrow();
    const load = vi.fn(() => Promise.resolve({ ...artifact, compressed: gzipSync(bytes) }));
    const enrollment = { ...key, socket };
    const host = await localHost(enrollment, load);
    expect(await localHost(enrollment, load)).toEqual(host);
    expect(load).toHaveBeenCalledOnce();
    const lease = await manageLocalSessions(enrollment, host.epoch, new Set(), true);
    expect(await lease.list()).toEqual([]);
    await lease.drain();
    lease.disconnect();
    await daemon?.idle;
  });
  test("disposable scopes drain before cleanup even on failure and refuse existing resources", async () => {
    const run = vi.fn(async () => {
      expect((await lstat(socket)).isSocket()).toBe(true);
      throw new Error("fixture failure");
    });
    const scope = () => withDisposableLocalHost({ ...key, socket }, artifact, run);
    await expect(scope()).rejects.toThrow("unavailable");
    expect(mocks.spawn).not.toHaveBeenCalled();
    const bundle = await mkdtemp(join(tmpdir(), "bundle"));
    try {
      const external = join(bundle, "fixture");
      await rename(artifact.path, external);
      artifact.path = external;
      await expect(scope()).rejects.toThrow("fixture failure");
      expect(run).toHaveBeenCalledOnce();
      const resources = join(root, artifact.sha256);
      for (const path of [socket, discovery, resources])
        await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      await withDisposableLocalHost({ ...key, socket }, artifact, async () => {
        expect((await lstat(resources)).isDirectory()).toBe(true);
      });
      await expect(lstat(resources)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        withDisposableLocalHost({ ...key, socket }, artifact, async () => {
          await rename(resources, resources + ".old");
          await mkdir(resources);
        }),
      ).rejects.toThrow("unavailable");
      expect((await lstat(resources)).isDirectory()).toBe(true);
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "disposable timeout preserves files and caller failure (%s)",
    async (callerFails) => {
      const bundle = await mkdtemp(join(tmpdir(), "bundle"));
      const signals: string[] = [];
      const stopping = Promise.withResolvers<undefined>();
      const callerError = new Error("caller failed");
      try {
        const external = join(bundle, "fixture");
        await rename(artifact.path, external);
        stalledSignal = (signal) => {
          signals.push(signal);
          stopping.resolve(undefined);
        };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const scope = withDisposableLocalHost(
          { ...key, socket },
          { ...artifact, path: external },
          async () => {
            expect((await lstat(socket)).isSocket()).toBe(true);
            if (callerFails) throw callerError;
          },
        );
        const result = scope.catch((error: unknown) => error);
        await stopping.promise;
        vi.advanceTimersByTime(29_999);
        expect(signals).toEqual(["SIGTERM"]);
        vi.advanceTimersByTime(1);
        const error = await result;
        expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
        if (callerFails) {
          if (!(error instanceof AggregateError)) throw new Error("Missing combined failure");
          expect(error.errors).toEqual([callerError, new Error("Local host unavailable")]);
        } else expect(error).toEqual(new Error("Local host unavailable"));
        expect((await lstat(socket)).isSocket()).toBe(true);
        expect((await lstat(discovery)).isFile()).toBe(true);
        expect(await readFile(join(root, artifact.sha256, "foom-host"))).toEqual(bytes);
        expect((await lstat(join(root, "identity"))).isFile()).toBe(true);
      } finally {
        vi.useRealTimers();
        stalledSignal = undefined;
        await rm(bundle, { recursive: true, force: true });
      }
    },
  );

  test("termination closes admission before releasing the endpoint after idle", async () => {
    const { epoch } = await start();
    if (!daemon) throw new Error("Missing daemon");
    daemon.terminate();
    daemon.terminate();
    await daemon.idle;
    await expect(client.manageLocalSessions({ ...key, socket }, epoch, new Set())).rejects.toThrow(
      "unavailable",
    );
    expect((await lstat(socket)).isSocket()).toBe(true);
    daemon.close();
    daemon = undefined;
    await expect(lstat(socket)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(discovery)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("reattaches without the bundle, refuses foreign credentials and incompatible builds", async () => {
    const result = await start();
    expect(result.sessions).toEqual([]);
    await unlink(artifact.path);
    expect(await start()).toEqual(result);
    const data = await readFile(discovery, "utf8");
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object") throw new Error("Expected discovery");
    expect(Object.keys(value)).toEqual(["socket", "epoch", "pid", "uid", "lock", "inode"]);
    await expect(localHost({ ...key, socket, secret: randomBytes(32) }, artifact)).rejects.toThrow(
      "unavailable",
    );
    await expect(
      localHost({ ...key, socket }, artifact, new Set([artifact.sha256])),
    ).rejects.toThrow("update");
    for (const value of [
      "null",
      "{}",
      data.replace("pid", "xyz"),
      data + " ",
      data.replace("inode", "build"),
    ]) {
      await writeFile(discovery, value);
      await expect(start()).rejects.toThrow("unavailable");
    }
    await writeFile(discovery, data);
    await chmod(socket, 0o666);
    await expect(start()).rejects.toThrow("unavailable");
    await chmod(socket, 0o600);
    expect(await start()).toEqual(result);
    expect(mocks.lock).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    daemon?.close();
    daemon = undefined;
    await expect(lstat(socket)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(discovery)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([true, false])(
    "probe removes only verified stale entries under lock, socket present %s",
    async (present) => {
      expect(await probeLocalHost(socket)).toBeUndefined();
      const first = await start();
      expect(await probeLocalHost(socket)).toBe(first.epoch);
      const saved = join(root, "saved");
      const record = join(root, "record");
      if (present) await link(socket, saved);
      await link(discovery, record);
      daemon?.close();
      daemon = undefined;
      if (present) await rename(saved, socket);
      await rename(record, discovery);
      await unlink(artifact.path);
      mocks.lock.mockReturnValueOnce({ status: 1 });
      await expect(probeLocalHost(socket)).rejects.toThrow("unavailable");
      expect((await lstat(discovery)).isFile()).toBe(true);
      expect(await probeLocalHost(socket)).toBeUndefined();
      for (const path of [socket, discovery])
        await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(mocks.spawn).toHaveBeenCalledOnce();
    },
  );
  test("recovers the identical refused socket only after acquiring ownership", async () => {
    const first = await start();
    // Keep directory entries alive across close using hard links.
    const saved = join(root, "saved");
    const record = join(root, "record");
    await link(socket, saved);
    await link(discovery, record);
    daemon?.close();
    daemon = undefined;
    await rename(saved, socket);
    await rename(record, discovery);
    mocks.lock.mockReturnValueOnce({ status: 1 });
    await expect(start()).rejects.toThrow("unavailable");
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    // A byte-identical replacement during lock acquisition still loses provenance.
    mocks.lock.mockImplementationOnce(() => {
      renameSync(discovery, record);
      copyFileSync(record, discovery);
      return { status: 0 };
    });
    await expect(start()).rejects.toThrow("unavailable");
    expect(await readFile(discovery)).toEqual(await readFile(record));

    // Replace the socket after the second connection attempt, before cleanup.
    const original = client.readLocalInventory;
    const probe = vi
      .spyOn(client, "readLocalInventory")
      .mockImplementationOnce(original)
      .mockImplementationOnce(async (...args) => {
        try {
          return await original(...args);
        } finally {
          await rename(socket, saved);
          await writeFile(socket, bytes);
        }
      });
    await expect(start()).rejects.toThrow("unavailable");
    expect(await readFile(socket)).toEqual(bytes);
    probe.mockRestore();
    await rename(saved, socket);
    expect((await start()).epoch).not.toBe(first.epoch);
  });
  test("never follows a socket link or overwrites a non-socket", async () => {
    await expect(localHost({ ...key, socket: socket + ".other" }, artifact)).rejects.toThrow(
      "unavailable",
    );
    await symlink(artifact.path, socket);
    await expect(start()).rejects.toThrow("unavailable");
    await unlink(socket);
    await writeFile(socket, bytes);
    await expect(start()).rejects.toThrow("unavailable");
    expect(await readFile(socket)).toEqual(bytes);
    expect(mocks.lock).not.toHaveBeenCalled();
  });
  test("stages only verified native resources and never repairs a modified copy", async () => {
    const stage = () => stageLocalHost(root, artifact);
    await expect(stageLocalHost(root, { ...artifact, arch: "foreign" })).rejects.toThrow();
    await expect(stageLocalHost(root, { ...artifact, sha256: "a".repeat(64) })).rejects.toThrow();
    const directory = join(root, artifact.sha256);
    await symlink(root, directory);
    await expect(stage()).rejects.toThrow();
    await unlink(directory);
    const path = await stage();
    expect(await stage()).toBe(path);
    await chmod(path, 0o700);
    await expect(stage()).rejects.toThrow();
    await writeFile(path, "bad");
    await chmod(path, 0o500);
    await expect(stage()).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("bad");
    await unlink(path);
    await mkdir(path);
    await expect(stage()).rejects.toThrow();
  });
  test("a stalled bootstrap expires without a second spawn", async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const [main, host] = duplexPair({ allowHalfOpen: true });
    host.resume();
    mocks.spawn.mockImplementationOnce(() => {
      resolve(true);
      return Object.assign(new EventEmitter(), { stdio: [null, null, null, main], unref: vi.fn() });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rejected = expect(start()).rejects.toThrow("unavailable");
      await promise;
      vi.advanceTimersByTime(5000);
      await rejected;
      expect(main.destroyed).toBe(true);
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      host.destroy();
    }
  });
  test("refuses changed profile permissions, identity and replaced teardown targets", async () => {
    await chmod(root, 0o755);
    await expect(start()).rejects.toThrow("unavailable");
    await chmod(root, 0o700);
    const identity = join(root, "identity");
    await chmod(identity, 0o644);
    await expect(start()).rejects.toThrow("unavailable");
    await chmod(identity, 0o600);
    await start();
    for (const path of [socket, discovery]) {
      await rename(path, path + ".old");
      await writeFile(path, bytes);
      try {
        expect(() => daemon?.close()).toThrow("Ownership changed");
        expect(await readFile(path)).toEqual(bytes);
      } finally {
        await rename(path + ".old", path);
      }
    }
  });
  test("rejects failed readiness and refuses a disallowed launch", async () => {
    await expect(
      localHost({ ...key, socket }, artifact, new Set([artifact.sha256])),
    ).rejects.toThrow("update");
    for (const result of [null, Buffer.alloc(0), Buffer.from([2])]) {
      const [main, host] = duplexPair();
      host.resume();
      mocks.spawn.mockImplementationOnce(() => {
        host.end(result);
        return Object.assign(new EventEmitter(), {
          stdio: [null, null, null, result ? main : null],
          unref: vi.fn(),
        });
      });
      await expect(start()).rejects.toThrow("unavailable");
    }
  });
  test("recovers a lone record only with a free lock and stable ownership", async () => {
    const first = await start();
    const saved = join(root, "saved");
    await link(discovery, saved);
    daemon?.close();
    daemon = undefined;
    await rename(saved, discovery);
    const data = await readFile(discovery, "utf8");
    for (const bad of [
      data.replace(socket, socket + ".foreign"),
      data.replace("lock", "other"),
      data.replace('"inode":"', '"inode":"bad'),
      data.replace('"uid":', '"uid":9'),
    ]) {
      await writeFile(discovery, bad);
      await expect(start()).rejects.toThrow("unavailable");
      expect(await readFile(discovery, "utf8")).toBe(bad);
    }
    await writeFile(discovery, data);
    await chmod(discovery, 0o644);
    await expect(start()).rejects.toThrow("unavailable");
    await chmod(discovery, 0o600);
    expect(mocks.lock).toHaveBeenCalledTimes(1);
    mocks.lock.mockReturnValueOnce({ status: 1 });
    await expect(start()).rejects.toThrow("unavailable");
    expect(await readFile(discovery, "utf8")).toBe(data);
    mocks.lock.mockImplementationOnce(() => {
      renameSync(discovery, saved);
      copyFileSync(saved, discovery);
      return { status: 0 };
    });
    await expect(start()).rejects.toThrow("unavailable");
    expect(await readFile(discovery, "utf8")).toBe(data);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    // Restore the original record. A copy can reuse the removed socket inode.
    await rename(saved, discovery);
    expect((await start()).epoch).not.toBe(first.epoch);
  });

  test.each(["digest mismatch", "readiness failed"])(
    "cleans up a failed launch on %s",
    async (reason) => {
      const executable = await stageLocalHost(root, artifact);
      const lock = await open(join(root, "identity"), "r");
      const write = vi.fn(
        (_chunk: Buffer, _encoding: BufferEncoding, done: (err: Error) => void) => {
          done(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
        },
      );
      const pipe = new Duplex({
        allowHalfOpen: true,
        write,
        read() {
          this.push(
            Buffer.concat([
              Buffer.from(key.profileId, "hex"),
              key.secret,
              reason === "digest mismatch" ? Buffer.alloc(32) : Buffer.from(artifact.sha256, "hex"),
            ]),
          );
          this.push(null);
        },
      });
      try {
        await expect(localDaemon(executable, pipe, lock.fd)).rejects.toThrow(reason);
        expect(write).toHaveBeenCalledTimes(reason === "digest mismatch" ? 0 : 1);
        await expect(lstat(socket)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(lstat(discovery)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        pipe.destroy();
        await lock.close();
      }
    },
  );
  test("rejects short, oversized and repeated bootstrap messages", async () => {
    for (const size of [0, 48, 79, 81, 160]) {
      const [main, host] = duplexPair();
      main.end(Buffer.alloc(size));
      await expect(bootstrapKey(host)).rejects.toThrow();
    }
    await expect(localDaemon(artifact.path, duplexPair()[0], 0)).rejects.toThrow();
  });
});
