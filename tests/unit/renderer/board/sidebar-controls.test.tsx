// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { SidebarControls } from "../../../../src/renderer/board/sidebar-controls";
import { setupState } from "../../../fixtures/setup";
import type { SettingsPatch, SetupState } from "../../../../src/shared/setup";
import type { SoundEdit } from "../../../../src/shared/sound-edit";
const sink = vi.hoisted(() => ({
  configure: vi.fn(),
  alert: vi.fn(),
  silenceAlerts: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("../../../../src/renderer/sound/web-audio", () => ({ createAudioSink: () => sink }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});
async function settle(action: () => unknown = () => {}) {
  await act(async () => {
    await Promise.resolve(action());
  });
}
function fixture() {
  let state = setupState();
  let receive: ((next: SetupState) => void) | undefined;
  const off = vi.fn();
  const source = {
    state: vi.fn(() => Promise.resolve(state)),
    subscribe: (listener: (next: SetupState) => void) => {
      receive = listener;
      return off;
    },
    save: vi.fn((patch: SettingsPatch) => {
      state = { ...state, settings: { ...state.settings, ...patch } };
      receive?.(state);
      return Promise.resolve(state);
    }),
  };
  const send = (next: SetupState) => {
    state = next;
    receive?.(state);
  };
  return { source, send, off };
}
test("zoom shares settings, resets, stops at limits and volume samples respect the master", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const view = render(<SidebarControls source={f.source} />);
  await settle();
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Zoom in" })));
  expect(f.source.save).toHaveBeenLastCalledWith({ interfaceScale: 110 });
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Zoom out" })));
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Zoom 100%" })));
  act(() => {
    f.send(setupState({ interfaceScale: 300 }));
  });
  expect(view.getByRole("button", { name: "Zoom in" })).toHaveProperty("disabled", true);
  await settle(() =>
    fireEvent.click(view.getByRole("button", { name: "Zoom 300%, reset to 100%" })),
  );
  expect(f.source.save).toHaveBeenLastCalledWith({ interfaceScale: 100 });
  act(() => {
    f.send(setupState({ interfaceScale: 80 }));
  });
  expect(view.getByRole("button", { name: "Zoom out" })).toHaveProperty("disabled", true);
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Mute" })));
  expect(sink.silenceAlerts).toHaveBeenCalled();
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Unmute" })));
  expect(sink.alert).toHaveBeenLastCalledWith("done", 0.5);
  await settle(() => fireEvent.change(view.getByRole("slider"), { target: { value: "40" } }));
  fireEvent.pointerUp(view.getByRole("slider"));
  expect(sink.alert).toHaveBeenLastCalledWith("done", 0.2);
  const silences = sink.silenceAlerts.mock.calls.length;
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(sink.silenceAlerts).toHaveBeenCalledTimes(silences + 1);
  view.unmount();
  expect(f.off).toHaveBeenCalledOnce();
  expect(sink.dispose).toHaveBeenCalledOnce();
});
test("latest edit survives delayed saves and their broadcasts", async () => {
  const f = fixture();
  let finish: ((state: SetupState) => void) | undefined;
  f.source.save.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<SidebarControls source={f.source} />);
  await settle();
  fireEvent.change(view.getByRole("slider"), { target: { value: "40" } });
  fireEvent.change(view.getByRole("slider"), { target: { value: "70" } });
  act(() => {
    f.send(setupState());
  });
  expect(view.getByRole("slider")).toHaveProperty("value", "70");
  await settle(() => finish?.(setupState()));
  expect(f.source.save).toHaveBeenCalledTimes(2);
  expect(view.getByRole("slider")).toHaveProperty("value", "70");
});
test("failed saves restore authoritative settings and failed refresh leaves the view usable", async () => {
  const f = fixture();
  const view = render(<SidebarControls source={f.source} />);
  await settle();
  f.source.save.mockRejectedValueOnce(Error("disk"));
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Zoom in" })));
  expect(view.getByRole("button", { name: "Zoom 100%" })).toBeTruthy();
  f.source.save.mockRejectedValueOnce(Error("disk"));
  f.source.state.mockRejectedValueOnce(Error("offline"));
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Zoom in" })));
  expect(view.getByRole("button", { name: "Zoom 110%, reset to 100%" })).toBeTruthy();
});
test("subscription wins a stale initial read; teardown ignores late reads", async () => {
  const f = fixture();
  let finish: ((state: SetupState) => void) | undefined;
  f.source.state.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<SidebarControls source={f.source} />);
  act(() => {
    f.send(setupState({ interfaceScale: 150 }));
  });
  await settle(() => finish?.(setupState()));
  expect(view.getByRole("button", { name: "Zoom 150%, reset to 100%" })).toBeTruthy();
  view.unmount();
  f.source.state.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const late = render(<SidebarControls source={f.source} />);
  late.unmount();
  await settle(() => finish?.(setupState()));
  act(() => {
    f.send(setupState());
  });
  f.source.state.mockRejectedValueOnce(Error("offline"));
  render(<SidebarControls source={f.source} />);
  await settle();
});
test("sample boards without a settings source remain usable", () => {
  const view = render(<SidebarControls source={undefined} />);
  fireEvent.click(view.getByRole("button", { name: "Zoom in" }));
  expect(view.getByRole("button", { name: "Zoom 110%, reset to 100%" })).toBeTruthy();
});

