const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { gitSync } = require("../helpers/git.js");
const {
  boardCommand,
  boardPage,
  confirmationPage,
  launchApp,
  escapeSettingsScreen,
  quitAndWait,
  removeAfterApps,
} = require("./harness.js");
const { deadline, expect } = require("./test-policy.js");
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

async function settingsFocused(app) {
  return app.evaluate(
    ({ BrowserWindow }, url) => BrowserWindow.getFocusedWindow()?.webContents.getURL() === url,
    settingsUrl,
  );
}

test("closing Settings declines its config launch argument confirmation", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "config");
  const file = join(
    await settings.evaluate(async () => (await window.desktop.configStatus()).folder),
    "settings.json",
  );
  const before = await board.evaluate(
    async () => (await window.desktop.setupState()).settings.agentArguments,
  );
  const original = JSON.parse(await readFile(file, "utf8"));
  await writeFile(
    file,
    JSON.stringify({
      ...original,
      agentArguments: { ...original.agentArguments, codex: ["--model", "fixture-proposal"] },
    }),
  );
  const banner = settings.getByRole("region", { name: "Change waiting for approval" });
  await expect(banner).toContainText("change Codex launch arguments");
  await banner.getByRole("button", { name: "Allow", exact: true }).click();
  const prompt = await confirmationPage(app, "Allow agent launch arguments?");
  const native = await app.browserWindow(prompt);
  try {
    assert.equal(
      await native.evaluate((window) => window.getParentWindow()?.webContents.getURL()),
      settingsUrl,
    );
  } finally {
    await native.dispose();
  }
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close();
  }, settingsUrl);
  await expect.poll(() => settings.isClosed() && prompt.isClosed()).toBe(true);
  assert.deepEqual(
    await board.evaluate(async () => (await window.desktop.setupState()).settings.agentArguments),
    before,
  );
  const reopened = await openSettings(app, board, "config");
  await expect(reopened.getByRole("region", { name: "Change waiting for approval" })).toContainText(
    "change Codex launch arguments",
  );
});

test("a section open refuses the Settings owner while its close saves geometry", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "config");
  const file = join(
    await settings.evaluate(async () => (await window.desktop.configStatus()).folder),
    "settings.json",
  );
  const original = JSON.parse(await readFile(file, "utf8"));
  const proposal = JSON.stringify({
    ...original,
    agentArguments: { ...original.agentArguments, codex: ["--model", "fixture-held"] },
  });
  await writeFile(file, proposal);
  const banner = settings.getByRole("region", { name: "Change waiting for approval" });
  await expect(banner).toContainText("change Codex launch arguments");
  await app.evaluate(({ app, BrowserWindow }, url) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const placement = load("./build/main/window/window-placement.js");
    const save = placement.savePlacements;
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    placement.savePlacements = async (...args) => {
      if (args[2] === "settings-window.json") {
        placement.savePlacements = save;
        started.resolve();
        await gate.promise;
      }
      return save(...args);
    };
    globalThis.releaseClosingGeometry = gate.resolve;
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close();
    return started.promise;
  }, settingsUrl);
  try {
    await assert.rejects(board.evaluate(() => window.desktop.settingsWindow.open("appearance")));
    await expect(settings.getByRole("heading", { name: "Foom config", exact: true })).toBeVisible();
    await assert.rejects(
      settings.evaluate(async () => {
        const { pending } = await window.desktop.configStatus();
        if (!pending) return;
        await window.desktop.decideConfig("keep", pending.id);
      }),
      /operation-failed/,
    );
    assert.equal(await readFile(file, "utf8"), proposal);
  } finally {
    await app.evaluate(() => globalThis.releaseClosingGeometry());
  }
  await expect.poll(() => settings.isClosed()).toBe(true);
  const reopened = await openSettings(app, board, "appearance");
  await expect(reopened.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
});

