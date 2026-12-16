import type {
  LocalReader,
  LocalEffects,
  LocalReply,
  LocalRead,
} from "../../shared/terminal-host-local-policy";
import type { HostRequest, HostResponse } from "../../shared/terminal-host";
import { hostResponse } from "../../shared/terminal-host-protocol";
import { desktopBytes, desktopReplyBytes } from "../../shared/terminal-host-local";
import { constants, hkdfSync } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { connect, type TLSSocket } from "node:tls";
import {
  localChunkUnits,
  managementBytes,
  managementTimeout,
  localFrame,
  localReadFrames,
  readFrameBytes,
  inventoryIdentity,
  detachedIdentity,
  detachedMajor,
  helloLimit,
  localEpoch as uuid,
  inventoryCipher,
  inventoryHandshakeMs,
  inventoryTotalMs,
  inventoryBytes,
  inventoryRows,
  isLocalSessionId,
} from "../../shared/terminal-host-local";
import type { localEnrollment } from "./local-enrollment";

type Row = { epoch: string; id: string; generation: string; code?: number };

function refuse(): never {
  throw new Error("Local inventory unavailable");
}

export class IncompatibleHost extends Error {}
export class RefusedSocket extends Error {}

function checkHello(
  bytes: Buffer,
  blocked: ReadonlySet<string>,
  manage: boolean,
  desktop = false,
  reads = false,
  effects = false,
) {
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(body);
  if (!record(value) || Object.keys(value).length > 8 || JSON.stringify(value) !== body) refuse();
  const { major, minor, build, capabilities } = value;
  if (
    typeof major !== "number" ||
    !Number.isInteger(major) ||
    major < 1 ||
    major > 65535 ||
    typeof minor !== "number" ||
    !Number.isInteger(minor) ||
    minor < 0 ||
    minor > 65535 ||
    typeof build !== "string" ||
    !/^[a-f0-9]{64}$/u.test(build) ||
    !Array.isArray(capabilities) ||
    capabilities.length > 32 ||
    capabilities.some(
      (item: unknown) => typeof item !== "string" || !/^[a-z][a-z0-9-]{0,31}$/u.test(item),
    ) ||
    new Set(capabilities).size !== capabilities.length
  )
    refuse();
  if (major !== detachedMajor)
    throw new IncompatibleHost(
      major < detachedMajor
        ? "Local host is older. Restart it."
        : "Local host is newer. Restart it.",
    );
  if (
    (effects && !capabilities.includes("invocation-effects")) ||
    (reads && !capabilities.includes("invocation-reads")) ||
    (desktop && (!capabilities.includes("shells") || !capabilities.includes("batch"))) ||
    blocked.has(build) ||
    !capabilities.includes("inventory") ||
    (manage && (!capabilities.includes("management") || !capabilities.includes("views")))
  )
    throw new IncompatibleHost("Local host requires an update. Restart it.");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decode(bytes: Buffer, epoch: string) {
  const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(body);
  if (!record(value) || value["epoch"] !== epoch || Object.keys(value).length !== 2) refuse();
  if (JSON.stringify(value) !== body) refuse();
  return { epoch, sessions: validateRows(value["sessions"], epoch) };
}

function validateRows(rows: unknown, epoch: string) {
  if (!Array.isArray(rows) || rows.length > inventoryRows) refuse();
  const ids = new Set<string>();
  const generations = new Set<string>();
  return rows.map((row: unknown): Row => {
    if (!record(row) || row["epoch"] !== epoch) refuse();
    const { id, generation, code } = row;
    if (!isLocalSessionId(id) || ids.has(id) || !uuid(generation) || generations.has(generation))
      refuse();
    ids.add(id);
    generations.add(generation);
    if (Object.keys(row).length !== (code === undefined ? 3 : 4)) refuse();
    if (code === undefined) return { epoch, id, generation };
    if (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 255) refuse();
    return { epoch, id, generation, code };
  });
}

type Enrollment = Awaited<ReturnType<typeof localEnrollment>>;
type Detached = {
  blocked: ReadonlySet<string>;
  desktop?: boolean;
  reads?: boolean;
  effects?: boolean;
};

function open(
  enrollment: Enrollment,
  epoch: string,
  detached: Detached,
  manage: true,
): Promise<TLSSocket>;
function open(
  enrollment: Enrollment,
  epoch: string,
  detached?: Detached,
): Promise<ReturnType<typeof decode>>;
async function open(enrollment: Enrollment, epoch: string, detached?: Detached, manage = false) {
  const identity = detached ? detachedIdentity : inventoryIdentity;
  const { socket: path, profileId, secret } = enrollment;
  if (
    !uuid(epoch) ||
    !/^[a-f0-9]{32}$/u.test(profileId) ||
    secret.length !== 32 ||
    Buffer.byteLength(path) > 100
  )
    refuse();
  try {
    const psk = Buffer.from(hkdfSync("sha256", secret, profileId, identity + "/" + epoch, 32));
    const socket = connect({
      path,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      ciphers: inventoryCipher,
      ecdhCurve: "X25519",
      secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_RENEGOTIATION,
      // This suite authenticates both peers by PSK, without X.509 certificates.
      rejectUnauthorized: false,
      pskCallback: () => ({ identity, psk }),
    });
    const abort = () => {
      socket.destroy(new Error("Inventory deadline"));
    };
    const handshake = setTimeout(abort, inventoryHandshakeMs);
    const total = setTimeout(abort, inventoryTotalMs);
    let retained = false;
    try {
      const bytes = Buffer.alloc(inventoryBytes);
      let size = 0;
      await new Promise<void>((resolve, reject) => {
        let connected = false;
        socket.once("connect", () => {
          connected = true;
        });
        socket.on("error", (error: NodeJS.ErrnoException) => {
          reject(
            detached && !connected && error.code === "ECONNREFUSED"
              ? new RefusedSocket("Local host refused connection")
              : error,
          );
        });
        socket.once("close", () => {
          reject(new Error("Inventory closed"));
        });
        socket.once("secureConnect", () => {
          clearTimeout(handshake);
          const group = socket.getEphemeralKeyInfo();
          if (
            socket.getProtocol() !== "TLSv1.2" ||
            socket.getCipher().name !== inventoryCipher ||
            !group ||
            !("name" in group) ||
            group.name !== "X25519" ||
            socket.isSessionReused()
          ) {
            reject(new Error("Invalid handshake"));
            return;
          }
          const selector = manage ? (detached?.effects ? 4 : detached?.reads ? 3 : 2) : 1;
          let pending = detached;
          const receive = (chunk: Buffer) => {
            if (pending) {
              if (size + chunk.length > helloLimit) {
                reject(new Error("Oversized hello"));
                return;
              }
              size += chunk.copy(bytes, size);
              if (!chunk.includes(10)) return;
              try {
                if (chunk.indexOf(10) !== chunk.length - 1) refuse();
                checkHello(
                  bytes.subarray(0, size - 1),
                  pending.blocked,
                  manage,
                  pending.desktop,
                  pending.reads,
                  pending.effects,
                );
                size = 0;
                pending = undefined;
                socket.write(Buffer.from([selector]));
              } catch (error) {
                reject(error instanceof IncompatibleHost ? error : new Error("Invalid hello"));
              }
              return;
            }
            if (manage) {
              socket.off("data", receive);
              if (chunk[0] !== selector || (selector < 3 && chunk.length !== 1))
                reject(new Error("Invalid lease"));
              else {
                socket.pause();
                if (chunk.length > 1) socket.unshift(chunk.subarray(1));
                resolve();
              }
              return;
            }
            if (size + chunk.length > inventoryBytes) {
              socket.destroy(new Error("Inventory too large"));
              return;
            }
            size += chunk.copy(bytes, size);
          };
          socket.on("data", receive);
          socket.once("end", () => {
            if (pending || manage) reject(new Error("Missing hello"));
            else resolve();
          });
          if (!pending) socket.write(Buffer.from([1]));
        });
      });
      if (!manage) return decode(bytes.subarray(0, size), epoch);
      retained = true;
      return socket;
    } finally {
      clearTimeout(handshake);
      clearTimeout(total);
      if (!retained) socket.destroy();
    }
  } catch (error) {
    if (error instanceof IncompatibleHost || error instanceof RefusedSocket) throw error;
    // Never propagate socket paths, raw JSON or TLS diagnostics.
    return refuse();
  }
}

export function readLocalInventory(enrollment: Enrollment, epoch: string, detached?: Detached) {
  return open(enrollment, epoch, detached);
}

type Launch = Omit<Row, "code">;

export async function manageLocalSessions(
  enrollment: Enrollment,
  epoch: string,
  blocked: ReadonlySet<string>,
  desktop = false,
  reader?: LocalReader | LocalEffects,
) {
  const effects = typeof reader === "object" ? reader : undefined;
  let ready = !effects;
  const socket = await open(
    enrollment,
    epoch,
    { blocked, desktop, reads: !!reader, effects: !!effects },
    true,
  ).catch((error: unknown) => {
    effects?.disconnect();
    throw error;
  });
  const lease = client(socket, epoch, desktop, () => ready, reader);
  if (effects) {
    try {
      await effects.reconcile(epoch, await lease.list());
      ready = true;
    } catch (error) {
      lease.disconnect();
      throw error;
    }
  }
  return lease;
}

function client(
  socket: TLSSocket,
  epoch: string,
  desktop: boolean,
  ready: () => boolean,
  reader?: LocalReader | LocalEffects,
) {
  function unavailable(): never {
    throw new Error("Local management unavailable");
  }
  const reply = Buffer.alloc(desktop ? desktopReplyBytes : inventoryBytes);
  let sequence = 0;
  let nextRequest = 0;
  let pending: ((chunk: Buffer) => void) | undefined;
  const effects = typeof reader === "object" ? reader : undefined;
  const release = () => {
    socket.off("close", release);
    effects?.disconnect();
  };
  socket.once("close", release);
  const abort = () => {
    if (!socket.destroyed) release();
    socket.destroy();
  };
  function receive(chunk: Buffer) {
    if (pending) pending(chunk);
    else abort();
  }
  if (reader) {
    // A cancelled handler can outlive its response. Count it until it settles.
    let running = 0;
    const calls = new Map<number, { controller: AbortController; response?: Buffer }>();
    socket.once("close", () => {
      for (const call of calls.values()) call.controller.abort();
      calls.clear();
    });
    // Start immediately. Sequence only the bounded replies, never the work.
    function respond(seq: number, { status, body }: LocalReply) {
      const call = calls.get(seq);
      if (!call || call.response || socket.destroyed) return;
      const bytes = Buffer.from(JSON.stringify([seq, status, body]) + "\n");
      call.response =
        bytes.length <= readFrameBytes
          ? bytes
          : Buffer.from(JSON.stringify([seq, 503, { error: "unavailable" }]) + "\n");
      for (const [key, next] of calls) {
        if (!next.response) break;
        calls.delete(key);
        socket.write(next.response);
      }
    }
    const parser = localReadFrames(
      reply.length,
      (bytes) => {
        receive(Buffer.from(bytes));
      },
      (frame) => {
        const [seq, id, generation, adapter, input] = frame;
        if (
          socket.destroyed ||
          typeof seq !== "number" ||
          calls.size >= 16 ||
          socket.writableLength > desktopReplyBytes ||
          frame.length !== 5 ||
          !isLocalSessionId(id) ||
          !uuid(generation) ||
          (adapter !== "control" && adapter !== "mcp") ||
          !record(input)
        )
          unavailable();
        const controller = new AbortController();
        calls.set(seq, { controller });
        const request = { launch: { epoch, id, generation }, adapter, input } satisfies LocalRead;
        if (!ready() || running >= 16 || socket.writableNeedDrain) {
          respond(seq, { status: 503, body: { error: "unavailable" } });
          return;
        }
        running++;
        const work =
          typeof reader === "function"
            ? reader(request)
            : reader.invoke(request, controller.signal);
        void Promise.resolve(work)
          .then((response) => {
            respond(seq, response);
          })
          .finally(() => {
            running--;
          })
          .catch(() => {
            if (!controller.signal.aborted) abort();
          });
      },
      abort,
      () => ({ management: !!pending && pending !== abort, read: true }),
      effects
        ? (frame) => {
            const [, id, generation] = frame;
            if (
              frame.length === 2 &&
              typeof id === "number" &&
              id < 0 &&
              Number.isSafeInteger(id)
            ) {
              calls.get(id)?.controller.abort();
              respond(id, { status: 503, body: { error: "unavailable" } });
            } else if (frame.length === 3 && isLocalSessionId(id) && uuid(generation)) {
              void effects.expire({ epoch, id, generation }).catch(abort);
            } else unavailable();
          }
        : undefined,
    );
    socket.on("data", parser.receive);
    socket.once("close", parser.clear);
  } else socket.on("data", receive);
  socket.resume();

  async function request<T>(args: unknown[], validate: (value: unknown) => T) {
    if (socket.destroyed || pending) unavailable();
    const body = Buffer.from(JSON.stringify([sequence + 1, ...args]) + "\n");
    if (body.length > (desktop ? desktopBytes : managementBytes)) unavailable();
    sequence++;
    const timer = setTimeout(abort, managementTimeout);
    try {
      // Pace all operations together. Reject concurrent calls and unsolicited
      // bytes even while waiting for the next send slot.
      const wait = Math.ceil(nextRequest - performance.now());
      if (wait > 0) {
        pending = abort;
        await delay(wait);
      }
      const value = await new Promise<unknown>((resolve, reject) => {
        if (socket.destroyed) unavailable();
        const closed = () => {
          reject(new Error("Closed"));
        };
        socket.once("close", closed);
        const bytes = reply;
        let used = 0;
        pending = (chunk) => {
          if (used + chunk.length > bytes.length) {
            abort();
            return;
          }
          used += chunk.copy(bytes, used);
          const end = chunk.indexOf(10);
          if (end < 0) return;
          try {
            if (end !== chunk.length - 1) unavailable();
            const frame = localFrame(bytes.subarray(0, used - 1), sequence);
            if (frame.length !== 2) unavailable();
            socket.off("close", closed);
            pending = abort;
            resolve(frame[1]);
          } catch {
            abort();
          }
        };
        socket.write(body);
      });
      nextRequest = performance.now() + 20;
      if (value !== null) return validate(value);
    } catch {
      abort();
    } finally {
      pending = undefined;
      clearTimeout(timer);
    }
    return unavailable();
  }

  const target = ({ epoch: owner, id, generation }: Launch) => {
    if (owner !== epoch) unavailable();
    return [id, generation];
  };
  const success = (value: unknown) => {
    if (value !== true) unavailable();
  };
  const events = (value: unknown): HostResponse[] => {
    if (
      !Array.isArray(value) ||
      value.length > 200 ||
      !value.every(hostResponse) ||
      value.some(
        (event) =>
          !["exit", "activity", "output", "quiet", "foreground", "shell-state"].includes(
            event.type,
          ),
      )
    )
      unavailable();
    return value;
  };
  return {
    epoch,
    closed: () => socket.destroyed,
    disconnect: abort,
    drain: () => request(["drain"], success),
    directory: (launch: Launch) =>
      request(["directory", ...target(launch)], (value) => {
        if (
          typeof value !== "string" ||
          !value.startsWith("/") ||
          value.length > 4096 ||
          value.includes("\0")
        )
          unavailable();
        return value;
      }),
    poll: (views: { launch: Launch; token: string; credit: number }[]) =>
      request(
        ["poll", views.map(({ launch, token, credit }) => [...target(launch), token, credit])],
        (value) => {
          if (!Array.isArray(value) || value.length !== 2) unavailable();
          const chunks: unknown = value[1];
          if (!Array.isArray(chunks) || chunks.length !== views.length) unavailable();
          return {
            events: events(value[0]),
            chunks: chunks.map((chunk: unknown) => {
              if (chunk !== null && (typeof chunk !== "string" || chunk.length > localChunkUnits))
                unavailable();
              return chunk;
            }),
          };
        },
      ),
    paste: async (launch: Launch, text: string) =>
      (await request(["paste", ...target(launch), text], (value) => {
        if (!Array.isArray(value)) unavailable();
        const parts: unknown[] = value;
        if (parts.length === 4 && parts[0] === "refused") {
          const [, refusedBytes, pendingBytes, tasks] = parts;
          if (
            typeof refusedBytes !== "number" ||
            !Number.isInteger(refusedBytes) ||
            refusedBytes < 1 ||
            refusedBytes > Buffer.byteLength(text) ||
            typeof pendingBytes !== "number" ||
            !Number.isInteger(pendingBytes) ||
            pendingBytes < 0 ||
            pendingBytes > 16384 ||
            typeof tasks !== "number" ||
            !Number.isInteger(tasks) ||
            tasks < 1 ||
            tasks > 1024
          )
            unavailable();
          // Detached host stderr is discarded. Report only validated counts in main.
          console.warn("Local PTY input refused", { refusedBytes, pendingBytes, tasks });
          return null;
        }
        if (parts.length !== 2) unavailable();
        const [units, wait] = parts;
        if (
          typeof units !== "number" ||
          !Number.isInteger(units) ||
          units < 0 ||
          units > text.length ||
          /[\ud800-\udfff]/u.test(text.slice(0, units)) ||
          typeof wait !== "number" ||
          !Number.isInteger(wait) ||
          wait > 1000 ||
          (units === text.length ? wait !== 0 : wait < 1)
        )
          unavailable();
        return { units, wait };
      })) ?? unavailable(),
    shell: (message: Extract<HostRequest, { type: "create" }>) =>
      request(["shell", message.id, null, message], (generation): Launch => {
        if (!uuid(generation)) unavailable();
        return { epoch, id: message.id, generation };
      }),
    control: (launch: Launch, message: HostRequest) =>
      request(["control", ...target(launch), message], (value) => {
        if (message.type === "theme" || message.type === "cursor") {
          success(value);
          return { lines: [] };
        }
        const screen = message.type === "screen";
        const data = screen ? value : { lines: value };
        if (!record(data)) unavailable();
        const result = { ...data, type: "result", id: launch.id, request: message.request };
        if (
          !hostResponse(result) ||
          result.type !== "result" ||
          (screen &&
            (result.cols === undefined || result.rows === undefined || result.title === undefined))
        )
          unavailable();
        return result;
      }),
    list: () => request(["list"], (value) => validateRows(value, epoch)),
    create: (id: string, cols: number, rows: number) =>
      request(["create", id, null, cols, rows], (generation): Launch => {
        if (!uuid(generation) || !isLocalSessionId(id)) unavailable();
        return { epoch, id, generation };
      }),
    input: async (launch: Launch, data: string) =>
      request(["input", ...target(launch), data], success),
    attach: async (launch: Launch) =>
      request(["attach", ...target(launch)], (value) => {
        if (!uuid(value)) unavailable();
        return value;
      }),
    read: async (launch: Launch, token: string) =>
      request(["read", ...target(launch), token], (value) => {
        if (typeof value !== "string" || value.length > localChunkUnits) unavailable();
        return value;
      }),
    acknowledge: async (launch: Launch, token: string, count: number) =>
      request(["ack", ...target(launch), token, count], success),
    detach: async (launch: Launch, token: string) =>
      request(["detach", ...target(launch), token], success),
    resize: async (launch: Launch, cols: number, rows: number) =>
      request(["resize", ...target(launch), cols, rows], success),
    stop: async (launch: Launch) =>
      request(["stop", ...target(launch)], (value) => {
        if (typeof value !== "boolean") unavailable();
        return value;
      }),
    close: async (launch: Launch) => request(["close", ...target(launch)], success),
  };
}
