import { Console } from "node:console";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { guardStandardOutput } from "../../../src/shared/stdio-errors";

test.each(["EPIPE", "EBADF", "ERR_STREAM_DESTROYED", "EIO", "ENXIO", "EUNKNOWN"])(
  "a %s failure silences only the failed output, including subsequent console writes",
  async (code) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const failure = Object.assign(new Error("write failed"), { code });
    guardStandardOutput(stdout, stderr);
    guardStandardOutput(stdout, stderr);
    expect(stderr.listenerCount("error")).toBe(1);

    stderr.emit("error", failure);
    stderr.emit("error", failure);
    new Console(stdout, stderr).warn("discarded warning");
    expect(stderr.write("discarded")).toBe(true);
    const done = vi.fn();
    stderr.write("discarded", done);
    stderr.write("discarded", "utf8", done);
    await Promise.resolve();
    expect(done.mock.calls).toEqual([[failure], [failure]]);
    expect(stderr.read()).toBeNull();
    stdout.write("still connected");
    expect(stdout.read()).toEqual(Buffer.from("still connected"));
  },
);

test("an output failure callback runs once per failed stream without replacing the guard", () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const failed = vi.fn();
  guardStandardOutput(stdout, stderr, failed);
  guardStandardOutput(stdout, stderr, failed);
  expect(stdout.listenerCount("error")).toBe(2);
  stdout.emit("error", new Error("write failed"));
  expect(failed).toHaveBeenCalledOnce();
  const done = vi.fn();
  stdout.write("discarded", done);
  stderr.emit("error", new Error("write failed"));
  expect(failed).toHaveBeenCalledTimes(2);
});
