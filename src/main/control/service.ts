import { type LocalLedger, localReceipt } from "./local-ledger";
import type { LocalEffects, LocalReply, LocalRead } from "../../shared/terminal-host-local-policy";
import { localReads } from "./local-reads";
import { readOption } from "../../shared/control-read-options";
import { roleGuidance } from "../../shared/control-guidance";
import { boardPost, boardResolve } from "../../shared/message-board-validation";
import type { BoardAnswerNotice, MessageBoard } from "./message-board";
import { launchReasons, launchRefusals } from "../../shared/launch-failure";
import { remoteChildControl, remoteOrchestratorControl } from "./remote-control";
import { removalReasons } from "../worktree-outcome";
import { reserveRequest } from "./http-limits";
import { bundledManual } from "./manual";
import { PREVIEW_METHODS } from "./previews";
import type { PreviewBroker } from "./previews";
import type { McpConnection } from "../../shared/workspace";

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { locationId, metadataName, SessionMetadata } from "./metadata";
import { basename } from "node:path";
import type { WorkspaceTerminal } from "../../shared/workspace";
import { isAbsolute } from "node:path";
import { ControlError, exact, identifier, object } from "../../shared/control-validation";
import type { Principal, Role } from "./types";
import type { ControlLaunch } from "../control-launch";
import type { Operations } from "./operations";
import { ORCHESTRATION_METHODS } from "./orchestration";
import type { Orchestration } from "./orchestration";
import { DISPATCHER_METHODS, type Dispatcher } from "./dispatcher";

/** Allow client startup and managed-policy evaluation before showing attachment failure. */
export const MCP_CONNECTION_DEADLINE_MS = 30000;

export const BOARD_METHODS = ["board_threads", "board_read", "board_post", "board_resolve"];

const READ_ONLY = ["whoami", "sessions", "session_state"];
const dispatcherCli = new Map([
  ["prompt", "foom prompt ID --text TEXT --idempotency-key KEY"],
  ["wait_for", "foom wait-for ID... [--after JSON_ID_TO_REVISION] [--timeout-ms 0-30000]"],
]);

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

interface Grant {
  local?: AbortController;
  digest: Buffer;
  principal: Principal | null;
  calls: number;
  expiresAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  mcp?: McpConnection;
  mcpTimer?: ReturnType<typeof setTimeout>;
}

/** Main owns roles and scope. Adapters can only authenticate and dispatch validated requests. */
export class ControlService {
  readonly instanceId = randomUUID();
  private readonly grants = new Map<string, Grant>();
  private readonly unknown = digest(randomBytes(32).toString("hex"));
  private closed = false;
  private readonly metadata: SessionMetadata;
  constructor(
    readonly operations: Operations,
    private readonly source: () => readonly WorkspaceTerminal[] = () => [],
    private readonly orchestration?: Pick<Orchestration, "call"> &
      Partial<
        Pick<
          Orchestration,
          | "authorizeBoard"
          | "boardAnswered"
          | "boardAnswerRead"
          | "setBoard"
          | "hosts"
          | "bindAutomation"
          | "childLimit"
          | "pullRequest"
          | "canHandoff"
          | "handoffMetadata"
          | "reviewMetadata"
          | "canReadReview"
          | "childRead"
          | "childEvents"
          | "dispatcherHandoff"
        >
      >,
    private readonly connectionChanged: (
      id: string,
      state: McpConnection | undefined,
    ) => void = () => undefined,
    private readonly refused: (
      actor: Principal,
      method: string,
      status: "refused" | "succeeded",
      target: string | null,
    ) => Promise<void> = () => Promise.resolve(),
    readonly previews?: PreviewBroker,
    readonly board?: MessageBoard,
    readonly dispatcher?: Dispatcher,
  ) {
    if (board) this.orchestration?.setBoard?.(board);
    this.metadata = new SessionMetadata(
      source,
      (row) => this.orchestration?.pullRequest?.(row),
      (row, actor) => this.orchestration?.handoffMetadata?.(row, actor),
      (row) => this.orchestration?.reviewMetadata?.(row) ?? row.review,
      (row, actor) => this.orchestration?.canReadReview?.(actor, row.id) ?? false,
    );
  }