test("Settings drains rapid edits to one Environment row when closing", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  let settings = await openSettings(app, board, "environment");
  await settings.evaluate(() =>
    window.desktop.saveEnvironment({
      scope: "all",
      previous: null,
      name: "FIXTURE_TEST",
      value: "initial",
      secret: false,
    }),
  );
  await app.evaluate(({ ipcMain }) => {
    const channel = "environment:save";
    const save = ipcMain._invokeHandlers.get(channel);
    const gate = Promise.withResolvers();
    globalThis.releaseEnvironmentReply = gate.resolve;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      const result = await save(event, ...args);
      if (args[0]?.value === "first") {
        globalThis.environmentReplyHeld = true;
        await gate.promise;
      }
      return result;
    });
  });
  const value = () => settings.getByLabel("FIXTURE_TEST value", { exact: true });
  const heading = () => settings.getByRole("heading", { name: "Environment", exact: true });
  try {
    await value().fill("first");
    await heading().click();
    await expect.poll(() => app.evaluate(() => globalThis.environmentReplyHeld)).toBe(true);
    await value().fill("second");
    await heading().click();
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === url)
        .close();
    }, settingsUrl);
  } finally {
    await app.evaluate(() => globalThis.releaseEnvironmentReply());
  }
  await expect.poll(() => settings.isClosed()).toBe(true);
  settings = await openSettings(app, board, "environment");
  await expect(value()).toHaveValue("second");
});

test("Environment can remove a saved proxy after importing over its invalid draft", async (context) => {
  const imported = "http://imported-proxy.test:8080";
  const app = await launchApp(context, { fixture: "empty-board", env: { HTTP_PROXY: imported } });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "environment");
  await settings.evaluate(() =>
    window.desktop.saveEnvironment({
      scope: "all",
      previous: null,
      name: "HTTP_PROXY",
      value: "http://saved-proxy.test:8080",
      secret: false,
    }),
  );
  const value = settings.getByLabel("HTTP_PROXY value", { exact: true });
  await expect(value).toHaveValue("http://saved-proxy.test:8080");
  await value.fill("invalid proxy");
  await expect(settings.getByRole("alert")).toHaveText(
    "Must be an http://, https:// or socks5:// URL",
  );
  await settings.getByRole("button", { name: "Import from login shell", exact: true }).click();
  const picker = settings.getByRole("group", { name: "Import from login shell" });
  await picker.getByRole("checkbox", { name: /HTTP_PROXY.*replaces yours/ }).check();
  await picker.getByRole("button", { name: "Add selected", exact: true }).click();
  await expect(picker).toHaveCount(0);
  const savedProxy = () =>
    settings.evaluate(
      async () =>
        (await window.desktop.environmentState()).lists.all.find((row) => row.name === "HTTP_PROXY")
          ?.value,
    );
  assert.equal(await savedProxy(), imported);
  await expect(value).toHaveValue("invalid proxy");
  await settings.getByRole("button", { name: "Remove HTTP_PROXY", exact: true }).click();
  await expect(value).toHaveCount(0);
  assert.equal(await savedProxy(), undefined);
});

test("Settings uses the board's keypad zoom shortcuts", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "appearance");
  await settings.evaluate(() => window.desktop.saveSetup({ interfaceScale: 100 }));
  const mac = process.platform === "darwin";
  await boardCommand(app, "numadd", !mac);
  const scale = () =>
    board.evaluate(async () => (await window.desktop.setupState()).settings.interfaceScale);
  await expect.poll(scale).toBe(110);
  for (const [keyCode, expected] of [
    ["numadd", 120],
    ["numsub", 110],
    ["num0", 100],
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, { url, keyCode, mac }) => {
        const contents = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === url,
        ).webContents;
        for (const type of ["keyDown", "keyUp"])
          contents.sendInputEvent({
            type,
            keyCode,
            modifiers: mac ? ["meta"] : ["control", "shift"],
          });
      },
      { url: settingsUrl, keyCode, mac },
    );
    await expect.poll(scale).toBe(expected);
  }
});

