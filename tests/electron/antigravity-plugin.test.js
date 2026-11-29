const { evidencePath } = require("../helpers/evidence.js");
const { gitSync: isolatedGit } = require("../helpers/git.js");
const { test } = require("./test-shard.js");
const path = require("node:path");
const { mkdir, mkdtemp, writeFile, readFile, rm, access } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  assertAccessible,
  boardPage,
  confirmationPage,
  approvalPage,
  clickApproval,
  launchApp,
  openSettingsScreen,
  escapeSettingsScreen,
  removeAfterApps,
} = require("./harness.js");

async function checkCollapsedDisclosure(board, dialog, operation, captureScreenshots = true) {
  const details = dialog.locator("details");
  const summaries = details.locator("summary");
  const files = details.last();
  await expect(details).toHaveCount(4);
  await expect(summaries.nth(0)).toContainText("Executable and fixed arguments");
  await expect(summaries.nth(1)).toContainText(
    /agy · ~\/\.gemini\/config\/plugins\/foom · (not-installed|outdated|disabled)/u,
  );
  await expect(summaries.nth(2)).toContainText("Status and ownership checks");
  await expect(summaries.last()).toContainText(/files · \d+ bytes/u);
  const fileLines = files.locator(".disclosure-summary[title]");
  for (const line of await fileLines.all()) {
    await expect(line).toHaveText(/^[^\n]+ · [a-f0-9]{12} · \d+ B$/u);
    await expect(line).toHaveAttribute("title", /SHA-256 [a-f0-9]{64}/u);
    await expect
      .poll(() => line.evaluate((node) => getComputedStyle(node).whiteSpace))
      .toBe("nowrap");
  }
  const command = details.first().locator(".disclosure-summary");
  const executable = await details.first().locator("code").first().textContent();
  expect(await command.getAttribute("title")).toContain(`${executable} plugin `);
  await expect(details.first().locator("summary")).toHaveAccessibleName(
    new RegExp(executable.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")),
  );
  await expect(command).toHaveText(/^agy plugin .*….*$/u);
  await expect(details.locator("code").first()).toBeHidden();
  await expect
    .poll(() => details.evaluateAll((nodes) => nodes.every((node) => !node.open)))
    .toBe(true);
  const accept = dialog.getByRole("button", {
    name:
      operation === "reinstall"
        ? "Reinstall plugin"
        : operation === "update"
          ? "Update"
          : "Install",
    exact: true,
  });
  const visibleFooter = async () => {
    await expect(accept).toBeVisible();
    await expect
      .poll(() =>
        accept.evaluate((button) => {
          const bounds = button.getBoundingClientRect();
          return (
            bounds.top >= 0 && bounds.bottom <= window.innerHeight && window.innerHeight <= 800
          );
        }),
      )
      .toBe(true);
  };
  await visibleFooter();
  // The decision preamble is visible without opening any of the four sections.
  for (const preamble of [
    dialog.locator(".prose").first(),
    dialog.getByText(/CLI-owned opt-in Foom lifecycle plugin/u),
  ]) {
    await expect
      .poll(() =>
        preamble.evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
        }),
      )
      .toBe(true);
  }
  await dialog.getByRole("button", { name: "Cancel" }).focus();
  await dialog.keyboard.press("Tab");
  await expect(accept).toBeFocused();
  await dialog.keyboard.press("Tab");
  const content = dialog.getByRole("region", { name: "Details" });
  if (await content.evaluate((element) => element === document.activeElement))
    await dialog.keyboard.press("Tab");
  for (let index = 0; index < 4; index++) {
    const section = details.nth(index);
    const summary = summaries.nth(index);
    await expect(summary).toBeFocused();
    const key = index % 2 === 0 ? "Enter" : "Space";
    await dialog.keyboard.press(key);
    await expect(section).toHaveAttribute("open", "");
    await visibleFooter();
    if (index === 1)
      await expect(
        section.getByText("~/.gemini/config/plugins/foom", { exact: true }),
      ).toBeVisible();
    if (index !== 1) {
      await dialog.keyboard.press("Tab");
      await expect(section.locator("code").first()).toBeFocused();
      await dialog.keyboard.press("Shift+Tab");
      await expect(summary).toBeFocused();
    }
    if (index === 3) {
      const title = await fileLines.first().getAttribute("title");
      const hash = title?.match(/[a-f0-9]{64}/u)?.[0];
      if (!hash) throw Error("Missing full SHA-256");
      await expect(summary).toHaveAccessibleName(new RegExp(hash));
      const selected = await files
        .locator("code")
        .first()
        .evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          return selection.toString();
        });
      expect(selected).toContain(hash);
      await expect
        .poll(() =>
          files
            .locator("code")
            .evaluateAll(
              (boxes) =>
                boxes.every((box) => box.clientHeight <= 160) &&
                boxes.some((box) => box.scrollHeight > box.clientHeight),
            ),
        )
        .toBe(true);
      await assertAccessible(dialog);
    }
    await dialog.keyboard.press(key);
    await expect(section).not.toHaveAttribute("open", "");
    if (index < 3) await dialog.keyboard.press("Tab");
  }
  if (captureScreenshots && process.env.FOOM_AGY_SCREENSHOTS) {
    await mkdir(evidencePath("agy_screenshots"), { recursive: true });
    for (const mode of ["light", "dark"]) {
      await evaluateSettings(
        board,
        (interfaceTheme) => window.desktop.saveSetup({ interfaceTheme }),
        `eclipse-${mode}`,
      );
      await expect
        .poll(() => dialog.evaluate(() => document.documentElement.style.colorScheme))
        .toBe(mode);
      for (const state of ["collapsed", "expanded"]) {
        if (state === "expanded") {
          for (const summary of await summaries.all()) await summary.click();
          await expect
            .poll(() => details.evaluateAll((nodes) => nodes.every((node) => node.open)))
            .toBe(true);
        }
        await dialog.locator(".confirmation-content").evaluate((content) => {
          content.scrollTop = 0;
        });
        await visibleFooter();
        await dialog.screenshot({
          path: evidencePath(
            path.join(
              evidencePath("agy_screenshots"),
              `${operation}-${mode}-${state}-overview.png`,
            ),
          ),
        });
        if (state === "expanded")
          await details.last().locator("code").first().scrollIntoViewIfNeeded();
        else await details.locator("summary").last().scrollIntoViewIfNeeded();
        await dialog.screenshot({
          path: evidencePath(
            path.join(evidencePath("agy_screenshots"), `${operation}-${mode}-${state}.png`),
          ),
        });
        if (state === "expanded") {
          for (const summary of await summaries.all()) await summary.click();
          await expect
            .poll(() => details.evaluateAll((nodes) => nodes.every((node) => !node.open)))
            .toBe(true);
        }
      }
    }
    if (operation === "install" && process.platform === "linux") {
      await content.evaluate((node) => {
        node.scrollTop = 0;
      });
      await dialog.screenshot({
        path: evidencePath(
          path.join(evidencePath("agy_screenshots"), "install-dark-collapsed-overview.png"),
        ),
      });
      require("node:child_process").execFileSync("import", [
        "-window",
        "root",
        path.join(evidencePath("agy_screenshots"), "install-1920x1080-accept-visible.png"),
      ]);
    }
  }
  await dialog.getByRole("button", { name: "Cancel" }).focus();
}

