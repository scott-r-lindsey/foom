const { fixturePrompt } = require("./agent-isolation.js");
const { publishFixtureRecord } = require("./fixture-records.js");
const { evidencePath } = require("../helpers/evidence.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { lstat, mkdir, mkdtemp, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  assertAccessible,
  assertConfirmationFocus,
  boardPage,
  captureConfirmationDesktop,
  confirmationPage,
  launchApp,
  openSettingsScreen,
  waitForSettingsScreen,
  closeSettingsScreen,
  escapeSettingsScreen,
  quitAndWait,
  removeAfterApps,
} = require("./harness.js");

// Capture the composed desktop, never the dialog CDP target: CDP can see and
// click a window hidden underneath its parent. A blank patch halfway down the
// dialog's left padding and a blank patch inside its dark commit button avoid
// text and borders. The button keeps the comparison distinct from a pale board.
async function confirmationDesktop(app, name, footer) {
  await mkdir("test-results", { recursive: true });
  const evidence = await app.evaluate(
    async ({ BrowserWindow, desktopCapturer, screen }, footer) => {
      const dialog = BrowserWindow.getAllWindows().find(
        (window) =>
          window.webContents.getURL() === "app://confirmation/confirmation.html" &&
          window.isVisible(),
      );
      const bounds = dialog.getContentBounds();
      const display = screen.getDisplayMatching(bounds);
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: {
          width: Math.round(display.bounds.width * display.scaleFactor),
          height: Math.round(display.bounds.height * display.scaleFactor),
        },
      });
      const source = sources.find((source) => source.display_id === String(display.id));
      if (!source || source.thumbnail.isEmpty()) throw Error("No composed screen capture");
      const image = source.thumbnail;
      const size = image.getSize();
      const scaleX = size.width / display.bounds.width;
      const scaleY = size.height / display.bounds.height;
      const patches = [{ x: 12, y: Math.floor(bounds.height / 2), width: 6, height: 6 }, footer];
      const pixel = (image) =>
        Array.from(image.resize({ width: 1, height: 1 }).toBitmap()).slice(0, 3);
      const actual = patches.flatMap((patch) =>
        pixel(
          image.crop({
            x: Math.round((bounds.x - display.bounds.x + patch.x) * scaleX),
            y: Math.round((bounds.y - display.bounds.y + patch.y) * scaleY),
            width: Math.max(1, Math.round(patch.width * scaleX)),
            height: Math.max(1, Math.round(patch.height * scaleY)),
          }),
        ),
      );
      // These are only color references. The assertion uses composed desktop
      // pixels above, which include native stacking and the board scrim.
      const expected = (
        await Promise.all(
          patches.map(async (patch) => pixel(await dialog.webContents.capturePage(patch))),
        )
      ).flat();
      return {
        actual,
        expected,
        png: image.toPNG().toString("base64"),
        windows: BrowserWindow.getAllWindows().map((window) => ({
          id: window.id,
          url: window.webContents.getURL(),
          bounds: window.getBounds(),
          visible: window.isVisible(),
          focused: window.isFocused(),
          enabled: window.isEnabled(),
          parent: window.getParentWindow()?.id,
        })),
      };
    },
    footer,
  );
  await writeFile(
    evidencePath(`confirmation-stacking-${name}.png`),
    Buffer.from(evidence.png, "base64"),
  );
  return { actual: evidence.actual, expected: evidence.expected, windows: evidence.windows };
}

function dialogAboveBoard(evidence) {
  return evidence.actual.every(
    (channel, index) => Math.abs(channel - evidence.expected[index]) <= 12,
  );
}

function assertDialogAboveBoard(evidence) {
  assert.ok(
    dialogAboveBoard(evidence),
    `The composed desktop must show the dialog surface above the scrim: ${JSON.stringify(evidence)}`,
  );
}

async function closeLastBoardWithoutQuitting(app) {
  await app.evaluate(({ app, BrowserWindow }) => {
    // Keep the macOS windowless lifecycle on platforms that auto-quit.
    const listeners = app.listeners("window-all-closed");
    app.removeAllListeners("window-all-closed");
    app.on("window-all-closed", () => {});
    try {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .destroy();
    } finally {
      app.removeAllListeners("window-all-closed");
      for (const listener of listeners) app.on("window-all-closed", listener);
    }
  });
}

async function stallNextQuitOwner(app) {
  const child = app.process();
  await app.evaluate(({ BrowserWindow }) => {
    const load = BrowserWindow.prototype.loadURL;
    BrowserWindow.prototype.loadURL = function (url, ...args) {
      if (url === "app://bundle/index.html") {
        BrowserWindow.prototype.loadURL = load;
        globalThis.stalledQuitOwner = this.id;
        return new Promise((resolve, reject) => {
          globalThis.releaseQuitOwner = () => {
            if (this.isDestroyed()) resolve();
            else load.call(this, url, ...args).then(resolve, reject);
          };
        });
      }
      return load.call(this, url, ...args);
    };
  });
  return async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await app.evaluate(() => globalThis.releaseQuitOwner?.());
  };
}

test("windowless idle quit skips a stalled board load", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  await boardPage(app);
  await closeLastBoardWithoutQuitting(app);
  const release = await stallNextQuitOwner(app);
  try {
    await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
  } catch (error) {
    await release();
    throw error;
  }
});

async function stallNextQuitOwnerRegistry(app) {
  const child = app.process();
  await app.evaluate(({ BrowserWindow }, modulePath) => {
    const load = process.getBuiltinModule("node:module").createRequire(modulePath);
    const { PreviewRegistry } = load(modulePath);
    const read = PreviewRegistry.prototype.load;
    PreviewRegistry.prototype.load = function () {
      PreviewRegistry.prototype.load = read;
      globalThis.stalledQuitOwner = BrowserWindow.getAllWindows().find(
        (window) => !window.getParentWindow(),
      ).id;
      return new Promise((resolve) => {
        globalThis.releaseQuitOwner = resolve;
      });
    };
  }, path.resolve("build/main/previews/registry.js"));
  return async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await app.evaluate(() => globalThis.releaseQuitOwner?.());
  };
}

for (const stage of ["board load", "preview registry"]) {
  test(stage === "board load"
    ? "windowless quit abandons a stalled confirmation owner and can retry"
    : "windowless quit abandons a stalled preview registry read and can retry", {
    timeout: deadline(45_000),
  }, async (context) => {
    const app = await launchApp(context, { fixture: "running-shell" });
    await boardPage(app);
    await closeLastBoardWithoutQuitting(app);
    const release =
      stage === "board load"
        ? await stallNextQuitOwner(app)
        : await stallNextQuitOwnerRegistry(app);
    try {
      await app.evaluate(({ app }) => app.quit());
      await expect
        .poll(
          () =>
            app.evaluate(({ BrowserWindow }) =>
              Boolean(
                globalThis.stalledQuitOwner && !BrowserWindow.fromId(globalThis.stalledQuitOwner),
              ),
            ),
          { timeout: deadline(15_000) },
        )
        .toBe(true);
      await app.evaluate(({ app }) => app.quit());
      const dialog = await confirmationPage(app, "Quit with 1 terminal running?");
      await release();
      await quitAndWait(app, () =>
        dialog.getByRole("button", { name: "Stop all and quit" }).click(),
      );
    } catch (error) {
      await release();
      throw error;
    }
  });
}

test("reloading Settings during trusted page load reports that quit was cancelled", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const settings = await openSettingsScreen(board);
  await expect
    .poll(() =>
      app.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getFocusedWindow()?.webContents.getURL() === "app://bundle/settings.html",
      ),
    )
    .toBe(true);
  await app.evaluate(({ BrowserWindow, dialog }) => {
    const loadURL = BrowserWindow.prototype.loadURL;
    const showMessageBox = dialog.showMessageBox;
    BrowserWindow.prototype.loadURL = function (url, ...options) {
      if (url !== "app://confirmation/confirmation.html")
        return loadURL.call(this, url, ...options);
      BrowserWindow.prototype.loadURL = loadURL;
      globalThis.quitConfirmationOwner = this.getParentWindow().webContents.getURL();
      return new Promise((resolve) => {
        globalThis.releaseQuitConfirmation = resolve;
      }).then(() => loadURL.call(this, url, ...options));
    };
    dialog.showMessageBox = (owner, { message, detail }) => {
      dialog.showMessageBox = showMessageBox;
      globalThis.fixtureQuitError = { owner: owner.webContents.getURL(), message, detail };
      return Promise.resolve({ response: 0 });
    };
  });
  try {
    await app.evaluate(({ app }) => app.quit());
    await expect
      .poll(() => app.evaluate(() => globalThis.quitConfirmationOwner))
      .toBe("app://bundle/settings.html");
    await settings.reload();
    await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
    await expect
      .poll(() => app.evaluate(() => globalThis.fixtureQuitError))
      .toEqual({
        owner: "app://bundle/settings.html",
        message: "Unable to quit Foom",
        detail: "Quit was cancelled because the window reloaded. Please try again.",
      });
  } finally {
    if (app.process().exitCode === null)
      await app.evaluate(() => globalThis.releaseQuitConfirmation?.());
  }

  // A retry still inventories the running shell and requires a trusted answer.
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    const prompt = await confirmationPage(app, "Quit with 1 terminal running?");
    await prompt.getByRole("button", { name: "Stop all and quit" }).click();
  });
});

test("Settings keeps its quit confirmation when renderer navigation is blocked", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  await openSettingsScreen(await boardPage(app));
  await expect
    .poll(() =>
      app.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getFocusedWindow()?.webContents.getURL() === "app://bundle/settings.html",
      ),
    )
    .toBe(true);
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = () => Promise.resolve({ response: 0 });
    app.quit();
  });
  const prompt = await confirmationPage(app, "Quit with 1 terminal running?");
  const blocked = await app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/settings.html",
    ).webContents;
    const navigation = new Promise((resolve) => {
      contents.once("will-navigate", (event) => resolve(event.defaultPrevented));
    });
    await contents.executeJavaScript('location.assign("app://bundle/index.html")');
    return navigation;
  });
  assert.equal(blocked, true);
  assert.equal(await prompt.getByRole("button", { name: "Stop all and quit" }).isVisible(), true);
  await quitAndWait(app, () => prompt.getByRole("button", { name: "Stop all and quit" }).click());
});

