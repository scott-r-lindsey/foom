import { RemovalError, removalReasons } from "../../../../src/main/workspace/worktree-outcome";
import { ApplicationError } from "../../../../src/shared/application-errors";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { locationId } from "../../../../src/main/control/metadata";

import { harness, history, repo } from "./orchestration-helpers";

describe("worktree removal", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each(["OPEN", "CLOSED", "MERGED", undefined] as const)(
    "includes only available cached PR metadata in removal review (%s)",
    async (state) => {
      const h = harness();
      const tree = await h.mutate("create_worktree", { branch: "review" });
      if (state)
        h.host.forge.read.mockReturnValue({
          number: 338,
          state,
          headSha: "a".repeat(40),
          requiredChecks: "success",
        });
      await h.call("remove_worktree", { idempotencyKey: "remove", worktreeId: tree.resultId });
      await vi.waitFor(() => {
        expect(h.host.dialog).toHaveBeenCalledOnce();
      });
      expect(h.host.dialog.mock.calls[0]?.[0].removal?.item.pullRequest).toEqual(
        state ? { number: 338, state } : undefined,
      );
      expect(h.host.forge.read).toHaveBeenCalledWith(repo, join(repo, "trees", "review"));
    },
  );

  it("always asks the human, even for a clean worktree, and keeps the branch", async () => {
    const h = harness();
    const tree = await h.mutate("create_worktree", { branch: "done" });
    const pending = await h.call("remove_worktree", {
      idempotencyKey: "remove",
      worktreeId: tree.resultId,
    });
    expect(pending).toMatchObject({ status: "pending_confirmation", action: "remove_worktree" });
    await vi.waitFor(async () => {
      expect(await h.call("operation_status", { idempotencyKey: "remove" })).toMatchObject({
        status: "succeeded",
        resultId: tree.resultId,
      });
    });
    expect(h.host.dialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Remove worktrees?",
        removal: expect.objectContaining({
          item: expect.objectContaining({ branch: "feature", changes: "" }) as unknown,
        }) as unknown,
        accept: "Approve all",
      }),
      expect.any(AbortSignal),
    );

    // The removed worktree no longer belongs to the orchestrator.
    await expect(
      h.mutate("launch", { worktreeId: tree.resultId, agent: "claude" }),
    ).rejects.toThrow("not_found");
  });

  it.each(["succeeded", "failed"] as const)(
    "withdraws an outstanding review when removal execution ends as %s",
    async (status) => {
      const h = harness();
      const tree = await h.mutate("create_worktree", { branch: "settled" });
      let signal: AbortSignal | undefined;
      let complete: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        complete = resolve;
      });
      let late: (() => Promise<boolean>) | undefined;
      h.host.dialog.mockImplementationOnce((_content, abort) => {
        signal = abort;
        return new Promise<boolean>((resolve) => {
          abort.addEventListener(
            "abort",
            () => {
              resolve(false);
            },
            { once: true },
          );
        });
      });
      h.host.remove.mockImplementationOnce(async (_repository, _worktree, _identity, confirm) => {
        // Reproduce a host settling independently of its outstanding presentation.
        void confirm("settled", "").catch(() => false);
        late = () => confirm("settled", "");
        await gate;
        if (status === "failed") throw new Error("removal failed");
        return true;
      });
      await h.call("remove_worktree", { idempotencyKey: "settled", worktreeId: tree.resultId });
      await vi.waitFor(() => {
        expect(signal).toBeDefined();
      });
      expect(signal?.aborted).toBe(false);
      complete();
      await vi.waitFor(async () => {
        expect(await h.call("operation_status", { idempotencyKey: "settled" })).toMatchObject({
          status,
        });
        expect(signal?.aborted).toBe(true);
      });
      expect(await late?.()).toBe(false);
      expect(h.host.dialog).toHaveBeenCalledOnce();
    },
  );

  it("records a declined removal and shows changed files in the dialog", async () => {
    const h = harness();
    const tree = await h.mutate("create_worktree", { branch: "dirty" });
    h.host.dialog.mockResolvedValueOnce(false);
    h.host.remove.mockImplementationOnce((_repository, _worktree, _identity, confirm) =>
      confirm("dirty", " M file\0"),
    );
    await h.call("remove_worktree", { idempotencyKey: "r", worktreeId: tree.resultId });
    await vi.waitFor(async () => {
      expect(await h.call("operation_status", { idempotencyKey: "r" })).toMatchObject({
        status: "declined",
        reason: "dirty",
      });
    });
    expect(h.host.dialog.mock.calls[0]?.[0]).toMatchObject({
      removal: { item: { changes: " M file\0" } },
    });
  });

  it("cancels a pending confirmation when the parent exits, even if the dialog later accepts", async () => {
    const h = harness();
    const tree = await h.mutate("create_worktree", { branch: "stale" });
    let answer: (value: boolean) => void = () => undefined;
    let signal: AbortSignal | undefined;
    h.host.dialog.mockImplementationOnce((_content, abort) => {
      signal = abort;
      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    });
    let removed = false;
    h.host.remove.mockImplementationOnce(async (_repository, _worktree, _identity, confirm) => {
      removed = await confirm("stale", "");
      return removed;
    });
    await h.call("remove_worktree", { idempotencyKey: "r", worktreeId: tree.resultId });
    await vi.waitFor(() => {
      expect(signal).toBeDefined();
    });
    h.exit("parent");
    expect(signal?.aborted).toBe(true);
    h.grant.dispose();
    answer(true);
    await settle();
    await settle();
    expect(removed).toBe(false);
    const entries = history(h.orchestration.view("parent"));
    expect(entries.at(-1)?.status).toBe("cancelled");
  });

  it("marks a failure after acceptance and refuses foreign or occupied worktrees", async () => {
    const h = harness();
    const tree = await h.mutate("create_worktree", { branch: "racy" });
    h.host.remove.mockImplementationOnce(async (_repository, _worktree, _identity, confirm) => {
      await confirm("racy", "");
      throw new Error("Worktree changes have changed");
    });
    await h.call("remove_worktree", { idempotencyKey: "r", worktreeId: tree.resultId });
    await vi.waitFor(async () => {
      expect(await h.call("operation_status", { idempotencyKey: "r" })).toMatchObject({
        status: "failed",
      });
    });
    await expect(h.mutate("remove_worktree", { worktreeId: locationId(repo) })).rejects.toThrow(
      "not_found",
    );
    expect(h.persist.mock.calls.at(-1)?.[0].operation.reason).toBe("not_owned");
    const { worktreeId } = await h.child("busy");
    await expect(h.mutate("remove_worktree", { worktreeId })).rejects.toThrow("conflict");
    expect(h.persist.mock.calls.at(-1)?.[0].operation.reason).toBe("busy");
    expect(h.host.dialog).toHaveBeenCalledTimes(1);
  });

  it("does not disclose whether a taken-over terminal is using an owned checkout", async () => {
    const h = harness();
    const { id, worktreeId } = await h.child("busy");
    await expect(h.mutate("remove_worktree", { worktreeId })).rejects.toMatchObject({
      code: "conflict",
      reason: "worktree-in-use",
    });
    h.orchestration.takeOver(id);
    await expect(h.mutate("remove_worktree", { worktreeId })).rejects.toMatchObject({
      code: "conflict",
      reason: undefined,
    });
    expect(h.host.remove).not.toHaveBeenCalled();
  });

  it("records an indeterminate outcome when the parent exits after the human accepted", async () => {
    const h = harness();
    const tree = await h.mutate("create_worktree", { branch: "late" });
    h.host.remove.mockImplementationOnce(async (_repository, _worktree, _identity, confirm) => {
      await confirm("late", "");
      h.exit("parent");
      h.grant.dispose();
      throw new Error("interrupted");
    });
    await h.call("remove_worktree", { idempotencyKey: "r", worktreeId: tree.resultId });
    await vi.waitFor(() => {
      const entries = history(h.orchestration.view("parent"));
      expect(entries.at(-1)?.status).toBe("indeterminate");
    });
  });
});

