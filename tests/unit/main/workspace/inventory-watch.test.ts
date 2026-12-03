import { mkdtemp, mkdir, rm, symlink, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  InventoryWatch,
  inventoryWatchPaths,
} from "../../../../src/main/workspace/inventory-watch";

afterEach(() => vi.useRealTimers());
function fixture() {
  vi.useFakeTimers();
  const handles: { change(name?: string): void; error(): void; close: ReturnType<typeof vi.fn> }[] =
    [];
  const paths = vi
    .fn<(path: string) => Promise<string[]>>()
    .mockResolvedValue(["/git", "/git/refs"]);
  const changed = vi.fn();
  const watch = vi.fn((_path: string, change: (name?: string) => void) => {
    const handle = {
      change,
      error: () => {},
      close: vi.fn(),
      on: (_event: "error", error: () => void) => {
        handle.error = error;
      },
    };
    handles.push(handle);
    return handle;
  });
  const invalidate = vi.fn();
  return {
    handles,
    paths,
    changed,
    invalidate,
    watch,
    watcher: new InventoryWatch(paths, changed, watch, invalidate),
  };
}

test("debounces bursts, rebuilds watches, and disposes removed repositories and pending timers", async () => {
  const f = fixture();
  f.watcher.sync([{ path: "/repo" }]);
  await f.watcher.whenSettled("/repo");
  f.watcher.sync([{ path: "/repo" }]);
  expect(f.paths).toHaveBeenCalledTimes(2);
  f.handles[0]?.change();
  await vi.advanceTimersByTimeAsync(250);
  f.handles[1]?.change();
  await vi.advanceTimersByTimeAsync(299);
  expect(f.changed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.changed).toHaveBeenCalledTimes(1);
  expect(f.paths).toHaveBeenCalledTimes(4);
  expect(f.handles[0]?.close).toHaveBeenCalledOnce();
  f.handles[2]?.change();
  f.watcher.sync([]);
  await vi.runAllTimersAsync();
  expect(f.changed).toHaveBeenCalledTimes(1);
  f.handles[2]?.change();
  f.handles[2]?.error();
  f.watcher.dispose();
  f.watcher.sync([{ path: "/repo" }]);
  expect(f.paths).toHaveBeenCalledTimes(4);
});

test("ignores index, logs and temporary lock traffic and coalesces HEAD and ref changes", async () => {
  const f = fixture();
  const admin = join("/git", "worktrees", "topic");
  f.paths.mockResolvedValue(["/git", join("/git", "refs"), admin, join("/git", "refs", "heads")]);
  f.watcher.sync([{ path: "/repo" }]);
  await Promise.resolve();
  for (const file of ["index", "index.lock", "logs", "FETCH_HEAD"]) {
    f.handles[0]?.change(file);
    f.handles[2]?.change(file);
  }
  f.handles[1]?.change("tags");
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.changed).not.toHaveBeenCalled();
  f.handles[0]?.change("HEAD");
  f.handles[2]?.change("locked");
  await vi.advanceTimersByTimeAsync(300);
  expect(f.changed).toHaveBeenCalledExactlyOnceWith("/repo", false);
  expect(f.paths).toHaveBeenCalledTimes(2);
  f.handles[3]?.change("topic");
  await vi.advanceTimersByTimeAsync(300);
  expect(f.paths).toHaveBeenCalledTimes(4);
  expect(f.changed).toHaveBeenLastCalledWith("/repo", true);
  f.handles[6]?.change("config.worktree");
  await vi.advanceTimersByTimeAsync(300);
  expect(f.paths).toHaveBeenCalledTimes(4);
  expect(f.changed).toHaveBeenLastCalledWith("/repo", false);
  f.watcher.dispose();
});

test("invalidates a checkout immediately and releases readers after ref discovery", async () => {
  const f = fixture();
  f.watcher.sync([{ path: "/repo" }]);
  await f.watcher.whenSettled("/repo");
  f.handles[0]?.change("HEAD");
  expect(f.invalidate).toHaveBeenCalledExactlyOnceWith("/repo", true);
  const published = vi.fn();
  const waiting = f.watcher.whenSettled("/repo")?.then(published);
  f.handles[1]?.change("heads");
  await vi.advanceTimersByTimeAsync(299);
  expect(published).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await waiting;
  expect(f.changed).toHaveBeenCalledOnce();
  expect(published).toHaveBeenCalledOnce();
  expect(f.watcher.whenSettled("/repo")).toBeUndefined();
  expect(f.watcher.isHealthy("/repo")).toBe(true);
  f.watcher.dispose();
});

test.each(["throw", "paths"])(
  "watch %s errors close handles and leave focus refresh as the backstop",
  async (failure) => {
    const f = fixture();
    if (failure === "throw")
      f.watch.mockImplementationOnce(() => {
        throw new Error("unsupported");
      });
    if (failure === "paths") f.paths.mockRejectedValueOnce(new Error("gone"));
    f.watcher.sync([{ path: "/repo" }]);
    await Promise.resolve();
    f.handles[0]?.change();
    await vi.runAllTimersAsync();
    expect(f.changed).toHaveBeenCalledOnce();
    expect(f.watcher.isHealthy("/repo")).toBe(false);
    f.watcher.sync([{ path: "/repo" }]);
    expect(f.paths).toHaveBeenCalledOnce();
    for (const handle of f.handles) expect(handle.close).toHaveBeenCalledOnce();
    f.watcher.dispose();
  },
);

