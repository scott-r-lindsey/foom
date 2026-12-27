const { fixturePrompt } = require("./agent-isolation.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdir, writeFile } = require("node:fs/promises");
const { deadline, expect } = require("./test-policy.js");
const { evidencePath } = require("../helpers/evidence.js");
const { git } = require("../helpers/git.js");
const {
  evaluateSettings,
  assertAccessible,
  boardPage,
  confirmationPage,
  launchApp,
  launchCheckoutShell,
} = require("./harness.js");
const { pollPreviewContents, previewViewState } = require("./preview-fixture.js");
const { sizeTileBoard } = require("./tile-fixture.js");

async function newBoard(app, source) {
  const before = app.windows();
  await source.evaluate(() => window.desktop.appMenu.execute("new-window"));
  let board;
  await expect
    .poll(() => {
      board = app
        .windows()
        .find((page) => !before.includes(page) && page.url() === "app://bundle/index.html");
      return Boolean(board);
    })
    .toBe(true);
  await expect(board.locator(".tile-area")).toBeVisible();
  return board;
}
async function menuMove(page, tile, label) {
  await tile.getByRole("button", { name: /Tile \d+ menu/ }).click();
  await page.getByRole("menuitem", { name: "Move to window", exact: true }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

async function prepareMenuCapture(page) {
  const terminal = page.locator(".xterm-helper-textarea");
  await terminal.focus();
  const views = await page.evaluate(() => window.desktop.windows.snapshot());
  const id = views.find((view) => view.window === 0)?.id;
  assert.ok(id);
  const tail = () => page.evaluate(async (id) => (await window.desktop.tail(id, 5)).join("\n"), id);
  await expect.poll(tail).toMatch(fixturePrompt);
  await page.keyboard.type(
    process.platform === "win32"
      ? "function global:prompt { 'foom> ' }; Clear-Host"
      : "PS1='foom> '; printf '\\033[3J\\033[2J\\033[H'",
  );
  await page.keyboard.press("Enter");
  await expect.poll(tail).toMatch(/foom>\s*$/);
  await page.emulateMedia({ reducedMotion: "reduce" });
}

const waitForMenuFrame = (page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );

// Synthetic DOM gestures exercise the actual source and destination handlers.
// This deliberately makes payload reads throw; no native OS drag is claimed.
async function startDrag(page, selector) {
  await page.locator(selector).evaluate((element) => {
    const dataTransfer = new DataTransfer();
    Object.defineProperty(dataTransfer, "getData", {
      value: () => {
        throw new Error("Drag payload read");
      },
    });
    element.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
    );
  });
}
async function over(page, zone = "center", drop = false) {
  await page
    .locator(".terminal-tile")
    .first()
    .evaluate(
      (element, { zone, drop }) => {
        const bounds = element.getBoundingClientRect();
        const dataTransfer = new DataTransfer();
        dataTransfer.setData("text/plain", "untrusted external payload");
        Object.defineProperty(dataTransfer, "getData", {
          value: () => {
            throw new Error("Drag payload read");
          },
        });
        const options = {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientX:
            bounds.left + bounds.width * (zone === "left" ? 0.1 : zone === "right" ? 0.9 : 0.5),
          clientY: bounds.top + bounds.height * (zone === "up" ? 0.1 : zone === "down" ? 0.9 : 0.5),
        };
        element.dispatchEvent(new DragEvent("dragover", options));
        if (drop) element.dispatchEvent(new DragEvent("drop", options));
      },
      { zone, drop },
    );
}
async function dragMove(from, selector, to, zone = "center") {
  await startDrag(from, selector);
  await expect(to.locator(".board-home")).toHaveAttribute("data-dragging", "true");
  await over(to, zone);
  await expect(to.locator(".tile-drop-preview")).toBeVisible();
  await over(to, zone, true);
  await expect(to.locator(".tile-drop-preview")).toHaveCount(0);
}

test("abandoned tile drags clear both boards after Escape, source removal and an outside release", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const source = await boardPage(app);
  const destination = await newBoard(app, source);
  const title = source.locator(".tile-title");
  const sourceBoard = source.locator(".board-home");
  const targetBoard = destination.locator(".board-home");
  await expect(title).toBeVisible();

  const start = async () => {
    await destination.evaluate(() => {
      window.activeDragToken = new Promise((resolve) => {
        const off = window.desktop.windows.moves.onDrag((token) => {
          if (!token) return;
          off();
          resolve(token);
        });
      });
    });
    await startDrag(source, ".tile-title");
    await expect(sourceBoard).toHaveAttribute("data-dragging", "true");
    await expect(targetBoard).toHaveAttribute("data-dragging", "true");
    return destination.evaluate(() => window.activeDragToken);
  };
  const cleared = async (token) => {
    await expect(sourceBoard).toHaveAttribute("data-dragging", "false");
    await expect(targetBoard).toHaveAttribute("data-dragging", "false");
    await assert.rejects(
      destination.evaluate((token) => window.desktop.windows.moves.drop(token, null), token),
      /foom-error:operation-failed/,
    );
  };

  // No dragend is sent. Escape arrives outside React's board subtree.
  const escaped = await start();
  await source.evaluate(() => {
    document.activeElement.blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await cleared(escaped);

  // The native drag source can disappear before it has a chance to bubble dragend.
  const detached = await start();
  await source.evaluate(() => window.desktop.appMenu.execute("hide-session"));
  await expect(title).toHaveCount(0);
  await cleared(detached);
  await source.locator(".board-row[data-drag-session]").press("Enter");
  await expect(title).toBeVisible();

  const outside = await start();
  await source.evaluate(() =>
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 0, movementX: 1 })),
  );
  await cleared(outside);
  await source.getByRole("button", { name: "Tile 1 menu", exact: true }).press("Enter");
  await expect(source.getByRole("menuitem", { name: "Move to window", exact: true })).toBeVisible();
});

