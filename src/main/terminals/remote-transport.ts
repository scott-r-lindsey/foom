import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAgentInstall } from "../../shared/registered-host-recipes";
import { sshFailure } from "../../node-common/ssh-askpass";
import { createHash, randomBytes } from "node:crypto";
import { IMAGE_TIMEOUT_MS } from "../../shared/image-paste";
import type { ImagePut, ImagePutResult } from "../../shared/image-paste.d";
import type {
  HostManagement,
  HostResult,
  HostFailure,
  HostConnectionChecks,
} from "../../shared/registered-hosts.d";
import {
  HOST_MANAGEMENT_TIMEOUT_MS,
  HOST_PREPARATION_TIMEOUT_MS,
} from "../../shared/registered-hosts";
import {
  LaunchFailure,
  LocalLaunchRefusal,
  ReviewChecksPending,
} from "../../shared/launch-failure";
import { ControlError } from "../../shared/control-validation";
import {
  remoteControlResult,
  withLegacyValidationGuidance,
} from "../../shared/remote-agent-protocol";
import { ApplicationError } from "../../shared/application-errors";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { HostRequest } from "../../shared/terminal-host";
import type {
  RemoteTarget,
  RemoteRequest,
  RemoteInventory,
  RemoteInventoryResult,
} from "../../shared/remote-host";
import {
  RemoteFrames,
  RemoteMessages,
  remoteFrame,
  remoteHost,
  remoteRequest,
  remoteResponse,
  REMOTE_GONE_EXIT_CODE,
} from "../../shared/remote-host-protocol";
import {
  UnsupportedRemotePlatform,
  InvalidRemoteProbe,
  SshConnectionFailure,
  bootstrapArguments,
  selectHostArtifact,
  sshEnvironment,
} from "./remote-bootstrap";

const SSH_LOG_LIMIT = 16 * 1024;

/** OpenSSH's local diagnostics must never be inferred from remote stderr. */
function bootstrapSshLog() {
  let remove: (() => void) | undefined;
  try {
    const directory = mkdtempSync(join(tmpdir(), "foom-ssh-bootstrap-"));
    const path = join(directory, "ssh.log");
    const removeDirectory = () => {
      rmSync(directory, { recursive: true, force: true });
    };
    remove = removeDirectory;
    const fd = openSync(path, "wx+", 0o600);
    return {
      path,
      remove: removeDirectory,
      failure(): ReturnType<typeof sshFailure> {
        // Apply the bound when classifying a refusal. Successful replies need no diagnostic read.
        const size = fstatSync(fd).size;
        if (size > SSH_LOG_LIMIT) return "unreachable";
        const bytes = Buffer.alloc(size);
        const count = readSync(fd, bytes, 0, size, 0);
        return sshFailure(bytes.subarray(0, count).toString("utf8"));
      },
      dispose() {
        try {
          closeSync(fd);
        } finally {
          removeDirectory();
        }
      },
    };
  } catch {
    try {
      remove?.();
    } catch {
      console.warn("Unable to remove SSH bootstrap diagnostics");
    }
    throw new SshConnectionFailure("unreachable");
  }
}

type Connection = {
  child: ChildProcess;
  agentCalls: Map<number, { method: string; abort: AbortController }>;
  dead: boolean;
  exited: boolean;
  closed: boolean;
  deadline: ReturnType<typeof setTimeout> | undefined;
  grace: ReturnType<typeof setTimeout> | undefined;
  sentThemeKey: string | undefined;
  legacySnapshotView?: string;
  disposeDiagnostic?: () => void;
};

const imageHosts = new Set<string>();

/** Utility-client-shaped adapter. It never exposes SSH/daemon text as diagnostics. */
export class RemoteTransport extends EventEmitter {
  private connection: Connection | undefined;
  // An acknowledged session without an upload grant has a null owner.
  private imageOwner: string | null | undefined;
  private imageAbort: AbortController | undefined;
  private readonly expectedVersion: string;
  private readonly cancellation = new AbortController();
  connectionChecks: HostConnectionChecks | undefined;
  managementFailure: HostFailure = "unreachable";
  private artifactUnavailable = false;
  launchFailure: LaunchFailure | ReviewChecksPending | undefined;
  rawExitTail: string[] | undefined;

  /** Only local metadata or artifact validation may select this trusted reason. */
  get failureReason(): "remote-host-unavailable" | undefined {
    return this.artifactUnavailable ? "remote-host-unavailable" : undefined;
  }

  private checkAwaiting = true;
  private probeChild: ChildProcessWithoutNullStreams | undefined;
  private artifact: Awaited<ReturnType<typeof selectHostArtifact>> | undefined;
  private closed = false;
  private ready = false;
  private opened = false;
  private childPressure = false;
  private permissionMetadata = false;
  private readonly exitTailKey: string | undefined;
  private exitTailRecovery = false;
  private upgrades = 0;
  private retries = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private session: Extract<HostRequest, { type: "create" }> | undefined;
  private attachment: Extract<HostRequest, { type: "attach" }> | undefined;
  private dimensions: Extract<HostRequest, { type: "resize" }> | undefined;
  private theme: Extract<HostRequest, { type: "theme" }> | undefined;
  private cursorSupported = false;
  private validationSlots = false;
  private cursor: Extract<HostRequest, { type: "cursor" }>["cursor"] | undefined;
  private openingCursor: typeof this.cursor;
  private legacyToken: string | undefined;
  private confirmedThemeKey: string | undefined;
  private openingThemeKey: string | undefined;
  private themeSequence = 0;
  private confirmedThemeSequence = 0;
  private themeRequests = new Map<number, { key: string; sequence: number }>();
  private pending = new Map<number, string>();
  private internal = Number.MAX_SAFE_INTEGER;
  private restoring: number | undefined;
  private restoration = new Set<number>();

