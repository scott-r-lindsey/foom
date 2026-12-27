import { agentPermissionLevel } from "../../shared/agent-permission-arguments";
import { viewChanges } from "../data/view-changes";
import { record, keys, remotePath } from "../../shared/remote-agent-protocol";
import { hostBranch } from "../../shared/registered-hosts";
import { remoteHost } from "../../shared/remote-host-protocol";
import { selectionInput } from "../../node-common/launch-selection";
import { exact, object } from "../../shared/control-validation";
import { formerConfigAgentIds } from "../agents/providers/bundled";
import { reviewOptions } from "../../shared/review-validation";
import { isReviewState } from "../../shared/review-state";
import { storedHandoffs } from "../../shared/handoff-validation";
import { builtinAgent, validAgentId } from "../../shared/providers/catalog";
import { knownAgentId as isAgentId } from "../agents/providers/registry";
import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { renameSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { conversationId } from "../agents/conversation";
import { WORKTREE_LIMIT } from "../control/orchestration-limits";
import type {
  OwnedWorktree,
  RemoteSavedPlacement,
  StoredSession,
  AcceptedReview,
  HandoffReadCommit,
} from "../session-records";
import type { Handoff } from "../../shared/handoff";
import type { OrchestrationEntry } from "../../shared/workspace";

function readAcceptedReview(
  value: unknown,
  id: string,
  handoffs: readonly Handoff[] | undefined,
): AcceptedReview | undefined {
  if (value === undefined) return undefined;
  const data = object(value);
  exact(data, ["reviewerId", "seq", "round"]);
  const { reviewerId, seq, round } = data;
  if (
    reviewerId !== id ||
    typeof seq !== "number" ||
    !handoffs?.some((item) => item.seq === seq && item.review) ||
    typeof round !== "number" ||
    !Number.isInteger(round) ||
    round < 1 ||
    round > 5
  )
    throw new Error("Invalid accepted review");
  return { reviewerId, seq, round };
}

function savedRemote(value: unknown): value is RemoteSavedPlacement {
  return (
    record(value) &&
    keys(value, ["repository", "path", "identity", "branch"]) &&
    remotePath(value["repository"]) &&
    remotePath(value["path"]) &&
    hostBranch(value["branch"]) &&
    typeof value["identity"] === "string" &&
    /^[a-f0-9]{64}$/u.test(value["identity"])
  );
}

function objectPlacement(
  value: unknown,
): value is { kind: "local" } | { kind: "remote"; host: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    (value.kind === "local"
      ? Object.keys(value).length === 1
      : value.kind === "remote" &&
        Object.keys(value).length === 2 &&
        "host" in value &&
        remoteHost(value.host))
  );
}
function path(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 4096 && isAbsolute(value) && !value.includes("\0")
  );
}

function storedAgent(value: unknown, origin: unknown): value is string {
  return isAgentId(value) || (origin === "config" && validAgentId(value) && !builtinAgent(value));
}

/** Validated main-owned metadata; executable paths and credentials are never stored. */
export function readSessions(value: unknown): StoredSession[] {
  return parseSessions(value);
}

class InvalidWorktreeClaims extends Error {}

