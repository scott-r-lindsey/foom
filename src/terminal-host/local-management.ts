import type { HostResponse } from "../shared/terminal-host";
import { hostRequest } from "../shared/terminal-host-protocol";
import { desktopBytes, desktopReplyBytes } from "../shared/terminal-host-local";
import type { TLSSocket } from "node:tls";
import {
  isLocalSessionId,
  localEpoch,
  localChunkUnits,
  localFrame,
  localReadFrames,
  readFrameBytes,
  managementBytes,
  managementTimeout,
  inventoryBytes,
} from "../shared/terminal-host-local";
import type { LocalPolicy } from "./local-endpoints";
import { LocalInputFull, type LocalSessions } from "./local-sessions";

function dimension(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= max;
}

type View = { id: string; token: string; chunks: string[]; outstanding: number };

const inputBytesPerWindow = 16 * 1024;
type Budget = { input: number; attaching: number; stopping: Set<string> };

function transport(
  host: Pick<LocalSessions, "connect" | "epoch">,
  budget: Budget,
  desktop: boolean,
  remainingMs: () => number,
  policy?: LocalPolicy,
  expire?: (id: string, generation: string) => void,
) {
  const views = new Map<string, View>();
  const events = new Map<string, HostResponse>();
  const app = host.connect({
    ...(policy ? { policy } : {}),
    event: (message) => {
      if (!desktop) return;
      const key = message.type === "activity" ? "activity" : message.id + ":" + message.type;
      // Retain only the newest observation per kind. Preserve relative order.
      events.delete(key);
      events.set(key, message);
    },
    exit: ({ id, code, generation }) => {
      expire?.(id, generation);
      if (desktop) events.set(id + ":exit", { type: "exit", id, code });
    },
    dropped: ({ generation }) => {
      views.delete(generation);
    },
    output: ({ id, generation }, token, data) => {
      if (!data) return true;
      const view: View = views.get(generation) ?? { id, token, chunks: [], outstanding: 0 };
      if (view.chunks.length >= 1024) return false;
      view.chunks.push(data);
      views.set(generation, view);
      return true;
    },
  });
  const epoch = host.epoch;
  function read(view: View) {
    const next = view.chunks[0];
    if (!next) return "";
    const data = next.slice(0, localChunkUnits);
    if (data.length === next.length) view.chunks.shift();
    else view.chunks[0] = next.slice(data.length);
    view.outstanding = data.length;
    return data;
  }
  async function execute(frame: unknown[]) {
    const [, op, id, generation, arg, last] = frame;
    if (op === "list" && frame.length === 2) return app.inventory();
    if (desktop && op === "poll" && frame.length === 3 && Array.isArray(id) && id.length <= 32) {
      const requests: unknown[] = id;
      const tokens = new Set<string>();
      const selected = requests.map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 4) throw new Error("Invalid view");
        const parts: unknown[] = entry;
        const [key, owner, token, credit] = parts;
        if (!isLocalSessionId(key) || !localEpoch(owner) || !localEpoch(token) || tokens.has(owner))
          throw new Error("Invalid view");
        tokens.add(owner);
        const view = views.get(owner);
        if (view?.id !== key || view.token !== token || view.outstanding !== credit) return;
        return { view, launch: { epoch, id: key, generation: owner } };
      });
      const batch = [...events.values()];
      events.clear();
      return [
        batch,
        selected.map((entry) => {
          if (!entry) return null;
          const { view, launch } = entry;
          if (view.outstanding) {
            app.acknowledge(launch, view.token, view.outstanding);
            view.outstanding = 0;
          }
          return read(view);
        }),
      ];
    }
    if (desktop && frame.length === 2) {
      if (op === "events") {
        const batch = [...events.values()];
        events.clear();
        return batch;
      }
      if (op === "drain") {
        await app.shutdown(true);
        return true;
      }
    }
    if (!isLocalSessionId(id)) return null;
    if (
      desktop &&
      op === "shell" &&
      frame.length === 5 &&
      generation === null &&
      hostRequest(arg) &&
      arg.id === id &&
      arg.type === "create"
    ) {
      const { command, args, cwd, env, cols, rows, shellIntegration } = arg.spec;
      if (
        !shellIntegration ||
        !command.startsWith("/") ||
        !cwd.startsWith("/") ||
        args.length !== 1 ||
        args[0] !== "-l" ||
        !env ||
        Object.keys(env).some((key) => /^FOOM_/iu.test(key))
      )
        return null;
      return app.create(
        id,
        { command, args, cwd, env, cols, rows, shellIntegration, replaceEnvironment: true },
        arg,
      ).generation;
    }
    if (frame.length === 6 && dimension(arg, 500) && dimension(last, 300)) {
      if (!desktop && op === "create" && generation === null) {
        // No client-selected executable, environment or startup files in the fixture.
        return app.create(id, {
          command: "/bin/sh",
          args: ["-i"],
          cwd: "/",
          replaceEnvironment: true,
          env: { PATH: "", HOME: "/" },
          cols: arg,
          rows: last,
        }).generation;
      }
      if (op === "resize" && localEpoch(generation)) {
        app.resize({ epoch, id, generation }, arg, last);
        return true;
      }
    }
    if (localEpoch(generation)) {
      const launch = { epoch, id, generation };
      const view = views.get(generation);
      if (desktop && op === "directory" && frame.length === 4) return app.directory(launch);
      if (desktop && op === "control" && frame.length === 5 && hostRequest(arg) && arg.id === id) {
        if (arg.type === "screen") return app.screen(launch);
        if (arg.type === "tail") return app.tail(launch, arg.lines);
        if (arg.type === "theme" || arg.type === "cursor") {
          app.style(launch, arg);
          return true;
        }
      }
      if (
        desktop &&
        op === "paste" &&
        frame.length === 5 &&
        typeof arg === "string" &&
        arg &&
        arg.length <= inputBytesPerWindow &&
        !/[\ud800-\udfff]/u.test(arg)
      ) {
        // A fresh lease inherits the host's current window. Accept a whole
        // Unicode prefix and tell main exactly which suffix is still unsent.
        let bytes = 0;
        let units = 0;
        for (const scalar of arg) {
          const size = Buffer.byteLength(scalar);
          if (bytes + size > budget.input) break;
          bytes += size;
          units += scalar.length;
        }
        if (units) {
          try {
            app.write(launch, arg.slice(0, units));
          } catch (error) {
            if (error instanceof LocalInputFull)
              return ["refused", bytes, error.pendingBytes, error.tasks];
            throw error;
          }
          budget.input -= bytes;
        }
        return [units, units === arg.length ? 0 : remainingMs()];
      }
      if (
        op === "input" &&
        frame.length === 5 &&
        typeof arg === "string" &&
        arg &&
        !/[\ud800-\udfff]/u.test(arg)
      ) {
        const size = Buffer.byteLength(arg);
        if (size > (desktop ? inputBytesPerWindow : 512) || size > budget.input) return null;
        app.write(launch, arg);
        budget.input -= size;
        return true;
      }
      if (frame.length === 5 || frame.length === 6) {
        if (!view || view.id !== id || view.token !== arg) return null;
        if (op === "ack" && frame.length === 6 && view.outstanding && last === view.outstanding) {
          app.acknowledge(launch, view.token, view.outstanding);
          view.outstanding = 0;
          return true;
        }
        if (op === "detach" && frame.length === 5) {
          app.detach(launch);
          views.delete(generation);
          return true;
        }
        if (op === "read" && frame.length === 5 && !view.outstanding) {
          return read(view);
        }
        return null;
      }
      if (frame.length !== 4) return null;
      if (op === "attach" && (view || views.size < (desktop ? 32 : 4))) {
        if ((view && view.id !== id) || budget.attaching >= 8) return null;
        views.delete(generation);
        budget.attaching++;
        try {
          await app.attach(launch);
          return views.get(generation)?.token ?? null;
        } finally {
          budget.attaching--;
        }
      }
      if (op === "stop") {
        if (budget.stopping.has(generation) || budget.stopping.size >= 8) return null;
        budget.stopping.add(generation);
        try {
          return await app.stop(launch);
        } finally {
          budget.stopping.delete(generation);
        }
      }
      if (op === "close") {
        app.close(launch);
        for (const key of events.keys()) if (key.startsWith(id + ":")) events.delete(key);
        views.delete(generation);
        return true;
      }
    }
    return null;
  }

  return {
    execute,
    disconnect: () => {
      views.clear();
      app.disconnect();
    },
  };
}