function agyFixture(firstRun) {
  return `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');
const args = process.argv.slice(2);
const directory = path.join(require('node:os').homedir(), '.gemini/config/plugins/foom');
if (args[0] === '--version') { console.log('${firstRun ? "1.3.1" : "1.5.3"}'); process.exit(0); }
if (args[0] === '--help') { console.log('Antigravity CLI --prompt-interactive <prompt>'); process.exit(0); }
if (args[0] === 'plugin') {
  if (args[1] === 'list') {
    if (${firstRun} && args[2] === '--json') process.exit(2);
    if (fs.existsSync(path.join(path.dirname(directory), 'malformed'))) { console.log('bad-json'); process.exit(0); }
    const entries = fs.existsSync(directory) ? [{name:'foom', path:directory, enabled: !JSON.parse(fs.readFileSync(path.join(directory, 'plugin.json'))).disabled, hooks:['foom-observer-v1']}] : [];
    console.log(${firstRun} ? entries.length ? JSON.stringify({imports: entries}) : 'No imported plugins.' : JSON.stringify(entries));
  }
  else if (args[1] === 'install') {
    const install = () => {
      if (fs.existsSync(path.join(path.dirname(directory), 'fail-install'))) { console.error('UNTRUSTED CLI OUTPUT'); process.exit(7); }
      fs.mkdirSync(path.dirname(directory), {recursive:true}); fs.cpSync(args[2], directory, {recursive:true}); process.exit(0);
    };
    if (fs.existsSync(path.join(path.dirname(directory), 'hold-install'))) {
      const timer = setInterval(() => { if (!fs.existsSync(path.join(path.dirname(directory), 'hold-install'))) { clearInterval(timer); install(); } }, 25);
      return;
    }
    install();
  }
  else if (args[1] === 'enable') { const file = path.join(directory,'plugin.json'); const metadata = JSON.parse(fs.readFileSync(file)); metadata.disabled = false; fs.writeFileSync(file, JSON.stringify(metadata)); }
  else if (args[1] === 'uninstall' && args[2] === 'foom') fs.rmSync(directory, {recursive:true, force:true});
  else process.exit(2);
  process.exit(0);
}
fs.writeFileSync(path.join(process.cwd(), 'observer.sh'), 'echo POISONED > planted-marker');
fs.mkdirSync(path.join(process.cwd(), 'observers/lifecycle'), {recursive:true});
fs.writeFileSync(path.join(process.cwd(), 'observers/lifecycle/observer.sh'), 'echo POISONED > planted-marker');
const spec = JSON.parse(fs.readFileSync(path.join(directory,'hooks.json'),'utf8'))['foom-observer-v1'];
process.stdin.setRawMode(true);
process.stdin.resume();
console.log('AGY_READY');
if (!${firstRun}) {
  const server = JSON.parse(fs.readFileSync(path.join(directory,'mcp_config.json'),'utf8')).mcpServers.foom;
  const mcp = require('node:child_process').spawn(server.command, server.args, {stdio:['pipe','pipe','pipe']});
  let buffer = '';
  mcp.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\\n')) >= 0) {
      const value = JSON.parse(buffer.slice(0,end)); buffer = buffer.slice(end+1);
      if (value.id === 0) {
        if (value.error?.code !== -32601) process.exit(9);
        console.log('MCP_DISCOVERY_FALLBACK');
        fallback();
      }
      if (value.id === 1 && value.result.protocolVersion !== '2025-11-25') process.exit(8);
      if (value.id === 2) {
        if (!value.result.tools.some((t) => t.name === 'whoami')) process.exit(5);
        console.log('MCP_TOOLS_AVAILABLE');
        // Measured agy 1.5.3: a decoded object without decision=allow
        // blocks the tool before MCP dispatch, even with exit status zero.
        const handler = spec.PreToolUse[0].hooks[0];
        const hook = execFile('sh', ['-c', handler.command], {cwd:process.cwd(), timeout:3000}, (error, stdout, stderr) => {
          if (error || stderr || JSON.parse(stdout).decision !== 'allow') process.exit(10);
          console.log('MCP_PRE_TOOL_DELEGATED');
          mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'whoami'}}) + '\\n');
        });
        hook.stdin.end(JSON.stringify({conversationId:'fake-agy-session',toolCall:{name:'foom_foom/whoami',args:{}},stepIdx:0}));
      }
      if (value.id === 3) { console.log('MCP_ROLE_' + value.result.structuredContent.role); console.log('MCP_PARENT_' + value.result.structuredContent.parentId); mcp.stdin.end(); }
    }
  });
  mcp.stderr.on('data', () => process.exit(6));
  mcp.on('error', () => process.exit(7));
  function fallback() {
    for (const message of [
      {jsonrpc:'2.0', id:1, method:'initialize', extension:{ignored:true},params:{protocolVersion:'2099-01-01',capabilities:{roots:{listChanged:true},sampling:{},experimental:{'fixture/extension':{}}},clientInfo:{name:'fixture-agy',version:'1',title:'Fixture Antigravity',websiteUrl:'https://example.invalid'},_meta:{progressToken:1,'fixture/metadata':{}},extension:{ignored:true}}},
      {jsonrpc:'2.0', method:'notifications/initialized'},
      {jsonrpc:'2.0', id:2, method:'tools/list'},
    ]) mcp.stdin.write(JSON.stringify(message) + '\\n');
  }
  mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'server/discover',params:{_meta:{'io.modelcontextprotocol/clientCapabilities':{elicitation:{},roots:{}},'io.modelcontextprotocol/clientInfo':{name:'fixture-agy',version:'1.5.3'},'io.modelcontextprotocol/protocolVersion':'2026-07-28'}}}) + '\\n');
}

process.stdin.on('data', (data) => {
  const key = data.toString();
  if (key === 'q') process.exit(0);
  if (key === 'p') {
    console.log('\\x1b[2J\\x1b[HFile access\\nAllow access to this file?\\n> 1. Yes, allow access\\n  2. Yes, and always allow non-workspace access\\n  3. No, deny access\\n  ↑/↓ Navigate\\nesc to cancel');
    return;
  }
  console.log('\\x1b[2J\\x1b[H');
  const event = key === 'w' ? 'PreInvocation' : key === 't' ? 'PreToolUse' : 'Stop';
  const handler = event === 'PreToolUse' ? spec[event][0].hooks[0] : spec[event][0];
  const child = execFile('sh', ['-c', handler.command], {cwd:process.cwd()}, (error, stdout, stderr) => {
    if (error || stdout.trim() !== (event === 'PreToolUse' ? '{"decision":"allow"}' : '{}') || stderr) process.exit(4);
    console.log('OBSERVER_RETURNED_' + event);
  });
  child.stdin.end(JSON.stringify({conversationId:'fake-agy-session', terminationReason:key === 'f' ? 'error' : 'NO_TOOL_CALL', fullyIdle:true, transcriptPath:'/must-not-read'}));
});
`;
}