function parseSessions(value: unknown, recoverWorktreeClaims = false): StoredSession[] {
  if (!Array.isArray(value) || value.length > 1000) throw new Error("Invalid sessions");
  const ids = new Set<string>();
  const refusedParents = new Set<string>();
  const sessions = value.map((entry: unknown): StoredSession => {
    if (typeof entry !== "object" || entry === null) throw new Error("Invalid session");
    const data: Record<string, unknown> = { ...entry };
    const {
      id,
      agent,
      repository,
      worktree,
      branch,
      conversationId: conversation,
      home,
      machine,
      sourceSession,
      config,
      running,
      orchestrator,
      parentId,
      providerOrigin,
      permissionLevel,
      reviewer,
      hiddenByOrchestrator,
      remote,
      reattachOnly,
      placement,
      remoteCheckout,
      closeState,
      handoffs,
      readHandoff,
      acceptedReview,
      review,
      sharedReview,
    } = data;
    if (
      (hiddenByOrchestrator !== undefined && hiddenByOrchestrator !== true) ||
      (reviewer !== undefined &&
        (reviewer !== true || agent === "shell" || permissionLevel === "full")) ||
      (permissionLevel !== undefined &&
        (agent === "shell" || !agentPermissionLevel(permissionLevel))) ||
      (closeState !== undefined && closeState !== "closing" && closeState !== "failed") ||
      (remoteCheckout !== undefined && (remote !== true || !savedRemote(remoteCheckout))) ||
      (placement !== undefined &&
        (!objectPlacement(placement) || (placement.kind === "remote") !== (remote === true))) ||
      (remote !== undefined && (remote !== true || config)) ||
      (reattachOnly !== undefined &&
        (reattachOnly !== true ||
          remote !== true ||
          placement === undefined ||
          agent === "shell" ||
          home !== undefined ||
          remoteCheckout !== undefined ||
          parentId !== undefined ||
          orchestrator !== undefined)) ||
      (providerOrigin !== undefined &&
        (providerOrigin === "bundled"
          ? typeof agent !== "string" || !builtinAgent(agent)
          : providerOrigin !== "config" ||
            !validAgentId(agent) ||
            (builtinAgent(agent) && !formerConfigAgentIds.includes(agent)))) ||
      (machine !== undefined &&
        (machine !== true ||
          home !== true ||
          parentId !== undefined ||
          orchestrator !== undefined)) ||
      (sourceSession !== undefined &&
        (sourceSession !== true ||
          machine !== true ||
          remote !== undefined ||
          agent === "shell")) ||
      (home !== undefined &&
        (home !== true ||
          (agent !== "shell" && machine !== true) ||
          repository !== worktree ||
          branch !== null)) ||
      (config !== undefined &&
        (config !== true || home !== undefined || repository !== worktree || branch !== null)) ||
      (running !== undefined && typeof running !== "boolean") ||
      (parentId !== undefined &&
        (!conversationId(parentId) || parentId === id || agent === "shell")) ||
      !conversationId(id) ||
      ids.has(id) ||
      !path(repository) ||
      !path(worktree) ||
      !(
        branch === null ||
        (typeof branch === "string" && branch.length <= 4096 && !/\p{Cc}/u.test(branch))
      ) ||
      (conversation !== undefined &&
        (!conversationId(conversation) || !storedAgent(agent, providerOrigin)))
    )
      throw new Error("Invalid session");
    if (!storedAgent(agent, providerOrigin) && agent !== "shell") throw new Error("Invalid agent");
    if (review !== undefined && !isReviewState(review)) throw new Error("Invalid review");
    let baseline: StoredSession["sharedReview"];
    const borrowed = sharedReview === undefined ? undefined : object(sharedReview);
    if (borrowed) {
      exact(borrowed, ["authorId", "identity", "head", "digest", "intent"]);
      if (
        !conversationId(borrowed["authorId"]) ||
        (borrowed["intent"] === true ? borrowed["authorId"] !== id : borrowed["authorId"] === id) ||
        (borrowed["intent"] !== undefined && borrowed["intent"] !== true) ||
        typeof borrowed["identity"] !== "string" ||
        !borrowed["identity"] ||
        borrowed["identity"].length > 4096 ||
        typeof borrowed["head"] !== "string" ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(borrowed["head"]) ||
        typeof borrowed["digest"] !== "string" ||
        !/^[a-f0-9]{64}$/u.test(borrowed["digest"])
      )
        throw new Error("Invalid shared review");
      baseline = {
        ...(borrowed["intent"] === true ? { intent: true } : {}),
        authorId: borrowed["authorId"],
        identity: borrowed["identity"],
        head: borrowed["head"],
        digest: borrowed["digest"],
      };
    }
    const selection = data["selection"] === undefined ? undefined : object(data["selection"]);
    if (selection) exact(selection, ["model", "effort"]);
    if (
      orchestrator !== undefined &&
      (parentId !== undefined || agent === "shell" || home || config)
    )
      throw new Error("Invalid role");
    let role: StoredSession["orchestrator"];
    try {
      role = readOrchestrator(orchestrator);
    } catch (error) {
      if (!recoverWorktreeClaims || !(error instanceof InvalidWorktreeClaims)) throw error;
      refusedParents.add(id);
    }
    const reports = handoffs === undefined ? undefined : storedHandoffs(handoffs);
    if (
      readHandoff !== undefined &&
      (parentId === undefined ||
        typeof readHandoff !== "number" ||
        !Number.isSafeInteger(readHandoff) ||
        readHandoff < 1 ||
        readHandoff > (reports?.at(-1)?.seq ?? 0))
    )
      throw new Error("Invalid handoff read cursor");
    const accepted = readAcceptedReview(acceptedReview, id, reports);
    if (
      accepted &&
      (!isReviewState(review) || review.authorId === id || accepted.round > review.round)
    )
      throw new Error("Invalid accepted review participant");
    ids.add(id);
    return {
      id,
      ...(baseline ? { sharedReview: baseline } : {}),
      ...(closeState ? { closeState: "failed" as const } : {}),
      ...(selection ? { selection: selectionInput(selection) } : {}),
      ...(isReviewState(review)
        ? {
            review: {
              ...review,
              phase: "escalated" as const,
              reason: "restored" as const,
              waiting: false,
            },
          }
        : {}),
      ...(reports === undefined ? {} : { handoffs: reports }),
      ...(readHandoff === undefined ? {} : { readHandoff }),
      ...(accepted ? { acceptedReview: accepted } : {}),
      ...(providerOrigin === "config" || providerOrigin === "bundled" ? { providerOrigin } : {}),
      ...(permissionLevel ? { permissionLevel, bypass: permissionLevel === "full" } : {}),
      ...(hiddenByOrchestrator === true ? { hiddenByOrchestrator } : {}),
      ...(reviewer === true ? { reviewer: true as const } : {}),
      ...(remote === true ? { remote: true } : {}),
      ...(reattachOnly === true ? { reattachOnly: true } : {}),
      ...(savedRemote(remoteCheckout) ? { remoteCheckout: { ...remoteCheckout } } : {}),
      ...(objectPlacement(placement) ? { placement } : {}),
      ...(running === undefined ? {} : { running }),
      ...(role === undefined ? {} : { orchestrator: role }),
      ...(parentId === undefined ? {} : { parentId }),
      ...(home === true ? { home: true } : {}),
      ...(machine === true ? { machine: true } : {}),
      ...(sourceSession === true ? { sourceSession } : {}),
      ...(config === true ? { config: true } : {}),
      agent,
      repository,
      worktree,
      branch,
      kind: agent === "shell" ? "shell" : "agent",
      attention: "evaluator",
      state: null,
      exited: true,
      dormant: true,
      ...(conversation === undefined ? {} : { conversationId: conversation }),
    };
  });
  for (const row of sessions) {
    if (row.parentId && refusedParents.has(row.parentId)) {
      delete row.parentId;
      delete row.readHandoff;
    }
  }
  return sessions;
}

