const { evidencePath } = require("../helpers/evidence.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mkdir, mkdtemp, readFile, realpath, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  waitForSettingsScreen,
  evaluateSettings,
  assertAccessible,
  openSettingsScreen,
  closeSettingsScreen,
  boardPage,
  launchApp,
  removeAfterApps,
} = require("./harness.js");

test("an agent configures Foom in the config folder with validation and approval", {
  timeout: deadline(90_000),
  skip: process.platform === "win32" && "The fake agent is a POSIX script",
}, async (context) => {
  const { chmod } = require("node:fs/promises");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const { DEFAULT_SOUND } = require("../../build/shared/sounds.js");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-config-env-")));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  await mkdir(bin);
  await mkdir(home);
  const palette = interfaceThemes["eclipse-dark"];
  const good = { kind: "theme", name: "Agent", base: palette.base, colors: palette.colors };
  const bad = { ...good, colors: { ...palette.colors, accent: "not a color" } };
  // The fake agent edits files when keys arrive, like an agent following AGENTS.md.
  await writeFile(
    path.join(bin, "claude"),
    `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.300 (Claude Code)"); process.exit(0); }
if (args[0] === "--help") { console.log("  --settings <file-or-json>  Load settings"); process.exit(0); }
const theme = (value) => {
  mkdirSync("themes/agent", { recursive: true });
  writeFileSync("themes/agent/theme.json", JSON.stringify(value));
};
writeFileSync(${JSON.stringify(path.join(root, "agent-cwd.txt"))}, process.cwd());
process.stdout.write("FOOM_CONFIG_AGENT_READY\\r\\n");
process.stdin.setRawMode(true);
process.stdin.on("data", (key) => {
  const input = key.toString();
  if (input === "t" || input === "g") theme(${JSON.stringify(good)});
  if (input === "i") theme(${JSON.stringify(bad)});
  if (input === "s") {
    const settings = JSON.parse(readFileSync("settings.json", "utf8"));
    settings.sound = { ...${JSON.stringify(DEFAULT_SOUND)}, alerts: false };
    writeFileSync("settings.json", JSON.stringify(settings));
  }
  if (input === "t" || input === "v") {
    const result = spawnSync("foom", ["config", "validate", "."], { encoding: "utf8" });
    process.stdout.write("validate exit=" + result.status + "\\r\\n");
  }
});
`,
  );
  await chmod(path.join(bin, "claude"), 0o755);
  const app = await launchApp(context, { fixture: "agent", home, env: { HOME: home, PATH: bin } });
  const page = await boardPage(app);
  const folder = path.join(home, ".foom", "config");
  const gear = page.locator(".config-gear");
  await expect(gear).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "Foom config" })).toHaveCount(0);
  // 1. Launch a fake agent in Foom config from the footer panel.
  await page.locator(".config-gear").click();
  const panel = page.getByRole("dialog", { name: "Foom config details and commands" });
  await expect(panel).toContainText(folder);
  await panel.getByRole("menuitem", { name: "Via Claude Code", exact: true }).click();
  const id = await expect
    .poll(async () => {
      const snapshot = await page.evaluate(() => window.desktop.workspace());
      return snapshot.terminals.find((entry) => entry.config)?.id ?? null;
    })
    .not.toBeNull()
    .then(async () => {
      const snapshot = await page.evaluate(() => window.desktop.workspace());
      return snapshot.terminals.find((entry) => entry.config).id;
    });
  const tail = () =>
    page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id);
  // Long temporary paths wrap in the terminal, so the agent reports its cwd in a file.
  await expect.poll(tail).toContain("FOOM_CONFIG_AGENT_READY");
  assert.equal(
    await realpath(await readFile(path.join(root, "agent-cwd.txt"), "utf8")),
    await realpath(folder),
  );
  const snapshot = await page.evaluate(() => window.desktop.workspace());
  assert.equal(snapshot.terminals.find((entry) => entry.id === id).attention, "hooks");

  // 2. It writes a theme and validates the folder with the bundled CLI.
  await page.evaluate((id) => window.desktop.input(id, "t"), id);
  await expect.poll(tail).toContain("validate exit=0");
  const settings = await openSettingsScreen(page, "config");
  const sections = settings.getByRole("navigation", { name: "Settings sections" });
  await sections.getByRole("button", { name: "Foom config", exact: true }).click();
  // Nothing needs the user, so the section lists nothing beyond the folder.
  await expect(settings.getByRole("button", { name: "Open folder", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: "Recent changes" })).toHaveCount(0);
  const problems = settings.getByRole("list", { name: "Rejected files" });
  await expect(problems).toHaveCount(0);
  await sections.getByRole("button", { name: "Appearance", exact: true }).click();
  await settings.getByRole("button", { name: /^Theme / }).click();
  await expect(settings.getByRole("menuitemradio", { name: "Agent", exact: true })).toBeVisible();
  await settings.keyboard.press("Escape");

  // 3. An invalid theme is rejected and the last good colors stay.
  await page.evaluate((id) => window.desktop.input(id, "i"), id);
  await sections.getByRole("button", { name: "Foom config", exact: true }).click();
  const rejected = problems.getByRole("listitem").filter({ hasText: "themes/agent/theme.json" });
  await expect(rejected).toContainText("$.colors.accent: not-a-color");
  const catalog = await settings.evaluate(() => window.desktop.listThemes());
  assert.equal(
    catalog.interface.find((entry) => entry.theme.name === "Agent").theme.colors.accent,
    palette.colors.accent,
  );

  // 4. Turning off the needs-you sound is held; Keep it on restores the file.
  await page.evaluate((id) => window.desktop.input(id, "s"), id);
  const banner = settings.getByRole("region", { name: "Change waiting for approval" });
  await expect(banner).toContainText("An agent wants to turn off the needs-you sound");
  await expect(banner).toHaveCSS("border-top-color", /rgb/);
  await closeSettingsScreen(settings);
  await page.locator(".config-gear").click();
  await expect(page.locator(".config-dock")).toContainText("Needs you");
  await expect(gear).toHaveAttribute("aria-label", /needs you/);
  await expect(gear).toHaveAttribute("data-tone", "needs");
  // Both statuses remain readable inside the forced compact rail.
  const originalSize = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    const size = window.getContentBounds();
    window.setMinimumSize(1, 1);
    window.setContentSize(640, 720);
    return size;
  });
  const sidebar = page.locator(".sidebar-shell");
  await expect(sidebar).toHaveAttribute("data-compact", "true");
  await expect(page.locator(".config-dock")).toHaveCount(0);
  await expect(page.locator(".rail-needs")).toContainText("need you");
  await expect(gear).toHaveAttribute("aria-label", /needs you.*rejected/);
  await expect(page.locator(".board-list .board-row").filter({ hasText: "CC" })).toBeVisible();
  await page.screenshot({
    path: evidencePath("config-footer-compact.png"),
    animations: "disabled",
  });
  await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setContentSize(size.width, size.height);
  }, originalSize);
  await expect(sidebar).toHaveAttribute("data-compact", "false");
  // Resizing dismisses the panel; reopen it to inspect its approval facts.
  await gear.click();

  await expect(panel).toContainText("Needs you");
  await page.keyboard.press("Escape");
  assert.equal(
    (await page.evaluate(() => window.desktop.setupState())).settings.sound.alerts,
    true,
  );
  const reopened = await openSettingsScreen(page, "config");
  const pending = reopened.getByRole("region", { name: "Change waiting for approval" });
  await pending.getByRole("button", { name: "Keep it on" }).click();
  await expect(pending).toHaveCount(0);
  const restored = JSON.parse(await readFile(path.join(folder, "settings.json"), "utf8"));
  assert.notEqual(restored.sound?.alerts, false);

  // 5. A fixed theme clears its rejection; Foom never made the folder a git repository.
  await page.evaluate((id) => window.desktop.input(id, "g"), id);
  await expect
    .poll(() => readFile(path.join(folder, "themes/agent/theme.json"), "utf8"))
    .toBe(JSON.stringify(good));
  await expect(
    reopened
      .getByRole("list", { name: "Rejected files" })
      .getByRole("listitem")
      .filter({ hasText: "themes/agent.json" }),
  ).toHaveCount(0);
  await closeSettingsScreen(reopened);
  await assert.rejects(require("node:fs/promises").access(path.join(folder, ".git")));
  await assertAccessible(page);
});

