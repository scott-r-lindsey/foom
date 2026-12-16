import { hostAlias, hostBranch } from "../../shared/registered-hosts";
import { isLaunchRefusal, LaunchFailure, LocalLaunchRefusal } from "../../shared/launch-failure";
import { selectionInput, validateSelection } from "../../node-common/launch-selection";
import { ApplicationError } from "../../shared/application-errors";
import { RemovalError } from "../worktree-outcome";
import type { RemovalReason } from "../worktree-outcome";
import type { ReviewOptions } from "../../shared/review";
import { reviewFocus, reviewInput, orchestrationAgent } from "../../shared/review-validation";
import { AUTHOR_REVIEW_BRIEF, focusBrief, reviewerBrief } from "./review-loops";
import { agentProvider } from "../agents/providers/registry";
import { createHash } from "node:crypto";
import { knownAgentId } from "../agents/providers/registry";
import {
  controlText,
  ControlError,
  exact,
  identifier,
  object,
} from "../../shared/control-validation";
import { locationId, metadataName } from "./metadata";
import { OrchestrationAuthority } from "./orchestration-authority";
import { WORKTREE_LIMIT } from "./orchestration-limits";
import { NoCommitsError } from "../worktree-outcome";
import { UncertainEffect } from "../worktree-creation-error";
import type { Operations } from "./operations";
import type { Operation, Principal } from "./types";

const PROMPT_BYTES = 16384;
const REVIEW_PROMPT_BYTES = PROMPT_BYTES - Buffer.byteLength(`${AUTHOR_REVIEW_BRIEF}\n\n`);

// Compare the wire request before consulting mutable defaults, catalogs or worktrees.
// JSON objects (including nested review options) have no significant field order.
function launchInput(
  method: "launch" | "review",
  params: Record<string, unknown>,
  standalone = false,
  authorId?: string,
) {
  return JSON.stringify([method, standalone, authorId, params], (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, object(value)[key]]),
        )
      : value,
  );
}

function lateLaunchRefusal(error: unknown, remote: boolean) {
  if (error instanceof ControlError) {
    if (isLaunchRefusal(error.code)) return error.code;
    if (remote && error.code === "not_found") return "host_unavailable";
  }
  if (
    (error instanceof LocalLaunchRefusal &&
      ["agent-bypass-cancelled", "agent-environment-conflict", "agent-permission-changed"].includes(
        error.reason,
      )) ||
    (error instanceof ApplicationError &&
      (error.code === "agent-permission-acknowledgement" ||
        error.code === "agent-permission-conflict"))
  )
    return "forbidden";
}

function publicOperation(operation: Operation): Operation {
  const {
    operationId,
    action,
    targetId,
    resultId,
    status,
    createdAt,
    updatedAt,
    reason,
    detail,
    placement,
    boardPlacement,
    pressure,
    legacyLaunchReason,
  } = operation;
  return {
    operationId,
    action,
    targetId,
    resultId,
    status,
    createdAt,
    updatedAt,
    reason,
    ...(detail ? { detail } : {}),
    ...(boardPlacement ? { boardPlacement } : {}),
    ...(placement ? { placement } : {}),
    ...(pressure ? { pressure } : {}),
    ...(legacyLaunchReason ? { legacyLaunchReason } : {}),
  };
}

/** Worktree and child mutations, with shared authority and operation history. */
export class OrchestrationMutations extends OrchestrationAuthority {
  private readonly closingChildren = new Set<string>();