export class SessionStore {
  private pending = Promise.resolve();
  constructor(private readonly directory: string) {}
  async load(): Promise<StoredSession[]> {
    try {
      const contents = await readFile(join(this.directory, "sessions.json"), "utf8");
      if (Buffer.byteLength(contents) > 32 * 1024 * 1024) return [];
      const value: unknown = JSON.parse(contents);
      return parseSessions(value, true);
    } catch {
      return [];
    }
  }
  save(
    entries: readonly StoredSession[],
    read?: HandoffReadCommit,
    currentCursor?: (entry: StoredSession) => number | undefined,
  ): Promise<void> {
    const next = this.pending
      .catch(() => {})
      .then(async () => {
        const data = this.serialize(entries, read, currentCursor);
        if (Buffer.byteLength(data) > 32 * 1024 * 1024)
          throw new Error("Session storage capacity reached");
        await mkdir(this.directory, { recursive: true });
        const temporary = join(this.directory, "sessions.json.tmp");
        const destination = join(this.directory, "sessions.json");
        await writeFile(temporary, data, { mode: 0o600 });
        if (read) {
          // The data write is asynchronous. Recheck ownership at the atomic replacement
          // and commit the live cursor in the same main-process turn.
          read.validate();
          renameSync(temporary, destination);
          read.commit();
        } else {
          await rename(temporary, destination);
        }
        viewChanges.publish("sessions");
      });
    this.pending = next;
    return next;
  }

