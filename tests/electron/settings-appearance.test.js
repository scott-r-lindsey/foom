const { sizeTileBoard } = require("./tile-fixture.js");
const { evidencePath } = require("../helpers/evidence.js");
const { test } = require("./test-shard.js");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const path = require("node:path");
const {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} = require("node:fs/promises");
const { hostname, tmpdir } = require("node:os");
const { afterEach } = require("node:test");
const { deadline, expect } = require("./test-policy.js");
const {
  assertAccessible,
  boardPage,
  confirmationPage,
  evaluateSettings,
  launchApp,
  openSettingsScreen,
  closeSettingsScreen,
  quitAndWait,
  removeAfterApps,
} = require("./harness.js");

let previousTest;
afterEach((context) => {
  previousTest = context.name;
});

async function themeManifest(catalog, folder) {
  const directory = path.join(catalog, folder);
  await mkdir(directory, { recursive: true });
  return path.join(directory, "theme.json");
}

async function chooseTheme(page, name, label = "Theme") {
  await page.getByRole("button", { name: new RegExp(`^${label} `) }).click();
  await page
    .getByRole("menuitemradio", {
      name: name === "Default" ? /^Default(?: · |$)/ : name,
      exact: true,
    })
    .click();
}

async function expectThemeRejection(scope, entry) {
  const rejection = scope.locator("details.theme-rejections");
  await expect(rejection.locator("summary")).toHaveText("1 file rejected");
  // A scan overlapping an artwork removal can temporarily reject the manifest.
  // Open the disclosure once it contains the expected diagnostic.
  await expect(rejection.getByRole("listitem", { includeHidden: true })).toHaveText(entry);
  await rejection.locator("summary").press("Enter");
  await expect(rejection.getByRole("listitem")).toHaveText(entry);
}

