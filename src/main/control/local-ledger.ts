import type { SecretCipher } from "../../shared/secret-cipher";
import { createHmac, randomBytes } from "node:crypto";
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
const launchLimit = 512;
type Inventory = readonly (Launch & { code?: number })[];

function liveLaunches(epoch: string, inventory: Inventory) {
  const result = new Map<string, string>();
  const ids = new Set<string>();
  const generations = new Set<string>();
  for (const row of inventory) {
    if (
      row.epoch !== epoch ||
      !localEpoch(row.generation) ||
      !isLocalSessionId(row.id) ||
      generations.has(row.generation) ||
      ids.has(row.id)
    )
      refuse();
    generations.add(row.generation);
    ids.add(row.id);
    if (row.code === undefined) result.set(row.generation, row.id);
  }
  return result;
}

function epochKey(cipher: SecretCipher, epoch: string, wrapped?: string) {
  if (!cipher.supported() || !cipher.available()) refuse();
  const prefix = "local-operations-v2:" + epoch + ":";
  const fresh = wrapped === undefined ? prefix + randomBytes(32).toString("hex") : undefined;
  const blob = fresh ? cipher.encrypt(fresh) : Buffer.from(wrapped ?? "", "base64");
  if (!blob.length || blob.length > 4096) refuse();
  const plaintext = cipher.decrypt(blob);
  const key = digest(plaintext.slice(prefix.length));
  if (!plaintext.startsWith(prefix) || (fresh && plaintext !== fresh) || blob.includes(key))
    refuse();
  return { key: Buffer.from(key, "hex"), wrapped: blob.toString("base64") };
}

function recover(op: Operation): Operation {
  return op.status === "pending_confirmation" || op.status === "running"
    ? { ...op, status: "indeterminate", reason: "uncertain", updatedAt: new Date().toISOString() }
    : op;
}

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
  private readonly bound = new Map<string, AbortController>();
  private writes = Promise.resolve();
  private closed = false;
  private constructor(
    private readonly directory: string,
    readonly epoch: string,
    private live: Map<string, string>,
    private readonly secret: ReturnType<typeof epochKey>,
  ) {}

  static async open(
    directory: string,
    epoch: string,
    inventory: Inventory,
    mode: "new-host" | "resume",
    cipher: SecretCipher,
  ) {
    await verifyPrivate(directory, true);
    const root = await realpath(directory);
    if (owners.has(root) || !localEpoch(epoch)) refuse();
    owners.add(root);
    try {
      const live = liveLaunches(epoch, inventory);
      let records: Entry[] = [];
      let wrapped: string | undefined;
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
        const { epoch: prior, sealed, entries } = object(parsed);
        if (
          typeof sealed !== "string" ||
          Buffer.from(sealed, "base64").toString("base64") !== sealed ||
          !localEpoch(prior) ||
          (prior === epoch) !== (mode === "resume") ||
          !Array.isArray(entries) ||
          entries.length > limit
        )
          refuse();
        const validated = entries.map(entry);
        if (JSON.stringify({ version: 2, epoch: prior, sealed, entries: validated }) !== text)
          refuse();
        if (prior === epoch) {
          records = validated;
          wrapped = sealed;
        }
      }
      const ledger = new LocalLedger(root, epoch, live, epochKey(cipher, epoch, wrapped));
      const ids = new Set<string>();
      const counts = new Map<string, number>();
      for (const row of records) {
        if (!live.has(row.generation)) continue;
        const count = (counts.get(row.generation) ?? 0) + 1;
        if (
          count > launchLimit ||
          ids.has(row.operation.operationId) ||
          ledger.rows.has(index(row))
        )
          refuse();
        counts.set(row.generation, count);
        ids.add(row.operation.operationId);
        ledger.rows.set(index(row), { ...row, operation: recover(row.operation) });
      }
      await ledger.flush();
      return ledger;
    } catch {
      owners.delete(root);
      return refuse();
    }
  }

  private flush() {
    const snapshot = {
      version: 2,
      epoch: this.epoch,
      sealed: this.secret.wrapped,
      entries: [...this.rows.values()],
    };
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
    const sign = (domain: string, value: string) =>
      createHmac("sha256", this.secret.key)
        .update(generation)
        .update(":")
        .update(domain)
        .update(":")
        .update(value)
        .digest("hex");
    const owner = sign("scope", JSON.stringify([id, actor.repository, actor.worktree]));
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
        if (prior?.operation.operationId !== row.operation.operationId) refuse();
        this.rows.set(key, row);
        await this.flush();
      },
      active,
      sign,
      launchLimit,
      (record) => {
        // Claim global capacity in the same turn as the caller's key.
        if (this.rows.size >= limit) throw new ControlError("capacity");
        const row = entry({ ...record, generation, owner });
        this.rows.set(index(row), row);
      },
    );
    lifetime.signal.addEventListener(
      "abort",
      () => {
        this.bound.delete(generation);
        for (const [key, row] of this.rows) {
          if (row.generation === generation)
            this.rows.set(key, { ...row, operation: recover(row.operation) });
        }
      },
      { once: true },
    );
    return {
      operations: scoped,
      signal: lifetime.signal,
      release: () => {
        lifetime.abort();
      },
    };
  }

  async reconcile(epoch: string, inventory: Inventory) {
    if (this.closed || epoch !== this.epoch) refuse();
    const live = liveLaunches(epoch, inventory);
    for (const [generation, id] of this.live) {
      if (live.has(generation) && live.get(generation) !== id) refuse();
    }
    for (const generation of this.live.keys()) {
      if (!live.has(generation)) this.retire(generation);
    }
    this.live = live;
    await this.flush();
  }

  async expire({ epoch, id, generation }: Launch) {
    if (this.closed || epoch !== this.epoch || this.live.get(generation) !== id) return;
    this.retire(generation);
    await this.flush();
  }

  private retire(generation: string) {
    this.live.delete(generation);
    this.bound.get(generation)?.abort();
    for (const [key, row] of this.rows) if (row.generation === generation) this.rows.delete(key);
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
