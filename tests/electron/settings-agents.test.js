const { fixturePrompt } = require("./agent-isolation.js");
const { codexFixture } = require("./agent-fixture.js");
const { publishFixtureRecord } = require("./fixture-records.js");
const { evidencePath } = require("../helpers/evidence.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { access, mkdir, mkdtemp, readFile, realpath, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  assertAccessible,
  boardPage,
  confirmationPage,
  launchApp,
  openSettingsScreen,
  closeSettingsScreen,
  waitForSettingsScreen,
  evaluateSettings,
  quitAndWait,
  removeAfterApps,
  stopSession,
} = require("./harness.js");

test("a Settings agent toggle preserves another agent's held file change", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettingsScreen(board, "agents");
  const claude = settings.getByRole("checkbox", { name: "Enable Claude Code", exact: true });
  const codex = settings.getByRole("checkbox", { name: "Enable Codex", exact: true });
  await claude.check();
  await codex.check();
  const status = () => board.evaluate(() => window.desktop.configStatus());
  const file = path.join((await status()).folder, "settings.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...config, agents: { ...config.agents, claude: false } }));
  const held = async () => (await status()).pending?.detail;
  await expect.poll(held).toContain("agents.claude");
  await expect(claude).toBeChecked();

  await codex.uncheck();
  await expect
    .poll(() =>
      settings.evaluate(async () => (await window.desktop.setupState()).settings.agents.codex),
    )
    .toBe(false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).agents, {
    ...config.agents,
    claude: false,
    codex: false,
  });
  await expect.poll(held).toContain("agents.claude");
  await expect(claude).toBeChecked();
});

test("Environment settings reach a launched shell; main refuses reserved names", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const settings = await openSettingsScreen(page, "environment");
  const refused = await settings.evaluate(() =>
    window.desktop
      .saveEnvironment({
        scope: "all",
        previous: null,
        name: "FOOM_CONTROL_TOKEN",
        value: "x",
        secret: false,
      })
      .then(
        () => "saved",
        (error) => String(error),
      ),
  );
  assert.match(refused, /foom-error:operation-failed/);
  const state = await settings.evaluate(async () => {
    const save = (scope, name, value) =>
      window.desktop.saveEnvironment({ scope, previous: null, name, value, secret: false });
    await save("all", "HTTPS_PROXY", "http://127.0.0.1:9");
    await save("all", "NO_PROXY", ".corp.example");
    await save("codex", "AGENT_ONLY_215", "codex");
    return window.desktop.environmentState();
  });
  assert.deepEqual(
    state.lists.all.map((row) => row.name),
    ["HTTPS_PROXY", "NO_PROXY"],
  );
  await closeSettingsScreen(settings);
  const id = await page.evaluate(async () => {
    const terminal = await window.desktop.create(80, 24);
    window.environmentExited = false;
    window.desktop.onExit((exited) => {
      if (exited === terminal.id) window.environmentExited = true;
    });
    return terminal.id;
  });
  const command =
    process.platform === "win32"
      ? 'Write-Output ("ENV_" + "READ:" + $env:HTTPS_PROXY + "|" + $env:NO_PROXY + "|" + $env:AGENT_ONLY_215 + "|")'
      : 'printf \'ENV_%s:%s|%s|%s|\\n\' READ "$HTTPS_PROXY" "$NO_PROXY" "$AGENT_ONLY_215"';
  await page.evaluate(({ id, command }) => window.desktop.input(id, command + "; exit\r"), {
    id,
    command,
  });
  await page.waitForFunction(() => window.environmentExited);
  const line = (await page.evaluate((id) => window.desktop.tail(id, 40), id)).find((entry) =>
    entry.startsWith("ENV_READ:"),
  );
  assert.equal(line, "ENV_READ:http://127.0.0.1:9|.corp.example,localhost,127.0.0.1,::1||");
});

test("Settings persists literal agent defaults and discloses bypass once per agent", {
  timeout: deadline(60_000),
}, async (context) => {
  const { copyFile, chmod } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-default-args-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const output = path.join(root, "argv.json");
  await Promise.all([bin, home, repo].map((directory) => mkdir(directory)));
  // A real Node executable is a cross-platform fixture agent. Its unrecognized version
  // falls back to output evaluation; --eval records execArgv plus positional argv.
  const executable = path.join(bin, process.platform === "win32" ? "claude.exe" : "claude");
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o755);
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
  const profile = path.join(root, "profile");
  const app = await launchApp(context, {
    fixture: "agent",
    args: [`--user-data-dir=${profile}`],
    env: { HOME: home, PATH: bin, TEST_ARGV: output },
  });
  const page = await boardPage(app);
  await app.evaluate(({ dialog }, repo) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [repo] });
  }, repo);
  const repository = await page.evaluate(() => window.desktop.addRepository());
  assert.ok(repository);
  const settings = await openSettingsScreen(page, "agents");
  const input = settings.getByLabel("Claude Code default arguments");
  await expect(input).toBeVisible();
  await input.fill("--settings={}");
  await settings.getByRole("heading", { name: "Agents", exact: true }).click();
  await expect(settings.locator(".agent-global-row [role=alert]")).toHaveText(
    "Unable to update settings.",
  );
  const args = [
    "--eval",
    `const publish = ${publishFixtureRecord.toString().replaceAll("\n", " ")}; publish(process.env.TEST_ARGV, JSON.stringify([...process.execArgv, ...process.argv.slice(1)])); setInterval(() => {}, 1000)`,
    "value with spaces",
    "'literal quotes'",
    "$(not-a-command); &",
    "--dangerously-skip-permissions",
  ];
  await input.fill(`${args.join("\r\n")}\r\n\r\n`);
  await settings.getByRole("heading", { name: "Agents", exact: true }).click();
  let disclosure = await confirmationPage(app, "Save bypass defaults for Claude Code?");
  await expect(disclosure.getByRole("alertdialog")).toHaveAccessibleName(
    "Save bypass defaults for Claude Code?",
  );
  await expect(disclosure.getByRole("alertdialog")).toContainText(
    "A worktree is not a sandbox. With these arguments, the agent can act as you anywhere on the machine.",
  );
  await expect(disclosure.getByRole("button", { name: "Cancel" })).toBeFocused();
  const { AxeBuilder } = require("@axe-core/playwright");
  const disclosureScan = await new AxeBuilder({ page: disclosure }).setLegacyMode().analyze();
  assert.deepEqual(disclosureScan.violations, []);
  await disclosure.keyboard.press("Enter");
  await expect(settings.locator(".agent-global-row [role=alert]")).toHaveText(
    "Unable to update settings.",
  );
  assert.deepEqual(
    (await page.evaluate(() => window.desktop.setupState())).settings.agentArguments.claude ?? [],
    [],
  );
  await input.focus();
  await settings.getByRole("heading", { name: "Agents", exact: true }).click();
  disclosure = await confirmationPage(app, "Save bypass defaults for Claude Code?");
  await disclosure.getByRole("button", { name: "Save bypass defaults", exact: true }).click();
  // Errors clear and the disclosure closes before saving finishes. The field stays
  // disabled until saveSetup settles, including both config and profile writes.
  await expect(input).toBeEnabled();
  await expect(settings.locator(".agent-global-row [role=alert]")).toHaveCount(0);
  await settings.getByRole("heading", { name: "Agents", exact: true }).click();
  await expect(settings.locator(".agent-global-row [role=alert]")).toHaveCount(0);
  await expect(disclosure.getByRole("alertdialog")).toHaveCount(0);
  const persisted = JSON.parse(
    await readFile(path.join(profile, "settings.json"), "utf8"),
  ).settings;
  assert.equal(persisted.agentArguments, undefined);
  const configArguments = JSON.parse(
    await readFile(path.join(home, ".foom/config/settings.json"), "utf8"),
  ).agentArguments;
  assert.deepEqual(configArguments.claude, args);
  assert.equal(persisted.agentBypassAcknowledged.claude, true);
  await assertAccessible(settings);
  await closeSettingsScreen(settings);
  await page.evaluate(
    (repo) =>
      window.desktop.sidebarCommand({
        kind: "launch",
        repository: repo,
        worktree: repo,
        run: "claude",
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
  await expect(page.locator(".session-bypass")).toHaveText("◇ Bypass");
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({ agentArguments: { claude: [], codex: [], agy: [] } }),
  );
  await expect(page.locator(".session-bypass")).toHaveText("◇ Bypass");
});

