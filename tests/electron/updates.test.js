const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { evidencePath } = require("../helpers/evidence.js");
const { test } = require("./test-shard.js");
const { deadline, expect } = require("./test-policy.js");
const {
  boardPage,
  confirmationPage,
  launchApp,
  openSettingsScreen,
  closeSettingsScreen,
  quitAndWait,
  removeAfterApps,
} = require("./harness.js");

const screenshots = process.platform === "linux" && process.env.FOOM_UPDATE_SCREENSHOTS === "1";
const restartName = /^Restart to update · \d+ running agents$/;

async function profileFixture(context, version) {
  const profile = await mkdtemp(path.join(tmpdir(), "foom-update-"));
  removeAfterApps(context, profile);
  const installLog = path.join(profile, "fake-install.log");
  const versionFile = path.join(profile, "last-launched-version.json");
  const launch = (fixture) =>
    launchApp(context, {
      fixture,
      args: [
        `--user-data-dir=${profile}`,
        ...(screenshots ? ["--force-device-scale-factor=2"] : []),
      ],
      updateFixture: { version, installLog },
    });
  return { launch, installLog, versionFile };
}

async function stageUpdate(app, page) {
  const settings = await openSettingsScreen(page, "general");
  const checks = settings.getByRole("checkbox", { name: "Check for updates", exact: true });
  await checks.check();
  await expect.poll(() => app.evaluate(() => globalThis.fakeUpdateChecks)).toBe(1);
  await checks.uncheck();
  const status = () =>
    page.evaluate(async () => (await window.desktop.setupState()).updates.status);
  await expect.poll(status).toBe("idle");
  await checks.check();
  await expect.poll(status).toBe("checking");
  await closeSettingsScreen(settings);
  await app.evaluate(() => globalThis.finishFakeUpdate());
  assert.equal(await app.evaluate(() => globalThis.fakeUpdateChecks), 1);
}

test("macOS update ready can be dismissed and restart waits for trusted confirmation", {
  timeout: deadline(60_000),
}, async (context) => {
  const { launch, installLog } = await profileFixture(context, "0.1.0");
  const first = await launch(screenshots ? "running-shell" : "empty-board");
  const board = await boardPage(first);
  if (screenshots) await prepareReviewBoard(first, board, "eclipse-dark");
  const prompt = board.getByText("Update ready", { exact: true });
  await expect(prompt).toHaveCount(0);
  await stageUpdate(first, board);
  await expect(prompt).toBeVisible();
  if (screenshots) {
    await expect(board.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(
      board.getByRole("button", { name: "Restart to update · 12 running agents" }),
    ).toBeVisible();
    await capture(board, "update-ready");
  }
  await board.getByRole("button", { name: "Dismiss update ready prompt" }).click();
  await expect(prompt).toHaveCount(0);
  await first.evaluate(() => globalThis.finishFakeUpdate());
  await board.reload();
  await expect(board.locator(".tile-area")).toBeVisible();
  assert.equal(
    (await board.evaluate(() => window.desktop.setupState())).updates.status,
    "downloaded",
  );
  await expect(prompt).toHaveCount(0);
  await quitFixture(first, screenshots);
  await assert.rejects(readFile(installLog), { code: "ENOENT" });

  const second = await launch(screenshots ? "restored" : "running-shell");
  const page = await boardPage(second);
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.desktop.workspace()).terminals.filter((row) => !row.exited && !row.dormant)
            .length,
      ),
    )
    .toBe(1);
  // The persisted opt-in starts the fake check on this launch.
  await expect.poll(() => second.evaluate(() => globalThis.fakeUpdateChecks)).toBe(1);
  await second.evaluate(() => globalThis.finishFakeUpdate());
  // Playwright evaluation can grant activation. Use a fresh document for the
  // negative case and wait inside an evaluation that cannot grant a gesture.
  await page.reload();
  await second.evaluate(({ BrowserWindow }) => {
    const board = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    // Execute without Chromium's debugger-granted user gesture.
    return board.webContents.executeJavaScript(
      `(async () => {
        while (!document.querySelector(".board-update-notice button"))
          await new Promise(requestAnimationFrame);
        if (navigator.userActivation.isActive) throw new Error("Unexpected user activation");
        document.querySelector(".board-update-notice button").click();
        await window.desktop.restartToUpdate();
      })()`,
      false,
    );
  });
  await expect(page.locator(".board-confirmation-scrim")).toHaveCount(0);
  const restart = page.getByRole("button", { name: restartName });
  await expect(restart).toHaveText("Restart to update · 0 running agents");
  await restart.click();
  const name = "Quit with 1 terminal running?";
  const dialog = await confirmationPage(second, name);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator(".board-confirmation-scrim")).toHaveCount(0);
  assert.equal((await page.evaluate(() => window.desktop.workspace())).terminals[0].exited, false);
  await assert.rejects(readFile(installLog), { code: "ENOENT" });

  await restart.click();
  const confirmed = await confirmationPage(second, name);
  await quitAndWait(second, () =>
    confirmed.getByRole("button", { name: "Stop all and quit", exact: true }).click(),
  );
  assert.equal(await readFile(installLog, "utf8"), "quitAndInstall\n");
});

