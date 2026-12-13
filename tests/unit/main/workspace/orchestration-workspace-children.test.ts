import { expect, it, vi } from "vitest";
import { NoCommitsError } from "../../../../src/main/worktree-outcome";
import { Operations } from "../../../../src/main/control/operations";
import type { Operation } from "../../../../src/main/control/types";
import type { WorkspaceConfirmation } from "../../../../src/shared/confirmation";
import {
  resources,
  repo,
  child,
  deps,
  launch,
  stop,
  tail,
  confirm,
  orchestrate,
  principal,
  createWorkspace,
} from "./orchestration-workspace-fixture";

it("keeps the checked-out branch refusal indeterminate with its empty-repository diagnostic", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  vi.mocked(deps.worktrees.createWorktree).mockRejectedValueOnce(new NoCommitsError());
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  await expect(
    workspace.orchestration.call(
      principal(),
      "create_worktree",
      { idempotencyKey: "empty", branch: child.branch },
      operations,
    ),
  ).resolves.toMatchObject({ status: "indeterminate", reason: "no-commits" });
  await expect(
    workspace.orchestration.call(
      principal(),
      "launch",
      { idempotencyKey: "missing", worktreeId: "not-owned", agent: "claude" },
      operations,
    ),
  ).rejects.toMatchObject({ code: "not_found", reason: undefined });
});

it.each([
  ["claude", ["--dangerously-skip-permissions"]],
  ["codex", ["-c", 'sandbox_mode="danger-full-access"']],
] as const)(
  "refuses %s children whose defaults bypass permissions before spawning",
  async (agent, args) => {
    const workspace = createWorkspace(deps);
    workspace.configure({
      hooks: false,
      agents: { claude: true, codex: true, agy: true },
      agentArguments: { claude: [], codex: [], agy: [], [agent]: args },
    });
    await orchestrate(workspace);
    const operations = new Operations(
      () => Promise.resolve(),
      () => undefined,
    );
    const actor = principal();
    const tree = (await workspace.orchestration.call(
      actor,
      "create_worktree",
      { idempotencyKey: "a", branch: "feature" },
      operations,
    )) as Operation;
    launch.mockClear();
    await expect(
      workspace.orchestration.call(
        actor,
        "launch",
        { idempotencyKey: "b", worktreeId: tree.resultId, agent, prompt: "Write tests" },
        operations,
      ),
    ).rejects.toMatchObject({ code: "bypass_default", agent });
    expect(launch).not.toHaveBeenCalled();
    // The refused worktree stays unused, so it launches once the defaults are fixed.
    workspace.configure({
      hooks: false,
      agents: { claude: true, codex: true, agy: true },
      agentArguments: { claude: [], codex: [], agy: [] },
    });
    launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
    await expect(
      workspace.orchestration.call(
        actor,
        "launch",
        { idempotencyKey: "c", worktreeId: tree.resultId, agent },
        operations,
      ),
    ).resolves.toMatchObject({ status: "succeeded", resultId: "child" });
  },
);

it("rejects non-boolean child and reviewer placement even in Always show", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const actor = principal();
  for (const invalid of [null, 0, 1, "true", "false", {}, []]) {
    for (const params of [{ show: invalid }, { review: { show: invalid } }]) {
      await expect(
        workspace.orchestration.call(
          actor,
          "launch",
          { worktreeId: "tree", agent: "claude", idempotencyKey: "b", ...params },
          operations,
        ),
      ).rejects.toThrow("invalid_request");
    }
  }
});