test("Settings is a single independent window with section links, live changes and focus return", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const open = board.getByRole("button", { name: "Zoom in" });
  await open.focus();
  const opening = settingsPage(app);
  await boardCommand(app, ",", process.platform !== "darwin");
  const settings = await opening;
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeFocused();
  assert.equal(
    await app.evaluate(
      ({ BrowserWindow }, url) =>
        BrowserWindow.getAllWindows().some(
          (window) => window.getParentWindow()?.webContents.getURL() === url,
        ),
      settingsUrl,
    ),
    false,
    "Opening Settings without a decision does not create its trusted child",
  );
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
  await escapeSettingsScreen(settings);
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

test("Settings opens a fresh window after closing during a deferred open", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((page) => page.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((page) => page !== board && page.url() === "app://bundle/index.html");
  assert.ok(other);
  const settings = await openSettings(app, board);
  const link = board.evaluate(async () => {
    const { id } = (await window.desktop.workspace()).terminals[0];
    await window.desktop.openTerminalLink(id, "https://example.test/settings-confirmation");
  });
  const confirmation = await confirmationPage(app, "Open this link?");
  await app.evaluate(({ ipcMain }) => {
    const channel = "settings:open";
    const open = ipcMain._invokeHandlers.get(channel);
    ipcMain.removeHandler(channel);
    globalThis.settingsOpenRequests = [];
    ipcMain.handle(channel, (event, section) => {
      globalThis.settingsOpenRequests.push(section);
      return open(event, section);
    });
  });
  const requests = () => app.evaluate(() => globalThis.settingsOpenRequests);
  const opening = (section) =>
    other.evaluate(
      (route) =>
        window.desktop.settingsWindow.open(route).then(
          () => "shown",
          () => "rejected",
        ),
      section,
    );
  let firstResult;
  const first = opening("appearance").then((result) => {
    firstResult = result;
  });
  await expect.poll(requests).toEqual(["appearance"]);
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close();
  }, settingsUrl);
  await expect.poll(() => settings.isClosed()).toBe(true);
  await expect.poll(() => firstResult).toBe("rejected");
  await expect(confirmation.getByRole("heading", { name: "Open this link?" })).toBeVisible();
  const second = opening("terminal");
  await expect.poll(requests).toEqual(["appearance", "terminal"]);
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await link;
  await first;
  assert.equal(await second, "shown");
  const reopened = await settingsPage(app);
  await expect(reopened.getByRole("heading", { name: "Terminal", exact: true })).toBeVisible();
  assert.equal(
    await app.evaluate(
      ({ BrowserWindow }, url) =>
        BrowserWindow.getAllWindows().filter(
          (window) => window.isVisible() && window.webContents.getURL() === url,
        ).length,
      settingsUrl,
    ),
    1,
  );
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
  await escapeSettingsScreen(settings);
  assert.equal(await app.evaluate(({ app }) => app.isReady()), true);
});

test("the first Settings config-agent click opens the panel in a new board", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "appearance");
  await app.evaluate(({ BrowserWindow }) => {
    // Simulate the windowless macOS board state without requesting app quit.
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .destroy();
  });
  await expect.poll(() => board.isClosed()).toBe(true);
  await settings.getByRole("button", { name: "config agent", exact: true }).first().click();
  const opened = await boardPage(app);
  await expect(
    opened.getByRole("dialog", { name: "Foom config details and commands" }),
  ).toBeVisible();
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
  const reopened = await openSettings(app, board);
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

  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close();
  }, settingsUrl);
  await expect.poll(() => reopened.isClosed()).toBe(true);
  await board.evaluate(() => window.desktop.saveSetup({ interfaceScale: 120 }));
  const zoomed = await openSettings(app, board);
  await zoomed.evaluate(() => window.desktop.saveSetup({ interfaceScale: 100 }));
  const reset = await app.evaluate(
    ({ BrowserWindow }, url) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === url)
        .getNormalBounds(),
    settingsUrl,
  );
  assert.ok(
    Math.abs(reset.width - saved.width) <= 2,
    `reset width ${reset.width}, saved ${saved.width}`,
  );
  assert.ok(
    Math.abs(reset.height - saved.height) <= 2,
    `reset height ${reset.height}, saved ${saved.height}`,
  );

  await zoomed.evaluate(() => window.desktop.saveSetup({ interfaceScale: 300 }));
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close();
  }, settingsUrl);
  await expect.poll(() => zoomed.isClosed()).toBe(true);
  const clamped = await openSettings(app, board);
  await clamped.evaluate(() => window.desktop.saveSetup({ interfaceScale: 100 }));
  const restored = await app.evaluate(
    ({ BrowserWindow }, url) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === url)
        .getNormalBounds(),
    settingsUrl,
  );
  assert.ok(
    Math.abs(restored.width - saved.width) <= 2,
    `restored width ${restored.width}, saved ${saved.width}`,
  );
  assert.ok(
    Math.abs(restored.height - saved.height) <= 2,
    `restored height ${restored.height}, saved ${saved.height}`,
  );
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