// Keep the shard-plan name. The config attachment now also offers a prefill and status lookup.
test("config agents receive only the bundled manual and revoke the attachment on exit", {
  timeout: deadline(90_000),
}, async (context) => {
  const { installManualAgent } = require("./manual-agent.js");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-config-manual-")));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  await mkdir(bin);
  await mkdir(home);
  const report = await installManualAgent(home, bin, true);
  const app = await launchApp(context, { fixture: "agent", home, env: { HOME: home, PATH: bin } });
  const page = await boardPage(app);
  await page.locator(".config-gear").click();
  await page
    .getByRole("dialog", { name: "Foom config details and commands" })
    .getByRole("menuitem", { name: "Via Codex", exact: true })
    .click();
  const settings = await waitForSettingsScreen(page);
  await expect(settings.getByLabel("SSH host", { exact: true })).toHaveValue("user@worker");
  await expect(settings.getByLabel("Code folder", { exact: true })).toHaveValue("~/work");
  await expect(settings.getByRole("button", { name: "Test", exact: true })).toBeEnabled();
  await expect(settings.getByRole("button", { name: "Add host", exact: true })).toBeDisabled();
  const registrations = () =>
    settings.evaluate(async () => (await window.desktop.hosts({ action: "list" })).hosts);
  assert.deepEqual(await registrations(), []);
  await settings.locator(".host-add").getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(await registrations(), []);
  await closeSettingsScreen(settings);
  let result;
  await expect
    .poll(async () => {
      try {
        result = JSON.parse(await readFile(report, "utf8"));
        return true;
      } catch {
        return false;
      }
    })
    .toBe(true);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.tools, ["manual", "suggest_host", "host_suggestion_result"]);
  assert.deepEqual(result.suggestion, {
    isError: false,
    content: [{ type: "text", text: "cancelled" }],
    structuredContent: { code: "cancelled" },
  });
  assert.equal(result.instructions, "For questions about using Foom, call manual.");
  assert.ok(result.refused.includes("whoami"));
  assert.ok(result.refused.includes("handoff"));
  assert.ok(result.refused.includes("launch"));
  const index = JSON.parse(await readFile("build/manual/sections.json", "utf8"));
  assert.equal(
    result.text,
    index.find((section) => section.id === "registered-hosts").paragraphs.join("\n\n"),
  );
  assert.match(result.text, /Only you can add a host in Settings → Hosts/u);
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => window.desktop.workspace())).terminals.find(
          (entry) => entry.config,
        )?.exitCode,
    )
    .toBe(0);
  await expect
    .poll(async () => {
      try {
        await fetch(result.url, {
          method: "POST",
          headers: { Authorization: `Bearer ${result.token}`, "Content-Type": "application/json" },
          body: "{}",
        });
        return false;
      } catch {
        return true;
      }
    })
    .toBe(true);
});

