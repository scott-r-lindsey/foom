import { expect, test } from "vitest";
import { sectionForStep, settingsSection, settingsStep } from "../../../src/shared/settings-window";

test("the window routes only known sections and maps navigation in both directions", () => {
  expect(settingsSection("terminal")).toBe(true);
  expect(settingsStep("terminal")).toBe(6);
  expect(sectionForStep(6)).toBe("terminal");
  expect(sectionForStep(0)).toBeUndefined();
  for (const value of [null, [], "welcome", "prototype", "toString", 6])
    expect(settingsSection(value)).toBe(false);
});
