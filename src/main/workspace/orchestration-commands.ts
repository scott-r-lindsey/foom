import type { CheckoutHold } from "./worktree-reservations";
import { checkoutBusy, worktreeReservation } from "./worktree-reservations";
import { HostAdmission } from "../../shared/host-pressure";
import { localResources } from "../setup/local-host";
import { canRestoreControl } from "./session-restore";
import type { ReviewSnapshot } from "../control/review-loops.d";
import { remoteAgentTarget } from "../terminals/remote-bootstrap";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { AgentEvidence } from "../../shared/agent-detection";
import type { AgentId, AgentLaunch } from "../../shared/agents";
import type { DispatcherLaunch, DispatcherLaunchLifecycle } from "../../shared/dispatcher";
import { LaunchFailure } from "../../shared/launch-failure";
import { ControlError } from "../../shared/control-validation";
import type { ConfirmWorkspace } from "../../shared/confirmation";
import type { ShellState } from "../../shared/desktop";
import type { VerdictAction } from "../../shared/evaluator";
import type { HookSignal } from "../../shared/hooks";
import type { WorkspaceTerminal } from "../../shared/workspace";
import { AGENTS } from "../agents/agent-list";
import { conversationId } from "../agents/conversation";
import { NoCommitsError } from "../worktree-outcome";
import { UncertainEffect } from "../worktree-creation-error";
import type {
  ExecutionEventsContext,
  OrchestrationCommandsContext,
} from "./workspace-capabilities";

const localAdmission = new HostAdmission();

export async function auditHuman(
  this: OrchestrationCommandsContext,
  action: string,
  id: string,
  target: string | null,
  status: string,
  operationId: string,
): Promise<void> {
  const entry = this.launched.get(id);
  await this.initializeControl();
  await (await this.control)?.audit?.human(
    action,
    id,
    entry?.repository ?? "",
    entry?.worktree ?? "",
    target ?? id,
    status,
    operationId,
  );
}

export function orchestrationView(
  this: OrchestrationCommandsContext,
  id: string,
): Pick<WorkspaceTerminal, "orchestration" | "handoff" | "review"> {
  let view = this.orchestration.view(id);
  const entry = this.launched.get(id);
  if (
    view?.role === "orchestrator" &&
    view.restoreOnResume &&
    !canRestoreControl(
      entry,
      this.agentReport?.agents.find((agent) => agent.id === entry?.agent),
    )
  )
    view = { role: view.role, active: view.active, children: view.children, history: view.history };
  const handoff = this.orchestration.handoffs.latest(id);
  const review = this.orchestration.reviews.view(id) ?? this.launched.get(id)?.review;
  return {
    ...(review ? { review } : {}),
    ...(view ? { orchestration: view } : {}),
    ...(handoff ? { handoff } : {}),
  };
}

export async function makeOrchestrator(
  this: OrchestrationCommandsContext,
  id: string,
  confirm: ConfirmWorkspace,
): Promise<void> {
  const running = () => {
    const entry = this.launched.get(id);
    if (
      !entry ||
      entry.agent === "shell" ||
      entry.sourceSession ||
      entry.config ||
      entry.remote ||
      this.sessions.isRestoring(id) ||
      this.executionOwner.view(id).exitCode !== undefined
    )
      throw new Error("Only a running agent session can orchestrate");
    if (this.checkoutHolds.busy(entry.worktree)) throw new Error("Shared review checkout is busy");
    const view = this.orchestration.view(id);
    if (view?.role === "child" && !view.takenOver) throw new Error("Take over this session first");
    return { entry, agent: entry.agent, active: view?.role === "orchestrator" && view.active };
  };
  const { entry, agent, active } = running();
  if (active) return;
  await this.initializeControl();
  const control = await this.control;
  if (!control) throw new Error("Control service unavailable");
  const captureIdentity = async () => {
    const repository = await this.deps.worktrees.launchIdentity(entry.repository, entry.repository);
    const worktree =
      entry.worktree === entry.repository
        ? repository
        : await this.deps.worktrees.launchIdentity(entry.repository, entry.worktree);
    return { repository, worktree };
  };
  const identity = await captureIdentity();
  this.orchestration.checkRecovery(id, identity);
  const report = await this.scanAgents(false);
  const restoreOnResume = canRestoreControl(
    entry,
    report.agents.find((item) => item.id === agent),
  );
  const current = this.orchestration.active(entry.repository);
  const replaced = current === undefined ? undefined : this.launched.get(current);
  const operationId = randomUUID();
  const action = current === undefined ? "make_orchestrator" : "transfer_orchestrator";
  await this.auditHuman(action, id, current ?? null, "pending_confirmation", operationId);
  const accepted = await confirm({
    kind: "orchestrator",
    approvalKey: JSON.stringify([id, identity, current, restoreOnResume]),
    ...(restoreOnResume ? { restoreOnResume: true } : {}),
    subject: `${basename(entry.repository)} · ${entry.branch ?? basename(entry.worktree)}`,
    agent,
    ...(replaced && replaced.agent !== "shell"
      ? {
          replacing: `${AGENTS.find((item) => item.id === replaced.agent)?.name ?? replaced.agent} on ${replaced.branch ?? "its checkout"}`,
        }
      : {}),
  });
  if (!accepted) {
    await this.auditHuman(action, id, current ?? null, "declined", operationId);
    return;
  }
  try {
    // The dialog took time: recheck everything it described.
    const currentIdentity = await captureIdentity();
    running();
    if (this.orchestration.active(entry.repository) !== current)
      throw new Error("The orchestrator changed. Try again.");
    if (
      identity.repository !== currentIdentity.repository ||
      identity.worktree !== currentIdentity.worktree
    )
      throw new Error("Repository identity changed before re-grant");
    this.orchestration.checkRecovery(id, identity);
    if (current !== undefined) await this.revokeOrchestrator(current);
    const slot = this.orchestration.reserve(entry.repository, id, restoreOnResume, identity);
    if ("existing" in slot) throw new Error("The orchestrator changed. Try again.");
    try {
      control.setRole(id, "orchestrator");
      slot.bind(id);
    } finally {
      slot.release();
    }
    await this.auditHuman(action, id, current ?? null, "succeeded", operationId);
  } catch (error) {
    await this.auditHuman(action, id, current ?? null, "indeterminate", operationId);
    throw error;
  }
}

