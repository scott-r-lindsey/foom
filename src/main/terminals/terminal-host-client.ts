import { LocalShells } from "./local-shells";
import type { TerminalCursor } from "../../shared/setup";
import { DEFAULT_TERMINAL_CURSOR } from "../../shared/terminal-cursor";
import { WakeGuards } from "./wake-guards";
import type { WakeInput } from "../../shared/agent-wake";
import type { HostSnapshot, HostExitDiagnostic } from "./terminal-host-diagnostics";
import { watchHostLiveness } from "./terminal-host-liveness";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import {
  recordHostExit,
  recordHostTimeout,
  recordHostNearMiss,
  initializeHostLog,
  flushHostExits,
} from "./terminal-host-log";
import { HOST_PREPARATION_TIMEOUT_MS } from "../../shared/registered-hosts";
import { ApplicationError } from "../../shared/application-errors";
import { RemoteTransport } from "./remote-transport";
import type { RemoteTarget } from "../../shared/remote-host";
import type { ChildInput } from "../../shared/child-input";
import type { TerminalThemeChoice } from "../../shared/terminal-theme";
import {
  parseTerminalThemeChoice,
  resolveTerminalTheme,
  terminalPaletteKey,
} from "../../shared/terminal-themes";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { app, utilityProcess, nativeTheme } from "electron";
import type { Details, UtilityProcess } from "electron";
import type { TerminalTelemetry, TerminalSpec } from "../../shared/desktop";
import type { HostRequest, HostResponse } from "../../shared/terminal-host";
import { hostRequest, hostResponse } from "../../shared/terminal-host-protocol";

type Command = HostRequest extends infer R
  ? R extends HostRequest
    ? Omit<R, "request">
    : never
  : never;
