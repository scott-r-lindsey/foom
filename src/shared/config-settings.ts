import { validAgentId } from "./providers/catalog";
import { isTerminalFont } from "./terminal-fonts";
import { parseAgentDefaults } from "./providers/arguments";
import type { ConfigSettings, ConfigSetting } from "./config";
import { parseInterfaceTheme } from "./interface-themes";
import { parseTerminalThemeChoice } from "./terminal-themes";
import { parseSoundSettings } from "./sounds";
import { ThemeValidationError, themeRecord } from "./theme-validation";
/** Interface zoom steps in percent; above 150 they follow Chromium's zoom steps. */
export const SCALES: readonly number[] = [80, 90, 100, 110, 120, 130, 140, 150, 175, 200, 250, 300];
export const CONFIG_SETTINGS = [
  "panelColor",
  "interfaceTheme",
  "interfaceScale",
  "terminalFontSize",
  "terminalFont",
  "terminalTheme",
  "sound",
  "agents",
  "agentArguments",
  "defaultAgent",
  "hooks",
  "restoreSessions",
  "showNewChildren",
  "closeFinishedAgents",
  "concurrentChildren",
  "reviewRounds",
  "recentRepositoryDays",
] as const;
export function isConfigSetting(key: string): key is ConfigSetting {
  return CONFIG_SETTINGS.some((allowed) => allowed === key);
}
/** Shared value rules for main's settings patches and the offline settings file. */
export function parseConfigSettings(value: unknown): ConfigSettings {
  const data = themeRecord(value, "$");
  const result: ConfigSettings = {};
  for (const [key, entry] of Object.entries(data)) {
    if (!isConfigSetting(key)) throw new ThemeValidationError("$", "unknown-key");
    if (key === "agentArguments") result.agentArguments = parseAgentDefaults(entry);
    else if (key === "defaultAgent" && (entry === null || validAgentId(entry)))
      result.defaultAgent = entry;
    else if (key === "interfaceTheme") result.interfaceTheme = parseInterfaceTheme(entry);
    else if (key === "terminalFont" && isTerminalFont(entry)) result.terminalFont = entry;
    else if (key === "terminalTheme") result.terminalTheme = parseTerminalThemeChoice(entry);
    else if (key === "sound") result.sound = parseSoundSettings(entry);
    else if (key === "closeFinishedAgents" && typeof entry === "boolean")
      result.closeFinishedAgents = entry;
    else if (
      key === "showNewChildren" &&
      (typeof entry === "boolean" ||
        entry === "always" ||
        entry === "never" ||
        entry === "orchestrator")
    )
      result.showNewChildren = typeof entry === "boolean" ? (entry ? "always" : "never") : entry;
    else if (key === "restoreSessions" && typeof entry === "boolean")
      result.restoreSessions = entry;
    else if (
      key === "concurrentChildren" &&
      typeof entry === "number" &&
      Number.isInteger(entry) &&
      entry >= 1 &&
      entry <= 16
    )
      result.concurrentChildren = entry;
    else if (
      key === "reviewRounds" &&
      typeof entry === "number" &&
      Number.isInteger(entry) &&
      entry >= 1 &&
      entry <= 10
    )
      result.reviewRounds = entry;
    else if (
      key === "recentRepositoryDays" &&
      typeof entry === "number" &&
      Number.isInteger(entry) &&
      entry >= 1 &&
      entry <= 365
    )
      result.recentRepositoryDays = entry;
    else if (key === "hooks" && typeof entry === "boolean") result.hooks = entry;
    else if (key === "agents") {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry))
        throw new Error("Invalid settings");
      const agents = themeRecord(entry, "$.agents");
      if (
        Object.keys(agents).length > 100 ||
        Object.entries(agents).some(
          ([id, enabled]) => !validAgentId(id) || typeof enabled !== "boolean",
        )
      )
        throw new Error("Invalid settings");
      result.agents = Object.fromEntries(
        Object.entries(agents).map(([id, enabled]) => [id, enabled === true]),
      );
    } else if (
      key === "panelColor" &&
      (entry === "vivid" || entry === "subtle" || entry === "plain")
    )
      result.panelColor = entry;
    else if (key === "interfaceScale" && typeof entry === "number" && SCALES.includes(entry))
      result.interfaceScale = entry;
    else if (
      key === "terminalFontSize" &&
      typeof entry === "number" &&
      Number.isInteger(entry) &&
      entry >= 10 &&
      entry <= 32
    )
      result.terminalFontSize = entry;
    else throw new Error("Invalid settings");
  }
  return result;
}

/** Disk-only migration. IPC and new settings patches reject the retired key. */
export function migrateAppearanceSettings(value: unknown): Record<string, unknown> {
  const data = { ...themeRecord(value, "$") };
  if (!Object.hasOwn(data, "colorMode")) return data;
  const mode = data["colorMode"];
  if (mode !== "system" && mode !== "light" && mode !== "dark")
    throw new ThemeValidationError("$.colorMode", "invalid-value");
  const choice = data["interfaceTheme"];
  if (choice !== undefined) parseInterfaceTheme(choice);
  if (choice === undefined || choice === "follow")
    data["interfaceTheme"] = mode === "system" ? "follow" : `eclipse-${mode}`;
  delete data["colorMode"];
  return data;
}
