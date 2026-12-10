import { NO_COMMITS_MESSAGE } from "../../shared/control-errors";
import { launchReasons } from "../../shared/launch-failure";
import { removalReasons } from "../workspace/worktree-outcome";
import { createHash, randomUUID } from "node:crypto";
import { ControlError, exact, identifier } from "../../shared/control-validation";
import type { Action, Operation, Principal, Reason, Status, StoredOperation } from "./types";

function failureDetail(reason: Reason): { detail?: string } {
  if (reason === "no-commits") return { detail: NO_COMMITS_MESSAGE };
  if (reason === "origin-auth") return { detail: launchReasons[reason] };
  if (reason === "dispatcher_capacity")
    return { detail: "The dispatcher has reached its limit of 128 retained orchestrators." };
  const entry = Object.entries(removalReasons).find(([code]) => code === reason);
  return entry ? { detail: entry[1] } : {};
}

/** Details added after the v1 operation format are gated by the transport opt-in. */
export function legacyOperationResult(result: unknown): unknown {
  if (
    typeof result !== "object" ||
    result === null ||
    !("reason" in result) ||
    result.reason !== "no-commits" ||
    !("action" in result)
  )
    return result;
  const legacy: Record<string, unknown> = { ...result };
  delete legacy["detail"];
  return { ...legacy, reason: result.action === "launch" ? "refused" : "error" };
}

const actions: readonly string[] = [
  "wake",
  "create_worktree",
  "launch",
  "stop",
  "close",
  "remove_worktree",
  "prompt",
  "send_keys",
  "reply",
  "board_post",
  "board_resolve",
];
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fingerprint(
  action: Action,
  targetId: string | null,
  confirmation: boolean,
  input: string,
) {
  return hash(JSON.stringify([action, targetId, confirmation, input]));
}

/** Separate from rotated audit history: never evict live grant deduplication records. */
export class Operations {
  private readonly records = new Map<string, StoredOperation>();
  private writes: Promise<void> = Promise.resolve();
  constructor(
    private readonly persist: (record: StoredOperation) => Promise<void>,
    private readonly active: (actor: Principal) => void,
    private readonly limit = 4096,
  ) {}

  private check(actor: Principal): void {
    this.active(actor);
    if (actor.role !== "orchestrator" && actor.role !== "dispatcher")
      throw new ControlError("forbidden");
  }

  lookup(actor: Principal, selector: Record<string, unknown>): Operation {
    this.check(actor);
    exact(selector, ["operationId", "idempotencyKey"]);
    if ((selector["operationId"] === undefined) === (selector["idempotencyKey"] === undefined))
      throw new ControlError("invalid_request");
    const value = identifier(selector["operationId"] ?? selector["idempotencyKey"]);
    const found = [...this.records.values()].find(
      (record) =>
        record.actor.generation === actor.generation &&
        record.actor.repository === actor.repository &&
        (selector["operationId"] !== undefined
          ? record.operation.operationId === value
          : record.key === hash(value)),
    );
    if (!found) throw new ControlError("not_found");
    return { ...found.operation };
  }

  removalPending(actor: Principal, worktreeId: string): boolean {
    this.check(actor);
    return [...this.records.values()].some(
      ({ actor: owner, operation }) =>
        owner === actor &&
        operation.action === "remove_worktree" &&
        operation.targetId === worktreeId &&
        (operation.status === "pending_confirmation" || operation.status === "running"),
    );
  }

  /** Match an existing intent without reserving a new operation or resolving a live target. */
  replay(
    actor: Principal,
    action: Action,
    key: string,
    input: string,
    targetId?: string | null,
    confirmation = false,
  ): Promise<Operation> | undefined {
    this.check(actor);
    identifier(key);
    const record = this.records.get(`${actor.generation}:${hash(key)}`);
    if (!record) return;
    const target = targetId === undefined ? record.operation.targetId : targetId;
    if (record.fingerprint !== fingerprint(action, target, confirmation, input))
      throw new ControlError("conflict", "idempotency-key-reused");
    return this.writes.then(() =>
      this.lookup(actor, { operationId: record.operation.operationId }),
    );
  }

  /** Input is a validated canonical encoding from the future action handler; only its hash persists. */
  async begin(
    actor: Principal,
    action: Action,
    key: string,
    input: string,
    targetId: string | null = null,
    confirmation = false,
    proposal?: string,
  ): Promise<Operation & { readonly created: boolean }> {
    this.check(actor);
    identifier(key);
    if (!actions.includes(action) || typeof input !== "string" || Buffer.byteLength(input) > 65536)
      throw new ControlError("invalid_request");
    if (targetId !== null) identifier(targetId);
    const index = `${actor.generation}:${hash(key)}`;
    const existing = this.replay(actor, action, key, input, targetId, confirmation);
    if (existing) return { ...(await existing), created: false };
    if (this.records.size >= this.limit) throw new ControlError("capacity");
    const now = new Date().toISOString();
    const record: StoredOperation = {
      actor,
      key: hash(key),
      fingerprint: fingerprint(action, targetId, confirmation, input),
      operation: {
        operationId: randomUUID(),
        action,
        targetId,
        resultId: null,
        status: confirmation ? "pending_confirmation" : "running",
        createdAt: now,
        updatedAt: now,
        reason: "intent",
        ...(proposal !== undefined ? { proposal } : {}),
        ...(["prompt", "send_keys"].includes(action) ? { inputHash: hash(input) } : {}),
      },
    };
    // Reserve before awaiting disk, including failures: never retry an ambiguous intent.
    this.records.set(index, record);
    await this.save(index, record);
    this.check(actor);
    return { ...record.operation, created: true };
  }

