import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HostRequest, HostResponse } from "../../shared/terminal-host";
import type { SecretCipher } from "../../shared/secret-cipher";
import { inheritedEnvironment } from "../inherited-environment";
import { checkProfile, localEnrollment } from "./local-enrollment";
import { localHost } from "./local-host";
import { manageLocalSessions } from "./local-inventory-client";
import { hostArtifact, remoteHostSource } from "./remote-bootstrap";

type Lease = Awaited<ReturnType<typeof manageLocalSessions>>;
type Launch = Awaited<ReturnType<Lease["shell"]>>;
type View = { view: string; token: string; pending: number };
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

/** One serial app lease per profile. Polls yield to queued human actions. */
export class LocalShells {
  private readonly launches = new Map<string, Launch>();
  private readonly views = new Map<string, View>();
  private lease?: Lease;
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

  async initialize() {
    const { profile, cipher, available } = this.options;
    const directory = join(profile, "local-host");
    const recovery =
      existsSync(join(directory, "discovery")) || existsSync(join(directory, "h.sock"));
    const rows = new Map<string, string | number>();
    try {
      if (
        (process.platform !== "linux" && process.platform !== "darwin") ||
        Buffer.byteLength(join(directory, "h.sock")) > 100 ||
        !cipher.supported() ||
        !cipher.available()
      )
        throw new Error("Unsupported host");
      await checkProfile(profile);

      if (recovery) {
        const lease = await this.connect();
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
        !!this.lease || !!(await remoteHostSource(join(__dirname, "../../build-metadata.json"))),
      );
    } catch {
      available(false);
      if (recovery) {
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
  private async connect() {
    try {
      this.lease ??= await this.open(this.options);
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
        this.polling = true;
        void this.run(async () => {
          const lease = await this.connect();
          for (const event of await lease.events()) this.receive(event);
          for (const [id, view] of this.views) {
            const launch = this.launches.get(id);
            if (!launch || view.pending) continue;
            try {
              const data = await lease.read(launch, view.token);
              if (data) {
                view.pending = data.length;
                this.receive({ type: "data", id, view: view.view, token: view.token, data });
              }
            } catch {
              // An overrun invalidates just this view. Resume with reset and replay.
              view.token = await lease.attach(launch);
            }
          }
        }).then(
          () => {
            this.polling = false;
            this.start();
          },
          () => {
            this.options.available(false);
            this.lease?.disconnect();
          },
        );
      },
      this.views.size ? 1 : 100,
    );
  }

  request(message: HostRequest) {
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
            // A dropped view may refuse credit. The next read must still be
            // allowed to detect the overrun and request a fresh snapshot.
            view.pending = 0;
            await lease.acknowledge(launch, view.token, message.count);
          }
          break;
        case "write":
          await lease.input(launch, message.data);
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
      // A lost transport must not prevent a confirmed Quit. Reauthenticate
      // only the original epoch, never bootstrap a replacement for shutdown.
      if (this.lease?.closed()) {
        const { profile, cipher } = this.options;
        if (!existsSync(join(profile, "local-host", "h.sock"))) return;
        const enrollment = await localEnrollment(profile, cipher);
        try {
          this.lease = await manageLocalSessions(enrollment, this.lease.epoch, new Set(), true);
        } finally {
          enrollment.secret.fill(0);
        }
      }
      await this.lease?.drain();
      this.disconnect();
    });
  }
  disconnect() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.lease?.disconnect();
  }
}
