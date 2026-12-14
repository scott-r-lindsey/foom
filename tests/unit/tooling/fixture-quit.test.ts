import { createContext, runInContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { acceptFixtureQuit } from "../../electron/harness.js";

function fixture(detail: string) {
  const show = vi.fn();
  const dialog = { showMessageBox: show };
  const quit = vi.fn(() => {
    dialog.showMessageBox({}, { message: "Unable to quit Foom", detail });
  });
  const main = createContext({ electron: { app: { quit }, dialog } });
  const windows = vi.fn(() => {
    throw new Error("No confirmation available");
  });
  const app = {
    evaluate: (callback: () => unknown): unknown =>
      runInContext(`(${callback.toString()})(electron)`, main),
    windows,
  };
  const record = vi.fn();
  return { run: () => acceptFixtureQuit(app, { record }, vi.fn()), record, quit, show, windows };
}

test("a second presentation failure ends teardown before input and preserves both errors", async () => {
  const { run, quit, record, show, windows } = fixture(
    "The quit confirmation could not be shown. Please try again.",
  );
  await expect(run()).rejects.toThrow("could not present the replacement");
  expect(quit).toHaveBeenCalledTimes(2);
  expect(show).toHaveBeenCalledTimes(2);
  expect(record.mock.calls).toEqual([["harness:quit-confirmation-unavailable"]]);
  expect(windows).not.toHaveBeenCalled();
});

test("other quit errors do not authorize another quit request", async () => {
  const { run, quit, show, record } = fixture(
    "Quit was cancelled because the window reloaded. Please try again.",
  );
  await expect(run()).rejects.toThrow("No confirmation available");
  expect(quit).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledOnce();
  expect(record).not.toHaveBeenCalled();
});
