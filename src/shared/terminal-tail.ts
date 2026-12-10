export const MAX_TERMINAL_TAIL_LENGTH = 131_072;
export const RECOVERED_TAIL_LINES = 80;

/** Keep the original physical lines so main can apply the live-tail pipeline. */
export function isBoundedRawTail(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > RECOVERED_TAIL_LINES) return false;
  let length = Math.max(0, value.length - 1);
  for (const line of value) {
    if (typeof line !== "string") return false;
    length += line.length;
    if (length > MAX_TERMINAL_TAIL_LENGTH) return false;
  }
  return true;
}
