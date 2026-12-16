import type { TerminalCursor } from "../shared/setup";
import { DEFAULT_TERMINAL_CURSOR } from "../shared/terminal-cursor";
import { isWakeInput, readyComposer, type WakeInput } from "../shared/agent-wake";
import { childInputBytes, type ChildInput } from "../shared/child-input";
import { TERMINAL_ENVIRONMENT } from "../shared/terminal-environment";
import { ForegroundProgram } from "./foreground-program";
import { cleanTitle, parseProgress } from "../shared/agent-evidence";
import type { AgentEvidence } from "../shared/agent-detection";
import { prepareShell } from "./shell-integration";
import type { TerminalTheme } from "../shared/terminal-theme";
import { TerminalActivityMeter } from "./terminal-activity";
import { terminalSnapshot } from "./terminal-snapshot";
import { TerminalColors } from "../shared/terminal-colors";
import { randomUUID } from "node:crypto";
import { spawn } from "node-pty";
import type { IPty, IDisposable } from "node-pty";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import type { TerminalTelemetry, TerminalSpec } from "../shared/desktop";

type View = {
  token: string;
  send: (token: string, data: string, cursorBlink?: boolean) => void;
};
type OwnedGroup = { leaderExited: () => void; stop: () => Promise<void> };
type Session = {
  evidence: AgentEvidence;
  evidenceChanged: boolean;
  pty: IPty;
  screen: Terminal;
  cursor: Readonly<TerminalCursor>;
  serialize: SerializeAddon;
  colors: TerminalColors;
  subscriptions: IDisposable[];
  view?: View;
  pending: number;
  paused: boolean;
  parserPending: number;
  parserBlocked: boolean;
  viewBlocked: boolean;
  exited: boolean;
  exitSettled: Promise<void>;
  group?: OwnedGroup;
  stopGraceMs: number;
  terminationRequested: boolean;
  generation: number;
};

