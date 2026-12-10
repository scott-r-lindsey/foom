import { expect, test } from "vitest";
import { interfaceThemes } from "../../../src/shared/interface-themes";
import { ansiNames, terminalThemes } from "../../../src/shared/terminal-themes";
import { parseBuiltinThemePackage, parseThemeFile } from "../../../src/shared/theme-files";
import { isUserThemeId, ThemeValidationError } from "../../../src/shared/theme-validation";
const valid = () => ({
  kind: "theme",
  name: "Custom",
  base: "dark",
  colors: { ...interfaceThemes["eclipse-dark"].colors },
});

test("version 2 themes can suggest existing bundled and folder-local recordings", () => {
  const builtin = { done: { source: "builtin", file: "typewriter-bell.ogg" } };
  const local = {
    ...builtin,
    working: { source: "user", file: "Loop.opus" },
    "needs-you": { source: "user", file: "Attention.wav" },
    refusal: { source: "user", file: "Tap.mp3" },
  };
  const theme = { ...valid(), version: 2 };
  expect(parseThemeFile(JSON.stringify({ ...theme, sounds: local }), "theme")).toMatchObject({
    theme: { sounds: local },
  });
  expect(parseBuiltinThemePackage({ ...theme, sounds: builtin }).theme.sounds).toEqual(builtin);
  expect(() => parseBuiltinThemePackage({ ...theme, sounds: local })).toThrow(
    "$.sounds.working.source",
  );
});

test.each([
  [null, "$.sounds"],
  [{ failed: { source: "user", file: "tap.wav" } }, "$.sounds"],
  [{ done: { source: "user" } }, "$.sounds.done.file"],
  [{ done: { source: "user:other", file: "tap.wav" } }, "$.sounds.done.source"],
  [{ done: { source: "user", file: "../tap.wav" } }, "$.sounds.done.file"],
  [{ working: { source: "builtin", file: "typewriter-bell.ogg" } }, "$.sounds.working.file"],
])("refuses invalid theme sound suggestions (%j)", (sounds, path) => {
  const json = JSON.stringify({ ...valid(), version: 2, sounds });
  expect(() => parseThemeFile(json, "theme")).toThrow(path);
});
test("built-in interface palettes pass the file gate", () => {
  for (const theme of Object.values(interfaceThemes))
    expect(parseThemeFile(JSON.stringify({ kind: "theme", ...theme }), "theme")).toMatchObject({
      kind: "theme",
      theme,
    });
});
test("built-in terminal palettes pass the portable ANSI file gate", () => {
  for (const theme of Object.values(terminalThemes)) {
    const result = parseThemeFile(
      JSON.stringify({
        kind: "terminal-theme",
        name: "Terminal",
        background: theme.background,
        foreground: theme.foreground,
        cursor: theme.cursor,
        ansi: ansiNames.map((key) => theme[key]),
      }),
      "terminal-theme",
    );
    expect(result).toMatchObject({
      kind: "terminal-theme",
      name: "Terminal",
      theme: { ...theme, selectionBackground: theme.brightBlack },
    });
  }
});
test.each([
  ["broken", "malformed-json", "$"],
  [" ".repeat(65537), "too-large", "$"],
  ["null", "invalid-value", "$"],
  ["[]", "invalid-value", "$"],
  [JSON.stringify({ ...valid(), id: "eclipse-dark" }), "unknown-key", "$"],
  [JSON.stringify({ ...valid(), kind: "terminal-theme" }), "invalid-value", "$.kind"],
  [JSON.stringify({ ...valid(), name: "<script>" }), "invalid-value", "$.name"],
  [JSON.stringify({ ...valid(), name: " " }), "invalid-value", "$.name"],
  [JSON.stringify({ ...valid(), base: "other" }), "invalid-value", "$.base"],
  [JSON.stringify({ ...valid(), colors: null }), "invalid-value", "$.colors"],
  [
    JSON.stringify({ ...valid(), colors: { ...valid().colors, extra: "#000000" } }),
    "unknown-key",
    "$.colors",
  ],
  [JSON.stringify({ ...valid(), colors: {} }), "missing-key", "$.colors.bg"],
  ...["var(--bad)", "url(https://example.org)", "#fff; color:red", null, "#fff"].map((color) => [
    JSON.stringify({ ...valid(), colors: { ...valid().colors, accent: color } }),
    "not-a-color",
    "$.colors.accent",
  ]),
  [
    JSON.stringify({ ...valid(), colors: { ...valid().colors, ink: "#05040a" } }),
    "contrast",
    "$.colors.ink",
  ],
  [
    JSON.stringify({ ...valid(), colors: { ...valid().colors, highlight: "#9b6bff" } }),
    "missing-key",
    "$.colors.highlight-deep",
  ],
  [
    JSON.stringify({ ...valid(), colors: { ...valid().colors, "highlight-deep": "#7a3cff" } }),
    "missing-key",
    "$.colors.highlight",
  ],
])(
  "rejects hostile interface input with a fixed reason and JSON path (%#)",
  (text, reason, path) => {
    expect(() => parseThemeFile(text, "theme")).toThrow(expect.objectContaining({ reason, path }));
  },
);
const terminal = terminalThemes["foom-dark"];
const terminalFile = {
  kind: "terminal-theme",
  name: "Terminal",
  background: terminal.background,
  foreground: terminal.foreground,
  cursor: terminal.cursor,
  ansi: ansiNames.map((key) => terminal[key]),
};
test("terminal selection can be set independently of ANSI bright black", () => {
  const selection = "#123aBC";
  const text = JSON.stringify({ ...terminalFile, selection });
  expect(parseThemeFile(text, "terminal-theme")).toMatchObject({
    theme: { selectionBackground: selection, brightBlack: terminal.brightBlack },
  });
});
test.each(["#12345678", "#123456ff", "#123", "#xx1234", "#123456\n", "transparent", null, 123456])(
  "rejects invalid terminal selection %j at its JSON path",
  (selection) => {
    const text = JSON.stringify({ ...terminalFile, selection });
    expect(() => parseThemeFile(text, "terminal-theme")).toThrow(
      expect.objectContaining({ path: "$.selection", reason: "not-a-color" }),
    );
  },
);
test("terminal syntax and exact keys are enforced", () => {
  for (const patch of [
    { ansi: [] },
    { ansi: null },
    { ansi: [...terminalFile.ansi.slice(0, 15), "url(x)"] },
    { cursor: "#fff" },
  ])
    expect(() =>
      parseThemeFile(JSON.stringify({ ...terminalFile, ...patch }), "terminal-theme"),
    ).toThrow(ThemeValidationError);
  expect(() =>
    parseThemeFile(
      JSON.stringify({ ...terminalFile, selectionBackground: "#123456" }),
      "terminal-theme",
    ),
  ).toThrow(expect.objectContaining({ path: "$", reason: "unknown-key" }));
});
test("user IDs accept bounded folder names and legacy filenames", () => {
  expect(isUserThemeId("user:my-theme")).toBe(true);
  expect(isUserThemeId("user:my-theme.json")).toBe(true);
  for (const value of [
    null,
    "eclipse-dark",
    "user:../evil.json",
    "user:.hidden.json",
    "user:a/b.json",
    "user:a\\b.json",
    `user:${"a".repeat(100)}.json`,
  ])
    expect(isUserThemeId(value)).toBe(false);
});

