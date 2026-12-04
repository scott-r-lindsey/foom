const { fixturePrompt } = require("./agent-isolation.js");
const { evidencePath } = require("../helpers/evidence.js");
const { assertBundledTerminalFonts } = require("./font-checks.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const path = require("node:path");
const { readFile, mkdir, mkdtemp, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { deadline, expect } = require("./test-policy.js");
const {
  approvalPage,
  evaluateSettings,
  assertAccessible,
  boardPage,
  fixtureCleanup,
  launchApp,
  launchCheckoutShell,
  removeAfterApps,
} = require("./harness.js");

test("closed output pipes leave the control API responsive without a main error dialog", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "repository" });
  const page = await boardPage(app);
  const repository = await page.evaluate(
    async () => (await window.desktop.workspace()).repositories[0].path,
  );
  const profile = await app.evaluate(({ app, dialog }) => {
    globalThis.outputErrorDialogs = [];
    dialog.showErrorBox = (title) => globalThis.outputErrorDialogs.push(title);
    return app.getPath("userData");
  });
  const child = app.process();
  await Promise.all(
    [child.stdout, child.stderr].map(
      (pipe) =>
        new Promise((resolve) => {
          pipe.once("close", resolve);
          pipe.destroy();
        }),
    ),
  );

  const errors = await app.evaluate(async () => {
    // Exercise the same console path as the host warning, then confirm both
    // descriptors really lost their readers. Callbacks observe individual writes.
    console.warn("Fixture host warning");
    console.info("Fixture host information");
    return Promise.all(
      [process.stdout, process.stderr].map(
        (stream) =>
          new Promise((resolve) =>
            stream.write("Fixture diagnostic\n", (error) => resolve(error?.code)),
          ),
      ),
    );
  });
  for (const code of errors) assert.equal(typeof code, "string", "closed descriptor write failed");
  await app.evaluate(() => console.warn("Repeated fixture host warning"));
  // Pair an actual read-only CLI and complete whoami and sessions over HTTP.
  await require("./cli-checks.js").assertCliPairing(
    context,
    path.join(__dirname, "../../build/console", process.platform === "win32" ? "foom.exe" : "foom"),
    profile,
    repository,
    () => approvalPage(app),
  );
  assert.deepEqual(await app.evaluate(() => globalThis.outputErrorDialogs), []);
});

test("closed stderr PTY leaves the board responsive without a main error dialog", {
  skip: process.platform !== "linux" && "Linux returns EIO after the PTY master closes",
  timeout: deadline(45_000),
}, async (context) => {
  const { constants } = require("node:fs");
  const { open } = require("node:fs/promises");
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const { isolatedEnvironment } = require("./agent-isolation.js");
  const { fixtureEnvironment } = require("../helpers/environment.js");
  const { electronLaunch } = require("./display-isolation.js");
  const cleanup = fixtureCleanup(context);
  const home = await mkdtemp(path.join(tmpdir(), "foom-stderr-pty-"));
  removeAfterApps(context, home);
  const profile = path.join(home, "profile");
  await mkdir(profile);
  await writeFile(
    path.join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: { setupComplete: true, checkForUpdates: false },
    }),
  );
  const probes = path.join(home, "probes.log");
  await writeFile(probes, "");
  cleanup.probeLogs.push(probes);
  cleanup.audit = await require("./process-audit.js").auditProcesses(context);
  cleanup.audit.forbidAgentsOutside(cleanup.directories);
  const { args, env } = electronLaunch({
    args: [
      "-r",
      require.resolve("./stderr-pty-fixture.js"),
      path.join(__dirname, "../.."),
      `--user-data-dir=${profile}`,
      "--mute-audio",
      "--disable-gpu",
    ],
    env: { ...fixtureEnvironment(), HOME: home, ...(await isolatedEnvironment(home)) },
  });
  // Playwright always launches Electron on pipes. Pass a fresh slave as fd 2.
  const holder = spawn(
    "/usr/bin/python3",
    [
      "-c",
      [
        "import os, sys",
        "master, slave = os.openpty()",
        "print(os.ttyname(slave), flush=True)",
        "sys.stdin.buffer.read()",
      ].join("\n"),
    ],
    { env, stdio: ["pipe", "pipe", "inherit"] },
  );
  const holderExited = once(holder, "exit");
  let child;
  let exited;
  cleanup.apps.push(async () => {
    holder.stdin.end();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.all([exited, holderExited]);
  });
  const [slavePath] = await once(holder.stdout, "data");
  const slave = await open(slavePath.toString().trim(), constants.O_WRONLY | constants.O_NOCTTY);
  try {
    child = spawn(require("electron"), args, { env, stdio: ["pipe", "pipe", slave.fd] });
    exited = once(child, "exit");
  } finally {
    await slave.close();
  }
  cleanup.audit.add(child.pid);
  const output = [];
  const lines = require("node:readline").createInterface({ input: child.stdout });
  for await (const line of lines) {
    if (line === "close PTY") {
      holder.stdin.end();
      assert.deepEqual(await holderExited, [0, null]);
      child.stdin.end("closed\n");
    } else {
      output.push(line);
    }
  }
  assert.deepEqual(await exited, [0, null], output.join("\n"));
  assert.deepEqual(JSON.parse(output.at(-1)), {
    tty: true,
    code: "EIO",
    terminals: 0,
    dialogs: [],
  });
});

