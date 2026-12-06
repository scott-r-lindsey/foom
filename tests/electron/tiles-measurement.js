const { evidencePath } = require("../helpers/evidence.js");
const { gitSync } = require("../helpers/git.js");
// Manual: build, then use xvfb-run -a -s "-screen 0 2000x1400x24" on Linux.
const { test } = require("node:test");
const { expect } = require("@playwright/test");
const { fixturePrompt } = require("./agent-isolation.js");
const { launchApp, boardPage, removeAfterApps } = require("./harness.js");
const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, realpathSync } = require("node:fs");
const { tmpdir, cpus } = require("node:os");
const path = require("node:path");

test("measure six visible terminal tiles with two output floods", {
  timeout: 45000,
}, async (context) => {
  const directory = realpathSync.native(mkdtempSync(path.join(tmpdir(), "foom-tiles-measure-")));
  removeAfterApps(context, directory);
  const profile = path.join(directory, "profile");
  const repository = path.join(directory, "repo");
  mkdirSync(profile);
  mkdirSync(repository);
  gitSync(["init", "-q", repository]);
  copyFileSync(path.join(__dirname, "tile-flood.js"), path.join(repository, "tile-flood.cjs"));
  writeFileSync(
    path.join(profile, "worktrees.json"),
    JSON.stringify({ version: 1, repositories: [repository], managed: [] }),
  );
  writeFileSync(
    path.join(profile, "window-size.json"),
    JSON.stringify({ width: 1800, height: 1200 }),
  );
  const app = await launchApp(context, {
    fixture: "empty-board",
    args: [`--user-data-dir=${profile}`],
  });
  const page = await boardPage(app);
  await expect
    .poll(() => page.evaluate(() => innerWidth), {
      message: 'Use xvfb-run -a -s "-screen 0 2000x1400x24" for the six-tile measurement',
    })
    .toBeGreaterThan(1700);
  page.setDefaultTimeout(15000);
  await page.getByRole("main", { name: "Board" }).waitFor();
  await page.evaluate(async (repository) => {
    for (let index = 0; index < 6; index++)
      await window.desktop.sidebarCommand({
        kind: "launch",
        repository,
        worktree: repository,
        run: "shell",
      });
  }, repository);
  const rows = page.locator(".board-row");
  await expect(rows).toHaveCount(6);
  // Place a session in each new leaf before splitting again. Launching six
  // sessions only creates sidebar rows, and a refused split never creates a leaf.
  await rows.nth(0).click();
  await expect(page.locator(".xterm")).toHaveCount(1);
  const split = async (tile, direction, count) => {
    await page.getByRole("button", { name: `Tile ${tile} menu`, exact: true }).click();
    await page.getByRole("menuitem", { name: `Split terminal ${direction}`, exact: true }).click();
    await expect(page.locator(".terminal-tile")).toHaveCount(count);
    await rows.nth(count - 1).click();
    await expect(page.locator(".xterm")).toHaveCount(count);
  };
  await split(1, "right", 2);
  await split(2, "down", 3);
  await split(1, "up", 4);
  await split(2, "up", 5);
  await split(3, "up", 6);
  const sessions = (await page.evaluate(() => window.desktop.workspace())).terminals;
  for (const session of sessions) {
    await expect
      .poll(async () =>
        (await page.evaluate((id) => window.desktop.tail(id, 10), session.id)).join("\n"),
      )
      .toMatch(fixturePrompt);
    await page.evaluate((id) => window.desktop.input(id, "echo FOOM_MEASURE_READY\r"), session.id);
    await expect
      .poll(async () =>
        (await page.evaluate((id) => window.desktop.tail(id, 10), session.id)).some(
          (line) => line.trim() === "FOOM_MEASURE_READY",
        ),
      )
      .toBe(true);
  }
  const command = "node tile-flood.cjs\r";
  for (const session of sessions.slice(0, 2))
    await page.evaluate(({ id, command }) => window.desktop.input(id, command), {
      id: session.id,
      command,
    });
  const frames = page.evaluate(
    () =>
      new Promise((resolve) => {
        const samples = [],
          longTasks = [];
        let previous = performance.now();
        const started = previous;
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) longTasks.push(entry.duration);
        });
        observer.observe({ type: "longtask", buffered: false });
        const frame = (now) => {
          samples.push(now - previous);
          previous = now;
          if (now - started < 10000) requestAnimationFrame(frame);
          else {
            observer.disconnect();
            samples.sort((a, b) => a - b);
            resolve({
              durationMs: now - started,
              frames: samples.length,
              frameP95Ms: samples[Math.floor(samples.length * 0.95)],
              frameMaxMs: Math.max(...samples),
              longTasks: longTasks.length,
              longTaskMaxMs: Math.max(0, ...longTasks),
            });
          }
        };
        requestAnimationFrame(frame);
      }),
  );
  const latency = [];
  for (let index = 0; index < 10; index++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const token = `TILE_PING_${index}`;
    const start = performance.now();
    await page.evaluate(({ id, token }) => window.desktop.input(id, `echo ${token}\r`), {
      id: sessions[2].id,
      token,
    });
    await expect(
      page
        .locator(".terminal-tile")
        .filter({ has: page.locator(".xterm-rows", { hasText: token }) }),
    ).toContainText(token);
    latency.push(performance.now() - start);
  }
  const timing = await frames;
  for (const session of sessions.slice(0, 2))
    await expect
      .poll(
        () =>
          page.evaluate(async (id) => (await window.desktop.tail(id, 40)).join("\n"), session.id),
        { timeout: 15000 },
      )
      .toContain("FLOOD_DONE");
  const tails = await page.evaluate(
    async (ids) => Promise.all(ids.map((id) => window.desktop.tail(id, 4))),
    sessions.slice(0, 2).map((session) => session.id),
  );
  const report = {
    platform: `${process.platform}/${process.arch}`,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    tiles: 6,
    flooding: 2,
    renderer: "xterm DOM",
    graphics: "GPU disabled; software compositor, no hardware GPU latency or memory attribution",
    grids: await page
      .locator(".terminal-links")
      .evaluateAll((elements) => elements.map((element) => element.dataset.grid)),
    build: "development fixture",
    sandbox: true,
    viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
    ...timing,
    inputToRenderedP95Ms: latency.sort((a, b) => a - b)[9],
    floodTails: tails,
  };
  console.log(JSON.stringify(report, null, 2));
  writeFileSync(evidencePath("tiles-measurement-1065.json"), JSON.stringify(report, null, 2));
  await page.screenshot({ path: evidencePath("screenshots-1065/measurement-six-tiles.png") });
  for (const session of sessions)
    await page.evaluate((id) => window.desktop.input(id, "exit\r"), session.id);
  await expect
    .poll(async () =>
      (await page.evaluate(() => window.desktop.workspace())).terminals.every(
        (session) => session.exited,
      ),
    )
    .toBe(true);
});