  boardChanged(answers?: readonly BoardAnswerNotice[]): void {
    this.orchestration?.childEvents?.publish();
    if (answers) this.orchestration?.boardAnswered?.(answers);
  }

  childLimit(): number {
    return this.orchestration?.childLimit?.() ?? 4;
  }

  prepare(
    repository: string,
    worktree: string,
    role: Role = "agent",
    parentId: string | null = null,
    sessionId?: string,
    source?: true,
  ): ControlLaunch {
    if (this.closed) throw new ControlError("unavailable");
    if (
      ![repository, worktree].every(
        (path) => isAbsolute(path) && path.length <= 4096 && !/\p{Cc}/u.test(path),
      ) ||
      !["agent", "orchestrator", "cli"].includes(role) ||
      (source === true && (role !== "agent" || parentId !== null || repository !== worktree))
    )
      throw new ControlError("invalid_request");
    if (parentId !== null) identifier(parentId);
    if (sessionId !== undefined) identifier(sessionId);
    const generation = randomUUID();
    const token = randomBytes(32).toString("hex");
    const grant: Grant = { digest: digest(token), principal: null, calls: 0 };
    this.grants.set(generation, grant);
    const bound = () => {
      if (!grant.principal) throw new ControlError("unauthorized");
      return grant.principal;
    };
    return {
      remoteCall:
        role === "orchestrator"
          ? remoteOrchestratorControl(this, bound)
          : remoteChildControl(this, bound),
      env: Object.freeze({
        FOOM_CONTROL_TOKEN: token,
        FOOM_CONTROL_INSTANCE: this.instanceId,
        FOOM_SESSION: sessionId ?? generation,
      }),
      bind: (terminalId, mcp = false) => {
        identifier(terminalId);
        if (this.grants.get(generation) !== grant || grant.principal)
          throw new ControlError("unauthorized");
        grant.principal = Object.freeze({
          generation,
          grantedAt: new Date().toISOString(),
          sessionId: sessionId ?? generation,
          repository,
          worktree,
          role,
          parentId,
          terminalId,
          ...(source ? { source } : {}),
        });
        this.orchestration?.bindAutomation?.(grant.principal, this.operations);
        if (mcp) {
          grant.mcp = "connecting";
          grant.mcpTimer = setTimeout(() => {
            grant.mcp = "not-connected";
            this.connectionChanged(terminalId, "not-connected");
          }, MCP_CONNECTION_DEADLINE_MS);
          grant.mcpTimer.unref();
          this.connectionChanged(terminalId, "connecting");
        }
      },
      dispose: () => {
        if (this.grants.get(generation) !== grant) return;
        if (grant.principal) {
          grant.local?.abort();
          this.operations.revoke(grant.principal);
          this.previews?.revoke(grant.principal);
          if (grant.principal.source) this.dispatcher?.exited(grant.principal.terminalId);
        }
        clearTimeout(grant.timer);
        clearTimeout(grant.mcpTimer);
        if (grant.principal) this.connectionChanged(grant.principal.terminalId, undefined);
        this.grants.delete(generation);
        this.orchestration?.childEvents?.publish();
      },
    };
  }

  /** Called only by the MCP adapter after a successful authenticated request. */
  mcpConnected(actor: Principal): void {
    this.assertActive(actor);
    const grant = this.grants.get(actor.generation);
    if (!grant?.mcp || grant.mcp === "connected") return;
    clearTimeout(grant.mcpTimer);
    grant.mcp = "connected";
    this.connectionChanged(actor.terminalId, "connected");
  }

  grantCli(repository: string): { token: string; expiresAt: number } {
    if ([...this.grants.values()].filter((grant) => grant.principal?.role === "cli").length >= 4)
      throw new ControlError("capacity");
    const launch = this.prepare(repository, repository, "cli");
    launch.bind(randomUUID());
    const token = launch.env["FOOM_CONTROL_TOKEN"] ?? "";
    const actor = this.authenticate(token);
    const grant = this.grants.get(actor.generation);
    if (!grant) throw new ControlError("unauthorized");
    const expiresAt = Date.now() + 600000;
    grant.expiresAt = expiresAt;
    grant.timer = setTimeout(() => {
      launch.dispose();
    }, 600000);
    grant.timer.unref();
    return { token, expiresAt };
  }

