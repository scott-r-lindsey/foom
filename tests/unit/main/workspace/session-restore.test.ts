import { expect, test } from "vitest";
import {
  restoreAuthority,
  canRestoreControl,
  restorePlan,
  runRestore,
} from "../../../../src/main/workspace/session-restore";
import type { StoredSession } from "../../../../src/main/session-records";
const row: StoredSession = {
  id: "agent",
  agent: "claude",
  kind: "agent",
  repository: "/repo",
  worktree: "/repo",
  branch: "main",
  attention: "evaluator",
  state: null,
  running: true,
  conversationId: "conversation",
};

test("plans only previously running shells and agents with conversations, including Antigravity", () => {
  const legacy = { ...row };
  delete legacy.running;
  const withoutId = { ...row };
  delete withoutId.conversationId;
  const entries: StoredSession[] = [
    row,
    { ...row, id: "remote", remote: true, placement: { kind: "remote", host: "saved-host" } },
    { ...row, id: "codex", agent: "codex" },
    { ...row, id: "agy", agent: "agy" },
    { ...row, id: "shell", agent: "shell", kind: "shell" },
    { ...row, id: "exited", running: false },
    { ...legacy, id: "legacy" },
    { ...withoutId, id: "no-id" },
  ];
  expect(restorePlan(entries, true).map((entry) => entry.id)).toEqual([
    "agent",
    "remote",
    "codex",
    "agy",
    "shell",
  ]);
  expect(restorePlan(entries, false)).toEqual([]);
});

test("authority requires the main-owned running grant, repository identity and a verified supported CLI", () => {
  const parent = { ...row, orchestrator: { identity: "identity", history: [] } };
  const agent = {
    id: "claude" as const,
    path: "/bin/claude",
    version: "2.1.300",
    hooks: true,
    mcp: true,
    reason: "",
  };
  expect(restoreAuthority(parent, "identity", agent, true)).toBe(true);
  expect(restoreAuthority(parent, "identity", { ...agent, id: "codex" }, true)).toBe(true);
  for (const entry of [row, { ...parent, running: false }])
    expect(restoreAuthority(entry, "identity", agent, true)).toBe(false);
  for (const identity of [undefined, "replacement"])
    expect(restoreAuthority(parent, identity, agent, true)).toBe(false);
  for (const cli of [
    undefined,
    { ...agent, path: null },
    { ...agent, mcp: false },
    { ...agent, id: "agy" as const },
  ])
    expect(restoreAuthority(parent, "identity", cli, true)).toBe(false);
  expect(restoreAuthority(parent, "identity", agent, false)).toBe(false);
});

test("caps launches at three, serializes shared checkouts, and finishes parents first", async () => {
  const parents = Array.from({ length: 4 }, (_, i) => ({
    ...row,
    id: `p${String(i)}`,
    worktree: `/p${String(i)}`,
    orchestrator: { identity: "identity", history: [] },
  }));
  const children = Array.from({ length: 7 }, (_, i) => ({
    ...row,
    id: `c${String(i)}`,
    worktree: `/c${String(i % 4)}`,
    parentId: "p0",
  }));
  let active = 0;
  let maximum = 0;
  let finishedParents = 0;
  const paths = new Set<string>();
  await runRestore([...children, ...parents], async (entry) => {
    expect(paths.has(entry.worktree)).toBe(false);
    paths.add(entry.worktree);
    maximum = Math.max(maximum, ++active);
    if (entry.parentId) expect(finishedParents).toBe(4);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (entry.orchestrator) finishedParents++;
    active--;
    paths.delete(entry.worktree);
  });
  expect(maximum).toBe(3);
  expect(paths.size).toBe(0);
  await runRestore([], () => {
    throw new Error("unexpected");
  });
});

test("v2 restore capability requires the persisted human grant and verified installation", () => {
  const parent = {
    ...row,
    agent: "fixture-v2",
    providerOrigin: "config" as const,
    orchestrator: { identity: "identity", history: [] },
  };
  const installation = {
    id: "fixture-v2",
    path: "/fake/fixture-v2",
    version: "fixture 1.2.3",
    hooks: false,
    mcp: true,
    restoreControl: true,
    reason: "Validated manifest",
  };
  expect(restoreAuthority(parent, "identity", installation, true)).toBe(true);
  expect(restoreAuthority(parent, "different", installation, true)).toBe(false);
  expect(restoreAuthority({ ...row, agent: "fixture-v2" }, "identity", installation, true)).toBe(
    false,
  );
  expect(
    restoreAuthority(parent, "identity", { ...installation, restoreControl: false }, true),
  ).toBe(false);
  expect(restoreAuthority(parent, "identity", { ...installation, mcp: false }, true)).toBe(false);
});

test("restart and tile Resume share the config-origin built-in ID refusal", () => {
  const agent = {
    id: "claude",
    path: "/fixture/claude",
    version: "1",
    hooks: false,
    mcp: true,
    restoreControl: true,
    reason: "ok",
  };
  const entry = {
    ...row,
    providerOrigin: "config" as const,
    orchestrator: { identity: "identity", history: [] },
  };
  expect(canRestoreControl(undefined, agent)).toBe(false);
  expect(canRestoreControl(entry, agent)).toBe(false);
  expect(restoreAuthority(entry, "identity", agent, true)).toBe(false);
  expect(canRestoreControl({ ...entry, agent: "custom" }, { ...agent, id: "custom" })).toBe(true);
});

test("does not automatically resume either participant while a shared reviewer retains the checkout", () => {
  const reviewer = {
    ...row,
    id: "reviewer",
    sharedReview: {
      authorId: row.id,
      identity: "checkout",
      head: "a".repeat(40),
      digest: "b".repeat(64),
    },
  };
  const unrelated = { ...row, id: "other", worktree: "/other" };
  expect(restorePlan([row, reviewer, unrelated], true)).toEqual([unrelated]);
});

test("remote sessions cannot occupy the three restore slots ahead of local work", async () => {
  const remotes = ["a", "b", "c"].map<StoredSession>((id) => ({
    ...row,
    id,
    remote: true,
    worktree: "/remote/" + id,
  }));
  const gate = Promise.withResolvers<undefined>();
  const local: string[] = [];
  const restoring = runRestore(
    [...remotes, row, { ...row, id: "shell", kind: "shell", agent: "shell" }],
    async (entry) => {
      if (entry.remote) await gate.promise;
      else local.push(entry.id);
    },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  const started = [...local];
  gate.resolve(undefined);
  await restoring;
  expect(started).toEqual(["agent", "shell"]);
});

test("remote parents finish before remote children even in reversed save order", async () => {
  const order: string[] = [];
  await runRestore(
    [
      { ...row, remote: true, id: "child", parentId: "parent" },
      {
        ...row,
        remote: true,
        id: "parent",
        worktree: "/other",
        orchestrator: { identity: "identity", history: [] },
      },
    ],
    async (entry) => {
      if (entry.orchestrator) await new Promise<void>((resolve) => setImmediate(resolve));
      order.push(entry.id);
    },
  );
  expect(order).toEqual(["parent", "child"]);
});
