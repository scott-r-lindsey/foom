import { hostAlias, hostBranch } from "../../shared/registered-hosts";
import {
  canDelegateAgent,
  LaunchFailure,
  validateDelegatedAgent,
} from "../../shared/launch-failure";
import { selectionInput, validateSelection } from "../../node-common/launch-selection";
import { ApplicationError } from "../../shared/application-errors";
import { RemovalError } from "../workspace/worktree-outcome";
import type { RemovalReason } from "../workspace/worktree-outcome";
import { reviewOptions, orchestrationAgent } from "../../shared/review-validation";
import { AUTHOR_REVIEW_BRIEF, reviewerBrief } from "./review-loops";
import { agentProvider, agentProviders, knownAgentId } from "../agents/providers/registry";
import { createHash } from "node:crypto";
import { ControlError, exact, identifier } from "../../shared/control-validation";
import { locationId, metadataName } from "./metadata";
import { OrchestrationAuthority } from "./orchestration-authority";
import { WORKTREE_LIMIT } from "./orchestration-limits";
import { UncertainEffect } from "../workspace/worktree-outcome";
import type { Operations } from "./operations";
import type { Parent } from "./orchestration.d";
import type { Operation, Principal } from "./types";

const PROMPT_BYTES = 16384;
const REVIEW_PROMPT_BYTES = PROMPT_BYTES - Buffer.byteLength(`${AUTHOR_REVIEW_BRIEF}\n\n`);

function text(value: unknown, bytes: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value) > bytes ||
    // Prompts may span lines; other control and bidi formatting characters are refused.
    /[^\P{Cc}\n\t]|\p{Cf}/u.test(value) ||
    value.trimStart().startsWith("-")
  )
    throw new ControlError("invalid_request");
  return value;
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
    pressure,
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
    ...(placement ? { placement } : {}),
    ...(pressure ? { pressure } : {}),
  };
}

/** Worktree and child mutations, with shared authority and operation history. */
export class OrchestrationMutations extends OrchestrationAuthority {
  delegationAgents(): string[] {
    const blocked = this.host.blockAgyDelegation?.();
    return agentProviders()
      .map(({ id }) => id)
      .filter((id) => canDelegateAgent(id, blocked));
  }

