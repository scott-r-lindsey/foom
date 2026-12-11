import { afterEach, expect, test, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import type { WindowIpc } from "../../../../src/main/window/window-ipc";
import { WindowMoves } from "../../../../src/main/window/window-moves";
import type { MoveContent } from "../../../../src/shared/windows";

const gesture = "00000000-0000-0000-0000-000000000001";
const nextGesture = "00000000-0000-0000-0000-000000000002";
const item: MoveContent = { kind: "terminal", id: "terminal" };
function fixture() {
  vi.useFakeTimers();
  const moves = new WindowMoves();
  function board(id: number) {
    const handlers = new Map<string, Parameters<WindowIpc["handle"]>[1]>();
    const ipc: WindowIpc = {
      handle: (name, handler) => {
        handlers.set(name, handler);
      },
      removeHandler: (name) => {
        handlers.delete(name);
      },
    };
    const port = {
      repositoryNames: (ids: readonly string[]) => ids.map((id) => id.toUpperCase()),
      owns: vi.fn(() => true),
      send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
      move: vi.fn(async () => {}),
    };
    const dispose = moves.attach(id, ipc, port);
    const invoke = (channel: string, ...args: unknown[]) =>
      handlers.get(`windows:${channel}`)?.({} as IpcMainInvokeEvent, ...args);
    const ready = (accepted = true) => {
      const request = port.send.mock.calls.findLast(
        ([channel]) => channel === "windows:prepare-move",
      )?.[1];
      invoke("move-ready", request, accepted);
      return request;
    };
    return { port, invoke, ready, dispose, handlers };
  }
  const a = board(1),
    b = board(2),
    c = board(3);
  return { a, b, c, board };
}
afterEach(() => {
  vi.useRealTimers();
});

test("opaque tokens broadcast only to other boards, consume once and preserve the validated drop placement", async () => {
  const { a, b, c } = fixture();
  expect(a.invoke("list")).toEqual([
    { id: 2, label: "Lovelace", repositories: [] },
    { id: 3, label: "Shannon", repositories: [] },
  ]);
  const token = a.invoke("begin-drag", item, gesture);
  expect(typeof token).toBe("string");
  expect(a.port.send).not.toHaveBeenCalled();
  expect(b.port.send).toHaveBeenLastCalledWith("windows:drag", token);
  const at = { tile: "tile", zone: "left" };
  const dropping = b.invoke("drop", token, at);
  const request = b.ready();
  await dropping;
  expect(a.port.move).toHaveBeenCalledExactlyOnceWith(item, 2, expect.any(Function));
  expect(b.port.send).toHaveBeenLastCalledWith("windows:finish-move", request, item);
  expect(c.port.send).toHaveBeenLastCalledWith("windows:drag", null);
  await expect(b.invoke("drop", token, at)).rejects.toThrow("token");
});

test("pioneer names fill the lowest slot, survive other closes and gain suffixes", () => {
  const { a, b, c, board } = fixture();
  expect(b.invoke("list")).toMatchObject([
    { id: 1, label: "Turing" },
    { id: 3, label: "Shannon" },
  ]);
  a.dispose();
  c.dispose();
  const replacement = board(90);
  const next = board(91);
  expect(replacement.invoke("list")).toMatchObject([
    { id: 2, label: "Lovelace" },
    { id: 91, label: "Shannon" },
  ]);
  for (let id = 4; id <= 20; id += 1) board(id);
  const overflow = board(100);
  expect(overflow.invoke("list")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 90, label: "Turing" }),
      expect.objectContaining({ id: 8, label: "Spärck Jones" }),
      expect.objectContaining({ id: 20, label: "Dijkstra" }),
    ]),
  );
  expect(next.invoke("list")).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 100, label: "Turing 2" })]),
  );
  b.dispose();
  board(101);
  expect(overflow.invoke("list")).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 101, label: "Lovelace" })]),
  );
});

test("picker hints count occupied repository tiles and reject malformed reports", () => {
  const { a, b, c } = fixture();
  b.invoke("tile-repositories", ["first", "busy", "busy", "last"]);
  expect(a.invoke("list")).toEqual([
    { id: 2, label: "Lovelace", repositories: ["BUSY", "FIRST", "LAST"] },
    { id: 3, label: "Shannon", repositories: [] },
  ]);
  for (const args of [
    [],
    [[], "extra"],
    ["first"],
    [[17]],
    [[""]],
    [["repo\0"]],
    [["x".repeat(4097)]],
    [Array(257).fill("x")],
  ])
    expect(() => b.invoke("tile-repositories", ...args)).toThrow("Invalid tile repositories");
  expect(c.invoke("list")).toMatchObject([
    { id: 1, repositories: [] },
    { id: 2, repositories: ["BUSY", "FIRST", "LAST"] },
  ]);
  b.invoke("tile-repositories", []);
  expect(a.invoke("list")).toMatchObject([
    { id: 2, repositories: [] },
    { id: 3, repositories: [] },
  ]);
});

