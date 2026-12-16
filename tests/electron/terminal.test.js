const { captureDescriptors, parseDescriptors, descriptorKeys } = require("./local-descriptors.js");
const { fixturePrompt } = require("./agent-isolation.js");
const { sizeTileBoard } = require("./tile-fixture.js");
const { evidencePath } = require("../helpers/evidence.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdtemp, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  assertAccessible,
  boardCommand,
  boardPage,
  confirmationPage,
  fixtureCleanup,
  launchApp,
  launchCheckoutShell,
  openSettingsScreen,
  closeSettingsScreen,
  quitAndWait,
  removeAfterApps,
  restartShellFromSidebar,
  stopSession,
} = require("./harness.js");

async function exitedCursorResize(context, delayedExit = false, rejectRefresh = false) {
  const root = await mkdtemp(path.join(tmpdir(), "foom-cursor-reflow-"));
  removeAfterApps(context, root);
  const prompt = String.raw`PS C:\Users\runneradmin\AppData\Local\Temp\foom-tests-bW5FZf\foom-profile-u5o8i1\shell-fixture> `;
  const script = path.join(root, "prompt.js");
  await writeFile(
    script,
    `
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write(${JSON.stringify("REFLOW_FIXTURE_READY\r\n")});
process.stdin.once("data", () => {
  process.stdout.write(${JSON.stringify("\x1b[2J\x1b[H" + prompt)}, () => process.exit(0));
});
`,
  );
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await sizeTileBoard(app, page, 1500, 900);
  await app.evaluate(
    ({ app }, { command, script }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
      const create = TerminalHostClient.prototype.create;
      TerminalHostClient.prototype.create = function (spec) {
        globalThis.reflowHost = this;
        return create.call(this, { ...spec, command, args: [script], shellIntegration: false });
      };
    },
    { command: process.execPath, script },
  );
  const observeReplay = () => {
    window.reflowTokens = [];
    window.desktop.onData((_id, token) => {
      if (!window.reflowTokens.includes(token)) window.reflowTokens.push(token);
    });
  };
  await page.evaluate(observeReplay);
  await launchCheckoutShell(app, page);
  await expect(page.locator(".board-row[data-kind='shell']")).toHaveCount(1);
  const id = (await page.evaluate(() => window.desktop.workspace())).terminals[0].id;
  const rows = page.locator(".tile-terminal .xterm-rows");
  await expect(rows).toContainText("REFLOW_FIXTURE_READY");
  await expect(page.locator(".xterm-helper-textarea")).toBeEditable();
  const cols = () =>
    app.evaluate(async (_electron, id) => (await globalThis.reflowHost.screen(id)).cols, id);
  await expect.poll(cols).toBeGreaterThan(prompt.length);
  if (delayedExit) {
    const { observeResize, holdExit, reconcileExitResize } = require("./resize-fixture.js");
    await observeResize(app);
    // Install the host probe before the first narrow resize.
    await app.evaluate(() => {
      globalThis.resizeProbeHost = globalThis.reflowHost;
    });
    const gate = await holdExit(app, page, id);
    try {
      if (rejectRefresh) {
        await app.evaluate(({ app }, id) => {
          const load = process
            .getBuiltinModule("node:module")
            .createRequire(app.getAppPath() + "/package.json");
          const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
          const attach = TerminalHostClient.prototype.attach;
          globalThis.refreshAttachAttempts = 0;
          TerminalHostClient.prototype.attach = function (candidate, send) {
            if (candidate === id && ++globalThis.refreshAttachAttempts === 1)
              return Promise.reject(new Error("Fixture snapshot unavailable"));
            return attach.call(this, candidate, send);
          };
        }, id);
      }
      await page.keyboard.type("q");
      await reconcileExitResize(
        app,
        page,
        id,
        gate,
        prompt,
        rejectRefresh
          ? async () => {
              // Only the second native-host attach rejects. Its error must settle
              // without hiding the already-rendered cursor row or losing its lease.
              await expect(page.locator(".tile-status")).toHaveText(
                /Unable to (open|refresh) terminal/,
              );
              await expect(rows).toBeVisible();
              await expect.poll(() => app.evaluate(() => globalThis.refreshAttachAttempts)).toBe(1);
              await sizeTileBoard(app, page, 1500, 900);
              await expect.poll(cols).toBeGreaterThan(prompt.length);
              await expect.poll(() => app.evaluate(() => globalThis.refreshAttachAttempts)).toBe(2);
            }
          : undefined,
      );
    } finally {
      await gate.release();
    }
    return;
  }
  await page.keyboard.type("q");
  await expect(page.locator(".board-row[data-kind='shell']")).toHaveAttribute(
    "data-exited",
    "true",
  );
  const tail = () => page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join(""), id);
  const rendered = () =>
    rows.evaluate((rows) => [...rows.children].map((row) => row.textContent.trimEnd()).join(""));
  await expect.poll(tail).toBe(prompt);
  await expect.poll(rendered).toBe(prompt.trimEnd());
  for (const width of [900, 1500]) {
    await sizeTileBoard(app, page, width, 900);
    // Wait for the actual host resize, not merely the native window's new width.
    if (width === 900) await expect.poll(cols).toBeLessThan(prompt.length);
    else await expect.poll(cols).toBeGreaterThan(prompt.length);
    await expect.poll(tail).toBe(prompt);
    await expect.poll(rendered).toBe(prompt.trimEnd());
  }
  const tokenCount = await page.evaluate(() => window.reflowTokens.length);
  await closeSettingsScreen(await openSettingsScreen(page));
  await expect.poll(() => page.evaluate(() => window.reflowTokens.length)).toBe(tokenCount);
  await page.addInitScript(observeReplay);
  await page.reload();
  await page.locator(".board-row[data-kind='shell']").click();
  await expect.poll(() => page.evaluate(() => window.reflowTokens.length)).toBeGreaterThan(0);
  await expect(rows).toBeVisible();
  await expect.poll(tail).toBe(prompt);
  await expect.poll(rendered).toBe(prompt.trimEnd());
}

test("cursor-row output survives window shrink, grow and Settings reattachment", async (context) => {
  await exitedCursorResize(context);
});

test("local exit delivery across shrink reconciles the attached cursor row", async (context) => {
  await exitedCursorResize(context, true);
});

test("failed exit refresh retains visible output and retries on the next resize", async (context) => {
  await exitedCursorResize(context, true, true);
});

test("live raw PTY writes after resize without a stale reflow suffix", async (context) => {
  const { liveRawResize } = require("./resize-fixture.js");
  const root = await mkdtemp(path.join(tmpdir(), "foom-live-resize-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const id = (await page.evaluate(() => window.desktop.workspace())).terminals[0].id;
  await expect
    .poll(() => page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id))
    .toMatch(fixturePrompt);
  await liveRawResize(app, page, id, root);
});

test("live Bash redraws a long prompt once and retains narrow command output after growth", {
  skip: process.platform === "win32" && "Requires the POSIX fixture Bash",
}, async (context) => {
  const { observeResize, terminalColumns, renderedText } = require("./resize-fixture.js");
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const id = (await page.evaluate(() => window.desktop.workspace())).terminals[0].id;
  const tail = () => page.evaluate(async (id) => window.desktop.tail(id, 40), id);
  await expect.poll(async () => (await tail()).join("")).toMatch(fixturePrompt);
  await observeResize(app);
  await sizeTileBoard(app, page, 1500, 900);
  const cols = () => terminalColumns(app, id);
  await expect.poll(cols).toBeGreaterThan(96);
  const prompt = "P".repeat(94) + "> ";
  await page.keyboard.type(`PS1='${prompt}'; printf '\\033[2J\\033[H'`);
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await tail()).join("")).toBe(prompt);
  // Both parsers must consume the wide prompt before changing its geometry.
  await expect.poll(() => renderedText(page)).toBe(prompt.trimEnd());
  await sizeTileBoard(app, page, 900, 900);
  await expect.poll(cols).toBeLessThan(96);
  await expect.poll(async () => (await tail()).join("")).toBe(prompt);
  await expect.poll(() => renderedText(page)).toBe(prompt.trimEnd());
  await page.keyboard.type("echo SHRINK_MARKER");
  await page.keyboard.press("Enter");
  await expect.poll(tail).toContain("SHRINK_MARKER");
  await expect.poll(async () => (await tail()).join("").endsWith(prompt)).toBe(true);
  await expect(
    page.locator(".xterm-rows > div").filter({ hasText: /^SHRINK_MARKER\s*$/ }),
  ).toHaveCount(1);
  await expect.poll(async () => (await renderedText(page)).endsWith(prompt.trimEnd())).toBe(true);
  await sizeTileBoard(app, page, 1500, 900);
  await expect.poll(cols).toBeGreaterThan(96);
  await expect.poll(tail).toContain("SHRINK_MARKER");
  await expect(
    page.locator(".xterm-rows > div").filter({ hasText: /^SHRINK_MARKER\s*$/ }),
  ).toHaveCount(1);
});

test("a different tile never attaches a revoked ID while workspace refresh is held", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const id = (await page.evaluate(() => window.desktop.workspace())).terminals[0].id;
  await sizeTileBoard(app, page, 1800);
  const originalTile = await page
    .locator('.terminal-tile[data-kind="shell"]')
    .getAttribute("data-tile");
  await page.evaluate(() => window.desktop.appMenu.execute("split-right"));
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  const original = page.locator(`[data-tile="${originalTile}"]`);
  await original.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close space", exact: true }).click();
  await expect(original).toHaveCount(0);
  const healthy = await page.evaluate(() => window.desktop.sidebarCommand({ kind: "home-shell" }));
  assert.ok(healthy?.terminalId);
  await expect(page.locator(`.board-row[data-drag-session="${healthy.terminalId}"]`)).toBeVisible();
  await page.locator(`.board-row[data-drag-session="${healthy.terminalId}"]`).click();
  await expect(
    page.locator('.terminal-tile[data-focused="true"] .xterm-helper-textarea'),
  ).toBeEditable();
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await app.evaluate(({ ipcMain }) => {
    const original = ipcMain._invokeHandlers.get("workspace:snapshot");
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    globalThis.revokedViewRefreshes = 0;
    globalThis.releaseRevokedViewRefresh = () => {
      ipcMain.removeHandler("workspace:snapshot");
      ipcMain.handle("workspace:snapshot", original);
      release();
    };
    ipcMain.removeHandler("workspace:snapshot");
    ipcMain.handle("workspace:snapshot", async (...args) => {
      globalThis.revokedViewRefreshes++;
      await gate;
      return original(...args);
    });
    const select = ipcMain._invokeHandlers.get("windows:select");
    let releaseSelection;
    const selected = new Promise((resolve) => {
      releaseSelection = resolve;
    });
    globalThis.revokedViewSelected = false;
    globalThis.releaseRevokedViewSelection = () => {
      ipcMain.removeHandler("windows:select");
      ipcMain.handle("windows:select", select);
      releaseSelection();
    };
    ipcMain.removeHandler("windows:select");
    ipcMain.handle("windows:select", async (...args) => {
      const result = await select(...args);
      globalThis.revokedViewSelected = true;
      await selected;
      return result;
    });
    const attach = ipcMain._invokeHandlers.get("terminal:attach");
    globalThis.revokedViewAttaches = [];
    ipcMain.removeHandler("terminal:attach");
    ipcMain.handle("terminal:attach", (...args) => {
      globalThis.revokedViewAttaches.push(args[1]);
      return attach(...args);
    });
  });
  try {
    // Authorize selection while the capability is live, but hold its reply.
    // Kill then publishes revocation before workspace membership catches up.
    await page.locator(`.board-row[data-drag-session="${id}"]`).click();
    await expect.poll(() => app.evaluate(() => globalThis.revokedViewSelected)).toBe(true);
    await page.evaluate((id) => window.desktop.kill(id), id);
    await expect.poll(() => app.evaluate(() => globalThis.revokedViewRefreshes)).toBeGreaterThan(0);
    await app.evaluate(() => globalThis.releaseRevokedViewSelection());
    await expect(page.locator(`.board-row[data-drag-session="${id}"]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // A subsequent healthy attachment drains the shared view queue. This
    // observes completion without a sleep or guessing at xterm's parser timing.
    await page.locator(`.board-row[data-drag-session="${healthy.terminalId}"]`).click();
    await expect(
      page.locator('.terminal-tile[data-focused="true"] .xterm-helper-textarea'),
    ).toBeEditable();
    assert.deepEqual(
      await app.evaluate(() => globalThis.revokedViewAttaches),
      [healthy.terminalId],
      `revoked ID: ${id}`,
    );
  } finally {
    await app.evaluate(() => {
      globalThis.releaseRevokedViewSelection();
      globalThis.releaseRevokedViewRefresh();
    });
  }
  await expect(page.locator(`.board-row[data-drag-session="${id}"]`)).toHaveCount(0);
});

test("a new shell has a rendered blinking cursor after reusing an exited terminal view", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const hostPid = await app.evaluate(
    ({ app }) =>
      app.getAppMetrics().find((metric) => metric.name?.startsWith("Foom terminal host "))?.pid,
  );
  assert.ok(hostPid);
  const previous = (await page.evaluate(() => window.desktop.workspace())).terminals[0];
  await expect
    .poll(() =>
      page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), previous.id),
    )
    .toMatch(fixturePrompt);
  const tile = page.locator(".terminal-tile");
  await tile.getByRole("button", { name: "Maximize tile", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(tile.getByRole("button", { name: "Hide", exact: true })).toBeFocused();
  await page.evaluate((id) => {
    window.cursorReuseElement = document.querySelector(".tile-terminal .xterm");
    return window.desktop.input(id, "exit\r");
  }, previous.id);
  await expect(page.locator(".board-row[data-kind='shell']")).toHaveAttribute(
    "data-exited",
    "true",
  );
  await expect(page.locator(".xterm-cursor")).toHaveCount(0);
  await expect(tile.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".board-row[data-kind='shell']")).toHaveCount(0);
  await page
    .getByRole("treeitem", { name: "Home shell", exact: true })
    .locator(".tree-name")
    .click();
  await expect(page.locator(".board-row[data-kind='shell']")).toHaveCount(1);
  // Background close can retain the exited row after the sidebar hides it.
  const created = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
    (terminal) => terminal.id !== previous.id && !terminal.exited && !terminal.closeState,
  );
  assert.ok(created);
  assert.notEqual(created.id, previous.id);
  assert.equal(
    await app.evaluate(
      ({ app }) =>
        app.getAppMetrics().find((metric) => metric.name?.startsWith("Foom terminal host "))?.pid,
    ),
    hostPid,
  );
  await expect
    .poll(() =>
      page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), created.id),
    )
    .toMatch(fixturePrompt);
  assert.equal(
    await page.evaluate(
      () => window.cursorReuseElement === document.querySelector(".tile-terminal .xterm"),
    ),
    true,
  );
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const cursor = page.locator(".xterm-focus .xterm-cursor-blink");
  await expect(cursor).toBeVisible();
  await expect(cursor).toHaveCSS("animation-name", /blink_block_/);
});

test("fresh focused terminal cursor blinks and preserves application style on reattach", {
  timeout: deadline(45000),
}, async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "foom-cursor-probe-"));
  removeAfterApps(context, directory);
  const marker = path.join(directory, "stage");
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  // ACKs originate in xterm's write callback, after parsing (not after paint).
  await app.evaluate(({ ipcMain }) => {
    globalThis.cursorProbeAcks = {};
    globalThis.cursorProbeAck = (_event, id, token, count) => {
      const tokens = (globalThis.cursorProbeAcks[id] ??= {});
      tokens[token] = (tokens[token] ?? 0) + count;
    };
    ipcMain.on("terminal:ack", globalThis.cursorProbeAck);
  });
  // Keep observing through output and every reattach, not just startup. A frame
  // sentinel per data event detects starvation without a perpetual rAF loop.
  await page.evaluate(() => {
    window.cursorProbe = { output: {}, active: [], frames: 0, pending: 0 };
    const frames = new Set();
    window.stopCursorProbeData = window.desktop.onData((id, token, data) => {
      const output = (window.cursorProbe.output[id] ??= { units: 0, text: "", tokens: {} });
      output.units += data.length;
      if (!(token in output.tokens)) output.text = "";
      output.text = (output.text + data).slice(-8192);
      output.tokens[token] = (output.tokens[token] ?? 0) + data.length;
      window.cursorProbe.pending++;
      const frame = requestAnimationFrame(() => {
        frames.delete(frame);
        window.cursorProbe.frames++;
        window.cursorProbe.pending--;
      });
      frames.add(frame);
    });
    window.stopCursorProbeActivity = window.desktop.onActivity((batch) => {
      for (const { id, rate } of batch)
        if (rate > 0 && !window.cursorProbe.active.includes(id)) window.cursorProbe.active.push(id);
    });
    window.stopCursorProbeFrames = () => {
      for (const frame of frames) cancelAnimationFrame(frame);
    };
  });
  const shell = page.locator(".terminal-tile[data-kind='shell'] .tile-terminal");
  const rows = shell.locator(".xterm-rows");
  const cursor = rows.locator(".xterm-cursor");
  const expectCursor = async (style, blinking, animation = /.*/) => {
    await expect(shell.locator(".xterm")).toHaveCount(1);
    // Focus paints the current row synchronously; the previous row can retain an
    // outline cursor until xterm's queued frame. Check count and state together.
    await expect
      .poll(() =>
        cursor.evaluateAll((elements) =>
          elements.map((element) => ({
            className: element.className,
            blinking: element.classList.contains("xterm-cursor-blink"),
            animation: getComputedStyle(element).animationName,
          })),
        ),
      )
      .toEqual([
        {
          className: expect.stringMatching(style),
          blinking,
          animation: expect.stringMatching(animation),
        },
      ]);
  };
  let id;
  let expectedOutput = fixturePrompt;
  let stage = "startup";
  try {
    await launchCheckoutShell(app, page);
    await expect
      .poll(async () => {
        id = (await page.evaluate(() => window.desktop.workspace())).terminals[0]?.id;
        return Boolean(id);
      })
      .toBe(true);
    // Shell readiness belongs to the always-parsing host, not xterm's rAF paint.
    // A focused view can still have an unpainted cursor row on a cold CI display.
    await expect
      .poll(async () => (await page.evaluate((id) => window.desktop.tail(id, 40), id)).join("\n"))
      .toMatch(fixturePrompt);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expectCursor(/xterm-cursor-block/, true, /blink_block_/);

    const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "view-probe.js")}" "${marker}"`;
    stage = "initial probe output";
    expectedOutput = /NORMAL_VIEW_READY/;
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await expect(rows).toContainText("NORMAL_VIEW_READY");
    stage = "steady cursor output";
    expectedOutput = /CURSOR_STEADY/;
    await page.keyboard.press("c");
    await expectCursor(/xterm-cursor-underline/, false);
    await closeSettingsScreen(await openSettingsScreen(page));
    await page.locator(".board-row[data-kind='shell']").click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expectCursor(/xterm-cursor-underline/, false);
    await page.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(page.locator(".xterm")).toBeHidden();
    stage = "blinking cursor reattach";
    expectedOutput = /CURSOR_BLINKING/;
    await page.evaluate((id) => window.desktop.input(id, "b"), id);
    await expect.poll(() => readFile(marker, "utf8")).toBe("blinking");
    await page.locator(".board-row[data-kind='shell']").click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expectCursor(/xterm-cursor-bar/, true, /blink_bar_/);
    stage = "default cursor output and reattach";
    expectedOutput = /CURSOR_DEFAULT_STEADY/;
    await page.keyboard.press("r");
    await expect(rows).toContainText("CURSOR_DEFAULT_STEADY");
    await expectCursor(/xterm-cursor-block/, false);
    await closeSettingsScreen(await openSettingsScreen(page));
    await page.locator(".board-row[data-kind='shell']").click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expectCursor(/xterm-cursor-block/, false);
    await stopSession(page, id);
    await expect(cursor).toHaveCount(0);
  } catch (error) {
    const host = id
      ? await page
          .evaluate((id) => window.desktop.tail(id, 40), id)
          .then(
            (lines) => ({ lines }),
            (error) => ({ error: String(error) }),
          )
      : { lines: [] };
    const renderer = await page.evaluate(() => ({
      probe: window.cursorProbe,
      rows: document.querySelector(".xterm-rows")?.textContent,
      visibility: document.visibilityState,
      focused: document.hasFocus(),
      active: document.activeElement?.outerHTML,
      status: document.querySelector(".tile-status")?.textContent,
      bounds: document.querySelector(".xterm-screen")?.getBoundingClientRect().toJSON(),
    }));
    const acknowledgements = await app.evaluate(() => globalThis.cursorProbeAcks);
    const delivered = renderer.probe.output[id];
    const token = Object.keys(delivered?.tokens ?? {}).at(-1);
    const parsed = acknowledgements[id]?.[token] ?? 0;
    const rendering = !expectedOutput.test(host.lines?.join("\n") ?? "")
      ? "expected host output unavailable"
      : !expectedOutput.test(delivered?.text ?? "")
        ? "no expected data delivered to view"
        : parsed < delivered.tokens[token]
          ? "data delivered; view unsubscribed or xterm write incomplete"
          : renderer.probe.pending > 0
            ? "data written; no frames for pending view data"
            : !expectedOutput.test(renderer.rows ?? "")
              ? "data written but not painted despite frames"
              : "output painted; cursor or focus assertion failed";
    context.diagnostic(
      `Cursor lifecycle diagnostics: ${JSON.stringify({
        id,
        stage,
        expectedOutput: String(expectedOutput),
        hostState: host.error
          ? "host tail unavailable"
          : expectedOutput.test(host.lines.join("\n"))
            ? "expected host output observed"
            : host.lines.length || renderer.probe.active.includes(id)
              ? "PTY output observed; expected output absent"
              : "no PTY output observed",
        host,
        renderer,
        rendering,
        token,
        acknowledgements,
        workspace: await page.evaluate(() => window.desktop.workspace()),
        windows: await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => ({
            url: window.webContents.getURL(),
            visible: window.isVisible(),
            minimized: window.isMinimized(),
            bounds: window.getBounds(),
            focused: window.isFocused(),
            contentsFocused: window.webContents.isFocused(),
          })),
        ),
      })}`,
    );
    throw error;
  } finally {
    await page.evaluate(() => {
      window.stopCursorProbeData();
      window.stopCursorProbeActivity();
      window.stopCursorProbeFrames();
    });
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeListener("terminal:ack", globalThis.cursorProbeAck);
    });
  }
});

