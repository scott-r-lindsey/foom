const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const { mkdir, mkdtemp, readFile, realpath, writeFile, rename, rm } = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { gitSync } = require("../helpers/git.js");
const { evidencePath } = require("../helpers/evidence.js");
const { deadline, expect } = require("./test-policy.js");
const {
  evaluateSettings,
  openSettingsScreen,
  closeSettingsScreen,
  boardPage,
  launchApp,
  removeAfterApps,
  restartShellFromSidebar,
  assertAccessible,
} = require("./harness.js");

async function hoverRepositoryCommand(page, name) {
  const command = page.getByRole("menuitem", { name, exact: true });
  await command.hover();
  const menu = page.getByRole("menu", { name, exact: true });
  await expect(menu).toBeInViewport({ ratio: 1 });
  const item = await command.boundingBox();
  const flyout = await menu.boundingBox();
  const gap = flyout.x > item.x ? flyout.x - item.x - item.width : item.x - flyout.x - flyout.width;
  assert.ok(Math.abs(gap) <= 5, `${name} submenu is ${gap}px from its command`);
  // Cross the neighboring row on the diagonal to the second host.
  const host = menu.getByRole("menuitem", { name: "Builder", exact: true });
  const target = await host.boundingBox();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  await expect(host).toBeVisible();
}

async function holdSidebarInventory(app) {
  // Keep Git and host inventory pending while registrations reach both boards.
  await app.evaluate(({ ipcMain }) => {
    const channel = "workspace:sidebar";
    const read = ipcMain._invokeHandlers.get(channel);
    const { promise, resolve } = Promise.withResolvers();
    ipcMain.once("test:release-inventory", resolve);
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const inventory = await read(...args);
      await promise;
      return inventory;
    });
  });
  return () => app.evaluate(({ ipcMain }) => ipcMain.emit("test:release-inventory"));
}

