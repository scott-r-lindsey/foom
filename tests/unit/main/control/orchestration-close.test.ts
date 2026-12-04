import { ApplicationError } from "../../../../src/shared/application-errors";
import { controlErrorBody } from "../../../../src/shared/control-errors";
import { ControlError } from "../../../../src/shared/control-validation";
import { describe, expect, it, vi } from "vitest";

import { harness, history, other } from "./orchestration-helpers";

describe("close exited children", () => {
  it("places a new child once, but never places restored children", async () => {
    const h = harness();
    const { id } = await h.child("placed");
    expect(h.host.place).toHaveBeenCalledExactlyOnceWith(id, "parent");
    const row = h.rows.get(id);
    if (!row) throw new Error("Missing child");
    await h.orchestration.restoreChild("parent", row);
    expect(h.host.place).toHaveBeenCalledTimes(1);
  });

  it.each(["running", "stopping", "taken-over", "foreign", "unknown"])(
    "refuses a %s child with a fixed reason and records the refusal",
    async (state) => {
      const h = harness();
      const { id } = await h.child("feature");
      if (state === "stopping") await h.mutate("stop", { id });
      if (state === "taken-over") {
        h.exit(id);
        h.orchestration.takeOver(id);
      }
      const caller = state === "foreign" ? h.launchParent("other-parent", other) : h;
      const target = state === "unknown" ? "missing" : id;
      const reason =
        state === "taken-over"
          ? "forbidden"
          : state === "foreign" || state === "unknown"
            ? "not_found"
            : "conflict";
      const error = await caller
        .mutate("close", { id: target })
        .catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ControlError);
      if (!(error instanceof ControlError)) throw Error("Expected control error");
      expect(controlErrorBody(error)).toEqual(
        reason === "conflict"
          ? { error: reason, reason: "session-running", hint: "stop-first" }
          : { error: reason },
      );
      expect(h.host.close).not.toHaveBeenCalled();
      expect(history(h.orchestration.view(caller.actor.terminalId)).at(-1)).toMatchObject({
        action: "close",
        status: "failed",
      });
      expect(h.persist.mock.calls.at(-1)?.[0].operation.reason).toBe("refused");
    },
  );

  it("returns a failed operation while the first close is in flight", async () => {
    const h = harness();
    const { id } = await h.child("feature");
    h.exit(id);
    let complete: (closed: boolean) => void = () => {};
    h.host.close.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const first = h.mutate("close", { id });
    try {
      await vi.waitFor(() => {
        expect(h.host.close).toHaveBeenCalledOnce();
      });
      await expect(h.mutate("close", { id })).resolves.toMatchObject({
        action: "close",
        status: "failed",
        reason: "error",
      });
      const foreign = h.launchParent("other-parent", other);
      await expect(foreign.mutate("close", { id })).rejects.toMatchObject({
        code: "not_found",
        reason: undefined,
      });
    } finally {
      complete(true);
      await first;
    }
    expect(h.host.close).toHaveBeenCalledOnce();
  });

  it("returns a failed close operation while worktree removal awaits confirmation", async () => {
    const h = harness();
    const { id, worktreeId } = await h.child("feature");
    h.exit(id);
    let complete: (removed: boolean) => void = () => {};
    h.host.remove.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    try {
      const pending = await h.mutate("remove_worktree", { worktreeId });
      expect(pending).toMatchObject({ status: "pending_confirmation" });
      await expect(h.mutate("close", { id })).resolves.toMatchObject({
        action: "close",
        status: "failed",
        reason: "error",
      });
    } finally {
      complete(false);
    }
    expect(h.host.close).not.toHaveBeenCalled();
  });

  it("closes an exited child once with an operation, keeping the owned worktree", async () => {
    const h = harness();
    const { id } = await h.child("feature");
    h.exit(id);
    h.host.close.mockImplementation((target) => {
      h.rows.delete(target);
      h.orchestration.removed(target);
      return Promise.resolve(true);
    });
    const params = { id, idempotencyKey: "close-once" };
    const first = await h.call("close", params);
    expect(first).toMatchObject({ action: "close", status: "succeeded", resultId: id });
    expect(await h.call("close", params)).toEqual(first);
    expect(h.host.close).toHaveBeenCalledExactlyOnceWith(
      id,
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(h.orchestration.ownedWorktrees("parent")).toHaveLength(1);
    expect(h.host.remove).not.toHaveBeenCalled();
    expect(history(h.orchestration.view("parent")).at(-1)?.action).toBe("close");
  });

  it("keeps the failed operation when the host refuses to close the owned child", async () => {
    const h = harness();
    const { id } = await h.child("feature");
    h.exit(id);
    h.host.close.mockRejectedValueOnce(new ApplicationError("session-busy"));
    await expect(h.mutate("close", { id })).resolves.toMatchObject({
      status: "failed",
      reason: "error",
    });
  });

  it("checks for takeover again after the host availability read", async () => {
    const wait = Promise.withResolvers<boolean>();
    const unavailable = vi.fn(() => wait.promise);
    const h = harness({ unavailable });
    const { id } = await h.child("taken-over");
    h.exit(id);
    const close = h.mutate("close", { id });
    const refused = expect(close).rejects.toMatchObject({ code: "forbidden", reason: undefined });
    try {
      await vi.waitFor(() => {
        expect(unavailable).toHaveBeenCalledWith(id);
      });
      h.orchestration.takeOver(id);
    } finally {
      wait.resolve(false);
      await refused;
    }
    expect(h.host.close).not.toHaveBeenCalled();
  });

  it("records a close failure without removing child ownership", async () => {
    const h = harness();
    const { id } = await h.child("feature");
    h.exit(id);
    h.host.close.mockRejectedValueOnce(new Error("host failure"));
    expect(await h.mutate("close", { id })).toMatchObject({ status: "failed" });
    expect(h.orchestration.view(id)).toMatchObject({ role: "child" });
  });
});

it.each([true, false])(
  "unavailable owned child close reports host_unavailable even when exited=%s",
  async (exited) => {
    const unavailable = vi.fn(() => Promise.resolve(true));
    const h = harness({ unavailable });
    const { id } = await h.child("offline");
    if (exited) h.exit(id);
    await expect(h.mutate("close", { id })).rejects.toThrow("host_unavailable");
    expect(h.host.close).not.toHaveBeenCalled();
    const foreign = h.launchParent("other-parent", other);
    unavailable.mockClear();
    await expect(foreign.mutate("close", { id })).rejects.toThrow("not_found");
    expect(unavailable).not.toHaveBeenCalled();
  },
);
