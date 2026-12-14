import { isLocalSessionId } from "../shared/terminal-host-local";
import { randomUUID } from "node:crypto";
import type { TerminalSpec } from "../shared/desktop";
import { localProcessGroup } from "./local-process-group";
import { TerminalManager } from "./terminal-manager";

const absenceMs = 24 * 60 * 60 * 1000;
const maxSessions = 32;
const maxTombstones = 64;
const maxSnapshot = 8 * 1024 * 1024;
const maxLiveBacklog = 262144;

type Launch = { epoch: string; id: string; generation: string };
type Exit = Launch & { code: number };
type Session = {
  launch: Launch;
  code?: number;
  view?: { token: string; pending: number; limit: number };
};
type Client = {
  exit: (exit: Exit) => void;
  // Synchronously enqueue into a bounded transport. Refusal invalidates the view.
  output: (launch: Launch, token: string, data: string) => boolean;
  dropped: (launch: Launch) => void;
};

// Pinned Unix node-pty CustomWriteStream keeps the in-flight task at
// the head until fs.write completes. Charge the full retained buffer even
// after a partial write. Unknown queue layouts must fail closed.
export function localInputFits(pty: object, data: string): boolean {
  const stream = "_writeStream" in pty && pty._writeStream;
  if (
    !stream ||
    typeof stream !== "object" ||
    !("_writeQueue" in stream) ||
    !Array.isArray(stream._writeQueue)
  )
    return false;
  const queue: unknown[] = stream._writeQueue;
  let remaining = 16 * 1024 - Buffer.byteLength(data);
  if (queue.length >= 1024) return false;
  for (const task of queue) {
    if (!task || typeof task !== "object" || !("buffer" in task) || !Buffer.isBuffer(task.buffer))
      return false;
    remaining -= task.buffer.length;
    if (remaining < 0) return false;
  }
  return remaining >= 0;
}

/** Host-internal operations behind a single authenticated app connection. */
export class LocalSessions {
  readonly epoch = randomUUID();
  private readonly sessions = new Map<string, Session>();
  private readonly exits = new Map<string, Exit & { deadline: number }>();
  private readonly manager = new TerminalManager(
    (id, code) => {
      const session = this.sessions.get(id);
      if (!session) return;
      session.code = code;
      if (this.owner) this.owner.client.exit({ ...session.launch, code });
      else if (this.deadline !== undefined) this.reap(session, code, this.deadline);
    },
    {},
    process.platform === "win32" ? undefined : localProcessGroup,
    localInputFits,
  );
  private owner?: { client: Client };
  private deadline?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private closing = false;

  constructor(private readonly onIdle: () => void) {}

  private reap({ launch }: Session, code: number, deadline: number) {
    this.manager.kill(launch.id);
    this.sessions.delete(launch.id);
    if (this.exits.size === maxTombstones) {
      for (const id of this.exits.keys()) {
        this.exits.delete(id);
        break;
      }
    }
    this.exits.set(launch.id, { ...launch, code, deadline });
  }

  private prune(now: number) {
    for (const [id, exit] of this.exits) {
      if (exit.deadline <= now) this.exits.delete(id);
    }
  }

  // Relative timers can stop during system sleep. One bounded wakeup covers
  // every retained exit and the current app absence, even across reconnects.
  private schedule() {
    clearTimeout(this.timer);
    let next = this.deadline ?? Infinity;
    for (const exit of this.exits.values()) next = Math.min(next, exit.deadline);
    if (next === Infinity) return;
    this.timer = setTimeout(
      () => {
        const now = Date.now();
        this.prune(now);
        if (this.deadline !== undefined && now >= this.deadline) this.expire();
        else {
          this.checkIdle();
          if (!this.closing) this.schedule();
        }
      },
      Math.min(60_000, Math.max(0, next - Date.now())),
    );
  }

  private checkIdle() {
    if (!this.owner && !this.sessions.size && !this.exits.size && !this.closing) {
      // A closed terminal can still have a group drain in progress.
      this.expire();
    }
  }

  private detach(session: Session) {
    delete session.view;
    this.manager.detach(session.launch.id);
  }

  private disconnect() {
    delete this.owner;
    this.deadline = Date.now() + absenceMs;
    this.schedule();
    for (const session of this.sessions.values()) {
      if (session.code === undefined) this.detach(session);
      else this.reap(session, session.code, this.deadline);
    }
    this.checkIdle();
  }

  /** Fixture signals and its lifetime limit use the same retrying native drain. */
  terminate() {
    if (!this.closing) this.expire();
  }