test("a passive third board cannot cancel a drag between two other boards", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const source = await boardPage(app);
  const destination = await newBoard(app, source);
  const passive = await newBoard(app, source);
  await startDrag(source, ".tile-title");
  await expect(passive.locator(".board-home")).toHaveAttribute("data-dragging", "true");
  await expect(destination.locator(".board-home")).toHaveAttribute("data-dragging", "true");
  await passive.evaluate(async () => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new PointerEvent("pointermove", { buttons: 0, movementX: 1 }));
    await window.desktop.windows.moves.list();
  });
  await over(destination);
  await expect(destination.locator(".tile-drop-preview")).toBeVisible();
  await over(destination, "center", true);
  await expect(destination.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await expect(source.locator('.terminal-tile[data-empty="false"]')).toHaveCount(0);
  await expect(passive.locator(".board-home")).toHaveAttribute("data-dragging", "false");
});

test("a Chromium cross-window tile drag survives the native window focus handoff", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const source = await boardPage(app);
  const destination = await newBoard(app, source);
  const sourceWindow = await app.browserWindow(source);
  const destinationWindow = await app.browserWindow(destination);
  const origin = await source.context().newCDPSession(source);
  const target = await destination.context().newCDPSession(destination);
  try {
    // Playwright keeps documents focused by default. Let the BrowserWindows
    // deliver the actual blur while Chromium's drag is held by CDP.
    await origin.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await target.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await sourceWindow.evaluate((window) => {
      window.focus();
      window.webContents.focus();
    });
    await expect.poll(() => source.evaluate(() => document.hasFocus())).toBe(true);
    await source.evaluate(() => {
      window.trustedDragStarted = false;
      window.blurredDuringDrag = false;
      document.addEventListener("dragstart", (event) => {
        window.trustedDragStarted = event.isTrusted;
      });
      window.addEventListener("blur", () => {
        if (window.trustedDragStarted) window.blurredDuringDrag = true;
      });
    });
    await destination.evaluate(() => {
      window.trustedDrop = false;
      document.addEventListener("drop", (event) => {
        window.trustedDrop = event.isTrusted;
      });
    });

    const from = await source.locator(".tile-title").boundingBox();
    const to = await destination.locator(".terminal-tile").first().boundingBox();
    assert.ok(from && to);
    const x = from.x + 10;
    const y = from.y + from.height / 2;
    await origin.send("Input.setInterceptDrags", { enabled: true });
    let data;
    origin.once("Input.dragIntercepted", (event) => {
      data = event.data;
    });
    await origin.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await origin.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await origin.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: x + 40,
      y: y + 10,
      button: "left",
      buttons: 1,
    });
    await expect.poll(() => Boolean(data)).toBe(true);
    await expect(destination.locator(".board-home")).toHaveAttribute("data-dragging", "true");

    await destinationWindow.evaluate((window) => {
      window.focus();
      window.webContents.focus();
    });
    await expect.poll(() => source.evaluate(() => window.blurredDuringDrag)).toBe(true);
    const point = { x: to.x + to.width / 2, y: to.y + to.height / 2, data };
    await target.send("Input.dispatchDragEvent", { type: "dragEnter", ...point });
    await target.send("Input.dispatchDragEvent", { type: "dragOver", ...point });
    await expect(destination.locator(".tile-drop-preview")).toBeVisible();
    await target.send("Input.dispatchDragEvent", { type: "drop", ...point });
    await expect.poll(() => destination.evaluate(() => window.trustedDrop)).toBe(true);
    await expect(destination.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
    await expect(source.locator(".board-home")).toHaveAttribute("data-dragging", "false");
  } finally {
    await origin.send("Input.cancelDragging").catch(() => {});
    await origin.detach();
    await target.detach();
    await sourceWindow.dispose();
    await destinationWindow.dispose();
  }
});