test("terminal runs an interactive shell behind an isolated bridge", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  console.info("Electron launched");
  try {
    const page = await boardPage(app);
    console.info("Window opened");
    await page.waitForLoadState("domcontentloaded");
    assert.equal(await page.title(), "Foom");
    await page.waitForFunction(
      () => !document.querySelector(".tile-status").textContent.includes("Starting"),
    );
    console.info("Shell started");
    assert.doesNotMatch(await page.locator(".tile-status").innerText(), /Unable/);
    await page.evaluate(() => {
      window.terminalOutput = "";
      window.desktop.onData((_id, _token, data) => {
        window.terminalOutput += data;
      });
    });
    const input = page.locator(".xterm-helper-textarea");
    // PTY creation and attachment precede shell startup. Wait for the initial
    // prompt before typing so startup cannot clear or consume the command.
    await expect.poll(() => page.locator(".xterm-rows").innerText()).toMatch(fixturePrompt);
    await input.focus();
    // IPC output can arrive while Chromium is between animation frames during startup.
    // Poll it from the test process rather than using waitForFunction's rAF default.
    // The output marker is not present in the echoed command itself.
    const command =
      process.platform === "win32"
        ? 'Write-Output ("FOOM_" + "SHELL_OK")'
        : "printf 'FOOM_%s\\n' SHELL_OK";
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.terminalOutput.includes("FOOM_SHELL_OK")))
      .toBe(true);
    console.info("Shell command returned");
    if (process.platform === "linux" || process.platform === "win32") {
      // Select real xterm output with the mouse, then use the native clipboard shortcuts.
      const marker = page
        .locator(".xterm-rows > div")
        .filter({ hasText: /^FOOM_SHELL_OK$/ })
        .last();
      await marker.waitFor();
      const box = await marker.boundingBox();
      assert.ok(box);
      await page.mouse.dblclick(box.x + 10, box.y + box.height / 4);
      await app.evaluate(({ clipboard }) => clipboard.writeText("clipboard sentinel"));
      // Playwright's CDP keyboard path bypasses Electron's before-input-event.
      const shortcut = (keyCode) =>
        app.evaluate(({ BrowserWindow }, key) => {
          const window = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "app://bundle/index.html",
          );
          window.focus();
          for (const type of ["keyDown", "keyUp"]) {
            window.webContents.sendInputEvent({
              type,
              keyCode: key,
              modifiers: ["control", "shift"],
            });
          }
        }, keyCode);
      await shortcut("C");
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe("FOOM_SHELL_OK");
      const pasteCommand =
        process.platform === "win32"
          ? 'Write-Output ("FOOM_" + "PASTE_OK")'
          : "printf 'FOOM_%s\\n' PASTE_OK";
      await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), pasteCommand);
      await input.focus();
      await shortcut("V");
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => window.terminalOutput.includes("FOOM_PASTE_OK")))
        .toBe(true);
      console.info(`Copy/paste shortcuts passed on ${process.platform}`);
    }
    if (process.platform !== "win32") {
      const readSize = async (label) => {
        await page.keyboard.type(`printf 'SIZE_%s:' ${label}; stty size`);
        await page.keyboard.press("Enter");
        await expect
          .poll(() =>
            page.evaluate(
              (name) => new RegExp(`SIZE_${name}:\\d+ \\d+`).test(window.terminalOutput),
              label,
            ),
          )
          .toBe(true);
        return page.evaluate(
          (name) =>
            window.terminalOutput
              .match(new RegExp(`SIZE_${name}:(\\d+) (\\d+)`))
              .slice(1)
              .map(Number),
          label,
        );
      };
      // Keep both sizes within the runner's display and on the same side of
      // the board's responsive breakpoint; native window managers may clamp
      // oversized requests, and switching layouts changes terminal width.
      const original = await page.locator(".xterm-screen").boundingBox();
      assert.ok(original);
      const larger = await app.evaluate(({ BrowserWindow, screen }) => {
        const window = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://bundle/index.html",
        );
        const area = screen.getDisplayMatching(window.getBounds()).workAreaSize;
        const width = area.width >= 1040 ? 1000 : 700;
        const height = Math.min(650, area.height - 40);
        // Exercise PTY resizing below the normal minimum on small CI displays.
        window.setMinimumSize(0, 0);
        window.setSize(width - 100, height - 150);
        return { width, height };
      });
      await page.waitForFunction(
        (height) => document.querySelector(".xterm-screen").getBoundingClientRect().height < height,
        original.height,
      );
      const before = await readSize("BEFORE");
      const screen = await page.locator(".xterm-screen").boundingBox();
      assert.ok(screen);
      await app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()
            .find((window) => window.webContents.getURL() === "app://bundle/index.html")
            .setSize(size.width, size.height),
        larger,
      );
      await page.waitForFunction((previous) => {
        const current = document.querySelector(".xterm-screen").getBoundingClientRect();
        return current.width > previous.width && current.height > previous.height;
      }, screen);
      const after = await readSize("AFTER");
      assert.ok(after[0] > before[0], `PTY rows grow with the window: ${before} -> ${after}`);
      assert.ok(after[1] > before[1], `PTY columns grow with the window: ${before} -> ${after}`);
      // Print the marker last so the next command isn't typed while this one is still running.
      await page.keyboard.type(
        "test -t 0 && test -t 1 && stty size >/dev/null && printf 'FOOM_%s\\n' TTY_OK",
      );
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => window.terminalOutput.includes("FOOM_TTY_OK")))
        .toBe(true);
      // exec keeps one process, so once the marker prints, sleep is the foreground job that
      // receives Ctrl+C. Pressing it earlier can signal the shell before sleep starts.
      await page.keyboard.type("sh -c 'printf \"FOOM_%s\\n\" SLEEPING; exec sleep 30'");
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => window.terminalOutput.includes("FOOM_SLEEPING")))
        .toBe(true);
      await page.keyboard.press("Control+c");
      await page.keyboard.type("printf 'FOOM_%s\\n' INTERRUPTED");
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => window.terminalOutput.includes("FOOM_INTERRUPTED")))
        .toBe(true);
    }
    assert.deepEqual(
      await page.evaluate(() => ({
        node: typeof window.require,
        process: typeof window.process,
        capabilities: Object.keys(window.desktop),
      })),
      {
        node: "undefined",
        process: "undefined",
        capabilities: [
          "editAgent",
          "editArguments",
          "editSound",
          "settingsWindow",
          "subscribeView",
          "previews",
          "windows",
          "sounds",
          "confirmations",
          "isDevelopment",
          "appMenu",
          "onBoardCommand",
          "create",
          "attach",
          "detach",
          "kill",
          "writeTerminalClipboard",
          "copyTerminalSelection",
          "openTerminalLink",
          "copyTerminalLink",
          "pasteTerminal",
          "input",
          "resize",
          "acknowledge",
          "tail",
          "onActivity",
          "messageBoard",
          "actionLog",
          "clearActionLog",
          "onWorkspaceChange",
          "startWorktree",
          "removeWorktree",
          "panelFacts",
          "onFocusWorktree",
          "sidebarInventory",
          "cancelSidebarLaunch",
          "onSidebarLaunchStarted",
          "sidebarCommand",
          "workspace",
          "addRepository",
          "worktrees",
          "branches",
          "createWorktree",
          "changeAgentSetup",
          "changeAgyPlugin",
          "scanAgents",
          "launchAgent",
          "configStatus",
          "decideConfig",
          "openConfigFolder",
          "onConfigChange",
          "localAgentInstall",
          "checkReadiness",
          "restartToUpdate",
          "dismissUpdateNotice",
          "setupState",
          "saveSetup",
          "codeSuggestions",
          "scanCode",
          "applyRepositories",
          "onSetupChange",
          "feedback",
          "onExecution",
          "onState",
          "onData",
          "onTerminalAvailability",
          "onExit",
        ],
      },
    );
    await page.evaluate(() => {
      window.activityBatches = [];
      window.stopActivity = window.desktop.onActivity((batch) =>
        window.activityBatches.push(batch),
      );
    });
    // The real renderer must not duplicate main's protocol response.
    // PowerShell needs the call operator to execute a quoted executable path.
    const probeCommand = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "protocol-probe.js")}"`;
    await page.keyboard.type(probeCommand);
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.terminalOutput.includes("PROTOCOL_OK")))
      .toBe(true);
    await page.waitForFunction(() =>
      window.activityBatches.some((batch) =>
        batch.some(({ id, rate }) => typeof id === "string" && rate > 0),
      ),
    );
    await page.evaluate(() => window.stopActivity());
    assert.ok(!(await page.evaluate(() => window.terminalOutput.includes("PROTOCOL_FAIL"))));
    // A second PTY stays detached while emitting well beyond the view high-water mark.
    // Reattachment must restore the final marker from main-owned headless state.
    const detached = await page.evaluate(async () => {
      const terminal = await window.desktop.create(80, 24);
      window.detachedOutput = "";
      window.detachedChunks = 0;
      window.detachedExited = false;
      window.desktop.onExit((id, code) => {
        if (id === terminal.id && code === 0) window.detachedExited = true;
      });
      window.desktop.onData((id, token, data) => {
        if (id !== terminal.id) return;
        window.detachedOutput += data;
        window.detachedChunks++;
        window.desktop.acknowledge(id, token, data.length);
      });
      await window.desktop.attach(terminal.id);
      await window.desktop.detach(terminal.id);
      window.detachedChunks = 0;
      return terminal.id;
    });
    const flood =
      process.platform === "win32"
        ? '1..6000 | ForEach-Object { "x" * 70 }; Write-Output ("DETACHED_" + "COMPLETE")'
        : "i=0; while [ $i -lt 6000 ]; do printf '%070d\\n' $i; i=$((i+1)); done; printf 'DETACHED_%s\\n' COMPLETE";
    await page.evaluate(({ id, command }) => window.desktop.input(id, command + "; exit\r"), {
      id: detached,
      command: flood,
    });
    await page.waitForFunction(() => window.detachedExited);
    assert.equal(await page.evaluate(() => window.detachedChunks), 0);
    const tail = await page.evaluate((id) => window.desktop.tail(id, 5), detached);
    assert.ok(tail.some((line) => line.includes("DETACHED_COMPLETE")));
    assert.ok(tail.every((line) => !line.includes("\x1b")));
    await page.evaluate(async (id) => {
      window.detachedOutput = "";
      await window.desktop.attach(id);
    }, detached);
    await page.waitForFunction(() => window.detachedOutput.includes("DETACHED_COMPLETE"));
    await page.evaluate((id) => window.desktop.kill(id), detached);
    console.info("Renderer isolated");
    const preferences = await app.evaluate(({ BrowserWindow }) => {
      const { sandbox, contextIsolation, nodeIntegration } = BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .webContents.getLastWebPreferences();
      return { sandbox, contextIsolation, nodeIntegration };
    });
    assert.deepEqual(preferences, {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    });
    assert.equal(
      await app.evaluate(async ({ net }) => (await net.fetch("app://bundle/main.js")).status),
      404,
    );
    await page.evaluate(() => window.open("https://example.com"));
    assert.deepEqual(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .map((window) => window.webContents.getURL())
          .sort(),
      ),
      ["app://bundle/index.html", "app://confirmation/confirmation.html"],
    );
    console.info("Security checks passed");
    await input.focus();
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await page.getByRole("status").filter({ hasText: "Shell exited" }).waitFor();
    await expect(input).toHaveAttribute("readonly", "");
    await expect(page.locator(".xterm-cursor")).toHaveCount(0);
    // Focusing the retained output must not revive the cursor.
    await input.focus();
    await expect(page.locator(".xterm-cursor")).toHaveCount(0);
    console.info("Shell exited");
    await restartShellFromSidebar(page);
    await page.waitForFunction(
      () => !/Starting|exited|Unable/.test(document.querySelector(".tile-status").textContent),
    );
    await expect(input).not.toHaveAttribute("readonly", "");
    await input.focus();
    await page.keyboard.type(
      process.platform === "win32"
        ? 'Write-Output ("RESTART_" + "INPUT_OK")'
        : "printf 'RESTART_%s\\n' INPUT_OK",
    );
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.terminalOutput.includes("RESTART_INPUT_OK")))
      .toBe(true);
    console.info("Shell restarted");
    // Quit with fresh, detached PTYs as well as the restarted visible shell. Native
    // exit callbacks must finish before Electron tears down its Node environment.
    await page.evaluate(async () => {
      const removed = await window.desktop.create(80, 24);
      await window.desktop.kill(removed.id);
      await window.desktop.create(80, 24);
    });
  } catch (error) {
    const page = app.windows().find((page) => page.url() === "app://bundle/index.html");
    if (page)
      console.error(
        "Terminal failure state:",
        await page.evaluate(() => ({
          visibility: document.visibilityState,
          focused: document.hasFocus(),
          rows: [...document.querySelectorAll(".xterm-rows > div")].map((row) => row.textContent),
          viewport: { width: innerWidth, height: innerHeight },
          terminal: document.querySelector(".xterm-screen")?.getBoundingClientRect().toJSON(),
          status: document.querySelector(".tile-status")?.textContent,
          output: window.terminalOutput?.slice(-8000),
        })),
      );
    throw error;
  }
});