test("the app quit shortcut requests confirmation from focused Settings", {
  skip: process.platform === "darwin",
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board);
  await expect.poll(() => settingsFocused(app)).toBe(true);
  await app.evaluate(({ BrowserWindow }, url) => {
    const settings = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === url,
    );
    for (const type of ["keyDown", "keyUp"])
      settings.webContents.sendInputEvent({ type, keyCode: "Q", modifiers: ["control", "shift"] });
  }, settingsUrl);
  const quit = await confirmationPage(app, "Quit with 1 terminal running?");
  const native = await app.browserWindow(quit);
  try {
    assert.equal(
      await native.evaluate((window) => window.getParentWindow()?.webContents.getURL()),
      settingsUrl,
    );
  } finally {
    await native.dispose();
    await quit.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  await expect(quit.getByRole("alertdialog")).toHaveCount(0);
  await expect(settings.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await expect(board.locator(".xterm").first()).toBeVisible();
});

test("Settings finishing its load waits for the quit confirmation", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  await app.evaluate(({ BrowserWindow }, url) => {
    const loadURL = BrowserWindow.prototype.loadURL;
    const gate = Promise.withResolvers();
    globalThis.releaseSettingsLoad = gate.resolve;
    BrowserWindow.prototype.loadURL = async function (target, ...options) {
      if (target !== url) return loadURL.call(this, target, ...options);
      BrowserWindow.prototype.loadURL = loadURL;
      await loadURL.call(this, target, ...options);
      await gate.promise;
      setImmediate(() => {
        globalThis.settingsLoadReleased = true;
      });
    };
  }, settingsUrl);
  const opening = board.evaluate(() => window.desktop.settingsWindow.open("appearance"));
  void opening.catch(() => undefined);
  const settings = await settingsPage(app);
  await app.evaluate(({ app, BrowserWindow }) => {
    if (process.platform === "darwin") app.quit();
    else
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .close();
  });
  const quit = await confirmationPage(app, "Quit with 1 terminal running?");
  try {
    await expect(quit.getByRole("button", { name: "Stop all and quit" })).toBeEnabled();
    await app.evaluate(() => globalThis.releaseSettingsLoad());
    await expect.poll(() => app.evaluate(() => globalThis.settingsLoadReleased)).toBe(true);
    const state = await app.evaluate(
      ({ BrowserWindow }, url) => ({
        visible: BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === url)
          .isVisible(),
        focused: BrowserWindow.getFocusedWindow()?.webContents.getURL(),
      }),
      settingsUrl,
    );
    assert.deepEqual(state, { visible: false, focused: quit.url() });
  } finally {
    await app.evaluate(() => globalThis.releaseSettingsLoad());
    await quit.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  await opening;
  await expect.poll(() => settingsFocused(app)).toBe(true);
  await expect(settings.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
});