function readLane(socket: TLSSocket, effects: boolean) {
  const pending = new Map<number, (reply?: Awaited<ReturnType<LocalPolicy>>) => void>();
  let sequence = 0;
  socket.once("close", () => {
    for (const finish of pending.values()) finish();
    pending.clear();
  });
  const policy: LocalPolicy = ({ launch, adapter, input, signal }) =>
    new Promise((resolve, reject) => {
      if (socket.destroyed || signal.aborted || pending.size >= 16 || socket.writableNeedDrain) {
        reject(new Error("Unavailable"));
        return;
      }
      const frame = Buffer.from(
        JSON.stringify([sequence - 1, launch.id, launch.generation, adapter, input]) + "\n",
      );
      if (frame.length > readFrameBytes) {
        reject(new Error("Unavailable"));
        return;
      }
      // Selector 4 has ordered replies behind potentially slow effects. Its HTTP
      // caller budget cancels individual calls without taking down the lease.
      const timeout = effects
        ? undefined
        : setTimeout(() => {
            socket.destroy();
          }, managementTimeout);
      const seq = --sequence;
      const cancel = () => {
        if (!socket.destroyed) socket.write(JSON.stringify([0, seq]) + "\n");
      };
      if (effects) signal.addEventListener("abort", cancel, { once: true });
      pending.set(seq, (reply) => {
        signal.removeEventListener("abort", cancel);
        clearTimeout(timeout);
        if (reply && !signal.aborted) resolve(reply);
        else reject(new Error("Unavailable"));
      });
      socket.write(frame);
    });
  function reply(frame: unknown[]) {
    const [seq, status, body] = frame;
    const finish = typeof seq === "number" && pending.get(seq);
    if (
      !finish ||
      frame.length !== 3 ||
      (status === 202 ? body !== null : !body || typeof body !== "object" || Array.isArray(body)) ||
      (status !== 200 &&
        status !== 202 &&
        status !== 400 &&
        status !== 403 &&
        !(effects && status === 404) &&
        status !== 503)
    )
      throw new Error("Invalid read reply");
    pending.delete(seq);
    finish({ status, body: body ?? undefined });
  }
  return { policy, reply, expected: (seq: number) => pending.has(seq) };
}

