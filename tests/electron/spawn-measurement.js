// Manual Linux measurement after pnpm run build, under xvfb-run -a.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, writeFile, copyFile } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { git } = require("../helpers/git.js");
const { FAKE_GH } = require("../helpers/forge-cli.js");
const { launchTrustedParent } = require("./agent-fixture.js");
const { FAKE_ORCHESTRATED_CLAUDE, removeAfterApps } = require("./harness.js");

test("main process spawns with 20 sessions and 25 worktrees", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "foom-spawns-"));
  removeAfterApps(t, root);
  const repo = join(root, "app");
  const bin = join(root, "bin");
  const credentials = join(root, "credentials");
  const forgeState = join(root, "forge.json");
  const runGit = (args) => git(args, { cwd: repo });
  await Promise.all([mkdir(bin), mkdir(repo)]);
  await writeFile(join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  await writeFile(join(bin, "claude"), FAKE_ORCHESTRATED_CLAUDE, { mode: 0o755 });
  // All network-facing git calls use an offline remote. Other commands operate
  // on the real fixture worktrees so Git's filesystem watcher traffic is present.
  await writeFile(
    join(bin, "git"),
    '#!/bin/sh\nexport GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null\nexec /usr/bin/git "$@"\n',
    { mode: 0o755 },
  );
  await writeFile(forgeState, JSON.stringify({ absent: true }));
  await runGit(["init", "-q", "-b", "main"]);
  await mkdir(join(repo, "scripts"));
  await mkdir(join(repo, "tests/electron"), { recursive: true });
  for (const file of ["scripts/electron-display.test.mjs", "tests/electron/display-isolation.js"])
    await copyFile(resolve(file), join(repo, file));
  await runGit(["add", "."]);
  await runGit(["commit", "-qm", "fixture"]);
  const remote = join(root, "remote.git");
  await runGit(["clone", "--bare", repo, remote]);
  const url = "https://github.com/fixture/offline.git";
  await runGit(["config", `url.${remote}.insteadOf`, url]);
  await runGit(["remote", "add", "origin", url]);
  const trees = [];
  for (let i = 1; i < 25; i++) {
    const path = join(root, `tree-${i}`);
    await runGit(["worktree", "add", "-qb", `topic-${i}`, path]);
    trees.push(path);
  }
  const profile = join(root, "profile");
  await mkdir(profile);
  await writeFile(
    join(profile, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        setupComplete: true,
        checkForUpdates: false,
        agents: { claude: true },
        showPullRequests: false,
      },
    }),
  );
  const { app, page, parent } = await launchTrustedParent(t, {
    repo,
    credentials,
    options: {
      fixture: "agent",
      args: [`--user-data-dir=${profile}`],
      env: {
        PATH: bin,
        TEST_FAKE_CREDENTIALS: credentials,
        TEST_FORGE_STATE: forgeState,
        FOOM_DEBUG_SPAWNS: "1",
      },
    },
  });
  for (const worktree of trees.slice(0, 19))
    await page.evaluate(
      ({ repository, worktree }) =>
        window.desktop.sidebarCommand({ kind: "launch", repository, worktree, run: "shell" }),
      { repository: repo, worktree },
    );
  await page.evaluate(() => window.desktop.saveSetup({ showPullRequests: true }));
  const sessions = (await page.evaluate(() => window.desktop.workspace())).terminals;
  assert.equal(sessions.length, 20);
  assert.equal(
    (await page.evaluate(() => window.desktop.sidebarInventory())).repositories[0].worktrees.length,
    25,
  );
  const snapshot = () =>
    app.evaluate((_, file) => {
      const counters = process.getBuiltinModule("node:module").createRequire(file)(file);
      return {
        counts: counters.spawnCounts(),
        reads: counters.sidebarCounts(),
        cpu: process.cpuUsage(),
        at: performance.now(),
      };
    }, resolve("build/main/process-spawns.js"));
  const ping = async () => {
    const start = performance.now();
    const res = await fetch(parent.controlUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${parent.controlToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        version: 1,
        instanceId: parent.instanceId,
        method: "whoami",
        params: {},
      }),
    });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).result.terminalId);
    return Math.round(performance.now() - start);
  };
  for (const phase of ["initial-forge-scan", "idle", "tests"]) {
    const before = await snapshot();
    if (phase === "tests") {
      for (const row of sessions.filter((r) => r.worktree !== repo).slice(0, 4))
        await page.evaluate(
          ({ id, node }) =>
            window.desktop.input(
              id,
              'unset NODE_TEST_CONTEXT; "' +
                node +
                '" --test --test-reporter=tap scripts/electron-display.test.mjs > result.tap 2>&1\r',
            ),
          { id: row.id, node: process.execPath },
        );
    }
    const latency = [await ping()];
    if (phase === "tests") {
      for (let cycle = 0; cycle < 3; cycle++) {
        await page.evaluate(() => window.desktop.sidebarInventory());
        latency.push(await ping());
      }
    }
    await delay(10000);
    latency.push(await ping());
    const after = await snapshot();
    const elapsed = after.at - before.at;
    const rates = Object.fromEntries(
      Object.entries(after.counts).map(([k, v]) => [
        k,
        Math.round((60000 * (v - (before.counts[k] ?? 0))) / elapsed),
      ]),
    );
    t.diagnostic(
      JSON.stringify({
        phase,
        elapsed,
        rates,
        sidebarReads: Object.fromEntries(
          Object.entries(after.reads).map(([key, count]) => [
            key,
            count - (before.reads[key] ?? 0),
          ]),
        ),
        cpuPercent: (
          (after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) /
          (10 * elapsed)
        ).toFixed(2),
        controlMs: latency,
      }),
    );
  }
  for (const row of sessions.filter((r) => r.worktree !== repo).slice(0, 4))
    assert.match(
      await require("node:fs/promises").readFile(join(row.worktree, "result.tap"), "utf8"),
      /# fail 0/,
    );
});