test("quit retries after a failed preview registry write", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  await boardPage(app);
  await app.evaluate(({ dialog }, modulePath) => {
    const load = process.getBuiltinModule("node:module").createRequire(modulePath);
    const { PreviewRegistry } = load(modulePath);
    const save = PreviewRegistry.prototype.save;
    PreviewRegistry.prototype.save = function () {
      PreviewRegistry.prototype.save = save;
      return Promise.reject(new Error("Fixture preview registry write failed"));
    };
    const showMessageBox = dialog.showMessageBox;
    dialog.showMessageBox = (owner, { message, detail }) => {
      dialog.showMessageBox = showMessageBox;
      globalThis.fixtureQuitError = { owner: owner.webContents.getURL(), message, detail };
      return Promise.resolve({ response: 0 });
    };
  }, path.resolve("build/main/previews/registry.js"));
  await app.evaluate(({ app }) => app.quit());
  const prompt = await confirmationPage(app, "Quit with 1 terminal running?");
  await prompt.getByRole("button", { name: "Stop all and quit" }).click();
  await expect
    .poll(() => app.evaluate(() => globalThis.fixtureQuitError))
    .toEqual({
      owner: "app://bundle/index.html",
      message: "Unable to quit Foom",
      detail: expect.stringContaining("new terminals cannot start"),
    });
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
});

test("confirmed quit closes a board that vetoes renderer unload", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const child = app.process();
  const board = await boardPage(app);
  // Chromium honors an unload veto only after user activation.
  await board.locator("body").click({ position: { x: 1, y: 1 } });
  assert.equal(await board.evaluate(() => navigator.userActivation.hasBeenActive), true);
  // Leave an unexpected unload dialog unanswered so it cannot unblock quit.
  const dialogs = [];
  board.on("dialog", (dialog) => dialogs.push(dialog.type()));
  await board.evaluate(() => {
    window.addEventListener("beforeunload", (event) => {
      event.preventDefault();
      event.returnValue = "";
    });
  });
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    const dialog = await confirmationPage(app);
    await dialog.getByRole("button", { name: "Stop all and quit" }).click();
  });
  assert.deepEqual(dialogs, []);
  assert.equal(child.exitCode, 0);
});

test("trusted quit dialog appears above the board on first show and after hide/show reuse", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const dialog = await confirmationPage(app);
  // Quit may be this hidden renderer's first request. Its default fonts should
  // already be available when the one-second presentation guard starts.
  await expect
    .poll(() =>
      dialog.evaluate(() => {
        const faces = Array.from(document.fonts);
        return Object.entries({ Geist: 13, "Geist Mono": 12 })
          .filter(
            ([family, size]) =>
              faces.some((face) => face.family === family && face.status === "loaded") &&
              document.fonts.check(`400 ${size}px "${family}"`),
          )
          .map(([family]) => family);
      }),
    )
    .toEqual(["Geist", "Geist Mono"])
    .catch(async (error) => {
      const status = await dialog.evaluate(() => ({
        faces: Array.from(document.fonts, (face) => [face.family, face.status]),
        state: document.readyState,
        styles: document.styleSheets.length,
        bridge: typeof window.confirmation,
        resources: performance
          .getEntriesByType("resource")
          .map((entry) => new URL(entry.name).pathname),
      }));
      context.diagnostic(`Confirmation font readiness: ${JSON.stringify(status)}`);
      throw error;
    });
  const evidence = [];
  const paintErrors = [];
  for (const phase of ["first", "reused"]) {
    await app.evaluate(({ app }) => app.quit());
    await expect(dialog.getByRole("alertdialog")).toHaveAccessibleName(
      "Quit with 1 terminal running?",
    );
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find(
              (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
            )
            .isVisible(),
        ),
      )
      .toBe(true);
    // Wait for painted content without activating the CDP page or native window.
    await dialog.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const commit = await dialog
      .getByRole("button", { name: "Stop all and quit", exact: true })
      .boundingBox();
    if (!commit) throw Error("Missing quit commit button bounds");
    const footer = {
      x: Math.floor(commit.x + 4),
      y: Math.floor(commit.y + commit.height / 2 - 2),
      width: 4,
      height: 4,
    };
    // Renderer animation frames do not prove the native compositor finished
    // showing the window. Observe the same desktop pixels used by the assertion.
    let capture;
    try {
      await expect
        .poll(async () => {
          capture = await confirmationDesktop(app, phase, footer);
          return dialogAboveBoard(capture);
        })
        .toBe(true);
    } catch (error) {
      paintErrors.push(error);
    }
    if (!capture) throw paintErrors[paintErrors.length - 1];
    evidence.push(capture);
    if (phase === "reused") {
      // Negative control: a native opaque window covering the card must fail
      // the same check even though the dialog CDP target remains readable.
      const blocker = await app.evaluate(({ BrowserWindow }) => {
        const dialog = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
        );
        const cover = new BrowserWindow({
          ...dialog.getBounds(),
          frame: false,
          backgroundColor: "#00ff00",
          alwaysOnTop: true,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        return cover.id;
      });
      try {
        await expect
          .poll(() =>
            app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isVisible(), blocker),
          )
          .toBe(true);
        let covered;
        await expect
          .poll(async () => {
            covered = await confirmationDesktop(app, "covered-control", footer);
            return covered.actual.every(
              (channel, index) => Math.abs(channel - [0, 255, 0][index % 3]) <= 12,
            );
          })
          .toBe(true);
        assert.throws(() => assertDialogAboveBoard(covered));
      } finally {
        await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).destroy(), blocker);
      }
    }
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  }
  // Keep both captures even when the first show fails, so CI distinguishes
  // first-show ordering from a parent link lost only through hide/show.
  for (const capture of evidence) assertDialogAboveBoard(capture);
  if (paintErrors.length) throw paintErrors[0];
});

test("macOS quit from an inactive app activates trusted consent and keeps board close guarded", {
  skip: process.platform !== "darwin",
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const dialog = await confirmationPage(app);
  for (const accept of [false, true]) {
    await app.evaluate(({ app }) => app.hide());
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow() === null))
      .toBe(true);
    // Keep the board available without activating Foom, as with Dock -> Quit.
    const inactive = await app.evaluate(({ app, BrowserWindow }) => {
      const board = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      board.showInactive();
      const inactive = BrowserWindow.getFocusedWindow() === null;
      app.quit();
      return inactive;
    });
    assert.equal(inactive, true, "Quit must start without a focused Foom window");
    await expect(dialog.getByRole("alertdialog")).toHaveAccessibleName(
      "Quit with 1 terminal running?",
    );
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find(
              (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
            )
            .isFocused(),
        ),
      )
      .toBe(true);
    // The native board close button must not bypass or replace pending consent.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .close();
    });
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    assert.equal(app.process().exitCode, null);
    if (accept) {
      await quitAndWait(app, () =>
        dialog
          .getByRole("button", {
            name: "Stop all and quit",
            exact: true,
          })
          .click(),
      );
    } else {
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
      assert.equal(
        await board.evaluate(async () => (await window.desktop.workspace()).terminals[0].exited),
        false,
      );
    }
  }
});

test("trusted dialog presentation failure releases the board and allows a new request", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const dialog = await confirmationPage(app);
  await app.evaluate(({ dialog }) => {
    // The native error would block input during the injected failures below.
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
  });
  await app.evaluate(({ BrowserWindow }) => {
    const dialog = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
    );
    globalThis.realConfirmationPresentation = {
      show: dialog.show.bind(dialog),
      setParentWindow: dialog.setParentWindow.bind(dialog),
      moveTop: dialog.moveTop.bind(dialog),
      focus: dialog.focus.bind(dialog),
    };
    globalThis.realConfirmationContentsFocus = dialog.webContents.focus.bind(dialog.webContents);
    globalThis.failedConfirmationShows = 0;
    // Model refusal of every native presentation path: on macOS, moveTop or
    // focus can map a hidden window even when show is intercepted. The trusted
    // renderer still measures and renders its card.
    dialog.show = () => {
      globalThis.failedConfirmationShows++;
    };
    dialog.setParentWindow = () => {};
    dialog.moveTop = () => {};
    dialog.focus = () => {};
    dialog.webContents.focus = () => {};
  });
  try {
    await app.evaluate(({ app }) => app.quit());
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
    assert.equal(await app.evaluate(() => globalThis.failedConfirmationShows), 2);
    assert.equal(app.process().exitCode, null, "Failed presentation must cancel quit");
    assert.equal(
      await board.evaluate(async () => (await window.desktop.workspace()).terminals[0].exited),
      false,
    );
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => {
          const board = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "app://bundle/index.html",
          );
          return board.isEnabled() && board.isFocusable();
        }),
      )
      .toBe(true);
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      Object.assign(
        BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
        ),
        globalThis.realConfirmationPresentation,
      );
      BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
      ).webContents.focus = globalThis.realConfirmationContentsFocus;
    });
  }
  // DOM visibility precedes native presentation. Hide at main's explicit
  // presentation publication, after every native show/raise/focus call.
  await app.evaluate(({ BrowserWindow }) => {
    const dialog = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
    );
    globalThis.confirmationHideTrace = [];
    const record = (phase) => {
      globalThis.confirmationHideTrace.push({
        phase,
        visible: dialog.isVisible(),
        focused: dialog.isFocused(),
        minimized: dialog.isMinimized(),
      });
    };
    for (const event of ["show", "hide", "focus", "blur", "minimize"])
      dialog.on(event, () => record(event));
    const send = dialog.webContents.send.bind(dialog.webContents);
    dialog.webContents.send = (channel, ...args) => {
      send(channel, ...args);
      if (channel === "confirmation:render" && args[0]?.presented === true) {
        dialog.webContents.send = send;
        record("presented");
        // macOS key focus takes precedence over occlusion reporting. Relinquish
        // it explicitly so this fixture represents an unavailable native child.
        dialog.blur();
        record("after-blur");
        dialog.hide();
        record("after-hide");
        setImmediate(() => record("after-native-callback"));
      }
    };
  });
  await app.evaluate(({ app }) => app.quit());
  await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
  try {
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
  } catch (error) {
    console.error(
      "Native confirmation hide trace:",
      await app.evaluate(() => globalThis.confirmationHideTrace),
    );
    throw error;
  }
  await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  assert.equal(app.process().exitCode, null, "Hiding during presentation must cancel quit");
  assert.equal(
    await board.evaluate(async () => (await window.desktop.workspace()).terminals[0].exited),
    false,
  );
  await app.evaluate(({ app }) => app.quit());
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
});

