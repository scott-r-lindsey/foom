import { expect, test, vi } from "vitest";
import {
  gitSlots,
  forgeSlots,
  runGitProcess,
  withGitMutation,
} from "../../../src/main/process-spawns";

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

test("PR adoptions queued behind local mutations leave both network permits for cleanup", async () => {
  const release = Promise.withResolvers<undefined>();
  const signal = new AbortController().signal;
  const creations = Array.from({ length: 2 }, () => withGitMutation(() => release.promise));
  const adopt = vi.fn(() => runGitProcess(() => Promise.resolve(), signal, true));
  const adoptions = Array.from({ length: 2 }, () => withGitMutation(adopt, { network: true }));
  // Cleanup runs fetch and remote-default discovery concurrently.
  const remote = vi.fn(() => release.promise);
  const cleanup = Array.from({ length: 2 }, () => runGitProcess(remote, signal, true));
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(remote).toHaveBeenCalledTimes(2);
    expect(adopt).not.toHaveBeenCalled();
  } finally {
    release.resolve(undefined);
    await Promise.all([...creations, ...adoptions, ...cleanup]);
  }
  expect(adopt).toHaveBeenCalledTimes(2);
});

test("network mutations waiting on background fetches leave Git slots for panel reads", async () => {
  const release = Promise.withResolvers<undefined>();
  const signal = new AbortController().signal;
  const fetch = vi.fn(() => release.promise);
  const background = Array.from({ length: 2 }, () => runGitProcess(fetch, signal, true));
  const adopt = vi.fn(() => release.promise);
  const adoptions = Array.from({ length: 2 }, () =>
    withGitMutation(() => runGitProcess(adopt, signal, true), { network: true }),
  );
  const local = vi.fn(() => Promise.resolve());
  await new Promise<void>((resolve) => setImmediate(resolve));
  const panel = runGitProcess(local, signal);
  try {
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(local).toHaveBeenCalledOnce();
    });
    expect(adopt).not.toHaveBeenCalled();
  } finally {
    release.resolve(undefined);
    await Promise.all([...background, ...adoptions, panel]);
  }
  expect(adopt).toHaveBeenCalledTimes(2);
});

test("a local mutation cannot start a network Git process", async () => {
  const work = vi.fn(() => Promise.resolve());
  const signal = new AbortController().signal;
  await expect(withGitMutation(() => runGitProcess(work, signal, true))).rejects.toThrow(
    "Network Git requires a network mutation reservation",
  );
  expect(work).not.toHaveBeenCalled();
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
