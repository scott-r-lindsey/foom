import { checkoutBusy, worktreeReservation } from "./worktree-reservations";
import type { CheckoutHold } from "./worktree-reservations";
import { hostDisplayName } from "../../shared/registered-hosts";
import type { RegisteredHost } from "../../shared/registered-hosts.d";
import { locationId } from "../control/metadata";
import { LaunchFailure } from "../../shared/launch-failure";
import { copyableErrorText, ApplicationError } from "../../shared/application-errors";
import { gitOrigin } from "../../shared/registered-hosts";
import type { SidebarStartup } from "./workspace-types";
import type { SidebarCommandResult } from "../../shared/workspace";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import type { AgentId, AgentLaunched } from "../../shared/agents";
import type { ConfirmWorkspace } from "../../shared/confirmation";
import type { SidebarCommand, SidebarInventory, TerminalState } from "../../shared/workspace";
import type { CreateOutcome, Worktree } from "../../shared/worktrees";
import { conversationId, resumeArguments } from "../agents/conversation";
import { hasBypassArgument } from "../agents/default-arguments";
import { ProbeHttp } from "../agents/probe-http";
import { AgentProbes } from "../agents/probes";
import type {
  ConfigLaunchContext,
  RepositoryOperationsContext,
  SidebarCommandsContext,
} from "./workspace-capabilities";
import { agentProviders } from "../agents/providers/registry";
import { homeDirectory, homeShellFacts } from "./home-shell";