test("shared board startup restores a native-hidden CDP-visible board and delivers frames", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .hide();
  });
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .isVisible(),
    ),
    false,
  );
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .webContents.getBackgroundThrottling(),
    ),
    false,
    "Board painting must remain enabled across native occlusion transitions",
  );
  await page.bringToFront();
  await expect
    .poll(() => page.evaluate(() => document.visibilityState === "visible" && document.hasFocus()))
    .toBe(true);
  // Require frames while still native-hidden as well as after the shared show.
  // A visible document alone cannot establish that the compositor is running.
  const frame = await page.evaluateHandle(() => {
    const state = { delivered: false, id: 0 };
    state.id = requestAnimationFrame(() => {
      state.delivered = true;
    });
    return state;
  });
  try {
    await expect.poll(() => frame.evaluate((state) => state.delivered)).toBe(true);
    assert.equal(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://bundle/index.html")
          .isVisible(),
      ),
      false,
      "A hidden board must deliver frames without a native show",
    );
  } finally {
    await frame.evaluate((state) => cancelAnimationFrame(state.id));
    await frame.dispose();
  }
  assert.equal(await boardPage(app), page);
  await launchCheckoutShell(app, page);
  await expect(page.locator(".xterm-rows")).toContainText(fixturePrompt);
});