for (const loss of ["off-screen", "silent-hide"]) {
  test(`two boards recover a ${loss} trusted dialog from blocked board input without approval`, {
    skip: process.platform !== "linux",
    timeout: deadline(45_000),
  }, async (context) => {
    const app = await launchApp(context, { fixture: "running-shell" });
    const first = await boardPage(app);
    await first.evaluate(() => window.desktop.appMenu.execute("new-window"));
    let board;
    await expect
      .poll(() => {
        board = app
          .windows()
          .find((page) => page !== first && page.url() === "app://bundle/index.html");
        return Boolean(board);
      })
      .toBe(true);
    await expect(board.locator(".board-home")).toBeVisible();
    await app.evaluate(({ app }) => app.quit());
    let dialog;
    await expect
      .poll(async () => {
        for (const page of app.windows()) {
          if (
            page.url() === "app://confirmation/confirmation.html" &&
            (await page.getByRole("alertdialog").count())
          ) {
            dialog = page;
            return true;
          }
        }
        return false;
      })
      .toBe(true);
    // Counting DOM content does not establish native presentation.
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    // Quit belongs to the focused second board, not the first board's preloaded child.
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    await board.evaluate(() => {
      globalThis.blockedBoardEvents = 0;
      document.addEventListener("mousedown", () => globalThis.blockedBoardEvents++);
      document.addEventListener("keydown", () => globalThis.blockedBoardEvents++);
    });
    const lost = await app.evaluate(({ BrowserWindow }, loss) => {
      const dialog = BrowserWindow.getAllWindows().find(
        (window) =>
          window.webContents.getURL() === "app://confirmation/confirmation.html" &&
          window.isVisible(),
      );
      globalThis.lostDialogId = dialog.id;
      const parent = dialog.getParentWindow();
      if (loss === "off-screen") {
        dialog.setBounds({ ...dialog.getBounds(), x: -10000 });
      } else {
        // Model a WM unmap with no Electron hide notification. Do not fake the
        // native visibility/focus getters; recovery must map the real window.
        const emit = dialog.emit;
        dialog.emit = function (event, ...args) {
          if (event === "hide") return true;
          return emit.call(this, event, ...args);
        };
        dialog.once("show", () => {
          dialog.emit = emit;
        });
        dialog.hide();
      }
      return {
        focused: dialog.isFocused(),
        visible: dialog.isVisible(),
        bounds: dialog.getBounds(),
        enabled: parent.isEnabled(),
      };
    }, loss);
    if (process.platform === "linux") assert.equal(lost.enabled, true);
    if (loss === "off-screen") {
      assert.equal(lost.focused, true, "Native key focus alone must not prove reachability");
      assert.equal(lost.visible, true);
      assert.ok(lost.bounds.x < 0);
    }
    // Send to the blocked board surface. The native guard consumes the click
    // and must show/position/raise the child, not merely focus a hidden window.
    await app.evaluate(({ BrowserWindow }) => {
      const parent = BrowserWindow.fromId(globalThis.lostDialogId).getParentWindow();
      parent.webContents.sendInputEvent({
        type: "mouseDown",
        x: 12,
        y: 12,
        button: "left",
        clickCount: 1,
      });
      parent.webContents.sendInputEvent({
        type: "mouseUp",
        x: 12,
        y: 12,
        button: "left",
        clickCount: 1,
      });
    });
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow, screen }) => {
          const child = BrowserWindow.fromId(globalThis.lostDialogId);
          const bounds = child.getBounds();
          const work = screen.getDisplayMatching(bounds).workArea;
          return (
            child.isVisible() &&
            child.isFocused() &&
            bounds.x >= work.x &&
            bounds.y >= work.y &&
            bounds.x + bounds.width <= work.x + work.width &&
            bounds.y + bounds.height <= work.y + work.height
          );
        }),
      )
      .toBe(true);
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    assert.equal(await board.evaluate(() => globalThis.blockedBoardEvents), 0);
    assert.equal(app.process().exitCode, null);
    assert.equal(
      await first.evaluate(async () => (await window.desktop.workspace()).terminals[0].exited),
      false,
    );
    const commit = await dialog
      .getByRole("button", { name: "Stop all and quit", exact: true })
      .boundingBox();
    await expect
      .poll(async () =>
        dialogAboveBoard(
          await confirmationDesktop(app, loss, {
            x: Math.floor(commit.x + 4),
            y: Math.floor(commit.y + commit.height / 2 - 2),
            width: 4,
            height: 4,
          }),
        ),
      )
      .toBe(true);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    assert.equal(app.process().exitCode, null);
    // Quit through this second board's child after proving cancellation kept it alive.
    await app.evaluate(({ app }) => app.quit());
    await expect(dialog.getByRole("button", { name: "Stop all and quit" })).toBeVisible();
    await quitAndWait(app, () => dialog.getByRole("button", { name: "Stop all and quit" }).click());
  });
}

// Exercise the real app/PTY lifecycle; control only the native dialog response so
// these checks run on all three desktop platforms without OS-specific UI drivers.
for (const action of ["close", "quit", "shortcut"]) {
  test(`quit via ${action} confirms, cancel preserves PTYs, and confirm reaps shells`, {
    timeout: deadline(45_000),
  }, async (context) => {
    const app = await launchApp(context, { fixture: "running-shell" });
    let page = await boardPage(app);
    if (action === "close" && process.platform === "darwin") {
      await page.evaluate(() => window.desktop.appMenu.execute("close-window"));
      await expect.poll(() => page.isClosed()).toBe(true);
      assert.equal(app.process().exitCode, null);
      await expect
        .poll(() =>
          app.evaluate(({ Menu }) => {
            const menu = Menu.getApplicationMenu();
            return ["new-window", "quit"].map((id) => {
              const item = menu.getMenuItemById(id);
              return {
                enabled: item.enabled,
                accelerator: item.accelerator,
                registered: item.registerAccelerator,
              };
            });
          }),
        )
        .toEqual([
          { enabled: true, accelerator: "Command+N", registered: true },
          { enabled: true, accelerator: "Command+Q", registered: true },
        ]);
      await app.evaluate(({ app }) => app.emit("activate"));
      page = await boardPage(app);
      await expect
        .poll(async () => (await page.evaluate(() => window.desktop.workspace())).terminals.length)
        .toBe(1);
      await page.locator(".session-name").click();
    }
    await page.waitForFunction(
      () => !/Starting|Unable/.test(document.querySelector(".tile-status").textContent),
    );
    await page.evaluate(() => {
      window.quitOutput = "";
      window.desktop.onData((_id, _token, data) => {
        window.quitOutput += data;
      });
    });
    const command =
      process.platform === "win32"
        ? 'Write-Output ("QUIT_PID:" + $PID)'
        : "printf 'QUIT_%s:%s\\n' PID $$";
    // A reopened board can report a running session before its view attaches.
    // Query the app-owned PTY without racing keyboard input against attachment.
    const first = await page.evaluate(
      async () => (await window.desktop.workspace()).terminals[0].id,
    );
    await page.evaluate(({ id, command }) => window.desktop.input(id, command + "\r"), {
      id: first,
      command,
    });
    await expect
      .poll(() => page.evaluate((id) => window.desktop.tail(id, 40), first))
      .toEqual(expect.arrayContaining([expect.stringMatching(/QUIT_PID:\d+/)]));
    const firstPid = await page.evaluate(
      async (id) =>
        Number((await window.desktop.tail(id, 40)).join("\n").match(/QUIT_PID:(\d+)/)[1]),
      first,
    );
    const second = await page.evaluate(async () => (await window.desktop.create(80, 24)).id);
    await page.evaluate(({ id, command }) => window.desktop.input(id, command + "\r"), {
      id: second,
      command,
    });
    // This terminal deliberately has no tile. Its headless screen and PTY must
    // keep running, without acquiring a renderer view outside the board layout.
    await expect
      .poll(() => page.evaluate((id) => window.desktop.tail(id, 40), second))
      .toEqual(expect.arrayContaining([expect.stringMatching(/QUIT_PID:\d+/)]));
    const secondPid = await page.evaluate(
      async (id) =>
        Number((await window.desktop.tail(id, 40)).join("\n").match(/QUIT_PID:(\d+)/)[1]),
      second,
    );
    const requestQuit = () =>
      app.evaluate(({ app, BrowserWindow }, method) => {
        const window = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://bundle/index.html",
        );
        setTimeout(() => {
          if (method === "close" && process.platform !== "darwin") window.close();
          else if (method === "quit" || method === "close") app.quit();
          else {
            window.focus();
            window.webContents.sendInputEvent({
              type: "keyDown",
              keyCode: "Q",
              modifiers: process.platform === "darwin" ? ["meta"] : ["control", "shift"],
            });
          }
        }, 50);
      }, action);
    await requestQuit();
    const confirmation = await confirmationPage(app);
    await expect(confirmation.getByRole("alertdialog")).toHaveAccessibleName(
      "Quit with 2 terminals running?",
    );
    await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused();
    await confirmation.keyboard.press("Enter");
    await expect(confirmation.getByRole("alertdialog")).toHaveCount(0);
    for (const pid of [firstPid, secondPid]) process.kill(pid, 0);
    const alive =
      process.platform === "win32"
        ? 'Write-Output ("CANCEL_" + "ALIVE")'
        : "printf 'CANCEL_%s\\n' ALIVE";
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type(alive);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.quitOutput.includes("CANCEL_ALIVE"));
    await quitAndWait(app, async () => {
      await requestQuit();
      await confirmation.getByRole("button", { name: "Stop all and quit" }).click();
    });
    for (const pid of [firstPid, secondPid]) {
      await expect
        .poll(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            if (error.code === "ESRCH") return true;
            throw error;
          }
        })
        .toBe(true);
    }
  });
}

test("closing with an exited terminal quits without confirmation", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.waitForFunction(
    () => !/Starting|Unable/.test(document.querySelector(".tile-status").textContent),
  );
  const background = await app.evaluate(({ BrowserWindow, nativeTheme }) => ({
    actual: BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .getBackgroundColor()
      .toUpperCase(),
    expected: nativeTheme.shouldUseDarkColors ? "#05040A" : "#F3F0FA",
  }));
  assert.equal(background.actual, background.expected);
  // A created PTY is not yet a ready PowerShell prompt on a cold Windows runner.
  if (process.platform === "win32")
    await expect.poll(() => page.locator(".xterm-rows").innerText()).toMatch(fixturePrompt);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await page.getByRole("status").filter({ hasText: "Shell exited" }).waitFor();
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = () => {
      throw new Error("Unexpected quit confirmation");
    };
  });
  await quitAndWait(app, () =>
    app.evaluate(({ app, BrowserWindow }) => {
      if (process.platform === "darwin") app.quit();
      else
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://bundle/index.html")
          .close();
    }),
  );
});

// Keep registration independent of build output. Interleave the catalog so each
// batch exercises a mix of plain and artwork themes in one reused dialog.
const quitThemeBatches = 4;
for (let batch = 0; batch < quitThemeBatches; batch++) {
  test(
    `trusted quit dialog isolates answers and passes axe for theme batch ${batch + 1} of ${quitThemeBatches}`,
    { timeout: deadline(45000) },
    (context) => checkQuitThemes(context, batch),
  );
}

