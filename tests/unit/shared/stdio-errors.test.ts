import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { guardStandardOutput } from "../../../src/shared/stdio-errors";

test("both outputs tolerate repeated closed-reader errors and propagate other errors", () => {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  guardStandardOutput(stdout, stderr);
  guardStandardOutput(stdout, stderr);
  for (const output of [stdout, stderr]) {
    expect(output.listenerCount("error")).toBe(1);
    for (const code of ["EPIPE", "EBADF", "ERR_STREAM_DESTROYED", "EPIPE"])
      output.emit("error", Object.assign(new Error(), { code }));
    for (const value of [null, "uncoded"]) {
      try {
        output.emit("error", value);
        expect.unreachable("Expected the original value to propagate");
      } catch (error) {
        expect(error).toBe(value);
      }
    }
    for (const error of [new Error("uncoded"), Object.assign(new Error("I/O"), { code: "EIO" })])
      expect(() => output.emit("error", error)).toThrow(error);
  }
});
