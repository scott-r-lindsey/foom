const { fixtureEnvironment } = require("../helpers/environment.js");
const { gitSync } = require("../helpers/git.js");
const { assertBundledTerminalFonts } = require("./font-checks.js");
const { installManualAgent, assertManualAgent } = require("./manual-agent.js");
const { buildArchiveEntry } = require("./packaged-paths.js");
const { extractFile, listPackage, statFile } = require("@electron/asar");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  readFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { spawn, execFile, execFileSync } = require("node:child_process");
const { chromium } = require("@playwright/test");
const { electronLaunch } = require("./display-isolation.js");
const { deadline, expect } = require("./test-policy.js");
const { auditProcesses } = require("./process-audit.js");
const { smokeDiagnostics } = require("./smoke-diagnostics.js");
const checkpoint = smokeDiagnostics("test-results/packaged-worker.jsonl");
const {
  fixturePrompt,
  isolatedEnvironment,
  isolatedLoginProfiles,
} = require("./agent-isolation.js");
const { getCurrentFuseWire, FuseV1Options } = require("@electron/fuses");

test("packaged utility host runs native PTYs with RunAsNode disabled", {
  timeout: deadline(45000),
}, async (context) => {
  const display = electronLaunch({ env: fixtureEnvironment(), args: [] });
  checkpoint("test started", { test: context.name });
  context.after(() => checkpoint("test hooks reached", { test: context.name }));
  const root =
    process.env.FOOM_PACKAGED_ROOT ??
    path.join(__dirname, "../..", "out", `Foom-${process.platform}-${process.arch}`);
  const executable =
    process.platform === "darwin"
      ? path.join(root, "Foom.app", "Contents", "MacOS", "Foom")
      : path.join(root, process.platform === "win32" ? "Foom.exe" : "Foom");
  if (process.platform === "win32") {
    const pty = path.join(root, "resources", "app.asar.unpacked", "node_modules", "node-pty");
    const directory = ["build/Release", "build/Debug", `prebuilds/win32-${process.arch}`]
      .map((directory) => path.join(pty, directory))
      .find((directory) => existsSync(path.join(directory, "conpty.node")));
    assert.ok(directory, "packaged ConPTY native addon is present outside ASAR");
    for (const file of ["conpty.dll", "OpenConsole.exe"]) {
      assert.ok(
        existsSync(path.join(directory, "conpty", file)),
        `missing ${file} beside ${directory}`,
      );
    }
  }
  if (process.platform === "darwin") {
    assert.equal(
      execFileSync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleIdentifier", path.join(root, "Foom.app/Contents/Info.plist")],
        { encoding: "utf8" },
      ).trim(),
      "com.foom-term.foom",
    );
  }
  const resources =
    process.platform === "darwin"
      ? path.join(root, "Foom.app", "Contents", "Resources")
      : path.join(root, "resources");
  const archive = path.join(resources, "app.asar");
  assert.equal(
    listPackage(archive).some((file) => path.basename(file) === "main-timer-fixture.js"),
    false,
    "The unread reminder clock fixture is excluded from the packaged app",
  );
  for (const file of [
    "machinist/empty.png",
    "machinist/sidebar.png",
    "machinist/tile-header-1.png",
    "risograph/empty-1.png",
    "risograph/sidebar.png",
    "risograph/tile-header.png",
    "sumi/empty-4.png",
    "sumi/sidebar.png",
    "sumi/tile-header.png",
    "greenbar/empty.png",
    "greenbar/sidebar.png",
    "greenbar/tile-header.png",
    "contour/empty-6.png",
    "contour/sidebar.png",
    "contour/tile-header.png",
    "vectorscope/empty-6.png",
    "vectorscope/sidebar.png",
    "vectorscope/tile-header.png",
    "bathysphere/empty-4.png",
    "bathysphere/sidebar.png",
    "bathysphere/tile-header.png",
    "night-market/empty-5.png",
    "night-market/sidebar.png",
    "night-market/tile-header.png",
    "clear-margin/empty-2.png",
    "overture/empty-3.png",
    "overture/sidebar.png",
    "overture/tile-header.png",
    "herbarium/empty-3.png",
    "herbarium/sidebar.png",
    "herbarium/tile-header.png",
    "twill/empty-2.png",
    "twill/sidebar.png",
    "twill/tile-header.png",
    "lido/empty-3.png",
    "lido/sidebar.png",
    "lido/tile-header.png",
    "plinth/empty-3.png",
    "plinth/sidebar.png",
    "plinth/tile-header.png",
    "counterpoise/empty-3.png",
    "counterpoise/sidebar.png",
    "counterpoise/tile-header.png",
    "nightjar/empty-3.png",
    "nightjar/sidebar.png",
    "nightjar/tile-header.png",
  ]) {
    const asset = buildArchiveEntry(`theme-art/${file}`);
    assert.equal(statFile(archive, asset).unpacked, true);
    assert.ok(existsSync(path.join(resources, "app.asar.unpacked", asset)));
  }
  const metadataPath = buildArchiveEntry("build-metadata.json");
  assert.equal(statFile(archive, metadataPath).unpacked, undefined);
  const metadata = JSON.parse(extractFile(archive, metadataPath).toString("utf8"));
  assert.equal(metadata.source, gitSync(["rev-parse", "HEAD"]).toString().trim());
  const { gunzipSync } = require("node:zlib");
  const { createHash } = require("node:crypto");
  const strictHosts = Boolean(
    process.env.CI || process.env.GITHUB_ACTIONS || process.env.FOOM_REQUIRE_REMOTE_HOSTS === "1",
  );
  if (strictHosts)
    assert.notEqual(metadata.remoteHostsAvailable, false, "CI packages require remote hosts");
  if (metadata.remoteHostsAvailable === false) {
    assert.equal(existsSync(path.join(resources, "app.asar.unpacked/build/remote-hosts")), false);
  }
  for (const target of metadata.remoteHostsAvailable === false
    ? []
    : ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) {
    const directory = path.join(resources, "app.asar.unpacked/build/remote-hosts", target);
    const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
    const compressed = readFileSync(path.join(directory, "foom-host.gz"));
    assert.equal(manifest.version, require("../../package.json").version);
    assert.equal(`${manifest.platform}-${manifest.arch}`, target);
    assert.equal(manifest.protocol, 3);
    assert.equal(manifest.source, metadata.source);
    assert.equal(compressed.length, manifest.gzipSize);
    assert.equal(createHash("sha256").update(compressed).digest("hex"), manifest.gzipSha256);
    const bytes = gunzipSync(compressed, { maxOutputLength: manifest.size });
    assert.equal(bytes.length, manifest.size);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.sha256);
  }
  const packagedVersion = JSON.parse(extractFile(archive, "package.json").toString()).version;
  assert.equal(packagedVersion, require("../../package.json").version);
  if (process.platform === "darwin") {
    const { macBundleVersion } = await import("../../scripts/nightly.mjs");
    for (const key of ["CFBundleShortVersionString", "CFBundleVersion"])
      assert.equal(
        execFileSync(
          "/usr/libexec/PlistBuddy",
          ["-c", `Print :${key}`, path.join(root, "Foom.app/Contents/Info.plist")],
          { encoding: "utf8" },
        ).trim(),
        macBundleVersion(require("../../package.json")),
      );
  }
  // Packaging installs the generated app icon, not Electron's default.
  const icons = path.join(__dirname, "../../build/icons");
  if (process.platform === "darwin") {
    const iconFile = execFileSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIconFile", path.join(root, "Foom.app/Contents/Info.plist")],
      { encoding: "utf8" },
    ).trim();
    assert.deepEqual(
      readFileSync(path.join(resources, iconFile)),
      readFileSync(path.join(icons, "foom.icns")),
    );
  }
  if (process.platform === "win32") {
    assert.ok(
      readFileSync(executable).includes(readFileSync(path.join(icons, "foom-256.png"))),
      "Foom.exe embeds the generated icon",
    );
  }
  assert.deepEqual(
    extractFile(archive, path.join("build", "icons", "foom-512.png")),
    readFileSync(path.join(icons, "foom-512.png")),
    "Linux windows load the generated icon from the archive",
  );
  const consoleManifest = JSON.parse(
    readFileSync(
      path.join(resources, "app.asar.unpacked", "build", "console", "manifest.json"),
      "utf8",
    ),
  );
  assert.equal(consoleManifest.version, packagedVersion, "GUI and console share the build version");
  for (const name of ["codex-v1.sh", "codex-v2.ps1"]) {
    const observer = path.join(resources, "app.asar.unpacked", "build", "observers", name);
    assert.ok(
      existsSync(observer),
      `${name} must be readable by a native interpreter outside ASAR`,
    );
    assert.equal(
      readFileSync(observer, "utf8"),
      readFileSync(path.join(__dirname, "../../build/observers", name), "utf8"),
    );
  }

  const notices = extractFile(archive, path.join("build", "THIRD_PARTY_NOTICES.txt")).toString();
  for (const name of [
    "crimson-pro-OFL.txt",
    "oswald-OFL.txt",
    "chivo-mono-OFL.txt",
    "hack-LICENSE.txt",
    "nerd-fonts-LICENSE.txt",
    "nerd-fonts-glyphs-NOTICES.txt",
  ]) {
    const source = readFileSync(path.join(__dirname, "../../src/renderer/fonts", name), "utf8");
    assert.equal(
      extractFile(archive, path.join("build", "renderer", "fonts", name)).toString(),
      source,
    );
    assert.ok(notices.includes(source), `${name} is included in packaged third-party notices`);
  }
  for (const name of [
    "HackNerdFontMono-Regular.woff2",
    "HackNerdFontMono-Bold.woff2",
    "crimson-pro.woff2",
    "oswald.woff2",
    "chivo-mono.woff2",
  ]) {
    assert.deepEqual(
      extractFile(archive, path.join("build", "renderer", "fonts", name)),
      readFileSync(path.join(__dirname, "../../src/renderer/fonts", name)),
    );
  }
  const soundManifest = JSON.parse(
    readFileSync(path.join(__dirname, "../../src/sounds/manifest.json"), "utf8"),
  );
  for (const entry of soundManifest)
    assert.deepEqual(
      extractFile(archive, path.join("build/sounds", entry.file)),
      readFileSync(path.join(__dirname, "../../src/sounds", entry.file)),
    );
  assert.ok(
    notices.includes(readFileSync(path.join(__dirname, "../../src/sounds/NOTICES.txt"), "utf8")),
  );
  const wire = await getCurrentFuseWire(executable);
  assert.equal(wire[FuseV1Options.RunAsNode], 48, "RunAsNode fuse is disabled");
  checkpoint("package files and fuse verified");
  const env = display.env;
  delete env.ELECTRON_RUN_AS_NODE;
  // Main's inspector is disabled in the package. CDP reaches only the renderer;
  // the probe exercises the same restricted bridge as the shipped application.
  // A private profile with preflight already complete, so the package opens on the board.
  // Match fs.promises.realpath in the registry: resolve macOS symlinks and Windows 8.3 names.
  const profile = realpathSync.native(mkdtempSync(path.join(tmpdir(), "foom-packaged-")));
  writeFileSync(
    path.join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        agents: { codex: true },
        setupComplete: true,
        checkForUpdates: false,
        agentHooks: { codex: false },
      },
    }),
  );
  const repository = path.join(profile, "repo");
  mkdirSync(repository);
  gitSync(["init", "-q", repository]);
  writeFileSync(
    path.join(profile, "worktrees.json"),
    JSON.stringify({ version: 1, repositories: [repository], managed: [] }),
  );
  Object.assign(env, await isolatedEnvironment(profile));
  await isolatedLoginProfiles(profile, env.PATH);
  env.ZDOTDIR = profile;
  env.HOME = profile;
  env.USERPROFILE = profile;
  const audit = await auditProcesses(context, checkpoint);
  audit.forbidAgentsOutside(new Set([profile]));
  context.after(async () => {
    checkpoint("process audit finishing");
    try {
      await audit.finish();
      checkpoint("process audit finished");
    } catch (error) {
      checkpoint("process audit failed", { error: String(error) });
      throw error;
    }
  });
  // Match Playwright's development launcher on macOS: this disposable smoke
  // profile stores no credentials and must not open an interactive Keychain dialog.
  // Packaging fuses, sandboxing and the shipped app configuration remain intact.
  const child = spawn(
    executable,
    [
      ...display.args,
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--mute-audio",
      // The smoke inspects DOM cells; dedicated Electron tests cover software WebGL.
      "--disable-gpu",
      "--disable-software-rasterizer",
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    ],
    {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  audit.add(child.pid);
  checkpoint("app spawned", { appPid: child.pid });
  child.once("exit", (code, signal) => checkpoint("app exit", { code, signal }));
  child.once("close", (code, signal) => checkpoint("app close", { code, signal }));
  let browser;
  let page;
  let standalone;
  let failure;
  const watchdog = setTimeout(() => {
    checkpoint("watchdog expired");
    console.error("Packaged probe exceeded its hard deadline");
    try {
      if (process.platform === "win32")
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          timeout: deadline(3000),
        });
    } finally {
      child.kill("SIGKILL");
      process.exit(1);
    }
  }, deadline(40000));
  let stderr = "";
  // Fixture SEA injection/signing can overlap startup and the checks that do not
  // use Codex. Join its result before scanning for the completed fake executable.
  checkpoint("manual agent fixture started");
  const stopFixture = new AbortController();
  const manualFixture = installManualAgent(
    profile,
    path.join(profile, "bin"),
    false,
    AbortSignal.any([context.signal, stopFixture.signal]),
  )
    .then((report) => {
      checkpoint("manual agent fixture ready");
      return { report };
    })
    .catch((error) => ({ error }));
  try {
    const endpoint = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Package exited (${code}): ${stderr}`)));
      child.stderr.on("data", (data) => {
        stderr = (stderr + data.toString()).slice(-16000);
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) resolve(match[1]);
      });
    });
    checkpoint("app CDP listening");
    browser = await chromium.connectOverCDP(endpoint, { timeout: deadline(10000) });
    await expect
      .poll(() => {
        page = browser
          .contexts()
          .flatMap((context) => context.pages())
          .find((candidate) => candidate.url() === "app://bundle/index.html");
        return Boolean(page);
      })
      .toBe(true);
    page.setDefaultTimeout(deadline(15000));
    // Bridge initialization is independent of the first native window paint.
    // Packaged macOS can withhold animation frames during CDP attachment.
    await page.waitForFunction(() => window.desktop, undefined, { polling: 100 });
    checkpoint("board bridge ready");
    assert.equal(await page.evaluate(() => window.desktop.isDevelopment), false);
    assert.equal(
      (await page.evaluate(() => window.desktop.appMenu.version())).app,
      packagedVersion,
      "Electron runtime and updater retain the full semver identity",
    );
    await expect(page.locator(".dev-profile")).toHaveCount(0);
    await expect
      .poll(async () =>
        (await page.evaluate(() => window.desktop.workspace())).repositories.map(
          (entry) => entry.path,
        ),
      )
      .toContain(repository);
    const { evaluateSettings } = require("./harness.js");
    const setTheme = (interfaceTheme) =>
      evaluateSettings(
        page,
        (theme) => window.desktop.saveSetup({ interfaceTheme: theme }),
        interfaceTheme,
      );
    await setTheme("machinist");
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme-bitmaps",
      "empty sidebar tile-header",
    );
    await setTheme("follow");
    await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "");
    const { assertCliPairing, assertConfigValidation } = require("./cli-checks.js");
    const cliExecutable = path.join(
      resources,
      "app.asar.unpacked/build/console",
      process.platform === "win32" ? "foom.exe" : "foom",
    );
    const configFiles = assertConfigValidation(cliExecutable, profile);
    await assertCliPairing(
      context,
      path.join(
        resources,
        "app.asar.unpacked/build/console",
        process.platform === "win32" ? "foom.exe" : "foom",
      ),
      profile,
      repository,
      async () => {
        await page.getByRole("button", { name: /^[0-9]+ approvals? waiting$/ }).click();
        let approval;
        await expect
          .poll(async () => {
            for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
              if (
                candidate.url() === "app://confirmation/confirmation.html" &&
                (await candidate.locator(".approval-queue").count())
              ) {
                approval = candidate;
                return true;
              }
            }
            return false;
          })
          .toBe(true);
        await expect.poll(() => approval.evaluate(() => document.hasFocus())).toBe(true);
        return approval;
      },
    );
    const sounds = await page.evaluate(async () => {
      const context = new AudioContext();
      try {
        const entries = (await window.desktop.sounds.list()).filter(
          (entry) => entry.source === "builtin",
        );
        const decoded = [];
        for (const entry of entries) {
          if (entry.error) throw Error(entry.file + ": " + entry.error);
          const result = await window.desktop.sounds.read({
            kind: entry.kind,
            source: entry.source,
            file: entry.file,
          });
          if (result.error) throw Error(entry.file + ": " + result.error);
          const buffer = await context.decodeAudioData(new Uint8Array(result.bytes).buffer);
          decoded.push({ file: entry.kind + "/" + entry.file, duration: buffer.duration });
        }
        return decoded;
      } finally {
        await context.close();
      }
    });
    assert.equal(sounds.length, soundManifest.length);
    for (const entry of soundManifest)
      assert.ok(
        Math.abs(sounds.find((sound) => sound.file === entry.file).duration - entry.duration) <
          0.001,
        entry.file,
      );
    console.info("Packaged recordings loaded and decoded");
    await page.evaluate(() => window.desktop.appMenu.execute("manual"));
    await expect(
      page.locator('.terminal-tile[data-kind="preview"]').filter({ hasText: "manual.html" }),
    ).toBeVisible();
    const manualId = (await page.evaluate(() => window.desktop.sidebarInventory())).previews.find(
      (entry) => entry.worktree === "foom:manual",
    ).id;
    let manualPage;
    await expect
      .poll(() => {
        manualPage = browser
          .contexts()
          .flatMap((context) => context.pages())
          .find((candidate) => candidate.url().startsWith(`foom-preview://${manualId}/`));
        return Boolean(manualPage);
      })
      .toBe(true);
    await expect(
      manualPage.getByRole("heading", { name: "User manual", exact: true }),
    ).toBeVisible();
    const bundledManual = extractFile(
      archive,
      path.join("build", "manual", "manual.html"),
    ).toString("utf8");
    assert.ok(bundledManual.includes('data-command="shortcuts"'));
    assert.ok(!bundledManual.includes("<!-- SHORTCUTS -->"));
    await page.evaluate((id) => window.desktop.previews.close(id), manualId);

    const manualIndexPath = path.join("build", "manual", "sections.json");
    const manualIndex = JSON.parse(extractFile(archive, manualIndexPath).toString("utf8"));
    assert.equal(Boolean(statFile(archive, manualIndexPath).unpacked), false);
    const fixture = await manualFixture;
    if ("error" in fixture) throw fixture.error;
    checkpoint("request manual agent PTY");
    await assertManualAgent(page, repository, fixture.report, manualIndex);
    console.info("Packaged ASAR manual served through fixture MCP");
    console.info("Packaged repository restored");
    await page.getByRole("button", { name: "Actions for Main checkout", exact: true }).click();
    // Menu entries include separators (null), the Settings submenu and the Size row.
    const packagedCommands = (await page.evaluate(() => window.desktop.appMenu.commands()))
      .flatMap((entry) =>
        entry === null
          ? []
          : entry.kind === "submenu"
            ? entry.items
            : entry.kind === "size"
              ? [entry.smaller, entry.bigger]
              : [entry],
      )
      .filter((item) => item !== null);
    assert.ok(packagedCommands.some((item) => item.id === "quit"));
    assert.ok(
      !packagedCommands.some((item) => ["reload", "force-reload", "devtools"].includes(item.id)),
    );
    for (const id of ["reload", "force-reload", "devtools"]) {
      assert.equal(
        await page.evaluate(async (id) => {
          try {
            await window.desktop.appMenu.execute(id);
            return false;
          } catch {
            return true;
          }
        }, id),
        true,
      );
    }
    await page.evaluate(() => {
      window.packagedReloadSentinel = true;
    });
    for (const key of process.platform === "darwin"
      ? ["Meta+r", "Meta+Shift+r", "Meta+Shift+i"]
      : ["Control+r", "Control+Shift+r", "Control+Shift+i", "F5", "F12"])
      await page.keyboard.press(key);
    assert.equal(await page.evaluate(() => window.packagedReloadSentinel), true);
    checkpoint("request interactive shell PTY");
    await page.getByRole("menuitem", { name: /^Shell \(/ }).click();
    await page.waitForFunction(
      () =>
        window.desktop &&
        document.querySelector(".tile-status")?.textContent &&
        !document.querySelector(".tile-status").textContent.includes("Starting"),
    );
    await expect(page.locator(".tile-startup")).toHaveCount(0);
    assert.doesNotMatch(await page.locator(".tile-status").innerText(), /Unable/);
    await page.locator('.board-row[data-kind="shell"]').press("Enter");
    await expect(page.getByRole("navigation", { name: "Terminal sidebar" })).toBeVisible();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await assertBundledTerminalFonts(page);
    console.info("Packaged terminal attached");
    const command =
      process.platform === "win32"
        ? 'Write-Output ("PACKAGED_" + "PTY_OK")'
        : "printf 'PACKAGED_%s\\n' PTY_OK";
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await page
      .locator(".xterm-rows > div")
      .filter({ hasText: /^PACKAGED_PTY_OK$/ })
      .last()
      .waitFor();
    console.info("Packaged interactive PTY command passed");
    checkpoint("interactive shell PTY verified");
    if (process.platform === "win32") {
      // Exercise the packaged Node console through the app's real ConPTY, as well as pipes.
      const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
      for (const [file, code] of [
        [configFiles.valid, 0],
        [configFiles.broken, 1],
      ]) {
        await page.keyboard.type(
          `& ${quote(cliExecutable)} config validate ${quote(file)}; Write-Output ("CONFIG_EXIT_" + $LASTEXITCODE)`,
        );
        await page.keyboard.press("Enter");
        await page
          .locator(".xterm-rows > div")
          .filter({ hasText: new RegExp(`^CONFIG_EXIT_${code}$`) })
          .last()
          .waitFor();
      }
      await expect(page.locator(".xterm-rows")).toContainText("unknown-key");
    }
    const primary = await page.evaluate(async () => {
      const [terminal] = (await window.desktop.workspace()).terminals;
      if (!terminal) throw new Error("Missing packaged shell");
      return terminal.id;
    });
    // Exercise detached headless state, native process exit and snapshot restoration.
    const id = await page.evaluate(async () => {
      const { id } = await window.desktop.create(80, 24);
      window.packagedOutput = "";
      window.packagedExit = false;
      window.desktop.onData((source, token, data) => {
        if (source === id) {
          window.packagedOutput += data;
          window.desktop.acknowledge(id, token, data.length);
        }
      });
      window.desktop.onExit((source, code) => {
        if (source === id && code === 0) window.packagedExit = true;
      });
      return id;
    });
    standalone = id;
    await page.evaluate(({ id, command }) => window.desktop.input(id, command + "; exit\r"), {
      id,
      command,
    });
    await page.waitForFunction(() => window.packagedExit);
    await page.evaluate((id) => window.desktop.attach(id), id);
    await page.waitForFunction(() => window.packagedOutput.includes("PACKAGED_PTY_OK"));
    await page.evaluate((id) => window.desktop.kill(id), id);
    // Keyboard input is exercised above. After the standalone probe, address
    // the original shell by ID so focus changes cannot misroute its exit command.
    await page.evaluate((id) => {
      window.packagedCursorView = document.querySelector(".tile-terminal .xterm");
      window.desktop.input(id, "exit\r");
    }, primary);
    await page.getByRole("status").filter({ hasText: "Shell exited" }).waitFor();
    await expect(page.locator(".xterm-cursor")).toHaveCount(0);
    await page
      .locator(".terminal-tile")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(page.locator(".board-row[data-kind='shell']")).toHaveCount(0);
    await page
      .getByRole("treeitem", { name: "Home shell", exact: true })
      .locator(".tree-name")
      .click();
    await expect(page.locator(".board-row[data-kind='shell']")).toHaveCount(1);
    // The new row appears optimistically before its native launch completes;
    // the old shell can also still be completing asynchronous removal.
    await expect
      .poll(() =>
        page.evaluate((primary) => {
          return window.desktop
            .workspace()
            .then(({ terminals }) => terminals.length === 1 && terminals[0].id !== primary);
        }, primary),
      )
      .toBe(true);
    const replacement = (await page.evaluate(() => window.desktop.workspace())).terminals[0];
    assert.notEqual(replacement.id, primary);
    // The packaged Windows shell runs unmodified. Its prompt can be clipped
    // on the right, so observe the start of its first prompt before the cursor.
    await expect
      .poll(() =>
        page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), replacement.id),
      )
      .toMatch(process.platform === "win32" ? /^PS /m : fixturePrompt);
    assert.equal(
      await page.evaluate(
        () => window.packagedCursorView === document.querySelector(".tile-terminal .xterm"),
      ),
      true,
    );
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    const cursor = page.locator(".xterm-focus .xterm-cursor-blink");
    await expect(cursor).toBeVisible();
    await expect(cursor).toHaveCSS("animation-name", /blink_block_/);
    console.info("Packaged new shell restores a rendered blinking cursor after exit");
    checkpoint("PTY assertions complete");
    console.info(
      `Packaged ${process.platform}/${process.arch}: native PTY, detached headless snapshot, RunAsNode=false passed`,
    );
  } catch (error) {
    failure = error;
    console.error("Packaged smoke failed:", error);
    // Preserve startup evidence when the board never becomes a Playwright page.
    // The trusted confirmation window can be the first CDP context/target.
    console.error("Packaged startup stderr:", stderr);
    if (page) {
      let timer;
      try {
        console.error(
          "Packaged renderer startup state:",
          await Promise.race([
            page.evaluate(() => ({
              ready: document.readyState,
              visibility: document.visibilityState,
              bridge: typeof window.desktop,
              title: document.title,
            })),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve("Renderer did not answer"), deadline(1000));
            }),
          ]),
        );
      } catch (diagnosticError) {
        console.error("Packaged renderer diagnostics failed:", diagnosticError);
      } finally {
        clearTimeout(timer);
      }
    }
    console.error(
      "Packaged CDP pages:",
      browser?.contexts().map((context) => context.pages().map((candidate) => candidate.url())),
    );
    if (browser) {
      const session = await browser.newBrowserCDPSession().catch(() => undefined);
      if (session) {
        try {
          console.error("Packaged CDP targets:", await session.send("Target.getTargets"));
        } catch (diagnosticError) {
          console.error("Packaged target diagnostics failed:", diagnosticError);
        } finally {
          await session.detach().catch(() => {});
        }
      }
    }
  } finally {
    stopFixture.abort();
    try {
      checkpoint("capture processes before cleanup");
      await audit.capture();
      checkpoint("revoke terminals");
      // Close through the app after revoking its terminal capabilities. Disconnecting
      // CDP does not quit Electron, and taskkill can stall on a busy Windows runner.
      await page
        ?.evaluate(async (standalone) => {
          const ids = (await window.desktop.workspace()).terminals.map((terminal) => terminal.id);
          if (standalone) ids.push(standalone);
          await Promise.all(ids.map((id) => window.desktop.kill(id).catch(() => {})));
        }, standalone)
        .catch(() => {});
      checkpoint("request app quit");
      await page?.evaluate(() => window.desktop.appMenu.execute("quit")).catch(() => {});
      checkpoint("disconnect CDP");
      await browser?.close();
      checkpoint("wait for app exit");
      if (child.exitCode === null && child.signalCode === null) {
        let timer;
        const exited = new Promise((resolve) => child.once("exit", resolve));
        await Promise.race([
          exited,
          new Promise((resolve) => {
            timer = setTimeout(resolve, deadline(5000));
          }),
        ]);
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) {
          checkpoint("force app termination");
          if (process.platform === "win32") {
            await new Promise((resolve, reject) => {
              execFile(
                "taskkill",
                ["/pid", String(child.pid), "/T", "/F"],
                { timeout: deadline(5000) },
                (error) => {
                  if (error && child.exitCode === null && child.signalCode === null) reject(error);
                  else resolve();
                },
              );
            });
          } else child.kill("SIGKILL");
          await exited;
        }
      }
      await manualFixture;
      checkpoint("remove app profile");
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      child.kill("SIGKILL");
      failure ??= error;
      checkpoint("cleanup failed", { error: String(error) });
      console.error("Packaged cleanup failed:", error);
    } finally {
      clearTimeout(watchdog);
      checkpoint("cleanup finished", { appExitCode: child.exitCode, appSignal: child.signalCode });
    }
  }
  if (failure) throw failure;
});