async function checkQuitThemes(context, batch) {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const dialog = await confirmationPage(app);
  const processes = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.webContents.getOSProcessId()),
  );
  assert.equal(new Set(processes).size, 2, "Confirmation must use a separate renderer process");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const themes = Object.entries(interfaceThemes).filter(
    (_, index) => index % quitThemeBatches === batch,
  );
  const timings = {};
  for (const [colorMode, theme] of themes) {
    const started = performance.now();
    await evaluateSettings(
      board,
      (interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }),
      colorMode,
    );
    // Artwork decoding keeps the previous theme active after saveSetup resolves.
    // A late theme refresh would replace the long-location fixture with the real inventory.
    await board.waitForFunction(
      (bg) => document.documentElement.style.getPropertyValue("--bg") === bg,
      theme.colors.bg,
    );
    await app.evaluate(({ app }) => app.quit());
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    const bounds = await app.evaluate(({ BrowserWindow }) => {
      const parent = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      if (process.platform === "darwin") {
        if (!parent.isEnabled() || parent.isFocusable())
          throw Error("macOS board must block focus without attaching a disabling sheet");
      } else if (process.platform === "win32") {
        if (parent.isEnabled()) throw Error("Windows parent must be disabled during confirmation");
      } else if (!parent.isEnabled()) {
        throw Error("Linux parent must receive blocked input for dialog recovery");
      }
      const bounds = parent.getBounds();
      parent.setBounds({
        ...bounds,
        x: bounds.x + 10,
        y: bounds.y + 10,
        width: bounds.width - 20,
        height: bounds.height - 20,
      });
      return bounds;
    });
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => {
          const parent = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "app://bundle/index.html",
          );
          const child = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
          );
          const p = parent.getContentBounds();
          const c = child.getBounds();
          return (
            c.x >= p.x &&
            c.y >= p.y &&
            c.x + c.width <= p.x + p.width &&
            c.y + c.height <= p.y + p.height &&
            Math.abs(c.x + c.width / 2 - p.x - p.width / 2) <= 1 &&
            Math.abs(c.y + c.height / 2 - p.y - p.height / 2) <= 1
          );
        }),
      )
      .toBe(true);
    const id = await dialog.evaluate(() => {
      let id;
      const off = window.confirmation.render((request) => {
        id = request?.id;
      });
      off();
      return id;
    });
    await app.evaluate(({ BrowserWindow, ipcMain }, id) => {
      const board = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      ).webContents;
      ipcMain.emit(
        "confirmation:answer",
        { sender: board, senderFrame: board.mainFrame },
        id,
        true,
      );
    }, id);
    await assertConfirmationFocus(app, dialog, dialog.getByRole("button", { name: "Cancel" }));
    assert.equal(await board.evaluate(() => "confirmation" in window), false);
    await mkdir("test-results", { recursive: true });
    await dialog.screenshot({
      path: evidencePath(`confirmation-${colorMode}.png`),
      animations: "disabled",
    });
    await board.screenshot({
      path: evidencePath(`confirmation-board-${colorMode}.png`),
      animations: "disabled",
    });
    captureConfirmationDesktop(`quit-${colorMode}`);
    await dialog.evaluate(() => {
      let request;
      const off = window.confirmation.render((value) => {
        request = value;
      });
      off();
      if (!request?.sessions) throw Error("Missing quit inventory");
      const sessions = request.sessions.map((item) => ({ ...item, location: "x".repeat(60) }));
      // Main-authored fixtures travel through the real preload, retaining the original request ID.
      window.dialogLayoutRequest = {
        ...request,
        sessions,
        worktrees: [{ branch: "x".repeat(60), reason: "resumable conversation" }],
      };
    });
    const layoutRequest = await dialog.evaluate(() => window.dialogLayoutRequest);
    assert.equal(layoutRequest.theme.name, theme.name);
    await app.evaluate(({ BrowserWindow }, request) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://confirmation/confirmation.html")
        .webContents.send("confirmation:render", request);
    }, layoutRequest);
    await expect(dialog.locator(".sub").first()).toHaveText("x".repeat(60));
    assert.equal(
      await dialog.locator(".why").evaluateAll(
        (labels) =>
          labels.length === 2 &&
          labels.every((label) => {
            const style = getComputedStyle(label);
            return (
              style.whiteSpace === "nowrap" &&
              label.scrollWidth <= label.clientWidth &&
              label.getBoundingClientRect().height <= 19
            );
          }),
      ),
      true,
      `State labels remain on one line beside long locations in ${theme.name}`,
    );
    const { AxeBuilder } = require("@axe-core/playwright");
    const scan = await new AxeBuilder({ page: dialog }).setLegacyMode().analyze();
    assert.deepEqual(scan.violations, []);
    await dialog.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Stop all and quit" })).toBeFocused();
    await dialog.keyboard.press("Tab");
    await assertConfirmationFocus(app, dialog, dialog.getByRole("button", { name: "Cancel" }));
    await dialog.keyboard.press("Escape");
    await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await app.evaluate(({ BrowserWindow }, bounds) => {
      const parent = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      if (!parent.isEnabled()) throw Error("Parent must be enabled after cancellation");
      parent.setBounds(bounds);
    }, bounds);
    timings[colorMode] = Math.round(performance.now() - started);
  }
  context.diagnostic(`Quit dialog theme timings (ms) ${JSON.stringify(timings)}`);
}

test("trusted quit dialog survives a board crash after cancellation", {
  timeout: deadline(45000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const dialog = await confirmationPage(app);
  await app.evaluate(({ app }) => app.quit());
  await expect(dialog.getByRole("alertdialog")).toBeVisible();
  await assertConfirmationFocus(app, dialog, dialog.getByRole("button", { name: "Cancel" }));
  await dialog.keyboard.press("Escape");
  await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
  const boardPid = await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    ).webContents;
    globalThis.boardCrash = null;
    contents.once("render-process-gone", (_event, details) => {
      globalThis.boardCrash = { reason: details.reason, crashed: contents.isCrashed() };
    });
    return contents.getOSProcessId();
  });
  assert.ok(Number.isInteger(boardPid) && boardPid > 0, "Board renderer PID must be valid");
  // Terminate only this test app's board renderer, then wait for main to observe the loss.
  process.kill(boardPid);
  await expect
    .poll(() => app.evaluate(() => globalThis.boardCrash))
    .toMatchObject({ crashed: true });
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    await expect(dialog.getByRole("alertdialog")).toHaveAccessibleName(
      "Quit with 1 terminal running?",
    );
    await dialog.getByRole("button", { name: "Stop all and quit" }).click();
  });
});