test("Theme menu paints bundled empty artwork before selection and preserves keyboard focus", async (context) => {
  const capture = process.env.FOOM_SCREENSHOTS === "1";
  const app = await launchApp(context, {
    fixture: "empty-board",
    ...(capture && { args: ["--force-device-scale-factor=2"] }),
  });
  const page = await openSettingsScreen(await boardPage(app), "appearance");
  const trigger = page.getByRole("button", { name: /^Theme Default/ });
  await trigger.click();
  const menu = page.getByRole("menu", { name: "Theme" });
  await expect(menu).toBeVisible();
  const rows = menu.getByRole("menuitemradio");
  const previews = await rows.evaluateAll((options) =>
    options.map((row) =>
      Array.from(row.querySelectorAll(".theme-thumbnail"), (node) => {
        const { x, width, height } = node.getBoundingClientRect();
        return { x, width, height };
      }),
    ),
  );
  const x = previews[0][0].x;
  for (const preview of previews) {
    assert.deepEqual(preview, [{ x, width: 48, height: 24 }]);
  }
  const { builtinThemePackages } = require("../../build/shared/builtin-theme-packages.js");
  const sharp = require("sharp");
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  for (const [id, { theme, images }] of Object.entries(builtinThemePackages)) {
    const row = menu.getByRole("menuitemradio", { name: theme.name, exact: true });
    const { url, size } = await row.locator(".theme-thumbnail").evaluate(async (node) => {
      const image = new Image();
      image.src = getComputedStyle(node).backgroundImage.slice(5, -2);
      await image.decode();
      return { url: image.src, size: [image.naturalWidth, image.naturalHeight] };
    });
    assert.deepEqual(size, [96, 48]);
    // Derive the expected ID from the source artwork, independently of both preview maps.
    const source = path.join(__dirname, "../../build/theme-art", id, images.empty.files[0]);
    const expected = hash(await sharp(source).resize(96, 48).png().toBuffer());
    assert.equal(url, `foom-theme://bitmap/${expected}`, theme.name);
    const delivered = await app.evaluate(async ({ net }, src) => {
      const response = await net.fetch(src);
      return [...new Uint8Array(await response.arrayBuffer())];
    }, url);
    assert.equal(hash(Buffer.from(delivered)), expected, theme.name);
    if (id === "counterpoise") {
      // The hanging mobile must keep a visible rod through every row of
      // the center square, even after the menu downsamples the preview.
      const alpha = await sharp(Buffer.from(delivered))
        .resize(24, 24)
        .extractChannel("alpha")
        .raw()
        .toBuffer();
      for (let row = 0; row < 24; row++) {
        assert.ok(
          alpha.subarray(24 * row, 24 * (row + 1)).some((a) => a >= 128),
          `Missing support at row ${row}`,
        );
      }
    }
  }
  await page.keyboard.type("gre");
  await expect(menu.getByRole("menuitemradio", { name: "Greenbar" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  if (capture) {
    await sizeTileBoard(app, page, 1600, 1000);
    await expect
      .poll(() => page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
      .toEqual([1600, 1000, 2]);
    for (const mode of ["Light", "Dark"]) {
      await chooseTheme(page, `Eclipse ${mode}`);
      await page.getByRole("button", { name: `Theme Eclipse ${mode}` }).click();
      await expect(menu).toBeVisible();
      await page.mouse.move(0, 0);
      await page.screenshot({ path: evidencePath(`1587/${mode}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
    }
  }
});

test("appearance switches light and dark, and zoom shortcuts resize the interface", async (context) => {
  const app = await launchApp(context, { fixture: "first-run" });
  const page = await boardPage(app);
  await page.getByRole("button", { name: "Start preflight" }).waitFor();
  // Exercise theme changes after the rows appear, independently of CI startup speed.
  await page.locator('.welcome-noise[data-phase="settled"]').waitFor();
  for (const [colorScheme, surface] of [
    ["light", "rgb(233, 228, 245)"],
    ["dark", "rgb(13, 10, 23)"],
  ]) {
    await page.emulateMedia({ colorScheme });
    await expect
      .poll(
        () =>
          page
            .locator(".welcome-sidebar")
            .evaluateAll((tiles) => tiles.map((tile) => getComputedStyle(tile).backgroundColor)),
        { message: "Row backgrounds must switch with text" },
      )
      .toEqual([surface]);
  }
  await page.emulateMedia({ colorScheme: null });
  const dark = () => page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const background = () =>
    page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

  await chooseTheme(page, "Eclipse Dark");
  // Media emulation from the loop above can linger; wait for the saved source itself.
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("dark");
  await expect.poll(dark).toBe(true);
  await expect.poll(background).toBe("rgb(5, 4, 10)");
  await assertAccessible(page);
  await chooseTheme(page, "Eclipse Light");
  await expect.poll(dark).toBe(false);
  await expect.poll(background).toBe("rgb(243, 240, 250)");

  const zoom = () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .webContents.getZoomFactor(),
    );
  const press = (keyCode, shift) =>
    app.evaluate(
      ({ BrowserWindow }, { keyCode, shift, mac }) => {
        const window = BrowserWindow.getAllWindows().find(
          (window) => window.webContents.getURL() === "app://bundle/index.html",
        );
        window.focus();
        const modifiers = mac ? ["meta"] : ["control", ...(shift ? ["shift"] : [])];
        for (const type of ["keyDown", "keyUp"])
          window.webContents.sendInputEvent({ type, keyCode, modifiers });
      },
      { keyCode, shift, mac: process.platform === "darwin" },
    );
  const size = () =>
    app.evaluate(({ BrowserWindow }) => {
      const { width, height } = BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .getBounds();
      return { width, height };
    });
  const start = await size();
  const grown = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    const bounds = window.getBounds();
    const content = window.getContentBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const [minimumWidth, minimumHeight] = window.getMinimumSize();
    // Native frames don't zoom; the scaled minimum and display constrain the result.
    return {
      width: Math.min(
        Math.max(
          Math.round(content.width * 1.1) + bounds.width - content.width,
          Math.round(minimumWidth * 1.1),
        ),
        area.width,
      ),
      height: Math.min(
        Math.max(
          Math.round(content.height * 1.1) + bounds.height - content.height,
          Math.round(minimumHeight * 1.1),
        ),
        area.height,
      ),
    };
  });
  await press("=", true);
  await expect.poll(zoom).toBeCloseTo(1.1);
  await page.getByText("110%").waitFor();
  // The window grows with the interface while the screen has room.
  await expect.poll(size).toEqual(grown);
  await page.getByRole("button", { name: "Larger" }).click();
  await expect.poll(zoom).toBeCloseTo(1.2);
  await press("0", true);
  await expect.poll(zoom).toBeCloseTo(1);
  await page.getByText("100%").waitFor();
  // And returns to exactly its starting size.
  await expect.poll(size).toEqual(start);
  await assertAccessible(page);
});

test("window size defaults to 60 percent and survives a normal quit and relaunch", async (context) => {
  const profile = await mkdtemp(path.join(tmpdir(), "foom-window-size-"));
  removeAfterApps(context, profile);
  const options = { args: [`--user-data-dir=${profile}`], fixture: "empty-board" };
  const app = await launchApp(context, options);
  const initial = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    const area = screen.getPrimaryDisplay().workAreaSize;
    return { size: window.getSize(), area };
  });
  assert.deepEqual(initial.size, [
    Math.min(initial.area.width, Math.max(900, Math.round(initial.area.width * 0.6))),
    Math.min(initial.area.height, Math.max(640, Math.round(initial.area.height * 0.6))),
  ]);
  await app.evaluate(({ BrowserWindow, screen }) => {
    const area = screen.getPrimaryDisplay().workAreaSize;
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setSize(Math.min(1200, area.width), Math.min(850, area.height));
  });
  const size = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .getSize(),
  );
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));
  assert.deepEqual(JSON.parse(await readFile(path.join(profile, "window-size.json"), "utf8")), {
    width: size[0],
    height: size[1],
  });
  const restored = await launchApp(context, { ...options, fixture: "restored" });
  assert.deepEqual(
    await restored.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/index.html")
        .getSize(),
    ),
    size,
  );
  await quitAndWait(restored, () => restored.evaluate(({ app }) => app.quit()));
});

async function checkInterfaceThemes(context, choices, checkSystemDefault) {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const settings = await openSettingsScreen(page, "appearance");
  for (const [id, name, base, background] of choices) {
    await chooseTheme(settings, name);
    await expect(
      settings.getByRole("button", { name: `Theme ${name}`, exact: true }),
    ).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(() =>
        page.evaluate(async () => (await window.desktop.setupState()).settings.interfaceTheme),
      )
      .toBe(id);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")))
      .toBe(background);
    assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), base);
    assert.equal(
      (
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((window) => window.webContents.getURL() === "app://bundle/index.html")
            .getBackgroundColor(),
        )
      ).toLowerCase(),
      background,
    );
    await expect(
      settings.getByRole("list", { name: "Terminal status previews" }).getByRole("listitem"),
    ).toHaveCount(5);
    const expectedHighlight = {
      "deep-field": "#6cc7ff",
      graphite: "#9fb1c7",
      moonlight: "#2f5fbf",
      machinist: "#b4cde4",
      risograph: "#00669f",
      sumi: "#3d4f63",
      greenbar: "#24589a",
      contour: "#1c6585",
      vectorscope: "#80bfff",
      bathysphere: "#3ddcf5",
      "night-market": "#3ef0ff",

      "clear-margin": "#003d68",
      overture: "#a4d7ff",
      herbarium: "#245478",
      twill: "#83d4fa",
      lido: "#005d86",
      plinth: "#bddaff",
      counterpoise: "#215985",
      nightjar: "#85dfff",
    }[id];
    const colors = await settings.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const preview = document.querySelector(".interface-theme-preview");
      const working = preview.querySelector('[data-state="working"] .board-light');
      const cssColor = (hex) => {
        const node = document.createElement("span");
        node.style.color = hex;
        return node.style.color;
      };
      const accent = root.getPropertyValue("--accent").trim();
      const highlight = root.getPropertyValue("--highlight").trim();
      return {
        accent,
        highlight,
        highlightRgb: cssColor(highlight),
        accentRgb: cssColor(accent),
        working: getComputedStyle(working).backgroundColor,
        inkRgb: cssColor(root.getPropertyValue("--ink").trim()),
      };
    });
    assert.equal(colors.highlight, expectedHighlight ?? colors.accent);
    assert.equal(colors.working, colors.accentRgb);
    assert.equal(
      await page.locator(".wordmark").evaluate((node) => getComputedStyle(node).color),
      colors.inkRgb,
    );
    await assertAccessible(settings);
    await expect(page.locator(".terminal-tile[data-empty=false] .tile-terminal")).toBeVisible();
    await expect(page.locator('.terminal-tile[data-focused="true"]')).toHaveCSS(
      "border-color",
      colors.highlightRgb,
    );
    await assertAccessible(page);
  }
  if (!checkSystemDefault) return;
  await chooseTheme(settings, "Default");
  await expect
    .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
    .toBe("system");
  for (const [colorScheme, expected] of [
    ["dark", "#05040a"],
    ["light", "#f3f0fa"],
  ]) {
    await page.emulateMedia({ colorScheme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")))
      .toBe(expected);
  }
  await page.emulateMedia({ colorScheme: null });
  await chooseTheme(settings, "High Contrast");
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    window.setMinimumSize(0, 0);
    window.setSize(640, 640);
  });
  await assertAccessible(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
}

for (const { label, choices, checkSystemDefault } of [
  {
    label: "Eclipse, High Contrast, Deep Field and Moonlight",
    checkSystemDefault: true,
    choices: [
      ["eclipse-light", "Eclipse Light", "light", "#f3f0fa"],
      ["eclipse-dark", "Eclipse Dark", "dark", "#05040a"],
      ["high-contrast", "High Contrast", "dark", "#000000"],
      ["deep-field", "Deep Field", "dark", "#080f1e"],
      ["moonlight", "Moonlight", "light", "#f5f7fc"],
    ],
  },
  {
    label: "Graphite, Midnight Indigo, Machinist, Risograph and Sumi",
    choices: [
      ["graphite", "Graphite", "dark", "#18181b"],
      ["midnight-indigo", "Midnight Indigo", "dark", "#101027"],
      ["machinist", "Machinist", "dark", "#0e1114"],
      ["risograph", "Risograph", "light", "#f1f1e8"],
      ["sumi", "Sumi", "light", "#f3f3ef"],
    ],
  },
  {
    label: "Greenbar, Contour, Vectorscope, Bathysphere and Night Market",
    choices: [
      ["greenbar", "Greenbar", "light", "#f8f9f5"],
      ["contour", "Contour", "light", "#f1f2e6"],
      ["vectorscope", "Vectorscope", "dark", "#060908"],
      ["bathysphere", "Bathysphere", "dark", "#03161a"],
      ["night-market", "Night Market", "dark", "#0b0714"],
    ],
  },
  {
    label: "Clear Margin, Overture, Herbarium and Twill",
    choices: [
      ["clear-margin", "Clear Margin", "light", "#ffffff"],
      ["overture", "Overture", "dark", "#110c14"],
      ["herbarium", "Herbarium", "light", "#f8f9f1"],
      ["twill", "Twill", "dark", "#0a1223"],
    ],
  },
  {
    label: "Lido, Plinth, Counterpoise and Nightjar",
    choices: [
      ["lido", "Lido", "light", "#effbfc"],
      ["plinth", "Plinth", "dark", "#131513"],
      ["counterpoise", "Counterpoise", "light", "#faf7f6"],
      ["nightjar", "Nightjar", "dark", "#120d23"],
    ],
  },
]) {
  test(`every interface theme applies live to native chrome and passes axe on board and Settings (${label})`, {
    timeout: deadline(55000),
  }, async (context) => {
    await checkInterfaceThemes(context, choices, checkSystemDefault);
  });
}

test("neutral identity badges keep labels and geometry across themes and interface scales", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const basePixelRatio = await page.evaluate(() => window.devicePixelRatio);
  const row = page.locator('.board-row[data-kind="shell"]');
  await expect(row).toBeVisible();
  await row.press("F2");
  await page.getByRole("textbox", { name: "Session name" }).fill("Build helper");
  await page.getByRole("textbox", { name: "Session name" }).press("Enter");
  await expect(row).toHaveAccessibleName(/Build helper · Shell \(.+\)/);
  await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expect(row.locator(".board-agent")).toHaveCount(1);
  await expect(row.locator(".board-agent")).toBeVisible();
  await row.press("F2");
  await expect(page.getByRole("textbox", { name: "Session name", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Session name", exact: true }).press("Escape");
  await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const interfaceScale of [80, 90, 100, 110, 120, 130, 140, 150]) {
      await page.evaluate(
        (interfaceScale) => window.desktop.saveSetup({ interfaceScale }),
        interfaceScale,
      );
      // Saving settings acknowledges main; Chromium applies zoom asynchronously.
      // Observe the renderer's actual zoom before checking geometry or advancing again.
      await expect
        .poll(() => page.evaluate(() => window.devicePixelRatio), {
          message: `${colorScheme} theme at ${interfaceScale}% renderer zoom`,
        })
        .toBeCloseTo((basePixelRatio * interfaceScale) / 100, 5);
      await row.focus();
      await expect(page.getByRole("complementary", { name: "Terminal peek" })).toHaveCount(0);
      await expect(row).toHaveAccessibleName(/Build helper · Shell \(.+\)/);
      const badge = row.locator(".board-agent");
      await expect(badge).toHaveText(">_");
      await expect(badge).toBeVisible();
      await expect
        .poll(
          () =>
            badge.evaluate((element) =>
              Math.max(
                Math.abs(parseFloat(getComputedStyle(element).height) - 20),
                Math.abs(parseFloat(getComputedStyle(element.firstElementChild).height) - 16),
              ),
            ),
          { message: `${colorScheme} badge geometry at ${interfaceScale}%` },
        )
        .toBeLessThan(0.1);
      await expect
        .poll(
          () =>
            badge.evaluate((element) => {
              const style = getComputedStyle(element);
              return (
                element.clientWidth >= element.scrollWidth &&
                style.backgroundColor ===
                  getComputedStyle(document.querySelector(".tile-title .board-agent"))
                    .backgroundColor &&
                style.fontFamily.includes("Geist Mono") &&
                element.querySelectorAll("img, svg").length === 0
              );
            }),
          { message: `${colorScheme} badge layout and styling at ${interfaceScale}%` },
        )
        .toBe(true);
      if (process.env.FOOM_SCREENSHOTS && [80, 100, 150].includes(interfaceScale))
        await page.screenshot({
          path: evidencePath(
            path.join(__dirname, `../../test-results/badges-${colorScheme}-${interfaceScale}.png`),
          ),
        });
    }
  }
  await page.evaluate(() => window.desktop.saveSetup({ interfaceScale: 100 }));
  await assertAccessible(page);
});

test("Appearance refuses a custom palette changed after it was offered", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-theme-selection-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "empty-board", home: root });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "appearance");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const { base, colors } = interfaceThemes["eclipse-dark"];
  const file = await themeManifest(path.join(root, ".foom/config/themes"), "review");
  const original = { kind: "theme", name: "Review palette", base, colors };
  await writeFile(file, JSON.stringify(original));
  await page.getByRole("button", { name: /^Theme / }).click();
  const choice = page.getByRole("menuitemradio", { name: original.name, exact: true });
  await expect(choice).toBeVisible();
  const before = await page.evaluate(
    async () => (await window.desktop.setupState()).settings.interfaceTheme,
  );
  // Change the bytes inside the save, after the renderer has chosen the offered palette.
  await app.evaluate(
    ({ app }, { file, weakened }) => {
      const load = process
        .getBuiltinModule("node:module")
        .createRequire(app.getAppPath() + "/package.json");
      const { writeFile } = process.getBuiltinModule("node:fs/promises");
      const { ConfigService } = load("./build/main/config/service.js");
      const write = ConfigService.prototype.write;
      ConfigService.prototype.write = async function (patch, ...args) {
        if (patch.interfaceTheme === "user:review") {
          ConfigService.prototype.write = write;
          await writeFile(file, weakened);
        }
        return write.call(this, patch, ...args);
      };
    },
    {
      file,
      weakened: JSON.stringify({ ...original, colors: { ...colors, attention: colors.ink } }),
    },
  );
  await choice.click();
  await expect(
    page
      .getByText("The theme changed. Choose it again after the theme list refreshes.", {
        exact: true,
      })
      .first(),
  ).toBeVisible();
  assert.equal(
    await page.evaluate(async () => (await window.desktop.setupState()).settings.interfaceTheme),
    before,
  );
  const settings = JSON.parse(
    await readFile(path.join(root, ".foom/config/settings.json"), "utf8"),
  );
  assert.notEqual(settings.interfaceTheme, "user:review");
});

test("a live theme disappears while its folder contains an unused hard link", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-theme-links-"));
  removeAfterApps(context, home);
  const app = await launchApp(context, { fixture: "empty-board", home });
  const page = await boardPage(app);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const manifest = await themeManifest(path.join(home, ".foom/config/themes"), "gallery");
  await writeFile(manifest, JSON.stringify({ kind: "theme", ...interfaceThemes["eclipse-dark"] }));
  const catalog = () => page.evaluate(async () => (await window.desktop.setupState()).themes);
  const visible = async () => (await catalog()).interface.some(({ id }) => id === "user:gallery");
  await expect.poll(visible).toBe(true);

  const source = path.join(home, "outside.png");
  const unused = path.join(path.dirname(manifest), "unused.png");
  await writeFile(source, "");
  await link(source, unused);
  await expect
    .poll(async () => (await catalog()).errors)
    .toMatchObject([{ file: "gallery/unused.png", path: "$", reason: "unsafe-file" }]);
  assert.equal(await visible(), false);

  await rm(unused);
  await expect.poll(visible).toBe(true);
});

test("the theme catalog recovers live after a startup config error", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-theme-repair-"));
  removeAfterApps(context, home);
  const config = path.join(home, ".foom/config");
  const themes = path.join(config, "themes");
  await mkdir(config, { recursive: true });
  await writeFile(themes, "Invalid catalog");
  const app = await launchApp(context, { fixture: "empty-board", home });
  const page = await boardPage(app);
  const catalog = () => page.evaluate(async () => (await window.desktop.setupState()).themes);
  expect((await catalog()).errors).toMatchObject([{ kind: "theme", folder: true }]);

  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  await rm(themes);
  const manifest = await themeManifest(themes, "recovered");
  await writeFile(manifest, JSON.stringify({ kind: "theme", ...interfaceThemes["eclipse-dark"] }));
  await expect
    .poll(async () => (await catalog()).interface.map(({ id }) => id))
    .toEqual(["user:recovered"]);
  await rm(manifest);
  await expect.poll(async () => (await catalog()).interface).toEqual([]);
});

test("custom theme files appear live, update selected colors and retain rejected edits", {
  timeout: deadline(45000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-custom-theme-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "empty-board", home: root });
  const board = await boardPage(app);
  const page = await openSettingsScreen(board, "appearance");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const { terminalThemes, ansiNames } = require("../../build/shared/terminal-themes.js");
  const file = await themeManifest(path.join(root, ".foom/config/themes"), "custom");
  const palette = interfaceThemes["eclipse-dark"];
  const theme = { kind: "theme", name: "Live custom", base: palette.base, colors: palette.colors };
  await writeFile(file, JSON.stringify(theme));
  await chooseTheme(page, "Live custom");
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.interfaceTheme),
    )
    .toBe("user:custom");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")))
    .toBe(palette.colors.bg);
  theme.colors = interfaceThemes.graphite.colors;
  await writeFile(file, JSON.stringify(theme));
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")))
    .toBe(theme.colors.bg);
  await writeFile(
    file,
    JSON.stringify({ ...theme, colors: { ...theme.colors, accent: "url(https://example.org)" } }),
  );
  await expectThemeRejection(page, "custom/theme.json $.colors.accent · not-a-color");
  assert.equal(
    await page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")),
    theme.colors.bg,
  );
  assert.equal(
    await page.evaluate(async () => (await window.desktop.setupState()).settings.interfaceTheme),
    "user:custom",
  );
  const themeCatalog = path.dirname(path.dirname(file));
  const overflow = Array.from({ length: 50 }, (_, index) =>
    path.join(themeCatalog, `overflow-${index}`),
  );
  await Promise.all(overflow.map((folder) => mkdir(folder)));
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const themes = await window.desktop.listThemes();
        const config = await window.desktop.configStatus();
        return { interface: themes.interface, errors: themes.errors, rejected: config.rejected };
      }),
    )
    .toEqual({
      interface: [],
      errors: [
        { kind: "theme", file: "(folder)", path: "$", reason: "too-many-themes", folder: true },
      ],
      rejected: [{ file: "themes", reason: "$: too-many-themes" }],
    });
  await Promise.all(overflow.map((folder) => rm(folder, { recursive: true })));
  await writeFile(file, JSON.stringify(theme));
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--bg")))
    .toBe(theme.colors.bg);
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  const terminal = terminalThemes.dracula;
  const terminalFile = await themeManifest(
    path.join(root, ".foom/config/terminal-themes"),
    "custom",
  );
  const terminalTheme = {
    kind: "terminal-theme",
    name: "Live terminal",
    background: terminal.background,
    foreground: terminal.foreground,
    cursor: terminal.cursor,
    ansi: ansiNames.map((key) => terminal[key]),
  };
  await writeFile(terminalFile, JSON.stringify(terminalTheme));
  await chooseTheme(page, "Live terminal", "Colors");
  const choicesBounds = await page.locator(".terminal-theme-picker-column").boundingBox();
  const previewBounds = await page.getByLabel("Terminal theme preview").boundingBox();
  assert.ok(choicesBounds && previewBounds);
  assert.ok(previewBounds.x > choicesBounds.x, "terminal preview stays beside the picker");
  assert.ok(
    Math.abs(previewBounds.y - choicesBounds.y) < 2,
    "preview and picker share the top row",
  );
  await expect(page.getByLabel("Terminal theme preview")).toHaveCSS(
    "background-color",
    "rgb(40, 42, 54)",
  );
  const selection = page.getByLabel("Terminal theme preview").getByText("Selected text");
  await expect(selection).toHaveCSS("background-color", "rgb(98, 114, 164)");
  await writeFile(
    terminalFile,
    JSON.stringify({ ...terminalTheme, background: "#101010", selection: "#345678" }),
  );
  await expect(page.getByLabel("Terminal theme preview")).toHaveCSS(
    "background-color",
    "rgb(16, 16, 16)",
  );
  await expect(selection).toHaveCSS("background-color", "rgb(52, 86, 120)");
  await expect
    .poll(() =>
      board.evaluate(() =>
        document.documentElement.style.getPropertyValue("--terminal-background"),
      ),
    )
    .toBe("#101010");
  await writeFile(terminalFile, "{");
  await expectThemeRejection(
    page.locator(".terminal-theme-picker-column"),
    "custom/theme.json $ · malformed-json",
  );
  await expect(page.getByLabel("Terminal theme preview")).toHaveCSS(
    "background-color",
    "rgb(16, 16, 16)",
  );
  await page.screenshot({
    path: evidencePath("custom-theme.png"),
  });
});

test("Appearance shows palette and bitmap warnings only in each theme disclosure", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-theme-warnings-"));
  removeAfterApps(context, home);
  const capture = process.env.FOOM_SCREENSHOTS === "1";
  const app = await launchApp(context, {
    fixture: "empty-board",
    home,
    ...(capture && { args: ["--force-device-scale-factor=2"] }),
  });
  const board = await boardPage(app);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const sharp = require("sharp");
  const themes = path.join(home, ".foom/config/themes");
  const modes = [
    ["light", "Daybreak"],
    ["dark", "Nightfall"],
  ];
  const themeText = (base, name, bitmap) =>
    JSON.stringify({
      version: 2,
      name,
      base,
      colors: { ...interfaceThemes[`eclipse-${base}`].colors, line: "#402600", hole: "#100f15" },
      images: { empty: { file: bitmap, opacity: 0.15 } },
    });
  const flatFile = path.join(themes, "legacy.json");
  const flatTheme = themeText("dark", "Legacy flat", "room.png");
  await writeFile(flatFile, flatTheme);
  const darkFile = await themeManifest(themes, "dark");
  await sharp({
    create: { width: 16, height: 16, channels: 3, background: "#000000" },
  })
    .png()
    .toFile(path.join(path.dirname(darkFile), "unflagged.png"));
  for (const [base, name] of modes) {
    const manifest = await themeManifest(themes, base);
    const { colors } = interfaceThemes[`eclipse-${base}`];
    await sharp({
      create: { width: 16, height: 16, channels: 3, background: colors.attention },
    })
      .png()
      .toFile(path.join(path.dirname(manifest), "room.png"));
    await writeFile(manifest, themeText(base, name, "room.png"));
  }

  const page = await openSettingsScreen(board, "appearance");
  if (capture) await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(2);
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const sections = settings.getByRole("navigation", { name: "Settings sections" });
  await sections.getByRole("button", { name: "Appearance", exact: true }).click();
  const rejection = settings.locator("details.theme-rejections");
  await expect(rejection.locator("summary")).toHaveText("1 file rejected");
  await rejection.locator("summary").press("Enter");
  await expect(rejection.getByRole("listitem")).toHaveText(
    "legacy.json $ · Theme must be a folder containing theme.json.",
  );
  const initialCatalog = await page.evaluate(() => window.desktop.listThemes());
  assert.equal(
    initialCatalog.interface.some(({ theme }) => theme.name === "Legacy flat"),
    false,
  );
  assert.equal(await readFile(flatFile, "utf8"), flatTheme);
  const disclosures = settings.locator("details.theme-warnings");
  const reasons = settings.getByText(/reserved-color|hole-color|image-status-color/);
  const visibleReasons = reasons.filter({ visible: true });
  for (const [base, name] of modes) {
    await chooseTheme(page, name);
    const row = disclosures.filter({ hasText: name });
    const summary = row.locator("summary");
    await expect(disclosures).toHaveCount(2);
    await expect(summary).toHaveText(`${name} · Applied · 3 warnings`);
    await expect(row.getByRole("list")).toHaveCount(0);
    await expect(reasons.and(settings.locator(":not(.theme-warnings *)"))).toHaveCount(0);
    await expect(visibleReasons).toHaveCount(0);
    await summary.press("Enter");
    const items = row.getByRole("listitem");
    await expect(items).toHaveText([
      `${base}/theme.json $.colors.hole · hole-color`,
      `${base}/theme.json $.colors.line · reserved-color`,
      `${base}/room.png $.images.empty · image-status-color`,
    ]);
    await expect(visibleReasons).toHaveCount(3);
    if (capture) {
      await page.screenshot({
        path: evidencePath(`review-1399/appearance-${base}.png`),
        animations: "disabled",
      });
    }
    await summary.press("Enter");
    await expect(row.getByRole("list")).toHaveCount(0);
    if (base === "light") {
      const lock = path.join(themes, "..", ".foom-settings.lock");
      const fixtureLock = path.join(home, "busy-settings-lock");
      await writeFile(
        fixtureLock,
        JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          start: null,
          token: "busy-settings-fixture",
          timestamp: Date.now(),
        }),
      );
      // The first selection can publish its palette before releasing its lock.
      // Acquire the fixture lock exclusively so that release cannot remove it.
      await expect
        .poll(async () => {
          try {
            await link(fixtureLock, lock);
            return true;
          } catch (error) {
            if (error.code !== "EEXIST") throw error;
            return false;
          }
        })
        .toBe(true);
      const observed = await settings.evaluateHandle((region) => {
        const applied = new Set();
        const read = () => {
          for (const row of region.querySelectorAll(".theme-warnings > summary")) {
            if (row.textContent.includes(" · Applied · ")) applied.add(row.textContent);
          }
        };
        const observer = new MutationObserver(read);
        observer.observe(region, { subtree: true, childList: true, characterData: true });
        read();
        return { applied, observer };
      });
      try {
        await chooseTheme(page, "Nightfall");
        const failure = page.getByRole("dialog", { name: "Action failed" });
        await expect(failure.getByRole("alert")).toHaveText("Settings are busy; try again.");
        assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), "light");
        assert.deepEqual(await observed.evaluate(({ applied }) => [...applied]), [
          "Daybreak · Applied · 3 warnings",
        ]);
        await expect(settings.getByRole("button", { name: "Theme Daybreak" })).toBeVisible();
        await failure.getByRole("button", { name: "Dismiss", exact: true }).click();
      } finally {
        await observed.evaluate(({ observer }) => observer.disconnect());
        await observed.dispose();
        await rm(lock);
      }
    }
  }

  await rm(flatFile);
  await expect(rejection).toHaveCount(0);
  const catalog = () => page.evaluate(() => window.desktop.listThemes());
  const pending = () => page.evaluate(async () => (await window.desktop.configStatus()).pending);
  const darkRow = disclosures.filter({ hasText: "Nightfall" });
  const expectArtwork = async (previous, warned, available = true) => {
    await expect
      .poll(async () => {
        const themes = await catalog();
        const id = themes.activeBitmaps?.slots.empty?.[0]?.id;
        return {
          artworkChanged: available ? Boolean(id && id !== previous) : id === undefined,
          warned: themes.errors.some(
            ({ file, reason }) => file === "dark/room.png" && reason === "image-status-color",
          ),
        };
      })
      .toEqual({ artworkChanged: true, warned });
    await expect(darkRow.locator("summary")).toHaveText(
      `Nightfall · Applied · ${warned ? 3 : 2} warnings`,
    );
    assert.equal(await pending(), null);
    return (await catalog()).activeBitmaps?.slots.empty?.[0]?.id;
  };
  const original = await expectArtwork(undefined, true);
  await writeFile(darkFile, themeText("dark", "Nightfall", "unflagged.png"));
  const replacement = await expectArtwork(original, false);
  await writeFile(darkFile, themeText("dark", "Nightfall", "room.png"));
  const restored = await expectArtwork(replacement, true);
  const missingArtwork = JSON.parse(themeText("dark", "Nightfall", "missing.png"));
  missingArtwork.images.sidebar = { file: "other-missing.png" };
  await writeFile(darkFile, JSON.stringify(missingArtwork));
  await expect(rejection.locator("summary")).toHaveText("2 files rejected");
  await rejection.locator("summary").press("Enter");
  await expect(rejection.getByRole("listitem")).toHaveText([
    "dark/missing.png $.images.empty · image-unavailable",
    "dark/other-missing.png $.images.sidebar · image-unavailable",
  ]);
  await expectArtwork(restored, false, false);

  for (const name of await sections.getByRole("button").allTextContents()) {
    if (name === "Appearance") continue;
    await sections.getByRole("button", { name, exact: true }).click();
    await expect(
      settings.getByText(/\d+ warnings|reserved-color|hole-color|image-status-color/),
    ).toHaveCount(0);
  }
});

test("Appearance retains known artwork warnings when a theme is deselected", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-inactive-artwork-"));
  removeAfterApps(context, home);
  const app = await launchApp(context, { fixture: "empty-board", home });
  const board = await boardPage(app);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const sharp = require("sharp");
  const themes = path.join(home, ".foom/config/themes");
  const theme = interfaceThemes["eclipse-dark"];
  await mkdir(path.join(themes, "illustrated"), { recursive: true });
  const image = path.join(themes, "illustrated", "board.png");
  const png = (background) =>
    sharp({ create: { width: 16, height: 16, channels: 3, background } })
      .png()
      .toBuffer();
  await writeFile(image, await png(theme.colors.attention));
  const file = path.join(themes, "illustrated", "theme.json");
  const text = JSON.stringify({
    ...theme,
    name: "Illustrated",
    version: 2,
    images: { empty: { file: "board.png", opacity: 0.15 } },
  });
  await writeFile(file, text);

  const page = await openSettingsScreen(board, "appearance");
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Appearance", exact: true }).click();
  const row = settings.locator("details.theme-warnings").filter({ hasText: "Illustrated" });
  const summary = row.locator("summary");
  const catalog = () => page.evaluate(() => window.desktop.listThemes());
  await chooseTheme(page, "Illustrated");
  await expect(summary).toHaveText("Illustrated · Applied · 1 warning");
  await chooseTheme(page, "Eclipse Dark");
  await expect.poll(async () => (await catalog()).activeInterfaceTheme).toBeUndefined();
  await expect(summary).toHaveText("Illustrated · 1 warning");
  assert.equal((await catalog()).activeBitmaps, undefined);
  await summary.press("Enter");
  await expect(row.getByRole("listitem")).toHaveText(
    "illustrated/board.png $.images.empty · image-status-color",
  );

  await writeFile(file, "{");
  await rm(image);
  await expectThemeRejection(settings, "illustrated/theme.json $ · malformed-json");
  await expect(row).toHaveCount(0);
  assert.deepEqual(
    (await catalog()).errors
      .filter(({ file }) => file.startsWith("illustrated/"))
      .map(({ reason }) => reason),
    ["malformed-json"],
  );

  await writeFile(image, await png("#000000"));
  await writeFile(file, text);
  await expect(settings.locator("details.theme-rejections")).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await chooseTheme(page, "Illustrated");
  await expect.poll(async () => (await catalog()).activeInterfaceTheme).toBe("user:illustrated");
  await expect(row).toHaveCount(0);

  await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "empty");
  await rm(image);
  const rejections = settings.locator("details.theme-rejections");
  const rejectionItems = rejections.getByRole("listitem");
  await expectThemeRejection(settings, "illustrated/board.png $.images.empty · image-unavailable");
  await writeFile(file, "{");
  await expect(rejectionItems).toHaveText([
    "illustrated/theme.json $ · malformed-json",
    "illustrated/board.png $.images.empty · image-unavailable",
  ]);
  await expect(rejections.locator("summary")).toHaveText("2 files rejected");
  await writeFile(image, await png("#000000"));
  await expect(rejectionItems).toHaveText(["illustrated/theme.json $ · malformed-json"]);
  await expect(rejections.locator("summary")).toHaveText("1 file rejected");
  await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "empty");
  assert.ok((await catalog()).activeBitmaps?.slots.empty?.[0]?.id);
});

test("Appearance keeps applied theme warnings visible and counts truncated details", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-theme-warning-limit-"));
  removeAfterApps(context, home);
  const app = await launchApp(context, { fixture: "empty-board", home });
  const board = await boardPage(app);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const { parseThemeFile } = require("../../build/shared/theme-files.js");
  const themes = path.join(home, ".foom/config/themes");
  const dark = "#402600";
  const light = "#ffb23e";
  const darkTokens = [
    "bg",
    "surface",
    "line",
    "hole",
    "attention",
    "accent-deep",
    "highlight-deep",
    "failed",
    "done",
    "badge-label-fill",
    "badge-fill",
  ];
  const base = interfaceThemes["eclipse-dark"];
  const gradient = (positions) => ({
    bg: dark,
    gradient: { angle: 0, stops: positions.map((percent) => [dark, percent]) },
  });
  const text = JSON.stringify({
    ...base,
    version: 2,
    name: "Many Warnings",
    colors: Object.fromEntries(
      Object.keys(base.colors).map((token) => [token, darkTokens.includes(token) ? dark : light]),
    ),
    areas: {
      sidebar: gradient([0, 30, 60, 100]),
      tiles: {},
      panels: {},
      dialogs: {},
      menus: {},
      titlebar: {},
      "tile-headers": {},
      board: gradient([0, 50, 100]),
      badges: {},
    },
  });
  const warnings = parseThemeFile(text, "theme").warnings;
  assert.equal(warnings.length, 227);
  await writeFile(await themeManifest(themes, "warned"), text);
  const page = await openSettingsScreen(board, "appearance");
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Appearance", exact: true }).click();
  const row = settings.locator("details.theme-warnings").filter({ hasText: "Many Warnings" });
  const summary = row.locator("summary");
  await expect(summary).toHaveText("Many Warnings · 227 warnings");
  await chooseTheme(page, "Many Warnings");

  for (let index = 0; index < 112; index++)
    await writeFile(path.join(themes, `bad-${String(index)}.json`), "{");
  const rejected = settings.locator("details.theme-rejections");
  const rejectedSummary = rejected.locator("summary");
  await expect(rejectedSummary).toHaveText("112 files rejected");
  await expect(rejected.getByRole("list")).toHaveCount(0);
  await expect(summary).toHaveText("Many Warnings · Applied · 227 warnings");
  const catalog = await page.evaluate(() => window.desktop.listThemes());
  assert.equal(catalog.errors.length, 212);
  assert.ok(catalog.errors.slice(0, 100).every(({ file }) => file === "warned/theme.json"));
  await rejectedSummary.press("Enter");
  const rejectionItems = rejected.getByRole("listitem");
  await expect(rejectionItems).toHaveCount(101);
  await expect(rejectionItems.first()).toHaveText(
    "bad-0.json $ · Theme must be a folder containing theme.json.",
  );
  await expect(rejectionItems.last()).toHaveText("and 12 more");
  await rejectedSummary.press("Enter");
  await expect(rejected.getByRole("list")).toHaveCount(0);
  await summary.press("Enter");
  const items = row.getByRole("listitem");
  await expect(items).toHaveText([
    ...warnings.slice(0, 100).map(({ path, reason }) => `warned/theme.json ${path} · ${reason}`),
    "and 127 more",
  ]);
  if (process.env.FOOM_SCREENSHOTS === "1") {
    await rejectedSummary.scrollIntoViewIfNeeded();
    await settings.screenshot({
      path: evidencePath("screenshots-1366/appearance-warning-overflow.png"),
      animations: "disabled",
    });
  }

  const truncatedName = "a".repeat(100);
  await writeFile(path.join(themes, `${truncatedName}-1.json`), "{");
  await writeFile(path.join(themes, `${truncatedName}-2.json`), "{");
  await expect(rejectedSummary).toHaveText("114 files rejected");
  await rejectedSummary.press("Enter");
  await expect(rejectionItems.nth(0)).toHaveText(
    `${truncatedName} $ · Theme must be a folder containing theme.json.`,
  );
  await expect(rejectionItems.nth(1)).toHaveText(
    `${truncatedName} $ · Theme must be a folder containing theme.json.`,
  );
  await expect(rejectionItems.last()).toHaveText("and 14 more");

  const { themeDirectoryEntryLimit } = require("../../build/main/theme-directory.js");
  for (let index = (await readdir(themes)).length; index <= themeDirectoryEntryLimit; index++)
    await writeFile(path.join(themes, `unrelated-${String(index)}.tmp`), "");
  await expect(settings.getByText("Themes folder: too many files", { exact: true })).toBeVisible();
  await expect(rejected).toHaveCount(0);
});

test("version 2 themes scope portaled colors, shape and warnings and hold attention edits", {
  timeout: deadline(45000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-v2-theme-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "running-shell", home: root });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const theme = {
    ...interfaceThemes["eclipse-dark"],
    version: 2,
    name: "Personal v2",
    colors: { ...interfaceThemes["eclipse-dark"].colors, ink: "#ffb23e" },
    areas: {
      sidebar: { bg: "#010203", surface: "#010203" },
      tiles: { surface: "#141414" },
      panels: { surface: "#202020" },
      menus: { surface: "#161616" },
    },
    shape: { radius: 0 },
    images: {
      "tile-header": {
        files: ["art.png", { file: "art.png", fit: "cover" }, "alternate.png"],
        opacity: 0.25,
      },
    },
  };
  const file = await themeManifest(path.join(root, ".foom/config/themes"), "personal");
  const sharp = require("sharp");
  const pixels = await sharp({
    create: { width: 8, height: 8, channels: 3, background: "#142039" },
  })
    .png()
    .toBuffer();
  for (const piece of ["art.png", "alternate.png"])
    await writeFile(path.join(path.dirname(file), piece), pixels);
  await writeFile(file, JSON.stringify(theme));
  const settings = await openSettingsScreen(page, "appearance");
  const artwork = page.locator('.tile-title [data-theme-art="tile-header"]').first();
  await page.evaluate(() => {
    globalThis.fixtureThemeRandom = Math.random;
    Math.random = () => 0.5;
  });
  try {
    await chooseTheme(settings, "Personal v2");
    await expect(artwork).toHaveAttribute("data-fit", "cover");
  } finally {
    await page.evaluate(() => {
      Math.random = globalThis.fixtureThemeRandom;
      delete globalThis.fixtureThemeRandom;
    });
  }
  await settings.getByRole("button", { name: "Theme Personal v2", exact: true }).click();
  await expect(settings.locator(".theme-menu-options:popover-open")).toHaveCSS(
    "--surface",
    "#161616",
  );
  await settings.keyboard.press("Escape");
  await expect(page.locator(".sidebar-shell")).toHaveCSS("background-color", "rgb(1, 2, 3)");
  await closeSettingsScreen(settings);
  await expect(page.locator(".tile-title").first()).toHaveCSS("--surface", "#141414");
  await expect(artwork).toHaveCSS("opacity", "0.25");
  const image = await artwork.evaluate((element) => getComputedStyle(element).backgroundImage);
  theme.images["tile-header"].files.shift();
  await writeFile(file, JSON.stringify(theme));
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const state = await window.desktop.setupState();
        return state.themes.activeBitmaps?.slots["tile-header"]?.length;
      }),
    )
    .toBe(2);
  await expect(artwork).toHaveCSS("background-image", image);
  await expect(page.locator(".board-row").first()).toHaveCSS("border-radius", "0px");
  await page.getByRole("button", { name: "Actions for Main checkout", exact: true }).press("Enter");
  await expect(page.locator(".sidebar-panel")).toHaveCSS("--surface", "#202020");
  await expect(page.locator(".sidebar-panel")).toHaveCSS("border-radius", "0px");
  await page.keyboard.press("Escape");
  await page.locator(".wordmark-menu").click();
  await expect(page.locator(".app-menu")).toHaveCSS("--surface", "#161616");
  await page.keyboard.press("Escape");
  // First restore distinct attention; the next edit must newly introduce the warning.
  theme.colors.ink = "#f4efff";
  await writeFile(file, JSON.stringify(theme));
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--ink")))
    .toBe("#f4efff");
  const originalAttention = theme.colors.attention;
  theme.colors.attention = theme.colors.ink;
  theme.images["tile-header"].opacity = 0.5;
  theme.images["tile-header"].anchor = "bottom";
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { ThemeBitmaps } = load("./build/main/themes/bitmaps.js");
    const decode = ThemeBitmaps.prototype.load;
    const { promise, resolve } = Promise.withResolvers();
    globalThis.releaseArtwork = resolve;
    ThemeBitmaps.prototype.load = async function (folder, parsed, ...args) {
      if (parsed.images?.["tile-header"]?.[0]?.opacity === 0.5) {
        ThemeBitmaps.prototype.load = decode;
        await promise;
      }
      return decode.call(this, folder, parsed, ...args);
    };
  });
  const config = await openSettingsScreen(page, "config");
  try {
    await writeFile(file, JSON.stringify(theme));
    await expect(config.getByRole("region", { name: "Change waiting for approval" })).toContainText(
      "needs-you is hard to tell apart",
    );
    await expect(artwork).toHaveCSS("opacity", "0.25");
  } finally {
    await app.evaluate(() => {
      globalThis.releaseArtwork();
      delete globalThis.releaseArtwork;
    });
  }
  assert.equal(
    await page.evaluate(() => document.documentElement.style.getPropertyValue("--attention")),
    "#ffb23e",
  );
  await expect(artwork).toHaveCSS("opacity", "0.5");
  await expect(artwork).toHaveCSS("background-position", "50% 100%");
  await expect(artwork).toHaveCSS("background-image", image);
  await config.getByRole("button", { name: "Keep it on", exact: true }).click();
  // Wait for the write to finish before opening the file on Windows.
  await expect(config.getByRole("region", { name: "Change waiting for approval" })).toHaveCount(0);
  theme.colors.attention = originalAttention;
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), theme);
  await closeSettingsScreen(config);
  await expect(artwork).toHaveCSS("opacity", "0.5");
  await expect(page.locator("html")).toHaveCSS("--attention", originalAttention);
});

test("approved theme colors survive a safe live edit and artwork changes between launches", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-art-restart-"));
  removeAfterApps(context, home);
  const options = { home, args: [`--user-data-dir=${path.join(home, "profile")}`] };
  const app = await launchApp(context, { ...options, fixture: "empty-board" });
  const page = await boardPage(app);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const sharp = require("sharp");
  const base = interfaceThemes["eclipse-dark"];
  const theme = {
    ...base,
    version: 1,
    name: "Approved artwork",
    colors: { ...base.colors },
  };
  const themes = path.join(home, ".foom/config/themes");
  const file = await themeManifest(themes, "art");
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#142039" } })
    .png()
    .toFile(path.join(themes, "art", "art.png"));
  await writeFile(file, JSON.stringify(theme));
  const settings = await openSettingsScreen(page, "appearance");
  await chooseTheme(settings, theme.name);
  await closeSettingsScreen(settings);
  const artwork = '.tile-area [data-theme-art="empty"]';
  await expect(page.locator("html")).toHaveCSS("--attention", theme.colors.attention);
  const config = await openSettingsScreen(page, "config");
  const pending = config.getByRole("region", { name: "Change waiting for approval" });
  theme.colors.attention = base.colors.ink;
  await writeFile(file, JSON.stringify(theme));
  await expect(pending).toContainText("needs-you is hard to tell apart");
  await config.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(pending).toHaveCount(0);
  await closeSettingsScreen(config);
  await expect(page.locator("html")).toHaveCSS("--attention", theme.colors.attention);
  theme.colors.bg = "#000000";
  await writeFile(file, JSON.stringify(theme));
  await expect(page.locator("html")).toHaveCSS("--bg", theme.colors.bg);
  await quitAndWait(app, () => app.evaluate(({ app }) => app.quit()));

  await writeFile(
    file,
    JSON.stringify({ ...theme, version: 2, images: { empty: { file: "art.png", opacity: 0.5 } } }),
  );
  const restored = await launchApp(context, { ...options, fixture: "restored" });
  const board = await boardPage(restored);
  await expect(board.locator("html")).toHaveCSS("--attention", theme.colors.attention);
  await expect(board.locator("html")).toHaveCSS("--bg", theme.colors.bg);
  await expect(board.locator(artwork)).toHaveCSS("opacity", "0.5");
  assert.equal(
    await board.evaluate(async () => (await window.desktop.configStatus()).pending),
    null,
  );
});

test("Terminal cursor settings update an open shell", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const input = page.locator(".xterm-helper-textarea");
  await input.focus();
  const cursor = page.locator(".xterm-focus .xterm-cursor");
  await expect(cursor).toHaveClass(/xterm-cursor-block/);

  const settings = await openSettingsScreen(page, "terminal");
  await settings.getByRole("button", { name: "Cursor style Block", exact: true }).click();
  await settings.getByRole("menuitemradio", { name: "Underline", exact: true }).click();
  await settings.getByRole("checkbox", { name: "Blink cursor", exact: true }).uncheck();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const state = await window.desktop.setupState();
        return [state.settings.terminalCursorStyle, state.settings.terminalCursorBlink];
      }),
    )
    .toEqual(["underline", false]);
  await closeSettingsScreen(settings);

  await input.focus();
  await expect(cursor).toHaveClass(/xterm-cursor-underline/);
  await expect(cursor).not.toHaveClass(/xterm-cursor-blink/);
});

test("saved terminal families do not match bundled interface subsets", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  const settings = await openSettingsScreen(page, "terminal");
  for (const family of ["Crimson Pro", "Oswald", "Chivo Mono"]) {
    await settings.evaluate((terminalFont) => window.desktop.saveSetup({ terminalFont }), family);
    // Chromium serializes single identifiers without quotes in computed styles.
    const first = family.includes(" ") ? `"${family}"` : family;
    const stack = `${first}, "Hack Nerd Font Mono", "Geist Mono", monospace`;
    await expect(page.locator(".xterm-rows")).toHaveCSS("font-family", stack);
    await expect(settings.getByLabel("Terminal theme preview")).toHaveCSS("font-family", stack);
    // FontFaceSet returns web faces only, regardless of locally installed fonts.
    for (const surface of [page, settings]) {
      const matches = await surface.evaluate(async (name) => {
        const faces = await document.fonts.load(`14px "${name}"`, "W");
        return faces.map((face) => face.family);
      }, family);
      assert.deepEqual(matches, [], `${family} must resolve locally or fall back to Hack`);
    }
  }
  await closeSettingsScreen(settings);
});

test("terminal font picker updates open shells and config shells and refits their grids", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await sizeTileBoard(app, page, 2400);
  await page.getByRole("button", { name: "Tile 1 menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Split terminal left", exact: true }).click();
  await page.evaluate(() => window.desktop.sidebarCommand({ kind: "config-launch", run: "shell" }));
  await page.locator(".config-dock .board-row").press("Enter");
  await expect(page.locator(".xterm-rows:visible")).toHaveCount(2);
  await expect(page.locator(".xterm-helper-textarea").last()).toBeFocused();
  const ids = await page.evaluate(async () =>
    (await window.desktop.workspace()).terminals.map((entry) => entry.id),
  );
  assert.equal(ids.length, 2);
  await app.evaluate(({ app, ipcMain }) => {
    global.fontResizes = [];
    ipcMain.on("terminal:resize", (_event, id, cols, rows) =>
      global.fontResizes.push({ id, cols, rows }),
    );
    // OS enumeration may legitimately return [] (including after its bounded
    // PowerShell timeout). Exercise font changes with a font bundled on every OS.
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    // Keep enumeration pending until Terminal has mounted. Typing before this
    // reply used to leave Geist present but inactive when it arrived later.
    global.fontList = new Promise((resolve) => {
      global.releaseFontList = resolve;
    });
    // Inject at the main-owned catalog so the real subscription/projection is exercised.
    load("./build/main/fonts/terminal-fonts.js").listTerminalFonts = () => global.fontList;
  });
  await app.evaluate(() => {
    global.fontResizes = [];
  });
  let settings = await openSettingsScreen(page, "terminal");
  const picker = settings.getByRole("button", { name: /^Terminal font (?!size)/ });
  const family = "Geist Mono";
  // Section markup precedes the effect that moves focus to its heading, and
  // families arrive over IPC independently. Both must be ready before typing.
  await expect(settings.getByRole("heading", { name: "Terminal", exact: true })).toBeFocused();
  const option = settings.getByRole("menuitemradio", {
    name: family,
    exact: true,
    includeHidden: true,
  });
  await expect(option).toHaveCount(0);
  await app.evaluate(() => global.releaseFontList(["Geist Mono"]));
  await expect(option).toHaveCount(1);
  await picker.focus();
  await settings.keyboard.type("Geist");
  await expect(settings.getByRole("menuitemradio", { name: family, exact: true })).toBeFocused();
  await settings.keyboard.press("Enter");
  const sizePicker = settings.getByRole("button", { name: /^Terminal font size / });
  await sizePicker.focus();
  await settings.keyboard.type("24");
  await expect(settings.getByRole("menuitemradio", { name: "24 px", exact: true })).toBeFocused();
  await settings.keyboard.press("Enter");
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.terminalFontSize),
    )
    .toBe(24);
  const stack = `"${family}", "Hack Nerd Font Mono", "Geist Mono", monospace`;
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.terminalFont),
    )
    .toBe(family);
  await expect(settings.getByLabel("Terminal theme preview")).toHaveCSS("font-family", stack);
  await closeSettingsScreen(settings);
  for (const rows of await page.locator(".xterm-rows").all())
    await expect(rows).toHaveCSS("font-family", stack);
  await expect
    .poll(() =>
      app.evaluate(() =>
        [
          ...new Set(
            global.fontResizes
              .filter((entry) => entry.cols > 0 && entry.rows > 0)
              .map((entry) => entry.id),
          ),
        ].sort(),
      ),
    )
    .toEqual(ids.sort());
  settings = await openSettingsScreen(page, "terminal");
  const rebuiltPicker = settings.getByRole("button", { name: /^Terminal font (?!size)/ });
  await expect(rebuiltPicker).toHaveText(`${family}⌄`);
  await rebuiltPicker.click();
  await settings
    .getByRole("menuitemradio", { name: "Hack Nerd Font Mono (bundled)", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.terminalFont),
    )
    .toBe("Hack Nerd Font Mono");
  await closeSettingsScreen(settings);
  for (const rows of await page.locator(".xterm-rows").all())
    await expect(rows).toHaveCSS("font-family", '"Hack Nerd Font Mono", "Geist Mono", monospace');
});

test("interface zoom follows the shared setting in every window", async (context) => {
  const app = await launchApp(context, { fixture: "empty-board" });
  const first = await boardPage(app);
  await first.evaluate(() => window.desktop.appMenu.execute("new-window"));
  await expect
    .poll(() => app.windows().filter((page) => page.url() === "app://bundle/index.html").length)
    .toBe(2);
  const second = app
    .windows()
    .find((page) => page !== first && page.url() === "app://bundle/index.html");
  const zoomButton = (page, scale) =>
    page.getByRole("button", {
      name: scale === 100 ? "Zoom 100%" : `Zoom ${scale}%, reset to 100%`,
      exact: true,
    });
  await expect(zoomButton(second, 100)).toBeVisible();
  await first.getByRole("button", { name: "Zoom in", exact: true }).click();
  const assertScale = async (scale) => {
    for (const page of [first, second]) {
      await expect(zoomButton(page, scale)).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.desktop.setupState()).settings.interfaceScale),
        )
        .toBe(scale);
    }
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .filter((window) => window.webContents.getURL() === "app://bundle/index.html")
            .map((window) => window.webContents.getZoomFactor()),
        ),
      )
      .toEqual([scale / 100, scale / 100]);
  };
  await assertScale(110);
  await second.evaluate(() => window.desktop.appMenu.execute("zoom-in"));
  await assertScale(120);
  await zoomButton(first, 120).click();
  await assertScale(100);
});

test("Default themes follow native appearance live and Settings theme menus share the config launcher", async (context) => {
  const app = await launchApp(context, { fixture: "running-shell" });
  const page = await boardPage(app);
  await app.evaluate(({ BrowserWindow }) => {
    const board = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "app://bundle/index.html",
    );
    board.setSize(1200, 900);
  });
  for (const [mode, bg] of [
    ["light", "rgb(243, 240, 250)"],
    ["dark", "rgb(5, 4, 10)"],
  ]) {
    // Preference previews can settle before their serialized save applies the native source.
    // Finish those writes before simulating the next OS update.
    let view = await openSettingsScreen(page, "appearance");
    const saved = await view.evaluate(() => window.desktop.saveSetup({}));
    assert.equal(saved.settings.interfaceTheme, "follow");
    assert.equal(saved.settings.terminalTheme, "follow");
    // Simulate the native OS appearance update, including Chromium media and host palettes.
    // No settings save occurs: both choices must remain Default across the change.
    await app.evaluate(({ nativeTheme }, mode) => {
      nativeTheme.themeSource = mode;
    }, mode);
    await expect(
      page.locator(".terminal-tile[data-empty=false] .xterm-scrollable-element"),
    ).toHaveCSS("background-color", bg);
    await expect(page.locator("html")).toHaveCSS("background-color", bg);
    const settings = await page.evaluate(async () => (await window.desktop.setupState()).settings);
    assert.equal(settings.interfaceTheme, "follow");
    assert.equal(settings.terminalTheme, "follow");
    assert.equal(Object.hasOwn(settings, "colorMode"), false);
    await expect(view.getByRole("button", { name: "Themes", exact: true })).toHaveCount(0);
    await expect(
      view.getByRole("button", {
        name: `Theme Default · Eclipse ${mode === "dark" ? "Dark" : "Light"}`,
        exact: true,
      }),
    ).toBeVisible();
    await view.getByRole("button", { name: /^Theme Default · Eclipse / }).click();
    await expect(view.getByRole("menuitemradio", { name: /^Default · Eclipse / })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await assertAccessible(view);
    await view.screenshot({ path: evidencePath(`screenshots-878/appearance-${mode}.png`) });
    await view.keyboard.press("Escape");
    await expect(view.getByRole("region", { name: "Settings", exact: true })).toBeVisible();
    await expect(view.locator(".interface-theme-picker-column > .custom-theme-hint")).toBeVisible();
    await view.screenshot({ path: evidencePath(`screenshots-878/appearance-${mode}-closed.png`) });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
        .setSize(900, 640);
    });
    const pickerBox = await view
      .locator(".interface-theme-picker-column .theme-menu")
      .boundingBox();
    const hintBox = await view
      .locator(".interface-theme-picker-column > .custom-theme-hint")
      .boundingBox();
    assert.ok(pickerBox && hintBox && hintBox.y >= pickerBox.y + pickerBox.height);
    assert.ok(hintBox.y + hintBox.height <= (await view.evaluate(() => innerHeight)));
    await view.screenshot({
      path: evidencePath(`screenshots-878/appearance-${mode}-closed-default-size.png`),
    });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://bundle/settings.html")
        .setSize(1200, 900);
    });

    await view.getByRole("button", { name: "config agent", exact: true }).click();
    await expect(page.locator(".sidebar-panel:not(.session-panel-preview)")).toContainText(
      "Foom config",
    );
    await page.keyboard.press("Escape");
    view = await openSettingsScreen(page, "terminal");
    await expect(view.getByLabel("Terminal theme preview")).toHaveCSS("background-color", bg);
    await expect(view.getByLabel("Terminal theme preview").locator("[title]")).toHaveCount(16);
    await expect(
      view.getByRole("button", {
        name: `Colors Default · Foom ${mode === "dark" ? "Dark" : "Light"}`,
        exact: true,
      }),
    ).toBeVisible();
    await assertAccessible(view);
    await view.screenshot({ path: evidencePath(`screenshots-878/terminal-${mode}.png`) });
    await view.getByRole("button", { name: /^Colors Default/ }).click();
    await expect(
      view.getByRole("menuitemradio", {
        name: `Default · Foom ${mode === "dark" ? "Dark" : "Light"}`,
        exact: true,
      }),
    ).toHaveAttribute("aria-checked", "true");
    if (mode === "dark")
      await view.screenshot({
        path: evidencePath("screenshots-878/terminal-dark-colors-open.png"),
      });
    await view.keyboard.press("Escape");
    await chooseTheme(view, "Dracula", "Colors");
    await expect(view.getByLabel("Terminal theme preview")).toHaveCSS(
      "background-color",
      "rgb(40, 42, 54)",
    );
    await closeSettingsScreen(view);
    await expect(
      page.locator(".terminal-tile[data-empty=false] .xterm-scrollable-element"),
    ).toHaveCSS("background-color", "rgb(40, 42, 54)");
    view = await openSettingsScreen(page, "terminal");
    await chooseTheme(view, "Default", "Colors");
    await view.getByRole("button", { name: "config agent", exact: true }).click();
    await expect(page.locator(".sidebar-panel:not(.session-panel-preview)")).toContainText(
      "Foom config",
    );
    await page.keyboard.press("Escape");
    await closeSettingsScreen(view);
  }
  const view = await openSettingsScreen(page, "terminal");
  await view.getByRole("button", { name: /^Colors Default/ }).click();
  for (const base of ["light", "dark"]) {
    await view.evaluate(
      (base) => window.desktop.saveSetup({ interfaceTheme: `eclipse-${base}` }),
      base,
    );
    const name = `Default · Foom ${base === "dark" ? "Dark" : "Light"}`;
    await expect(view.getByRole("button", { name: `Colors ${name}`, exact: true })).toBeVisible();
    await expect(view.getByRole("menuitemradio", { name, exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  }
  await view.keyboard.press("Escape");
  await expect(
    view.getByRole("button", { name: "Colors Default · Foom Dark", exact: true }),
  ).toBeFocused();
});

test("first-run rail shares the Theme menu and saves its live selection", async (context) => {
  const app = await launchApp(context, { fixture: "first-run" });
  const page = await boardPage(app);
  await page.getByRole("button", { name: "Start preflight", exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === "app://bundle/index.html")
      .setSize(1200, 900);
  });
  await expect
    .poll(() =>
      page.locator(".preflight-rail").evaluate((rail) => rail.scrollWidth - rail.clientWidth),
    )
    .toBe(0);
  const plain = page.getByRole("radio", { name: "Plain", exact: true });
  await plain.click();
  await expect
    .poll(() => page.evaluate(async () => (await window.desktop.setupState()).settings.panelColor))
    .toBe("plain");
  await expect(plain).toBeChecked();
  await assert.rejects(page.evaluate(() => window.desktop.saveSetup({ panelColor: "invalid" })));
  assert.equal(
    await page.evaluate(async () => (await window.desktop.setupState()).settings.panelColor),
    "plain",
  );
  await page.getByRole("button", { name: /^Theme / }).focus();
  await page.keyboard.type("Moon");
  await expect(page.getByRole("menuitemradio", { name: "Moonlight", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect
    .poll(() =>
      page.evaluate(async () => (await window.desktop.setupState()).settings.interfaceTheme),
    )
    .toBe("moonlight");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  // A fixed base controls Chromium media, not the OS appearance Default will use.
  await page.getByRole("button", { name: "Theme Moonlight", exact: true }).click();
  await expect(page.getByRole("menuitemradio", { name: "Default", exact: true })).toBeVisible();
  await page.getByRole("menuitemradio", { name: "Default", exact: true }).click();
  await expect
    .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
    .toBe("system");
  // Electron can discover the OS preference after startup. Sample it after restoring
  // system appearance, rather than assuming the launch-time value remains current.
  const systemDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
  await expect(page.locator("html")).toHaveCSS("color-scheme", systemDark ? "dark" : "light");
  // Force the opposite base and verify that Default remains unqualified there too.
  await chooseTheme(page, systemDark ? "Eclipse Light" : "Eclipse Dark");
  await page.getByRole("button", { name: /^Theme Eclipse / }).click();
  await expect(page.getByRole("menuitemradio", { name: "Default", exact: true })).toBeVisible();
  await page.getByRole("menuitemradio", { name: "Default", exact: true }).click();
  // Config publishes the choice before its baseline write and final setup apply.
  // Drain the serialized save queue before overriding nativeTheme: that final
  // apply would otherwise reset the test's forced source back to system.
  const saved = await page.evaluate(() => window.desktop.saveSetup({}));
  assert.equal(saved.settings.interfaceTheme, "follow");
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), "system");
  await expect(page.locator("html")).toHaveCSS("color-scheme", systemDark ? "dark" : "light");
  // The main-process save barrier does not drain renderer IPC or React updates.
  // Observe Default in the picker too before simulating the next native change.
  await expect(
    page.getByRole("button", {
      name: `Theme Default · Eclipse ${systemDark ? "Dark" : "Light"}`,
      exact: true,
    }),
  ).toBeVisible();
  for (const mode of ["light", "dark"]) {
    await app.evaluate(({ nativeTheme }, mode) => {
      nativeTheme.themeSource = mode;
    }, mode);
    await expect(page.locator("html")).toHaveCSS("color-scheme", mode);
    await expect(
      page.getByRole("button", {
        name: `Theme Default · Eclipse ${mode === "dark" ? "Dark" : "Light"}`,
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: /^Theme Default · Eclipse / }).click();
    // Native media changes and the menu's React label commit asynchronously.
    // Assert the complete live menu with the same readiness policy as its trigger.
    await expect(page.getByRole("menuitemradio")).toHaveText([
      `✓Default · Eclipse ${mode === "dark" ? "Dark" : "Light"}`,
      "Eclipse Light",
      "Eclipse Dark",
      "High Contrast",
      "Deep Field",
      "Moonlight",
      "Graphite",
      "Midnight Indigo",
      "Machinist",
      "Risograph",
      "Sumi",
      "Greenbar",
      "Contour",
      "Vectorscope",
      "Bathysphere",
      "Night Market",
      "Clear Margin",
      "Overture",
      "Herbarium",
      "Twill",
      "Lido",
      "Plinth",
      "Counterpoise",
      "Nightjar",
    ]);
    await expect(page.getByRole("button", { name: "config agent", exact: true })).toHaveCount(0);
    await page.screenshot({ path: evidencePath(`screenshots-878/first-run-${mode}.png`) });
    await page.keyboard.press("Escape");
  }
});

test("extended user themes apply through both bridges and reject malformed theme data", {
  timeout: deadline(45000),
}, async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-extended-theme-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "running-shell", home: root });
  const page = await boardPage(app);
  const dialog = await confirmationPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const file = await themeManifest(path.join(root, ".foom/config/themes"), "extended");
  let theme;
  const terminal = await page.locator(".xterm-rows").evaluate((node) => ({
    size: getComputedStyle(node).fontSize,
    family: getComputedStyle(node).fontFamily,
  }));
  for (const base of ["dark", "light"]) {
    const palette = interfaceThemes[`eclipse-${base}`];
    const bg = base === "dark" ? "#000000" : "#ffffff";
    const end = base === "dark" ? "#080410" : "#f8f5ff";
    const gradient = {
      angle: 120,
      stops: [
        [bg, 0],
        [end, 100],
      ],
    };
    theme = {
      ...palette,
      version: 2,
      name: "Extended theme",
      type: { family: "system", scale: 1.1, weight: 450, "strong-weight": 650 },
      shape: { bevel: 2 },
      areas: {
        sidebar: { bg, gradient, scrollbar: "#665588" },
        titlebar: { bg, gradient },
        "tile-headers": { surface: bg, bg, gradient },
        panels: { bg, gradient },
        board: { bg, gradient },
        badges: { "badge-fill": palette.colors["badge-fill"] },
        wordmark: { ink: palette.colors.ink },
        "dialog-headers": { bg, gradient },
      },
    };
    await writeFile(file, JSON.stringify(theme));
    if (base === "dark") {
      const settings = await openSettingsScreen(page, "appearance");
      await chooseTheme(settings, theme.name);
      await closeSettingsScreen(settings);
    }
    await expect(page.locator(".sidebar-shell")).toHaveCSS(
      "background-color",
      base === "dark" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)",
    );
    const transported = await page.evaluate(
      async () =>
        (await window.desktop.setupState()).themes.interface.find(
          (entry) => entry.id === "user:extended",
        ).theme,
    );
    assert.deepEqual(transported, theme, "Every bounded theme field survives the board bridge");
    await expect(page.locator(".sidebar-shell")).toHaveCSS(
      "background-image",
      /linear-gradient\(120deg/,
    );
    assert.match(
      await page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--theme-sidebar-gradient"),
      ),
      /120deg in srgb/,
    );
    await expect(page.locator(".board-list")).toHaveCSS(
      "scrollbar-color",
      "rgb(102, 85, 136) rgba(0, 0, 0, 0)",
    );
    await expect(page.locator(".tile-title").first()).toHaveCSS("--surface", bg);
    await expect(page.locator(".wordmark")).toHaveCSS("--ink", palette.colors.ink);
    await expect(page.locator(".tile-title").first()).toHaveCSS("font-size", "12.1px");
    assert.deepEqual(
      await page.locator(".xterm-rows").evaluate((node) => ({
        size: getComputedStyle(node).fontSize,
        family: getComputedStyle(node).fontFamily,
      })),
      terminal,
      "Interface typography leaves terminal typography unchanged",
    );
    await page.screenshot({
      path: evidencePath(`1188-gradient-${base}.png`),
      animations: "disabled",
    });
  }
  const families = [
    ["crimson-pro", "Crimson Pro"],
    ["oswald", "Oswald"],
    ["chivo-mono", "Chivo Mono"],
  ];
  for (const [family, face] of families) {
    theme = { ...theme, type: { ...theme.type, family } };
    await writeFile(file, JSON.stringify(theme));
    await expect(page.locator("body")).toHaveCSS("font-family", new RegExp(`_Foom ${face}`));
    await expect(page.locator(".wordmark")).toHaveCSS("font-family", /Archivo Black/);
    assert.equal(
      await page.evaluate(async (name) => {
        const faces = await document.fonts.load(`450 14px "_Foom ${name}"`);
        return faces.length === 1 && faces[0].status === "loaded";
      }, face),
      true,
      `${face} loads from the bundle`,
    );
  }
  // Rejected file edits must retain the complete last-good theme through the watcher.
  const good = structuredClone(theme);
  await writeFile(file, JSON.stringify({ ...theme, type: { scale: 2 } }));
  const view = await openSettingsScreen(page, "appearance");
  await expectThemeRejection(view, "extended/theme.json $.type.scale · invalid-value");
  assert.deepEqual(
    await page.evaluate(
      async () =>
        (await window.desktop.setupState()).themes.interface.find(
          (entry) => entry.id === "user:extended",
        ).theme,
    ),
    good,
  );

  // Main-authored fixtures exercise validation independently of the file parser.
  const state = await page.evaluate(() => window.desktop.setupState());
  const malformed = [
    { ...good, shape: { bevel: 3 } },
    { ...good, shape: { bevel: "1px" } },
    { ...good, areas: { "tile-headers": { gradient: good.areas["tile-headers"].gradient } } },
    { ...good, areas: { panels: { bg: "#ffffff", gradient: "url(private)" } } },
    { ...good, type: { family: "url(private)" } },
    ...[0.84, 1.26, null].map((scale) => ({ ...good, type: { scale } })),
    { ...good, type: { weight: 601 } },
    { ...good, type: { "strong-weight": 499 } },
    ...[
      {
        angle: 360,
        stops: [
          ["#ffffff", 0],
          ["#ffffff", 100],
        ],
      },
      { angle: 0, stops: [] },
      { angle: 0, stops: [["#ffffff", 0]] },
      {
        angle: 0,
        stops: [
          ["url(private)", 0],
          ["#ffffff", 100],
        ],
      },
      {
        angle: 0,
        stops: [
          ["#ffffff", 50],
          ["#ffffff", 50],
        ],
      },
      {
        angle: 0,
        stops: [
          ["#ffffff", -1],
          ["#ffffff", 100],
        ],
      },
      {
        angle: 0,
        stops: [
          ["#ffffff", 0, 1],
          ["#ffffff", 100],
        ],
      },
    ].map((gradient) => ({ ...good, areas: { sidebar: { bg: "#ffffff", gradient } } })),
    { ...good, areas: { tiles: good.areas.sidebar } },
    { ...good, areas: { sidebar: { gradient: good.areas.sidebar.gradient } } },
    { ...good, areas: { wordmark: { scrollbar: "url(private)" } } },
  ];
  const request = {
    id: "theme-bridge",
    presented: false,
    title: "Theme bridge",
    accept: "Continue",
    theme: good,
  };
  const fontRequests = families.map(([family]) => ({
    ...request,
    id: family,
    theme: { ...good, type: { ...good.type, family } },
  }));
  await dialog.evaluate(() => {
    window.themeRequests = [];
    window.confirmation.render((request) => {
      if (request) window.themeRequests.push(request);
    });
  });
  await app.evaluate(
    ({ BrowserWindow }, requests) => {
      const child = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "app://confirmation/confirmation.html",
      );
      for (const request of requests) child.webContents.send("confirmation:render", request);
    },
    [
      ...fontRequests,
      ...malformed.map((theme) => ({ ...request, id: "invalid", theme })),
      { ...request, id: "last-valid" },
    ],
  );
  await expect
    .poll(() => dialog.evaluate(() => window.themeRequests.at(-1)?.id))
    .toBe("last-valid");
  assert.deepEqual(
    await dialog.evaluate(() => window.themeRequests),
    [...fontRequests, { ...request, id: "last-valid" }],
    "Confirmation bridge copies valid extensions and drops malformed requests",
  );
  for (const theme of malformed) {
    await app.evaluate(
      ({ ipcMain }, state) => {
        ipcMain.removeHandler("setup:state");
        ipcMain.handle("setup:state", () => state);
      },
      { ...state, themes: { ...state.themes, interface: [{ id: "user:extended", theme }] } },
    );
    assert.equal(
      await page.evaluate(() =>
        window.desktop.setupState().then(
          () => false,
          () => true,
        ),
      ),
      true,
      "Malformed theme replies reject at the real board bridge",
    );
  }
});

test("sample user themes paint visible sidebar and board gradients in light and dark", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-gradient-samples-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "repository", home: root });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await sizeTileBoard(app, page, 1200, 800);
  for (const base of ["dark", "light"]) {
    const text = await readFile(
      path.join(__dirname, `../fixtures/themes/gradient-${base}/theme.json`),
      "utf8",
    );
    const sample = JSON.parse(text);
    await writeFile(
      await themeManifest(path.join(root, ".foom/config/themes"), `gradient-${base}`),
      text,
    );
    const settings = await openSettingsScreen(page, "appearance");
    await chooseTheme(settings, sample.name);
    await closeSettingsScreen(settings);
    const [first, second] =
      base === "dark" ? ["0, 60, 82", "71, 22, 79"] : ["144, 233, 242", "229, 181, 252"];
    const gradient = (angle, start, end) =>
      expect.stringMatching(
        new RegExp(
          String.raw`^linear-gradient\(${angle}deg(?: in srgb)?, rgb\(${start}\) 0%, rgb\(${end}\) 100%\)$`,
        ),
      );
    // Both palettes use the same angles. Wait for the selected colors to reach both surfaces.
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const backgroundImage = (selector) => {
              const element = document.querySelector(selector);
              return element ? getComputedStyle(element).backgroundImage : null;
            };
            return {
              palette: document.documentElement.style.colorScheme,
              sidebar: backgroundImage(".sidebar-shell"),
              board: backgroundImage(".tile-area"),
            };
          }),
        { message: `${sample.name} after ${previousTest ?? "no earlier test in this worker"}` },
      )
      .toEqual({
        palette: base,
        sidebar: gradient(160, first, second),
        board: gradient(125, second, first),
      });
    await expect(page.locator(".tile-area")).toBeVisible();
    await expect(page.locator(".xterm:visible")).toHaveCount(0);
    await assertAccessible(page);
    await page.screenshot({
      path: evidencePath(`1188-gradient-visible-${base}.png`),
      animations: "disabled",
    });
  }
});

test("nested theme inks stay readable over parent gradients and trusted header paint", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "foom-nested-theme-"));
  removeAfterApps(context, root);
  const app = await launchApp(context, { fixture: "empty-board", home: root });
  const page = await boardPage(app);
  const dialog = await confirmationPage(app);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const { contrast } = require("../../build/shared/theme-colors.js");
  const light = interfaceThemes["eclipse-light"].colors;
  const header = {
    ...light,
    bg: "#ffffff",
    gradient: {
      angle: 0,
      stops: [
        ["#ffffff", 0],
        ["#ffffff", 100],
      ],
    },
  };
  const sample = {
    ...interfaceThemes["eclipse-dark"],
    version: 2,
    name: "Nested palette",
    areas: { titlebar: header },
  };
  const file = await themeManifest(path.join(root, ".foom/config/themes"), "nested");
  await writeFile(file, JSON.stringify(sample));
  const settings = await openSettingsScreen(page, "appearance");
  await chooseTheme(settings, sample.name);
  await closeSettingsScreen(settings);
  await expect(page.locator(".board-top")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(page.locator(".wordmark-menu")).toHaveCSS("color", "rgb(20, 16, 31)");
  assert.ok(
    contrast("#f4efff", "#ffffff") < 1.13,
    "Original white-on-white reproduction is unreadable",
  );
  await writeFile(
    file,
    JSON.stringify({ ...sample, areas: { ...sample.areas, wordmark: { ink: "#f4efff" } } }),
  );
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.desktop.setupState()).themes.errors.find(
            (entry) => entry.file === "nested/theme.json",
          )?.reason,
      ),
    )
    .toBe("contrast");
  await expect(page.locator(".wordmark-menu")).toHaveCSS("color", "rgb(20, 16, 31)");
  await app.evaluate(
    ({ BrowserWindow }, theme) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "app://confirmation/confirmation.html")
        .webContents.send("confirmation:render", {
          id: "header-ink-regression",
          title: "Header palette regression",
          accept: "Continue",
          presented: false,
          theme,
        });
    },
    { ...sample, areas: { "dialog-headers": header } },
  );
  // This main-authored render fixture is deliberately hidden and grants no native consent.
  // Read computed styles without a locator action that expects a presented native dialog.
  await expect
    .poll(() =>
      dialog.evaluate(() => {
        const header = document.querySelector(".dlg-head");
        const title = document.querySelector(".dlg-head h1");
        return header && title
          ? {
              background: getComputedStyle(header).backgroundColor,
              ink: getComputedStyle(title).color,
            }
          : null;
      }),
    )
    .toEqual({ background: "rgb(255, 255, 255)", ink: "rgb(20, 16, 31)" });
  assert.ok(contrast(light.ink, "#ffffff") >= 4.5);
});

async function useThemeFixturePrompt(app, prompt) {
  await app.evaluate(({ app }, prompt) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
    const create = TerminalHostClient.prototype.create;
    const home = app.getPath("home");
    const windows = process.platform === "win32";
    let launchIndex = 0;
    TerminalHostClient.prototype.create = function (spec) {
      if (
        !spec.shellIntegration ||
        spec.remote ||
        spec.cwd !== home ||
        process.env.HOME !== home ||
        spec.command !== (windows ? "powershell.exe" : process.env.SHELL)
      )
        throw new Error("Expected the local test shell in the fixture home");
      // The harness shell stays alive on the PTY while the test places its tile.
      // Print the fixture text ourselves so no startup file or shell prompt can
      // add account, machine or platform-specific text to a capture.
      return create.call(this, {
        ...spec,
        shellIntegration: false,
        args: windows
          ? [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "while ($true) { [Console]::Clear(); [Console]::Write($env:FIXTURE_PROMPT + ' '); $line = [Console]::ReadLine(); if ($null -eq $line -or $line -eq 'exit') { break } }",
            ]
          : [
              "--norc",
              "-c",
              String.raw`while printf '\033[2J\033[H%s ' "$FIXTURE_PROMPT" && IFS= read -r fixture_input; do [ "$fixture_input" != exit ] || break; done`,
            ],
        env: {
          ...spec.env,
          HOME: home,
          USERPROFILE: home,
          PATH: process.env.PATH,
          FIXTURE_PROMPT: Array.isArray(prompt) ? prompt[launchIndex++] : prompt,
          HISTFILE: "",
          BASH_ENV: "",
          ENV: "",
        },
      });
    };
  }, prompt);
}

test("status chips have readable opaque backings over vivid panel gradients", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-panel-gradient-"));
  removeAfterApps(context, home);
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const theme = {
    ...interfaceThemes["eclipse-dark"],
    version: 2,
    name: "Vivid panel gradient",
    areas: {
      panels: {
        bg: "#05040a",
        gradient: {
          angle: 90,
          stops: [
            ["#211532", 0],
            ["#221633", 100],
          ],
        },
      },
    },
  };
  const file = await themeManifest(path.join(home, ".foom/config/themes"), "panel-gradient");
  await writeFile(file, JSON.stringify(theme));
  const app = await launchApp(context, { fixture: "empty-board", home });
  const page = await boardPage(app);
  await page.emulateMedia({ contrast: "no-preference" });
  const settings = await openSettingsScreen(page, "appearance");
  await chooseTheme(settings, theme.name);
  await closeSettingsScreen(settings);

  await page.getByRole("treeitem", { name: "Home shell", exact: true }).hover();
  const panel = page.getByRole("dialog", { name: /details and commands/ });
  await expect(panel).toHaveCSS("background-image", /linear-gradient\(90deg/);
  await expect(panel).toHaveCSS("--panel-tint", "1");
  const chip = panel.locator('.panel-chip[data-tone="working"]');
  await expect(chip).toHaveText("0 running");
  await expect(chip).toHaveCSS("color", "rgb(155, 107, 255)");
  await expect(chip).toHaveCSS("background-color", "rgb(13, 10, 23)");
});

test("tile and panel gradients preserve opaque controls and render bevels in light and dark", {
  timeout: deadline(45000),
}, async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-bevel-theme-"));
  removeAfterApps(context, home);
  const captureEvidence = process.platform === "linux";
  const app = await launchApp(context, {
    fixture: "empty-board",
    home,
    args: captureEvidence ? ["--force-device-scale-factor=2"] : [],
  });
  const page = await boardPage(app);
  const dialog = await confirmationPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (captureEvidence) await sizeTileBoard(app, page, 1600, 1000);
  await useThemeFixturePrompt(app, "fixture>");
  const shell = await page.evaluate(() => window.desktop.sidebarCommand({ kind: "home-shell" }));
  assert.ok(shell?.terminalId);
  await page.locator(`.board-row[data-drag-session="${shell.terminalId}"]`).click();
  const terminal = page.locator(".terminal-tile[data-empty=false]");
  await expect
    .poll(async () => (await terminal.locator(".xterm-rows").textContent())?.trim())
    .toBe("fixture>");
  const header = terminal.locator(".tile-title");
  const menu = header.getByRole("button", { name: "Tile 1 menu", exact: true });
  const file = await themeManifest(path.join(home, ".foom/config/themes"), "bevel");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const shadow = (width) =>
    new RegExp(`${width}px ${width}px 0px 0px inset,.*-${width}px -${width}px 0px 0px inset`);
  // Shell output updates the light through JavaScript even with reduced motion.
  const headerPixels = () =>
    header.screenshot({
      animations: "disabled",
      style: ".tile-title .board-light { --activity: 0 !important; }",
    });
  const white = "rgb(255, 255, 255)";
  const black = "rgb(0, 0, 0)";

  for (const [base, bevel] of [
    ["light", 1],
    ["dark", 2],
  ]) {
    const light = base === "light";
    const bg = light ? "#ffffff" : "#000000";
    const surface = light ? "#f3f0fa" : "#0d0a17";
    const area = {
      bg,
      surface,
      gradient: {
        angle: 176,
        stops: light
          ? [
              ["#ffffff", 0],
              ["#eee8fa", 50],
              ["#faf7ff", 100],
            ]
          : [
              ["#221633", 0],
              ["#080410", 52],
              ["#130d22", 100],
            ],
      },
    };
    const theme = {
      ...interfaceThemes[`eclipse-${base}`],
      name: "Bevel fixture",
      version: 2,
      areas: { "tile-headers": area, panels: area, "dialog-headers": area },
    };
    await writeFile(file, JSON.stringify(theme));
    if (light) {
      const settings = await openSettingsScreen(page, "appearance");
      await chooseTheme(settings, theme.name);
      await closeSettingsScreen(settings);
    }
    await expect(header).toHaveCSS("background-color", light ? white : black);
    await expect(header).toHaveCSS("background-image", /linear-gradient\(176deg/);
    await expect(header).toHaveCSS("box-shadow", "none");
    const omitted = await headerPixels();

    await writeFile(file, JSON.stringify({ ...theme, shape: { bevel: 0 } }));
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { themes } = await window.desktop.setupState();
          return themes.interface.find(({ id }) => id === "user:bevel")?.theme.shape?.bevel;
        }),
      )
      .toBe(0);
    await expect(header).toHaveCSS("box-shadow", "none");
    assert.deepEqual(await headerPixels(), omitted, "Bevel 0 must match the omitted bevel");

    await writeFile(file, JSON.stringify({ ...theme, shape: { bevel } }));
    await expect(header).toHaveCSS("box-shadow", shadow(bevel));
    await expect(terminal).toHaveCSS("box-shadow", "none");
    await expect(page.locator(".board-top")).toHaveCSS("box-shadow", "none");
    const backing = light ? "rgb(243, 240, 250)" : "rgb(13, 10, 23)";
    for (const widget of [menu, header.locator(".tile-controls")])
      await expect(widget).toHaveCSS("background-color", backing);
    if (bevel === 2) {
      await menu.focus();
      await page.keyboard.press("Tab");
      const control = header.getByRole("button", { name: "Maximize tile", exact: true });
      await expect(control).toBeFocused();
      await expect(control).toHaveCSS("outline-width", "2px");
      await expect(control).toHaveCSS("outline-offset", "-2px");
    }
    await expect(header.locator(".board-agent")).toHaveCSS("background-color", /^rgb\(/);
    await expect
      .poll(() =>
        header
          .locator(".tile-light-backing")
          .evaluate((light) => getComputedStyle(light, "::before").backgroundColor),
      )
      .toBe(backing);
    if (captureEvidence) {
      assert.deepEqual(
        await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]),
        [1600, 1000, 2],
      );
      await page.screenshot({
        path: evidencePath(`theme-wp1/bevel-${base}.png`),
        animations: "disabled",
        style: ".tile-location { display: none; }",
      });
    }

    await menu.press("Enter");
    const panel = page.locator(".row-menu.sidebar-panel");
    await expect(panel).toHaveCSS("background-color", light ? white : black);
    await expect(panel).toHaveCSS("background-image", /linear-gradient\(176deg/);
    await expect(panel).toHaveCSS("box-shadow", shadow(bevel));
    await expect(panel.locator(".panel-header")).toHaveCSS("box-shadow", shadow(bevel));
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);

    // Exercise the trusted window through its actual bridge without granting consent.
    await app.evaluate(
      ({ BrowserWindow }, theme) => {
        BrowserWindow.getAllWindows()
          .find((window) => window.webContents.getURL() === "app://confirmation/confirmation.html")
          .webContents.send("confirmation:render", {
            id: "bevel-header",
            title: "Bevel preview",
            accept: "Continue",
            presented: false,
            theme,
          });
      },
      { ...theme, shape: { bevel } },
    );
    await expect
      .poll(() =>
        dialog.evaluate(() => {
          const header = document.querySelector(".dlg-head");
          return header ? getComputedStyle(header).boxShadow : "";
        }),
      )
      .toMatch(shadow(bevel));
  }
});

test("theme artwork blends a light texture with the board background", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-theme-blend-"));
  removeAfterApps(context, home);
  const capture = process.env.FOOM_SCREENSHOTS === "1";
  const app = await launchApp(context, {
    fixture: "empty-board",
    home,
    ...(capture && { args: ["--force-device-scale-factor=2"] }),
  });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (capture) await sizeTileBoard(app, page, 1600, 1000);

  const sharp = require("sharp");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const themes = path.join(home, ".foom/config/themes");
  const manifest = await themeManifest(themes, "paper");
  const texture = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144">
    <rect width="144" height="144" fill="#faf7ef"/>
    <path d="M0 0L144 144M-48 0L96 144M-96 0L48 144M48 0L192 144M96 0L240 144"
      fill="none" stroke="#c5b99e" stroke-width="2"/>
    <path d="M0 24H144M0 72H144M0 120H144" fill="none" stroke="#e0d8c8"/>
  </svg>`);
  await sharp(texture)
    .png()
    .toFile(path.join(path.dirname(manifest), "paper.png"));
  const writeTheme = (blend) =>
    writeFile(
      manifest,
      JSON.stringify({
        ...interfaceThemes["eclipse-light"],
        version: 2,
        name: "Paper",
        areas: { board: { bg: "#dce4ef" } },
        images: {
          empty: { file: "paper.png", fit: "tile", anchor: "top-left", opacity: 0.6, blend },
          sidebar: {
            blend: "multiply",
            files: [{ file: "paper.png", blend: "screen" }],
          },
        },
      }),
    );
  await writeTheme(undefined);
  const settings = await openSettingsScreen(page, "appearance");
  await chooseTheme(settings, "Paper");
  await closeSettingsScreen(settings);
  const art = page.locator('.tile-area [data-theme-art="empty"]');
  await expect(art).toHaveCSS("mix-blend-mode", "normal");
  await expect(page.locator('[data-theme-art="sidebar"]')).toHaveCSS("mix-blend-mode", "screen");
  await art.evaluate(async (element) => {
    const image = new Image();
    image.src = getComputedStyle(element).backgroundImage.slice(5, -2);
    await image.decode();
  });

  const readPaper = async (mode) => {
    if (capture) {
      assert.equal(await page.evaluate(() => devicePixelRatio), 2);
      const shot = await page.screenshot({
        path: evidencePath(`1471/${mode}.png`),
        animations: "disabled",
      });
      const { width, height } = await sharp(shot).metadata();
      assert.ok(
        width >= 3200 && height >= 2000,
        `Expected a 1600×1000 board at 2×, got ${width}×${height}`,
      );
    }
    return sharp(await art.screenshot({ scale: "css", animations: "disabled" }))
      .extract({ left: 32, top: 16, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
  };
  const normal = await readPaper("normal");
  await writeTheme("multiply");
  await expect(art).toHaveCSS("mix-blend-mode", "multiply");
  const multiply = await readPaper("multiply");
  // At this point the red source channel is 250 over the board's 220 at 60% opacity.
  assert.ok(Math.abs(normal[0] - 238) <= 2, `Normal red channel: ${normal[0]}`);
  assert.ok(Math.abs(multiply[0] - 217) <= 2, `Multiply red channel: ${multiply[0]}`);
});

test("theme artwork paints separate empty regions and tile headers with a narrow CSP", {
  timeout: deadline(45000),
}, async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "foom-theme-bitmaps-"));
  removeAfterApps(context, home);
  const app = await launchApp(context, { fixture: "empty-board", home });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await sizeTileBoard(app, page, 1200, 800);
  const fixturePrompt = "fixture>";
  await useThemeFixturePrompt(app, fixturePrompt);
  const sharp = require("sharp");
  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const themes = path.join(home, ".foom/config/themes");
  const bitmap = async (slot, color, base) => {
    const width = slot === "orbit" ? 120 : slot === "sidebar" ? 160 : 640;
    const height = slot === "orbit" ? 90 : slot === "sidebar" ? 168 : slot === "header" ? 36 : 420;
    const orbit = `<ellipse cx="80" cy="60" rx="59" ry="24" transform="rotate(-24 80 60)"/>
        <ellipse cx="80" cy="60" rx="59" ry="24" transform="rotate(24 80 60)"/>
        <circle cx="80" cy="60" r="22" fill="${color}" fill-opacity=".3"/>
        <path d="M80 30v60M50 60h60" stroke-dasharray="2 4"/>`;
    const field = `<defs>
        <linearGradient id="wash" x2="0.78" y2="1">
          <stop stop-color="${color}" stop-opacity=".08"/>
          <stop offset="1" stop-color="${color}" stop-opacity=".65"/>
        </linearGradient>
        <pattern id="stars" width="23" height="19" patternUnits="userSpaceOnUse">
          <circle cx="4" cy="7" r=".3" fill="${color}" stroke="none"/>
          <circle cx="13" cy="16" r=".2" fill="${color}" stroke="none"/>
        </pattern>
      </defs>
      <rect width="160" height="120" fill="url(#wash)" stroke="none"/>
      <rect width="160" height="120" fill="url(#stars)" stroke="none"/>
      <path d="M33 71 56 35l49 10 22 40-51 5Z M33 71l72-26m-49-10 20 55m0 0 29-45" stroke-width=".65" stroke-dasharray="1.5 2.5"/>
      <g fill="${color}" stroke="none"><circle cx="33" cy="71" r="1.8"/><circle cx="56" cy="35" r="1.1"/>
      <circle cx="105" cy="45" r="2.8"/><circle cx="127" cy="85" r="1.3"/><circle cx="76" cy="90" r="2"/></g>`;
    const header = `<path d="M-4 26Q100 9 210 24T433 13 640 19M-5 34Q100 14 207 29T430 19 645 23M-10 42Q100 21 201 34T428 25 650 27" stroke-opacity=".8"/>
        <path d="M240 13h65m59 17h74m110-21h51" stroke-opacity=".5" stroke-dasharray="2 6"/>`;
    const svg =
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${slot === "header" ? "0 0 640 36" : "0 0 160 120"}">
      <g fill="none" stroke="${color}" stroke-width="1.5">
        ${slot === "header" ? header : slot === "field" ? field : orbit}
      </g>
    </svg>`);
    await sharp(svg)
      .withExif({ IFD0: { Artist: "Private source metadata" } })
      .png()
      .toFile(path.join(themes, `bitmap-${base}`, `${base}-${slot}.png`));
  };
  for (const base of ["light", "dark"]) {
    const manifest = await themeManifest(themes, `bitmap-${base}`);
    for (const [slot, color] of Object.entries(
      base === "light"
        ? { orbit: "#35218a", field: "#005975", sidebar: "#075f79", header: "#35218a" }
        : { orbit: "#a2baff", field: "#74ecd8", sidebar: "#8eb6ff", header: "#a2baff" },
    ))
      await bitmap(slot, color, base);
    await writeFile(
      manifest,
      JSON.stringify({
        ...interfaceThemes[`eclipse-${base}`],
        version: 2,
        name: `Bitmap ${base}`,
        images: {
          empty: {
            files: [
              { file: `${base}-orbit.png`, fit: "none", anchor: "bottom", size: 25 },
              `${base}-field.png`,
            ],
            fit: "cover",
            opacity: 0.6,
          },
          "tile-header": { file: `${base}-header.png`, opacity: 0.6, fit: "cover" },
          sidebar: { file: `${base}-sidebar.png`, opacity: 0.55, anchor: "bottom" },
        },
      }),
    );
  }
  const tileArea = page.locator(".tile-area");
  const apply = async (name) => {
    const settings = await openSettingsScreen(page, "appearance");
    await chooseTheme(settings, name);
    await closeSettingsScreen(settings);
  };
  const select = async (base) => {
    await apply(`Bitmap ${base}`);
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme-bitmaps",
      "empty sidebar tile-header",
    );
    await expect
      .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
      .toBe(base);
    // The board can still display the same slot names from the previous theme.
    // Read the selected palette and its artwork from a single main snapshot.
    let ready;
    const theme = `user:bitmap-${base}`;
    await expect
      .poll(async () => {
        const state = await page.evaluate(() => window.desktop.setupState());
        const art = state.themes?.activeBitmaps;
        ready = art?.slots;
        return {
          selection: state.settings.interfaceTheme,
          artwork: art?.theme,
          empty: ready?.empty?.length,
          sidebar: ready?.sidebar?.length,
          header: ready?.["tile-header"]?.length,
        };
      })
      .toEqual({ selection: theme, artwork: theme, empty: 2, sidebar: 1, header: 1 });
    return ready;
  };
  const capture = async (target, label) =>
    target.screenshot({
      path: evidencePath(`screenshots-1367/${label}.png`),
      animations: "disabled",
      // Fixture paths can contain an account name on some platforms.
      style: ".tile-location { display: none; }",
    });
  const source = (paint) => `foom-theme://bitmap/${paint.id}`;
  const paintsImage = (url) =>
    page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      try {
        await image.decode();
        return image.naturalWidth > 0;
      } catch {
        return false;
      }
    }, url);

  const lightImages = await select("light");
  const oldBoard = source(lightImages.empty[0]);
  const policyPage = await confirmationPage(app);
  const csp = (target) =>
    target.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  const confirmationPolicy = await csp(policyPage);
  assert.match(confirmationPolicy, /; img-src 'self';/u);
  assert.equal(
    await csp(page),
    confirmationPolicy.replace("img-src 'self';", "img-src 'self' foom-theme://bitmap data:;"),
  );
  const previewPng = (
    await sharp({ create: { width: 1, height: 1, channels: 3, background: "#3366bb" } })
      .png()
      .toBuffer()
  ).toString("base64");
  assert.equal(await paintsImage(`data:image/png;base64,${previewPng}`), true);
  const violations = [];
  await page.exposeFunction("captureThemeCspViolation", (uri) =>
    violations.push(uri.split(":")[0]),
  );
  await page.evaluate(async (png) => {
    const blob = URL.createObjectURL(
      new Blob([Uint8Array.from(atob(png), (char) => char.charCodeAt(0))], { type: "image/png" }),
    );
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective === "img-src")
        void window.captureThemeCspViolation(event.blockedURI);
    });
    try {
      await Promise.all(
        [
          blob,
          "file:///bitmap.png",
          "https://theme-test.invalid/art.png",
          "foom-theme://unapproved/anything",
        ].map(async (url) => {
          const image = new Image();
          image.src = url;
          await image.decode().then(
            () => {
              throw Error("CSP unexpectedly loaded a source");
            },
            () => {},
          );
        }),
      );
    } finally {
      URL.revokeObjectURL(blob);
    }
  }, previewPng);
  // Chromium can reject file URLs before dispatching a policy violation.
  await expect
    .poll(() => [...new Set(violations.filter((uri) => uri !== "file"))].sort())
    .toEqual(["blob", "foom-theme", "https"]);
  assert.equal(await paintsImage(oldBoard), true);
  assert.equal(await paintsImage(`foom-theme://bitmap/${"0".repeat(64)}`), false);
  const delivered = await app.evaluate(async ({ net }, url) => {
    const response = await net.fetch(url);
    return [...new Uint8Array(await response.arrayBuffer())];
  }, oldBoard);
  const normalized = await sharp(Buffer.from(delivered)).metadata();
  assert.equal(normalized.format, "png");
  assert.equal(normalized.exif, undefined);
  assert.equal(normalized.hasAlpha, true);
  assert.doesNotMatch(JSON.stringify(lightImages), /\.png|Private source metadata/u);

  const spaces = page.locator('.terminal-tile[data-empty="true"]');
  const emptyArt = spaces.locator('[data-theme-art="empty"]');
  const header = page.locator(".tile-title");
  const terminal = tileArea.locator(".xterm:visible");
  const paint = (target) =>
    target.evaluate((element) => {
      const image = element.querySelector("img");
      return image ? `url("${image.src}")` : getComputedStyle(element).backgroundImage;
    });
  const split = async (command, choice, count) => {
    // Random selection is exercised in the unit tests. Choose both placements
    // in the real app so every screenshot and geometry assertion can show them.
    await page.evaluate((value) => {
      globalThis.fixtureThemeRandom = Math.random;
      Math.random = () => value;
    }, choice);
    try {
      await page.evaluate((action) => window.desktop.appMenu.execute(action), command);
      await expect(spaces).toHaveCount(count);
      await expect(emptyArt.locator("img")).toHaveCount(1);
    } finally {
      await page.evaluate(() => {
        Math.random = globalThis.fixtureThemeRandom;
        delete globalThis.fixtureThemeRandom;
      });
    }
  };
  const opaque = (target, pseudo = null) =>
    target.evaluate(
      (element, part) => /^rgb\(/u.test(getComputedStyle(element, part).backgroundColor),
      pseudo,
    );

  for (const base of ["light", "dark"]) {
    const images = base === "light" ? lightImages : await select(base);
    assert.equal(images.empty.length, 2);
    for (const piece of [...images.empty, ...images.sidebar, ...images["tile-header"]])
      assert.equal(await paintsImage(source(piece)), true);
    await expect(emptyArt).toHaveCount(1);
    await expect
      .poll(async () => {
        const blankPaint = await paint(emptyArt);
        return images.empty.some((piece) => blankPaint === `url("${source(piece)}")`);
      })
      .toBe(true);
    await expect(page.locator(".sidebar-bitmap")).toHaveCSS(
      "background-image",
      `url("${source(images.sidebar[0])}")`,
    );
    await capture(page, `blank-${base}`);

    await page.getByRole("button", { name: "Actions for Home shell", exact: true }).press("Enter");
    await page.getByRole("menuitem", { name: "New shell", exact: true }).press("Enter");
    await expect(page.getByRole("button", { name: "Tile 1 menu", exact: true })).toBeEnabled();
    await split("split-right", 0, 1);
    await split("split-down", 0.99, 2);
    const accent = emptyArt.locator("img");
    const fill = spaces.locator('[data-fit="cover"]');
    await expect(fill).toHaveCSS("background-image", `url("${source(images.empty[1])}")`);
    await expect(fill).toHaveCSS("background-size", "cover");
    await expect(fill).toHaveCSS("background-position", "50% 50%");
    await expect(accent).toHaveAttribute("src", source(images.empty[0]));
    await expect.poll(() => accent.evaluate((image) => image.naturalWidth)).toBe(120);
    const measureAccent = () =>
      accent.evaluate((image) => {
        const rect = image.getBoundingClientRect();
        const area = image.closest("[data-theme-art]").getBoundingClientRect();
        return {
          width: rect.width,
          height: rect.height,
          naturalWidth: image.naturalWidth,
          bottom: area.bottom - rect.bottom,
          centered: area.x + area.width / 2 - rect.x - rect.width / 2,
          maximum: Math.min(area.width, area.height) / 4,
        };
      });
    const assertAccent = (bounds) => {
      assert.ok(bounds.width > 0 && bounds.height > 0);
      assert.ok(Math.abs(bounds.width - Math.min(bounds.naturalWidth, bounds.maximum)) <= 1);
      assert.ok(Math.abs(bounds.bottom) <= 1 && Math.abs(bounds.centered) <= 1);
    };
    assertAccent(await measureAccent());
    const regions = await emptyArt.evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        const tile = element.parentElement.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          contained:
            box.left >= tile.left &&
            box.top >= tile.top &&
            box.right <= tile.right &&
            box.bottom <= tile.bottom,
          image: element.querySelector("img")
            ? `url("${element.querySelector("img").src}")`
            : style.backgroundImage,
          pointerEvents: style.pointerEvents,
        };
      }),
    );
    assert.equal(regions.length, 2);
    assert.notDeepEqual([regions[0].x, regions[0].y], [regions[1].x, regions[1].y]);
    for (const region of regions) {
      assert.ok(region.contained && region.width > 0 && region.height > 0);
      assert.equal(region.pointerEvents, "none");
      assert.ok(images.empty.some((piece) => region.image === `url("${source(piece)}")`));
    }
    const seam = tileArea.locator('.tile-gutter-art[data-direction="horizontal"]');
    await expect(seam).toBeVisible();
    const stable = [...regions.map((region) => region.image), await paint(seam)];
    await expect(seam).toHaveCSS("transition-property", "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const tile = tileArea.locator('.terminal-tile[data-empty="false"]');
    for (const property of [
      "transition-property",
      "transition-duration",
      "transition-timing-function",
    ]) {
      const value = await tile.evaluate(
        (element, name) => getComputedStyle(element).getPropertyValue(name),
        property,
      );
      // The tile has an additional opacity transition after the four bounds.
      await expect(seam).toHaveCSS(property, value.split(", ").slice(0, 4).join(", "));
    }
    const resize = page.getByRole("separator", { name: "Resize tiles" }).first();
    const ratio = await resize.getAttribute("aria-valuenow");
    await resize.press("ArrowRight");
    await expect(resize).not.toHaveAttribute("aria-valuenow", ratio);
    await seam.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map(({ finished }) => finished));
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(seam).toHaveCSS("transition-property", "none");
    assert.deepEqual(
      [await paint(emptyArt.first()), await paint(emptyArt.last()), await paint(seam)],
      stable,
    );

    assertAccent(await measureAccent());
    const titleArt = header.locator('[data-theme-art="tile-header"]');
    await expect(header).toHaveAttribute("data-header-art", "true");
    await expect(header).toHaveCSS("isolation", "isolate");
    await expect(titleArt).toHaveCSS(
      "background-image",
      `url("${source(images["tile-header"][0])}")`,
    );
    await expect(titleArt).toHaveCSS("pointer-events", "none");
    for (const selector of [".tile-number", ".tile-controls"])
      assert.equal(await opaque(header.locator(selector)), true);
    assert.equal(await opaque(header.locator(".tile-light-backing"), "::before"), true);

    await expect(terminal).toHaveCount(1);
    await expect
      .poll(async () => (await terminal.locator(".xterm-rows").textContent())?.trim())
      .toBe(fixturePrompt);
    await expect(terminal.locator("[data-theme-art]")).toHaveCount(0);
    await expect(terminal.locator(".xterm-screen")).toHaveCSS("background-image", "none");
    await header.click();
    await capture(page, `tiles-${base}`);
    await page.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(spaces).toHaveCount(3);
    for (const remaining of [2, 1]) {
      await spaces.first().click({ button: "right" });
      await page.getByRole("menuitem", { name: "Close space", exact: true }).click();
      await expect(spaces).toHaveCount(remaining);
    }
  }

  assert.equal(await paintsImage(oldBoard), false);
  await rm(path.join(themes, "bitmap-dark", "dark-orbit.png"));
  await rm(path.join(themes, "bitmap-dark", "dark-field.png"));
  await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "sidebar tile-header");
  await expect(emptyArt).toHaveCount(0);

  const attention = "#00ff00";
  const statusBitmap = "status.png";
  const narrowThemeFile = await themeManifest(themes, "narrow-artwork");
  await copyFile(
    path.join(themes, "bitmap-dark", "dark-sidebar.png"),
    path.join(path.dirname(narrowThemeFile), "dark-sidebar.png"),
  );
  await sharp({ create: { width: 8, height: 8, channels: 3, background: attention } })
    .png()
    .toFile(path.join(path.dirname(narrowThemeFile), statusBitmap));
  const narrowTheme = {
    ...interfaceThemes["eclipse-dark"],
    version: 2,
    name: "Narrow artwork",
    areas: { tiles: { attention } },
    type: { scale: 1.25 },
    images: { empty: { file: "dark-sidebar.png" }, "tile-header": { file: statusBitmap } },
  };
  await writeFile(narrowThemeFile, JSON.stringify(narrowTheme));
  await apply(narrowTheme.name);
  await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "empty tile-header");
  await sizeTileBoard(app, page, 900, 640);
  const { terminalFontStack } = require("../../build/shared/terminal-fonts.js");
  const { settings } = await page.evaluate(() => window.desktop.setupState());
  const minimum = await tileArea.evaluate(
    async (element, font) => {
      await document.fonts.load(font);
      const probe = document.createElement("span");
      probe.style.cssText = `position:absolute;visibility:hidden;font:${font}`;
      probe.textContent = "M";
      element.append(probe);
      const minWidth = probe.getBoundingClientRect().width * 12;
      probe.remove();
      const [session] = (await window.desktop.workspace()).terminals;
      localStorage.setItem(
        `foom.tiles.v1.${window.desktop.windows.id}`,
        JSON.stringify({
          version: 2,
          focused: "narrow-terminal",
          tree: {
            kind: "split",
            id: "narrow-pair",
            direction: "horizontal",
            ratio: (2 * minWidth + 1) / element.getBoundingClientRect().width,
            first: {
              kind: "tile",
              id: "narrow-terminal",
              content: { kind: "terminal", session: session.id },
            },
            second: { kind: "tile", id: "spare-space", content: null },
          },
        }),
      );
      return minWidth;
    },
    `${settings.terminalFontSize}px ${terminalFontStack(settings.terminalFont)}`,
  );
  await page.reload();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(terminal).toHaveCount(1);
  await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "empty tile-header");
  await expect
    .poll(() =>
      header.evaluate((element) =>
        getComputedStyle(element).getPropertyValue("--attention").trim(),
      ),
    )
    .toBe(attention);
  await page.evaluate(() => window.desktop.appMenu.execute("split-right"));
  const tiles = tileArea.locator(".terminal-tile");
  await expect(tiles).toHaveCount(3);
  const widths = () =>
    tiles.evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().width),
    );
  const decoratedWidths = await widths();
  assert.ok(
    decoratedWidths.every((width) => width >= minimum),
    JSON.stringify({ decoratedWidths, minimum }),
  );
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await window.desktop.setupState()).themes.errors.some(
          ({ file, path, reason, severity }) =>
            file === "narrow-artwork/status.png" &&
            path === "$.images.tile-header" &&
            reason === "image-status-color" &&
            severity === "warning",
        ),
      ),
    )
    .toBe(true);

  await terminal.locator(".xterm-helper-textarea").pressSequentially("exit");
  await terminal.locator(".xterm-helper-textarea").press("Enter");
  const exitedTile = tileArea.locator('.terminal-tile[data-exited="true"]');
  await expect(exitedTile).toHaveCount(1);
  // Exercise the narrow header independently of the terminal font's split minimum.
  const narrowWidth = await page.addStyleTag({
    content: '.tile-area .terminal-tile[data-exited="true"] { width: 72px !important; }',
  });
  const exitedHeader = exitedTile.locator(".tile-title");
  const measureHeader = () =>
    exitedHeader.evaluate((element) => {
      const { height, width } = element.getBoundingClientRect();
      return { height, width };
    });
  await expect(exitedHeader.locator(".tile-exit-status svg")).toBeVisible();
  await expect(exitedHeader.locator('[data-theme-art="tile-header"]')).toHaveCount(1);
  const decoratedHeader = await measureHeader();
  await capture(exitedHeader, "narrow-exited-dark");
  await writeFile(
    narrowThemeFile,
    JSON.stringify({ ...narrowTheme, images: { empty: narrowTheme.images.empty } }),
  );
  await expect(exitedHeader.locator('[data-theme-art="tile-header"]')).toHaveCount(0);
  await expect(exitedHeader).not.toHaveAttribute("data-header-art");
  // A child alone must not activate header-art CSS. Relational matching made
  // Chromium re-evaluate these rules even on boards using the built-in theme.
  assert.equal(
    await exitedHeader.evaluate((element) => {
      const decoration = document.createElement("div");
      decoration.className = "theme-art";
      decoration.hidden = true;
      element.prepend(decoration);
      try {
        return getComputedStyle(element).isolation;
      } finally {
        decoration.remove();
      }
    }),
    "auto",
  );
  assert.deepEqual(await measureHeader(), decoratedHeader);
  assert.deepEqual(decoratedHeader, { height: 30, width: 64 });
  await narrowWidth.evaluate((style) => style.remove());

  await apply("Eclipse Dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme-bitmaps", "");
  assert.deepEqual(await widths(), decoratedWidths);
});

