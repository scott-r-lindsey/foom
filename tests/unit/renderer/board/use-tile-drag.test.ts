// @vitest-environment jsdom
import { act, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useTileDrag } from "../../../../src/renderer/board/use-tile-drag";
import type { WindowMovesApi } from "../../../../src/shared/windows";

const origin = { kind: "session", id: "terminal" } as const;
const content = { kind: "terminal", id: "terminal" } as const;

function fixture() {
  vi.useFakeTimers();
  let incoming: Parameters<WindowMovesApi["onDrag"]>[0] | undefined;
  let ended: Parameters<WindowMovesApi["onDragEnded"]>[0] | undefined;
  const beginDrag = vi.fn<WindowMovesApi["beginDrag"]>(() => Promise.resolve("token"));
  const endDrag = vi.fn(() => Promise.resolve());
  const moves: WindowMovesApi = {
    list: () => Promise.resolve([]),
    reportRepositories: vi.fn(async () => {}),
    beginDrag,
    endDrag,
    drop: vi.fn(async () => {}),
    move: vi.fn(async () => {}),
    ready: vi.fn(async () => {}),
    onDrag: (callback) => {
      incoming = callback;
      return () => {
        incoming = undefined;
      };
    },
    onDragEnded: (callback) => {
      ended = callback;
      return () => {
        ended = undefined;
      };
    },
    onPrepare: () => () => {},
    onFinish: () => () => {},
  };
  const { result } = renderHook(() => useTileDrag(moves));
  const target = document.createElement("header");
  document.body.append(target);
  const start = (native = false, element = target) => {
    act(() => {
      result.current.startDrag(origin, element, content, native);
    });
    expect(result.current.drag).toBe(origin);
    const key = beginDrag.mock.lastCall?.[1];
    if (!key) throw new Error("Drag was not registered");
    return key;
  };
  return {
    target,
    result,
    start,
    beginDrag,
    endDrag,
    receive: (key: string | null) => {
      act(() => {
        incoming?.(key);
      });
    },
    finish: (key: string) => {
      act(() => {
        ended?.(key);
      });
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test.each([
  "dragend",
  "drop",
  "pointercancel",
  "lostpointercapture",
  "pointerup",
  "pointerdown",
  "blur",
])("%s cancels a drag once even when dragend arrives afterward", (event) => {
  const f = fixture();
  const key = f.start();
  fireEvent(event === "dragend" ? f.target : window, new Event(event));
  fireEvent.dragEnd(f.target);
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag).toHaveBeenCalledExactlyOnceWith(key);
});

test("Escape works outside the board before beginDrag replies, and is consumed only while dragging", async () => {
  const f = fixture();
  const { promise, reject } = Promise.withResolvers<string>();
  f.beginDrag.mockReturnValueOnce(promise);
  const first = f.start();
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(true);
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  expect(f.endDrag).toHaveBeenCalledExactlyOnceWith(first);
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);

  const second = f.start();
  f.finish(first);
  await act(() => {
    reject(new Error("Late reply"));
    return Promise.resolve();
  });
  expect(f.result.current.drag).toBe(origin);
  f.finish(second);
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag).toHaveBeenCalledTimes(1);

  f.receive("foreign");
  expect(f.result.current.incomingDrag).toBe("foreign");
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
  f.result.current.setIncomingTarget("previous", true);
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
  f.result.current.setIncomingTarget("foreign", true);
  f.result.current.setIncomingTarget("foreign", false);
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
  f.result.current.setIncomingTarget("foreign", true);
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  expect(f.result.current.incomingDrag).toBeNull();
  expect(f.endDrag).toHaveBeenLastCalledWith("foreign");
});

test("a release outside is recovered once ordinary pointer movement resumes", () => {
  const f = fixture();
  const key = f.start();
  const move = (buttons: number, movementX: number, movementY: number) => {
    const event = new MouseEvent("pointermove", { buttons });
    Object.defineProperties(event, {
      movementX: { value: movementX },
      movementY: { value: movementY },
    });
    fireEvent(window, event);
  };
  move(1, 1, 0);
  move(0, 0, 0);
  expect(f.result.current.drag).toBe(origin);
  move(0, 0, 1);
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag).toHaveBeenCalledExactlyOnceWith(key);
});

test.each(["remove", "replace", "disable"])(
  "cancel when the drag origin changes (%s)",
  async (change) => {
    const f = fixture();
    const key = f.start();
    await act(() => {
      f.target.append(document.createElement("span"));
      return Promise.resolve();
    });
    expect(f.result.current.drag).toBe(origin);
    await act(() => {
      if (change === "remove") f.target.remove();
      else if (change === "replace") f.target.dataset["dragContent"] = "replacement";
      else f.target.draggable = false;
      return Promise.resolve();
    });
    expect(f.result.current.drag).toBeUndefined();
    expect(f.endDrag).toHaveBeenCalledExactlyOnceWith(key);
  },
);

test("a failed registration or missing reply/notification cannot keep a drag active", async () => {
  const f = fixture();
  f.beginDrag.mockRejectedValueOnce(new Error("Publish failed"));
  const rejected = f.start();
  await act(async () => {});
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag).toHaveBeenLastCalledWith(rejected);

  f.beginDrag.mockReturnValueOnce(new Promise<string>(() => {}));
  const pending = f.start();
  act(() => {
    vi.advanceTimersByTime(15000);
  });
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag).toHaveBeenLastCalledWith(pending);

  f.receive("missed-clear");
  act(() => {
    vi.advanceTimersByTime(15000);
  });
  expect(f.result.current.incomingDrag).toBeNull();
  expect(f.endDrag).toHaveBeenLastCalledWith(pending);

  f.receive("new");
  f.receive(null);
  expect(f.result.current.incomingDrag).toBeNull();
  expect(f.endDrag).toHaveBeenCalledTimes(2);
});

test("a late dragend from a previous origin leaves the replacement gesture active", () => {
  const f = fixture();
  const first = f.start();
  fireEvent.keyDown(document.body, { key: "Escape" });
  const replacement = document.createElement("header");
  document.body.append(replacement);
  const second = f.start(false, replacement);

  fireEvent.dragEnd(f.target);
  expect(f.result.current.drag).toBe(origin);
  expect(f.endDrag).toHaveBeenCalledExactlyOnceWith(first);
  fireEvent.dragEnd(replacement);
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag.mock.calls).toEqual([[first], [second]]);
});

test("the trusted pointer suppression that starts native drag and drop leaves the gesture live", () => {
  const listen = vi.spyOn(window, "addEventListener");
  const f = fixture();
  const key = f.start(true);
  const trusted = (type: string, pointerId: number) => {
    const listener = listen.mock.calls.find(([name]) => name === type)?.[1];
    if (typeof listener !== "function") throw new Error("Missing pointer listener");
    Reflect.apply(listener, window, [{ isTrusted: true, pointerId }]);
  };
  trusted("pointercancel", 1);
  trusted("lostpointercapture", 1);
  expect(f.result.current.drag).toBe(origin);
  fireEvent.dragOver(f.target);
  act(() => {
    trusted("pointercancel", 1);
  });
  expect(f.result.current.drag).toBeUndefined();
  expect(f.endDrag).toHaveBeenCalledExactlyOnceWith(key);
});