test("sidebar config agent menu launches a new config session in each window", {
  timeout: deadline(60_000),
}, async (context) => {
  const { chmod, copyFile } = require("node:fs/promises");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-config-menu-")));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  await Promise.all([bin, home].map((directory) => mkdir(directory)));
  const executable = path.join(bin, process.platform === "win32" ? "claude.exe" : "claude");
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o755);
  const app = await launchApp(context, { fixture: "agent", home, env: { HOME: home, PATH: bin } });
  const first = await boardPage(app);
  await evaluateSettings(first, () =>
    window.desktop.saveSetup({
      agents: { claude: true, codex: false, agy: false },
      agentArguments: {
        claude: [
          "--eval",
          "console.log('CONFIG_MENU_READY '+JSON.stringify(process.argv.slice(1)));process.stdin.resume()",
        ],
        codex: [],
        agy: [],
      },
    }),
  );
  const settings = await openSettingsScreen(first);
  await expect(settings.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await first.locator(".config-gear").click();
  await expect(first.getByRole("menuitem", { name: "Via Codex" })).toHaveCount(0);
  // Settings changes the already open launcher without another gear click.
  const launcher = first.getByRole("menuitem", { name: "Via Claude Code" });
  await expect(launcher).toBeVisible();
  await settings.evaluate(() => window.desktop.editAgent("claude", false));
  await expect(launcher).toHaveCount(0);
  await settings.evaluate(() => window.desktop.editAgent("claude", true));
  await expect(launcher).toBeVisible();
  if (process.env.FOOM_UI_SCREENSHOTS)
    await first.screenshot({
      path: evidencePath(path.join(evidencePath("ui_screenshots"), "sidebar-config-via-agent.png")),
      animations: "disabled",
    });
  await first.getByRole("menuitem", { name: "Via Claude Code" }).focus();
  await first.getByRole("menuitem", { name: "Via Claude Code" }).press("Enter");
  await expect(settings.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
  await expect(first.locator(".terminal-tile[data-empty=false]")).toHaveCount(1);
  let id;
  await expect
    .poll(async () => {
      const sessions = (await first.evaluate(() => window.desktop.workspace())).terminals;
      id = sessions.find((session) => session.config)?.id;
      return id;
    })
    .toBeTruthy();
  await expect
    .poll(async () =>
      first.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id),
    )
    .toContain("CONFIG_MENU_READY");
  assert.equal(
    (await first.evaluate(() => window.desktop.workspace())).terminals[0].worktree,
    path.join(home, ".foom", "config"),
  );
  const greetingTail = await first.evaluate(
    async (id) => (await window.desktop.tail(id, 40)).join(""),
    id,
  );
  assert.match(greetingTail, /CONFIG_MENU_READY \["Read AGENTS\.md, then greet the user/);
  assert.match(greetingTail, /Ask what they would like to change\."\]/);
  await first.screenshot({
    path: evidencePath("sidebar-config-launched.png"),
    animations: "disabled",
  });
  await first.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((page) => page.url() === "app://bundle/index.html").length)
    .toBe(2);
  const second = app
    .windows()
    .find((page) => page !== first && page.url() === "app://bundle/index.html");
  await expect(second.getByRole("button", { name: "Foom menu" })).toBeVisible();
  const menu = await second.evaluate(() => window.desktop.appMenu.commands());
  assert.ok(!JSON.stringify(menu).includes("via-"));
  await second.locator(".config-gear").click();
  await second.getByRole("menuitem", { name: "Via Claude Code" }).click();
  await expect(second.locator(".terminal-tile[data-empty=false]")).toHaveCount(1);
  assert.equal(
    (await first.evaluate(() => window.desktop.workspace())).terminals.filter(
      (session) => session.config,
    ).length,
    2,
  );
  const configIds = (await second.evaluate(() => window.desktop.workspace())).terminals
    .filter((session) => session.config)
    .map((session) => session.id);
  assert.equal(new Set(configIds).size, 2);
  for (const configId of configIds) {
    await expect
      .poll(() =>
        second.evaluate(async (id) => (await window.desktop.tail(id, 40)).join(""), configId),
      )
      .toMatch(/CONFIG_MENU_READY \["Read AGENTS\.md, then greet the user/);
  }
  await evaluateSettings(first, () =>
    window.desktop.saveSetup({ agents: { claude: false, codex: false, agy: false } }),
  );
  await assert.rejects(
    second.evaluate(() => window.desktop.appMenu.execute("via-claude")),
    /foom-error:operation-failed/,
  );
  // Stop both agents through their owning boards before the shared app teardown.
  await stopSession(first, id);
  const secondId = configIds.find((configId) => configId !== id);
  assert.ok(secondId);
  await stopSession(second, secondId);
});

test("footer config gear opens Settings and launches two independent docked Shells", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const gear = page.locator(".config-gear");
  const dock = page.locator(".config-dock");
  await expect(dock).toHaveCount(0);
  await gear.press("Enter");
  const panel = page.getByRole("dialog", { name: "Foom config details and commands" });
  await expect(gear).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByRole("menuitem").first()).toContainText("Settings");
  await panel.getByRole("menuitem", { name: /^Shell/ }).click();
  const session = dock.locator(".board-row").first();
  await expect(session).toBeVisible();
  await session.press("Enter");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await gear.click();
  await expect(panel.getByRole("menuitem", { name: /^Shell/ })).not.toContainText("running");
  await panel.getByRole("menuitem", { name: /^Shell/ }).click();
  await expect(dock.locator(".board-row")).toHaveCount(2);
  await expect(page.locator(".terminal-tile[data-empty=false]")).toHaveCount(2);
  const shells = (await page.evaluate(() => window.desktop.workspace())).terminals.filter(
    (row) => row.config,
  );
  assert.equal(shells.length, 2);
  assert.notEqual(shells[0].id, shells[1].id);
  for (const shell of shells) {
    assert.equal(shell.kind, "shell");
    assert.equal(shell.worktree, shells[0].worktree);
    await expect
      .poll(() =>
        page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), shell.id),
      )
      .toMatch(fixturePrompt);
  }
  await gear.click();
  await panel.getByRole("menuitem", { name: /^Settings/ }).click();
  const settings = await waitForSettingsScreen(page);
  await expect(settings.getByRole("region", { name: "Settings" })).toBeVisible();
  await assertAccessible(page);
});

test("Pi Settings card discloses project trust bypass and keeps MCP roles unavailable", async (context) => {
  const { copyFile, chmod } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-pi-settings-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  await Promise.all([bin, home].map((directory) => mkdir(directory)));
  const executable = path.join(bin, process.platform === "win32" ? "pi.exe" : "pi");
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o755);
  const app = await launchApp(context, { fixture: "agent", home, env: { HOME: home, PATH: bin } });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "agents");
  const input = page.getByLabel("Pi default arguments");
  await expect(input).toBeVisible();
  const scan = await page.evaluate(() => window.desktop.scanAgents(true));
  const pi = scan.agents.find((agent) => agent.id === "pi");
  assert.equal(pi.name, "Pi");
  assert.equal(pi.resume, true);
  assert.equal(pi.hooks, false);
  assert.equal(pi.mcp, false);
  assert.equal(pi.restoreControl, false);
  await input.fill("--approve");
  await input.blur();
  const disclosure = await confirmationPage(app, "Save bypass defaults for Pi?");
  await expect(disclosure.getByRole("alertdialog")).toHaveAccessibleName(
    "Save bypass defaults for Pi?",
  );
  await disclosure.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(
    (await page.evaluate(() => window.desktop.setupState())).settings.agentArguments.pi ?? [],
    [],
  );
  await input.fill("-a");
  await input.blur();
  await expect(disclosure.getByRole("alertdialog")).toHaveAccessibleName(
    "Save bypass defaults for Pi?",
  );
  await disclosure.getByRole("button", { name: "Save bypass defaults", exact: true }).click();
  await expect(input).toBeEnabled();
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.desktop.setupState())).settings.agentBypassAcknowledged
          .pi,
    )
    .toBe(true);
  assert.deepEqual(
    (await page.evaluate(() => window.desktop.setupState())).settings.agentArguments.pi,
    ["-a"],
  );
  await expect(
    page.getByRole("button", { name: "Re-check This computer", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({ path: "test-results/pi-agent-settings.png", animations: "disabled" });
});

async function useLocalInstallerFixture(app, root) {
  await app.evaluate(
    (_electron, { modulePath, directory }) => {
      const load = process.getBuiltinModule("node:module").createRequire(modulePath);
      const { Workspace } = load(modulePath);
      const original = Workspace.prototype.startLocalAgentInstall;
      Workspace.prototype.startLocalAgentInstall = async function (id) {
        const config = this.owner.deps.config;
        const previous = config.cliDirectory;
        globalThis.installerRunning = () =>
          this.snapshot().terminals.some((row) => row.recipe && !row.exited);
        config.cliDirectory = directory;
        try {
          return await original.call(this, id);
        } finally {
          config.cliDirectory = previous;
        }
      };
    },
    { modulePath: path.resolve("build/main/workspace/workspace.js"), directory: root },
  );
}

async function secondBoard(app, board) {
  await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((window) => window.url() === "app://bundle/index.html").length)
    .toBe(2);
  const other = app
    .windows()
    .find((window) => window !== board && window.url() === "app://bundle/index.html");
  assert.ok(other);
  return other;
}

async function openInstallerBoards(app) {
  const board = await boardPage(app);
  const other = await secondBoard(app, board);
  const page = await openSettingsScreen(board, "agents");
  const closeOwner = async () => {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
        .close(),
    );
    const dialog = await confirmationPage(app, "Stop the install?");
    await dialog.getByRole("button", { name: "Stop", exact: true }).click();
  };
  return { board, page, other, closeOwner };
}

async function crashInstallerOwner(app, owner, other) {
  const survivor = await app.browserWindow(other);
  const otherPid = await survivor.evaluate((window) => window.webContents.getOSProcessId());
  const pid = await owner.evaluate((window) => {
    const contents = window.webContents;
    contents.once("render-process-gone", (_event, details) => {
      globalThis.installerRendererLoss = details.reason;
    });
    return contents.getOSProcessId();
  });
  if (process.platform === "linux") {
    // A renderer-directed crash can stall on Linux CI. Kill only the isolated
    // owner renderer, without requiring it to process a crash request.
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.ok(otherPid > 1);
    assert.notEqual(pid, otherPid);
    assert.notEqual(pid, app.process().pid);
    process.kill(pid, "SIGKILL");
  } else {
    await owner.evaluate((window) => window.webContents.forcefullyCrashRenderer());
  }
  await expect
    .poll(() => app.evaluate(() => globalThis.installerRendererLoss))
    .toMatch(/^(crashed|killed)$/);
}

async function delayedInstallerRemoval(app, board) {
  const id = await board.evaluate(
    async () =>
      (await window.desktop.workspace()).terminals.find((row) => row.recipe && !row.exited)?.id,
  );
  assert.ok(id);
  const other = await secondBoard(app, board);
  const owner = await app.browserWindow(board);
  await app.evaluate(
    ({ dialog }, { entry, id }) => {
      const load = process.getBuiltinModule("node:module").createRequire(entry);
      const { TerminalHostClient } = load("./terminals/terminal-host-client.js");
      const { Workspace } = load("./workspace/workspace.js");
      const receive = TerminalHostClient.prototype.receive;
      const removed = Workspace.prototype.removed;
      const healthy = Promise.withResolvers();
      globalThis.hostAnswered = healthy.promise;
      const counts = { kills: 0, absent: 0, removals: 0 };
      globalThis.removalCounts = counts;
      let delayed;
      // Hold only the acknowledgement. The real utility host has already
      // removed the ID and still answers the production liveness probe.
      TerminalHostClient.prototype.receive = function (child, message) {
        if (message.id === id && this.pending.get(message.request)?.type === "kill") {
          counts.kills++;
          if (counts.kills === 1 && message.type === "result") {
            delayed = message;
            return;
          }
          if (message.reason === "unknown-terminal") counts.absent++;
        }
        receive.call(this, child, message);
        if (delayed && message.type === "pong") {
          receive.call(this, child, delayed);
          delayed = undefined;
          healthy.resolve();
        }
      };
      Workspace.prototype.removed = function (session) {
        if (session === id) counts.removals++;
        return removed.call(this, session);
      };
      dialog.showMessageBox = async () => ({ response: 0 });
    },
    { entry: path.resolve("build/main/main.js"), id },
  );
  await crashInstallerOwner(app, owner, other);
  await app.evaluate(() => globalThis.hostAnswered);
  await expect
    .poll(() => app.evaluate(() => globalThis.removalCounts))
    .toEqual({
      kills: 2,
      absent: 1,
      removals: 1,
    });
  await expect
    .poll(() =>
      owner.evaluate(
        (window) =>
          !window.webContents.isCrashed() &&
          window.webContents.getURL() === "app://bundle/index.html",
      ),
    )
    .toBe(true);
  await owner.evaluate((window) => window.close());
  await expect.poll(() => owner.evaluate((window) => window.isDestroyed())).toBe(true);
  assert.equal(other.isClosed(), false);
  assert.equal(await app.evaluate(() => globalThis.removalCounts.removals), 1);
}

