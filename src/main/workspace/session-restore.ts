import { builtinAgent } from "../../shared/providers/catalog";
import type { StoredSession } from "../session-records";
import type { AgentInstallation } from "../../shared/agents";

export function restorePlan(entries: readonly StoredSession[], enabled: boolean): StoredSession[] {
  return enabled
    ? entries.filter(
        (entry) =>
          !(entry.providerOrigin === "config" && builtinAgent(entry.agent)) &&
          !entries.some(
            (reviewer) => reviewer.sharedReview && reviewer.worktree === entry.worktree,
          ) &&
          entry.closeState === undefined &&
          entry.review === undefined &&
          entry.running === true &&
          (entry.remote === true || entry.agent === "shell" || entry.conversationId !== undefined),
      )
    : [];
}

/** The same installation/provenance gate governs restart and human tile Resume. */
export function canRestoreControl(
  entry: Pick<StoredSession, "agent" | "providerOrigin"> | undefined,
  agent: AgentInstallation | undefined,
): boolean {
  return (
    entry !== undefined &&
    !(entry.providerOrigin === "config" && builtinAgent(entry.agent)) &&
    agent?.path != null &&
    agent.mcp === true &&
    (agent.restoreControl ?? builtinAgent(agent.id)?.restoreControl) === true
  );
}

export function restoreAuthority(
  entry: StoredSession,
  identity: string | undefined,
  agent: AgentInstallation | undefined,
  enabled: boolean,
): boolean {
  return (
    enabled &&
    entry.remote !== true &&
    entry.running === true &&
    entry.orchestrator !== undefined &&
    entry.orchestrator.identity === identity &&
    canRestoreControl(entry, agent)
  );
}

/** Three launches at a time. Parents finish before any child can be started. */
export async function runRestore(
  entries: readonly StoredSession[],
  launch: (entry: StoredSession) => Promise<void>,
  slots = 3,
): Promise<void> {
  const local = entries.filter((entry) => !entry.remote);
  const parents = local.filter((entry) => entry.orchestrator !== undefined);
  const rest = local.filter((entry) => entry.orchestrator === undefined);
  const remote = entries.filter((entry) => entry.remote);
  const paths = new Map<string, Promise<void>>();
  for (const group of [
    parents,
    rest,
    remote.filter((entry) => entry.orchestrator !== undefined),
    remote.filter((entry) => entry.orchestrator === undefined),
  ]) {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(slots, group.length) }, async () => {
        while (next < group.length) {
          const entry = group[next++];
          if (entry) {
            const previous = paths.get(entry.worktree) ?? Promise.resolve();
            const work = previous.then(() => launch(entry));
            paths.set(entry.worktree, work);
            await work;
          }
        }
      }),
    );
  }
}