export async function launchOrchestrator(
  this: OrchestrationCommandsContext,
  request: DispatcherLaunch,
  repository: { path: string; identity: string },
  verify: () => Promise<void>,
  active: () => void,
  lifecycle: DispatcherLaunchLifecycle,
  remote?: NonNullable<AgentLaunch["remoteOrchestrator"]> & { worktree: string },
): Promise<string> {
  const path = repository.path;
  return this.withRepository(path, async () => {
    await verify();
    const identity = await this.deps.worktrees.launchIdentity(path, path);
    if (identity !== repository.identity) throw new ControlError("conflict");
    if (!remote) {
      const report = await this.scanAgents(false);
      const agent = report.agents.find((entry) => entry.id === request.agent);
      if (!agent?.path || !agent.initialPrompt) throw new ControlError("unsupported");
    }
    active();
    const slot = this.orchestration.reserve(path, undefined, false, {
      repository: identity,
      worktree: identity,
    });
    if ("existing" in slot) throw new ControlError("conflict");
    let bindingId: string | undefined;
    try {
      const admission = remote
        ? undefined
        : await localAdmission.reserve(
            localResources,
            () =>
              [...this.launched.values()].filter(
                (row) =>
                  row.kind === "agent" &&
                  !row.dormant &&
                  !row.remote &&
                  this.executionOwner.view(row.id).exitCode === undefined,
              ).length,
          );
      try {
        active();
        const result = await this.launchAgent(
          {
            agent: request.agent,
            repository: path,
            worktree: remote?.worktree ?? path,
            cols: 80,
            rows: 24,
          },
          true,
          false,
          identity,
          undefined,
          {
            automated: true,
            terminalId: lifecycle.terminalId,
            ...(remote ? { remoteOrchestrator: remote } : {}),
            control: {
              role: "orchestrator",
              beforeBind: (id) => {
                lifecycle.binding(id);
                bindingId = id;
                slot.bind(id);
              },
            },
            prompt: request.prompt,
            pressure: () => {},
            beforeSpawn: () => {
              active();
              lifecycle.spawning();
            },
            prepareSpawn: verify,
          },
        );
        slot.bind(result.id);
        this.refresh();
        return result.id;
      } finally {
        admission?.release();
      }
    } catch (error) {
      if (bindingId !== undefined && slot.isCurrent()) this.orchestration.revoke(bindingId);
      throw error;
    } finally {
      slot.release();
    }
  });
}

export async function revokeOrchestrator(
  this: OrchestrationCommandsContext,
  id: string,
): Promise<void> {
  const view = this.orchestration.view(id);
  if (view?.role !== "orchestrator") return;
  const operationId = randomUUID();
  await this.auditHuman("revoke_orchestrator", id, id, "running", operationId);
  try {
    (await this.control)?.setRole(id, "agent");
  } finally {
    this.orchestration.revoke(id);
  }
  await this.auditHuman("revoke_orchestrator", id, id, "succeeded", operationId);
}

