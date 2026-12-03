export const SETTINGS_URL = "app://bundle/settings.html";

const sections = {
  general: { step: 11, label: "General" },
  agents: { step: 1, label: "Agents" },
  forges: { step: 12, label: "Forges" },
  environment: { step: 10, label: "Environment" },
  hosts: { step: 13, label: "Hosts" },
  repositories: { step: 2, label: "Repositories" },
  appearance: { step: 5, label: "Appearance" },
  terminal: { step: 6, label: "Terminal" },
  sound: { step: 8, label: "Sound" },
  config: { step: 9, label: "Foom config" },
} as const;

export const settingsSections = Object.values(sections);

export type SettingsSection = keyof typeof sections;

export function settingsSection(value: unknown): value is SettingsSection {
  return typeof value === "string" && Object.hasOwn(sections, value);
}

export function settingsStep(section: SettingsSection): number {
  return sections[section].step;
}

export function sectionForStep(step: number): SettingsSection | undefined {
  for (const name of Object.keys(sections)) {
    if (settingsSection(name) && sections[name].step === step) return name;
  }
  return undefined;
}