it.each([
  ["always", undefined, true],
  ["always", true, true],
  ["always", false, true],
  ["never", undefined, false],
  ["never", true, false],
  ["never", false, false],
  ["orchestrator", undefined, true],
  ["orchestrator", true, true],
  ["orchestrator", false, false],
] as const)(
  "launches children without confirmation (mode %s, show %s, placed %s)",
  async (mode, show, placed) => {
    const workspace = createWorkspace(deps);
    workspace.configure({
      hooks: false,
      agents: { claude: true, codex: true, agy: true },
      agentArguments: { claude: ["--model", "opus"], codex: [], agy: [] },
      showNewChildren: mode,
    });
    await orchestrate(workspace);
    expect(launch.mock.calls[0]?.[0].defaultArguments).toEqual(["--model", "opus"]);
    const operations = new Operations(
      () => Promise.resolve(),
      () => undefined,
    );
    const actor = principal();
    const tree = (await workspace.orchestration.call(
      actor,
      "create_worktree",
      { idempotencyKey: "a", branch: "feature" },
      operations,
    )) as Operation;
    expect(deps.worktrees.createWorktree).toHaveBeenCalledWith(repo.path, "feature", {
      location: "root",
      newBranch: true,
    });
    launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
    confirm.mockClear();
    const request = {
      idempotencyKey: "b",
      worktreeId: tree.resultId,
      agent: "claude",
      prompt: "Write tests",
      ...(show === undefined ? {} : { show }),
      ...(placed ? { model: "child-model", effort: "low" } : {}),
    };
    const started = await workspace.orchestration.call(actor, "launch", request, operations);
    expect(started).toMatchObject({
      status: "succeeded",
      resultId: "child",
      boardPlacement: placed ? "board" : "sidebar",
    });
    expect(operations.lookup(actor, { idempotencyKey: "b" })).toEqual(started);
    expect(await workspace.orchestration.call(actor, "launch", request, operations)).toEqual(
      started,
    );
    await expect(
      workspace.orchestration.call(actor, "launch", { ...request, show: !show }, operations),
    ).rejects.toThrow("conflict");
    if (placed) expect(deps.placeChild).toHaveBeenCalledWith("child", "parent");
    else expect(deps.placeChild).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(launch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        worktree: child.path,
        defaultArguments: ["--model", "opus"],
        sharedCheckout: false,
        mainCheckout: false,
        control: { parentId: "parent" },
        prompt: "Write tests",
      }),
    );
    if (placed)
      expect(launch.mock.calls.at(-1)?.[0].selection).toEqual({
        model: "child-model",
        effort: "low",
      });
    const row = workspace.snapshot().terminals.find((entry) => entry.id === "child");
    expect(row?.hiddenByOrchestrator).toBe(
      mode === "orchestrator" && show === false ? true : undefined,
    );
    if (placed) expect(row?.selection).toEqual({ model: "child-model", effort: "low" });
    expect(row).toMatchObject({
      launchFlags: ["--model", "opus"],
      bypass: false,
      orchestration: { role: "child", parentId: "parent", takenOver: false },
    });
    await workspace.orchestration.call(actor, "tail", { id: "child" }, operations);
    expect(tail).toHaveBeenCalledWith("child", 80);
    await workspace.orchestration.call(
      actor,
      "stop",
      { idempotencyKey: "c", id: "child" },
      operations,
    );
    expect(stop).toHaveBeenCalledWith("child");
    await workspace.sidebarCommand({ kind: "take-over", id: "child" }, confirm);
    expect(
      workspace.snapshot().terminals.find((entry) => entry.id === "child")?.orchestration,
    ).toMatchObject({
      takenOver: true,
    });
    await expect(
      workspace.sidebarCommand({ kind: "take-over", id: "parent" }, confirm),
    ).rejects.toThrow("no orchestrator");
    await workspace.exited("child", 0);
    // A taken-over child cannot be closed by its former parent, even after exit.
    await expect(
      workspace.orchestration.call(
        actor,
        "close",
        { id: "child", idempotencyKey: "refused-close" },
        operations,
      ),
    ).rejects.toThrow("forbidden");
    workspace.removed("child");
    expect(workspace.snapshot().terminals.some((entry) => entry.id === "child")).toBe(false);
  },
);

it("blocks parent input without exposing a human's pending shared checkout launch", async () => {
  const childInput = vi.fn(async () => {});
  const workspace = createWorkspace({
    ...deps,
    terminals: { ...deps.terminals, childInput },
  });
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const actor = principal();
  const tree = (await workspace.orchestration.call(
    actor,
    "create_worktree",
    { idempotencyKey: "create", branch: "feature" },
    operations,
  )) as Operation;
  launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
  await expect(
    workspace.orchestration.call(
      actor,
      "launch",
      { idempotencyKey: "launch", worktreeId: tree.resultId, agent: "claude" },
      operations,
    ),
  ).resolves.toMatchObject({ status: "succeeded", resultId: "child" });

  const confirmation = Promise.withResolvers<WorkspaceConfirmation>();
  const answer = Promise.withResolvers<boolean>();
  const humanLaunch = workspace.sidebarCommand(
    { kind: "launch", repository: repo.path, worktree: child.path, run: "claude" },
    (request) => {
      confirmation.resolve(request);
      return answer.promise;
    },
  );
  const prompt = () =>
    workspace.orchestration.call(
      actor,
      "prompt",
      { idempotencyKey: "prompt", id: "child", text: "Continue" },
      operations,
    );
  try {
    expect(await Promise.race([confirmation.promise, humanLaunch])).toEqual({
      kind: "shared-agent",
    });
    await expect(prompt()).rejects.toMatchObject({ code: "conflict", reason: undefined });
    await expect(
      workspace.orchestration.call(
        actor,
        "send_keys",
        { idempotencyKey: "keys", id: "child", keys: ["enter"] },
        operations,
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: undefined });
    expect(childInput).not.toHaveBeenCalled();
  } finally {
    answer.resolve(false);
    await humanLaunch;
  }
  await expect(prompt()).resolves.toMatchObject({ status: "succeeded" });
  expect(childInput).toHaveBeenCalledOnce();
});

