import type { AgentLaunch, AgentLaunched } from "../../shared/agents";
import type { TerminalSpec } from "../../shared/desktop";
import type { StoredSession } from "../session-records";
import type { Hosts } from "../setup/hosts";
import { builtinAgent } from "../../shared/providers/catalog";
import { imagePasteRecipient } from "../../shared/image-paste";
import { locationId } from "../control/metadata";
import { homeDirectory } from "./home-shell";

/** Only this profile's daemon inventory is eligible; discovery never restores grants. */
export async function discoverRemoteSessions(
  hosts: Pick<Hosts, "registered"> & Partial<Pick<Hosts, "sessions" | "placement">>,
  hostName?: string,
): Promise<StoredSession[]> {
  const sessions = (await hosts.sessions?.(hostName)) ?? [];
  const recovered: StoredSession[] = [];
  for (const { host, session } of sessions) {
    const context = session.context;
    // Refuse the inconsistent row before it can invalidate the saved session file.
    if (context?.reviewer && session.permissionLevel === "full") continue;
    const placed = context && hosts.placement?.(context.worktree);
    const provider = context && builtinAgent(context.agent);
    const checkoutPath =
      session.checkout?.path ??
      (context?.branch === "Main checkout" ? context.repository : undefined);
    // A matching daemon checkout identifies the live process for display and reattachment.
    const remoteRepository =
      !placed &&
      context &&
      !context.machine &&
      provider &&
      checkoutPath &&
      context.worktree === `/foom-remote/${locationId(JSON.stringify([host, checkoutPath]))}`
        ? (session.checkout?.repository ?? context.repository)
        : undefined;
    const located = placed || remoteRepository;
    const agent = provider && (located || context.machine) ? provider.id : "shell";
    const permissionLevel = agent === "shell" ? undefined : session.permissionLevel;
    recovered.push({
      id: session.id,
      agent,
      kind: agent === "shell" ? "shell" : "agent",
      repository:
        placed?.localRepository ??
        remoteRepository ??
        (context?.machine ? context.repository : homeDirectory),
      worktree: context && (located || context.machine) ? context.worktree : homeDirectory,
      branch: placed
        ? `${placed.branch} · ${host}`
        : remoteRepository
          ? (context?.branch ?? null)
          : null,
      ...(located ? {} : { home: true }),
      ...(remoteRepository ? { reattachOnly: true } : {}),
      ...(context?.machine ? { machine: true } : {}),
      ...(context?.reviewer && agent !== "shell" ? { reviewer: true } : {}),
      ...(permissionLevel ? { permissionLevel, bypass: permissionLevel === "full" } : {}),
      ...(placed
        ? {
            remoteCheckout: {
              repository: placed.repository,
              path: placed.path,
              branch: placed.branch,
              identity: placed.identity,
            },
          }
        : {}),
      remote: true,
      placement: { kind: "remote", host },
      attention: "evaluator",
      state: null,
      exited: true,
      dormant: true,
      running: true,
      recovered: true,
    });
  }
  return recovered;
}

export class RemoteSessionExit extends Error {
  constructor(readonly code: number) {
    super("Remote session exited");
  }
}

/** Reattach never creates a process, even when its recorded ID has disappeared. */
export async function reattachRemoteSession(
  entry: StoredSession,
  hosts: Pick<Hosts, "registered"> & Partial<Pick<Hosts, "sessions" | "placement">>,
  terminals: { create(spec: TerminalSpec): Promise<string> },
  launch: (request: AgentLaunch) => Promise<AgentLaunched>,
  control?: AgentLaunch["control"],
  guard: () => void = () => {},
): Promise<AgentLaunched> {
  const placement = entry.placement;
  if (placement?.kind !== "remote") throw new Error("Missing remote placement");
  hosts.registered(placement.host);
  let exitCode: number | undefined;
  const unavailable = (code: number) => {
    exitCode = code;
  };
  const checkout = entry.reattachOnly ? undefined : hosts.placement?.(entry.worktree);
  const validate = () => {
    hosts.registered(placement.host);
    return Promise.resolve();
  };
  if (control && "parentId" in control && checkout) {
    try {
      return await launch({
        agent: entry.agent,
        repository: entry.repository,
        worktree: entry.worktree,
        terminalId: entry.id,
        cols: 80,
        rows: 24,
        reattach: true,
        defaultArguments: [],
        sharedCheckout: true,
        control,
        ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
        beforeSpawn: () => {
          guard();
          hosts.registered(placement.host);
        },
        remoteCheckout: {
          target: { host: placement.host, unavailable },
          repository: checkout.repository,
          worktree: checkout.path,
          identity: checkout.identity,
          branch: checkout.branch,
          validate,
        },
      });
    } catch (error) {
      if (exitCode !== undefined) throw new RemoteSessionExit(exitCode);
      throw error;
    }
  }
  // Missing/taken-over parents and recovered records get only human terminal access.
  try {
    await terminals.create({
      id: entry.id,
      command: `ssh ${placement.host}`,
      args: [],
      cwd: entry.worktree,
      cols: 80,
      rows: 24,
      env: {},
      ...(entry.machine && entry.kind === "agent" && imagePasteRecipient(entry.agent)
        ? { imagePaste: true }
        : {}),
      remote: { host: placement.host, reattach: true, human: true, unavailable },
    });
  } catch (error) {
    if (exitCode !== undefined) throw new RemoteSessionExit(exitCode);
    throw error;
  }
  return { id: entry.id, remote: true, placement, attention: "evaluator", bypass: false };
}
