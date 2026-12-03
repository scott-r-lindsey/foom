import type { SoundSettings } from "./sound";
import { parseSoundSettings } from "./sounds";

export type SoundEdit = Partial<Omit<SoundSettings, "choices">> & {
  choices?: Partial<SoundSettings["choices"]>;
};

const controls = ["volume", "muted", "working", "workingVolume", "alerts", "alertVolume"] as const;
const recordings = ["working", "done", "needs-you", "refusal"] as const;

export function changedSound(before: SoundSettings, after: SoundSettings): SoundEdit {
  const edit: SoundEdit = {};
  const { volume, muted, working, workingVolume, alerts, alertVolume } = after;
  if (volume !== before.volume) edit.volume = volume;
  if (muted !== before.muted) edit.muted = muted;
  if (working !== before.working) edit.working = working;
  if (workingVolume !== before.workingVolume) edit.workingVolume = workingVolume;
  if (alerts !== before.alerts) edit.alerts = alerts;
  if (alertVolume !== before.alertVolume) edit.alertVolume = alertVolume;
  for (const kind of recordings) {
    const choice = after.choices[kind];
    if (
      choice.source !== before.choices[kind].source ||
      choice.file !== before.choices[kind].file
    ) {
      edit.choices ??= {};
      edit.choices[kind] = choice;
    }
  }
  return edit;
}

export function applySoundEdit(
  before: SoundSettings,
  edit: unknown,
  masterOnly = false,
): SoundSettings {
  if (typeof edit !== "object" || edit === null || Array.isArray(edit))
    throw new Error("Invalid sound edit");
  const keys = Object.keys(edit);
  if (
    !keys.every((key) =>
      masterOnly
        ? key === "volume" || key === "muted"
        : key === "choices" || controls.some((field) => field === key),
    )
  )
    throw new Error("Invalid sound edit");
  const choices = "choices" in edit ? edit.choices : {};
  if (
    typeof choices !== "object" ||
    choices === null ||
    Array.isArray(choices) ||
    !Object.keys(choices).every((key) => recordings.some((kind) => kind === key))
  )
    throw new Error("Invalid recording edit");
  return parseSoundSettings({ ...before, ...edit, choices: { ...before.choices, ...choices } });
}
