import { deliverWake } from "../control/orchestrator-wake";
import { checkoutBusy, closingWorktree, worktreeReservation } from "./worktree-reservations";
import type { CheckoutHold } from "./worktree-reservations";
import { agentProviders } from "../agents/providers/registry";
import { localResources } from "../setup/local-host";
import { prepareTail } from "../evaluator/terminal-tail";
import { locationId } from "../control/metadata";
import { LaunchFailure } from "../../shared/launch-failure";
import { UncertainEffect } from "../worktree-creation-error";
import { remoteAgentTarget, remoteSpikeTarget } from "../terminals/remote-bootstrap";
import { ControlError } from "../../shared/control-validation";
import { hasBypassArgument } from "../agents/default-arguments";
import type { OrchestrationHost } from "../control/orchestration.d";
import type { OrchestrationHostContext } from "./workspace-capabilities";
import { reviewSnapshot } from "./review-snapshot";
import { remoteRemovalStatus, repositoryHasNoCommits } from "./worktree-operations";

/** Host adapters share the coordinator's reservations; no lock state lives here. */
export function workspaceOrchestrationHost(caps: OrchestrationHostContext): OrchestrationHost {
  const remote = new Map<
    string,
    {
      host: string;
      codeFolder: string;
      localRepository: string;
      repository: string;
      path: string;
      branch: string;
      identity: string;
    }
  >();
  const remoteTree = (path: string, repository?: string) => {
    const saved = remote.get(path);
    return saved && (repository === undefined || saved.localRepository === repository)
      ? saved
      : caps.deps.hosts?.placement?.(path, repository);
  };
  const hosts = () => {
    if (!caps.deps.hosts) throw new ControlError("not_found");
    return caps.deps.hosts;
  };
  const rememberRemote = (
    repository: string,
    host: string,
    tree: {
      repository: string;
      path: string;
      branch: string;
      identity: string;
      sourceOrigin: string;
    },
    revalidate?: () => void,
  ) => {
    try {
      revalidate?.();
      const path = `/foom-remote/${locationId(JSON.stringify([host, tree.path]))}`;
      remote.set(path, {
        ...tree,
        host,
        codeFolder: hosts().registered(host).codeFolder,
        localRepository: repository,
      });
      return {
        path,
        branch: tree.branch,
        identity: tree.identity,
        remoteCheckout: {
          host,
          codeFolder: hosts().registered(host).codeFolder,
          repository: tree.repository,
          path: tree.path,
          origin: tree.sourceOrigin,
        },
      };
    } catch {
      // Creation succeeded; a later refusal cannot prove the checkout is absent.
      throw new UncertainEffect();
    }
  };
  const reserved = async <T>(
    repository: string,
    key: string,
    work: () => Promise<T>,
    parentHold?: CheckoutHold,
  ): Promise<T> => {
    const reservation = `${repository}\0:remote:${key}`;
    if (
      caps.busyWorktrees.has(reservation) ||
      caps.checkoutHolds.busy(key, parentHold) ||
      closingWorktree(caps.snapshot().terminals, reservation, key)
    )
      throw new ControlError("conflict");
    caps.busyWorktrees.add(reservation);
    try {
      return await work();
    } finally {
      caps.busyWorktrees.delete(reservation);
    }
  };
  const inspect = async (repository: string, tree: NonNullable<ReturnType<typeof remote.get>>) => {
    if (tree.localRepository !== repository) throw new LaunchFailure("remote_worktree_unavailable");
    hosts().registered(tree.host, tree.codeFolder);
    const current = await hosts().worktree(tree.host, repository, {
      operation: "inspect-worktree",
      path: tree.path,
      identity: tree.identity,
    });
    if (
      current.identity !== tree.identity ||
      current.repository !== tree.repository ||
      current.path !== tree.path
    )
      throw new LaunchFailure("remote_worktree_unavailable");
    return current;
  };
  return {
    recheckWakes: () => caps.deps.terminals.recheckWake?.(),
    wake: async (id, line, valid, intent) => {
      const row = caps.snapshot().terminals.find((row) => row.id === id);
      const provider = row?.agent && agentProviders().find((provider) => provider.id === row.agent);
      // Agent-editable config cannot grant itself automatic terminal input policy.
      const policy = provider && provider.origin === "bundled" ? provider.model.wake : undefined;
      const write = caps.deps.terminals.recheckWake ? caps.deps.terminals.wakeInput : undefined;
      const allowed = () =>
        valid() &&
        !caps.checkoutHolds.blocksInput(id) &&
        !caps.checkoutHolds.busy(
          caps.snapshot().terminals.find((row) => row.id === id)?.worktree ?? "",
        ) &&
        caps.wakeIdle(id) &&
        caps.deps.focused?.(id) === false &&
        !caps.sessions.isRestoring(id);
      const result = await deliverWake(
        policy || undefined,
        write ? (input, eligible) => write(id, input, eligible) : undefined,
        allowed,
        line,
        intent,
      );
      if (result === "sent") caps.input(id);
      return result;
    },
    hosts: async (refresh = true) => {
      const local = await localResources().catch(() => undefined);
      const scan = await caps.scanAgents(false);
      const remote = (await caps.deps.hosts?.fleet(refresh)) ?? [];
      return [
        {
          host: null,
          resources: local ?? null,
          agents: scan.agents.map((agent) => ({
            id: agent.id,
            state: agent.path ? (agent.version ? "ready" : "unable") : "missing",
          })),
        },
        ...remote.map(({ host, result }) =>
          result.ok
            ? {
                host,
                resources: {
                  cores: result.facts.cores,
                  load: result.facts.load,
                  memoryTotal: result.facts.memoryTotal,
                  memoryAvailable: result.facts.memoryAvailable,
                },
                agents: result.facts.agents.map(({ id, state }) => ({ id, state })),
              }
            : { host, resources: null, agents: [], reason: result.reason },
        ),
      ];
    },
    worktreeHost: (path) => remoteTree(path)?.host,
    worktreeLabel: (path) => {
      const tree = remoteTree(path);
      return tree ? `${tree.host}:${tree.path}` : path;
    },
    remoteCheckout: async (path, agent) => {
      const tree = remoteTree(path);
      if (!tree) return undefined;
      if (agent !== "shell") await hosts().requireAgent(tree.host, agent);
      const current = await inspect(tree.localRepository, tree);
      return {
        target: { host: tree.host },
        repository: tree.repository,
        worktree: tree.path,
        branch: current.branch,
        identity: tree.identity,
        validate: () => {
          hosts().registered(tree.host, tree.codeFolder);
          return Promise.resolve();
        },
      };
    },
    ...(caps.deps.forge === undefined ? {} : { forge: caps.deps.forge }),
    terminals: () => caps.snapshot().terminals,
    auditHandoff: async (actor, report) => {
      const audit = (await caps.control)?.audit;
      if (!audit) throw new ControlError("unavailable");
      await audit.handoff(actor, report);
    },
    saveHandoffs: async () => {
      await caps.sessions.save();
    },
    saveHandoffRead: (read) => caps.sessions.saveHandoffRead(read),
    repositoryHasNoCommits: async (repository) =>
      repositoryHasNoCommits(await caps.deps.worktrees.listWorktrees(repository), repository),
    createWorktree: (repository, branch, host) =>
      caps.withRepository(repository, async () => {
        if (host === undefined) return caps.createChildWorktree(repository, branch);
        hosts().registered(host);
        const tree = await hosts().worktree(host, repository, {
          operation: "create-worktree",
          branch,
        });
        return rememberRemote(repository, host, tree);
      }),
    adoptWorktree: (repository, number, unused, revalidate, review, host) =>
      caps.withRepository(repository, async () => {
        if (host !== undefined) {
          hosts().registered(host);
          if (review) throw new ControlError("remote_review_unsupported");
          const branch = await caps.deps.worktrees.adoptionBranch(repository, number);
          revalidate(undefined, branch);
          const tree = await hosts().worktree(host, repository, {
            operation: "create-worktree",
            branch,
            fromOrigin: true,
          });
          return rememberRemote(repository, host, tree, () => {
            revalidate(undefined, branch);
          });
        }
        const key = `${repository}\0:adopt-pr-${String(number)}`;
        if (
          caps.busyWorktrees.has(key) ||
          checkoutBusy(caps.checkoutHolds, caps.snapshot().terminals, key, undefined)
        )
          throw new ControlError("branch_in_use");
        caps.busyWorktrees.add(key);
        let branchKey: string | undefined;
        try {
          return await caps.deps.worktrees.adoptWorktree(
            repository,
            number,
            unused,
            (path, branch) => {
              if (branchKey === undefined) {
                const candidate = worktreeReservation(
                  repository,
                  path ?? `:adopt-pr-${String(number)}`,
                  branch,
                );
                if (
                  caps.busyWorktrees.has(candidate) ||
                  checkoutBusy(caps.checkoutHolds, caps.snapshot().terminals, candidate, path)
                )
                  throw new ControlError("branch_in_use");
                branchKey = candidate;
                caps.busyWorktrees.add(candidate);
              }
              revalidate(path, branch);
              if (caps.snapshot().terminals.some((row) => row.worktree === path && !row.exited))
                throw new ControlError("branch_in_use");
            },
            caps.location,
            review,
          );
        } finally {
          caps.busyWorktrees.delete(key);
          if (branchKey !== undefined) caps.busyWorktrees.delete(branchKey);
          caps.refresh();
        }
      }),
    launch: (parentId, repository, worktree, identity, agent, prompt, step) => {
      const tree = remoteTree(worktree);
      if (
        checkoutBusy(
          caps.checkoutHolds,
          caps.snapshot().terminals,
          `${repository}\0:remote:${worktree}`,
          worktree,
        )
      )
        throw new ControlError("conflict");
      if (!tree && !step?.authorId)
        return caps.launchChild(parentId, repository, worktree, identity, agent, prompt, step);
      const hold = caps.checkoutHolds.acquire(worktree);
      if (!hold) throw new ControlError("conflict");
      return (async () => {
        let retained = false;
        try {
          if (step?.authorId && step.snapshot) {
            caps.checkoutHolds.retainReview(step.authorId, hold, {
              authorId: step.authorId,
              identity,
              head: step.snapshot.head,
              digest: step.snapshot.digest,
              intent: true,
            });
            retained = true;
            // A crash after spawning must restore a held checkout even if the
            // reviewer row or its final lease never reaches disk.
            await caps.sessions.save();
          }
          const id = !tree
            ? await caps.launchChild(
                parentId,
                repository,
                worktree,
                identity,
                agent,
                prompt,
                step,
                undefined,
                hold,
              )
            : await caps.withRepository(repository, () =>
                reserved(
                  repository,
                  worktree,
                  async () => {
                    if (identity !== tree.identity)
                      throw new LaunchFailure("remote_worktree_unavailable");
                    hosts().registered(tree.host, tree.codeFolder);
                    await hosts().requireAgent(tree.host, agent);
                    step?.validate();
                    const current = await inspect(repository, tree);
                    if (step?.loop && current.branch !== tree.branch)
                      throw new ControlError("conflict");
                    return caps.launchChild(
                      parentId,
                      repository,
                      worktree,
                      identity,
                      agent,
                      prompt,
                      {
                        ...step,
                        validate: () => {
                          hosts().registered(tree.host, tree.codeFolder);
                          step?.validate();
                        },
                      },
                      {
                        target: { host: tree.host },
                        repository: tree.repository,
                        worktree: tree.path,
                        branch: current.branch,
                        identity: tree.identity,
                        ...(step?.snapshot
                          ? {
                              reviewSnapshot: {
                                head: step.snapshot.head,
                                digest: step.snapshot.digest,
                              },
                            }
                          : {}),
                        validate: () => {
                          hosts().registered(tree.host, tree.codeFolder);
                          step?.validate();
                          return Promise.resolve();
                        },
                      },
                      hold,
                    );
                  },
                  hold,
                ),
              );
          if (step?.authorId && step.snapshot) {
            caps.checkoutHolds.moveReview(step.authorId, id, hold, {
              authorId: step.authorId,
              identity,
              head: step.snapshot.head,
              digest: step.snapshot.digest,
            });
            retained = true;
            await caps.sessions.save();
          }
          return id;
        } finally {
          if (!retained) hold.release();
        }
      })();
    },
    inputBlocked: (id) => {
      const row = caps.snapshot().terminals.find((row) => row.id === id);
      return (
        caps.checkoutHolds.blocksInput(id) ||
        (row !== undefined &&
          !caps.checkoutHolds.review(id) &&
          caps.checkoutHolds.busy(row.worktree))
      );
    },
    reviewSnapshot: async (repository, worktree, identity) => {
      const tree = remoteTree(worktree, repository);
      if (!tree) return reviewSnapshot(caps.deps.worktrees, repository, worktree, identity);
      if (tree.identity !== identity || tree.localRepository !== repository)
        throw new ControlError("conflict");
      hosts().registered(tree.host, tree.codeFolder);
      const current = await hosts().worktree(tree.host, repository, {
        operation: "snapshot-worktree",
        path: tree.path,
        identity,
      });
      hosts().registered(tree.host, tree.codeFolder);
      if (
        current.repository !== tree.repository ||
        current.path !== tree.path ||
        current.identity !== identity ||
        current.branch !== tree.branch ||
        !current.snapshot ||
        current.head !== current.snapshot.head
      )
        throw new ControlError("conflict");
      return {
        ...current.snapshot,
        clean: current.snapshot.clean === true && current.changes === "",
      };
    },
    reviewAvailable: async (agent, worktree) => {
      const tree = worktree && remoteTree(worktree);
      if (tree) {
        await hosts().requireAgent(tree.host, agent);
        return agentProviders().some(
          (provider) => provider.id === agent && provider.model.launch.resume !== undefined,
        );
      }
      if (worktree && remoteAgentTarget(process.argv, worktree))
        throw new ControlError("remote_review_unsupported");
      return (await caps.scanAgents(false)).agents.some(
        (item) => item.id === agent && item.path !== null && item.resume === true,
      );
    },
    defaultAgent: () => caps.defaultAgent,
    bypassDefaults: (agent) => hasBypassArgument(agent, caps.defaultArguments[agent] ?? []),
    restoreWorktree: async (repository, path, expectedHost) => {
      const saved = remoteTree(path);
      if (expectedHost) {
        hosts().registered(expectedHost);
        if (saved && saved.host !== expectedHost) return undefined;
      }
      if (saved) {
        if (saved.localRepository !== repository) return undefined;
        const current = await inspect(repository, saved);
        return { branch: current.branch, identity: saved.identity };
      }
      // Session discovery does not list unused worktrees. An opaque SSH path
      // cannot be disproved (or verified) by the local Git inventory.
      if (path.startsWith("/foom-remote/"))
        return caps.deps.hosts && caps.deps.hosts.sessionHosts?.().length !== 0 ? null : undefined;
      if (path === repository) return undefined;
      const tree = (await caps.deps.worktrees.listWorktrees(repository)).find(
        (item) => item.path === path,
      );
      if (!tree?.managed || tree.bare || tree.locked || tree.prunable) return undefined;
      const branch = tree.branch ?? caps.deps.worktrees.reviewBranch(repository, path, tree.head);
      if (!branch) return undefined;
      const identity = await caps.deps.worktrees.launchIdentity(repository, path);
      return { branch, identity };
    },
    unavailable: async (id) => {
      const row = caps.snapshot().terminals.find((row) => row.id === id);
      if (!row?.remote || row.placement?.kind !== "remote") return false;
      const host = row.placement.host;
      // Explicit developer transports have no registered fleet entry.
      if (
        host === remoteAgentTarget(process.argv)?.target.host ||
        host === remoteSpikeTarget(process.argv)?.host
      )
        return false;
      return !(await caps.deps.hosts?.fleet(false))?.some(
        (entry) => entry.host === host && entry.result.ok,
      );
    },
    stop: (id) => caps.deps.terminals.stop(id),
    close: async (id, validate, signal, onReview) => {
      await caps.sidebarCommand(
        { kind: "close", id },
        () => Promise.resolve(true),
        validate,
        signal,
        undefined,
        undefined,
        onReview,
      );
      return !caps.snapshot().terminals.some((row) => row.id === id);
    },
    childPlacement: (show) => {
      if (caps.showNewChildren === "never") return "sidebar";
      return caps.showNewChildren === "orchestrator" && show === false
        ? "orchestrator-sidebar"
        : "board";
    },
    place: (id, parentId) => caps.deps.placeChild?.(id, parentId),
    starting: (id) => caps.sessions.isRestoring(id),
    reply: async (id, data) => {
      const row = caps.snapshot().terminals.find((row) => row.id === id);
      if (
        caps.checkoutHolds.blocksInput(id) ||
        (row && !caps.checkoutHolds.review(id) && caps.checkoutHolds.busy(row.worktree))
      )
        throw new ControlError("conflict");
      if (!caps.deps.terminals.childInput) throw new Error("Child input adapter unavailable");
      caps.input(id);
      await caps.deps.terminals.childInput(id, data);
    },
    reveal: (id) => caps.deps.reveal?.(id),
    tail: (id, lines) => caps.deps.terminals.tail(id, lines),
    remove: async (repository, worktree, identity, confirm, revalidate, onReview) => {
      const tree = remoteTree(worktree, repository);
      if (!tree)
        return caps.cleanup.removeOwnedTree(
          repository,
          worktree,
          identity,
          confirm,
          revalidate,
          undefined,
          onReview,
        );
      const hold = caps.checkoutHolds.acquire(worktree);
      if (!hold) throw new ControlError("conflict");
      try {
        return await caps.withRepository(repository, () =>
          reserved(
            repository,
            worktree,
            async () => {
              revalidate();
              if (
                caps
                  .snapshot()
                  .terminals.some(
                    (row) =>
                      row.worktree === worktree && (!row.exited || row.closeState === "closing"),
                  )
              )
                throw new ControlError("conflict");
              const current = await inspect(repository, tree);
              const status = remoteRemovalStatus(current.changes, (path) =>
                prepareTail([path]).replace(/[\p{Cc}\p{Cf}]/gu, " "),
              );
              if (
                !(await confirm(
                  `${current.branch === "HEAD" ? "Detached HEAD" : current.branch} · ${tree.host}`,
                  status.changes,
                  false,
                  status.fileCount,
                ))
              )
                return false;
              revalidate();
              if (
                caps
                  .snapshot()
                  .terminals.some(
                    (row) =>
                      row.worktree === worktree && (!row.exited || row.closeState === "closing"),
                  )
              )
                throw new ControlError("conflict");
              try {
                await hosts().worktree(tree.host, repository, {
                  operation: "remove-worktree",
                  path: tree.path,
                  identity,
                  changes: current.changes,
                });
              } catch {
                // A lost reply or failed post-delete validation cannot prove non-deletion.
                throw new UncertainEffect();
              }
              remote.delete(worktree);
              // Release exited screens and persisted rows only after confirmed deletion,
              // while the removal reservation still prevents a replacement launch.
              const entries = caps.snapshot().terminals.filter((row) => row.worktree === worktree);
              for (const entry of entries)
                await caps.sidebarCommand(
                  { kind: "close", id: entry.id },
                  () => Promise.resolve(true),
                  undefined,
                  undefined,
                  undefined,
                  `${repository}\0:remote:${worktree}`,
                  undefined,
                  hold,
                );
              return true;
            },
            hold,
          ),
        );
      } finally {
        hold.release();
      }
    },
    dialog: (content, signal) => caps.deps.dialog?.(content, signal) ?? Promise.resolve(false),
    changed: () => {
      if (!caps.closed) {
        caps.persist();
        caps.refresh();
      }
    },
  };
}