async function preflightInstaller(context, mode) {
  const root = await mkdtemp(path.join(tmpdir(), "foom-preflight-install-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const code = path.join(root, "code");
  const repo = path.join(code, "project");
  await mkdir(bin);
  await mkdir(repo, { recursive: true });
  isolatedGit(["init", "-q", "-b", "main", repo]);
  await writeFile(
    path.join(bin, "codex"),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.155.1"; fi\n',
    { mode: 0o755 },
  );
  await writeFile(
    path.join(root, "foom"),
    "#!/bin/sh\necho Fixture installer ready\nread answer\n",
    {
      mode: 0o755,
    },
  );
  const app = await launchApp(context, { fixture: "first-run", env: { PATH: bin } });
  await useLocalInstallerFixture(app, root);
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
  }, code);
  let board = await boardPage(app);
  await board.emulateMedia({ reducedMotion: "reduce" });
  await board.getByRole("button", { name: "Start preflight" }).click();
  for (const id of ["codex", "claude"]) {
    const toggle = board.locator(`#agent-card-${id}`).getByRole("switch");
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  const install = (page) => page.locator("#agent-card-claude");
  const start = (page) => install(page).getByRole("button", { name: "Install", exact: true });
  await start(board).click();
  await expect(install(board).locator(".xterm-screen")).toContainText("Fixture installer ready");
  if (mode === "delayed-kill") return delayedInstallerRemoval(app, board);
  if (mode === "reload") {
    const runningRecipe = () =>
      board.evaluate(
        async () =>
          (await window.desktop.workspace()).terminals.find((row) => row.recipe && !row.exited)?.id,
      );
    const original = await runningRecipe();
    assert.ok(original);
    const reloaded = board.waitForEvent("domcontentloaded");
    await app.evaluate(({ BrowserWindow }) => {
      const owner = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      owner.webContents.reload();
    });
    await reloaded;
    await board.getByRole("button", { name: "Start preflight" }).click();
    await expect(install(board).locator(".xterm-screen")).toContainText("Fixture installer ready");
    await expect(install(board).getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    await expect(start(board)).toBeDisabled();
    assert.equal(await runningRecipe(), original);
  }
  const ownerPage = board;
  const owner = await app.browserWindow(ownerPage);
  const crash = mode === "crash" || mode === "pending-stop";
  if (crash) {
    board = await secondBoard(app, board);
    await board.emulateMedia({ reducedMotion: "reduce" });
    await board.getByRole("button", { name: "Start preflight" }).click();
    await expect(install(board).getByRole("switch")).toBeChecked();
    await expect(install(board).getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  }
  const next = board.getByRole("button", { name: "Continue", exact: true });
  await next.click();
  await board.getByRole("button", { name: "Choose folder…" }).click();
  await expect(board.getByRole("checkbox", { name: "project" })).toBeChecked();
  await next.click();
  const launch = board.getByRole("button", { name: "Launch", exact: true });
  await launch.click();
  const blocked = board.getByRole("dialog", { name: "Action failed" });
  await expect(blocked).toContainText("Finish or stop the installer in Agents before launching.");
  assert.equal(
    (await board.evaluate(() => window.desktop.setupState())).settings.setupComplete,
    false,
  );
  await blocked.getByRole("button", { name: "Dismiss" }).click();
  if (crash) {
    assert.equal(await app.evaluate(() => globalThis.installerRunning()), true);
    if (mode === "pending-stop") {
      await app.evaluate((_electron, directory) => {
        const load = process.getBuiltinModule("node:module").createRequire(directory);
        const { TerminalHostClient } = load("./terminals/terminal-host-client.js");
        const { Workspace } = load("./workspace/workspace.js");
        const stop = TerminalHostClient.prototype.stop;
        const removed = Workspace.prototype.removed;
        const gate = Promise.withResolvers();
        globalThis.releaseStop = gate.resolve;
        globalThis.installerCalls = { stops: 0, removals: 0 };
        TerminalHostClient.prototype.stop = async function (id) {
          globalThis.installerCalls.stops++;
          await gate.promise;
          return stop.call(this, id);
        };
        Workspace.prototype.removed = function (id) {
          globalThis.installerCalls.removals++;
          return removed.call(this, id);
        };
      }, path.resolve("build/main/main.js"));
      await install(ownerPage).getByRole("button", { name: "Stop", exact: true }).click();
      await expect.poll(() => app.evaluate(() => globalThis.installerCalls.stops)).toBe(1);
    }
    try {
      await crashInstallerOwner(app, owner, board);
      if (mode === "pending-stop") await app.evaluate(() => globalThis.releaseStop());
      await expect.poll(() => app.evaluate(() => globalThis.installerRunning())).toBe(false);
      assert.equal(await owner.evaluate((window) => window.isDestroyed()), false);
      await launch.click();
      await expect
        .poll(() =>
          board.evaluate(async () => (await window.desktop.setupState()).settings.setupComplete),
        )
        .toBe(true);
      assert.equal(await owner.evaluate((window) => window.webContents.isCrashed()), true);
      if (mode === "pending-stop") {
        await expect
          .poll(() => app.evaluate(() => globalThis.installerCalls))
          .toEqual({ stops: 1, removals: 1 });
      }
    } finally {
      // Quit diagnostics inspect each page, which requires a live renderer.
      await owner.evaluate((window) => {
        window.destroy();
      });
    }
    return;
  }
  const steps = board.getByRole("navigation", { name: "Preflight steps" });
  await steps.getByRole("button", { name: /Agents/ }).click();
  const claude = install(board).getByRole("switch");
  await claude.click();
  await expect(claude).not.toBeChecked();
  await expect(install(board).locator(".xterm-screen")).toContainText("Fixture installer ready");
  const finish = (page) =>
    page.evaluate(async () => {
      const { id } = (await window.desktop.workspace()).terminals.find(
        (row) => row.recipe && !row.exited,
      );
      await window.desktop.input(id, "finish\r");
    });
  if (mode !== "finish") {
    await install(board).getByRole("button", { name: "Stop", exact: true }).click();
    await expect
      .poll(() =>
        board.evaluate(async () =>
          (await window.desktop.workspace()).terminals.some((row) => row.recipe),
        ),
      )
      .toBe(false);
  } else {
    await finish(board);
    await expect(install(board).getByText("Done", { exact: true })).toBeVisible();
  }
  await claude.click();
  await expect(claude).toBeChecked();
  await steps.getByRole("button", { name: /Go \/ no-go/ }).click();
  await launch.click();
  await board.getByText("Click or press Esc to continue").waitFor();
  await board.keyboard.press("Escape");
  await expect(board.locator(".board-home")).toBeVisible();

  const settings = await openSettingsScreen(board, "agents");
  await settings.getByRole("tab", { name: "Machines", exact: true }).click();
  await install(settings).getByRole("button", { name: "Attempt install", exact: true }).click();
  await expect(install(settings).locator(".xterm-screen")).toContainText("Fixture installer ready");
  await finish(settings);
  await expect(
    install(settings).getByText("Installer exited · code 0", { exact: true }),
  ).toBeVisible();
}

for (const [mode, name] of [
  ["finish", "preflight Launch waits for a running local installer"],
  ["stop", "preflight Launch succeeds after stopping a local installer"],
  ["crash", "preflight Launch on another board succeeds after the installer renderer crashes"],
  ["delayed-kill", "preflight owner closes after a delayed installer kill reply on a healthy host"],
  ["pending-stop", "preflight shares a pending manual installer Stop with crash cleanup"],
  ["reload", "preflight reattaches a running local installer after board reload"],
]) {
  test(
    name,
    {
      timeout: deadline(45_000),
      skip: process.platform === "win32",
    },
    (context) => preflightInstaller(context, mode),
  );
}

async function recipeTail(app, id) {
  return app.evaluate(({ BrowserWindow, ipcMain }, id) => {
    const sender = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/settings.html",
    ).webContents;
    return ipcMain._invokeHandlers.get("terminal:tail")(
      { sender, senderFrame: sender.mainFrame },
      id,
      10,
    );
  }, id);
}

test("one-click local agent installers stay in Settings and refuse untrusted selectors", {
  timeout: deadline(45_000),
  skip: process.platform === "win32",
}, async (context) => {
  const { writeFile } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-install-1071-"));
  removeAfterApps(context, root);
  // The production click/IPC/session path runs a fixture helper, never a vendor download.
  await writeFile(
    path.join(root, "foom"),
    '#!/bin/sh\nset -u\n: "$HOME" "$USER" "$LOGNAME" "$SHELL" "$PATH" "$TMPDIR" "$LANG"\n[ "$FOOM_SETTINGS_INSTALL" = "1" ] || exit 98\n[ -z "${INSTALL_FIXTURE_SECRET_1071-}" ] || exit 99\nprintf "Download https://claude.ai/install.sh\\nFixture installer: waiting for input\\n"\nread answer\nexit 7\n',
    { mode: 0o755 },
  );
  const app = await launchApp(context, { fixture: "empty-board" });
  await useLocalInstallerFixture(app, root);
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "agents");
  await page.evaluate(() =>
    window.desktop.saveEnvironment({
      scope: "all",
      previous: null,
      name: "INSTALL_FIXTURE_SECRET_1071",
      value: "never-forward",
      secret: false,
    }),
  );
  for (const value of ["unknown", "claude;id", { id: "claude", url: "https://untrusted.test" }]) {
    const refused = await page.evaluate(
      (id) =>
        window.desktop.localAgentInstall(id).then(
          () => false,
          () => true,
        ),
      value,
    );
    assert.equal(refused, true);
  }
  await page.evaluate(() =>
    window.desktop.saveSetup({ agents: { claude: false, codex: true, agy: true } }),
  );
  assert.equal(
    await page.evaluate(() =>
      window.desktop.localAgentInstall("claude").then(
        () => false,
        () => true,
      ),
    ),
    true,
  );
  await page.evaluate(() =>
    window.desktop.saveSetup({ agents: { claude: true, codex: true, agy: true } }),
  );

  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Agents", exact: true })
    .click();
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  const card = page.getByRole("region", { name: "Claude Code", exact: true });
  await expect(card.getByRole("button", { name: "Attempt install", exact: true })).toBeEnabled();
  assert.equal((await page.evaluate(() => window.desktop.workspace())).terminals.length, 0);
  await card.getByRole("button", { name: "Attempt install", exact: true }).click();
  await expect(card.getByRole("region", { name: "Install terminal" })).toBeVisible();
  await expect(card.locator(".xterm-screen")).toContainText("Fixture installer");
  const rows = (await page.evaluate(() => window.desktop.workspace())).terminals;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recipe, true);
  assert.equal(rows[0].agent, "shell");
  for (const mode of ["light", "dark"]) {
    await page.evaluate(
      (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
      mode,
    );
    await expect
      .poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
      .toBe(mode === "dark");
    await page
      .getByRole("region", { name: "Settings", exact: true })
      .screenshot({ path: evidencePath(`1071/local-install-${mode}.png`) });
  }
  await page.keyboard.press("Escape");
  const stop = await confirmationPage(app, "Stop the install?");
  await stop.getByRole("button", { name: "Keep open", exact: true }).click();
  await page.evaluate((id) => window.desktop.input(id, "finish\r"), rows[0].id);
  await expect(card.getByText("Installer exited · code 7", { exact: true })).toBeVisible();
  await expect(card.getByText("Install failed", { exact: true })).toBeVisible();
  await assertAccessible(page);
  await page.keyboard.press("Escape");
  await expect.poll(() => page.isClosed()).toBe(true);
});

for (const throwFirst of [false, true]) {
  test(throwFirst
    ? "Closing an installer window retries a one-time PTY termination exception"
    : "Closing an installer window escalates past SIGHUP and releases the next installer", {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  }, async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "foom-install-owner-close-"));
    removeAfterApps(context, root);
    const hangup = path.join(root, "hangup");
    const throwMarker = path.join(root, "throw");
    const installer = path.join(root, "foom");
    await writeFile(
      installer,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.at(-1) === "codex") {
  console.log("Second fixture installer");
  process.exit(0);
}
process.on("SIGHUP", () => fs.writeFileSync(${JSON.stringify(hangup)}, "ignored"));
console.log("Fixture installer PID: " + process.pid);
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const app = await launchApp(context, { fixture: "empty-board" });
    await useLocalInstallerFixture(app, root);
    if (throwFirst) {
      const terminalHost = path.resolve("build/terminal-host/terminal-host.js");
      const entry = path.join(root, "terminal-host.cjs");
      await writeFile(
        entry,
        `const { createRequire } = require("node:module");
const load = createRequire(${JSON.stringify(terminalHost)});
const pty = load("node-pty");
const spawn = pty.spawn;
let threw = false;
pty.spawn = (command, ...args) => {
  const terminal = spawn(command, ...args);
  if (command !== ${JSON.stringify(installer)}) return terminal;
  const kill = terminal.kill.bind(terminal);
  terminal.kill = (...signals) => {
    if (!threw) {
      threw = true;
      require("node:fs").writeFileSync(${JSON.stringify(throwMarker)}, "threw");
      throw Error("Fixture termination failed");
    }
    return kill(...signals);
  };
  return terminal;
};
load(${JSON.stringify(terminalHost)});
`,
      );
      await app.evaluate(
        ({ utilityProcess, dialog }, { entry, terminalHost }) => {
          const fork = utilityProcess.fork.bind(utilityProcess);
          utilityProcess.fork = (file, ...args) =>
            fork(file === terminalHost ? entry : file, ...args);
          dialog.showMessageBox = (owner, { message, detail, signal }) => {
            globalThis.fixtureCloseError = {
              owner: owner.webContents.getURL(),
              message,
              detail,
              abortable: Boolean(signal),
            };
            return Promise.resolve({ response: 0 });
          };
        },
        { entry, terminalHost },
      );
    }
    const { page, other, closeOwner } = await openInstallerBoards(app);
    await page.evaluate(() => window.desktop.saveSetup({ agents: { claude: true, codex: true } }));
    const { recipeSession: id } = await page.evaluate(() =>
      window.desktop.localAgentInstall("claude"),
    );
    assert.ok(id);
    const tail = (id) => recipeTail(app, id);
    let pid;
    await expect
      .poll(async () => {
        const text = (await tail(id)).join("\n");
        pid = Number(/Fixture installer PID: (\d+)/u.exec(text)?.[1]);
        return Number.isSafeInteger(pid) && pid > 0;
      })
      .toBe(true);
    const running = (board) =>
      board.evaluate(
        async (id) =>
          (await window.desktop.workspace()).terminals.some((row) => row.id === id && !row.exited),
        id,
      );
    if (throwFirst) {
      await closeOwner();
      await expect
        .poll(() => app.evaluate(() => globalThis.fixtureCloseError))
        .toEqual({
          owner: page.url(),
          message: "Unable to close window",
          detail: "Could not stop a Settings repair. Please try again.",
          abortable: true,
        });
      assert.equal(await readFile(throwMarker, "utf8"), "threw");
      assert.equal(page.isClosed(), false);
      await expect(page.getByRole("dialog", { name: "Stopping Settings repairs" })).toHaveCount(0);
      assert.equal(await running(page), true);
      process.kill(pid, 0);
    }
    const closed = page.waitForEvent("close");
    await closeOwner();
    await closed;
    assert.equal(await readFile(hangup, "utf8"), "ignored");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    const survivors = await other.evaluate(() => window.desktop.workspace());
    assert.equal(
      survivors.terminals.some((row) => row.id === id),
      false,
    );
    if (!throwFirst) {
      const reopened = await openSettingsScreen(other, "agents");
      const second = await reopened.evaluate(() => window.desktop.localAgentInstall("codex"));
      assert.ok(second.recipeSession);
      await expect
        .poll(async () => (await tail(second.recipeSession)).join("\n"))
        .toContain("Second fixture installer");
    }
  });
}

