// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { UpdateNotices } from "../../../../src/renderer/board/update-notices";
import { setupState } from "../../../fixtures/setup";
import type { SetupState } from "../../../../src/shared/setup";

afterEach(cleanup);

function fixture(initial: Promise<SetupState>) {
  let listener: ((state: SetupState) => void) | undefined;
  const off = vi.fn();
  return {
    off,
    send: (state: SetupState) => {
      act(() => listener?.(state));
    },
    source: {
      state: () => initial,
      subscribe: (receive: (state: SetupState) => void) => {
        listener = receive;
        return off;
      },
      dismissUpdateNotice: vi.fn(() => Promise.resolve()),
      restartToUpdate: vi.fn(() => Promise.resolve()),
    },
  };
}

test("mounted notices follow setup publications without stealing focus or replaying stale reads", async () => {
  const initial = Promise.withResolvers<SetupState>();
  const { source, send, off } = fixture(initial.promise);
  const { unmount } = render(
    <>
      <input aria-label="Terminal input" />
      <UpdateNotices source={source} />
    </>,
  );
  const terminal = screen.getByRole("textbox", { name: "Terminal input" });
  terminal.focus();
  const settings = setupState();
  send({ ...settings, updates: { status: "available", runningAgents: 0 } });
  expect(screen.queryByRole("status")).toBeNull();
  send({
    ...settings,
    updates: { status: "downloaded", runningAgents: 1, readyNotice: true },
  });
  await act(() => {
    initial.resolve(settings);
    return initial.promise;
  });
  expect(document.activeElement).toBe(terminal);
  const restart = screen.getByRole("button", { name: "Restart to update · 1 running agent" });
  expect(source.restartToUpdate).not.toHaveBeenCalled();
  source.restartToUpdate.mockRejectedValueOnce(new Error("test-only details"));
  fireEvent.click(restart);
  expect((await screen.findByRole("alert")).textContent).toBe("Could not restart Foom.");
  expect(source.restartToUpdate).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss update ready prompt" }));
  expect(source.dismissUpdateNotice).toHaveBeenCalledWith("ready");
  send({ ...settings, updates: { status: "downloaded", runningAgents: 1 } });
  expect(screen.queryByRole("status")).toBeNull();
  unmount();
  expect(off).toHaveBeenCalledOnce();
});

test("the installed notice is read at mount and can be dismissed independently", async () => {
  const { source, send } = fixture(
    Promise.resolve({
      ...setupState(),
      updates: { status: "idle", runningAgents: 0, installedVersion: "1.0.1" },
    }),
  );
  render(<UpdateNotices source={source} />);
  expect((await screen.findByRole("status")).textContent).toBe("Updated to 1.0.1");
  source.dismissUpdateNotice.mockRejectedValueOnce(new Error("test-only details"));
  const dismiss = screen.getByRole("button", { name: "Dismiss installed update notice" });
  fireEvent.click(dismiss);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Could not dismiss the update notice.",
  );
  fireEvent.click(dismiss);
  expect(source.dismissUpdateNotice).toHaveBeenLastCalledWith("installed");
  send(setupState());
  expect(screen.queryByRole("status")).toBeNull();
});

test("an initial read may fail without suppressing future status changes", async () => {
  const { source, send } = fixture(Promise.reject(new Error("fixture read failure")));
  render(<UpdateNotices source={source} />);
  await act(async () => {});
  send({
    ...setupState(),
    updates: { status: "downloaded", runningAgents: 12, readyNotice: true },
  });
  expect(
    screen.getByRole("button", { name: "Restart to update · 12 running agents" }),
  ).toBeTruthy();
});
