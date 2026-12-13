import type { TLSSocket } from "node:tls";
import {
  isLocalSessionId,
  localEpoch,
  localFrame,
  managementBytes,
  managementTimeout,
  inventoryBytes,
} from "../shared/terminal-host-local";
import type { LocalSessions } from "./local-sessions";

type App = ReturnType<LocalSessions["connect"]>;

function dimension(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= max;
}

async function execute(app: App, epoch: string, frame: unknown[]) {
  const [, op, id, generation, cols, rows] = frame;
  if (op === "list" && frame.length === 2) return app.inventory();
  if (!isLocalSessionId(id)) return null;
  if (frame.length === 6 && dimension(cols, 500) && dimension(rows, 300)) {
    if (op === "create" && generation === null) {
      // No client-selected executable, environment or startup files in the fixture.
      return app.create(id, {
        command: "/bin/sh",
        args: ["-i"],
        cwd: "/",
        replaceEnvironment: true,
        env: { PATH: "", HOME: "/" },
        cols,
        rows,
      }).generation;
    }
    if (op === "resize" && localEpoch(generation)) {
      app.resize({ epoch, id, generation }, cols, rows);
      return true;
    }
  }
  if (frame.length === 4 && localEpoch(generation)) {
    const launch = { epoch, id, generation };
    if (op === "stop") return app.stop(launch);
    if (op === "close") {
      app.close(launch);
      return true;
    }
  }
  return null;
}

// One lease, one outstanding operation. Replacing a client cannot replenish
// the host's budget or pile up pending native stops.
export function management(host: Pick<LocalSessions, "connect" | "epoch">) {
  let current: TLSSocket | undefined;
  let busy = false;
  let start = performance.now();
  let count = 0;
  function admit() {
    const now = performance.now();
    if (now - start >= 1000) {
      start = now;
      count = 0;
    }
    return ++count <= 64;
  }
  function open(socket: TLSSocket) {
    // Management clients observe exits via list and have no stream consumer.
    const discard = () => false;
    const app = host.connect({ exit: discard, output: discard, dropped: discard });
    current?.destroy();
    current = socket;
    const buffer = Buffer.alloc(managementBytes);
    let used = 0;
    let sequence = 0;
    let deadline: NodeJS.Timeout | undefined;
    const abort = () => {
      socket.destroy();
    };
    socket.once("close", () => {
      clearTimeout(deadline);
      if (current === socket) current = undefined;
      app.disconnect();
    });
    socket.on("data", (chunk: Buffer) => {
      if (current !== socket || busy || used + chunk.length > buffer.length) {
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
      void execute(app, host.epoch, frame)
        .catch(() => null)
        .then((result) => {
          busy = false;
          clearTimeout(deadline);
          deadline = undefined;
          if (current !== socket || socket.destroyed) return;
          const reply = Buffer.from(JSON.stringify([sequence, result]) + "\n");
          if (reply.length > inventoryBytes || socket.writableLength > 0) {
            abort();
            return;
          }
          socket.write(reply);
        });
    });
    socket.write(Buffer.from([2]));
  }
  return { open, admit };
}