test("utility host survives output floods without losing rows or delaying another PTY", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  await boardPage(app);
  const measured = await app.evaluate(
    async ({ app }, { node, probe }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
      const exited = new Map();
      const host = new TerminalHostClient((id, code) => exited.set(id, code));
      const wait = async (condition) => {
        const deadline = Date.now() + 15000;
        while (!(await condition())) {
          if (Date.now() > deadline) throw new Error("Host probe timeout");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      try {
        const spec = { command: node, cwd: app.getPath("temp"), cols: 500, rows: 24 };
        const flood = await host.create({ ...spec, args: [probe, "flood"] });
        const echo = await host.create({ ...spec, args: [probe, "echo"] });
        let output = "";
        await host.attach(echo, (token, data) => {
          output += data;
          host.acknowledge(echo, token, data.length);
        });
        await wait(
          async () => output.includes("READY") && (await host.tail(flood, 1)).includes("READY"),
        );
        const samples = [];
        let duringFlood = 0;
        host.write(flood, "g");
        for (let index = 0; index < 30; index++) {
          const marker = `ECHO_${index}_OK`;
          const start = performance.now();
          const busy = !exited.has(flood);
          host.write(echo, marker);
          await wait(() => output.includes(marker));
          samples.push(performance.now() - start);
          if (busy) duringFlood++;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await wait(() => exited.has(flood));
        const lines = await host.tail(flood, 10000);
        const rows = lines.filter((line) => line.startsWith("ROW_"));
        const intact =
          rows.length === 8000 &&
          rows.every(
            (line, index) => line === `ROW_${String(index).padStart(5, "0")}:${"x".repeat(440)}`,
          );
        return {
          samples,
          duringFlood,
          intact,
          exit: exited.get(flood),
          last: lines.at(-1),
          hosts: app
            .getAppMetrics()
            .filter((metric) => metric.name?.startsWith("Foom terminal host ")).length,
        };
      } finally {
        await host.dispose();
      }
    },
    { node: process.execPath, probe: path.join(__dirname, "host-probe.js") },
  );
  assert.equal(measured.exit, 0);
  assert.equal(measured.intact, true, "all 8,000 headless rows retain their index and content");
  assert.equal(measured.last, "FLOOD_END");
  assert.ok(measured.duringFlood > 0, "echo probes overlap the flood");
  assert.ok(measured.hosts >= 1, "PTYs run in named utility processes");
  const sorted = measured.samples.toSorted((a, b) => a - b);
  console.info(
    `Flood echo latency: median=${sorted[15].toFixed(1)}ms p95=${sorted[28].toFixed(1)}ms max=${sorted[29].toFixed(1)}ms; ${measured.duringFlood}/30 probes during flood; 8000/8000 rows intact`,
  );
  assert.ok(sorted[29] < 1000, "echo remains responsive during a flood (CI ceiling: 1s)");
});

test("an unanswered request times out while a real fixture terminal still answers input", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  await boardPage(app);
  const result = await app.evaluate(
    async ({ app }, { node, probe }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
      const host = new TerminalHostClient(() => {});
      let restore = () => {};
      try {
        const id = await host.create({
          command: node,
          args: [probe, "parser"],
          cwd: app.getPath("temp"),
          cols: 80,
          rows: 24,
        });
        let output = "";
        await host.attach(id, (token, data) => {
          output += data;
          host.acknowledge(id, token, data.length);
        });
        const wait = async (condition) => {
          const limit = Date.now() + 15000;
          while (!(await condition())) {
            if (Date.now() > limit) throw new Error("Fixture terminal did not respond");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        await wait(async () => (await host.tail(id, 5)).includes("PARSER_READY"));
        const transport = host.child;
        const postMessage = transport.postMessage.bind(transport);
        let held = 0;
        let paused = false;
        let pauseMs = 0;
        let silentProbeAt = 0;
        transport.postMessage = (message) => {
          if (message !== "shutdown" && message.type === "tail" && held === 0) {
            held++;
            return;
          }
          postMessage(message);
          if (message !== "shutdown" && message.type === "ping" && !paused) {
            paused = true;
            // Pause main without generating CPU/I/O load. The real host replies
            // while main cannot dispatch messages, reproducing the review trace.
            const started = Date.now();
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
            pauseMs = Date.now() - started;
          }
        };
        restore = () => {
          transport.postMessage = postMessage;
        };
        // Hold exactly one request past the real production deadline. Ping and
        // all other traffic still reach the real host; no fixture CLI is stopped.
        const timedOut = await host.tail(id, 1).then(
          () => false,
          () => true,
        );
        if (!timedOut || host.runningCount !== 1)
          throw new Error("Request timeout killed the fixture terminal");
        await host.reply(id, "AFTER_TIMEOUT_ECHO\r");
        await wait(() => output.includes("AFTER_TIMEOUT_ECHO"));
        const alive = host.runningCount;
        // Now model a host that cannot answer its liveness channel. Verify the
        // real main-loop clock still retires it within a bounded receive window.
        transport.postMessage = (message) => {
          if (message !== "shutdown" && message.type === "ping") {
            silentProbeAt = Date.now();
            return;
          }
          if (message !== "shutdown" && message.type === "tail") return;
          postMessage(message);
        };
        const exited = new Promise((resolve) => transport.once("exit", resolve));
        const failed = await host.tail(id, 1).then(
          () => false,
          () => true,
        );
        if (!failed) throw new Error("Expected unanswered second request");
        await wait(() => host.runningCount === 0);
        const retirementMs = Date.now() - silentProbeAt;
        await exited;
        restore();
        await host.dispose();
        const fs = process.getBuiltinModule("node:fs/promises");
        const path = process
          .getBuiltinModule("node:path")
          .join(app.getPath("userData"), "terminal-host-diagnostics", "exits.json");
        const raw = await fs.readFile(path, "utf8");
        const log = JSON.parse(raw);
        return {
          alive,
          pauseMs,
          retirementMs,
          held,
          paused,
          markerLeaked: raw.includes("10821082"),
          exits: log.exits.length,
          watchdog: log.exits
            .map((line) => JSON.parse(line))
            .find((record) => record.cause === "watchdog-kill"),
          nearMisses: log.nearMisses.map((line) => JSON.parse(line)),
          exitCodeRecorded: log.exits
            .map((line) => JSON.parse(line))
            .some((record) => typeof record.exitCode === "number"),
          timeouts: log.timeouts.map((line) => JSON.parse(line)),
        };
      } finally {
        restore();
        if (host.runningCount) await host.shutdown();
        await host.dispose();
      }
    },
    { node: process.execPath, probe: path.join(__dirname, "host-probe.js") },
  );
  context.diagnostic(
    `Host watchdog measurement: pause=${result.pauseMs} ms; silent retirement=${result.retirementMs} ms; local timeouts=${result.timeouts.map((record) => record.elapsedMs).join(",")} ms`,
  );
  assert.equal(result.alive, 1);
  assert.equal(result.held, 1);
  assert.equal(result.paused, true);
  assert.equal(result.markerLeaked, false);
  assert.ok(result.exits > 0);
  assert.equal(result.exitCodeRecorded, true);
  assert.equal(result.watchdog.snapshot.liveTerminals, 1);
  assert.equal(typeof result.watchdog.snapshot.lastMessageAgeMs, "number");
  assert.equal(typeof result.watchdog.snapshot.mainLagMs, "number");
  assert.ok(
    result.watchdog.snapshot.hostMemoryKB === null || result.watchdog.snapshot.hostMemoryKB >= 0,
  );
  assert.ok(
    result.nearMisses.some(
      (record) => record.kind === "late-reply" && record.replyLatencyMs >= 1000,
    ),
  );
  assert.equal(result.timeouts.length, 2);
  assert.equal(result.timeouts[0].command, "tail");
  const TIMEOUT_MS = 10_000;
  const TIMER_TOLERANCE_MS = 25;
  // The monotonic measurement starts before the timer is armed. Allow a few
  // milliseconds of timer/clock jitter and diagnostic rounding, while still
  // rejecting a timeout that fires noticeably early (100 ms or more).
  assert.ok(result.timeouts[0].elapsedMs >= TIMEOUT_MS - TIMER_TOLERANCE_MS);
  assert.deepEqual(Object.keys(result.timeouts[0]).sort(), ["command", "elapsedMs", "time"]);
});

test("eight fixture CLI launches with startup output keep every terminal alive", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  await boardPage(app);
  const result = await app.evaluate(
    async ({ app }, { node, probe }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
      const exits = [];
      const host = new TerminalHostClient((id, code) => exits.push({ id, code }));
      try {
        const ids = await Promise.all(
          Array.from({ length: 8 }, async () => {
            const id = await host.create({
              command: node,
              args: [probe, "startup"],
              cwd: app.getPath("temp"),
              cols: 500,
              rows: 24,
            });
            await host.attach(id, (token, data) => host.acknowledge(id, token, data.length));
            return id;
          }),
        );
        const limit = Date.now() + 15000;
        while (true) {
          const tails = await Promise.all(ids.map((id) => host.tail(id, 5)));
          if (tails.every((lines) => lines.includes("STARTUP_READY"))) break;
          if (Date.now() > limit) throw new Error("Fixture startup did not finish");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await Promise.all(ids.map((id) => host.reply(id, "BURST_ECHO_OK\r")));
        const echoLimit = Date.now() + 15000;
        while (true) {
          const tails = await Promise.all(ids.map((id) => host.tail(id, 5)));
          if (tails.every((lines) => lines.some((line) => line.includes("BURST_ECHO_OK")))) break;
          if (Date.now() > echoLimit) throw new Error("Fixture CLI did not answer input");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return { running: host.runningCount, exits: [...exits] };
      } finally {
        await host.shutdown();
        await host.dispose();
      }
    },
    { node: process.execPath, probe: path.join(__dirname, "host-probe.js") },
  );
  assert.equal(result.running, 8);
  assert.deepEqual(result.exits, []);
});

test("utility host survives concurrent terminal exits and drains multi-terminal shutdown", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  fixtureCleanup(context).apps.unshift(async () => {
    await app.evaluate(async () => {
      const host = globalThis.ptyRaceHost;
      if (!host) return;
      try {
        await host.shutdown();
      } finally {
        await host.dispose();
      }
    });
  });
  await boardPage(app);
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
    globalThis.ptyRaceExits = [];
    globalThis.ptyRaceHost = new TerminalHostClient((id, code) =>
      globalThis.ptyRaceExits.push({ id, code }),
    );
  });
  // Every batch must succeed; this is concurrent native lifecycle coverage, not a retry.
  for (const shutdown of [false, true]) {
    const ids = await app.evaluate(
      async ({ app }, { node, probe }) => {
        const host = globalThis.ptyRaceHost;
        return Promise.all(
          Array.from({ length: 12 }, () =>
            host.create({
              command: node,
              args: [probe, "echo"],
              cwd: app.getPath("temp"),
              cols: 80,
              rows: 24,
            }),
          ),
        );
      },
      { node: process.execPath, probe: path.join(__dirname, "host-probe.js") },
    );
    await expect
      .poll(() =>
        app.evaluate(async (_electron, ids) => {
          const lines = await Promise.all(ids.map((id) => globalThis.ptyRaceHost.tail(id, 5)));
          return lines.every((tail) => tail.some((line) => line.includes("READY")));
        }, ids),
      )
      .toBe(true);
    await app.evaluate(
      async (_electron, { ids, shutdown }) => {
        const host = globalThis.ptyRaceHost;
        // Resizes run while native exit watchers remove other sessions' handles.
        if (shutdown) await host.shutdown();
        else
          await Promise.all(
            ids.map(async (id, index) => {
              host.resize(id, 90 + index, 30);
              await host.stop(id);
            }),
          );
      },
      { ids, shutdown },
    );
    await expect.poll(() => app.evaluate(() => globalThis.ptyRaceHost.runningCount)).toBe(0);
    if (!shutdown) {
      await expect.poll(() => app.evaluate(() => globalThis.ptyRaceExits.length)).toBe(12);
      assert.equal(
        await app.evaluate(() => globalThis.ptyRaceExits.some(({ code }) => code === -1)),
        false,
      );
    }
  }
});

test("a crashed utility host reports failure and the renderer can restart", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.waitForFunction(
    () => !/Starting|exited|Unable/.test(document.querySelector(".tile-status").textContent),
  );
  await expect(page.locator(".tile-restoring")).toHaveCount(0);
  const hostPid = await app.evaluate(({ app }) => {
    const metric = app
      .getAppMetrics()
      .find((metric) => metric.name?.startsWith("Foom terminal host "));
    if (!metric) throw new Error("Missing utility host");
    process.kill(metric.pid, "SIGKILL");
    return metric.pid;
  });
  await expect(page.getByRole("status").filter({ hasText: "Terminal host failed" })).toBeVisible();
  await expect(page.getByRole("status", { name: /^Restoring / })).toHaveCount(0);
  const diagnosticPath = await app.evaluate(({ app }) =>
    process
      .getBuiltinModule("node:path")
      .join(app.getPath("userData"), "terminal-host-diagnostics", "exits.json"),
  );
  await expect
    .poll(async () => {
      try {
        const records = JSON.parse(await readFile(diagnosticPath, "utf8"));
        return records.exits
          .map((line) => JSON.parse(line))
          .some(
            (record) =>
              record.pid === hostPid &&
              typeof record.exitCode === "number" &&
              record.reason &&
              record.cause === "host-exit" &&
              record.snapshot?.liveTerminals === 1 &&
              typeof record.snapshot.lastMessageAgeMs === "number" &&
              typeof record.snapshot.mainLagMs === "number" &&
              (record.snapshot.hostMemoryKB === null || record.snapshot.hostMemoryKB >= 0),
          );
      } catch {
        return false;
      }
    })
    .toBeTruthy();
  await restartShellFromSidebar(page);
  await page.waitForFunction(
    () => !/Starting|failed|Unable/.test(document.querySelector(".tile-status").textContent),
  );
  // A title is available before the replacement attachment is ready for input.
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const replacementPid = await app.evaluate(
    ({ app }) =>
      app.getAppMetrics().find((metric) => metric.name?.startsWith("Foom terminal host "))?.pid,
  );
  assert.ok(replacementPid && replacementPid !== hostPid);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("echo HOST_RESTART_OK");
  await page.keyboard.press("Enter");
  await page
    .locator(".xterm-rows > div")
    .filter({ hasText: /^HOST_RESTART_OK$/ })
    .last()
    .waitFor();
});

