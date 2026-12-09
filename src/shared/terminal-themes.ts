import { resolveInterfaceTheme } from "./interface-themes";
import type { InterfaceThemeChoice } from "./interface-theme";
import type { ThemeCatalog } from "./theme-file";
import { isUserThemeId } from "./theme-validation";
import type { TerminalTheme, TerminalThemeChoice, TerminalThemeId } from "./terminal-theme";
export const ansiNames = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

const base = {
  black: "#2e3436",
  red: "#cc0000",
  green: "#4e9a06",
  yellow: "#c4a000",
  blue: "#3465a4",
  magenta: "#75507b",
  cyan: "#06989a",
  white: "#d3d7cf",
  brightBlack: "#555753",
  brightRed: "#ef2929",
  brightGreen: "#8ae234",
  brightYellow: "#fce94f",
  brightBlue: "#729fcf",
  brightMagenta: "#ad7fa8",
  brightCyan: "#34e2e2",
  brightWhite: "#eeeeec",
};
const solarized = {
  black: "#073642",
  red: "#dc322f",
  green: "#859900",
  yellow: "#b58900",
  blue: "#268bd2",
  magenta: "#d33682",
  cyan: "#2aa198",
  white: "#eee8d5",
  brightBlack: "#002b36",
  brightRed: "#cb4b16",
  brightGreen: "#586e75",
  brightYellow: "#657b83",
  brightBlue: "#839496",
  brightMagenta: "#6c71c4",
  brightCyan: "#93a1a1",
  brightWhite: "#fdf6e3",
};
export const terminalThemes: Readonly<Record<Exclude<TerminalThemeId, "follow">, TerminalTheme>> = {
  "foom-dark": {
    ...base,
    foreground: "#f4efff",
    background: "#05040a",
    cursor: "#9b6bff",
    selectionBackground: "#251d3f",
  },
  "foom-light": {
    ...base,
    foreground: "#14101f",
    background: "#f3f0fa",
    cursor: "#5b2bd9",
    selectionBackground: "#ddd6ee",
  },
  "solarized-dark": {
    ...solarized,
    foreground: "#839496",
    background: "#002b36",
    cursor: "#93a1a1",
    selectionBackground: "#073642",
  },
  "solarized-light": {
    ...solarized,
    foreground: "#657b83",
    background: "#fdf6e3",
    cursor: "#586e75",
    selectionBackground: "#eee8d5",
  },
  risograph: {
    foreground: "#1b1d3a",
    background: "#f4f4ec",
    cursor: "#5a2fd6",
    selectionBackground: "#6c6f8c",
    black: "#1b1d3a",
    red: "#c0392b",
    green: "#1d7a4a",
    yellow: "#7a6a00",
    blue: "#0060a8",
    magenta: "#6a3fc8",
    cyan: "#00777f",
    white: "#c9c9bb",
    brightBlack: "#6c6f8c",
    brightRed: "#a8261a",
    brightGreen: "#13663b",
    brightYellow: "#5e5200",
    brightBlue: "#004c86",
    brightMagenta: "#5225b0",
    brightCyan: "#005f66",
    brightWhite: "#e7e7da",
  },
  machinist: {
    foreground: "#d5dde5",
    background: "#0f1215",
    cursor: "#a08cff",
    selectionBackground: "#55606c",
    black: "#1b2026",
    red: "#e8706a",
    green: "#86c991",
    yellow: "#d9c78a",
    blue: "#78a7de",
    magenta: "#b99aea",
    cyan: "#72c7cc",
    white: "#c3ccd6",
    brightBlack: "#55606c",
    brightRed: "#ff9590",
    brightGreen: "#aee8b5",
    brightYellow: "#efe0ad",
    brightBlue: "#a3c7f2",
    brightMagenta: "#d5bfff",
    brightCyan: "#a2e6e8",
    brightWhite: "#f2f6fa",
  },
  sumi: {
    foreground: "#1a1917",
    background: "#f5f5f1",
    cursor: "#1a1917",
    selectionBackground: "#91908a",
    black: "#1a1917",
    red: "#a8352c",
    green: "#2f6b40",
    yellow: "#6b6012",
    blue: "#34507a",
    magenta: "#5c3fae",
    cyan: "#2c6a6c",
    white: "#cfcdc6",
    brightBlack: "#6b6862",
    brightRed: "#8c2a22",
    brightGreen: "#255634",
    brightYellow: "#524a0c",
    brightBlue: "#263d5e",
    brightMagenta: "#472f8f",
    brightCyan: "#215254",
    brightWhite: "#e8e7e2",
  },
  greenbar: {
    foreground: "#1f2420",
    background: "#fbfcf8",
    cursor: "#24589a",
    selectionBackground: "#889d8e",
    black: "#1f2420",
    red: "#b3362b",
    green: "#24703f",
    yellow: "#716410",
    blue: "#24589a",
    magenta: "#6238c2",
    cyan: "#1d6f73",
    white: "#c9dacc",
    brightBlack: "#66736a",
    brightRed: "#952a20",
    brightGreen: "#1a5a31",
    brightYellow: "#574d08",
    brightBlue: "#18427a",
    brightMagenta: "#4c27a6",
    brightCyan: "#14585b",
    brightWhite: "#e6f0e7",
  },
  contour: {
    foreground: "#1d2116",
    background: "#f3f4ea",
    cursor: "#1c6585",
    selectionBackground: "#989e82",
    black: "#1d2116",
    red: "#b0392c",
    green: "#2f6f2a",
    yellow: "#6e6a10",
    blue: "#1c6585",
    magenta: "#6340c0",
    cyan: "#1f7270",
    white: "#cfd2b8",
    brightBlack: "#686e58",
    brightRed: "#922d22",
    brightGreen: "#245a20",
    brightYellow: "#55520a",
    brightBlue: "#134e68",
    brightMagenta: "#4e2ea6",
    brightCyan: "#165a58",
    brightWhite: "#e6e8d6",
  },
  vectorscope: {
    background: "#050807",
    foreground: "#bff5d2",
    cursor: "#7dffb0",
    selectionBackground: "#293d34",
    black: "#0e1613",
    red: "#ff7b72",
    green: "#5ff29a",
    yellow: "#d8ee7a",
    blue: "#6fb4ff",
    magenta: "#b49cff",
    cyan: "#5fe6d2",
    white: "#b9dcc8",
    brightBlack: "#4b6b5c",
    brightRed: "#ffa49c",
    brightGreen: "#9dffc2",
    brightYellow: "#ecffad",
    brightBlue: "#a5d0ff",
    brightMagenta: "#d2c3ff",
    brightCyan: "#9cf7ea",
    brightWhite: "#effff5",
  },
  bathysphere: {
    background: "#04161a",
    foreground: "#cdeff2",
    cursor: "#3ddcf5",
    selectionBackground: "#173c45",
    black: "#0b262c",
    red: "#ff7a78",
    green: "#62e0a2",
    yellow: "#e3da8a",
    blue: "#58aeff",
    magenta: "#b7a2ff",
    cyan: "#3fe0e0",
    white: "#bcdfe3",
    brightBlack: "#426e75",
    brightRed: "#ffa19d",
    brightGreen: "#95f4c3",
    brightYellow: "#f3eeb4",
    brightBlue: "#92ccff",
    brightMagenta: "#d4c8ff",
    brightCyan: "#92f4f1",
    brightWhite: "#effdff",
  },
  "night-market": {
    background: "#0a0612",
    foreground: "#ece4ff",
    cursor: "#3ef0ff",
    selectionBackground: "#382a53",
    black: "#1a1229",
    red: "#ff6b81",
    green: "#4dfba8",
    yellow: "#f0f27a",
    blue: "#5c9dff",
    magenta: "#c08bff",
    cyan: "#3ef0ff",
    white: "#d6cdee",
    brightBlack: "#5c4d7d",
    brightRed: "#ff97a6",
    brightGreen: "#8dffc8",
    brightYellow: "#f8f9b0",
    brightBlue: "#94bdff",
    brightMagenta: "#d9b8ff",
    brightCyan: "#93f7ff",
    brightWhite: "#faf7ff",
  },
  dracula: {
    foreground: "#f8f8f2",
    background: "#282a36",
    cursor: "#f8f8f2",
    selectionBackground: "#44475a",
    black: "#21222c",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#bd93f9",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
};
export const terminalThemeOptions: readonly { id: TerminalThemeId; name: string }[] = [
  { id: "follow", name: "Default" },
  { id: "foom-light", name: "Foom Light" },
  { id: "foom-dark", name: "Foom Dark" },
  { id: "solarized-light", name: "Solarized Light" },
  { id: "solarized-dark", name: "Solarized Dark" },
  { id: "dracula", name: "Dracula" },
  { id: "machinist", name: "Machinist Terminal" },
  { id: "risograph", name: "Risograph Terminal" },
  { id: "sumi", name: "Sumi Terminal" },
  { id: "greenbar", name: "Greenbar Terminal" },
  { id: "contour", name: "Contour Terminal" },
  { id: "vectorscope", name: "Vectorscope Terminal" },
  { id: "bathysphere", name: "Bathysphere Terminal" },
  { id: "night-market", name: "Night Market Terminal" },
];
const keys = ["foreground", "background", "cursor", "selectionBackground", ...ansiNames] as const;

/** Host and renderer preserve OSC overrides while the resolved colors are unchanged. */
export function terminalPaletteKey(theme: TerminalTheme): string {
  return keys.map((key) => theme[key].toLowerCase()).join("");
}

export function isTerminalTheme(value: unknown): value is TerminalTheme {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => {
      const color: unknown = Reflect.get(value, key);
      return (
        Object.hasOwn(value, key) && typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
      );
    })
  );
}
export function parseTerminalThemeChoice(value: unknown): TerminalThemeChoice {
  if (isUserThemeId(value)) return value;
  if (typeof value === "string") {
    const option = terminalThemeOptions.find((option) => option.id === value);
    if (option) return option.id;
  } else if (isTerminalTheme(value)) return { ...value };
  throw new Error("Invalid terminal theme");
}
export function resolveTerminalTheme(
  choice: TerminalThemeChoice,
  dark: boolean,
  catalog?: ThemeCatalog,
): TerminalTheme {
  if (typeof choice !== "string") return choice;
  if (isUserThemeId(choice))
    return (
      catalog?.terminal.find((entry) => entry.id === choice)?.theme ??
      terminalThemes[dark ? "foom-dark" : "foom-light"]
    );
  return terminalThemes[choice === "follow" ? (dark ? "foom-dark" : "foom-light") : choice];
}

/** Preserve live native appearance following when there is no available companion. */
export function terminalChoiceForInterface(
  terminal: TerminalThemeChoice,
  choice: InterfaceThemeChoice,
  dark: boolean,
  catalog?: ThemeCatalog,
): TerminalThemeChoice {
  const selected =
    terminal === "follow"
      ? (resolveInterfaceTheme(choice, dark, catalog).terminalPalette ?? "follow")
      : terminal;
  if (isUserThemeId(selected))
    return catalog?.terminal.find(({ id }) => id === selected)?.theme ?? "follow";
  return selected;
}

export function terminalDefaultName(
  choice: InterfaceThemeChoice,
  dark: boolean,
  catalog?: ThemeCatalog,
): string {
  const theme = resolveInterfaceTheme(choice, dark, catalog);
  const companion = theme.terminalPalette;
  return (
    terminalThemeOptions.find(({ id }) => id === companion)?.name ??
    catalog?.terminal.find(({ id }) => id === companion)?.name ??
    (theme.base === "dark" ? "Foom Dark" : "Foom Light")
  );
}