type Pending = {
  type: Command["type"];
  id: string;
  resolve: (result: {
    lines: string[];
    signaled?: boolean;
    title?: string;
    cols?: number;
    rows?: number;
  }) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type HostDiagnostics = Partial<Pick<HostExitDiagnostic, "cause" | "snapshot">> & {
  reason?: string;
  serviceName: string;
  pid?: number | undefined;
  exitCode?: number;
  gone?: Pick<Details, "type" | "reason" | "exitCode">;
};

type Session = {
  alive: boolean;
  available: boolean;
  rawExitTail?: string[];
  hosted?: boolean;
  settingsRecipe: boolean;
  removal?: Promise<void>;
  view?: string;
  send?: (token: string, data: string, cursorBlink?: boolean) => void;
};

/** Main owns capabilities; the utility process owns PTYs and parses their output. */
export class TerminalHostClient {
  private readonly wakeGuards = new WakeGuards();
  recheckWake(force = false): void {
    this.wakeGuards.recheck(force);
  }
  private child: UtilityProcess | RemoteTransport | undefined;
  private readonly remotes = new Map<string, TerminalHostClient>();
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<number, Pending>();
  private probe:
    | {
        request: number;
        cancel: () => void;
        started: number;
        lateCycles: number;
        mainLagMs: number;
      }
    | undefined;
  private sequence = 0;
  private disposed = false;
  private shuttingDown = false;
  private stopping: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private diagnostics: HostDiagnostics | undefined;
  private releaseDiagnostics: (() => void) | undefined;
  private failure: Error | undefined;
  private lastMessageAt = 0;
  private captureSnapshot: (() => HostSnapshot) | undefined;
  private observeMessage: (() => number) | undefined;
  private stopObservation: (() => void) | undefined;

  imagePasteStatus(id: string): RemoteTransport["imagePasteStatus"] {
    const remote = this.remotes.get(id);
    if (!remote) return "available";
    return remote.child instanceof RemoteTransport ? remote.child.imagePasteStatus : "unavailable";
  }

  async imagePath(id: string, png: Uint8Array, signal: AbortSignal): Promise<string | undefined> {
    const remote = this.remotes.get(id);
    if (remote) return remote.imagePath(id, png, signal);
    if (!this.remote) {
      if (!this.sessions.get(id)?.alive) throw new Error("Terminal unavailable");
      return undefined;
    }
    if (!(this.child instanceof RemoteTransport)) throw new Error("Remote unavailable");
    return this.child.putImage(png, signal);
  }

  private themeChoice: TerminalThemeChoice = "follow";
  private themeKey = "";
  private cursor = DEFAULT_TERMINAL_CURSOR;

  setCursor(cursor: TerminalCursor): void {
    if (
      cursor.cursorStyle === this.cursor.cursorStyle &&
      cursor.cursorBlink === this.cursor.cursorBlink
    )
      return;
    this.cursor = cursor;
    for (const client of this.remotes.values()) client.setCursor(cursor);
    for (const id of this.sessions.keys()) this.notify({ type: "cursor", id, cursor });
  }

  setTheme(choice: TerminalThemeChoice): void {
    for (const client of this.remotes.values()) client.setTheme(choice);
    this.themeChoice = parseTerminalThemeChoice(choice);
    this.updateTheme();
  }

  private readonly updateTheme = () => {
    const theme = resolveTerminalTheme(this.themeChoice, nativeTheme.shouldUseDarkColors);
    const key = terminalPaletteKey(theme);
    if (this.themeKey === key) return;
    this.themeKey = key;
    for (const id of this.sessions.keys())
      this.notify({ type: "theme", id, dark: nativeTheme.shouldUseDarkColors, theme });
  };

  constructor(
    private readonly onExit: (id: string, code: number) => void,
    private readonly events: TerminalTelemetry = {},
    private readonly remote?: RemoteTarget,
  ) {
    nativeTheme.on("updated", this.updateTheme);
  }

  private shells?: LocalShells;
  async initializeShells(options: ConstructorParameters<typeof LocalShells>[0]) {
    const shells = new LocalShells(options, (message) => {
      this.deliver(message);
    });
    this.shells = shells;
    const rows = await shells.initialize();
    for (const [id, value] of rows ?? []) {
      if (typeof value === "string")
        this.sessions.set(id, {
          alive: true,
          available: true,
          hosted: true,
          settingsRecipe: false,
        });
    }
    return rows;
  }
  resumeShells() {
    this.shells?.start();
  }

  private start(): UtilityProcess | RemoteTransport {
    if (this.disposed) throw new Error("Terminal host disposed");
    if (this.child) return this.child;
    if (this.remote) {
      const child = new RemoteTransport(this.remote, app.getVersion());
      this.child = child;
      child.on("message", (message: unknown) => {
        this.receive(child, message);
      });
      child.once("exit", () => {
        this.fail(
          child,
          child.failureReason === "remote-host-unavailable"
            ? new ApplicationError("remote-host-unavailable")
            : child.launchFailure,
        );
      });
      return child;
    }
    this.releaseDiagnostics?.();
    this.failure = undefined;
    this.diagnostics = undefined;
    const diagnostics: HostDiagnostics = {
      serviceName: `Foom terminal host ${randomUUID()}`,
    };
    initializeHostLog(app.getPath("userData"));
    const child = utilityProcess.fork(join(__dirname, "../../terminal-host/terminal-host.js"), [], {
      serviceName: diagnostics.serviceName,
      stdio: ["ignore", "ignore", "ignore"],
    });
    this.child = child;
    this.diagnostics = diagnostics;
    this.lastMessageAt = performance.now();
    const lag = monitorEventLoopDelay({ resolution: 20 });
    lag.enable();
    this.observeMessage = () => {
      const delay = Math.max(0, lag.max / 1e6 - 20);
      lag.reset();
      return Math.round(delay);
    };
    this.stopObservation = () => lag.disable();
    this.captureSnapshot = () => {
      let hostMemoryKB: number | null = null;
      // Electron may already have removed a crashed process from its metrics.
      try {
        hostMemoryKB =
          app.getAppMetrics().find((metric) => metric.pid === (diagnostics.pid ?? child.pid))
            ?.memory.workingSetSize ?? null;
      } catch {
        /* Diagnostics must never obstruct terminal recovery. */
      }
      const now = performance.now();
      return {
        liveTerminals: [...this.sessions.values()].filter((session) => session.alive).length,
        hostMemoryKB,
        lastMessageAgeMs: Math.max(0, Math.round(now - this.lastMessageAt)),
        mainLagMs: Math.round(Math.max(0, lag.max / 1e6 - 20, this.probe?.mainLagMs ?? 0)),
      };
    };
    let abnormalExit = false;
    // xterm parser diagnostics can contain terminal data. Never collect host stderr.
    child.once("spawn", () => {
      diagnostics.pid = child.pid;
    });
    const gone = (_event: Electron.Event, details: Details) => {
      // Electron reports the fork's serviceName in name (not serviceName).
      if (details.type !== "Utility" || details.name !== diagnostics.serviceName) return;
      diagnostics.gone = {
        type: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
      };
      if (details.reason !== "clean-exit") abnormalExit = true;
      // The app and utility exit events have no documented ordering. Preserve
      // late crash details in the same error and log them separately for CI.
      if (this.diagnostics === diagnostics && this.failure)
        this.failure.message = this.failureMessage(diagnostics);
      if (abnormalExit) this.recordDiagnostic(diagnostics);
    };
    app.on("child-process-gone", gone);
    this.releaseDiagnostics = () => {
      lag.disable();
      app.removeListener("child-process-gone", gone);
    };
    child.on("message", (message: unknown) => {
      this.receive(child, message);
    });
    child.once("exit", (code) => {
      diagnostics.exitCode = code;
      diagnostics.cause ??= "host-exit";
      // A zero exit while serving requests is still an unexpected host failure.
      abnormalExit ||= code !== 0 || !this.disposed || this.pending.size > 0;
      if (abnormalExit) this.recordDiagnostic(diagnostics);
      this.fail(child);
    });
    return child;
  }

  private receive(child: UtilityProcess | RemoteTransport, message: unknown): void {
    if (this.child !== child || !hostResponse(message)) return;
    this.deliver(message, child);
  }

  private deliver(message: HostResponse, child?: UtilityProcess | RemoteTransport) {
    const observedLagMs = child ? (this.observeMessage?.() ?? 0) : 0;
    if (child) this.lastMessageAt = performance.now();
    const matches = (id: string) => Boolean(this.sessions.get(id)?.hosted) === !child;
    if (message.type === "activity") {
      const entries = message.entries.filter(
        (entry) => matches(entry.id) && this.sessions.get(entry.id)?.alive,
      );
      if (entries.length) this.events.onActivity?.(entries);
      return;
    }
    if (message.type === "pong") {
      if (message.id === "host" && this.probe?.request === message.request) {
        const probe = this.probe;
        const elapsedMs = Math.max(0, Math.round(performance.now() - probe.started));
        if (!this.remote && elapsedMs >= 1000)
          recordHostNearMiss(app.getPath("userData"), {
            kind: "late-reply",
            replyLatencyMs: elapsedMs,
            probeElapsedMs: elapsedMs,
            lateCycles: probe.lateCycles,
            mainLagMs: Math.max(observedLagMs, probe.mainLagMs),
          });
        this.probe.cancel();
        this.probe = undefined;
      }
      return;
    }
    if (!matches(message.id)) return;
    const session = this.sessions.get(message.id);
    if (message.type === "evidence") {
      if (session?.alive) this.events.onEvidence?.(message.id, message.evidence);
    } else if (message.type === "foreground") {
      if (session?.alive) this.events.onForeground?.(message.id, message.name);
    } else if (message.type === "shell-state") {
      if (session?.alive) this.events.onShellState?.(message.id, message.state);
    } else if (message.type === "output") {
      if (session?.alive) this.events.onOutput?.(message.id);
    } else if (message.type === "quiet") {
      if (session?.alive) this.events.onQuiet?.(message.id);
    } else if (message.type === "data") {
      if (session?.view === message.view)
        session.send?.(
          message.token,
          message.data,
          ...(message.cursorBlink === undefined ? [] : [message.cursorBlink]),
        );
    } else if (message.type === "exit") {
      if (session && child instanceof RemoteTransport && child.rawExitTail !== undefined)
        session.rawExitTail = child.rawExitTail;
      if (session?.hosted && message.code === -1) session.available = false;
      if (!session?.alive) return;
      session.alive = false;
      this.onExit(message.id, message.code);
    } else {
      const pending = this.pending.get(message.request);
      if (!pending || pending.id !== message.id) return;
      this.pending.delete(message.request);
      clearTimeout(pending.timer);
      // A kill can remove the host session before its reply times out. Only
      // confirmed local exit makes an absent ID equivalent to that lost reply.
      if (
        message.type === "error" &&
        message.reason === "unknown-terminal" &&
        pending.type === "kill" &&
        !this.remote &&
        session?.available &&
        !session.alive
      ) {
        pending.resolve({ lines: [] });
        return;
      }
      if (message.type === "error")
        pending.reject(
          child instanceof RemoteTransport
            ? child.failureReason === "remote-host-unavailable"
              ? new ApplicationError("remote-host-unavailable")
              : (child.launchFailure ?? new Error("Terminal host operation failed"))
            : new Error("Terminal host operation failed"),
        );
      else pending.resolve(message);
    }
  }

  private recordDiagnostic(diagnostics: HostDiagnostics): void {
    if (this.diagnostics === diagnostics && this.captureSnapshot)
      diagnostics.snapshot ??= this.captureSnapshot();
    diagnostics.cause ??= "host-exit";
    console.error("Terminal host diagnostic:", JSON.stringify(diagnostics));
    recordHostExit(app.getPath("userData"), {
      ...diagnostics,
      reason: diagnostics.reason ?? diagnostics.gone?.reason ?? "unexpected-exit",
    });
  }

  private checkLiveness(child: UtilityProcess | RemoteTransport): void {
    if (this.child !== child || this.probe) return;
    const request = ++this.sequence;
    const started = performance.now();
    const cancel = watchHostLiveness(
      () => {
        if (this.diagnostics) {
          this.diagnostics.reason = "liveness-timeout";
          this.diagnostics.cause = "watchdog-kill";
        }
        this.fail(child);
      },
      (record) => {
        if (this.probe) {
          this.probe.lateCycles = record.lateCycles;
          this.probe.mainLagMs = Math.max(this.probe.mainLagMs, record.mainLagMs);
        }
        if (!this.remote) recordHostNearMiss(app.getPath("userData"), record);
      },
    );
    this.probe = { request, cancel, started, lateCycles: 0, mainLagMs: 0 };
    try {
      child.postMessage({ type: "ping", id: "host", request });
    } catch {
      if (this.diagnostics) this.diagnostics.reason = "send-failure";
      this.fail(child);
    }
  }

  private failureMessage(diagnostics: HostDiagnostics): string {
    return `Terminal host stopped: ${JSON.stringify(diagnostics)}`;
  }

  private fail(child: UtilityProcess | RemoteTransport, failure?: Error): void {
    if (this.child !== child) return;
    if (this.diagnostics) {
      if (this.captureSnapshot) this.diagnostics.snapshot ??= this.captureSnapshot();
      this.diagnostics.cause ??=
        this.diagnostics.exitCode === undefined ? "foom-kill" : "host-exit";
    }
    this.stopObservation?.();
    this.child = undefined;
    if (this.probe) this.probe.cancel();
    this.probe = undefined;
    child.kill();
    const diagnostics = this.diagnostics;
    if (diagnostics && diagnostics.exitCode === undefined) {
      diagnostics.reason ??= this.disposed ? "disposal-timeout" : "transport-failure";
      this.recordDiagnostic(diagnostics);
    }
    const error =
      failure ??
      new Error(diagnostics ? this.failureMessage(diagnostics) : "Terminal host stopped", {
        cause: diagnostics,
      });
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const [id, session] of this.sessions) {
      if (session.hosted) continue;
      delete session.send;
      session.available = false;
      if (session.alive) {
        session.alive = false;
        if (!this.disposed) this.onExit(id, -1);
      }
    }
  }

  private async request(command: Command): Promise<{
    lines: string[];
    signaled?: boolean;
    title?: string;
    cols?: number;
    rows?: number;
  }> {
    const request = ++this.sequence;
    const message = { ...command, request };
    if (!hostRequest(message)) throw new Error("Invalid terminal host request");
    if (this.shells && this.sessions.get(message.id)?.hosted) return this.shells.request(message);
    const child = this.start();
    const started = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          if (this.remote) {
            this.fail(child);
            return;
          }
          this.pending.delete(request);
          recordHostTimeout(
            app.getPath("userData"),
            command.type,
            Math.max(0, Math.round(performance.now() - started)),
          );
          reject(new Error("Terminal host request timed out"));
          this.checkLiveness(child);
        },
        command.type === "shutdown"
          ? 15000
          : this.remote && command.type === "create"
            ? 125000 + (this.remote.agent || this.remote.machine ? HOST_PREPARATION_TIMEOUT_MS : 0)
            : 10000,
      );
      this.pending.set(request, { type: command.type, id: command.id, resolve, reject, timer });
      try {
        child.postMessage(message);
      } catch {
        this.fail(child);
      }
    });
  }

  async create(input: TerminalSpec): Promise<string> {
    const { signal, ...spec } = input;
    signal?.throwIfAborted();
    if (this.disposed) throw new Error("Terminal host disposed");
    if (this.shuttingDown) throw new Error("Terminals are shutting down");
    const id = spec.id ?? randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,200}$/u.test(id) || this.sessions.has(id) || this.remotes.has(id))
      throw new Error("Invalid or occupied terminal ID");
    if (spec.remote) {
      if (this.remote) throw new Error("Nested remote target");
      const client = new TerminalHostClient(this.onExit, this.events, spec.remote);
      client.setTheme(this.themeChoice);
      client.setCursor(this.cursor);
      this.remotes.set(id, client);
      const local = { ...spec };
      delete local.remote;
      const creating = client.create({ ...local, id });
      const cancel = () => {
        if (client.child && "cancelStartup" in client.child) client.child.cancelStartup();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        await creating;
      } catch (error) {
        this.remotes.delete(id);
        await client.dispose();
        throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      return id;
    }
    this.sessions.set(id, {
      alive: true,
      available: true,
      hosted: !!(
        !this.remote &&
        spec.shellIntegration &&
        !spec.settingsRecipe &&
        // Foom config shells depend on the main-owned probe endpoint.
        !Object.keys(spec.env ?? {}).some((key) => /^FOOM_/iu.test(key)) &&
        this.shells?.enabled()
      ),
      settingsRecipe: spec.settingsRecipe ?? false,
    });
    try {
      await this.request({
        type: "create",
        id,
        spec,
        cursor: this.cursor,
        dark: nativeTheme.shouldUseDarkColors,
        theme: resolveTerminalTheme(this.themeChoice, nativeTheme.shouldUseDarkColors),
      });
    } catch (error) {
      // Creation may have completed after main gave up waiting. Remove that
      // app-owned ID rather than leaving an unreachable native process behind.
      this.notify({ type: "kill", id });
      this.sessions.delete(id);
      throw error;
    }
    return id;
  }

  async attach(id: string, send: NonNullable<Session["send"]>): Promise<void> {
    if (this.remotes.has(id)) return this.remotes.get(id)?.attach(id, send);
    const session = this.sessions.get(id);
    if (!session?.available || (!session.hosted && !this.child))
      throw new Error("Terminal host unavailable");
    session.send = send;
    const view = randomUUID();
    session.view = view;
    try {
      await this.request({ type: "attach", id, view });
    } catch (error) {
      if (session.view === view) {
        delete session.view;
        this.detach(id);
      }
      throw error;
    }
  }

  private notify(command: Command): void {
    if (
      this.disposed ||
      !this.sessions.get(command.id)?.available ||
      (!this.child && !this.sessions.get(command.id)?.hosted)
    )
      return;
    // Invalid/stale commands cannot leave an unhandled rejection in an IPC listener.
    void this.request(command).catch(() => {});
  }
  write(id: string, data: string): void {
    if (this.remotes.has(id)) {
      this.remotes.get(id)?.write(id, data);
      return;
    }
    this.notify({ type: "write", id, data });
  }
  async reply(id: string, data: string): Promise<void> {
    if (this.remotes.has(id)) return this.remotes.get(id)?.reply(id, data);
    await this.request({ type: "write", id, data });
  }
  async wakeInput(
    id: string,
    input: WakeInput,
    eligible: () => boolean = () => false,
  ): Promise<boolean> {
    if (this.remotes.has(id)) return false;
    const lease = await this.wakeGuards.create(() => !this.shuttingDown && eligible());
    if (!lease) return false;
    try {
      const result = await this.request({ type: "wake-input", id, input, guard: lease.token });
      if (result.signaled === undefined) throw new Error("Missing wake input result");
      return result.signaled;
    } finally {
      lease.release();
    }
  }
  async childInput(id: string, input: ChildInput): Promise<void> {
    if (this.remotes.has(id)) return this.remotes.get(id)?.childInput(id, input);
    await this.request({ type: "child-input", id, input });
  }
  resize(id: string, cols: number, rows: number): void {
    if (this.remotes.has(id)) {
      this.remotes.get(id)?.resize(id, cols, rows);
      return;
    }
    this.notify({ type: "resize", id, cols, rows });
  }
  private remoteAckBusy = false;
  private remoteAck: Extract<Command, { type: "acknowledge" }> | undefined;

  private flushRemoteAck(): void {
    const command = this.remoteAck;
    if (this.remoteAckBusy || !command) return;
    this.remoteAck = undefined;
    this.remoteAckBusy = true;
    void this.request(command).then(
      () => {
        this.remoteAckBusy = false;
        this.flushRemoteAck();
      },
      () => {
        // Counts belong to this stream. Never replay them after a disconnect.
        this.remoteAckBusy = false;
        this.remoteAck = undefined;
      },
    );
  }

  acknowledge(id: string, token: string, count: number): void {
    if (this.remotes.has(id)) {
      this.remotes.get(id)?.acknowledge(id, token, count);
      return;
    }
    if (!this.remote) {
      this.notify({ type: "acknowledge", id, token, count });
      return;
    }
    if (this.disposed || !this.child || !this.sessions.get(id)?.available) return;
    const command = { type: "acknowledge", id, token, count } as const;
    if (!hostRequest({ ...command, request: 1 })) return;
    const pending = this.remoteAck;
    if (pending?.token === token) {
      const total = pending.count + count;
      if (!Number.isSafeInteger(total)) return;
      pending.count = total;
    } else {
      // A new attachment token supersedes counts waiting for the old parser.
      this.remoteAck = command;
    }
    this.flushRemoteAck();
  }
  detach(id: string): void {
    if (this.remotes.has(id)) {
      this.remotes.get(id)?.detach(id);
      return;
    }
    this.remoteAck = undefined;
    const session = this.sessions.get(id);
    if (session) delete session.send;
    this.notify({ type: "detach", id });
  }
  async screen(
    id: string,
  ): Promise<{ lines: string[]; title: string; cols: number; rows: number }> {
    const remote = this.remotes.get(id);
    if (remote) return remote.screen(id);
    if (!this.sessions.get(id)?.available || (!this.sessions.get(id)?.hosted && !this.child))
      throw new Error("Terminal host unavailable");
    const result = await this.request({ type: "screen", id });
    if (result.title === undefined || result.cols === undefined || result.rows === undefined)
      throw new Error("Missing terminal title");
    return { lines: result.lines, title: result.title, cols: result.cols, rows: result.rows };
  }
  async tail(id: string, lines: number, { recover = false } = {}): Promise<string[]> {
    const remote = this.remotes.get(id);
    if (remote) return remote.tail(id, lines, { recover });
    const session = this.sessions.get(id);
    if (recover && session?.rawExitTail !== undefined) {
      if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10000)
        throw new Error("Invalid tail length");
      return session.rawExitTail.slice(-lines);
    }
    if (!session?.available || (!session.hosted && !this.child))
      throw new Error("Terminal host unavailable");
    return (await this.request({ type: "tail", id, lines })).lines;
  }
  async stop(id: string): Promise<boolean> {
    const remote = this.remotes.get(id);
    if (remote) return remote.stop(id);
    if (!this.sessions.get(id)?.alive) return false;
    const result = await this.request({ type: "stop", id });
    if (result.signaled === undefined) throw new Error("Missing terminal stop result");
    return result.signaled;
  }
  async kill(id: string, host?: string, profile?: string): Promise<void> {
    if (host) {
      const artifact = process.argv
        .find((arg) => arg.startsWith("--remote-agent-artifact="))
        ?.slice("--remote-agent-artifact=".length);
      const client = new TerminalHostClient(
        () => {},
        {},
        { host, cleanup: true, ...(profile ? { profile } : {}), ...(artifact ? { artifact } : {}) },
      );
      try {
        await client.create({ id, command: "/bin/sh", args: [], cwd: "/", cols: 80, rows: 24 });
      } finally {
        await client.dispose();
      }
      await this.remotes.get(id)?.dispose();
      this.remotes.delete(id);
      return;
    }
    const remote = this.remotes.get(id);
    if (remote) {
      await remote.kill(id);
      await remote.dispose();
      this.remotes.delete(id);
      return;
    }
    const session = this.sessions.get(id);
    if (!session) return;
    session.removal ??= this.removeSession(id, session).finally(() => {
      delete session.removal;
    });
    await session.removal;
  }

  private async removeSession(id: string, session: Session): Promise<void> {
    // Local recipes release their reservation on exit. Stop preserves that
    // notification and waits for termination before removing the host session.
    if (!this.remote && session.alive && session.settingsRecipe) await this.stop(id);
    // A failed host has no remaining screen to remove. Allow the renderer to restart.
    if ((this.child || session.hosted) && session.available)
      await this.request({ type: "kill", id });
    this.sessions.delete(id);
    // Successful recipe removal can dispose the PTY before a native exit arrives.
    if (session.alive && this.remote?.recipe) this.onExit(id, -1);
  }
  get runningCount(): number {
    const remoteCount = [...this.remotes.values()].reduce(
      (count, client) => count + client.runningCount,
      0,
    );
    return remoteCount + [...this.sessions.values()].filter((session) => session.alive).length;
  }
  get hasRunningSettingsRecipe(): boolean {
    return [...this.sessions.values()].some((session) => session.alive && session.settingsRecipe);
  }
  get hasPendingExits(): boolean {
    if ([...this.remotes.values()].some((client) => client.hasPendingExits)) return true;
    return this.child !== undefined;
  }
  waitForExit(): Promise<void> {
    return this.dispose();
  }
  shutdown(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.shuttingDown = true;
    this.wakeGuards.recheck(true);
    this.stopping = (async () => {
      if (this.remotes.size)
        await Promise.all([...this.remotes.values()].map((client) => client.shutdown()));
      if (this.remote) {
        this.sessions.clear();
        this.child?.kill();
        return;
      }
      if (this.child) await this.request({ type: "shutdown", id: "host" });
      await this.shells?.shutdown();
      this.sessions.clear();
    })().catch((error: unknown) => {
      this.shuttingDown = false;
      this.stopping = undefined;
      throw error;
    });
    return this.stopping;
  }
  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.disposed = true;
    this.shells?.disconnect();
    const guardsClosing = this.wakeGuards.dispose();
    nativeTheme.removeListener("updated", this.updateTheme);
    const child = this.child;
    const remoteClosing = Promise.all([...this.remotes.values()].map((client) => client.dispose()));
    const localClosing = new Promise<void>((resolve) => {
      if (!child) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.fail(child);
        resolve();
      }, 12000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.postMessage("shutdown");
      } catch {
        clearTimeout(timer);
        this.fail(child);
        resolve();
      }
    });
    this.closing = Promise.all([remoteClosing, localClosing, guardsClosing]).then(() =>
      flushHostExits(),
    );
    void this.closing.then(() => {
      this.releaseDiagnostics?.();
      this.releaseDiagnostics = undefined;
    });
    return this.closing;
  }
}