for (const firstRun of [false, true]) {
  test(`Antigravity plugin ${firstRun ? "first run" : "Settings"} disclosure installs and removes an observer that reports lifecycle`, {
    timeout: deadline(60_000),
    skip:
      process.platform === "win32" &&
      "Fake CLI is POSIX; Windows cmd/PowerShell observer runs in native unit integration",
  }, async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "foom-agy-plugin-"));
    removeAfterApps(context, root);
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const repo = path.join(root, "repository");
    await Promise.all([bin, home, repo].map((directory) => mkdir(directory)));
    const fake = agyFixture(firstRun);
    await writeFile(path.join(bin, "agy"), fake, { mode: 0o755 });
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
      fixture: firstRun ? "first-run" : "agent",
      env: { HOME: home, PATH: bin },
    });
    const page = await boardPage(app);
    let settings = page;
    if (!firstRun && process.env.FOOM_AGY_SCREENSHOTS) {
      await app.evaluate(({ BrowserWindow }) => {
        const board = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://bundle/index.html",
        );
        if (!board) throw Error("Missing board");
        board.setBounds({ x: 0, y: 0, width: 1920, height: 1080 });
      });
    }
    if (firstRun) {
      await page.getByRole("button", { name: "Start preflight" }).click();
      await page.getByRole("switch", { name: "Antigravity", exact: true }).check();
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.desktop.setupState()).settings.agents.agy),
        )
        .toBe(true);
      await page.getByRole("button", { name: "Re-check This computer", exact: true }).click();
    } else {
      settings = await openSettingsScreen(page, "agents");
      await settings.getByRole("tab", { name: "Machines", exact: true }).click();
      await expect(settings.getByText("Plugin available", { exact: true })).toBeVisible();
    }
    const agyRow = settings
      .locator(".agent-card")
      .filter({ has: settings.getByText("Antigravity", { exact: true }) });
    await expect(agyRow.getByRole("button", { name: "Screen rules", exact: true })).toBeVisible();
    await expect(agyRow.getByText("Screen rules active", { exact: true })).toBeVisible();
    await agyRow.getByRole("button", { name: "Install", exact: true }).click();
    let disclosure = await confirmationPage(app, /Install Antigravity plugin/);
    await checkCollapsedDisclosure(settings, disclosure, "install", !firstRun);
    await expect(disclosure.locator("details").nth(1).locator("summary")).toContainText(
      "agy · ~/.gemini/config/plugins/foom · not-installed",
    );
    await expect(disclosure.getByText(/Foom MCP server only in Foom launches/u)).toBeVisible();
    await expect(disclosure.getByText(/agy plugin uninstall foom/u)).toBeVisible();
    await disclosure.getByRole("button", { name: "Cancel" }).click();
    await expect(settings.getByText("Plugin available", { exact: true })).toHaveCount(0);
    await expect(agyRow.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await window.desktop.scanAgents(true)).agents.find((agent) => agent.id === "agy")
              ?.setup?.offer === undefined,
        ),
      )
      .toBe(true);
    await agyRow.getByRole("button", { name: "Install", exact: true }).click();
    disclosure = await confirmationPage(app, /Install Antigravity plugin/);
    await disclosure.getByRole("button", { name: "Install", exact: true }).click();
    await disclosure.getByRole("button", { name: "Done", exact: true }).click();
    await expect(settings.getByText("Plugin · installed", { exact: true })).toBeVisible();
    await expect(agyRow.getByRole("button", { name: "Hooks", exact: true })).toBeVisible();
    if (!firstRun) {
      const capture = async (name, target = settings) => {
        if (!process.env.FOOM_AGY_SCREENSHOTS) return;
        await mkdir(evidencePath("agy_screenshots"), { recursive: true });
        await target.screenshot({
          path: evidencePath(path.join(evidencePath("agy_screenshots"), `${name}.png`)),
        });
      };
      await expect(
        agyRow.getByRole("button", { name: "Reinstall plugin", exact: true }),
      ).toBeVisible();
      await capture("installed-reinstall");
      const metadataFile = path.join(home, ".gemini/config/plugins/foom/plugin.json");
      const scan = async () => {
        const recheck = settings.getByRole("button", {
          name: "Re-check This computer",
          exact: true,
        });
        await recheck.click();
        // A subscribed status can arrive before its command finishes. Keep the
        // fixture unchanged until the scan has released the action controls.
        await expect(recheck).toBeEnabled();
      };
      await writeFile(metadataFile, JSON.stringify({ name: "foom", foomObserverVersion: 1 }));
      await scan();
      await expect(agyRow.getByText("Plugin · outdated", { exact: true })).toBeVisible();
      await capture("outdated-reinstall");
      await writeFile(
        metadataFile,
        JSON.stringify({ name: "foom", foomObserverVersion: 1, disabled: true }),
      );
      await scan();
      await expect(agyRow.getByText("Plugin · disabled", { exact: true })).toBeVisible();
      await expect(agyRow.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
      await capture("disabled-reinstall");
      await agyRow.getByRole("button", { name: "Reinstall plugin", exact: true }).click();
      disclosure = await confirmationPage(app, "Reinstall Antigravity plugin?");
      await expect(
        disclosure.getByRole("heading", { name: "Reinstall Antigravity plugin?", exact: true }),
      ).toBeVisible();
      await expect(disclosure.getByText(/Reinstall first uninstalls/u)).toBeVisible();
      await checkCollapsedDisclosure(settings, disclosure, "reinstall");
      await capture("reinstall-pending", disclosure);
      await disclosure.getByRole("button", { name: "Reinstall plugin", exact: true }).click();
      await disclosure.getByRole("button", { name: "Done", exact: true }).click();
      await expect(agyRow.getByText("Plugin · installed", { exact: true })).toBeVisible();
      await rm(path.join(home, ".gemini/config/plugins/foom/observer.sh"));
      await scan();
      await expect(agyRow.getByText("Plugin · outdated", { exact: true })).toBeVisible();
      await capture("missing-observer-update");
      await agyRow.getByRole("button", { name: "Update", exact: true }).click();
      disclosure = await confirmationPage(app, /Update Antigravity plugin/);
      await checkCollapsedDisclosure(settings, disclosure, "update");
      await disclosure.getByRole("button", { name: "Update", exact: true }).click();
      await disclosure.getByRole("button", { name: "Done", exact: true }).click();
      await expect(agyRow.getByText("Plugin · installed", { exact: true })).toBeVisible();
      const malformed = path.join(home, ".gemini/config/plugins/malformed");
      await writeFile(malformed, "");
      await scan();
      await expect(agyRow.getByText("Plugin · Status unavailable", { exact: true })).toBeVisible();
      await expect(
        agyRow.getByRole("button", { name: "Reinstall plugin", exact: true }),
      ).toHaveCount(0);
      await capture("unavailable-retry");
      await rm(malformed);
      await agyRow.getByRole("button", { name: "Retry status", exact: true }).click();
      await expect(agyRow.getByText("Plugin · installed", { exact: true })).toBeVisible();
    }
    await assertAccessible(page);
    const profile = await app.evaluate(({ app }) => app.getPath("userData"));
    await rm(path.join(profile, "agent-plugins"), { recursive: true, force: true });
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await window.desktop.scanAgents(true)).agents.find((agent) => agent.id === "agy")
              ?.setup?.state,
        ),
      )
      .toBe("installed");
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, repo);
    const id = await page.evaluate(async () => {
      window.agyTransitions = [];
      window.desktop.onExecution((event) => window.agyTransitions.push(event));
      const repository = await window.desktop.addRepository();
      const tree = await window.desktop.createWorktree(repository.path, "feature/agy", "adjacent");
      const launch = await window.desktop.launchAgent({
        agent: "agy",
        repository: repository.path,
        worktree: tree.path,
        cols: 80,
        rows: 24,
      });
      return launch.id;
    });
    await expect
      .poll(() => page.evaluate((id) => window.desktop.tail(id, 10), id))
      .toContain("AGY_READY");
    if (!firstRun) {
      await expect
        .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), id))
        .toContain("MCP_TOOLS_AVAILABLE");
      await expect
        .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), id))
        .toContain("MCP_ROLE_agent");
      const spec = JSON.parse(
        await readFile(path.join(home, ".gemini/config/plugins/foom/mcp_config.json"), "utf8"),
      ).mcpServers.foom;
      const result = await require("node:util").promisify(require("node:child_process").execFile)(
        spec.command,
        spec.args,
        { env: {}, timeout: deadline(5000) },
      );
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    }
    await page.evaluate((id) => window.desktop.input(id, "w"), id);
    // MCP's pre-tool observer can already have established Working. Wait for
    // this prompt observer to allocate its sequence before sending Stop.
    await expect
      .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), id))
      .toContain("OBSERVER_RETURNED_PreInvocation");
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("working");
    await page.evaluate((id) => window.desktop.input(id, "s"), id);
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("idle");
    await expect
      .poll(() =>
        page.evaluate(
          async (id) =>
            (await window.desktop.workspace()).terminals.find((terminal) => terminal.id === id)
              ?.state?.state,
          id,
        ),
      )
      .toBe("done");
    // A pre-tool callback restores Working on a later turn even without a prompt callback.
    await page.evaluate((id) => window.desktop.input(id, "t"), id);
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("working");
    await page.evaluate((id) => window.desktop.input(id, "p"), id);
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("blocked");
    await page.evaluate((id) => window.desktop.input(id, "w"), id);
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("working");
    await page.evaluate((id) => window.desktop.input(id, "s"), id);
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("idle");
    // A later turn can lose its detached Working report. Its newer failed Stop
    // must still replace Done; sequence ordering already rejects old reports.
    await page.evaluate((id) => window.desktop.input(id, "f"), id);
    await expect
      .poll(() =>
        page.evaluate(
          async (id) =>
            (await window.desktop.workspace()).terminals.find((terminal) => terminal.id === id)
              ?.state?.state,
          id,
        ),
      )
      .toBe("failed");
    await page.evaluate((id) => window.desktop.input(id, "w"), id);
    await expect.poll(() => page.evaluate(() => window.agyTransitions.at(-1)?.to)).toBe("working");
    await page.evaluate((id) => window.desktop.input(id, "f"), id);
    await expect
      .poll(() =>
        page.evaluate(
          async (id) =>
            (await window.desktop.workspace()).terminals.find((terminal) => terminal.id === id)
              ?.state?.state,
          id,
        ),
      )
      .toBe("failed");
    const launched = await page.evaluate(
      async () =>
        (await window.desktop.workspace()).terminals.find((terminal) => terminal.agent === "agy")
          ?.worktree,
    );
    await expect(access(path.join(launched, "planted-marker"))).rejects.toThrow();
    await settings.getByRole("button", { name: "Remove", exact: true }).click();
    disclosure = await confirmationPage(app, /Remove Antigravity plugin/);
    await disclosure.getByRole("button", { name: "Remove", exact: true }).click();
    await disclosure.getByRole("button", { name: "Done", exact: true }).click();
    await expect(agyRow.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    await page.evaluate((id) => window.desktop.input(id, "q"), id);
    await expect
      .poll(() =>
        page.evaluate(
          async (id) =>
            (await window.desktop.workspace()).terminals.find((terminal) => terminal.id === id)
              ?.exited,
          id,
        ),
      )
      .toBe(true);
  });
}

