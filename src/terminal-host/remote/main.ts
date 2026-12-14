import {
  controlErrorBody,
  formatControlError,
  readControlErrorDetails,
} from "../../shared/control-errors";
import { ControlError, isRemoteWaitCommand } from "../../shared/control-validation";
import { guardStandardOutput } from "../../shared/stdio-errors";
import { record } from "../../shared/remote-agent-protocol";
import { isSea } from "node:sea";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { checkSocket, hostSocket } from "./private-path";

// Unwritable output must not crash the host, but a command whose output fails still fails.
// The failure is sticky: a later path that finishes with status 0 cannot erase it.
let outputFailed = false;
function setExitCode(code: number): void {
  process.exitCode = outputFailed && code === 0 ? 1 : code;
}
guardStandardOutput(process.stdout, process.stderr, () => {
  outputFailed = true;
  setExitCode(Number(process.exitCode ?? 0));
});

declare const LOCAL_FIXTURE: boolean;
export async function runHost(argv: readonly string[] = process.argv): Promise<void> {
  if (
    argv.length === 3 &&
    (argv[2] === "--local" ||
      (typeof LOCAL_FIXTURE !== "undefined" && LOCAL_FIXTURE && argv[2] === "--local-fixture"))
  ) {
    process.umask(0o077);
    const startup = setTimeout(() => process.exit(1), 5000);
    const { Socket } = await import("node:net");
    const { localDaemon } = await import("../local-daemon.js");
    const { terminate, idle, close } = await localDaemon(
      process.execPath,
      new Socket({ fd: 3, allowHalfOpen: true }),
      4,
      ...(argv[2] === "--local" ? [true] : []),
    ).catch(() => process.exit(1));
    clearTimeout(startup);
    process.on("SIGTERM", terminate);
    process.on("SIGINT", terminate);
    // Retain the fixture lifetime limit, including after a lost app.
    if (argv[2] === "--local-fixture") setTimeout(terminate, 60_000);
    await idle;
    try {
      close();
    } catch {
      process.exit(1);
    }
    process.exit(0);
  }
  if (argv[2] === "--recipe" || argv[2] === "--trust-origin") {
    const { runHostRecipe, runOriginTrust } = await import("./host-recipe.js");
    void (
      argv[2] === "--recipe" ? runHostRecipe(argv.slice(3)) : runOriginTrust(argv.slice(3))
    ).then(
      (code) => {
        setExitCode(code);
      },
      () => {
        process.stderr.write("Host recipe unavailable\n");
        setExitCode(1);
      },
    );
    return;
  }
  if (argv[2] === "--stage-plugin" && argv.length === 4 && argv[3]) {
    const { stageRemotePlugin } = await import("./agent-launch.js");
    void stageRemotePlugin(argv[3], homedir())
      .then((directory) => {
        process.stdout.write(`${directory}\n`);
      })
      .catch(() => {
        process.stderr.write("Remote plugin staging unavailable\n");
        setExitCode(1);
      });
    return;
  }
  if (argv[2] === "--observe" || argv[2] === "--mcp" || argv[2] === "--cli") {
    const { observeRemote, remoteCli, remoteMcp } = await import("./agent-helper.js");
    const mode = argv[2];
    const args = argv.slice(3);
    if (mode === "--cli" && isRemoteWaitCommand(args)) {
      const value = await remoteCli(args).catch((failure: unknown) =>
        controlErrorBody(
          failure instanceof ControlError ? failure : new ControlError("unavailable"),
        ),
      );
      if (record(value) && typeof value["error"] === "string") {
        const error = value["error"];
        const body = { error, ...readControlErrorDetails(value) };
        process.stderr.write(
          `${body.reason && !args.includes("--json") ? formatControlError(body) : JSON.stringify(body)}\n`,
        );
        process.exitCode =
          error === "invalid_request"
            ? 2
            : ["unauthorized", "forbidden", "no_parent"].includes(error)
              ? 3
              : 4;
      } else {
        process.stdout.write(`${JSON.stringify(value)}\n`);
        const result = record(value) ? value["result"] : undefined;
        process.exitCode = record(result) && result["timedOut"] === true ? 5 : 0;
      }
      return;
    }
    const work =
      mode === "--observe"
        ? observeRemote(args)
        : mode === "--mcp"
          ? remoteMcp()
          : remoteCli(args).then((value) => {
              if (record(value) && typeof value["error"] === "string") {
                const message = formatControlError(value);
                const text =
                  message !== value["error"] && !args.includes("--json")
                    ? message
                    : JSON.stringify(value);
                process.stdout.write(`${text}\n`);
                setExitCode(value["error"] === "no_parent" ? 3 : 1);
              } else process.stdout.write(`${JSON.stringify(value)}\n`);
            });
    void work.catch((failure: unknown) => {
      if (mode === "--cli") {
        const body = controlErrorBody(
          failure instanceof ControlError ? failure : new ControlError("unavailable"),
        );
        process.stderr.write(
          `${body.reason && !args.includes("--json") ? formatControlError(body) : JSON.stringify(body)}\n`,
        );
      } else process.stderr.write("Remote launch request unavailable\n");
      setExitCode(1);
    });
    return;
  }
  if (argv.length !== 3 || !["--daemon", "--connect"].includes(argv[2] ?? "")) {
    process.stderr.write("Usage: foom-host --daemon|--connect\n");
    setExitCode(2);
  } else if (argv[2] === "--daemon") {
    const { serveHost } = await import("./daemon.js");
    // Only the daemon publishes build identity. The connector relays the hub hello
    // unchanged; its own executable digest never participates in negotiation.
    const build = createHash("sha256").update(readFileSync(process.execPath)).digest("hex");
    const terminalUmask = process.umask(0o077);
    const host = serveHost(build, terminalUmask);
    host.server.once("error", () => {
      setExitCode(1);
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => {
        void host.close().then(
          () => {
            setExitCode(0);
          },
          () => {
            setExitCode(1);
          },
        );
      });
  } else {
    const path = hostSocket(homedir());
    let started = false;
    let attempts = 0;
    const connect = () => {
      try {
        checkSocket(path);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      const socket = createConnection(path);
      socket.once("connect", () => {
        try {
          checkSocket(path);
        } catch {
          socket.destroy();
          setExitCode(1);
          return;
        }
        process.stdin.pipe(socket);
        socket.pipe(process.stdout);
        process.stdin.once("end", () => socket.destroy());
        process.stdout.once("error", () => socket.destroy());
      });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (
          (error.code === "ENOENT" || (started && error.code === "ECONNREFUSED")) &&
          attempts++ < 100
        ) {
          if (!started) {
            started = true;
            const env = { ...process.env };
            delete env["NODE_OPTIONS"];
            const child = spawn(process.execPath, ["--daemon"], {
              detached: true,
              stdio: "ignore",
              env,
            });
            child.on("error", () => {
              setExitCode(1);
            });
            child.unref();
          }
          setTimeout(connect, 20);
        } else {
          process.stderr.write("Unable to connect to host daemon\n");
          setExitCode(1);
        }
      });
    };
    connect();
  }
}
// The frequent relay needs only private-path checks and Node stdio/socket APIs.
// Keep PTY, discovery and helper initialization behind their selected modes.
if (isSea())
  void runHost().catch(() => {
    process.stderr.write("Host startup unavailable\n");
    setExitCode(1);
  });