export async function createChildWorktree(
  this: OrchestrationCommandsContext,
  repository: string,
  branch: string,
): Promise<{ path: string; branch: string; identity: string }> {
  return this.withRepository(repository, async () => {
    const key = `${repository}\0${branch}`;
    if (
      this.busyWorktrees.has(key) ||
      checkoutBusy(this.checkoutHolds, this.launched.values(), key, undefined)
    )
      throw new Error("This worktree is busy");
    this.busyWorktrees.add(key);
    try {
      await this.deps.worktrees.validateBranch(repository, branch);
      try {
        const { path } = await this.deps.worktrees.createWorktree(repository, branch, {
          location: this.location,
          newBranch: true,
        });
        if (checkoutBusy(this.checkoutHolds, this.launched.values(), key, path))
          throw new Error("This worktree is busy");
        const identity = await this.deps.worktrees.launchIdentity(repository, path);
        return { path, branch, identity };
      } catch (error) {
        // Git may have added the checkout before a later step failed.
        const trees = await this.deps.worktrees.listWorktrees(repository).catch(() => undefined);
        if (!trees || trees.some((tree) => tree.branch === branch))
          throw new UncertainEffect(error instanceof NoCommitsError ? "no-commits" : undefined);
        throw error;
      } finally {
        this.refresh();
      }
    } finally {
      this.busyWorktrees.delete(key);
    }
  });
}

function checkoutLaunchConflict(): LaunchFailure {
  return new LaunchFailure("launch_failed", undefined, { cause: new ControlError("conflict") });
}

export async function launchChild(
  this: OrchestrationCommandsContext,
  parentId: string,
  repository: string,
  worktree: string,
  created: string,
  agent: AgentId,
  prompt: string | undefined,
  step?: {
    pressure?: AgentLaunch["pressure"];
    hiddenByOrchestrator?: true;
    selection?: AgentLaunch["selection"];
    resume?: { id: string; conversationId: string };
    loop?: AgentLaunch["loop"];
    snapshot?: ReviewSnapshot;
    authorId?: string;
    reviewer?: true;
    validateSnapshot?: () => Promise<void>;
    validate(): void;
  },
  remote?: AgentLaunch["remoteCheckout"],
  parentHold?: CheckoutHold,
): Promise<string> {
  return this.withRepository(repository, async () => {
    const hold = this.checkoutHolds.acquire(worktree, parentHold);
    if (!hold) throw checkoutLaunchConflict();
    try {
      const tree = remote
        ? { path: worktree, branch: remote.branch, bare: false, locked: false, prunable: false }
        : (await this.deps.worktrees.listWorktrees(repository)).find(
            (item) => item.path === worktree,
          );
      if (!tree || tree.bare || tree.locked || tree.prunable || tree.path === repository)
        throw new Error("Worktree is unavailable");
      const key = remote
        ? `${repository}\0${worktree}`
        : worktreeReservation(repository, worktree, tree.branch);
      if (
        this.busyWorktrees.has(key) ||
        checkoutBusy(this.checkoutHolds, this.launched.values(), key, worktree, hold)
      )
        throw checkoutLaunchConflict();
      this.busyWorktrees.add(key);
      try {
        // Only the checkout the orchestrator created, never a replacement at the same path.
        const identity =
          remote?.identity ?? (await this.deps.worktrees.launchIdentity(repository, worktree));
        if (identity !== created) throw checkoutLaunchConflict();
        step?.validate();
        const replacement = step?.resume;
        const isRemote = remote || remoteAgentTarget(process.argv, worktree);
        const admission = isRemote
          ? undefined
          : await localAdmission.reserve(
              localResources,
              () =>
                [...this.launched.values()].filter(
                  (row) =>
                    row.kind === "agent" &&
                    !row.dormant &&
                    !row.remote &&
                    this.executionOwner.view(row.id).exitCode === undefined,
                ).length,
            );
        if (admission) step?.pressure?.(admission.pressure);
        try {
          if (replacement) {
            const old = this.launched.get(replacement.id);
            if (old?.remote && !remote && !remoteAgentTarget(process.argv, worktree))
              throw new Error("Remote mapping is required to resume this child");
            if (!old || this.executionOwner.view(old.id).exitCode === undefined)
              throw new Error("Author is still running");
            await this.queues.get(old.id);
            if (!old.dormant) await this.deps.terminals.kill(old.id);
            old.dormant = true;
            this.executionOwner.reset(old.id);
            this.deps.verdicts.forget(old.id);
          }
          const launched = await this.launchAgent(
            {
              agent,
              repository,
              worktree,
              cols: 80,
              rows: 24,
            },
            false,
            step?.authorId !== undefined,
            identity,
            replacement,
            {
              ...(step?.hiddenByOrchestrator ? { hiddenByOrchestrator: true } : {}),
              ...(step?.selection ? { selection: step.selection } : {}),
              ...(step?.reviewer ? { reviewer: true } : {}),
              ...(step?.validateSnapshot ? { prepareSpawn: step.validateSnapshot } : {}),
              ...(remote ? { remoteCheckout: remote } : {}),
              pressure: step?.pressure ?? (() => {}),
              control: { parentId },
              prompt: prompt ?? "Await your assigned task.",
              ...(step
                ? {
                    beforeSpawn: () => {
                      step.validate();
                    },
                    ...(step.loop ? { loop: step.loop } : {}),
                  }
                : {}),
            },
            hold,
          );
          return launched.id;
        } catch (error) {
          if (replacement) this.executionOwner.markExited(replacement.id, -1);
          this.refresh();
          throw error;
        } finally {
          admission?.release();
        }
      } finally {
        this.busyWorktrees.delete(key);
      }
    } finally {
      hold.release();
    }
  });
}