  private expire() {
    // Keep ownership and retry native stop failures without reopening admission.
    void this.shutdown().catch(() => {
      this.timer = setTimeout(() => {
        this.expire();
      }, 5000);
    });
  }

  private async shutdown() {
    this.closing = true;
    clearTimeout(this.timer);
    await this.manager.shutdown();
    this.sessions.clear();
    this.exits.clear();
    delete this.owner;
    this.onIdle();
  }

  /** A read-only authenticated probe never takes the lease or renews absence. */
  inventory() {
    const now = Date.now();
    if (this.closing || (this.deadline !== undefined && now >= this.deadline))
      throw new Error("Local host unavailable");
    this.prune(now);
    return [
      ...Array.from(this.sessions.values(), ({ launch, code }) => ({ ...launch, code })),
      ...Array.from(this.exits.values(), ({ epoch, id, generation, code }) => ({
        epoch,
        id,
        generation,
        code,
      })),
    ];
  }

  connect(client: Client) {
    const now = Date.now();
    if (!this.closing && this.deadline !== undefined && now >= this.deadline) this.expire();
    if (this.closing) throw new Error("Local host unavailable");
    this.prune(now);
    delete this.deadline;
    this.schedule();
    if (this.owner) for (const session of this.sessions.values()) this.detach(session);
    const owner = { client };
    this.owner = owner;
    const current = () => {
      if (this.owner !== owner || this.closing) throw new Error("Stale app connection");
    };
    const get = ({ epoch, id, generation }: Launch) => {
      current();
      const session = this.sessions.get(id);
      if (epoch !== this.epoch || !session || session.launch.generation !== generation)
        throw new Error("Unknown local launch");
      return session;
    };

    return {
      disconnect: () => {
        if (this.owner !== owner) return;
        if (!this.closing) {
          this.disconnect();
          return;
        }
        delete this.owner;
        for (const session of this.sessions.values()) this.detach(session);
      },
      inventory: () => {
        current();
        return this.inventory();
      },
      create: (id: string, spec: TerminalSpec): Launch => {
        current();
        if (!isLocalSessionId(id)) throw new Error("Invalid local session ID");
        this.prune(Date.now());
        if (this.sessions.has(id) || this.exits.has(id)) throw new Error("Duplicate terminal");
        if (this.sessions.size >= maxSessions) throw new Error("Local host session limit");
        const launch = { epoch: this.epoch, id, generation: randomUUID() };
        this.manager.create(spec, id);
        this.sessions.set(id, { launch });
        return { ...launch };
      },
      write: (launch: Launch, data: string) => {
        const session = get(launch);
        if (session.code !== undefined) throw new Error("Exited terminal");
        this.manager.write(session.launch.id, data);
      },
      stop: (launch: Launch) => this.manager.stop(get(launch).launch.id),
      resize: (launch: Launch, cols: number, rows: number) => {
        this.manager.resize(get(launch).launch.id, cols, rows);
      },
      close: (launch: Launch) => {
        const session = get(launch);
        if (session.code === undefined) throw new Error("Terminal is still running");
        this.manager.kill(session.launch.id);
        this.sessions.delete(session.launch.id);
      },
      detach: (launch: Launch) => {
        this.detach(get(launch));
      },
      attach: (launch: Launch) => {
        const session = get(launch);
        const { id } = session.launch;
        delete session.view;
        return this.manager.attach(
          id,
          (token, data) => {
            if (this.owner !== owner) return;
            const view = (session.view ??= {
              token,
              pending: 0,
              limit: data.length + maxLiveBacklog,
            });
            // The manager's consumer is this bounded queue. A stalled app loses
            // only its view, never parser progress or the underlying shell.
            this.manager.acknowledge(id, token, data.length);
            view.pending += data.length;
            if (view.pending > view.limit || !client.output({ ...session.launch }, token, data)) {
              this.detach(session);
              client.dropped({ ...session.launch });
            }
          },
          true,
          (_token, data) => data.length <= maxSnapshot,
        );
      },
      acknowledge: (launch: Launch, token: string, count: number) => {
        const view = get(launch).view;
        if (
          view?.token === token &&
          Number.isSafeInteger(count) &&
          count > 0 &&
          count <= view.pending
        ) {
          view.pending -= count;
          view.limit = Math.max(maxLiveBacklog, view.limit - count);
        }
      },
      shutdown: async () => {
        current();
        try {
          await this.shutdown();
        } catch (error) {
          if (this.owner) {
            this.closing = false;
            this.schedule();
          } else this.expire();
          throw error;
        }
      },
    };
  }
}