it("refuses to launch a child into the main checkout or an unavailable worktree", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const actor = principal();
  vi.mocked(deps.worktrees.createWorktree).mockResolvedValueOnce({
    path: repo.path,
    outcome: "open",
  });
  const tree = (await workspace.orchestration.call(
    actor,
    "create_worktree",
    { idempotencyKey: "a", branch: "feature" },
    operations,
  )) as Operation;
  await expect(
    workspace.orchestration.call(
      actor,
      "launch",
      { idempotencyKey: "b", worktreeId: tree.resultId, agent: "claude" },
      operations,
    ),
  ).rejects.toThrow("conflict");
  expect(launch).toHaveBeenCalledTimes(1);
});

it("binds child worktrees to the identity captured at creation", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const actor = principal();
  const tree = (await workspace.orchestration.call(
    actor,
    "create_worktree",
    { idempotencyKey: "a", branch: "feature" },
    operations,
  )) as Operation;
  // The human replaced the checkout at the same path.
  vi.mocked(deps.worktrees.launchIdentity).mockResolvedValue("replacement");
  expect(
    await workspace.orchestration.call(
      actor,
      "launch",
      { idempotencyKey: "b", worktreeId: tree.resultId, agent: "claude" },
      operations,
    ),
  ).toMatchObject({ status: "failed", reason: "conflict", legacyLaunchReason: "launch_failed" });
  expect(operations.lookup(actor, { idempotencyKey: "b" })).toMatchObject({
    status: "failed",
    reason: "conflict",
  });
  expect(launch).toHaveBeenCalledTimes(1);
  await workspace.orchestration.call(
    actor,
    "remove_worktree",
    { idempotencyKey: "r", worktreeId: tree.resultId },
    operations,
  );
  await vi.waitFor(() => {
    expect(operations.lookup(actor, { idempotencyKey: "r" })).toMatchObject({
      status: "failed",
    });
  });
  expect(deps.dialog).not.toHaveBeenCalled();
  expect(deps.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it("reports a creation error as indeterminate when git may have added the checkout", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const actor = principal();
  vi.mocked(deps.worktrees.createWorktree).mockRejectedValueOnce(new Error("save failed"));
  expect(
    await workspace.orchestration.call(
      actor,
      "create_worktree",
      { idempotencyKey: "a", branch: "feature" },
      operations,
    ),
  ).toMatchObject({ status: "indeterminate" });
  vi.mocked(deps.worktrees.createWorktree).mockRejectedValueOnce(new Error("invalid"));
  expect(
    await workspace.orchestration.call(
      actor,
      "create_worktree",
      { idempotencyKey: "b", branch: "other" },
      operations,
    ),
  ).toMatchObject({ status: "failed" });
  vi.mocked(deps.worktrees.createWorktree).mockRejectedValueOnce(new Error("invalid"));
  vi.mocked(deps.worktrees.listWorktrees).mockRejectedValueOnce(new Error("git failed"));
  expect(
    await workspace.orchestration.call(
      actor,
      "create_worktree",
      { idempotencyKey: "c", branch: "third" },
      operations,
    ),
  ).toMatchObject({ status: "indeterminate" });
});

it("a human relaunch of a child's session ends the orchestrator's ownership", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const actor = principal();
  const tree = (await workspace.orchestration.call(
    actor,
    "create_worktree",
    { idempotencyKey: "a", branch: "feature" },
    operations,
  )) as Operation;
  launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
  await workspace.orchestration.call(
    actor,
    "launch",
    { idempotencyKey: "b", worktreeId: tree.resultId, agent: "claude" },
    operations,
  );
  await workspace.exited("child", 0);
  launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
  await workspace.sidebarCommand({ kind: "new-conversation", id: "child" }, confirm);
  expect(
    workspace.snapshot().terminals.find((entry) => entry.id === "child")?.orchestration,
  ).toBeUndefined();
});

