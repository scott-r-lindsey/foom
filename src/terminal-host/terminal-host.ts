import { guardStandardOutput } from "../shared/stdio-errors";
import { wakeLeaseValid } from "./wake-lease";
import { TerminalManager } from "./terminal-manager";
import { hostRequest } from "../shared/terminal-host-protocol";
import type { HostResponse } from "../shared/terminal-host";

guardStandardOutput(process.stdout, process.stderr);

const port = process.parentPort;
const send = (message: HostResponse) => {
  port.postMessage(message);
};
const manager = new TerminalManager(
  (id, code) => {
    send({ type: "exit", id, code });
  },
  {
    onForeground: (id, name) => {
      send({ type: "foreground", id, name });
    },
    onEvidence: (id, evidence) => {
      send({ type: "evidence", id, evidence });
    },
    onActivity: (entries) => {
      send({ type: "activity", entries });
    },
    onOutput: (id) => {
      send({ type: "output", id });
    },
    onShellState: (id, state) => {
      send({ type: "shell-state", id, state });
    },
    onQuiet: (id) => {
      send({ type: "quiet", id });
    },
  },
);
const owned = new Set<string>();
port.on("message", (event: { data: unknown }) => {
  const message = event.data;
  if (message === "shutdown") {
    void manager
      .shutdown()
      .then(() => {
        process.exit(0);
      })
      .catch(() => {
        process.exit(1);
      });
    return;
  }
  if (!hostRequest(message)) return;
  const { id, request } = message;
  // Liveness never waits on a terminal's parser, PTY or shutdown barrier.
  if (message.type === "ping") {
    send({ type: "pong", id, request });
    return;
  }
  void (async () => {
    let lines: string[] = [];
    let title: string | undefined;
    let signaled: boolean | undefined;
    let size: { cols: number; rows: number } | undefined;
    if (message.type === "shutdown") {
      await manager.shutdown();
      owned.clear();
    } else if (message.type === "create") {
      if (owned.has(id)) throw new Error("Duplicate terminal");
      manager.create(message.spec, id, message.theme ?? message.dark, message.cursor);
      owned.add(id);
    } else {
      if (!owned.has(id)) {
        send({ type: "error", id, request, reason: "unknown-terminal" });
        return;
      }
      switch (message.type) {
        case "cursor":
          manager.setCursor(id, message.cursor);
          break;
        case "theme":
          manager.setTheme(id, message.theme ?? message.dark);
          break;
        case "attach":
          await manager.attach(
            id,
            (token, data, cursorBlink) => {
              send({
                type: "data",
                id,
                view: message.view,
                token,
                data,
                ...(cursorBlink === undefined ? {} : { cursorBlink }),
              });
            },
            true,
          );
          break;
        case "detach":
          manager.detach(id);
          break;
        case "stop":
          signaled = await manager.stop(id);
          break;
        case "kill":
          manager.kill(id);
          owned.delete(id);
          break;
        case "wake-input":
          signaled = await manager.wakeInput(id, message.input, () =>
            wakeLeaseValid(message.guard),
          );
          break;
        case "child-input":
          manager.childInput(id, message.input);
          break;
        case "write":
          manager.write(id, message.data);
          break;
        case "resize":
          manager.resize(id, message.cols, message.rows);
          break;
        case "acknowledge":
          manager.acknowledge(id, message.token, message.count);
          break;
        case "screen": {
          const screen = await manager.screen(id);
          lines = screen.lines;
          title = screen.title;
          size = { cols: screen.cols, rows: screen.rows };
          break;
        }
        case "tail":
          lines = await manager.tail(id, message.lines);
          break;
      }
    }
    send({
      type: "result",
      id,
      request,
      lines,
      ...(signaled === undefined ? {} : { signaled }),
      ...(title === undefined ? {} : { title }),
      ...size,
    });
  })().catch(() => {
    send({ type: "error", id, request });
  });
});
process.once("exit", () => {
  manager.dispose();
});
