import type { TerminalCursor, TerminalCursorStyle } from "./setup";

export const DEFAULT_TERMINAL_CURSOR: Readonly<TerminalCursor> = {
  cursorStyle: "block",
  cursorBlink: true,
};

export function isTerminalCursorStyle(value: unknown): value is TerminalCursorStyle {
  return value === "block" || value === "bar" || value === "underline";
}

export function isTerminalCursor(value: unknown): value is TerminalCursor {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 2 &&
    "cursorStyle" in value &&
    isTerminalCursorStyle(value.cursorStyle) &&
    "cursorBlink" in value &&
    typeof value.cursorBlink === "boolean"
  );
}
