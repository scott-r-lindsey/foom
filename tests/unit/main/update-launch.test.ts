import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { newerLaunch, recordUpdateLaunch } from "../../../src/main/update-launch";

vi.mock("node:fs/promises", { spy: true });

const nightly = "1.4.0-nightly.20261130+abc1234";

test.each([
  ["1.10.0", "1.9.9", true],
  ["2.0.0", "1.9.99", true],
  ["1.4.1", "1.4.0", true],
  ["1.4.0", "1.4.0", false],
  ["1.4.0", "1.4.1", false],
  ["1.4.0", nightly, true],
  [nightly, "1.4.0", false],
  [nightly, "1.3.0", true],
  [nightly, "1.5.0-nightly.20261129+abc1234", false],
  [nightly, "1.4.0-nightly.20261129+abc1234", true],
  [nightly, "1.4.0-nightly.20261201+abc1234", false],
  [nightly, "1.4.0-nightly.20261130+fedcba9", false],
  ["1.4.1", "not a version", false],
  ["1.4.1", "1.4.0\n", false],
  ["1.4.1", "01.4.0", false],
  ["1.4.1", "1.4.0-beta", false],
  ["1.4.1", "1.4.0-nightly.20260230+abc1234", false],
  ["1.4.1", "1.4.0-nightly.20261301+abc1234", false],
  ["1.4.1", "1.4.00000000000", false],
  ["invalid", "1.4.0", false],
])("orders packaged versions %s and %s as %s", (next, previous, upgraded) => {
  expect(newerLaunch(next, previous)).toBe(upgraded);
});

test("orders different commits from one nightly day only with newer CI commit evidence", () => {
  const last = "1.4.0-nightly.20261130+fedcba9";
  const older = "2026-11-30T01:00:00Z";
  const newer = "2026-11-30T02:00:00Z";
  expect(newerLaunch(nightly, last, newer, older)).toBe(true);
  expect(newerLaunch(nightly, last, older, newer)).toBe(false);
  expect(newerLaunch(nightly, nightly, newer, older)).toBe(false);
  expect(newerLaunch(nightly, last, newer, "bad")).toBe(false);
  expect(newerLaunch(nightly, last, newer, "2026-11-29T01:00:00Z")).toBe(false);
});

test("reserves a notice only once and records downgrades as the next baseline", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foom-update-launch-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  expect(await recordUpdateLaunch(root, "1.3.0", undefined)).toBeUndefined();
  expect(await recordUpdateLaunch(root, nightly, undefined)).toBe(nightly);
  expect(await recordUpdateLaunch(root, nightly, undefined)).toBeUndefined();
  expect(await recordUpdateLaunch(root, "1.3.0", undefined)).toBeUndefined();
  expect(await recordUpdateLaunch(root, nightly, undefined)).toBe(nightly);
  expect(await recordUpdateLaunch(root, "bogus", undefined)).toBeUndefined();
  expect(await recordUpdateLaunch(root, nightly, undefined)).toBeUndefined();
});

test("invalid or unwritable version records do not produce a notice", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foom-update-launch-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "last-launched-version.json");
  for (const corrupt of ["{", "null", "[]", '{"version":false}', '{"version":"bad"}']) {
    await writeFile(file, corrupt);
    expect(await recordUpdateLaunch(root, nightly, undefined)).toBeUndefined();
  }
  await rm(file);
  await mkdir(file);
  expect(await recordUpdateLaunch(root, "2.0.0", undefined)).toBeUndefined();
});

test("a cleanup failure after saving the new version preserves the notice and its reservation", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foom-update-launch-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "last-launched-version.json"), '{"version":"1.3.0"}');
  vi.mocked(rm).mockRejectedValueOnce(new Error("fixture cleanup failure"));
  expect(await recordUpdateLaunch(root, nightly, undefined)).toBe(nightly);
  expect(await recordUpdateLaunch(root, nightly, undefined)).toBeUndefined();
});