async function sidebarMachines(context, startupOnly = false, scenario = "standard") {
  const origin =
    scenario === "shared-clone"
      ? `git@forge.test:team/${"shared-repository-".repeat(8)}project.git`
      : "git@forge.test:team/project.git";
  const root = await mkdtemp(path.join(tmpdir(), "sidebar-machines-"));
  removeAfterApps(context, root);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const calls = path.join(root, "calls.jsonl");
  const offline = path.join(root, "offline");
  const agentChoice = path.join(root, "agents");
  const launchGate = path.join(root, "launch-gate");
  const blockedSsh = path.join(root, "blocked-ssh");
  const exitedSsh = path.join(root, "exited-ssh");
  const discoveryGate = path.join(root, "discovery-gate");
  const discoveryEntered = path.join(root, "discovery-entered");
  if (scenario === "pending-inventory")
    await writeFile(
      path.join(bin, "codex"),
      `#!${process.execPath}
if (process.argv.includes("--version")) console.log("codex-cli 0.161.0");
else if (process.argv.includes("--help")) console.log("-c --no-alt-screen");
else { console.log("HOME_CODEX_READY"); process.stdin.resume(); }
`,
      { mode: 0o700 },
    );
  if (startupOnly)
    await writeFile(
      path.join(bin, "claude"),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
let entered = false;
function run() {
 if (args.includes('--version')) process.stdout.write('2.1.285 (Claude Code)\\n');
 else if (args.includes('--help')) process.stdout.write('--settings\\n');
 else { process.stdout.write('LOCAL_STARTUP_READY\\r\\n'); process.stdin.resume(); return; }
 process.exit(0);
}
function wait() { if (args.some(arg => arg === '--version' || arg === '--help') && fs.existsSync(${JSON.stringify(discoveryGate)})) { if (!entered) { fs.writeFileSync(${JSON.stringify(discoveryEntered)}, 'blocked'); entered = true; } setTimeout(wait, 20); } else run(); }
wait();`,
      { mode: 0o700 },
    );
  const catalog = path.resolve("build/remote-hosts", `${process.platform}-${process.arch}`);
  const backups = new Map();
  for (const name of ["foom-host.gz", "manifest.json"]) {
    try {
      backups.set(name, await readFile(path.join(catalog, name)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  context.after(async () => {
    for (const name of ["foom-host.gz", "manifest.json"]) {
      const backup = backups.get(name);
      if (backup) await writeFile(path.join(catalog, name), backup);
      else await rm(path.join(catalog, name), { force: true });
    }
  });
  const bytes = Buffer.from("fixture daemon, never executed");
  const compressed = gzipSync(bytes);
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  const manifest = {
    version: require("../../package.json").version,
    protocol: 3,
    source: gitSync(["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    platform: process.platform,
    arch: process.arch,
    size: bytes.length,
    sha256: hash(bytes),
    gzipSize: compressed.length,
    gzipSha256: hash(compressed),
  };
  await mkdir(catalog, { recursive: true });
  await writeFile(path.join(catalog, "foom-host.gz"), compressed);
  await writeFile(path.join(catalog, "manifest.json"), JSON.stringify(manifest));
  await writeFile(
    path.join(bin, "ssh"),
    `#!${process.execPath}
const fs=require('node:fs');const assert=require('node:assert/strict');
const args=process.argv.slice(2);const host=args[args.indexOf('--')+1];
process.on('SIGTERM', () => process.exit(0));
process.on('exit', () => fs.appendFileSync(${JSON.stringify(exitedSsh)}, String(process.pid)+'\\n'));
let held = false;
if(host==='slow-cloud'||host==='musl-cloud'){
 fs.appendFileSync(${JSON.stringify(blockedSsh)},host+'\\n');
 if(host==='slow-cloud'){
   const fail=()=>fs.existsSync(${JSON.stringify(launchGate)})?setTimeout(fail,20):process.exit(255);
   fail();
 } else if(args.at(-1)==='uname -s; uname -m') console.log('Linux\\nx86_64');
 else { console.log('FOOM-LIBC-UNSUPPORTED'); process.exitCode=1; }
 return;
}
assert.ok(['fixture-cloud','offline-cloud'].includes(host));
for(const flag of ['BatchMode=yes','ClearAllForwardings=yes','ForwardAgent=no','ForwardX11=no'])assert.ok(args.includes(flag));
function run() {
if(host==='offline-cloud'||fs.existsSync(${JSON.stringify(offline)}))process.exit(255);
if(args.at(-1)==='uname -s; uname -m'){process.stdout.write((process.platform==='darwin'?'Darwin':'Linux')+'\\n'+(process.arch==='x64'?'x86_64':process.platform==='darwin'?'arm64':'aarch64')+'\\n');process.exit(0);}
if(args.at(-1).includes('FOOM-LIBC-UNSUPPORTED')&&!args.at(-1).includes('FOOM-READY')&&!args.at(-1).includes('FOOM-PROBED'))process.exit(0);
const checking=args.at(-1).includes('FOOM-PROBED');
if(checking) process.stdout.write((process.platform==='darwin'?'Darwin':'Linux')+'\\n'+(process.arch==='x64'?'x86_64':process.platform==='darwin'?'arm64':'aarch64')+'\\nFOOM-LIBC-OK\\nFOOM-PROBED\\n');
else process.stdout.write('FOOM-READY\\n');
let preludePending=checking, prelude=Buffer.alloc(0);
const {RemoteFrames,remoteResponseFrames}=require(${JSON.stringify(path.resolve("build/shared/remote-host-protocol.js"))});
const frames=new RemoteFrames();const send=value=>{for(const frame of remoteResponseFrames(value))process.stdout.write(frame)};
let output='FIXTURE_MACHINE_READY\\r\\n';
process.stdin.on('data',bytes=>{
 if(preludePending){prelude=Buffer.concat([prelude,bytes]);const end=prelude.indexOf(10);if(end<0)return;const size=Number(prelude.subarray(0,end).toString());if(prelude.length<end+1+size)return;bytes=prelude.subarray(end+1+size);preludePending=false;prelude=Buffer.alloc(0);process.stdout.write('FOOM-READY\\n');}
 frames.push(bytes,message=>{
 fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({host,message})+'\\n');
 if(message.type==='hello'){send({type:'hello',build:${JSON.stringify(manifest.sha256)},humanMachines:1,agentSettings:1,hostCheckConnection:1,machineHome:'/remote/home'});return;}
 if(message.type==='inventory'){send({type:'inventory-result',own:[],foreign:[]});return;}
 if(message.type==='open'){
  assert.equal(message.human,true);assert.equal(message.agent,undefined);
  assert.equal(message.machine.codeFolder,'/remote/code');
  if(message.machine.agent){assert.ok(['claude','codex'].includes(message.machine.agent));assert.deepEqual(message.machine.defaults,[]);}
  const cwd=message.checkout?.path||(message.machine.repository?'/remote/code/'+message.machine.repository.directory:'/remote/home');
  if(!message.checkout&&!message.machine.repository){assert.equal(message.context.repository,cwd);assert.equal(message.context.worktree,cwd);}
  output='FIXTURE_'+(message.machine.agent||'shell')+' '+cwd+'\\r\\n';
  send({type:'open-result',id:message.id,request:message.request,state:'live'});return;
 }
 if('id' in message){
  if(message.type==='attach')send({type:'data',id:message.id,view:message.view,token:'fixture-machine',data:output});
  send({type:'result',id:message.id,request:message.request,lines:output.split('\\r\\n'),cols:80,rows:24,title:'Machine'});return;
 }
 assert.equal(message.type,'manage');
 const choice=fs.existsSync(${JSON.stringify(agentChoice)})?fs.readFileSync(${JSON.stringify(agentChoice)},'utf8'):'';
 const facts={codeFolder:'/remote/code',version:${JSON.stringify(manifest.version)},sessions:0,cores:4,load:[0,0,0],memoryTotal:1000,memoryAvailable:900,agents:[{id:'claude',state:choice==='none'?'missing':'ready'},{id:'codex',state:choice==='multiple'?'ready':'missing'}]};
 const result={ok:true,facts};
 if(['repository','clone'].includes(message.operation))result.checkout={path:'/remote/code/'+message.directory,state:'clean'};
 if(message.operation==='inspect-worktree')result.worktree={path:message.path,branch:'remote-work',identity:message.identity,changes:''};
 if(message.operation==='list-worktrees')result.inventory={own:[{repository:'/remote/code/repository-'+require('node:crypto').createHash('sha256').update(${JSON.stringify(origin)}).digest('hex').slice(0,24),path:'/remote/code/.foom-worktree-fixture',branch:'remote-work',identity:'a'.repeat(64),origin:${JSON.stringify(origin)}}],other:0};
 send({type:'managed',result});
});});
}
function wait() { if (args.at(-1).includes('FOOM-READY') && fs.existsSync(${JSON.stringify(launchGate)})) { if (!held) { fs.appendFileSync(${JSON.stringify(blockedSsh)}, String(process.pid)+'\\n'); held = true; } setTimeout(wait, 20); } else run(); }
wait();`,
    { mode: 0o700 },
  );
  if (scenario === "pending-inventory") {
    const profile = path.join(root, "old-profile");
    const repo = path.join(root, "idle-repo");
    await mkdir(profile);
    await mkdir(repo);
    gitSync(["init", "-q", "-b", "main"], { cwd: repo });
    gitSync(["remote", "add", "origin", origin], { cwd: repo });
    await writeFile(
      path.join(profile, "worktrees.json"),
      // Registration persists the canonical path even when macOS TMPDIR uses /var.
      JSON.stringify({ version: 1, repositories: [await realpath(repo)], managed: [] }),
    );
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        version: 1,
        settings: {
          setupComplete: true,
          checkForUpdates: false,
          showNewChildren: true,
          agents: { codex: true },
          registeredHosts: ["slow-cloud", "musl-cloud"].map((host) => ({
            host,
            codeFolder: "/remote/code",
          })),
        },
      }),
    );
    await writeFile(launchGate, "hold");
    const app = await launchApp(context, {
      fixture: "restored",
      args: [`--user-data-dir=${profile}`, "--foom-isolated-state"],
      env: { PATH: bin },
    });
    const page = await boardPage(app);
    try {
      await expect.poll(() => readFile(blockedSsh, "utf8").catch(() => "")).toContain("slow-cloud");
      await expect.poll(() => readFile(blockedSsh, "utf8").catch(() => "")).toContain("musl-cloud");
      await page.getByRole("button", { name: "Actions for Home shell", exact: true }).click();
      const start = performance.now();
      await page.getByRole("menuitem", { name: "New shell", exact: true }).click();
      await expect
        .poll(() => page.evaluate(async () => (await window.desktop.workspace()).terminals.length))
        .toBe(1);
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      await expect(page.locator(".terminal-tile .xterm")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Actions for idle-repo", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Actions for localhost", exact: true }).click();
      await page.getByRole("menuitem", { name: "New Codex", exact: true }).click();
      await expect(
        page.locator(".terminal-tile .xterm").filter({ hasText: "HOME_CODEX_READY" }),
      ).toBeVisible();
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      const latency = performance.now() - start;
      context.diagnostic(`Home launch latency: ${latency} ms`);
      assert.ok(latency < deadline(10000));
      const terminals = await page.evaluate(
        async () => (await window.desktop.workspace()).terminals,
      );
      assert.deepEqual(terminals.map((row) => row.agent).sort(), ["codex", "shell"]);
      const home = await app.evaluate(({ app }) => app.getPath("home"));
      for (const row of terminals) {
        assert.ok(row.home);
        assert.notEqual(row.placement?.kind, "remote");
        assert.equal(row.worktree, home);
      }
      await expect(
        page.getByRole("button", { name: "Actions for Main checkout", exact: true }),
      ).toBeVisible();
    } finally {
      await rm(launchGate, { force: true });
    }
    for (const host of ["slow-cloud", "musl-cloud"])
      await expect(
        page.getByRole("button", { name: `Actions for ${host}`, exact: true }),
      ).toBeDisabled();
    return;
  }
  const app = await launchApp(context, { fixture: "repository", env: { PATH: bin } });
  const page = await boardPage(app);
  const width = [
    "reload",
    "failed-save",
    "pending-edits",
    "close-pending",
    "close-failed",
  ].includes(scenario)
    ? 2200
    : 1280;
  await app.evaluate(
    ({ BrowserWindow }, width) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .setContentSize(width, 900),
    width,
  );
  await page.waitForFunction((width) => innerWidth === width, width);
  const repository = await page.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  gitSync(["remote", "add", "origin", origin], { cwd: repository });
  const checkThemes = async (checkTheme) => {
    for (const mode of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (mode) =>
          window.desktop.saveSetup({
            interfaceTheme: mode === "light" ? "eclipse-light" : "eclipse-dark",
          }),
        mode,
      );
      await expect
        .poll(() => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches))
        .toBe(mode === "dark");
      await checkTheme(mode);
    }
  };
  const captureTheme = async (name, mode) => {
    await page.screenshot({
      path: evidencePath(`1024/${name}-${mode}.png`),
      animations: "disabled",
    });
    if (name === "remote-worktree-field" && process.env.FOOM_POLISH_SCREENSHOTS === "1") {
      await page.locator(".panel-header").screenshot({
        path: evidencePath(`1045/panel-chip-${mode}.png`),
        animations: "disabled",
      });
    }
  };
  const capture = async (name) => {
    if (process.env.FOOM_POLISH_SCREENSHOTS === "1")
      await checkThemes((mode) => captureTheme(name, mode));
  };
  await expect(page.getByRole("group", { name: "Machines" })).toHaveCount(0);
  await capture("single-machine");
  await evaluateSettings(page, () =>
    window.desktop.hosts({ action: "add", host: "fixture-cloud", codeFolder: "/remote/code" }),
  );
  await evaluateSettings(page, () =>
    window.desktop.hosts({ action: "add", host: "offline-cloud", codeFolder: "/remote/code" }),
  );
  await evaluateSettings(page, () =>
    window.desktop.hosts({ action: "rename", host: "fixture-cloud", nickname: "Builder" }),
  );
  await expect(
    page.getByRole("button", { name: "Actions for Builder", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Machines" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Actions for offline-cloud", exact: true }),
  ).toBeDisabled();
  assert.deepEqual(
    await page.locator(".machine-section > .machine-row > .tree-name").allTextContents(),
    ["localhost", "Builder", "offline-cloud"],
  );
  const statusTypography = await page
    .locator(".machine-status")
    .first()
    .evaluate((element) => ({
      family: getComputedStyle(element).fontFamily,
      size: getComputedStyle(element).fontSize,
      rowFamily: getComputedStyle(element.parentElement.querySelector(".tree-name")).fontFamily,
    }));
  assert.equal(statusTypography.family, statusTypography.rowFamily);
  assert.equal(statusTypography.size, "11px");
  await capture("machines");
  if (startupOnly && scenario === "standard") {
    // The offline machine and Builder above prove full fleet inventory arrived.
    const settings = await openSettingsScreen(page);
    for (const name of ["localhost", "Builder"]) {
      const button = page.getByRole("button", { name: `Actions for ${name}`, exact: true });
      await button.click();
      const choice = page.getByRole("menuitem", { name: "New Claude Code", exact: true });
      await expect(choice).toBeVisible();
      await settings.evaluate(() => window.desktop.editAgent("claude", false));
      await expect(choice).toHaveCount(0);
      await expect(button).toHaveAttribute("aria-expanded", "true");
      await settings.evaluate(() => window.desktop.editAgent("claude", true));
      await expect(choice).toBeVisible();
      await button.click();
    }
    await closeSettingsScreen(settings);
  }
  if (startupOnly) {
    const launch = async () => {
      await page.getByRole("button", { name: "Actions for Builder", exact: true }).click();
      await page.getByRole("menuitem", { name: "New shell", exact: true }).click();
    };
    const beforeLaunchTiles = await page.locator(".terminal-tile").count();
    await writeFile(launchGate, "hold");
    await launch();
    const startup = page.locator(".tile-startup").filter({ hasText: "Starting on Builder…" });
    await expect(startup).toBeVisible();
    await expect(page.getByRole("menu", { name: "Actions for Builder", exact: true })).toHaveCount(
      0,
    );
    const tileId = await startup.locator("..").getAttribute("data-tile");
    assert.ok(tileId);
    const tile = page.locator(`[data-tile="${tileId}"]`);
    const savedLayout = () =>
      page.evaluate(() => {
        const raw = localStorage.getItem(`foom.tiles.v1.${window.desktop.windows.id}`);
        return raw ? JSON.parse(raw) : null;
      });
    const storedSpaces = async () => {
      const count = (node) =>
        !node ? 0 : node.kind === "tile" ? 1 : count(node.first) + count(node.second);
      return count((await savedLayout())?.tree);
    };
    for (const mode of ["light", "dark"]) {
      await evaluateSettings(
        page,
        (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
        mode,
      );
      await expect(page.locator("html")).toHaveCSS("color-scheme", mode);
      await tile.screenshot({
        path: evidencePath(`1044/startup-${mode}.png`),
        animations: "disabled",
      });
    }
    if (scenario === "close-pending" || scenario === "close-failed") {
      if (scenario === "close-failed") {
        await writeFile(offline, "offline");
        await rm(launchGate, { force: true });
        await expect(page.locator('.tile-startup[data-failed="true"]')).toHaveCount(1);
      }
      await tile.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      await expect(page.locator(".terminal-tile")).toHaveCount(beforeLaunchTiles);
      await expect.poll(storedSpaces).toBe(beforeLaunchTiles);
      await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
      await expect.poll(async () => (await savedLayout())?.sidebarCollapsed).toBe(true);
      await expect.poll(storedSpaces).toBe(beforeLaunchTiles);
      await page.reload();
      await expect(page.locator(".terminal-tile")).toHaveCount(beforeLaunchTiles);
      await expect(page.locator('.terminal-tile[data-empty="true"]')).toHaveCount(
        beforeLaunchTiles,
      );
      assert.ok(!JSON.stringify(await savedLayout()).includes("launch_"));
      await rm(launchGate, { force: true });
      return;
    }
    if (scenario === "pending-edits") {
      try {
        await page.evaluate(() => window.desktop.appMenu.execute("split-down"));
        await expect(page.locator(".terminal-tile")).toHaveCount(3);
        const separator = page.getByRole("separator", { name: "Sidebar width", exact: true });
        const gutter = await separator.boundingBox();
        assert.ok(gutter);
        const initialWidth = Number(await separator.getAttribute("aria-valuenow"));
        assert.ok(initialWidth >= 240);
        await page.mouse.move(gutter.x + gutter.width / 2, gutter.y + gutter.height / 2);
        await page.mouse.down();
        await page.mouse.move(
          gutter.x + gutter.width / 2 + 410 - initialWidth,
          gutter.y + gutter.height / 2,
        );
        await page.mouse.up();
        await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
        await expect.poll(async () => (await savedLayout())?.sidebarWidth).toBe(410);
        await expect.poll(async () => (await savedLayout())?.sidebarCollapsed).toBe(true);
        await expect.poll(storedSpaces).toBe(3);
        assert.ok(!JSON.stringify(await savedLayout()).includes("launch_"));
        await page.reload();
        await expect(page.locator(".tile-startup")).toHaveCount(0);
        await expect(page.locator(".terminal-tile")).toHaveCount(3);
        await expect(page.locator('.terminal-tile[data-empty="true"]')).toHaveCount(3);
        await expect(
          page.getByRole("button", { name: "Expand sidebar", exact: true }),
        ).toBeVisible();
        assert.equal((await savedLayout()).sidebarWidth, 410);
      } finally {
        await rm(launchGate, { force: true });
      }
      return;
    }
    if (scenario === "failed-save") {
      await writeFile(offline, "offline");
      await rm(launchGate, { force: true });
      await expect(page.locator('.tile-startup[data-failed="true"]')).toHaveCount(1);
      for (const mode of ["light", "dark"]) {
        await evaluateSettings(
          page,
          (mode) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${mode}` }),
          mode,
        );
        await expect(page.locator("html")).toHaveCSS("color-scheme", mode);
        await page
          .locator('.tile-startup[data-failed="true"]')
          .locator("..")
          .screenshot({
            path: evidencePath(`1044/failure-${mode}.png`),
            animations: "disabled",
          });
      }
      const savedLayout = () =>
        page.evaluate(() => localStorage.getItem(`foom.tiles.v1.${window.desktop.windows.id}`));
      const saved = await savedLayout();
      const count = await page.locator(".terminal-tile").count();
      await page.locator('.terminal-tile[data-empty="true"]').first().click({ button: "right" });
      await page.getByRole("menuitem", { name: "Split horizontal", exact: true }).click();
      await expect(page.locator(".terminal-tile")).toHaveCount(count + 1);
      await expect.poll(savedLayout).not.toBe(saved);
      assert.ok(!(await savedLayout()).includes("launch_"));
      await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
      await expect.poll(async () => JSON.parse(await savedLayout()).sidebarCollapsed).toBe(true);
      await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
      await page.getByRole("button", { name: "Actions for localhost", exact: true }).click();
      await page.getByRole("menuitem", { name: "New shell", exact: true }).click();
      await expect(page.locator('.tile-startup:not([data-failed="true"])')).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(async () => (await window.desktop.workspace()).terminals.length))
        .toBe(1);
      const realId = await page.evaluate(
        async () => (await window.desktop.workspace()).terminals[0].id,
      );
      await expect.poll(savedLayout).toContain(realId);
      assert.ok(!(await savedLayout()).includes("launch_"));
      await page.reload();
      await expect(page.getByRole("navigation", { name: "Terminal sidebar" })).toBeVisible();
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      await expect(page.locator(".terminal-tile")).toHaveCount(2);
      await expect(page.locator('.terminal-tile[data-empty="true"]')).toHaveCount(1);
      await expect(page.locator('.terminal-tile[data-empty="false"] .xterm')).toBeVisible();
      return;
    }
    if (scenario === "reload") {
      try {
        await page.reload();
        await expect(page.getByRole("navigation", { name: "Terminal sidebar" })).toBeVisible();
        await expect(page.locator(".tile-startup")).toHaveCount(0);
        await expect(page.locator('.terminal-tile[data-empty="true"]')).toHaveCount(
          beforeLaunchTiles,
        );
      } finally {
        await rm(launchGate, { force: true });
      }
      return;
    }
    await launch();
    await expect(startup).toHaveCount(1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(startup.locator(".tile-startup-orbit")).toHaveCSS("animation-name", "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await rm(launchGate);
    await expect(tile.locator(".xterm")).toContainText("FIXTURE_shell /remote/home");
    await expect(startup).toHaveCount(0);
    assert.equal(await tile.getAttribute("data-tile"), tileId);
    const opened = () =>
      readFile(calls, "utf8").then((text) =>
        text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter(({ message }) => message.type === "open"),
      );
    assert.equal((await opened()).length, 1);

    const lines = async (file) => {
      try {
        return (await readFile(file, "utf8")).trim().split("\n");
      } catch {
        return [];
      }
    };
    const previousBlocked = new Set(await lines(blockedSsh));
    await writeFile(launchGate, "hold");
    await launch();
    await expect(startup).toBeVisible();
    await expect
      .poll(async () => (await lines(blockedSsh)).filter((pid) => !previousBlocked.has(pid)).length)
      .toBeGreaterThan(0);
    const cancelled = startup.locator("..");
    await cancelled.getByRole("button", { name: "Close", exact: true }).click();
    await expect(startup).toHaveCount(0);
    await expect
      .poll(async () => {
        const exited = new Set(await lines(exitedSsh));
        return (await lines(blockedSsh)).some(
          (pid) => !previousBlocked.has(pid) && exited.has(pid),
        );
      })
      .toBe(true);
    await rm(launchGate);
    assert.equal(
      (await opened()).length,
      1,
      "Cancellation must not send a session-open after the blocked SSH stage",
    );

    // Invalidate discovery explicitly while retaining the already-rendered launcher.
    await page.evaluate(() => window.desktop.scanAgents(false));
    await writeFile(discoveryGate, "hold");
    await page.evaluate(() => {
      window.startupFixtureScan = window.desktop.scanAgents(true);
    });
    await expect
      .poll(async () => {
        try {
          return await readFile(discoveryEntered, "utf8");
        } catch {
          return "";
        }
      })
      .toBe("blocked");
    await page.getByRole("button", { name: "Actions for Main checkout", exact: true }).click();
    await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
    const localStartup = page.locator('.tile-startup[data-remote="false"]');
    await expect(localStartup).toBeVisible();
    await expect(page.locator(".sidebar-panel")).toHaveCount(0);
    await rm(discoveryGate);
    await expect(
      page.locator(".terminal-tile .xterm").filter({ hasText: "LOCAL_STARTUP_READY" }),
    ).toBeVisible();
    await expect(localStartup).toHaveCount(0);
    if (scenario === "shared-clone") {
      const agentCount = () =>
        page.evaluate(
          async () =>
            (await window.desktop.workspace()).terminals.filter(
              (row) =>
                row.agent === "claude" &&
                row.placement?.host === "fixture-cloud" &&
                row.branch === "Main checkout",
            ).length,
        );
      // A short window makes late facts compete with the viewport's bottom edge.
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://bundle/index.html")
          .setContentSize(900, 640);
      });
      await page.waitForFunction(() => innerWidth === 900 && innerHeight === 640);
      // Hold the real opening animation at its first frame. A pointer near the
      // command's upper edge must keep the same submenu as that animation ends.
      const animationStyle = await page.addStyleTag({
        content: ".sidebar-panel { animation-play-state: paused !important; }",
      });
      const launchAgent = async (name) => {
        await app.evaluate(({ app }) => {
          const load = process
            .getBuiltinModule("node:module")
            .createRequire(app.getAppPath() + "/package.json");
          const { WorkspaceContext } = load("./build/main/workspace/workspace-context.js");
          const original = WorkspaceContext.prototype.panelFacts;
          const gate = new Promise((resolve) => {
            globalThis.sharingFactsRelease = resolve;
          });
          globalThis.sharingFactsReady = false;
          WorkspaceContext.prototype.panelFacts = async function (...args) {
            const facts = await original.apply(this, args);
            globalThis.sharingFactsReady = true;
            await gate;
            return facts;
          };
          globalThis.sharingFactsRestore = () => {
            globalThis.sharingFactsRelease();
            WorkspaceContext.prototype.panelFacts = original;
          };
        });
        await page.evaluate(() => {
          const events = [];
          const describe = (target) => {
            if (!(target instanceof Element)) return null;
            const item = target.closest('[role="menuitem"]');
            const menu = target.closest(".row-menu");
            return menu
              ? {
                  menu: menu.getAttribute("aria-label"),
                  item: item?.textContent,
                  bounds: menu.getBoundingClientRect().toJSON(),
                }
              : null;
          };
          const record = (event) => {
            const target = describe(event.target);
            if (target) {
              events.push({
                time: performance.now(),
                type: event.type,
                target,
                related: describe(event.relatedTarget),
              });
              if (events.length > 80) events.shift();
            }
          };
          const types = ["pointerover", "pointerout", "animationstart", "animationend"];
          for (const type of types) document.addEventListener(type, record, true);
          window.sharingMenuTrace = {
            events,
            stop: () => {
              for (const type of types) document.removeEventListener(type, record, true);
            },
          };
        });
        try {
          const opener = page.getByRole("button", { name: `Actions for ${name}`, exact: true });
          // Tree scrolling dismisses panels. Drain the opener's scroll before pinning it.
          await opener.scrollIntoViewIfNeeded();
          await opener.evaluate(async () => {
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          await opener.click();
          const panel = page.locator(".sidebar-panel");
          await panel.evaluate((element) => {
            const animation = element.getAnimations()[0];
            if (animation) animation.currentTime = 0;
          });
          const newAgent = page.getByRole("menuitem", { name: "New agent", exact: true });
          await newAgent.hover({ position: { x: 30, y: 1 } });
          await expect(page.getByRole("menu", { name: "New agent", exact: true })).toBeVisible();
          await panel.evaluate(async (element) => {
            for (const animation of element.getAnimations()) animation.finish();
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          await expect(newAgent).toHaveAttribute("aria-expanded", "true");
          const beforeFacts = await panel.boundingBox();
          await expect.poll(() => app.evaluate(() => globalThis.sharingFactsReady)).toBe(true);
          await app.evaluate(() => globalThis.sharingFactsRelease());
          await expect(panel.locator(".panel-facts")).toContainText(origin);
          await panel.evaluate(async () => {
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          await expect(newAgent).toHaveAttribute("aria-expanded", "true");
          assert.equal(
            (await panel.boundingBox()).y,
            beforeFacts.y,
            "Late facts must not move the command under the pointer",
          );
          await expect(panel).toBeInViewport({ ratio: 1 });
          await expect(page.getByRole("menu", { name: "New agent", exact: true })).toBeVisible();
          await page.getByRole("menuitem", { name: "Builder", exact: true }).hover();
          const agentMenu = page.getByRole("menu", { name: "Builder", exact: true });
          await expect(agentMenu).toBeVisible();
          const body = panel.locator(".panel-body");
          const scrollTop = await body.evaluate((element) => element.scrollTop);
          const factsPoint = await body.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            return { x: bounds.right - 24, y: bounds.top + Math.min(80, bounds.height / 2) };
          });
          // Move beyond both submenu portals so the native wheel reaches facts.
          await page.mouse.move(factsPoint.x, factsPoint.y);
          await expect(agentMenu).toBeVisible();
          await page.mouse.wheel(0, 60);
          await expect
            .poll(() => body.evaluate((element) => element.scrollTop))
            .toBeGreaterThan(scrollTop);
          await expect(panel).toBeVisible();
          await expect(page.locator(".row-submenu")).toHaveCount(0);
          await expect(newAgent).toHaveAttribute("aria-expanded", "false");
          await page.mouse.wheel(0, -60);
          await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBe(scrollTop);
          await body.evaluate(async () => {
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          await newAgent.hover();
          await page.getByRole("menuitem", { name: "Builder", exact: true }).hover();
          await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
        } catch (error) {
          const trace = await page.evaluate(() => window.sharingMenuTrace.events);
          context.diagnostic(`Sharing menu ordering: ${JSON.stringify(trace)}`);
          await writeFile(
            evidencePath(`1150/${name}-menu-ordering.json`),
            JSON.stringify(trace, null, 2),
          );
          throw error;
        } finally {
          await app.evaluate(() => globalThis.sharingFactsRestore());
          await page.evaluate(() => window.sharingMenuTrace.stop());
        }
      };
      await launchAgent("shell-fixture");
      await expect.poll(agentCount).toBe(1);
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      const clone = path.join(root, "clone-b");
      await mkdir(clone);
      gitSync(["init", "-q", "-b", "main"], { cwd: clone });
      gitSync(["remote", "add", "origin", origin], { cwd: clone });
      await app.evaluate(({ dialog }, clone) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [clone] });
      }, clone);
      await page.getByRole("button", { name: "Add repository", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Actions for clone-b", exact: true }),
      ).toBeVisible();
      await launchAgent("clone-b");
      await animationStyle.evaluate((element) => element.remove());
      const armed = page.getByRole("menuitem", {
        name: "Click again for multiple agents here",
        exact: true,
      });
      await expect(armed).toBeVisible();
      assert.equal(await agentCount(), 1);
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      await page.waitForTimeout(310); // Main's click-again minimum is the behavior under test.
      await armed.click();
      await expect.poll(agentCount).toBe(2);
      await expect(page.locator(".sidebar-panel")).toHaveCount(0);
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      return;
    }
    if (scenario === "first-remote") {
      // No remote session exists when this repository's first remote agent is requested.
      await page.evaluate(async () => {
        for (const row of (await window.desktop.workspace()).terminals)
          if (row.placement?.kind === "remote") await window.desktop.kill(row.id);
      });
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              (await window.desktop.workspace()).terminals.filter(
                (row) => row.placement?.kind === "remote",
              ).length,
          ),
        )
        .toBe(0);
      await page.getByRole("button", { name: "Actions for shell-fixture", exact: true }).click();
      await page.getByRole("menuitem", { name: "New agent", exact: true }).hover();
      await page.getByRole("menuitem", { name: "Builder", exact: true }).hover();
      await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
      await expect(page.locator(".sidebar-panel")).toHaveCount(0);
      await expect(
        page.getByRole("menuitem", { name: "Click again for multiple agents here", exact: true }),
      ).toHaveCount(0);
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              (await window.desktop.workspace()).terminals.filter(
                (row) =>
                  row.agent === "claude" &&
                  row.branch === "Main checkout" &&
                  row.placement?.host === "fixture-cloud",
              ).length,
          ),
        )
        .toBe(1);
      await expect(page.locator('.tile-startup[data-failed="true"]')).toHaveCount(0);
      return;
    }
    const requestShared = async () => {
      const actions = page.getByRole("button", { name: "Actions for Main checkout", exact: true });
      await actions.press("Escape");
      await actions.click();
      await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
      const armed = page.getByRole("menuitem", {
        name: "Click again for multiple agents here",
        exact: true,
      });
      await expect(armed).toBeVisible();
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      return armed;
    };
    const spacesBeforeWarning = await page.locator(".terminal-tile").count();
    for (const abandon of ["pointer", "blur", "expiry"]) {
      const warning = await requestShared();
      if (abandon === "pointer") await page.mouse.move(0, 0);
      else if (abandon === "blur")
        await page.getByRole("button", { name: "Actions for Main checkout", exact: true }).focus();
      // Main's existing three-second expiry is the behavior under test.
      await expect(warning).toHaveCount(0);
      await page.evaluate(async () => {
        await window.desktop.sidebarInventory();
        await window.desktop.workspace();
      });
      await expect(page.locator(".tile-startup")).toHaveCount(0);
      await expect(page.locator(".terminal-tile")).toHaveCount(spacesBeforeWarning);
      await expect(page.getByRole("dialog", { name: "Action failed", exact: true })).toHaveCount(0);
    }
    const armed = await requestShared();
    await expect(page.locator(".sidebar-panel")).toHaveCount(1);
    // The sharing capability deliberately rejects a second click before 300 ms.
    await page.waitForTimeout(310);
    await armed.click();
    await expect(page.locator(".sidebar-panel")).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await window.desktop.workspace()).terminals.filter(
              (row) => row.agent === "claude" && row.placement?.kind !== "remote",
            ).length,
        ),
      )
      .toBe(2);
    return;
  }
  await page.getByRole("button", { name: "Actions for Builder", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "New Claude Code", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "New Codex", exact: true })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "New shell", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.desktop.workspace()).terminals.filter(
            (row) => row.machine && row.agent === "shell",
          ).length,
      ),
    )
    .toBe(1);
  await expect(page.getByRole("menu", { name: "Actions for Builder", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Actions for Builder", exact: true }).click();
  await page.getByRole("menuitem", { name: "New Claude Code", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.desktop.workspace()).terminals.filter(
            (row) => row.machine && row.agent === "claude",
          ).length,
      ),
    )
    .toBe(1);
  const loose = await page.evaluate(async () =>
    (await window.desktop.workspace()).terminals.filter((row) => row.machine),
  );
  assert.ok(
    loose.every(
      (row) =>
        row.placement.kind === "remote" &&
        row.placement.host === "fixture-cloud" &&
        row.repository === "/remote/home" &&
        row.worktree === "/remote/home" &&
        !row.orchestration,
    ),
  );
  await expect(
    page
      .locator(".machine-section")
      .filter({ has: page.getByRole("button", { name: "Actions for Builder", exact: true }) })
      .locator(".board-row"),
  ).toHaveCount(2);
  await capture("loose-sessions");
  await page.getByRole("button", { name: "Actions for shell-fixture", exact: true }).click();
  await hoverRepositoryCommand(page, "New worktree");
  await expect(page.getByRole("menuitem", { name: "localhost", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Builder", exact: true })).toBeVisible();
  await capture("machine-choice");
  await page.getByRole("menuitem", { name: "Builder", exact: true }).click();
  const branch = page.getByLabel("Branch for the new worktree");
  await expect(branch).toBeFocused();
  await branch.fill("prepare-host");
  await capture("remote-worktree-field");
  await branch.press("Escape");
  // Switch vertically first. Moving into Builder must reach the agent list.
  await page.getByRole("menuitem", { name: "New worktree", exact: true }).hover();
  await expect(page.getByRole("menu", { name: "New worktree", exact: true })).toBeVisible();
  await hoverRepositoryCommand(page, "New agent");
  await capture("agent-machine-choice");
  await page.getByRole("menuitem", { name: "Builder", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: "Claude Code", exact: true })).toBeVisible();
  await capture("agent-choice");
  await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.desktop.workspace()).terminals.filter(
            (row) => row.branch === "Main checkout" && row.placement?.kind === "remote",
          ).length,
      ),
    )
    .toBe(1);
  await capture("repository-agent");
  const remoteWorktree = page.locator(".worktree-row").filter({ hasText: "remote-work" });
  await expect(remoteWorktree.getByLabel("Host: Builder")).toBeVisible();
  await capture("worktree-chip");
  // Leave room for two occupied tiles so focus can move off the chip's tile.
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setContentSize(1800, 900),
  );
  await remoteWorktree.locator(".row-actions").click();
  await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
  await expect(
    page
      .locator(".terminal-tile")
      .filter({ has: page.locator(".tile-location").filter({ hasText: "remote-work" }) })
      .getByLabel("Host: Builder"),
  ).toBeVisible();
  await capture("worktree-tile-chip");
  const remoteTile = page.locator(".terminal-tile").filter({
    has: page.locator(".tile-location").filter({ hasText: "remote-work" }),
  });
  const chipStates = async (availability, captureName) => {
    await expect(remoteTile.locator(".host-chip svg")).toHaveCount(1);
    await expect(remoteWorktree.locator(".host-chip svg")).toHaveCount(0);
    await checkThemes(async (mode) => {
      if (captureName && process.env.FOOM_POLISH_SCREENSHOTS === "1")
        await captureTheme(captureName, mode);
      await expect(page.locator("html")).toHaveCSS("color-scheme", mode);
      for (const focused of [true, false]) {
        const target = focused
          ? remoteTile
          : page
              .locator('.terminal-tile[data-empty="false"]')
              .filter({ hasNot: page.locator(".tile-location").filter({ hasText: "remote-work" }) })
              .first();
        await target.locator(".tile-number").focus();
        await expect(remoteTile).toHaveAttribute("data-focused", String(focused));
        const chip = remoteTile.locator(".host-chip");
        assert.notEqual(
          await chip.evaluate((node) => getComputedStyle(node).backgroundColor),
          "rgba(0, 0, 0, 0)",
        );
        if (process.env.FOOM_POLISH_SCREENSHOTS === "1") {
          await remoteTile.locator(".tile-title").screenshot({
            path: evidencePath(
              `1045/tile-${availability}-${focused ? "focused" : "unfocused"}-${mode}.png`,
            ),
            animations: "disabled",
          });
        }
      }
      const width = page.getByRole("separator", { name: "Sidebar width", exact: true });
      const minimumWidth = await width.getAttribute("aria-valuemin");
      assert.ok(minimumWidth);
      await width.press("Home");
      await expect(width).toHaveAttribute("aria-valuenow", minimumWidth);
      // Width metadata commits before the sidebar's resize transition settles.
      await expect
        .poll(async () => {
          const chipBox = await remoteWorktree.locator(".host-chip").boundingBox();
          const rowBox = await remoteWorktree.boundingBox();
          if (!chipBox || !rowBox) return Infinity;
          return Math.max(
            rowBox.x - chipBox.x,
            chipBox.x + chipBox.width - rowBox.x - rowBox.width,
          );
        })
        .toBeLessThanOrEqual(1);
      if (process.env.FOOM_POLISH_SCREENSHOTS === "1") {
        await remoteWorktree.screenshot({
          path: evidencePath(`1045/sidebar-narrow-${availability}-${mode}.png`),
          animations: "disabled",
        });
      }
      await width.dblclick();
      await expect(width).toHaveAttribute("aria-valuenow", "300");
    });
  };
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const themeFolder = path.join(
    await app.evaluate(({ app }) => app.getPath("home")),
    ".foom/config/themes",
    "badge-header",
  );
  await mkdir(themeFolder, { recursive: true });
  await require("sharp")({ create: { width: 8, height: 8, channels: 3, background: "#999999" } })
    .png()
    .toFile(path.join(themeFolder, "badge-header.png"));
  await writeFile(
    path.join(themeFolder, "theme.json"),
    JSON.stringify({
      ...interfaceThemes["eclipse-dark"],
      version: 2,
      name: "Header badge contrast",
      colors: {
        ...interfaceThemes["eclipse-dark"].colors,
        "badge-ink": "#0d0a17",
        "badge-fill": "#ffffff",
      },
      images: { "tile-header": { file: "badge-header.png" } },
    }),
  );
  const badgeTheme = "user:badge-header";
  const offeredDigest = () =>
    page.evaluate(
      async (id) =>
        (await window.desktop.setupState()).themes.interface.find((theme) => theme.id === id)
          ?.digest,
      badgeTheme,
    );
  await expect.poll(offeredDigest).toBeDefined();
  await evaluateSettings(
    page,
    ([interfaceTheme, digest]) => window.desktop.saveSetup({ interfaceTheme }, digest),
    [badgeTheme, await offeredDigest()],
  );
  await expect(remoteTile.locator('[data-theme-art="tile-header"]')).toHaveCount(1);
  const remoteBadges = remoteTile.locator(".tile-identity :is(.board-agent, .host-chip)");
  const badgeColors = { color: "rgb(13, 10, 23)", backgroundColor: "rgb(255, 255, 255)" };
  await expect
    .poll(() =>
      remoteBadges.evaluateAll((badges) =>
        badges.map((badge) => {
          const { color, backgroundColor } = getComputedStyle(badge);
          return { color, backgroundColor };
        }),
      ),
    )
    .toEqual([badgeColors, badgeColors]);
  await chipStates("available");
  const hostMenu = page.getByRole("button", { name: "Actions for Builder", exact: true });
  const refreshAgents = async (choice) => {
    // Await the preceding launch command's renderer refresh before changing host facts.
    await expect(page.locator(".sidebar-panel")).toHaveCount(0);
    const menu = page.getByRole("menu", { name: "Actions for Builder", exact: true });
    await expect(menu).toHaveCount(0);
    await expect(hostMenu).toHaveAttribute("aria-expanded", "false");
    await writeFile(`${agentChoice}.next`, choice);
    await rename(`${agentChoice}.next`, agentChoice);
    const checked = await evaluateSettings(page, () =>
      window.desktop.hosts({
        action: "preflight",
        host: "fixture-cloud",
        codeFolder: "/remote/code",
      }),
    );
    // The bridge and the rendered menu settle independently.
    await expect
      .poll(() =>
        page.evaluate(async () =>
          (await window.desktop.sidebarInventory()).machines
            .find((entry) => entry.host === "fixture-cloud")
            ?.agents.map((agent) => agent.id),
        ),
      )
      .toEqual(choice === "multiple" ? ["claude", "codex"] : []);
    const inventory = await page.evaluate(() => window.desktop.sidebarInventory());
    const machine = inventory.machines.find((entry) => entry.host === "fixture-cloud");
    const cached = await evaluateSettings(page, () => window.desktop.hosts({ action: "progress" }));
    const observations = (result) =>
      result?.ok ? result.facts.agents.map(({ id, state }) => ({ id, state })) : result;
    context.diagnostic(
      JSON.stringify({
        choice,
        checked: observations(checked.preflight?.result),
        cached: observations(cached.hosts.find((entry) => entry.host === "fixture-cloud")?.result),
        sidebarAgents: machine?.agents.map((agent) => agent.id),
      }),
    );
    assert.ok(machine?.available);
    assert.deepEqual(
      machine.agents.map((agent) => agent.id),
      choice === "multiple" ? ["claude", "codex"] : [],
    );
    if (choice === "none")
      assert.ok(checked.preflight.result.facts.agents.every((agent) => agent.state !== "ready"));
    await hostMenu.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem")).toHaveText(
      choice === "multiple" ? ["New shell", "New Claude Code", "New Codex"] : ["New shell"],
    );
  };
  await refreshAgents("multiple");
  await expect(page.getByRole("menuitem", { name: "New Codex", exact: true })).toBeVisible();
  await capture("machine-menu");
  await hostMenu.click();
  await refreshAgents("none");
  await hostMenu.click();
  await writeFile(offline, "offline");
  await evaluateSettings(page, () =>
    window.desktop.hosts({
      action: "preflight",
      host: "fixture-cloud",
      codeFolder: "/remote/code",
    }),
  );
  await expect(remoteWorktree.getByLabel("Builder · Unavailable")).toBeVisible();
  await chipStates("unavailable", "unavailable-chip");
  await assertAccessible(page);
  await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expect(page.getByRole("button", { name: "Expand sidebar", exact: true })).toBeVisible();
  await capture("compact-unavailable");
  const observed = (await readFile(calls, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    observed.some(
      (call) => call.message.type === "open" && call.message.machine.agent === "claude",
    ),
  );
}