test("menu moves use the same transaction with default placement, including previews", async () => {
  const { a, b } = fixture();
  const preview: MoveContent = { kind: "preview", id: "preview" };
  const moving = a.invoke("move", preview, 2);
  const request = b.ready();
  await moving;
  expect(b.port.send).toHaveBeenCalledWith("windows:prepare-move", request, null);
  expect(a.port.move).toHaveBeenCalledWith(preview, 2, expect.any(Function));
});

test("replaced, cancelled, expired, forged and same-window drags never transfer", async () => {
  const { a, b } = fixture();
  const old = a.invoke("begin-drag", item, gesture);
  const token = a.invoke("begin-drag", item, nextGesture);
  await expect(b.invoke("drop", old, null)).rejects.toThrow();
  await expect(a.invoke("drop", token, null)).rejects.toThrow();
  expect(() => a.invoke("end-drag", "wrong")).toThrow("Invalid drag key");
  a.invoke("end-drag", gesture);
  b.invoke("end-drag", nextGesture);
  expect(b.port.send).toHaveBeenLastCalledWith("windows:drag", token);
  b.invoke("end-drag", token);
  expect(a.port.send).toHaveBeenLastCalledWith("windows:drag-ended", nextGesture);
  await expect(b.invoke("drop", token, null)).rejects.toThrow();
  const expired = a.invoke("begin-drag", item, gesture);
  vi.setSystemTime(Date.now() + 15000);
  await expect(b.invoke("drop", expired, null)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(15000);
  expect(b.port.send).toHaveBeenLastCalledWith("windows:drag", null);
  expect(a.port.send).toHaveBeenLastCalledWith("windows:drag-ended", gesture);
  await expect(b.invoke("drop", "forged", null)).rejects.toThrow();
  expect(a.port.move).not.toHaveBeenCalled();
});

test("refused or stalled placement consumes the token and leaves ownership intact", async () => {
  const { a, b } = fixture();
  const token = a.invoke("begin-drag", item, gesture);
  const dropping = b.invoke("drop", token, { tile: "full", zone: "right" });
  const refusal = expect(dropping).rejects.toThrow();
  const request = b.ready(false);
  await refusal;
  expect(b.port.send).toHaveBeenLastCalledWith("windows:finish-move", request, null);
  await expect(b.invoke("drop", token, null)).rejects.toThrow();
  const stalled = a.invoke("move", item, 2);
  const timeout = expect(stalled).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5000);
  await timeout;
  expect(a.port.move).not.toHaveBeenCalled();
  expect(() => b.ready()).toThrow("Unknown");
});

test("ownership is checked at gesture start, at drop and after the destination round trip", async () => {
  const { a, b } = fixture();
  a.port.owns.mockReturnValue(false);
  expect(() => a.invoke("begin-drag", item, gesture)).toThrow();
  await expect(a.invoke("move", item, 2)).rejects.toThrow();
  a.port.owns.mockReturnValue(true);
  const token = a.invoke("begin-drag", item, gesture);
  a.port.owns.mockReturnValue(false);
  await expect(b.invoke("drop", token, null)).rejects.toThrow();
  a.port.owns.mockReturnValue(true);
  const moving = a.invoke("move", item, 2);
  a.port.owns.mockReturnValue(false);
  b.ready();
  await expect(moving).rejects.toThrow();
  expect(a.port.move).not.toHaveBeenCalled();
});

test("closed source/target and concurrent moves fail without committing placement", async () => {
  for (const closing of ["source", "target"] as const) {
    const { a, b, c } = fixture();
    const token = a.invoke("begin-drag", item, gesture);
    const moving = b.invoke("drop", token, null);
    await expect(a.invoke("move", item, 3)).rejects.toThrow();
    await expect(c.invoke("move", item, 2)).rejects.toThrow();
    expect(() => a.invoke("begin-drag", item, gesture)).toThrow();
    if (closing === "source") {
      a.dispose();
      b.ready();
    } else b.dispose();
    await expect(moving).rejects.toThrow();
    expect(a.port.move).not.toHaveBeenCalled();
    expect((closing === "source" ? a : b).handlers.size).toBe(0);
    await expect(c.invoke("move", item, closing === "source" ? 1 : 2)).rejects.toThrow();
  }
});

test("closing the drag source revokes its token; transfer errors abort placement and free both boards", async () => {
  const { a, b } = fixture();
  a.invoke("begin-drag", item, gesture);
  a.dispose();
  expect(b.port.send).toHaveBeenLastCalledWith("windows:drag", null);
  const f = fixture();
  f.a.port.move.mockRejectedValueOnce(new Error("transfer failed"));
  const moving = f.a.invoke("move", item, 2);
  f.b.ready();
  await expect(moving).rejects.toThrow("transfer failed");
  const retry = f.a.invoke("move", item, 2);
  f.b.ready();
  await retry;
});