test("a packaged macOS version increase shows the installed notice once", {
  timeout: deadline(60_000),
}, async (context) => {
  const version = "0.4.0-nightly.20261201+abc1234";
  const { launch, versionFile } = await profileFixture(context, version);
  await writeFile(versionFile, JSON.stringify({ version: "0.4.0-nightly.20261130+fedcba9" }));
  const app = await launch(screenshots ? "running-shell" : "empty-board");
  const page = await boardPage(app);
  if (screenshots) await prepareReviewBoard(app, page, "eclipse-light");
  const notice = page.getByText(`Updated to ${version}`, { exact: true });
  await expect(notice).toBeVisible();
  assert.equal(await app.evaluate(() => globalThis.fakeUpdateChecks), 0);
  assert.equal(JSON.parse(await readFile(versionFile, "utf8")).version, version);
  if (screenshots) await capture(page, "update-installed");
  await page.getByRole("button", { name: "Dismiss installed update notice" }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".tile-area")).toBeVisible();
  await expect(notice).toHaveCount(0);
  await quitFixture(app, screenshots);

  const next = await launch(screenshots ? "restored" : "empty-board");
  const nextBoard = await boardPage(next);
  await expect(nextBoard.locator(".tile-area")).toBeVisible();
  assert.equal(
    (await nextBoard.evaluate(() => window.desktop.setupState())).updates.installedVersion,
    undefined,
  );
  await expect(nextBoard.getByText(`Updated to ${version}`, { exact: true })).toHaveCount(0);
});

async function quitFixture(app, hasShell) {
  await quitAndWait(app, async () => {
    await app.evaluate(({ app }) => app.quit());
    if (!hasShell) return;
    const dialog = await confirmationPage(app, "Quit with 1 terminal running?");
    await dialog.getByRole("button", { name: "Stop all and quit", exact: true }).click();
  });
}

async function prepareReviewBoard(app, page, theme) {
  await app.evaluate(({ app, BrowserWindow }) => {
    const board = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    board.setPosition(0, 0);
    board.setContentSize(1600, 1000);
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Workspace } = load("./build/main/workspace/workspace.js");
    const snapshot = Workspace.prototype.snapshot;
    const inventory = Workspace.prototype.sidebarInventory;
    const tasks = [
      "restore-terminal-focus-after-background-dialog",
      "reconcile-worktree-inventory-after-remote-fetch",
      "add-keyboard-navigation-to-repository-switcher",
      "migrate-environment-preferences-to-profile-storage",
      "preserve-terminal-selection-across-layout-changes",
      "validate-preview-placement-on-secondary-displays",
      "reduce-renderer-latency-during-parallel-agent-output",
      "surface-session-recovery-after-connection-interruption",
      "document-package-verification-and-release-provenance",
      "refine-sidebar-density-at-accessible-interface-scales",
      "isolate-fixture-login-shells-from-developer-settings",
      "check-nightly-update-metadata-before-native-staging",
    ];
    const branches = tasks.map((task, index) => `${index < 4 ? "fix" : "feat"}/${task}`);
    Workspace.prototype.snapshot = function () {
      const state = snapshot.call(this);
      const shell = state.terminals.find((row) => row.kind === "shell");
      if (!shell) return state;
      return {
        ...state,
        terminals: [
          ...state.terminals,
          ...branches.map((branch, index) => ({
            id: `review-agent-${index + 1}`,
            repository: shell.repository,
            worktree: `${shell.repository}/review-${index + 1}`,
            branch,
            kind: "agent",
            agent: index % 2 === 0 ? "claude" : "codex",
            attention: "evaluator",
            state: null,
            exited: false,
          })),
        ],
      };
    };
    Workspace.prototype.sidebarInventory = async function () {
      const state = await inventory.call(this);
      return {
        ...state,
        repositories: state.repositories.map((repo) => ({
          ...repo,
          name: "Observatory Workspace and Terminal Infrastructure",
          worktrees: [
            ...repo.worktrees,
            ...branches.map((branch, index) => ({
              path: `${repo.path}/review-${index + 1}`,
              branch,
              head: null,
              bare: false,
              locked: false,
              prunable: false,
              managed: true,
            })),
          ],
        })),
      };
    };
  });
  await page.evaluate((interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }), theme);
  await page.reload();
  await expect(page.locator(".board-row")).toHaveCount(13);
  await page.locator(".xterm-screen").click({ position: { x: 40, y: 40 } });
  const terminal = page.locator(".xterm-helper-textarea");
  await expect(terminal).toBeFocused();
  await page.keyboard.insertText(
    "export PS1='foom-fixture$ '; stty -echo; printf '\\033[2J\\033[H'",
  );
  await page.keyboard.press("Enter");
  const rows = page.locator(".xterm-rows");
  await expect(rows).toHaveText(/^foom-fixture\$\s*$/);
  await page.keyboard.insertText(
    "printf '%s\\n' 'Observatory Workspace · local validation' '' '✓ Terminal session restored' '✓ Application assets verified' '✓ Ready for the next command' ''; stty echo",
  );
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("Ready for the next command");
}

async function capture(page, name) {
  assert.deepEqual(
    await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]),
    [1600, 1000, 2],
  );
  await mkdir(evidencePath("screenshots-1417"), { recursive: true });
  const png = await page.screenshot({ path: evidencePath(`screenshots-1417/${name}.png`) });
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [3200, 2000]);
}