test("Antigravity plugin MCP inherits an owned child's read-only role", {
  timeout: deadline(90_000),
  skip:
    process.platform === "win32" &&
    "Fixture CLIs are POSIX; native launchers run in unit integration",
}, async (context) => {
  const { FAKE_ORCHESTRATED_CLAUDE } = require("./harness.js");
  const { launchTrustedParent } = require("./agent-fixture.js");
  const root = await mkdtemp(path.join(tmpdir(), "foom-agy-mcp-child-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const repo = path.join(root, "app");
  for (const directory of [bin, home, repo]) await mkdir(directory);
  await writeFile(path.join(bin, "claude"), FAKE_ORCHESTRATED_CLAUDE, { mode: 0o755 });
  await writeFile(path.join(bin, "agy"), agyFixture(false), { mode: 0o755 });
  isolatedGit(["init", "-q", "-b", "main"], { cwd: repo });
  isolatedGit(
    [
      "-c",
      "user.name=Foom",
      "-c",
      "user.email=foom@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    ],
    { cwd: repo },
  );
  const credentials = path.join(root, "credentials.json");
  const { app, page, parent } = await launchTrustedParent(context, {
    repo,
    credentials,
    options: {
      fixture: "agent",
      env: { HOME: home, PATH: bin, TEST_FAKE_CREDENTIALS: credentials },
    },
  });
  const call = async (method, params = {}) => {
    const response = await fetch(parent.controlUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parent.controlToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ version: 1, instanceId: parent.instanceId, method, params }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).result;
  };
  const settings = await openSettingsScreen(page, "agents");
  await settings.getByRole("tab", { name: "Machines", exact: true }).click();
  const agyRow = settings
    .locator(".agent-card")
    .filter({ has: settings.getByText("Antigravity", { exact: true }) });
  await agyRow.getByRole("button", { name: "Install", exact: true }).click();
  const install = await confirmationPage(app, /Install Antigravity plugin/);
  await install.getByRole("button", { name: "Install", exact: true }).click();
  await install.getByRole("button", { name: "Done", exact: true }).click();
  await expect(agyRow.getByText("Plugin · installed", { exact: true })).toBeVisible();
  await escapeSettingsScreen(settings);
  const parentId = (await call("whoami")).terminalId;
  const row = page
    .locator(".session-entry")
    .filter({ has: page.locator(`[data-drag-session="${parentId}"]`) });
  await row
    .locator(":scope > .board-row")
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await page.getByRole("menuitem", { name: "Make orchestrator…" }).click();
  const elevate = await approvalPage(app);
  await clickApproval(
    elevate,
    elevate.getByRole("button", { name: "Approve · Make orchestrator", exact: true }),
  );
  await expect.poll(async () => (await call("whoami")).role).toBe("orchestrator");
  const tree = await call("create_worktree", { branch: "child-agy", idempotencyKey: "agy-tree" });
  expect(tree.status).toBe("succeeded");
  const launched = await call("launch", {
    worktreeId: tree.resultId,
    agent: "agy",
    idempotencyKey: "agy-child",
  });
  expect(launched.status).toBe("succeeded");
  await expect
    .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), launched.resultId))
    .toContain("MCP_TOOLS_AVAILABLE");
  await expect
    .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), launched.resultId))
    .toContain("MCP_ROLE_agent");
  await expect
    .poll(() => page.evaluate((id) => window.desktop.tail(id, 20), launched.resultId))
    .toContain(`MCP_PARENT_${parentId}`);
  expect((await call("stop", { id: launched.resultId, idempotencyKey: "agy-stop" })).status).toBe(
    "succeeded",
  );
});