async function slowVendorFixture(context, cleanupMs) {
  const root = await mkdtemp(path.join(tmpdir(), "foom-install-close-cleanup-"));
  removeAfterApps(context, root);
  const cleanup = path.join(root, "cleanup-started");
  // Preserve the real vendor helper, its SIGHUP handler and its private staging.
  // Delay the removal at the filesystem boundary to model slow cleanup with one file.
  await writeFile(
    path.join(root, "foom"),
    `#!${process.execPath}
const fs = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
const remove = fs.rm;
process.env.TMPDIR = ${JSON.stringify(root)};
globalThis.fetch = async () => new Response("echo Fixture installer ready\\nread answer\\n");
fs.rm = async (directory, options) => {
  await fs.writeFile(${JSON.stringify(cleanup)}, directory);
  await delay(${cleanupMs});
  return remove(directory, options);
};
require(${JSON.stringify(path.resolve("build/node-common/local-agent-install.js"))})
  .installLocalAgent("claude")
  .then((code) => { process.exitCode = code; });
`,
    { mode: 0o755 },
  );
  const app = await launchApp(context, { fixture: "empty-board" });
  await useLocalInstallerFixture(app, root);
  return { app, cleanup };
}

async function clickSlowVendorInstaller(opener) {
  const page =
    opener.url() === "app://bundle/settings.html"
      ? opener
      : await openSettingsScreen(opener, "agents");
  await page.evaluate(() =>
    window.desktop.saveSetup({ agents: { claude: true }, interfaceTheme: "eclipse-light" }),
  );
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  const card = page.getByRole("region", { name: "Claude Code", exact: true });
  await card.getByRole("button", { name: "Attempt install", exact: true }).click();
  return card;
}

async function startSlowVendorInstaller(page) {
  const card = await clickSlowVendorInstaller(page);
  await expect(card.locator(".xterm-screen")).toContainText("Fixture installer ready");
}

function stoppingDialog(page) {
  return page.getByRole("dialog", { name: "Stopping Settings repairs" });
}

async function stagingDuringCleanup(cleanup) {
  await expect.poll(() => readFile(cleanup, "utf8").catch(() => "")).not.toBe("");
  const staging = await readFile(cleanup, "utf8");
  await access(path.join(staging, "install.sh"));
  return staging;
}

async function captureStopping(page, name) {
  await page.screenshot({ path: evidencePath(`1260/${name}.png`) });
}

test("Closing an installer window shows Stopping while the vendor helper cleans its staging directory", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, cleanup } = await slowVendorFixture(context, 2500);
  const { page, other, closeOwner } = await openInstallerBoards(app);
  await startSlowVendorInstaller(page);
  const closed = page.waitForEvent("close");
  await closeOwner();
  await expect(stoppingDialog(page).getByRole("status")).toHaveText("Stopping…");
  await expect(stoppingDialog(other)).toHaveCount(0);
  const staging = await stagingDuringCleanup(cleanup);
  await captureStopping(page, "stopping");
  await closed;
  await assert.rejects(access(staging), { code: "ENOENT" });
  assert.equal((await other.evaluate(() => window.desktop.workspace())).terminals.length, 0);
});

for (const route of ["app quit", "last board close"]) {
  test(`Confirmed ${route} shows Stopping while the vendor helper cleans its staging directory`, {
    skip:
      process.platform === "win32" ||
      (route === "last board close" && process.platform === "darwin"),
    timeout: deadline(60000),
  }, async (context) => {
    const { app, cleanup } = await slowVendorFixture(context, 4000);
    const boards = [];
    if (route === "app quit") {
      const { board, other } = await openInstallerBoards(app);
      boards.push(board, other);
    } else boards.push(await boardPage(app));
    await startSlowVendorInstaller(boards[0]);
    await quitAndWait(app, async () => {
      await app.evaluate(({ app, BrowserWindow }, route) => {
        if (route === "app quit") app.quit();
        else
          BrowserWindow.getAllWindows()
            .find((window) => window.webContents.getURL() === "app://bundle/index.html")
            .close();
      }, route);
      const dialog = await confirmationPage(app, /^Quit with /u);
      for (const board of boards) await expect(stoppingDialog(board)).toHaveCount(0);
      await dialog.getByRole("button", { name: "Stop all and quit" }).click();
      for (const board of boards)
        await expect(stoppingDialog(board).getByRole("status")).toHaveText("Stopping…");
      await stagingDuringCleanup(cleanup);
      if (route === "app quit") await captureStopping(boards[0], "quit-stopping");
    });
    await assert.rejects(access(await readFile(cleanup, "utf8")), { code: "ENOENT" });
  });
}

test("Cancelling app quit clears Stopping after an overlapping installer window close", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, cleanup } = await slowVendorFixture(context, 4000);
  const { board, page, other, closeOwner } = await openInstallerBoards(app);
  const shell = await other.evaluate(() => window.desktop.create(80, 24));
  await startSlowVendorInstaller(page);
  await closeOwner();
  await expect(stoppingDialog(page).getByRole("status")).toHaveText("Stopping…");
  await app.evaluate(({ app }) => app.quit());
  const dialog = await confirmationPage(app, /^Quit with /u);
  const staging = await stagingDuringCleanup(cleanup);
  await expect
    .poll(async () =>
      (await page.evaluate(() => window.desktop.workspace())).terminals.some((row) => row.recipe),
    )
    .toBe(false);
  await assert.rejects(access(staging), { code: "ENOENT" });
  await expect(stoppingDialog(page)).toHaveCount(0);
  // A Settings-owned dialog is destroyed when the confirmed close completes.
  const nativeQuit = await app.browserWindow(dialog);
  const settingsOwnsQuit = await nativeQuit.evaluate(
    (window, url) => window.getParentWindow()?.webContents.getURL() === url,
    page.url(),
  );
  await nativeQuit.dispose();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => page.isClosed()).toBe(true);
  if (settingsOwnsQuit) await expect.poll(() => dialog.isClosed()).toBe(true);
  else await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
  const reopened = await openSettingsScreen(board, "agents");
  await expect(stoppingDialog(reopened)).toHaveCount(0);
  const globalTab = reopened.getByRole("tab", { name: "Global", exact: true });
  await expect(globalTab).toBeEnabled();
  await globalTab.click();
  await expect(globalTab).toHaveAttribute("aria-selected", "true");
  await other.evaluate((id) => window.desktop.tail(id, 1), shell.id);
});

