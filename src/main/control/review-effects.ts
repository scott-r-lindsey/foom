import { LaunchFailure, ReviewChecksPending } from "../../shared/launch-failure";
import { randomUUID } from "node:crypto";
import { ControlError } from "../../shared/control-validation";
import type { Operations } from "./operations";
import type { Operation, Principal } from "./types";
import type { ChildPlacement, OrchestrationHost } from "./orchestration.d";
import type { AuthorizedChild, ReviewAuthority } from "./orchestration-automation.d";
import type { ReviewLoops } from "./review-loops";
import type { ReviewSnapshot } from "./review-loops.d";

/** Durable review effects; ReviewLoops alone owns phases and evidence decisions. */
export class ReviewEffects {
  private readonly runs = new Map<
    string,
    { actor: Principal; operations: Operations; placement: ChildPlacement }
  >();

  constructor(
    private readonly authority: ReviewAuthority,
    private readonly host: Pick<
      OrchestrationHost,
      | "reviewSnapshot"
      | "stop"
      | "launch"
      | "terminals"
      | "bypassDefaults"
      | "saveHandoffs"
      | "place"
    >,
    private readonly reviews: () => Pick<ReviewLoops, "view" | "reviewReady" | "attach" | "stop">,
    private readonly record: (
      id: string,
      event: string,
      content: unknown,
    ) => Promise<void> = async () => {},
  ) {}

  bind(
    id: string,
    actor: Principal,
    operations: Operations,
    placement: ChildPlacement = "board",
  ): void {
    this.runs.set(id, { actor, operations, placement });
  }

  removed(id: string): void {
    this.runs.delete(id);
  }

  dispose(): void {
    for (const id of this.runs.keys()) this.reviews().stop(id);
  }

  async snapshot(id: string): Promise<ReviewSnapshot> {
    const run = this.runs.get(id);
    if (!run) throw new ControlError("forbidden");
    const owned = this.authority.authorize(run.actor, id);
    if (!owned.tree || !this.host.reviewSnapshot) throw new ControlError("unavailable");
    return this.host.reviewSnapshot(owned.repository, owned.tree.path, owned.tree.identity);
  }