test("zoom wheel accumulates pixels, steps in both directions and stops at the ends", async () => {
  const f = fixture();
  const view = render(<SidebarControls source={f.source} />);
  await settle();
  const zoom = view.getByRole("group", { name: "Zoom" });
  await settle(() => fireEvent.wheel(zoom, { deltaY: -25 }));
  expect(f.source.save).not.toHaveBeenCalled();
  await settle(() =>
    fireEvent.wheel(view.getByRole("button", { name: "Zoom 100%" }), { deltaY: -25 }),
  );
  expect(f.source.save).toHaveBeenLastCalledWith({ interfaceScale: 110 });
  await settle(() => fireEvent.wheel(zoom, { deltaY: 1, deltaMode: 1 }));
  expect(f.source.save).toHaveBeenLastCalledWith({ interfaceScale: 100 });
  for (const [interfaceScale, deltaY] of [
    [80, 1],
    [300, -1],
  ] as const) {
    act(() => {
      f.send(setupState({ interfaceScale }));
    });
    f.source.save.mockClear();
    await settle(() => fireEvent.wheel(zoom, { deltaY, deltaMode: 2 }));
    expect(f.source.save).not.toHaveBeenCalled();
  }
});

test("board volume sends only its edited fields and leaves the latest Settings choices intact", async () => {
  const f = fixture();
  const sound = setupState().settings.sound;
  const editSound = vi.fn((edit: SoundEdit) => {
    const next = setupState({
      sound: { ...sound, working: true, volume: edit.volume ?? sound.volume },
    });
    f.send(next);
    return Promise.resolve(next);
  });
  const view = render(<SidebarControls source={{ ...f.source, editSound }} />);
  await settle();
  await settle(() => fireEvent.change(view.getByRole("slider"), { target: { value: "40" } }));
  expect(editSound).toHaveBeenCalledExactlyOnceWith({ volume: 0.4 });
  expect(f.source.save).not.toHaveBeenCalled();
  expect((await f.source.state()).settings.sound.working).toBe(true);
  await settle(() => fireEvent.click(view.getByRole("button", { name: "Zoom in" })));
  expect(f.source.save).toHaveBeenCalledWith({ interfaceScale: 110 });
});

test("a queued mute does not replay a zoom whose reply arrived after a newer Settings zoom", async () => {
  const f = fixture();
  const first = setupState({ interfaceScale: 110 });
  const latest = setupState({ interfaceScale: 120 });
  const held = Promise.withResolvers<SetupState>();
  f.source.save.mockImplementationOnce(() => {
    f.send(first);
    return held.promise;
  });
  const editSound = vi.fn(async (edit: SoundEdit) => {
    const { settings } = await f.source.state();
    const next = setupState({
      ...settings,
      sound: { ...settings.sound, muted: edit.muted ?? settings.sound.muted },
    });
    f.send(next);
    return next;
  });
  const view = render(<SidebarControls source={{ ...f.source, editSound }} />);
  await settle();
  fireEvent.click(view.getByRole("button", { name: "Zoom in" }));
  fireEvent.click(view.getByRole("button", { name: "Mute" }));
  act(() => {
    f.send(latest);
  });
  await settle(() => {
    held.resolve(first);
  });
  expect(editSound).toHaveBeenCalledExactlyOnceWith({ muted: true });
  expect(f.source.save).toHaveBeenCalledExactlyOnceWith({ interfaceScale: 110 });
  expect(view.getByRole("button", { name: "Zoom 120%, reset to 100%" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Unmute" })).toBeTruthy();
});