test("trusted card follows interface scale and clears its scrim on every dismissal", {
  timeout: deadline(45000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  let dialog = await confirmationPage(app);
  const expectDialogFits = async (zoom) => {
    await dialog.evaluate(() => document.fonts.ready.then(() => {}));
    await expect
      .poll(async () => {
        const layout = await dialog.evaluate(() => {
          const card = document.querySelector(".confirmation-window");
          const content = document.querySelector(".confirmation-content");
          return {
            height: card.getBoundingClientRect().height,
            overflow: content.scrollHeight - content.clientHeight,
          };
        });
        const height = await app.evaluate(
          ({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()
              .find((w) => w.webContents.getURL() === "app://confirmation/confirmation.html")
              .getBounds().height,
        );
        return {
          heightFits: Math.abs(height - Math.ceil(layout.height * zoom)) <= 2,
          overflow: layout.overflow,
        };
      })
      .toEqual({ heightFits: true, overflow: 0 });
  };
  for (const interfaceScale of [125, 80]) {
    await evaluateSettings(
      board,
      (interfaceScale) =>
        window.desktop.saveSetup({ interfaceScale: interfaceScale === 125 ? 120 : interfaceScale }),
      interfaceScale,
    );
    await board.evaluate(() => {
      const modal = document.createElement("dialog");
      modal.id = "scrim-test-modal";
      modal.textContent = "An existing board dialog";
      document.body.append(modal);
      modal.showModal();
    });
    // Settings currently offers 10% steps; exercise the requested fractional zoom in main.
    if (interfaceScale === 125)
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL() === "app://bundle/index.html")
          .webContents.setZoomFactor(1.25);
      });
    await app.evaluate(({ app }) => app.quit());
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => {
          const parent = BrowserWindow.getAllWindows().find(
            (w) => w.webContents.getURL() === "app://bundle/index.html",
          );
          const child = BrowserWindow.getAllWindows().find(
            (w) => w.webContents.getURL() === "app://confirmation/confirmation.html",
          );
          return {
            zoom: child.webContents.getZoomFactor(),
            boardZoom: parent.webContents.getZoomFactor(),
            width: child.getBounds().width,
          };
        }),
      )
      .toEqual({
        zoom: interfaceScale / 100,
        boardZoom: interfaceScale / 100,
        width: (540 * interfaceScale) / 100,
      });
    await expect(board.locator(".board-confirmation-scrim:popover-open")).toHaveCount(1);
    // Native width can settle before font layout and resize IPC finish. Check
    // the rendered content at each scale instead of retaining a transient height.
    await expectDialogFits(interfaceScale / 100);
    // A settings change while open must update the existing trusted renderer, too.
    await board.evaluate(() => window.desktop.saveSetup({ interfaceScale: 100 }));
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = "dark";
    });
    await expect
      .poll(() =>
        dialog.evaluate(() => ({
          width: innerWidth,
          theme: document.documentElement.style.colorScheme,
        })),
      )
      .toEqual({ width: 540, theme: "dark" });
    await expectDialogFits(1);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await board.evaluate(() => document.getElementById("scrim-test-modal").remove());
  }
  // Exercise the same main-only API used by aborted control requests without granting the board access.
  const mainModule = path.resolve("build/main/confirmations/trusted-dialog.js");
  await app.evaluate(({ BrowserWindow, session }, mainModule) => {
    const load = process.getBuiltinModule("node:module").createRequire(mainModule);
    const { TrustedDialog } = load(mainModule);
    const { resolveInterfaceTheme } = load("../../shared/interface-themes.js");
    const parent = BrowserWindow.getAllWindows().find(
      (w) => w.webContents.getURL() === "app://bundle/index.html",
    );
    globalThis.testConfirmation = new TrustedDialog(
      parent,
      session.fromPartition("confirmation"),
      () => resolveInterfaceTheme("follow", false),
    );
    globalThis.dialogReuseTrace = [];
    const native = globalThis.testConfirmation.window;
    const record = (kind, value) => {
      globalThis.dialogReuseTrace.push({
        kind,
        value,
        time: Date.now(),
        request: globalThis.testConfirmation.pending?.id,
      });
      if (globalThis.dialogReuseTrace.length > 64) globalThis.dialogReuseTrace.shift();
    };
    for (const method of ["isVisible", "isFocused"]) {
      const original = native[method].bind(native);
      native[method] = () => {
        const value = original();
        record(method, value);
        return value;
      };
    }
    for (const event of ["show", "hide", "focus", "blur", "minimize"])
      native.prependListener(event, () => record(event));
    globalThis.testAbort = new AbortController();
    globalThis.testAnswer = undefined;
    void globalThis.testConfirmation
      .request({ title: "Abort test", accept: "Accept" }, globalThis.testAbort.signal)
      .then((answer) => {
        globalThis.testAnswer = answer;
      });
  }, mainModule);
  try {
    await expect
      .poll(async () => {
        const windows = app.windows();
        for (const page of windows)
          if (await page.getByRole("alertdialog", { name: "Abort test" }).count()) return true;
        return false;
      })
      .toBe(true);
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    await app.evaluate(() => globalThis.testAbort.abort());
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await expect.poll(() => app.evaluate(() => globalThis.testAnswer)).toBe(false);
    // A mixed batch keeps Decline as Enter's default; per-item abort leaves its peers open.
    const queueBatch = () =>
      app.evaluate(() => {
        globalThis.batchAnswers = {};
        globalThis.batchAbort = new AbortController();
        for (const id of ["clean", "dirty", "abort"]) {
          void globalThis.testConfirmation
            .request(
              {
                title: "Remove worktrees?",
                accept: "Approve all",
                removal: {
                  group: "batch-test",
                  item: {
                    id,
                    branch: id,
                    path: `/trees/${id}`,
                    changes: id === "dirty" ? "?? keep.txt\0" : "",
                  },
                },
              },
              id === "abort" ? globalThis.batchAbort.signal : undefined,
            )
            .then((answer) => {
              globalThis.batchAnswers[id] = answer;
            });
        }
      });
    await queueBatch();
    let batchPage;
    await expect
      .poll(async () => {
        for (const candidate of app.windows()) {
          if (await candidate.getByRole("alertdialog", { name: "Remove worktrees?" }).count()) {
            batchPage = candidate;
            return true;
          }
        }
        return false;
      })
      .toBe(true);
    await expect(batchPage.getByRole("checkbox")).toHaveCount(3);
    await assertConfirmationFocus(
      app,
      batchPage,
      batchPage.getByRole("button", { name: "Decline" }),
    );
    await batchPage.keyboard.press("Enter");
    await expect
      .poll(() => app.evaluate(() => globalThis.batchAnswers))
      .toEqual({
        clean: false,
        dirty: false,
        abort: false,
      });
    await queueBatch();
    await expect(batchPage.getByRole("checkbox")).toHaveCount(3);
    try {
      await batchPage.getByRole("checkbox", { name: "dirty", exact: true }).check();
    } catch (error) {
      console.error(
        "Trusted dialog reuse diagnostics:",
        await app.evaluate(() => ({
          trace: globalThis.dialogReuseTrace,
          answers: globalThis.batchAnswers,
          pending: Boolean(globalThis.testConfirmation.pending),
        })),
      );
      throw error;
    }
    await expect(
      batchPage.getByRole("button", { name: "Discard changes and remove selected" }),
    ).toBeVisible();
    await app.evaluate(() => globalThis.batchAbort.abort());
    await expect(batchPage.getByRole("checkbox")).toHaveCount(2);
    await expect.poll(() => app.evaluate(() => globalThis.batchAnswers)).toEqual({ abort: false });
    await expect(batchPage.getByRole("checkbox", { name: "dirty", exact: true })).not.toBeChecked();
    await assertConfirmationFocus(
      app,
      batchPage,
      batchPage.getByRole("button", { name: "Decline" }),
    );
    await batchPage.getByRole("checkbox", { name: "dirty", exact: true }).check();
    await batchPage.getByRole("button", { name: "Discard changes and remove selected" }).click();
    await expect
      .poll(() => app.evaluate(() => globalThis.batchAnswers))
      .toEqual({
        abort: false,
        clean: false,
        dirty: true,
      });
    await queueBatch();
    await expect(batchPage.getByRole("checkbox")).toHaveCount(3);
    await batchPage.getByRole("button", { name: "Discard changes and remove all" }).click();
    await expect
      .poll(() => app.evaluate(() => globalThis.batchAnswers))
      .toEqual({
        clean: true,
        dirty: true,
        abort: true,
      });
    await app.evaluate(() => {
      globalThis.testAnswer = undefined;
      void globalThis.testConfirmation
        .request({
          title: "Accept test",
          accept: "Accept",
          changes: "?? changed.txt\0".repeat(80),
          sessions: [
            { id: "needs", name: "Needs attention", location: "repo", state: "needs_input" },
            { id: "failed", name: "Failed session", location: "repo", state: "failed" },
          ],
        })
        .then((answer) => {
          globalThis.testAnswer = answer;
        });
    });
    let acceptPage;
    await expect
      .poll(async () => {
        for (const page of app.windows())
          if (await page.getByRole("alertdialog", { name: "Accept test" }).count()) {
            acceptPage = page;
            return true;
          }
        return false;
      })
      .toBe(true);
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    await expect
      .poll(() =>
        acceptPage
          .locator(".confirmation-content")
          .evaluate((element) => element.scrollHeight > element.clientHeight),
      )
      .toBe(true);
    const { AxeBuilder } = require("@axe-core/playwright");
    const longScan = await new AxeBuilder({ page: acceptPage }).setLegacyMode().analyze();
    assert.deepEqual(longScan.violations, []);
    await assertConfirmationFocus(
      app,
      acceptPage,
      acceptPage.getByRole("button", { name: "Cancel" }),
    );
    await acceptPage.keyboard.press("Tab");
    await acceptPage.keyboard.press("Tab");
    await assertConfirmationFocus(
      app,
      acceptPage,
      acceptPage.getByRole("region", { name: "Details" }),
    );
    const cues = await acceptPage.evaluate(() => ({
      failed: getComputedStyle(document.querySelector('[data-state="failed"]')).borderRadius,
      attention: getComputedStyle(document.querySelector('[data-state="needs_input"]')).boxShadow,
    }));
    assert.equal(cues.failed, "0px");
    assert.notEqual(cues.attention, "none");
    await acceptPage.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await expect.poll(() => app.evaluate(() => globalThis.testAnswer)).toBe(true);
  } finally {
    await app.evaluate(() => globalThis.testConfirmation.dispose());
  }
  await app.evaluate(({ app }) => app.quit());
  await expect(dialog.getByRole("alertdialog")).toBeVisible();
  // Chromium can render the hidden card before main shows its native window.
  // Main enables the commit button only after presenting the card.
  await expect(dialog.getByRole("button", { name: "Stop all and quit" })).toBeEnabled();
  const dialogPid = await app.evaluate(({ BrowserWindow, dialog }) => {
    const contents = BrowserWindow.getAllWindows().find(
      (w) => w.isVisible() && w.webContents.getURL() === "app://confirmation/confirmation.html",
    ).webContents;
    globalThis.confirmationCrash = null;
    globalThis.confirmationError = null;
    const showMessageBox = dialog.showMessageBox;
    dialog.showMessageBox = (_parent, { message, detail }) => {
      globalThis.confirmationError = { message, detail };
      dialog.showMessageBox = showMessageBox;
      return Promise.resolve({ response: 0 });
    };
    contents.prependOnceListener("render-process-gone", (_event, details) => {
      globalThis.confirmationCrash = details.reason;
    });
    return contents.getOSProcessId();
  });
  assert.ok(Number.isInteger(dialogPid) && dialogPid > 0, "Trusted renderer PID must be valid");
  // Unlike a renderer-directed crash request, this also kills an unresponsive renderer.
  // Target only this fixture's trusted process and wait for main to observe its loss.
  process.kill(dialogPid, "SIGKILL");
  await expect
    .poll(() => app.evaluate(() => globalThis.confirmationCrash))
    .toMatch(/^(crashed|killed)$/);
  await expect
    .poll(() => app.evaluate(() => globalThis.confirmationError))
    .toEqual({
      message: "Unable to quit Foom",
      detail: "The quit confirmation could not be shown. Please try again.",
    });
  await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
  await app.evaluate(({ app }) => app.quit());
  dialog = await confirmationPage(app);
  await expect(dialog.getByRole("alertdialog")).toBeVisible();
  await quitAndWait(app, async () => {
    await dialog.getByRole("button", { name: "Stop all and quit" }).click();
  });
});