test(
  "sidebar machines launch human shells and agents and keep remote worktrees under repositories",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => sidebarMachines(context),
);

test(
  "launch startup dismisses menus and reserves tiles during slow SSH and agent discovery",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => sidebarMachines(context, true),
);

test("first remote repository launch ignores a local main-checkout agent in the real menu", {
  skip: process.platform === "win32",
  timeout: deadline(60000),
}, async (context) => {
  await sidebarMachines(context, true, "first-remote");
});

test(
  "remote clones of one origin keep main's sharing warning answerable in the real menu",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => sidebarMachines(context, true, "shared-clone"),
);

test(
  "reload during a blocked launch restores the original space without an extra empty tile",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => sidebarMachines(context, true, "reload"),
);

test(
  "a failed launch resumes layout saves and reload keeps later splits and terminals",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => sidebarMachines(context, true, "failed-save"),
);

for (const phase of ["pending", "failed"])
  test(
    `closing a ${phase} startup removes its temporary column from later saves`,
    { skip: process.platform === "win32", timeout: deadline(60000) },
    (context) => sidebarMachines(context, true, `close-${phase}`),
  );

test(
  "pending startup saves an explicit split and sidebar changes across reload",
  { skip: process.platform === "win32", timeout: deadline(60000) },
  (context) => sidebarMachines(context, true, "pending-edits"),
);

