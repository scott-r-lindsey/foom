import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
const decode = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/main/image-decode", () => ({
  decodeImage: decode,
  decodeThemeBitmap: decode,
}));
afterEach(() => vi.unstubAllGlobals());
test("one-use decoder worker rejects nonbytes and reports decode failure without content", async () => {
  for (const input of [
    null,
    { bitmap: new Uint8Array([2]) },
    { bitmap: null },
    new Uint8Array([1]),
    new Uint8Array([2]),
  ]) {
    vi.resetModules();
    let receive: ((event: { data: unknown }) => void) | undefined;
    const port = {
      postMessage: vi.fn(),
      on: vi.fn((_name: string, fn: typeof receive) => {
        receive = fn;
      }),
    };
    vi.stubGlobal("process", {
      parentPort: port,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    decode.mockReset();
    if (input instanceof Uint8Array && input[0] === 1) decode.mockResolvedValue(input);
    else decode.mockRejectedValue(new Error("private"));
    await import("../../../../src/main/image-decode-worker");
    receive?.({ data: input });
    receive?.({ data: new Uint8Array([9]) });
    await Promise.resolve();
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(
      input instanceof Uint8Array && input[0] === 1 ? input : null,
    );
  }
});