async function assertGreenbarMargins(art, minimumWidth, rightMargin) {
  const sharp = require("sharp");
  await expect(art).toHaveCSS("border-image-repeat", "stretch repeat");
  const { data, info } = await sharp(await art.screenshot({ scale: "css" }))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  assert.ok(width > minimumWidth, `Expected an artwork surface wider than ${minimumWidth}px`);
  const red = (x, y) => data[(y * width + x) * channels];
  const center = Math.floor(width / 2);
  const bands = new Set();
  let leftHoles = 0;
  let rightHoles = 0;
  for (let y = 2; y < height - 2; y++) {
    const paper = red(center, y);
    bands.add(paper);
    if (red(22, y) > paper + 8) leftHoles++;
    if (red(width - 23, y) > paper + 8) rightHoles++;
    for (let x = 49; x < width - 49; x++) {
      assert.ok(Math.abs(red(x, y) - paper) <= 2, `Feed marking inside the paper at ${x},${y}`);
    }
  }
  assert.ok(Math.max(...bands) - Math.min(...bands) > 10, "Paper bands span the surface");
  assert.ok(leftHoles > 10, "Left feed holes appear along the edge");
  assert.equal(rightHoles > 10, rightMargin, "Right feed holes match the artwork surface");
}

async function assertNightMarketTubeAtMinimumWidth(tile) {
  const title = tile.locator(".tile-title");
  const art = title.locator('[data-theme-art="tile-header"]');
  const initialWidth = await tile.evaluate((element) => {
    const rows = element.querySelector(".xterm-rows");
    const probe = document.createElement("span");
    // Measure the board minimum of 12 columns at the smallest supported terminal size.
    probe.style.cssText = `position:absolute;visibility:hidden;font:10px ${getComputedStyle(rows).fontFamily}`;
    probe.textContent = "MMMMMMMMMMMM";
    document.body.append(probe);
    const minimumWidth = probe.getBoundingClientRect().width;
    probe.remove();
    const initialWidth = element.style.width;
    element.style.width = `${minimumWidth}px`;
    return initialWidth;
  });
  try {
    assert.ok((await art.boundingBox()).width <= 84, "Expected the narrow header crop");
    const sharp = require("sharp");
    const readHeader = async (style) =>
      sharp(await title.screenshot({ scale: "css", animations: "disabled", style }))
        .removeAlpha()
        .raw()
        .toBuffer();
    const painted = await readHeader();
    const bare = await readHeader(
      '.tile-title > [data-theme-art="tile-header"] { visibility: hidden; }',
    );
    assert.equal(painted.length, bare.length);
    let visiblePixels = 0;
    for (let i = 0; i < painted.length; i += 3) {
      if (painted[i + 1] - bare[i + 1] >= 8 && painted[i + 2] - bare[i + 2] >= 8) visiblePixels++;
    }
    assert.ok(visiblePixels >= 10, `Expected visible cyan tube pixels, found ${visiblePixels}`);
  } finally {
    await tile.evaluate((element, width) => {
      element.style.width = width;
    }, initialWidth);
  }
}

