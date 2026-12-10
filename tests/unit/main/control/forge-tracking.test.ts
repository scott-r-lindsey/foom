import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ForgeTracking, forgeDelay } from "../../../../src/main/control/forge-tracking";
import { privateDirectory, atomicPrivate } from "../../../../src/node-common/private-files";
import * as privateFiles from "../../../../src/node-common/private-files";
import type {
  ForgeMatch,
  ForgeProviderFactory,
  ForgeWorktree,
  PullRequest,
} from "../../../../src/main/control/forge.d";
import { manifestForgeProvider } from "../../../../src/main/control/forge-interpreter";
import { ForgeOutputLimitError } from "../../../../src/main/control/forge-execution";
import { MessageBoard } from "../../../../src/main/control/message-board";
import { githubManifest, gitlabManifest } from "../../../../src/main/control/forge-manifests";
import { SessionMetadata, locationId } from "../../../../src/main/control/metadata";
import type { WorkspaceTerminal } from "../../../../src/shared/workspace";
import type { Principal } from "../../../../src/main/control/types";
import { identifier, object } from "../../../../src/shared/control-validation";
import { harness as controlHarness } from "./orchestration-helpers";

vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof fs>()) }));

let root: string;
let directory: string;
const trackers: ForgeTracking[] = [];
const tree = {
  repository: join(tmpdir(), "repo"),
  path: join(tmpdir(), "tree"),
  identity: "owned",
  branch: "child-one",
};
const pending: PullRequest = {
  number: 340,
  headSha: "a".repeat(40),
  state: "OPEN",
  requiredChecks: "pending",
};
beforeEach(async () => {
  vi.useFakeTimers();
  root = await mkdtemp(join(tmpdir(), "forge-tracking-"));
  directory = await privateDirectory(root);
});
afterEach(async () => {
  await Promise.all(trackers.splice(0).map((tracker) => tracker.close()));
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});
function harness() {
  let now = 100;
  let result: PullRequest | undefined = pending;
  const inspect = vi.fn(() => Promise.resolve<string | undefined>("https://github.com/o/r"));
  const lookup = vi.fn((_branch: string, _number?: number) => Promise.resolve(result));
  const changed = vi.fn();
  const provider = vi.fn(() => ({ lookup }));
  const tracker = new ForgeTracking(directory, inspect, changed, provider, () => now);
  trackers.push(tracker);
  return {
    tracker,
    inspect,
    lookup,
    changed,
    provider,
    advance: (ms: number) => {
      now += ms;
    },
    result: (pr: PullRequest | undefined) => {
      result = pr;
    },
  };
}
it("bounds exponential backoff and serializes unchanged/success/failure polls", async () => {
  expect([0, 1, 2, 3, 4, 5, 100].map(forgeDelay)).toEqual([
    30000, 60000, 120000, 240000, 480000, 600000, 600000,
  ]);
  const h = harness();
  h.tracker.track(tree);
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toEqual(pending);
  expect(h.tracker.read("foreign", tree.path)).toBeUndefined();
  expect(h.changed).toHaveBeenCalledTimes(1);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(1);
  h.advance(30000);
  await Promise.all([h.tracker.poll(), h.tracker.poll()]);
  expect(h.lookup).toHaveBeenCalledTimes(2);
  expect(h.changed).toHaveBeenCalledTimes(1);
  expect(h.lookup).toHaveBeenLastCalledWith("child-one", 340);
  h.result({ ...pending, requiredChecks: "success" });
  h.advance(30000);
  await h.tracker.poll();
  expect(h.changed).toHaveBeenCalledTimes(2);
  h.result(undefined);
  h.advance(30000);
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toBeUndefined();
  h.advance(59999);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(4);
  h.advance(1);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(5);
  for (let index = 0; index < 6; index++) {
    h.advance(600000);
    await h.tracker.poll();
  }
});
it("persists mapping independently of a parent session or credential generation", async () => {
  const h = harness();
  h.tracker.track(tree);
  await h.tracker.poll();
  await h.tracker.close();
  const next = harness();
  next.result({ ...pending, state: "MERGED", requiredChecks: "success" });
  await next.tracker.load();
  expect(next.tracker.read(tree.repository, tree.path)).toBeUndefined();
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenCalledWith("child-one", 340);
  expect(next.tracker.read(tree.repository, tree.path)).toEqual({
    ...pending,
    state: "MERGED",
    requiredChecks: "success",
  });
  next.tracker.track({ ...tree });
  expect(next.tracker.read(tree.repository, tree.path)).toEqual({
    ...pending,
    state: "MERGED",
    requiredChecks: "success",
  });
  next.tracker.track({ ...tree, identity: "replaced" });
  expect(next.tracker.read(tree.repository, tree.path)).toBeUndefined();
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenLastCalledWith("child-one", undefined);
});
it("revalidates ownership and remote, clears unavailable observations, and continues after exceptions", async () => {
  const h = harness();
  h.tracker.track(tree);
  await h.tracker.poll();
  h.inspect.mockResolvedValueOnce("https://github.com/new/repo");
  h.advance(30000);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenLastCalledWith("child-one", undefined);
  h.lookup.mockRejectedValueOnce(new Error("offline"));
  h.advance(30000);
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toBeUndefined();
  h.inspect.mockRejectedValueOnce(new Error("removed"));
  h.advance(60000);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(3);
  const next = harness();
  await next.tracker.load();
  await next.tracker.poll();
  expect(next.inspect).not.toHaveBeenCalled();
});
it("discovers a not-yet-opened PR across restart and handles an unknown provider", async () => {
  const h = harness();
  h.result(undefined);
  h.tracker.track(tree);
  await h.tracker.poll();
  await h.tracker.close();
  const next = harness();
  await next.tracker.load();
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenCalledWith("child-one", undefined);
  const unsupported = new ForgeTracking(
    directory,
    () => Promise.resolve("unknown"),
    () => {},
    () => undefined,
  );
  trackers.push(unsupported);
  unsupported.track(tree);
  await unsupported.poll();
  expect(unsupported.read(tree.repository, tree.path)).toBeUndefined();
});
it("ignores invalid rows and narrows saved fields", async () => {
  const h = harness();
  await h.tracker.load();
  await atomicPrivate(directory, "forge.json", [
    null,
    { ...tree, pr: { ...pending, number: "340" } },
    { ...tree, remote: 123, pr: pending },
    { ...tree, path: "relative" },
    { ...tree, pr: pending, remote: "https://github.com/o/r", token: "secret" },
  ]);
  await h.tracker.load();
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toEqual(pending);
  h.tracker.track({ ...tree, branch: "--help" });
  h.tracker.track({ ...tree, path: "relative" });
});
it.each([
  ["invalid JSON", "not json"],
  ["invalid envelope", JSON.stringify({ version: 1, entries: {} })],
  ["unsupported version", JSON.stringify({ version: 2, entries: [tree] })],
  ["too many entries", JSON.stringify(Array.from({ length: 1001 }, () => tree))],
])("replaces a verified cache with %s on the next save", async (_reason, contents) => {
  const file = join(directory, "forge.json");
  await atomicPrivate(directory, "forge.json", {});
  await writeFile(file, contents);
  const { tracker } = harness();
  await tracker.load();
  tracker.track(tree);
  await tracker.poll();
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    version: 1,
    entries: [{ ...tree, pr: pending }],
  });
});
it("replaces a verified oversized cache without reading it", async () => {
  const file = join(directory, "forge.json");
  await atomicPrivate(directory, "forge.json", {});
  await truncate(file, 16 * 1024 * 1024 + 1);
  const { tracker } = harness();
  const read = vi.spyOn(fs, "readFile");
  try {
    await tracker.load();
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
  tracker.track(tree);
  await tracker.poll();
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    version: 1,
    entries: [{ ...tree, pr: pending }],
  });
});
it.each(["verification timeout", "read failure"])(
  "preserves the cache after a %s",
  async (failure) => {
    const file = join(directory, "forge.json");
    const saved = { version: 1, entries: [{ ...tree, pr: pending }] };
    await atomicPrivate(directory, "forge.json", saved);
    const { tracker, result } = harness();
    const fault =
      failure === "verification timeout"
        ? vi.spyOn(privateFiles, "verifyPrivate").mockRejectedValueOnce(new Error("ETIMEDOUT"))
        : vi.spyOn(fs, "readFile").mockRejectedValueOnce(new Error("EIO"));
    try {
      await tracker.load();
      expect(fault).toHaveBeenCalledWith(file, failure === "verification timeout" ? false : "utf8");
    } finally {
      fault.mockRestore();
    }
    result({ ...pending, requiredChecks: "success" });
    tracker.track(tree);
    await tracker.poll();
    expect(tracker.read(tree.repository, tree.path)?.requiredChecks).toBe("success");
    expect(await readFile(file, "utf8")).toBe(JSON.stringify(saved));
  },
);
it("caps tracked worktrees and stops polling on shutdown, including in-flight results", async () => {
  const h = harness();
  for (let index = 0; index < 1001; index++)
    h.tracker.track({ ...tree, path: join(tmpdir(), `tree-${String(index)}`) });
  await h.tracker.poll();
  expect(h.inspect).toHaveBeenCalledTimes(1);
  h.tracker.track({ ...tree, path: join(tmpdir(), "tree-0"), identity: "new" });
  await h.tracker.close();
  h.tracker.track(tree);
  await h.tracker.poll();
  expect(h.inspect).toHaveBeenCalledTimes(1);
  const late = harness();
  late.tracker.track(tree);
  let resolve: (remote: string) => void = () => {};
  late.inspect.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const poll = late.tracker.poll();
  await Promise.resolve();
  const close = late.tracker.close();
  resolve("https://github.com/o/r");
  await Promise.all([poll, close]);
  expect(late.lookup).not.toHaveBeenCalled();
});
it("runs scheduled polls with no overlapping processes and closes cleanly", async () => {
  const h = harness();
  h.tracker.track(tree);
  await vi.advanceTimersByTimeAsync(1000);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(1);
  await h.tracker.close();
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.lookup).toHaveBeenCalledTimes(1);
  const opened = await ForgeTracking.open(
    root,
    () => Promise.resolve(undefined),
    () => {},
  );
  trackers.push(opened);
  await opened.poll();
});
it("opens without private cache storage and persists after storage becomes available", async () => {
  const blockedProfile = await mkdtemp(join(root, "profile-"));
  const blockedDirectory = join(blockedProfile, "control");
  const file = join(blockedDirectory, "forge.json");
  const inspect = vi.fn(() => Promise.resolve("https://github.com/o/r"));
  const fresh = await ForgeTracking.open(blockedProfile, inspect, vi.fn());
  await fresh.close();
  await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  // A non-directory at the cache path cannot be provisioned or trusted.
  await writeFile(blockedDirectory, "blocked");
  const tracker = await ForgeTracking.open(blockedProfile, inspect, vi.fn(), () => ({
    lookup: () => Promise.resolve(pending),
  }));
  trackers.push(tracker);
  tracker.track(tree);
  await tracker.poll();
  expect(inspect).toHaveBeenCalled();
  expect(await readFile(blockedDirectory, "utf8")).toBe("blocked");

  await rm(blockedDirectory);
  await tracker.close();
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    entries: [expect.objectContaining({ identity: tree.identity })],
  });
  inspect.mockClear();
  const restored = await ForgeTracking.open(blockedProfile, inspect, vi.fn());
  trackers.push(restored);
  await restored.poll();
  expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ path: tree.path }), true);
});
it("changes metadata revision on PR conclusion while narrowing untrusted fields", async () => {
  const h = harness();
  h.tracker.track(tree);
  await h.tracker.poll();
  const row: WorkspaceTerminal = {
    id: "child",
    agent: "claude",
    kind: "agent",
    repository: tree.repository,
    worktree: tree.path,
    branch: tree.branch,
    attention: "evaluator",
    state: null,
  };
  const actor: Principal = {
    grantedAt: "2026-10-15T00:00:00.000Z",
    generation: "new-generation",
    sessionId: "parent",
    terminalId: "parent",
    repository: tree.repository,
    worktree: tree.repository,
    parentId: null,
    role: "orchestrator",
  };
  const metadata = new SessionMetadata(
    () => [row],
    (row) => h.tracker.read(row.repository, row.worktree),
  );
  const before = metadata.read(actor, "session_state", { id: "child" });
  h.advance(30000);
  h.result({ ...pending, requiredChecks: "success" });
  await h.tracker.poll();
  const after = metadata.read(actor, "session_state", { id: "child" });
  expect(after).not.toEqual(before);
  expect(after).toMatchObject({ state: "quiet_ok", pullRequest: { requiredChecks: "success" } });
  expect(metadata.read(actor, "sessions", {})).toMatchObject({
    sessions: [{ pullRequest: { number: 340 } }],
  });
  h.advance(30000);
  h.result({ ...pending, requiredChecks: "success", checksMeaning: "commit-status" });
  await h.tracker.poll();
  const meaning = metadata.read(actor, "session_state", { id: "child" });
  expect(meaning).not.toEqual(after);
  expect(meaning).toMatchObject({
    pullRequest: { checksMeaning: "commit-status", requiredChecks: "success" },
  });
  const hostile = new SessionMetadata(
    () => [row],
    () => ({ ...pending, number: "340" }),
  );
  expect(hostile.read(actor, "session_state", { id: "child" })).not.toHaveProperty("pullRequest");
});

