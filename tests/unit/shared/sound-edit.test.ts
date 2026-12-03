import { expect, test } from "vitest";
import { applySoundEdit, changedSound } from "../../../src/shared/sound-edit";
import { DEFAULT_SOUND } from "../../../src/shared/sounds";

test("independent sound controls preserve one another across owners", () => {
  const footer = changedSound(DEFAULT_SOUND, { ...DEFAULT_SOUND, volume: 0.25, muted: true });
  const settings = changedSound(DEFAULT_SOUND, {
    ...DEFAULT_SOUND,
    working: !DEFAULT_SOUND.working,
    workingVolume: 0.42,
    alerts: !DEFAULT_SOUND.alerts,
    alertVolume: 0.82,
    choices: { ...DEFAULT_SOUND.choices, done: { source: "user", file: "test.wav" } },
  });
  expect(footer).toEqual({ volume: 0.25, muted: true });
  const first = applySoundEdit(DEFAULT_SOUND, footer, true);
  expect(applySoundEdit(first, settings)).toEqual({
    ...DEFAULT_SOUND,
    ...footer,
    ...settings,
    choices: { ...DEFAULT_SOUND.choices, ...settings.choices },
  });
  expect(changedSound(DEFAULT_SOUND, DEFAULT_SOUND)).toEqual({});
});

test.each([
  null,
  [],
  "volume",
  { unrelated: false },
  { choices: null },
  { choices: [] },
  { choices: { unknown: { source: "user", file: "test.wav" } } },
  { volume: 10 },
])("rejects malformed sound edits (%j)", (edit) => {
  expect(() => applySoundEdit(DEFAULT_SOUND, edit)).toThrow();
});

test("the board's edit accepts master controls only", () => {
  expect(() => applySoundEdit(DEFAULT_SOUND, { choices: {} }, true)).toThrow();
  expect(() => applySoundEdit(DEFAULT_SOUND, { alerts: false }, true)).toThrow();
});