// Regression for #1455.
test("quit can recover if the trusted Settings confirmation page never loads", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "general");
  await expect.poll(() => settingsFocused(app)).toBe(true);
  await app.evaluate(({ app, BrowserWindow, dialog, session }, settingsUrl) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { TrustedDialog } = load("./build/main/confirmations/trusted-dialog.js");
    const request = TrustedDialog.prototype.requestOutcome;
    const showMessageBox = dialog.showMessageBox;
    const contents = session.fromPartition("confirmation").webRequest;
    const held = Promise.withResolvers();
    let release;
    let owner;
    const errors = [];
    const events = { beforeQuit: 0, willQuit: 0 };
    app.on("before-quit", () => events.beforeQuit++);
    app.on("will-quit", () => events.willQuit++);
    TrustedDialog.prototype.requestOutcome = function (content, ...args) {
      if (content.accept === "Stop all and quit" && this.parentContents.getURL() === settingsUrl)
        owner = this;
      return request.call(this, content, ...args);
    };
    dialog.showMessageBox = (parent, { type, message, detail, signal }) => {
      errors.push({ owner: parent.webContents.getURL(), type, message, detail });
      globalThis.quitErrorSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ response: 0 }), { once: true });
      });
    };
    contents.onBeforeRequest((details, callback) => {
      const child = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.id === details.webContentsId,
      );
      if (
        details.url === "app://confirmation/confirmation.html" &&
        child?.getParentWindow()?.webContents.getURL() === settingsUrl &&
        !release
      ) {
        release = callback;
        held.resolve(child.id);
      } else callback({});
    });
    globalThis.waitForQuitLoad = held.promise;
    globalThis.quitLoadPending = () => owner?.pendingDecision !== undefined;
    globalThis.quitLoadEvents = events;
    globalThis.quitLoadErrors = errors;
    globalThis.releaseQuitLoad = () => {
      TrustedDialog.prototype.requestOutcome = request;
      dialog.showMessageBox = showMessageBox;
      contents.onBeforeRequest(null);
      release?.({});
    };
    app.quit();
  }, settingsUrl);
  let retry;
  try {
    const stalledId = await app.evaluate(() => globalThis.waitForQuitLoad);
    assert.equal(await app.evaluate(() => globalThis.quitLoadPending()), true);
    await app.evaluate(({ app }) => app.quit());
    await expect
      .poll(() => app.evaluate(() => globalThis.quitLoadPending()), {
        timeout: deadline(15_000),
      })
      .toBe(false);
    assert.deepEqual(await app.evaluate(() => globalThis.quitLoadErrors), [
      {
        owner: settingsUrl,
        type: "error",
        message: "Unable to quit Foom",
        detail: "The quit confirmation could not be shown. Please try again.",
      },
    ]);
    assert.deepEqual(await app.evaluate(() => globalThis.quitLoadEvents), {
      beforeQuit: 2,
      willQuit: 0,
    });
    assert.equal(
      await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id) === null, stalledId),
      true,
    );
    assert.equal(
      await board.evaluate(async () => (await window.desktop.workspace()).terminals[0].exited),
      false,
    );
    await expect(settings.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
    assert.equal(await app.evaluate(() => globalThis.quitErrorSignal.aborted), false);
    await app.evaluate(({ app }) => app.quit());
    retry = await confirmationPage(app, "Quit with 1 terminal running?");
    assert.equal(await app.evaluate(() => globalThis.quitErrorSignal.aborted), true);
  } catch (error) {
    context.diagnostic(
      JSON.stringify(
        await app.evaluate(({ BrowserWindow }) => ({
          quitPending: globalThis.quitLoadPending(),
          events: globalThis.quitLoadEvents,
          trustedWindows: BrowserWindow.getAllWindows()
            .filter((window) => window.getParentWindow())
            .map((window) => ({
              visible: window.isVisible(),
              loading: window.webContents.isLoading(),
            })),
        })),
      ),
    );
    throw error;
  } finally {
    await app.evaluate(() => globalThis.releaseQuitLoad());
  }
  const approve = retry.getByRole("button", { name: "Stop all and quit", exact: true });
  await expect(approve).toBeEnabled();
  await quitAndWait(app, () => approve.click());
});