const wp4 = new Map([
  ["clear-margin", 2],
  ["overture", 3],
  ["herbarium", 3],
  ["twill", 2],
  ["lido", 3],
  ["plinth", 3],
  ["counterpoise", 3],
  ["nightjar", 3],
]);
test("WP4 ANSI glyphs stay readable on default, selected and inverse cells without changing SGR backgrounds", {
  timeout: deadline(45000),
}, async (context) => {
  const { contrast } = require("../../build/shared/theme-colors.js");
  const { ansiNames, terminalThemes } = require("../../build/shared/terminal-themes.js");
  const app = await launchApp(context, { fixture: "empty-board" });
  const page = await boardPage(app);
  const samples = ansiNames.map((_, i) => ({
    sgr: i < 8 ? 30 + i : 90 + i - 8,
    fill: "background",
  }));
  for (const [code, fill] of [
    [30, "black"],
    [37, "white"],
    [90, "brightBlack"],
    [97, "brightWhite"],
  ]) {
    samples.push(
      { sgr: code + 10, fill },
      { sgr: `7;${code}`, fill },
      { sgr: `7;${code + 10}`, fill: "foreground" },
    );
  }
  samples.push({ sgr: 7, fill: "foreground" });
  const prompt = samples
    .map(({ sgr }, i) => `\x1b[${sgr}m${String.fromCharCode(65 + i)}\x1b[0m`)
    .join("");
  await useThemeFixturePrompt(app, `  ${prompt}  fixture>`);
  const shell = await page.evaluate(() => window.desktop.sidebarCommand({ kind: "home-shell" }));
  assert.ok(shell?.terminalId);
  await page.locator(`.board-row[data-drag-session="${shell.terminalId}"]`).click();
  const terminal = page.locator(".terminal-tile[data-empty=false]");
  const row = terminal.locator(".xterm-rows > div").filter({ hasText: "fixture>" });
  await expect(row).toBeVisible();
  const readCells = () =>
    row.evaluate((line) => {
      const hex = (color) =>
        "#" +
        color
          .match(/\d+/g)
          .slice(0, 3)
          .map((n) => Number(n).toString(16).padStart(2, "0"))
          .join("");
      return Array.from(line.children).flatMap((span) => {
        const style = getComputedStyle(span);
        const bg = style.backgroundColor;
        return [...span.textContent].map(() => ({
          fg: hex(style.color),
          bg: bg === "rgba(0, 0, 0, 0)" ? null : hex(bg),
        }));
      });
    });
  for (const id of wp4.keys()) {
    const palette = terminalThemes[id];
    await evaluateSettings(
      page,
      (terminalTheme) => window.desktop.saveSetup({ terminalTheme }),
      id,
    );
    await expect(terminal).toHaveCSS("--terminal-background", palette.background);
    // Wait for the terminal row repaint as well as the surrounding tile.
    await expect
      .poll(async () => (await readCells())[2 + ansiNames.length]?.bg)
      .toBe(palette.black);
    const checkCells = async (selected) => {
      const cells = (await readCells()).slice(2, 2 + samples.length);
      assert.equal(cells.length, samples.length);
      for (const [i, { sgr, fill }] of samples.entries()) {
        const { fg, bg } = cells[i];
        const label = `${id} SGR ${sgr} selected=${selected}`;
        const expectedBg = selected ? palette.selectionBackground : palette[fill];
        assert.equal(bg ?? palette.background, expectedBg, label);
        assert.ok(contrast(fg, expectedBg) >= 4.5, `${label}: ${fg} on ${expectedBg}`);
      }
    };
    await checkCells(false);
    const rect = await row.boundingBox();
    assert.ok(rect);
    const y = rect.y + rect.height / 2;
    await page.mouse.move(rect.x + 1, y);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width - 3, y, { steps: 3 });
    await page.mouse.up();
    await expect.poll(async () => (await readCells())[2]?.bg).toBe(palette.selectionBackground);
    await checkCells(true);
    await page.mouse.click(rect.x + 1, y);
    await expect.poll(async () => (await readCells())[2]?.bg).toBeNull();
  }
});