  // Trusted main supplies explicit pairs for this lease. Capture grant
  // generations only. Neither terminal IDs nor host credentials grant roles.
  localReader(bindings: readonly { launch: LocalRead["launch"]; token: string }[]) {
    const bound = new Map<string, { epoch: string; grant: string }>();
    for (const { launch, token } of bindings) {
      const actor = this.authenticate(token);
      if (actor.role === "cli" || actor.terminalId !== launch.id || bound.has(launch.generation))
        throw new ControlError("unauthorized");
      bound.set(launch.generation, { epoch: launch.epoch, grant: actor.generation });
    }
    return localReads(this, ({ epoch, id, generation }) => {
      const binding = bound.get(generation);
      const actor =
        binding?.epoch === epoch ? this.grants.get(binding.grant)?.principal : undefined;
      if (!actor || actor.terminalId !== id) throw new ControlError("unauthorized");
      return actor;
    });
  }

  // Main explicitly pairs live host launches with independently authorized
  // orchestrators. Neither an inventory row nor a receipt grants authority.
  localEffects(
    ledger: LocalLedger,
    bindings: readonly { launch: LocalRead["launch"]; token: string }[],
  ): LocalEffects {
    const lease = new AbortController();
    const bound = new Map<
      string,
      (request: LocalRead, signal: AbortSignal) => Promise<LocalReply>
    >();
    // Pin main's principals without retaining bearer tokens. The authenticated
    // reconnect inventory may include launches unknown to the prior lease.
    const candidates = bindings.map(({ launch, token }) => ({
      launch: { ...launch },
      actor: this.authenticate(token),
    }));
    let started = false;
    const bind = () => {
      for (const { launch, actor } of candidates) {
        this.assertActive(actor);
        const grant = this.grants.get(actor.generation);
        const orchestration = this.orchestration;
        if (!grant || !orchestration?.authorizeBoard || grant.local)
          throw new ControlError("unauthorized");
        orchestration.authorizeBoard(actor);
        const { operations, signal, release } = ledger.bind(launch, actor, this.operations);
        const authority = new AbortController();
        grant.local = authority;
        const lifetime = AbortSignal.any([lease.signal, signal, authority.signal]);
        lifetime.addEventListener(
          "abort",
          () => {
            release();
            delete grant.local;
            operations.revoke(actor);
          },
          { once: true },
        );
        const { epoch, id, generation } = launch;
        bound.set(generation, async (request, caller) => {
          const cancellation = AbortSignal.any([lifetime, caller]);
          const active = () => {
            if (cancellation.aborted || request.launch.epoch !== epoch || request.launch.id !== id)
              throw new ControlError("unauthorized");
            this.assertActive(actor);
            orchestration.authorizeBoard?.(actor);
            return actor;
          };
          const scoped = operations.forRequest(cancellation, active);
          return localReads(this, active, async (_, method, params) => {
            active();
            if (method === "operation_status") return localReceipt(scoped.lookup(actor, params));
            try {
              const result = await orchestration.call(
                actor,
                method,
                params,
                scoped,
                active,
                cancellation,
              );
              active();
              return localReceipt(result);
            } catch (error) {
              await this.refused(actor, method, "refused", null);
              throw error;
            }
          })(request);
        });
      }
    };
    return {
      invoke: async (request, signal) =>
        bound.get(request.launch.generation)?.(request, signal) ?? {
          status: 503,
          body: { error: "unavailable" },
        },
      reconcile: async (epoch, inventory) => {
        if (started || lease.signal.aborted) throw new ControlError("unauthorized");
        started = true;
        try {
          await ledger.reconcile(epoch, inventory);
          lease.signal.throwIfAborted();
          bind();
        } catch (error) {
          lease.abort();
          throw error;
        }
      },
      expire: (launch) => ledger.expire(launch),
      disconnect: () => {
        lease.abort();
      },
    };
  }

  authenticate(token: string): Principal {
    const candidate = digest(token);
    let found: Principal | undefined;
    // No caller-selected role/session, and no token stored in the lookup table.
    for (const grant of this.grants.values()) {
      if (timingSafeEqual(candidate, grant.digest) && grant.principal) found = grant.principal;
    }
    timingSafeEqual(candidate, this.unknown);
    if (!found) throw new ControlError("unauthorized");
    this.assertActive(found);
    return found;
  }

