const { measureSettingsPushes } = require("./view-fixture.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
const path = require("node:path");
const { gitSync } = require("../helpers/git.js");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  launchApp,
  boardPage,
  openSettingsScreen,
  stopSession,
} = require("./harness.js");

async function twoBoards(context) {
  const app = await launchApp(context, { fixture: "repository" });
  const writer = await boardPage(app);
  await writer.evaluate(() => window.desktop.appMenu.execute("new-window"));
  let observer;
  await expect
    .poll(() => {
      observer = app
        .windows()
        .find((page) => page !== writer && page.url() === "app://bundle/index.html");
      return Boolean(observer);
    })
    .toBe(true);
  await expect(
    observer.getByRole("button", { name: "Actions for Main checkout", exact: true }),
  ).toBeVisible();
  const settings = await openSettingsScreen(observer);
  return {
    app,
    writer,
    board: observer,
    observer: settings,
    nav: settings.getByRole("region", { name: "Settings" }),
  };
}
for (const [tab, patch, label] of [
  ["General", { showNestedRepositoryNames: true }, "Show repository paths relative to code folder"],
  ["Terminal", { terminalClipboardWrites: true }, "Allow terminal clipboard writes (OSC 52)"],
  ["Agents", { hooks: false }, "Attach hooks"],
]) {
  test(`data views: ${tab} updates an already open Settings window`, {
    timeout: deadline(45_000),
  }, async (context) => {
    const { writer, observer, nav } = await twoBoards(context);
    await nav.getByRole("button", { name: tab, exact: true }).click();
    const control = observer.getByRole("checkbox", { name: label, exact: true });
    await expect(control).toBeVisible();
    const checked = tab !== "Agents";
    await evaluateSettings(writer, (patch) => window.desktop.saveSetup(patch), patch);
    if (checked) await expect(control).toBeChecked();
    else await expect(control).not.toBeChecked();
  });
}
test("data views: Appearance and Sound update from another board", {
  timeout: deadline(45_000),
}, async (context) => {
  const { writer, observer, nav } = await twoBoards(context);
  await nav.getByRole("button", { name: "Appearance", exact: true }).click();
  await writer.evaluate(() => window.desktop.saveSetup({ interfaceScale: 110 }));
  await expect(
    observer.getByRole("group", { name: "Interface size" }).locator("output"),
  ).toHaveText("110%");
  await nav.getByRole("button", { name: "Sound", exact: true }).click();
  await writer.evaluate(() => window.desktop.editSound({ volume: 0.23 }));
  await expect
    .poll(() =>
      writer.evaluate(async () => (await window.desktop.setupState()).settings.sound.volume),
    )
    .toBe(0.23);
  await expect(observer.getByRole("slider", { name: "Volume", exact: true })).toHaveAttribute(
    "aria-valuetext",
    "23%",
  );
});
test("data views: a font catalog refresh updates another open Terminal picker", {
  timeout: deadline(45_000),
}, async (context) => {
  const { app, writer, observer, nav } = await twoBoards(context);
  // Model an OS catalog change without installing fonts on the runner. Keep
  // both windows, IPC, registry, query and picker live across the refresh.
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { viewChanges } = load("./build/main/data/view-changes.js");
    let catalog = ["Fixture Mono"];
    load("./build/main/fonts/terminal-fonts.js").listTerminalFonts = async (refresh) => {
      if (refresh && globalThis.nextFontCatalog) {
        catalog = globalThis.nextFontCatalog;
        globalThis.nextFontCatalog = undefined;
        viewChanges.publish("fonts");
      }
      return catalog;
    };
  });
  const editor = await openSettingsScreen(writer);
  await nav.getByRole("button", { name: "Terminal", exact: true }).click();
  const option = (name) =>
    observer.getByRole("menuitemradio", { name, exact: true, includeHidden: true });
  await expect(option("Fixture Mono")).toHaveCount(1);
  await app.evaluate(() => {
    globalThis.nextFontCatalog = ["Fresh Mono"];
  });
  await editor.evaluate(() => window.desktop.listTerminalFonts(true));
  await expect(option("Fresh Mono")).toHaveCount(1);
  await expect(option("Fixture Mono")).toHaveCount(0);
});