for (const batch of ["built-in", "WP4"]) {
  test(
    `${batch} theme packages paint the fixture board and drive terminal Default`,
    {
      timeout: deadline(55000),
    },
    (context) => checkThemeBoard(context, batch),
  );
}
async function checkThemeBoard(context, batch) {
  const app = await launchApp(context, {
    fixture: "empty-board",
    args: ["--force-device-scale-factor=2"],
  });
  const page = await boardPage(app);
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Exercise a short grid before growing to the full-height Linux review capture.
  const captureBoard = process.platform === "linux";
  await sizeTileBoard(app, page, 1600, captureBoard ? 670 : 1000);
  const transcripts = [
    [
      "$ pnpm test",
      "",
      " RUN  theme palette checks",
      "",
      " Interface palettes",
      "   working and attention hues",
      "   failure and done inks",
      "   focus and header contrast",
      "",
      " Terminal palettes",
      "   default foreground",
      "   ANSI colors on background",
      "   ANSI colors on selection",
      "",
      " \x1b[32mPASS\x1b[0m  src/shared/theme-colors.test.ts",
      " \x1b[32mPASS\x1b[0m  src/shared/terminal-themes.test.ts",
      "",
      " Test Files  2 passed",
      " Tests       36 passed",
    ],
    [
      "$ git status --short --branch",
      "## feature/theme-review",
      " M docs/brand.md",
      " M src/shared/builtin-theme-packages.ts",
    ],
  ];
  await useThemeFixturePrompt(
    app,
    transcripts.map((lines) => [...lines, "", "fixture>"].join("\r\n")),
  );
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { TerminalHostClient } = load("./build/main/terminals/terminal-host-client.js");
    const notify = TerminalHostClient.prototype.notify;
    globalThis.fixtureHostPalettes = [];
    TerminalHostClient.prototype.notify = function (message) {
      globalThis.fixtureThemeHost = this;
      if (message.type === "theme") globalThis.fixtureHostPalettes.push(message.theme.background);
      return notify.call(this, message);
    };
  });
  await app.evaluate(({ app }) => {
    const load = process
      .getBuiltinModule("node:module")
      .createRequire(app.getAppPath() + "/package.json");
    const { Workspace } = load("./build/main/workspace/workspace.js");
    const snapshot = Workspace.prototype.snapshot;
    Workspace.prototype.snapshot = function () {
      const original = snapshot.call(this);
      return {
        ...original,
        terminals: [
          ...original.terminals,
          ...["working", "needs_input", "done", "failed"].map((state) => ({
            id: `theme-fixture-${state}`,
            home: true,
            repository: app.getPath("home"),
            worktree: app.getPath("home"),
            branch: "fixture",
            kind: "agent",
            agent: "claude",
            state: {
              id: `theme-fixture-${state}`,
              state,
              verdictId: null,
              reason: {
                working: "Building package",
                needs_input: "Waiting for approval",
                done: "Checks passed",
                failed: "Build failed",
              }[state],
              signal: "fixture",
              timestamp: Date.now(),
              confidence: 1,
            },
            attention: "evaluator",
            exited: state === "done" || state === "failed",
          })),
        ],
      };
    };
  });
  await page.reload();
  const shellRows = page.locator('.board-row[data-kind="shell"]');
  const startShell = async (previousIds) => {
    await page.getByRole("button", { name: "Actions for Home shell", exact: true }).press("Enter");
    await page.getByRole("menuitem", { name: "New shell", exact: true }).press("Enter");
    await expect(shellRows).toHaveCount(previousIds.length + 1);
    // The first terminal frame releases the duplicate-launch guard.
    await expect(
      page.getByRole("button", { name: `Tile ${previousIds.length + 1} menu`, exact: true }),
    ).toBeEnabled();
    const ids = await shellRows.evaluateAll((rows) => rows.map((row) => row.dataset.dragSession));
    const id = ids.find((id) => !previousIds.includes(id));
    assert.ok(id);
    return id;
  };
  const firstId = await startShell([]);
  const secondId = await startShell([firstId]);
  await page.evaluate(
    (ids) => {
      const leaf = (id, session) => ({
        kind: "tile",
        id,
        content: session ? { kind: "terminal", session } : null,
      });
      const tileLayout = {
        version: 2,
        focused: "left-terminal",
        sidebarWidth: 416,
        sidebarCollapsed: false,
        tree: {
          kind: "split",
          id: "board-split",
          direction: "horizontal",
          ratio: 0.61,
          first: {
            kind: "split",
            id: "left-split",
            direction: "vertical",
            ratio: 0.45,
            first: leaf("left-terminal", ids[0]),
            second: leaf("left-empty"),
          },
          second: {
            kind: "split",
            id: "right-split",
            direction: "vertical",
            ratio: 0.45,
            first: leaf("right-terminal", ids[1]),
            second: leaf("right-empty"),
          },
        },
      };
      localStorage.setItem(
        `foom.tiles.v1.${window.desktop.windows.id}`,
        JSON.stringify(tileLayout),
      );
    },
    [firstId, secondId],
  );
  await page.reload();
  const occupied = page.locator(".terminal-tile[data-empty=false]");
  await expect(occupied).toHaveCount(2);
  const empty = page.locator('.terminal-tile[data-empty="true"]');
  await expect(empty).toHaveCount(2);
  const fixtures = [
    { id: firstId, tile: page.locator('[data-tile="left-terminal"]'), transcript: transcripts[0] },
    {
      id: secondId,
      tile: page.locator('[data-tile="right-terminal"]'),
      transcript: transcripts[1],
    },
  ];
  const redrawTranscript = async ({ tile, transcript }) => {
    const rows = tile.locator(".xterm-rows");
    const input = tile.locator(".xterm-helper-textarea");
    await tile.locator(".xterm-screen").click({ position: { x: 30, y: 40 } });
    await expect(input).toBeFocused();
    await input.press("Enter");
    await expect(rows).toContainText(transcript.at(-1).trim());
    await expect(rows).toHaveText(/fixture>\s*$/);
  };
  for (const fixture of fixtures) {
    await redrawTranscript(fixture);
    // A short viewport scrolls the command header offscreen but retains it in the PTY tail.
    await expect
      .poll(() => page.evaluate((id) => window.desktop.tail(id, 80), fixture.id))
      .toContain(fixture.transcript[0]);
  }
  if (captureBoard) {
    await sizeTileBoard(app, page, 1600, 1000);
    for (const fixture of fixtures) {
      const rows = fixture.tile.locator(".xterm-rows");
      const lines = fixture.transcript.length + 2; // Blank separator and prompt.
      await expect.poll(() => rows.locator(":scope > div").count()).toBeGreaterThanOrEqual(lines);
      await expect
        .poll(() =>
          app.evaluate(
            async (_electron, id) => (await globalThis.fixtureThemeHost.screen(id)).rows,
            fixture.id,
          ),
        )
        .toBeGreaterThanOrEqual(lines);
      await redrawTranscript(fixture);
      await expect(rows).toContainText(fixture.transcript[0]);
    }
  }
  for (const state of ["working", "needs_input", "done", "failed"])
    await expect(
      page.locator(`.board-row[data-kind="agent"][data-state="${state}"]`),
    ).toBeVisible();

  const { interfaceThemes } = require("../../build/shared/interface-themes.js");
  const { terminalThemes } = require("../../build/shared/terminal-themes.js");
  const save = (patch) => evaluateSettings(page, (value) => window.desktop.saveSetup(value), patch);
  const verifyPalette = async (id) => {
    const palette = terminalThemes[id];
    await expect
      .poll(() => app.evaluate(() => globalThis.fixtureHostPalettes.at(-1)))
      .toBe(palette.background);
    await expect
      .poll(() =>
        page
          .locator(".terminal-tile[data-focused=true]")
          .evaluate((tile) =>
            getComputedStyle(tile).getPropertyValue("--terminal-background").trim(),
          ),
      )
      .toBe(palette.background);
  };
  const wp2 = new Set(["sumi", "greenbar", "contour"]);
  const wp3 = new Map([
    ["vectorscope", 6],
    ["bathysphere", 4],
    ["night-market", 5],
  ]);
  const emptyArtwork = () =>
    empty
      .locator('[data-theme-art="empty"]')
      .evaluateAll((elements) =>
        elements.map(
          (element) =>
            element.querySelector("img")?.src ?? getComputedStyle(element).backgroundImage,
        ),
      );
  for (const [id, theme] of Object.entries(interfaceThemes)) {
    if (wp4.has(id) !== (batch === "WP4")) continue;
    await save({ interfaceTheme: id });
    await expect(page.locator("html")).toHaveCSS("--bg", theme.colors.bg);
    if (theme.terminalPalette) {
      await expect(page.locator("html")).toHaveAttribute(
        "data-theme-bitmaps",
        id === "clear-margin" ? "empty" : "empty sidebar tile-header",
      );
      const slots = await page.evaluate(async () => {
        const { themes } = await window.desktop.setupState();
        return themes.activeBitmaps.slots;
      });
      const images = Object.values(slots)
        .flat()
        .map(({ id }) => id);
      assert.ok(images.length >= (id === "clear-margin" ? 2 : 3));
      if (wp4.has(id)) {
        assert.equal(slots.empty.length, wp4.get(id));
        assert.equal(new Set(images).size, images.length);
      }
      if (wp3.has(id)) assert.equal(slots.empty.length, wp3.get(id));
      await expect
        .poll(() =>
          page.evaluate(
            (ids) =>
              Promise.all(
                ids.map(
                  (id) =>
                    new Promise((resolve) => {
                      const image = new Image();
                      image.onload = () => resolve(true);
                      image.onerror = () => resolve(false);
                      image.src = `foom-theme://bitmap/${id}`;
                    }),
                ),
              ),
            images,
          ),
        )
        .toEqual(images.map(() => true));
      await verifyPalette(theme.terminalPalette);
    }
    if (id === "contour" || wp3.has(id) || wp4.has(id)) {
      const artwork = await emptyArtwork();
      assert.equal(artwork.length, 2);
      assert.ok(artwork.every((image) => image.includes("foom-theme://bitmap/")));
      assert.equal(new Set(artwork).size, 2);
    }
    if (captureBoard) {
      assert.deepEqual(
        await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]),
        [1600, 1000, 2],
      );
      // Leave the sidebar at a point inside even the default Xvfb screen at 2x.
      await page.mouse.move(500, 140);
      await expect(page.locator(".row-menu.sidebar-panel")).toBeHidden();
      if (id === "greenbar") {
        await assertGreenbarMargins(
          page.locator('[data-tile="left-empty"] > .theme-art'),
          640,
          true,
        );
        await assertGreenbarMargins(page.locator(".sidebar-bitmap"), 384, false);
      }
      const evidenceFolder = wp4.has(id)
        ? "theme-wp4"
        : wp3.has(id)
          ? "theme-wp3"
          : wp2.has(id)
            ? "theme-wp2"
            : "theme-wp0";
      await page.screenshot({
        path: evidencePath(`${evidenceFolder}/${id}.png`),
        animations: "disabled",
        style: ".tile-location { display: none; }",
      });
      if (id === "vectorscope") {
        const done = page.locator('.board-row[data-kind="agent"][data-state="done"]');
        const terminal = occupied.locator(".xterm-rows").filter({ hasText: transcripts[0][0] });
        const ansiGreen = terminal.locator(".xterm-fg-2").filter({ hasText: /^PASS$/ });
        await expect(ansiGreen).toHaveCount(2);
        await expect(ansiGreen.first()).toHaveCSS("color", "rgb(95, 242, 154)");
        await expect(
          terminal.getByText("src/shared/theme-colors.test.ts", { exact: true }),
        ).toHaveCSS("color", "rgb(191, 245, 210)");
        await expect(done.locator(".board-light")).toHaveAttribute("data-exited", "true");
        await expect(done.locator(".board-reason")).toHaveCSS("color", "rgb(111, 224, 163)");
        const needsYou = page.locator('.board-row[data-kind="agent"][data-state="needs_input"]');
        const [status, needs, firstGreen, lastGreen] = await Promise.all([
          done.boundingBox(),
          needsYou.boundingBox(),
          ansiGreen.first().boundingBox(),
          ansiGreen.last().boundingBox(),
        ]);
        assert.ok(status && needs && firstGreen && lastGreen);
        const x = status.x - 5;
        const y = Math.min(needs.y, firstGreen.y) - 10;
        const bottom = Math.max(status.y + status.height, lastGreen.y + lastGreen.height);
        await page.screenshot({
          path: evidencePath("theme-wp3/vectorscope-done-versus-ink.png"),
          clip: { x, y, width: firstGreen.x + 405 - x, height: bottom + 13 - y },
          animations: "disabled",
        });
      }
      if (wp2.has(id) || wp3.has(id) || wp4.has(id)) {
        const appearance = await openSettingsScreen(page, "appearance");
        if (wp4.has(id)) {
          await sizeTileBoard(app, appearance, 1600, 1000);
          await expect
            .poll(() => appearance.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
            .toEqual([1600, 1000, 2]);
        }
        await expect(
          appearance.getByRole("heading", { name: `${theme.name} preview` }),
        ).toBeVisible();
        await appearance.screenshot({
          path: evidencePath(`${evidenceFolder}/${id}-appearance.png`),
          animations: "disabled",
        });
        if (wp4.has(id)) {
          await appearance
            .getByRole("button", { name: `Theme ${theme.name}`, exact: true })
            .click();
          const current = appearance.getByRole("menuitemradio", { name: theme.name, exact: true });
          await expect(current).toBeFocused();
          await current.scrollIntoViewIfNeeded();
          await appearance.mouse.move(0, 0);
          await appearance.screenshot({
            path: evidencePath(`${evidenceFolder}/${id}-menu.png`),
            animations: "disabled",
          });
          await appearance.keyboard.press("Escape");
        }
        await closeSettingsScreen(appearance);
      }
    }
    if (id === "night-market") await assertNightMarketTubeAtMinimumWidth(occupied.first());
  }
  const settings = await openSettingsScreen(page, "terminal");
  await settings.getByRole("button", { name: /^Colors / }).click();
  for (const id of batch === "WP4" ? wp4.keys() : [...wp2, ...wp3.keys()]) {
    await expect(
      settings.getByRole("menuitemradio", {
        name: `${interfaceThemes[id].name} Terminal`,
        exact: true,
      }),
    ).toBeVisible();
  }
  await settings.keyboard.press("Escape");
  await chooseTheme(settings, "Machinist Terminal", "Colors");
  const appearance = await openSettingsScreen(page, "appearance");
  await chooseTheme(appearance, "Risograph");
  await expect(page.locator("html")).toHaveCSS("--bg", interfaceThemes.risograph.colors.bg);
  await verifyPalette("machinist");
  const terminal = await openSettingsScreen(page, "terminal");
  await chooseTheme(terminal, "Default", "Colors");
  await expect(
    terminal.getByRole("button", { name: "Colors Default · Risograph Terminal" }),
  ).toBeVisible();
  await verifyPalette("risograph");
}