  protected async createWorktree(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
  ): Promise<Operation> {
    exact(params, ["idempotencyKey", "branch", "pullRequest", "review", "host"]);
    const host = params["host"];
    if (host !== undefined && !hostAlias(host)) throw new ControlError("invalid_request");
    const review = params["review"];
    if (
      review !== undefined &&
      (typeof review !== "boolean" || params["pullRequest"] === undefined)
    )
      throw new ControlError("invalid_request");
    const key = identifier(params["idempotencyKey"]);
    const number = params["pullRequest"];
    if (
      number !== undefined &&
      (params["branch"] !== undefined ||
        typeof number !== "number" ||
        !Number.isSafeInteger(number) ||
        number <= 0)
    )
      throw new ControlError("invalid_request");
    const branch =
      number === undefined ? controlText(params["branch"], 200) : `PR #${String(number)}`;
    if (number === undefined && (/\s/u.test(branch) || (host !== undefined && !hostBranch(branch))))
      throw new ControlError("invalid_request");
    const operation = await operations.begin(
      actor,
      "create_worktree",
      key,
      JSON.stringify([branch, number ?? null, review ?? false, host ?? null]),
    );
    if (!operation.created) return publicOperation(operation);
    const parent = this.parent(actor);
    const label = metadataName(branch);
    if (number === undefined && this.unused(parent) + parent.creating >= WORKTREE_LIMIT)
      return this.refuse(actor, parent, operations, operation, label, "capacity");
    parent.creating++;
    this.note(parent, this.entry(operation, label));
    try {
      const unused = [...parent.worktrees.values()].filter((tree) => tree.state === "unused");
      operations.checkLease(actor);
      const tree =
        number === undefined
          ? await this.host.createWorktree(parent.repository, branch, host)
          : await (this.host.adoptWorktree?.(
              parent.repository,
              number,
              unused,
              (path) => {
                operations.checkLease(actor);
                this.parent(actor);
                if (path === undefined && this.unused(parent) + parent.creating > WORKTREE_LIMIT)
                  throw new ControlError("capacity");
                if (
                  unused.some(
                    (tree) =>
                      tree.path === path &&
                      (tree.state !== "unused" || ![...parent.worktrees.values()].includes(tree)),
                  )
                )
                  throw new ControlError("branch_in_use");
              },
              review === true,
              host,
            ) ?? Promise.reject(new ControlError("forge_unavailable")));
      if (number === undefined) this.host.forge?.track({ repository: parent.repository, ...tree });
      else this.host.forge?.track({ repository: parent.repository, ...tree }, number);
      const id = locationId(tree.path);
      if (parent.unverifiedWorktrees.delete(id)) parent.refusedWorktrees.add(id);
      parent.worktrees.set(id, {
        path: tree.path,
        branch: tree.branch,
        identity: tree.identity,
        state: "unused",
        ...(number === undefined ? {} : { pullRequest: number }),
        ...(review === true ? { reviewer: true } : {}),
      });
      return await this.finish(actor, parent, operations, operation, label, "succeeded", id);
    } catch (error) {
      if (error instanceof ControlError)
        return await this.refuse(actor, parent, operations, operation, label, error);
      if (error instanceof LaunchFailure || error instanceof NoCommitsError) {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "failed",
          error instanceof NoCommitsError ? "no-commits" : error.reason,
        );
        this.note(parent, this.entry(record, label));
        return record;
      }
      if (error instanceof UncertainEffect) {
        parent.uncertain++;
        if (!error.reason)
          return await this.finish(actor, parent, operations, operation, label, "indeterminate");
        const record = await operations.finish(
          actor,
          operation.operationId,
          "indeterminate",
          error.reason,
        );
        this.note(parent, this.entry(record, label));
        return record;
      }
      return await this.finish(actor, parent, operations, operation, label, "failed");
    } finally {
      parent.creating--;
    }
  }

  protected async review(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
  ): Promise<Operation> {
    exact(params, [
      "idempotencyKey",
      "pullRequest",
      "agent",
      "since",
      "focus",
      "postFindings",
      "authorId",
    ]);
    const key = identifier(params["idempotencyKey"]);
    const number = params["pullRequest"];
    const since = params["since"];
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      (since !== undefined &&
        (typeof since !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(since))) ||
      (params["postFindings"] !== undefined && typeof params["postFindings"] !== "boolean")
    )
      throw new ControlError("invalid_request");
    const raw = operations.cancellation ? launchInput("review", params) : undefined;
    if (raw) {
      const prior = operations.replay(actor, "launch", key, raw, null);
      if (prior) return prior;
    }
    const agent = orchestrationAgent(params["agent"], this.host.defaultAgent?.());
    if (!knownAgentId(agent)) throw new ControlError("invalid_request");
    const focus = params["focus"] === undefined ? undefined : reviewFocus(params["focus"]);
    const post = params["postFindings"] === true;
    const authorId = params["authorId"] === undefined ? undefined : identifier(params["authorId"]);
    const parent = this.parent(actor);
    const operation = await operations.begin(
      actor,
      "launch",
      key,
      raw ?? JSON.stringify([number, agent, since ?? null, focus ?? null, post, authorId ?? null]),
    );
    if (!operation.created) return publicOperation(operation);
    const label = `PR #${String(number)}`;
    this.note(parent, this.entry(operation, label));
    try {
      const author = authorId === undefined ? undefined : this.own(parent, authorId);
      if (authorId !== undefined && !author) throw new ControlError("not_found");
      const tree = author
        ? { status: "succeeded", resultId: author.worktreeId }
        : await this.createWorktree(
            actor,
            {
              pullRequest: number,
              review: true,
              idempotencyKey: `review-tree-${operation.operationId}`,
            },
            operations,
          );
      this.parent(actor);
      if (tree.status !== "succeeded" || !tree.resultId) throw new ControlError("unavailable");
      const prompt =
        reviewerBrief(number, post).replace(
          "Foom will stop your process after validating a done verdict.",
          "The orchestrator will read your result and stop or close your session.",
        ) +
        (since === undefined
          ? ""
          : `\nReview only changes since commit ${since}, up to the checked-out PR head. If that commit is unavailable or is not an ancestor, report blocked.`) +
        focusBrief(focus);
      const launched = await this.launch(
        actor,
        {
          worktreeId: tree.resultId,
          agent,
          prompt,
          pullRequest: number,
          idempotencyKey: `review-launch-${operation.operationId}`,
        },
        operations,
        true,
        authorId,
      );
      if (launched.reason === "host_busy") {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "failed",
          "host_busy",
          null,
          undefined,
          launched.pressure,
        );
        this.note(parent, this.entry(record, label));
        return record;
      }
      if (launched.status === "succeeded" || launched.status === "indeterminate")
        return await this.finish(
          actor,
          parent,
          operations,
          operation,
          label,
          launched.status,
          launched.resultId,
        );
      const record = await operations.finish(
        actor,
        operation.operationId,
        "failed",
        launched.reason,
        null,
        undefined,
        launched.pressure,
        "refused",
      );
      this.note(parent, this.entry(record, label));
    } catch (error) {
      if (error instanceof ControlError)
        return this.refuse(actor, parent, operations, operation, label, error);
      return this.finish(actor, parent, operations, operation, label, "indeterminate");
    }
    throw new ControlError("unavailable");
  }

  protected async launch(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
    standalone = false,
    authorId?: string,
  ): Promise<Operation> {
    exact(params, [
      "idempotencyKey",
      "worktreeId",
      "agent",
      "prompt",
      "review",
      "model",
      "effort",
      "host",
      "pullRequest",
      "show",
    ]);
    const show = params["show"];
    if (show !== undefined && typeof show !== "boolean") throw new ControlError("invalid_request");
    const key = identifier(params["idempotencyKey"]);
    const worktreeId = identifier(params["worktreeId"]);
    const host = params["host"];
    if (host !== undefined && !hostAlias(host)) throw new ControlError("invalid_request");
    const raw = operations.cancellation
      ? launchInput("launch", params, standalone, authorId)
      : undefined;
    if (raw) {
      const prior = operations.replay(actor, "launch", key, raw, worktreeId);
      if (prior) return prior;
    }
    const agent = orchestrationAgent(params["agent"], this.host.defaultAgent?.());
    if (!knownAgentId(agent)) throw new ControlError("invalid_request");
    const selection = selectionInput(params);
    validateSelection(agentProvider(agent).model, selection);
    const inherited = this.parent(actor).worktrees.get(worktreeId);
    const reviewer = standalone || inherited?.reviewer === true;
    const number =
      params["pullRequest"] === undefined ? inherited?.pullRequest : params["pullRequest"];
    if (
      number !== undefined &&
      (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0)
    )
      throw new ControlError("invalid_request");
    const reviewRequest = params["review"];
    const { show: reviewerShow, ...loop } =
      reviewRequest === undefined ? {} : object(reviewRequest);
    if (reviewerShow !== undefined && typeof reviewerShow !== "boolean")
      throw new ControlError("invalid_request");
    // A placement hint alone leaves review selection unchanged. Explicit {} opts in.
    const options =
      reviewRequest === undefined || (reviewerShow !== undefined && Object.keys(loop).length === 0)
        ? undefined
        : reviewInput(loop);
    const reviewerDefault = this.host.defaultAgent?.();
    const reviewerAvailable = (candidate: string) =>
      knownAgentId(candidate) &&
      agentProvider(candidate).model.launch.resume &&
      agentProvider(agent).model.launch.resume
        ? (this.host.reviewAvailable?.(candidate, inherited?.path) ?? Promise.resolve(true))
        : Promise.resolve(false);
    const implicitReviewerAvailable = async (candidate: string) => {
      try {
        return !this.host.bypassDefaults?.(candidate) && (await reviewerAvailable(candidate));
      } catch {
        // Review discovery is optional for legacy launches.
        return false;
      }
    };
    const prompt =
      params["prompt"] === undefined ? undefined : controlText(params["prompt"], PROMPT_BYTES);
    const fitsReview = prompt === undefined || Buffer.byteLength(prompt) <= REVIEW_PROMPT_BYTES;
    const configured = options ?? (reviewer ? undefined : inherited?.review);
    let review: ReviewOptions | undefined;
    if (configured && configured.rounds !== 0) {
      if (reviewer || !fitsReview) throw new ControlError("invalid_request");
      const reviewerAgent = orchestrationAgent(configured.agent, reviewerDefault, true);
      if (!(await reviewerAvailable(reviewerAgent))) throw new ControlError("invalid_request");
      review = {
        ...configured,
        rounds: configured.rounds ?? (number === undefined ? 3 : 1),
        agent: reviewerAgent,
      };
      validateSelection(agentProvider(review.agent).model, review);
    } else if (!configured && !reviewer && fitsReview && number !== undefined) {
      const preferred = reviewerDefault ?? agent;
      if (await implicitReviewerAvailable(preferred))
        review = { rounds: 1, agent: preferred, postFindings: false };
      else if (preferred !== agent && (await implicitReviewerAvailable(agent)))
        review = { rounds: 1, agent, postFindings: false };
    }
    const operation = await operations.begin(
      actor,
      "launch",
      key,
      raw ??
        JSON.stringify([
          worktreeId,
          agent,
          prompt ?? null,
          params["review"] ?? null,
          selection,
          host ?? null,
          params["pullRequest"] ?? null,
          authorId ?? null,
          ...(show === undefined ? [] : [show]),
        ]),
      worktreeId,
    );
    if (!operation.created) return publicOperation(operation);
    const parent = this.parent(actor);
    const tree = parent.worktrees.get(worktreeId);
    const label = metadataName(tree?.branch ?? worktreeId);
    if (!tree) {
      const noCommits =
        host === undefined &&
        (await this.host.repositoryHasNoCommits?.(parent.repository).catch(() => false));
      this.parent(actor);
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        noCommits ? "no-commits" : "not_found",
      );
    }
    if (host !== undefined && this.host.worktreeHost?.(tree.path) !== host)
      return this.refuse(actor, parent, operations, operation, label, "not_found");
    // Reuse only after every earlier session has left this owned checkout.
    const author = authorId === undefined ? undefined : this.own(parent, authorId);
    const checkoutConflict = () => {
      const children = [...parent.children].filter(
        ([id, child]) => id !== authorId && child.worktreeId === worktreeId,
      );
      if (children.length > 0)
        return new ControlError(
          "conflict",
          children.some(([id]) => this.own(parent, id)) ? "worktree-in-use" : undefined,
        );
      if (this.host.terminals().some((row) => row.id !== authorId && row.worktree === tree.path))
        return new ControlError("conflict");
    };
    const validateAuthor = () => {
      if (authorId === undefined) return;
      if (!author || this.own(parent, authorId) !== author) throw new ControlError("conflict");
      const row = this.host.terminals().find((row) => row.id === authorId);
      if (
        tree.reviewer ||
        author.worktreeId !== worktreeId ||
        !row ||
        row.kind !== "agent" ||
        row.config ||
        row.probe ||
        row.closeState ||
        this.host.starting?.(authorId) ||
        (!row.exited &&
          (!["done", "quiet_ok"].includes(row.state?.state ?? "") ||
            row.execution?.phase === "working" ||
            row.execution?.phase === "blocked" ||
            (row.inputRevision !== undefined && row.state?.inputRevision !== row.inputRevision) ||
            (row.outputRevision !== undefined && row.state?.outputRevision !== row.outputRevision)))
      )
        throw new ControlError("conflict", "author-not-ready");
      const conflict = checkoutConflict();
      if (conflict) throw conflict;
    };
    if (authorId !== undefined && !author)
      return this.refuse(actor, parent, operations, operation, label, "conflict");
    if (tree.state === "starting" || tree.state === "continuing")
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        new ControlError("conflict", "worktree-in-use"),
      );
    if (authorId !== undefined) {
      try {
        validateAuthor();
      } catch (error) {
        if (!(error instanceof ControlError)) throw error;
        return this.refuse(actor, parent, operations, operation, label, error);
      }
    } else {
      const conflict = checkoutConflict();
      if (conflict) return this.refuse(actor, parent, operations, operation, label, conflict);
    }
    if ((tree.closedReviews?.length ?? 0) + (review?.rounds ?? 1) > 1000)
      return this.refuse(actor, parent, operations, operation, label, "capacity");
    if (this.running(parent) + parent.starting >= this.childLimit())
      return this.refuse(actor, parent, operations, operation, label, "capacity");
    // Children run with the user's defaults, so bypass defaults refuse before spawning.
    if (this.host.bypassDefaults?.(agent))
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        new ControlError("bypass_default", undefined, undefined, agent),
      );
    // Both paths reserve the checkout; only fresh ones remain in the unused budget.
    const priorState = tree.state;
    const startingState = priorState === "used" ? "continuing" : "starting";
    tree.state = startingState;
    parent.starting++;
    this.note(parent, this.entry(operation, label));
    let launchedId: string | undefined;
    let pressure: Operation["pressure"] = { measured: false };
    try {
      await this.board?.flushChildren();
      operations.checkLease(actor);
      const parentCurrent = this.remoteParentGuard(actor.terminalId);
      if (authorId !== undefined && tree.pullRequest !== undefined && tree.pullRequest !== number)
        throw new ControlError("pr_binding_unresolved");
      if (number !== undefined && (params["pullRequest"] !== undefined || review)) {
        try {
          if (!this.host.forge?.bindPullRequest) throw new ControlError("pr_binding_unresolved");
          await this.host.forge.bindPullRequest(parent.repository, tree.path, number);
          parentCurrent();
          tree.pullRequest = number;
        } catch (error) {
          parentCurrent();
          if (
            params["pullRequest"] !== undefined ||
            options ||
            tree.review ||
            !(error instanceof ControlError) ||
            (error.code === "pr_head_mismatch" && priorState === "used")
          )
            throw error;
          // An older forge can track an adopted PR without resolving its numeric binding.
          review = undefined;
        }
      }
      const snapshot =
        standalone && this.host.reviewSnapshot
          ? await this.host.reviewSnapshot(parent.repository, tree.path, tree.identity)
          : undefined;
      const validatePrHead = () => {
        if (!snapshot) throw new ControlError("pr_binding_unresolved");
        const pr = this.host.forge?.read(parent.repository, tree.path);
        if (!pr) throw new ControlError("pr_binding_unresolved");
        if (pr.headSha !== snapshot.head) throw new ControlError("pr_head_mismatch");
      };
      if (standalone) validatePrHead();
      if (authorId !== undefined && snapshot?.clean !== true)
        throw new ControlError("review_worktree_changed");
      if (review && options) tree.review = review;
      const board = this.host.childPlacement?.(show) ?? "board";
      const reviewerBoard = this.host.childPlacement?.(reviewerShow) ?? "board";
      operations.checkLease(actor);
      const id = await this.host.launch(
        actor.terminalId,
        parent.repository,
        tree.path,
        tree.identity,
        agent,
        review ? `${AUTHOR_REVIEW_BRIEF}\n\n${prompt ?? "Await your assigned task."}` : prompt,
        {
          pressure: (value) => {
            pressure = value;
          },
          selection,
          ...(board === "orchestrator-sidebar" ? { hiddenByOrchestrator: true } : {}),
          ...(review ? { loop: review } : {}),
          ...(authorId === undefined ? {} : { authorId }),
          ...(reviewer ? { reviewer: true } : {}),
          ...(snapshot
            ? {
                snapshot,
                validateSnapshot: async () => {
                  const current = await this.host.reviewSnapshot?.(
                    parent.repository,
                    tree.path,
                    tree.identity,
                  );
                  if (current && current.head !== snapshot.head) {
                    const pr = this.host.forge?.read(parent.repository, tree.path);
                    if (pr?.state === "OPEN" && pr.number === number && pr.headSha !== current.head)
                      throw new ControlError("pr_head_mismatch");
                    throw new ControlError("pr_binding_unresolved");
                  }
                  if (
                    !current ||
                    current.digest !== snapshot.digest ||
                    (authorId !== undefined && current.clean !== true)
                  )
                    throw new ControlError("pr_binding_unresolved");
                },
              }
            : {}),
          validate: () => {
            parentCurrent();
            const current = operations.lookup(actor, { operationId: operation.operationId });
            if (current.status !== "running") throw new ControlError("forbidden");
            this.parent(actor);
            validateAuthor();
            if (snapshot) validatePrHead();
            if (
              parent.worktrees.get(worktreeId) !== tree ||
              tree.state !== startingState ||
              [...parent.children].some(
                ([id, child]) => id !== authorId && child.worktreeId === worktreeId,
              ) ||
              this.host.terminals().some((row) => row.id !== authorId && row.worktree === tree.path)
            )
              throw new ControlError("conflict");
          },
        },
      );
      launchedId = id;
      tree.state = "used";
      parent.children.set(id, {
        worktreeId,
        ...(reviewer ? { reviewer: true } : {}),
        exited: this.early.delete(id),
        takenOver: false,
        tailAt: 0,
      });
      this.retainEarlyExit(parent, id);
      await this.recordChild(
        id,
        "launch",
        { prompt: prompt ?? "", automatic: standalone },
        `launch-${operation.operationId}`,
      );
      if (review)
        this.startReview(id, review, actor, operations, configured === undefined, reviewerBoard);
      this.changed();
      if (board === "board") this.host.place?.(id, actor.terminalId);
      const placement = this.host.terminals().find((row) => row.id === id)?.placement ?? {
        kind: "local" as const,
      };
      const record = await operations.finish(
        actor,
        operation.operationId,
        "succeeded",
        "completed",
        id,
        placement,
        pressure,
        undefined,
        board === "board" ? "board" : "sidebar",
      );
      this.note(parent, this.entry(record, label));
      return record;
    } catch (error) {
      if (launchedId)
        return await this.finish(
          actor,
          parent,
          operations,
          operation,
          label,
          "indeterminate",
          launchedId,
        );
      tree.state = priorState;
      const fallback =
        error instanceof LaunchFailure
          ? error.reason
          : error instanceof ApplicationError && error.code === "remote-host-unavailable"
            ? "remote_artifact_mismatch"
            : "launch_failed";
      const remote = this.host.worktreeHost?.(tree.path) !== undefined;
      if (error instanceof ControlError) {
        if (operations.lookup(actor, { operationId: operation.operationId }).status === "running")
          return await this.refuse(
            actor,
            parent,
            operations,
            operation,
            label,
            error,
            lateLaunchRefusal(error, remote),
          );
        throw error;
      }
      const refusal = lateLaunchRefusal(
        error instanceof LaunchFailure ? error.cause : error,
        (error instanceof LaunchFailure && error.reason === "remote_host_unreachable") || remote,
      );
      const reason = refusal ?? fallback;
      console.error(`Agent launch failed: ${reason}`);
      const record = await operations.finish(
        actor,
        operation.operationId,
        "failed",
        reason,
        null,
        undefined,
        error instanceof LaunchFailure ? error.pressure : pressure,
        refusal === undefined ? undefined : fallback,
      );
      this.note(parent, this.entry(record, label));
      return record;
    } finally {
      parent.starting--;
      this.childEvents.publish();
      this.clearEarlyExits();
    }
  }

  protected async close(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
  ): Promise<Operation> {
    exact(params, ["idempotencyKey", "id"]);
    const key = identifier(params["idempotencyKey"]);
    const id = identifier(params["id"]);
    const operation = await operations.begin(actor, "close", key, JSON.stringify([id]), id);
    if (!operation.created) return publicOperation(operation);
    const parent = this.parent(actor);
    const child = parent.children.get(id);
    const label = child ? this.label(id) : metadataName(id);
    if (!child) return this.refuse(actor, parent, operations, operation, label, "not_found");
    if (child.takenOver)
      return this.refuse(actor, parent, operations, operation, label, "forbidden");
    const unavailable = await this.host.unavailable?.(id);
    const currentChild = this.parent(actor).children.get(id);
    if (currentChild !== child)
      return this.refuse(actor, parent, operations, operation, label, "not_found");
    if (currentChild.takenOver)
      return this.refuse(actor, parent, operations, operation, label, "forbidden");
    if (unavailable)
      return this.refuse(actor, parent, operations, operation, label, "host_unavailable");
    const activeReview = this.reviews.view(id);
    if (activeReview?.phase === "reviewing")
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        new ControlError("conflict", "review-in-progress", activeReview.round),
      );
    if (!child.exited)
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        new ControlError("conflict", "session-running"),
      );
    if (
      this.closingChildren.has(id) ||
      operations.removalPending(actor, child.worktreeId) ||
      this.host.terminals().some((row) => row.id === id && row.closeState === "closing")
    )
      return this.finish(actor, parent, operations, operation, label, "failed", id);
    this.note(parent, this.entry(operation, label));
    const scope = this.closeScope(actor, id);
    this.closingChildren.add(id);
    let pending: (record: Operation) => void = () => undefined;
    const review = new Promise<Operation>((resolve) => {
      pending = resolve;
    });
    const result = (async () => {
      try {
        operations.checkLease(actor);
        const closed = await this.host.close(
          id,
          () => {
            operations.lookup(actor, { operationId: operation.operationId });
            const current = this.parent(actor);
            if (current.children.get(id) !== child || child.takenOver)
              throw new ControlError("forbidden");
            const review = this.reviews.view(id);
            if (review?.phase === "reviewing")
              throw new ControlError("conflict", "review-in-progress", review.round);
            if (!child.exited) throw new ControlError("conflict", "session-running");
          },
          operations.cancellation
            ? AbortSignal.any([scope.signal, operations.cancellation])
            : scope.signal,
          async (reviewing) => {
            const record = reviewing
              ? await operations.reviewRemoval(actor, operation.operationId)
              : await operations.finish(actor, operation.operationId, "running", "intent");
            this.note(parent, this.entry(record, label));
            if (reviewing) pending(record);
          },
        );
        if (!closed)
          return await this.finish(actor, parent, operations, operation, label, "declined", id);
      } catch (error) {
        if (error instanceof ControlError)
          return await this.refuse(actor, parent, operations, operation, label, error);
        if (error instanceof LaunchFailure) {
          const record = await operations.finish(
            actor,
            operation.operationId,
            "failed",
            error.reason,
            id,
          );
          this.note(parent, this.entry(record, label));
          return record;
        }
        return await this.finish(actor, parent, operations, operation, label, "failed", id);
      } finally {
        this.closingChildren.delete(id);
        scope.release();
      }
      return await this.finish(actor, parent, operations, operation, label, "succeeded", id);
    })();
    return Promise.race([result, review]);
  }

  protected async stop(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
  ): Promise<Operation> {
    exact(params, ["idempotencyKey", "id"]);
    const key = identifier(params["idempotencyKey"]);
    const id = identifier(params["id"]);
    const operation = await operations.begin(actor, "stop", key, JSON.stringify([id]), id);
    if (!operation.created) return publicOperation(operation);
    const parent = this.parent(actor);
    const child = this.own(parent, id);
    const label = child ? this.label(id) : metadataName(id);
    if (!child) return this.refuse(actor, parent, operations, operation, label, "not_found");
    operations.checkLease(actor);
    this.reviews.stop(id);
    this.note(parent, this.entry(operation, label));
    if (child.exited)
      return this.finish(actor, parent, operations, operation, label, "succeeded", id);
    if (this.host.starting?.(id))
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        new ControlError("conflict", "session-starting"),
      );
    try {
      await this.host.stop(id);
    } catch {
      // The stop may have reached the process; never report a definite failure.
      return this.finish(actor, parent, operations, operation, label, "indeterminate", id);
    }
    return this.finish(actor, parent, operations, operation, label, "succeeded", id);
  }

  protected async removeWorktree(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
  ): Promise<Operation> {
    exact(params, ["idempotencyKey", "worktreeId"]);
    const key = identifier(params["idempotencyKey"]);
    const worktreeId = identifier(params["worktreeId"]);
    const operation = await operations.begin(
      actor,
      "remove_worktree",
      key,
      JSON.stringify([worktreeId]),
      worktreeId,
      true,
    );
    if (!operation.created) return publicOperation(operation);
    const parent = this.parent(actor);
    const tree = parent.worktrees.get(worktreeId);
    const label = metadataName(tree?.branch ?? worktreeId);
    if (!tree) return this.refuse(actor, parent, operations, operation, label, "not_found");
    const running = this.host
      .terminals()
      .filter(
        (row) => row.repository === parent.repository && row.worktree === tree.path && !row.exited,
      );
    if (running.length > 0) {
      const owned = running.some((row) => this.own(parent, row.id)?.worktreeId === worktreeId);
      return this.refuse(
        actor,
        parent,
        operations,
        operation,
        label,
        new ControlError("conflict", owned ? "worktree-in-use" : undefined),
      );
    }
    // The removal owner checks closing sessions: it may only bypass that guard
    // to join an existing removal with the same checkout identity.
    this.note(parent, this.entry(operation, label));
    const abort = new AbortController();
    parent.aborts.add(abort);
    const outcome = { accepted: false };
    void (async () => {
      try {
        operations.checkLease(actor);
        const removed = await this.host.remove(
          parent.repository,
          tree.path,
          tree.identity,
          async (branch, changes, automatic = false, fileCount) => {
            if (abort.signal.aborted) return false;
            if (automatic) {
              outcome.accepted = true;
              const record = await operations.finish(
                actor,
                operation.operationId,
                "running",
                "intent",
              );
              this.note(parent, this.entry(record, label));
              return true;
            }
            outcome.accepted = false;
            this.note(
              parent,
              this.entry(await operations.reviewRemoval(actor, operation.operationId), label),
            );
            // Bind the answer to this actor, worktree and the dirty state shown to the human.
            const identity = createHash("sha256")
              .update(JSON.stringify([worktreeId, tree.identity, changes]))
              .digest("hex");
            const answer = operations.confirmation(
              actor,
              operation.operationId,
              identity,
              changes.startsWith("?? ") ? "untracked_files" : changes ? "dirty" : "user_declined",
            );
            const pr = this.host.forge?.read(parent.repository, tree.path);
            const answered = await this.host.dialog(
              {
                removal: {
                  group: JSON.stringify([actor.sessionId, actor.generation]),
                  item: {
                    id: operation.operationId,
                    branch: metadataName(branch),
                    path: this.host.worktreeLabel?.(tree.path) ?? tree.path,
                    changes,
                    ...(fileCount !== undefined ? { fileCount } : {}),
                    ...(pr ? { pullRequest: { number: pr.number, state: pr.state } } : {}),
                  },
                },
                title: "Remove worktrees?",
                accept: "Approve all",
              },
              operations.cancellation
                ? AbortSignal.any([abort.signal, operations.cancellation])
                : abort.signal,
            );
            const approved = answered && !abort.signal.aborted;
            const record = await answer(identity, approved);
            outcome.accepted = approved;
            this.note(parent, this.entry(record, label));
            return approved;
          },
          () => {
            operations.lookup(actor, { operationId: operation.operationId });
            if (abort.signal.aborted) throw new ControlError("forbidden");
          },
          async (pending) => {
            // Joining shares the existing consent, but still needs its own
            // durable effect state before deletion can proceed or be observed.
            outcome.accepted = !pending;
            const current = operations.lookup(actor, { operationId: operation.operationId });
            const record = pending
              ? await operations.reviewRemoval(actor, operation.operationId)
              : current.status === "running"
                ? current
                : await operations.finish(actor, operation.operationId, "running", "intent");
            this.note(parent, this.entry(record, label));
          },
        );
        if (removed) {
          parent.worktrees.delete(worktreeId);
          await this.finish(actor, parent, operations, operation, label, "succeeded", worktreeId);
        } else if (
          operations.lookup(actor, { operationId: operation.operationId }).status ===
          "pending_confirmation"
        ) {
          await this.finish(actor, parent, operations, operation, label, "declined", worktreeId);
        }
      } catch (error) {
        const reason: RemovalReason =
          error instanceof RemovalError
            ? error.reason
            : error instanceof ControlError && error.code === "conflict"
              ? "busy"
              : error instanceof ApplicationError
                ? (
                    {
                      "origin-auth": "git_failed",
                      "origin-host-key": "git_failed",
                      "origin-unreachable": "git_failed",
                      "timed-out": "git_failed",
                      "checkout-invalid": "git_failed",
                      "worktree-locked": "locked",
                      "worktree-missing": "not_found",
                      "worktree-main": "main_checkout",
                      "worktree-prunable": "prunable",
                      "worktree-removal-incomplete": "git_failed",
                      "preview-file-unreadable": "git_failed",
                      "preview-image-invalid": "git_failed",
                      "operation-failed": "git_failed",
                      "launch-cancel-incomplete": "git_failed",
                      "remote-host-unavailable": "git_failed",
                      "prune-unsafe": "git_failed",
                      "session-has-children": "git_failed",
                      "theme-selection-changed": "git_failed",
                      "bypass-default": "git_failed",
                      "pr-head-mismatch": "git_failed",
                      "agent-permission-conflict": "git_failed",
                      "agent-permission-acknowledgement": "git_failed",
                      "agent-permission-unavailable": "git_failed",
                      "settings-busy": "git_failed",
                      "preflight-installer-running": "git_failed",
                      "settings-edit-conflict": "git_failed",
                      "settings-lock-corrupt": "git_failed",
                      "settings-lock-unsupported": "git_failed",
                      "session-busy": "git_failed",
                      "session-running": "git_failed",
                      "session-remote-unreachable": "git_failed",
                    } as const
                  )[error.code]
                : "git_failed";
        const record = await operations
          .finish(
            actor,
            operation.operationId,
            error instanceof UncertainEffect ? "indeterminate" : "failed",
            reason,
          )
          .then((record) => {
            this.note(parent, this.entry(record, label));
            return record;
          })
          .catch(() => undefined);
        // Mirror revocation and persistence uncertainty in the visible history.
        if (!record)
          this.note(parent, {
            ...this.entry(operation, label),
            status:
              outcome.accepted || (error instanceof ControlError && error.code === "unavailable")
                ? "indeterminate"
                : "cancelled",
          });
      } finally {
        // Completion owns the presentation lifetime, even if the host leaves a
        // confirmation callback outstanding. Withdraw only this operation.
        abort.abort();
        parent.aborts.delete(abort);
        this.changed();
      }
    })();
    return publicOperation(operation);
  }
}
