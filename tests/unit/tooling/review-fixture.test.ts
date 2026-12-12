import { expect, test, vi } from "vitest";
import { reviewFixtureInspection } from "../../electron/review-fixture.js";

const checkout = () => ({
  repository: "/fixture",
  refresh: 2,
  sampledRefresh: 1,
  inspectedHead: "head",
});

test("serial forge validations share one inspection only within a pending review refresh", async () => {
  const git = vi.fn(() => Promise.resolve("origin"));
  const inspect = reviewFixtureInspection(git, "/fixture");
  const entry = checkout();
  for (let i = 0; i < 8; i++) expect(await inspect(entry, true)).toBe("origin");
  expect(git).toHaveBeenCalledTimes(1);
  await inspect({ ...entry }, true);
  entry.refresh++;
  await inspect(entry, true);
  entry.inspectedHead = "new";
  await inspect(entry, true);
  expect(git).toHaveBeenCalledTimes(4);
});

test("initial, settled, board, remote and unrelated inspections always run", async () => {
  const git = vi.fn(() => Promise.resolve("origin"));
  const inspect = reviewFixtureInspection(git, "/fixture");
  for (const entry of [
    { ...checkout(), sampledRefresh: -1 },
    { ...checkout(), sampledRefresh: 2 },
    { ...checkout(), repository: "/other" },
    { ...checkout(), remoteCheckout: {} },
  ]) {
    await inspect(entry, true);
    await inspect(entry, true);
  }
  const board = checkout();
  await inspect(board, false);
  await inspect(board, false);
  expect(git).toHaveBeenCalledTimes(10);
});

test("failed and superseded inspections cannot supply a later review sample", async () => {
  const entry = checkout();
  const git = vi.fn(() => Promise.resolve("origin")).mockRejectedValueOnce(new Error("offline"));
  const inspect = reviewFixtureInspection(git, "/fixture");
  await expect(inspect(entry, true)).rejects.toThrow("offline");
  const pending = inspect(entry, true);
  entry.refresh++;
  await pending;
  await inspect(entry, true);
  expect(git).toHaveBeenCalledTimes(3);
});