it("persists unknown check conclusions, refreshes normally and publishes recovery", async () => {
  const h = harness();
  const unknown: PullRequest = { ...pending, requiredChecks: "unknown" };
  h.result(unknown);
  h.tracker.track(tree);
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toEqual(unknown);
  h.advance(29999);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(1);
  h.advance(1);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledTimes(2);
  expect(h.changed).toHaveBeenCalledTimes(1);
  await h.tracker.close();
  const next = harness();
  next.result(unknown);
  await next.tracker.load();
  expect(next.tracker.read(tree.repository, tree.path)).toBeUndefined();
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenCalledWith(tree.branch, pending.number);
  expect(next.tracker.read(tree.repository, tree.path)).toEqual(unknown);
  next.advance(30000);
  next.result({ ...pending, requiredChecks: "success" });
  await next.tracker.poll();
  expect(next.changed).toHaveBeenCalledTimes(2);
  expect(next.tracker.read(tree.repository, tree.path)?.requiredChecks).toBe("success");
});
it("binds an adopted checkout to its requested PR, including before the first successful poll", async () => {
  const h = harness();
  h.result(undefined);
  h.tracker.track(tree, 337);
  h.tracker.track(tree);
  await h.tracker.poll();
  expect(h.lookup).toHaveBeenCalledWith("child-one", 337);
  await h.tracker.close();
  const next = harness();
  next.result({ ...pending, number: 337 });
  await next.tracker.load();
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenCalledWith("child-one", 337);
  expect(next.tracker.read(tree.repository, tree.path)?.number).toBe(337);
  next.tracker.track(tree, 338);
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenLastCalledWith("child-one", 338);
  next.advance(30000);
  next.inspect.mockResolvedValueOnce("https://github.com/other/repo");
  await next.tracker.poll();
  expect(next.lookup).toHaveBeenLastCalledWith("child-one", undefined);
});
it("refuses invalid adoption numbers in memory and persisted tracking", async () => {
  const h = harness();
  for (const number of [0, -1, 1.5, NaN]) h.tracker.track(tree, number);
  await h.tracker.poll();
  expect(h.lookup).not.toHaveBeenCalled();
  for (const number of [0, -1, 1.5, "337"]) {
    await atomicPrivate(directory, "forge.json", [{ ...tree, number }]);
    await h.tracker.load();
    await h.tracker.poll();
  }
  expect(h.lookup).not.toHaveBeenCalled();
});

function batched(minimumIntervalMs = 0, batchSize?: (matches: readonly ForgeMatch[]) => number) {
  let now = 100;
  const observation = {
    ...pending,
    board: {
      number: 340,
      title: "PR",
      url: "https://github.com/o/r/pull/340",
      state: "OPEN" as const,
      checks: { passed: 0, failed: 0, pending: 1 },
    },
  };
  let result: ReadonlyMap<string, typeof observation> | undefined = new Map([
    [tree.branch, observation],
  ]);
  const batch = vi.fn((_matches: readonly ForgeMatch[]) => Promise.resolve(result));
  const inspect = vi.fn(() => Promise.resolve("https://github.com/o/r"));
  const changed = vi.fn();
  const tracker = new ForgeTracking(
    directory,
    inspect,
    changed,
    () => ({ batch, lookup: vi.fn(), minimumIntervalMs, ...(batchSize ? { batchSize } : {}) }),
    () => now,
  );
  trackers.push(tracker);
  return {
    tracker,
    observation,
    batch,
    inspect,
    changed,
    result: (next: typeof result) => {
      result = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}
it("batches every checkout in a repository, discovers required checks, and changes cadence", async () => {
  const h = batched();
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree, { ...tree, path: join(root, "second"), branch: "other" }]);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(1);
  expect(h.tracker.readBoard(tree.repository, tree.path)).toEqual(h.observation.board);
  h.advance(1000);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  h.advance(19999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  h.advance(1);
  h.result(
    new Map([
      [
        tree.branch,
        {
          ...h.observation,
          requiredChecks: "success",
          board: { ...h.observation.board, checks: { passed: 1, failed: 0, pending: 0 } },
        },
      ],
    ]),
  );
  const complete = vi.fn();
  h.tracker.onCompleted = complete;
  await h.tracker.poll();
  expect(complete).toHaveBeenCalledTimes(1);
  h.advance(119999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(3);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(4);
  expect(complete).toHaveBeenCalledTimes(1);
  h.result(new Map());
  h.advance(120000);
  await h.tracker.poll();
  expect(h.tracker.readBoard(tree.repository, tree.path)).toBeUndefined();
  h.advance(599999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(5);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(6);
});
it("pauses on sleep and lock, rechecks on idle, and disables only board polling", async () => {
  const h = batched();
  h.tracker.sync(tree.repository, [tree]);
  await h.tracker.poll();
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.batch).not.toHaveBeenCalled();
  h.tracker.setEnabled(true);
  h.tracker.pause("sleep", true);
  h.tracker.pause("lock", true);
  await h.tracker.poll();
  h.tracker.pause("sleep", false);
  await h.tracker.poll();
  expect(h.batch).not.toHaveBeenCalled();
  h.tracker.pause("lock", false);
  await h.tracker.poll();
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  h.tracker.setEnabled(false);
  expect(h.tracker.readBoard(tree.repository, tree.path)).toBeUndefined();
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  h.tracker.track(tree);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(3);
  expect(h.tracker.read(tree.repository, tree.path)).toEqual(pending);
  h.tracker.sync(tree.repository, []);
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(4);
});
it("backs off failed repository reads, retires removed identities, and resumes on setting enable", async () => {
  const h = batched();
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree]);
  h.result(undefined);
  await h.tracker.poll();
  h.advance(59999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(1);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  h.tracker.setEnabled(false);
  h.tracker.setEnabled(true);
  h.result(new Map([[tree.branch, h.observation]]));
  await h.tracker.poll();
  expect(h.tracker.readBoard(tree.repository, tree.path)).toBeDefined();
  h.tracker.sync(tree.repository, []);
  expect(h.tracker.readBoard(tree.repository, tree.path)).toBeUndefined();
  h.tracker.recheck("missing");
  h.tracker.sync(tree.repository, [tree]);
  h.inspect.mockResolvedValueOnce("https://github.com/o/r").mockResolvedValueOnce("changed");
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toBeUndefined();
});

it("uses the strongest repository backoff when batch members have different failure counts", async () => {
  const h = batched();
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree]);
  h.result(undefined);
  await h.tracker.poll();

  const second = { ...tree, path: `${tree.path}-second`, branch: "child-two" };
  h.tracker.sync(tree.repository, [tree, second]);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  expect(h.batch.mock.lastCall?.[0]).toEqual(
    expect.arrayContaining([{ branch: tree.branch }, { branch: second.branch }]),
  );
  h.advance(60000);
  await h.tracker.poll();
  h.advance(59999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(3);
  expect(h.batch.mock.lastCall?.[0]).toHaveLength(2);
});

