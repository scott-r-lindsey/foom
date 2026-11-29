const { evidencePath } = require("../helpers/evidence.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");

const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdir, mkdtemp, readFile, utimes } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  assertAccessible,
  boardCommand,
  boardPage,
  evaluateSettings,
  launchApp,
  openSettingsScreen,
  closeSettingsScreen,
  waitForSettingsScreen,
  removeAfterApps,
  tabTo,
} = require("./harness.js");

test("Settings transitions restore background fullscreen output repeatedly", {
  timeout: deadline(45000),
}, async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "foom-view-probe-"));
  removeAfterApps(context, directory);
  const marker = path.join(directory, "stage");
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const hide = page.locator(".config-gear");
  const open = page.locator(".board-row[data-kind='shell']");
  await expect(hide).toBeEnabled();
  await page.evaluate(() => {
    window.viewChunks = 0;
    window.desktop.onData((id) => {
      window.viewId = id;
      window.viewChunks++;
    });
  });
  const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" "${path.join(__dirname, "view-probe.js")}" "${marker}"`;
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  const rows = page.locator(".xterm-rows");
  await expect(rows).toContainText("NORMAL_VIEW_READY");
  let settings = await openSettingsScreen(page);
  await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
  await expect(open).toBeEnabled();
  await expect(page.locator(".tile-terminal")).toBeVisible();
  await page.evaluate(() => {
    window.viewChunks = 0;
    window.desktop.input(window.viewId, "a");
  });
  await expect.poll(() => readFile(marker, "utf8").catch(() => "pending")).toBe("alternate");
  await expect.poll(() => page.evaluate(() => window.viewChunks)).toBeGreaterThan(0);
  for (let cycle = 0; cycle < 4; cycle++) {
    await closeSettingsScreen(settings);
    await open.click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(hide).toBeEnabled();
    await expect(rows).toContainText("ALTERNATE_HIDDEN_OUTPUT");
    await expect(rows).not.toContainText("NORMAL_VIEW_READY");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    settings = await openSettingsScreen(page);
    await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
    await expect(open).toBeEnabled();
  }
  await page.evaluate(() => window.desktop.input(window.viewId, "n"));
  await expect.poll(() => readFile(marker, "utf8")).toBe("normal");
  await closeSettingsScreen(settings);
  await open.click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(hide).toBeEnabled();
  await expect(rows).toContainText("NORMAL_VIEW_READY");
  await expect(rows).toContainText("NORMAL_HIDDEN_OUTPUT");
  await expect(rows).not.toContainText("ALTERNATE_HIDDEN_OUTPUT");
  // Continue scrolling after restoration, including origin-relative positioning,
  // repeated attachments, and transitions between both buffers.
  for (const mode of ["a", "n", "a", "n"]) {
    settings = await openSettingsScreen(page);
    await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
    await expect(open).toBeEnabled();
    await page.evaluate((key) => window.desktop.input(window.viewId, key), mode);
    await expect.poll(() => readFile(marker, "utf8")).toBe(mode === "a" ? "alternate" : "normal");
    for (const setup of ["s", "o"]) {
      await page.evaluate((key) => window.desktop.input(window.viewId, key), setup);
      await expect.poll(() => readFile(marker, "utf8")).toBe(setup);
      for (let cycle = 0; cycle < 3; cycle++) {
        await closeSettingsScreen(settings);
        await open.click();
        await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
        await expect(hide).toBeEnabled();
        await expect(rows).toContainText("FOOTER");
        await page.keyboard.type("j");
        const expected = [
          "HEADER",
          ...Array(3 - Math.min(cycle, 3)).fill(""),
          ...Array(Math.min(cycle, 3)).fill("NEXT"),
          "NEXT",
          "FOOTER",
        ];
        if (cycle < 3) expected[3 - cycle] = "bottom";
        await expect
          .poll(() =>
            rows
              .locator(":scope > div")
              .evaluateAll((elements) =>
                elements.slice(0, 6).map((element) => element.textContent.trimEnd()),
              ),
          )
          .toEqual(expected);
        const tail = await page.evaluate(() => window.desktop.tail(window.viewId, 10000));
        assert.deepEqual(tail.slice(-6), expected);
        settings = await openSettingsScreen(page);
        await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
        await expect(open).toBeEnabled();
      }
    }
    await closeSettingsScreen(settings);
    await open.click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(hide).toBeEnabled();
  }
  // Reopening restores interactive input as well as the screen.
  await page.keyboard.type("q");
});