test("bundled brand fonts and both system themes render in Electron", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await page.waitForLoadState("domcontentloaded");
  const palettes = {
    dark: [
      "#05040A",
      "#0D0A17",
      "#251D3F",
      "#F4EFFF",
      "#9D93BD",
      "#9B6BFF",
      "#7A3CFF",
      "#FFB23E",
      "#6FE0A3",
      "#FF2E88",
      "#06050B",
    ],
    light: [
      "#F3F0FA",
      "#E9E4F5",
      "#DDD6EE",
      "#14101F",
      "#625A7A",
      "#5B2BD9",
      "#3B1A99",
      "#D98200",
      "#13804A",
      "#D6166E",
      "#06050B",
    ],
  };
  for (const mode of ["dark", "light", "dark"]) {
    const background = mode === "dark" ? "rgb(5, 4, 10)" : "rgb(243, 240, 250)";
    // Use the same setting path as Appearance. It updates nativeTheme/host OSCs
    // and publishes setup:changed, so attachInterfaceTheme applies immediately.
    // CDP media emulation queues a separate frame-dependent change event and can
    // leave the media input and applied palette disagreeing on an idle display.
    await evaluateSettings(
      page,
      (colorMode) =>
        window.desktop.saveSetup({
          interfaceTheme: colorMode === "system" ? "follow" : `eclipse-${colorMode}`,
        }),
      mode,
    );
    try {
      // A matching media query is input, not acknowledgement from either listener.
      // Observe both rendered backgrounds and the complete interface palette in one
      // snapshot before inspecting fonts; separate waits can accept different frames.
      await expect
        .poll(() =>
          page.evaluate(() => {
            const style = getComputedStyle(document.documentElement);
            return {
              dark: matchMedia("(prefers-color-scheme: dark)").matches,
              scheme: document.documentElement.style.colorScheme,
              background: style.backgroundColor,
              terminalBackground: getComputedStyle(
                document.querySelector(".xterm-scrollable-element"),
              ).backgroundColor,
              tokens: [
                "bg",
                "surface",
                "line",
                "ink",
                "muted",
                "accent",
                "accent-deep",
                "attention",
                "done",
                "failed",
                "hole",
              ].map((name) => style.getPropertyValue(`--${name}`).trim().toUpperCase()),
            };
          }),
        )
        .toEqual({
          dark: mode === "dark",
          scheme: mode,
          background,
          terminalBackground: background,
          tokens: palettes[mode],
        });
    } catch (error) {
      console.error("System theme application diagnostics:", {
        requested: mode,
        renderer: await page.evaluate(async (mode) => {
          const root = document.documentElement;
          const style = getComputedStyle(root);
          const { settings } = await window.desktop.setupState();
          return {
            pendingStep:
              settings.interfaceTheme !== `eclipse-${mode}`
                ? "setup persistence"
                : root.style.colorScheme !== mode
                  ? "attachInterfaceTheme setup:changed application"
                  : matchMedia("(prefers-color-scheme: dark)").matches !== (mode === "dark")
                    ? "nativeTheme media propagation"
                    : "rendered interface/terminal palette",
            mediaDark: matchMedia("(prefers-color-scheme: dark)").matches,
            appliedScheme: root.style.colorScheme,
            themeReady: root.dataset.themeReady,
            background: style.backgroundColor,
            tokenBackground: style.getPropertyValue("--bg"),
            terminalBackground: getComputedStyle(
              document.querySelector(".xterm-scrollable-element"),
            ).backgroundColor,
            interfaceTheme: settings.interfaceTheme,
            visibility: document.visibilityState,
            focused: document.hasFocus(),
          };
        }, mode),
        host: await app.evaluate(({ nativeTheme }) => ({
          source: nativeTheme.themeSource,
          dark: nativeTheme.shouldUseDarkColors,
        })),
      });
      throw error;
    }
    const rendered = await page.evaluate(async () => {
      const style = getComputedStyle(document.documentElement);
      const families = ["Archivo Black", "Courier Prime", "Geist", "Geist Mono"];
      const fonts = await Promise.all(
        families.map(async (family) => {
          const faces = await document.fonts.load(`14px "${family}"`);
          return faces.length > 0 && faces.every((face) => face.status === "loaded");
        }),
      );
      return {
        tokens: [
          "bg",
          "surface",
          "line",
          "ink",
          "muted",
          "accent",
          "accent-deep",
          "attention",
          "done",
          "failed",
          "hole",
        ].map((name) => style.getPropertyValue(`--${name}`).trim().toUpperCase()),
        fonts,
        bodyFont: getComputedStyle(document.body).fontFamily,
        displayFont: getComputedStyle(document.querySelector(".wordmark")).fontFamily,
        terminalFont: getComputedStyle(document.querySelector(".xterm-rows")).fontFamily,
        background: style.backgroundColor,
        csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content,
      };
    });
    assert.deepEqual(rendered.tokens, palettes[mode]);
    assert.deepEqual(rendered.fonts, [true, true, true, true]);
    assert.match(rendered.bodyFont, /Geist/);
    assert.match(rendered.displayFont, /Archivo Black/);
    await expect(page.getByRole("button", { name: "Foom menu" })).toHaveText("foom");
    assert.match(rendered.terminalFont, /^"Hack Nerd Font Mono", "Geist Mono"/);
    assert.equal(rendered.background, background);
    assert.match(rendered.csp, /font-src 'self';/);
    assert.match(rendered.csp, /default-src 'none';/);
  }
  await assertBundledTerminalFonts(page);
  for (const asset of ["archivo-black", "courier-prime", "geist", "geist-mono"]) {
    assert.equal(
      await app.evaluate(
        async ({ net }, name) => (await net.fetch(`app://bundle/fonts/${name}.ttf`)).status,
        asset,
      ),
      200,
    );
  }
  assert.equal(
    await app.evaluate(
      async ({ net }) => (await net.fetch("app://bundle/fonts/unknown.ttf")).status,
    ),
    404,
  );
});