it("handles rejected batch reads and revalidation failures without leaking observations", async () => {
  const h = batched();
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree]);
  await h.tracker.poll();
  h.batch.mockRejectedValueOnce(new Error("offline"));
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.tracker.readBoard(tree.repository, tree.path)).toBeUndefined();
  h.inspect
    .mockResolvedValueOnce("https://github.com/o/r")
    .mockRejectedValueOnce(new Error("removed"));
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)).toBeUndefined();
});
it("discards in-flight batch replies on pause, disable and checkout replacement", async () => {
  for (const action of ["pause", "disable", "replace"] as const) {
    const h = batched();
    h.tracker.setEnabled(true);
    h.tracker.sync(tree.repository, [tree]);
    let finish: (value: ReadonlyMap<string, typeof h.observation>) => void = () => {};
    let announce = () => {};
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    h.batch.mockImplementationOnce(() => {
      announce();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const poll = h.tracker.poll();
    await started;
    expect(h.batch).toHaveBeenCalledTimes(1);
    if (action === "pause") h.tracker.pause("sleep", true);
    else if (action === "disable") h.tracker.setEnabled(false);
    else h.tracker.sync(tree.repository, [{ ...tree, identity: "replacement" }]);
    finish(new Map([[tree.branch, h.observation]]));
    await poll;
    expect(h.tracker.readBoard(tree.repository, tree.path)).toBeUndefined();
  }
});

it.each(["single", "batch"] as const)(
  "does not let an in-flight %s read postpone a newer board-setting refresh",
  async (mode) => {
    const open = { ...pending, requiredChecks: "success" as const };
    const merged = { ...open, state: "MERGED" as const };
    let result: PullRequest = open;
    const lookup = vi.fn((): Promise<PullRequest> => Promise.resolve(result));
    const batch = async () => {
      const pr = await lookup();
      return new Map([
        [
          tree.branch,
          {
            ...pr,
            board: {
              number: pr.number,
              title: "PR",
              url: "https://github.com/o/r/pull/340",
              state: pr.state,
              checks: { passed: 1, failed: 0, pending: 0 },
            },
          },
        ],
      ]);
    };
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve("https://github.com/o/r"),
      vi.fn(),
      () => (mode === "batch" ? { lookup, batch } : { lookup }),
      () => 100,
    );
    trackers.push(tracker);
    tracker.setEnabled(true);
    tracker.track(tree, 340);
    await tracker.poll();
    let announce = () => {};
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    let finish: (pr: PullRequest) => void = () => {};
    lookup.mockImplementationOnce(() => {
      announce();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    tracker.recheck(tree.path);
    await started;
    tracker.setEnabled(false);
    result = merged;
    tracker.setEnabled(true);
    finish(open);
    // No clock advance: the newer request must survive the stale completion,
    // rather than waiting for the regular poll cadence.
    await tracker.poll();
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(tracker.read(tree.repository, tree.path)).toEqual(merged);
    expect(tracker.readSettled(tree.repository, tree.path)).toEqual(merged);
  },
);

it("does not lose an idle refresh that arrives during an in-flight repository read", async () => {
  const h = batched();
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree]);
  let announce = () => {};
  const started = new Promise<void>((resolve) => {
    announce = resolve;
  });
  let finish: (value: ReadonlyMap<string, typeof h.observation>) => void = () => {};
  h.batch.mockImplementationOnce(() => {
    announce();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const first = h.tracker.poll();
  await started;
  h.tracker.recheck(tree.path);
  finish(new Map([[tree.branch, h.observation]]));
  await first;
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(2);
});

it("attention waits skip a cached red head while an idle child's recheck settles", async () => {
  const h = harness();
  const parent = controlHarness();
  const { id } = await parent.child("review-checks");
  const row = parent.rows.get(id);
  if (!row) throw new Error("missing child");
  const worktree = { ...tree, repository: row.repository, path: row.worktree };
  parent.host.forge.read.mockImplementation(h.tracker.read.bind(h.tracker));
  parent.host.forge.readSettled.mockImplementation(h.tracker.readSettled.bind(h.tracker));
  h.changed.mockImplementation(() => {
    parent.orchestration.childEvents.publish();
  });
  const execution = { terminalId: id, launch: 1, turn: 1, revision: 1, phase: "working" as const };
  parent.rows.set(id, { ...row, execution });
  const red: PullRequest = { ...pending, requiredChecks: "failure" };
  h.result(red);
  h.tracker.track(worktree);
  await h.tracker.poll();
  const initial = object(await parent.call("wait_for", { mode: "attention", timeoutMs: 0 }));
  const cursor = identifier(initial["cursor"]);
  expect(initial).toMatchObject({ events: [] });

  const sample = Promise.withResolvers<PullRequest>();
  h.lookup.mockReturnValueOnce(sample.promise);
  h.tracker.recheck(worktree.path);
  parent.rows.set(id, { ...row, execution: { ...execution, phase: "idle", revision: 2 } });
  expect(h.tracker.read(row.repository, row.worktree)).toEqual(red);
  expect(h.tracker.readSettled(row.repository, row.worktree)).toBeUndefined();
  const wait = () => parent.call("wait_for", { mode: "attention", cursor, timeoutMs: 0 });
  try {
    expect(await wait()).toMatchObject({ events: [], timedOut: true });
  } finally {
    sample.resolve({ ...red, headSha: "b".repeat(40), requiredChecks: "success" });
    await h.tracker.poll();
  }
  expect(await wait()).toMatchObject({ events: [], timedOut: true });
});

it("attention waits for required GitHub checks to finish after an early failure", async () => {
  const parent = controlHarness();
  const { id } = await parent.child("required-checks");
  const row = parent.rows.get(id);
  if (!row) throw new Error("missing child");
  const worktree = {
    ...tree,
    branch: "required-checks",
    repository: row.repository,
    path: row.worktree,
  };
  const failed = {
    __typename: "CheckRun",
    name: "A",
    isRequired: true,
    status: "COMPLETED",
    conclusion: "FAILURE",
  };
  const running = {
    __typename: "CheckRun",
    name: "B",
    isRequired: true,
    status: "IN_PROGRESS",
    conclusion: null,
  };
  const passed = { ...running, status: "COMPLETED", conclusion: "SUCCESS" };
  const optional = {
    __typename: "StatusContext",
    context: "optional",
    isRequired: false,
    state: "EXPECTED",
  };
  let checks: (typeof failed | typeof running | typeof optional)[] = [failed];
  let hasNextPage = true;
  const provider = manifestForgeProvider(
    githubManifest,
    { host: "github.com", project: "o/r" },
    () =>
      Promise.resolve({
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: "main" },
              p0: {
                number: pending.number,
                headRefName: worktree.branch,
                headRefOid: pending.headSha,
                state: "OPEN",
                isCrossRepository: false,
                headRepository: { nameWithOwner: "o/r" },
                mergeable: "MERGEABLE",
                foomTestMergeCommit: null,
                foomRequiredCheckPolicy: {
                  refUpdateRule: null,
                  branchProtectionRule: {
                    requiresStatusChecks: true,
                    requiredStatusChecks: [{ context: "A", app: null }],
                  },
                  rules: {
                    pageInfo: { hasNextPage },
                    nodes: [
                      {
                        type: "REQUIRED_STATUS_CHECKS",
                        parameters: {
                          requiredStatusChecks: [{ context: "B", integrationId: null }],
                        },
                      },
                    ],
                  },
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: pending.headSha,
                        statusCheckRollup: {
                          contexts: { nodes: checks, pageInfo: { hasNextPage: false } },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      }),
    "main",
  );
  let now = 100;
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve("https://github.com/o/r"),
    () => {
      parent.orchestration.childEvents.publish();
    },
    () => provider,
    () => now,
  );
  trackers.push(tracker);
  tracker.setEnabled(true);
  tracker.track(worktree, pending.number);
  parent.host.forge.read.mockImplementation(tracker.read.bind(tracker));
  parent.host.forge.readSettled.mockImplementation(tracker.readSettled.bind(tracker));
  parent.host.forge.readAttentionChecks.mockImplementation(
    tracker.readAttentionChecks.bind(tracker),
  );
  const wait = async (cursor?: string) =>
    object(
      await parent.call("wait_for", {
        mode: "attention",
        timeoutMs: 0,
        ...(cursor === undefined ? {} : { cursor }),
      }),
    );
  await tracker.poll();
  const first = await wait();
  expect(first).toMatchObject({ events: [], timedOut: true });

  hasNextPage = false;
  tracker.recheck(worktree.path);
  await tracker.poll();
  expect(tracker.readBoard(row.repository, row.worktree)?.checks).toEqual({
    passed: 0,
    failed: 1,
    pending: 1,
  });
  expect(tracker.read(row.repository, row.worktree)?.requiredChecks).toBe("pending");
  expect(tracker.readSettled(row.repository, row.worktree)?.requiredChecks).toBe("pending");
  expect(tracker.readAttentionChecks(row.repository, row.worktree)?.requiredChecks).toBe("pending");
  expect(tracker.read(row.repository, row.worktree)).not.toHaveProperty("conclusionSet");
  expect(await wait(identifier(first["cursor"]))).toMatchObject({ events: [], timedOut: true });

  checks = [failed, running];
  now += 20000;
  await tracker.poll();
  expect(await wait(identifier(first["cursor"]))).toMatchObject({ events: [], timedOut: true });

  checks = [failed, passed, optional];
  now += 20000;
  await tracker.poll();
  expect(tracker.readBoard(row.repository, row.worktree)).toMatchObject({
    requiredChecks: "failure",
    checks: { passed: 1, failed: 1, pending: 1 },
  });
  expect(tracker.readSettled(row.repository, row.worktree)?.requiredChecks).toBe("failure");
  const settled = await wait(identifier(first["cursor"]));
  expect(settled).toMatchObject({ events: [{ id, kind: "checks_failed" }], timedOut: false });
  const cursor = identifier(settled["cursor"]);
  expect(await wait(cursor)).toMatchObject({ events: [], timedOut: true });

  // Reordering and a transient incomplete rollup cannot re-emit the same conclusions.
  checks = [failed, running];
  now += 20000;
  await tracker.poll();
  expect(await wait(cursor)).toMatchObject({ events: [], timedOut: true });
  checks = [passed, failed];
  now += 20000;
  await tracker.poll();
  expect(await wait(cursor)).toMatchObject({ events: [], timedOut: true });

  // Distinct terminal conclusions wake a pending waiter even with unchanged totals.
  const next = parent.call("wait_for", { mode: "attention", timeoutMs: 5000, cursor });
  checks = [{ ...failed, conclusion: "CANCELLED" }, passed];
  now += 120000;
  await tracker.poll();
  const changed = object(await next);
  expect(changed).toMatchObject({ events: [{ id, kind: "checks_failed" }], timedOut: false });
  checks = [failed, passed];
  tracker.recheck(worktree.path);
  await tracker.poll();
  expect(await wait(identifier(changed["cursor"]))).toMatchObject({ events: [], timedOut: true });
});

it("reports different terminal GitLab pipeline statuses on the same head", async () => {
  const parent = controlHarness();
  const { id } = await parent.child("pipeline");
  const row = parent.rows.get(id);
  if (!row) throw new Error("missing child");
  const project = "gid://gitlab/Project/100";
  let status = "FAILED";
  const provider = manifestForgeProvider(
    gitlabManifest,
    { host: "gitlab.com", project: "group/repo" },
    () =>
      Promise.resolve({
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          data: {
            project: {
              id: project,
              repository: { rootRef: "main" },
              p0: {
                iid: String(pending.number),
                sourceBranch: "pipeline",
                diffHeadSha: pending.headSha,
                state: "opened",
                sourceProject: { id: project },
                targetProject: { id: project },
                headPipeline: { sha: pending.headSha, status },
              },
            },
          },
        }),
      }),
  );
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve("https://gitlab.com/group/repo"),
    () => {
      parent.orchestration.childEvents.publish();
    },
    () => provider,
    () => 100,
  );
  trackers.push(tracker);
  tracker.setEnabled(true);
  tracker.track(
    { ...tree, branch: "pipeline", repository: row.repository, path: row.worktree },
    pending.number,
  );
  parent.host.forge.readAttentionChecks.mockImplementation(
    tracker.readAttentionChecks.bind(tracker),
  );
  const wait = async (cursor?: string) =>
    object(
      await parent.call("wait_for", {
        mode: "attention",
        timeoutMs: 0,
        ...(cursor ? { cursor } : {}),
      }),
    );
  await tracker.poll();
  const red = await wait();
  expect(red).toMatchObject({ events: [{ id, kind: "checks_failed" }] });
  expect(tracker.readAttentionChecks(row.repository, row.worktree)).toMatchObject({
    requiredChecks: "failure",
    conclusionSet: "FAILED",
  });
  expect(tracker.readSettled(row.repository, row.worktree)).not.toHaveProperty("conclusionSet");
  let cursor = identifier(red["cursor"]);
  for (const sample of ["RUNNING", "CANCELED", "FAILED"]) {
    status = sample;
    tracker.recheck(row.worktree);
    await tracker.poll();
    const wake = await wait(cursor);
    const expected = sample === "CANCELED" ? [{ id, kind: "checks_failed" }] : [];
    const requiredChecks = sample === "RUNNING" ? "pending" : "failure";
    expect(tracker.readSettled(row.repository, row.worktree)?.requiredChecks).toBe(requiredChecks);
    expect(tracker.readAttentionChecks(row.repository, row.worktree)).toMatchObject({
      requiredChecks,
      ...(requiredChecks === "failure" ? { conclusionSet: sample } : {}),
    });
    expect(wake).toMatchObject({ events: expected });
    cursor = identifier(wake["cursor"]);
  }
});

it("keeps attention unsettled when a single-checkout lookup cannot enumerate configured checks", async () => {
  let buckets = [{ bucket: "fail" }, { bucket: "pending" }];
  const provider = manifestForgeProvider(
    githubManifest,
    { host: "github.com", project: "o/r" },
    (argv) =>
      Promise.resolve({
        code: 0,
        stderr: "",
        stdout: JSON.stringify(
          argv[1] === "checks"
            ? buckets
            : {
                number: pending.number,
                headRefName: tree.branch,
                headRefOid: pending.headSha,
                state: "OPEN",
                isCrossRepository: false,
                headRepositoryOwner: { login: "o" },
              },
        ),
      }),
    "main",
  );
  const changed = vi.fn();
  let now = 100;
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve("https://github.com/o/r"),
    changed,
    () => ({ lookup: provider.lookup.bind(provider) }),
    () => now,
  );
  trackers.push(tracker);
  tracker.track(tree, pending.number);
  await tracker.poll();
  expect(tracker.readSettled(tree.repository, tree.path)?.requiredChecks).toBe("failure");
  expect(tracker.readAttentionChecks(tree.repository, tree.path)?.requiredChecks).toBe("unknown");
  buckets = [{ bucket: "fail" }, { bucket: "pass" }];
  now += 30000;
  await tracker.poll();
  expect(tracker.readAttentionChecks(tree.repository, tree.path)?.requiredChecks).toBe("unknown");
  expect(changed).toHaveBeenCalledTimes(1);
});