test("all channels reject malformed payloads, excess fields and wrong-window placement replies", async () => {
  const { a, b, c } = fixture();
  expect(() => a.invoke("list", 1)).toThrow();
  for (const value of [
    null,
    [],
    {},
    "id",
    { kind: "bad", id: "a" },
    { kind: "terminal", id: "" },
    { ...item, extra: true },
    { ...item, id: "x".repeat(201) },
  ]) {
    expect(() => a.invoke("begin-drag", value, gesture)).toThrow();
    await expect(a.invoke("move", value, 2)).rejects.toThrow();
  }
  expect(() => a.invoke("begin-drag", item, 1)).toThrow();
  for (const args of [[], [null], ["", 1], ["x", "extra"]])
    expect(() => a.invoke("end-drag", ...args)).toThrow();
  for (const at of [
    undefined,
    [],
    {},
    { tile: "x", zone: "bad" },
    { tile: "", zone: "left" },
    { tile: "x", zone: "left", extra: 1 },
  ])
    await expect(b.invoke("drop", "token", at)).rejects.toThrow();
  await expect(b.invoke("drop", null, null)).rejects.toThrow();
  await expect(b.invoke("drop", "token", null, 1)).rejects.toThrow();
  for (const target of [null, "2", NaN, 2.5, 1, 999])
    await expect(a.invoke("move", item, target)).rejects.toThrow();
  await expect(a.invoke("move", item, 2, 3)).rejects.toThrow();
  for (const args of [[], [1, true], ["id", 1], ["id", true, 1]])
    expect(() => b.invoke("move-ready", ...args)).toThrow();
  const moving = a.invoke("move", item, 2);
  const request = b.port.send.mock.calls.findLast(
    ([channel]) => channel === "windows:prepare-move",
  )?.[1];
  expect(() => c.invoke("move-ready", request, true)).toThrow();
  b.ready(false);
  await expect(moving).rejects.toThrow();
});

test("existing pop-outs exclude token/menu moves until completion and release on errors", async () => {
  const moves = new WindowMoves();
  const handlers = new Map<string, Parameters<WindowIpc["handle"]>[1]>();
  const dispose = moves.attach(
    1,
    {
      handle: (name, handler) => {
        handlers.set(name, handler);
      },
      removeHandler: (name) => {
        handlers.delete(name);
      },
    },
    {
      repositoryNames: () => [],
      owns: () => true,
      send: () => {},
      move: async () => {},
    },
  );
  let release: (() => void) | undefined;
  const popping = moves.popout(
    1,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await expect(moves.popout(1, async () => {})).rejects.toThrow();
  expect(() =>
    handlers.get("windows:begin-drag")?.({} as IpcMainInvokeEvent, item, gesture),
  ).toThrow();
  release?.();
  await popping;
  await expect(moves.popout(1, () => Promise.reject(new Error("failed")))).rejects.toThrow(
    "failed",
  );
  await moves.popout(1, async () => {});
  dispose();
  await expect(moves.popout(1, async () => {})).rejects.toThrow();
});

test("drag publish failure rolls back the token and clears every reachable board", async () => {
  const { a, b, c } = fixture();
  c.port.send.mockImplementation(() => {
    throw new Error("renderer unavailable");
  });
  expect(() => a.invoke("begin-drag", item, "invalid")).toThrow("Invalid drag origin");
  expect(() => a.invoke("begin-drag", item, gesture)).toThrow("renderer unavailable");
  const token = b.port.send.mock.calls[0]?.[1];
  expect(typeof token).toBe("string");
  expect(b.port.send).toHaveBeenLastCalledWith("windows:drag", null);
  expect(a.port.send).toHaveBeenLastCalledWith("windows:drag-ended", gesture);
  expect(c.port.send).toHaveBeenLastCalledWith("windows:drag", null);
  await expect(b.invoke("drop", token, null)).rejects.toThrow("Unknown drag token");
  expect(vi.getTimerCount()).toBe(0);

  c.port.send.mockReset();
  a.invoke("begin-drag", item, nextGesture);
  b.port.send.mockImplementation(() => {
    throw new Error("renderer unavailable");
  });
  a.invoke("end-drag", nextGesture);
  a.invoke("end-drag", nextGesture);
  expect(a.port.send.mock.calls).toEqual([
    ["windows:drag-ended", gesture],
    ["windows:drag-ended", nextGesture],
  ]);
  expect(c.port.send).toHaveBeenLastCalledWith("windows:drag", null);
  expect(vi.getTimerCount()).toBe(0);
});