test("an idle repository added in Settings appears in existing and new sidebars", async (context) => {
  const code = await mkdtemp(path.join(tmpdir(), "foom-idle-repository-"));
  removeAfterApps(context, code);
  const repo = path.join(code, "idle-repo");
  await mkdir(repo);
  gitSync(["init", "-q", "-b", "main"], { cwd: repo });
  const app = await launchApp(context, { fixture: "empty-board" });
  const board = await boardPage(app);
  const settings = await openSettingsScreen(board, "repositories");
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, code);
  await settings.getByRole("button", { name: "Choose folder…" }).click();
  const release = await holdSidebarInventory(app);
  try {
    await settings.getByRole("checkbox", { name: "idle-repo" }).click();
    await expect
      .poll(() =>
        board.evaluate(async () =>
          (await window.desktop.workspace()).repositories.map((repo) => repo.name),
        ),
      )
      .toEqual(["idle-repo"]);
    const row = (page) => page.getByRole("button", { name: "Actions for idle-repo", exact: true });
    await expect(row(board)).toBeVisible();
    await board.evaluate(() => window.desktop.appMenu.execute("new-window"));
    await expect
      .poll(() => app.windows().filter((page) => page.url() === "app://bundle/index.html").length)
      .toBe(2);
    const other = app
      .windows()
      .find((page) => page !== board && page.url() === "app://bundle/index.html");
    assert.ok(other);
    await expect(row(other)).toBeVisible();
  } finally {
    await release();
  }
  await expect(board.getByRole("button", { name: "Main checkout", exact: true })).toBeVisible();
});

