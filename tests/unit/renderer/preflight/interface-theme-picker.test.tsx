// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { InterfaceThemePicker } from "../../../../src/renderer/preflight/interface-theme-picker";
import { interfaceThemes } from "../../../../src/shared/interface-themes";
import { setupState } from "../../../fixtures/setup";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
test("selects System and each theme, previews every status, follows media and accepts portable palettes", () => {
  const media = {
    matches: false,
    addEventListener: vi.fn<(type: string, cb: () => void) => void>(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("matchMedia", () => media);
  const onChange = vi.fn();
  const view = render(
    <InterfaceThemePicker settings={setupState().settings} onChange={onChange} />,
  );
  const preview = screen.getByLabelText("Interface theme preview");
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
  expect(screen.getByText("Needs you")).toBeTruthy();
  expect(screen.getByText("Failed")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Theme Default · Eclipse Light" })).toBeTruthy();
  expect(preview.style.getPropertyValue("--bg")).toBe("#f3f0fa");
  act(() => {
    media.matches = true;
    media.addEventListener.mock.calls[0]?.[1]();
  });
  expect(screen.getByRole("button", { name: "Theme Default · Eclipse Dark" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Theme Default · Eclipse Dark" }));
  expect(screen.getByRole("menuitemradio", { name: "Default · Eclipse Dark" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(preview.style.getPropertyValue("--bg")).toBe("#05040a");
  for (const [id, theme] of Object.entries(interfaceThemes)) {
    fireEvent.click(screen.getByRole("button", { name: /^Theme / }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: theme.name }));
    expect(onChange).toHaveBeenLastCalledWith({ interfaceTheme: id });
    view.rerender(
      <InterfaceThemePicker
        settings={setupState({ interfaceTheme: theme }).settings}
        onChange={onChange}
      />,
    );
    expect(preview.style.getPropertyValue("--highlight")).toBe(
      theme.colors.highlight ?? theme.colors.accent,
    );
    expect(preview.style.getPropertyValue("--highlight-deep")).toBe(
      theme.colors["highlight-deep"] ?? theme.colors["accent-deep"],
    );
  }
  fireEvent.click(screen.getByRole("button", { name: /^Theme / }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /^Default/ }));
  expect(onChange).toHaveBeenLastCalledWith({ interfaceTheme: "follow" });
  view.rerender(
    <InterfaceThemePicker
      settings={setupState({ interfaceTheme: "eclipse-dark" }).settings}
      onChange={onChange}
    />,
  );
  expect(
    document
      .querySelector('[role="menuitemradio"][aria-checked="true"]')
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  view.rerender(
    <InterfaceThemePicker
      settings={setupState({ interfaceTheme: "eclipse-light" }).settings}
      onChange={onChange}
    />,
  );
  expect(
    document
      .querySelector('[role="menuitemradio"][aria-checked="true"]')
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  view.rerender(
    <InterfaceThemePicker
      settings={setupState({ interfaceTheme: "moonlight" }).settings}
      onChange={onChange}
    />,
  );
  expect(
    document
      .querySelector('[role="menuitemradio"][aria-checked="true"]')
      ?.getAttribute("aria-checked"),
  ).toBe("true");
  view.rerender(
    <InterfaceThemePicker
      settings={setupState({ interfaceTheme: interfaceThemes["deep-field"] }).settings}
      onChange={onChange}
    />,
  );
  expect(screen.getByText("Deep Field · Custom theme")).toBeTruthy();
  expect(preview.style.getPropertyValue("--bg")).toBe("#080f1e");
  view.unmount();
  expect(media.removeEventListener).toHaveBeenCalledWith(
    "change",
    media.addEventListener.mock.calls[0]?.[1],
  );
});

test("custom themes follow built-ins and selection keeps their file identity", () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const onChange = vi.fn();
  const catalog = {
    interface: [
      {
        id: "user:custom" as const,
        theme: { ...interfaceThemes.graphite, name: "Graphite (custom)" },
      },
    ],
    terminal: [],
    errors: [],
  };
  render(
    <InterfaceThemePicker
      settings={setupState({ interfaceTheme: "user:custom" }).settings}
      catalog={catalog}
      onChange={onChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Theme / }));
  const custom = screen.getByRole("menuitemradio", { name: "Graphite (custom)" });
  expect(custom.getAttribute("aria-checked")).toBe("true");
  expect(custom.parentElement?.querySelector("hr")?.tagName).toBe("HR");
  fireEvent.click(custom);
  expect(onChange).toHaveBeenCalledWith({ interfaceTheme: "user:custom" });
  expect(screen.getByLabelText("Interface theme preview").style.getPropertyValue("--bg")).toBe(
    interfaceThemes.graphite.colors.bg,
  );
});

test("fixed themes never describe the override as the OS Default, including an open menu", () => {
  const media = {
    matches: true,
    addEventListener: vi.fn<(type: string, cb: () => void) => void>(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("matchMedia", () => media);
  const onChange = vi.fn();
  const view = render(
    <InterfaceThemePicker
      settings={setupState({ interfaceTheme: "eclipse-dark" }).settings}
      onChange={onChange}
    />,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Theme Eclipse Dark" }), { key: "m" });
  expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Moonlight" }));
  expect(screen.getByRole("menuitemradio", { name: "Default" })).toBeTruthy();
  act(() => {
    media.matches = false;
    media.addEventListener.mock.calls[0]?.[1]();
  });
  expect(screen.getByRole("menuitemradio", { name: "Default" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Default" }));
  expect(onChange).toHaveBeenCalledWith({ interfaceTheme: "follow" });
  view.rerender(<InterfaceThemePicker settings={setupState().settings} onChange={onChange} />);
  expect(screen.getByRole("button", { name: "Theme Default · Eclipse Light" })).toBeTruthy();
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
      <InterfaceThemePicker settings={setupState().settings} onChange={vi.fn()} />,
    );
    expect(
      screen.getByRole("button", {
        name: `Theme Default · Eclipse ${media.matches ? "Dark" : "Light"}`,
      }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Interface theme preview").style.colorScheme).toBe(
      media.matches ? "dark" : "light",
    );
    view.unmount();
    expect(media.removeEventListener).toHaveBeenCalledWith(
      "change",
      media.addEventListener.mock.calls[0]?.[1],
    );
  },
);

test("menu previews preserve names and typeahead, with only active custom artwork", () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const greenbar = "a".repeat(64);
  const sumi = "c".repeat(64);
  const active = "b".repeat(64);
  vi.stubGlobal("FOOM_THEME_PREVIEWS", { greenbar, sumi });
  const onChange = vi.fn();
  const picker = (selected: "user:active" | "user:other") => (
    <InterfaceThemePicker
      compact
      settings={setupState({ interfaceTheme: selected }).settings}
      onChange={onChange}
      catalog={{
        interface: [
          { id: "user:active", theme: { ...interfaceThemes.graphite, name: "Personal" } },
          { id: "user:other", theme: { ...interfaceThemes.moonlight, name: "Other" } },
        ],
        terminal: [],
        errors: [],
        activeBitmaps: {
          theme: "user:active",
          slots: {
            empty: [{ id: active, opacity: 0.3, fit: "cover", blend: "normal", anchor: "center" }],
          },
        },
      }}
    />
  );
  const view = render(picker("user:active"));
  fireEvent.keyDown(screen.getByRole("button", { name: "Theme Personal" }), { key: "g" });
  const row = (name: string) => screen.getByRole("menuitemradio", { name });
  const thumbnail = (name: string) =>
    row(name).querySelector<HTMLElement>(".theme-thumbnail")?.style.backgroundImage;
  fireEvent.keyDown(screen.getByRole("menu"), { key: "r" });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "e" });
  expect(document.activeElement).toBe(row("Greenbar"));
  expect(thumbnail("Greenbar")).toContain(`foom-theme://bitmap/${greenbar}`);
  expect(thumbnail("Sumi")).toContain(`foom-theme://bitmap/${sumi}`);
  for (const option of screen.getAllByRole("menuitemradio")) {
    expect(option.querySelectorAll('[aria-hidden="true"] .theme-thumbnail')).toHaveLength(1);
  }
  const miniature = (name: string) => row(name).querySelector("svg.theme-thumbnail");
  expect(miniature("Greenbar")).toBeNull();
  for (const name of ["Default", "Graphite", "Other"]) {
    expect(miniature(name)?.getAttribute("viewBox")).toBe("0 0 48 24");
  }
  expect(miniature("Graphite")?.querySelector("circle")?.getAttribute("fill")).toBe(
    interfaceThemes.graphite.colors.accent,
  );
  expect(
    Array.from(row("Default").querySelectorAll("svg g > rect:first-child"), (rect) =>
      rect.getAttribute("fill"),
    ),
  ).toEqual([
    interfaceThemes["eclipse-light"].colors.bg,
    interfaceThemes["eclipse-dark"].colors.bg,
  ]);
  expect(thumbnail("Personal")).toContain(`foom-theme://bitmap/${active}`);
  expect(miniature("Other")?.querySelector("rect")?.getAttribute("fill")).toBe(
    interfaceThemes.moonlight.colors.bg,
  );
  expect(onChange).not.toHaveBeenCalled();
  for (const theme of [interfaceThemes.greenbar, interfaceThemes["eclipse-dark"]]) {
    const { bg, surface, accent, highlight, attention, done, failed } = theme.colors;
    const strip = row(theme.name).querySelector('.theme-menu-preview[aria-hidden="true"]');
    const cells = strip?.querySelectorAll<HTMLElement>("span:not(.theme-thumbnail)") ?? [];
    expect(Array.from(cells, (cell) => cell.style.backgroundColor)).toEqual(
      [bg, surface, accent, highlight ?? accent, attention, done, failed].map((color) => {
        const style = document.createElement("span").style;
        style.backgroundColor = color;
        return style.backgroundColor;
      }),
    );
  }
  view.rerender(picker("user:other"));
  expect(miniature("Personal")).toBeTruthy();
  expect(miniature("Other")).toBeTruthy();
});