  private serialize(
    entries: readonly StoredSession[],
    read?: HandoffReadCommit,
    currentCursor?: (entry: StoredSession) => number | undefined,
  ): string {
    if (read && !entries.some((entry) => entry.id === read.id && entry.parentId === read.parentId))
      throw new Error("Missing saved handoff ownership");
    // Ordinary snapshots may have queued behind a cursor commit. Keep their original
    // session facts and carry that confirmed cursor through the reports they contain.
    const snapshots = entries.map((entry) => {
      const seq =
        read && entry.id === read.id && entry.parentId === read.parentId
          ? read.seq
          : currentCursor?.(entry);
      if (seq === undefined) return entry;
      const readHandoff = Math.min(seq, entry.handoffs?.at(-1)?.seq ?? 0);
      return readHandoff > (entry.readHandoff ?? 0) ? { ...entry, readHandoff } : entry;
    });
    return JSON.stringify(
      snapshots.map(
        ({
          id,
          agent,
          repository,
          worktree,
          branch,
          conversationId,
          providerOrigin,
          permissionLevel,
          reviewer,
          hiddenByOrchestrator,
          remote,
          reattachOnly,
          placement,
          remoteCheckout,
          closeState,
          home,
          machine,
          sourceSession,
          config,
          handoffs,
          readHandoff,
          acceptedReview,
          selection,
          review,
          sharedReview,
          running,
          orchestrator,
          parentId,
        }) => ({
          handoffs,
          readHandoff,
          acceptedReview,
          selection,
          review,
          sharedReview,
          running,
          orchestrator,
          parentId,
          ...(closeState ? { closeState } : {}),
          ...(home ? { home: true } : {}),
          ...(machine ? { machine: true } : {}),
          ...(sourceSession ? { sourceSession: true } : {}),
          ...(config ? { config: true } : {}),
          id,
          agent,
          repository,
          worktree,
          branch,
          conversationId,
          ...(providerOrigin ? { providerOrigin } : {}),
          ...(permissionLevel ? { permissionLevel } : {}),
          ...(reviewer ? { reviewer } : {}),
          hiddenByOrchestrator,
          ...(remote ? { remote: true } : {}),
          ...(reattachOnly ? { reattachOnly: true } : {}),
          ...(placement ? { placement } : {}),
          ...(remoteCheckout ? { remoteCheckout } : {}),
        }),
      ),
    );
  }
  flush(): Promise<void> {
    return this.pending;
  }
}