test("host answers color queries once through real view transitions and system themes", {
  timeout: deadline(45000),
}, async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "foom-color-probe-"));
  removeAfterApps(context, directory);
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.waitForFunction(
    () => !document.querySelector(".tile-status").textContent.includes("Starting"),
  );
  await page.evaluate(() => {
    window.probeOutput = "";
    window.desktop.onData((id, _token, data) => {
      window.probeId = id;
      window.probeOutput += data;
    });
  });
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.probeId);
  for (const theme of ["light", "dark", "dracula"]) {
    if (theme === "dracula") {
      const settings = await openSettingsScreen(page, "terminal");
      await settings.getByRole("button", { name: /^Colors / }).click();
      await settings.getByRole("menuitemradio", { name: "Dracula", exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.desktop.setupState()).settings.terminalTheme),
        )
        .toBe("dracula");
      await closeSettingsScreen(settings);
      await expect(page.locator(".xterm-scrollable-element")).toHaveCSS(
        "background-color",
        "rgb(40, 42, 54)",
      );
    }
    await app.evaluate(
      ({ nativeTheme }, value) => {
        nativeTheme.themeSource = value;
      },
      theme === "dracula" ? "light" : theme,
    );
    await page.waitForFunction(
      (dark) => matchMedia("(prefers-color-scheme: dark)").matches === dark,
      theme === "dark",
    );
    for (const mode of ["attached", "detached", "reattach"]) {
      const label = `_${theme}_${mode}`;
      const resultFile = path.join(directory, label);
      const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "protocol-probe.js")}" colors ${theme} ${label} "${resultFile}"`;
      await page.evaluate(
        async ({ command, mode }) => {
          if (mode !== "attached") await window.desktop.detach(window.probeId);
          window.desktop.input(window.probeId, command + "\r");
          if (mode === "reattach") await window.desktop.attach(window.probeId);
        },
        { command, mode },
      );
      if (mode === "detached") {
        // Wait for the probe to finish with no renderer attached, even on slow machines.
        await expect.poll(() => readFile(resultFile, "utf8").catch(() => "pending")).toBe("OK");
        await page.evaluate(() => window.desktop.attach(window.probeId));
      }
      await page.waitForFunction(
        (label) =>
          window.probeOutput.includes(`PROTOCOL_OK${label}`) ||
          window.probeOutput.includes(`PROTOCOL_FAIL${label}`),
        label,
      );
      assert.ok(
        await page.evaluate((label) => window.probeOutput.includes(`PROTOCOL_OK${label}`), label),
      );
      assert.ok(
        !(await page.evaluate(
          (label) => window.probeOutput.includes(`PROTOCOL_FAIL${label}`),
          label,
        )),
      );
    }
  }
});

test("focus reports reach the shell without counting as a reply", {
  timeout: deadline(45_000),
  skip: process.platform === "win32" && "The prompt script is POSIX shell",
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.evaluate(() => {
    window.foomStates = [];
    window.focusOutput = "";
    window.desktop.onState((state) => window.foomStates.push(state));
    window.desktop.onData((_id, _token, data) => {
      window.focusOutput += data;
    });
  });
  const latest = () => page.evaluate(() => window.foomStates.at(-1));
  const input = page.locator(".xterm-helper-textarea");
  await input.focus();
  // Enable focus reporting (DECSET 1004), then wait silently at a password prompt.
  await page.keyboard.type(
    "printf '\\033[?1004h\\nPass''word: '; read -rs reply; printf '\\033[?1004l\\nGOT:%q\\n' \"$reply\"",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await latest())?.signal, { timeout: deadline(10000) })
    .toBe("pattern:password");

  // Moving focus to the board control makes xterm report focus-out to the program.
  await boardCommand(app, "B");
  await page.waitForTimeout(1500);
  assert.equal((await latest()).state, "needs_input");

  await input.focus();
  await page.keyboard.type("y");
  await page.keyboard.press("Enter");
  await expect
    .poll(
      () => page.evaluate(() => window.foomStates.some((state) => state.signal === "user:reply")),
      { timeout: deadline(10000) },
    )
    .toBe(true);
  // The program received the focus reports along with the real reply.
  // xterm also reports focus-in as soon as reporting is enabled.
  await page.waitForFunction(() =>
    /GOT:\$'(?:\\E\[[IO])*\\E\[O(?:\\E\[[IO])*y'/.test(window.focusOutput),
  );
  assert.equal(
    (await page.evaluate(() => window.foomStates.map((state) => state.signal))).filter(
      (signal) => signal === "user:reply",
    ).length,
    1,
  );
});

test("middle click focuses the inactive terminal and routes typing to its PTY", {
  timeout: deadline(45000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-middle-focus-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await sizeTileBoard(app, page, 1400, 1000);
  const tiles = page.locator(".terminal-tile[data-kind='shell']");
  const shellA = tiles.nth(0);
  const shellB = tiles.nth(1);
  const markerA = path.join(root, "input-a");
  const markerB = path.join(root, "input-b");
  const startProbe = async (tile, marker) => {
    await writeFile(marker, "");
    await expect(tile.locator(".xterm-helper-textarea")).toBeFocused();
    const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "input-probe.js")}" "${marker}"`;
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await expect(tile.locator(".xterm-rows")).toContainText("INPUT_READY");
  };
  await startProbe(shellA, markerA);
  await launchCheckoutShell(app, page);
  await expect(tiles).toHaveCount(2);
  await startProbe(shellB, markerB);

  // Exercise tile focus when xterm and Chromium leave keyboard focus alone.
  await shellA.locator(".xterm-screen").dispatchEvent("pointerdown", {
    button: 1,
    buttons: 4,
    pointerType: "mouse",
    isPrimary: true,
  });
  await expect(shellA.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.press("KeyB");
  await expect(shellA.locator(".xterm-rows")).toContainText("INPUT_BARRIER");
  assert.equal(await readFile(markerA, "utf8"), "62\n");
  assert.equal(await readFile(markerB, "utf8"), "");
});

test("middle click reports without pasting while tracking and Shift preserves Linux primary selection", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-middle-click-"));
  removeAfterApps(context, root);
  const marker = path.join(root, "input");
  await writeFile(marker, "");
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(
    `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "input-probe.js")}" "${marker}"`,
  );
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("INPUT_READY");
  const selection = "PRIMARY_SELECTION_317";
  if (process.platform === "linux") {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text, "selection"), selection);
    assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText("selection")), selection);
  }
  await page.keyboard.type("m");
  await expect(page.locator(".xterm-rows")).toContainText("MOUSE_READY");
  const screen = page.locator(".xterm-screen");
  // A PTY acknowledgement after each click bounds the complete input sequence;
  // assertions include both press/release and any native paste before that barrier.
  let barriers = 0;
  const readInput = async () => {
    await page.keyboard.type("b");
    barriers++;
    await expect
      .poll(
        async () =>
          (await page.locator(".xterm-rows").innerText()).split("INPUT_BARRIER").length - 1,
      )
      .toBe(barriers);
    return Buffer.from((await readFile(marker, "utf8")).replaceAll("\n", ""), "hex").toString();
  };
  const clickInput = async (shift) => {
    await writeFile(marker, "");
    if (shift) await page.keyboard.down("Shift");
    await screen.click({ button: "middle", position: { x: 40, y: 40 } });
    if (shift) await page.keyboard.up("Shift");
    return readInput();
  };
  assert.match(
    (await clickInput(false)).replaceAll("\x1b", "ESC"),
    /^ESC\[<1;\d+;\d+MESC\[<1;\d+;\d+mb$/,
  );
  if (process.platform === "linux") {
    assert.equal(await clickInput(true), `${selection}b`);
    await page.keyboard.type("n");
    await expect(page.locator(".xterm-rows")).toContainText("MOUSE_OFF");
    assert.equal(await clickInput(false), `${selection}b`);
  }
  // A later application-menu paste must survive, including on platforms where
  // middle click never produces a native primary-selection paste.
  await writeFile(marker, "");
  await app.evaluate(({ clipboard }) => clipboard.writeText("CLIPBOARD_317"));
  await page.evaluate(() => window.desktop.appMenu.execute("paste"));
  assert.equal(await readInput(), "CLIPBOARD_317b");
  await page.keyboard.type("q");
});

test("wheel moves less and preserves normal shell scrollback", {
  timeout: deadline(30000),
  skip: process.platform === "win32" && "less is a POSIX pager",
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.evaluate(() => {
    window.pagerOutput = "";
    window.desktop.onData((_id, _token, data) => {
      window.pagerOutput = (window.pagerOutput + data).slice(-8192);
    });
  });
  const rows = page.locator(".xterm-rows");
  // View focus does not guarantee that the login shell has finished initializing.
  // Start a fresh line so an unechoed command cannot leave the marker after the prompt.
  await page.keyboard.type("printf '\\nFOOM_%s\\n' PAGER_READY");
  await page.keyboard.press("Enter");
  await expect(
    rows.locator(":scope > div").filter({ hasText: /^FOOM_PAGER_READY\s*$/ }),
  ).toHaveCount(1);
  // Login-shell exports must not override the PTY dimensions or alternate screen.
  await page.keyboard.type("seq 1 300 | env -u LINES -u COLUMNS -u LESS less");
  await page.keyboard.press("Enter");
  try {
    await expect.poll(() => rows.locator(":scope > div").first().textContent()).toMatch(/^1\s*$/);
    // The first row can paint before less finishes entering its interactive mode.
    // Its bottom prompt is the readiness boundary for sending wheel-generated keys.
    await expect(rows.locator(":scope > div").last())
      .toHaveText(/^\s*:\s*$/)
      .catch(async (error) => {
        console.error("Pager readiness failed", await rows.innerText());
        throw error;
      });
    await page.locator(".xterm-screen").hover();
    await page.mouse.wheel(0, 140);
    await expect
      .poll(() => rows.locator(":scope > div").first().textContent())
      .not.toMatch(/^1\s*$/);
  } catch (error) {
    console.error("Pager screen", await rows.innerText());
    console.error("Pager stream", JSON.stringify(await page.evaluate(() => window.pagerOutput)));
    throw error;
  }
  await page.keyboard.type("q");
  await page.keyboard.type("seq 1 300");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("300");
  const before = await rows.textContent();
  await page.mouse.wheel(0, -500);
  await expect.poll(() => rows.textContent()).not.toBe(before);
});

test("Bash command status reaches the sidebar without closing the shell", {
  timeout: deadline(30_000),
  skip: process.platform !== "linux" && "Requires Bash 4.4 or newer",
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-program-"));
  removeAfterApps(context, root);
  await require("node:fs/promises").copyFile("/bin/sleep", path.join(root, "vim"));
  const app = await launchApp(context, {
    fixture: "running-shell",
    env: { PATH: root },
  });
  const page = await boardPage(app);
  const row = page.locator(".board-row[data-kind='shell']");
  await expect(row).toHaveAttribute("data-state", "shell");
  await expect(row.locator(".board-reason")).toHaveCount(0);
  const state = () =>
    page.evaluate(
      async () =>
        (await window.desktop.workspace()).terminals.find((t) => t.kind === "shell")?.state?.state,
    );
  await expect.poll(state).toBe("quiet_ok");
  const input = page.locator(".xterm-helper-textarea");
  await input.focus();
  for (const program of ["sleep", "vim"]) {
    await page.keyboard.type(`${program} 2`);
    await page.keyboard.press("Enter");
    await expect(row.locator(".session-program")).toHaveText(program);
    await expect(page.locator(".tile-title .session-program")).toHaveText(program);
    await expect(row).toHaveAttribute("data-state", "shell");
    await expect.poll(state).toBe("done");
    await expect(row.locator(".session-program")).toHaveCount(0);
  }
  await page.keyboard.type(
    `node -e 'setInterval(() => process.stdout.write("x".repeat(512) + "\\n"), 100)'`,
  );
  await page.keyboard.press("Enter");
  await expect(row.locator(".session-program")).toHaveText("node");
  await row.evaluate((element) => {
    window.activityRow = element;
    window.activityRowChanges = 0;
    window.activityObserver = new MutationObserver((records) => {
      window.activityRowChanges += records.length;
    });
    window.activityObserver.observe(element, { childList: true, subtree: true });
  });
  await expect
    .poll(() =>
      row
        .locator(".board-light")
        .evaluate((element) => Number(element.style.getPropertyValue("--activity"))),
    )
    .toBeGreaterThan(0.9);
  await expect.poll(() => row.locator(".activity-trace path").getAttribute("d")).toContain("L");
  assert.equal(
    await row.evaluate(
      (element) => window.activityRow === element && window.activityRowChanges === 0,
    ),
    true,
  );
  await page.evaluate(() => window.activityObserver.disconnect());
  if (process.env.FOOM_SCREENSHOTS)
    await page.screenshot({ path: evidencePath("foom-270-glow.png") });
  await page.keyboard.press("Control+c");
  await expect(row.locator(".session-program")).toHaveCount(0);
  await page.keyboard.type("false");
  await page.keyboard.press("Enter");
  await expect.poll(state).toBe("failed");
  await expect(row).toHaveAttribute("data-state", "shell");
  await page.keyboard.type("echo next");
  await page.keyboard.press("Enter");
  await expect.poll(state).toBe("done");
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(row).toHaveAttribute("data-exited", "true");
  await expect(row).toHaveAccessibleName(/Exited/);
  await expect(row.locator(".session-program")).toHaveText("exited");
  await assertAccessible(page);
  if (process.env.FOOM_SCREENSHOTS)
    await page.screenshot({ path: evidencePath("foom-270-exited.png") });
});

test("shell fixture starts through keyboard while startup layout moves", {
  timeout: deadline(45000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await sizeTileBoard(app, page, 2200);
  await page.evaluate(() => {
    window.fixtureMoving = true;
    let frame = 0;
    const move = () => {
      frame++;
      for (const button of document.querySelectorAll(".row-actions"))
        button.style.transform = `translateX(${frame % 2 ? 4 : 0}px)`;
      if (window.fixtureMoving) requestAnimationFrame(move);
    };
    move();
  });
  try {
    await launchCheckoutShell(app, page);
    await expect(page.locator(".board-row[data-kind='shell']")).toBeVisible();
    await expect(page.locator(".tile-startup")).toHaveCount(0);
    const occupied = page.locator('.terminal-tile[data-empty="false"]');
    await expect(occupied).toHaveCount(1);
    await expect
      .poll(() => page.locator('.terminal-tile[data-empty="true"]').count())
      .toBeGreaterThan(0);
    await page.locator(".board-row[data-kind='shell']").press("Enter");
    await expect(occupied.locator(".xterm-helper-textarea")).toBeFocused();
  } finally {
    await page.evaluate(() => {
      window.fixtureMoving = false;
    });
  }
});

test("restored exited sessions hide the unattached terminal until restarted", async (context) => {
  const profile = await mkdtemp(path.join(tmpdir(), "foom-restored-cursor-"));
  removeAfterApps(context, profile);
  const options = { args: [`--user-data-dir=${profile}`] };
  const app = await launchApp(context, { ...options, fixture: "running-shell" });
  const page = await boardPage(app);
  const input = page.locator(".xterm-helper-textarea");
  await input.pressSequentially("exit");
  await input.press("Enter");
  await expect
    .poll(() => page.evaluate(async () => (await window.desktop.workspace()).terminals[0]?.exited))
    .toBe(true);
  await expect
    .poll(
      async () => JSON.parse(await readFile(path.join(profile, "sessions.json"), "utf8")).length,
    )
    .toBe(1);
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));

  const restoredApp = await launchApp(context, { fixture: "restored", ...options });
  const restored = await boardPage(restoredApp);
  await expect(restored.locator(".board-row")).toHaveCount(1);
  // A saved exited row has no screen or board assignment until restarted.
  await restored.locator(".board-row").press("Enter");
  await expect(restored.locator('.terminal-tile[data-empty="false"]')).toHaveCount(0);
  await expect(restored.locator(".tile-terminal")).toBeHidden();
  await expect(restored.locator(".xterm-helper-textarea")).not.toBeFocused();
  await expect(restored.locator(".xterm-cursor:visible")).toHaveCount(0);

  await restartShellFromSidebar(restored);
  await expect(restored.locator(".tile-restoring")).toHaveCount(0);
  await expect(restored.locator(".tile-terminal")).toBeVisible();
  await expect(restored.locator(".xterm-helper-textarea")).toBeFocused();
  await restored.locator(".xterm-helper-textarea").pressSequentially("echo RESTORED_SHELL_READY");
  await restored.locator(".xterm-helper-textarea").press("Enter");
  await expect
    .poll(() =>
      restored.evaluate(async () => {
        const terminal = (await window.desktop.workspace()).terminals[0];
        return (await window.desktop.tail(terminal.id, 10)).join("\n");
      }),
    )
    .toContain("RESTORED_SHELL_READY");
});

test("new and restored shells show a silent foreground program until the next prompt", {
  timeout: deadline(60_000),
  // Silent commands need Bash 4.4 PS0 markers; Windows has no foreground name.
  skip: process.platform !== "linux" && "Requires Bash 4.4 or newer",
}, async (context) => {
  const profile = await mkdtemp(path.join(tmpdir(), "foom-restored-program-"));
  removeAfterApps(context, profile);
  const options = { args: [`--user-data-dir=${profile}`] };
  const showsSleep = async (page) => {
    const row = page.locator(".board-row[data-kind='shell']");
    const input = page.locator(".xterm-helper-textarea");
    await expect(input).toBeFocused();
    await expect(row.locator(".session-program")).toHaveCount(0);
    await input.pressSequentially("sleep 30");
    await input.press("Enter");
    await expect(row.locator(".session-program")).toHaveText("sleep");
    await input.press("Control+c");
    await expect(row.locator(".session-program")).toHaveCount(0);
  };
  const app = await launchApp(context, { ...options, fixture: "running-shell" });
  await showsSleep(await boardPage(app));
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    await (await confirmationPage(app)).getByRole("button", { name: "Stop all and quit" }).click();
  });

  const restoredApp = await launchApp(context, { fixture: "restored", ...options });
  const restored = await boardPage(restoredApp);
  const row = restored.locator(".board-row[data-kind='shell']");
  await expect(row).toHaveCount(1);
  await expect
    .poll(() =>
      restored.evaluate(async () => {
        const terminal = (await window.desktop.workspace()).terminals[0];
        return Boolean(terminal && !terminal.exited && !terminal.dormant);
      }),
    )
    .toBe(true);
  await row.press("Enter");
  await showsSleep(restored);
});