  private readonly freshConnection: boolean;

  constructor(
    private readonly target: RemoteTarget,
    expectedVersion: string,
    private management?: HostManagement | RemoteInventory | ImagePut,
    private readonly output?: (text: string, startLine?: boolean) => void,
    private readonly checkConnection = false,
  ) {
    super();
    this.expectedVersion = expectedVersion;
    // This invocation's secret stays in the transport and its private SSH requests.
    if (target.agent && !target.reattach && !target.agent.spec.orchestratorOrigin)
      this.exitTailKey = randomBytes(32).toString("hex");
    this.freshConnection =
      checkConnection || management?.type === "manage" || management?.type === "inventory";
    if (!remoteHost(target.host)) throw new Error("Invalid SSH host");
    if (target.agent)
      target.agent.activate = () => {
        if (!this.session || !this.ready || this.closed)
          throw new Error("Remote launch unavailable");
        this.send({ type: "agent-activate", id: this.session.id });
      };
    if (management?.type === "manage" && management.operation === "inspect" && management.partial)
      this.connectionChecks = {
        ssh: { state: "not-checked" },
        platform: { state: "not-checked" },
        artifact: { state: "not-checked" },
      };
    void selectHostArtifact(
      target,
      expectedVersion,
      undefined,
      undefined,
      this.cancellation.signal,
      this.connectionChecks
        ? (stage, result) => {
            if (this.connectionChecks) this.connectionChecks[stage] = result;
          }
        : undefined,
      output,
      checkConnection
        ? (child) => {
            this.probeChild = child;
          }
        : undefined,
      this.freshConnection,
    )
      .then((artifact) => {
        if (this.closed) return;
        if (artifact.version !== expectedVersion)
          throw new Error("Host application version mismatch");
        this.artifact = artifact;
        this.connect();
      })
      .catch((error: unknown) => {
        this.launchFailure =
          error instanceof LaunchFailure ? error : new LaunchFailure("remote_artifact_mismatch");
        this.managementFailure =
          error instanceof InvalidRemoteProbe
            ? "invalid-reply"
            : error instanceof SshConnectionFailure
              ? error.failure
              : error instanceof UnsupportedRemotePlatform
                ? "unsupported"
                : error instanceof LaunchFailure && error.reason === "remote_host_unreachable"
                  ? "unreachable"
                  : "version-mismatch";
        this.artifactUnavailable =
          error instanceof ApplicationError && error.code === "remote-host-unavailable";
        this.kill();
      });
  }
  private startupSent = false;

  /** Before open, disconnecting cannot strand a PTY. After open, the owner must close it. */
  cancelStartup(): boolean {
    return this.startupSent ? false : this.kill();
  }

  private dispatchOpen(request: number, reattach: boolean): void {
    const connection = this.connection;
    void (async () => {
      if (!reattach && !this.target.reattach && this.target.beforeOpen)
        await this.target.beforeOpen();
      if (this.closed || connection !== this.connection || !this.ready) return;
      this.send(this.openRequest(request, reattach));
    })().catch((error: unknown) => {
      if (this.closed || connection !== this.connection) return;
      this.launchFailure =
        error instanceof LaunchFailure ? error : new LaunchFailure("remote_prepare_refused");
      for (const [pending, id] of this.pending)
        this.emit("message", { type: "error", request: pending, id });
      this.pending.clear();
      this.kill();
    });
  }

