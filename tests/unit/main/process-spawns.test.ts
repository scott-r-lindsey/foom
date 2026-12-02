import { expect, test, vi } from "vitest";
import { gitSlots, forgeSlots } from "../../../src/main/process-spawns";

test("Git and forge slots bound concurrency and release capacity after cancellation and failure", async () => {
  const hold = Promise.withResolvers<boolean>();
  const ran: number[] = [];
  const active = Array.from({ length: 4 }, () => gitSlots.run(() => hold.promise));
  const controller = new AbortController();
  const cancelled = gitSlots.run(() => Promise.resolve(ran.push(0)), controller.signal);
  const failed = gitSlots.run(() => {
    ran.push(1);
    return Promise.reject(new Error("child failed"));
  });
  const next = gitSlots.run(() => Promise.resolve(ran.push(2)));
  controller.abort();
  await expect(cancelled).rejects.toThrow();
  expect(ran).toEqual([]);
  await forgeSlots.run(() => Promise.resolve());
  hold.resolve(true);
  await expect(failed).rejects.toThrow("child failed");
  await Promise.all([...active, next]);
  expect(ran).toEqual([1, 2]);
});

test("debug counters contain only fixed spawn purposes", async () => {
  vi.resetModules();
  vi.stubEnv("FOOM_DEBUG_SPAWNS", "1");
  try {
    const { countSpawn, spawnCounts, countSidebar, sidebarCounts } = await import(
      "../../../src/main/process-spawns"
    );
    countSpawn("git", ["--no-optional-locks", "status", "--", "private-file"]);
    countSpawn("git", ["unknown-private-name"]);
    countSidebar("joined");
    countSidebar("joined");
    countSidebar("published");
    expect(sidebarCounts()).toEqual({ joined: 2, published: 1 });
    countSpawn("login-PATH");
    countSpawn("forge");
    countSpawn("forge");
    expect(spawnCounts()).toEqual({ "git status": 1, "git other": 1, "login-PATH": 1, forge: 2 });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a mutation reserves capacity before validating and can run nested Git with the pool full", async () => {
  const { gitSlots, runGitProcess, withGitMutation } = await import(
    "../../../src/main/process-spawns"
  );
  const release = Promise.withResolvers<boolean>();
  const blockers = Array.from({ length: 3 }, () => gitSlots.run(() => release.promise));
  const events: string[] = [];
  const signal = new AbortController().signal;
  try {
    await withGitMutation(async () => {
      await Promise.all(
        ["first", "second"].map((name) =>
          runGitProcess(async () => {
            events.push(name);
            await Promise.resolve();
            events.push(name);
          }, signal),
        ),
      );
      await withGitMutation(() =>
        runGitProcess(() => {
          events.push("mutate");
          return Promise.resolve();
        }, signal),
      );
    });
    expect(events).toEqual(["first", "first", "second", "second", "mutate"]);
  } finally {
    release.resolve(true);
    await Promise.all(blockers);
  }
});