async function holdFixtureOwnerStop(app) {
  await app.evaluate(({ dialog }, path) => {
    const { TerminalHostClient } = process.getBuiltinModule("node:module").createRequire(path)(
      path,
    );
    const stop = TerminalHostClient.prototype.stop;
    TerminalHostClient.prototype.stop = function () {
      TerminalHostClient.prototype.stop = stop;
      return new Promise((_resolve, reject) => {
        globalThis.rejectFixtureOwnerStop = () => reject(new Error("Fixture stop failed"));
      });
    };
    globalThis.fixtureNativeErrors = [];
    dialog.showErrorBox = (title) => {
      globalThis.fixtureNativeErrors.push({ kind: "sync", title });
    };
    dialog.showMessageBox = (owner, { message, signal }) => {
      globalThis.fixtureNativeErrors.push({
        kind: "async",
        title: message,
        owner: owner.webContents.getURL(),
      });
      globalThis.fixtureOwnerErrorSignal = signal;
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve({ response: 0 }), { once: true });
      });
    };
  }, path.resolve("build/main/terminals/terminal-host-client.js"));
}

async function quitWhileOwnerStopIsHeld(app, page, closeOwner) {
  await closeOwner();
  await expect(stoppingDialog(page)).toBeVisible();
  await expect.poll(() => app.evaluate(() => !!globalThis.rejectFixtureOwnerStop)).toBe(true);
  await app.evaluate(({ app }) => app.quit());
  return confirmationPage(app, /^Quit with /u);
}

test("Confirmed app quit takes over after an overlapping owner stop rejects", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, cleanup } = await slowVendorFixture(context, 2500);
  await holdFixtureOwnerStop(app);
  const { page, other, closeOwner } = await openInstallerBoards(app);
  await startSlowVendorInstaller(page);
  await quitAndWait(app, async () => {
    try {
      const dialog = await quitWhileOwnerStopIsHeld(app, page, closeOwner);
      await dialog.getByRole("button", { name: "Stop all and quit" }).click();
      await expect(stoppingDialog(other)).toBeVisible();
    } finally {
      await app.evaluate(() => globalThis.rejectFixtureOwnerStop?.());
    }
    await stagingDuringCleanup(cleanup);
    assert.deepEqual(await app.evaluate(() => globalThis.fixtureNativeErrors), []);
  });
  await assert.rejects(access(await readFile(cleanup, "utf8")), { code: "ENOENT" });
});

for (const confirm of [false, true]) {
  test(confirm
    ? "Confirming app quit discards the deferred owner close error"
    : "Cancelling app quit reports the deferred owner close error and allows retry", {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  }, async (context) => {
    const { app, cleanup } = await slowVendorFixture(context, 2500);
    await holdFixtureOwnerStop(app);
    const { page, closeOwner } = await openInstallerBoards(app);
    const ownerUrl = page.url();
    await startSlowVendorInstaller(page);
    const failWhilePromptIsOpen = async () => {
      let prompt;
      try {
        prompt = await quitWhileOwnerStopIsHeld(app, page, closeOwner);
      } finally {
        await app.evaluate(() => globalThis.rejectFixtureOwnerStop?.());
      }
      await expect(stoppingDialog(page)).toHaveCount(0);
      await expect(prompt.getByRole("alertdialog")).toBeVisible();
      assert.deepEqual(await app.evaluate(() => globalThis.fixtureNativeErrors), []);
      return prompt;
    };
    if (confirm) {
      await quitAndWait(app, async () => {
        const prompt = await failWhilePromptIsOpen();
        await prompt.getByRole("button", { name: "Stop all and quit" }).click();
        await expect(stoppingDialog(page)).toBeVisible();
        await stagingDuringCleanup(cleanup);
        assert.deepEqual(await app.evaluate(() => globalThis.fixtureNativeErrors), []);
      });
    } else {
      const prompt = await failWhilePromptIsOpen();
      await prompt.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect
        .poll(() => app.evaluate(() => globalThis.fixtureNativeErrors))
        .toEqual([{ kind: "async", title: "Unable to close window", owner: ownerUrl }]);
      assert.equal(page.isClosed(), false);
      await app.evaluate(({ app }) => app.quit());
      const retry = await confirmationPage(app, /^Quit with /u);
      assert.equal(await app.evaluate(() => globalThis.fixtureOwnerErrorSignal.aborted), true);
      await quitAndWait(app, async () => {
        await retry.getByRole("button", { name: "Stop all and quit" }).click();
        await expect(stoppingDialog(page)).toBeVisible();
        await stagingDuringCleanup(cleanup);
      });
    }
    await assert.rejects(access(await readFile(cleanup, "utf8")), { code: "ENOENT" });
  });
}

test("Confirmed app quit shows Stopping for an installer awaiting its terminal create reply", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  const { app, cleanup } = await slowVendorFixture(context, 3800);
  await app.evaluate((_electron, path) => {
    const { TerminalHostClient } = process.getBuiltinModule("node:module").createRequire(path)(
      path,
    );
    const request = TerminalHostClient.prototype.request;
    TerminalHostClient.prototype.request = async function (command) {
      const reply = await request.call(this, command);
      if (command.type === "create" && command.spec.settingsRecipe) {
        await new Promise((resolve) => {
          globalThis.fixtureCreate = {
            release: resolve,
            async ready() {
              return (await this.client.tail(command.id, 10))
                .join("\n")
                .includes("Fixture installer ready");
            },
            client: this,
          };
        });
      }
      return reply;
    };
  }, path.resolve("build/main/terminals/terminal-host-client.js"));
  const page = await boardPage(app);
  await clickSlowVendorInstaller(page);
  await expect
    .poll(() => app.evaluate(() => globalThis.fixtureCreate?.ready() ?? false))
    .toBe(true);
  assert.equal((await page.evaluate(() => window.desktop.workspace())).terminals.length, 0);
  await quitAndWait(app, async () => {
    try {
      await app.evaluate(({ app }) => app.quit());
      const dialog = await confirmationPage(app, "Quit with 1 terminal running?");
      await dialog.getByRole("button", { name: "Stop all and quit" }).click();
      await expect(stoppingDialog(page)).toBeVisible();
      await stagingDuringCleanup(cleanup);
    } finally {
      await app.evaluate(() => {
        globalThis.fixtureCreate?.release();
      });
    }
  });
  await assert.rejects(access(await readFile(cleanup, "utf8")), { code: "ENOENT" });
});

for (const agent of ["claude", "codex", "agy", "copilot", "opencode", "pi"])
  test(`bundled ${agent} installer receives account environment locally and on registered hosts`, {
    timeout: deadline(30000),
    skip: process.platform === "win32",
  }, async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "foom-installer-env-"));
    removeAfterApps(context, root);
    const shell = path.join(root, "fixture-login-shell");
    await writeFile(shell, `#!/bin/sh\nprintf '\\000FOOM_PATH\\000%s\\000' '${root}'\n`, {
      mode: 0o755,
    });
    const startup = path.join(root, "fixture-bash-env.sh");
    await writeFile(startup, 'printf startup > "$HOME/startup-ran"\n');
    const body = `#!/bin/sh
set -eu
: "$HOME" "$USER" "$LOGNAME" "$SHELL" "$PATH" "$TMPDIR" "$LANG" "$XDG_CONFIG_HOME"
[ "$HOME" = '${root}' ]
[ "$PATH" = '${root}' ]
[ "$XDG_CONFIG_HOME" = '${root}/config' ]
${agent === "codex" ? '[ "$CODEX_NON_INTERACTIVE" = "1" ]' : '[ -z "${CODEX_NON_INTERACTIVE+x}" ]'}
[ -z "\${BASH_ENV+x}" ]
[ ! -e "$HOME/startup-ran" ]
[ -z "\${FOOM_TOKEN+x}" ]
[ -z "\${foom_token+x}" ]
[ -z "\${FOOM_SETTINGS_INSTALL+x}" ]
[ -z "\${ANTHROPIC_API_KEY+x}" ]
[ -z "\${CODEX_API_KEY+x}" ]
[ -z "\${GITHUB_TOKEN+x}" ]
/bin/mkdir -p "$HOME/.local"
echo FIXTURE_ENV_READY
`;
    const bootstrap = path.join(root, "helper.cjs");
    await writeFile(
      bootstrap,
      `
const {createRequire}=require('node:module');
const load=createRequire(${JSON.stringify(path.resolve("build/main/main.js"))});
globalThis.fetch=async()=>new Response(${JSON.stringify(body)});
(async()=>{
 const agent=process.argv[3];
 if(process.argv[2]==='local') return load('../node-common/local-agent-install.js').installLocalAgent(agent);
 const {hostLoginEnvironment}=load('../terminal-host/remote/agent-discovery.js');
 const {requirements}=load('../terminal-host/remote/host-facts.js');
 const {bundledAgentData}=load('../shared/bundled-agent-data.js');
 const {selectHostRecipe}=load('../shared/registered-host-recipes.js');
 const home=${JSON.stringify(root)};
 const env=await hostLoginEnvironment(process.env.SHELL,home,undefined,true);
 const facts=await requirements(process.platform,home,home,env);
 const recipe=selectHostRecipe({tool:agent,action:'install',distro:facts.distro},facts,bundledAgentData.find(a=>a.id===agent).hostSetup);
 if(!recipe) throw Error('Fixture recipe unavailable');
 const digest=require('node:crypto').createHash('sha256').update(JSON.stringify(recipe.steps)).digest('hex');
 return load('../terminal-host/remote/host-recipe.js').runHostRecipe([agent,'install',facts.distro,digest],home);
})().then(code=>process.exit(code),error=>{console.error(error);process.exit(1)});
`,
    );
    const app = await launchApp(context, { fixture: "empty-board" });
    for (const mode of ["local", "host"]) {
      const result = await app.evaluate(
        async (_electron, fixture) => {
          const { spawn } = process.getBuiltinModule("node:child_process");
          const child = spawn(process.execPath, [fixture.bootstrap, fixture.mode, fixture.agent], {
            cwd: fixture.root,
            env: {
              ...(fixture.mode === "local" ? { HOME: fixture.root } : {}),
              SHELL: fixture.shell,
              BASH_ENV: fixture.startup,
              PATH: fixture.root,
              TMPDIR: fixture.root,
              XDG_CONFIG_HOME: `${fixture.root}/config`,
              FOOM_SETTINGS_INSTALL: "1",
              FOOM_TOKEN: "fixture-secret",
              foom_token: "fixture-secret",
              ANTHROPIC_API_KEY: "fixture-secret",
              CODEX_API_KEY: "fixture-secret",
              CODEX_NON_INTERACTIVE: "inherited-value-must-not-win",
              GITHUB_TOKEN: "fixture-secret",
              ELECTRON_RUN_AS_NODE: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (bytes) => {
            output += bytes;
          });
          child.stderr.on("data", (bytes) => {
            output += bytes;
          });
          const code = await new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
          });
          return { code, output };
        },
        { bootstrap, mode, agent, root, shell, startup },
      );
      assert.equal(result.code, 0, `${agent}:${mode}: ${result.output}`);
      const { script } = require(`../../src/shared/bundled-agents/${agent}.json`).hostSetup;
      const lines = result.output.trim().split(/\r?\n/u);
      const download = lines.indexOf(`Download ${script.url}`);
      assert.ok(download >= 0, result.output);
      const prefix = agent === "codex" ? "CODEX_NON_INTERACTIVE=1 " : "";
      assert.ok(
        lines[download + 1].startsWith(`${prefix}/bin/${script.interpreter} `),
        result.output,
      );
      assert.match(lines[download + 1], /foom-installer-[^/]+\/install\.sh'?$/u);
      assert.equal(lines[download + 2], "FIXTURE_ENV_READY");
    }
  });