test("a continuous deleted-directory event stream cannot starve inventory refresh", async () => {
  const f = fixture();
  f.watcher.sync([{ path: "/repo" }]);
  await f.watcher.whenSettled("/repo");
  f.paths.mockResolvedValue(["/git"]);
  for (let elapsed = 0; elapsed < 1000; elapsed += 100) {
    expect(f.changed).not.toHaveBeenCalled();
    f.handles[1]?.change();
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(f.changed).toHaveBeenCalledOnce();
  expect(f.paths).toHaveBeenCalledTimes(4);
  expect(f.handles[1]?.close).toHaveBeenCalledOnce();
  f.handles[1]?.change();
  await vi.runAllTimersAsync();
  expect(f.changed).toHaveBeenCalledOnce();
  f.handles[2]?.change();
  await vi.advanceTimersByTimeAsync(300);
  expect(f.changed).toHaveBeenCalledTimes(2);
  f.watcher.dispose();
});

test.each(["before", "after"])(
  "a deleted-directory error %s a parent event preserves the debounced rebuild",
  async (order) => {
    const f = fixture();
    f.watcher.sync([{ path: "/repo" }]);
    await f.watcher.whenSettled("/repo");
    f.paths.mockResolvedValue(["/git"]);
    if (order === "before") f.handles[1]?.error();
    f.handles[0]?.change();
    if (order === "after") f.handles[1]?.error();
    expect(f.handles[0]?.close).not.toHaveBeenCalled();
    expect(f.handles[1]?.close).toHaveBeenCalledOnce();
    expect(f.changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(f.paths).toHaveBeenCalledTimes(4);
    expect(f.changed).toHaveBeenCalledOnce();
    expect(f.handles[1]?.close).toHaveBeenCalledOnce();
    f.handles[2]?.change();
    await vi.advanceTimersByTimeAsync(300);
    expect(f.changed).toHaveBeenCalledTimes(2);
    f.watcher.dispose();
  },
);

test("watch errors alone refresh after settling without retries or closing healthy watches", async () => {
  const f = fixture();
  f.watcher.sync([{ path: "/repo" }]);
  await Promise.resolve();
  f.handles[1]?.error();
  f.handles[1]?.error();
  expect(f.watcher.isHealthy("/repo")).toBe(false);
  await vi.advanceTimersByTimeAsync(299);
  expect(f.changed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.changed).toHaveBeenCalledOnce();
  expect(f.handles[0]?.close).not.toHaveBeenCalled();
  expect(f.handles[1]?.close).toHaveBeenCalledOnce();
  await vi.runAllTimersAsync();
  expect(f.paths).toHaveBeenCalledTimes(2);
  f.watcher.dispose();
});

test.each(["remove", "dispose"])(
  "does not install watches after %s during path discovery",
  async (action) => {
    const f = fixture();
    let finish: (paths: string[]) => void = () => {};
    f.paths.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    f.watcher.sync([{ path: "/repo" }]);
    if (action === "remove") f.watcher.sync([]);
    else f.watcher.dispose();
    finish(["/git"]);
    await Promise.resolve();
    expect(f.watch).not.toHaveBeenCalled();
    f.watcher.dispose();
  },
);

test("validates paths and refuses redirected metadata while tolerating absent optional directories", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "foom-watch-paths-")));
  try {
    expect(await inventoryWatchPaths(root)).toEqual([root]);
    for (const path of ["relative", `${root}/../other`, `${root}\0`])
      await expect(inventoryWatchPaths(path)).rejects.toThrow("Invalid");
    await writeFile(join(root, "refs"), "not a directory");
    await expect(inventoryWatchPaths(root)).rejects.toThrow("Invalid");
    await rm(join(root, "refs"));
    await mkdir(join(root, "target"));
    await symlink(join(root, "target"), join(root, "refs"), "junction");
    await expect(inventoryWatchPaths(root)).rejects.toThrow("Invalid");
    await expect(inventoryWatchPaths(join(root, "refs"))).rejects.toThrow("redirected");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the native directory watcher forwards a replaced HEAD without a metadata rescan", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "foom-watch-head-")));
  const result = Promise.withResolvers<readonly [string, boolean]>();
  const paths = vi.fn(() => Promise.resolve([directory]));
  const watcher = new InventoryWatch(paths, (repo, refsOnly) => {
    result.resolve([repo, refsOnly]);
  });
  try {
    watcher.sync([{ path: directory }]);
    await watcher.whenSettled(directory);
    await writeFile(join(directory, "HEAD"), "ref: refs/heads/main\n");
    await expect(result.promise).resolves.toEqual([directory, true]);
    expect(paths).toHaveBeenCalledTimes(2);
  } finally {
    watcher.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