function readOrchestrator(value: unknown): StoredSession["orchestrator"] {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new Error("Invalid role");
  const data: Record<string, unknown> = { ...value };
  if (
    typeof data["identity"] !== "string" ||
    !data["identity"] ||
    data["identity"].length > 4096 ||
    (data["worktreeIdentity"] !== undefined &&
      (typeof data["worktreeIdentity"] !== "string" ||
        !data["worktreeIdentity"] ||
        data["worktreeIdentity"].length > 4096)) ||
    !Array.isArray(data["history"]) ||
    data["history"].length > 20
  )
    throw new Error("Invalid role");
  const history: OrchestrationEntry[] = data["history"].map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("Invalid history");
    const row: Record<string, unknown> = { ...item };
    const { id, action, label, status, at } = row;
    if (
      typeof id !== "string" ||
      id.length > 256 ||
      typeof label !== "string" ||
      label.length > 4096 ||
      typeof at !== "number" ||
      !Number.isFinite(at) ||
      (action !== "create_worktree" &&
        action !== "launch" &&
        action !== "stop" &&
        action !== "close" &&
        action !== "remove_worktree" &&
        action !== "reply" &&
        action !== "prompt" &&
        action !== "wake" &&
        action !== "send_keys" &&
        action !== "take_over") ||
      (status !== "pending_confirmation" &&
        status !== "running" &&
        status !== "succeeded" &&
        status !== "failed" &&
        status !== "declined" &&
        status !== "cancelled" &&
        status !== "indeterminate")
    )
      throw new Error("Invalid history");
    return { id, action, label, status, at };
  });
  const worktrees = data["worktrees"];
  const uncertain = data["uncertain"];
  if (
    uncertain !== undefined &&
    (typeof uncertain !== "number" ||
      !Number.isInteger(uncertain) ||
      uncertain < 0 ||
      uncertain > WORKTREE_LIMIT)
  )
    throw new InvalidWorktreeClaims("Invalid worktree budget");
  let owned: OwnedWorktree[] | undefined;
  if (worktrees !== undefined) {
    if (!Array.isArray(worktrees) || worktrees.length > 1000) throw new Error("Invalid worktrees");
    const paths = new Set<string>();
    owned = worktrees.map((item: unknown) => {
      if (typeof item !== "object" || item === null) throw new Error("Invalid worktree");
      const row: Record<string, unknown> = { ...item };
      const { path: checkout, identity, state, remoteHost: host, unlocated } = row;
      if (
        Object.keys(row).some(
          (key) =>
            ![
              "path",
              "identity",
              "state",
              "remoteHost",
              "unlocated",
              "closedReviews",
              "pullRequest",
              "review",
              "reviewer",
            ].includes(key),
        ) ||
        !path(checkout) ||
        ((host !== undefined || unlocated !== undefined) &&
          !checkout.startsWith("/foom-remote/")) ||
        (host !== undefined && !remoteHost(host)) ||
        (unlocated !== undefined && (unlocated !== true || state !== "unused")) ||
        typeof identity !== "string" ||
        !identity ||
        identity.length > 4096 ||
        (state !== "unused" && state !== "used")
      )
        throw new Error("Invalid worktree");
      if (paths.has(checkout)) throw new InvalidWorktreeClaims("Invalid worktree");
      paths.add(checkout);
      if (row["reviewer"] !== undefined && typeof row["reviewer"] !== "boolean")
        throw new Error("Invalid reviewer");
      const number = row["pullRequest"];
      if (
        number !== undefined &&
        (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0)
      )
        throw new Error("Invalid PR binding");
      const review = row["review"] === undefined ? undefined : reviewOptions(row["review"]);
      const closedReviews = row["closedReviews"];
      if (
        closedReviews !== undefined &&
        (!Array.isArray(closedReviews) || closedReviews.length > 1000)
      )
        throw new Error("Invalid closed reviews");
      const archived =
        closedReviews === undefined
          ? undefined
          : closedReviews.map((item: unknown) => {
              if (typeof item !== "object" || item === null)
                throw new Error("Invalid closed review");
              const record: Record<string, unknown> = { ...item };
              const verdictRound = record["verdictRound"];
              if (
                Object.keys(record).some(
                  (key) =>
                    !["id", "handoffs", "verdictRound", "reviewer", "acceptedReview"].includes(key),
                ) ||
                !conversationId(record["id"]) ||
                (record["reviewer"] !== undefined && record["reviewer"] !== true) ||
                (verdictRound !== undefined &&
                  (typeof verdictRound !== "number" ||
                    !Number.isInteger(verdictRound) ||
                    verdictRound < 1 ||
                    verdictRound > 5))
              )
                throw new Error("Invalid closed review");
              const handoffs = storedHandoffs(record["handoffs"]);
              const accepted = readAcceptedReview(record["acceptedReview"], record["id"], handoffs);
              return {
                id: record["id"],
                handoffs,
                ...(record["reviewer"] === true ? { reviewer: true as const } : {}),
                ...(verdictRound === undefined ? {} : { verdictRound }),
                ...(accepted ? { acceptedReview: accepted } : {}),
              };
            });
      return {
        path: checkout,
        identity,
        state,
        ...(host === undefined ? {} : { remoteHost: host }),
        ...(unlocated === true ? { unlocated: true as const } : {}),
        ...(number === undefined ? {} : { pullRequest: number }),
        ...(row["reviewer"] === undefined ? {} : { reviewer: row["reviewer"] }),
        ...(review === undefined ? {} : { review }),
        ...(archived === undefined ? {} : { closedReviews: archived }),
      };
    });
    if (
      owned.filter((tree) => tree.state === "unused").length +
        (typeof uncertain === "number" ? uncertain : 0) >
      WORKTREE_LIMIT
    )
      throw new InvalidWorktreeClaims("Invalid worktree budget");
  }
  return {
    identity: data["identity"],
    ...(typeof data["worktreeIdentity"] === "string"
      ? { worktreeIdentity: data["worktreeIdentity"] }
      : {}),
    history,
    ...(owned === undefined ? {} : { worktrees: owned }),
    ...(typeof uncertain === "number" ? { uncertain } : {}),
  };
}