test("local and registered-host vendor helpers clean private files and descendants after exit and default PTY hangup", {
  timeout: deadline(60000),
  skip: process.platform === "win32",
}, async (context) => {
  const { writeFile } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-installer-hangup-"));
  removeAfterApps(context, root);
  const shell = path.join(root, "fixture-login-shell");
  await writeFile(shell, `#!/bin/sh\nprintf '\\000FOOM_PATH\\000%s\\000' '${root}'\n`, {
    mode: 0o755,
  });
  const descendant = path.join(root, "descendant.cjs");
  await writeFile(
    descendant,
    [
      "process.on('SIGHUP',()=>{});process.on('SIGTERM',()=>{});",
      "console.log('DESCENDANT_READY:'+process.pid);setInterval(()=>{},1000);",
    ].join("\n"),
  );
  const bootstrap = path.join(root, "helper.cjs");
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const body = `#!/bin/sh\ntrap '' HUP INT TERM\necho FIXTURE_SCRIPT:$0\necho FIXTURE_GROUP:$PPID\necho FIXTURE_INTERPRETER:$$\n${quote(process.execPath)} ${quote(descendant)} &\nread answer\nprintf 'FIXTURE_INPUT:%s\\n' "$answer"\n`;
  await writeFile(
    bootstrap,
    `
const {createRequire}=require('node:module');
const load=createRequire(${JSON.stringify(path.resolve("build/main/main.js"))});
const originalKill=process.kill.bind(process);
process.kill=(pid,signal)=>{
 if(pid<0) throw Error('Helper must not signal numeric process groups');
 return originalKill(pid,signal);
};
const bodies=${JSON.stringify({ hangup: `${body}wait\n`, 0: `${body}exit 0\n`, watcher: `${body}exit 0\n`, "watcher-stop": `${body}wait\n`, 7: `${body}exit 7\n` })};
globalThis.fetch=async()=>new Response(bodies[process.argv[3]]);
(async()=>{
 if(process.argv[2]==='local') return load('../node-common/local-agent-install.js').installLocalAgent('claude');
 const {hostLoginEnvironment}=load('../terminal-host/remote/agent-discovery.js');
 const {requirements}=load('../terminal-host/remote/host-facts.js');
 const {bundledAgentData}=load('../shared/bundled-agent-data.js');
 const {selectHostRecipe}=load('../shared/registered-host-recipes.js');
 const env=await hostLoginEnvironment(process.env.SHELL,${JSON.stringify(root)},undefined,true);
 const facts=await requirements(process.platform,${JSON.stringify(root)},${JSON.stringify(root)},env);
 const recipe=selectHostRecipe({tool:'claude',action:'install',distro:facts.distro},facts,bundledAgentData.find(a=>a.id==='claude').hostSetup);
 if(!recipe) throw Error('Fixture recipe unavailable');
 const digest=require('node:crypto').createHash('sha256').update(JSON.stringify(recipe.steps)).digest('hex');
 return load('../terminal-host/remote/host-recipe.js').runHostRecipe(['claude','install',facts.distro,digest],${JSON.stringify(root)});
})().then(code=>process.exit(code),error=>{console.error(error);process.exit(1)});
`,
  );
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  for (const [mode, completion] of [
    ["local", "hangup"],
    ["host", "hangup"],
    ["local", 0],
    ["host", 0],
    ["local", 7],
    ["host", 7],
    ["local", "watcher"],
    ["host", "watcher"],
    ["local", "watcher-stop"],
    ["host", "watcher-stop"],
  ]) {
    context.diagnostic(`Installer fixture ${mode}:${completion}`);
    const result = await app.evaluate(
      async (_electron, fixture) => {
        const load = process.getBuiltinModule("node:module").createRequire(fixture.modulePath);
        const fs = load("node:fs/promises");
        const { dirname } = load("node:path");
        const { execFileSync } = load("node:child_process");
        const pty = load("node-pty").spawn(
          process.execPath,
          [fixture.bootstrap, fixture.mode, String(fixture.completion)],
          {
            cwd: fixture.root,
            env: {
              HOME: fixture.root,
              TMPDIR: fixture.root,
              PATH: fixture.root,
              SHELL: fixture.shell,
              FOOM_SETTINGS_INSTALL: "1",
              ELECTRON_RUN_AS_NODE: "1",
            },
          },
        );
        let output = "";
        let killed = false;
        let replied = false;
        let forcedStop;
        const exit = await new Promise((resolve) => {
          pty.onExit((exit) => {
            clearTimeout(forcedStop);
            resolve(exit);
          });
          pty.onData((data) => {
            output += data;
            if (!replied && /DESCENDANT_READY:\d+\r?\n/u.test(output)) {
              replied = true;
              if (fixture.completion === "watcher" || fixture.completion === "watcher-stop") {
                const group = Number(/FIXTURE_GROUP:(\d+)/u.exec(output)?.[1]);
                const interpreter = Number(/FIXTURE_INTERPRETER:(\d+)/u.exec(output)?.[1]);
                const descendant = Number(/DESCENDANT_READY:(\d+)/u.exec(output)?.[1]);
                const watchers = execFileSync("/bin/ps", ["-axo", "pid=,pgid="], {
                  encoding: "utf8",
                })
                  .trim()
                  .split("\n")
                  .map((line) => line.trim().split(/\s+/u).map(Number))
                  .filter(
                    ([pid, pgid]) =>
                      pgid === group && ![group, interpreter, descendant].includes(pid),
                  );
                if (watchers.length !== 1) throw Error("Missing fixture watcher");
                process.kill(watchers[0][0], "SIGKILL");
              }
              pty.write("fixture-input\r");
            }
            if (
              ["hangup", "watcher-stop"].includes(fixture.completion) &&
              !killed &&
              output.includes("FIXTURE_INPUT:fixture-input")
            ) {
              killed = true;
              pty.kill(); // node-pty defaults to SIGHUP, as TerminalManager.terminate does.
              if (fixture.completion === "watcher-stop") {
                // Mirror TerminalManager's one-second force-kill fallback so a
                // regression remains observable without leaking a hung fixture.
                forcedStop = setTimeout(() => pty.kill("SIGKILL"), 1000);
              }
            }
          });
        });
        const script = /FIXTURE_SCRIPT:([^\r\n]+)/u.exec(output)?.[1];
        const pid = /DESCENDANT_READY:(\d+)/u.exec(output)?.[1];
        if (!script || !pid) throw new Error(`Fixture failed before hangup: ${output}`);
        let directoryExists = true;
        try {
          await fs.access(dirname(script));
        } catch {
          directoryExists = false;
        }
        let descendantState = "";
        try {
          descendantState = execFileSync("/bin/ps", ["-o", "stat=", "-p", pid], {
            encoding: "utf8",
          }).trim();
        } catch {
          /* exited processes have no ps row */
        }
        // Preserve the failing observation but never leak the fixture worker on regression.
        if (descendantState && !descendantState.startsWith("Z")) {
          try {
            process.kill(Number(pid), "SIGKILL");
          } catch {
            /* already exited */
          }
        }
        return {
          exit,
          directoryExists,
          descendantState,
        };
      },
      { modulePath: path.resolve("build/main/main.js"), root, bootstrap, shell, mode, completion },
    );
    assert.equal(
      result.exit.exitCode,
      ["hangup", "watcher-stop"].includes(completion)
        ? 129
        : completion === "watcher"
          ? 0
          : completion,
      `${mode}:${completion}`,
    );
    assert.equal(result.directoryExists, false, mode);
    assert.ok(
      !result.descendantState || result.descendantState.startsWith("Z"),
      `${mode}: ${result.descendantState}`,
    );
  }
  assert.equal((await page.evaluate(() => window.desktop.workspace())).terminals.length, 0);
});