  assertActive(actor: Principal): void {
    const grant = this.grants.get(actor.generation);
    if (
      grant?.principal !== actor ||
      (grant.expiresAt !== undefined && Date.now() >= grant.expiresAt)
    )
      throw new ControlError("unauthorized");
  }

  authorize(actor: Principal, repository: string, parentId?: string): void {
    this.assertActive(actor);
    if (
      actor.repository !== repository ||
      (parentId !== undefined && parentId !== actor.terminalId)
    )
      throw new ControlError("not_found");
  }

  reserve(actor: Principal): () => void {
    this.assertActive(actor);
    const grant = this.grants.get(actor.generation);
    if (!grant) throw new ControlError("unauthorized");
    return reserveRequest(grant);
  }

  dispatch(actor: Principal, input: unknown): unknown {
    this.assertActive(actor);
    const request = object(input);
    exact(request, ["version", "instanceId", "method", "params"]);
    if (request["version"] !== 1 || request["instanceId"] !== this.instanceId)
      throw new ControlError("invalid_request");
    const params = object(request["params"]);
    switch (request["method"]) {
      case "release_cli": {
        exact(params, []);
        if (actor.role !== "cli") throw new ControlError("forbidden");
        clearTimeout(this.grants.get(actor.generation)?.timer);
        this.grants.delete(actor.generation);
        return { released: true };
      }
      case "manual":
        if (actor.role === "cli") throw new ControlError("forbidden");
        return bundledManual().read(params);
      case "whoami": {
        exact(params, ["errors"]);
        const errors = readOption(params, "errors");
        return {
          ...actor,
          guidance: roleGuidance(actor),
          repository: locationId(actor.repository),
          worktree: locationId(actor.worktree),
          name: metadataName(basename(actor.worktree)),
          ...(errors
            ? { removalReasons, launchReasons: { ...launchReasons, ...launchRefusals } }
            : {}),
          capabilities: this.capabilities(actor),
          tools: this.capabilities(actor).map((name) => ({
            name,
            cli:
              (actor.role === "dispatcher" ? dispatcherCli.get(name) : undefined) ??
              `foom ${name.startsWith("board_") ? name.replace("board_", "board ") : name === "list_previews" ? "previews" : name.replaceAll("_", "-")}`,
            ...(name === "wait_for" && actor.role !== "dispatcher"
              ? {
                  attentionWait:
                    "foom wait-for --attention [--cursor CURSOR] [--board-after EVENT] [--timeout SECONDS]",
                  longWait:
                    "foom wait-for [ID...] --until-event [--until handoff|attention] [--after JSON_ID_TO_EVENT] [--timeout SECONDS]",
                }
              : {}),
          })),
        };
      }
      case "sessions":
      case "session_state": {
        const result = this.metadata.read(actor, request["method"], params);
        this.assertActive(actor);
        if (request["method"] === "session_state")
          this.orchestration?.childRead?.(actor, identifier(params["id"]));
        return result;
      }
      case "operation_status":
        if (actor.role !== "orchestrator") throw new ControlError("forbidden");
        return this.operations.lookup(actor, params);
      default:
        throw new ControlError("forbidden");
    }
  }

  /**
   * Main-only: the human makes a running session the orchestrator or revokes it. The token
   * stays and the next request sees the new principal; the old one stops authenticating, so
   * a revoked orchestrator's in-flight operations end as they do when it exits.
   */
  setRole(terminalId: string, role: "agent" | "orchestrator" | "dispatcher"): void {
    if (this.closed) throw new ControlError("unavailable");
    identifier(terminalId);
    const grant = [...this.grants.values()].find(
      (entry) => entry.principal?.terminalId === terminalId && entry.principal.role !== "cli",
    );
    const current = grant?.principal;
    // An exited session has nothing left to revoke.
    if (!grant || !current) {
      if (role === "agent") return;
      throw new ControlError("not_found");
    }
    if (current.role === role) return;
    if (
      (role === "dispatcher" && (!current.source || !this.dispatcher)) ||
      (role === "orchestrator" && current.source)
    )
      throw new ControlError("forbidden");
    this.orchestration?.childEvents?.publish();
    grant.local?.abort();
    grant.principal = Object.freeze({
      ...current,
      role,
      parentId: null,
      grantedAt: new Date().toISOString(),
    });
    this.orchestration?.bindAutomation?.(grant.principal, this.operations);
    if (current.role === "orchestrator" || current.role === "dispatcher") {
      this.operations.revoke(current);
      this.previews?.revoke(current);
    }
  }