it("notifies for a new failed head even when checks finish between polls", async () => {
  const h = batched();
  const completed = vi.fn();
  h.tracker.onCompleted = completed;
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree]);
  const failed = {
    ...h.observation,
    requiredChecks: "failure" as const,
    board: { ...h.observation.board, checks: { passed: 0, failed: 1, pending: 0 } },
  };
  h.result(new Map([[tree.branch, failed]]));
  await h.tracker.poll();
  expect(completed).not.toHaveBeenCalled();
  h.result(new Map([[tree.branch, { ...failed, headSha: "b".repeat(40) }]]));
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(completed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: tree.path }),
    failed.board,
  );
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(completed).toHaveBeenCalledTimes(1);
});

it.each([20000, 30000, 180000, 86400000])(
  "manifest minima only slow regular cadence (%s)",
  async (minimum) => {
    const h = batched(minimum);
    h.tracker.track(tree);
    await h.tracker.poll();
    h.advance(1000);
    await h.tracker.poll(); // Discovery always binds on the next tick.
    expect(h.batch).toHaveBeenCalledTimes(2);
    h.advance(Math.max(20000, minimum) - 1);
    await h.tracker.poll();
    expect(h.batch).toHaveBeenCalledTimes(2);
    h.advance(1);
    const settled = {
      ...h.observation,
      requiredChecks: "success" as const,
      board: { ...h.observation.board, checks: { passed: 1, failed: 0, pending: 0 } },
    };
    h.result(new Map([[tree.branch, settled]]));
    await h.tracker.poll();
    h.advance(Math.max(120000, minimum) - 1);
    await h.tracker.poll();
    expect(h.batch).toHaveBeenCalledTimes(3);
    h.advance(1);
    h.result(undefined);
    await h.tracker.poll();
    h.advance(Math.max(60000, minimum) - 1);
    await h.tracker.poll();
    expect(h.batch).toHaveBeenCalledTimes(4);
    h.advance(1);
    await h.tracker.poll();
    expect(h.batch).toHaveBeenCalledTimes(5);
  },
);
it("samples one bounded prefix per tick and leaves the suffix due", async () => {
  const h = batched(20000, () => 1);
  const second = { ...tree, path: join(root, "second"), branch: "second" };
  h.tracker.sync(tree.repository, [tree, second]);
  h.tracker.setEnabled(true);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: tree.branch }]);
  h.advance(1000);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: tree.branch, number: 340 }]);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: second.branch }]);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(3);
});

it.each([true, false])(
  "migrates legacy bindings only for the approved bundled GitHub route (%s)",
  async (acceptLegacyBinding) => {
    await atomicPrivate(directory, "forge.json", [
      { ...tree, remote: "https://github.com/o/r", pr: pending },
    ]);
    const lookup = vi.fn(() => Promise.resolve(pending));
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve("https://github.com/o/r"),
      vi.fn(),
      () => ({ lookup, binding: "selected-manifest", acceptLegacyBinding }),
    );
    trackers.push(tracker);
    await tracker.load();
    expect(tracker.read(tree.repository, tree.path)).toBeUndefined();
    await tracker.poll();
    expect(lookup).toHaveBeenCalledWith(
      tree.branch,
      acceptLegacyBinding ? pending.number : undefined,
    );
    await tracker.close();
    expect(JSON.parse(await readFile(join(directory, "forge.json"), "utf8"))).toMatchObject({
      version: 1,
      entries: [{ binding: "selected-manifest", pr: pending }],
    });
  },
);
it("invalidates persisted provider bindings before lookup and rejects unknown persistence versions", async () => {
  for (const version of [2, null]) {
    await atomicPrivate(directory, "forge.json", { version, entries: [{ ...tree, pr: pending }] });
    const h = harness();
    await h.tracker.load();
    await h.tracker.poll();
    expect(h.lookup).not.toHaveBeenCalled();
  }
  for (const binding of [null, 1, "x".repeat(8193)]) {
    await atomicPrivate(directory, "forge.json", {
      version: 1,
      entries: [{ ...tree, binding, pr: pending }],
    });
    const h = harness();
    await h.tracker.load();
    await h.tracker.poll();
    expect(h.lookup).not.toHaveBeenCalled();
  }
  await atomicPrivate(directory, "forge.json", {
    version: 1,
    entries: [{ ...tree, remote: "https://github.com/o/r", binding: "old", pr: pending }],
  });
  let binding = "old";
  const lookup = vi.fn(() => Promise.resolve(pending));
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve("https://github.com/o/r"),
    vi.fn(),
    () => ({ lookup, binding }),
  );
  trackers.push(tracker);
  await tracker.load();
  await tracker.poll();
  expect(lookup).toHaveBeenLastCalledWith(tree.branch, pending.number);
  binding = "new";
  tracker.recheck(tree.path);
  await tracker.poll();
  expect(lookup).toHaveBeenLastCalledWith(tree.branch, undefined);
  tracker.invalidate();
  tracker.recheck(tree.path);
  await tracker.poll();
  expect(lookup).toHaveBeenLastCalledWith(tree.branch, undefined);
});

it("deduplicates matching branches before request sizing and publishes to every checkout", async () => {
  const size = vi.fn(() => 1);
  const h = batched(20000, size);
  const second = { ...tree, path: join(root, "same-branch") };
  h.tracker.setEnabled(true);
  h.tracker.sync(tree.repository, [tree, second]);
  await h.tracker.poll();
  expect(size).toHaveBeenCalledWith([{ branch: tree.branch }]);
  expect(h.batch).toHaveBeenCalledWith([{ branch: tree.branch }]);
  expect(h.tracker.readBoard(tree.repository, tree.path)).toEqual(h.observation.board);
  expect(h.tracker.readBoard(tree.repository, second.path)).toEqual(h.observation.board);
});

it("resolves a branch once when a newly added review has a different cached PR hint", async () => {
  const h = batched();
  h.tracker.setEnabled(true);
  h.tracker.track(tree);
  await h.tracker.poll();
  h.tracker.track({ ...tree, path: join(root, "review") });
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: tree.branch }]);
  expect(h.tracker.readBoard(tree.repository, tree.path)).toEqual(h.observation.board);
  expect(h.tracker.readBoard(tree.repository, join(root, "review"))).toEqual(h.observation.board);
});

it("retires removed review checkouts from the provider context before sampling", async () => {
  const review = { ...tree, path: join(root, "removed-review") };
  let removed = false;
  const h = batched();
  const tracker = new ForgeTracking(
    directory,
    (row) =>
      Promise.resolve(removed && row.path === review.path ? undefined : "https://github.com/o/r"),
    vi.fn(),
    async (_remote, getContext) => {
      const context = await getContext?.();
      return {
        lookup: () => Promise.resolve(undefined),
        batch: async (matches) => {
          await context?.validate(matches.map((match) => match.branch));
          return new Map([[tree.branch, h.observation]]);
        },
      };
    },
  );
  trackers.push(tracker);
  tracker.track(tree, pending.number);
  tracker.track(review, pending.number);
  await tracker.poll();
  expect(tracker.read(tree.repository, review.path)).toEqual(pending);
  removed = true;
  tracker.recheck(tree.path);
  await tracker.poll();
  expect(tracker.read(tree.repository, review.path)).toBeUndefined();
  expect(tracker.read(tree.repository, tree.path)).toEqual(pending);
  expect(tracker.readSettled(tree.repository, tree.path)).toEqual(pending);
});

it.each([false, true])(
  "keeps local batch observations available when a checkout commits during sampling (%s)",
  async (commits) => {
    let head = pending.headSha;
    const second = { ...tree, path: join(root, "second"), branch: "second" };
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve({ remote: "https://github.com/o/r", head }),
      vi.fn(),
      async (_remote, getContext) => {
        const context = await getContext?.();
        return {
          lookup: () => Promise.resolve(undefined),
          batch: async (matches) => {
            if (commits) head = "b".repeat(40);
            await context?.validate(matches.map((match) => match.branch));
            return new Map(
              matches.map((match) => [
                match.branch,
                {
                  ...pending,
                  board: { number: pending.number, state: pending.state, checks: null },
                },
              ]),
            );
          },
        };
      },
    );
    trackers.push(tracker);
    tracker.setEnabled(true);
    tracker.sync(tree.repository, [tree, second]);
    await tracker.poll();
    expect(tracker.read(tree.repository, tree.path)).toEqual(pending);
    expect(tracker.read(tree.repository, second.path)).toEqual(pending);
  },
);

it("revalidates the sampled chunk without publishing observations for unselected checkouts", async () => {
  let sampling = false;
  const second = { ...tree, path: join(root, "unselected"), branch: "other" };
  const tracker = new ForgeTracking(
    directory,
    (row) =>
      Promise.resolve(
        sampling && row.branch === second.branch ? undefined : "https://github.com/o/r",
      ),
    vi.fn(),
    async (_remote, getContext) => {
      const context = await getContext?.();
      return {
        lookup: () => Promise.resolve(undefined),
        batchSize: () => 1,
        batch: async (matches) => {
          sampling = true;
          await context?.validate(matches.map((match) => match.branch));
          return new Map([
            [
              tree.branch,
              {
                ...pending,
                board: {
                  number: pending.number,
                  title: "PR",
                  url: "https://github.com/o/r/pull/340",
                  state: "OPEN" as const,
                  checks: { passed: 0, failed: 0, pending: 1 },
                },
              },
            ],
          ]);
        },
      };
    },
  );
  trackers.push(tracker);
  tracker.setEnabled(true);
  tracker.sync(tree.repository, [tree, second]);
  await tracker.poll();
  expect(tracker.read(tree.repository, tree.path)).toEqual(pending);
  expect(tracker.read(tree.repository, second.path)).toBeUndefined();
});

it("withdraws settled green observations for an oversized chunk until each retry succeeds", async () => {
  const h = batched(0, () => 2);
  const second = { ...tree, path: join(root, "second"), branch: "second" };
  const suffix = { ...tree, path: join(root, "suffix"), branch: "suffix" };
  const green = {
    ...h.observation,
    requiredChecks: "success" as const,
    board: { ...h.observation.board, checks: { passed: 1, failed: 0, pending: 0 } },
  };
  h.tracker.setEnabled(true);
  const checkouts = [tree, second, suffix];
  for (const [index, child] of checkouts.entries()) h.tracker.track(child, green.number + index);
  h.batch.mockImplementation((matches) =>
    Promise.resolve(
      new Map(
        matches.map(({ branch, number = green.number }) => [
          branch,
          { ...green, number, board: { ...green.board, number } },
        ]),
      ),
    ),
  );
  await h.tracker.poll();
  await h.tracker.poll();
  for (const child of checkouts)
    expect(h.tracker.readSettled(child.repository, child.path)?.requiredChecks).toBe("success");

  h.advance(120000);
  h.changed.mockClear();
  h.batch.mockRejectedValueOnce(new ForgeOutputLimitError());
  await h.tracker.poll();
  expect(h.batch.mock.lastCall?.[0].map(({ branch }) => branch)).toEqual([
    tree.branch,
    second.branch,
  ]);
  expect(h.tracker.readSettled(tree.repository, tree.path)).toBeUndefined();
  expect(h.tracker.readSettled(second.repository, second.path)).toBeUndefined();
  expect(h.tracker.readSettled(suffix.repository, suffix.path)?.requiredChecks).toBe("success");
  expect(h.changed).toHaveBeenCalledOnce();

  await h.tracker.poll();
  expect(h.tracker.readSettled(tree.repository, tree.path)?.requiredChecks).toBe("success");
  expect(h.tracker.readSettled(second.repository, second.path)).toBeUndefined();
  await h.tracker.poll();
  expect(h.tracker.readSettled(second.repository, second.path)?.requiredChecks).toBe("success");
});