for (const victim of ["supervisor", "helper"]) {
  test(`local and registered-host installers stop their whole group after ${victim} SIGKILL`, {
    timeout: deadline(60000),
    skip: process.platform === "win32",
  }, async (context) => {
    const { writeFile, rm } = require("node:fs/promises");
    const root = await mkdtemp(path.join(tmpdir(), "foom-installer-loss-"));
    removeAfterApps(context, root);
    const shell = path.join(root, "fixture-login-shell");
    await writeFile(shell, `#!/bin/sh\nprintf '\\000FOOM_PATH\\000%s\\000' '${root}'\n`, {
      mode: 0o755,
    });
    const bootstrap = path.join(root, "helper.cjs");
    const body = `#!/bin/sh
trap '' HUP INT TERM
if ( : <&4 ) 2>/dev/null; then exit 99; fi
if ( : >&3 ) 2>/dev/null; then exit 98; fi
echo FIXTURE_SCRIPT:$0
echo FIXTURE_GROUP:$PPID
echo FIXTURE_INTERPRETER:$$
/bin/sleep 300 &
echo FIXTURE_SLEEP:$!
wait
`;
    await writeFile(
      bootstrap,
      `
const {createRequire}=require('node:module');
const load=createRequire(${JSON.stringify(path.resolve("build/main/main.js"))});
globalThis.fetch=async()=>new Response(${JSON.stringify(body)});
(async()=>{
 if(process.argv[2]==='local') return load('../node-common/local-agent-install.js').installLocalAgent('claude');
 const {hostLoginEnvironment}=load('../terminal-host/remote/agent-discovery.js');
 const {requirements}=load('../terminal-host/remote/host-facts.js');
 const {bundledAgentData}=load('../shared/bundled-agent-data.js');
 const {selectHostRecipe}=load('../shared/registered-host-recipes.js');
 const env=await hostLoginEnvironment(process.env.SHELL,${JSON.stringify(root)},undefined,true);
 const facts=await requirements(process.platform,${JSON.stringify(root)},${JSON.stringify(root)},env);
 const recipe=selectHostRecipe({tool:'claude',action:'install',distro:facts.distro},facts,bundledAgentData.find(a=>a.id==='claude').hostSetup);
 const digest=require('node:crypto').createHash('sha256').update(JSON.stringify(recipe.steps)).digest('hex');
 return load('../terminal-host/remote/host-recipe.js').runHostRecipe(['claude','install',facts.distro,digest],${JSON.stringify(root)});
})().then(code=>process.exit(code),error=>{console.error(error);process.exit(1)});
`,
    );
    const app = await launchApp(context, { fixture: "empty-board" });
    for (const mode of ["local", "host"]) {
      const result = await app.evaluate(
        async (_electron, fixture) => {
          const { spawn } = process.getBuiltinModule("node:child_process");
          const helper = spawn(process.execPath, [fixture.bootstrap, fixture.mode], {
            cwd: fixture.root,
            env: {
              HOME: fixture.root,
              TMPDIR: fixture.root,
              PATH: fixture.root,
              SHELL: fixture.shell,
              FOOM_SETTINGS_INSTALL: "1",
              ELECTRON_RUN_AS_NODE: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          let killed = false;
          helper.stdout.on("data", (data) => {
            output += data.toString();
            const group = /FIXTURE_GROUP:(\d+)/u.exec(output)?.[1];
            if (!killed && group && /FIXTURE_SLEEP:\d+\n/u.test(output)) {
              killed = true;
              process.kill(fixture.victim === "helper" ? helper.pid : Number(group), "SIGKILL");
            }
          });
          const exit = await new Promise((resolve) =>
            helper.once("exit", (code, signal) => resolve({ code, signal })),
          );
          helper.stdout.destroy();
          helper.stderr.destroy();
          const group = Number(/FIXTURE_GROUP:(\d+)/u.exec(output)?.[1]);
          const script = /FIXTURE_SCRIPT:([^\r\n]+)/u.exec(output)?.[1];
          if (!group || !script) throw Error(`Fixture failed before kill: ${output}`);
          return { group, script, exit };
        },
        { root, shell, bootstrap, mode, victim },
      );
      try {
        await expect
          .poll(() =>
            app.evaluate((group) => {
              const { execFileSync } = process.getBuiltinModule("node:child_process");
              return execFileSync("/bin/ps", ["-axo", "pid=,pgid=,stat="], { encoding: "utf8" })
                .trim()
                .split("\n")
                .map((line) => line.trim().split(/\s+/u))
                .filter((row) => Number(row[1]) === group && !row[2].startsWith("Z"));
            }, result.group),
          )
          .toEqual([]);
        const directory = path.dirname(result.script);
        const present = await require("node:fs/promises")
          .access(directory)
          .then(
            () => true,
            () => false,
          );
        assert.equal(present, victim === "helper", `${mode}:${victim}: temp cleanup`);
        if (victim === "helper") assert.equal(result.exit.signal, "SIGKILL");
        else assert.equal(result.exit.code, 1);
      } finally {
        // Preserve failures, but never leak the intentionally hung fixture on regression.
        await app.evaluate((group) => {
          const { execFileSync } = process.getBuiltinModule("node:child_process");
          for (const line of execFileSync("/bin/ps", ["-axo", "pid=,pgid=,stat="], {
            encoding: "utf8",
          })
            .trim()
            .split("\n")) {
            const [pid, pgid, state] = line.trim().split(/\s+/u);
            if (Number(pgid) === group && !state.startsWith("Z")) {
              try {
                process.kill(Number(pid), "SIGKILL");
              } catch {
                /* already exited */
              }
            }
          }
        }, result.group);
        await rm(path.dirname(result.script), { recursive: true, force: true });
      }
    }
  });
}

test("Settings Agents and Environment work without Claude Codex or Antigravity keys", {
  timeout: deadline(45_000),
}, async (context) => {
  const { copyFile, chmod } = require("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "foom-optional-agents-"));
  removeAfterApps(context, root);
  const profile = path.join(root, "profile");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  await Promise.all([profile, bin, home].map((directory) => mkdir(directory)));
  const executable = path.join(bin, process.platform === "win32" ? "opencode.exe" : "opencode");
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o755);
  await writeFile(
    path.join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        checkForUpdates: false,
        agents: { opencode: true },
        agentArguments: { opencode: [] },
        agentBypassAcknowledged: {},
      },
    }),
  );
  await writeFile(
    path.join(profile, "environment.json"),
    JSON.stringify({ version: 1, lists: {} }),
  );
  const app = await launchApp(context, {
    fixture: "agent",
    args: [`--user-data-dir=${profile}`],
    env: { HOME: home, PATH: bin },
  });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "agents");
  await expect(page.getByRole("checkbox", { name: "Enable OpenCode", exact: true })).toBeChecked();
  for (const name of ["Claude Code", "Codex", "Antigravity", "GitHub Copilot", "Pi"])
    await expect(
      page.getByRole("checkbox", { name: `Enable ${name}`, exact: true }),
    ).not.toBeChecked();
  await page.getByLabel("OpenCode default arguments").fill("--model\nexample");
  await page.getByLabel("OpenCode default arguments").blur();
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.agentArguments),
    )
    .toEqual({ opencode: ["--model", "example"] });
  await page.screenshot({ path: evidencePath("1122/optional-agent-settings.png") });
  await page.getByRole("tab", { name: "Machines", exact: true }).click();
  await expect(page.locator(".agent-card")).toHaveCount(1);
  const agentName = page.getByRole("textbox", { name: "New OpenCode variable name", exact: true });
  await agentName.press("A");
  const agentVariable = page
    .locator(".agent-card")
    .getByRole("textbox", { name: "Variable name", exact: true });
  await expect(agentVariable).toBeFocused();
  await agentVariable.fill("AGENT_SETTING");
  const row = page.getByRole("group", { name: "AGENT_SETTING", exact: true });
  await row.getByRole("textbox", { name: "AGENT_SETTING value", exact: true }).fill("scoped");
  await row.getByRole("textbox", { name: "AGENT_SETTING value", exact: true }).blur();
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await window.desktop.environmentState()).lists.opencode?.[0]?.value,
      ),
    )
    .toBe("scoped");
  await page.getByRole("button", { name: "Environment", exact: true }).click();
  const allSessions = page.getByRole("region", { name: "All sessions", exact: true });
  await allSessions
    .getByRole("textbox", { name: "New All sessions variable name", exact: true })
    .press("G");
  const globalVariable = allSessions.getByRole("textbox", { name: "Variable name", exact: true });
  await expect(globalVariable).toBeFocused();
  await globalVariable.fill("GLOBAL_SETTING");
  const global = page.getByRole("group", { name: "GLOBAL_SETTING", exact: true });
  await global.getByRole("textbox", { name: "GLOBAL_SETTING value", exact: true }).fill("shared");
  await global.getByRole("textbox", { name: "GLOBAL_SETTING value", exact: true }).blur();
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.environmentState()).lists.all[0]?.value),
    )
    .toBe("shared");
  await page.screenshot({ path: evidencePath("1122/optional-agent-environment.png") });
  const settings = await page.evaluate(async () => (await window.desktop.setupState()).settings);
  assert.deepEqual(settings.agents, { opencode: true });
  assert.deepEqual(settings.agentArguments, { opencode: ["--model", "example"] });
  const config = JSON.parse(await readFile(path.join(home, ".foom/config/settings.json"), "utf8"));
  assert.deepEqual(config.agentArguments, { opencode: ["--model", "example"] });
  const environment = JSON.parse(await readFile(path.join(profile, "environment.json"), "utf8"));
  assert.deepEqual(Object.keys(environment.lists).sort(), ["all", "opencode"]);
});

test("agent Settings patches preserve shortcut zoom and unrelated preferences", async (context) => {
  const profile = await mkdtemp(path.join(tmpdir(), "foom-unchecked-zoom-"));
  removeAfterApps(context, profile);
  await writeFile(
    path.join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: { setupComplete: true, agents: {}, terminalFontSize: 19, checkForUpdates: false },
    }),
  );
  const app = await launchApp(context, {
    fixture: "empty-board",
    args: [`--user-data-dir=${profile}`],
  });
  const page = await boardPage(app);
  assert.deepEqual((await page.evaluate(() => window.desktop.setupState())).settings.agents, {});
  await app.evaluate(({ BrowserWindow }, modulePath) => {
    const { createRequire } = process.getBuiltinModule("node:module");
    const { ConfigService } = createRequire(modulePath)(modulePath);
    const write = ConfigService.prototype.write;
    global.preferenceTrace = { patches: [], zooms: [] };
    ConfigService.prototype.write = function (patch, ...args) {
      global.preferenceTrace.patches.push(patch);
      return write.call(this, patch, ...args);
    };
    const contents = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    ).webContents;
    const originalZoom = contents.setZoomFactor.bind(contents);
    contents.setZoomFactor = (scale) => {
      global.preferenceTrace.zooms.push(scale);
      return originalZoom(scale);
    };
  }, path.resolve("build/main/config/service.js"));
  const zoom = () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .webContents.getZoomFactor(),
    );
  for (const scale of [110, 120]) {
    await app.evaluate(({ BrowserWindow }, mac) => {
      const window = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://bundle/index.html",
      );
      window.focus();
      for (const type of ["keyDown", "keyUp"])
        window.webContents.sendInputEvent({
          type,
          keyCode: "=",
          modifiers: mac ? ["meta"] : ["control", "shift"],
        });
    }, process.platform === "darwin");
    await expect.poll(zoom).toBeCloseTo(scale / 100);
  }
  const settings = await openSettingsScreen(page, "agents");
  assert.equal(await zoom(), 1.2);

  for (const [id, name] of [
    ["claude", "Claude Code"],
    ["codex", "Codex"],
    ["agy", "Antigravity"],
  ]) {
    const enabled = settings.getByRole("checkbox", { name: `Enable ${name}`, exact: true });
    await expect(enabled).not.toBeChecked();
    await enabled.check();
    await expect
      .poll(() =>
        page.evaluate(async (id) => (await window.desktop.setupState()).settings.agents[id], id),
      )
      .toBe(true);
    assert.equal(await zoom(), 1.2);
  }
  await closeSettingsScreen(settings);
  assert.equal(await zoom(), 1.2);
  const trace = await app.evaluate(() => global.preferenceTrace);
  context.diagnostic(JSON.stringify(trace));
  assert.deepEqual(trace.patches, [
    { interfaceScale: 110 },
    { interfaceScale: 120 },
    { agentEnablement: { id: "claude", enabled: true } },
    { agentEnablement: { id: "codex", enabled: true } },
    { agentEnablement: { id: "agy", enabled: true } },
  ]);
  assert.ok(trace.zooms.includes(1.2));
  assert.ok(trace.zooms.slice(trace.zooms.indexOf(1.2)).every((scale) => scale === 1.2));
  assert.deepEqual(
    await page.evaluate(async () => {
      const { interfaceScale, terminalFontSize, checkForUpdates } = (
        await window.desktop.setupState()
      ).settings;
      return { interfaceScale, terminalFontSize, checkForUpdates };
    }),
    { interfaceScale: 120, terminalFontSize: 19, checkForUpdates: false },
  );
});