test("the board stays usable at 300% in a small window", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const shellRow = page.locator(".board-row[data-kind='shell']");
  await shellRow.waitFor({ timeout: deadline(10000) });
  await page.evaluate(() => window.desktop.saveSetup({ interfaceScale: 300 }));
  // CI displays vary, so size the window rather than the screen. The scaled minimum
  // would otherwise hold the window at the work area.
  const content = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    window.setMinimumSize(1, 1);
    window.setContentSize(1280, 720);
    return { zoom: window.webContents.getZoomFactor(), ...window.getContentBounds() };
  });
  assert.equal(content.zoom, 3);
  await expect
    .poll(() =>
      page.evaluate(({ width, height }) => {
        const css = [
          Math.abs(window.innerWidth - width / 3),
          Math.abs(window.innerHeight - height / 3),
        ];
        return Math.max(...css);
      }, content),
    )
    .toBeLessThanOrEqual(1);
  // Boxes in CSS pixels that must stay inside the window, or across a scrolling container.
  const outside = (selector, container) =>
    page.evaluate(
      ({ selector, container }) => {
        const outer = container
          ? document.querySelector(container).getBoundingClientRect()
          : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
        return [...document.querySelectorAll(selector)]
          .filter((element) => element.getClientRects().length > 0)
          .filter((element) => {
            const box = element.getBoundingClientRect();
            return (
              box.left < outer.left - 1 ||
              box.right > outer.right + 1 ||
              (!container && (box.top < outer.top - 1 || box.bottom > outer.bottom + 1))
            );
          })
          .map((element) => element.className || element.textContent);
      },
      { selector, container },
    );
  const pageScrolls = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
  const scrollsWithin = (locator) =>
    locator.evaluate((root) => {
      const scroller = [root, ...root.querySelectorAll("*")].find(
        (element) =>
          element.scrollHeight > element.clientHeight + 1 &&
          /auto|scroll/.test(getComputedStyle(element).overflowY),
      );
      if (!scroller) return false;
      scroller.scrollTop = scroller.scrollHeight;
      return scroller.scrollTop > 0;
    });

  assert.equal(await pageScrolls(), false, "The page never scrolls horizontally");
  await expect(page.locator(".sidebar-shell")).toBeInViewport();
  await expect(shellRow).toBeInViewport();
  await expect(page.locator(".tile-terminal").first()).toBeInViewport({ ratio: 0.5 });
  assert.deepEqual(await outside(".sidebar-footer *", ".sidebar-shell"), []);

  // The row's sidebar panel opens inside the window.
  await shellRow.locator(".row-actions").click();
  await expect(page.locator(".row-menu")).toBeVisible();
  assert.deepEqual(await outside(".row-menu"), []);
  await page.keyboard.press("Escape");
  await expect(page.locator(".row-menu")).toHaveCount(0);

  // The shortcut sheet fits and scrolls within itself.
  await shellRow.focus();
  await expect(shellRow).toBeFocused();
  await boardCommand(app, "/", process.platform !== "darwin");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet).toBeVisible();
  assert.deepEqual(await outside(".shortcut-sheet"), []);
  assert.deepEqual(await outside(".shortcut-columns dl > div", ".shortcut-sheet"), []);
  assert.equal(await scrollsWithin(sheet), true, "The shortcut sheet scrolls within itself");
  assert.equal(await pageScrolls(), false, "The shortcut sheet does not widen the page");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);

  const settings = await openSettingsScreen(page);
  await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
  assert.equal(
    await settings.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
  );
  await expect(settings.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
  await closeSettingsScreen(settings);
});

