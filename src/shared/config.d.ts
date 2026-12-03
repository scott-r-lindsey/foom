import type { ThemeKind } from "./theme-file";
import type { SoundKind, SoundUpdate } from "./sound";
import type { Settings } from "./setup";
import type { CONFIG_SETTINGS } from "./config-settings";
export type ConfigSetting = (typeof CONFIG_SETTINGS)[number];
export type ConfigSettings = Partial<Pick<Settings, ConfigSetting>>;
export type ConfigWrite =
  | ConfigSettings
  | SoundUpdate
  | { agentEnablement: { id: string; enabled: boolean } };

export type ConfigFolderKind =
  | "config"
  | "settings"
  | "agent"
  | "forge"
  | ThemeKind
  | "sounds"
  | SoundKind;