test("native and Foom zoom entry points survive agent Settings saves without reload", async (context) => {
  const profile = await mkdtemp(path.join(tmpdir(), "foom-zoom-entry-"));
  removeAfterApps(context, profile);
  await writeFile(
    path.join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: { setupComplete: true, agents: {}, checkForUpdates: false },
    }),
  );
  const app = await launchApp(context, {
    fixture: "empty-board",
    args: [`--user-data-dir=${profile}`],
  });
  const page = await boardPage(app);
  const inspect = async () => ({
    saved: (await page.evaluate(() => window.desktop.setupState())).settings.interfaceScale,
    actual: await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .webContents.getZoomFactor(),
    ),
  });
  await app.evaluate(({ BrowserWindow }) => {
    global.zoomEntryEvents = [];
    const contents = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    ).webContents;
    contents.on("zoom-changed", (_event, direction) => global.zoomEntryEvents.push(direction));
    contents.on("did-start-navigation", () => global.zoomEntryEvents.push("navigation"));
    contents.on("render-process-gone", () => global.zoomEntryEvents.push("renderer-gone"));
  });
  for (const mode of [
    "shortcut",
    "native-request",
    "plain-shortcut",
    "wheel",
    "wheel-CDP",
    "role",
    "Settings",
    "menu",
    "zoomLevel",
  ]) {
    await evaluateSettings(page, () =>
      window.desktop.saveSetup({ interfaceScale: 100, agents: {} }),
    );
    if (mode === "Settings") {
      const settings = await openSettingsScreen(page, "appearance");
      for (const scale of [110, 120]) {
        await settings.getByRole("button", { name: "Larger", exact: true }).click();
        await expect.poll(async () => (await inspect()).saved).toBe(scale);
      }
      await closeSettingsScreen(settings);
    } else if (mode === "menu") {
      await page.evaluate(async () => {
        await window.desktop.appMenu.execute("zoom-in");
        await window.desktop.appMenu.execute("zoom-in");
      });
    } else if (mode === "wheel-CDP") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 500,
        y: 400,
        modifiers: 2,
        deltaX: 0,
        deltaY: -120,
      });
      await cdp.detach();
    } else {
      await app.evaluate(({ BrowserWindow, Menu }, mode) => {
        const window = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://bundle/index.html",
        );
        window.focus();
        window.webContents.focus();
        if (mode === "role") {
          const item = Menu.buildFromTemplate([{ role: "zoomIn" }]).items[0];
          item.click({}, window, window.webContents);
          item.click({}, window, window.webContents);
        } else if (mode === "native-request") {
          // Linux CDP wheel injection bypasses Chromium's platform zoom request.
          // Deliver that native Electron event; the app must persist its command.
          window.webContents.emit("zoom-changed", {}, "in");
          window.webContents.emit("zoom-changed", {}, "in");
        } else if (mode === "zoomLevel") window.webContents.setZoomLevel(1);
        else if (mode === "wheel")
          window.webContents.sendInputEvent({
            type: "mouseWheel",
            x: 400,
            y: 300,
            deltaY: -120,
            modifiers: ["control"],
            canScroll: true,
          });
        else
          for (const type of ["keyDown", "keyUp"])
            window.webContents.sendInputEvent({
              type,
              keyCode: "=",
              modifiers:
                process.platform === "darwin"
                  ? ["meta"]
                  : ["control", ...(mode === "shortcut" ? ["shift"] : [])],
            });
      }, mode);
    }
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    // Frames flush input and rendering, but a config write can still be in flight.
    if (mode === "shortcut" || (mode === "plain-shortcut" && process.platform === "darwin"))
      await expect.poll(inspect).toEqual({ saved: 110, actual: 1.1 });
    if (mode === "native-request") await expect.poll(inspect).toEqual({ saved: 120, actual: 1.2 });
    const before = await inspect();
    const settings = await openSettingsScreen(page, "agents");
    await settings.getByRole("checkbox", { name: "Enable Claude Code", exact: true }).check();
    await expect
      .poll(() =>
        page.evaluate(async () => (await window.desktop.setupState()).settings.agents.claude),
      )
      .toBe(true);
    await closeSettingsScreen(settings);
    const after = await inspect();
    const events = await app.evaluate(() => global.zoomEntryEvents.splice(0));
    context.diagnostic(JSON.stringify({ mode, before, after, events }));
    assert.equal(after.actual, before.actual, `${mode} zoom must survive the agent save`);
    assert.equal(after.saved, before.saved, `${mode} agent save must not change the scale`);
    if (mode === "role" || mode === "zoomLevel")
      assert.equal(
        after.saved,
        100,
        "programmatic native changes must not become saved zoom intent",
      );
    assert.ok(!events.includes("navigation") && !events.includes("renderer-gone"));
  }
});

test("Codex permission Settings require trusted confirmation and label the launched tile", {
  timeout: deadline(60_000),
  skip: process.platform === "win32" && "The fake CLI is a POSIX executable",
}, async (context) => {
  const { app, page, repository } = await codexFixture(context, {
    helpText: "--sandbox --ask-for-approval -c",
    source: ({ help }) => `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('codex-cli 0.167.0');
else if (args[0] === '--help') console.log(fs.readFileSync(${JSON.stringify(help)}, 'utf8'));
else {
  console.log('PERMISSIONS:' + JSON.stringify(args.slice(0, 4)));
  console.log('MCP_OVERRIDE:' + args.includes('mcp_servers.permissions.command="/fixture/no-op"'));
  setInterval(() => {}, 1000);
}
`,
  });
  const shots = process.env.FOOM_SCREENSHOTS === "1";
  const capture = async (target, name) => {
    if (shots)
      await target.screenshot({ path: evidencePath(`1078/${name}`), animations: "disabled" });
  };
  const defaults = await evaluateSettings(page, () =>
    window.desktop.saveSetup({ agentArguments: { codex: ["-c", 'profile="team"'] } }),
  );
  assert.deepEqual(defaults.settings.agentArguments.codex, ["-c", 'profile="team"']);
  await assert.rejects(
    evaluateSettings(page, () =>
      window.desktop.saveSetup({ agentPermissions: { global: { codex: { level: "ask" } } } }),
    ),
    /foom-error:agent-permission-conflict/u,
  );
  await evaluateSettings(page, () =>
    window.desktop.saveSetup({
      hooks: false,
      agentArguments: { codex: ["-c", 'mcp_servers.permissions.command="/fixture/no-op"'] },
    }),
  );
  const settings = await openSettingsScreen(page, "agents");
  const selector = settings.getByLabel("Codex permission level", { exact: true });
  await expect(selector).toHaveValue("");
  assert.deepEqual(await selector.locator("option").allTextContents(), [
    "Agent default",
    "Ask",
    "Workspace",
    "Full access",
  ]);
  await assert.rejects(
    settings.evaluate(() =>
      window.desktop.saveSetup({
        agentPermissions: { global: { codex: { level: "full", identity: "a".repeat(64) } } },
      }),
    ),
  );
  const selectTheme = (theme) =>
    evaluateSettings(
      page,
      (theme) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${theme}` }),
      theme,
    );
  for (const theme of ["dark", "light"]) {
    await selectTheme(theme);
    await expect(selector).toBeEnabled();
    await selector.selectOption("workspace");
    await expect(selector).toHaveValue("workspace");
    await capture(settings.locator(".agents-scoped"), `settings-${theme}.png`);
    await settings.getByRole("tab", { name: "Machines", exact: true }).click();
    await expect(settings.getByRole("combobox", { name: "Machine", exact: true })).toHaveValue(
      "local",
    );
    await expect(selector).toHaveValue("");
    await selector.selectOption("ask");
    await expect(selector).toHaveValue("ask");
    assert.equal(
      (await settings.evaluate(() => window.desktop.setupState())).settings.agentPermissions.global
        .codex.level,
      "workspace",
    );
    await selector.scrollIntoViewIfNeeded();
    await capture(settings.locator(".agents-scoped"), `machine-override-${theme}.png`);
    await selector.selectOption("");
    await expect(selector).toHaveValue("");
    await settings.getByRole("tab", { name: "Global", exact: true }).click();
    await expect(selector).toHaveValue("workspace");
    await selector.selectOption("full");
    const disclosure = await confirmationPage(app, "Allow Full access for Codex?");
    await expect(disclosure.getByRole("alertdialog")).toContainText("including children");
    await expect(disclosure.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await capture(disclosure.getByRole("alertdialog"), `acknowledgement-${theme}.png`);
    if (theme === "dark") {
      await disclosure.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(selector).toBeEnabled();
      await expect(selector).toHaveValue("workspace");
    } else {
      await disclosure.getByRole("button", { name: "Allow Full access", exact: true }).click();
      await expect(selector).toHaveValue("full");
    }
  }
  await closeSettingsScreen(settings);
  const id = await page.evaluate(async (repo) => {
    const tree = await window.desktop.createWorktree(repo, "permission-fixture", "adjacent");
    return (
      await window.desktop.launchAgent({
        agent: "codex",
        repository: repo,
        worktree: tree.path,
        cols: 80,
        rows: 24,
      })
    ).id;
  }, repository.path);
  await expect
    .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), id))
    .toContain('PERMISSIONS:["--sandbox","danger-full-access","--ask-for-approval","never"]');
  await expect
    .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), id))
    .toContain("MCP_OVERRIDE:true");
  const rows = await page.evaluate(() => window.desktop.workspace());
  assert.equal(rows.terminals.find((entry) => entry.id === id).permissionLevel, "full");
  await page
    .locator(".board-row[data-kind=agent]")
    .filter({ hasText: "permission-fixture" })
    .click();
  const tile = page.locator(".tile-title").filter({ hasText: "Full access" });
  await expect(tile).toBeVisible();
  for (const theme of ["dark", "light"]) {
    await selectTheme(theme);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")))
      .toBe(theme === "dark" ? "#05040a" : "#f3f0fa");
    await capture(tile, `tile-${theme}.png`);
  }
});