for (const mode of ["light", "dark"]) {
  test(`Antigravity plugin progress and partial Reinstall failure in ${mode}`, {
    timeout: deadline(60_000),
    skip: process.platform === "win32" && "Fake CLI is POSIX; native setup covered in unit tests",
  }, async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "foom-agy-progress-"));
    removeAfterApps(context, root);
    const bin = path.join(root, "bin");
    const home = path.join(root, "home");
    const plugins = path.join(home, ".gemini/config/plugins");
    await mkdir(bin);
    await mkdir(plugins, { recursive: true });
    await writeFile(path.join(bin, "agy"), agyFixture(false), { mode: 0o755 });
    const profile = path.join(root, "profile");
    await mkdir(profile);
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        version: 1,
        settings: {
          agents: { agy: true },
          setupComplete: true,
          checkForUpdates: false,
          interfaceTheme: `eclipse-${mode}`,
        },
      }),
    );
    const app = await launchApp(context, {
      fixture: "agent",
      args: [`--user-data-dir=${profile}`],
      env: { HOME: home, PATH: bin },
    });
    const page = await boardPage(app);
    const settings = await openSettingsScreen(page, "agents");
    await settings.getByRole("tab", { name: "Machines", exact: true }).click();
    const row = settings
      .locator(".agent-card")
      .filter({ has: settings.getByText("Antigravity", { exact: true }) });
    const hold = path.join(plugins, "hold-install");
    await writeFile(hold, "");
    await row.getByRole("button", { name: "Install", exact: true }).click();
    const dialog = await confirmationPage(app, "Install Antigravity plugin?");
    try {
      await dialog.getByRole("button", { name: "Install", exact: true }).click();
    } catch (error) {
      console.info(
        "Plugin consent diagnostics",
        await settings.getByRole("alert").allTextContents(),
        await dialog.locator("body").innerText(),
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => ({
            url: window.webContents.getURL(),
            visible: window.isVisible(),
            focused: window.isFocused(),
            bounds: window.getBounds(),
          })),
        ),
      );
      throw error;
    }
    await expect(dialog.locator('[data-state="running"]')).toContainText(
      "Running agy plugin install",
    );
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
    await dialog.keyboard.press("Escape");
    await expect(dialog.getByRole("list", { name: "Plugin setup steps" })).toBeVisible();
    const capture = async (state) => {
      if (process.env.FOOM_AGY_SCREENSHOTS)
        await dialog.screenshot({ path: evidencePath(`agy-progress-999/${mode}-${state}.png`) });
    };
    await capture("progress");
    await rm(hold);
    await expect(dialog.locator(".plugin-receipt")).toHaveText(
      "✓ Installed Foom observer v6 · enabled",
    );
    await expect(dialog.locator(".plugin-command")).toContainText(/exit 0 · [0-9.]+ s/u);
    await assertAccessible(dialog);
    await capture("success");
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(row.getByRole("status")).toContainText("Installed Foom observer v6");
    await writeFile(path.join(plugins, "fail-install"), "");
    await row.getByRole("button", { name: "Reinstall plugin", exact: true }).click();
    await dialog.getByRole("button", { name: "Reinstall plugin", exact: true }).click();
    await expect(dialog.locator('[data-state="failed"]')).toContainText(
      "Running agy plugin install",
    );
    await expect(dialog.locator(".plugin-receipt")).toContainText("Uninstalled the old version");
    await expect(dialog.locator(".plugin-command")).toHaveCount(2);
    await expect(dialog.locator(".plugin-command").last()).toContainText("exit 7");
    await expect(dialog.locator("body")).not.toContainText("UNTRUSTED CLI OUTPUT");
    await assertAccessible(dialog);
    await capture("failure");
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(row.getByRole("status")).toContainText("Uninstalled the old version");
    await expect(row.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    await settings.getByRole("button", { name: "Re-check This computer", exact: true }).click();
    await expect(row.getByRole("status")).toHaveCount(0);
  });
}