test("removal review updates one live dialog as delayed requests arrive and expire", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  await boardPage(app);
  await app.evaluate(({ BrowserWindow, session }, mainModule) => {
    const load = process.getBuiltinModule("node:module").createRequire(mainModule);
    const { TrustedDialog } = load(mainModule);
    const { resolveInterfaceTheme } = load("../../shared/interface-themes.js");
    const parent = BrowserWindow.getAllWindows().find(
      (w) => w.webContents.getURL() === "app://bundle/index.html",
    );
    globalThis.removalTheme = "eclipse-light";
    globalThis.removalDialog = new TrustedDialog(
      parent,
      session.fromPartition("confirmation"),
      () => resolveInterfaceTheme(globalThis.removalTheme, false),
    );
    globalThis.removalAnswers = {};
    globalThis.removalAborts = {};
    globalThis.queueRemoval = (id, group = "actor") => {
      const abort = new AbortController();
      globalThis.removalAborts[id] = abort;
      void globalThis.removalDialog
        .request(
          {
            title: "Remove worktrees?",
            accept: "Approve all",
            removal: { group, item: { id, branch: id, path: `/trees/${id}`, changes: "" } },
          },
          abort.signal,
        )
        .then((answer) => {
          globalThis.removalAnswers[id] = answer;
        });
    };
    globalThis.queueRemoval("one");
  }, path.resolve("build/main/confirmations/trusted-dialog.js"));
  try {
    let page;
    await expect
      .poll(async () => {
        for (const candidate of app.windows()) {
          if (
            await candidate
              .getByRole("alertdialog", { name: "Remove worktree?", exact: true })
              .count()
          ) {
            page = candidate;
            return true;
          }
        }
        return false;
      })
      .toBe(true);
    await assertConfirmationFocus(
      app,
      page,
      page.getByRole("button", { name: "Cancel", exact: true }),
    );
    await expect(page.getByRole("button", { name: "Remove worktree", exact: true })).toBeEnabled();
    for (const theme of ["light", "dark"]) {
      await app.evaluate((_, theme) => {
        globalThis.removalTheme = `eclipse-${theme}`;
        globalThis.removalDialog.refresh();
      }, theme);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(theme);
      await page.screenshot({ path: evidencePath(`929-single-${theme}.png`) });
    }
    const stale = await app.evaluate(() => globalThis.removalDialog.pending.id);
    await app.evaluate(() => globalThis.queueRemoval("two"));
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    await page.getByRole("checkbox", { name: "one", exact: true }).check();
    await app.evaluate(() => {
      for (const id of ["three", "four", "five", "six"]) globalThis.queueRemoval(id);
    });
    await expect(page.getByRole("checkbox")).toHaveCount(6);
    await expect(page.getByRole("alertdialog")).toHaveCount(1);
    await expect(page.getByRole("checkbox", { name: "one", exact: true })).not.toBeChecked();
    await page.evaluate((id) => window.confirmation.answer(id, ["one", "two"]), stale);
    await expect.poll(() => app.evaluate(() => globalThis.removalAnswers)).toEqual({});
    for (const theme of ["light", "dark"]) {
      await app.evaluate((_, theme) => {
        globalThis.removalTheme = `eclipse-${theme}`;
        globalThis.removalDialog.refresh();
      }, theme);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(theme);
      await page.screenshot({ path: evidencePath(`929-multi-${theme}.png`) });
    }
    await app.evaluate(() => globalThis.removalAborts.two.abort());
    await expect(page.getByRole("checkbox")).toHaveCount(5);
    await expect.poll(() => app.evaluate(() => globalThis.removalAnswers)).toEqual({ two: false });
    await page.getByRole("button", { name: "Approve all", exact: true }).click();
    await expect
      .poll(() => app.evaluate(() => globalThis.removalAnswers))
      .toEqual({
        one: true,
        two: false,
        three: true,
        four: true,
        five: true,
        six: true,
      });
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    // Expire a whole queued batch while another actor's review owns the window.
    await app.evaluate(() => {
      globalThis.queueRemoval("front", "front");
      globalThis.queueRemoval("expired-one", "expired");
      globalThis.queueRemoval("expired-two", "expired");
      globalThis.queueRemoval("next", "next");
    });
    await expect(
      page.getByRole("heading", { name: "Remove worktree?", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".subject")).toHaveText("front");
    await app.evaluate(() => {
      globalThis.removalAborts["expired-one"].abort();
      globalThis.removalAborts["expired-two"].abort();
      globalThis.queueRemoval("fresh-one", "expired");
      globalThis.queueRemoval("fresh-two", "expired");
    });
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator(".subject")).toHaveText("next");
    await page.getByRole("button", { name: "Remove worktree", exact: true }).click();
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    await expect(page.getByRole("checkbox", { name: "fresh-one", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Decline", exact: true }).click();
    await expect
      .poll(() => app.evaluate(() => globalThis.removalAnswers))
      .toMatchObject({
        front: false,
        "expired-one": false,
        "expired-two": false,
        next: true,
        "fresh-one": false,
        "fresh-two": false,
      });
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    // Expire the displayed generation, then immediately start a new generation.
    await app.evaluate(() => {
      globalThis.queueRemoval("old-one", "old");
      globalThis.queueRemoval("old-two", "old");
    });
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    const expiredId = await app.evaluate(() => globalThis.removalDialog.pending.id);
    await app.evaluate(() => {
      globalThis.removalAborts["old-one"].abort();
      globalThis.removalAborts["old-two"].abort();
      globalThis.queueRemoval("new-one", "old");
      globalThis.queueRemoval("new-two", "old");
    });
    await expect(page.getByRole("checkbox", { name: "new-one", exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    await page.evaluate((id) => window.confirmation.answer(id, ["old-one", "old-two"]), expiredId);
    await page.getByRole("button", { name: "Approve all", exact: true }).click();
    await expect
      .poll(() => app.evaluate(() => globalThis.removalAnswers))
      .toMatchObject({
        "old-one": false,
        "old-two": false,
        "new-one": true,
        "new-two": true,
      });
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  } finally {
    await app.evaluate(() => globalThis.removalDialog.dispose());
    await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
  }
});

// Keep presentation and completion independently gated to reproduce a stale host
// callback: automatic removal settles while an earlier review is still outstanding.
for (const queued of [false, true]) {
  test(`settled automatic orchestrator removals withdraw ${queued ? "queued" : "visible"} confirmations`, {
    timeout: deadline(60_000),
  }, async (context) => {
    const root = await require("node:fs/promises").realpath(
      await mkdtemp(path.join(tmpdir(), "foom-settled-removal-")),
    );
    removeAfterApps(context, root);
    const repo = path.join(root, "repo");
    await mkdir(repo);
    const git = (...args) =>
      isolatedGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd: repo,
      });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("clone", "--bare", repo, path.join(root, "remote.git"));
    git("remote", "add", "origin", path.join(root, "remote.git"));
    const app = await launchApp(context, { fixture: "empty-board" });
    const board = await boardPage(app);
    await app.evaluate(({ app, dialog }, repo) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { Workspace } = load("./build/main/workspace/workspace.js");
      const snapshot = Workspace.prototype.snapshot;
      Workspace.prototype.snapshot = function (...args) {
        globalThis.settledOwner = this.owner;
        return snapshot.apply(this, args);
      };
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repo] });
    }, repo);
    await board.evaluate(() => window.desktop.addRepository());
    await board.evaluate(() => window.desktop.workspace());
    await app.evaluate(
      ({ app, BrowserWindow, session }, { queued, repository }) => {
        const load = process
          .getBuiltinModule("node:module")
          .createRequire(app.getAppPath() + "/package.json");
        const { TrustedDialog } = load("./build/main/confirmations/trusted-dialog.js");
        const { Orchestration } = load("./build/main/control/orchestration.js");
        const { Operations } = load("./build/main/control/operations.js");
        const { ControlService } = load("./build/main/control/service.js");
        const { resolveInterfaceTheme } = load("./build/shared/interface-themes.js");
        const parent = BrowserWindow.getAllWindows().find(
          (w) => w.webContents.getURL() === "app://bundle/index.html",
        );
        globalThis.settledTheme = "eclipse-light";
        const dialog = new TrustedDialog(parent, session.fromPartition("confirmation"), () =>
          resolveInterfaceTheme(globalThis.settledTheme, false),
        );
        globalThis.settledDialog = dialog;
        const owner = globalThis.settledOwner;
        owner.cleanup.configure(true);
        const host = {
          terminals: () => [
            {
              id: "parent",
              repository,
              worktree: repository,
              branch: "main",
              kind: "agent",
              agent: "claude",
              state: null,
            },
          ],
          createWorktree: async (_repo, branch) => {
            const tree = await owner.deps.worktrees.createWorktree(repository, branch);
            globalThis.settledCheckouts[branch] = tree.path;
            return {
              ...tree,
              identity: await owner.deps.worktrees.launchIdentity(repository, tree.path),
            };
          },
          dialog: (content, signal) => dialog.request(content, signal),
          changed: () => {},
          remove: async (_repo, tree, identity, confirm, revalidate) => {
            // The fixture models an outstanding review before automatic eligibility
            // completes. No production consent or deletion guard is bypassed.
            const review = confirm(tree, "").catch(() => false);
            await new Promise((resolve) => {
              globalThis.settledReleases[tree] = resolve;
            });
            revalidate();
            void review;
            try {
              return await owner.cleanup.removeOwnedTree(
                repository,
                tree,
                identity,
                confirm,
                revalidate,
              );
            } catch (error) {
              globalThis.settledFailures[tree] = {
                message: error.message,
                code: error.code,
                killed: error.killed,
                signal: error.signal,
              };
              throw error;
            }
          },
        };
        const orchestration = new Orchestration(host);
        let service;
        const operations = new Operations(
          async () => {},
          (actor) => service.assertActive(actor),
        );
        service = new ControlService(operations, host.terminals, orchestration);
        const slot = orchestration.reserve(repository);
        const grant = service.prepare(repository, repository, "orchestrator");
        grant.bind("parent");
        slot.bind("parent");
        const actor = service.authenticate(grant.env.FOOM_CONTROL_TOKEN);
        globalThis.settledCall = (method, params) =>
          service.call(actor, { version: 1, instanceId: service.instanceId, method, params });
        globalThis.settledReleases = {};
        globalThis.settledCheckouts = {};
        globalThis.settledFailures = {};
        globalThis.settledCleanup = () => {
          dialog.dispose();
          grant.dispose();
        };
        if (queued) void dialog.request({ title: "Unrelated decision", accept: "Allow" });
      },
      { queued, repository: repo },
    );
    try {
      const trees = [];
      for (const branch of ["merged-one", "merged-two"]) {
        const tree = await app.evaluate(
          (_, branch) =>
            globalThis.settledCall("create_worktree", { branch, idempotencyKey: branch }),
          branch,
        );
        trees.push(tree.resultId);
        await app.evaluate(
          (_, worktreeId) =>
            globalThis.settledCall("remove_worktree", { worktreeId, idempotencyKey: worktreeId }),
          tree.resultId,
        );
      }
      let page;
      await expect
        .poll(async () => {
          for (const candidate of app.windows()) {
            if (
              await candidate
                .getByRole("alertdialog", {
                  name: queued ? "Unrelated decision" : "Remove worktrees?",
                  exact: true,
                })
                .count()
            ) {
              page = candidate;
              return true;
            }
          }
          return false;
        })
        .toBe(true);
      if (!queued) await expect(page.getByRole("checkbox")).toHaveCount(2);
      await app.evaluate(() => {
        for (const release of Object.values(globalThis.settledReleases)) release();
      });
      for (const worktreeId of trees) {
        let operation;
        await expect
          .poll(async () => {
            operation = await app.evaluate(
              (_, idempotencyKey) => globalThis.settledCall("operation_status", { idempotencyKey }),
              worktreeId,
            );
            return operation.status !== "pending_confirmation" && operation.status !== "running";
          })
          .toBe(true);
        if (operation.status !== "succeeded") {
          const failures = await app.evaluate(() => globalThis.settledFailures);
          context.diagnostic(`Settled removal refusal: ${JSON.stringify({ operation, failures })}`);
        }
        assert.equal(operation.status, "succeeded");
      }
      assert.equal(
        git("worktree", "list", "--porcelain")
          .toString()
          .match(/^worktree /gm)?.length,
        1,
      );
      for (const branch of ["merged-one", "merged-two"]) {
        const checkout = await app.evaluate(
          (_, branch) => globalThis.settledCheckouts[branch],
          branch,
        );
        git("show-ref", "--verify", `refs/heads/${branch}`);
        await assert.rejects(lstat(checkout), { code: "ENOENT" });
      }
      if (queued) await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
      await expect
        .poll(() => app.evaluate(() => globalThis.settledDialog.pending === undefined))
        .toBe(true);
      for (const theme of ["light", "dark"]) {
        await evaluateSettings(
          board,
          (theme) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${theme}` }),
          theme,
        );
        await expect
          .poll(() => board.evaluate(() => document.documentElement.style.colorScheme))
          .toBe(theme);
        await board.screenshot({
          path: evidencePath(`1016-after-${queued ? "queued" : "visible"}-${theme}.png`),
        });
      }
    } finally {
      await app.evaluate(() => globalThis.settledCleanup());
    }
  });
}

test("config file agent arguments require trusted Allow before a fake Codex launch", {
  timeout: deadline(60_000),
}, async (context) => {
  const { chmod, copyFile, readdir } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-config-arguments-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const output = path.join(root, "argv.json");
  await Promise.all([bin, home, repo].map((directory) => mkdir(directory)));
  for (const agent of ["claude", "codex", "agy"]) {
    const executable = path.join(bin, process.platform === "win32" ? `${agent}.exe` : agent);
    await copyFile(process.execPath, executable);
    await chmod(executable, 0o755);
  }
  isolatedGit(["init", "-q", "-b", "main"], { cwd: repo });
  isolatedGit(
    [
      "-c",
      "user.name=Foom",
      "-c",
      "user.email=foom@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: repo },
  );
  const app = await launchApp(context, {
    fixture: "agent",
    env: { HOME: home, PATH: bin, TEST_ARGV: output },
  });
  const page = await boardPage(app);
  await app.evaluate(({ dialog }, repo) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repo] });
  }, repo);
  const repository = await page.evaluate(() => window.desktop.addRepository());
  assert.ok(repository);
  let settings = await openSettingsScreen(page, "config");
  const sections = () => settings.getByRole("navigation", { name: "Settings sections" });
  await sections().getByRole("button", { name: "Foom config", exact: true }).click();
  const file = path.join(home, ".foom/config/settings.json");
  const original = await readFile(file, "utf8");
  const approvalBypass = ["-c", 'profiles.fixture={approval_policy="never"}'];
  const args = [
    "--eval",
    `const publish = ${publishFixtureRecord.toString().replaceAll("\n", " ")}; publish(process.env.TEST_ARGV, JSON.stringify([...process.execArgv, ...process.argv.slice(1)])); process.stdin.resume()`,
    "fixture",
    ...approvalBypass,
  ];
  const proposal = JSON.stringify({
    ...JSON.parse(original),
    agentArguments: { claude: [], codex: args, agy: [] },
  });
  const banner = () => settings.getByRole("region", { name: "Change waiting for approval" });
  await writeFile(file, proposal);
  await expect(banner()).toContainText("change Codex launch arguments");
  assert.equal(
    (await page.evaluate(() => window.desktop.setupState())).settings.agentArguments.codex,
    undefined,
  );
  await banner().getByRole("button", { name: "Keep it on" }).click();
  await expect(banner()).toHaveCount(0);
  assert.equal(await readFile(file, "utf8"), original);
  await writeFile(file, proposal);
  await expect(banner()).toBeVisible();
  await banner().getByRole("button", { name: "Allow", exact: true }).click();
  let disclosure = await confirmationPage(app, "Allow agent launch arguments?");
  await expect(disclosure.getByRole("alertdialog")).toHaveAccessibleName(
    "Allow agent launch arguments?",
  );
  await expect(disclosure.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(disclosure.getByRole("alertdialog")).toContainText("Codex before");
  await expect(disclosure.getByRole("alertdialog")).toContainText("Codex after");
  const argumentLines = (label) =>
    disclosure
      .locator(".section")
      .filter({ has: disclosure.getByRole("heading", { name: label, exact: true }) })
      .locator(".argument-lines code");
  assert.deepEqual(await argumentLines("Codex after").allTextContents(), args);
  await expect(argumentLines("Codex bypass")).toHaveText(approvalBypass);
  await disclosure.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(banner()).toHaveCount(0);
  assert.deepEqual(
    (await page.evaluate(() => window.desktop.setupState())).settings.agentArguments.codex,
    args,
  );
  await closeSettingsScreen(settings);
  await page.evaluate(
    (repo) =>
      window.desktop.sidebarCommand({
        kind: "launch",
        repository: repo,
        worktree: repo,
        run: "codex",
      }),
    repository.path,
  );
  await expect
    .poll(async () => {
      try {
        return JSON.parse(await readFile(output, "utf8"));
      } catch {
        return null;
      }
    })
    .toEqual(args);
  // Existing sessions retain their arguments; a removal is held too.
  settings = await openSettingsScreen(page, "config");
  await sections().getByRole("button", { name: "Foom config", exact: true }).click();
  const approved = await readFile(file, "utf8");
  await writeFile(file, original);
  await expect(banner()).toContainText("change Codex launch arguments");
  await banner().getByRole("button", { name: "Keep it on" }).click();
  await expect(banner()).toHaveCount(0);
  assert.equal(await readFile(file, "utf8"), approved);
  const bypass = "--dangerously-bypass-approvals-and-sandbox";
  await writeFile(
    file,
    JSON.stringify({
      ...JSON.parse(approved),
      agentArguments: { claude: [], codex: [...args, bypass], agy: [] },
    }),
  );
  await expect(banner()).toBeVisible();
  await banner().getByRole("button", { name: "Allow", exact: true }).click();
  disclosure = await confirmationPage(app, "Allow agent launch arguments?");
  await expect(disclosure.getByRole("alertdialog")).toHaveAccessibleName(
    "Allow agent launch arguments?",
  );
  await expect(disclosure.getByRole("alertdialog")).toContainText("Codex bypass");
  await expect(argumentLines("Codex bypass")).toHaveText([...approvalBypass, bypass]);
  await assertAccessible(disclosure);
  await disclosure.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(banner()).toHaveCount(0);
  assert.equal(
    (await page.evaluate(() => window.desktop.setupState())).settings.agentBypassAcknowledged.codex,
    true,
  );
  // Saving defaults from the card retains the prior main-owned bypass acknowledgement.
  await sections().getByRole("button", { name: "Agents", exact: true }).click();
  const input = settings.getByLabel("Codex default arguments");
  await expect(input).toBeVisible();
  await input.fill([...args, bypass, "--model", "fixture"].join("\n"));
  await settings.getByRole("heading", { name: "Agents", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.desktop.setupState())).settings.agentArguments.codex,
    )
    .toEqual([...args, bypass, "--model", "fixture"]);
  await expect(disclosure.getByRole("alertdialog")).toHaveCount(0);
  for (const name of [".claude", ".codex", ".gemini"])
    assert.ok(!(await readdir(home)).includes(name));
});

test("trusted confirmations keep their first shown bounds while the parent is static", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  await boardPage(app);
  await app.evaluate(({ BrowserWindow, ipcMain }, mainModule) => {
    const load = process.getBuiltinModule("node:module").createRequire(mainModule);
    const { TrustedDialog } = load(mainModule);
    const request = TrustedDialog.prototype.requestOutcome;
    TrustedDialog.prototype.requestOutcome = function (...args) {
      globalThis.placementDialog = this;
      return request.apply(this, args);
    };
    globalThis.placementTrace = [];
    const child = BrowserWindow.getAllWindows().find(
      (w) => w.webContents.getURL() === "app://confirmation/confirmation.html",
    );
    const parent = child.getParentWindow();
    const record = (kind, size) =>
      globalThis.placementTrace.push({
        kind,
        size,
        time: Date.now(),
        bounds: child.getBounds(),
        parent: parent.getContentBounds(),
        visible: child.isVisible(),
      });
    globalThis.recordPlacement = record;
    record("initial");
    ipcMain.prependListener("confirmation:size", (event, size) => {
      if (event.sender === child.webContents) record("size", size);
    });
    const setBounds = child.setBounds.bind(child);
    child.setBounds = (...args) => {
      setBounds(...args);
      record("setBounds");
    };
    for (const event of ["show", "resize", "move", "focus"]) child.on(event, () => record(event));
  }, path.resolve("build/main/confirmations/trusted-dialog.js"));
  const traces = [];
  for (const kind of ["quit", "disclosure"]) {
    if (kind !== "quit")
      await app.evaluate(() => {
        globalThis.placementTrace.length = 0;
      });
    if (kind === "quit") await app.evaluate(({ app }) => app.quit());
    else
      await app.evaluate(() => {
        void globalThis.placementDialog.request({
          title: "Allow access?",
          accept: "Allow",
          glyph: "shield",
          detail:
            "Review this permission disclosure before allowing access to the selected repository. ".repeat(
              4,
            ),
        });
      });
    const dialog = await confirmationPage(app);
    await expect(dialog.getByRole("alertdialog")).toBeVisible();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find(
              (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
            )
            .isVisible(),
        ),
      )
      .toBe(true);
    // Elapsed time is the behavior under test: include the one-second recovery check.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    traces.push({
      kind,
      events: await app.evaluate(() => {
        globalThis.recordPlacement("after-recovery");
        return globalThis.placementTrace;
      }),
    });
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
  await mkdir("test-results", { recursive: true });
  await writeFile("test-results/confirmation-placement.json", JSON.stringify(traces, null, 2));
  for (const { events } of traces) {
    const first = events.findIndex((event) => event.kind === "show");
    assert.ok(first >= 0, "Must observe first native show");
    for (const event of events.slice(first)) {
      assert.deepEqual(event.parent, events[first].parent, "Parent must remain static");
      assert.deepEqual(event.bounds, events[first].bounds);
    }
  }
});

// Use the production main-only dialog API with a harmless action so approval
// leaves the shell alive. No renderer capability is added for these fixtures.
async function focusRestoreDialog(app) {
  const mainModule = path.resolve("build/main/confirmations/trusted-dialog.js");
  await app.evaluate(({ BrowserWindow, session }, mainModule) => {
    const load = process.getBuiltinModule("node:module").createRequire(mainModule);
    const { TrustedDialog } = load(mainModule);
    const { resolveInterfaceTheme } = load("../../shared/interface-themes.js");
    const parent = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    globalThis.focusRestoreDialog = new TrustedDialog(
      parent,
      session.fromPartition("confirmation"),
      () => resolveInterfaceTheme("follow", false),
    );
  }, mainModule);
}
async function escapeFocusedConfirmation(app) {
  // CDP keyboard.press sends key-up to its original page even after key-down
  // dismisses it. Follow native focus, as the terminal typing assertions do.
  await app.evaluate(({ webContents }) => {
    const contents = webContents.getFocusedWebContents();
    if (!contents || contents.getURL() !== "app://confirmation/confirmation.html")
      throw Error("The trusted confirmation must own native keyboard focus");
    contents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    contents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  });
}
async function requestFocusRestore(app) {
  await app.evaluate(() => {
    globalThis.focusRestoreAbort = new AbortController();
    globalThis.focusRestoreAnswer = undefined;
    void globalThis.focusRestoreDialog
      .request(
        { title: "Focus restoration", accept: "Approve" },
        globalThis.focusRestoreAbort.signal,
      )
      .then((answer) => {
        globalThis.focusRestoreAnswer = answer;
      });
  });
  let page;
  await expect
    .poll(async () => {
      for (const candidate of app.windows()) {
        if (await candidate.getByRole("alertdialog", { name: "Focus restoration" }).count()) {
          page = candidate;
          return true;
        }
      }
      return false;
    })
    .toBe(true);
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
  await assertConfirmationFocus(
    app,
    page,
    page.getByRole("button", { name: "Cancel", exact: true }),
  );
  return page;
}

test("modal dismissal restores the same terminal input for cancel, approve, Escape, abort and Settings", async (context) => {
  const { typeIntoFocusedContents } = require("./preview-fixture.js");
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const id = await board.evaluate(async () => (await window.desktop.workspace()).terminals[0].id);
  await board.locator(".xterm-helper-textarea").focus();
  await focusRestoreDialog(app);
  try {
    for (const action of ["Cancel", "Approve", "Escape", "abort"]) {
      const dialog = await requestFocusRestore(app);
      if (action === "abort") await app.evaluate(() => globalThis.focusRestoreAbort.abort());
      else if (action === "Escape") await escapeFocusedConfirmation(app);
      else await dialog.getByRole("button", { name: action, exact: true }).click();
      await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
      await expect
        .poll(() => app.evaluate(() => globalThis.focusRestoreAnswer))
        .toBe(action === "Approve");
      await expect(board.locator(".xterm-helper-textarea")).toBeFocused();
      await expect
        .poll(() =>
          app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL()),
        )
        .toBe("app://bundle/index.html");
      const text = `focus${action.toLowerCase()}`;
      await typeIntoFocusedContents(app, text);
      await expect
        .poll(async () => (await board.evaluate((id) => window.desktop.tail(id, 30), id)).join(""))
        .toContain(text);
    }
    await board.evaluate(() => window.desktop.appMenu.execute("about"));
    const about = board.getByRole("dialog", { name: "About Foom" });
    await expect(about).toBeVisible();
    // Visibility can precede the native focus handoff from the confirmation
    // window. Native dialog cancellation needs the board to own keyboard input.
    await expect.poll(() => board.evaluate(() => document.hasFocus())).toBe(true);
    await expect
      .poll(() => about.evaluate((dialog) => dialog.contains(document.activeElement)))
      .toBe(true);
    await app.evaluate(({ webContents }) => {
      const contents = webContents.getFocusedWebContents();
      if (!contents || contents.getURL() !== "app://bundle/index.html")
        throw Error("The About dialog must own native keyboard focus");
      contents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      contents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    });
    await expect(board.getByRole("dialog", { name: "About Foom" })).toHaveCount(0);
    await expect(board.locator(".xterm-helper-textarea")).toBeFocused();
    await typeIntoFocusedContents(app, "aboutrestored");
    await expect
      .poll(async () => (await board.evaluate((id) => window.desktop.tail(id, 30), id)).join(""))
      .toContain("aboutrestored");
    await board.evaluate(() => window.desktop.appMenu.execute("settings"));
    const settings = await waitForSettingsScreen(board);
    await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeFocused();
    await escapeSettingsScreen(settings);
    await expect(board.locator(".xterm-helper-textarea")).toBeFocused();
    await typeIntoFocusedContents(app, "settingsrestored");
    await expect
      .poll(async () => (await board.evaluate((id) => window.desktop.tail(id, 30), id)).join(""))
      .toContain("settingsrestored");
    await board.evaluate(() => {
      window.closedFocusTrace = [];
      const record = (kind, target = document.activeElement) => {
        window.closedFocusTrace.push({
          kind,
          time: performance.now(),
          tag: target instanceof Element ? target.tagName : null,
          className: target instanceof Element ? target.getAttribute("class") : null,
          active: document.activeElement?.tagName,
          focused: document.hasFocus(),
          scrim: Boolean(document.querySelector(".board-confirmation-scrim")),
        });
        if (window.closedFocusTrace.length > 32) window.closedFocusTrace.shift();
      };
      const entered = (event) => record("focusin", event.target);
      const left = (event) => record("focusout", event.target);
      document.addEventListener("focusin", entered);
      document.addEventListener("focusout", left);
      const focus = HTMLElement.prototype.focus;
      HTMLElement.prototype.focus = function (...args) {
        record("focus-attempt", this);
        return focus.apply(this, args);
      };
      const off = window.desktop.confirmations.onScrim((visible) => record(`scrim:${visible}`));
      window.stopClosedFocusTrace = () => {
        off();
        document.removeEventListener("focusin", entered);
        document.removeEventListener("focusout", left);
        HTMLElement.prototype.focus = focus;
      };
    });
    await requestFocusRestore(app);
    await board.evaluate((id) => window.desktop.kill(id), id);
    await expect
      .poll(() =>
        board.evaluate(
          async (id) =>
            (await window.desktop.workspace()).terminals.some((terminal) => terminal.id === id),
          id,
        ),
      )
      .toBe(false);
    await expect(board.locator(".xterm-helper-textarea")).toBeHidden();
    // With no remaining sessions the compact rail has no row or visible wordmark.
    await board.evaluate(() => window.desktop.appMenu.execute("toggle-sidebar"));
    await expect(board.locator(".sidebar-shell")).toHaveAttribute("data-compact", "true");
    await escapeFocusedConfirmation(app);
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    try {
      await expect(board.getByRole("navigation", { name: "Terminal sidebar" })).toBeFocused();
    } catch (error) {
      console.error(
        "Closed-terminal focus diagnostics",
        JSON.stringify({
          document: await board.evaluate(() => ({
            focused: document.hasFocus(),
            tag: document.activeElement?.tagName,
            className: document.activeElement?.className,
            role: document.activeElement?.getAttribute("role"),
            trace: window.closedFocusTrace,
            sidebar: Array.from(document.querySelectorAll(".board-list"), (element) => ({
              connected: element.isConnected,
              inert: Boolean(element.closest("[inert]")),
              hidden: Boolean(element.closest("[hidden]")),
              display: getComputedStyle(element).display,
              visibility: getComputedStyle(element).visibility,
              width: element.getBoundingClientRect().width,
              height: element.getBoundingClientRect().height,
            })),
          })),
          windows: await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().map((window) => ({
              url: window.webContents.getURL(),
              focused: window.isFocused(),
              contentsFocused: window.webContents.isFocused(),
              enabled: window.isEnabled(),
              visible: window.isVisible(),
            })),
          ),
        }),
      );
      throw error;
    }
  } finally {
    await board.evaluate(() => window.stopClosedFocusTrace?.());
    await app.evaluate(() => globalThis.focusRestoreDialog.dispose());
  }
});

test("inactive agent confirmation dismissal preserves the other application's native focus", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  // Start both processes before raising consent: the existing reachability
  // guard must not compete with the second launch's native-readiness gate.
  const other = await launchApp(context, { fixture: "empty-board" });
  await app.evaluate(({ app, BrowserWindow }) => {
    if (process.platform === "darwin") app.focus({ steal: true });
    const board = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    board.focus();
    board.webContents.focus();
  });
  await focusRestoreDialog(app);
  try {
    await requestFocusRestore(app);
    // Another isolated application process is the native first responder.
    await other.evaluate(({ app, BrowserWindow }) => {
      if (process.platform === "darwin") app.focus({ steal: true });
      const board = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      board.focus();
      board.webContents.focus();
    });
    await expect
      .poll(() => app.evaluate(() => globalThis.focusRestoreDialog.window.isFocused()))
      .toBe(false);
    await app.evaluate(() => globalThis.focusRestoreAbort.abort());
    await expect.poll(() => app.evaluate(() => globalThis.focusRestoreAnswer)).toBe(false);
    await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
    await board.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.equal(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isFocused()),
      ),
      false,
    );
    assert.equal(
      await other.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isFocused()),
      ),
      true,
    );
  } finally {
    await app.evaluate(() => globalThis.focusRestoreDialog.dispose());
  }
});

test("user-started trusted confirmation stays pending during simulated app deactivation", {
  timeout: deadline(60_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const board = await boardPage(app);
  const dialog = await confirmationPage(app);
  await app.evaluate(({ app }) => app.quit());
  await expect(
    dialog.getByRole("button", { name: "Stop all and quit", exact: true }),
  ).toBeEnabled();
  await assertConfirmationFocus(
    app,
    dialog,
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  );
  // Allow the initial one-second native reachability check to succeed. The
  // elapsed interval is the policy under test, rather than a readiness wait.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await app.evaluate(({ BrowserWindow }) => {
    const dialog = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
    );
    const originals = {
      getFocusedWindow: BrowserWindow.getFocusedWindow,
      isFocused: dialog.isFocused,
      moveTop: dialog.moveTop,
      focus: dialog.focus,
    };
    globalThis.inactiveConfirmation = { originals, presentations: 0 };
    // An isolated Xvfb desktop has no other application. Simulate its native
    // focus observations while retaining real windows, geometry and IPC.
    BrowserWindow.getFocusedWindow = () => null;
    dialog.isFocused = () => false;
    dialog.moveTop = () => {
      globalThis.inactiveConfirmation.presentations++;
    };
    dialog.focus = () => {
      globalThis.inactiveConfirmation.presentations++;
    };
  });
  try {
    // Let independent native timers run throughout the inactive interval.
    await new Promise((resolve) => setTimeout(resolve, 35_000));
    assert.equal(await app.evaluate(() => globalThis.inactiveConfirmation.presentations), 0);
    await expect(board.locator(".board-confirmation-scrim")).toBeVisible();
    // Dialog locators require native focus in the harness. Observe availability
    // directly until the simulated external application relinquishes focus.
    assert.equal(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://confirmation/confirmation.html")
          .isVisible(),
      ),
      true,
    );
  } finally {
    await app.evaluate(({ app, BrowserWindow }) => {
      const dialog = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
      );
      const { originals } = globalThis.inactiveConfirmation;
      BrowserWindow.getFocusedWindow = originals.getFocusedWindow;
      dialog.isFocused = originals.isFocused;
      dialog.moveTop = originals.moveTop;
      dialog.focus = originals.focus;
      app.emit("browser-window-focus", {}, dialog);
      delete globalThis.inactiveConfirmation;
    });
  }
  await assertConfirmationFocus(
    app,
    dialog,
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  );
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(board.locator(".board-confirmation-scrim")).toHaveCount(0);
  assert.equal(app.process().exitCode, null, "Returning to Foom must not approve quit");
});
