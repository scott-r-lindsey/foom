import { afterEach, expect, test, vi } from "vitest";
import { measureSettingsPushes, waitForHostsSnapshot } from "../../electron/view-fixture.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function fixture() {
  const off = vi.fn();
  const saveSetup = vi.fn();
  let push: (snapshot: unknown) => void = () => {
    throw new Error("No subscription");
  };
  vi.stubGlobal("window", {
    desktop: {
      saveSetup,
      subscribeView(_view: string, _params: object, receive: typeof push) {
        push = receive;
        return off;
      },
    },
  });
  return {
    off,
    saveSetup,
    send: (snapshot: unknown) => {
      push(snapshot);
    },
  };
}

test.each([51, 53])("Hosts accepts revision %i after a stale checklist", async (viewRevision) => {
  const { send, off } = fixture();
  const pending = waitForHostsSnapshot(51);
  send({ revision: 55, data: { viewRevision: 50 } });
  expect(off).not.toHaveBeenCalled();
  const snapshot = { data: { viewRevision } };
  send(snapshot);
  await expect(pending).resolves.toBe(snapshot);
  expect(off).toHaveBeenCalledOnce();
});

test("Hosts accepts a newer first snapshot", async () => {
  const { send } = fixture();
  const pending = waitForHostsSnapshot(51);
  const snapshot = { data: { viewRevision: 53 } };
  send(snapshot);
  await expect(pending).resolves.toBe(snapshot);
});

test("Hosts reports a failed subscription and unsubscribes", async () => {
  const { send, off } = fixture();
  const pending = waitForHostsSnapshot(51);
  send({ error: "unavailable" });
  await expect(pending).rejects.toThrow("unavailable");
  expect(off).toHaveBeenCalledOnce();
});

test("Settings timing ignores unrelated pushes and accepts a push before save returns", async () => {
  const { send, saveSetup, off } = fixture();
  const publish = (showNestedRepositoryNames: boolean) => {
    send({ data: { settings: { showNestedRepositoryNames } } });
  };
  const pending = measureSettingsPushes([true, false]);
  publish(false);
  await vi.waitFor(() => {
    expect(saveSetup).toHaveBeenCalledOnce();
  });
  publish(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(saveSetup).toHaveBeenCalledOnce();
  saveSetup.mockImplementationOnce(() => {
    publish(false);
  });
  publish(true);
  await expect(pending).resolves.toHaveLength(2);
  expect(off).toHaveBeenCalledOnce();
});
