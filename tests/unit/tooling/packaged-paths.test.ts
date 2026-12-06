import { posix, win32 } from "node:path";
import { expect, test } from "vitest";
import { buildArchiveEntry } from "../../electron/packaged-paths.js";

test("packaged smoke uses native separators for ASAR build entries", () => {
  const artwork = "theme-art/machinist/empty.png";
  expect(buildArchiveEntry(artwork, win32)).toBe("build\\theme-art\\machinist\\empty.png");
  expect(buildArchiveEntry("build-metadata.json", win32)).toBe("build\\build-metadata.json");
  expect(buildArchiveEntry(artwork, posix)).toBe("build/theme-art/machinist/empty.png");
});
