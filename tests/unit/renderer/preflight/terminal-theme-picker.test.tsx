// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TerminalThemePicker } from "../../../../src/renderer/preflight/terminal-theme-picker";
import { terminalThemes } from "../../../../src/shared/terminal-themes";
import { setupState } from "../../../fixtures/setup";
afterEach(cleanup);
test("previews all ANSI colors and text styles, saves a scheme, follows media and disposes", () => {
  const media = {
    matches: false,
    addEventListener: vi.fn<(name: string, callback: () => void) => void>(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("matchMedia", () => media);
  const onChange = vi.fn();
  const { rerender, unmount } = render(
    <TerminalThemePicker settings={setupState().settings} onChange={onChange} />,
  );
  const preview = screen.getByLabelText("Terminal theme preview");
  expect(screen.getByRole("button", { name: "Colors Default · Foom Light" })).toBeTruthy();
  expect(preview.style.backgroundColor).toBe("rgb(243, 240, 250)");
  expect(preview.querySelectorAll("[title]")).toHaveLength(16);
  expect(preview.textContent).toContain("Bold text · Dim text");
  fireEvent.click(screen.getByRole("button", { name: /^Colors / }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Dracula" }));
  expect(onChange).toHaveBeenCalledWith({ terminalTheme: "dracula" });
  act(() => {
    media.matches = true;
    media.addEventListener.mock.calls[0]?.[1]();
  });
  expect(screen.getByRole("button", { name: "Colors Default · Foom Dark" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Colors Default · Foom Dark" }));
  expect(screen.getByRole("menuitemradio", { name: "Default · Foom Dark" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(preview.style.backgroundColor).toBe("rgb(5, 4, 10)");
  rerender(
    <TerminalThemePicker
      settings={setupState({ interfaceTheme: "moonlight" }).settings}
      onChange={onChange}
    />,
  );
  expect(screen.getByRole("button", { name: "Colors Default · Foom Light" })).toBeTruthy();
  expect(preview.style.backgroundColor).toBe("rgb(243, 240, 250)");
  rerender(
    <TerminalThemePicker
      settings={setupState({ terminalTheme: "dracula" }).settings}
      onChange={onChange}
    />,
  );
  expect(screen.getByRole("button", { name: "Colors Dracula" })).toBeTruthy();
  expect(preview.style.backgroundColor).toBe("rgb(40, 42, 54)");
  rerender(
    <TerminalThemePicker
      settings={setupState({ terminalTheme: terminalThemes.dracula }).settings}
      onChange={onChange}
    />,
  );
  expect(screen.getByText("Custom theme")).toBeTruthy();
  rerender(
    <TerminalThemePicker
      settings={setupState({ terminalTheme: "clear-margin" }).settings}
      onChange={onChange}
    />,
  );
  const white = screen.getByTitle("brightWhite");
  expect(white.style.backgroundColor).toBe("rgb(255, 255, 255)");
  expect(white.style.color).toBe("rgb(7, 12, 23)");
  unmount();
  expect(media.removeEventListener).toHaveBeenCalledWith(
    "change",
    media.addEventListener.mock.calls[0]?.[1],
  );
  vi.unstubAllGlobals();
});

test("custom terminal palettes select by file ID and preview parsed colors", () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const onChange = vi.fn();
  const catalog = {
    interface: [],
    terminal: [
      { id: "user:term" as const, name: "Terminal custom", theme: terminalThemes.dracula },
    ],
    errors: [],
  };
  render(
    <TerminalThemePicker
      settings={setupState({ terminalTheme: "user:term" }).settings}
      catalog={catalog}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Colors / }));
  const custom = screen.getByRole("menuitemradio", { name: "Terminal custom" });
  expect(custom.getAttribute("aria-checked")).toBe("true");
  expect(custom.parentElement?.querySelector("hr")?.tagName).toBe("HR");
  fireEvent.click(custom);
  expect(onChange).toHaveBeenCalledWith({ terminalTheme: "user:term" });
  expect(screen.getByLabelText("Terminal theme preview").style.backgroundColor).toBe(
    "rgb(40, 42, 54)",
  );
});

test.each([false, true])(
  "Default catches an appearance change before subscription (initial dark=%s)",
  (initialDark) => {
    const media = {
      matches: initialDark,
      addEventListener: vi.fn((_name: string, _listener: () => void) => {
        // The native update happened after render read matches, before the listener existed.
        media.matches = !initialDark;
      }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("matchMedia", () => media);
    const view = render(
      <TerminalThemePicker settings={setupState().settings} onChange={vi.fn()} />,
    );
    expect(
      screen.getByRole("button", {
        name: `Colors Default · Foom ${media.matches ? "Dark" : "Light"}`,
      }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Terminal theme preview").style.backgroundColor).toBe(
      media.matches ? "rgb(5, 4, 10)" : "rgb(243, 240, 250)",
    );
    view.unmount();
    expect(media.removeEventListener).toHaveBeenCalledWith(
      "change",
      media.addEventListener.mock.calls[0]?.[1],
    );
  },
);
