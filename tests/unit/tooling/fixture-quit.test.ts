import { createContext, runInContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { acceptFixtureQuit } from "../../electron/harness.js";

function fixture(detail?: string) {
  const show = vi.fn();
  const dialog = { showMessageBox: show };
  const report = (message: string) => {
    dialog.showMessageBox({}, { message: "Unable to quit Foom", detail: message });
  };
  const quit = vi.fn(() => {
    if (detail) report(detail);
  });
  const main = createContext({ electron: { app: { quit }, dialog } });
  const click = vi.fn();
  const count = vi.fn(() => 1);
  const closed = vi.fn(() => false);
  const page = {
    url: () => "app://confirmation/confirmation.html",
    isClosed: closed,
    getByRole: () => ({ count, click }),
  };
  const focus = vi.fn(() => true);
  const browserWindow = vi.fn(() => ({ evaluate: focus, dispose: vi.fn() }));
  const windows = vi.fn(() => [page]);
  const app = {
    evaluate: (callback: () => unknown): unknown =>
      runInContext(`(${callback.toString()})(electron)`, main),
    browserWindow,
    windows,
  };
  const record = vi.fn();
  const run = () => acceptFixtureQuit(app, { record }, vi.fn());
  return { run, quit, record, show, click, count, closed, focus, browserWindow, windows, report };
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
  const { run, quit, show, record, windows } = fixture(
    "Quit was cancelled because the window reloaded. Please try again.",
  );
  windows.mockImplementation(() => {
    throw new Error("No confirmation available");
  });
  await expect(run()).rejects.toThrow("No confirmation available");
  expect(quit).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledOnce();
  expect(record).not.toHaveBeenCalled();
});

test("loss during native lookup alone cannot authorize a new quit", async () => {
  const { run, quit, click, closed, browserWindow, windows, report } = fixture();
  browserWindow.mockImplementationOnce(() => {
    closed.mockReturnValue(true);
    report("Quit was cancelled because the window reloaded. Please try again.");
    windows.mockImplementation(() => {
      throw new Error("polled again");
    });
    throw new Error("lookup lost its target");
  });
  await expect(run()).rejects.toThrow("polled again");
  expect(quit).toHaveBeenCalledOnce();
  expect(click).not.toHaveBeenCalled();
});

test("native focus errors on a live target fail immediately", async () => {
  const { run, quit, click, focus } = fixture();
  focus.mockImplementationOnce(() => {
    throw new Error("live focus failure");
  });
  await expect(run()).rejects.toThrow("live focus failure");
  expect(quit).toHaveBeenCalledOnce();
  expect(click).not.toHaveBeenCalled();
});

test("withdrawn consent is checked again after focus before input", async () => {
  const { run, quit, click, count, windows } = fixture();
  count.mockReturnValueOnce(1).mockImplementationOnce(() => {
    windows.mockImplementation(() => {
      throw new Error("polled again");
    });
    return 0;
  });
  await expect(run()).rejects.toThrow("polled again");
  expect(quit).toHaveBeenCalledOnce();
  expect(click).not.toHaveBeenCalled();
});

test("a new unavailable error after focus supersedes a stale enabled button", async () => {
  const { run, quit, click, focus, report } = fixture();
  focus.mockImplementationOnce(() => {
    report("The quit confirmation could not be shown. Please try again.");
    return true;
  });
  await run();
  expect(quit).toHaveBeenCalledTimes(2);
  expect(focus).toHaveBeenCalledTimes(2);
  expect(click).toHaveBeenCalledOnce();
});