test("Settings shares live preflight values, sizes the terminal and restores keyboard focus", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-settings-repositories-"));
  removeAfterApps(context, root);
  const repository = path.join(root, "settings-example");
  await mkdir(repository);
  isolatedGit(["init", "-q", repository]);
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
  await utimes(path.join(repository, ".git", "HEAD"), tenDaysAgo, tenDaysAgo);
  const app = await launchApp(context, { fixture: "running-shell" });
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, root);
  const page = await boardPage(app);
  let settings;
  const shortcut = async () => {
    await boardCommand(app, ",", process.platform !== "darwin");
    // Native input dispatch returns before React's mount effects finish. Visibility
    // alone does not mean the Escape listener is installed or focus has moved.
    settings = await waitForSettingsScreen(page);
    await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeFocused();
  };
  const row = page.locator('.board-row[data-kind="shell"]');
  await boardCommand(app, "B");
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await shortcut();
  await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Terminal sidebar" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Terminal pane" })).toBeVisible();
  const tabToControl = async (control) => {
    await expect(control).toBeVisible();
    await expect(control).toBeEnabled();
    for (let step = 0; step < 50; step++) {
      await settings.keyboard.press("Tab");
      if (await control.evaluate((element) => document.activeElement === element)) return;
    }
    throw new Error("Settings control is not reachable with Tab");
  };

  const section = async (name) => {
    await tabTo(settings, name);
    const item = settings
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name, exact: true });
    await expect(item).toBeFocused();
    await item.press("Enter");
    await expect(item).toHaveAttribute("aria-current", "page");
  };
  await section("Agents");
  const hooks = settings.getByLabel("Attach hooks", { exact: false });
  await tabToControl(hooks);
  await settings.keyboard.press("Space");
  await expect
    .poll(() => page.evaluate(async () => (await window.desktop.setupState()).settings.hooks))
    .toBe(false);
  await section("Repositories");
  await tabToControl(settings.locator(".settings-repository-picker > summary"));
  await settings.keyboard.press("Enter");
  await settings.getByRole("button", { name: "Choose folder…" }).waitFor();
  await tabTo(settings, "Choose folder…");
  await settings.keyboard.press("Enter");
  const added = settings.getByRole("checkbox", { name: /settings-example/ });
  await expect(added).not.toBeChecked();
  await tabToControl(added);
  await settings.keyboard.press("Space");
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await window.desktop.workspace()).repositories.map((repo) => repo.name),
      ),
    )
    .toContain("settings-example");
  const recentDays = settings.getByRole("spinbutton", { name: "Recent repository days" });
  await expect(recentDays).toHaveCount(1);
  await tabToControl(recentDays);
  await recentDays.fill("1");
  const older = settings.getByRole("region", { name: "Older", exact: true });
  await expect(older.getByRole("checkbox", { name: /settings-example/ })).toBeChecked();
  await expect(recentDays).toBeFocused();
  await settings.screenshot({ path: evidencePath("963/review-recent-days.png") });
  await recentDays.fill("30");
  await expect(
    settings
      .getByRole("region", { name: "Recent · last 30 days", exact: true })
      .getByRole("checkbox", { name: /settings-example/ }),
  ).toBeChecked();
  await expect(recentDays).toHaveCount(1);
  await expect(recentDays).toBeFocused();
  await section("General");
  await tabToControl(settings.getByRole("radio", { name: /Keep worktrees/ }));
  await settings.keyboard.press("ArrowDown");
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.worktreeLocation),
    )
    .toBe("adjacent");
  await section("Appearance");
  await tabToControl(settings.getByRole("button", { name: /^Theme Default · Eclipse / }));
  await settings.keyboard.press("Enter");
  await settings.keyboard.press("ArrowDown");
  await settings.keyboard.press("ArrowDown");
  await settings.keyboard.press("Enter");
  await tabTo(settings, "+", "Larger");
  await settings.keyboard.press("Enter");
  await expect(settings.getByRole("status").filter({ hasText: "110%" })).toBeVisible();
  await section("Terminal");
  const font = settings.getByRole("button", { name: "Terminal font size 14 px", exact: true });
  await tabToControl(font);
  await settings.keyboard.press("ArrowDown");
  await settings.keyboard.press("ArrowDown");
  await settings.keyboard.press("Enter");
  await expect(
    settings.getByRole("button", { name: "Terminal font size 15 px", exact: true }),
  ).toBeFocused();
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.terminalFontSize),
    )
    .toBe(15);
  await settings.keyboard.press("Escape");
  await expect.poll(() => settings.isClosed()).toBe(true);

  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(page.locator(".xterm-rows")).toHaveCSS("font-size", "15px");
  await shortcut();
  await section("Appearance");
  await expect(
    settings.getByRole("button", { name: "Theme Eclipse Dark", exact: true }),
  ).toBeVisible();
  await expect(settings.getByRole("status").filter({ hasText: "110%" })).toBeVisible();
  await settings.getByRole("button", { name: /^Theme / }).click();
  await settings.getByRole("menuitemradio", { name: "Eclipse Light", exact: true }).click();
  await settings.getByRole("button", { name: "Larger", exact: true }).click();
  await settings.keyboard.press("Escape");
  await expect.poll(() => settings.isClosed()).toBe(true);
  await shortcut();
  await section("Appearance");
  await expect(
    settings.getByRole("button", { name: "Theme Eclipse Light", exact: true }),
  ).toBeVisible();
  await expect(settings.getByRole("status").filter({ hasText: "120%" })).toBeVisible();
  await settings.keyboard.press("Escape");
  await expect.poll(() => settings.isClosed()).toBe(true);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  for (const scale of [100, 150, 300]) {
    await evaluateSettings(
      page,
      (interfaceScale) => window.desktop.saveSetup({ interfaceScale }),
      scale,
    );
    await shortcut();
    const sections = settings.getByRole("navigation", { name: "Settings sections" });
    await expect(sections.getByRole("button", { name: "General", exact: true })).toBeEnabled();
    assert.equal(
      await settings.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
    );
    await settings.keyboard.press("Escape");
    await expect.poll(() => settings.isClosed()).toBe(true);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  }
});

test("every Settings section passes axe in light and dark, including the narrow layout", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board);
  for (const name of ["General", "Agents", "Repositories", "Appearance", "Terminal", "Sound"]) {
    await page
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name, exact: true })
      .click();
    await assertAccessible(page);
  }
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/settings.html",
    );
    // Exercise compact layouts as on a display smaller than the normal minimum.
    window.setMinimumSize(0, 0);
    window.setSize(640, 640);
  });
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await assertAccessible(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});
