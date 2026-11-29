import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

export async function runCapture({ cwd, launch = spawn }) {
  const child = launch(
    "python3",
    [
      "-I",
      fileURLToPath(new URL("./capture-session.py", import.meta.url)),
      "xvfb-run",
      "-a",
      "--server-args=-screen 0 1600x1000x24 -dpi 96",
      process.execPath,
      "--require",
      "./tests/helpers/setup.js",
      "--test",
      "tests/electron/product-shots.js",
    ],
    { cwd, stdio: ["pipe", "inherit", "inherit"] },
  );
  let cancellation;
  const handlers = new Map(
    ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => [
      signal,
      () => {
        cancellation ??= signal;
        child.stdin.end();
      },
    ]),
  );
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    const [code, signal] = await once(child, "exit");
    if (cancellation && code === 0) return 128 + constants.signals[cancellation];
    return code ?? 128 + constants.signals[signal];
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
}