test("confirmed quit refuses native Settings zoom after draining writes", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board);
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const placement = load("./build/main/window/window-placement.js");
    const savePlacements = placement.savePlacements;
    const { Setup } = load("./build/main/setup/setup.js");
    const save = Setup.prototype.save;
    const geometry = Promise.withResolvers();
    const zoom = Promise.withResolvers();
    globalThis.releaseQuitGeometry = geometry.resolve;
    globalThis.releaseQuitZoom = zoom.resolve;
    placement.savePlacements = async (...args) => {
      if (args[2] === "settings-window.json") {
        globalThis.quitGeometryStarted = true;
        await geometry.promise;
      }
      return savePlacements(...args);
    };
    Setup.prototype.save = function (patch, ...args) {
      if (patch?.interfaceScale === undefined) return save.call(this, patch, ...args);
      globalThis.quitZoomStarted = true;
      return zoom.promise.then(() => save.call(this, patch, ...args));
    };
  });
  let zoomStarted;
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    const quit = await confirmationPage(app, "Quit with 1 terminal running?");
    await quit.getByRole("button", { name: "Stop all and quit" }).click();
    try {
      await expect.poll(() => app.evaluate(() => globalThis.quitGeometryStarted)).toBe(true);
      zoomStarted = await app.evaluate(({ BrowserWindow }, url) => {
        const contents = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === url,
        ).webContents;
        const mac = process.platform === "darwin";
        return new Promise((resolve) => {
          const observe = (_event, input) => {
            if (input.type !== "keyDown" || input.code !== "Equal") return;
            contents.removeListener("before-input-event", observe);
            setImmediate(() => resolve(globalThis.quitZoomStarted === true));
          };
          contents.on("before-input-event", observe);
          for (const type of ["keyDown", "keyUp"])
            contents.sendInputEvent({
              type,
              keyCode: "=",
              modifiers: mac ? ["meta"] : ["control", "shift"],
            });
        });
      }, settingsUrl);
    } finally {
      await app.evaluate(() => {
        globalThis.releaseQuitZoom();
        globalThis.releaseQuitGeometry();
      });
    }
  });
  assert.equal(zoomStarted, false);
  assert.equal(settings.isClosed(), true);
});

test("Settings reopens after its renderer crashes during a cancelled quit", {
  skip: process.platform === "darwin",
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  await openSettings(app, board);
  const settings = await app.evaluate(({ BrowserWindow }, url) => {
    const settings = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === url,
    );
    const board = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    return {
      id: settings.id,
      pid: settings.webContents.getOSProcessId(),
      boardPid: board.webContents.getOSProcessId(),
    };
  }, settingsUrl);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .close();
  });
  const dialog = await confirmationPage(app, "Quit with 1 terminal running?");
  assert.ok(Number.isInteger(settings.pid) && settings.pid > 0);
  assert.notEqual(settings.pid, settings.boardPid);
  process.kill(settings.pid);
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }, id) => {
        const window = BrowserWindow.fromId(id);
        return !window || window.webContents.isCrashed();
      }, settings.id),
    )
    .toBe(true);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  await board.evaluate(() => window.desktop.settingsWindow.open("appearance"));
  await expect
    .poll(() =>
      app.evaluate(
        ({ BrowserWindow }, { url, id }) =>
          BrowserWindow.getAllWindows()
            .filter((window) => window.webContents.getURL() === url)
            .map((window) => ({
              replaced: window.id !== id,
              ready: window.isVisible() && !window.webContents.isCrashed(),
            })),
        { url: settingsUrl, id: settings.id },
      ),
    )
    .toEqual([{ replaced: true, ready: true }]);
  const reopened = await settingsPage(app);
  await expect(reopened.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
  await expect(board.locator(".xterm").first()).toBeVisible();
});