test("renderer bundle contains production React without a Node process dependency", async () => {
  const bundle = await readFile(path.join(__dirname, "../../build/renderer/renderer.js"), "utf8");
  assert.doesNotMatch(bundle, /fix\/session-restore|Sample output.*read-only.*Ready to verify/);
  const ts = require("typescript");
  const source = ts.createSourceFile("renderer.js", bundle, ts.ScriptTarget.Latest, true);
  const processReferences = [];
  const visit = (node) => {
    if (
      ts.isIdentifier(node) &&
      node.text === "process" &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      processReferences.push(node.pos);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.deepEqual(processReferences, [], "browser bundle has no Node process references");
  assert.doesNotMatch(
    bundle,
    /react(?:-dom-client)?\.development|Download the React DevTools|not wrapped in act/,
  );
});

test("About command opens the in-board art dialog and its anchored note", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => window.desktop.appMenu.execute("about"));
  const dialog = page.getByRole("dialog", { name: "About Foom", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("By Scott Lindsey")).toBeVisible();
  await expect(dialog.getByText("Nothing needs you. Yet.")).toBeVisible();
  await expect(dialog.locator(".about-version")).toContainText("Electron");
  assert.equal(
    await dialog.locator("canvas").evaluate((canvas) => {
      const ctx = canvas.getContext("2d");
      return (
        canvas.width > 0 &&
        canvas.height > 0 &&
        ctx
          .getImageData(0, 0, canvas.width, canvas.height)
          .data.some((value, index) => index % 4 === 3 && value > 0)
      );
    }),
    true,
    "Reduced-motion art paints after the modal has real dimensions",
  );
  const bounds = await dialog.boundingBox();
  const viewport =
    page.viewportSize() ??
    (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  assert.ok(bounds && bounds.width > 250 && bounds.height > 200);
  assert.ok(
    bounds.x >= 0 &&
      bounds.y >= 0 &&
      bounds.x + bounds.width <= viewport.width &&
      bounds.y + bounds.height <= viewport.height,
  );
  const button = dialog.getByRole("button", { name: "A note from Scott" });
  await button.click();
  const note = dialog.getByRole("dialog", { name: "A note from Scott" });
  await expect(note).toBeVisible();
  await expect(note.getByText("— Scott")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

async function pauseReplayClock(page) {
  const time = new Date("2026-10-21T12:00:00Z");
  await page.clock.install({ time });
  // Installing the clock starts it; leave room for Windows transport latency.
  await page.clock.pauseAt(new Date(time.getTime() + 3_600_000));
}

test("About and launch replay keep Eclipse Dark while the board and legal dialogs follow the theme", {
  timeout: deadline(45_000),
}, async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-about-theme-"));
  removeAfterApps(context, home);
  const app = await launchApp(context, { fixture: "empty-board", home });
  const page = await boardPage(app);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  for (const base of ["dark", "light"]) {
    const theme = interfaceThemes[`eclipse-${base}`];
    const ink = base === "dark" ? "#ddf5ff" : "#18252f";
    const folder = path.join(home, ".foom/config/themes", `art-${base}`);
    await mkdir(folder, { recursive: true });
    await writeFile(
      path.join(folder, "theme.json"),
      JSON.stringify({
        ...theme,
        version: 2,
        name: `Art fixture ${base}`,
        colors: { ...theme.colors, "accent-deep": "#2759a0", hole: "#101820" },
        areas: { dialogs: { ink }, menus: { ink }, wordmark: { ink, "space-ink": "#edfaff" } },
        type: { family: "system-mono", scale: 1.25, weight: 600 },
        shape: { radius: 0, border: 2, shadow: 0 },
        states: { hover: "#345078", focus: "#345078" },
      }),
    );
  }
  const select = async (id, background) => {
    if (id.startsWith("user:")) {
      await expect
        .poll(() =>
          evaluateSettings(
            page,
            async (id) => {
              const catalog = await window.desktop.listThemes();
              return catalog.interface.find((entry) => entry.id === id)?.digest;
            },
            id,
          ),
        )
        .toBeTruthy();
    }
    await evaluateSettings(
      page,
      async (id) => {
        const catalog = await window.desktop.listThemes();
        const digest = catalog.interface.find((entry) => entry.id === id)?.digest;
        await window.desktop.saveSetup({ interfaceTheme: id }, digest);
      },
      id,
    );
    await expect(page.locator("html")).toHaveCSS("background-color", background);
  };
  const about = page.getByRole("dialog", { name: "About Foom", exact: true });
  const close = about.getByRole("button", { name: "Close", exact: true });
  const note = about.getByRole("dialog", { name: "A note from Scott" });
  const launch = page.getByRole("dialog", { name: "Launch", exact: true });
  const paint = (root, selectors) =>
    root.evaluate((root, selectors) => {
      const properties = [
        "background-color",
        "background-image",
        "border-color",
        "border-radius",
        "border-width",
        "box-shadow",
        "color",
        "color-scheme",
        "font-family",
        "font-size",
        "font-weight",
        "outline-color",
        "outline-style",
        "--accent",
        "--accent-deep",
        "--hole",
        "--ink",
        "--raised-hover",
        "--space-ink",
      ];
      const style = (element, pseudo) => {
        const computed = getComputedStyle(element, pseudo);
        return properties.map((property) => computed.getPropertyValue(property));
      };
      return [
        style(root),
        style(root, "::backdrop"),
        ...selectors.map((selector) => style(root.querySelector(selector))),
      ];
    }, selectors);
  const aboutPaint = () =>
    paint(about, [
      ".wordmark",
      "canvas",
      ".about-link",
      ".about-note-button",
      ".about-note",
      ".about-footer button:last-child",
    ]);
  const launchPaint = () => paint(launch, ["canvas", ".wordmark", ".launch-skip"]);
  let baselineAbout;
  let baselineLaunch;
  for (const [id, background] of [
    ["eclipse-dark", "rgb(5, 4, 10)"],
    ["eclipse-light", "rgb(243, 240, 250)"],
    ["user:art-dark", "rgb(5, 4, 10)"],
    ["user:art-light", "rgb(243, 240, 250)"],
    ["follow", "rgb(243, 240, 250)"],
  ]) {
    await select(id, background);
    await expect(page.locator("html")).toHaveCSS(
      "--hole",
      id.startsWith("user:") ? "#101820" : "#06050b",
    );
    await page.evaluate(() => window.desktop.appMenu.execute("about"));
    await expect(about).toHaveCSS("color-scheme", "dark");
    await about.getByRole("button", { name: "A note from Scott" }).click();
    await expect(note).toBeVisible();
    await close.hover();
    baselineAbout ??= await aboutPaint();
    assert.deepEqual(await aboutPaint(), baselineAbout, id);

    if (id === "eclipse-dark") {
      await select("eclipse-light", "rgb(243, 240, 250)");
      assert.deepEqual(await aboutPaint(), baselineAbout, "live change while About is open");
      await select(id, background);
    }
    await page.keyboard.press("Escape");
    await expect(note).toHaveCount(0);
    await page.keyboard.press("Tab");
    const licenses = about.getByRole("button", { name: "Licenses", exact: true });
    await expect(licenses).toBeFocused();
    await expect(licenses).toHaveCSS("outline-style", "solid");
    await expect(licenses).toHaveCSS("outline-color", "rgb(155, 107, 255)");
    for (const title of ["Licenses", "Third-party notices"]) {
      await about.getByRole("button", { name: title, exact: true }).click();
      const legal = page.getByRole("dialog", { name: title, exact: true });
      await expect(legal).toHaveCSS("background-color", background);
      const legalClose = legal.getByRole("button", { name: "Close", exact: true });
      await expect(legalClose).toHaveCSS("border-radius", id.startsWith("user:") ? "0px" : "5px");
      await legalClose.click();
    }
    await about.getByRole("button", { name: "Replay launch" }).press("Enter");
    await expect(launch).toBeVisible();
    await expect(launch).toHaveCSS("color-scheme", "dark");
    baselineLaunch ??= await launchPaint();
    assert.deepEqual(await launchPaint(), baselineLaunch, id);
    await launch.press("Escape");
    await expect(about).toHaveCount(0);
    await expect(page.locator("html")).toHaveCSS("background-color", background);
  }
});

test("About rocket replays launch by mouse and keyboard without changing setup", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const initial = await page.evaluate(async () => (await window.desktop.setupState()).settings);
  await pauseReplayClock(page);
  await mkdir("test-results/replay-686", { recursive: true });
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    const opener = page.getByRole("button", { name: "Foom menu", exact: true });
    await opener.focus();
    await page.evaluate(() => window.desktop.appMenu.execute("about"));
    const about = page.getByRole("dialog", { name: "About Foom", exact: true });
    const rocket = about.getByRole("button", { name: "Replay launch" });
    await expect(rocket).toHaveCSS("cursor", "crosshair");
    await expect(about.locator(".about-art")).toHaveCSS("cursor", "default");
    if (reducedMotion === "reduce") {
      await rocket.focus();
      await rocket.press("Enter");
    } else {
      await rocket.click();
    }
    const launch = page.getByRole("dialog", { name: "Launch", exact: true });
    await expect(launch).toBeVisible();
    await expect(launch).toHaveAttribute(
      "data-phase",
      reducedMotion === "reduce" ? "liftoff" : "3",
    );
    if (reducedMotion === "no-preference") {
      for (const [label, time] of [
        ["start", 0],
        ["mid", 250],
        ["end", 500],
      ]) {
        await page.locator(".launch-replay-scene").evaluate((element, currentTime) => {
          const animation = element.getAnimations()[0];
          animation.pause();
          animation.currentTime = currentTime;
        }, time);
        await page.screenshot({ path: evidencePath(`replay-686/iris-${label}.png`) });
      }
      await page.clock.runFor(4500);
      await expect(about).not.toBeVisible();
      await expect(launch).toHaveAttribute("data-phase", "liftoff");
      await page.screenshot({
        path: evidencePath("replay-686/launch.png"),
        animations: "disabled",
      });
      await page.clock.runFor(9400);
      await expect(launch).toHaveAttribute("data-fading", "true");
      await page.clock.runFor(200);
    } else {
      await page.clock.runFor(200);
      await expect(about).not.toBeVisible();
      await launch.press("Escape");
    }
    await expect(launch).toHaveCount(0);
    await expect(about).toHaveCount(0);
    assert.deepEqual(
      await page.evaluate(async () => (await window.desktop.setupState()).settings),
      initial,
    );
    await expect(page.locator(".board-workspace")).toBeVisible();
    await expect(opener).toBeFocused();
  }
  await page.evaluate(() => window.desktop.appMenu.execute("about"));
  await page.getByRole("button", { name: "Replay launch" }).press("Space");
  await page.getByRole("dialog", { name: "Launch", exact: true }).press("Enter");
  await expect(page.locator(".launch-replay")).toHaveCount(0);
});

test("bundled notices and licenses scroll and dismiss from About and menu commands", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const about = page.getByRole("dialog", { name: "About Foom", exact: true });
  for (const route of ["about", "menu"]) {
    if (route === "about") {
      await page.evaluate(() => window.desktop.appMenu.execute("about"));
      await expect(about).toBeVisible();
    }
    for (const [id, title, file] of [
      ["licenses", "Licenses", "LICENSE"],
      ["notices", "Third-party notices", "build/THIRD_PARTY_NOTICES.txt"],
    ]) {
      if (route === "about") await about.getByRole("button", { name: title, exact: true }).click();
      else if (process.platform === "darwin") {
        await app.evaluate(({ Menu }, id) => {
          const menu = Menu.getApplicationMenu();
          const item = menu.getMenuItemById(id);
          item.click();
        }, id);
      } else {
        // Both native Help entries use this same main-owned command registry.
        await page.evaluate((id) => window.desktop.appMenu.execute(id), id);
      }
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      await expect(dialog).toBeVisible();
      if (route === "menu") {
        await page.evaluate(() => window.desktop.appMenu.execute("about"));
        await expect(about).toBeVisible();
        await about.getByRole("button", { name: title, exact: true }).click();
        // The same document must re-enter the top layer above the newer About modal.
        await expect(dialog.locator("pre")).toBeFocused();
      }
      const text = dialog.locator("pre");
      const bundled = await readFile(path.join(__dirname, "../..", file), "utf8");
      await expect(text).toHaveText(bundled);
      if (route === "about") await assertAccessible(page);
      await text.focus();
      await text.hover();
      await page.mouse.wheel(0, 1_000_000);
      await expect
        .poll(() =>
          text.evaluate(
            (element) =>
              element.scrollHeight > element.clientHeight &&
              Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 1,
          ),
        )
        .toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(about).toBeVisible();
      await expect(about.getByRole("button", { name: title, exact: true })).toBeFocused();
      if (route === "menu") {
        await page.keyboard.press("Escape");
        await expect(about).toHaveCount(0);
      }
    }
    if (route === "about") {
      await page.keyboard.press("Escape");
      await expect(about).toHaveCount(0);
    }
  }
  await page.evaluate(() => window.desktop.appMenu.execute("notices"));
  const notices = page.getByRole("dialog", { name: "Third-party notices", exact: true });
  await expect(notices).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(notices).toHaveCount(0);
  await page.evaluate(() => window.desktop.appMenu.execute("licenses"));
  const licenses = page.getByRole("dialog", { name: "Licenses", exact: true });
  await expect(licenses).toBeVisible();
  await licenses.getByRole("button", { name: "Close", exact: true }).click();
  await expect(licenses).toHaveCount(0);
});

test("About rocket stays clickable after resize and interface zoom in both motion modes", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const size = (width, height) =>
    app.evaluate(
      ({ BrowserWindow }, { width, height }) => {
        const window = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://bundle/index.html",
        );
        window.setMinimumSize(1, 1);
        window.setContentSize(width, height);
      },
      { width, height },
    );
  for (const reducedMotion of ["reduce", "no-preference"]) {
    await page.emulateMedia({ reducedMotion });
    await size(900, 640);
    await page.evaluate(() => window.desktop.appMenu.execute("about"));
    const rocket = page.getByRole("button", { name: "Replay launch" });
    await expect(rocket).toBeVisible();
    const initialHeight = await rocket.evaluate((button) => button.style.height);
    await size(600, 420);
    await expect
      .poll(() => rocket.evaluate((button) => button.style.height))
      .not.toBe(initialHeight);
    const resizedHeight = await rocket.evaluate((button) => button.style.height);
    await evaluateSettings(page, () => window.desktop.saveSetup({ interfaceScale: 300 }));
    await size(1200, 900);
    await expect
      .poll(() => rocket.evaluate((button) => button.style.height))
      .not.toBe(resizedHeight);
    await expect
      .poll(() =>
        rocket.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return (
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button
          );
        }),
      )
      .toBe(true);
    const box = await rocket.boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByRole("dialog", { name: "Launch", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".launch-replay")).toHaveCount(0);
    await evaluateSettings(page, () => window.desktop.saveSetup({ interfaceScale: 100 }));
  }
});