  private openRequest(request: number, reattach: boolean): RemoteRequest {
    const session = this.session;
    if (!session) throw new Error("Remote session unavailable");
    if (this.target.cleanup) {
      this.startupSent = true;
      return this.target.profile
        ? { type: "session-close", id: session.id, request, profile: this.target.profile }
        : { type: "agent-close", id: session.id, request };
    }
    const restoring = reattach || this.target.reattach === true;
    const context = this.target.context && { ...this.target.context };
    const agent = !restoring && this.target.agent ? { ...this.target.agent.spec } : undefined;
    const machine = !restoring && this.target.machine ? { ...this.target.machine } : undefined;
    if (!this.permissionMetadata) {
      if (agent?.permissionLevel || machine?.permissionLevel)
        throw new LaunchFailure("remote_prepare_refused");
      if (context) delete context.reviewer;
      if (agent) delete agent.reviewer;
      if (machine) delete machine.reviewer;
    }
    this.startupSent = true;
    if (!restoring) this.openingThemeKey = this.themeKey();
    this.openingCursor = this.cursorSupported ? this.cursor : undefined;
    const metadata = {
      ...(this.openingCursor ? { cursor: this.openingCursor } : {}),
      dark: this.theme?.dark ?? false,
      ...(this.theme?.theme ? { theme: this.theme.theme } : {}),
      ...(this.target.profile ? { profile: this.target.profile } : {}),
      ...(context ? { context } : {}),
      ...(this.exitTailRecovery && this.exitTailKey ? { exitTailKey: this.exitTailKey } : {}),
    };
    if (agent && !this.childPressure) delete agent.childPressure;
    return agent
      ? {
          type: "agent-open",
          id: session.id,
          request,
          cols: session.spec.cols,
          rows: session.spec.rows,
          spec: this.validationSlots ? agent : withLegacyValidationGuidance(agent),
          ...metadata,
        }
      : {
          type: "open",
          id: session.id,
          request,
          cols: session.spec.cols,
          rows: session.spec.rows,
          reattach: restoring,
          ...metadata,
          ...(this.target.human ? { human: true } : {}),
          ...(machine ? { machine } : {}),
          ...(!reattach && this.target.trustOrigin ? { trustOrigin: this.target.trustOrigin } : {}),
          ...(!reattach && this.target.recipe ? { recipe: this.target.recipe } : {}),
          ...(this.target.checkout ? { checkout: this.target.checkout } : {}),
        };
  }
  private themeKey(): string {
    return JSON.stringify(this.theme?.theme ?? this.theme?.dark ?? false);
  }
  private pendingCursor() {
    if (this.cursorSupported && this.cursor && this.cursor !== this.openingCursor && this.session)
      return { type: "cursor" as const, id: this.session.id, cursor: this.cursor };
    return undefined;
  }
  private restoreState(restoreView: boolean): void {
    // Only replay a changed palette or a replacement whose reply was lost.
    // Reapplying an acknowledged theme erases application colors.
    const themeKey = this.themeKey();
    const missedTheme =
      themeKey !== this.connection?.sentThemeKey &&
      (themeKey !== this.confirmedThemeKey || this.themeSequence > this.confirmedThemeSequence);
    for (const command of [
      missedTheme ? this.theme : undefined,
      this.pendingCursor(),
      restoreView ? this.dimensions : undefined,
      restoreView ? this.attachment : undefined,
    ])
      if (command) {
        const request = --this.internal;
        this.restoration.add(request);
        this.send({ ...command, request });
      }
  }
  private send(message: RemoteRequest): void {
    const connection = this.connection;
    try {
      if (!remoteRequest(message) || !connection?.child.stdin?.writable)
        throw new Error("Remote unavailable");
      if (message.type === "theme") {
        connection.sentThemeKey = JSON.stringify(message.theme ?? message.dark);
        this.themeRequests.set(message.request, {
          key: connection.sentThemeKey,
          sequence: ++this.themeSequence,
        });
      }
      if (message.type === "attach" && !this.cursorSupported)
        connection.legacySnapshotView = message.view;
      connection.child.stdin.write(remoteFrame(message));
    } catch {
      if (connection) this.retireConnection(connection, "failure");
      throw new Error("Remote unavailable");
    }
  }
  private retireConnection(
    connection: Connection,
    reason: "failure" | "exit" | "close" | "dispose" | "upgrade",
    launchFailure?: LaunchFailure | ReviewChecksPending,
  ): void {
    if (connection.dead) return;
    // Detach synchronously, before signalling or notifying callers. Neither a
    // buffered response nor a reentrant/late process event can revive this stream.
    connection.dead = true;
    for (const { abort } of connection.agentCalls.values()) abort.abort();
    connection.agentCalls.clear();
    connection.disposeDiagnostic?.();
    this.imageOwner = undefined;
    this.imageAbort?.abort();
    clearTimeout(connection.deadline);
    this.connection = undefined;
    this.ready = false;
    this.restoring = undefined;
    this.restoration.clear();
    this.themeRequests.clear();
    const pending = reason === "upgrade" ? [] : [...this.pending];
    if (reason !== "upgrade") this.pending.clear();
    const signal = (name: NodeJS.Signals) => {
      try {
        connection.child.kill(name);
      } catch {
        // A failed graceful signal must not prevent escalation or retry progress.
      }
    };
    if (!connection.closed) {
      connection.grace = setTimeout(() => {
        connection.grace = undefined;
        if (!connection.exited) signal("SIGKILL");
        // Descendants can hold SSH's pipes open even after its process exits.
        connection.child.stdin?.destroy();
        connection.child.stdout?.destroy();
        connection.child.stderr?.destroy();
      }, 1000);
      if (!connection.exited) signal("SIGTERM");
    }
    if (!this.opened && reason !== "dispose")
      this.launchFailure ??= launchFailure ?? new LaunchFailure("remote_host_unreachable");
    for (const [request, id] of pending) this.emit("message", { type: "error", request, id });
    if (reason === "dispose" || reason === "upgrade" || this.closed) return;
    // Reserve one of five reconnect attempts exactly once, independently of close.
    if (!this.opened || this.retries >= 5) {
      this.launchFailure ??= new LaunchFailure("remote_host_unreachable");
      this.kill();
      return;
    }
    this.retries++;
    this.timer = setTimeout(() => {
      try {
        this.connect();
      } catch {
        this.kill();
      }
    }, 1000);
  }
  private connect(): void {
    const artifact = this.artifact;
    if (!artifact || this.closed) return;
    // No shell option, no SSH agent/key copying, no inherited Foom/control env.
    const env = sshEnvironment();
    const args = bootstrapArguments(
      this.target.host,
      artifact.version,
      artifact.sha256,
      artifact.size,
      artifact.upload.length,
      artifact.platform,
      artifact.arch,
      this.freshConnection,
    );
    const retained = this.probeChild;
    this.probeChild = undefined;
    const diagnostic = this.freshConnection && !retained ? bootstrapSshLog() : undefined;
    let child: ChildProcessWithoutNullStreams;
    try {
      child =
        retained ??
        spawn("ssh", diagnostic ? ["-E", diagnostic.path, "-o", "LogLevel=ERROR", ...args] : args, {
          env: diagnostic ? { ...env, LC_ALL: "C" } : env,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
    } catch (error) {
      diagnostic?.dispose();
      throw error;
    }
    const connection: Connection = {
      child,
      agentCalls: new Map(),
      dead: false,
      exited: false,
      closed: false,
      deadline: undefined,
      grace: undefined,
      sentThemeKey: undefined,
    };
    if (diagnostic) {
      connection.disposeDiagnostic = () => {
        delete connection.disposeDiagnostic;
        try {
          diagnostic.dispose();
        } catch {
          if (connection.closed) console.warn("Unable to remove SSH bootstrap diagnostics");
          else {
            // A client with the log open may prevent deletion until close.
            child.once("close", () => {
              try {
                diagnostic.remove();
              } catch {
                console.warn("Unable to remove SSH bootstrap diagnostics");
              }
            });
          }
        }
      };
    }
    this.connection = connection;
    let header = Buffer.alloc(0);
    let bootstrapped = false;
    let uploading = false;
    const frames = new RemoteFrames();
    const responses = new RemoteMessages();
    const { agentCalls } = connection;
    let hookEvents = 0;
    let agentReady = false;
    let agentPrepared = false;
    let controlErrorDetails = false;
    let controlLaunchRefusals = false;
    let controlLaunchRefusalReceipts = false;
    let deadline = setTimeout(() => {
      this.retireConnection(connection, "failure");
    }, 120000);
    connection.deadline = deadline;
    const receive = (bytes: Buffer) => {
      if (connection.dead || this.connection !== connection || this.closed) return;
      try {
        if (!bootstrapped) {
          header = Buffer.concat([header, bytes]);
          for (;;) {
            const end = header.indexOf(10);
            if (end < 0) {
              if (header.length > 32) throw new Error("Invalid bootstrap");
              return;
            }
            const line = header.subarray(0, end).toString("ascii");
            header = header.subarray(end + 1);
            if (line === "FOOM-UPLOAD" && !uploading) {
              this.output?.("Uploading daemon…\n", true);
              uploading = true;
              child.stdin.write(artifact.upload);
              continue;
            }
            if (line === "FOOM-LIBC-TOO-OLD" || line === "FOOM-LIBC-UNSUPPORTED") {
              this.managementFailure =
                line === "FOOM-LIBC-TOO-OLD" ? "libc-too-old" : "libc-unsupported";
              this.launchFailure = new LaunchFailure(
                line === "FOOM-LIBC-TOO-OLD"
                  ? "remote_host_libc_too_old"
                  : "remote_host_libc_unsupported",
              );
              throw new Error("Unsupported host libc");
            }
            if (line !== "FOOM-READY") throw new Error("Invalid bootstrap");
            this.output?.("Daemon ready · Inspecting…\n", true);
            bootstrapped = true;
            connection.disposeDiagnostic?.();
            this.send({
              type: "hello",
              build: artifact.sha256,
              inventoryPermissions: 1,
              agentWaitCancel: 1,
            });
            bytes = header;
            header = Buffer.alloc(0);
            break;
          }
        }
        frames.push(bytes, (wire) => {
          if (connection.dead || this.closed) return;
          if (!remoteResponse(wire)) throw new Error("Invalid remote response");
          if (wire.type === "fragment" && (!this.ready || wire.id !== this.session?.id))
            throw new Error("Foreign remote fragment");
          const value = responses.push(wire);
          if (!value) return;
          if (!this.ready) {
            if (value.type === "upgrade" && this.checkConnection) {
              this.managementFailure = "version-mismatch";
              this.kill();
              return;
            }
            if (value.type === "upgrade" && !this.opened && this.upgrades++ < 2) {
              this.retireConnection(connection, "upgrade");
              this.timer = setTimeout(() => {
                this.connect();
              }, 1000);
              return;
            }
            if (
              value.type !== "hello" ||
              (value.build !== artifact.sha256 && value.compatible !== 2)
            ) {
              this.managementFailure = "version-mismatch";
              throw new Error("Host version mismatch");
            }
            this.childPressure = value.childPressure === 1;
            this.permissionMetadata = value.inventoryPermissions === 1;
            this.exitTailRecovery = value.exitTailRecovery === 1;
            this.cursorSupported = value.terminalCursor === 1;
            this.validationSlots = value.validationSlots === 1;
            controlErrorDetails = value.controlErrorDetails === 1;
            controlLaunchRefusals = value.controlLaunchRefusals === 2;
            controlLaunchRefusalReceipts = value.controlLaunchRefusalReceipts === 1;
            // The daemon runs its own helper. The step digest binds argv but cannot
            // guarantee command echo or bind staged plugin bytes to the approval.
            const recipe = this.target.recipe;
            if (
              (recipe?.action === "install-plugin" && value.build !== artifact.sha256) ||
              (recipe && isAgentInstall(recipe) && value.agentInstallEcho !== 1)
            ) {
              this.managementFailure = "version-mismatch";
              this.launchFailure = new LaunchFailure("remote_artifact_mismatch");
              this.kill();
              return;
            }
            if (
              ((this.management?.type === "manage" &&
                this.management.operation === "inspect" &&
                this.management.agentDetails) ||
                this.target.recipe?.action === "install-plugin") &&
              value.agentSettings !== 1
            ) {
              this.managementFailure = "facts-unavailable";
              this.kill();
              return;
            }
            if (
              this.management?.type === "manage" &&
              (this.management.operation === "create-folder" ||
                (this.management.operation === "inspect" && this.management.target)) &&
              value.build !== artifact.sha256 &&
              value.hostRowCheck !== 1
            ) {
              this.managementFailure = "facts-unavailable";
              this.kill();
              return;
            }
            if (
              this.management?.type === "manage" &&
              (this.management.operation === "origin" ||
                this.management.operation === "create-folder" ||
                (this.management.operation === "inspect" && this.management.partial)) &&
              value.build !== artifact.sha256 &&
              value.hostPreflight !== 1
            ) {
              this.managementFailure = "facts-unavailable";
              this.kill();
              return;
            }
            if (
              this.management?.type === "manage" &&
              this.management.operation === "inspect" &&
              this.management.readOnly &&
              value.build !== artifact.sha256 &&
              value.hostFacts !== 1
            ) {
              this.managementFailure = "facts-unavailable";
              this.launchFailure = new LaunchFailure("remote_host_facts_unavailable");
              this.kill();
              return;
            }
            if (
              (!this.management &&
                !this.target.cleanup &&
                !this.opened &&
                !this.target.reattach &&
                value.build !== artifact.sha256 &&
                value.startupTheme !== 1) ||
              (this.target.machine &&
                !this.opened &&
                !this.target.reattach &&
                value.build !== artifact.sha256 &&
                value.humanMachines !== 1) ||
              (this.target.machine &&
                !this.target.machine.repository &&
                !this.target.checkout &&
                !this.opened &&
                !this.target.reattach &&
                value.machineHome === undefined) ||
              (this.target.trustOrigin &&
                !this.opened &&
                value.build !== artifact.sha256 &&
                value.originTrust !== 1)
            ) {
              this.launchFailure = new LaunchFailure("remote_host_facts_unavailable");
              this.kill();
              return;
            }
            if (
              this.target.machine &&
              !this.target.machine.repository &&
              !this.target.checkout &&
              !this.opened &&
              !this.target.reattach &&
              value.machineHome !== undefined
            ) {
              if (this.target.context)
                this.target.context = {
                  ...this.target.context,
                  repository: value.machineHome,
                  worktree: value.machineHome,
                };
              this.target.machineHome?.(value.machineHome);
            }
            if (this.checkConnection && value.hostCheckConnection !== 1) {
              this.managementFailure = "version-mismatch";
              this.kill();
              return;
            }
            // Reconnect's deadline covers open, state restoration and the entire
            // replay. Internal requests have no TerminalHostClient request timer.
            if (!this.opened) {
              clearTimeout(deadline);
              if (this.management || this.target.agent || this.target.machine) {
                deadline = setTimeout(
                  () => {
                    this.retireConnection(connection, "failure");
                  },
                  this.management
                    ? this.management.type === "image-put"
                      ? IMAGE_TIMEOUT_MS
                      : HOST_MANAGEMENT_TIMEOUT_MS
                    : HOST_PREPARATION_TIMEOUT_MS,
                );
                connection.deadline = deadline;
              }
            }
            this.ready = true;
            if (this.management) {
              const management = this.management;
              this.send(
                management.type === "manage" &&
                  management.operation === "inspect" &&
                  management.agentDetails &&
                  value.codexApprovalCheck === 1
                  ? { ...management, codexApprovalCheck: true }
                  : management,
              );
            }
            const session = this.session;
            if (session) {
              const request = this.opened ? --this.internal : session.request;
              if (this.opened) {
                this.restoring = request;
              }
              this.dispatchOpen(request, this.opened);
            }
            return;
          }
          if (value.type === "inventory-result") {
            if (this.checkConnection && !this.checkAwaiting)
              throw new Error("Unexpected check reply");
            this.checkAwaiting = false;
            if (this.management?.type !== "inventory" && this.management?.type !== "end-sessions")
              throw new Error("Unexpected inventory");
            if (!this.checkConnection) clearTimeout(deadline);
            this.emit("inventory", value);
            if (!this.checkConnection) this.kill();
            return;
          }
          if (value.type === "upgrade") throw new Error("Unexpected upgrade");
          if (value.type === "image-result") {
            const request = this.management;
            if (
              request?.type !== "image-put" ||
              value.id !== request.id ||
              value.owner !== request.owner ||
              value.upload !== request.upload
            )
              throw new Error("Foreign image result");
            clearTimeout(deadline);
            this.emit("image-result", value);
            this.kill();
            return;
          }
          if (value.type === "managed") {
            if (this.checkConnection && !this.checkAwaiting)
              throw new Error("Unexpected check reply");
            this.checkAwaiting = false;
            if (!this.management || this.management.type !== "manage")
              throw new Error("Unexpected management result");
            if (
              value.result.connection !== undefined ||
              (!value.result.ok &&
                ["host-key-unknown", "host-key-changed", "login-rejected"].includes(
                  value.result.reason,
                ))
            )
              throw new Error("Host supplied a local SSH observation");
            if (!this.checkConnection) clearTimeout(deadline);
            this.emit("managed", value.result);
            if (!this.checkConnection) this.kill();
            return;
          }
          if (this.management) throw new Error("Unexpected management response");
          if (value.type === "agent-failed") {
            if (!this.target.agent || value.id !== this.session?.id || this.opened)
              throw new Error("Unexpected failure");
            this.launchFailure = new LaunchFailure(value.reason, value.pressure);
            this.retireConnection(connection, "failure");
            return;
          }
          if (value.type === "activity") {
            if (!this.session || value.entries.some((entry) => entry.id !== this.session?.id))
              throw new Error("Foreign activity");
            this.emit("message", value);
            return;
          }
          if (value.type === "hello" || !this.session || value.id !== this.session.id)
            throw new Error("Foreign remote response");
          if (
            value.type === "agent-prepared" ||
            value.type === "agent-ready" ||
            value.type === "agent-hook" ||
            value.type === "agent-call" ||
            value.type === "agent-wait-cancel"
          ) {
            const agent = this.target.agent;
            if (!agent) throw new Error("Unexpected remote agent event");
            if (value.type === "agent-prepared") {
              if (this.opened || agentPrepared) throw new Error("Unexpected remote preparation");
              agentPrepared = true;
              agent.pressure?.(value.pressure ?? { measured: false });
              void agent
                .authorize()
                .then(() => {
                  if (!connection.dead && !this.closed && this.connection === connection) {
                    agent.start();
                    this.send({ type: "agent-start", id: value.id });
                  }
                })
                .catch((error: unknown) => {
                  // Disconnecting revokes the host preparation before it can spawn.
                  this.retireConnection(
                    connection,
                    "failure",
                    error instanceof ReviewChecksPending
                      ? error
                      : error instanceof ControlError || error instanceof LocalLaunchRefusal
                        ? new LaunchFailure("remote_host_unreachable", undefined, { cause: error })
                        : undefined,
                  );
                });
            } else if (value.type === "agent-ready") {
              if (!this.opened && !agentPrepared && !this.target.reattach)
                throw new Error("Remote spawn was not authorized");
              if (agentReady) throw new Error("Repeated remote agent metadata");
              this.imageOwner = value.imageOwner ?? null;
              agentReady = true;
              agent.ready(value.ready);
            } else if (value.type === "agent-hook") {
              if (!agentReady || ++hookEvents > 256)
                throw new Error("Remote hook backlog exceeded");
              void Promise.resolve(agent.hook(value.signal))
                .catch(() => {
                  this.retireConnection(connection, "failure");
                })
                .finally(() => {
                  hookEvents--;
                });
            } else if (value.type === "agent-wait-cancel") {
              if (!agentReady) throw new Error("Unexpected remote wait cancellation");
              const pending = agentCalls.get(value.call);
              // A completed reply can cross its cancellation on the wire.
              if (pending) {
                if (pending.method !== "wait_for") throw new Error("Unexpected call cancellation");
                agentCalls.delete(value.call);
                pending.abort.abort();
              }
            } else {
              if (!agentReady || agentCalls.size >= 4 || agentCalls.has(value.call))
                throw new Error("Remote relay backlog exceeded");
              const abort = new AbortController();
              agentCalls.set(value.call, { method: value.method, abort });
              void agent
                .call(
                  value.method,
                  value.params,
                  abort.signal,
                  controlLaunchRefusals,
                  controlLaunchRefusalReceipts,
                )
                .then((result) => {
                  if (abort.signal.aborted || this.closed || this.connection !== connection) return;
                  if (!remoteControlResult(result)) throw new Error("Invalid relay result");
                  this.send({
                    type: "agent-reply",
                    id: value.id,
                    call: value.call,
                    result:
                      result.type === "orchestrator-error" && !controlErrorDetails
                        ? { type: result.type, error: result.error }
                        : result,
                  });
                })
                .catch(() => {
                  if (!abort.signal.aborted) this.retireConnection(connection, "failure");
                })
                .finally(() => {
                  if (!abort.signal.aborted) agentCalls.delete(value.call);
                });
            }
            return;
          }
          if (value.type === "open-result") {
            if (value.request === this.restoring) {
              if (value.state !== "live") {
                // A definitive terminal outcome preserves the last displayed
                // screen and cannot consume/restart a transport retry allowance.
                if (value.state === "exited" && this.exitTailRecovery && this.exitTailKey)
                  this.rawExitTail = value.rawExitTail;
                this.kill();
                this.emit("message", {
                  type: "exit",
                  id: value.id,
                  code: value.state === "exited" ? value.code : REMOTE_GONE_EXIT_CODE,
                });
                return;
              }
              if (!this.target.agent) this.imageOwner = value.imageOwner ?? null;
              this.restoring = undefined;
              this.restoreState(true);
              // A hidden restored session may have neither a view nor a
              // reported size. Its open reply alone completes restoration.
              if (this.restoration.size === 0) {
                clearTimeout(deadline);
                this.retries = 0;
              }
              return;
            }
            if (
              this.target.reattach &&
              value.request === this.session.request &&
              value.state !== "live"
            ) {
              this.target.unavailable?.(
                value.state === "exited" ? value.code : REMOTE_GONE_EXIT_CODE,
              );
              this.pending.delete(value.request);
              this.emit("message", { type: "error", id: value.id, request: value.request });
              this.kill();
              return;
            }
            if (
              this.opened ||
              value.request !== this.session.request ||
              !this.pending.delete(value.request) ||
              value.state !== "live"
            )
              throw new Error("Unexpected open result");
            if (!this.target.agent) this.imageOwner = value.imageOwner ?? null;
            clearTimeout(deadline);
            this.opened = true;
            if (this.openingThemeKey !== undefined) this.confirmedThemeKey = this.openingThemeKey;
            if (this.target.reattach) this.restoreState(false);
            else {
              const cursor = this.pendingCursor();
              if (cursor) {
                const request = --this.internal;
                this.pending.set(request, cursor.id);
                this.send({ ...cursor, request });
              }
            }
            this.emit("message", {
              type: "result",
              id: value.id,
              request: value.request,
              lines: [],
            });
            return;
          }
          if (value.type === "result" || value.type === "error") {
            const theme = this.themeRequests.get(value.request);
            this.themeRequests.delete(value.request);
            if (theme && value.type === "result" && theme.sequence > this.confirmedThemeSequence) {
              this.confirmedThemeKey = theme.key;
              this.confirmedThemeSequence = theme.sequence;
            }
            if (value.request === this.restoring) throw new Error("Invalid open result");
            if (this.restoration.delete(value.request)) {
              if (value.type === "error") throw new Error("View restoration failed");
              // Attach's result follows the entire replay, including all fragments.
              if (this.restoration.size === 0) {
                clearTimeout(deadline);
                this.retries = 0;
              }
              return;
            }
            if (!this.opened && value.request === this.session.request && !this.target.cleanup)
              throw new Error("Invalid initial open result");
            if (value.request >= this.internal) return;
            if (!this.pending.delete(value.request)) return;
          }
          if (value.type === "data") {
            if (value.view !== this.attachment?.view) return;
            if (value.view === connection.legacySnapshotView) {
              delete connection.legacySnapshotView;
              this.legacyToken = value.token;
              // Legacy snapshots end in DEC mode 12 and DECSCUSR, with cursor
              // visibility on newer legacy builds. The default DECSET 12 is
              // indistinguishable from an app explicitly enabling that mode.
              const blinkDefault = "\x1b[?12h";
              const blink = value.data.length - "\x1b[?12h\x1b[0 q".length;
              if (
                this.cursor?.cursorBlink === false &&
                value.data.startsWith(blinkDefault + "\x1b", blink) &&
                /^\[[0-6] q$/.test(value.data.slice(blink + blinkDefault.length + 1))
              ) {
                this.emit("message", {
                  ...value,
                  data:
                    value.data.slice(0, blink) +
                    "\x1b[?12l" +
                    value.data.slice(blink + blinkDefault.length),
                });
                return;
              }
            }
          }
          this.emit("message", value);
        });
      } catch {
        if (this.managementFailure === "unreachable")
          this.managementFailure = bootstrapped
            ? this.ready
              ? "invalid-reply"
              : "version-mismatch"
            : "invalid-reply";
        this.retireConnection(connection, "failure");
      }
    };
    child.stdout.on("data", receive);
    child.stdin.on("error", () => {
      this.retireConnection(connection, "failure");
    });
    // Only explicit Settings checks opt into bounded display output. Never log stderr.
    if (this.output)
      child.stderr.on("data", (bytes: Buffer) => this.output?.(bytes.toString("utf8")));
    else child.stderr.resume();
    child.once("error", () => {
      this.retireConnection(connection, "failure");
    });
    const finish = (code: number | null, event: "exit" | "close") => {
      connection.exited = true;
      if (event === "close") {
        connection.closed = true;
        clearTimeout(connection.grace);
      }
      if (!connection.dead && !bootstrapped && code === 255 && diagnostic) {
        try {
          const reason = diagnostic.failure();
          if (reason !== "unreachable") {
            this.managementFailure = reason;
            if (this.connectionChecks) {
              this.connectionChecks.ssh = { state: "fail", reason };
              this.connectionChecks.platform = { state: "not-checked" };
              this.connectionChecks.artifact = { state: "not-checked" };
            }
          }
        } catch {
          // Keep the fixed transport failure when diagnostics are unavailable.
        }
      }
      this.retireConnection(connection, event);
    };
    child.once("exit", (code) => {
      finish(code, "exit");
    });
    child.once("close", (code) => {
      finish(code, "close");
    });
    if (retained) {
      const script = args.slice(args.indexOf("--") + 2).join(" ");
      child.stdin.write(`${String(Buffer.byteLength(script))}\n${script}`);
    }
  }

  /** Sequential read-only requests belonging to one explicitly requested check. */
  checkRequest(request: HostManagement | RemoteInventory): void {
    if (!this.checkConnection || !this.ready || this.closed || this.checkAwaiting)
      throw new Error("Check unavailable");
    this.checkAwaiting = true;
    this.management = request;
    this.send(request);
  }

  get imagePasteStatus(): "available" | "unsupported" | "unavailable" {
    if (this.imageOwner === undefined) return "unavailable";
    return this.imageOwner === null ? "unsupported" : "available";
  }

  async putImage(png: Uint8Array, signal: AbortSignal): Promise<string> {
    const owner = this.imageOwner;
    const id = this.session?.id;
    if (
      !owner ||
      !id ||
      !this.opened ||
      !this.ready ||
      this.closed ||
      imageHosts.has(this.target.host)
    )
      throw new Error("Image upload unavailable");
    signal.throwIfAborted();
    imageHosts.add(this.target.host);
    const cancellation = new AbortController();
    this.imageAbort = cancellation;
    const abort = () => {
      cancellation.abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    const request: ImagePut = {
      type: "image-put",
      id,
      owner,
      upload: randomBytes(16).toString("hex"),
      size: png.length,
      sha256: createHash("sha256").update(png).digest("hex"),
      data: Buffer.from(png).toString("base64"),
    };
    try {
      const result = await new Promise<ImagePutResult>((resolve, reject) => {
        const transport = new RemoteTransport(
          {
            host: this.target.host,
            ...(this.target.artifact ? { artifact: this.target.artifact } : {}),
          },
          this.expectedVersion,
          request,
        );
        const cancel = () => transport.kill();
        cancellation.signal.addEventListener("abort", cancel, { once: true });
        transport.once("image-result", (value: ImagePutResult) => {
          cancellation.signal.removeEventListener("abort", cancel);
          resolve(value);
        });
        transport.once("exit", () => {
          cancellation.signal.removeEventListener("abort", cancel);
          reject(new Error("Image upload unavailable"));
        });
        if (cancellation.signal.aborted) cancel();
      });
      signal.throwIfAborted();
      if (!result.ok || this.imageOwner !== owner || cancellation.signal.aborted)
        throw new Error("Image upload unavailable");
      return result.path;
    } finally {
      signal.removeEventListener("abort", abort);
      if (this.imageAbort === cancellation) this.imageAbort = undefined;
      imageHosts.delete(this.target.host);
    }
  }

  postMessage(message: HostRequest | "shutdown"): void {
    if (message === "shutdown") {
      this.kill();
      return;
    }
    if (this.closed) throw new Error("Remote transport closed");
    if (message.type === "shutdown") {
      this.emit("message", { type: "result", id: message.id, request: message.request, lines: [] });
      this.kill();
      return;
    }
    if (message.type === "create") {
      if (this.session) throw new Error("Remote transport already owns a session");
      this.session = message;
      this.cursor = message.cursor;
      this.theme = {
        type: "theme",
        id: message.id,
        request: message.request,
        dark: message.dark ?? false,
        ...(message.theme ? { theme: message.theme } : {}),
      };
      // A restore's create palette is a baseline, not an explicit theme change.
      // The daemon keeps the actual session colors until a later update.
      this.confirmedThemeKey = this.themeKey();
    } else {
      if (message.id !== this.session?.id || (message.type === "child-input" && !this.target.agent))
        throw new Error("Unsupported remote operation");
      if (message.type === "attach" || message.type === "detach") {
        this.legacyToken = undefined;
        this.attachment = message.type === "attach" ? message : undefined;
      }
      if (message.type === "resize") this.dimensions = message;
      if (message.type === "theme") this.theme = message;
      if (message.type === "cursor") {
        const blinkChanged = this.cursor?.cursorBlink !== message.cursor.cursorBlink;
        this.cursor = message.cursor;
        if (!this.cursorSupported || !this.opened) {
          if (!this.cursorSupported && blinkChanged && this.legacyToken && this.attachment)
            this.emit("message", {
              type: "data",
              id: message.id,
              view: this.attachment.view,
              token: this.legacyToken,
              data: "",
              cursorBlink: message.cursor.cursorBlink,
            });
          this.emit("message", {
            type: "result",
            id: message.id,
            request: message.request,
            lines: [],
          });
          return;
        }
      }
      if (!this.ready || this.restoring !== undefined) {
        this.emit("message", { type: "error", id: message.id, request: message.request });
        return;
      }
    }
    this.pending.set(message.request, message.id);
    if (this.ready) {
      if (message.type === "create") this.dispatchOpen(message.request, false);
      else this.send(message);
    }
  }
  kill(): boolean {
    if (this.closed) return false;
    this.closed = true;
    this.cancellation.abort();
    this.probeChild = undefined;
    clearTimeout(this.timer);
    if (this.connection) this.retireConnection(this.connection, "dispose");
    queueMicrotask(() => this.emit("exit", 0));
    return true;
  }
}

/** One SSH stream and one overall management deadline for a complete host check. */
export class RemoteCheckConnection {
  private failure: HostResult | undefined;
  private readonly abort = () => this.transport?.kill();
  private transport: RemoteTransport | undefined;
  private busy = false;
  private closed = false;
  constructor(
    private readonly target: RemoteTarget,
    private readonly version: string,
    private readonly signal: AbortSignal,
    private readonly output?: (text: string, startLine?: boolean) => void,
  ) {
    this.signal.addEventListener("abort", this.abort, { once: true });
  }
  private request(
    request: HostManagement | RemoteInventory,
  ): Promise<HostResult | RemoteInventoryResult> {
    // A failed connection remains failed for the rest of this batch. In
    // particular, an unavailable local artifact must not become unreachable.
    if (
      this.closed &&
      this.failure &&
      !this.busy &&
      !this.signal.aborted &&
      request.type === "manage"
    )
      return Promise.resolve(this.failure);
    if (this.closed || this.busy || this.signal.aborted)
      return Promise.reject(new Error("Check unavailable"));
    this.busy = true;
    return new Promise((resolve, reject) => {
      const existing = this.transport;
      const transport =
        existing ?? new RemoteTransport(this.target, this.version, request, this.output, true);
      this.transport = transport;
      const failure = (): HostResult => ({
        ok: false,
        reason: this.signal.aborted
          ? "cancelled"
          : transport.failureReason
            ? "artifact-unavailable"
            : transport.managementFailure,
        ...(transport.connectionChecks ? { connection: transport.connectionChecks } : {}),
      });
      if (!existing)
        transport.once("exit", () => {
          if (!this.closed) this.failure = failure();
          this.closed = true;
          this.signal.removeEventListener("abort", this.abort);
        });
      const cancel = () => transport.kill();
      const cleanup = () => {
        this.busy = false;
        this.signal.removeEventListener("abort", cancel);
        transport.removeListener("managed", managed);
        transport.removeListener("inventory", inventory);
        transport.removeListener("exit", exited);
      };
      const managed = (result: HostResult) => {
        cleanup();
        resolve(
          transport.connectionChecks
            ? { ...result, connection: transport.connectionChecks }
            : result,
        );
      };
      const inventory = (result: RemoteInventoryResult) => {
        cleanup();
        resolve(result);
      };
      const exited = () => {
        cleanup();
        this.closed = true;
        if (request.type !== "manage") reject(new Error("Check unavailable"));
        else resolve(failure());
      };
      transport.once("managed", managed);
      transport.once("inventory", inventory);
      transport.once("exit", exited);
      this.signal.addEventListener("abort", cancel, { once: true });
      if (existing) {
        try {
          transport.checkRequest(request);
        } catch {
          transport.kill();
        }
      }
      if (this.signal.aborted) cancel();
    });
  }
  async manage(request: HostManagement): Promise<HostResult> {
    const result = await this.request(request);
    if (!("ok" in result)) throw new Error("Invalid check reply");
    return result;
  }
  async inventory(request: RemoteInventory): Promise<RemoteInventoryResult> {
    const result = await this.request(request);
    if (!("type" in result)) throw new Error("Invalid check reply");
    return result;
  }
  close(): void {
    this.closed = true;
    this.signal.removeEventListener("abort", this.abort);
    this.transport?.kill();
  }
}

/** One bounded management connection, with no PTY or terminal ID. */
export function remoteManagement(
  target: RemoteTarget,
  version: string,
  request: HostManagement,
  signal?: AbortSignal,
  output?: (text: string, startLine?: boolean) => void,
): Promise<HostResult> {
  return new Promise((resolve) => {
    const transport = new RemoteTransport(target, version, request, output);
    const cancel = () => {
      transport.kill();
    };
    const finish = (result: HostResult) => {
      signal?.removeEventListener("abort", cancel);
      resolve(
        transport.connectionChecks ? { ...result, connection: transport.connectionChecks } : result,
      );
    };
    transport.once("managed", finish);
    transport.once("exit", () => {
      finish({
        ok: false,
        reason: signal?.aborted
          ? "cancelled"
          : transport.failureReason
            ? "artifact-unavailable"
            : transport.managementFailure,
      });
    });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

/** Profile-scoped reconciliation. IDs and context never enter the renderer. */
export function remoteInventory(
  target: RemoteTarget,
  version: string,
  request: RemoteInventory,
  signal?: AbortSignal,
): Promise<RemoteInventoryResult> {
  return new Promise((resolve, reject) => {
    const transport = new RemoteTransport(target, version, request);
    const cancel = () => transport.kill();
    let settled = false;
    transport.once("inventory", (value: RemoteInventoryResult) => {
      settled = true;
      signal?.removeEventListener("abort", cancel);
      resolve(value);
    });
    transport.once("exit", () => {
      signal?.removeEventListener("abort", cancel);
      if (!settled) reject(new Error("Remote inventory unavailable"));
    });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