it("recovers red required checks across serial chunks when a bound GitHub batch exceeds the output cap", async () => {
  const trees = Array.from({ length: 8 }, (_, index) => ({
    ...tree,
    path: join(root, `child-${String(index)}`),
    branch: `child-${String(index)}`,
  }));
  const required = "Quality gate";
  const checks = Array.from({ length: 100 }, (_, index) => ({
    __typename: "CheckRun",
    isRequired: index === 0,
    name: index === 0 ? required : `optional-${String(index)}`.padEnd(520, "x"),
    checkSuite: { app: { databaseId: 42 } },
    status: "COMPLETED",
    conclusion: index === 0 ? "FAILURE" : "SUCCESS",
  }));
  const sizes: number[] = [];
  const attempts: number[][] = [];
  let oversizedNumber = 0;
  const provider = manifestForgeProvider(
    githubManifest,
    { host: "github.com", project: "o/r" },
    (argv) => {
      const query = argv.find((arg) => arg.startsWith("query=")) ?? "";
      const aliases = [...query.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/gu)];
      sizes.push(aliases.length);
      attempts.push(aliases.map(([, , number]) => Number(number)));
      const rows = aliases.map(([, alias, number]): [string, object] => [
        alias ?? "",
        {
          number: Number(number),
          headRefName: trees[Number(number) - 1]?.branch,
          headRefOid: pending.headSha,
          state: "OPEN",
          isCrossRepository: false,
          headRepository: { nameWithOwner: "o/r" },
          mergeable: "MERGEABLE",
          foomTestMergeCommit: null,
          foomRequiredCheckPolicy: {
            refUpdateRule: null,
            branchProtectionRule: {
              requiresStatusChecks: true,
              requiredStatusChecks: [{ context: required, app: null }],
            },
            rules: { pageInfo: { hasNextPage: false }, nodes: [] },
          },
          commits: {
            nodes: [
              {
                commit: {
                  oid: pending.headSha,
                  statusCheckRollup: {
                    contexts: { pageInfo: { hasNextPage: false }, nodes: checks },
                  },
                },
              },
            ],
          },
        },
      ]);
      const stdout = JSON.stringify({
        data: { repository: { defaultBranchRef: { name: "main" }, ...Object.fromEntries(rows) } },
      });
      const oversized = aliases.some(([, , number]) => Number(number) === oversizedNumber);
      return Promise.resolve({
        code: 0,
        stdout: oversized ? stdout.padEnd(256 * 1024 + 1) : stdout,
        stderr: "",
      });
    },
  );
  let now = 100;
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve("https://github.com/o/r"),
    vi.fn(),
    () => provider,
    () => now,
  );
  trackers.push(tracker);
  for (const [index, child] of trees.entries()) tracker.track(child, index + 1);

  await tracker.poll();
  expect(sizes).toEqual([5]);
  for (let index = 0; index < 4; index++) await tracker.poll();
  expect(sizes).toEqual([5, 2, 2, 2, 2]);
  for (const child of trees) {
    const checks = tracker.readAttentionChecks(child.repository, child.path);
    expect(checks?.requiredChecks).toBe("failure");
    expect(checks?.conclusionSet).toMatch(/^[a-f0-9]{64}$/u);
  }

  now += 120000;
  await tracker.poll();
  expect(attempts.at(-1)).toEqual([1, 2]);

  oversizedNumber = 3;
  const oversized = trees[2];
  const healthy = trees[3];
  if (!oversized || !healthy) throw new Error("Missing fixture checkouts");
  await tracker.poll();
  await tracker.poll();
  expect(attempts.slice(-2)).toEqual([[3, 4], [3]]);
  expect(tracker.readAttentionChecks(oversized.repository, oversized.path)).toBeUndefined();
  await tracker.poll();
  expect(attempts.at(-1)).toEqual([4]);
  expect(tracker.readAttentionChecks(healthy.repository, healthy.path)?.requiredChecks).toBe(
    "failure",
  );

  // Drain the remaining healthy work. A healthy sample may share the same
  // repository, but it must leave PR 3's retry time and failure count intact.
  for (let index = 0; index < 4; index++) await tracker.poll();
  expect(attempts.slice(-4)).toEqual([[5], [6], [7], [8]]);
  now += 60000;
  await tracker.poll();
  expect(attempts.at(-1)).toEqual([3]);
  now += 60000;
  const beforeHealthyPolls = attempts.length;
  for (let index = 0; index < 7; index++) await tracker.poll();
  expect(attempts.slice(beforeHealthyPolls).flat().sort()).toEqual([1, 2, 4, 5, 6, 7, 8]);
  now += 59999;
  await tracker.poll();
  expect(attempts.at(-1)).not.toEqual([3]);
  now++;
  oversizedNumber = 0;
  await tracker.poll();
  expect(attempts.at(-1)).toEqual([3]);
  expect(tracker.readAttentionChecks(oversized.repository, oversized.path)?.requiredChecks).toBe(
    "failure",
  );
  now += 120000;
  oversizedNumber = 3;
  const beforeNewFailure = attempts.length;
  for (let index = 0; index < 8; index++) await tracker.poll();
  expect(attempts.slice(beforeNewFailure).filter((attempt) => attempt.includes(3))).toEqual([[3]]);
  now += 60000;
  await tracker.poll();
  expect(attempts.at(-1)).toEqual([3]);
});

it("keeps singleton output backoff when a recheck arrives during or after the sample", async () => {
  const h = batched(0, () => 1);
  h.result(new Map());
  const second = { ...tree, path: join(root, "second"), branch: "other" };
  h.tracker.track(tree, 340);
  h.tracker.track(second, 341);
  const request = Promise.withResolvers<undefined>();
  const response = Promise.withResolvers<never>();
  h.batch.mockImplementationOnce(() => {
    request.resolve(undefined);
    return response.promise;
  });

  const first = h.tracker.poll();
  await request.promise;
  h.tracker.recheck(tree.path);
  response.reject(new ForgeOutputLimitError());
  await first;
  await h.tracker.poll();
  h.tracker.recheck(tree.path);
  await h.tracker.poll();
  expect(h.batch.mock.calls.map(([matches]) => matches[0]?.number)).toEqual([340, 341]);

  h.advance(60000);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: tree.branch, number: 340 }]);
});

it("keeps repository cadence across chunks with active, settled and absent PRs", async () => {
  let capacity = 2;
  const h = batched(20000, () => capacity);
  const second = { ...tree, path: join(root, "second"), branch: "other" };
  h.tracker.sync(tree.repository, [tree, second]);
  h.tracker.setEnabled(true);
  h.result(
    new Map([
      [tree.branch, h.observation],
      [second.branch, h.observation],
    ]),
  );
  await h.tracker.poll();
  h.advance(1000);
  await h.tracker.poll();
  capacity = 1;
  h.result(
    new Map([
      [
        tree.branch,
        {
          ...h.observation,
          requiredChecks: "success",
          board: { ...h.observation.board, checks: { passed: 1, failed: 0, pending: 0 } },
        },
      ],
    ]),
  );
  h.advance(20000);
  await h.tracker.poll();
  h.result(new Map());
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(4);
  h.advance(19999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(4);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: tree.branch, number: 340 }]);
  h.advance(99999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(5);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenLastCalledWith([{ branch: second.branch, number: 340 }]);
});

it("backs off the entire repository after a failed chunk and hides unsampled stale observations", async () => {
  let capacity = 2;
  const h = batched(20000, () => capacity);
  const second = { ...tree, path: join(root, "second"), branch: "other" };
  h.tracker.sync(tree.repository, [tree, second]);
  h.tracker.setEnabled(true);
  h.result(
    new Map([
      [tree.branch, h.observation],
      [second.branch, h.observation],
    ]),
  );
  await h.tracker.poll();
  h.advance(1000);
  await h.tracker.poll();
  capacity = 1;
  h.result(undefined);
  h.advance(20000);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(3);
  expect(h.tracker.read(tree.repository, tree.path)).toBeUndefined();
  expect(h.tracker.read(tree.repository, second.path)).toBeUndefined();
  h.advance(59999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(3);
  h.advance(1);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(4);
  h.advance(119999);
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(4);
  h.advance(1);
  h.result(new Map());
  await h.tracker.poll();
  expect(h.batch).toHaveBeenCalledTimes(5);
});

it("persists checks meaning and hides restored data until fresh validation", async () => {
  const h = harness();
  h.result({ ...pending, checksMeaning: "head-pipeline" });
  h.tracker.track(tree);
  await h.tracker.poll();
  expect(h.tracker.read(tree.repository, tree.path)?.checksMeaning).toBe("head-pipeline");
  await h.tracker.close();
  const saved: unknown = JSON.parse(await readFile(join(directory, "forge.json"), "utf8"));
  expect(saved).toMatchObject({
    version: 1,
    entries: [{ pr: { checksMeaning: "head-pipeline" } }],
  });
  const restored = new ForgeTracking(directory, h.inspect, h.changed, h.provider);
  trackers.push(restored);
  await restored.load();
  expect(restored.read(tree.repository, tree.path)).toBeUndefined();
  await restored.poll();
  expect(restored.read(tree.repository, tree.path)?.checksMeaning).toBe("head-pipeline");
});

it("revalidates stored display URLs against the routed host on open", async () => {
  let routedHost: string | undefined = "github.com";
  let url: string | undefined = "https://github.com/o/r/pull/340";
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve("git@github.com:o/r.git"),
    () => {},
    () => ({
      ...(routedHost === undefined ? {} : { routedHost }),
      lookup: () => Promise.resolve(undefined),
      batch: () =>
        Promise.resolve(
          new Map([
            [
              tree.branch,
              {
                ...pending,
                board: {
                  number: 340,
                  state: "OPEN",
                  checks: null,
                  ...(url === undefined ? {} : { url }),
                },
              },
            ],
          ]),
        ),
    }),
  );
  trackers.push(tracker);
  tracker.setEnabled(true);
  tracker.track(tree);
  await tracker.poll();
  expect(tracker.readUrl(tree.repository, tree.path)).toBe(url);
  expect(tracker.readUrl("other", tree.path)).toBeUndefined();
  for (const value of ["https://other.org/pr/1", "javascript:alert(1)", undefined]) {
    url = value;
    tracker.recheck(tree.path);
    await tracker.poll();
    expect(tracker.readUrl(tree.repository, tree.path)).toBeUndefined();
  }
  routedHost = undefined;
  url = "https://github.com/o/r/pull/340";
  tracker.recheck(tree.path);
  await tracker.poll();
  expect(tracker.readUrl(tree.repository, tree.path)).toBeUndefined();
});

it.each(["single", "batch"])(
  "close evidence waits for the newest %s recheck and notifies even when metadata is unchanged",
  async (mode) => {
    const closed = { ...pending, state: "CLOSED" as const };
    const lookup = vi.fn((): Promise<PullRequest | undefined> => Promise.resolve(closed));
    const batch = async () => {
      const pr = await lookup();
      return pr
        ? new Map([
            [
              tree.branch,
              {
                ...pr,
                board: {
                  number: pr.number,
                  title: "PR",
                  url: "https://github.com/o/r/pull/340",
                  state: pr.state,
                  checks: null,
                },
              },
            ],
          ])
        : undefined;
    };
    const changed = vi.fn();
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve("https://github.com/o/r"),
      changed,
      () => (mode === "batch" ? { lookup, batch } : { lookup }),
    );
    trackers.push(tracker);
    tracker.track(tree, 340);
    expect(tracker.readSettled(tree.repository, tree.path)).toBeUndefined();
    await tracker.poll();
    expect(tracker.readSettled(tree.repository, tree.path)).toMatchObject(closed);
    expect(tracker.readSettled("foreign", tree.path)).toBeUndefined();
    expect(tracker.readSettled(tree.repository, "missing")).toBeUndefined();
    const beforeExit = tracker.revision();
    expect(tracker.readSettled(tree.repository, tree.path, beforeExit)).toBeUndefined();
    const notifications = changed.mock.calls.length;
    let firstStarted = () => {};
    const first = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let secondStarted = () => {};
    const second = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let finishFirst = () => {};
    const firstGate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let finishSecond = () => {};
    const secondGate = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    lookup.mockImplementationOnce(async () => {
      firstStarted();
      await firstGate;
      return closed;
    });
    lookup.mockImplementationOnce(async () => {
      secondStarted();
      await secondGate;
      return closed;
    });
    tracker.recheck(tree.path);
    await first;
    tracker.recheck(tree.path);
    expect(tracker.read(tree.repository, tree.path)).toMatchObject(closed);
    expect(tracker.readSettled(tree.repository, tree.path)).toBeUndefined();
    finishFirst();
    await second;
    // The first response predates the exit's newer recheck request.
    expect(tracker.readSettled(tree.repository, tree.path)).toBeUndefined();
    finishSecond();
    await tracker.poll();
    expect(tracker.readSettled(tree.repository, tree.path)).toMatchObject(closed);
    expect(tracker.readSettled(tree.repository, tree.path, beforeExit)).toMatchObject(closed);
    expect(tracker.readSettled(tree.repository, tree.path, tracker.revision())).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(notifications + 1);
    for (let index = 0; index < 10; index++) await tracker.poll();
    expect(lookup).toHaveBeenCalledTimes(3);
    lookup.mockRejectedValueOnce(Error("offline"));
    tracker.recheck(tree.path);
    await tracker.poll();
    expect(tracker.readSettled(tree.repository, tree.path)).toBeUndefined();
  },
);

