import { expect, test, vi } from "vitest";
import { attachGitLabTokens } from "../../../../src/main/setup/forge-token-ipc";
import type { WindowIpc } from "../../../../src/main/window/window-ipc";

test("Settings token routes check arguments and live permission, then dispose", async () => {
  const handlers = new Map<string, Parameters<WindowIpc["handle"]>[1]>();
  const ipc: WindowIpc = {
    handle: (channel, handler) => {
      handlers.set(channel, handler);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  const host = "gitlab.example";
  const token = "fixture_" + "x".repeat(30);
  const forge = {
    gitLabTokenState: vi.fn(() => ({ present: true, rejected: false })),
    saveGitLabToken: vi.fn((_, __, allowed: () => boolean) =>
      Promise.resolve(allowed() ? ("success" as const) : ("invalid" as const)),
    ),
    removeGitLabToken: vi.fn(() => Promise.resolve()),
  };
  let allowed = true;
  const track = vi.fn();
  const dispose = attachGitLabTokens(
    ipc,
    forge,
    () => allowed,
    (work) => {
      track();
      return work();
    },
  );
  const invoke = (command: string, ...args: unknown[]) => {
    const handler = handlers.get(`gitlab-token:${command}`);
    if (!handler) throw new Error("Missing handler");
    // Authentication of the sender frame belongs to WindowIpcRouter.
    const result: unknown = Reflect.apply(handler, undefined, [undefined, ...args]);
    return result;
  };
  expect(invoke("state", host)).toEqual({ present: true, rejected: false });
  expect(await invoke("save", host, token)).toBe("success");
  expect(forge.saveGitLabToken).toHaveBeenCalledWith(host, token, expect.any(Function));
  expect(await invoke("remove", host)).toBeUndefined();
  expect(track).toHaveBeenCalledTimes(2);
  expect(() => invoke("remove", host, "unexpected")).toThrow();
  allowed = false;
  expect(() => invoke("state", host)).toThrow();
  expect(forge.saveGitLabToken.mock.calls[0]?.[2]()).toBe(false);
  dispose();
  expect(handlers.size).toBe(0);
});
