import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, stat, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { LocalLedger } from "../../../../src/main/control/local-ledger";
import { ControlStore } from "../../../../src/main/control/store";
import { object } from "../../../../src/shared/control-validation";
import { harness, repo } from "./orchestration-helpers";

describe.skipIf(process.platform === "win32")("local effect recovery", () => {
  let root: string;
  let ledger: LocalLedger;
  const launch = { epoch: randomUUID(), generation: randomUUID(), id: "parent" };
  const input = { branch: "private-branch", idempotencyKey: "secret-key" };
  const path = () => join(root, "local-operations.json");
  const bytes = () => readFile(path(), "utf8");
  const vault = new Map<string, string>();
  const cipher = {
    supported: () => true,
    available: () => true,
    encrypt(value: string) {
      const token = randomUUID();
      vault.set(token, value);
      return Buffer.from(token);
    },
    decrypt: (data: Buffer) => vault.get(data.toString()) ?? "",
  };
  const open = () => LocalLedger.open(root, launch.epoch, [launch], "resume", cipher);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ledger-"));
    ledger = await LocalLedger.open(root, launch.epoch, [launch], "new-host", cipher);
  });
  afterEach(async () => {
    await ledger.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  async function main(h = harness(), inventory = [launch]) {
    const token = h.grant.env["FOOM_CONTROL_TOKEN"] ?? "";
    const policy = h.service.localEffects(ledger, [{ launch, token }]);
    await policy.reconcile(ledger.epoch, inventory);
    const call = (method: string, params: unknown, signal = new AbortController().signal) =>
      policy.invoke(
        {
          launch,
          adapter: "control",
          input: { version: 1, instanceId: launch.epoch, method, params },
        },
        signal,
      );
    const tool = (name: string, args: unknown) =>
      policy.invoke(
        {
          launch,
          adapter: "mcp",
          input: {
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name, arguments: args },
          },
        },
        new AbortController().signal,
      );
    return { ...h, policy, call, tool, token };
  }
  test.each(["launch", "review"])(
    "%s replay survives changed defaults and absent reviewers",
    async (method) => {
      const first = await main(
        harness({ reviewSnapshot: () => Promise.resolve({ head: "head", digest: "initial" }) }),
      );
      first.host.forge.read.mockReturnValue({
        number: 17,
        headSha: "head",
        state: "OPEN",
        requiredChecks: "success",
      });
      const tree = await first.mutate("create_worktree", { branch: "owned" });
      const params =
        method === "launch"
          ? {
              idempotencyKey: "retry",
              worktreeId: tree.resultId,
              review: { agent: "claude", rounds: 1 },
            }
          : { idempotencyKey: "retry", pullRequest: 17 };
      const receipt = await first.call(method, params);
      expect(receipt).toMatchObject({ status: 200, body: { result: { status: "succeeded" } } });
      expect(first.host.launch).toHaveBeenCalledOnce();
      await ledger.close();
      ledger = await open();
      const next = await main();
      next.host.defaultAgent.mockReturnValue("codex");
      const reviewAvailable = vi.fn(() => Promise.resolve(false));
      Object.assign(next.host, { reviewAvailable });
      expect(
        await next.call(
          method,
          method === "launch" ? { ...params, review: { rounds: 1, agent: "claude" } } : params,
        ),
      ).toEqual(receipt);
      expect(await next.call(method, { ...params, agent: "codex" })).toMatchObject({
        body: { error: "conflict" },
      });
      expect(next.host.defaultAgent).not.toHaveBeenCalled();
      expect(reviewAvailable).not.toHaveBeenCalled();
      expect(next.host.launch).not.toHaveBeenCalled();
      expect(next.host.adoptWorktree).not.toHaveBeenCalled();
    },
  );
  test("disconnect and partial binding failure release the same launch without losing receipts", async () => {
    const first = await main();
    const receipt = await first.call("create_worktree", input);
    first.policy.disconnect();
    const partial = first.service.localEffects(ledger, [
      { launch, token: first.token },
      { launch, token: first.token },
    ]);
    await expect(partial.reconcile(launch.epoch, [launch])).rejects.toThrow("unauthorized");
    const again = await main(first);
    expect(await again.call("create_worktree", input)).toEqual(receipt);
    expect(first.host.createWorktree).toHaveBeenCalledOnce();
    expect((await first.call("create_worktree", input)).status).toBe(503);
  });
  test.each(["disconnect", "role"])(
    "a %s during reconciliation cannot install a stale binding",
    async (reason) => {
      const h = harness();
      const token = h.grant.env["FOOM_CONTROL_TOKEN"] ?? "";
      const policy = h.service.localEffects(ledger, [{ launch, token }]);
      const pending = policy.reconcile(launch.epoch, [launch]);
      if (reason === "disconnect") policy.disconnect();
      else {
        h.service.setRole(launch.id, "agent");
        h.service.setRole(launch.id, "orchestrator");
      }
      await expect(pending).rejects.toThrow();
      await expect(policy.reconcile(launch.epoch, [launch])).rejects.toThrow("unauthorized");
      const next = await main(h);
      expect((await next.call("create_worktree", input)).status).toBe(200);
    },
  );
  test("only a valid reconnect inventory retires launches missed while disconnected", async () => {
    const first = await main();
    await first.call("create_worktree", input);
    first.policy.disconnect();
    const reconnect = () => first.service.localEffects(ledger, [{ launch, token: first.token }]);
    await expect(reconnect().reconcile(randomUUID(), [])).rejects.toThrow();
    await expect(
      reconnect().reconcile(launch.epoch, [{ ...launch, id: "wrong" }]),
    ).rejects.toThrow();
    expect(await bytes()).toContain("succeeded");
    await expect(reconnect().reconcile(launch.epoch, [])).rejects.toThrow("unauthorized");
    expect(await bytes()).not.toContain("succeeded");
    expect((await first.call("create_worktree", input)).status).toBe(503);
    expect(() => ledger.bind(launch, first.actor, first.operations)).toThrow("unauthorized");
  });
  test("requires a protected, readable epoch key and never writes the key in clear", async () => {
    await ledger.close();
    const text = await bytes();
    const sealed = object(JSON.parse(text))["sealed"];
    if (typeof sealed !== "string") throw new Error("Missing sealed key");
    const plaintext = cipher.decrypt(Buffer.from(sealed, "base64"));
    expect(text).not.toContain(plaintext.slice(-64));
    for (const broken of [
      { supported: () => false },
      { available: () => false },
      { decrypt: () => "" },
      { decrypt: () => "x" + plaintext.slice(1) },
    ]) {
      await expect(
        LocalLedger.open(root, launch.epoch, [launch], "resume", { ...cipher, ...broken }),
      ).rejects.toThrow("unavailable");
    }
    await expect(
      LocalLedger.open(root, randomUUID(), [], "new-host", {
        ...cipher,
        encrypt: (v) => Buffer.from(v),
        decrypt: (b) => b.toString(),
      }),
    ).rejects.toThrow("unavailable");
    expect(await bytes()).toEqual(text);
  });
  test("identical sensitive inputs have unrelated digests in different epochs", async () => {
    const h = harness();
    const write = async (epoch: string) => {
      const { operations } = ledger.bind({ ...launch, epoch }, h.actor, h.operations);
      await operations.begin(h.actor, "send_keys", "guess", "1234", "child");
      const record = h.persist.mock.calls.at(-1)?.[0];
      if (!record) throw new Error("Missing intent");
      const text = await bytes();
      expect(text).toContain(record.fingerprint);
      expect(text).not.toContain(createHash("sha256").update("guess").digest("hex"));
      expect(text).not.toContain(
        createHash("sha256")
          .update(JSON.stringify(["send_keys", "child", false, "1234"]))
          .digest("hex"),
      );
      return record;
    };
    const a = await write(launch.epoch);
    await ledger.close();
    const epoch = randomUUID();
    ledger = await LocalLedger.open(root, epoch, [{ ...launch, epoch }], "new-host", cipher);
    const b = await write(epoch);
    expect(a.key).not.toBe(b.key);
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.operation.inputHash).not.toBe(b.operation.inputHash);
  });
  test("lost reply after a confirmed effect survives audit clearing and fresh main grants across both adapters", async () => {
    const first = await main();
    const store = new ControlStore(root);
    first.persist.mockImplementation((record) => store.persist(record));
    // Discard the original reply. Only the caller's key is known.
    await first.tool("create_worktree", input);
    expect(first.host.createWorktree).toHaveBeenCalledOnce();
    await store.clearAudit();
    await ledger.close();
    first.service.close();
    const snapshot = await bytes();
    expect((await stat(path())).mode & 0o777).toBe(0o600);
    for (const secret of [
      first.token,
      first.actor.generation,
      repo,
      input.branch,
      input.idempotencyKey,
      "repository",
      "principal",
    ])
      expect(snapshot).not.toContain(secret);
    await new ControlStore(root).recover();
    ledger = await open();
    const next = await main();
    expect(next.actor.generation).not.toBe(first.actor.generation);
    const query = { idempotencyKey: input.idempotencyKey };
    const lookup = await next.call("operation_status", query);
    expect(lookup).toMatchObject({
      status: 200,
      body: { result: { action: "create_worktree", status: "succeeded", reason: "completed" } },
    });
    const receipt = object(object(lookup.body)["result"]);
    expect(
      await next.tool("operation_status", { operationId: receipt["operationId"] }),
    ).toMatchObject({ body: { result: { structuredContent: receipt } } });
    expect(await next.call("create_worktree", input)).toEqual(lookup);
    expect(await next.tool("create_worktree", { ...input, branch: "other" })).toMatchObject({
      status: 200,
      body: {
        result: {
          isError: true,
          structuredContent: { error: "conflict", reason: "idempotency-key-reused" },
        },
      },
    });
    expect(await next.call("create_worktree", { ...input, branch: "other" })).toMatchObject({
      status: 400,
      body: { error: "conflict" },
    });
    expect(next.host.createWorktree).not.toHaveBeenCalled();
    expect(next.persist).not.toHaveBeenCalled();
    expect((await next.call("operation_status", { operationId: randomUUID() })).status).toBe(404);
    expect((await next.call("handoff", {})).status).toBe(403);
    const who = object(object((await next.call("whoami", {})).body)["result"]);
    expect(who["capabilities"]).toEqual(
      expect.arrayContaining(["operation_status", "create_worktree"]),
    );
  });
  test("pending confirmation and running delivery become indeterminate, with no reusable answer", async () => {
    const h = harness();
    const { operations } = ledger.bind(launch, h.actor, h.operations);
    const pending = await operations.begin(
      h.actor,
      "remove_worktree",
      "remove",
      "identity",
      "target",
      true,
      "private confirmation",
    );
    const answer = operations.confirmation(h.actor, pending.operationId, "identity");
    await operations.begin(h.actor, "prompt", "send", "private text", "child");
    expect(await bytes()).not.toContain("private");
    await ledger.close();
    await expect(answer("identity", true)).rejects.toThrow("unauthorized");
    ledger = await open();
    const next = await main();
    for (const key of ["send", "remove"]) {
      expect(await next.call("operation_status", { idempotencyKey: key })).toMatchObject({
        body: { result: { status: "indeterminate", reason: "uncertain" } },
      });
    }
    expect(await bytes()).not.toMatch(/pending_confirmation|running/);
    expect(next.host.dialog).not.toHaveBeenCalled();
  });
  test("loss during the effect never sends it again", async () => {
    const first = await main();
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    first.host.createWorktree.mockImplementationOnce(async () => {
      started.resolve(undefined);
      await release.promise;
      return { path: repo, branch: "b", identity: "i" };
    });
    const pending = first.call("create_worktree", input);
    await started.promise;
    await ledger.close();
    ledger = await open();
    const next = await main();
    expect(await next.call("create_worktree", input)).toMatchObject({
      body: { result: { status: "indeterminate" } },
    });
    release.resolve(undefined);
    expect((await pending).status).toBe(503);
    expect(next.host.createWorktree).not.toHaveBeenCalled();
  });
  test.each(["caller", "lease", "role", "grant", "expiry"])(
    "loss of %s while syncing intent refuses the effect",
    async (reason) => {
      const h = await main();
      const started = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const controller = new AbortController();
      h.persist.mockImplementationOnce(() => {
        started.resolve(undefined);
        return release.promise;
      });
      const pending = h.call("create_worktree", input, controller.signal);
      await started.promise;
      expect(await bytes()).toContain("running");
      if (reason === "caller") controller.abort();
      if (reason === "lease") h.policy.disconnect();
      if (reason === "role") h.service.setRole("parent", "agent");
      if (reason === "grant") h.grant.dispose();
      if (reason === "expiry") await h.policy.expire(launch);
      release.resolve(undefined);
      expect((await pending).status).toBe(503);
      expect(h.host.createWorktree).not.toHaveBeenCalled();
      if (reason === "caller") {
        expect(await h.call("create_worktree", input)).toMatchObject({
          body: { result: { status: "indeterminate" } },
        });
      } else {
        if (reason !== "expiry") {
          if (reason === "role") h.service.setRole("parent", "orchestrator");
          const rebound = await main(reason === "grant" ? harness() : h);
          expect(await rebound.call("create_worktree", input)).toMatchObject({
            body: { result: { status: "indeterminate" } },
          });
          expect(rebound.host.createWorktree).not.toHaveBeenCalled();
        }
        expect(
          (await h.call("operation_status", { idempotencyKey: input.idempotencyKey })).status,
        ).toBe(503);
      }
    },
  );
  test("role revocation aborts a live human confirmation and a late yes cannot delete", async () => {
    const h = await main();
    const tree = await h.mutate("create_worktree", { branch: "owned" });
    const dialog = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<boolean>();
    h.host.dialog.mockImplementationOnce((_, signal) => {
      dialog.resolve(signal);
      return answer.promise;
    });
    const removed = vi.fn();
    const done = Promise.withResolvers<undefined>();
    h.host.remove.mockImplementationOnce(async (_, __, ___, confirm) => {
      try {
        const accepted = await confirm("owned", "dirty");
        if (accepted) removed();
        return accepted;
      } finally {
        done.resolve(undefined);
      }
    });
    const result = await h.call("remove_worktree", {
      worktreeId: tree.resultId,
      idempotencyKey: "remove",
    });
    expect(result).toMatchObject({ body: { result: { status: "pending_confirmation" } } });
    const signal = await dialog.promise;
    h.service.setRole("parent", "agent");
    expect(signal.aborted).toBe(true);
    answer.resolve(true);
    await done.promise;
    expect(removed).not.toHaveBeenCalled();
  });
  test("expiry purges only the exact live generation and replacement epochs inherit nothing", async () => {
    const h = await main();
    await h.call("create_worktree", input);
    await h.policy.expire({ ...launch, epoch: randomUUID() });
    expect(await bytes()).toContain("succeeded");
    await h.policy.expire(launch);
    expect(await bytes()).not.toContain("succeeded");
    await ledger.close();
    ledger = await LocalLedger.open(root, launch.epoch, [{ ...launch, code: 0 }], "resume", cipher);
    await expect(main(harness(), [])).rejects.toThrow("unauthorized");
    await ledger.close();
    ledger = await LocalLedger.open(root, randomUUID(), [], "new-host", cipher);
    await expect(main(harness(), [])).rejects.toThrow("unauthorized");
  });
  test("requires independent repository authority, exact identity and a single writer", async () => {
    await expect(open()).rejects.toThrow("unavailable");
    const h = await main();
    for (const wrong of [{ epoch: randomUUID() }, { id: "other" }, { generation: randomUUID() }]) {
      expect(
        (
          await h.policy.invoke(
            { launch: { ...launch, ...wrong }, adapter: "control", input: {} },
            new AbortController().signal,
          )
        ).status,
      ).toBe(503);
    }
    await h.call("create_worktree", input);
    await ledger.close();
    await expect(
      LocalLedger.open(root, launch.epoch, [launch], "new-host", cipher),
    ).rejects.toThrow();
    ledger = await open();
    expect(() => ledger.bind(launch, { ...h.actor, repository: "foreign" }, h.operations)).toThrow(
      "unauthorized",
    );
    const next = harness();
    next.orchestration.revoke("parent");
    await expect(main(next)).rejects.toThrow("forbidden");
    const valid = await main();
    await expect(main(valid)).rejects.toThrow("unauthorized");
    valid.policy.disconnect();
  });
  test("fails shut on missing, unsafe or malformed recovery state", async () => {
    const h = await main();
    await h.call("create_worktree", input);
    await ledger.close();
    const text = await bytes();
    for (const bad of [
      text.replace("succeeded", "pending"),
      text.replace("completed", "raw"),
      text.replace(/"key":"./u, '"key":"!'),
      text.replace("createdAt", "unknown"),
      text + " ",
      JSON.stringify({
        version: 1,
        epoch: launch.epoch,
        entries: object(JSON.parse(text))["entries"],
      }),
      "{}",
    ]) {
      await writeFile(path(), bad);
      await expect(open()).rejects.toThrow("unavailable");
    }
    await rm(path());
    await expect(open()).rejects.toThrow("unavailable");
    await writeFile(path(), text, { mode: 0o644 });
    await expect(open()).rejects.toThrow("unavailable");
  });
  test("storage failure before reservation cannot dispatch", async () => {
    const h = await main();
    await rename(root, root + "-moved");
    try {
      expect((await h.call("create_worktree", input)).status).toBe(503);
      expect(h.host.createWorktree).not.toHaveBeenCalled();
    } finally {
      await rename(root + "-moved", root);
    }
  });
  test("child input retries return the receipt after the child disappears and never persist the prompt", async () => {
    const first = await main();
    const { id } = await first.child("input");
    const params = { id, text: "private user input", idempotencyKey: "send" };
    const result = await first.call("prompt", params);
    expect(result).toMatchObject({ status: 200, body: { result: { status: "succeeded" } } });
    expect(first.host.reply).toHaveBeenCalledOnce();
    expect(await bytes()).not.toContain(params.text);
    await ledger.close();
    ledger = await open();
    const next = await main();
    expect(await next.call("prompt", params)).toEqual(result);
    expect((await next.call("prompt", { ...params, text: "different" })).body).toMatchObject({
      error: "conflict",
    });
    expect(next.host.reply).not.toHaveBeenCalled();
  });
  test("concurrent repeats share a reservation and malformed or stale inventory fails closed", async () => {
    const h = await main();
    const responses = await Promise.all([
      h.call("create_worktree", input),
      h.call("create_worktree", input),
    ]);
    const ids = responses.map((r) => object(object(r.body)["result"])["operationId"]);
    expect(ids[0]).toBe(ids[1]);
    expect(h.host.createWorktree).toHaveBeenCalledOnce();
    await ledger.close();
    await expect(
      LocalLedger.open(root, launch.epoch, [launch, launch], "resume", cipher),
    ).rejects.toThrow();
    await expect(
      LocalLedger.open(root, randomUUID(), [launch], "resume", cipher),
    ).rejects.toThrow();
    ledger = await LocalLedger.open(root, launch.epoch, [], "resume", cipher);
    expect(await bytes()).not.toContain("succeeded");
  });
  test.each([512, 4096])(
    "full ledger at %i refuses new work without evicting keys",
    async (size) => {
      const h = await main();
      const result = await h.call("create_worktree", input);
      await ledger.close();
      const state = object(JSON.parse(await bytes()));
      const rows = state["entries"];
      if (!Array.isArray(rows)) throw new Error("Missing receipts");
      const first = object(rows[0]);
      const operation = object(first["operation"]);
      const launches = [
        launch,
        ...Array.from({ length: 8 }, (_, i) => ({
          ...launch,
          id: "extra" + String(i),
          generation: randomUUID(),
        })),
      ];
      for (let n = 1; n < size; n++) {
        rows.push({
          ...first,
          generation: size === 512 ? launch.generation : launches[Math.ceil(n / 512)]?.generation,
          key: n.toString(16).padStart(64, "0"),
          operation: { ...operation, operationId: randomUUID() },
        });
      }
      await writeFile(path(), JSON.stringify(state));
      ledger = await LocalLedger.open(root, launch.epoch, launches, "resume", cipher);
      const next = await main(harness(), launches);
      expect(
        (await next.call("create_worktree", { ...input, idempotencyKey: "new" })).body,
      ).toMatchObject({ error: "capacity" });
      expect(await next.call("create_worktree", input)).toEqual(result);
      expect(next.host.createWorktree).not.toHaveBeenCalled();
      if (size === 512) {
        const second = launches[1];
        if (!second) throw new Error("Missing launch");
        const h = next.launchParent(second.id, repo + "-next");
        const { operations } = ledger.bind(second, h.actor, next.operations);
        expect((await operations.begin(h.actor, "launch", "fresh", "input")).status).toBe(
          "running",
        );
      }
    },
  );
});