test("terminals move between boards through menus and token-backed sidebar/title drops", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const first = await boardPage(app);
  const second = await newBoard(app, first);
  const third = await newBoard(app, first);
  await sizeTileBoard(app, first, 1200, 800);
  await waitForMenuFrame(first);
  const labels = await first.evaluate(() => window.desktop.windows.moves.list());
  assert.equal(labels.length, 2);
  const original = (await first.evaluate(() => window.desktop.workspace())).terminals[0].id;
  const sourceLabel = (await second.evaluate(() => window.desktop.windows.moves.list()))[0].label;
  await mkdir("test-results/950-cross-window-drag", { recursive: true });
  for (const theme of ["eclipse-light", "eclipse-dark"]) {
    await evaluateSettings(
      first,
      (theme) => window.desktop.saveSetup({ interfaceTheme: theme }),
      theme,
    );
    await first.getByRole("button", { name: "Tile 1 menu", exact: true }).click();
    await first.getByRole("menuitem", { name: "Move to window", exact: true }).click();
    for (const destination of labels)
      await expect(
        first.getByRole("menuitem", { name: destination.label, exact: true }),
      ).toBeVisible();
    await first
      .getByRole("menu", { name: "Move to window", exact: true })
      .evaluate(async (menu) => {
        await Promise.all(
          menu
            .getAnimations({ subtree: true })
            .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
            .map((animation) => animation.finished.catch(() => {})),
        );
      });
    await first.screenshot({ path: `test-results/950-cross-window-drag/menu-${theme}.png` });
    await first.keyboard.press("Escape");
    await first.keyboard.press("Escape");
    await startDrag(first, ".tile-title");
    await expect(second.locator(".board-home")).toHaveAttribute("data-dragging", "true");
    await over(second);
    await expect(second.locator(".tile-drop-preview")).toBeVisible();
    await second.screenshot({ path: `test-results/950-cross-window-drag/drop-${theme}.png` });
    await first.locator(".tile-title").dispatchEvent("dragend");
    await expect(second.locator(".tile-drop-preview")).toHaveCount(0);
  }
  await first.getByRole("button", { name: "Tile 1 menu", exact: true }).click();
  const trigger = first.getByRole("menuitem", { name: "Move to window", exact: true });
  const picker = first.getByRole("menu", { name: "Move to window", exact: true });
  await trigger.hover();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  const choice = picker.getByRole("menuitem", { name: labels[0].label, exact: true });
  await expect(picker).toHaveClass(/row-submenu/);
  await expect(choice).toBeVisible();
  await trigger.click();
  await expect(picker).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(choice).toBeVisible();
  const neighbor = first.getByRole("menuitem", { name: "Move to new window", exact: true });
  const crossing = await neighbor.boundingBox();
  const target = await choice.boundingBox();
  assert.ok(crossing && target);
  // Cross the neighboring command on the diagonal approach to the flyout.
  await first.mouse.move(crossing.x + crossing.width / 4, crossing.y + crossing.height / 2, {
    steps: 10,
  });
  await expect(first.locator("button:hover").filter({ hasText: "Move to new window" })).toHaveCount(
    1,
  );
  await expect(choice).toBeVisible();
  await first.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 20 });
  await first.mouse.down();
  await first.mouse.up();
  await expect(second.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await expect(first.locator('.terminal-tile[data-empty="false"]')).toHaveCount(0);
  await dragMove(second, ".tile-title", first);
  await expect(first.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await expect(second.locator('.terminal-tile[data-empty="false"]')).toHaveCount(0);
  await dragMove(first, `[data-drag-session="${original}"]`, second);
  await expect(second.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await expect(first.locator('.terminal-tile[data-empty="false"]')).toHaveCount(0);
  const views = await second.evaluate(() => window.desktop.windows.snapshot());
  assert.deepEqual(
    views.filter((view) => view.id === original).map((view) => view.window),
    [0],
  );
  assert.equal(
    await first.evaluate(async (id) => {
      try {
        await window.desktop.attach(id);
        return "attached";
      } catch {
        return "rejected";
      }
    }, original),
    "rejected",
  );
  assert.equal(
    (await first.evaluate(() => window.desktop.workspace())).terminals.find(
      (row) => row.id === original,
    ).exited,
    false,
  );
  // An unregistered external gesture never highlights or changes an empty board.
  await over(third, "center", true);
  await expect(third.locator('.terminal-tile[data-empty="false"]')).toHaveCount(0);
  assert.equal(
    (await second.evaluate(() => window.desktop.windows.moves.list()))[0].label,
    sourceLabel,
  );
  await assertAccessible(first);
  await assertAccessible(second);
});

test("pioneer window names remain stable, reuse the lowest free name and show repository hints", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const first = await boardPage(app);
  const second = await newBoard(app, first);
  const list = (page) => page.evaluate(() => window.desktop.windows.moves.list());
  assert.deepEqual(
    (await list(first)).map(({ label, repositories }) => ({ label, repositories })),
    [{ label: "Lovelace", repositories: [] }],
  );
  await expect
    .poll(async () => (await list(second))[0])
    .toMatchObject({
      label: "Turing",
      repositories: ["shell-fixture"],
    });
  await menuMove(first, first.locator('.terminal-tile[data-empty="false"]'), "Lovelace");
  await expect(second.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await expect.poll(async () => (await list(first))[0].repositories).toEqual(["shell-fixture"]);

  await first.evaluate(() => window.desktop.appMenu.execute("close-window"));
  await expect.poll(() => first.isClosed()).toBe(true);
  const replacement = await newBoard(app, second);
  assert.equal((await list(second))[0].label, "Turing");
  assert.equal((await list(replacement))[0].label, "Lovelace");
  const third = await newBoard(app, replacement);
  await third.getByRole("button", { name: "Actions for Main checkout", exact: true }).click();
  await third.getByRole("menuitem", { name: /^Shell \(/ }).click();
  await expect(third.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await expect
    .poll(async () => (await list(third)).find(({ label }) => label === "Lovelace")?.repositories)
    .toEqual(["shell-fixture"]);
  await sizeTileBoard(app, third, 1200, 800);
  if (process.env.FOOM_SCREENSHOTS === "1") await prepareMenuCapture(third);
  for (const base of ["light", "dark"]) {
    await evaluateSettings(
      third,
      (base) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${base}` }),
      base,
    );
    await expect(third.locator("html")).toHaveCSS("color-scheme", base);
    await third.getByRole("button", { name: "Tile 1 menu", exact: true }).click();
    await third.getByRole("menuitem", { name: "Move to window", exact: true }).click();
    await expect(
      third.getByRole("menuitem", { name: "Lovelace · shell-fixture", exact: true }),
    ).toBeVisible();
    await expect(third.getByRole("menuitem", { name: "Turing", exact: true })).toBeVisible();
    if (process.env.FOOM_SCREENSHOTS === "1" && base === "light")
      await third.screenshot({
        path: evidencePath(`screenshots-1370/move-to-window-${base}.png`),
        animations: "disabled",
      });
    await third.keyboard.press("Escape");
    await third.keyboard.press("Escape");
  }
});

test("opening the window picker refreshes repository hints before showing destinations", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const source = await boardPage(app);
  const destination = await newBoard(app, source);
  await sizeTileBoard(app, source, 1100, 700);
  // The menu dismisses on resize, so let Chromium deliver the resize first.
  await waitForMenuFrame(source);
  await source.getByRole("button", { name: "Tile 1 menu", exact: true }).press("Enter");
  const trigger = source.getByRole("menuitem", { name: "Move to window", exact: true });
  const picker = source.getByRole("menu", { name: "Move to window", exact: true });
  const choice = picker.getByRole("menuitem", { name: "Lovelace", exact: true });
  for (const [open, close] of [
    ["Enter", "Escape"],
    ["Space", "ArrowLeft"],
    ["ArrowRight", "Escape"],
  ]) {
    await trigger.press(open);
    await expect(choice).toBeFocused();
    await source.keyboard.press(close);
    await expect(picker).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
  await trigger.press("Enter");
  await expect(choice).toBeFocused();
  await trigger.press("ArrowRight");
  await expect(picker).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await destination
    .getByRole("button", { name: "Actions for Main checkout", exact: true })
    .press("Enter");
  await destination.getByRole("menuitem", { name: /^Shell \(/ }).press("Enter");
  await expect
    .poll(() => source.evaluate(() => window.desktop.windows.moves.list()))
    .toMatchObject([{ label: "Lovelace", repositories: ["shell-fixture"] }]);

  // Hold the real IPC handler so stale rows cannot slip through between frames.
  await app.evaluate(({ ipcMain }) => {
    const channel = "windows:list";
    const list = ipcMain._invokeHandlers.get(channel);
    const { promise, resolve } = Promise.withResolvers();
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      await promise;
      return list(...args);
    });
    globalThis.releaseWindowList = () => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, list);
      resolve();
    };
  });
  try {
    await trigger.press("Enter");
    await expect(picker.getByRole("menuitem", { name: "Loading…", exact: true })).toBeDisabled();
    await expect(picker.getByRole("menuitem", { name: /^Lovelace/ })).toHaveCount(0);
  } finally {
    await app.evaluate(() => globalThis.releaseWindowList());
  }
  await expect(
    picker.getByRole("menuitem", { name: "Lovelace · shell-fixture", exact: true }),
  ).toBeFocused();
});

test("replacing a tile clears its previous occupant's window picker", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const turing = await boardPage(app);
  const lovelace = await newBoard(app, turing);
  const shannon = await newBoard(app, turing);
  const localViews = (page) =>
    page.evaluate(async () =>
      (await window.desktop.windows.snapshot())
        .filter(({ window }) => window === 0)
        .map(({ id }) => id),
    );
  const [original] = await localViews(turing);
  assert.ok(original);
  await lovelace
    .getByRole("button", { name: "Actions for Main checkout", exact: true })
    .press("Enter");
  await lovelace.getByRole("menuitem", { name: /^Shell \(/ }).press("Enter");
  await expect.poll(() => localViews(lovelace)).toHaveLength(1);
  const [replacement] = await localViews(lovelace);

  await turing.getByRole("button", { name: "Tile 1 menu", exact: true }).press("Enter");
  const trigger = turing.getByRole("menuitem", { name: "Move to window", exact: true });
  const picker = turing.getByRole("menu", { name: "Move to window", exact: true });
  const choice = picker.getByRole("menuitem", { name: "Shannon", exact: true });
  await trigger.press("Enter");
  await expect(choice).toBeVisible();

  await dragMove(lovelace, ".tile-title", turing);
  await expect.poll(() => localViews(turing)).toContain(replacement);
  await expect(picker).toHaveCount(0);
  await trigger.press("Enter");
  await choice.press("Enter");
  await expect.poll(() => localViews(shannon)).toEqual([replacement]);
});

test("long repository hints leave the window move trigger clickable", {
  timeout: deadline(60000),
}, async (context) => {
  const capture = process.env.FOOM_SCREENSHOTS === "1";
  const app = await launchApp(context, {
    fixture: capture ? "empty-board" : "running-shell",
    args: capture ? ["--force-device-scale-factor=2"] : [],
  });
  const source = await boardPage(app);
  if (capture) {
    // The native 2× scale shrinks the default Xvfb work area. Expand the board
    // before fixture setup needs the full sidebar's Add repository control.
    await sizeTileBoard(app, source, 1600, 1000);
    await launchCheckoutShell(app, source);
  }
  const destination = await newBoard(app, source);
  if (capture) await sizeTileBoard(app, destination, 900, 700);
  await newBoard(app, source);
  await newBoard(app, source);
  const name =
    "payments-platform-event-reconciliation-and-ledger-migration-integration-tests-for-cross-border-settlement";
  const profile = await app.evaluate(({ app }) => app.getPath("userData"));
  const repository = path.join(profile, name);
  await git(["init", "-q", repository]);
  await app.evaluate(({ dialog }, repository) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repository] });
  }, repository);
  await destination.getByRole("button", { name: "Add repository", exact: true }).press("Enter");
  const repo = destination.getByRole("treeitem", { name, exact: true });
  const expand = repo.getByRole("button", { name: `Expand ${name}`, exact: true });
  await expect(repo).toBeVisible();
  if (await expand.count()) await expand.press("Enter");
  await repo.getByRole("button", { name: "Actions for Main checkout", exact: true }).press("Enter");
  await destination.getByRole("menuitem", { name: /^Shell \(/ }).press("Enter");
  const occupied = '.terminal-tile[data-empty="false"]';
  await expect(destination.locator(occupied)).toHaveCount(1);
  await expect
    .poll(() => source.evaluate(() => window.desktop.windows.moves.list()))
    .toMatchObject([
      { label: "Lovelace", repositories: [name] },
      { label: "Shannon" },
      { label: "Hopper" },
    ]);

  await source.emulateMedia({ reducedMotion: "reduce" });
  if (capture) {
    await expect.poll(() => source.evaluate(() => devicePixelRatio)).toBe(2);
    await prepareMenuCapture(source);
  } else {
    await sizeTileBoard(app, source, 1600, 1000);
  }
  await waitForMenuFrame(source);
  const tileTitle = source.locator(".tile-title");
  const panel = source.getByRole("dialog", { name: "Tile 1 menu" });
  const trigger = source.getByRole("menuitem", { name: "Move to window", exact: true });
  const picker = source.getByRole("menu", { name: "Move to window", exact: true });
  const choice = picker.getByRole("menuitem", { name: `Lovelace · ${name}`, exact: true });
  for (const theme of capture ? ["dark", "light"] : ["dark"]) {
    await evaluateSettings(
      source,
      (theme) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${theme}` }),
      theme,
    );
    await expect(source.locator("html")).toHaveCSS("color-scheme", theme);
    for (const placement of ["middle", "right-edge"]) {
      const header = await tileTitle.boundingBox();
      assert.ok(header);
      const controls = await tileTitle.locator(".tile-controls").boundingBox();
      assert.ok(controls);
      // Aim at the title-bar background immediately left of Maximize.
      const x = placement === "middle" ? 550 : controls.x - 12;
      await source.mouse.click(x, header.y + header.height / 2, { button: "right" });
      await trigger.hover();
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(picker).toHaveCount(0);
      // Click without moving the pointer to catch a changed hit target after hover.
      await source.mouse.down();
      await source.mouse.up();
      await expect(choice).toBeFocused();
      await waitForMenuFrame(source);
      const row = await trigger.boundingBox();
      const flyout = await picker.boundingBox();
      const facts = await panel.locator(".panel-facts").boundingBox();
      assert.ok(row && flyout && facts);
      const gap =
        placement === "middle" ? flyout.x - (row.x + row.width) : row.x - (flyout.x + flyout.width);
      assert.ok(Math.abs(gap - 10) <= 1, `Expected a 10px gap at ${placement}, got ${gap}px`);
      assert.ok(Math.abs(flyout.y - row.y) <= 1);
      if (placement === "middle") {
        assert.ok(flyout.x < facts.x + facts.width && facts.x < flyout.x + flyout.width);
      }
      if (capture) {
        await source.screenshot({
          path: evidencePath(`screenshots-1400/${theme}-${placement}.png`),
        });
      }
      await source.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await source.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
    }
  }

  await source.getByRole("button", { name: "Foom menu", exact: true }).press("Enter");
  const wordmark = source.getByRole("menu", { name: "Foom", exact: true });
  const view = wordmark.getByRole("menuitem", { name: "View", exact: true });
  await view.press("ArrowRight");
  const viewMenu = source.getByRole("menu", { name: "View", exact: true });
  await expect(viewMenu).toBeVisible();
  const menuBounds = await wordmark.boundingBox();
  const viewRow = await view.boundingBox();
  const viewFlyout = await viewMenu.boundingBox();
  assert.ok(menuBounds && viewRow && viewFlyout);
  const rowInset = menuBounds.x + menuBounds.width - (viewRow.x + viewRow.width);
  assert.ok(rowInset > 1);
  assert.ok(Math.abs(viewFlyout.x - (viewRow.x + viewRow.width) - rowInset - 10) <= 1);
  await source.keyboard.press("Escape");
  await source.keyboard.press("Escape");

  await source.getByRole("button", { name: "Tile 1 menu", exact: true }).press("Enter");
  await trigger.click();
  await expect(source.locator(occupied)).toHaveCount(1);
  await expect(destination.locator(occupied)).toHaveCount(1);
  await choice.click();
  await expect(source.locator(occupied)).toHaveCount(0);
  await expect(destination.locator(occupied)).toHaveCount(2);
});

test("at 300% the window picker drills in without covering tile commands", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const source = await boardPage(app);
  const destination = await newBoard(app, source);
  const occupied = '.terminal-tile[data-empty="false"]';
  await destination
    .getByRole("button", { name: "Actions for Main checkout", exact: true })
    .press("Enter");
  await destination.getByRole("menuitem", { name: /^Shell \(/ }).press("Enter");
  await expect(destination.locator(occupied)).toHaveCount(1);
  await expect
    .poll(() => source.evaluate(() => window.desktop.windows.moves.list()))
    .toMatchObject([{ label: "Lovelace", repositories: ["shell-fixture"] }]);
  await evaluateSettings(source, () =>
    window.desktop.saveSetup({ interfaceTheme: "eclipse-dark" }),
  );
  await expect(source.locator("html")).toHaveCSS("color-scheme", "dark");
  if (process.env.FOOM_SCREENSHOTS === "1") await prepareMenuCapture(source);
  await sizeTileBoard(app, source, 1280, 1024);
  // A resize can dismiss the tile menu after innerWidth has already changed.
  const resized = await source.evaluateHandle(() => {
    const state = { complete: false };
    window.addEventListener("resize", () => (state.complete = true), { once: true });
    return state;
  });
  const native = await app.browserWindow(source);
  await native.evaluate((window) => window.webContents.setZoomFactor(3));
  await native.dispose();
  await expect.poll(() => resized.evaluate((state) => state.complete)).toBe(true);
  await resized.dispose();
  await expect.poll(() => source.evaluate(() => innerWidth)).toBeLessThanOrEqual(427);

  await source.getByRole("button", { name: "Tile 1 menu", exact: true }).press("Enter");
  const trigger = source.getByRole("menuitem", { name: "Move to window", exact: true });
  await trigger.evaluate((button) => button.scrollIntoView({ block: "end" }));
  await trigger.hover();
  const neighbor = source.getByRole("menuitem", { name: "Move to new window", exact: true });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(neighbor).toBeVisible();
  await expect(source.locator(".row-submenu")).toHaveCount(0);
  // Click at the existing pointer position to detect a changed hit target after hover.
  await source.mouse.down();
  await source.mouse.up();
  const panel = source.getByRole("dialog", { name: "Tile 1 menu" });
  const picker = panel.getByRole("menu", { name: "Move to window", exact: true });
  const back = picker.getByRole("menuitem", { name: "Back", exact: true });
  const choice = picker.getByRole("menuitem", { name: "Lovelace · shell-fixture", exact: true });
  await expect(back).toBeFocused();
  await expect(choice).toBeVisible();
  await expect(neighbor).toHaveCount(0);
  await expect(source.locator(".row-submenu")).toHaveCount(0);
  if (process.env.FOOM_SCREENSHOTS === "1") {
    await waitForMenuFrame(source);
    const window = await app.browserWindow(source);
    try {
      const screenshot = await window.evaluate(async (window) =>
        (await window.webContents.capturePage()).toPNG().toString("base64"),
      );
      await writeFile(
        evidencePath("screenshots-1370/move-to-window-dark.png"),
        Buffer.from(screenshot, "base64"),
      );
    } finally {
      await window.dispose();
    }
  }
  await back.click();
  await expect(trigger).toBeFocused();
  await source.keyboard.press("ArrowRight");
  await expect(back).toBeFocused();
  await expect(choice).toBeEnabled();
  await source.keyboard.press("ArrowDown");
  await expect(choice).toBeFocused();
  await source.keyboard.press("ArrowLeft");
  await expect(trigger).toBeFocused();
  await source.keyboard.press("Enter");
  await expect(choice).toBeVisible();
  const bounds = await choice.boundingBox();
  assert.ok(bounds);
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  // Use a coordinate click so a missed hit cannot turn into a locator retry.
  await source.mouse.move(x, y, { steps: 30 });
  await source.mouse.down();
  await source.mouse.up();
  await expect(destination.locator(occupied)).toHaveCount(2);
  await expect(source.locator(occupied)).toHaveCount(0);
  assert.equal(app.windows().filter((page) => page.url() === source.url()).length, 2);
});

test("previews move to existing boards at drop edges with identity, network reset and live reload", {
  timeout: deadline(60000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "repository" });
  const first = await boardPage(app);
  const root = (await first.evaluate(() => window.desktop.workspace())).repositories[0].path;
  const file = path.join(root, "window-move.html");
  await writeFile(file, "<!doctype html><h1>Before transfer</h1>");
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);
  await first.getByRole("button", { name: "Actions for Main checkout", exact: true }).click();
  await first.getByRole("menuitem", { name: "Preview file…", exact: true }).click();
  await expect(first.locator('.terminal-tile[data-kind="preview"]')).toBeVisible();
  const id = (await first.evaluate(() => window.desktop.sidebarInventory())).previews[0].id;
  const allowing = first.evaluate((id) => window.desktop.previews.network(id, true), id);
  const dialog = await confirmationPage(app);
  await dialog.getByRole("button", { name: "Allow network", exact: true }).click();
  await allowing;
  const second = await newBoard(app, first);
  const target = (await first.evaluate(() => window.desktop.windows.moves.list()))[0];
  await menuMove(first, first.locator(`[data-preview-id="${id}"]`), target.label);
  await expect(second.locator(`[data-preview-id="${id}"]`)).toBeVisible();
  await expect(first.locator(`[data-preview-id="${id}"]`)).toHaveCount(0);
  await expect
    .poll(
      async () => (await first.evaluate(() => window.desktop.windows.moves.list()))[0].repositories,
    )
    .toEqual(["shell-fixture"]);
  await expect.poll(async () => (await previewViewState(app, id)).attached).toBe(true);
  await dragMove(second, `[data-drag-preview="${id}"]`, first);
  await expect(first.locator(`[data-preview-id="${id}"]`)).toBeVisible();
  await expect(second.locator(`[data-preview-id="${id}"]`)).toHaveCount(0);
  // Occupy a destination leaf, then split at its right edge.
  await second.getByRole("button", { name: "Actions for Main checkout", exact: true }).click();
  await second.getByRole("menuitem", { name: /^Shell \(/ }).click();
  await expect(second.locator('.terminal-tile[data-empty="false"]')).toHaveCount(1);
  await dragMove(first, ".tile-title", second, "right");
  await expect(second.locator('.terminal-tile[data-empty="false"]')).toHaveCount(2);
  await expect(first.locator(`[data-preview-id="${id}"]`)).toHaveCount(0);
  const moved = (await second.evaluate(() => window.desktop.sidebarInventory())).previews.find(
    (preview) => preview.id === id,
  );
  assert.equal(moved.network, false);
  // A reserved tile can appear before the new view has loaded and subscribed to file changes.
  await pollPreviewContents(app, id, "document.querySelector('h1')?.textContent").toBe(
    "Before transfer",
  );
  await writeFile(file, "<!doctype html><h1>After transfer</h1>");
  await pollPreviewContents(app, id, "document.querySelector('h1')?.textContent").toBe(
    "After transfer",
  );
  await assertAccessible(second);
});