test("About replay restores its opener after iris/countdown dismissal and completion", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await pauseReplayClock(page);
  const opener = page.getByRole("button", { name: "Foom menu", exact: true });
  for (const elapsed of [100, 1000, 14_100]) {
    await opener.focus();
    await page.evaluate(() => window.desktop.appMenu.execute("about"));
    await page.getByRole("button", { name: "Replay launch" }).click();
    await page.clock.runFor(elapsed);
    if (elapsed < 14_100) await page.keyboard.press("Escape");
    await expect(page.locator(".launch-replay")).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "About Foom", exact: true })).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});

test("About replay contains Tab and still dismisses with Enter Space or Escape", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  await pauseReplayClock(page);
  const opener = page.getByRole("button", { name: "Foom menu", exact: true });
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    for (const key of ["Enter", "Space", "Escape"]) {
      await opener.focus();
      await page.evaluate(() => window.desktop.appMenu.execute("about"));
      await page.getByRole("button", { name: "Replay launch" }).click();
      await expect(page.getByRole("dialog", { name: "Launch", exact: true })).toBeFocused();
      await page.keyboard.press("Tab");
      const replay = page.getByRole("dialog", { name: "Launch replay", exact: true });
      await expect(replay).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(replay).toBeFocused();
      await page.keyboard.press(key);
      await expect(replay).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
  }
});