/** Utility-process state; no renderer is needed to consume PTY output. */
export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  private shuttingDown = false;
  private readonly pendingExits = new Map<Session, Promise<void>>();

  private readonly orphanedGroups = new Set<OwnedGroup>();
  private readonly activity: TerminalActivityMeter;
  constructor(
    private readonly onExit: (id: string, code: number) => void,
    private readonly events: TerminalTelemetry = {},
    private readonly ownGroup?: (pid: number, graceMs: number) => OwnedGroup,
    private readonly inputRefusal?: (pty: IPty, data: string) => Error | undefined,
  ) {
    this.activity = new TerminalActivityMeter(events);
  }

  create(
    spec: TerminalSpec,
    id: string = randomUUID(),
    dark: boolean | TerminalTheme = false,
    cursor = DEFAULT_TERMINAL_CURSOR,
  ): string {
    if (this.shuttingDown) throw new Error("Terminals are shutting down");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        !spec.replaceEnvironment &&
        value !== undefined &&
        !/^(npm_|ELECTRON_|FOOM_|CLAUDECODE$)/i.test(key)
      )
        env[key] = value;
    }
    const shell = prepareShell(spec);
    let pty: IPty;
    try {
      pty = spawn(spec.command, [...(shell?.args ?? spec.args)], {
        name: "xterm-256color",
        // The OS cleanup path forks a Node helper, incompatible with RunAsNode=false.
        useConptyDll: true,
        cols: spec.cols,
        rows: spec.rows,
        cwd: spec.cwd,
        env: {
          ...env,
          ...spec.env,
          ...TERMINAL_ENVIRONMENT,
        },
      });
    } catch (error) {
      shell?.dispose();
      throw error;
    }
    const screen = new Terminal({
      // A live program owns prompt redraw and cursor positioning on resize.
      reflowCursorLine: false,
      cursorStyle: cursor.cursorStyle,
      cursorBlink: cursor.cursorBlink,
      cols: spec.cols,
      rows: spec.rows,
      scrollback: 10000,
      allowProposedApi: true,
    });
    const serialize = new SerializeAddon();
    screen.loadAddon(serialize);
    const colors = new TerminalColors(screen.parser, dark, (data) => {
      if (this.nativeAvailable(session) && this.acceptsInput(session, data)) pty.write(data);
    });
    let settleExit: () => void;
    const exitSettled = new Promise<void>((resolve) => {
      settleExit = resolve;
    });
    const session: Session = {
      evidence: { title: "", progress: null },
      evidenceChanged: false,
      colors,
      pty,
      screen,
      cursor,
      serialize,
      subscriptions: [],
      pending: 0,
      paused: false,
      parserPending: 0,
      parserBlocked: false,
      viewBlocked: false,
      exited: false,
      exitSettled,
      stopGraceMs: process.platform !== "win32" && spec.settingsRecipe ? 5000 : 1000,
      terminationRequested: false,
      generation: 0,
    };
    if (this.ownGroup) session.group = this.ownGroup(pty.pid, session.stopGraceMs);
    const foreground = spec.shellIntegration
      ? new ForegroundProgram(
          spec.command,
          () => pty.process,
          (name) => {
            this.events.onForeground?.(id, name);
          },
        )
      : undefined;
    this.sessions.set(id, session);
    this.activity.start(id, () => this.readTail(session, 1).at(-1) ?? "");
    session.subscriptions = [
      {
        dispose: () => {
          foreground?.dispose();
        },
      },
      screen.onTitleChange((title) => {
        const cleaned = cleanTitle(title);
        if (session.evidence.title !== cleaned) {
          session.evidence.title = cleaned;
          session.evidenceChanged = true;
        }
      }),
      screen.parser.registerOscHandler(9, (data) => {
        const progress = parseProgress(data);
        if (!progress) return false;
        if (
          session.evidence.progress?.state !== progress.state ||
          session.evidence.progress.value !== progress.value
        ) {
          session.evidence.progress = progress;
          session.evidenceChanged = true;
        }
        return true;
      }),
      // Never answer clipboard queries or retain clipboard commands in screen state.
      // Only the live browser parser may request a main-owned clipboard write.
      screen.parser.registerOscHandler(52, () => true),
      // The host is the response owner, whether or not a renderer is attached.
      screen.onData((data) => {
        if (this.nativeAvailable(session) && this.acceptsInput(session, data)) pty.write(data);
      }),
      pty.onData((data) => {
        if (data && !session.exited) {
          this.events.onOutput?.(id);
          this.activity.output(id, data);
          foreground?.refresh(Date.now());
        }
        session.parserPending += data.length;
        if (session.parserPending > 262144) session.parserBlocked = true;
        this.updateFlow(session);
        screen.write(data, () => {
          if (!this.sessions.has(id)) return;
          if (data) this.activity.parsed(id);
          session.parserPending -= data.length;
          if (session.parserPending < 65536) session.parserBlocked = false;
          if (session.parserPending === 0 && session.evidenceChanged && !session.exited) {
            session.evidenceChanged = false;
            this.events.onEvidence?.(id, { ...session.evidence });
          }
          this.deliver(session, data);
          this.updateFlow(session);
        });
      }),
    ];
    if (shell)
      session.subscriptions.push(
        screen.parser.registerOscHandler(633, (data) => {
          const state = shell.parse(data);
          if (state && !session.exited) {
            foreground?.refresh(Date.now(), state);
            this.events.onShellState?.(id, state);
          }
          return Boolean(state);
        }),
      );
    let resolveExit: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    this.pendingExits.set(session, exited);
    // Keep this subscription after kill: killing a PTY only requests termination.
    const exitSubscription = pty.onExit(({ exitCode }) => {
      session.exited = true;
      foreground?.dispose();
      shell?.dispose();
      this.activity.remove(id);
      // A spontaneous exit can leave workers with no open PTY descriptors.
      // Retain just the group, independently of screen or tombstone lifetime.
      if (session.group) {
        session.group.leaderExited();
        this.orphanedGroups.add(session.group);
        void this.drainGroup(session.group).catch(() => {
          // Shutdown retries unconfirmed drains before the host can go idle.
        });
      }
      this.pendingExits.delete(session);
      exitSubscription.dispose();
      resolveExit();
      if (!this.sessions.has(id)) {
        settleExit();
        return;
      }
      // No program can redraw now. Preserve retained cursor-row output on resize.
      screen.options.reflowCursorLine = true;
      // Preserve the final screen, and report exit after queued output has parsed.
      screen.write("", () => {
        screen.options.cursorBlink = false;
        if (this.sessions.has(id)) this.onExit(id, exitCode);
        settleExit();
      });
    });
    return id;
  }

  private get(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error("Unknown terminal ID");
    return session;
  }

  private deliver(session: Session, data: string): void {
    if (!session.view) return;
    session.pending += data.length;
    if (session.pending > 262144) session.viewBlocked = true;
    this.updateFlow(session);
    session.view.send(session.view.token, data);
  }

  private acceptsInput(session: Session, data: string) {
    return !this.inputRefusal?.(session.pty, data);
  }

  private nativeAvailable(session: Session): boolean {
    // ConPTY kill closes the native handle before its asynchronous exit callback.
    return !session.exited && !(process.platform === "win32" && session.terminationRequested);
  }

  private updateFlow(session: Session): void {
    const blocked =
      !this.shuttingDown &&
      !session.terminationRequested &&
      (session.parserBlocked || session.viewBlocked);
    if (!this.nativeAvailable(session) || session.paused === blocked) return;
    session.paused = blocked;
    if (blocked) session.pty.pause();
    else session.pty.resume();
  }

  childInput(id: string, input: ChildInput): void {
    const session = this.get(id);
    const data = childInputBytes(input, session.screen.modes.bracketedPasteMode);
    if (!this.nativeAvailable(session)) throw new Error("Terminal unavailable");
    this.write(id, data);
  }

  /** Check the parsed live viewport in the same callback as the single PTY write. */
  async wakeInput(
    id: string,
    input: WakeInput,
    eligible: () => boolean = () => false,
  ): Promise<boolean> {
    if (!isWakeInput(input)) throw new Error("Invalid wake input");
    const session = this.get(id);
    return new Promise((resolve) => {
      session.screen.write("", () => {
        if (
          this.sessions.get(id) !== session ||
          !this.nativeAvailable(session) ||
          session.parserPending !== 0
        ) {
          resolve(false);
          return;
        }
        const buffer = session.screen.buffer.active;
        const lines = Array.from(
          { length: session.screen.rows },
          (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "",
        );
        if (!readyComposer(input.policy, lines, buffer.cursorY)) {
          resolve(false);
          return;
        }
        if (input.step === "check") {
          resolve(eligible());
          return;
        }
        const data =
          input.step === "cancel"
            ? "\x1b".repeat(input.policy.cancelKeys.length)
            : childInputBytes(
                { kind: "prompt", text: input.line },
                session.screen.modes.bracketedPasteMode,
              );
        // One synchronous host tick for each cancel/submit: no yield after this final check.
        // Main can still revoke concurrently within this check-to-write window; that one
        // write may escape revocation. Every later operation needs a fresh check.
        if (!eligible() || !this.acceptsInput(session, data)) {
          resolve(false);
          return;
        }
        session.pty.write(data);
        resolve(true);
      });
    });
  }

  write(id: string, data: string): void {
    const session = this.get(id);
    if (!this.nativeAvailable(session)) return;
    const refusal = this.inputRefusal?.(session.pty, data);
    if (refusal) throw refusal;
    session.pty.write(data);
  }

  setCursor(id: string, cursor: TerminalCursor): void {
    const session = this.get(id);
    session.screen.write("", () => {
      if (this.sessions.get(id) !== session) return;
      session.screen.options.cursorStyle = cursor.cursorStyle;
      if (!session.exited && cursor.cursorBlink !== session.cursor.cursorBlink) {
        session.screen.options.cursorBlink = cursor.cursorBlink;
        // Order the option with output without inserting bytes into a partial escape sequence.
        session.view?.send(session.view.token, "", cursor.cursorBlink);
      }
      session.cursor = cursor;
    });
  }

  setTheme(id: string, dark: boolean | TerminalTheme): void {
    const session = this.get(id);
    session.screen.write("", () => {
      if (!this.sessions.has(id)) return;
      session.colors.reset(dark);
      this.deliver(session, session.colors.snapshot());
    });
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.get(id);
    session.screen.resize(cols, rows);
    if (this.nativeAvailable(session)) session.pty.resize(cols, rows);
  }

  async attach(
    id: string,
    send: View["send"],
    reset = false,
    snapshotFits?: (token: string, data: string) => boolean,
  ): Promise<void> {
    this.detach(id);
    const session = this.get(id);
    const generation = session.generation;
    await new Promise<void>((resolve, reject) => {
      // A parser barrier makes the snapshot and subsequent live stream contiguous.
      session.screen.write("", () => {
        if (this.sessions.has(id) && generation === session.generation) {
          try {
            const token = randomUUID();
            const prefix = (reset ? "\x1bc" : "") + session.colors.snapshot();
            const snapshot =
              prefix +
              terminalSnapshot(
                session.screen,
                session.serialize,
                snapshotFits ? (data) => snapshotFits(token, prefix + data) : undefined,
              );
            session.view = { token, send };
            this.deliver(session, snapshot);
          } catch (error) {
            reject(new Error("Unable to snapshot terminal", { cause: error }));
            return;
          }
        }
        resolve();
      });
    });
  }

  detach(id: string): void {
    const session = this.get(id);
    delete session.view;
    session.generation++;
    session.pending = 0;
    session.viewBlocked = false;
    this.updateFlow(session);
  }

  acknowledge(id: string, token: string, count: number): void {
    const session = this.get(id);
    if (
      session.view?.token !== token ||
      !Number.isSafeInteger(count) ||
      count <= 0 ||
      count > session.pending
    )
      return;
    session.pending -= count;
    if (session.pending < 65536) session.viewBlocked = false;
    this.updateFlow(session);
  }

  async screen(
    id: string,
  ): Promise<{ lines: string[]; title: string; cols: number; rows: number }> {
    const session = this.get(id);
    return new Promise((resolve) => {
      session.screen.write("", () => {
        const buffer = session.screen.buffer.active;
        const lines: string[] = [];
        for (let row = 0; row < session.screen.rows; row++)
          lines.push(buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "");
        resolve({
          lines,
          title: session.evidence.title,
          cols: session.screen.cols,
          rows: session.screen.rows,
        });
      });
    });
  }

  async tail(id: string, lines: number): Promise<string[]> {
    if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10000)
      throw new Error("Invalid tail length");
    const session = this.get(id);
    return new Promise((resolve) => {
      session.screen.write("", () => {
        resolve(this.readTail(session, lines));
      });
    });
  }

  private readTail(session: Session, lines: number): string[] {
    const buffer = session.screen.buffer.active;
    // Cursor movement does not erase content. Trim only the unused blank suffix.
    let end = buffer.length;
    while (
      end > 0 &&
      !buffer
        .getLine(end - 1)
        ?.translateToString(true)
        .trim()
    )
      end--;
    const result: string[] = [];
    for (let index = Math.max(0, end - lines); index < end; index++) {
      result.push(buffer.getLine(index)?.translateToString(true) ?? "");
    }
    return result;
  }

  private terminate(session: Session): void {
    // ConPTY closes a native handle: repeating a successful request can crash the host.
    // A throwing request remains retryable; Unix can safely resend graceful signals.
    if (process.platform === "win32" && session.terminationRequested) return;
    session.pty.kill();
    session.terminationRequested = true;
  }

  kill(id: string): void {
    const session = this.get(id);
    this.detach(id);
    this.sessions.delete(id);
    this.activity.remove(id);
    for (const subscription of session.subscriptions) subscription.dispose();
    try {
      if (!session.exited) this.terminate(session);
    } finally {
      session.screen.write("", () => {
        session.screen.dispose();
      });
    }
  }

  get hasPendingExits(): boolean {
    return this.pendingExits.size > 0 || this.orphanedGroups.size > 0;
  }

  /** The process must stay alive until native PTY exit callbacks have drained. */
  async waitForExit(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(this.pendingExits.values()),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Terminal shutdown timed out"));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  dispose(): void {
    for (const id of this.sessions.keys()) this.kill(id);
  }

  get runningCount(): number {
    return [...this.sessions.values()].filter((session) => !session.exited).length;
  }

  /** Stop one process while retaining its screen and capability for recovery. */
  async stop(id: string): Promise<boolean> {
    const session = this.get(id);
    const signaled = !session.exited;
    if (signaled) await this.stopSession(session);
    else if (session.group) await this.drainGroup(session.group);
    // A caller can dispose the session after Stop. Deliver its exit first.
    await session.exitSettled;
    return signaled;
  }

  private async drainGroup(group: OwnedGroup): Promise<void> {
    await group.stop();
    this.orphanedGroups.delete(group);
  }

  private async stopSession(session: Session): Promise<void> {
    if (session.paused) {
      session.pty.resume();
      session.paused = false;
    }
    if (session.group) {
      session.terminationRequested = true;
      try {
        await session.group.stop();
      } finally {
        // A failed inspection can leave a live PTY without sending a signal.
        session.terminationRequested = false;
        this.updateFlow(session);
      }
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(force);
        clearTimeout(deadline);
        subscription.dispose();
        if (error) reject(error);
        else resolve();
      };
      const subscription = session.pty.onExit(() => {
        finish();
      });
      const force = setTimeout(() => {
        try {
          // ConPTY kill already terminates the process tree and rejects signals.
          if (process.platform !== "win32") session.pty.kill("SIGKILL");
        } catch (error) {
          finish(new Error("Unable to stop terminal", { cause: error }));
        }
      }, session.stopGraceMs);
      const deadline = setTimeout(() => {
        finish(new Error("A terminal did not exit; try quitting again."));
      }, session.stopGraceMs + 4000);
      try {
        this.terminate(session);
      } catch (error) {
        finish(new Error("Unable to stop terminal", { cause: error }));
      }
    });
  }

  /** Keep exit listeners alive until every PTY has actually stopped. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    try {
      const results = await Promise.allSettled([
        ...Array.from(this.orphanedGroups, (group) => this.drainGroup(group)),
        ...Array.from(this.pendingExits.keys(), (session) => this.stopSession(session)),
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      // Removed terminals may still have native exit callbacks in flight.
      await this.waitForExit();
      this.dispose();
    } catch (error) {
      this.shuttingDown = false;
      for (const session of this.pendingExits.keys()) this.updateFlow(session);
      throw error;
    }
  }
}