  takeOver(terminalId: string): void {
    this.previews?.takeOver(
      terminalId,
      [...this.grants.values()].flatMap((grant) => (grant.principal ? [grant.principal] : [])),
    );
  }

  /** Whether a grant generation still has a principal; protocol state lives no longer. */
  live(generation: string): boolean {
    const grant = this.grants.get(generation);
    if (!grant?.principal) return false;
    try {
      this.assertActive(grant.principal);
      return true;
    } catch {
      return false;
    }
  }

  /** Granted methods. Orchestration methods need a main-granted orchestrator principal. */
  capabilities(actor: Principal): string[] {
    if (actor.source)
      return ["whoami", "manual", ...(actor.role === "dispatcher" ? DISPATCHER_METHODS : [])];
    const views = actor.role === "cli" ? [] : ["manual", ...PREVIEW_METHODS];
    return actor.role === "orchestrator"
      ? [
          ...READ_ONLY,
          ...(this.board ? BOARD_METHODS : []),
          ...views,
          ...(this.orchestration ? ORCHESTRATION_METHODS.filter((name) => name !== "handoff") : []),
          ...(this.dispatcher?.canReport(actor) ? ["handoff"] : []),
          "operation_status",
        ]
      : [...READ_ONLY, ...views, ...(this.orchestration?.canHandoff?.(actor) ? ["handoff"] : [])];
  }

  /** Every method an agent could be granted; listing one grants nothing. */
  listed(actor: Principal): string[] {
    return actor.role === "cli" || actor.source
      ? this.capabilities(actor)
      : [
          ...this.capabilities({ ...actor, role: "orchestrator" }),
          ...(this.orchestration?.canHandoff?.(actor) ? ["handoff"] : []),
        ];
  }

  humanDecisions(input: unknown) {
    const snapshot = this.board?.decisions(input);
    if (!snapshot) throw new ControlError("unavailable");
    const orchestrators = Object.fromEntries(
      this.source().flatMap((row) =>
        row.orchestration?.role === "orchestrator" && row.orchestration.active
          ? [[row.id, locationId(row.repository)]]
          : [],
      ),
    );
    const decisions = { ...snapshot, orchestrators };
    return this.dispatcher?.decisions(input, decisions) ?? decisions;
  }