test("Settings close and reload discard unsubmitted text", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  let settings = await openSettings(app, board, "agents");
  const argumentsField = () => settings.getByLabel("Claude Code default arguments");
  const saved = await argumentsField().inputValue();
  await argumentsField().fill("--model\nclose-should-discard");
  await escapeSettingsScreen(settings);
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

async function queueAlertVolumeEdit(app, settings) {
  await app.evaluate(({ ipcMain }) => {
    const channel = "setup:edit-sound";
    const save = ipcMain._invokeHandlers.get(channel);
    const gate = Promise.withResolvers();
    globalThis.releaseSettingsSoundSave = gate.resolve;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, ...args) => {
      const result = save(event, ...args);
      return args[0]?.alertVolume === 0 ? gate.promise.then(() => result) : result;
    });
  });
  const alert = settings.getByRole("slider", { name: "Alert volume", exact: true });
  await alert.press("Home");
  await expect(alert).toHaveValue("0");
  await alert.press("ArrowRight");
  await alert.press("ArrowRight");
  await expect(alert).toHaveValue("2");
}

test("native Settings close saves the final queued alert volume", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "sound");
  await queueAlertVolumeEdit(app, settings);
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close();
    globalThis.releaseSettingsSoundSave();
  }, settingsUrl);
  await expect.poll(() => settings.isClosed()).toBe(true);
  await expect
    .poll(() =>
      board.evaluate(async () => (await window.desktop.setupState()).settings.sound.alertVolume),
    )
    .toBe(0.02);
});

test("a direct Settings Repositories link scans the saved code folder", async (context) => {
  const app = await launchApp(context, { fixture: "repository" });
  const board = await boardPage(app);
  const general = await openSettings(app, board);
  const repository = (await board.evaluate(() => window.desktop.workspace())).repositories[0];
  const codeFolder = require("node:path").dirname(repository.path);
  await general.evaluate((codeFolder) => window.desktop.saveSetup({ codeFolder }), codeFolder);
  await escapeSettingsScreen(general);

  const repositories = await openSettings(app, board, "repositories");
  await expect(
    repositories.getByRole("heading", { name: "Repositories", exact: true }),
  ).toBeVisible();
  await expect(repositories.getByRole("checkbox", { name: repository.name })).toBeChecked();
});

test("Settings repository toggles preserve registrations made on the board", async (context) => {
  const code = await mkdtemp(join(tmpdir(), "foom-settings-repositories-"));
  removeAfterApps(context, code);
  for (const name of ["repo-a", "repo-b"]) {
    const repo = join(code, name);
    await mkdir(repo);
    gitSync(["init", "-q", "-b", "main"], { cwd: repo });
  }
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "repositories");
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, code);
  await settings.getByRole("button", { name: "Choose folder…" }).click();
  const a = settings.getByRole("checkbox", { name: "repo-a" });
  const b = settings.getByRole("checkbox", { name: "repo-b" });
  await expect(a).not.toBeChecked();
  await expect(b).not.toBeChecked();

  await app.evaluate(
    ({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    },
    join(code, "repo-a"),
  );
  await board.getByRole("button", { name: "Add repository", exact: true }).click();
  const registered = () =>
    board.evaluate(async () =>
      (await window.desktop.workspace()).repositories.map((repo) => repo.name).sort(),
    );
  await expect.poll(registered).toEqual(["repo-a"]);
  await expect(a).toBeChecked();

  await b.click();
  await expect.poll(registered).toEqual(["repo-a", "repo-b"]);
  await expect(a).toBeChecked();
  await expect(b).toBeChecked();
  await b.click();
  await expect.poll(registered).toEqual(["repo-a"]);
  await expect(b).not.toBeChecked();
});

