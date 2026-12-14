import { expect, test } from "vitest";
import { contrast, mixThemeColors } from "../../../src/shared/theme-colors";
import { parseThemeFile } from "../../../src/shared/theme-files";
import { interfaceThemes } from "../../../src/shared/interface-themes";
import {
  ansiNames,
  isTerminalTheme,
  parseTerminalThemeChoice,
  resolveTerminalTheme,
  terminalThemeOptions,
  terminalThemes,
  terminalChoiceForInterface,
  terminalDefaultName,
  terminalMinimumContrast,
} from "../../../src/shared/terminal-themes";
import { parseSettingsPatch } from "../../../src/main/setup/settings";

test("every built-in resolves to a complete portable palette and follow tracks the interface", () => {
  for (const option of terminalThemeOptions) {
    expect(parseTerminalThemeChoice(option.id)).toBe(option.id);
    for (const dark of [false, true])
      expect(isTerminalTheme(resolveTerminalTheme(option.id, dark))).toBe(true);
  }
  expect(resolveTerminalTheme("follow", true)).toEqual(terminalThemes["foom-dark"]);
  expect(resolveTerminalTheme("follow", false)).toEqual(terminalThemes["foom-light"]);
  const custom = { ...terminalThemes.dracula, background: "#ABCDEF" };
  expect(parseSettingsPatch({ terminalTheme: custom })).toEqual({ terminalTheme: custom });
  expect(parseTerminalThemeChoice(custom)).not.toBe(custom);
  expect(resolveTerminalTheme(custom, false)).toEqual(custom);
});
test("main rejects missing keys, unknown keys and malformed colors from IPC or files", () => {
  const theme = terminalThemes.dracula;
  for (const invalid of [null, [], 42, "unknown", "toString", {}, { ...theme, extra: "#ffffff" }]) {
    expect(() => parseSettingsPatch({ terminalTheme: invalid })).toThrow("Invalid terminal theme");
  }
  for (const key of Object.keys(theme)) {
    const missing = Object.fromEntries(Object.entries(theme).filter(([name]) => name !== key));
    expect(isTerminalTheme(missing)).toBe(false);
    for (const color of [
      "red",
      "#123",
      "#12345678",
      "#gggggg",
      "url(x)",
      "rgb:ff/ff/ff",
      "",
      42,
      null,
    ]) {
      expect(() => parseSettingsPatch({ terminalTheme: { ...theme, [key]: color } })).toThrow();
    }
  }
});

test("Default follows available companion palettes while explicit colors remain fixed", () => {
  const terminal = { id: "user:shell" as const, name: "Shell", theme: terminalThemes.dracula };
  const packaged = terminalChoiceForInterface("follow", "machinist", false);
  expect(packaged).toBe("machinist");
  expect(terminalDefaultName("machinist", false)).toBe("Machinist Terminal");
  const custom = {
    id: "user:interface" as const,
    theme: {
      ...interfaceThemes.risograph,
      terminalPalette: terminal.id,
    },
  };
  const catalog = { interface: [custom], terminal: [terminal], errors: [] };
  expect(terminalChoiceForInterface("follow", custom.id, false, catalog)).toEqual(terminal.theme);
  expect(terminalDefaultName(custom.id, false, catalog)).toBe("Shell");
  const missing = { ...catalog, terminal: [] };
  expect(terminalChoiceForInterface("follow", custom.id, false, missing)).toBe("follow");
  expect(terminalDefaultName(custom.id, false, missing)).toBe("Foom Light");
  expect(terminalChoiceForInterface("foom-dark", custom.id, false, catalog)).toBe("foom-dark");
});

test("v2 files accept available companion identifiers and reject other references", () => {
  const theme = { ...interfaceThemes["eclipse-dark"], version: 2 };
  for (const terminalPalette of ["dracula", "user:Night Sky"]) {
    const parsed = parseThemeFile(JSON.stringify({ ...theme, terminalPalette }), "theme");
    expect(parsed).toMatchObject({ kind: "theme", theme: { terminalPalette } });
  }
  for (const terminalPalette of ["follow", "unknown", "user:../shell", 12, null])
    expect(() => parseThemeFile(JSON.stringify({ ...theme, terminalPalette }), "theme")).toThrow(
      "$.terminalPalette: invalid-value",
    );
  expect(() =>
    parseThemeFile(JSON.stringify({ ...theme, version: 1, terminalPalette: "dracula" }), "theme"),
  ).toThrow("unknown-key");
});

test.each(["sumi", "greenbar", "contour"] as const)(
  "%s selected terminal text reaches 4.5:1 contrast",
  (id) => {
    const { foreground, selectionBackground } = terminalThemes[id];
    expect(contrast(foreground, selectionBackground)).toBeGreaterThanOrEqual(4.5);
  },
);

test.each([
  "vectorscope",
  "bathysphere",
  "night-market",
  "overture",
  "twill",
  "plinth",
  "nightjar",
] as const)("%s preserves ANSI black backgrounds and legible terminal selection", (id) => {
  const palette = terminalThemes[id];
  // WebGL uses the opaque selection color on default cells. For explicit SGR backgrounds,
  // xterm's CellColorResolver blends that color over the cell with an alpha byte of 0x80.
  const backgrounds = {
    "ANSI black": palette.black,
    "selection over ANSI black": mixThemeColors(
      palette.black,
      palette.selectionBackground,
      0x80 / 0xff,
    ),
    "selection over default background": palette.selectionBackground,
  };
  const foregrounds = ["foreground", ...ansiNames] as const;
  for (const [label, background] of Object.entries(backgrounds)) {
    const belowMinimum = foregrounds.filter((name) => contrast(palette[name], background) < 4.5);
    // SGR 40 and 100 share the black inks. Keep these slots usable as dark backgrounds.
    expect(belowMinimum, label).toEqual(["black", "brightBlack"]);
  }
  expect(
    contrast(palette.foreground, palette.brightBlack),
    "ANSI bright black background",
  ).toBeGreaterThanOrEqual(4.5);
});

test.each([
  "clear-margin",
  "overture",
  "herbarium",
  "twill",
  "lido",
  "plinth",
  "counterpoise",
  "nightjar",
] as const)("%s keeps ANSI backgrounds and corrects low-contrast foregrounds", (id) => {
  const palette = terminalThemes[id];
  expect(terminalChoiceForInterface("follow", id, false)).toBe(id);
  const light = interfaceThemes[id].base === "light";
  const fills = light ? (["white", "brightWhite"] as const) : (["black", "brightBlack"] as const);
  expect(terminalMinimumContrast(id)).toBe(4.5);
  for (const key of fills) {
    expect(contrast(palette.foreground, palette[key]), key).toBeGreaterThanOrEqual(4.5);
  }
  for (const background of [palette.background, palette.selectionBackground]) {
    // Only the two neutral fills need glyph correction. Check rendered
    // contrast, including inverse and selection, in the Electron fixture.
    const low = (["foreground", ...ansiNames] as const).filter(
      (key) => contrast(palette[key], background) < 4.5,
    );
    expect(low).toEqual(fills);
  }
});