it.each(["single", "batch"] as const)(
  "unchanged periodic %s reads without a waiting child publish nothing",
  async (mode) => {
    const h = mode === "batch" ? batched() : harness();
    h.tracker.track(tree);
    await h.tracker.poll();
    // Settle discovery's existing follow-up, then count only regular reads.
    h.advance(600000);
    await h.tracker.poll();
    h.changed.mockClear();
    for (let index = 0; index < 3; index++) {
      h.advance(600000);
      await h.tracker.poll();
    }
    expect(h.changed).not.toHaveBeenCalled();
  },
);

it.each(["single", "batch"] as const)(
  "settles %s observation waiters once, respecting cancellation and fresh evidence",
  async (mode) => {
    const h = mode === "batch" ? batched() : harness();
    h.tracker.track(tree);
    await h.tracker.poll();
    h.advance(600000);
    await h.tracker.poll();
    const marker = h.tracker.revision();
    // Wrong checkout and already-settled observations cannot create interest.
    h.tracker.waitForRead("foreign", tree.path, marker)();
    h.tracker.waitForRead(tree.repository, "missing", marker)();
    h.tracker.waitForRead(tree.repository, tree.path, marker - 1)();
    const cancel = h.tracker.waitForRead(tree.repository, tree.path, marker);
    cancel();
    cancel();
    h.changed.mockClear();
    h.advance(600000);
    await h.tracker.poll();
    expect(h.changed).not.toHaveBeenCalled();

    const after = h.tracker.revision();
    const first = h.tracker.waitForRead(tree.repository, tree.path, after);
    const second = h.tracker.waitForRead(tree.repository, tree.path, after);
    const future = h.tracker.waitForRead(tree.repository, tree.path, after + 1);
    h.advance(600000);
    await h.tracker.poll();
    expect(h.changed).toHaveBeenCalledTimes(1);
    first();
    second();
    h.advance(600000);
    await h.tracker.poll();
    expect(h.changed).toHaveBeenCalledTimes(2);
    future();
    h.advance(600000);
    await h.tracker.poll();
    expect(h.changed).toHaveBeenCalledTimes(2);
  },
);

it("honors unavailable remote backoff while a local checkout keeps polling the shared repository", async () => {
  const { locationId } = await import("../../../../src/main/control/metadata");
  const binding = {
    host: "alpha",
    codeFolder: "/code",
    repository: "/code/repository-fixture",
    path: "/code/.foom-worktree-fixture",
    origin: "https://github.com/o/r",
  };
  const remote = {
    ...tree,
    path: `/foom-remote/${locationId(JSON.stringify([binding.host, binding.path]))}`,
    remoteCheckout: binding,
  };
  let now = 0;
  let disconnected = false;
  const remoteInspect = vi.fn(() => {
    if (disconnected) return Promise.reject(new Error("SSH disconnected"));
    return Promise.resolve({ remote: binding.origin, head: pending.headSha });
  });
  const batches = vi.fn();
  const tracker = new ForgeTracking(
    directory,
    (row) => (row.remoteCheckout ? remoteInspect() : Promise.resolve(binding.origin)),
    vi.fn(),
    async (_origin, getContext) => {
      const context = await getContext?.();
      return {
        lookup: () => Promise.resolve(pending),
        batch: async (matches) => {
          await context?.validate(matches.map((match) => match.branch));
          batches();
          await context?.validate(matches.map((match) => match.branch));
          return new Map(
            matches.map(({ branch }) => [
              branch,
              {
                ...pending,
                board: {
                  number: pending.number,
                  state: pending.state,
                  checks: { pending: 1, passed: 0, failed: 0 },
                },
              },
            ]),
          );
        },
      };
    },
    () => now,
  );
  trackers.push(tracker);
  tracker.track(remote, pending.number);
  tracker.track(tree, pending.number);
  await tracker.poll();
  expect(tracker.read(tree.repository, remote.path)).toBeDefined();
  disconnected = true;
  now = 20000;
  await tracker.poll();
  expect(tracker.read(tree.repository, remote.path)).toBeUndefined();
  const failedCalls = remoteInspect.mock.calls.length;
  for (now of [40000, 60000]) {
    await tracker.poll();
    expect(tracker.read(tree.repository, tree.path)?.requiredChecks).toBe("pending");
    expect(remoteInspect).toHaveBeenCalledTimes(failedCalls);
  }
  expect(batches).toHaveBeenCalledTimes(3);
  now = 80000;
  await tracker.poll();
  expect(remoteInspect).toHaveBeenCalledTimes(failedCalls + 1);
  // The second failure backs off to 200000, even as local polling continues.
  now = 100000;
  await tracker.poll();
  expect(remoteInspect).toHaveBeenCalledTimes(failedCalls + 1);
  disconnected = false;
  now = 200000;
  await tracker.poll();
  expect(tracker.read(tree.repository, remote.path)?.requiredChecks).toBe("pending");
});

it("tracks two host-bound checkouts on the same branch, adoption, pushes and CI; disconnect hides only that host and restart revalidates", async () => {
  const { locationId } = await import("../../../../src/main/control/metadata");
  const remoteTree = (host: string) => {
    const binding = {
      host,
      codeFolder: "/code",
      repository: "/code/repository-fixture",
      path: "/code/.foom-worktree-fixture",
      origin: "https://github.com/o/r",
    };
    return {
      ...tree,
      path: `/foom-remote/${locationId(JSON.stringify([host, binding.path]))}`,
      remoteCheckout: binding,
    };
  };
  const a = remoteTree("alpha");
  const b = remoteTree("beta");
  let disconnected = false;
  let betaDisconnected = false;
  let head = "a".repeat(40);
  let conclusion: PullRequest["requiredChecks"] = "pending";
  const inspect = vi.fn((row: ForgeWorktree) =>
    Promise.resolve(
      (disconnected && row.remoteCheckout?.host === "alpha") ||
        (betaDisconnected && row.remoteCheckout?.host === "beta")
        ? undefined
        : { remote: row.remoteCheckout?.origin ?? "", head },
    ),
  );
  const batch = vi.fn(() =>
    Promise.resolve(
      new Map([
        [
          tree.branch,
          {
            ...pending,
            headSha: head,
            requiredChecks: conclusion,
            board: {
              number: 340,
              state: "OPEN" as const,
              checks: {
                pending: conclusion === "pending" ? 1 : 0,
                passed: conclusion === "success" ? 1 : 0,
                failed: 0,
              },
            },
          },
        ],
      ]),
    ),
  );
  const changed = vi.fn();
  let now = 0;
  const tracker = new ForgeTracking(
    directory,
    inspect,
    changed,
    async (_remote, getContext) => {
      const context = await getContext?.();
      return {
        lookup: () => Promise.resolve(pending),
        batch: async (matches) => {
          await context?.validate(matches.map((match) => match.branch));
          const result = await batch();
          await context?.validate(matches.map((match) => match.branch));
          return result;
        },
      };
    },
    () => now,
  );
  trackers.push(tracker);
  tracker.setEnabled(true);
  tracker.track(a, 340);
  tracker.track(b);
  await tracker.poll();
  expect(tracker.read(a.repository, a.path)?.requiredChecks).toBe("pending");
  expect(tracker.read(b.repository, b.path)?.headSha).toBe(head);
  expect(batch).toHaveBeenCalledOnce();
  conclusion = "success";
  head = "b".repeat(40);
  now += 30000;
  await tracker.poll();
  expect(tracker.read(a.repository, a.path)).toMatchObject({
    headSha: head,
    requiredChecks: "success",
  });
  expect(tracker.readBoard(a.repository, a.path)?.checks?.passed).toBe(1);
  disconnected = true;
  now += 120000;
  await tracker.poll();
  expect(tracker.read(a.repository, a.path)).toBeUndefined();
  await tracker.poll();
  expect(tracker.read(b.repository, b.path)).toBeDefined();
  disconnected = false;
  now += 120000;
  await tracker.poll();
  expect(tracker.read(a.repository, a.path)).toBeDefined();
  betaDisconnected = true;
  tracker.recheck(a.path);
  await tracker.poll();
  expect(tracker.read(a.repository, a.path)).toBeDefined();
  expect(tracker.read(b.repository, b.path)).toBeUndefined();
  tracker.sync(tree.repository, []);
  await tracker.close();
  const saved: unknown = JSON.parse(await readFile(join(directory, "forge.json"), "utf8"));
  expect(saved).toMatchObject({
    entries: [{ remoteCheckout: a.remoteCheckout }, { remoteCheckout: b.remoteCheckout }],
  });
  const restored = new ForgeTracking(
    directory,
    inspect,
    changed,
    () => ({ lookup: () => Promise.resolve(pending), batch }),
    () => now,
  );
  trackers.push(restored);
  await restored.load();
  expect(restored.read(a.repository, a.path)).toBeUndefined();
  await restored.poll();
  expect(restored.read(a.repository, a.path)).toBeDefined();
});

it("refuses stale remote HEAD and revoked bindings after a query, retaining retry and never accepting unbound synthetic paths", async () => {
  const { locationId } = await import("../../../../src/main/control/metadata");
  const binding = {
    host: "alpha",
    codeFolder: "/code",
    repository: "/code/repository-fixture",
    path: "/code/.foom-worktree-fixture",
    origin: "https://github.com/o/r",
  };
  const remoteTree = {
    ...tree,
    path: `/foom-remote/${locationId(JSON.stringify([binding.host, binding.path]))}`,
    remoteCheckout: binding,
  };
  let head = "a".repeat(40);
  let valid = true;
  const inspect = vi.fn(() =>
    Promise.resolve(valid ? { remote: binding.origin, head } : undefined),
  );
  const lookup = vi.fn(() => {
    head = "b".repeat(40);
    return Promise.resolve(pending);
  });
  const tracker = new ForgeTracking(directory, inspect, vi.fn(), () => ({ lookup }));
  trackers.push(tracker);
  tracker.track({ ...tree, path: remoteTree.path });
  await tracker.poll();
  expect(inspect).not.toHaveBeenCalled();
  tracker.track(remoteTree, 340);
  await tracker.poll();
  expect(tracker.read(tree.repository, remoteTree.path)).toBeUndefined();
  lookup.mockImplementation(() => Promise.resolve(pending));
  tracker.recheck(remoteTree.path);
  await tracker.poll();
  expect(tracker.read(tree.repository, remoteTree.path)).toBeDefined();
  lookup.mockImplementation(() => {
    valid = false;
    return Promise.resolve(pending);
  });
  tracker.recheck(remoteTree.path);
  await tracker.poll();
  expect(tracker.read(tree.repository, remoteTree.path)).toBeUndefined();
});