it("closes an exited child through the normal session removal path", async () => {
  const kill = vi.spyOn(deps.terminals, "kill");
  const forget = vi.spyOn(deps.verdicts, "forget");
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const actor = principal();
  const operations = new Operations(
    () => Promise.resolve(),
    () => undefined,
  );
  const tree = (await workspace.orchestration.call(
    actor,
    "create_worktree",
    { branch: "feature", idempotencyKey: "tree" },
    operations,
  )) as Operation;
  launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
  await workspace.orchestration.call(
    actor,
    "launch",
    { worktreeId: tree.resultId, agent: "claude", idempotencyKey: "launch" },
    operations,
  );
  await workspace.exited("child", 0);
  const result = await workspace.orchestration.call(
    actor,
    "close",
    { id: "child", idempotencyKey: "close" },
    operations,
  );
  expect(result).toMatchObject({ status: "succeeded" });
  expect(kill).toHaveBeenCalledWith("child");
  expect(forget).toHaveBeenCalledWith("child");
  expect(workspace.snapshot().terminals.some((row) => row.id === "child")).toBe(false);
  expect(deps.worktrees.removeWorktree).not.toHaveBeenCalled();
});

it.each([{ load: [64, 0, 0] }, { memoryAvailable: 1 }, { cores: 1 }])(
  "refuses child pressure with facts, keeps the checkout retryable, and never blocks humans: %j",
  async (pressure) => {
    const workspace = createWorkspace(deps);
    await orchestrate(workspace);
    const operations = new Operations(
      async () => {},
      () => {},
    );
    const actor = principal();
    const tree = (await workspace.orchestration.call(
      actor,
      "create_worktree",
      { idempotencyKey: "tree", branch: "feature" },
      operations,
    )) as Operation;
    const healthy = await resources.read();
    resources.read.mockResolvedValue({ ...healthy, ...pressure });
    launch.mockClear();
    const result = await workspace.orchestration.call(
      actor,
      "launch",
      { idempotencyKey: "busy", worktreeId: tree.resultId, agent: "claude" },
      operations,
    );
    expect(result).toMatchObject({
      status: "failed",
      reason: "host_busy",
      pressure: { measured: true, sessions: 1 },
    });
    expect(launch).not.toHaveBeenCalled();
    expect(
      await workspace.orchestration.call(
        actor,
        "launch",
        { idempotencyKey: "busy", worktreeId: tree.resultId, agent: "claude" },
        operations,
      ),
    ).toEqual(result);
    launch.mockResolvedValueOnce({ id: "human", attention: "evaluator" });
    resources.read.mockResolvedValue({
      ...healthy,
      load: [1000, 0, 0],
      memoryAvailable: 0,
    });
    await expect(
      workspace.launch(
        { agent: "claude", repository: repo.path, worktree: child.path, cols: 80, rows: 24 },
        confirm,
      ),
    ).resolves.toMatchObject({ id: "human" });
    // Human did not read the pressure signal.
    resources.read.mockReset().mockResolvedValue(healthy);
  },
);

it("unreadable local measurements launch explicitly unmeasured and retain facts on lookup", async () => {
  const workspace = createWorkspace(deps);
  await orchestrate(workspace);
  const operations = new Operations(
    async () => {},
    () => {},
  );
  const actor = principal();
  const tree = (await workspace.orchestration.call(
    actor,
    "create_worktree",
    { idempotencyKey: "tree", branch: "feature" },
    operations,
  )) as Operation;
  resources.read.mockRejectedValue(new Error("unreadable"));
  launch.mockResolvedValueOnce({ id: "child", attention: "evaluator" });
  const result = (await workspace.orchestration.call(
    actor,
    "launch",
    { idempotencyKey: "unmeasured", worktreeId: tree.resultId, agent: "claude" },
    operations,
  )) as Operation;
  expect(result).toMatchObject({ status: "succeeded", pressure: { measured: false } });
  expect(operations.lookup(actor, { operationId: result.operationId })).toMatchObject({
    pressure: { measured: false },
  });
  resources.read.mockReset().mockResolvedValue({
    cores: 64,
    load: [0, 0, 0],
    memoryTotal: 256 * 1024 ** 3,
    memoryAvailable: 128 * 1024 ** 3,
  });
});
