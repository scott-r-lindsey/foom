import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { LocalSessions } from "../../../src/terminal-host/local-sessions";

test.skipIf(process.platform === "win32").each(["normal", "SIGKILL"])(
  "the same shell and hidden output survive fixture app exit (%s)",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "local-pty-"));
    const idle = vi.fn();
    const host = new LocalSessions(idle);
    let screen = "";
    const client = {
      exit: vi.fn(),
      dropped: vi.fn(),
      output: (_launch: unknown, _token: string, data: string) => {
        screen += data;
        return true;
      },
    };
    let app = host.connect(client);
    // The test process owns the host. The fixture's pipe models connection
    // lifetime independently of its exit path, without opening a listener.
    const fixture = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
    });
    const closed = once(fixture, "close");
    fixture.stdout.once("end", app.disconnect);
    try {
      const launch = app.create("shell", {
        command: "/bin/sh",
        args: [],
        cwd: dir,
        cols: 80,
        rows: 24,
        replaceEnvironment: true,
        env: { PATH: "", PS1: "" },
      });
      await app.attach(launch);
      app.write(
        launch,
        "state=kept; echo BEFORE_$$; while [ ! -f go ]; do /bin/sleep 0.05; done; echo HIDDEN_$state; : > done\r",
      );
      await vi.waitFor(() => {
        expect(screen).toMatch(/BEFORE_\d+/);
      });
      const pid = Number(/BEFORE_(\d+)/.exec(screen)?.[1]);
      expect(pid).toBeGreaterThan(0);
      if (mode === "normal") fixture.stdin.end();
      else fixture.kill("SIGKILL");
      expect(await closed).toEqual(mode === "normal" ? [0, null] : [null, "SIGKILL"]);
      expect(() => app.inventory()).toThrow("Stale");
      await writeFile(join(dir, "go"), "");
      await vi.waitFor(() => access(join(dir, "done")));
      expect(screen).not.toContain("HIDDEN_kept");
      app = host.connect(client);
      expect(app.inventory()).toEqual([launch]);
      app.resize(launch, 100, 24);
      app.write(launch, "echo AFTER_${state}_$$\r");
      await vi.waitFor(async () => {
        screen = "";
        await app.attach(launch);
        expect(screen).toContain("HIDDEN_kept");
        expect(screen).toContain("BEFORE_" + String(pid));
        expect(screen).toContain("AFTER_kept_" + String(pid));
      });
      await app.shutdown();
      expect(idle).toHaveBeenCalledOnce();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (fixture.exitCode === null && !fixture.signalCode) fixture.kill();
      if (!idle.mock.calls.length) await host.connect(client).shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "local shutdown drains a HUP-resistant group member after its leader exits",
  async () => {
    const idle = vi.fn();
    const host = new LocalSessions(idle);
    let output = "";
    const app = host.connect({
      exit: vi.fn(),
      dropped: vi.fn(),
      output(_launch, _token, data) {
        output += data;
        return true;
      },
    });
    let child = 0;
    try {
      const launch = app.create("group", {
        command: process.execPath,
        args: [
          "-e",
          `
        const {spawn} = require("node:child_process");
        spawn(process.execPath, ["-e", 'process.on("SIGHUP", () => {}); console.log("CHILD " + process.pid); setInterval(() => {}, 1000)'], {stdio: "inherit"});
        process.on("SIGHUP", () => process.exit(0));
      `,
        ],
        cwd: "/",
        cols: 80,
        rows: 24,
        replaceEnvironment: true,
      });
      await app.attach(launch);
      await vi.waitFor(() => {
        child = Number(/CHILD (\d+)/.exec(output)?.[1]);
        expect(child).toBeGreaterThan(1);
      });
      await app.shutdown();
      expect(idle).toHaveBeenCalledOnce();
      await vi.waitFor(() => {
        expect(() => process.kill(child, 0)).toThrow();
      });
    } finally {
      if (!idle.mock.calls.length) await app.shutdown();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a real parser outlives refused replay, stale ACKs and an unacknowledged burst",
  async () => {
    const host = new LocalSessions(vi.fn());
    let screen = "";
    let token = "";
    const dropped = vi.fn();
    const client = {
      exit: vi.fn(),
      dropped,
      output(_launch: unknown, current: string, data: string) {
        screen += data;
        token = current;
        return true;
      },
    };
    const old = host.connect(client);
    const launch = old.create("burst", {
      command: process.execPath,
      args: [
        "-e",
        `
      process.stdin.once("data", () => {
        process.stdout.write("x".repeat(300000) + "\\nMARKER_AFTER_BURST\\n");
      });
      console.log("READY");
    `,
      ],
      cwd: "/",
      cols: 80,
      rows: 24,
      replaceEnvironment: true,
    });
    try {
      await old.attach(launch);
      await vi.waitFor(() => {
        expect(screen).toContain("READY");
      });
      const oldToken = token;
      const refusing = host.connect({ ...client, output: () => false });
      await refusing.attach(launch);
      expect(dropped).toHaveBeenCalledWith(launch);
      const app = host.connect(client);
      screen = "";
      await app.attach(launch);
      expect(screen).toContain("READY");
      expect(token).not.toBe(oldToken);
      expect(() => {
        old.acknowledge(launch, token, screen.length);
      }).toThrow("Stale");
      app.acknowledge(launch, oldToken, screen.length);
      app.write(launch, "go\r");
      await vi.waitFor(
        () => {
          expect(dropped).toHaveBeenCalledTimes(2);
        },
        { timeout: 3000 },
      );
      expect(screen).not.toContain("MARKER_AFTER_BURST");
      // Overrun drops the view before the last PTY chunk necessarily arrives.
      // Wait for the headless parser to drain the burst before requesting replay.
      await vi.waitFor(async () => {
        expect((await app.screen(launch)).lines).toContain("MARKER_AFTER_BURST");
      });
      screen = "";
      await app.attach(launch);
      expect(screen).toContain("MARKER_AFTER_BURST");
    } finally {
      await host.connect(client).shutdown();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a spontaneous leader exit while detached drains a HUP-resistant worker with closed PTY fds",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "orphan-pty-"));
    const idle = vi.fn();
    const host = new LocalSessions(idle);
    const client = { exit: vi.fn(), dropped: vi.fn(), output: () => true };
    const app = host.connect(client);
    try {
      const workerScript = `
        process.on("SIGHUP", () => {});
        require("node:fs").writeFileSync("ready", String(process.pid));
        setTimeout(() => process.exit(1), 15000);
      `;
      const launch = app.create("orphan", {
        command: process.execPath,
        args: [
          "-e",
          `
          const fs = require("node:fs");
          const {spawn} = require("node:child_process");
          const worker = spawn(process.execPath, ["-e", process.argv[1]], {stdio: "ignore"});
          worker.unref();
          const timer = setInterval(() => {
            if (fs.existsSync("exit")) {
              clearInterval(timer);
              process.exit(17);
            }
          }, 20);
        `,
          workerScript,
        ],
        cwd: dir,
        cols: 80,
        rows: 24,
        replaceEnvironment: true,
      });
      await vi.waitFor(() => access(join(dir, "ready")));
      const worker = Number(await readFile(join(dir, "ready"), "utf8"));
      expect(worker).toBeGreaterThan(1);
      expect(process.kill(worker, 0)).toBe(true);
      app.disconnect();
      await writeFile(join(dir, "exit"), "");
      // No Stop or shutdown request. The host must initiate the drain on exit.
      await vi.waitFor(
        () => {
          expect(() => process.kill(worker, 0)).toThrow();
        },
        { timeout: 3500 },
      );
      expect(idle).not.toHaveBeenCalled();
      const back = host.connect(client);
      expect(back.inventory()).toStrictEqual([{ ...launch, code: 17 }]);
      await back.shutdown();
      expect(idle).toHaveBeenCalledOnce();
    } finally {
      if (!idle.mock.calls.length) await host.connect(client).shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