  async stop(
    id: string,
    validate: (snapshot: ReviewSnapshot) => boolean,
  ): Promise<"stopped" | "changed" | "exited"> {
    const state = this.reviews().view(id);
    const run = state && this.runs.get(state.authorId);
    if (!run) throw new ControlError("forbidden");
    const { actor, operations } = run;
    const owned = this.authority.authorize(actor, id);
    const operation = await operations.begin(
      actor,
      "stop",
      `review-stop-${randomUUID()}`,
      JSON.stringify([id]),
      id,
    );
    try {
      const snapshot = await this.snapshot(state.authorId);
      operations.lookup(actor, { operationId: operation.operationId });
      owned.validate();
      const current = this.reviews().view(id);
      if (current?.phase !== state.phase || current.round !== state.round)
        throw new ControlError("conflict");
      if (!validate(snapshot)) {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "cancelled",
          "completed",
          id,
        );
        owned.note(record);
        return "changed";
      }
      // Unlike a human/parent stop, this validated completion preserves the loop.
      const signaled = await this.host.stop(id);
      await this.finish(owned, actor, operations, operation, "succeeded", id);
      return signaled ? "stopped" : "exited";
    } catch (error) {
      await this.finish(owned, actor, operations, operation, "indeterminate").catch(
        () => undefined,
      );
      throw error;
    }
  }

  async step(
    authorId: string,
    reviewer: boolean,
    prompt: string,
    snapshot?: ReviewSnapshot,
  ): Promise<string | undefined> {
    const run = this.runs.get(authorId);
    if (!run) throw new ControlError("forbidden");
    const { actor, operations } = run;
    const owned = this.authority.authorize(actor, authorId);
    const tree = owned.tree;
    const state = this.reviews().view(authorId);
    const author = this.host.terminals().find((row) => row.id === authorId);
    if (!tree || !author || !state) throw new ControlError("not_found");
    if (!this.authority.capacity(actor)) return undefined;
    const agent = reviewer ? state.agent : author.agent;
    let operation: Operation | undefined;
    const validate = () => {
      if (operation) operations.lookup(actor, { operationId: operation.operationId });
      owned.validate();
      const ready = this.reviews().reviewReady(authorId);
      if (ready === false) throw new ControlError("conflict");
      const current = this.reviews().view(authorId);
      if (current?.phase !== state.phase || current.round !== state.round)
        throw new ControlError("conflict");
      if (this.host.bypassDefaults?.(agent))
        throw new ControlError("bypass_default", undefined, undefined, agent);
      if (
        this.host
          .terminals()
          .some(
            (row) =>
              row.worktree === tree.path &&
              !row.exited &&
              !(row.id === authorId && row.dormant && !reviewer),
          )
      )
        throw new ControlError("conflict");
      return ready;
    };
    if (!validate()) return undefined;
    const validateLaunch = () => {
      if (!validate()) throw new ReviewChecksPending();
    };
    const reservation = this.authority.reserve(actor, authorId);
    if (!reservation) return undefined;
    try {
      operation = await operations.begin(
        actor,
        "launch",
        `review-${randomUUID()}`,
        JSON.stringify([authorId, state.round, reviewer]),
        authorId,
      );
      await this.host.saveHandoffs?.();
      const id = await this.authority.withCheckout(tree.path, () => {
        validateLaunch();
        const resume = reviewer
          ? undefined
          : { id: authorId, conversationId: author.conversationId ?? "" };
        if (!reviewer) {
          reservation.exited(false);
          this.authority.resumed(authorId);
        }
        return this.host.launch(
          actor.terminalId,
          owned.repository,
          tree.path,
          tree.identity,
          agent,
          prompt,
          {
            ...(resume ? { resume } : {}),
            ...(reviewer ? { reviewer: true } : {}),
            ...(reviewer && run.placement === "orchestrator-sidebar"
              ? { hiddenByOrchestrator: true }
              : {}),
            selection: reviewer
              ? {
                  ...(state.model === undefined ? {} : { model: state.model }),
                  ...(state.effort === undefined ? {} : { effort: state.effort }),
                }
              : author.selection,
            loop: state,
            ...(snapshot ? { snapshot } : {}),
            validate: validateLaunch,
          },
        );
      });
      reservation.attach(id, reviewer);
      this.reviews().attach(id, authorId);
      await this.record(id, reviewer ? "launch" : "prompt", { prompt, automatic: true });
      const current = this.reviews().view(authorId);
      const cancelled =
        !owned.active() || current?.phase !== state.phase || current.round !== state.round;
      if (cancelled) await this.host.stop(id);
      this.authority.changed();
      if (reviewer && !cancelled && run.placement === "board")
        this.host.place?.(id, actor.terminalId);
      await this.finish(owned, actor, operations, operation, "succeeded", id);
      return id;
    } catch (error) {
      if (!reviewer) reservation.exited(true);
      if (operation && error instanceof ReviewChecksPending) {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "cancelled",
          "completed",
          null,
        );
        owned.note(record);
        return undefined;
      }
      if (operation && error instanceof ControlError && error.code === "bypass_default") {
        const record = await operations.finish(actor, operation.operationId, "failed", error.code);
        owned.note(record);
        throw error;
      }
      if (operation && error instanceof LaunchFailure && error.reason === "host_busy") {
        const record = await operations.finish(
          actor,
          operation.operationId,
          "failed",
          "host_busy",
          null,
          undefined,
          error.pressure,
        );
        owned.note(record);
        throw error;
      }
      if (operation)
        await this.finish(owned, actor, operations, operation, "indeterminate").catch(
          () => undefined,
        );
      throw error;
    } finally {
      reservation.release();
      this.authority.released();
    }
  }

  private async finish(
    owned: AuthorizedChild,
    actor: Principal,
    operations: Operations,
    operation: Operation,
    status: "succeeded" | "indeterminate",
    resultId: string | null = null,
  ): Promise<void> {
    const record = await operations.finish(
      actor,
      operation.operationId,
      status,
      status === "succeeded" ? "completed" : "uncertain",
      resultId,
    );
    owned.note(record);
  }
}