test("packaged console helper runs without Node from relocated Unicode paths", async (context) => {
  checkpoint("test started", { test: context.name });
  context.after(() => checkpoint("test hooks reached", { test: context.name }));
  const { copyFileSync, chmodSync } = require("node:fs");
  const { createHash } = require("node:crypto");
  const root =
    process.env.FOOM_PACKAGED_ROOT ??
    path.join(__dirname, "../..", "out", `Foom-${process.platform}-${process.arch}`);
  const resources =
    process.platform === "darwin"
      ? path.join(root, "Foom.app/Contents/Resources")
      : path.join(root, "resources");
  const directory = path.join(resources, "app.asar.unpacked/build/console");
  const name = process.platform === "win32" ? "foom.exe" : "foom";
  const helper = path.join(directory, name);
  const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
  assert.equal(manifest.sha256, createHash("sha256").update(readFileSync(helper)).digest("hex"));
  assert.match(manifest.node, /^24\./);
  assert.ok(readFileSync(path.join(directory, "NODE-LICENSE.txt"), "utf8").includes("Node.js"));
  const slot = path.join(directory, process.platform === "win32" ? "foom-slot.exe" : "foom-slot");
  const slotLicense = execFileSync(slot, ["--license"], { encoding: "utf8", env: {} });
  assert.match(slotLicense, /The Go Authors/);
  const scratch = mkdtempSync(path.join(tmpdir(), "foom console 日本語 "));
  // The synchronous helper calls wait for exit. Windows can briefly retain an
  // executable handle after that, so allow bounded backoff during removal.
  context.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
  const moved = path.join(scratch, name);
  copyFileSync(helper, moved);
  chmodSync(moved, 0o755);
  const env = { ...process.env, PATH: scratch, NODE_OPTIONS: "--require=/foom-must-not-load-code" };
  const { spawnSync } = require("node:child_process");
  for (const executable of [helper, moved]) {
    require("./cli-checks.js").assertConfigValidation(executable, scratch);
    const version = spawnSync(executable, ["--version", "--json"], {
      env,
      encoding: "utf8",
      timeout: deadline(5000),
    });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stderr, "");
    assert.deepEqual(JSON.parse(version.stdout), { version: manifest.version, protocol: 1 });
    const invalid = spawnSync(executable, ["--unknown", "--json"], {
      env,
      encoding: "utf8",
      timeout: deadline(5000),
    });
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
    assert.deepEqual(JSON.parse(invalid.stderr), { error: "invalid_request" });
  }
});

