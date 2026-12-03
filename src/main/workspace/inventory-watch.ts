import { watch } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Watch directories, not file inodes: Git replaces HEAD and packed-refs by rename. */
export async function inventoryWatchPaths(common: string): Promise<string[]> {
  if (!isAbsolute(common) || resolve(common) !== common || common.includes("\0"))
    throw new Error("Invalid Git common directory");
  if ((await realpath(common)) !== common) throw new Error("Git directory was redirected");
  const paths = [common];
  const descend = async (path: string, depth: number): Promise<void> => {
    const stat = await lstat(path).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory() || (await realpath(path)) !== path)
      throw new Error("Invalid Git metadata directory");
    paths.push(path);
    if (depth > 0)
      for (const entry of await readdir(path, { withFileTypes: true }))
        if (entry.isDirectory()) await descend(join(path, entry.name), depth - 1);
  };
  // Parents detect newly created subdirectories, even with all branches packed.
  await descend(join(common, "refs"), 0);
  await descend(join(common, "refs", "heads"), Infinity);
  await descend(join(common, "worktrees"), 1);
  return paths;
}

type WatchHandle = { close(): void; on(event: "error", callback: () => void): unknown };
type Entry = {
  handles: WatchHandle[];
  pending?: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
  revision: number;
  failed: boolean;
  healthy: boolean;
};

/** Best-effort notifications only; commands still validate fresh Git inventory. */
export class InventoryWatch {
  private readonly entries = new Map<string, Entry>();
  private closed = false;

  constructor(
    private readonly paths: (repository: string, common?: string) => Promise<readonly string[]>,
    private readonly changed: (repository: string, refsOnly: boolean) => void,
    private readonly watchPath: (
      path: string,
      changed: (name?: string | null) => void,
    ) => WatchHandle = (path, changed) =>
      watch(path, { persistent: false }, (_event, name) => {
        changed(name);
      }),
    private readonly invalidate?: (repository: string, refsOnly: boolean) => void,
  ) {}

  whenSettled(repository: string): Promise<void> | undefined {
    const pending = this.entries.get(repository)?.pending;
    return pending && new Promise((resolve) => pending.add(resolve));
  }

  isHealthy(repository: string): boolean {
    return this.entries.get(repository)?.healthy === true;
  }

  sync(repositories: readonly { path: string }[]): void {
    if (this.closed) return;
    const next = new Set(repositories.map((repository) => repository.path));
    for (const [path, entry] of this.entries) {
      if (next.has(path)) continue;
      this.close(entry);
      this.entries.delete(path);
    }
    for (const path of next) {
      if (this.entries.has(path)) continue;
      const entry: Entry = {
        handles: [],
        revision: 0,
        failed: false,
        healthy: false,
        pending: new Set(),
      };
      this.entries.set(path, entry);
      void this.arm(path, entry).then(() => {
        if (!entry.timer) this.settled(entry);
      });
    }
  }

  private settled(entry: Entry): void {
    if (entry.pending) for (const resolve of entry.pending) resolve();
    delete entry.pending;
  }

  private close(entry: Entry): void {
    this.settled(entry);
    entry.revision++;
    clearTimeout(entry.timer);
    clearTimeout(entry.maxTimer);
    for (const handle of entry.handles) handle.close();
    entry.handles = [];
  }

  private async arm(path: string, entry: Entry): Promise<void> {
    entry.healthy = false;
    const revision = ++entry.revision;
    const current = () =>
      !this.closed && this.entries.get(path) === entry && entry.revision === revision;
    const fail = () => {
      if (!current()) return;
      this.close(entry);
      entry.failed = true;
      // Focus refresh remains available, without retry loops on unsupported filesystems.
      this.changed(path, false);
    };
    try {
      // Release deleted-directory handles before discovery: Windows can keep
      // reporting rename events for them until they are closed.
      for (const handle of entry.handles) handle.close();
      entry.handles = [];
      const paths = await this.paths(path);
      if (!current()) return;
      let rebuild = false;
      let refsOnly = true;
      const flush = () => {
        clearTimeout(entry.timer);
        clearTimeout(entry.maxTimer);
        delete entry.timer;
        delete entry.maxTimer;
        const changedOnlyRefs = refsOnly;
        refsOnly = true;
        const publish = () => {
          if (!this.closed && this.entries.get(path) === entry && !entry.failed)
            this.changed(path, changedOnlyRefs);
          if (!entry.timer) this.settled(entry);
        };
        // Rebuild first so changes during discovery are included in the refresh.
        if (rebuild) void this.arm(path, entry).then(publish);
        else publish();
      };
      const schedule = (discover: boolean, ref = false) => {
        if (!current() || entry.failed) return;
        entry.pending ??= new Set();
        this.invalidate?.(path, ref);
        rebuild ||= discover;
        refsOnly &&= ref;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(flush, 300);
        // A deleted directory can produce a continuous Windows rename stream.
        // Never let incoming events postpone refresh indefinitely.
        entry.maxTimer ??= setTimeout(flush, 1000);
      };
      const common = paths[0];
      if (!common) throw new Error("Missing Git watch root");
      const install = (target: string) => {
        const handle = this.watchPath(target, (name) => {
          // A null name or deletion of the watched directory needs rediscovery.
          if (!name || name === basename(target)) {
            schedule(true);
            return;
          }
          if (name.endsWith(".lock")) return;
          if (target === common) {
            if (["HEAD", "packed-refs", "config", "config.worktree"].includes(name))
              schedule(false, name === "HEAD" || name === "packed-refs");
            else if (name === "refs" || name === "worktrees") schedule(true);
          } else if (dirname(target) === join(common, "worktrees")) {
            if (["HEAD", "locked", "gitdir", "commondir", "config.worktree"].includes(name))
              schedule(false, name === "HEAD");
          } else if (target !== join(common, "refs") || name === "heads") {
            schedule(true, target !== join(common, "worktrees"));
          }
        });
        entry.handles.push(handle);
        handle.on("error", () => {
          if (!current() || !entry.handles.includes(handle)) return;
          // Windows reports EPERM when a watched directory is deleted. Retain
          // parent/sibling watches and any pending rebuild; an error alone only
          // refreshes inventory, so persistent failures cannot cause retry loops.
          // The unwatched display refresh rechecks identities before reusing them.
          entry.healthy = false;
          handle.close();
          entry.handles = entry.handles.filter((candidate) => candidate !== handle);
          schedule(false, true);
        });
      };
      const installed = new Set(paths);
      for (const target of installed) install(target);
      // Changes before the parent handles were installed could have gone unnoticed.
      const discovered = await this.paths(path, common);
      if (!current()) return;
      if (discovered[0] !== common) return;
      for (const target of discovered) {
        if (installed.has(target)) continue;
        install(target);
        installed.add(target);
      }
      entry.healthy =
        entry.handles.length === installed.size && installed.size === discovered.length;
    } catch (error) {
      console.error("Unable to watch Git inventory; reads will refresh it:", error);
      fail();
    }
  }

  dispose(): void {
    this.closed = true;
    for (const entry of this.entries.values()) this.close(entry);
    this.entries.clear();
  }
}