test(
  "localhost Shell and Codex attach in Home while sidebar inventory is pending",
  {
    skip: process.platform === "win32",
    timeout: deadline(60000),
  },
  (context) => sidebarMachines(context, true, "pending-inventory"),
);

test("Home restart names and opens its own shell during a concurrent launch with held inventory", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await page.getByRole("button", { name: "Actions for Home shell", exact: true }).click();
  await page.getByRole("menuitem", { name: "New shell", exact: true }).click();
  const row = page.locator(".board-row");
  await expect(row).toHaveCount(1);
  // The row can publish before attachment focuses the new shell. Let that
  // focus transfer finish before F2 opens the editor, which commits on blur.
  const input = page.locator(".terminal-tile .xterm-helper-textarea");
  await expect(input).toBeFocused();
  await expect(input).toBeEditable();
  await row.press("F2");
  const name = page.getByRole("textbox", { name: "Session name" });
  await name.fill("Home helper");
  await name.press("Enter");
  await expect(row).toContainText("Home helper");
  await page.evaluate(async () => {
    const [shell] = (await window.desktop.workspace()).terminals;
    window.desktop.input(shell.id, "exit\r");
  });
  const release = await holdSidebarInventory(app);
  try {
    await app.evaluate(({ ipcMain }) => {
      const channel = "workspace:sidebar-command";
      const invoke = ipcMain._invokeHandlers.get(channel);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (event, command, ...args) => {
        if (command.kind === "restart") {
          await invoke(event, { kind: "home-shell" });
          const result = await invoke(event, command);
          global.restartedShell = result.terminalId;
          return result;
        }
        return invoke(event, command, ...args);
      });
    });
    await restartShellFromSidebar(page);
    await expect(row).toHaveCount(2);
    await expect(page.locator(".terminal-tile")).toContainText("Home helper");
    const id = await app.evaluate(() => global.restartedShell);
    assert.ok(id);
    await page.evaluate((id) => window.desktop.input(id, "echo RESTART_TARGET\r"), id);
    await expect(page.locator(".terminal-tile .xterm")).toContainText("RESTART_TARGET");
  } finally {
    await release();
  }
});