test("flight samples baked assets with WebGL, freezes reduced motion and stops after closing", {
  timeout: deadline(45_000),
}, async (context) => {
  const app = await launchApp(context, { fixture: "empty-board", renderer: "webgl" });
  const page = await boardPage(app);
  await page.evaluate(() => {
    const original = WebGLRenderingContext.prototype.drawArrays;
    WebGLRenderingContext.prototype.drawArrays = function (...args) {
      document.documentElement.dataset.flightFrames = String(
        Number(document.documentElement.dataset.flightFrames || 0) + 1,
      );
      return original.apply(this, args);
    };
  });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.evaluate(() => window.desktop.appMenu.execute("about"));
  const dialog = page.getByRole("dialog", { name: "About Foom", exact: true });
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Number(document.documentElement.dataset.flightFrames || 0)))
    .toBeGreaterThan(0);
  const canvas = dialog.locator("canvas");
  const pixels = () =>
    canvas.evaluate((canvas) =>
      canvas
        .getContext("2d")
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.reduce((hash, byte) => Math.imul(hash ^ byte, 16777619) >>> 0, 2166136261),
    );
  // Loading and the first ResizeObserver notification can each repaint the
  // still. Wait for those event-driven paints, then require a quiet surface.
  await expect
    .poll(async () => {
      const count = await page.evaluate(() => document.documentElement.dataset.flightFrames);
      await page.waitForTimeout(100);
      return (await page.evaluate(() => document.documentElement.dataset.flightFrames)) === count;
    })
    .toBe(true);
  const still = await canvas.evaluateHandle(
    (canvas) => canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data,
  );
  const settledFrames = await page.evaluate(() => document.documentElement.dataset.flightFrames);
  // A settled reduced-motion surface paints on load/resize, with no frame loop.
  await page.waitForTimeout(250);
  const maxDelta = await canvas.evaluate((canvas, before) => {
    const after = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    if (before.length !== after.length) return Infinity;
    let maximum = 0;
    for (let k = 0; k < after.length; k += 4) {
      maximum = Math.max(maximum, Math.abs(after[k + 3] - before[k + 3]));
      for (let channel = 0; channel < 3; channel++)
        maximum = Math.max(
          maximum,
          Math.abs(
            (after[k + channel] * after[k + 3]) / 255 - (before[k + channel] * before[k + 3]) / 255,
          ),
        );
    }
    return maximum;
  }, still);
  await still.dispose();
  // Accelerated canvas readback can round an 8-bit channel by one unit, without
  // another draw. Compare visible premultiplied colour and require zero redraws.
  assert.ok(maxDelta <= 1, `Static frame changed by ${maxDelta} levels`);
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.flightFrames),
    settledFrames,
  );
  const shadowPixel = () =>
    canvas.evaluate((canvas) => {
      const x = Math.round(canvas.width * 0.66),
        y = Math.round(canvas.height * (0.36 - 0.11 * 0.3));
      return Array.from(canvas.getContext("2d").getImageData(x, y, 1, 1).data);
    });
  const shadow = await shadowPixel();
  assert.ok(
    shadow[0] < 20 && shadow[1] < 20 && shadow[2] < 25 && shadow[3] === 255,
    `Opaque shadow: ${shadow}`,
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const frames = await page.evaluate(() => document.documentElement.dataset.flightFrames);
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.flightFrames), frames);
  await pauseReplayClock(page);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "no-preference" });
  await page.evaluate(() => window.desktop.appMenu.execute("about"));
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Number(document.documentElement.dataset.flightFrames || 0)))
    .toBeGreaterThan(Number(frames));
  const moving = await pixels();
  await page.clock.fastForward(1000);
  assert.notEqual(await pixels(), moving);
  // The original procedural sky has no injected star fixed to eight seconds.
  await page.clock.fastForward(7000);
  assert.notEqual(await pixels(), moving);
  const alignedShadow = await shadowPixel();
  assert.ok(
    alignedShadow[0] < 20 &&
      alignedShadow[1] < 20 &&
      alignedShadow[2] < 25 &&
      alignedShadow[3] === 255,
    `Aligned star leaked through the shadow: ${alignedShadow}`,
  );
  await page.getByRole("button", { name: "Replay launch" }).click();
  await expect(page.locator(".launch")).toBeVisible();
  await page.clock.runFor(600);
  await expect(dialog).not.toBeVisible();
  await page.clock.resume();
  await page.keyboard.press("Escape");
  await expect(page.locator(".launch")).toHaveCount(0);
  const closed = await page.evaluate(() => document.documentElement.dataset.flightFrames);
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.flightFrames), closed);
});