test("an exited agy config tile closes in place with a saved conversation", {
  timeout: deadline(60_000),
  skip: process.platform === "win32" && "The fake CLI is a POSIX executable",
}, async (context) => {
  const { chmod } = require("node:fs/promises");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-config-close-")));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const plugin = path.join(home, ".gemini/config/plugins/foom");
  await mkdir(bin);
  await mkdir(plugin, { recursive: true });
  await writeFile(
    path.join(plugin, "plugin.json"),
    JSON.stringify({ name: "foom", foomObserverVersion: 2 }),
  );
  await writeFile(
    path.join(bin, "agy"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.3.3"); process.exit(0); }
if (args[0] === "--help") { console.log("--conversation <id>"); process.exit(0); }
if (args[0] === "plugin" && args[1] === "list") { console.log(JSON.stringify({ imports: [{ name: "foom" }] })); process.exit(0); }
process.stdout.write("CONFIG_AGENT_READY\\r\\n");
process.stdin.setRawMode(true);
process.stdin.once("data", () => {
  const request = require("node:http").request(process.env.FOOM_HOOK_URL, {
    method: "POST",
    headers: { Authorization: process.env.FOOM_TOKEN, "X-Foom-Session": process.env.FOOM_SESSION, "X-Foom-Event": "Stop", "X-Foom-Sequence": "1", "Content-Type": "application/json" },
  }, response => {
    response.resume();
    response.on("end", () => process.exit(response.statusCode === 204 ? 0 : 1));
  });
  request.on("error", () => process.exit(1));
  request.end(JSON.stringify({ conversationId: "config-conversation", fullyIdle: true, terminationReason: "NO_TOOL_CALL" }));
});
`,
  );
  await chmod(path.join(bin, "agy"), 0o755);
  const app = await launchApp(context, { fixture: "agent", home, env: { HOME: home, PATH: bin } });
  const page = await boardPage(app);
  await page.locator(".config-gear").click();
  await page
    .getByRole("dialog", { name: "Foom config details and commands" })
    .getByRole("menuitem", { name: "Via Antigravity", exact: true })
    .click();
  const terminal = async () =>
    (await page.evaluate(() => window.desktop.workspace())).terminals.find((row) => row.config);
  await expect.poll(terminal).toMatchObject({ agent: "agy", exited: false });
  const id = (await terminal()).id;
  await expect
    .poll(() => page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id))
    .toContain("CONFIG_AGENT_READY");
  const tile = page.locator('.terminal-tile[data-kind="agent"]');
  await expect(tile.getByRole("button", { name: "Hide", exact: true })).toBeVisible();
  await page.evaluate((id) => window.desktop.input(id, "q"), id);
  await expect
    .poll(terminal)
    .toMatchObject({ exited: true, exitCode: 0, conversationId: "config-conversation" });
  await expect(tile.getByRole("button", { name: "Close", exact: true })).toBeVisible();
  await tile.getByRole("button", { name: "Close", exact: true }).click();
  await expect.poll(terminal).toBeUndefined();
  await expect(tile).toHaveCount(0);
  await expect(page.locator(".config-dock")).toHaveCount(0);
});

for (const helpExit of [0, 2]) {
  test(`an agy config session greets with stderr help and help exit ${helpExit}`, {
    timeout: deadline(90_000),
    skip: process.platform === "win32" && "The fake agent is a POSIX script",
  }, async (context) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-agy-greeting-")));
    removeAfterApps(context, root);
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const report = path.join(root, "args.json");
    await mkdir(bin);
    await mkdir(home);
    await writeFile(
      path.join(bin, "agy"),
      `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.3.3"); process.exit(0); }
if (args[0] === "--help") { console.error("--prompt-interactive <prompt>"); process.exit(${helpExit}); }
if (args[0] === "plugin") { console.log("No imported plugins."); process.exit(0); }
writeFileSync(${JSON.stringify(report)}, JSON.stringify(args));
const index = args.indexOf("--prompt-interactive");
if (index >= 0 && args[index + 1].includes("greet")) {
  console.log("FAKE_AGY_GREETING: What would you like to change?");
}
process.stdin.resume();
`,
      { mode: 0o700 },
    );
    const app = await launchApp(context, {
      fixture: "agent",
      home,
      env: { HOME: home, PATH: bin },
    });
    const page = await boardPage(app);
    await page.locator(".config-gear").click();
    await page
      .getByRole("dialog", { name: "Foom config details and commands" })
      .getByRole("menuitem", { name: "Via Antigravity", exact: true })
      .click();
    await expect
      .poll(async () => {
        const snapshot = await page.evaluate(() => window.desktop.workspace());
        const id = snapshot.terminals.find((entry) => entry.config)?.id;
        return id
          ? page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), id)
          : "";
      })
      .toContain("FAKE_AGY_GREETING");
    const args = JSON.parse(await readFile(report, "utf8"));
    assert.ok(args[args.indexOf("--prompt-interactive") + 1].includes("greet"));
    assert.ok(!args.includes("--conversation"));
  });
}

test("fresh profiles adopt shared config without resetting a running profile", {
  timeout: deadline(60_000),
}, async (context) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-config-adoption-")));
  removeAfterApps(context, root);
  const home = path.join(root, "home");
  const profileA = path.join(root, "a");
  const profileB = path.join(root, "b");
  const a = await launchApp(context, {
    fixture: "empty-board",
    home,
    args: [`--user-data-dir=${profileA}`],
  });
  const pageA = await boardPage(a);
  await evaluateSettings(pageA, () =>
    window.desktop.saveSetup({
      interfaceTheme: "eclipse-dark",
      terminalFontSize: 19,
      hooks: false,
    }),
  );
  const file = path.join(home, ".foom", "config", "settings.json");
  const before = await readFile(file);
  // A v1 profile and window placement must not overwrite an adopted file either.
  await mkdir(profileB, { recursive: true });
  await writeFile(
    path.join(profileB, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: { interfaceTheme: "eclipse-light", interfaceScale: 110, checkForUpdates: false },
    }),
  );
  const b = await launchApp(context, {
    fixture: "first-run",
    home,
    args: [`--user-data-dir=${profileB}`],
  });
  const pageB = await boardPage(b);
  await pageB.getByRole("button", { name: "Start preflight" }).waitFor();
  assert.deepEqual(await readFile(file), before);
  assert.equal(
    (await pageB.evaluate(() => window.desktop.setupState())).settings.interfaceTheme,
    "follow",
  );
  assert.equal(
    (await pageA.evaluate(() => window.desktop.setupState())).settings.interfaceTheme,
    "eclipse-dark",
  );
  assert.equal(
    (await pageB.evaluate(() => window.desktop.configStatus())).pending.detail,
    "hooks: on → off",
  );
  // Wait for A's real scanner to process a later event before checking its theme.
  const barrier = path.join(home, ".foom", "config", "themes", "barrier");
  await mkdir(barrier, { recursive: true });
  await writeFile(path.join(barrier, "theme.json"), "{}");
  await expect
    .poll(async () =>
      (await pageA.evaluate(() => window.desktop.configStatus())).rejected.some(
        (entry) => entry.file === "themes/barrier/theme.json",
      ),
    )
    .toBe(true);
  assert.equal(
    (await pageA.evaluate(() => window.desktop.setupState())).settings.interfaceTheme,
    "eclipse-dark",
  );
  assert.deepEqual(await readFile(file), before);
});

test("start:fresh state isolation keeps config and worktrees inside its temporary profile", async (context) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "foom-fresh-state-")));
  removeAfterApps(context, root);
  const home = path.join(root, "home");
  const profile = path.join(root, "profile");
  const shared = path.join(home, ".foom");
  await mkdir(path.join(shared, "config"), { recursive: true });
  const sentinel = '{ "kind": "settings", "interfaceTheme": "eclipse-light" }\n';
  await writeFile(path.join(shared, "config", "settings.json"), sentinel);
  const app = await launchApp(context, {
    fixture: "empty-board",
    home,
    args: [`--user-data-dir=${profile}`, "--foom-isolated-state"],
  });
  const page = await boardPage(app);
  const status = await page.evaluate(() => window.desktop.configStatus());
  assert.equal(status.folder, path.join(profile, ".foom", "config"));
  assert.equal(
    (await page.evaluate(() => window.desktop.setupState())).worktreeRoot,
    path.join(profile, ".foom", "worktrees"),
  );
  await evaluateSettings(page, () => window.desktop.saveSetup({ interfaceTheme: "eclipse-dark" }));
  assert.equal(
    JSON.parse(await readFile(path.join(profile, ".foom", "config", "settings.json"), "utf8"))
      .interfaceTheme,
    "eclipse-dark",
  );
  assert.equal(await readFile(path.join(shared, "config", "settings.json"), "utf8"), sentinel);
  const { readdir } = require("node:fs/promises");
  assert.deepEqual(await readdir(shared), ["config"]);
});
