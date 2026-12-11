import { expect, test } from "vitest";
import { inheritedEnvironment } from "../../../src/main/inherited-environment";

test("inherited environment omits npm, Electron, Foom and parent-agent variables", () => {
  expect(
    inheritedEnvironment({ A: "1", npm_x: "2", ELECTRON_RUN: "3", FOOM_X: "4", CLAUDECODE: "1" }),
  ).toEqual({ A: "1" });
});
