import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HostRequest, HostResponse } from "../../shared/terminal-host";
import type { SecretCipher } from "../../shared/secret-cipher";
import { inheritedEnvironment } from "../inherited-environment";
import { checkProfile, localEnrollment } from "./local-enrollment";
import { localHost, probeLocalHost } from "./local-host";
import { IncompatibleHost, manageLocalSessions } from "./local-inventory-client";
import { hostArtifact, remoteHostSource } from "./remote-bootstrap";

type Lease = Awaited<ReturnType<typeof manageLocalSessions>>;
type Launch = Awaited<ReturnType<Lease["shell"]>>;
type View = { view: string; token: string; pending: number; credit?: number };
type Options = {
  profile: string;
  version: string;
  cipher: SecretCipher;
  enabled: () => boolean;
  available: (value: boolean) => void;
};

export async function localShellLease({ profile, cipher, version }: Options) {
  const enrollment = await localEnrollment(profile, cipher);
  try {
    const { epoch } = await localHost(enrollment, async () => {
      const source = await remoteHostSource(join(__dirname, "../../build-metadata.json"));
      if (!source) throw new Error("Missing host catalog");
      const path = join(
        __dirname.replace("/app.asar/", "/app.asar.unpacked/"),
        "../../remote-hosts",
        process.platform + "-" + process.arch,
        "foom-host.gz",
      );
      const artifact = await hostArtifact(path, source);
      if (artifact.version !== version) throw new Error("Host version mismatch");
      return {
        platform: artifact.platform,
        arch: artifact.arch,
        sha256: artifact.sha256,
        compressed: artifact.upload,
      };
    });
    return await manageLocalSessions(enrollment, epoch, new Set(), true);
  } finally {
    enrollment.secret.fill(0);
  }
}

export class LocalDrainError extends Error {}

async function authenticate({ profile, cipher }: Options, epoch: string) {
  const enrollment = await localEnrollment(profile, cipher);
  try {
    return await manageLocalSessions(enrollment, epoch, new Set(), true);
  } finally {
    enrollment.secret.fill(0);
  }
}

/** One serial app lease per profile. Polls yield to queued human actions. */
export class LocalShells {
  private readonly launches = new Map<string, Launch>();
  private readonly views = new Map<string, View>();
  private lease?: Lease;
  private epoch?: string;
  private writes = Promise.resolve();
  private writing = 0;
  private queue = Promise.resolve();
  private queued = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private polling = false;

  constructor(
    private readonly options: Options,
    private readonly receive: (message: HostResponse) => void,
    private readonly open = localShellLease,
  ) {}

  private async discover() {
    const directory = join(this.options.profile, "local-host");
    const socket = join(directory, "h.sock");
    if (!existsSync(join(directory, "discovery")) && !existsSync(socket)) return;
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    return probeLocalHost(socket);
  }

  async initialize() {
    const { profile, cipher, available } = this.options;
    const rows = new Map<string, string | number>();
    let unresolved = true;
    try {
      const epoch = await this.discover();
      unresolved = !!epoch;
      if (
        (process.platform !== "linux" && process.platform !== "darwin") ||
        Buffer.byteLength(join(profile, "local-host", "h.sock")) > 100
      )
        throw new Error("Unsupported host");
      await checkProfile(profile);
      if (epoch) {
        this.epoch = epoch;
        const lease = (this.lease = await authenticate(this.options, epoch));
        for (const row of await lease.list()) {
          if (row.code !== undefined) {
            rows.set(row.id, row.code);
            await lease.close(row);
            continue;
          }
          rows.set(row.id, await lease.directory(row));
          this.launches.set(row.id, row);
        }
      }
      available(
        !!this.lease ||
          (cipher.supported() &&
            cipher.available() &&
            !!(await remoteHostSource(join(__dirname, "../../build-metadata.json")))),
      );
    } catch {
      available(false);
      if (unresolved) {
        this.launches.clear();
        this.disconnect();
        return null;
      }
    }
    return rows;
  }

  enabled() {
    return this.options.enabled();
  }

  // Only reacquire the lease and read inventory. Never retry PTY mutations,
  // transfer to a new epoch or repeat initial profile discovery.
  private async recoverLease(epoch: string) {
    for (const backoff of [0, 100, 300]) {
      if (backoff) await delay(backoff);
      if (this.stopped) break;
      let lease: Lease | undefined;
      try {
        lease = await authenticate(this.options, epoch);
        const rows = await lease.list();
        return { lease, rows };
      } catch (error) {
        lease?.disconnect();
        if (error instanceof IncompatibleHost) throw error;
      }
    }
    throw new Error("Local host unavailable");
  }

  private async reconnect(epoch: string) {
    this.lease?.disconnect();
    delete this.lease;
    try {
      const recovered = await this.recoverLease(epoch);
      if (this.stopped) {
        recovered.lease.disconnect();
        throw new Error("Local host disconnected");
      }
      const lease = (this.lease = recovered.lease);
      const rows = new Map(recovered.rows.map((row) => [row.id, row]));
      for (const [id, launch] of this.launches) {
        const row = rows.get(id);
        const same = row?.generation === launch.generation;
        if (!same || row.code !== undefined) {
          if (same) await lease.close(row);
          this.views.delete(id);
          this.launches.delete(id);
          this.receive({ type: "exit", id, code: same ? (row.code ?? -1) : -1 });
          continue;
        }
        const view = this.views.get(id);
        if (view) {
          view.token = await lease.attach(launch);
          view.pending = 0;
          delete view.credit;
        }
      }
      return lease;
    } catch {
      if (this.stopped) throw new Error("Local host disconnected");
      this.disconnect();
      this.options.available(false);
      for (const id of this.launches.keys()) this.receive({ type: "exit", id, code: -1 });
      this.launches.clear();
      this.views.clear();
      throw new Error("Lost local host");
    }
  }