test("the Settings macOS Help menu opens the manual on a board", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board);
  await expect.poll(() => settingsFocused(app)).toBe(true);
  await app.evaluate(({ BrowserWindow, Menu }, url) => {
    let menu = Menu.getApplicationMenu();
    if (process.platform !== "darwin") {
      // Capture the macOS projection without installing it into a Linux/Windows
      // menu bar, then execute its real command under the original platform.
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      const setMenu = Menu.setApplicationMenu;
      Menu.setApplicationMenu = (next) => {
        menu = next;
      };
      Object.defineProperty(process, "platform", { value: "darwin" });
      try {
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === url)
          .emit("focus");
      } finally {
        Object.defineProperty(process, "platform", platform);
        Menu.setApplicationMenu = setMenu;
      }
    }
    menu.getMenuItemById("manual").click();
  }, settingsUrl);
  await expect
    .poll(() =>
      app.windows().some((page) => page !== board && page.url() === "app://bundle/index.html"),
    )
    .toBe(true);
  const manualBoard = app
    .windows()
    .find((page) => page !== board && page.url() === "app://bundle/index.html");
  await expect(manualBoard.locator(".tile-title").filter({ hasText: "manual.html" })).toBeVisible();
  assert.equal(settings.isClosed(), false);
});

test("cancelling quit preserves a queued Settings sound edit", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const settings = await openSettings(app, board, "sound");
  await queueAlertVolumeEdit(app, settings);
  await app.evaluate(({ app, BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .focus();
    app.quit();
  });
  const dialog = await confirmationPage(app, "Quit with 1 terminal running?");
  try {
    await app.evaluate(() => globalThis.releaseSettingsSoundSave());
    // The write must settle while the quit prompt is still pending.
    await expect
      .poll(() =>
        board.evaluate(async () => (await window.desktop.setupState()).settings.sound.alertVolume),
      )
      .toBe(0.02);
  } finally {
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  await expect(settings.getByRole("slider", { name: "Alert volume", exact: true })).toHaveValue(
    "2",
  );
});

test("closing Settings cancels a repository scan before it can overwrite the next folder", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const first = await openSettings(app, board, "repositories");
  const folders = await app.evaluate(async ({ app, dialog, ipcMain }) => {
    const fs = process.getBuiltinModule("node:fs/promises");
    const { join } = process.getBuiltinModule("node:path");
    const old = join(app.getPath("userData"), "scan-first");
    const next = join(app.getPath("userData"), "scan-second");
    await Promise.all([fs.mkdir(old), fs.mkdir(next)]);
    const held = await fs.realpath(old);
    const selected = [old, next];
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected.shift()] });
    const gate = Promise.withResolvers();
    const readdir = fs.readdir;
    fs.readdir = async (path, ...args) => {
      if (path === held) {
        globalThis.firstCodeScanReading = true;
        await gate.promise;
      }
      return readdir(path, ...args);
    };
    const channel = "setup:scan-code";
    const scan = ipcMain._invokeHandlers.get(channel);
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, id, ...args) => {
      try {
        return await scan(event, id, ...args);
      } finally {
        if (id === "first-scan") globalThis.firstCodeScanFinished = true;
      }
    });
    globalThis.releaseFirstCodeScan = gate.resolve;
    return { next: await fs.realpath(next) };
  });
  const scanning = first.evaluate(() => window.desktop.scanCode("first-scan", null, () => {}));
  // Native window destruction can close the Playwright request before its handler returns.
  void scanning.catch(() => undefined);
  try {
    await expect.poll(() => app.evaluate(() => globalThis.firstCodeScanReading)).toBe(true);
    await app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === url)
        .close();
    }, settingsUrl);
    await expect.poll(() => first.isClosed()).toBe(true);
    const second = await openSettings(app, board, "repositories");
    const result = await second.evaluate(() =>
      window.desktop.scanCode("second-scan", null, () => {}),
    );
    assert.equal(result.folder, folders.next);
  } finally {
    await app.evaluate(() => globalThis.releaseFirstCodeScan());
  }
  await expect.poll(() => app.evaluate(() => globalThis.firstCodeScanFinished)).toBe(true);
  assert.equal(
    await board.evaluate(async () => (await window.desktop.setupState()).settings.codeFolder),
    folders.next,
  );
});