test("hidden streaming buffers catch up byte-for-byte in normal and alternate screens", {
  timeout: deadline(45000),
}, async (context) => {
  const { Terminal } = require("@xterm/headless");
  const { SerializeAddon } = require("@xterm/addon-serialize");
  const { output } = require("./streaming-buffer.js");
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await app.evaluate(({ ipcMain }) => {
    globalThis.bufferGrid = undefined;
    ipcMain.on("terminal:resize", (_event, _id, cols, rows) => {
      globalThis.bufferGrid = { cols, rows };
    });
  });
  await page.evaluate(() => {
    window.bufferEvents = [];
    window.stopBufferEvents = window.desktop.onData((id, token, data) => {
      window.bufferEvents.push({ id, token, data });
    });
  });
  await launchCheckoutShell(app, page);
  await expect(page.locator('.board-row[data-kind="shell"]')).toHaveCount(1);
  await expect
    .poll(() => app.evaluate(() => globalThis.bufferGrid))
    .toMatchObject({
      cols: expect.any(Number),
      rows: expect.any(Number),
    });
  const [session] = (await page.evaluate(() => window.desktop.workspace())).terminals;
  const grid = await app.evaluate(() => globalThis.bufferGrid);
  const reference = new Terminal({ ...grid, scrollback: 10000, allowProposedApi: true });
  const expected = new SerializeAddon();
  reference.loadAddon(expected);
  const write = (terminal, data) => new Promise((resolve) => terminal.write(data, resolve));
  try {
    const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "streaming-buffer.js")}"\r`;
    await page.evaluate(({ id, command }) => window.desktop.input(id, command), {
      id: session.id,
      command,
    });
    await expect(page.locator('.terminal-tile[data-kind="shell"] .xterm-rows')).toContainText(
      "BUFFER_READY",
    );
    await write(
      reference,
      await page.evaluate(() => window.bufferEvents.map((e) => e.data).join("")),
    );
    for (const stage of ["normal", "alternate"]) {
      await page.getByRole("button", { name: "Hide", exact: true }).click();
      await expect(page.locator(".tile-terminal:visible")).toHaveCount(0);
      await page.evaluate(() => {
        window.bufferEvents = [];
      });
      await page.evaluate(({ id, key }) => window.desktop.input(id, key), {
        id: session.id,
        key: stage === "alternate" ? "a" : "n",
      });
      await expect
        .poll(async () =>
          (await page.evaluate((id) => window.desktop.tail(id, 5), session.id)).join("\n"),
        )
        .toContain(`BUFFER_${stage}_DONE`);
      assert.equal(await page.evaluate(() => window.bufferEvents.length), 0);
      await write(reference, output(stage));
      await page.locator(".board-row[data-kind='shell']").click();
      await expect(page.locator('.terminal-tile[data-kind="shell"] .xterm-rows')).toContainText(
        `BUFFER_${stage}_DONE`,
      );
      const snapshot = await page.evaluate(() => window.bufferEvents.map((e) => e.data).join(""));
      const restored = new Terminal({ ...grid, scrollback: 10000, allowProposedApi: true });
      const actual = new SerializeAddon();
      restored.loadAddon(actual);
      try {
        await write(restored, snapshot);
        assert.deepEqual(Buffer.from(actual.serialize()), Buffer.from(expected.serialize()));
      } finally {
        restored.dispose();
      }
    }
  } finally {
    reference.dispose();
    await page.evaluate(() => window.stopBufferEvents());
  }
});

test("maximized-away terminals pause paints and restore without changing attachment", {
  timeout: deadline(45000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await sizeTileBoard(app, page);
  const inventory = await page.evaluate(() => window.desktop.workspace());
  const [session] = inventory.terminals;
  const repository = inventory.repositories[0].path;
  const tile = page.locator(`.terminal-tile:has(.xterm-helper-textarea)`).first();
  const tileId = await tile.getAttribute("data-tile");
  const original = page.locator(`.terminal-tile[data-tile="${tileId}"]`);
  await app.evaluate(({ ipcMain }, id) => {
    globalThis.coveredParsed = 0;
    ipcMain.on("terminal:ack", (_event, terminal, _token, count) => {
      if (terminal === id) globalThis.coveredParsed += count;
    });
  }, session.id);
  await page.evaluate((id) => {
    window.coveredTokens = [];
    window.coveredUnits = 0;
    window.coveredElement = document.querySelector(".xterm");
    window.stopCoveredData = window.desktop.onData((terminal, token, data) => {
      if (terminal !== id) return;
      window.coveredTokens.push(token);
      window.coveredUnits += data.length;
    });
  }, session.id);

  const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "streaming-buffer.js")}"\r`;
  await page.evaluate(({ id, command }) => window.desktop.input(id, command), {
    id: session.id,
    command,
  });
  await expect(original.locator(".xterm-rows")).toContainText("BUFFER_READY");
  const tileCount = await page.locator(".terminal-tile").count();
  await page.evaluate(() => window.desktop.appMenu.execute("split-right"));
  await expect(page.locator(".terminal-tile")).toHaveCount(tileCount + 1);
  await page.evaluate(
    (repository) =>
      window.desktop.sidebarCommand({
        kind: "launch",
        repository,
        worktree: repository,
        run: "shell",
      }),
    repository,
  );
  await expect(page.locator('.board-row[data-kind="shell"]')).toHaveCount(2);
  const next = (await page.evaluate(() => window.desktop.workspace())).terminals.find(
    (entry) => entry.id !== session.id,
  );
  await page.locator(`[data-drag-session="${next.id}"]`).click();
  const second = page.locator(`.terminal-tile[data-kind="shell"]:not([data-tile="${tileId}"])`);
  await expect(second).toHaveCount(1);
  await second.getByRole("button", { name: "Maximize tile", exact: true }).click();
  await expect(original.locator(".xterm-screen")).toBeHidden();
  assert.ok((await original.locator(".tile-terminal").boundingBox()).width > 0);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setSize(1300, 900);
  });
  // Let the visibility observer and any already queued paint cross a frame.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const intersection = await original.locator(".xterm-screen").evaluate(
    (screen) =>
      new Promise((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve({ intersects: entry.isIntersecting, ratio: entry.intersectionRatio });
        });
        observer.observe(screen);
      }),
  );
  assert.equal(intersection.intersects, false, JSON.stringify(intersection));
  for (const [key, stage] of [
    ["n", "normal"],
    ["a", "alternate"],
  ]) {
    const deliveredBefore = await page.evaluate(() => window.coveredUnits);
    await page.evaluate(({ id, key }) => window.desktop.input(id, key), { id: session.id, key });
    await expect
      .poll(async () =>
        (await page.evaluate((id) => window.desktop.tail(id, 5), session.id)).join("\n"),
      )
      .toContain(`BUFFER_${stage}_DONE`);
    await expect
      .poll(() => page.evaluate(() => window.coveredUnits))
      .toBeGreaterThan(deliveredBefore);
    await expect
      .poll(async () => {
        const delivered = await page.evaluate(() => window.coveredUnits);
        return (await app.evaluate(() => globalThis.coveredParsed)) >= delivered;
      })
      .toBe(true);
    // xterm selection refreshes may still update the backing DOM; covered
    // screens must stay excluded from browser layout/paint while parsing.
    await expect(original.locator(".xterm-screen")).toBeHidden();
  }
  await second.getByRole("button", { name: "Restore tile", exact: true }).click();
  await expect(original.locator(".xterm-rows")).toContainText("BUFFER_alternate_DONE");
  assert.equal(await page.evaluate(() => new Set(window.coveredTokens).size), 1);
  assert.equal(
    await original.locator(".xterm").evaluate((element) => element === window.coveredElement),
    true,
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await second.getByRole("button", { name: "Maximize tile", exact: true }).click();
  await expect(original.locator(".xterm-screen")).toBeHidden();
  assert.equal(
    await original
      .locator(".xterm-screen")
      .evaluate((screen) => getComputedStyle(screen).transitionDuration),
    "0s",
  );
  await second.getByRole("button", { name: "Restore tile", exact: true }).click();
  await expect(original.locator(".xterm-rows")).toContainText("BUFFER_alternate_DONE");
  await page.evaluate(() => window.stopCoveredData());
});

test("macOS private selection pastes from terminal A to B through bracketed paste", {
  timeout: deadline(60000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-selection-paste-"));
  removeAfterApps(context, root);
  const marker = path.join(root, "input");
  await writeFile(marker, "");
  const app = await launchApp(context, { fixture: "running-shell" });
  let page = await boardPage(app);
  // Exercise macOS renderer behavior on every CI platform without shipped test flags.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
  await page.reload();
  page = await boardPage(app);
  // Leave room for both terminals under the normal minimum-column placement rule.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setSize(1400, 1000);
  });
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const settings = await openSettingsScreen(page, "general");
  await settings.evaluate(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
  await expect(
    settings.getByRole("checkbox", { name: "Middle-click pastes selection" }),
  ).toHaveCount(0);
  await settings.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Terminal", exact: true })).toBeFocused();
  const toggle = settings.getByRole("checkbox", {
    name: "Middle-click pastes selection",
    exact: true,
  });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.middleClickPaste),
    )
    .toBe(true);
  if (process.env.FOOM_CAPTURE_856 === "1") {
    for (const mode of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (colorMode) =>
          window.desktop.saveSetup({
            interfaceTheme: colorMode === "system" ? "follow" : `eclipse-${colorMode}`,
          }),
        mode,
      );
      await expect
        .poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
        .toBe(mode === "dark");
      await toggle.scrollIntoViewIfNeeded();
      await settings.screenshot({
        path: evidencePath(`screenshots-856/settings-terminal-${mode}.png`),
        animations: "disabled",
      });
    }
  }
  await assertAccessible(settings);
  await closeSettingsScreen(settings);
  // Selecting the row queues input focus after the serialized reattachment.
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "input-probe.js")}" "${marker}"`;
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("INPUT_READY");
  await launchCheckoutShell(app, page);
  const tiles = page.locator(".terminal-tile[data-kind='shell']");
  await expect(tiles).toHaveCount(2);
  await expect(tiles.nth(1).locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type(command + " bracketed");
  await page.keyboard.press("Enter");
  await expect(tiles.locator(".xterm-rows")).toContainText(["INPUT_READY", "INPUT_READY"]);
  // The probe places INPUT_READY in row one. Target xterm's event overlay and
  // wait for the selection paint before moving to B, including during tile motion.
  const screenA = tiles.nth(0).locator(".xterm-screen");
  await screenA.dblclick({ position: { x: 20, y: 8 } });
  await expect(tiles.nth(0).locator(".xterm-selection div:visible").first()).toBeVisible();
  const screenB = tiles.nth(1).locator(".xterm-screen");
  if (process.platform === "linux") {
    // Chromium still emits Linux's native primary paste despite platform injection.
    // macOS has no such ClipboardEvent; keep the real middle click but model its absence.
    await page.evaluate(() => {
      document.addEventListener(
        "paste",
        (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        true,
      );
    });
  }
  await writeFile(marker, "");
  await screenB.click({ button: "middle", position: { x: 40, y: 40 } });
  await page.keyboard.type("b");
  await expect(tiles.nth(1).locator(".xterm-rows")).toContainText("INPUT_BARRIER");
  const input = Buffer.from(
    (await readFile(marker, "utf8")).replaceAll("\n", ""),
    "hex",
  ).toString();
  assert.equal(input, "\x1b[200~INPUT_READY\x1b[201~b");
  await page.keyboard.type("q");
});

test("copy on select writes only completed terminal selections when enabled", {
  timeout: deadline(45000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-copy-select-"));
  removeAfterApps(context, root);
  const marker = path.join(root, "input");
  await writeFile(marker, "");
  await writeFile(
    path.join(root, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        checkForUpdates: false,
        copyOnSelect: process.platform === "linux",
      },
    }),
  );
  const app = await launchApp(context, {
    fixture: "running-shell",
    args: [`--user-data-dir=${root}`],
  });
  const page = await boardPage(app);
  assert.equal(
    await page.evaluate(async () => (await window.desktop.setupState()).settings.copyOnSelect),
    process.platform === "linux",
  );
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setSize(1200, 900);
  });
  // Wait for reattachment before Settings claims focus, especially on Windows.
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  let settings = await openSettingsScreen(page, "terminal");
  const toggle = () => settings.getByRole("checkbox", { name: "Copy on select", exact: true });
  if (process.platform === "linux") await expect(toggle()).toHaveCount(0);
  else await expect(toggle()).not.toBeChecked();
  await expect(
    settings.getByRole("checkbox", { name: "Middle-click pastes selection", exact: true }),
  ).toHaveCount(process.platform === "darwin" ? 1 : 0);
  await assertAccessible(settings);
  await closeSettingsScreen(settings);
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "input-probe.js")}" "${marker}"`;
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("INPUT_READY");
  const screen = page.locator(".xterm-screen");
  await app.evaluate(({ clipboard }) => clipboard.writeText("COPY_SENTINEL"));
  await screen.dblclick({ position: { x: 20, y: 8 } });
  await expect(page.locator(".xterm-selection div:visible").first()).toBeVisible();
  // Wait beyond the selection debounce to prove the disabled path stays unchanged.
  await page.waitForTimeout(150);
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "COPY_SENTINEL");
  if (process.platform === "linux") {
    // A persisted true value cannot enable selection copying on Linux.
    await page.keyboard.type("q");
    return;
  }

  settings = await openSettingsScreen(page, "terminal");
  await toggle().check();
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.copyOnSelect),
    )
    .toBe(true);
  await closeSettingsScreen(settings);
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(page.locator(".xterm-rows")).toContainText("INPUT_READY");
  // xterm replaces row spans during selection/focus paints. Resolving a span
  // handle and measuring it in a later browser call can read a detached node's
  // zero rectangle. Query and measure the marker in one turn from the stable screen.
  await screen.hover({ position: { x: 1, y: 8 } });
  const markerBounds = () =>
    screen.evaluate((element) => {
      const row = element.querySelector(".xterm-rows > div");
      if (row?.textContent !== "INPUT_READY") return null;
      const range = document.createRange();
      range.selectNodeContents(row);
      const { x, y, width, height } = range.getBoundingClientRect();
      return width > 0 && height > 0 ? { x, y, width, height } : null;
    });
  let bounds;
  await expect
    .poll(async () => {
      bounds = await markerBounds();
      return bounds;
    })
    .not.toBeNull();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + 1, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width, bounds.y + bounds.height / 2, { steps: 4 });
  // Prove the held drag selected the marker before checking completion/copy.
  const selection = page.locator(".xterm-selection div:visible").first();
  await expect(selection).toBeVisible();
  await expect
    .poll(async () => (await selection.boundingBox())?.width)
    .toBeCloseTo(bounds.width, 0);
  await page.waitForTimeout(150);
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), "COPY_SENTINEL");
  await page.mouse.up();
  await expect
    .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe("INPUT_READY");
  // The same bounds may omit xterm's onSelectionChange; mouse-up still copies.
  await app.evaluate(({ clipboard }) => clipboard.writeText("COPY_REPEAT_SENTINEL"));
  await page.mouse.move(bounds.x + 1, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width, bounds.y + bounds.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe("INPUT_READY");
  settings = await openSettingsScreen(page, "terminal");
  await toggle().uncheck();
  await closeSettingsScreen(settings);
  // The fixture cleanup owns confirmation and quit ordering.
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("q");
});