  /** Adapters' entry point: orchestration actions are asynchronous, the rest delegate to dispatch. */
  async call(actor: Principal, input: unknown, signal?: AbortSignal): Promise<unknown> {
    this.assertActive(actor);
    const request = object(input);
    const method = request["method"];
    if (actor.source) {
      if (method === "whoami" || method === "manual") return this.dispatch(actor, input);
      exact(request, ["version", "instanceId", "method", "params"]);
      if (request["version"] !== 1 || request["instanceId"] !== this.instanceId)
        throw new ControlError("invalid_request");
      if (
        actor.role !== "dispatcher" ||
        !this.dispatcher ||
        typeof method !== "string" ||
        !DISPATCHER_METHODS.includes(method)
      )
        throw new ControlError("forbidden");
      return this.dispatcher.call(
        actor,
        method,
        object(request["params"]),
        this.operations,
        this.metadata,
        this.board,
        () => {
          this.assertActive(actor);
        },
        signal,
      );
    }
    if (typeof method === "string" && BOARD_METHODS.includes(method)) {
      exact(request, ["version", "instanceId", "method", "params"]);
      if (request["version"] !== 1 || request["instanceId"] !== this.instanceId)
        throw new ControlError("invalid_request");
      const authorize = () => {
        this.assertActive(actor);
        if (
          actor.role !== "orchestrator" ||
          actor.parentId !== null ||
          !this.orchestration?.authorizeBoard
        )
          throw new ControlError("forbidden");
        this.orchestration.authorizeBoard(actor);
      };
      authorize();
      if (!this.board) throw new ControlError("unavailable", "feature-unavailable");
      const repository = locationId(actor.repository);
      const params = object(request["params"]);
      if (method === "board_threads") return this.board.threads(params, repository);
      if (method === "board_read") {
        const page = this.board.read(params, repository);
        const answers = page.posts.flatMap(({ id, answers }) => (answers ? [id] : []));
        if (answers.length) this.orchestration?.boardAnswerRead?.(actor, answers);
        return page;
      }
      const input = method === "board_post" ? boardPost(params) : boardResolve(params);
      const operation = await this.operations.begin(
        actor,
        method === "board_post" ? "board_post" : "board_resolve",
        input.idempotencyKey,
        JSON.stringify(input),
        input.thread ?? null,
      );
      if (!operation.created)
        return this.operations.lookup(actor, { operationId: operation.operationId });
      try {
        authorize();
        const result =
          method === "board_post"
            ? await this.board.append(
                `orchestrator:${repository}`,
                actor.generation,
                input,
                authorize,
                undefined,
                locationId(actor.worktree),
              )
            : await this.board.resolve(actor.generation, input, repository, authorize);
        authorize();
        return await this.operations.finish(
          actor,
          operation.operationId,
          "succeeded",
          "completed",
          result.thread,
        );
      } catch (error) {
        authorize();
        const refused =
          error instanceof ControlError &&
          ["not_found", "conflict", "capacity", "invalid_request", "forbidden"].includes(
            error.code,
          );
        return this.operations.finish(
          actor,
          operation.operationId,
          refused ? "failed" : "indeterminate",
          refused ? "refused" : "uncertain",
        );
      }
    }
    if (typeof method === "string" && PREVIEW_METHODS.includes(method)) {
      exact(request, ["version", "instanceId", "method", "params"]);
      if (request["version"] !== 1 || request["instanceId"] !== this.instanceId)
        throw new ControlError("invalid_request");
      if (actor.role === "cli") throw new ControlError("forbidden");
      if (!this.previews) throw new ControlError("unavailable", "feature-unavailable");
      const result = await this.previews.call(actor, method, request["params"]);
      this.assertActive(actor);
      return result;
    }
    if (actor.role === "orchestrator" && (method === "sessions" || method === "session_state")) {
      const result = object(this.dispatch(actor, input));
      const refresh = method === "sessions";
      if (!refresh && object(request["params"])["includeHosts"] !== true) return result;
      const hosts = (await this.orchestration?.hosts?.(refresh)) ?? [];
      this.assertActive(actor);
      return { ...result, hosts };
    }
    if (typeof method !== "string" || !ORCHESTRATION_METHODS.includes(method))
      return this.dispatch(actor, input);
    try {
      exact(request, ["version", "instanceId", "method", "params"]);
      if (request["version"] !== 1 || request["instanceId"] !== this.instanceId)
        throw new ControlError("invalid_request");
      const params = object(request["params"]);
      if (!this.orchestration || (method !== "handoff" && actor.role !== "orchestrator"))
        throw new ControlError(method === "handoff" ? "no_parent" : "forbidden");
      if (method === "handoff" && this.dispatcher?.canReport(actor)) {
        if (!this.orchestration.dispatcherHandoff)
          throw new ControlError("unavailable", "feature-unavailable");
        return await this.orchestration.dispatcherHandoff(actor, params, () => {
          this.assertActive(actor);
          if (!this.dispatcher?.canReport(actor)) throw new ControlError("no_parent");
        });
      }
      const result = await this.orchestration.call(
        actor,
        method,
        params,
        this.operations,
        () => {
          this.assertActive(actor);
        },
        signal,
        method === "wait_for" ? () => this.refused(actor, method, "succeeded", null) : undefined,
      );
      this.assertActive(actor);
      if (method === "tail")
        await this.refused(
          actor,
          method,
          "succeeded",
          typeof params["id"] === "string" ? params["id"] : null,
        );
      return result;
    } catch (error) {
      await this.refused(actor, method, "refused", null);
      throw error;
    }
  }

  close(): void {
    this.closed = true;
    for (const grant of this.grants.values()) {
      grant.local?.abort();
      clearTimeout(grant.timer);
      clearTimeout(grant.mcpTimer);
      if (grant.principal) this.connectionChanged(grant.principal.terminalId, undefined);
      if (grant.principal) {
        this.operations.revoke(grant.principal);
        this.previews?.revoke(grant.principal);
      }
    }
    this.grants.clear();
    this.orchestration?.childEvents?.publish();
  }
}