test("data views: Environment changes and masked secrets update another open editor", {
  timeout: deadline(45_000),
}, async (context) => {
  const { writer, observer, nav } = await twoBoards(context);
  await nav.getByRole("button", { name: "Environment", exact: true }).click();
  await evaluateSettings(writer, () =>
    window.desktop.saveEnvironment({
      scope: "all",
      previous: null,
      name: "VIEW_TEST",
      value: "published",
      secret: false,
    }),
  );
  await expect(observer.locator('input[value="VIEW_TEST"]')).toBeVisible();
  await expect(observer.locator('input[value="published"]')).toBeVisible();
  await evaluateSettings(writer, () => window.desktop.removeEnvironment("all", "VIEW_TEST"));
  await expect(observer.locator('input[value="VIEW_TEST"]')).toHaveCount(0);
});
test("data views: config rejection updates open Config and Forges tabs", {
  timeout: deadline(45_000),
}, async (context) => {
  const { writer, board, observer, nav } = await twoBoards(context);
  const status = await writer.evaluate(() => window.desktop.configStatus());
  await nav.getByRole("button", { name: "Foom config", exact: true }).click();
  await writeFile(path.join(status.folder, "settings.json"), '{"kind":"settings","unknown":true}');
  await expect(observer.getByRole("list", { name: "Rejected files" })).toContainText(
    "settings.json",
  );
  await expect(board.locator(".config-gear")).toHaveAccessibleName(/1 rejected/);
  await nav.getByRole("button", { name: "Forges", exact: true }).click();
  await evaluateSettings(writer, () =>
    window.desktop.saveSetup({ forges: { github: false, gitlab: true } }),
  );
  await expect(observer.getByRole("switch", { name: "GitHub", exact: true })).not.toBeChecked();
});
test("data views: repository removal reaches an already open Settings inventory", {
  timeout: deadline(45_000),
}, async (context) => {
  const { writer, observer, nav } = await twoBoards(context);
  const repository = (await writer.evaluate(() => window.desktop.workspace())).repositories[0];
  await nav.getByRole("button", { name: "Repositories", exact: true }).click();
  await expect(observer.getByText(repository.name, { exact: true }).last()).toBeVisible();
  await evaluateSettings(
    writer,
    async ({ folder, repository }) => {
      await window.desktop.saveSetup({ codeFolder: folder });
      await window.desktop.scanCode("view-repositories", folder, () => {});
      await window.desktop.editRepositories([repository], false);
    },
    { folder: path.dirname(repository.path), repository: repository.path },
  );
  await expect(
    observer.locator(".repository-hosts").getByText(repository.name, { exact: true }),
  ).toHaveCount(0);
});
test("data views: main write-to-push latency is measured with the real sandboxed bridge", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const timings = await evaluateSettings(page, measureSettingsPushes, [
    true,
    false,
    true,
    false,
    true,
  ]);
  context.diagnostic(`write-to-push milliseconds: ${JSON.stringify(timings)}`);
  assert.ok(Math.max(...timings) < deadline(2000), JSON.stringify(timings));
});

test("data views: checkout, session and agent lifecycle changes publish across boards", {
  timeout: deadline(60_000),
}, async (context) => {
  const { writer, board: observer } = await twoBoards(context);
  const repository = (await writer.evaluate(() => window.desktop.workspace())).repositories[0].path;
  // Older system Git cannot add a worktree from an unborn repository. Give
  // this lifecycle fixture a HEAD before testing checkout publication.
  gitSync([
    "-C",
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-qm",
    "Fixture",
  ]);
  await observer.evaluate((repository) => {
    window.pushedViews = {};
    window.viewDisposers = [
      window.desktop.subscribeView("worktrees", { repository }, (snapshot) => {
        window.pushedViews.worktrees = snapshot;
      }),
      window.desktop.subscribeView("sessions", {}, (snapshot) => {
        window.pushedViews.sessions = snapshot;
      }),
      window.desktop.subscribeView("agents", { machine: "local" }, (snapshot) => {
        window.pushedViews.agents = snapshot;
      }),
    ];
  }, repository);
  await observer.waitForFunction(() =>
    ["worktrees", "sessions", "agents"].every((view) => window.pushedViews[view]?.data),
  );
  const previousAgents = await observer.evaluate(() => window.pushedViews.agents.revision);
  await writer.evaluate(() => window.desktop.scanAgents(true));
  await observer.waitForFunction(
    (revision) => window.pushedViews.agents.revision > revision,
    previousAgents,
  );
  const checkout = await writer.evaluate(
    (repository) => window.desktop.createWorktree(repository, "view-channel"),
    repository,
  );
  await observer.waitForFunction(
    (checkout) => window.pushedViews.worktrees.data.some((row) => row.path === checkout.path),
    checkout,
  );
  await expect(
    observer.getByRole("button", { name: "Actions for view-channel", exact: true }),
  ).toBeVisible();
  await writer.evaluate(() => window.desktop.sidebarCommand({ kind: "home-shell" }));
  await observer.waitForFunction(() =>
    window.pushedViews.sessions.data.some((row) => row.kind === "shell" && !row.exited),
  );
  const id = await observer.evaluate(
    () => window.pushedViews.sessions.data.find((row) => row.kind === "shell" && !row.exited).id,
  );
  await stopSession(writer, id);
  await observer.waitForFunction(
    (id) => window.pushedViews.sessions.data.find((row) => row.id === id)?.exited,
    id,
  );
  await observer.evaluate(() => {
    for (const off of window.viewDisposers) off();
  });
});