it.each([true, false])(
  "requires a policy-aware batch before publishing green for an explicit binding (%s)",
  async (policyAware) => {
    const green = { ...pending, requiredChecks: "success", checksMeaning: "required" } as const;
    const batch = vi.fn(() =>
      Promise.resolve(
        new Map([
          [
            tree.branch,
            { ...green, board: { number: green.number, state: green.state, checks: null } },
          ],
        ]),
      ),
    );
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve({ remote: "https://github.com/o/r", head: green.headSha }),
      vi.fn(),
      () => ({
        resolve: () =>
          Promise.resolve({ branch: tree.branch, state: green.state, sameRepository: true }),
        lookup: () => Promise.resolve(green),
        batch,
        readsRequiredCheckPolicy: policyAware,
      }),
    );
    trackers.push(tracker);
    tracker.track(tree);
    await tracker.bindPullRequest(tree.repository, tree.path, green.number);
    expect(tracker.read(tree.repository, tree.path)?.requiredChecks).toBe(
      policyAware ? "unknown" : "success",
    );
    expect(batch).not.toHaveBeenCalled();
    await tracker.poll();
    expect(tracker.read(tree.repository, tree.path)?.requiredChecks).toBe("success");
  },
);

it.each(["missing-head", "different-head", "moving-head"])(
  "refuses local explicit binding with %s",
  async (mode) => {
    let head = mode === "different-head" ? "b".repeat(40) : pending.headSha;
    const tracker = new ForgeTracking(
      directory,
      () =>
        Promise.resolve(
          mode === "missing-head"
            ? "https://github.com/o/r"
            : { remote: "https://github.com/o/r", head },
        ),
      vi.fn(),
      () => ({
        resolve: () => Promise.resolve({ branch: "pr-head", state: "OPEN", sameRepository: true }),
        lookup: () => {
          if (mode === "moving-head") head = "b".repeat(40);
          return Promise.resolve(pending);
        },
      }),
    );
    trackers.push(tracker);
    tracker.track(tree);
    await expect(
      tracker.bindPullRequest(tree.repository, tree.path, pending.number),
    ).rejects.toThrow(mode === "different-head" ? "pr_head_mismatch" : "pr_binding_unresolved");
    expect(tracker.read(tree.repository, tree.path)).toBeUndefined();
  },
);

it.each(["head converges", "tracker invalidates"])(
  "refuses stale initial mismatch evidence when %s during lookup",
  async (change) => {
    let head = "b".repeat(40);
    const started = Promise.withResolvers<undefined>();
    const lookup = Promise.withResolvers<typeof pending>();
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve({ remote: "https://github.com/o/r", head }),
      vi.fn(),
      () => ({
        resolve: () => Promise.resolve({ branch: "pr-head", state: "OPEN", sameRepository: true }),
        lookup: () => {
          started.resolve(undefined);
          return lookup.promise;
        },
      }),
    );
    trackers.push(tracker);
    tracker.track(tree);
    const binding = tracker.bindPullRequest(tree.repository, tree.path, pending.number);
    await started.promise;
    if (change === "head converges") head = pending.headSha;
    else tracker.invalidate();
    lookup.resolve(pending);
    await expect(binding).rejects.toThrow("pr_binding_unresolved");
    expect(tracker.read(tree.repository, tree.path)).toBeUndefined();
  },
);

it.each([false, true])(
  "remote publication refuses invalidation during the final inspection (batch=%s)",
  async (batched) => {
    const { locationId } = await import("../../../../src/main/control/metadata");
    const binding = {
      host: "alpha",
      codeFolder: "/code",
      repository: "/code/repository-fixture",
      path: "/code/.foom-worktree-fixture",
      origin: "https://github.com/o/r",
    };
    const remote = {
      ...tree,
      path: `/foom-remote/${locationId(JSON.stringify([binding.host, binding.path]))}`,
      remoteCheckout: binding,
    };
    let sampled = false;
    const inspect = vi.fn(() => {
      if (sampled) {
        tracker.invalidate();
        return Promise.reject(new Error("Registration revoked during revalidation"));
      }
      return Promise.resolve({ remote: binding.origin, head: "a".repeat(40) });
    });
    const lookup = vi.fn(() => {
      sampled = true;
      return Promise.resolve(pending);
    });
    const batch = vi.fn(() => {
      sampled = true;
      return Promise.resolve(
        new Map([
          [
            tree.branch,
            { ...pending, board: { number: pending.number, state: pending.state, checks: null } },
          ],
        ]),
      );
    });
    const tracker = new ForgeTracking(directory, inspect, vi.fn(), () => ({
      lookup,
      ...(batched ? { batch } : {}),
    }));
    trackers.push(tracker);
    tracker.track(remote, pending.number);
    await tracker.poll();
    expect(sampled).toBe(true);
    expect(tracker.read(tree.repository, remote.path)).toBeUndefined();
    expect(tracker.readSettled(tree.repository, remote.path)).toBeUndefined();
  },
);

it("keeps an explicit binding when an older batch is preparing its checkout context", async () => {
  const prepared = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  let first = true;
  const batch = vi.fn();
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve({ remote: "https://github.com/o/r", head: pending.headSha }),
    vi.fn(),
    async (_remote, getContext) => {
      const context = await getContext?.();
      if (first) {
        first = false;
        prepared.resolve(undefined);
        await release.promise;
      }
      return {
        lookup: () => Promise.resolve(pending),
        resolve: () =>
          Promise.resolve({ branch: tree.branch, state: "OPEN", sameRepository: true }),
        batch: async () => {
          batch();
          await context?.validate();
          return new Map([
            [
              tree.branch,
              {
                ...pending,
                board: { number: pending.number, state: pending.state, checks: null },
              },
            ],
          ]);
        },
      };
    },
  );
  trackers.push(tracker);
  tracker.track(tree, pending.number);
  const polling = tracker.poll();
  await prepared.promise;
  await tracker.bindPullRequest(tree.repository, tree.path, pending.number);
  release.resolve(undefined);
  await polling;
  // The stale context must neither hide the binding nor put it into backoff.
  expect(tracker.read(tree.repository, tree.path)).toEqual(pending);
  expect(batch).not.toHaveBeenCalled();
  await tracker.poll();
  expect(batch).toHaveBeenCalledOnce();
  expect(tracker.readSettled(tree.repository, tree.path)).toEqual(pending);
});

it("binds a PR on a different branch while inspecting the original checkout, persisting and polling the explicit target", async () => {
  const inspect = vi.fn((_tree: ForgeWorktree) =>
    Promise.resolve({ remote: "https://github.com/o/r", head: pending.headSha }),
  );
  const lookup = vi.fn(() => Promise.resolve(pending));
  const resolve = vi.fn(() =>
    Promise.resolve({ branch: "pr-head", state: "OPEN" as const, sameRepository: true }),
  );
  const tracker = new ForgeTracking(directory, inspect, vi.fn(), () => ({ lookup, resolve }));
  trackers.push(tracker);
  tracker.track(tree);
  await tracker.bindPullRequest(tree.repository, tree.path, 340);
  expect(tracker.read(tree.repository, tree.path)).toEqual(pending);
  await tracker.poll();
  expect(lookup).toHaveBeenLastCalledWith("pr-head", 340);
  expect(inspect.mock.calls.every(([checkout]) => checkout.branch === tree.branch)).toBe(true);
  await tracker.close();
  const restored = new ForgeTracking(directory, inspect, vi.fn(), () => ({ lookup, resolve }));
  trackers.push(restored);
  await restored.load();
  await restored.poll();
  expect(lookup).toHaveBeenLastCalledWith("pr-head", 340);
});

it.each([
  "missing",
  "foreign",
  "invalid-number",
  "unavailable",
  "unresolved",
  "closed",
  "fork",
  "branch",
  "no-lookup",
  "wrong-number",
  "changed",
  "invalidated",
])("refuses %s explicit PR bindings before exposing them", async (mode) => {
  let remote: string | undefined = mode === "unavailable" ? undefined : "https://github.com/o/r";
  const resolved = {
    branch: mode === "branch" ? "-bad" : "pr-head",
    state: mode === "closed" ? ("CLOSED" as const) : ("OPEN" as const),
    sameRepository: mode !== "fork",
  };
  const lookup = vi.fn(() => {
    if (mode === "changed") remote = undefined;
    if (mode === "invalidated") tracker.invalidate();
    return Promise.resolve(
      mode === "no-lookup" ? undefined : { ...pending, number: mode === "wrong-number" ? 9 : 340 },
    );
  });
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve(remote),
    vi.fn(),
    () => ({
      lookup,
      resolve: () => Promise.resolve(mode === "unresolved" ? undefined : resolved),
    }),
  );
  trackers.push(tracker);
  if (mode !== "missing") tracker.track(tree);
  await expect(
    tracker.bindPullRequest(
      mode === "foreign" ? "foreign" : tree.repository,
      tree.path,
      mode === "invalid-number" ? 0 : 340,
    ),
  ).rejects.toThrow(
    mode === "closed"
      ? "pr_not_open"
      : mode === "fork"
        ? "pr_from_fork"
        : mode === "branch"
          ? "invalid_branch"
          : "pr_binding_unresolved",
  );
  expect(tracker.read(tree.repository, tree.path)).toBeUndefined();
});

it.each([false, true])(
  "explicit remote binding retains host HEAD revalidation (changed: %s)",
  async (changed) => {
    const { locationId } = await import("../../../../src/main/control/metadata");
    const binding = {
      host: "alpha",
      codeFolder: "/code",
      repository: "/code/repository-fixture",
      path: "/code/.foom-worktree-fixture",
      origin: "https://github.com/o/r",
    };
    const remoteTree = {
      ...tree,
      path: `/foom-remote/${locationId(JSON.stringify([binding.host, binding.path]))}`,
      remoteCheckout: binding,
    };
    let head = pending.headSha;
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve({ remote: binding.origin, head }),
      vi.fn(),
      () => ({
        resolve: () =>
          Promise.resolve({ branch: "pr-head", state: "OPEN" as const, sameRepository: true }),
        lookup: () => {
          if (changed) head = "b".repeat(40);
          return Promise.resolve(pending);
        },
      }),
    );
    trackers.push(tracker);
    tracker.track(remoteTree);
    if (changed)
      await expect(tracker.bindPullRequest(tree.repository, remoteTree.path, 340)).rejects.toThrow(
        "pr_binding_unresolved",
      );
    else {
      await tracker.bindPullRequest(tree.repository, remoteTree.path, 340);
      expect(tracker.read(tree.repository, remoteTree.path)).toEqual(pending);
    }
  },
);

it.each([
  { remote: false, action: "invalidate" },
  { remote: true, action: "invalidate" },
  { remote: false, action: "replace" },
  { remote: true, action: "replace" },
  { remote: false, action: "close" },
  { remote: true, action: "close" },
])(
  "refuses stale final binding inspection ($action, remote=$remote)",
  async ({ remote, action }) => {
    const origin = "https://github.com/o/r";
    const remotePath = "/code/.foom-worktree-delta";
    const checkout = {
      ...tree,
      ...(remote
        ? {
            path: `/foom-remote/${locationId(JSON.stringify(["alpha", remotePath]))}`,
            remoteCheckout: {
              host: "alpha",
              codeFolder: "/code",
              repository: "/code/repo",
              path: remotePath,
              origin,
            },
          }
        : {}),
    };
    let inspections = 0;
    const inspect = vi.fn(async (_checkout: ForgeWorktree) => {
      if (++inspections === 2) {
        await Promise.resolve();
        if (action === "invalidate") tracker.invalidate();
        else if (action === "close") await tracker.close();
        else tracker.track({ ...checkout, identity: "replacement" });
      }
      return { remote: origin, head: pending.headSha };
    });
    const tracker = new ForgeTracking(directory, inspect, vi.fn(), () => ({
      binding: "old-provider",
      resolve: () => Promise.resolve({ branch: "pr-head", state: "OPEN", sameRepository: true }),
      lookup: () => Promise.resolve(pending),
    }));
    trackers.push(tracker);
    tracker.track(checkout);
    await expect(
      tracker.bindPullRequest(checkout.repository, checkout.path, pending.number),
    ).rejects.toThrow("pr_binding_unresolved");
    expect(tracker.read(checkout.repository, checkout.path)).toBeUndefined();
    if (action === "replace") {
      await tracker.bindPullRequest(checkout.repository, checkout.path, pending.number);
      expect(inspect.mock.calls.at(-1)?.[0].identity).toBe("replacement");
      expect(tracker.read(checkout.repository, checkout.path)).toEqual(pending);
    }
  },
);