test("flight lens preserves main's procedural starfield outside its feathered disc", {
  timeout: deadline(45_000),
}, async (context) => {
  const { build } = require("esbuild");
  const bundle = await build({
    entryPoints: [path.join(__dirname, "flight-compatibility.ts")],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "flightCompatibility",
    platform: "browser",
  });
  const app = await launchApp(context, { fixture: "empty-board", renderer: "webgl" });
  const page = await boardPage(app);
  const result = await page.evaluate(
    `${bundle.outputFiles[0].text}\nflightCompatibility.compare()`,
  );
  context.diagnostic(JSON.stringify(result));
  assert.ok(result.outside > 1_000_000, "Compare the whole sky over both surfaces and themes");
  assert.equal(result.beforeDelta, 0, `Main's seeded sky changed: ${JSON.stringify(result)}`);
  assert.equal(result.outsideDelta, 0, `Lensing changed outside pixels: ${result.outsideDelta}`);
  assert.ok(result.insideChanges > 1000, "The lens actually changed its local region");
  assert.ok(
    result.lobes.every((value) => value > 5),
    `Source star did not bend: ${result.lobes}`,
  );
  assert.ok(result.shadow[3] === 255 && result.shadow[2] < 25, `Shadow leaked: ${result.shadow}`);
  assert.ok(
    result.boundaryJump <= 5,
    `Finite map revealed a rectangular edge: ${result.boundaryJump}`,
  );
});
