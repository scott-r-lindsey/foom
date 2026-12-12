import { isTerminalCursor } from "./terminal-cursor";
import { isWakeInput, isWakeToken } from "./agent-wake";
import { isChildInput } from "./child-input";
import { foregroundName } from "./foreground-name";
import { isAgentEvidence } from "./agent-evidence";
import { isTerminalTheme } from "./terminal-themes.js";
import type { HostRequest, HostResponse } from "./terminal-host";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function text(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0")
  );
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
export function hostRequest(value: unknown): value is HostRequest {
  if (
    !record(value) ||
    (value["theme"] !== undefined && !isTerminalTheme(value["theme"])) ||
    !text(value["id"]) ||
    !integer(value["request"], 1, Number.MAX_SAFE_INTEGER)
  )
    return false;
  switch (value["type"]) {
    case "create": {
      const spec = value["spec"];
      return (
        (value["dark"] === undefined || typeof value["dark"] === "boolean") &&
        (value["cursor"] === undefined || isTerminalCursor(value["cursor"])) &&
        record(spec) &&
        (spec["replaceEnvironment"] === undefined ||
          typeof spec["replaceEnvironment"] === "boolean") &&
        (spec["shellIntegration"] === undefined || typeof spec["shellIntegration"] === "boolean") &&
        (spec["settingsRecipe"] === undefined || typeof spec["settingsRecipe"] === "boolean") &&
        (spec["imagePaste"] === undefined || typeof spec["imagePaste"] === "boolean") &&
        text(spec["command"]) &&
        text(spec["cwd"]) &&
        Array.isArray(spec["args"]) &&
        spec["args"].length <= 256 &&
        spec["args"].every(
          (arg: unknown) => typeof arg === "string" && arg.length <= 65536 && !arg.includes("\0"),
        ) &&
        (spec["env"] === undefined ||
          (record(spec["env"]) &&
            !Array.isArray(spec["env"]) &&
            Object.entries(spec["env"]).every(
              ([key, value]) =>
                /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
                typeof value === "string" &&
                !value.includes("\0"),
            ))) &&
        integer(spec["cols"], 2, 500) &&
        integer(spec["rows"], 2, 300)
      );
    }
    case "cursor":
      return isTerminalCursor(value["cursor"]);
    case "theme":
      return typeof value["dark"] === "boolean";
    case "attach":
      return text(value["view"]);
    case "ping":
      return value["id"] === "host";
    case "screen":
    case "shutdown":
    case "detach":
    case "stop":
    case "kill":
      return true;
    case "wake-input":
      return isWakeInput(value["input"]) && isWakeToken(value["guard"]);
    case "child-input":
      return isChildInput(value["input"]);
    case "write":
      return typeof value["data"] === "string" && value["data"].length <= 65536;
    case "resize":
      return integer(value["cols"], 2, 500) && integer(value["rows"], 2, 300);
    case "acknowledge":
      return text(value["token"]) && integer(value["count"], 1, Number.MAX_SAFE_INTEGER);
    case "tail":
      return integer(value["lines"], 1, 10000);
    default:
      return false;
  }
}
export function hostResponse(value: unknown): value is HostResponse {
  if (!record(value)) return false;
  if (value["type"] === "activity")
    return (
      Array.isArray(value["entries"]) &&
      value["entries"].every(
        (entry: unknown) =>
          record(entry) &&
          text(entry["id"]) &&
          typeof entry["rate"] === "number" &&
          Number.isFinite(entry["rate"]) &&
          entry["rate"] >= 0,
      )
    );
  if (!text(value["id"])) return false;
  switch (value["type"]) {
    case "foreground":
      return typeof value["name"] === "string" && foregroundName(value["name"]) === value["name"];
    case "evidence":
      return isAgentEvidence(value["evidence"]);
    case "shell-state": {
      const state = value["state"];
      return (
        record(state) &&
        (state["phase"] === "running" ||
          (state["phase"] === "prompt" && integer(state["exitCode"], 0, 255)))
      );
    }
    case "output":
    case "quiet":
      return true;
    case "result":
      return (
        integer(value["request"], 1, Number.MAX_SAFE_INTEGER) &&
        (value["signaled"] === undefined || typeof value["signaled"] === "boolean") &&
        (value["cols"] === undefined || integer(value["cols"], 1, 1000)) &&
        (value["rows"] === undefined || integer(value["rows"], 1, 1000)) &&
        (value["title"] === undefined ||
          (typeof value["title"] === "string" && value["title"].length <= 4096)) &&
        Array.isArray(value["lines"]) &&
        value["lines"].length <= 10000 &&
        value["lines"].every((line: unknown) => typeof line === "string")
      );
    case "pong":
      return value["id"] === "host" && integer(value["request"], 1, Number.MAX_SAFE_INTEGER);
    case "error":
      return (
        integer(value["request"], 1, Number.MAX_SAFE_INTEGER) &&
        (value["reason"] === undefined || value["reason"] === "unknown-terminal")
      );
    case "data":
      return (
        text(value["view"]) &&
        text(value["token"]) &&
        typeof value["data"] === "string" &&
        (value["cursorBlink"] === undefined ||
          (value["data"] === "" && typeof value["cursorBlink"] === "boolean"))
      );
    case "exit":
      return integer(value["code"], -2147483648, 4294967295);
    default:
      return false;
  }
}