// Replacing a lease must not wait for the old socket's response or
// replenish host-wide admission, input or native operation budgets.
export function management(host: Pick<LocalSessions, "connect" | "epoch">, desktop = false) {
  const budget: Budget = { input: inputBytesPerWindow, attaching: 0, stopping: new Set() };
  let current: TLSSocket | undefined;
  let start = performance.now();
  let count = 0;
  function admit() {
    const now = performance.now();
    if (now - start >= 1000) {
      start = now;
      count = 0;
      budget.input = inputBytesPerWindow;
    }
    return ++count <= 64;
  }
  function open(socket: TLSSocket, reads = false, effects = false) {
    const lane = reads ? readLane(socket, effects) : undefined;
    const app = transport(
      host,
      budget,
      desktop,
      () => Math.max(1, Math.ceil(start + 1000 - performance.now())),
      lane?.policy,
      effects
        ? (id, generation) => {
            if (!socket.destroyed) socket.write(JSON.stringify([0, id, generation]) + "\n");
          }
        : undefined,
    );
    current?.destroy();
    current = socket;
    const buffer = Buffer.alloc(desktop ? desktopBytes : managementBytes);
    let used = 0;
    let sequence = 0;
    let busy = false;
    let deadline: NodeJS.Timeout | undefined;
    const abort = () => {
      socket.destroy();
    };
    socket.once("close", () => {
      clearTimeout(deadline);
      if (current === socket) current = undefined;
      app.disconnect();
    });
    function receive(chunk: Buffer) {
      if (socket.destroyed || current !== socket || busy || used + chunk.length > buffer.length) {
        abort();
        return;
      }
      deadline ??= setTimeout(abort, managementTimeout);
      used += chunk.copy(buffer, used);
      const end = chunk.indexOf(10);
      if (end < 0) return;
      if (end !== chunk.length - 1 || !admit()) {
        abort();
        return;
      }
      let frame: unknown[];
      try {
        frame = localFrame(buffer.subarray(0, used - 1), ++sequence);
      } catch {
        abort();
        return;
      }
      used = 0;
      busy = true;
      void app
        .execute(frame)
        .catch(() => null)
        .then((result) => {
          busy = false;
          clearTimeout(deadline);
          deadline = undefined;
          if (current !== socket || socket.destroyed) return;
          const reply = Buffer.from(JSON.stringify([sequence, result]) + "\n");
          if (
            reply.length > (desktop ? desktopReplyBytes : inventoryBytes) ||
            (lane ? socket.writableNeedDrain : socket.writableLength > 0)
          ) {
            abort();
            return;
          }
          if (frame[1] === "drain" && result === true) socket.end(reply);
          else socket.write(reply);
        });
    }
    if (lane) {
      const parser = localReadFrames(
        buffer.length,
        (bytes) => {
          receive(Buffer.from(bytes));
        },
        lane.reply,
        abort,
        (seq) => ({ management: !busy, read: lane.expected(seq) }),
      );
      socket.on("data", parser.receive);
      socket.once("close", parser.clear);
    } else socket.on("data", receive);
    socket.write(Buffer.from([effects ? 4 : reads ? 3 : 2]));
  }
  return { open, admit };
}