test("saved user choices resolve through catalogs and fall back without replacing the choice", async () => {
  const { parseInterfaceTheme, resolveInterfaceTheme, interfaceThemeSource } = await import(
    "../../../src/shared/interface-themes"
  );
  const { parseTerminalThemeChoice, resolveTerminalTheme } = await import(
    "../../../src/shared/terminal-themes"
  );
  const catalog = {
    interface: [{ id: "user:custom" as const, theme: interfaceThemes.moonlight }],
    terminal: [{ id: "user:custom" as const, name: "Custom", theme: terminalThemes.dracula }],
    errors: [],
  };
  expect(parseInterfaceTheme("user:custom")).toBe("user:custom");
  expect(parseTerminalThemeChoice("user:custom")).toBe("user:custom");
  for (const dark of [false, true]) {
    expect(resolveInterfaceTheme("user:custom.json", dark, catalog)).toEqual(
      interfaceThemes[dark ? "eclipse-dark" : "eclipse-light"],
    );
    expect(resolveTerminalTheme("user:custom.json", dark, catalog)).toEqual(
      terminalThemes[dark ? "foom-dark" : "foom-light"],
    );
    expect(resolveInterfaceTheme("user:custom", dark, catalog)).toEqual(interfaceThemes.moonlight);
    expect(resolveTerminalTheme("user:custom", dark, catalog)).toEqual(terminalThemes.dracula);
  }
  expect(interfaceThemeSource("user:custom", catalog)).toBe("light");
  expect(interfaceThemeSource("user:missing", catalog)).toBe("system");
  expect(interfaceThemeSource("user:missing")).toBe("system");
});
