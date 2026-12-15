import { isLaunchRefusal, launchReasons, launchRefusals } from "../../shared/launch-failure";
import { removalReasons } from "../worktree-outcome";
import { createHash, randomUUID } from "node:crypto";
import { ControlError, exact, identifier } from "../../shared/control-validation";
import type { Action, Operation, Principal, Reason, Status, StoredOperation } from "./types";

function failureDetail(reason: Reason): { detail?: string } {
  if (isLaunchRefusal(reason)) return { detail: launchRefusals[reason] };
  if (reason === "origin-auth") return { detail: launchReasons[reason] };
  if (reason === "dispatcher_capacity")
    return { detail: "The dispatcher has reached its limit of 128 retained orchestrators." };
  const entry = Object.entries(removalReasons).find(([code]) => code === reason);
  return entry ? { detail: entry[1] } : {};
}

const actions: readonly Action[] = [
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
  digest: Digest,
  action: Action,
  targetId: string | null,
  confirmation: boolean,
  input: string,
) {
  return digest("request", JSON.stringify([action, targetId, confirmation, input]));
}

export function operationAction(value: unknown): value is Action {
  return actions.some((action) => action === value);
}

export function operationReason(value: unknown): value is Reason {
  return (
    typeof value === "string" &&
    [
      "intent",
      "completed",
      "refused",
      "revoked",
      "uncertain",
      "error",
      "dispatcher_capacity",
      ...Object.keys(removalReasons),
      ...Object.keys(launchReasons),
      ...Object.keys(launchRefusals),
    ].includes(value)
  );
}

type Digest = (domain: "request" | "key" | "input", value: string) => string;

class History {
  constructor(
    readonly digest: Digest = (_, value) => hash(value),
    readonly reserve?: (record: StoredOperation) => void,
  ) {}
  readonly records = new Map<string, StoredOperation>();
  writes: Promise<void> = Promise.resolve();
}

/** Separate from rotated audit history: never evict live grant deduplication records. */
export class Operations {
  private get records() {
    return this.history.records;
  }
  constructor(
    private readonly persist: (record: StoredOperation) => Promise<void>,
    private readonly active: (actor: Principal) => void,
    private readonly limit = 4096,
    private readonly history = new History(),
    readonly cancellation?: AbortSignal,
  ) {}

  /** A fresh main grant can inherit only receipts selected by its trusted host binding. */
  forLaunch(
    actor: Principal,
    recovered: readonly StoredOperation[],
    save: (record: StoredOperation) => Promise<void>,
    active: () => void,
    digest: Digest,
    quota: number,
    reserve: (record: StoredOperation) => void,
  ) {
    const scoped = new Operations(
      async (record) => {
        await save(record);
        await this.persist(record);
      },
      (current) => {
        if (current !== actor) throw new ControlError("unauthorized");
        active();
        this.active(current);
      },
      Math.min(this.limit, quota),
      new History(digest, reserve),
    );
    for (const record of recovered) scoped.records.set(actor.generation + ":" + record.key, record);
    return scoped;
  }

  /** Share atomic reservations and write ordering while pinning each continuation to its caller. */
  forRequest(signal: AbortSignal, authorize: () => void) {
    return new Operations(
      this.persist,
      (actor) => {
        authorize();
        this.active(actor);
      },
      this.limit,
      this.history,
      signal,
    );
  }

  /** Revalidate an optional host lease after an asynchronous preparation. */
  checkLease(actor: Principal) {
    if (this.cancellation) this.check(actor);
  }

  private check(actor: Principal): void {
    if (this.cancellation?.aborted) throw new ControlError("unavailable", "request-cancelled");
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
          : record.key === this.history.digest("key", value)),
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
    const record = this.records.get(`${actor.generation}:${this.history.digest("key", key)}`);
    if (!record) return;
    const target = targetId === undefined ? record.operation.targetId : targetId;
    if (
      record.fingerprint !== fingerprint(this.history.digest, action, target, confirmation, input)
    )
      throw new ControlError("conflict", "idempotency-key-reused");
    return this.history.writes.then(() =>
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
    if (!operationAction(action) || typeof input !== "string" || Buffer.byteLength(input) > 65536)
      throw new ControlError("invalid_request");
    if (targetId !== null) identifier(targetId);
    const index = `${actor.generation}:${this.history.digest("key", key)}`;
    const existing = this.replay(actor, action, key, input, targetId, confirmation);
    if (existing) return { ...(await existing), created: false };
    if (this.records.size >= this.limit) throw new ControlError("capacity");
    const now = new Date().toISOString();
    const record: StoredOperation = {
      actor,
      key: this.history.digest("key", key),
      fingerprint: fingerprint(this.history.digest, action, targetId, confirmation, input),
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
        ...(["prompt", "send_keys"].includes(action)
          ? { inputHash: this.history.digest("input", input) }
          : {}),
      },
    };
    this.history.reserve?.(record);
    // Reserve before awaiting disk, including failures: never retry an ambiguous intent.
    this.records.set(index, record);
    this.cancellation?.addEventListener(
      "abort",
      () => {
        const current = this.records.get(index)?.operation.status;
        if (current === "pending_confirmation" || current === "running")
          this.revoke(actor, record.operation.operationId);
      },
      { once: true },
    );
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
    legacyLaunchReason?: Operation["legacyLaunchReason"],
    boardPlacement?: Operation["boardPlacement"],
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
      !operationReason(reason)
    )
      throw new ControlError("conflict", "operation-state-changed");
    const record = {
      ...prior,
      operation: {
        ...prior.operation,
        status,
        reason,
        ...failureDetail(reason),
        ...(boardPlacement ? { boardPlacement } : {}),
        ...(placement ? { placement } : {}),
        ...(pressure ? { pressure } : {}),
        ...(legacyLaunchReason ? { legacyLaunchReason } : {}),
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
  revoke(actor: Principal, operationId?: string): void {
    for (const [index, prior] of this.records) {
      if (
        prior.actor !== actor ||
        (operationId !== undefined && prior.operation.operationId !== operationId) ||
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
    await this.history.writes;
  }

  private async save(index: string, record: StoredOperation): Promise<void> {
    const write = this.history.writes.then(() => this.persist(record));
    this.history.writes = write.catch(() => undefined);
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