test("terminal context menu targets the clicked shell and preserves tracked right clicks", {
  timeout: deadline(60000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-context-menu-"));
  removeAfterApps(context, root);
  const marker = path.join(root, "input");
  await writeFile(marker, "");
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await app.evaluate(({ shell }) => {
    globalThis.contextMenuOpenedLinks = [];
    shell.openExternal = async (url) => {
      globalThis.contextMenuOpenedLinks.push(url);
    };
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setSize(1400, 1000);
  });
  const tiles = page.locator(".terminal-tile[data-kind='shell']");
  const shellA = tiles.nth(0);
  await launchCheckoutShell(app, page);
  await expect(tiles).toHaveCount(2);
  const shellB = tiles.nth(1);
  const screenA = shellA.locator(".xterm-screen");
  const screenB = shellB.locator(".xterm-screen");
  await expect(shellB.locator(".xterm-helper-textarea")).toBeFocused();
  // ConPTY can truncate a long PowerShell prompt; copy a short deterministic
  // output line so the assertion identifies A independently of prompt layout.
  await shellA.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("echo CONTEXT_COPY_A_936");
  await page.keyboard.press("Enter");
  await expect(shellA.locator(".xterm-rows")).toContainText("CONTEXT_COPY_A_936");
  const url = "https://menu.example.test/path";
  await page.keyboard.type(`echo ${url}`);
  await page.keyboard.press("Enter");
  await expect(
    shellA
      .locator(".xterm-rows > div")
      .filter({ hasText: /^https:\/\/menu\.example\.test\/path\s*$/ }),
  ).toBeVisible();
  const link = shellA.getByRole("link", { name: url, exact: true }).last();
  await expect(link.locator(":scope > span").first()).toBeVisible();
  const menu = page.getByRole("menu", { name: "Terminal menu", exact: true });
  const clickBlankA = async (button = "right") => {
    const bounds = await screenA.boundingBox();
    assert.ok(bounds);
    await screenA.click({ button, position: { x: 90, y: bounds.height - 20 } });
  };
  const openA = () => clickBlankA();
  const openLink = async () => {
    const bounds = await link.locator(":scope > span").first().boundingBox();
    assert.ok(bounds);
    await page.mouse.click(bounds.x + 15, bounds.y + bounds.height / 2, { button: "right" });
  };
  await openLink();
  await expect(menu.getByRole("menuitem")).toHaveText(["Copy link", "Open link"]);
  await expect(menu.locator(".tile-pads, hr")).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Copy link", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), url);
  await expect(shellA.locator(".xterm-helper-textarea")).toBeFocused();
  const dialog = await confirmationPage(app);
  const heading = dialog.getByRole("heading", { name: "Open this link?" });
  await expect(heading).toHaveCount(0);
  await openLink();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Open link", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(heading).toBeVisible();
  await expect(dialog.locator(".facts")).toContainText(url);
  assert.deepEqual(await app.evaluate(() => globalThis.contextMenuOpenedLinks), []);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(shellA.locator(".xterm-helper-textarea")).toBeFocused();
  await openA();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(12);
  for (const name of [
    "Copy",
    "Paste",
    "Select all",
    "Clear",
    "Split terminal right",
    "Split terminal up",
    "Split terminal left",
    "Split terminal down",
    "Grow right",
    "Grow up",
    "Grow left",
    "Grow down",
  ])
    await expect(menu.getByRole("menuitem", { name, exact: true })).toHaveCount(1);
  await expect(menu.getByRole("group", { name: "Split", exact: true })).toHaveCount(1);
  await expect(menu.getByRole("group", { name: "Grow", exact: true })).toHaveCount(1);
  await expect(menu.getByRole("menuitem", { name: "Copy", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(shellA.locator(".xterm-helper-textarea")).toBeFocused();
  // Capture the plain shell menu, then the same menu with an xterm selection.
  for (const mode of ["dark", "light"]) {
    await evaluateSettings(
      page,
      async (theme) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${theme}` }),
      mode,
    );
    await openA();
    await expect(menu).toBeVisible();
    await page.screenshot({
      path: evidencePath(`screenshots-936/${mode}-shell.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    await openA();
    await menu.getByRole("menuitem", { name: "Select all", exact: true }).click();
    await expect(shellA.locator(".xterm-selection div:visible").first()).toBeVisible();
    await openA();
    await expect(menu.getByRole("menuitem", { name: "Copy", exact: true })).toBeEnabled();
    await page.screenshot({
      path: evidencePath(`screenshots-936/${mode}-selection.png`),
      animations: "disabled",
    });
    await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toMatch(/CONTEXT_COPY_A_936/);
    // A normal left click clears the selection before the next plain-shell capture.
    await clickBlankA("left");
  }
  // An outside click retains its newer focus choice instead of restoring A.
  await openA();
  await screenB.click({ position: { x: 20, y: 40 } });
  await expect(menu).toHaveCount(0);
  await expect(shellB.locator(".xterm-helper-textarea")).toBeFocused();
  // Paste must reach A even though B was the focused tile before the menu opened.
  await app.evaluate(({ clipboard }) => clipboard.writeText("echo CONTEXT_PASTE_936; "));
  await openA();
  await menu.getByRole("menuitem", { name: "Paste", exact: true }).click();
  await expect(shellA.locator(".xterm-rows")).toContainText("CONTEXT_PASTE_936");
  await expect(shellB.locator(".xterm-rows")).not.toContainText("CONTEXT_PASTE_936");
  // Continue the pasted statement in Bash and PowerShell without relying on
  // shell-specific line-editing shortcuts.
  const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "input-probe.js")}" "${marker}"`;
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect(shellA.locator(".xterm-rows")).toContainText("INPUT_READY");
  await openA();
  await menu.getByRole("menuitem", { name: "Clear", exact: true }).click();
  await expect(shellA.locator(".xterm-rows")).not.toContainText("INPUT_READY");
  await expect(shellB.locator(".xterm-rows")).toContainText(fixturePrompt);
  await page.keyboard.type("m");
  await expect(shellA.locator(".xterm-rows")).toContainText("MOUSE_READY");
  await writeFile(marker, "");
  await openA();
  await expect(menu).toHaveCount(0);
  await page.keyboard.type("b");
  await expect(shellA.locator(".xterm-rows")).toContainText("INPUT_BARRIER");
  assert.match(
    Buffer.from((await readFile(marker, "utf8")).replaceAll("\n", ""), "hex")
      .toString()
      .replaceAll("\x1b", "ESC"),
    /^ESC\[<2;\d+;\d+MESC\[<2;\d+;\d+mb$/,
  );
  await writeFile(marker, "");
  await screenA.click({ button: "right", modifiers: ["Shift"], position: { x: 90, y: 40 } });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(shellA.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("b");
  await expect.poll(async () => (await readFile(marker, "utf8")).trim()).toBe("62");
  await page.keyboard.type("q");
});

test("OSC 52 clipboard writes require consent and reject queries, malformed output and replay", {
  timeout: deadline(45000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-osc52-"));
  removeAfterApps(context, root);
  const program = path.join(root, "output.cjs");
  const replies = path.join(root, "replies");
  await writeFile(replies, "");
  await writeFile(
    program,
    `
    const fs = require('node:fs');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let count = 0;
    const payloads = {
      w: 'c;' + Buffer.from('fixture clipboard 🔒').toString('base64'),
      d: ';' + Buffer.from('default clipboard').toString('base64'),
      q: 'c;?', p: 'p;aGk=', m: 'c;invalid!', u: 'c;/w==',
      o: 'c;' + Buffer.alloc(65537, 120).toString('base64'),
      e: 'c;'
    };
    process.stdout.write('OSC52_READY\\r\\n');
    process.stdin.on('data', data => {
      const key = data.toString();
      if (key === 'x') process.exit(0);
      if (!(key in payloads)) { fs.appendFileSync(${JSON.stringify(replies)}, data); return; }
      process.stdout.write('\\x1b]52;' + payloads[key] + (count % 2 ? '\\x1b\\\\' : '\\x07') + '\\r\\nOSC52_BARRIER_' + (++count) + '\\r\\n');
    });
  `,
  );
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await app.evaluate(({ clipboard }) => clipboard.writeText("sentinel"));
  await page.keyboard.type(
    `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${program}"`,
  );
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-rows")).toContainText("OSC52_READY");
  let count = 0;
  const emit = async (key) => {
    await page.keyboard.type(key);
    await expect(page.locator(".xterm-rows")).toContainText(`OSC52_BARRIER_${++count}`);
    // Drain the main IPC queue after the renderer has parsed this output.
    await page.evaluate(() => window.desktop.setupState());
  };
  const clipboard = () => app.evaluate(({ clipboard }) => clipboard.readText());
  await emit("w");
  assert.equal(await clipboard(), "sentinel");
  await emit("q");
  const settings = await openSettingsScreen(page, "terminal");
  const toggle = settings.getByRole("checkbox", {
    name: "Allow terminal clipboard writes (OSC 52)",
  });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await window.desktop.setupState()).settings.terminalClipboardWrites,
      ),
    )
    .toBe(true);
  for (const theme of ["eclipse-light", "eclipse-dark"]) {
    await evaluateSettings(
      page,
      (interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }),
      theme,
    );
    await expect(settings.getByLabel("Terminal theme preview")).toHaveCSS(
      "background-color",
      theme === "eclipse-light" ? "rgb(243, 240, 250)" : "rgb(5, 4, 10)",
    );
    await settings.screenshot({ path: evidencePath(`screenshots-1073/terminal-${theme}.png`) });
  }
  await closeSettingsScreen(settings);
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  assert.equal(await clipboard(), "sentinel");
  await emit("w");
  await expect.poll(clipboard).toBe("fixture clipboard 🔒");
  for (const key of ["q", "p", "m", "u", "o"]) {
    await emit(key);
    assert.equal(await clipboard(), "fixture clipboard 🔒");
  }
  assert.equal(await readFile(replies, "utf8"), "");
  await emit("d");
  await expect.poll(clipboard).toBe("default clipboard");
  await emit("e");
  await expect.poll(clipboard).toBe("");
  await emit("w");
  await expect.poll(clipboard).toBe("fixture clipboard 🔒");
  await app.evaluate(({ clipboard }) => clipboard.writeText("after write"));
  await closeSettingsScreen(await openSettingsScreen(page));
  await page.locator(".board-row[data-kind='shell']").click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await emit("q");
  assert.equal(await clipboard(), "after write");
  assert.equal(await readFile(replies, "utf8"), "");
  await evaluateSettings(page, () => window.desktop.saveSetup({ terminalClipboardWrites: false }));
  await emit("w");
  assert.equal(await clipboard(), "after write");
  await page.keyboard.type("x");
});

test("local host enrollment uses native safeStorage or refuses persistence", {
  timeout: deadline(45_000),
}, async (context) => {
  const profile = await mkdtemp(path.join(tmpdir(), "p"));
  removeAfterApps(context, profile);
  const app = await launchApp(context, { fixture: "empty-board" });
  const result = await app.evaluate(
    async ({ safeStorage }, { modulePath, profile }) => {
      const load = process.getBuiltinModule("node:module").createRequire(modulePath);
      const { localEnrollment } = load(modulePath);
      const { safeStorageCipher } = load("../setup/environment.js");
      const fs = load("node:fs/promises");
      const root = await fs.realpath(profile);
      const cipher = safeStorageCipher(safeStorage);
      if (process.platform !== "win32") {
        const { LocalLedger } = load("../control/local-ledger.js");
        const epoch = load("node:crypto").randomUUID();
        if (cipher.supported() && cipher.available()) {
          await (await LocalLedger.open(root, epoch, [], "new-host", cipher)).close();
          await (await LocalLedger.open(root, epoch, [], "resume", cipher)).close();
        } else {
          await load("node:assert/strict").rejects(
            LocalLedger.open(root, epoch, [], "new-host", cipher),
            /unavailable/,
          );
        }
      }
      if (process.platform === "win32" || !cipher.supported() || !cipher.available()) {
        try {
          await localEnrollment(root, cipher);
          return false;
        } catch {
          return (await fs.readdir(root)).length === 0;
        }
      }
      const first = await localEnrollment(root, cipher);
      const second = await localEnrollment(root, cipher);
      const bytes = await fs.readFile(load("node:path").join(root, "local-host", "identity"));
      return (
        first.secret.equals(second.secret) &&
        first.profileId === second.profileId &&
        !bytes.includes(first.secret) &&
        !bytes.includes(first.secret.toString("hex"))
      );
    },
    { modulePath: path.resolve("build/main/terminals/local-enrollment.js"), profile },
  );
  assert.equal(result, true);
});

test("local host inventory negotiates ephemeral PSK from Electron main", {
  skip: process.platform === "win32",
  timeout: deadline(45_000),
}, async (context) => {
  const { randomBytes, randomUUID } = require("node:crypto");
  const { once } = require("node:events");
  const { chmod } = require("node:fs/promises");
  const { localInventoryServer } = require("../../build/terminal-host/local-inventory.js");
  const root = await mkdtemp(path.join(tmpdir(), "i"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "empty-board" });
  const socket = path.join(root, "h.sock");
  const epoch = randomUUID();
  const profile = randomBytes(16).toString("hex");
  const secret = randomBytes(32);
  let reads = 0;
  const server = localInventoryServer(
    {
      epoch,
      inventory() {
        reads++;
        return [];
      },
    },
    profile,
    secret,
  );
  server.listen(socket);
  try {
    await once(server, "listening");
    await chmod(socket, 0o600);
    const result = await app.evaluate(
      async (_, { modulePath, socket, epoch, profileId, key }) => {
        const load = process.getBuiltinModule("node:module").createRequire(modulePath);
        const { readLocalInventory } = load(modulePath);
        return readLocalInventory({ socket, profileId, secret: Buffer.from(key, "hex") }, epoch);
      },
      {
        modulePath: path.resolve("build/main/terminals/local-inventory-client.js"),
        socket,
        epoch,
        profileId: profile,
        key: secret.toString("hex"),
      },
    );
    assert.deepEqual(result, { epoch, sessions: [] });
    assert.equal(reads, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("local host invocation reads use the authenticated Electron lease and refuse actions", {
  skip: process.platform === "win32",
  timeout: deadline(45_000),
}, async (context) => {
  const { randomBytes, randomUUID } = require("node:crypto");
  const { once } = require("node:events");
  const { localInventoryServer } = require("../../build/terminal-host/local-inventory.js");
  const root = await mkdtemp(path.join(tmpdir(), "r"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "empty-board" });
  const socket = path.join(root, "h.sock");
  const launch = { epoch: randomUUID(), id: "one", generation: randomUUID() };
  const profileId = randomBytes(16).toString("hex");
  const secret = randomBytes(32);
  const replies = [];
  const peers = new Set();
  const server = localInventoryServer(
    {
      epoch: launch.epoch,
      supportsReads: true,
      connect({ policy }) {
        return {
          async inventory() {
            for (const method of ["manual", "launch"]) {
              replies.push(
                await policy({
                  launch,
                  adapter: "control",
                  input: { version: 1, instanceId: launch.epoch, method, params: {} },
                  signal: new AbortController().signal,
                }),
              );
            }
            return [launch];
          },
          disconnect() {},
        };
      },
    },
    profileId,
    secret,
    "a".repeat(64),
  );
  server.on("secureConnection", (peer) => peers.add(peer));
  server.listen(socket);
  try {
    await once(server, "listening");
    const rows = await app.evaluate(
      async (_, { modulePath, socket, launch, profileId, key, root }) => {
        const load = process.getBuiltinModule("node:module").createRequire(modulePath);
        const { manageLocalSessions } = load(modulePath);
        const { ControlService } = load("../control/service.js");
        const { Operations } = load("../control/operations.js");
        const service = new ControlService(
          new Operations(
            () => Promise.resolve(),
            () => undefined,
          ),
        );
        const grant = service.prepare(root, root, "orchestrator");
        grant.bind(launch.id);
        const reader = service.localReader([{ launch, token: grant.env.FOOM_CONTROL_TOKEN }]);
        const lease = await manageLocalSessions(
          { socket, profileId, secret: Buffer.from(key, "hex") },
          launch.epoch,
          new Set(),
          false,
          reader,
        );
        try {
          return await lease.list();
        } finally {
          lease.disconnect();
          grant.dispose();
        }
      },
      {
        modulePath: path.resolve("build/main/terminals/local-inventory-client.js"),
        socket,
        launch,
        profileId,
        key: secret.toString("hex"),
        root,
      },
    );
    assert.deepEqual(rows, [launch]);
    assert.equal(replies[0].status, 200);
    assert.ok(replies[0].body.result.sections.length > 0);
    assert.deepEqual(replies[1], { status: 403, body: { error: "forbidden" } });
  } finally {
    for (const peer of peers) peer.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("local host recovers a confirmed effect after Electron dies before the reply", {
  skip: process.platform === "win32",
  timeout: deadline(45_000),
}, async (context) => {
  const { killFixtureMain } = require("./harness.js");
  const { randomBytes, randomUUID } = require("node:crypto");
  const { once } = require("node:events");
  const { localInventoryServer } = require("../../build/terminal-host/local-inventory.js");
  const root = await mkdtemp(path.join(tmpdir(), "l"));
  removeAfterApps(context, root);
  const socket = path.join(root, "s");
  const launch = { epoch: randomUUID(), generation: randomUUID(), id: "parent" };
  const profileId = randomBytes(16).toString("hex");
  const secret = randomBytes(32);
  const vault = randomBytes(32).toString("hex");
  const peers = new Set();
  let invoke;
  const server = localInventoryServer(
    {
      epoch: launch.epoch,
      supportsReads: true,
      connect({ policy }) {
        invoke = policy;
        return { disconnect() {}, inventory: () => [launch] };
      },
    },
    profileId,
    secret,
    "c".repeat(64),
  );
  server.on("secureConnection", (peer) => peers.add(peer));
  server.listen(socket);
  try {
    await once(server, "listening");
    let prior;
    for (const mode of ["new-host", "resume"]) {
      const app = await launchApp(context, { fixture: "empty-board" });
      await app.evaluate(
        async (_, { modulePath, root, mode, launch, socket, profileId, key, vault }) => {
          const load = process.getBuiltinModule("node:module").createRequire(modulePath);
          const { ControlService } = load("../control/service.js");
          const { ControlStore } = load("../control/store.js");
          const { Operations } = load("../control/operations.js");
          const { Orchestration } = load("../control/orchestration.js");
          const { LocalLedger } = load("../control/local-ledger.js");
          const directory = await load("../../node-common/private-files.js").privateDirectory(root);
          const store = new ControlStore(directory);
          await store.recover();
          // Isolated profiles on either side of the crash share a fixture vault.
          const crypto = load("node:crypto");
          const fixtureKey = Buffer.from(vault, "hex");
          const ledger = await LocalLedger.open(directory, launch.epoch, [launch], mode, {
            supported: () => true,
            available: () => true,
            encrypt(value) {
              const iv = crypto.randomBytes(12);
              const cipher = crypto.createCipheriv("aes-256-gcm", fixtureKey, iv);
              return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
            },
            decrypt(blob) {
              const cipher = crypto.createDecipheriv(
                "aes-256-gcm",
                fixtureKey,
                blob.subarray(0, 12),
              );
              cipher.setAuthTag(blob.subarray(-16));
              return Buffer.concat([
                cipher.update(blob.subarray(12, -16)),
                cipher.final(),
              ]).toString();
            },
          });
          let effects = 0;
          const orchestration = new Orchestration({
            changed() {},
            terminals: () => [],
            async createWorktree(repository, branch) {
              effects++;
              return { path: repository + "/fixture", branch, identity: "fixture" };
            },
          });
          const service = new ControlService(
            new Operations(
              (record) => store.persist(record),
              (actor) => service.assertActive(actor),
            ),
            undefined,
            orchestration,
          );
          const slot = orchestration.reserve(root, undefined, true);
          const grant = service.prepare(root, root, "orchestrator");
          grant.bind(launch.id);
          slot.bind(launch.id);
          const policy = service.localEffects(ledger, [
            { launch, token: grant.env.FOOM_CONTROL_TOKEN },
          ]);
          const committed = Promise.withResolvers();
          const lease = await load(modulePath).manageLocalSessions(
            { socket, profileId, secret: Buffer.from(key, "hex") },
            launch.epoch,
            new Set(),
            false,
            {
              ...policy,
              async invoke(request, signal) {
                const response = await policy.invoke(request, signal);
                committed.resolve({ effects, response });
                if (mode === "new-host") await new Promise(() => {});
                return response;
              },
            },
          );
          globalThis.localCommitted = committed.promise;
          globalThis.localCleanup = async () => {
            lease.disconnect();
            grant.dispose();
            await ledger.close();
          };
        },
        {
          modulePath: path.resolve("build/main/terminals/local-inventory-client.js"),
          root,
          mode,
          launch,
          socket,
          profileId,
          key: secret.toString("hex"),
          vault,
        },
      );
      const response = invoke({
        launch,
        adapter: "control",
        input: {
          version: 1,
          instanceId: launch.epoch,
          method: "create_worktree",
          params: { branch: "fixture", idempotencyKey: "same" },
        },
        signal: new AbortController().signal,
      }).catch(() => null);
      const committed = await app.evaluate(() => globalThis.localCommitted);
      assert.equal(committed.response.status, 200);
      assert.equal(committed.response.body.result.status, "succeeded");
      if (mode === "new-host") {
        assert.equal(committed.effects, 1);
        prior = committed.response;
        await killFixtureMain(app);
        assert.equal(await response, null);
      } else {
        assert.equal(committed.effects, 0);
        assert.deepEqual(await response, prior);
        await app.evaluate(() => globalThis.localCleanup());
      }
    }
  } finally {
    for (const peer of peers) peer.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("local host accepts deny-only macOS ACLs and rejects grants before enrollment", {
  skip: process.platform !== "darwin",
  timeout: deadline(45_000),
}, async (context) => {
  const { execFileSync } = require("node:child_process");
  const { mkdir, readdir, realpath } = require("node:fs/promises");
  // The runner's TMPDIR under /var/folders can exceed the socket budget.
  const root = await mkdtemp("/private/tmp/foom-acl-");
  removeAfterApps(context, root);
  await mkdir(path.join(root, "p"), { mode: 0o700 });
  const profile = await realpath(path.join(root, "p"));
  const socketBytes = Buffer.byteLength(path.join(profile, "local-host", "h.sock"));
  assert.ok(socketBytes <= 100, `ACL fixture socket needs ${socketBytes} bytes`);

  const app = await launchApp(context, { fixture: "empty-board" });
  // Keep the fake vault in main across enrollment and reopen.
  const handle = await app.evaluateHandle(
    (_, { modulePath, profile }) => {
      const load = process.getBuiltinModule("node:module").createRequire(modulePath);
      const { localEnrollment } = load(modulePath);
      let value;
      const cipher = {
        supported: () => true,
        available: () => true,
        encrypt(text) {
          value = text;
          return Buffer.from("fixture");
        },
        decrypt: () => value,
      };
      return async () => {
        try {
          await localEnrollment(profile, cipher);
          return true;
        } catch (error) {
          return error.message;
        }
      };
    },
    { modulePath: path.resolve("build/main/terminals/local-enrollment.js"), profile },
  );
  const enroll = () => handle.evaluate((run) => run());
  for (const target of [profile, root]) {
    execFileSync("/bin/chmod", ["+a", "everyone allow list", target]);
    try {
      assert.equal(await enroll(), "Local host enrollment unavailable");
      assert.deepEqual(await readdir(profile), []);
    } finally {
      execFileSync("/bin/chmod", ["-N", target]);
    }
  }
  execFileSync("/bin/chmod", ["+a", "everyone deny delete", root]);
  try {
    assert.equal(await enroll(), true);
  } finally {
    execFileSync("/bin/chmod", ["-N", root]);
  }
  assert.equal(await enroll(), true);
  await handle.dispose();
});

test("local host detached SEA holds ownership and recovers only after crash", {
  skip: process.platform === "win32",
  timeout: deadline(45_000),
}, async (context) => {
  const { randomBytes } = require("node:crypto");
  const { lstat, realpath } = require("node:fs/promises");
  const { localEnrollment } = require("../../build/main/terminals/local-enrollment.js");
  const { localHost } = require("../../build/main/terminals/local-host.js");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "d")));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "empty-board" });
  let plaintext;
  const enrollment = await localEnrollment(root, {
    supported: () => true,
    available: () => true,
    encrypt: (value) => {
      plaintext = value;
      return randomBytes(32);
    },
    decrypt: () => plaintext,
  });
  const artifact = {
    ...JSON.parse(await readFile("build/remote-host/manifest.json", "utf8")),
    path: path.resolve("build/remote-host/foom-host"),
  };
  const start = () => localHost(enrollment, artifact);
  const socket = enrollment.socket;
  // Darwin spawns a helper before exec. Only a complete expansion of $$
  // proves the shell is running, even if the PTY echoes or splits the input.
  async function shellPid(client, launch) {
    const token = await client.attach(launch);
    await client.input(launch, "echo FIXTURE_READY_$$_END\n");
    let output = "";
    let pid;
    await expect
      .poll(async () => {
        const data = await client.read(launch, token);
        if (data) await client.acknowledge(launch, token, data.length);
        output += data;
        pid = /FIXTURE_READY_(\d+)_END/u.exec(output)?.[1];
        return pid;
      })
      .toBeDefined();
    await client.detach(launch, token);
    return Number(pid);
  }
  function exited(pid) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return true;
    }
  }
  const { lstatSync } = require("node:fs");
  const removed = (file) => !lstatSync(file, { throwIfNoEntry: false });
  let host;
  let stopped;
  let liveShell;
  let failure;
  async function terminate() {
    if (host.pid === stopped) process.kill(host.pid, "SIGCONT");
    process.kill(host.pid, "SIGTERM");
    // Keep a live PTY for native drain. The runner launched the SEA, so
    // Electron's descendant audit cannot prove that either process exited.
    await expect
      .poll(() => ({
        hostExited: exited(host.pid),
        shellExited: liveShell === undefined || exited(liveShell),
        socketRemoved: removed(socket),
        discoveryRemoved: removed(path.join(root, "local-host", "discovery")),
      }))
      .toEqual({
        hostExited: true,
        shellExited: true,
        socketRemoved: true,
        discoveryRemoved: true,
      });
  }
  try {
    const launches = await Promise.allSettled([start(), start()]);
    host = launches.find((item) => item.status === "fulfilled")?.value;
    if (!host) throw launches[0].reason;
    for (const result of launches)
      if (result.status === "fulfilled") assert.equal(result.value.epoch, host.epoch);
    assert.deepEqual(host.sessions, []);
    const before = await lstat(socket);
    assert.equal(before.mode & 0o777, 0o600);
    const reattached = await app.evaluate(
      async (_, { modulePath, socket, profileId, key }) => {
        const load = process.getBuiltinModule("node:module").createRequire(modulePath);
        return load(modulePath).localHost(
          { socket, profileId, secret: Buffer.from(key, "hex") },
          {},
        );
      },
      {
        modulePath: path.resolve("build/main/terminals/local-host.js"),
        socket,
        profileId: enrollment.profileId,
        key: enrollment.secret.toString("hex"),
      },
    );
    assert.deepEqual(reattached, host);
    const identity = await require("node:fs/promises").open(
      path.join(root, "local-host", "identity"),
      "r",
    );
    try {
      const contender = require("node:child_process").spawnSync(
        path.resolve("build/console/foom-slot"),
        ["--lock-local"],
        {
          stdio: ["ignore", "ignore", "ignore", identity.fd],
          env: {},
        },
      );
      assert.equal(contender.status, 1);
    } finally {
      await identity.close();
    }
    process.kill(host.pid, "SIGSTOP");
    stopped = host.pid;
    await expect
      .poll(() =>
        require("node:child_process")
          .execFileSync("/bin/ps", ["-p", String(stopped), "-o", "stat="], {
            encoding: "utf8",
            env: { LC_ALL: "C" },
          })
          .trim(),
      )
      .toMatch(/^T/u);
    await assert.rejects(start(), /Local host unavailable/);
    assert.equal((await lstat(socket)).ino, before.ino);
    const old = host;
    process.kill(old.pid, "SIGKILL");
    host = undefined;
    await expect.poll(() => exited(old.pid)).toBe(true);
    stopped = undefined;
    assert.equal((await lstat(socket)).ino, before.ino);
    const { probeLocalHost } = require("../../build/main/terminals/local-host.js");
    assert.equal(await probeLocalHost(socket), undefined);
    await assert.rejects(lstat(socket), { code: "ENOENT" });
    await assert.rejects(lstat(path.join(root, "local-host", "discovery")), { code: "ENOENT" });
    host = await start();
    assert.notEqual(host.epoch, old.epoch);
    const launch = await app.evaluate(
      async (_, { modulePath, socket, profileId, key, epoch }) => {
        const load = process.getBuiltinModule("node:module").createRequire(modulePath);
        const client = await load(modulePath).manageLocalSessions(
          { socket, profileId, secret: Buffer.from(key, "hex") },
          epoch,
          new Set(),
        );
        try {
          const session = await client.create("fixture", 80, 24);
          await client.resize(session, 100, 40);
          return session;
        } finally {
          client.disconnect();
        }
      },
      {
        modulePath: path.resolve("build/main/terminals/local-inventory-client.js"),
        socket,
        profileId: enrollment.profileId,
        key: enrollment.secret.toString("hex"),
        epoch: host.epoch,
      },
    );
    assert.deepEqual((await start()).sessions, [launch]);
    const { manageLocalSessions } = require("../../build/main/terminals/local-inventory-client.js");
    const client = await manageLocalSessions(enrollment, host.epoch, new Set());
    try {
      assert.deepEqual(await client.list(), [launch]);
      const firstShell = await shellPid(client, launch);
      assert.equal(await client.stop(launch), true);
      assert.ok(exited(firstShell), "Stop must reap the first shell");
      assert.equal(await client.stop(launch), false);
      await client.close(launch);
      assert.deepEqual(await client.list(), []);
      const replacement = await client.create(launch.id, 80, 24);
      assert.notEqual(replacement.generation, launch.generation);
      await assert.rejects(client.stop(launch), /unavailable/);
      assert.deepEqual(await client.list(), [replacement]);
      liveShell = await shellPid(client, replacement);
      assert.ok(!exited(liveShell), "replacement must be live at host shutdown");
    } finally {
      client.disconnect();
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (host)
      await terminate().catch((error) => {
        if (failure)
          throw new AggregateError([failure, error], "Local host exercise and teardown failed", {
            cause: error,
          });
        throw error;
      });
  }
});

async function localFixture(context) {
  const { realpath } = require("node:fs/promises");
  const { localEnrollment } = require("../../build/main/terminals/local-enrollment.js");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "v")));
  removeAfterApps(context, root);
  let plaintext;
  const enrollment = await localEnrollment(root, {
    supported: () => true,
    available: () => true,
    encrypt: (value) => {
      plaintext = value;
      return require("node:crypto").randomBytes(32);
    },
    decrypt: () => plaintext,
  });
  const artifact = {
    ...JSON.parse(await readFile("build/remote-host/manifest.json", "utf8")),
    path: path.resolve("build/remote-host/foom-host"),
  };
  return { root, enrollment, artifact };
}

test("local host parser distinguishes numbered directory opens in a macOS lsof capture", {
  skip: process.platform !== "darwin",
}, async () => {
  const root = await require("node:fs/promises").open("/", "r");
  try {
    const records = parseDescriptors(captureDescriptors(process.pid));
    const directory = records.find(({ fd }) => fd === root.fd);
    assert.equal(directory?.type, "DIR");
    assert.equal(directory.name, "/");
    assert.equal(directory.shared, false);
    assert.deepEqual(descriptorKeys([directory]), []);

    // Keep the same open file description alive in both processes during lsof.
    const { once } = require("node:events");
    const child = require("node:child_process").spawn(
      process.execPath,
      ["-e", "process.stdin.resume()"],
      {
        env: { PATH: "" },
        stdio: ["pipe", "ignore", "ignore", root.fd],
      },
    );
    await once(child, "spawn");
    const closed = once(child, "close");
    try {
      const inherited = parseDescriptors(captureDescriptors(child.pid)).find(({ fd }) => fd === 3);
      assert.equal(inherited?.type, "DIR");
      assert.equal(inherited.name, "/");
      assert.equal(inherited.shared, true);
      assert.deepEqual(descriptorKeys([inherited]), ["/"]);
    } finally {
      child.stdin.end();
      await closed;
    }
  } finally {
    await root.close();
  }
});

function assertLocalDescriptors(context, main, host, identity) {
  function descriptors(pid) {
    if (process.platform === "linux") {
      const { readdirSync, readlinkSync } = require("node:fs");
      const directory = "/proc/" + pid + "/fd";
      return readdirSync(directory).flatMap((fd) => {
        try {
          return [readlinkSync(path.join(directory, fd))];
        } catch (error) {
          if (error.code === "ENOENT") return [];
          throw error;
        }
      });
    }
    const records = parseDescriptors(captureDescriptors(pid));
    // Include just the disputed records in CI diagnostics, never the full file list.
    for (const { fd, type, name, shared } of records) {
      if (name === "/")
        context.diagnostic(
          "Local fixture root descriptor " + JSON.stringify({ pid, fd, type, shared }),
        );
    }
    return descriptorKeys(records);
  }
  const inherited = new Set(descriptors(main));
  const files = descriptors(host);
  assert.ok(files.includes(identity));
  // The disposable wrapper retains the shared identity lock until cleanup.
  inherited.delete(identity);
  assert.ok(inherited.size > 3);
  for (const file of files) {
    if (file === "/dev/null" || file.startsWith("anon_inode:") || file === "") continue;
    assert.ok(!inherited.has(file), "shared Electron descriptor: " + file);
  }
}

test("local host replays the same shell after normal Electron exit and main SIGKILL", {
  skip: process.platform === "win32",
  timeout: deadline(45_000),
}, async (context) => {
  const { killFixtureMain } = require("./harness.js");
  const { lstat } = require("node:fs/promises");
  const { root, enrollment, artifact } = await localFixture(context);
  const args = {
    modulePath: path.resolve("build/main/terminals/local-host.js"),
    socket: enrollment.socket,
    profileId: enrollment.profileId,
    key: enrollment.secret.toString("hex"),
  };
  let host;
  let previous;
  let pid;
  try {
    for (const step of [1, 2, 3]) {
      const app = await launchApp(context, { fixture: "empty-board" });
      const found = await app.evaluate(
        async (_, { modulePath, socket, profileId, key, artifact }) => {
          const load = process.getBuiltinModule("node:module").createRequire(modulePath);
          const enrollment = { socket, profileId, secret: Buffer.from(key, "hex") };
          const host = await load(modulePath).localHost(enrollment, artifact);
          globalThis.fixtureClient = await load("./local-inventory-client.js").manageLocalSessions(
            enrollment,
            host.epoch,
            new Set(),
          );
          return host;
        },
        { ...args, artifact: step === 1 ? artifact : {} },
      );
      if (step === 1) {
        host = found;
        assertLocalDescriptors(
          context,
          app.process().pid,
          host.pid,
          path.join(root, "local-host", "identity"),
        );
      }
      assert.equal(found.epoch, host.epoch);
      assert.equal(found.pid, host.pid);
      assert.deepEqual(found.sessions, previous ? [previous.launch] : []);
      const current = await app.evaluate(async (_, step) => {
        const client = globalThis.fixtureClient;
        const launch = step === 1 ? await client.create("view", 80, 24) : (await client.list())[0];
        const token = await client.attach(launch);
        const replay = await client.read(launch, token);
        await client.acknowledge(launch, token, replay.length);
        const init = step === 1 ? "state=retained; " : "";
        await client.input(launch, init + 'echo "step' + step + ':$$:$state"\n');
        return { launch, token, replay };
      }, step);
      assert.ok(current.replay.startsWith("\x1bc"));
      if (previous) {
        assert.notEqual(current.token, previous.token);
        assert.ok(current.replay.includes(`step${step - 1}:${pid}:retained`));
      }
      let output = "";
      await expect
        .poll(async () => {
          output += await app.evaluate(async (_, { launch, token }) => {
            const client = globalThis.fixtureClient;
            const data = await client.read(launch, token);
            if (data) await client.acknowledge(launch, token, data.length);
            return data;
          }, current);
          return output;
        })
        .toMatch(/step\d+:\d+:retained/u);
      pid ??= /step1:(\d+):retained/u.exec(output)[1];
      assert.ok(output.includes(`step${step}:${pid}:retained`));
      if (step === 3) assert.ok(current.replay.includes(`hidden:${pid}:retained`));
      previous = current;
      if (step === 1) await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
      if (step === 2) {
        await app.evaluate(async (_, { launch, token }) => {
          const client = globalThis.fixtureClient;
          await client.detach(launch, token);
          await client.input(launch, 'echo "hidden:$$:$state"\n');
        }, current);
        await killFixtureMain(app);
      }
    }
  } finally {
    if (host) {
      process.kill(host.pid, "SIGTERM");
      await expect
        .poll(() =>
          lstat(enrollment.socket).then(
            () => false,
            (error) => error.code === "ENOENT",
          ),
        )
        .toBe(true);
    }
  }
});

test("local host disposable wrapper drains a blocked PTY and removes resources on app exit", {
  skip: process.platform === "win32",
  timeout: deadline(45_000),
}, async (context) => {
  const { root, enrollment, artifact } = await localFixture(context);
  const { withDisposableLocalHost } = require("../../build/main/terminals/local-host.js");
  const { manageLocalSessions } = require("../../build/main/terminals/local-inventory-client.js");
  const app = await launchApp(context, { fixture: "empty-board" });
  let pid, shell;
  await withDisposableLocalHost(enrollment, artifact, async (host) => {
    pid = host.pid;
    assertLocalDescriptors(context, process.pid, pid, path.join(root, "local-host", "identity"));
    const client = await manageLocalSessions(enrollment, host.epoch, new Set());
    try {
      const launch = await client.create("blocked", 80, 24);
      const token = await client.attach(launch);
      await client.input(
        launch,
        "/bin/stty raw -echo && echo BLOCKED_$$_END && exec /bin/sleep 40\n",
      );
      let output = "";
      await expect
        .poll(async () => {
          const chunk = await client.read(launch, token);
          if (chunk) await client.acknowledge(launch, token, chunk.length);
          output += chunk;
          shell = /BLOCKED_(\d+)_END/u.exec(output)?.[1];
          return shell;
        })
        .toBeDefined();
      // 256 bytes every >=20ms stays below the rate limit. Only the
      // undrained launch can refuse these writes across successive windows.
      let accepted = 0;
      while (accepted < 256) {
        try {
          await client.input(launch, "x".repeat(256));
        } catch (error) {
          assert.match(error.message, /unavailable/u);
          break;
        }
        accepted++;
      }
      assert.ok(accepted >= 64 && accepted < 256);
      await assert.rejects(client.input(launch, "x".repeat(256)), /unavailable/u);
      assert.deepEqual(await client.list(), [launch]);
      await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
    } finally {
      client.disconnect();
    }
  });
  for (const id of [pid, Number(shell)])
    assert.throws(() => process.kill(id, 0), { code: "ESRCH" });
  assert.deepEqual(await require("node:fs/promises").readdir(path.join(root, "local-host")), [
    "identity",
  ]);
});

test("local host General shows unavailable for unsupported profiles", async (context) => {
  const app = await launchApp(context, {
    fixture: "empty-board",
    args: process.platform === "win32" ? [] : ["--foom-disposable"],
  });
  const settings = await openSettingsScreen(await boardPage(app), "general");
  await expect(
    settings.getByRole("checkbox", { name: /persistent local host.*Unavailable/ }),
  ).toBeDisabled();
});

async function desktopHostFixture(context) {
  const { realpath, lstat, mkdir } = require("node:fs/promises");
  const root = await realpath(
    await mkdtemp(path.join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "d")),
  );
  removeAfterApps(context, root);
  const profile = path.join(root, "Foom Dev");
  await mkdir(profile, { mode: 0o700 });
  await mkdir(path.join(root, "other"), { mode: 0o700 });
  const socket = path.join(profile, "local-host", "h.sock");
  fixtureCleanup(context).apps.push(async () => {
    if (!(await lstat(socket).catch(() => false))) return;
    const { localEnrollment } = require("../../build/main/terminals/local-enrollment.js");
    const { manageLocalSessions } = require("../../build/main/terminals/local-inventory-client.js");
    const enrollment = await localEnrollment(profile, {
      supported: () => true,
      available: () => true,
      decrypt: (bytes) => Buffer.from(bytes).reverse().toString(),
    });
    const { epoch } = JSON.parse(
      await readFile(path.join(profile, "local-host", "discovery"), "utf8"),
    );
    const lease = await manageLocalSessions(enrollment, epoch, new Set(), true);
    try {
      await lease.drain();
    } finally {
      lease.disconnect();
    }
  });
  const capture =
    process.env.FOOM_SCREENSHOTS === "1" || process.env.FOOM_CONFIRMATION_SCREENSHOTS === "1";
  const options = {
    shellCipher: true,
    devProfile: true,
    home: path.join(root, "home"),
    args: [`--user-data-dir=${profile}`, ...(capture ? ["--force-device-scale-factor=2"] : [])],
  };
  return { root, profile, socket, options, capture };
}

test("local host failed drain requires trusted Quit anyway and preserves the shell", {
  skip: process.platform === "win32",
}, async (context) => {
  const {
    killFixtureMain,
    captureConfirmationDesktop,
    assertConfirmationFocus,
  } = require("./harness.js");
  const { options, capture } = await desktopHostFixture(context);
  const first = await launchApp(context, { ...options, fixture: "empty-board" });
  const page = await boardPage(first);
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({ persistentShells: true, restoreSessions: false }),
  );
  const { terminalId } = await page.evaluate(() =>
    window.desktop.sidebarCommand({ kind: "home-shell" }),
  );
  const tail = (board) =>
    board.evaluate(async (id) => (await window.desktop.tail(id, 10)).join("\n"), terminalId);
  await expect.poll(() => tail(page)).toContain("f>");
  await page.evaluate(
    (id) => window.desktop.input(id, 'state=alive; echo "before:$$:$state"\r'),
    terminalId,
  );
  await expect.poll(() => tail(page)).toMatch(/before:\d+:alive/);
  const pid = /before:(\d+):alive/.exec(await tail(page))[1];
  await killFixtureMain(first);

  // The original process still runs, but this main cannot unlock its profile.
  const locked = await launchApp(context, {
    ...options,
    fixture: "restored",
    shellCipher: "locked",
  });
  const board = await boardPage(locked);
  if (capture)
    await (await locked.browserWindow(board)).evaluate((window) =>
      window.setBounds({ x: 0, y: 0, width: 1600, height: 1000 }),
    );
  for (const theme of ["light", "dark"]) {
    await evaluateSettings(
      board,
      (theme) => window.desktop.saveSetup({ interfaceTheme: "eclipse-" + theme }),
      theme,
    );
    await locked.evaluate(({ app }) => app.quit());
    const dialog = await confirmationPage(locked, "Couldn’t stop hosted shells");
    await expect(
      dialog.getByText("If you quit now, hosted shells will keep running."),
    ).toBeVisible();
    await assertConfirmationFocus(locked, dialog, dialog.getByRole("button", { name: "Cancel" }));
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    captureConfirmationDesktop("861-quit-" + theme);
    if (theme === "light") {
      await dialog.keyboard.press("Enter");
      await expect(board.locator(".board-confirmation-scrim")).toBeHidden();
    } else {
      await quitAndWait(locked, () => dialog.getByRole("button", { name: "Quit anyway" }).click());
    }
  }

  const next = await launchApp(context, { ...options, fixture: "restored" });
  const restored = await boardPage(next);
  await restored.evaluate((id) => window.desktop.input(id, 'echo "after:$$:$state"\r'), terminalId);
  await expect.poll(() => tail(restored)).toContain("after:" + pid + ":alive");
  await quitAndWait(next, async () => {
    await next.evaluate(({ app }) => app.quit());
    const prompt = await confirmationPage(next, "Quit with 1 terminal running?");
    await prompt.getByRole("button", { name: "Stop all and quit" }).click();
  });
});

test("local host delivers both paste writes while a slow reader pauses across input windows", {
  skip: process.platform === "win32",
}, async (context) => {
  const { options } = await desktopHostFixture(context);
  const app = await launchApp(context, { ...options, fixture: "empty-board" });
  const page = await boardPage(app);
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({ persistentShells: true, restoreSessions: false }),
  );
  const { terminalId } = await page.evaluate(() =>
    window.desktop.sidebarCommand({ kind: "home-shell" }),
  );
  const tail = () =>
    page.evaluate(async (id) => (await window.desktop.tail(id, 10)).join("\n"), terminalId);
  await expect.poll(tail).toContain("f>");
  const paste = require("node:crypto").randomBytes(10_000).toString("hex");
  const probe = path.join(__dirname, "host-probe.js");
  await page.evaluate(({ id, command }) => window.desktop.input(id, command), {
    id: terminalId,
    command: `"${process.execPath}" "${probe}" slow-paste ${paste.length} "$HOME/paste" && echo "paste:$$:complete"\r`,
  });
  await expect.poll(tail).toContain("SLOW_READER_READY");
  await page.evaluate(
    ({ id, paste }) => {
      window.desktop.input(id, paste.slice(0, 18_000));
      window.desktop.input(id, paste.slice(18_000));
    },
    { id: terminalId, paste },
  );
  await expect.poll(tail).toMatch(/paste:\d+:complete/);
  assert.equal(await readFile(path.join(options.home, "paste"), "utf8"), paste);
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    await (await confirmationPage(app)).getByRole("button", { name: "Stop all and quit" }).click();
  });
});

