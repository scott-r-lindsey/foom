const assert = require("node:assert/strict");
const { boardCommand, boardPage, confirmationPage, launchApp } = require("./harness.js");
const { expect } = require("./test-policy.js");
const { test } = require("./test-shard.js");

const settingsUrl = "app://bundle/settings.html";

async function settingsPage(app) {
  let page;
  await expect
    .poll(() => {
      page = app.windows().find((candidate) => candidate.url() === settingsUrl);
      return Boolean(page);
    })
    .toBe(true);
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  return page;
}

async function openSettings(app, board, section) {
  const opening = settingsPage(app);
  await board.evaluate((target) => window.desktop.settingsWindow.open(target), section);
  return opening;
}

async function escapeSettings(settings) {
  try {
    await settings.keyboard.press("Escape");
  } catch (error) {
    if (!settings.isClosed()) throw error;
  }
  await expect.poll(() => settings.isClosed()).toBe(true);
}

async function settingsFocused(app) {
  return app.evaluate(
    ({ BrowserWindow }, url) => BrowserWindow.getFocusedWindow()?.webContents.getURL() === url,
    settingsUrl,
  );
}

test("Settings is a single independent window with section links, live changes and focus return", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const open = board.getByRole("button", { name: "Zoom in" });
  await open.focus();
  const opening = settingsPage(app);
  await boardCommand(app, ",", process.platform !== "darwin");
  const settings = await opening;
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeFocused();
  await expect(board.locator(".xterm").first()).toBeVisible();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      ?.focus();
  });
  await board.evaluate(() => window.desktop.settingsWindow.open("appearance"));
  await expect.poll(() => settingsFocused(app)).toBe(true);
  await expect(settings.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
  assert.equal(app.windows().filter((page) => page.url() === settingsUrl).length, 1);
  const theme = settings.getByRole("button", { name: /^Theme / });
  await theme.click();
  await settings.getByRole("menuitemradio", { name: "Eclipse Dark", exact: true }).click();
  await expect
    .poll(() =>
      board.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
      ),
    )
    .toBe("#05040a");
  await settings.getByRole("button", { name: "Larger", exact: true }).click();
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .filter((window) => window.webContents.getURL().startsWith("app://bundle/"))
          .map((window) => window.webContents.getZoomFactor()),
      ),
    )
    .toEqual([1.1, 1.1]);
  await settings.getByRole("button", { name: "Agents", exact: true }).click();
  const agent = settings.getByRole("checkbox", { name: "Enable Claude Code", exact: true });
  const enabled = !(await agent.isChecked());
  await agent.setChecked(enabled);
  await expect
    .poll(() =>
      board.evaluate(async () => (await window.desktop.setupState()).settings.agents.claude),
    )
    .toBe(enabled);
  await escapeSettings(settings);
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL()),
    )
    .toBe("app://bundle/index.html");
  await expect(open).toBeFocused();
});

test("Settings and board refuse one another's IPC requests", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const terminalId = await board.evaluate(
    async () => (await window.desktop.workspace()).terminals[0].id,
  );
  const settings = await openSettings(app, board, "terminal");
  assert.equal(await board.evaluate(() => typeof window.desktop.saveEnvironment), "undefined");
  assert.equal(await settings.evaluate(() => typeof window.desktop.create), "undefined");
  assert.equal(await settings.evaluate(() => typeof window.desktop.previews), "undefined");
  const results = await app.evaluate(
    async ({ BrowserWindow, ipcMain }, { url, terminalId }) => {
      const sender = (target) =>
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === target)
          .webContents;
      const board = sender("app://bundle/index.html");
      const settings = sender(url);
      const invoke = async (contents, channel, ...args) => {
        try {
          await ipcMain._invokeHandlers.get(channel)(
            { sender: contents, senderFrame: contents.mainFrame },
            ...args,
          );
          return "accepted";
        } catch {
          return "refused";
        }
      };
      return Promise.all([
        invoke(board, "environment:state"),
        invoke(board, "theme:list"),
        invoke(board, "setup:edit-agent", "claude", true),
        invoke(board, "setup:save", { terminalFontSize: 19 }),
        invoke(settings, "workspace:snapshot"),
        invoke(settings, "terminal:create", 80, 24),
        invoke(settings, "terminal:tail", terminalId, 10),
        invoke(settings, "data:subscribe", { id: "scope-test", view: "sessions", params: {} }),
      ]);
    },
    { url: settingsUrl, terminalId },
  );
  assert.deepEqual(results, Array(8).fill("refused"));
});