/** Validate clipboard metadata independently of SSH enrollment. */
function copyableUrl(value: string, web: boolean): boolean {
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (
    !web &&
    (isAbsolute(value) || value.startsWith("./") || value.startsWith("../") || gitOrigin(value))
  )
    return true;
  try {
    const url = new URL(value);
    return (
      (web
        ? url.protocol === "https:"
        : ["http:", "https:", "ssh:", "git:", "file:"].includes(url.protocol)) &&
      !url.password &&
      (url.protocol === "ssh:" || !url.username) &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export async function sidebarInventory(
  this: SidebarCommandsContext,
  current: () => boolean,
  closingRepositories: ReadonlySet<string>,
  canReuse: (repository: string) => Promise<boolean>,
  displayRows: Map<string, readonly Worktree[]>,
  unchanged?: SidebarInventory["repositories"],
): Promise<SidebarInventory> {
  const hosts = this.deps.hosts;
  const fleet = (await hosts?.fleet()) ?? [];
  const locations = fleet.length ? await hosts?.locationsForSidebar?.() : undefined;
  const scan = fleet.length ? await this.scanAgents(false) : undefined;
  const machines = fleet.length
    ? [
        {
          host: null,
          name: "localhost",
          available: true,
          agents: (scan?.agents ?? [])
            .filter((agent) => agent.path && this.enabled[agent.id] === true)
            .map((agent) => ({
              id: agent.id,
              name:
                agent.name ??
                agentProviders().find((provider) => provider.id === agent.id)?.name ??
                agent.id,
            })),
        },
        ...fleet.map(({ host, result }) => ({
          host,
          name: machineHostName(host, hosts?.registered(host)),
          available: result.ok,
          repositories:
            (locations ?? hosts?.state?.())?.locations
              .filter(
                (location) =>
                  location.host === host &&
                  location.result.ok &&
                  location.result.checkout &&
                  location.result.checkout.state !== "absent",
              )
              .map((location) => location.repository) ?? [],
          agents: result.ok
            ? agentProviders()
                .filter(
                  (provider) =>
                    this.enabled[provider.id] === true &&
                    result.facts.agents.some(
                      (agent) => agent.id === provider.id && agent.state === "ready",
                    ),
                )
                .map((provider) => ({ id: provider.id, name: provider.name }))
            : [],
        })),
      ]
    : [];
  return {
    machines,
    previews: [],
    home: await (this.homeFacts ??= homeShellFacts()),
    repositories: await Promise.all(
      this.deps.worktrees.listRepositories().map(async (repository) => {
        const closing = closingRepositories.has(repository.path);
        const previous = !closing && unchanged?.find((row) => row.path === repository.path);
        // Display failure is distinct from a successful, empty membership read.
        // Authorization continues to use the rejecting worktrees capability.
        let worktrees: readonly Worktree[];
        try {
          if (previous && (await canReuse(repository.path))) {
            return {
              ...previous,
              worktrees: previous.worktrees.map((tree) => {
                const next = { ...tree };
                const pr = this.deps.forge?.readBoard(repository.path, tree.path);
                if (pr) next.pullRequest = pr;
                else delete next.pullRequest;
                return next;
              }),
            };
          }
          worktrees = await this.worktrees(repository.path, !closing, (rows) => {
            displayRows.set(repository.path, rows);
          });
        } catch {
          return { ...repository, unavailable: true, worktrees: [] };
        }
        if (!current()) return { ...repository, worktrees: [] };
        if (this.deps.forge?.boardEnabled) {
          const tracked = await Promise.all(
            worktrees
              .filter(
                (tree) =>
                  (tree.branch || this.deps.worktrees.reviewBranch(repository.path, tree.path)) &&
                  !tree.bare &&
                  !tree.prunable &&
                  !tree.path.startsWith("/foom-remote/"),
              )
              .map(async (tree) => {
                const identity = await this.deps.worktrees
                  .displayIdentity(repository.path, tree.path)
                  .catch(() => undefined);
                const branch =
                  this.deps.worktrees.reviewBranch(repository.path, tree.path) ?? tree.branch;
                return identity && branch
                  ? {
                      repository: repository.path,
                      path: tree.path,
                      identity,
                      branch,
                    }
                  : undefined;
              }),
          );
          if (!current()) return { ...repository, worktrees: [] };
          this.deps.forge.sync(
            repository.path,
            tracked.filter((tree) => tree !== undefined),
          );
        }
        const forge = this.deps.forge;
        const dialog = this.deps.dialog;
        if (forge && dialog)
          this.cleanup.offerClosedReviews(
            repository.path,
            worktrees,
            (path) => forge.readBoard(repository.path, path),
            dialog,
          );
        const { removedWorktrees, ...eligibility } = this.cleanup.inventory(
          repository.path,
          worktrees,
        );
        return {
          ...repository,
          worktrees: [
            ...worktrees.map((tree) => {
              const host =
                tree.host ?? this.deps.hosts?.placement?.(tree.path, repository.path)?.host;
              const unavailable =
                host !== undefined &&
                fleet.some((machine) => machine.host === host && !machine.result.ok);
              const projected = {
                ...tree,
                ...(host ? { host } : {}),
                ...(unavailable ? { unavailable: true } : {}),
              };
              const pullRequest = this.deps.forge?.readBoard(repository.path, tree.path);
              return pullRequest ? { ...projected, pullRequest } : projected;
            }),
            ...removedWorktrees,
          ],
          ...eligibility,
        };
      }),
    ),
    shell:
      process.platform === "win32"
        ? "powershell.exe"
        : basename(process.env["SHELL"] || "/bin/bash"),
  };
}

export async function sidebarCommand(
  this: SidebarCommandsContext,
  command: Exclude<SidebarCommand, { kind: "open-handoff-link" }>,
  confirm: ConfirmWorkspace,
  validateClose?: () => void,
  closeSignal?: AbortSignal,
  startup?: SidebarStartup,
  heldReservation?: string,
  onCloseReview?: (pending: boolean) => Promise<void>,
  heldCheckout?: CheckoutHold,
): Promise<SidebarCommandResult> {
  validateClose?.();
  if (this.closed) throw new Error("Workspace is closed");
  if ("id" in command && this.launched.get(command.id)?.closeState === "closing")
    throw new ApplicationError("session-busy");

  if (startup) {
    const begin = async () => {
      let reservation: string | undefined;
      let pathHold: CheckoutHold | undefined;
      try {
        startup.signal.throwIfAborted();
        let sharedAcknowledged = false;
        if (
          (command.kind === "launch" || command.kind === "repository-launch") &&
          command.run !== "shell"
        ) {
          let worktree = command.kind === "launch" ? command.worktree : command.repository;
          if (command.kind === "repository-launch" && command.host !== null) {
            const hosts = this.deps.hosts;
            const registered = hosts?.registered(command.host);
            const target = await hosts?.repositoryTarget?.(command.host, command.repository);
            const directory = target?.machine?.repository?.directory;
            if (!registered || !directory) throw new LaunchFailure("remote_worktree_unavailable");
            const path = `${registered.codeFolder}/${directory}`;
            worktree = `/foom-remote/${locationId(JSON.stringify([command.host, path]))}`;
          }
          const active = [...this.launched.values()].find(
            (row) =>
              row.worktree === worktree &&
              row.kind === "agent" &&
              this.executionOwner.view(row.id).exitCode === undefined,
          );
          if (active) {
            let key: string;
            if (active.placement?.kind === "remote" && active.branch === "Main checkout")
              key = `remote-main\0${worktree}`;
            else if (this.orchestration.worktreeHost(worktree) !== undefined)
              key = `${command.repository}\0:remote:${worktree}`;
            else {
              const tree = (await this.deps.worktrees.listWorktrees(command.repository)).find(
                (entry) => entry.path === worktree,
              );
              if (!tree) throw new Error("Worktree was removed. Choose another checkout.");
              key = worktreeReservation(command.repository, worktree, tree.branch);
            }
            if (
              this.busyWorktrees.has(key) ||
              checkoutBusy(this.checkoutHolds, this.launched.values(), key, worktree)
            )
              throw new Error("This worktree is busy");
            pathHold = this.checkoutHolds.acquire(worktree);
            if (!pathHold) throw new Error("This worktree is busy");
            this.busyWorktrees.add(key);
            reservation = key;
          }
          startup.signal.throwIfAborted();
          if (
            !(await this.confirmAgentLaunch(worktree, async (request) => {
              const accepted = await confirm(request);
              if (accepted && request.kind === "shared-agent") sharedAcknowledged = true;
              return accepted;
            }))
          )
            return;
        }
        startup.signal.throwIfAborted();
        startup.started();
        return await sidebarCommand.call(
          this,
          command,
          async (request) => {
            startup.signal.throwIfAborted();
            // A newly discovered sharing requirement needs a fresh gesture.
            return request.kind === "shared-agent" ? sharedAcknowledged : confirm(request);
          },
          () => {
            startup.signal.throwIfAborted();
          },
          startup.signal,
          undefined,
          reservation,
          onCloseReview,
          pathHold,
        );
      } finally {
        if (reservation !== undefined) this.busyWorktrees.delete(reservation);
        pathHold?.release();
      }
    };
    return "repository" in command ? this.withRepository(command.repository, begin) : begin();
  }

  if (command.kind === "copy-error-text") {
    const value = Object.hasOwn(copyableErrorText, command.error)
      ? copyableErrorText[command.error]
      : undefined;
    if (!value || !this.deps.copyText) throw new Error("Copy unavailable");
    await this.deps.copyText(value);
    return;
  }
  if (command.kind === "resume-id") {
    const terminalId = await this.resumeId(command, confirm);
    return terminalId ? { terminalId } : undefined;
  }
  if (command.kind === "repository-launch") {
    const repository = this.deps.worktrees
      .listRepositories()
      .find((repo) => repo.path === command.repository);
    if (!repository) throw new Error("Unknown repository");
    if (command.host === null) {
      const id = await this.startExisting(
        command.repository,
        command.repository,
        command.run,
        confirm,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        validateClose,
        closeSignal,
        heldReservation,
        heldCheckout,
      );
      return id ? { terminalId: id } : undefined;
    }
    const location = { repository: command.repository, worktree: command.repository, branch: null };
    const id = await this.startMachine(
      command.host,
      command.run,
      undefined,
      location,
      undefined,
      confirm,
      validateClose,
      closeSignal,
      heldReservation,
      heldCheckout,
    );
    return id ? { terminalId: id } : undefined;
  }
  if (command.kind === "machine-launch") {
    const id = await this.startMachine(
      command.host,
      command.run,
      undefined,
      undefined,
      undefined,
      undefined,
      validateClose,
      closeSignal,
      heldReservation,
      heldCheckout,
    );
    return id ? { terminalId: id } : undefined;
  }
  if (command.kind === "home-shell")
    return {
      terminalId: await this.startHomeShell(undefined, undefined, validateClose, closeSignal),
    };
  if (command.kind === "config-launch") {
    return { terminalId: await this.startConfig(command.run) };
  }
  if (command.kind === "copy-config-path") {
    if (!this.deps.config) throw new Error("Foom config is unavailable");
    await this.deps.copyText?.(this.deps.config.root);
    return;
  }
  if (command.kind === "copy-home-path") {
    await this.deps.copyText?.(homeDirectory);
    return;
  }
  if (command.kind === "open-pull-request") {
    await this.deps.worktrees.launchIdentity(command.repository, command.worktree);
    const url = this.deps.forge?.readUrl(command.repository, command.worktree);
    if (!url) throw new Error("Pull request unavailable");
    await this.deps.openExternal?.(url);
    return;
  }
  if (command.kind === "copy-worktree-path") {
    await this.deps.worktrees.launchIdentity(command.repository, command.worktree);
    await this.deps.copyText?.(command.worktree);
    return;
  }
  if (command.kind === "copy-worktree-branch" && command.worktree.startsWith("/foom-remote/")) {
    this.known(command.repository);
    const hosts = this.deps.hosts;
    const placement = hosts?.placement?.(command.worktree, command.repository);
    if (
      !hosts ||
      !placement ||
      placement.localRepository !== command.repository ||
      ![...this.launched.values()].some(
        (row) =>
          row.repository === command.repository &&
          row.worktree === command.worktree &&
          row.placement?.kind === "remote" &&
          row.placement.host === placement.host,
      )
    )
      throw new Error("Unknown remote checkout");
    hosts.registered(placement.host, placement.codeFolder);
    if (!placement.branch || !this.deps.copyText) throw new Error("Copy value unavailable");
    await this.deps.copyText(placement.branch);
    return;
  }
  if (
    command.kind === "copy-default-branch" ||
    command.kind === "copy-worktree-branch" ||
    command.kind === "copy-worktree-head" ||
    command.kind === "copy-pull-request-number" ||
    command.kind === "copy-pull-request-url" ||
    command.kind === "copy-remote-url"
  ) {
    await this.deps.worktrees.launchIdentity(command.repository, command.worktree);
    const tree = (await this.worktrees(command.repository)).find(
      (tree) => tree.path === command.worktree,
    );
    if (!tree) throw new Error("Unknown checkout");
    let value: string | undefined | null;
    if (command.kind === "copy-default-branch")
      value = (await this.deps.worktrees.panelFacts(command.repository, command.worktree))
        .defaultBranch;
    else if (command.kind === "copy-worktree-branch") value = tree.branch;
    else if (command.kind === "copy-worktree-head") value = tree.branch ? undefined : tree.head;
    else if (command.kind === "copy-remote-url")
      value = (await this.deps.worktrees.panelFacts(command.repository, command.worktree)).remote;
    else {
      const pr = this.deps.forge?.readBoard(command.repository, command.worktree);
      value =
        command.kind === "copy-pull-request-number"
          ? pr
            ? String(pr.number)
            : undefined
          : this.deps.forge?.readUrl(command.repository, command.worktree);
    }
    await this.deps.worktrees.launchIdentity(command.repository, command.worktree);
    if (!value) throw new Error("Copy value unavailable");
    // URLs with credentials or query/fragment tokens are never clipboard targets.
    if (command.kind === "copy-remote-url" || command.kind === "copy-pull-request-url") {
      if (!copyableUrl(value, command.kind === "copy-pull-request-url"))
        throw new Error("Unsafe copy URL");
    }
    if (!this.deps.copyText) throw new Error("Copy unavailable");
    await this.deps.copyText(value);
    return;
  }
  if (
    command.kind === "copy-foom-session-id" ||
    command.kind === "copy-parent-id" ||
    command.kind === "copy-child-id" ||
    command.kind === "copy-handoff-summary"
  ) {
    const row = this.snapshot().terminals.find((row) => row.id === command.id);
    if (!row) throw new Error("Unknown session");
    let value: string | undefined;
    if (command.kind === "copy-foom-session-id") value = row.id;
    else if (command.kind === "copy-parent-id")
      value = row.orchestration?.role === "child" ? row.orchestration.parentId : undefined;
    else if (command.kind === "copy-child-id")
      value = this.snapshot().terminals.find(
        (child) =>
          child.id === command.child &&
          child.orchestration?.role === "child" &&
          child.orchestration.parentId === row.id,
      )?.id;
    else value = row.handoff?.seq === command.seq ? row.handoff.summary : undefined;
    if (!value || !this.deps.copyText) throw new Error("Copy value unavailable");
    await this.deps.copyText(value);
    return;
  }
  if (command.kind === "take-over") {
    const operationId = randomUUID();
    await this.auditHuman("take_over", command.id, command.id, "running", operationId);
    try {
      this.orchestration.takeOver(command.id);
      (await this.control)?.takeOver?.(command.id);
    } catch (error) {
      await this.auditHuman("take_over", command.id, command.id, "refused", operationId);
      throw error;
    }
    await this.auditHuman("take_over", command.id, command.id, "succeeded", operationId);
    return;
  }
  if (command.kind === "make-orchestrator") {
    await this.makeOrchestrator(command.id, confirm);
    return;
  }
  if (command.kind === "revoke-orchestrator") {
    await this.revokeOrchestrator(command.id);
    return;
  }
  if ("id" in command && this.busySessions.has(command.id)) {
    if (command.kind === "close") throw new ApplicationError("session-busy");
    throw new Error("Session is busy");
  }
  if (command.kind === "forget") {
    await this.forgetSession(command.id);
    return;
  }
  if (
    command.kind === "resume" ||
    command.kind === "new-conversation" ||
    command.kind === "copy-session-id"
  ) {
    const entry = this.launched.get(command.id);
    if (!entry || entry.agent === "shell") throw new Error("Unknown agent session");
    if (command.kind === "copy-session-id") {
      if (!conversationId(entry.conversationId)) throw new Error("No conversation ID recorded");
      await this.deps.copyText?.(entry.conversationId);
      return;
    }
    if (this.executionOwner.view(entry.id).exitCode === undefined)
      throw new Error("Session is still running");
    if (
      entry.reattachOnly ||
      (entry.remote &&
        entry.branch === "Main checkout" &&
        !this.deps.worktrees.listRepositories().some((repo) => repo.path === entry.repository))
    )
      throw new LaunchFailure("remote_worktree_unavailable");
    if (command.kind === "resume") resumeArguments(entry.agent, entry.conversationId);
    const launch = () => {
      const replacement = {
        id: entry.id,
        ...(command.kind === "resume" && entry.conversationId !== undefined
          ? { conversationId: entry.conversationId }
          : {}),
      };
      const remoteRole = entry.remote ? this.orchestration.view(entry.id) : undefined;
      if (entry.machine) {
        return this.startMachine(
          entry.placement?.kind === "remote" ? entry.placement.host : null,
          entry.agent,
          entry.id,
          undefined,
          replacement.conversationId,
        );
      }
      const retiredOrchestrator = remoteRole?.role === "orchestrator" && !remoteRole.active;
      if (
        entry.remote &&
        (!remoteRole || retiredOrchestrator) &&
        entry.placement?.kind === "remote"
      ) {
        const host = entry.placement.host;
        const dispatcherCheckout =
          retiredOrchestrator || entry.branch === `Main checkout · ${host}`;
        return this.startMachine(
          host,
          entry.agent,
          entry.id,
          {
            repository: entry.repository,
            worktree:
              dispatcherCheckout || entry.branch === "Main checkout"
                ? entry.repository
                : entry.worktree,
            branch: dispatcherCheckout ? null : entry.branch,
          },
          replacement.conversationId,
          confirm,
        );
      }
      if (entry.remote && (remoteRole?.role !== "child" || remoteRole.takenOver))
        throw new Error("Remote phase 2 requires a local-orchestrator-owned child");
      if (entry.config) return this.startConfig(entry.agent, replacement);
      return this.startExisting(
        entry.repository,
        entry.worktree,
        entry.agent,
        confirm,
        replacement,
        remoteRole?.role === "child" ? { parentId: remoteRole.parentId } : undefined,
      );
    };
    const settle = this.sessions.reserveManualLaunch(entry.id);
    this.busySessions.add(entry.id);
    let started = false;
    try {
      started = (await launch()) !== undefined;
    } finally {
      this.busySessions.delete(entry.id);
      settle(started);
    }
    return;
  }
  if (command.kind === "stop" || command.kind === "close" || command.kind === "restart") {
    const entry = this.launched.get(command.id);
    if (!entry && command.kind !== "stop" && command.kind !== "close")
      throw new Error("Unknown session");
    const exited = this.executionOwner.view(command.id).exitCode !== undefined;
    if (command.kind === "stop") {
      if (!(await confirm({ kind: "stop" }))) return;
      this.orchestration.stopReviews(command.id);
      if (!exited) await this.deps.terminals.stop(command.id);
      return;
    }
    if (!exited) {
      if (command.kind === "close") throw new ApplicationError("session-running");
      throw new Error("Session is still running");
    }
    if (
      command.kind === "close" &&
      this.snapshot().terminals.some(
        (row) => row.orchestration?.role === "child" && row.orchestration.parentId === command.id,
      )
    )
      throw new ApplicationError(
        "session-has-children",
        this.snapshot().terminals.filter(
          (row) => row.orchestration?.role === "child" && row.orchestration.parentId === command.id,
        ).length,
      );
    const localCheckout =
      command.kind === "close" &&
      entry &&
      !entry.remote &&
      !entry.home &&
      !entry.config &&
      (!entry.dormant ||
        this.deps.worktrees.listRepositories().some((repo) => repo.path === entry.repository));
    const identity = localCheckout
      ? this.deps.worktrees.reviewIdentity(entry.repository, entry.worktree)
      : undefined;
    const sharedReview =
      command.kind === "close" ? this.checkoutHolds.review(command.id) : undefined;
    const ordinaryLocalClose = localCheckout && !sharedReview && identity === undefined;
    if (sharedReview) heldCheckout = sharedReview.hold;
    if (command.kind === "close" && entry) {
      if (!entry.home && !entry.config && this.checkoutHolds.busy(entry.worktree, heldCheckout))
        throw new ApplicationError("session-busy");
      if (
        [
          ...(ordinaryLocalClose
            ? []
            : [worktreeReservation(entry.repository, entry.worktree, entry.branch)]),
          `${entry.repository}\0:remote:${entry.worktree}`,
          `${entry.repository}\0${entry.worktree}`,
          `remote-main\0${entry.worktree}`,
        ].some((key) => key !== heldReservation && this.busyWorktrees.has(key))
      )
        throw new ApplicationError("session-busy");
      if (
        identity !== undefined &&
        this.snapshot().terminals.some((row) => row.worktree === entry.worktree && !row.exited)
      )
        throw new ApplicationError("session-running");
    }
    const cleanup = async (hold?: CheckoutHold) => {
      validateClose?.();
      if (
        command.kind === "close" &&
        (this.closed || (entry && this.launched.get(command.id) !== entry))
      )
        throw new Error("Session changed");
      if (ordinaryLocalClose) {
        // The path lease is already held. Classify the branch from Git after durable Close acceptance.
        const trees = await this.deps.worktrees
          .listWorktrees(entry.repository)
          .catch(() => undefined);
        const tree = trees?.find((row) => row.path === entry.worktree);
        const key = worktreeReservation(entry.repository, entry.worktree, tree?.branch);
        // Without Git, a terminal-only Close is safe if no branch operation could conflict.
        const busy =
          trees === undefined
            ? [...this.busyWorktrees].some(
                (reservation) =>
                  reservation !== heldReservation &&
                  reservation.startsWith(entry.repository + "\0"),
              )
            : key !== heldReservation && this.busyWorktrees.has(key);
        if (busy) throw new ApplicationError("session-busy");
        validateClose?.();
        if (this.closed || this.launched.get(command.id) !== entry)
          throw new Error("Session changed");
      }
      if (entry && sharedReview) {
        await this.orchestration.checkSharedReview(
          entry.id,
          entry.repository,
          entry.worktree,
          sharedReview.baseline,
        );
        validateClose?.();
      }
      if (entry && identity !== undefined && !sharedReview) {
        await this.cleanup.removeOwnedTree(
          entry.repository,
          entry.worktree,
          identity,
          async (branch, changes, automatic, fileCount) =>
            automatic === true ||
            (await this.deps.dialog?.(
              {
                ...(!closeSignal ? { userAction: true as const } : {}),
                title: "Remove review worktree?",
                accept: changes ? "Discard changes and remove" : "Remove worktree",
                removal: {
                  group: `review-close-${command.id}`,
                  item: {
                    id: command.id,
                    branch,
                    path: entry.worktree,
                    changes,
                    ...(fileCount !== undefined ? { fileCount } : {}),
                  },
                },
              },
              closeSignal ?? new AbortController().signal,
            )) === true,
          () => {
            validateClose?.();
            if (this.closed || this.launched.get(command.id) !== entry)
              throw new Error("Session changed");
          },
          command.id,
          onCloseReview,
          hold,
        );
        return;
      }
      if (entry?.remote) {
        const host = entry.placement?.kind === "remote" ? entry.placement.host : undefined;
        if (!host) throw new Error("Remote host placement is unavailable");
        try {
          await this.deps.terminals.kill(command.id, host);
        } catch {
          entry.remoteCleanup = "unreachable";
          this.refresh();
          console.error("Remote child close failed: remote_host_unreachable");
          throw new LaunchFailure("remote_host_unreachable");
        }
      } else if (!entry?.dormant) await this.deps.terminals.kill(command.id);
      this.removed(command.id);
    };
    if (command.kind === "restart") {
      if (!entry || entry.kind !== "shell") throw new Error("Only shells can restart");
      const launch = () => {
        if (entry.machine)
          return this.startMachine(
            entry.placement?.kind === "remote" ? entry.placement.host : null,
            "shell",
          );
        if (entry.remote && entry.placement?.kind === "remote" && entry.branch === "Main checkout")
          return this.startMachine(entry.placement.host, "shell", undefined, {
            repository: entry.repository,
            worktree: entry.repository,
            branch: null,
          });
        if (entry.config) return this.startConfig("shell");
        if (entry.home && entry.remote) {
          const target =
            entry.placement?.kind === "remote"
              ? this.deps.hosts?.shellTarget?.(entry.placement.host)
              : undefined;
          if (!target) throw new LaunchFailure("remote_host_unreachable");
          return this.startHomeShell(undefined, target);
        }
        if (entry.home) return this.startHomeShell();
        return this.startExisting(entry.repository, entry.worktree, "shell", confirm);
      };
      const settle = this.sessions.reserveManualLaunch(entry.id);
      this.busySessions.add(entry.id);
      let started = false;
      try {
        const terminalId = await launch();
        if (terminalId === undefined) return;
        started = true;
        await cleanup();
        return { terminalId };
      } finally {
        this.busySessions.delete(entry.id);
        settle(started);
      }
    } else if (entry) await this.closeSession(entry, cleanup, heldCheckout);
    else await cleanup();
    return;
  }
  if (command.kind === "elevate-dispatcher" || command.kind === "demote-dispatcher")
    throw new Error("Dispatcher roles require the trusted window");
  this.known(command.repository);
  if (command.kind === "prune-worktree" || command.kind === "cleanup-worktree") {
    await this.withRepository(command.repository, async () => {
      if ([...this.launched.values()].some((entry) => entry.worktree === command.worktree))
        throw new Error("Close this worktree's sessions first");
      const tree = (await this.worktrees(command.repository)).find(
        (tree) => tree.path === command.worktree,
      );
      const key = worktreeReservation(command.repository, command.worktree, tree?.branch);
      if (
        this.busyWorktrees.has(key) ||
        checkoutBusy(this.checkoutHolds, this.launched.values(), key, command.worktree)
      )
        throw new Error("This worktree is busy");
      const hold = this.checkoutHolds.acquire(command.worktree);
      if (!hold) throw new Error("This worktree is busy");
      this.busyWorktrees.add(key);
      try {
        if (command.kind === "cleanup-worktree")
          await this.deps.worktrees.cleanupBrokenWorktree(command.repository, command.worktree);
        else await this.deps.worktrees.pruneWorktree(command.repository, command.worktree);
        this.refresh();
      } finally {
        this.busyWorktrees.delete(key);
        hold.release();
      }
    });
    return;
  }
  if (command.kind === "delete-merged-worktrees") {
    await this.cleanup.deleteMerged(command.repository, confirm, command);
    return;
  }
  if (command.kind === "review-kept-worktrees") {
    await this.cleanup.reviewMerged(command.repository, confirm);
    return;
  }
  if (command.kind === "remove-repository") {
    await this.removeRepository(command.repository, () => confirm({ kind: "remove" }));
    return;
  }
  if (command.kind === "launch") {
    const human = [...this.launched.values()].find(
      (row) =>
        row.repository === command.repository &&
        row.worktree === command.worktree &&
        row.placement?.kind === "remote" &&
        !this.orchestration.view(row.id),
    );
    if (human?.reattachOnly) throw new LaunchFailure("remote_worktree_unavailable");
    if (human?.placement?.kind === "remote" && human.branch === "Main checkout") {
      const id = await this.startMachine(
        human.placement.host,
        command.run,
        undefined,
        {
          repository: command.repository,
          worktree: command.repository,
          branch: null,
        },
        undefined,
        confirm,
        validateClose,
        closeSignal,
        heldReservation,
        heldCheckout,
      );
      return id ? { terminalId: id } : undefined;
    }
    const id = await this.startExisting(
      command.repository,
      command.worktree,
      command.run,
      confirm,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      validateClose,
      closeSignal,
      heldReservation,
      heldCheckout,
    );
    return id ? { terminalId: id } : undefined;
  }
  // Only remote IDs can match host inventory. Local membership must be fresh
  // but need not wait for unrelated SSH discovery.
  const trees = command.worktree.startsWith("/foom-remote/")
    ? await this.worktrees(command.repository)
    : await this.deps.worktrees.listWorktrees(command.repository);
  const tree = trees.find((item) => item.path === command.worktree);
  if (!tree) throw new Error("Worktree was removed. Choose another checkout.");
  if (tree.path === command.repository)
    throw new Error("Worktree is missing or is the main checkout");
  await this.cleanup.removeIdleTree(
    command.repository,
    tree.path,
    async (branch, changes) => {
      const accepted = await confirm(
        changes
          ? { kind: "dirty-worktree", title: `Remove ${branch}?`, branch, path: tree.path, changes }
          : { kind: "remove" },
      );
      if (accepted) confirm.onRemoval?.("accepted");
      return accepted;
    },
    confirm.onRemoval,
  );
  this.refresh();
}

export function revokeConfig(this: ConfigLaunchContext, id: string): void {
  const token = this.configTokens.get(id);
  if (!token) return;
  this.configTokens.delete(id);
  void this.probes?.revoke(token).catch(() => undefined);
}

export function ensureProbeOpen(this: ConfigLaunchContext): void {
  if (this.closed) throw new Error("Foom config unavailable");
}

export async function configCredential(
  this: ConfigLaunchContext,
): Promise<{ token: string; env: Record<string, string> }> {
  const config = this.deps.config;
  if (!config || this.closed) throw new Error("Foom config unavailable");
  this.probes ??= new AgentProbes(
    {
      evaluateRules: this.deps.evaluateProbe,
      configStatus: async () => {
        if (!config.status) throw new Error("Foom config status unavailable");
        return config.status();
      },
      waitingChanged: () => {
        this.refresh();
      },
      create: async (spec) => {
        if (spec.id) this.probeIds.add(spec.id);
        try {
          return await this.deps.terminals.create(spec);
        } catch (error) {
          if (spec.id) this.probeIds.delete(spec.id);
          throw error;
        }
      },
      stop: async (id) => {
        await this.deps.terminals.stop(id);
      },
      kill: (id) => this.deps.terminals.kill(id),
      reply: async (id, data) => {
        if (!this.deps.terminals.reply) throw new Error("Probe input unavailable");
        this.input(id);
        await this.deps.terminals.reply(id, data);
      },
      screen: async (id) => {
        if (!this.deps.terminals.screen) throw new Error("Probe screen unavailable");
        return this.deps.terminals.screen(id);
      },
      show: async (id, agent, conversationId, owner, cwd, assertActive) => {
        const note = (await config.probeNotice?.(agent)) ?? false;
        assertActive();
        if (this.closed) throw new Error("Foom config unavailable");
        if (this.executionOwner.view(id).exitCode !== undefined)
          throw new Error("Probe exited during startup");
        const parent = [...this.configTokens].find(([, token]) => token === owner)?.[0];
        this.launched.set(id, {
          id,
          ...(parent ? { probeOwner: parent } : {}),
          kind: "agent",
          agent,
          config: true,
          probe: true,
          probeNote: note,
          repository: config.root,
          worktree: cwd,
          branch: null,
          attention: "evaluator",
          state: null,
          startedAt: this.now(),
          ...(conversationId === undefined ? {} : { conversationId }),
        });
        this.executionOwner.launched(id);
        this.refresh();
        if (parent) this.deps.placeChild?.(id, parent);
      },
      removed: (id) => {
        this.removed(id);
      },
    },
    config.root,
    undefined,
    undefined,
    this.deps.probeWaitingMs,
    this.now,
  );
  this.probeHttp ??= ProbeHttp.listen(this.probes).catch((error: unknown) => {
    this.probeHttp = undefined;
    throw error;
  });
  const http = await this.probeHttp;
  this.ensureProbeOpen();
  const token = this.probes.grant();
  return { token, env: { FOOM_CONFIG_TOKEN: token, FOOM_CONFIG_URL: http.url } };
}

export async function startConfig(
  this: ConfigLaunchContext,
  run: AgentId,
  replacement?: { id: string; conversationId?: string },
): Promise<string> {
  const config = this.deps.config;
  if (!config) throw new Error("Foom config is unavailable");
  await config.check();
  if (run === "shell") {
    const credential = await this.configCredential();
    try {
      const id = await this.startShell(
        { config: true, repository: config.root, worktree: config.root, branch: null },
        replacement?.id,
        config.cliDirectory,
        credential.env,
      );
      this.bindConfig(id, credential.token);
      return id;
    } catch (error) {
      await this.probes?.revoke(credential.token);
      throw error;
    }
  }
  if (this.enabled[run] !== true) throw new Error("This agent is turned off in preflight");
  await this.scanAgents(false);
  if (replacement) {
    const old = this.launched.get(replacement.id);
    if (!old || this.executionOwner.view(old.id).exitCode === undefined)
      throw new Error("Session is no longer exited");
    await this.queues.get(old.id);
    if (!old.dormant) await this.deps.terminals.kill(old.id);
    old.dormant = true;
  }
  const defaultArguments = this.defaultArguments[run] ?? [];
  let result: AgentLaunched;
  const credential = await this.configCredential();
  try {
    if (replacement) {
      this.executionOwner.reset(replacement.id);
      this.deps.verdicts.forget(replacement.id);
    }
    result = await this.agents.launch({
      agent: run,
      configEnvironment: credential.env,
      repository: config.root,
      worktree: config.root,
      cols: 80,
      rows: 24,
      defaultArguments,
      configCli: config.cliDirectory,
      sharedCheckout: true,
      ...(this.deps.environment ? { environment: this.deps.environment(run) } : {}),
      ...(replacement
        ? {
            terminalId: replacement.id,
            ...(replacement.conversationId === undefined
              ? {}
              : { conversationId: replacement.conversationId }),
          }
        : {}),
    });
  } catch (error) {
    await this.probes?.revoke(credential.token);
    if (replacement) this.executionOwner.markExited(replacement.id, -1);
    this.deps.onChange?.();
    throw error;
  }
  this.bindConfig(result.id, credential.token);
  const launchVersion = replacement
    ? (this.launched.get(replacement.id)?.launchVersion ?? 0) + 1
    : undefined;
  this.launched.set(result.id, {
    ...(launchVersion === undefined ? {} : { launchVersion }),
    id: result.id,
    ...(result.providerOrigin ? { providerOrigin: result.providerOrigin } : {}),
    startedAt: this.now(),
    launchFlags: [...defaultArguments],
    ...(result.environment?.length ? { environment: [...result.environment] } : {}),
    kind: "agent",
    agent: run,
    config: true,
    repository: config.root,
    worktree: config.root,
    branch: null,
    attention: result.attention,
    ...(replacement?.conversationId === undefined
      ? {}
      : { conversationId: replacement.conversationId }),
    ...(result.conversationId ? { conversationId: result.conversationId } : {}),
    bypass: result.bypass ?? hasBypassArgument(run, defaultArguments),
    ...(result.permissionLevel ? { permissionLevel: result.permissionLevel } : {}),
    state: null,
  });
  this.executionOwner.launched(result.id);
  this.persist();
  this.refresh();
  return result.id;
}

export function probeState(
  this: ConfigLaunchContext,
  id: string,
  state: TerminalState | null,
): TerminalState | null {
  if (state?.state === "needs_input") return state;
  const token = this.configTokens.get(id);
  const at = token ? this.probes?.waitingAt(token) : undefined;
  return at === undefined
    ? state
    : {
        id,
        execution: this.executionOwner.view(id).execution,
        verdictId: null,
        state: "needs_input",
        reason: "Probe waiting",
        signal: "probe:waiting",
        confidence: 1,
        timestamp: at,
        attentionKind: "unknown",
      };
}

export async function createWorktree(
  this: RepositoryOperationsContext,
  repository: string,
  branch: string,
  location: "root" | "adjacent" = this.location,
  host?: string,
): Promise<Worktree & { outcome: CreateOutcome }> {
  return this.withRepository(repository, async () => {
    const key = `${repository}\0${branch}`;
    if (
      this.busyWorktrees.has(key) ||
      checkoutBusy(this.checkoutHolds, this.launched.values(), key, undefined)
    )
      throw new Error("This worktree is busy");
    this.busyWorktrees.add(key);
    try {
      if (host !== undefined) {
        await this.deps.worktrees.validateBranch(repository, branch);
        const hosts = this.deps.hosts;
        if (!hosts) throw new LaunchFailure("remote_host_unreachable");
        const created = await hosts.worktree(host, repository, {
          operation: "create-worktree",
          branch,
        });
        const path = `/foom-remote/${locationId(JSON.stringify([host, created.path]))}`;
        if (checkoutBusy(this.checkoutHolds, this.launched.values(), key, path))
          throw new Error("This worktree is busy");
        hosts.rememberPlacement?.(repository, path, host, {
          repository: created.repository,
          path: created.path,
          branch: created.branch,
          identity: created.identity,
        });
        this.refresh();
        return {
          host,
          path,
          branch: created.branch,
          head: null,
          bare: false,
          locked: false,
          prunable: false,
          managed: false,
          outcome: "new",
        };
      }
      const created = await this.addWorktree(repository, branch, location);
      this.refresh();
      return created;
    } finally {
      this.busyWorktrees.delete(key);
    }
  });
}

export async function addWorktree(
  this: RepositoryOperationsContext,
  repository: string,
  branch: string,
  location: "root" | "adjacent",
): Promise<Worktree & { outcome: CreateOutcome }> {
  const { path, outcome } = await this.deps.worktrees.createWorktree(repository, branch, {
    location,
  });
  const created = (await this.deps.worktrees.listWorktrees(repository)).find(
    (tree) => tree.path === path,
  );
  if (!created) throw new Error("Created worktree is missing");
  if (
    checkoutBusy(
      this.checkoutHolds,
      this.launched.values(),
      worktreeReservation(repository, path, created.branch),
      path,
    )
  )
    throw new Error("This worktree is busy");
  return { ...created, outcome };
}

export async function removeWorktree(
  this: RepositoryOperationsContext,
  id: string,
  confirm: (branch: string, changes: string) => Promise<boolean>,
): Promise<boolean> {
  const entry = this.launched.get(id);
  if (!entry) throw new Error("Unknown worktree terminal");
  return this.cleanup.removeIdleTree(entry.repository, entry.worktree, confirm);
}

/** Display only; SSH selectors remain the registration and transport keys. */
export function machineHostName(
  host: string,
  registration?: Pick<RegisteredHost, "host" | "nickname">,
): string {
  return hostDisplayName(registration ?? { host });
}
