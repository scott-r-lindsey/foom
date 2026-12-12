// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import {
  applyInterfaceTypography,
  attachInterfaceTheme,
} from "../../../../src/renderer/ui/interface-theme";
import { interfaceColorNames, interfaceThemes } from "../../../../src/shared/interface-themes";
import type { SetupState } from "../../../../src/shared/setup";
import { setupState } from "../../../fixtures/setup";
afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("style");
});
test.each([
  ["crimson-pro", '"_Foom Crimson Pro", serif'],
  ["oswald", '"_Foom Oswald", sans-serif'],
  ["chivo-mono", '"_Foom Chivo Mono", monospace'],
] as const)("projects %s only onto interface and data text", (family, stack) => {
  const target = document.createElement("div");
  applyInterfaceTypography(
    { ...interfaceThemes["eclipse-dark"], version: 2, type: { family } },
    target,
  );
  expect(target.style.getPropertyValue("--font-interface")).toBe(stack);
  expect(target.style.getPropertyValue("--font-mono")).toBe(stack);
  expect(target.style.getPropertyValue("--font-display")).toBe("");
  expect(target.style.getPropertyValue("--font-voice")).toBe("");
});

function media() {
  const state = {
    matches: false,
    addEventListener: vi.fn<(type: string, cb: () => void) => void>(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("matchMedia", () => state);
  return state;
}
test("applies complete token data, follows System, handles fixed/custom themes and removes listeners", async () => {
  const m = media();
  let changed: ((state: SetupState) => void) | undefined;
  const off = vi.fn();
  const dispose = attachInterfaceTheme({
    state: () => Promise.resolve(setupState()),
    subscribe: (cb) => {
      changed = cb;
      return off;
    },
  });
  await Promise.resolve();
  const root = document.documentElement;
  for (const key of interfaceColorNames)
    expect(root.style.getPropertyValue(`--${key}`)).toBe(
      interfaceThemes["eclipse-light"].colors[key],
    );
  m.matches = true;
  m.addEventListener.mock.calls[0]?.[1]();
  expect(root.style.colorScheme).toBe("dark");
  changed?.(setupState({ interfaceTheme: "eclipse-light" }));
  expect(root.style.colorScheme).toBe("light");
  changed?.(setupState({ interfaceTheme: "eclipse-dark" }));
  expect(root.style.colorScheme).toBe("dark");
  changed?.(setupState({ interfaceTheme: "moonlight" }));
  m.matches = false;
  m.addEventListener.mock.calls[0]?.[1]();
  expect(root.style.getPropertyValue("--bg")).toBe("#f5f7fc");
  changed?.(setupState({ interfaceTheme: interfaceThemes["deep-field"] }));
  expect(root.style.getPropertyValue("--bg")).toBe("#080f1e");
  for (const [id, theme] of Object.entries(interfaceThemes)) {
    changed?.(setupState({ interfaceTheme: theme }));
    expect(root.style.getPropertyValue("--highlight"), id).toBe(
      theme.colors.highlight ?? theme.colors.accent,
    );
    expect(root.style.getPropertyValue("--highlight-deep"), id).toBe(
      theme.colors["highlight-deep"] ?? theme.colors["accent-deep"],
    );
    expect(root.style.getPropertyValue("--accent"), id).toBe(theme.colors.accent);
  }
  dispose();
  expect(off).toHaveBeenCalledOnce();
  expect(m.removeEventListener).toHaveBeenCalledWith(
    "change",
    m.addEventListener.mock.calls[0]?.[1],
  );
  expect(root.getAttribute("style")).toBe("");
});
test("ignores stale initial reads and results after disposal; unreadable settings keep CSS fallback", async () => {
  media();
  let finish: ((state: SetupState) => void) | undefined;
  let changed: ((state: SetupState) => void) | undefined;
  const pending = new Promise<SetupState>((resolve) => {
    finish = resolve;
  });
  const dispose = attachInterfaceTheme({
    state: () => pending,
    subscribe: (cb) => {
      changed = cb;
      return () => {};
    },
  });
  changed?.(setupState({ interfaceTheme: "high-contrast" }));
  finish?.(setupState());
  await Promise.resolve();
  expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#000000");
  dispose();
  let late: ((state: SetupState) => void) | undefined;
  const off = attachInterfaceTheme({
    state: () =>
      new Promise((resolve) => {
        late = resolve;
      }),
    subscribe: () => () => {},
  });
  off();
  late?.(setupState());
  await Promise.resolve();
  expect(document.documentElement.style.length).toBe(0);
  const failed = attachInterfaceTheme({
    state: () => Promise.reject(Error("offline")),
    subscribe: () => () => {},
  });
  await Promise.resolve();
  expect(document.documentElement.style.length).toBe(0);
  failed();
});

test("v2 installs portal-area, state and shape values and removes them on theme changes", async () => {
  media();
  let changed: ((state: SetupState) => void) | undefined;
  const theme = {
    ...interfaceThemes["eclipse-dark"],
    version: 2 as const,
    areas: { panels: { surface: "#111111" }, menus: { surface: "#222222" } },
    states: { selected: "#123456" },
    shape: { radius: 0, shadow: 0.4, bevel: 2 },
  };
  const dispose = attachInterfaceTheme({
    state: () => Promise.resolve(setupState({ interfaceTheme: theme })),
    subscribe: (cb) => {
      changed = cb;
      return () => {};
    },
  });
  await Promise.resolve();
  const style = document.documentElement.style;
  expect(style.getPropertyValue("--theme-panels-surface")).toBe("#111111");
  expect(style.getPropertyValue("--theme-menus-surface")).toBe("#222222");
  expect(style.getPropertyValue("--state-selected")).toBe("#123456");
  expect(style.getPropertyValue("--shape-radius")).toBe("0px");
  expect(style.getPropertyValue("--shape-panel-radius")).toBe("0px");
  expect(style.getPropertyValue("--shape-shadow")).toBe("0.4");
  expect(style.getPropertyValue("--shape-bevel")).toBe("2px");
  changed?.(setupState({ interfaceTheme: { ...theme, shape: { bevel: 0 } } }));
  expect(style.getPropertyValue("--shape-bevel")).toBe("");
  changed?.(setupState());
  expect(style.getPropertyValue("--shape-radius")).toBe("");
  expect(style.getPropertyValue("--state-selected")).toBe("");
  dispose();
});

test("projects fixed new areas, typography and sRGB paints and clears them on switching", async () => {
  media();
  let changed: ((state: SetupState) => void) | undefined;
  const theme = {
    ...interfaceThemes["eclipse-dark"],
    version: 2 as const,
    type: { family: "system" as const, scale: 1.2, weight: 450, "strong-weight": 650 },
    areas: {
      sidebar: {
        bg: "#000000",
        scrollbar: "#123456",
        gradient: {
          angle: 120,
          stops: [
            ["#000000", 0],
            ["#010101", 100],
          ] as [string, number][],
        },
      },
      "tile-headers": { bg: "#020202" },
      board: { bg: "#030303" },
      wordmark: { ink: "#ffffff" },
    },
  };
  const dispose = attachInterfaceTheme({
    state: () => Promise.resolve(setupState({ interfaceTheme: theme })),
    subscribe: (cb) => {
      changed = cb;
      return () => {};
    },
  });
  await Promise.resolve();
  const root = document.documentElement;
  expect(root.style.getPropertyValue("--theme-sidebar-gradient")).toBe(
    "linear-gradient(120deg in srgb, #000000 0%, #010101 100%)",
  );
  expect(root.style.getPropertyValue("--theme-sidebar-scrollbar")).toBe("#123456");
  expect(root.style.getPropertyValue("--theme-tile-headers-bg")).toBe("#020202");
  expect(root.style.getPropertyValue("--font-interface")).toBe("system-ui, sans-serif");
  expect(root.style.getPropertyValue("--font-mono")).toBe("system-ui, sans-serif");
  expect(root.style.getPropertyValue("--type-scale")).toBe("1.2");
  expect(root.style.getPropertyValue("--type-weight")).toBe("450");
  expect(root.style.getPropertyValue("--type-strong-weight")).toBe("650");
  expect(root.dataset["themeAreas"]).toBe("sidebar tile-headers board wordmark");
  changed?.(setupState());
  for (const key of [
    "theme-sidebar-gradient",
    "font-interface",
    "font-mono",
    "type-scale",
    "type-weight",
    "type-strong-weight",
  ])
    expect(root.style.getPropertyValue(`--${key}`)).toBe("");
  expect(root.dataset["themeAreas"]).toBe("");
  dispose();
  expect(root.dataset["themeGradients"]).toBeUndefined();
});

test("only the active theme supplies artwork to the board", async () => {
  media();
  const id = "a".repeat(64);
  const theme = "user:gallery";
  const state: SetupState = {
    ...setupState({ interfaceTheme: theme }),
    themes: {
      interface: [],
      terminal: [],
      errors: [],
      activeBitmaps: {
        theme,
        slots: {
          empty: [{ id, opacity: 0.2, blend: "normal", fit: "tile", anchor: "bottom-right" }],
          sidebar: [{ id, opacity: 0.4, blend: "normal", fit: "cover", anchor: "center" }],
        },
      },
    },
  };
  let changed: ((state: SetupState) => void) | undefined;
  const updateArt = vi.fn();
  const dispose = attachInterfaceTheme(
    {
      state: () => Promise.resolve(state),
      subscribe: (callback) => {
        changed = callback;
        return () => {};
      },
    },
    undefined,
    undefined,
    updateArt,
  );
  await Promise.resolve();
  const root = document.documentElement;
  expect(root.dataset["themeBitmaps"]).toBe("empty sidebar");
  expect(updateArt).toHaveBeenLastCalledWith(state.themes?.activeBitmaps);
  changed?.({ ...state, settings: { ...state.settings, interfaceTheme: "eclipse-dark" } });
  expect(root.dataset["themeBitmaps"]).toBe("");
  expect(updateArt).toHaveBeenLastCalledWith(undefined);
  dispose();
  expect(root.dataset["themeBitmaps"]).toBeUndefined();
});