test("Closing Settings declines its pending trusted confirmation", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "agents");
  const saved = settings
    .evaluate(() =>
      window.desktop.saveSetup({
        agentArguments: { codex: ["--dangerously-bypass-approvals-and-sandbox"] },
      }),
    )
    .catch(() => undefined);
  await confirmationPage(app, /Save bypass defaults/);
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      ?.close();
  }, settingsUrl);
  await expect.poll(() => settings.isClosed()).toBe(true);
  await saved;
  const after = await board.evaluate(() => window.desktop.setupState());
  assert.equal(after.settings.agentArguments.codex, undefined);
});

test("Settings can open from the macOS menu with no board", {
  skip: process.platform !== "darwin",
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      ?.close();
  });
  await expect.poll(() => board.isClosed()).toBe(true);
  const opening = settingsPage(app);
  await app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu().getMenuItemById("settings");
    item.click();
  });
  const settings = await opening;
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeVisible();
  assert.equal(
    app.windows().some((page) => page.url() === "app://bundle/index.html"),
    false,
  );
  await escapeSettings(settings);
  assert.equal(await app.evaluate(({ app }) => app.isReady()), true);
});

test("Settings restores its own size and clamps a saved off-screen origin", async (context) => {
  const { readFile, writeFile } = require("node:fs/promises");
  const { join } = require("node:path");
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board);
  const saved = await app.evaluate(({ BrowserWindow }, url) => {
    const owner = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === url,
    );
    owner.setSize(715, 620);
    const bounds = owner.getNormalBounds();
    owner.close();
    return bounds;
  }, settingsUrl);
  await expect.poll(() => settings.isClosed()).toBe(true);
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const file = join(profile, "settings-window.json");
  const [placement] = JSON.parse(await readFile(file, "utf8"));
  assert.equal(placement.bounds.width, saved.width);
  assert.equal(placement.bounds.height, saved.height);
  placement.display = -1;
  placement.bounds.x = 50_000;
  placement.bounds.y = -50_000;
  await writeFile(file, JSON.stringify([placement]));
  await openSettings(app, board);
  const { bounds, area } = await app.evaluate(({ BrowserWindow, screen }, url) => {
    const owner = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === url,
    );
    const bounds = owner.getNormalBounds();
    return { bounds, area: screen.getDisplayMatching(bounds).workArea };
  }, settingsUrl);
  assert.equal(bounds.width, saved.width);
  assert.equal(bounds.height, saved.height);
  assert.ok(bounds.x >= area.x && bounds.y >= area.y);
  assert.ok(bounds.x + bounds.width <= area.x + area.width);
  assert.ok(bounds.y + bounds.height <= area.y + area.height);
});

test("closing the last board with Settings open requests quit on Linux and Windows", {
  skip: process.platform === "darwin",
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .close();
  });
  const dialog = await confirmationPage(app, "Quit with 1 terminal running?");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  await expect(board.locator(".xterm").first()).toBeVisible();
  await expect(settings.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
});

test("Settings close and reload discard unsubmitted text", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  let settings = await openSettings(app, board, "agents");
  const argumentsField = () => settings.getByLabel("Claude Code default arguments");
  const saved = await argumentsField().inputValue();
  await argumentsField().fill("--model\nclose-should-discard");
  await escapeSettings(settings);
  settings = await openSettings(app, board, "agents");
  await expect(argumentsField()).toHaveValue(saved);
  await argumentsField().fill("--model\nreload-should-discard");
  const reloaded = settings.waitForEvent("domcontentloaded");
  await app.evaluate(
    ({ BrowserWindow }, { url, mac }) => {
      const owner = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === url,
      );
      owner.focus();
      for (const type of ["keyDown", "keyUp"])
        owner.webContents.sendInputEvent({
          type,
          keyCode: "R",
          modifiers: [mac ? "meta" : "control"],
        });
    },
    { url: settingsUrl, mac: process.platform === "darwin" },
  );
  await reloaded;
  await expect(settings.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await expect(argumentsField()).toHaveValue(saved);
});