test("packaged CLI PATH setup is explicit, non-clobbering and reversible", async (context) => {
  checkpoint("test started", { test: context.name });
  context.after(() => checkpoint("test hooks reached", { test: context.name }));
  const { copyFileSync, cpSync, chmodSync, readlinkSync, renameSync } = require("node:fs");
  const { spawnSync } = require("node:child_process");
  const root =
    process.env.FOOM_PACKAGED_ROOT ??
    path.join(__dirname, "../..", "out", `Foom-${process.platform}-${process.arch}`);
  const resources =
    process.platform === "darwin"
      ? path.join(root, "Foom.app/Contents/Resources")
      : path.join(root, "resources");
  const name = process.platform === "win32" ? "foom.exe" : "foom";
  const scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "foom PATH 日本語 ")));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const helper = path.join(scratch, name);
  copyFileSync(path.join(resources, "app.asar.unpacked/build/console", name), helper);
  chmodSync(helper, 0o755);
  const bin = path.join(scratch, "bin");
  mkdirSync(bin);
  const env = {
    ...process.env,
    PATH:
      process.platform === "win32"
        ? process.env.SystemRoot +
          "\\System32;" +
          process.env.SystemRoot +
          "\\System32\\WindowsPowerShell\\v1.0"
        : bin,
  };
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("FOOM_")) delete env[key];
  const run = (...args) =>
    spawnSync(helper, args, { env, encoding: "utf8", timeout: deadline(10000), windowsHide: true });
  if (process.platform === "win32") {
    const powershell = path.join(
      process.env.SystemRoot,
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    const readPath = () =>
      execFileSync(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','User')",
        ],
        { encoding: "utf8" },
      ).trimEnd();
    const before = readPath();
    try {
      const installed = run("--install-cli");
      assert.equal(installed.status, 0, installed.stderr);
      assert.ok(readPath().split(";").includes(scratch));
      assert.notEqual(run("--install-cli").status, 0);
      const moved = `${scratch} moved`;
      context.after(() => rmSync(moved, { recursive: true, force: true }));
      // Relocation only needs a different executable location. Copy the fixture
      // so Windows/Defender handles on the just-executed binary cannot race a
      // directory rename; uninstall must still remove the original owned entry.
      cpSync(scratch, moved, { recursive: true });
      const removed = spawnSync(path.join(moved, name), ["--uninstall-cli"], {
        env,
        encoding: "utf8",
        timeout: deadline(15000),
        windowsHide: true,
      });
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(readPath(), before);
    } finally {
      // Test-only recovery, even on assertion failure; production removes only owned entries.
      execFileSync(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Environment]::SetEnvironmentVariable('Path',$env:FOOM_TEST_PATH,'User')",
        ],
        { env: { ...process.env, FOOM_TEST_PATH: before } },
      );
    }
  } else {
    const installed = run("--install-cli", bin);
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(readlinkSync(path.join(bin, "foom")), helper);
    assert.notEqual(run("--install-cli", bin).status, 0);
    const moved = path.join(scratch, "moved");
    renameSync(helper, moved);
    assert.ok(spawnSync(path.join(bin, "foom"), ["--version"], { env }).error);
    const removed = spawnSync(moved, ["--uninstall-cli", bin], {
      env,
      encoding: "utf8",
      timeout: deadline(5000),
    });
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(existsSync(path.join(bin, "foom")), false);
  }
});