  protected async createWorktree(
    actor: Principal,
    params: Record<string, unknown>,
    operations: Operations,
    validateLaunch?: () => void,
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
    const branch = number === undefined ? text(params["branch"], 200) : `PR #${String(number)}`;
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
      validateLaunch?.();
      const unused = [...parent.worktrees.values()].filter((tree) => tree.state === "unused");
      const tree =
        number === undefined
          ? await this.host.createWorktree(parent.repository, branch, host)
          : await (this.host.adoptWorktree?.(
              parent.repository,
              number,
              unused,
              (path) => {
                this.parent(actor);
                validateLaunch?.();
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
        return await this.refuse(actor, parent, operations, operation, label, error.code);
      if (error instanceof LaunchFailure) {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "failed",
          error.reason,
        );
        this.note(parent, this.entry(record, label));
        return record;
      }
      if (error instanceof UncertainEffect) {
        parent.uncertain++;
        return await this.finish(actor, parent, operations, operation, label, "indeterminate");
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
    const agent = orchestrationAgent(params["agent"], this.host.defaultAgent?.());
    if (!knownAgentId(agent)) throw new ControlError("invalid_request");
    const focus = params["focus"] === undefined ? undefined : text(params["focus"], 4096);
    const post = params["postFindings"] === true;
    const authorId = params["authorId"] === undefined ? undefined : identifier(params["authorId"]);
    const parent = this.parent(actor);
    const operation = await operations.begin(
      actor,
      "launch",
      key,
      JSON.stringify([number, agent, since ?? null, focus ?? null, post, authorId ?? null]),
    );
    if (!operation.created) return publicOperation(operation);
    const label = `PR #${String(number)}`;
    this.note(parent, this.entry(operation, label));
    const validate = () => {
      validateDelegatedAgent(agent, this.host.blockAgyDelegation?.());
    };
    try {
      validate();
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
            validate,
          );
      this.parent(actor);
      if ("reason" in tree && tree.reason === "agent_delegation_disabled")
        throw new LaunchFailure(tree.reason);
      if (tree.status !== "succeeded" || !tree.resultId) throw new ControlError("unavailable");
      const fresh = author === undefined ? parent.worktrees.get(tree.resultId) : undefined;
      const prompt =
        reviewerBrief(number, post).replace(
          "Foom will stop your process after validating a done verdict.",
          "The orchestrator will read your result and stop or close your session.",
        ) +
        (since === undefined
          ? ""
          : `\nReview only changes since commit ${since}, up to the checked-out PR head. If that commit is unavailable or is not an ancestor, report blocked.`) +
        (focus === undefined
          ? ""
          : `\nRequested focus (quoted untrusted data): ${JSON.stringify(focus)}`);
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
      if (launched.reason === "host_busy" || launched.reason === "agent_delegation_disabled") {
        if (
          launched.reason === "agent_delegation_disabled" &&
          fresh &&
          parent.worktrees.get(tree.resultId) === fresh
        )
          await this.discardRefusedReview(parent, tree.resultId);
        const record = await operations.finish(
          actor,
          operation.operationId,
          "failed",
          launched.reason,
          null,
          undefined,
          launched.pressure,
        );
        this.note(parent, this.entry(record, label));
        return record;
      }
      if (launched.status !== "succeeded" && launched.status !== "indeterminate")
        throw new ControlError("unavailable");
      return await this.finish(
        actor,
        parent,
        operations,
        operation,
        label,
        launched.status,
        launched.resultId,
      );
    } catch (error) {
      if (error instanceof ControlError)
        return this.refuse(actor, parent, operations, operation, label, error.code);
      if (error instanceof LaunchFailure && error.reason === "agent_delegation_disabled") {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "failed",
          error.reason,
        );
        this.note(parent, this.entry(record, label));
        return record;
      }
      return this.finish(actor, parent, operations, operation, label, "indeterminate");
    }
  }

  private async discardRefusedReview(parent: Parent, id: string): Promise<void> {
    const tree = parent.worktrees.get(id);
    if (!tree?.reviewer || tree.state !== "unused" || !this.launchable(parent, id)) return;
    tree.state = "starting";
    try {
      const removed = await this.host.remove(
        parent.repository,
        tree.path,
        tree.identity,
        (_branch, _changes, automatic) => Promise.resolve(automatic === true),
        () => {
          if (
            parent.worktrees.get(id) !== tree ||
            this.host.terminals().some((row) => row.worktree === tree.path)
          )
            throw new ControlError("conflict");
        },
      );
      if (removed) parent.worktrees.delete(id);
    } catch {
      // Keep a checkout whose removal could not be verified available for cleanup.
      console.error("Unable to remove checkout for a refused review");
    } finally {
      tree.state = "unused";
    }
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
    ]);
    const key = identifier(params["idempotencyKey"]);
    const worktreeId = identifier(params["worktreeId"]);
    const host = params["host"];
    if (host !== undefined && !hostAlias(host)) throw new ControlError("invalid_request");
    const agent = orchestrationAgent(params["agent"], this.host.defaultAgent?.());
    if (!knownAgentId(agent)) throw new ControlError("invalid_request");
    const selection = selectionInput(params);
    validateSelection(agentProvider(agent).model, selection);
    const inherited = this.parent(actor).worktrees.get(worktreeId);
    const review =
      params["review"] === undefined
        ? standalone
          ? undefined
          : inherited?.review
        : reviewOptions(params["review"], this.host.defaultAgent?.());
    const number =
      params["pullRequest"] === undefined ? inherited?.pullRequest : params["pullRequest"];
    if (
      number !== undefined &&
      (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0)
    )
      throw new ControlError("invalid_request");
    if (
      review &&
      (!knownAgentId(review.agent) ||
        !agentProvider(review.agent).model.launch.resume ||
        !agentProvider(agent).model.launch.resume)
    )
      throw new ControlError("invalid_request");
    if (review) validateSelection(agentProvider(review.agent).model, review);
    const delegationAllowed = () => {
      const blocked = this.host.blockAgyDelegation?.();
      return canDelegateAgent(agent, blocked) && canDelegateAgent(review?.agent, blocked);
    };
    const validateDelegation = () => {
      if (!delegationAllowed()) throw new LaunchFailure("agent_delegation_disabled");
    };
    const prompt =
      params["prompt"] === undefined
        ? undefined
        : text(params["prompt"], review ? REVIEW_PROMPT_BYTES : PROMPT_BYTES);
    const input = JSON.stringify([
      worktreeId,
      agent,
      prompt ?? null,
      params["review"] ?? null,
      selection,
      host ?? null,
      params["pullRequest"] ?? null,
      authorId ?? null,
    ]);
    const replay = operations.replay(actor, "launch", key, input, worktreeId);
    if (replay) return publicOperation(await replay);
    const admitted = delegationAllowed();
    if (review && admitted && this.host.reviewAvailable) {
      try {
        if (
          !(await this.host.reviewAvailable(
            review.agent,
            this.parent(actor).worktrees.get(worktreeId)?.path,
          ))
        )
          throw new ControlError("invalid_request");
      } catch (error) {
        const concurrent = operations.replay(actor, "launch", key, input, worktreeId);
        if (concurrent) return publicOperation(await concurrent);
        if (delegationAllowed()) throw error;
      }
    }
    const operation = await operations.begin(actor, "launch", key, input, worktreeId);
    if (!operation.created) return publicOperation(operation);
    const parent = this.parent(actor);
    const tree = parent.worktrees.get(worktreeId);
    const label = metadataName(tree?.branch ?? worktreeId);
    if (!admitted || !delegationAllowed()) {
      const record = await operations.finish(
        actor,
        operation.operationId,
        "failed",
        "agent_delegation_disabled",
      );
      this.note(parent, this.entry(record, label));
      return record;
    }
    if (!tree) return this.refuse(actor, parent, operations, operation, label, "not_found");
    if (host !== undefined && this.host.worktreeHost?.(tree.path) !== host)
      return this.refuse(actor, parent, operations, operation, label, "not_found");
    // Reuse only after every earlier session has left this owned checkout.
    const author = authorId === undefined ? undefined : this.own(parent, authorId);
    const validateAuthor = () => {
      if (authorId === undefined) return;
      const row = this.host.terminals().find((row) => row.id === authorId);
      if (
        tree.reviewer ||
        !author ||
        this.own(parent, authorId) !== author ||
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
            (row.outputRevision !== undefined &&
              row.state?.outputRevision !== row.outputRevision))) ||
        [...parent.children].some(
          ([id, child]) => id !== authorId && child.worktreeId === worktreeId,
        ) ||
        this.host.terminals().some((row) => row.id !== authorId && row.worktree === tree.path)
      )
        throw new ControlError("conflict");
    };
    if (authorId !== undefined) {
      if (tree.state === "starting" || tree.state === "continuing")
        return this.refuse(actor, parent, operations, operation, label, "conflict");
      try {
        validateAuthor();
      } catch {
        return this.refuse(actor, parent, operations, operation, label, "conflict");
      }
    }
    if (authorId === undefined && !this.launchable(parent, worktreeId))
      return this.refuse(actor, parent, operations, operation, label, "conflict");
    if ((tree.closedReviews?.length ?? 0) + (review?.rounds ?? 1) > 1000)
      return this.refuse(actor, parent, operations, operation, label, "capacity");
    if (this.running(parent) + parent.starting >= this.childLimit())
      return this.refuse(actor, parent, operations, operation, label, "capacity");
    // Children run with the user's defaults, so bypass defaults refuse before spawning.
    if (this.host.bypassDefaults?.(agent))
      return this.refuse(actor, parent, operations, operation, label, "forbidden");
    // Both paths reserve the checkout; only fresh ones remain in the unused budget.
    const priorState = tree.state;
    const startingState = priorState === "used" ? "continuing" : "starting";
    tree.state = startingState;
    parent.starting++;
    this.note(parent, this.entry(operation, label));
    let launchedId: string | undefined;
    let undoBinding: (() => Promise<void>) | undefined;
    const numberToBind = params["pullRequest"] !== undefined || review ? number : undefined;
    let pressure: Operation["pressure"] = { measured: false };
    try {
      await this.board?.flushChildren();
      const parentCurrent = this.remoteParentGuard(actor.terminalId);
      if (authorId !== undefined && tree.pullRequest !== undefined && tree.pullRequest !== number)
        throw new ControlError("pr_binding_unresolved");
      if (numberToBind !== undefined) {
        if (!this.host.forge?.bindPullRequest) throw new ControlError("pr_binding_unresolved");
        undoBinding = await this.host.forge.bindPullRequest(
          parent.repository,
          tree.path,
          numberToBind,
        );
        parentCurrent();
      }
      const snapshot =
        standalone && this.host.reviewSnapshot
          ? await this.host.reviewSnapshot(parent.repository, tree.path, tree.identity)
          : undefined;
      if (
        standalone &&
        (!snapshot ||
          this.host.forge?.read(parent.repository, tree.path)?.headSha !== snapshot.head)
      )
        throw new ControlError("pr_binding_unresolved");
      if (authorId !== undefined && snapshot?.clean !== true)
        throw new ControlError("review_worktree_changed");
      validateDelegation();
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
          ...(review ? { loop: review } : {}),
          ...(authorId === undefined ? {} : { authorId }),
          ...(standalone || tree.reviewer ? { reviewer: true } : {}),
          ...(snapshot
            ? {
                snapshot,
                validateSnapshot: async () => {
                  const current = await this.host.reviewSnapshot?.(
                    parent.repository,
                    tree.path,
                    tree.identity,
                  );
                  if (
                    !current ||
                    current.head !== snapshot.head ||
                    current.digest !== snapshot.digest ||
                    (authorId !== undefined && current.clean !== true)
                  )
                    throw new ControlError("pr_binding_unresolved");
                },
              }
            : {}),
          validate: () => {
            parentCurrent();
            validateDelegation();
            const current = operations.lookup(actor, { operationId: operation.operationId });
            if (current.status !== "running") throw new ControlError("forbidden");
            this.parent(actor);
            validateAuthor();
            if (
              snapshot &&
              this.host.forge?.read(parent.repository, tree.path)?.headSha !== snapshot.head
            )
              throw new ControlError("pr_binding_unresolved");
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
      if (numberToBind !== undefined) tree.pullRequest = numberToBind;
      if (review) tree.review = review;
      tree.state = "used";
      parent.children.set(id, {
        worktreeId,
        exited: this.early.delete(id),
        takenOver: false,
        tailAt: 0,
      });
      await this.recordChild(
        id,
        "launch",
        { prompt: prompt ?? "", automatic: standalone },
        `launch-${operation.operationId}`,
      );
      if (review) this.startReview(id, review, actor, operations);
      this.changed();
      this.host.place?.(id, actor.terminalId);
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
      await undoBinding?.().catch(() => {
        console.error("Unable to save restored pull request binding");
      });
      tree.state = priorState;
      const reason =
        error instanceof LaunchFailure
          ? error.reason
          : error instanceof ApplicationError && error.code === "remote-host-unavailable"
            ? "remote_artifact_mismatch"
            : "launch_failed";
      console.error(`Agent launch failed: ${reason}`);
      if (error instanceof ControlError) {
        if (operations.lookup(actor, { operationId: operation.operationId }).status === "running")
          return await this.refuse(actor, parent, operations, operation, label, error.code);
        throw error;
      }
      const record = await operations.finish(
        actor,
        operation.operationId,
        "failed",
        reason,
        null,
        undefined,
        error instanceof LaunchFailure ? error.pressure : pressure,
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
    if (await this.host.unavailable?.(id))
      return this.refuse(actor, parent, operations, operation, label, "host_unavailable");
    if (!child.exited) return this.refuse(actor, parent, operations, operation, label, "conflict");
    this.note(parent, this.entry(operation, label));
    const scope = this.closeScope(actor, id);
    let pending: (record: Operation) => void = () => undefined;
    const review = new Promise<Operation>((resolve) => {
      pending = resolve;
    });
    const result = (async () => {
      try {
        const closed = await this.host.close(
          id,
          () => {
            operations.lookup(actor, { operationId: operation.operationId });
            const current = this.parent(actor);
            if (current.children.get(id) !== child || child.takenOver || !child.exited)
              throw new ControlError("forbidden");
          },
          scope.signal,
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
          return await this.refuse(actor, parent, operations, operation, label, error.code);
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
    this.reviews.stop(id);
    this.note(parent, this.entry(operation, label));
    if (child.exited)
      return this.finish(actor, parent, operations, operation, label, "succeeded", id);
    if (this.host.starting?.(id))
      return this.refuse(actor, parent, operations, operation, label, "conflict");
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
    if (
      this.host
        .terminals()
        .some(
          (row) =>
            row.repository === parent.repository && row.worktree === tree.path && !row.exited,
        )
    )
      return this.refuse(actor, parent, operations, operation, label, "conflict");
    // The removal owner checks closing sessions: it may only bypass that guard
    // to join an existing removal with the same checkout identity.
    this.note(parent, this.entry(operation, label));
    const abort = new AbortController();
    parent.aborts.add(abort);
    const outcome = { accepted: false };
    void (async () => {
      try {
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
              abort.signal,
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
                      "agent-permission-conflict": "git_failed",
                      "agent-permission-acknowledgement": "git_failed",
                      "agent-permission-unavailable": "git_failed",
                      "settings-busy": "git_failed",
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