it.each([
  [new RemovalError("detached_head"), "detached_head"],
  [new RemovalError("identity_changed"), "identity_changed"],
  [new ApplicationError("worktree-locked"), "locked"],
  [new ApplicationError("worktree-missing"), "not_found"],
  [new ApplicationError("remote-host-unavailable"), "git_failed"],
  [new ApplicationError("session-has-children", 3), "git_failed"],
  [new ApplicationError("session-busy"), "git_failed"],
  [new ApplicationError("session-running"), "git_failed"],
  [new ApplicationError("session-remote-unreachable"), "git_failed"],
  [new ApplicationError("preview-image-invalid"), "git_failed"],
  [new Error("secret git stderr"), "git_failed"],
] as const)("returns fixed removal diagnostics (%s)", async (error, reason) => {
  const h = harness();
  const tree = await h.mutate("create_worktree", { branch: "reason" });
  h.host.remove.mockRejectedValueOnce(error);
  await h.call("remove_worktree", { idempotencyKey: "remove", worktreeId: tree.resultId });
  await vi.waitFor(async () => {
    const result = await h.call("operation_status", { idempotencyKey: "remove" });
    expect(result).toMatchObject({ status: "failed", reason, detail: removalReasons[reason] });
    expect(JSON.stringify(result)).not.toContain("secret git stderr");
    expect(
      await h.call("remove_worktree", { idempotencyKey: "remove", worktreeId: tree.resultId }),
    ).toEqual(result);
  });
});

it("records a specific reason when a clean confirmation is declined", async () => {
  const h = harness();
  const tree = await h.mutate("create_worktree", { branch: "clean-decline" });
  h.host.dialog.mockResolvedValueOnce(false);
  await h.call("remove_worktree", { idempotencyKey: "clean-decline", worktreeId: tree.resultId });
  await vi.waitFor(async () => {
    expect(await h.call("operation_status", { idempotencyKey: "clean-decline" })).toMatchObject({
      status: "declined",
      reason: "user_declined",
      detail: removalReasons.user_declined,
    });
  });
});