  async finish(
    actor: Principal,
    operationId: string,
    status: Exclude<Status, "pending_confirmation">,
    reason: Reason,
    resultId: string | null = null,
    placement?: Operation["placement"],
    pressure?: Operation["pressure"],
  ): Promise<Operation> {
    this.check(actor);
    if (resultId !== null) identifier(resultId);
    const entry = [...this.records.entries()].find(
      ([, record]) => record.actor === actor && record.operation.operationId === operationId,
    );
    if (!entry) throw new ControlError("not_found");
    const [index, prior] = entry;
    if (
      !["running", "pending_confirmation"].includes(prior.operation.status) ||
      !["running", "succeeded", "failed", "declined", "cancelled", "indeterminate"].includes(
        status,
      ) ||
      ![
        "intent",
        "completed",
        "refused",
        "revoked",
        "uncertain",
        "error",
        "dispatcher_capacity",
        "no-commits",
        ...Object.keys(removalReasons),
        ...Object.keys(launchReasons),
      ].includes(reason)
    )
      throw new ControlError("conflict", "operation-state-changed");
    const record = {
      ...prior,
      operation: {
        ...prior.operation,
        status,
        reason,
        ...failureDetail(reason),
        ...(placement ? { placement } : {}),
        ...(pressure ? { pressure } : {}),
        resultId,
        updatedAt: new Date().toISOString(),
      },
    };
    this.records.set(index, record);
    await this.save(index, record);
    this.check(actor);
    return { ...record.operation };
  }

  /** A removal's automatic check lost eligibility before deletion: resume trusted review. */
  async reviewRemoval(actor: Principal, operationId: string): Promise<Operation> {
    this.check(actor);
    const entry = [...this.records.entries()].find(
      ([, record]) => record.actor === actor && record.operation.operationId === operationId,
    );
    if (!entry) throw new ControlError("not_found");
    const [index, prior] = entry;
    if (
      !["remove_worktree", "close"].includes(prior.operation.action) ||
      !["running", "pending_confirmation"].includes(prior.operation.status)
    )
      throw new ControlError("conflict", "operation-state-changed");
    if (prior.operation.status === "pending_confirmation") return { ...prior.operation };
    const record: StoredOperation = {
      ...prior,
      operation: {
        ...prior.operation,
        status: "pending_confirmation",
        reason: "intent",
        updatedAt: new Date().toISOString(),
      },
    };
    this.records.set(index, record);
    await this.save(index, record);
    this.check(actor);
    return { ...record.operation };
  }

  /** Main-only closure: cannot be serialized into an HTTP/renderer approval flag. */
  confirmation(
    actor: Principal,
    operationId: string,
    identity: string,
    declinedReason: Reason = "refused",
  ): (currentIdentity: string, accepted: boolean) => Promise<Operation> {
    this.check(actor);
    if (this.lookup(actor, { operationId }).status !== "pending_confirmation")
      throw new ControlError("conflict", "operation-state-changed");
    let consumed = false;
    return async (currentIdentity, accepted) => {
      this.check(actor);
      if (
        consumed ||
        currentIdentity !== identity ||
        this.lookup(actor, { operationId }).status !== "pending_confirmation"
      )
        throw new ControlError("conflict", "operation-state-changed");
      consumed = true;
      return this.finish(
        actor,
        operationId,
        accepted ? "running" : "declined",
        accepted ? "intent" : declinedReason,
      );
    };
  }

  /** Revocation cancels confirmations; effects already started require reconciliation. */
  revoke(actor: Principal): void {
    for (const [index, prior] of this.records) {
      if (
        prior.actor !== actor ||
        !["running", "pending_confirmation"].includes(prior.operation.status)
      )
        continue;
      const pending = prior.operation.status === "pending_confirmation";
      const operation: Operation = {
        ...prior.operation,
        status: pending ? "cancelled" : "indeterminate",
        reason: pending ? "revoked" : "uncertain",
        updatedAt: new Date().toISOString(),
      };
      const record = { ...prior, operation };
      this.records.set(index, record);
      void this.save(index, record).catch(() => undefined);
    }
  }

  async drain(): Promise<void> {
    await this.writes;
  }

  private async save(index: string, record: StoredOperation): Promise<void> {
    const write = this.writes.then(() => this.persist(record));
    this.writes = write.catch(() => undefined);
    try {
      await write;
    } catch {
      this.records.set(index, {
        ...record,
        operation: { ...record.operation, status: "indeterminate", reason: "uncertain" },
      });
      throw new ControlError("unavailable", "storage-unavailable");
    }
  }
}