it("samples a decision PR separately from checkout tracking and retires its observations", async () => {
  const changed = vi.fn();
  const resolve = vi.fn(() =>
    Promise.resolve({ branch: "draft", state: "OPEN" as const, sameRepository: true }),
  );
  let headSha = "a".repeat(40);
  const lookup = vi.fn(() =>
    Promise.resolve({
      number: 340,
      headSha,
      state: "OPEN" as const,
      requiredChecks: "success" as const,
    }),
  );
  const provider = vi.fn(() => ({ resolve, lookup }));
  let now = 0;
  const repo = locationId("/repo");
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve(undefined),
    changed,
    provider,
    () => now,
    (id) => Promise.resolve(id === repo ? "https://github.com/foom/private.git" : undefined),
  );
  tracker.watchDecisions([
    { repository: repo, number: 340 },
    { repository: repo, number: 340 },
  ]);
  try {
    expect(tracker.readDecision(repo, 340)).toBeUndefined();
    await tracker.poll();
    expect(provider).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith(340);
    expect(lookup).toHaveBeenCalledWith("draft", 340);
    expect(tracker.readDecision(repo, 340)).toMatchObject({ headSha });
    await tracker.poll();
    expect(lookup).toHaveBeenCalledOnce();
    now = 120000;
    headSha = "b".repeat(40);
    await tracker.poll();
    expect(tracker.readDecision(repo, 340)).toMatchObject({ headSha });
    expect(changed.mock.calls).toEqual([[null], [null]]);
    tracker.invalidate();
    expect(tracker.readDecision(repo, 340)).toBeUndefined();
    tracker.watchDecisions([]);
    await tracker.poll();
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    // Use the regular tracker temporary directory for shutdown persistence.
    trackers.push(tracker);
  }
});

it("reuses a settled checkout for a decision subject and retires a superseded numeric result", async () => {
  const { tracker, lookup } = harness();
  tracker.track(tree, 340);
  expect(tracker.readDecision(locationId(tree.repository), 340)).toBeUndefined();
  await tracker.poll();
  expect(tracker.readDecision(locationId(tree.repository), 340)).toEqual(pending);
  expect(tracker.readDecision(locationId(tree.repository), 341)).toBeUndefined();
  expect(lookup).toHaveBeenCalledOnce();
  tracker.invalidate();
  expect(tracker.readDecision(locationId(tree.repository), 340)).toBeUndefined();
});

it("refreshes a decision subject past a cached checkout and an in-flight numeric read", async () => {
  const repository = locationId(tree.repository);
  const target = { repository, number: pending.number };
  const remote = "https://github.com/foom/foom";
  const started = Promise.withResolvers<undefined>();
  const old = Promise.withResolvers<PullRequest>();
  const fresh = { ...pending, headSha: "b".repeat(40) };
  const lookupNumber = vi
    .fn(() => Promise.resolve(fresh))
    .mockImplementationOnce(() => {
      started.resolve(undefined);
      return old.promise;
    });
  const changed = vi.fn();
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve(remote),
    changed,
    () => ({ lookup: () => Promise.resolve(pending), lookupNumber }),
    () => 0,
    () => Promise.resolve(remote),
  );
  trackers.push(tracker);
  tracker.track(tree, pending.number);
  await tracker.poll();
  expect(tracker.readDecision(repository, pending.number)).toEqual(pending);
  const afterCheckout = tracker.revision();
  tracker.watchDecisions([{ ...target, after: afterCheckout }]);
  const first = tracker.poll();
  try {
    await started.promise;
    const afterInFlight = tracker.revision();
    tracker.watchDecisions([{ ...target, after: afterInFlight }]);
    old.resolve(pending);
    await first;
    expect(tracker.readDecision(repository, pending.number, afterCheckout)).toEqual(pending);
    expect(tracker.readDecision(repository, pending.number, afterInFlight)).toBeUndefined();
    await tracker.poll();
    expect(lookupNumber).toHaveBeenCalledTimes(2);
    expect(tracker.readDecision(repository, pending.number, afterInFlight)).toEqual(fresh);

    const afterFresh = tracker.revision();
    changed.mockClear();
    tracker.watchDecisions([{ ...target, after: afterFresh }]);
    await tracker.poll();
    expect(lookupNumber).toHaveBeenCalledTimes(3);
    expect(tracker.readDecision(repository, pending.number, afterFresh)).toEqual(fresh);
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    old.resolve(pending);
    await first;
  }
});

it("backs off on disabled routing, bad identity and failed numeric reads", async () => {
  let now = 0;
  const repository = locationId("/repo");
  const targets = [
    { repository, number: 340 },
    { repository, number: 341 },
  ];
  const remote = vi.fn(() => Promise.resolve<string | undefined>("https://github.com/foom/foom"));
  const resolve = vi.fn(() =>
    Promise.resolve({ branch: "review", state: "OPEN" as const, sameRepository: true }),
  );
  const lookup = vi.fn(() => Promise.resolve(pending));
  const provider = vi.fn<ForgeProviderFactory>(async (_url, context) => {
    const selected = await context?.();
    await selected?.validate();
    return { resolve, lookup };
  });
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve(undefined),
    vi.fn(),
    provider,
    () => now,
    remote,
  );
  trackers.push(tracker);
  tracker.watchDecisions(targets);
  remote.mockRejectedValueOnce(new Error("gone"));
  await tracker.poll();
  expect(provider).not.toHaveBeenCalled();
  provider.mockRejectedValueOnce(new Error("unavailable"));
  await tracker.poll();
  expect(lookup).not.toHaveBeenCalled();
  now = 60000;
  resolve.mockRejectedValueOnce(new Error("gone"));
  await tracker.poll();
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockRejectedValueOnce(new Error("gone"));
  await tracker.poll();
  expect(tracker.readDecision(repository, 341)).toBeUndefined();
  tracker.invalidate();
  lookup.mockImplementationOnce(() => {
    remote.mockResolvedValueOnce(undefined);
    return Promise.resolve(pending);
  });
  await tracker.poll();
  expect(tracker.readDecision(repository, 340)).toBeUndefined();
});

it("does not fall back to a superseded head when the newest checkout is replaced mid-batch", async () => {
  const binding = {
    host: "alpha",
    codeFolder: "/code",
    repository: "/code/repository-fixture",
    path: "/code/.foom-worktree-fixture",
    origin: "https://github.com/o/r",
  };
  const remote = {
    ...tree,
    path: `/foom-remote/${locationId(JSON.stringify([binding.host, binding.path]))}`,
    remoteCheckout: binding,
  };
  const repository = locationId(tree.repository);
  const moved = { ...pending, headSha: "b".repeat(40) };
  const gate = Promise.withResolvers<undefined>();
  const firstPublication = Promise.withResolvers<undefined>();
  let now = 0;
  let result = pending;
  let hold = false;
  const tracker = new ForgeTracking(
    directory,
    async (row) => {
      if (!row.remoteCheckout) return binding.origin;
      if (hold) await gate.promise;
      return { remote: binding.origin, head: pending.headSha };
    },
    () => {
      if (result === moved) {
        hold = true;
        firstPublication.resolve(undefined);
      }
    },
    () => ({
      lookup: () => Promise.resolve(result),
      batch: (matches) =>
        Promise.resolve(
          new Map(
            matches.map(({ branch }) => [
              branch,
              {
                ...result,
                board: {
                  number: result.number,
                  state: result.state,
                  checks: { pending: 1, passed: 0, failed: 0 },
                },
              },
            ]),
          ),
        ),
    }),
    () => now,
  );
  trackers.push(tracker);
  tracker.track(tree, pending.number);
  tracker.track(remote, pending.number);
  await tracker.poll();
  expect(tracker.readDecision(repository, pending.number)).toEqual(pending);
  now = 20000;
  result = moved;
  const polling = tracker.poll();
  try {
    await firstPublication.promise;
    expect(tracker.readDecision(repository, pending.number)).toEqual(moved);
    tracker.track({ ...tree, branch: "another-branch" });
    expect(tracker.read(tree.repository, remote.path)).toEqual(pending);
    expect(tracker.readDecision(repository, pending.number)).toBeUndefined();
    const board = new MessageBoard(
      () => Promise.resolve(),
      () => [{ id: repository, name: "Fixture" }],
      undefined,
      undefined,
      (repo, number) => tracker.readDecision(repo, number),
    );
    const question = await board.append(`orchestrator:${repository}`, "grant", {
      kind: "question",
      to: [repository],
      title: "Superseded head",
      text: "Verify the subject",
      idempotencyKey: "ask",
      questions: [
        {
          title: "Proceed?",
          options: [
            { id: "go", label: "Proceed" },
            { id: "no", label: "Hold" },
          ],
          subject: { pullRequest: pending.number, headSha: pending.headSha },
        },
      ],
    });
    await expect(
      board.answer({
        answers: [{ post: question.post, index: 0, option: "go" }],
        idempotencyKey: "answer",
      }),
    ).rejects.toThrow("conflict");
  } finally {
    gate.resolve(undefined);
    await polling;
  }
  expect(tracker.readDecision(repository, pending.number)).toEqual(moved);
});

it.each([
  ["main", 40],
  ["release", 64],
] as const)(
  "observes numeric decision subjects from %s with %i-digit heads",
  async (branch, length) => {
    const repository = locationId(tree.repository);
    const headSha = "a".repeat(length);
    const row = {
      number: 340,
      headRefName: branch,
      headRefOid: headSha,
      state: "OPEN",
      headRepositoryOwner: { login: "o" },
      isCrossRepository: false,
    };
    const tracker = new ForgeTracking(
      directory,
      () => Promise.resolve(undefined),
      vi.fn(),
      () =>
        manifestForgeProvider(
          githubManifest,
          { host: "github.com", project: "o/r" },
          (argv) =>
            Promise.resolve({
              code: 0,
              stdout: JSON.stringify(argv[1] === "checks" ? [] : row),
              stderr: "",
            }),
          "main",
        ),
      () => 0,
      () => Promise.resolve("https://github.com/o/r"),
    );
    trackers.push(tracker);
    tracker.watchDecisions([{ repository, number: row.number }]);
    await tracker.poll();
    expect(tracker.readDecision(repository, row.number)).toMatchObject({ headSha });
  },
);

it("does not revert to a numeric watch result when a newer checkout is lost", async () => {
  const repository = locationId(tree.repository);
  const origin = "https://github.com/o/r";
  const moved = { ...pending, headSha: "b".repeat(40) };
  const lookupNumber = vi.fn(() => Promise.resolve(pending));
  let now = 0;
  const tracker = new ForgeTracking(
    directory,
    () => Promise.resolve(origin),
    vi.fn(),
    () => ({ lookupNumber, lookup: () => Promise.resolve(moved) }),
    () => now,
    () => Promise.resolve(origin),
  );
  trackers.push(tracker);
  tracker.watchDecisions([{ repository, number: pending.number }]);
  await tracker.poll();
  expect(tracker.readDecision(repository, pending.number)).toEqual(pending);
  tracker.setEnabled(true);
  tracker.track(tree, pending.number, false);
  await tracker.poll();
  expect(tracker.readDecision(repository, pending.number)).toEqual(moved);
  tracker.sync(tree.repository, []);
  expect(tracker.readDecision(repository, pending.number)).toBeUndefined();
  expect(lookupNumber).toHaveBeenCalledOnce();
  now = 20000;
  lookupNumber.mockResolvedValue(moved);
  await tracker.poll();
  expect(lookupNumber).toHaveBeenCalledTimes(2);
  expect(tracker.readDecision(repository, pending.number)).toEqual(moved);
});
