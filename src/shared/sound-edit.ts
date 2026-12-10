import type { SoundChoices, SoundSettings } from "./sound";
import { parseSoundSettings, sameSound, SOUND_KINDS } from "./sounds";

export type SoundEdit = Partial<Omit<SoundSettings, "choices">> & {
  choices?: Partial<SoundSettings["choices"]>;
};

const controls = ["volume", "muted", "working", "workingVolume", "alerts", "alertVolume"] as const;
export function applySoundSuggestions(
  current: SoundChoices,
  suggestions: Partial<SoundChoices>,
): SoundChoices {
  const choices = { ...current, ...suggestions };
  // Keep the current Needs you choice if the suggested one would duplicate another alert.
  const attention = choices["needs-you"];
  if (sameSound(attention, choices.done) || sameSound(attention, choices.refusal))
    choices["needs-you"] = current["needs-you"];
  for (const kind of ["done", "refusal"] as const)
    if (sameSound(choices["needs-you"], choices[kind])) choices[kind] = current[kind];
  return choices;
}

export function changedSound(before: SoundSettings, after: SoundSettings): SoundEdit {
  const edit: SoundEdit = {};
  const { volume, muted, working, workingVolume, alerts, alertVolume } = after;
  if (volume !== before.volume) edit.volume = volume;
  if (muted !== before.muted) edit.muted = muted;
  if (working !== before.working) edit.working = working;
  if (workingVolume !== before.workingVolume) edit.workingVolume = workingVolume;
  if (alerts !== before.alerts) edit.alerts = alerts;
  if (alertVolume !== before.alertVolume) edit.alertVolume = alertVolume;
  for (const kind of SOUND_KINDS) {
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
    !Object.keys(choices).every((key) => SOUND_KINDS.some((kind) => kind === key))
  )
    throw new Error("Invalid recording edit");
  return parseSoundSettings({ ...before, ...edit, choices: { ...before.choices, ...choices } });
}
