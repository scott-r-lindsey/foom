interface OutputStream {
  listenerCount(event: "error", listener: (error: unknown) => void): number;
  on(event: "error", listener: (error: unknown) => void): unknown;
}

function handleOutputError(error: unknown): void {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "EPIPE" || error.code === "EBADF" || error.code === "ERR_STREAM_DESTROYED")
  )
    return;
  throw error;
}

/** Keep a lost diagnostic reader from interrupting the process that wrote to it. */
export function guardStandardOutput(stdout: OutputStream, stderr: OutputStream): void {
  for (const stream of [stdout, stderr]) {
    if (!stream.listenerCount("error", handleOutputError)) stream.on("error", handleOutputError);
  }
}
