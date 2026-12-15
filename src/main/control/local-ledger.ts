import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { atomicPrivate, verifyPrivate } from "../../node-common/private-files";
import { ControlError, identifier, object } from "../../shared/control-validation";
import { localEpoch, isLocalSessionId } from "../../shared/terminal-host-local";
import type { LocalRead } from "../../shared/terminal-host-local-policy";
import { operationAction, operationReason, type Operations } from "./operations";
import type { Operation, Principal, StoredOperation } from "./types";

type Launch = LocalRead["launch"];
type Entry = Omit<StoredOperation, "actor"> & { generation: string; owner: string };
const filename = "local-operations.json";
const owners = new Set<string>();
const maxBytes = 8 * 1024 * 1024;
const limit = 4096;

function refuse(): never {
  throw new ControlError("unavailable", "storage-unavailable");
}
function digest(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) refuse();
  return value;
}
function timestamp(value: unknown) {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    refuse();
  return value;
}

// A closed projection on write AND read. Never serialize the principal,
// proposals, payloads, diagnostics, placement or confirmation state.
export function localReceipt(value: unknown): Operation {
  const { operationId, action, targetId, resultId, status, reason, createdAt, updatedAt } =
    object(value);
  if (
    !localEpoch(operationId) ||
    !operationAction(action) ||
    !operationReason(reason) ||
    (status !== "pending_confirmation" &&
      status !== "running" &&
      status !== "succeeded" &&
      status !== "failed" &&
      status !== "cancelled" &&
      status !== "declined" &&
      status !== "indeterminate")
  )
    refuse();
  return {
    operationId,
    action,
    targetId: targetId === null ? null : identifier(targetId),
    resultId: resultId === null ? null : identifier(resultId),
    status,
    reason,
    createdAt: timestamp(createdAt),
    updatedAt: timestamp(updatedAt),
  };
}
function entry(value: unknown): Entry {
  const { generation, owner, key, fingerprint, operation } = object(value);
  if (!localEpoch(generation)) refuse();
  return {
    generation,
    owner: digest(owner),
    key: digest(key),
    fingerprint: digest(fingerprint),
    operation: localReceipt(operation),
  };
}
function index(row: Entry) {
  return row.generation + ":" + row.key;
}

/** Single writer under the app's profile lock. Only authenticated complete
 * inventory may retire records. Elapsed wall time cannot expire a live key. */
export class LocalLedger {
  private readonly rows = new Map<string, Entry>();
  private readonly live = new Map<string, string>();
  private readonly bound = new Map<string, AbortController>();
  private writes = Promise.resolve();
  private closed = false;
  private constructor(
    private readonly directory: string,
    readonly epoch: string,
  ) {}

  static async open(
    directory: string,
    epoch: string,
    inventory: readonly (Launch & { code?: number })[],
    mode: "new-host" | "resume",
  ) {
    await verifyPrivate(directory, true);
    const root = await realpath(directory);
    if (owners.has(root) || !localEpoch(epoch)) refuse();
    owners.add(root);
    const ledger = new LocalLedger(root, epoch);
    try {
      for (const launch of inventory) {
        if (launch.code !== undefined) continue;
        if (
          launch.epoch !== epoch ||
          !localEpoch(launch.generation) ||
          !isLocalSessionId(launch.id) ||
          ledger.live.has(launch.generation)
        )
          refuse();
        ledger.live.set(launch.generation, launch.id);
      }
      const path = join(root, filename);
      const info = await lstat(path).catch((error: unknown) => {
        if (
          mode === "new-host" &&
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          return;
        return refuse();
      });
      if (info) {
        await verifyPrivate(path, false);
        if (info.size > maxBytes) refuse();
        const bytes = await readFile(path);
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        const parsed: unknown = JSON.parse(text);
        const { epoch: prior, entries } = object(parsed);
        if (
          !localEpoch(prior) ||
          (prior === epoch) !== (mode === "resume") ||
          !Array.isArray(entries) ||
          entries.length > limit
        )
          refuse();
        const records = entries.map(entry);
        if (JSON.stringify({ version: 1, epoch: prior, entries: records }) !== text) refuse();
        const ids = new Set<string>();
        for (const row of records) {
          if (prior !== epoch || !ledger.live.has(row.generation)) continue;
          const op = row.operation;
          if (ids.has(op.operationId) || ledger.rows.has(index(row))) refuse();
          ids.add(op.operationId);
          const operation: Operation =
            op.status === "pending_confirmation" || op.status === "running"
              ? {
                  ...op,
                  status: "indeterminate",
                  reason: "uncertain",
                  updatedAt: new Date().toISOString(),
                }
              : op;
          ledger.rows.set(index(row), { ...row, operation });
        }
      }
      await ledger.flush();
      return ledger;
    } catch {
      owners.delete(root);
      return refuse();
    }
  }

  private flush() {
    const snapshot = { version: 1, epoch: this.epoch, entries: [...this.rows.values()] };
    if (Buffer.byteLength(JSON.stringify(snapshot)) > maxBytes) refuse();
    const write = this.writes.then(() => atomicPrivate(this.directory, filename, snapshot));
    this.writes = write;
    return write;
  }

  bind(launch: Launch, actor: Principal, operations: Operations) {
    const { generation, id, epoch } = launch;
    if (
      this.closed ||
      this.bound.has(generation) ||
      epoch !== this.epoch ||
      this.live.get(generation) !== id ||
      actor.terminalId !== id ||
      actor.role !== "orchestrator" ||
      actor.source ||
      actor.parentId !== null
    )
      throw new ControlError("unauthorized");
    const owner = createHash("sha256")
      .update(JSON.stringify([id, actor.repository, actor.worktree]))
      .digest("hex");
    const records = [...this.rows.values()].filter((row) => row.generation === generation);
    if (records.some((row) => row.owner !== owner)) throw new ControlError("unauthorized");
    const lifetime = new AbortController();
    this.bound.set(generation, lifetime);
    const active = () => {
      if (lifetime.signal.aborted) throw new ControlError("unauthorized");
    };
    const scoped = operations.forLaunch(
      actor,
      records.map(({ operation, key, fingerprint }) => ({ actor, operation, key, fingerprint })),
      async (record) => {
        active();
        const row = entry({ ...record, generation, owner });
        const key = index(row);
        const prior = this.rows.get(key);
        if (prior && prior.operation.operationId !== row.operation.operationId) refuse();
        if (!prior && this.rows.size >= limit) throw new ControlError("capacity");
        this.rows.set(key, row);
        await this.flush();
      },
      active,
    );
    return { operations: scoped, signal: lifetime.signal };
  }

  async expire({ epoch, id, generation }: Launch) {
    if (this.closed || epoch !== this.epoch || this.live.get(generation) !== id) return;
    this.live.delete(generation);
    this.bound.get(generation)?.abort();
    this.bound.delete(generation);
    for (const [key, row] of this.rows) if (row.generation === generation) this.rows.delete(key);
    await this.flush();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const lifetime of this.bound.values()) lifetime.abort();
    try {
      await this.writes;
    } finally {
      owners.delete(this.directory);
    }
  }
}