export function enqueue(
  this: ExecutionEventsContext,
  id: string,
  work: () => Promise<void>,
): Promise<void> {
  const previous = this.queues.get(id) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      if (this.executionOwner.has(id) && !this.closed) await work();
    })
    .catch((error: unknown) => {
      console.error("Unable to evaluate terminal:", error);
    });
  this.queues.set(id, next);
  void next.then(() => {
    if (this.queues.get(id) === next) this.queues.delete(id);
  });
  return next;
}

export function foreground(this: ExecutionEventsContext, id: string, name: string): void {
  this.executionOwner.foreground(id, name);
}

export function shellState(this: ExecutionEventsContext, id: string, state: ShellState): void {
  this.executionOwner.shellState(id, state);
}

export function output(this: ExecutionEventsContext, id: string): void {
  this.probes?.output(id);
  this.executionOwner.output(id);
}

export function evidence(
  this: ExecutionEventsContext,
  id: string,
  evidence: AgentEvidence,
  initial = false,
): Promise<void> {
  if (this.probeIds.has(id) || this.launched.get(id)?.probe)
    return this.probes?.quiet(id) ?? Promise.resolve();
  return this.executionOwner.evidence(id, evidence, initial);
}

export function quiet(this: ExecutionEventsContext, id: string): Promise<void> {
  if (this.probeIds.has(id) || this.launched.get(id)?.probe)
    return this.probes?.quiet(id) ?? Promise.resolve();
  return this.executionOwner.quiet(id);
}

export function hook(this: ExecutionEventsContext, signal: HookSignal): Promise<void> {
  const id = this.hookKeys.get(signal.terminalId);
  if (!id) return Promise.resolve();
  const entry = this.launched.get(id);
  if (
    entry &&
    conversationId(signal.conversationId) &&
    entry.conversationId !== signal.conversationId
  ) {
    entry.conversationId = signal.conversationId;
    this.persist();
    this.deps.onChange?.();
  }
  return this.executionOwner.hook(id, signal);
}

export function exited(this: ExecutionEventsContext, id: string, code: number): Promise<void> {
  return this.lifecycle.exited(id, code);
}

export function removed(this: ExecutionEventsContext, id: string): void {
  this.probeIds.delete(id);
  this.checkoutHolds.releaseReview(id);
  this.lifecycle.removed(id);
  this.orchestration.removed(id);
  this.launched.delete(id);
  this.persist();
  this.executionOwner.removed(id);
  this.refresh();
}

export function input(this: ExecutionEventsContext, id: string): void {
  this.probes?.input(id);
  this.executionOwner.input(id);
}

export function feedback(
  this: ExecutionEventsContext,
  id: string,
  verdictId: string | null,
  action: VerdictAction,
): Promise<void> {
  if (verdictId === null && action === "dismissed") {
    const state = this.executionOwner.currentState(id);
    const role = this.orchestration.view(id);
    // The click may focus the parent and acknowledge its reminder before this
    // request arrives. Repeating that acknowledgment must still succeed.
    if (
      state?.signal === "orchestration:unread" ||
      (state?.state !== "needs_input" && role?.role === "orchestrator" && role.active)
    ) {
      this.focusOrchestrator(id);
      return Promise.resolve();
    }
  }
  const token = this.configTokens.get(id);
  if (
    token &&
    verdictId === null &&
    this.probes?.waitingAt(token) !== undefined &&
    this.executionOwner.currentState(id)?.state !== "needs_input"
  ) {
    if (action !== "ignored") this.probes.dismiss(token);
    return Promise.resolve();
  }
  return this.executionOwner.feedback(id, verdictId, action);
}
