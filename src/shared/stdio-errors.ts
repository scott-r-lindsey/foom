type WriteCallback = (error?: Error | null) => void;

interface OutputStream {
  listenerCount(event: "error", listener: (error: Error) => void): number;
  on(event: "error", listener: (error: Error) => void): unknown;
  write(chunk: string | Uint8Array, callback?: WriteCallback): boolean;
}

function handleOutputError(this: OutputStream, error: Error): void {
  // Keep the failure visible to callers that require delivery (e.g. MCP replies).
  this.write = (
    _chunk: string | Uint8Array,
    encodingOrCallback?: string | WriteCallback,
    callback?: WriteCallback,
  ) => {
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    if (done)
      queueMicrotask(() => {
        done(error);
      });
    return true;
  };
}

/** Stop writing to a failed process output while leaving the other stream live. */
export function guardStandardOutput(stdout: OutputStream, stderr: OutputStream): void {
  for (const stream of [stdout, stderr]) {
    if (!stream.listenerCount("error", handleOutputError)) stream.on("error", handleOutputError);
  }
}