test("local host desktop opt-in retains plain shells across main loss and toggles only new launches", {
  skip: process.platform === "win32",
  timeout: deadline(60_000),
}, async (context) => {
  const { killFixtureMain } = require("./harness.js");
  const { lstat } = require("node:fs/promises");
  const { root, profile, socket, options, capture } = await desktopHostFixture(context);
  const launch = async (page) => {
    const { terminalId } = await page.evaluate(() =>
      window.desktop.sidebarCommand({ kind: "home-shell" }),
    );
    assert.ok(terminalId);
    return terminalId;
  };
  const toggle = async (app, page, on) => {
    const settings = await openSettingsScreen(page, "general");
    const control = settings.getByRole("checkbox", { name: /persistent local host/ });
    await expect(control).toBeEnabled();
    await expect(control).toBeChecked({ checked: !on });
    await control.click();
    await expect
      .poll(() =>
        page.evaluate(async () => (await window.desktop.setupState()).settings.persistentShells),
      )
      .toBe(on);
    if (capture) {
      await (await app.browserWindow(settings)).evaluate((window) =>
        window.setContentSize(1600, 1000),
      );
      await settings.evaluate(() => document.fonts.ready);
      await settings.screenshot({
        path: evidencePath("861-" + (on ? "enabled" : "disabled") + ".png"),
      });
    }
    await closeSettingsScreen(settings);
  };
  const tail = (page, id) =>
    page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id);
  const first = await launchApp(context, { ...options, fixture: "empty-board" });
  const page = await boardPage(first);
  assert.equal(await first.evaluate(({ app }) => app.getPath("userData")), profile);
  const original = await launch(page);
  await assert.rejects(lstat(socket), { code: "ENOENT" });
  await toggle(first, page, true);
  const hosted = await launch(page);
  await expect.poll(() => tail(page, hosted)).toContain("f>");
  await page.evaluate(
    (id) => window.desktop.input(id, 'state=retained; echo "before:$$:$state"\r'),
    hosted,
  );
  await expect.poll(() => tail(page, hosted)).toMatch(/before:\d+:retained/);
  const pid = /before:(\d+):retained/.exec(await tail(page, hosted))[1];
  await expect.poll(() => tail(page, original)).toContain("f>");
  await evaluateSettings(page, () => window.desktop.saveSetup({ restoreSessions: false }));
  // A clean main exit outside the confirmed Quit barrier must release only its lease.
  const exited = require("node:events").once(first.process(), "exit");
  await first.evaluate(({ app }) => {
    setImmediate(() => app.exit(0));
  });
  assert.deepEqual(await exited, [0, null]);
  const second = await launchApp(context, { ...options, fixture: "restored" });
  const secondBoard = await boardPage(second);
  await expect.poll(() => tail(secondBoard, hosted)).toContain("before:" + pid + ":retained");
  await killFixtureMain(second);
  const third = await launchApp(context, { ...options, fixture: "restored" });
  const thirdBoard = await boardPage(third);
  await expect.poll(() => tail(thirdBoard, hosted)).toContain("before:" + pid + ":retained");
  await toggle(third, thirdBoard, false);
  const last = await launch(thirdBoard);
  await expect.poll(() => tail(thirdBoard, last)).toContain("f>");
  await killFixtureMain(third);
  const other = await launchApp(context, {
    fixture: "empty-board",
    shellCipher: true,
    args: [`--user-data-dir=${path.join(root, "other")}`],
  });
  const board = await boardPage(other);
  assert.equal(
    await board.evaluate(
      async () => (await window.desktop.setupState()).settings.localHostAvailable,
    ),
    true,
  );
  assert.deepEqual(
    await board.evaluate(async () => (await window.desktop.workspace()).terminals),
    [],
  );
  await quitAndWait(other, () => other.evaluate(({ app }) => app.quit()));
  const next = await launchApp(context, { ...options, fixture: "restored" });
  const restored = await boardPage(next);
  await expect
    .poll(() =>
      restored.evaluate(async () =>
        (await window.desktop.workspace()).terminals
          .filter((row) => !row.exited)
          .map((row) => row.id),
      ),
    )
    .toEqual([hosted]);
  await restored.locator(`[data-drag-session="${hosted}"]`).first().click();
  await expect(restored.locator(".tile-terminal .xterm-rows")).toContainText(
    "before:" + pid + ":retained",
  );
  await restored.evaluate((id) => window.desktop.input(id, 'echo "after:$$:$state"\r'), hosted);
  await expect.poll(() => tail(restored, hosted)).toContain("after:" + pid + ":retained");
  // Signal from the active raw reader and drain in chunks. A shell marker
  // before spawning dd and one-byte file writes can leave the native queue
  // full when the host's independent input window replenishes.
  const paste = require("node:crypto").randomBytes(10_000).toString("hex");
  const probe = path.join(__dirname, "host-probe.js");
  await restored.evaluate(({ id, command }) => window.desktop.input(id, command), {
    id: hosted,
    command: `"${process.execPath}" "${probe}" paste ${paste.length} "$HOME/paste" && echo "paste:$$:complete"\r`,
  });
  await expect.poll(() => tail(restored, hosted)).toContain("PASTE_READER_READY");
  await restored.evaluate(
    ({ id, paste }) => {
      window.desktop.input(id, paste.slice(0, 18_000));
      window.desktop.input(id, paste.slice(18_000));
    },
    { id: hosted, paste },
  );
  await expect.poll(() => tail(restored, hosted)).toContain("paste:" + pid + ":complete");
  assert.equal(await readFile(path.join(options.home, "paste"), "utf8"), paste);
  await quitAndWait(next, async () => {
    await next.evaluate(({ app }) => app.quit());
    await (await confirmationPage(next)).getByRole("button", { name: "Stop all and quit" }).click();
  });
  await expect
    .poll(() =>
      lstat(socket).then(
        () => true,
        () => false,
      ),
    )
    .toBe(false);
});
