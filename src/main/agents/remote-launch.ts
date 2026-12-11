import type { AgentPermissionLevel } from "../../shared/agent-permissions";
import { imagePasteRecipient } from "../../shared/image-paste";
import { randomUUID } from "node:crypto";
import type { AgentLaunch, AgentLaunched, HookHealthState } from "../../shared/agents";
import type { HookSignal } from "../../shared/hooks";
import type { V2HookRuntime } from "../../shared/v2-hooks";
import type { TerminalSpec } from "../../shared/desktop";
import type { RemoteAgentReady } from "../../shared/remote-agent";
import type { ControlLaunch } from "../control-launch";
import type { remoteAgentTarget } from "../terminals/remote-bootstrap";
import { agentProvider } from "./providers/registry";
import { V2ExecutionHooks } from "./providers/v2-health";

export interface RemoteHooks {
  bind: (key: string, id: string, runtime: V2HookRuntime) => void;
  signal: (signal: HookSignal) => void | Promise<void>;
  revoke: (key: string) => void;
}
/** A remote launch keeps all hub credentials and terminal identities in main. */
export async function launchRemoteChild(
  request: AgentLaunch,
  mapping: NonNullable<ReturnType<typeof remoteAgentTarget>>,
  defaults: readonly string[],
  hooks: boolean,
  terminals: { create(spec: TerminalSpec): string | Promise<string> },
  control: ControlLaunch,
  validate: () => Promise<void>,
  observer?: RemoteHooks,
  permission?: { level: AgentPermissionLevel | undefined; validate(): void },
): Promise<{ result: AgentLaunched; dispose(): void }> {
  const parentId =
    request.control && "parentId" in request.control ? request.control.parentId : undefined;
  const orchestratorOrigin = request.remoteOrchestrator?.origin;
  if ((!parentId && !orchestratorOrigin) || !control.remoteCall)
    throw new Error("Remote phase 2 requires a local-orchestrator-owned child");
  if (!request.beforeSpawn) throw new Error("Remote parent authority is unavailable");
  const beforeSpawn = request.beforeSpawn;
  const provider = agentProvider(request.agent);
  if (provider.origin !== "bundled") throw new Error("Remote phase 2 requires a bundled agent");
  const id = request.terminalId ?? randomUUID();
  const key = randomUUID();
  let ready: RemoteAgentReady | undefined;
  let health: HookHealthState = "not-reviewed";
  const channels = new Map<string, unknown>();
  const runtime = new V2ExecutionHooks(provider.model, channels, {
    get: () => health,
    begin: () => 1,
    set: (state) => {
      health = state;
    },
    flush: () => Promise.resolve(),
  });
  let active = true;
  const live = () => active;
  let bound = false;
  let authorized = request.reattach === true;
  let prepared = false;
  const pending: HookSignal[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let conversation = request.conversationId;
  const dispose = () => {
    if (!live()) return;
    active = false;
    clearTimeout(timer);
    pending.length = 0;
    observer?.revoke(key);
    control.dispose();
  };
  try {
    await validate();
    const serialized = JSON.stringify({
      repository: mapping.repository,
      worktree: mapping.worktree,
      defaults,
      prompt: request.prompt,
      conversationId: request.conversationId,
    });
    if (serialized.includes(id) || (parentId && serialized.includes(parentId)))
      throw new Error("Remote launch data contains a hub terminal identity");
    const spec: TerminalSpec = {
      imagePaste: imagePasteRecipient(request.agent),
      id,
      command: `ssh ${mapping.target.host}`,
      args: [],
      cwd: request.worktree,
      cols: request.cols,
      rows: request.rows,
      env: {},
      remote: {
        ...mapping.target,
        ...(request.reattach ? { reattach: true } : {}),
        context: {
          repository: orchestratorOrigin ? mapping.repository : request.repository,
          worktree: orchestratorOrigin ? mapping.worktree : request.worktree,
          branch: orchestratorOrigin ? "Main checkout" : (request.remoteCheckout?.branch ?? null),
          agent: request.agent,
          ...(request.reviewer ? { reviewer: true } : {}),
        },
        agent: {
          ...(request.pressure ? { pressure: request.pressure } : {}),
          spec: {
            ...(request.pressure ? { childPressure: true } : {}),
            agent: request.agent,
            ...(request.reviewer ? { reviewer: true } : {}),
            repository: mapping.repository,
            worktree: mapping.worktree,
            defaults: [...defaults],
            hooks,
            ...(orchestratorOrigin ? { orchestratorOrigin } : {}),
            ...(permission?.level ? { permissionLevel: permission.level } : {}),
            ...(request.remoteCheckout
              ? {
                  checkoutIdentity: request.remoteCheckout.identity,
                  ...(request.remoteCheckout.reviewSnapshot
                    ? { reviewSnapshot: request.remoteCheckout.reviewSnapshot }
                    : {}),
                }
              : {}),
            ...(request.prompt === undefined ? {} : { prompt: request.prompt }),
            ...(request.conversationId === undefined
              ? {}
              : { conversationId: request.conversationId }),
          },
          authorize: async () => {
            if (!live() || prepared || authorized) throw new Error("Remote launch unavailable");
            await validate();
            if (!live()) throw new Error("Remote launch revoked");
            prepared = true;
          },
          start: () => {
            if (!live() || !prepared || authorized) throw new Error("Remote launch unavailable");
            permission?.validate();
            beforeSpawn();
            authorized = true;
          },
          call: (method, params, signal, launchRefusals, launchRefusalReceipts) =>
            active && bound && control.remoteCall
              ? control.remoteCall(method, params, signal, launchRefusals, launchRefusalReceipts)
              : Promise.resolve({ type: "error", error: "unavailable" }),
          ready: (value) => {
            if (!live()) return;
            if (!request.reattach && value.permissionLevel !== permission?.level)
              throw new Error("Remote agent did not acknowledge the permission level.");
            if (request.reattach) beforeSpawn();
            if (!authorized) throw new Error("Remote launch was not authorized");
            if (conversation && value.conversationId && conversation !== value.conversationId)
              throw new Error("Remote conversation changed");
            if (
              (!request.reattach && !hooks && value.hooks) ||
              value.hooks !== Boolean(value.channels?.length)
            )
              throw new Error("Invalid remote hook selection");
            ready = value;
            conversation ??= value.conversationId;
            channels.clear();
            for (const channel of value.channels ?? []) {
              if (!provider.model.hooks?.channels.some((entry) => entry.id === channel))
                throw new Error("Foreign remote channel");
              channels.set(channel, true);
            }
          },
          hook: (signal) => {
            if (!live()) return;
            const channel = provider.model.hooks?.channels.find(
              (entry) => entry.id === signal.channel,
            );
            const entry = channel?.mapping.cases.find((entry) => entry.id === signal.caseId);
            if (
              (!request.reattach && !hooks) ||
              !channels.has(signal.channel ?? "") ||
              !entry ||
              signal.action !== entry.action ||
              signal.signal !== `plugin:${request.agent}:${entry.id}` ||
              signal.endsTurn !==
                (entry.endsTurn ?? (entry.action === "classify" || entry.action === "failed")) ||
              signal.recoverTurn !== entry.recoverTurn ||
              (conversation !== undefined && conversation !== signal.conversationId)
            )
              throw new Error("Invalid remote hook");
            conversation ??= signal.conversationId;
            const reduced = { ...signal, terminalId: key };
            if (bound) return observer?.signal(reduced);
            else {
              if (pending.length >= 64) throw new Error("Remote hook backlog exceeded");
              pending.push(reduced);
            }
          },
        },
      },
    };
    if (request.reattach) beforeSpawn();
    const created = await terminals.create(spec);
    if (created !== id || !ready) throw new Error("Remote launch was not acknowledged");
    if (request.reattach) beforeSpawn();
    control.bind(id, ready.mcp);
    bound = true;
    spec.remote?.agent?.activate?.();
    if (ready.hooks) observer?.bind(key, id, runtime);
    timer = setTimeout(() => {
      if (live())
        for (const signal of pending.splice(0))
          void Promise.resolve(observer?.signal(signal)).catch(() => {
            dispose();
          });
    }, 0);
    return {
      result: {
        id,
        remote: true,
        placement: { kind: "remote", host: mapping.target.host },
        ...(request.selection ? { launchFlags: [...defaults] } : {}),
        providerOrigin: "bundled",
        attention: ready.hooks ? "hooks" : "evaluator",
        ...(conversation ? { conversationId: conversation } : {}),
        bypass: !request.reattach && ready.permissionLevel === "full",
        ...(!request.reattach && ready.permissionLevel
          ? { permissionLevel: ready.permissionLevel }
          : {}),
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