  private async connect() {
    if (this.stopped) throw new Error("Local host unavailable");
    if (this.lease?.closed()) return this.reconnect(this.lease.epoch);
    try {
      this.lease ??= await this.open(this.options);
      this.epoch = this.lease.epoch;
      return this.lease;
    } catch {
      this.options.available(false);
      throw new Error("Local host unavailable");
    }
  }

  private run<T>(operation: () => Promise<T>) {
    if (this.queued >= 256) return Promise.reject<T>(new Error("Local host busy"));
    this.queued++;
    const result = this.queue.then(operation).finally(() => {
      this.queued--;
    });
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  start() {
    if (this.stopped || this.timer || this.polling || !this.launches.size) return;
    this.timer = setTimeout(
      () => {
        delete this.timer;
        if (this.queued) {
          void this.queue.then(() => {
            this.start();
          });
          return;
        }
        this.polling = true;
        const done = () => {
          this.polling = false;
          this.start();
        };
        void this.run(async () => {
          const lease = await this.connect();
          try {
            const selected = [];
            for (const [id, view] of this.views) {
              const launch = this.launches.get(id);
              if (launch && !view.pending)
                selected.push({ launch, view, token: view.token, credit: view.credit ?? 0 });
            }
            const { events, chunks } = await lease.poll(selected);
            for (const event of events) this.receive(event);
            for (const [index, { launch, view }] of selected.entries()) {
              delete view.credit;
              const data = chunks[index];
              if (data === null) {
                view.token = await lease.attach(launch);
              } else if (data) {
                view.pending = data.length;
                this.receive({
                  type: "data",
                  id: launch.id,
                  view: view.view,
                  token: view.token,
                  data,
                });
              }
            }
          } catch {
            if (!this.stopped) await this.reconnect(lease.epoch);
          }
        }).then(done, done);
      },
      this.views.size ? 1 : 100,
    );
  }

  // Wait outside the lease queue so a long paste never blocks output or Quit.
  private write(id: string, data: string) {
    if (this.writing >= 256) return Promise.reject(new Error("Local input busy"));
    this.writing++;
    const launch = this.launches.get(id);
    const result = this.writes
      .then(async () => {
        let offset = 0;
        while (offset < data.length) {
          let end = Math.min(offset + 16384, data.length);
          if (end < data.length && /[\ud800-\udbff]/u.test(data.charAt(end - 1))) end--;
          const { units, wait } = await this.run(async () => {
            const lease = await this.connect();
            if (!launch || launch !== this.launches.get(id)) throw new Error("Unknown shell");
            return lease.paste(launch, data.slice(offset, end));
          });
          offset += units;
          if (wait) await delay(wait);
        }
        return { lines: [] };
      })
      .finally(() => {
        this.writing--;
      });
    this.writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  request(message: HostRequest) {
    if (message.type === "write") return this.write(message.id, message.data);
    return this.run(async () => {
      const lease = await this.connect();
      const { id, type } = message;
      if (type === "create") {
        const env = { ...inheritedEnvironment(), ...message.spec.env };
        for (const key of Object.keys(env))
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) Reflect.deleteProperty(env, key);
        const launch = await lease.shell({ ...message, spec: { ...message.spec, env } });
        this.launches.set(id, launch);
        this.start();
        return { lines: [] };
      }
      const launch = this.launches.get(id);
      if (!launch && type === "kill") return { lines: [] };
      if (!launch) throw new Error("Unknown shell");
      const view = this.views.get(id);
      switch (type) {
        case "attach":
          this.views.set(id, { view: message.view, token: await lease.attach(launch), pending: 0 });
          break;
        case "detach":
          this.views.delete(id);
          if (view) await lease.detach(launch, view.token);
          break;
        case "acknowledge":
          if (view && view.token === message.token && view.pending === message.count) {
            // Return exact renderer credit with the next read. A burst of
            // acknowledgements must not put N transport frames ahead of input.
            view.credit = view.pending;
            view.pending = 0;
          }
          break;
        case "resize":
          await lease.resize(launch, message.cols, message.rows);
          break;
        case "stop":
          return { lines: [], signaled: await lease.stop(launch) };
        case "kill":
          await lease.stop(launch);
          await lease.close(launch);
          this.views.delete(id);
          this.launches.delete(id);
          break;
        case "theme":
        case "cursor":
        case "screen":
        case "tail":
          return lease.control(launch, message);
        default:
          throw new Error("Unsupported shell command");
      }
      return { lines: [] };
    });
  }

  async shutdown() {
    await this.run(async () => {
      try {
        if (!this.lease || this.lease.closed()) {
          const epoch = await this.discover();
          if (epoch) {
            if (this.epoch && this.epoch !== epoch) throw new Error("Host changed");
            this.lease = await authenticate(this.options, epoch);
          } else delete this.lease;
        }
        await this.lease?.drain();
        this.disconnect();
      } catch {
        throw new LocalDrainError("Could not stop hosted shells");
      }
    });
  }
  disconnect() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.lease?.disconnect();
    delete this.lease;
  }
}
